import config from '../../config/config.mjs'
import FrameDecoder, { isValidFrame } from './FrameDecoder.mjs'
import { encodeFrame, addressHex } from '../native/Protocol.mjs'
import LatestWorkQueue from '../../utils/LatestWorkQueue.mjs'

// Confirmation ACK
const CONF_ACK = Buffer.from('6802026800020216', 'hex')

// Telenot Message Type Enumeration
const TelenotMsgType = {
    SEND_NORM: 0,
    MP: 2,
    SB: 3,
    CONF_ACK: 4,
    SYS_INT_ARMED: 5,
    SYS_EXT_ARMED: 6,
    SYS_DISARMED: 7,
    ALARM: 8,
    INVALID: 23,
    SEND_NDAT: 25,
    INTRUSION: 9,
    BATTERY_MALFUNCTION: 10,
    POWER_OUTAGE: 11,
    OPTICAL_FLASHER_MALFUNCTION: 12,
    HORN_1_MALFUNCTION: 13,
    HORN_2_MALFUNCTION: 14,
    COM_FAULT: 15,
    RESTART: 16,
    // Discovery related
    USED_INPUTS: 17,
    USED_OUTPUTS: 18,
    USED_CONTACTS_INFO: 19,
    USED_OUTPUT_CONTACTS_INFO: 20,
    USED_SB_CONTACTS_INFO: 21,
    USED_MB_CONTACTS_INFO: 22,
    NOT_USED_CONTACT: 26,
}

// Reverse mapping for message type names
const MSG_TYPE_NAME = {}
Object.keys(TelenotMsgType).forEach((key) => {
    MSG_TYPE_NAME[TelenotMsgType[key]] = key
})

// START_TO_MSG_TYPE mapping for quick lookup
const START_TO_MSG_TYPE = {
    68020268: TelenotMsgType.SEND_NORM,
    '682C2C68': TelenotMsgType.MP,
}

/**
 * Handles socket communication for the Telenot system.
 */
class SocketHandler {
    static readyToSendData = {
        value: false,
        set(newValue) {
            this.value = newValue
        },
        get() {
            return this.value
        },
    }

    constructor(logger, telenot, socketManager, virtualStateHandler) {
        if (!virtualStateHandler) {
            throw new Error('VirtualStateHandler is required')
        }

        this.decoder = new FrameDecoder()
        this.publications = new LatestWorkQueue((error) =>
            this.logger.error(`MQTT publication failed: ${error}`),
        )
        this.frames = []
        this.closed = false
        this.generation = 0
        this.processing = null
        this.maxPendingFrames = 128
        this.logger = logger
        this.telenot = telenot
        this.socketManager = socketManager
        this.virtualStateHandler = virtualStateHandler
    }

    /**
     * Determines the message type based on a hex string.
     * @param {string} hexStr - The hexadecimal string to analyze.
     * @returns {number} The message type.
     */
    getMsgType(hexStr) {
        // Prioritize full string matching
        const msgTypeFull = this.matchHexStrToMsgType(hexStr)
        if (msgTypeFull !== null) {
            return msgTypeFull
        }

        // Fallback to substring-based mapping
        const msgType = START_TO_MSG_TYPE[hexStr.substring(0, 8)]
        return msgType !== undefined ? msgType : TelenotMsgType.INVALID
    }

