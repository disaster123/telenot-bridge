import { encodeQuery } from './Protocol.mjs'
import Occupancy from './Occupancy.mjs'

export default class Discovery {
    constructor({ changed = () => {}, diagnose = () => {} } = {}) {
        this.changed = changed
        this.diagnose = diagnose
        this.generation = 0
        this.reset()
    }

    reset() {
        this.generation++
        this.occupancy = new Occupancy(this.diagnose)
        this.phase = 'occupancy'
        this.attempts = 0
        this.pending = null
        this.notBefore = 0
        this.changed()
    }

    get points() {
        return this.occupancy.points
    }

    nextRequest(now) {
        if (this.pending && now >= this.pending.deadline) {
            this.pending = null
            if (this.phase === 'occupancy' && (this.occupancy.authoritative || this.attempts >= 3)) {
                this.phase = 'complete'
                this.changed()
            }
        }
        if (this.pending || now < this.notBefore || this.phase !== 'occupancy') {
            return null
        }
        this.attempts++
        this.pending = { kind: 'occupancy', generation: this.generation, deadline: now + 4000 }
        this.changed()
        return encodeQuery()
    }

    ingest(packet) {
        if (packet.kind !== 'data' || this.pending?.generation !== this.generation) {
            return
        }
        if (this.pending.kind === 'occupancy') {
            for (const record of packet.records) {
                if (record.kind === 'block' && record.occupancy) {
                    this.occupancy.ingest(record)
                    this.changed()
                }
            }
        }
    }

    preempt(now) {
        // A control owns all ambiguous ACK/error replies during the quiet window.
        // Keep occupancy already proven, but never pair text across a collision.
        this.pending = null
        this.notBefore = now + 4000
    }
}
