import { ACK, addressHex } from './Protocol.mjs'

// One owner for every native-mode transport write. Controls retain their historical
// immediate-send semantics, but reserve a response window from discovery.
export default class TransmitCoordinator {
    constructor(transport, { now = Date.now, diagnose = () => {}, onControl = () => {}, onPoll = () => {}, allowDiscovery = () => true, onDiscoverySent = () => {}, onControlSent = () => {} } = {}) {
        this.transport = transport
        this.now = now
        this.diagnose = diagnose
        this.onControl = onControl
        this.onPoll = onPoll
        this.allowDiscovery = allowDiscovery
        this.onDiscoverySent = onDiscoverySent
        this.onControlSent = onControlSent
        this.needsStatusPoll = false
        this.queue = []
        this.writing = false
        this.generation = 0
        this.blockedUntil = 0
        this.closed = false
    }

    control(bytes) {
        if (this.closed || !this.transport.getConnectionStatus()) {
            return Promise.reject(new Error('Transport unavailable'))
        }
        this.onControl()
        this.blockedUntil = this.now() + 4000
        return this.write(bytes, true)
    }

    respond(packet, discovery) {
        for (const error of packet.records?.filter(record => record.kind === 'error') ?? []) {
            this.diagnose(`panel-error code=${addressHex(error.code).slice(2)} device=${addressHex(error.device).slice(2)}`)
        }
        if (packet.kind === 'ack' || packet.kind === 'nak') {
            // Normal ACKs are routine traffic, not diagnostics. Embedded errors
            // and NAKs remain visible without resolving an ambiguous transaction.
            if (packet.kind === 'nak') {
                this.diagnose('nak')
            }
            return Promise.resolve()
        }
        let bytes = ACK
        let queryKind = null
        if (packet.poll) {
            const now = this.now()
            discovery?.advance?.(now)
            let query = false
            if (this.needsStatusPoll) {
                // The next genuine poll belongs to normal status traffic even if
                // a fast name reply already made another query eligible.
                this.needsStatusPoll = false
            } else if (now >= this.blockedUntil && !this.queue.some((q) => q.control)) {
                // Gate before nextRequest: blocked polls must not create pending
                // requests, increment attempts, or consume an address.
                const request = this.allowDiscovery(discovery, now) ? discovery?.nextRequest(now) : null
                if (request) {
                    bytes = request
                    query = true
                    queryKind = discovery?.pending?.kind ?? 'text'
                    this.needsStatusPoll = true
                }
            }
            this.onPoll({query})
        } else if (packet.kind === 'unknown' || packet.kind === 'poll' && !packet.poll) {
            this.diagnose('unsupported-control')
        }
        return this.write(bytes, false, queryKind ? () => this.onDiscoverySent(queryKind, this.now()) : null)
    }

    write(bytes, control = false, onSend = null) {
        if (this.closed || this.queue.length >= 128) {
            return Promise.reject(new Error('Transmit queue closed or full'))
        }
        return new Promise((resolve, reject) => {
            const entry = { bytes, control, onSend, resolve, reject, generation: this.generation }
            // Never reorder an already selected poll response; it owns that poll slot.
            this.queue.push(entry)
            this.drain()
        })
    }

    async drain() {
        if (this.writing) {
            return
        }
        this.writing = true
        while (this.queue.length) {
            const entry = this.queue.shift()
            if (entry.generation !== this.generation || this.closed) {
                entry.reject(new Error('Transport generation changed'))
                continue
            }
            try {
                if (entry.control) {
                    this.blockedUntil = this.now() + 4000
                    this.onControlSent(this.now())
                }
                entry.onSend?.()
                this.active = entry
                await Promise.race([
                    this.transport.sendData(entry.bytes),
                    new Promise((resolve, reject) => { entry.cancel = reject }),
                ])
                if (entry.generation !== this.generation) {
                    throw new Error('Transport generation changed')
                }
                entry.resolve()
            } catch (error) {
                entry.reject(error)
            } finally {
                if (this.active === entry) {
                    this.active = null
                }
            }
        }
        this.writing = false
    }

    reset() {
        this.generation++
        this.blockedUntil = 0
        this.needsStatusPoll = false
        this.active?.cancel?.(new Error('Transport generation changed'))
        for (const entry of this.queue.splice(0)) {
            entry.reject(new Error('Transport generation changed'))
        }
    }

    close() {
        this.closed = true
        this.reset()
    }
}