    /**
     * Matches a hexadecimal string to a specific message type.
     * @param {string} hexStr - The hexadecimal string to match.
     * @returns {number|null} The matched message type or null if no match is found.
     */
    matchHexStrToMsgType(hexStr) {
        // System operation messages
        if (/^6802026840024216/.test(hexStr)) {
            return TelenotMsgType.SEND_NORM
        }
        if (/^6802026800020216/.test(hexStr)) {
            return TelenotMsgType.CONF_ACK
        }

        // MP and SB messages
        if (/^68[0-9A-Fa-f]{4}687302[0-9A-Fa-f]{2}2400000001.*16$/.test(hexStr)) {
            return TelenotMsgType.MP
        }
        if (/^68[0-9A-Fa-f]{4}687302[0-9A-Fa-f]{2}2400050002.*16$/.test(hexStr)) {
            return TelenotMsgType.SB
        }

        // System state messages
        if (/^682[c|C]2[c|C]68730205020005310162/.test(hexStr)) {
            return TelenotMsgType.SYS_INT_ARMED
        }
        if (/^682[c|C]2[c|C]68730205020005320161/.test(hexStr)) {
            return TelenotMsgType.SYS_EXT_ARMED
        }
        if (/^682[c|C]2[c|C]687302050200053001[e|E]1/.test(hexStr)) {
            return TelenotMsgType.SYS_DISARMED
        }

        // pattern for alarm external
        if (/^682[c|C]2[c|C]6873020502000540/.test(hexStr)) {
            return TelenotMsgType.ALARM
        }

        // pattern for alarm internal
        if (/^683[c|C]3[c|C]6873020502010028/.test(hexStr)) {
            return TelenotMsgType.ALARM
        }

        // pattern for water/sensor alarms
        if (/^68[0-9A-Fa-f]{2}[0-9A-Fa-f]{2}687302050201002b/.test(hexStr)) {
            return TelenotMsgType.ALARM
        }

        // Malfunction messages (from Java's START_TO_MSG_TYPE map)
        if (/^682[C|c]2[C|c]687302050201001001/.test(hexStr)) {
            return TelenotMsgType.INTRUSION
        }
        if (/^681[A|a]1[A|a]687302050200001401/.test(hexStr)) {
            return TelenotMsgType.BATTERY_MALFUNCTION
        }
        if (/^681[A|a]1[A|a]687302050200001501/.test(hexStr)) {
            return TelenotMsgType.POWER_OUTAGE
        }
        if (/^681[A|a]1[A|a]687302050200001301/.test(hexStr)) {
            return TelenotMsgType.OPTICAL_FLASHER_MALFUNCTION
        }
        if (/^681[A|a]1[A|a]687302050200001101/.test(hexStr)) {
            return TelenotMsgType.HORN_1_MALFUNCTION
        }
        if (/^681[A|a]1[A|a]687302050200001201/.test(hexStr)) {
            return TelenotMsgType.HORN_2_MALFUNCTION
        }
        if (/^681[A|a]1[A|a]687302050200001701/.test(hexStr)) {
            return TelenotMsgType.COM_FAULT
        }

        // System messages
        if (/^68[0-9A-Fa-f]{4}687302[0-9A-Fa-f]{2}[0-9A-Fa-f]{4}([F|f]{4})0153.*16$/.test(hexStr)) {
            return TelenotMsgType.RESTART
        }
        if (/^68..68730/.test(hexStr)) {
            return TelenotMsgType.SEND_NDAT
        }

        return null
    }

    /**
     * Publishes to MQTT topics and logs success or error.
     * @param {string} topic - The MQTT topic.
     * @param {string} message - The message to publish.
     * @returns {Promise<void>} Resolves when publish is complete.
     */
    publishToMQTT(topic, message) {
        if (topic === config.Connection.mqttConfig.stateTopic) {
            this.telenot.stateManager?.recordAlarmState(message)
        }
        if (this.telenot.mqttHandler.queuePublish) {
            this.telenot.mqttHandler.queuePublish(
                topic,
                message,
                { retain: true },
                () => this.logger.debug(`Published '${message}' to ${topic}`),
                (error) => this.logger.error(`Failed to publish to ${topic}: ${error}`),
            )
            return Promise.resolve()
        }
        return this.publications.add(topic, () =>
            this.telenot.mqttHandler
                .publish(topic, message, { retain: true })
                .then(() => this.logger.debug(`Published '${message}' to ${topic}`))
                .catch((error) => this.logger.error(`Failed to publish to ${topic}: ${error}`)),
        )
    }

