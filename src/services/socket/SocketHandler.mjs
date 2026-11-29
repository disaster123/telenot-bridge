import FrameDecoder from './FrameDecoder.mjs'
import { addressHex, isSemanticPacket } from '../native/Protocol.mjs'

/** Serial/TCP framing and typed record diagnostics; MQTT never blocks the wire. */
class SocketHandler {
    constructor(logger, telenot, socketManager) {
        this.decoder = new FrameDecoder()
        this.frames = []
        this.closed = false
        this.generation = 0
        this.processing = null
        this.maxPendingFrames = 128
        this.logger = logger
        this.telenot = telenot
        this.socketManager = socketManager
    }

    routeNativePacket(packet) {
        for (const record of packet.records) {
            if (record.kind === 'unknown') {
                this.logger.warn(`Unknown native record: type=${addressHex(record.type).slice(2)} bytes=${record.raw.length}`)
            } else if (packet.kind === 'data' && record.kind === 'block' && !record.occupancy) {
                const supported = record.device === 0 || record.ext === 1 && record.device === 0x10
                if (![1, 2].includes(record.ext) || !supported) {
                    this.logger.warn(`Unsupported native cyclic namespace: device=${addressHex(record.device).slice(2)} ext=${addressHex(record.ext).slice(2)}`)
                }
            } else if (packet.kind === 'data' && record.kind === 'area' &&
                (record.ext !== 0x73 || ![0, 1].includes(record.device))) {
                this.logger.warn('Unsupported native text namespace')
            }
        }
    }

    close() {
        this.closed = true
        this.resetConnection('shutdown')
    }

    resetConnection(reason = 'transport-reset') {
        this.generation++
        this.decoder.reset()
        this.frames.length = 0
        this.telenot.native.invalidate(reason)
        this.telenot.mqttHandler.markPanelUnavailable?.()
    }

    /**
     * Handles incoming data from the socket connection.
     * @param {Buffer} data - The raw data received from the socket.
     */
    handleData(data) {
        if (this.closed) {
            return Promise.resolve()
        }
        if (!this.socketManager.getConnectionStatus()) {
            this.logger.error('Attempted to handle data on a closed socket')
            return Promise.resolve()
        }
        let overflow = false
        this.decoder.push(data, (frame) => {
            if (overflow) {
                return
            }
            if (this.frames.length >= this.maxPendingFrames) {
                overflow = true
                this.frames.length = 0
                this.logger.error('Panel frame queue overflow; reconnecting transport')
                this.socketManager.restartConnection()
                return
            }
            this.frames.push({frame, receipt: this.telenot.native.receive()})
        })
        if (overflow) {
            this.resetConnection()
        }
        if (this.frames.length >= this.maxPendingFrames / 2) {
            this.socketManager.pauseReading?.()
        }
        if (!this.processing) {
            this.processing = this.processFrames().finally(() => {
                this.processing = null
                if (!this.closed) {
                    this.socketManager.resumeReading?.()
                    if (this.frames.length) {
                        this.handleData(Buffer.alloc(0))
                    }
                }
            })
        }
        return this.processing
    }

    async processFrames() {
        while (!this.closed && this.frames.length) {
            const {frame, receipt} = this.frames.shift()
            const generation = this.generation
            try {
                let packet
                try {
                    packet = this.telenot.native.observe(frame, receipt)
                    if (isSemanticPacket(packet)) {
                        this.telenot.mqttHandler.markPanelTraffic?.()
                    }
                } catch (error) {
                    this.logger.warn(`Invalid native records: ${error.message}`)
                    packet = {kind: 'unknown', poll: false, records: []}
                }
                await this.telenot.native.coordinator.respond(packet, this.telenot.native.discovery)
                if (!this.closed && generation === this.generation) {
                    this.routeNativePacket(packet)
                }
            } catch (error) {
                this.logger.error(`Error handling data: ${error}`)
            }
        }
    }
}

export default SocketHandler
