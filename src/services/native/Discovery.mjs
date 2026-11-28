import { encodeQuery } from './Protocol.mjs'
import Occupancy from './Occupancy.mjs'

export default class Discovery {
    constructor({ changed = () => {}, diagnose = () => {}, coverageBlock = () => {} } = {}) {
        this.changed = changed
        this.diagnose = diagnose
        this.coverageBlock = coverageBlock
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
        this.names = []
        this.nameAttempts = new Map()
        this.changed()
    }

    get points() {
        return this.occupancy.points
    }

    finishOccupancy() {
        this.phase = 'names'
        this.names = [...this.points.keys()].sort((a, b) => a - b)
        this.changed()
    }

    nextRequest(now) {
        if (this.pending && now >= this.pending.deadline) {
            const expired = this.pending
            this.pending = null
            if (expired.kind === 'occupancy' && (this.occupancy.authoritative || this.attempts >= 3)) {
                this.finishOccupancy()
            } else if (expired.kind === 'text' && this.nameAttempts.get(expired.address) >= 2) {
                this.points.get(expired.address).nameStatus = 'timeout'
                this.names.shift()
                this.changed()
            }
            // Bounded backoff is driven by genuine polls, never a wire polling timer.
            this.notBefore = now + 250
        }
        if (this.pending || now < this.notBefore || this.phase === 'complete') {
            return null
        }
        if (this.phase === 'occupancy') {
            this.attempts++
            this.pending = { kind: 'occupancy', generation: this.generation, deadline: now + 4000 }
            this.changed()
            return encodeQuery()
        }
        const address = this.names[0]
        if (address === undefined) {
            this.phase = 'complete'
            this.changed()
            return null
        }
        if (this.points.get(address).kind === 'unsupported_overlap') {
            this.points.get(address).nameStatus = 'unsupported'
            this.names.shift()
            this.changed()
            return null
        }
        this.nameAttempts.set(address, (this.nameAttempts.get(address) ?? 0) + 1)
        this.pending = { kind: 'text', address, device: 0, ext: 0x73,
            generation: this.generation, deadline: now + 4000 }
        this.changed()
        return encodeQuery(address)
    }

    ingest(packet, now = 0) {
        if (packet.kind !== 'data' || this.pending?.generation !== this.generation || this.pending.aborted || now >= this.pending.deadline) {
            return
        }
        if (this.pending.kind === 'occupancy') {
            for (const record of packet.records) {
                if (record.kind === 'block' && record.occupancy) {
                    const accepted = this.occupancy.ingest(record)
                    this.coverageBlock({ generation: this.generation, attempt: this.attempts,
                        device: record.device, ext: record.ext, base: record.address,
                        bytes: record.bits.length, end: record.address + record.bits.length * 8 - 1, accepted })
                    this.changed()
                }
            }
            return
        }
        // An error has no address/query identity. Never let a late command error
        // resolve a text request. Occupancy remains authoritative for that point.
        if (packet.records.some(r => r.kind === 'error' || r.kind === 'message')) {
            this.diagnose('ambiguous-discovery-response')
            return
        }
        let area = null
        for (const record of packet.records) {
            if (record.kind === 'area') {
                // The reference complex response carries area 1 in this byte;
                // devices/areas beyond the verified 0/1 namespace are unsupported.
                area = record.address === this.pending.address && record.ext === this.pending.ext
                    && [0, 1].includes(record.device) ? record : null
                if (!area) {
                    this.diagnose('unmatched-text-address-or-namespace')
                }
            } else if (record.kind === 'text' && area) {
                const point = this.points.get(area.address)
                Object.assign(point, { name: record.text || null, nameStatus: record.text ? 'known' : 'blank',
                    areas: area.areas, mb: area.mb, rawName: record.raw.toString('hex'), areaDevice: area.device })
                this.pending = null
                this.names.shift()
                this.notBefore = now + 250
                this.changed()
                return
            } else if (record.kind !== 'time') {
                area = null
            }
        }
    }

    preempt(now) {
        // A control owns all ambiguous ACK/error replies during the quiet window.
        // Keep occupancy already proven, but never pair text across a collision.
        if (this.pending) {
            this.pending.aborted = true
            this.pending.deadline = now + 4000
        }
        this.notBefore = now + 4000
    }
}