    /**
     * Parses and responds to received data.
     * @param {string} hexStr - Hexadecimal string representation of data.
     * @param {Buffer} hex - Raw data buffer.
     * @returns {Buffer|null} Response to send back, or null if no response is needed.
     */
    async parseData(hexStr, hex) {
        if (!isValidFrame(hex)) {
            return null
        }
        const msgType = this.getMsgType(hexStr)
        if (this.telenot.native?.usesNativeAlarm && [5, 6, 7, 8].includes(msgType)) {
            return CONF_ACK
        }
        this.logger.debug(`Parsed msgType: ${msgType} (${MSG_TYPE_NAME[msgType] || 'UNKNOWN'})`)

        switch (msgType) {
            case TelenotMsgType.SEND_NORM:
                return CONF_ACK

            case TelenotMsgType.CONF_ACK:
                this.logger.debug('Confirmation ACK received.')
                SocketHandler.readyToSendData.set(false)
                return CONF_ACK

            case TelenotMsgType.MP:
                this.telenot.decodeHex(hex, config.Telenot?.MELDEGRUPPEN?.name)
                return CONF_ACK

            case TelenotMsgType.SB:
                this.telenot.decodeHex(hex, config.Telenot?.MELDEBEREICHE?.name)
                SocketHandler.readyToSendData.set(true)
                return CONF_ACK

            case TelenotMsgType.SYS_INT_ARMED:
                const stateToPublish = this.virtualStateHandler.mapToExternalState('armed_home')
                this.publishToMQTT(config.Connection.mqttConfig.stateTopic, stateToPublish)
                this.publishToMQTT(
                    `${config.Connection.mqttConfig.diagnosticsTopic}/state`,
                    JSON.stringify({
                        state: stateToPublish,
                        internalState: 'armed_home',
                        timestamp: new Date().toISOString(),
                        isVirtualMode: stateToPublish === 'armed_night',
                        virtualType: stateToPublish === 'armed_night' ? 'night_mode' : null,
                    }),
                )
                return CONF_ACK

            case TelenotMsgType.SYS_DISARMED:
                this.virtualStateHandler.resetVirtualModes()
                this.publishToMQTT(config.Connection.mqttConfig.stateTopic, 'disarmed')
                this.publishToMQTT(
                    `${config.Connection.mqttConfig.diagnosticsTopic}/state`,
                    JSON.stringify({
                        state: 'disarmed',
                        timestamp: new Date().toISOString(),
                    }),
                )
                return CONF_ACK

            case TelenotMsgType.SYS_EXT_ARMED:
                this.publishToMQTT(config.Connection.mqttConfig.stateTopic, 'armed_away')
                this.publishToMQTT(
                    `${config.Connection.mqttConfig.diagnosticsTopic}/state`,
                    JSON.stringify({
                        state: 'armed_away',
                        timestamp: new Date().toISOString(),
                        type: 'external',
                    }),
                )
                return CONF_ACK

            case TelenotMsgType.ALARM:
                this.publishToMQTT(config.Connection.mqttConfig.stateTopic, 'triggered')
                this.publishToMQTT(
                    `${config.Connection.mqttConfig.diagnosticsTopic}/alarm`,
                    JSON.stringify({
                        state: 'triggered',
                        timestamp: new Date().toISOString(),
                        type: 'alarm',
                    }),
                )
                return CONF_ACK

            // New message types from Java implementation
            case TelenotMsgType.INTRUSION:
                this.publishToMQTT(
                    `${config.Connection.mqttConfig.diagnosticsTopic}/intrusion`,
                    JSON.stringify({
                        state: 'triggered',
                        timestamp: new Date().toISOString(),
                        type: 'intrusion',
                    }),
                )
                return CONF_ACK

            case TelenotMsgType.BATTERY_MALFUNCTION:
                this.publishToMQTT(
                    `${config.Connection.mqttConfig.diagnosticsTopic}/battery`,
                    JSON.stringify({
                        state: 'malfunction',
                        timestamp: new Date().toISOString(),
                    }),
                )
                return CONF_ACK

            case TelenotMsgType.POWER_OUTAGE:
                this.publishToMQTT(
                    `${config.Connection.mqttConfig.diagnosticsTopic}/power`,
                    JSON.stringify({
                        state: 'outage',
                        timestamp: new Date().toISOString(),
                    }),
                )
                return CONF_ACK

            case TelenotMsgType.OPTICAL_FLASHER_MALFUNCTION:
                this.publishToMQTT(
                    `${config.Connection.mqttConfig.diagnosticsTopic}/flasher`,
                    JSON.stringify({
                        state: 'malfunction',
                        timestamp: new Date().toISOString(),
                    }),
                )
                return CONF_ACK

            case TelenotMsgType.HORN_1_MALFUNCTION:
            case TelenotMsgType.HORN_2_MALFUNCTION:
                const hornNumber = msgType === TelenotMsgType.HORN_1_MALFUNCTION ? 1 : 2
                this.publishToMQTT(
                    `${config.Connection.mqttConfig.diagnosticsTopic}/horn${hornNumber}`,
                    JSON.stringify({
                        state: 'malfunction',
                        timestamp: new Date().toISOString(),
                    }),
                )
                return CONF_ACK

            case TelenotMsgType.COM_FAULT:
                this.publishToMQTT(
                    `${config.Connection.mqttConfig.diagnosticsTopic}/communication`,
                    JSON.stringify({
                        state: 'fault',
                        timestamp: new Date().toISOString(),
                    }),
                )
                return CONF_ACK

            case TelenotMsgType.RESTART:
                this.logger.info('System restart detected')
                this.publishToMQTT(
                    `${config.Connection.mqttConfig.diagnosticsTopic}/restart`,
                    JSON.stringify({
                        state: 'restart',
                        timestamp: new Date().toISOString(),
                    }),
                )
                return CONF_ACK

            default:
                if (this.logger && config.Discover) {
                    this.logger.discover('--- Discovery Detection ---')
                    this.logger.discover(`Unknown Message Type: ${hexStr}`)
                } else {
                    this.logger.warn(`Unknown Message Type: ${hexStr}`)
                }
                return CONF_ACK
        }
    }

    async routeNativePacket(packet) {
        // Route per record: a native response must neither fall through to raw
        // legacy INVALID logging nor hide cyclic status in the same frame.
        const legacy = this.telenot.native.legacyConfigured
        for (const record of packet.records.filter(record => record.kind === 'unknown')) {
            this.logger.warn(`Unknown native record: type=${addressHex(record.type).slice(2)} bytes=${record.raw.length}`)
        }
        if (packet.kind !== 'data') {
            return
        }
        for (let index = 0; index < packet.records.length; index++) {
            const record = packet.records[index]
            if (record.kind === 'block') {
                if (record.occupancy) {
                    continue
                }
                const supported = record.device === 0 || record.ext === 1 && record.device === 0x10
                if (![1, 2].includes(record.ext) || !supported) {
                    this.logger.warn(`Unsupported native cyclic namespace: device=${addressHex(record.device).slice(2)} ext=${addressHex(record.ext).slice(2)}`)
                    continue
                }
                if (legacy) {
                    this.routeLegacyBlock(packet, record)
                }
            } else if (record.kind === 'area') {
                if (record.ext !== 0x73 || ![0, 1].includes(record.device)) {
                    this.logger.warn('Unsupported native text namespace')
                }
            } else if (record.kind === 'message' && legacy) {
                const records = [record]
                // Preserve the legacy event's own auxiliary records, never names
                // belonging to a different addressed record in a mixed frame.
                while (['time', 'text', 'ident'].includes(packet.records[index + 1]?.kind)) {
                    records.push(packet.records[++index])
                }
                const frame = encodeFrame([packet.control, packet.address,
                    ...records.flatMap(r => [r.raw.length, r.type, ...r.raw])])
                const hex = frame.toString('hex')
                if (this.getMsgType(hex) === TelenotMsgType.INVALID) {
                    this.logger.warn(`Unhandled native message: code=${addressHex(record.code).slice(2)}`)
                } else {
                    await this.parseData(hex, frame)
                }
            }
        }
    }

    routeLegacyBlock(packet, record) {
        const content = record.ext === 1 ? config.Telenot?.MELDEGRUPPEN : config.Telenot?.MELDEBEREICHE
        if (!content) {
            return
        }
        const base = record.ext === 1 ? 0 : 0x500
        if (record.address === base) {
            const frame = encodeFrame([packet.control, packet.address, record.raw.length, record.type, ...record.raw])
            this.telenot.decodeHex(frame, content.name)
        } else if (record.address >= base && (record.address - base) % 8 === 0) {
            // Static offsets include the historical header bytes. Translate only
            // covered bytes for split blocks; never pad missing state with zeroes.
            const start = (record.address - base) / 8 + 12 - content.offset
            const bytes = new Map([...record.bits].map((value, i) => [start + i, value]).filter(([i]) => i >= 0))
            this.telenot.stateManager.handleStateChange(bytes, content.name, content)
        } else {
            this.logger.warn('Unsupported legacy cyclic block alignment')
        }
        if (record.ext === 2) {
            SocketHandler.readyToSendData.set(true)
        }
    }

    close() {
        this.closed = true
        this.publications.stop()
        this.resetConnection('shutdown')
    }

    resetConnection(reason = 'transport-reset') {
        this.generation++
        this.decoder.reset()
        this.frames.length = 0
        this.telenot.native?.invalidate(reason)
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
            this.frames.push({frame, receipt: this.telenot.native?.receive()})
            this.telenot.mqttHandler.markPanelTraffic?.()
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
                // Every validated frame has historically received this ACK,
                // including valid unknown frames. MQTT never delays it.
                if (this.telenot.native) {
                    let packet
                    try {
                        packet = this.telenot.native.observe(frame, receipt)
                    } catch (error) {
                        this.logger.warn(`Invalid native records: ${error.message}`)
                        packet = {kind: 'unknown', poll: false, records: []}
                    }
                    await this.telenot.native.coordinator.respond(packet, this.telenot.native.discovery)
                    if (!this.closed && generation === this.generation) {
                        await this.routeNativePacket(packet)
                    }
                    continue
                } else {
                    await this.socketManager.sendData(CONF_ACK)
                }
                if (this.closed || generation !== this.generation) {
                    continue
                }
                await this.parseData(frame.toString('hex'), frame)
            } catch (error) {
                this.logger.error(`Error handling data: ${error}`)
            }
        }
    }
}

export default SocketHandler
