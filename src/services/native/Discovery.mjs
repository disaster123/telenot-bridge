import { encodeQuery, addressHex } from './Protocol.mjs'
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
        this.totalAttempts = 0
        this.recoveryRound = 0
        this.recoveryAt = null
        this.candidate = null
        this.pending = null
        this.notBefore = 0
        this.names = []
        this.nameAttempts = new Map()
        this.errorCounts = { correlated: 0, unattributed: 0, timeouts: 0 }
        this.changed()
    }

    get points() {
        return this.occupancy.points
    }

    finishOccupancy(now = Date.now()) {
        (this.candidate ?? this.occupancy).closed = true
        if (this.candidate) {
            const previous = this.points
            this.occupancy = this.candidate
            this.candidate = null
            this.occupancy.carryForward(previous)
            this.nameAttempts.clear()
            for (const point of this.points.values()) {
                if (['timeout', 'error'].includes(point.nameStatus)) { point.nameStatus = 'pending' }
                const prior = previous.get(point.address)
                if (!point.occupancyConflict && point.kind !== 'unsupported_overlap' && prior &&
                    !prior.occupancyConflict && prior.kind === point.kind && prior.ext === point.ext &&
                    ['known', 'blank'].includes(prior.nameStatus)) {
                    for (const field of ['name', 'nameStatus', 'rawName', 'areas', 'mb', 'areaDevice']) {
                        if (prior[field] !== undefined) { point[field] = prior[field] }
                    }
                }
            }
        }
        const incomplete = this.occupancy.received.size !== 2 || this.occupancy.conflicted
        this.recoveryAt = incomplete && this.recoveryRound < 2 ? now + 30000 * (this.recoveryRound + 1) : null
        if (incomplete) {
            this.diagnose(this.recoveryAt === null ? 'occupancy-recovery-exhausted: safe partial inventory retained' :
                `occupancy-recovery-scheduled round=${this.recoveryRound + 1} backoff_ms=${30000 * (this.recoveryRound + 1)}`)
        }
        this.phase = 'names'
        this.names = [...this.points.values()].filter(point => !point.occupancyConflict && point.kind !== 'unsupported_overlap' && point.nameStatus === 'pending').map(point => point.address).sort((a, b) => a - b)
        this.changed()
    }

    advance(now) {
        const collection = this.candidate ?? this.occupancy
        const occupancyReady = this.pending?.kind === 'occupancy' && !this.pending.aborted &&
            this.pending.seen.size === 2 && !collection.conflicted &&
            now - this.pending.lastBlockAt >= 4000
        if (this.pending && (occupancyReady || now >= this.pending.deadline)) {
            const expired = this.pending
            this.pending = null
            if (expired.kind === 'occupancy' && (occupancyReady || this.attempts >= 3)) {
                this.finishOccupancy(now)
            } else if (expired.kind === 'text' && this.nameAttempts.get(expired.address) >= 2) {
                this.points.get(expired.address).nameStatus = 'timeout'
                this.errorCounts.timeouts++
                this.names.shift()
                this.changed()
            }
            // Bounded backoff is driven by genuine polls, never a wire polling timer.
            this.notBefore = now + 250
        }
        if (!this.pending && this.recoveryAt !== null && now >= this.recoveryAt) {
            this.recoveryRound++
            this.recoveryAt = null
            this.candidate = new Occupancy(this.diagnose)
            // Keep current observations and the prior point set during collection,
            // but freeze all absence work until independently fresh evidence closes.
            this.occupancy.closed = false
            this.phase = 'occupancy'
            this.attempts = 0
            this.diagnose(`occupancy-recovery-started round=${this.recoveryRound}`)
            this.changed()
        }
        if (!this.pending && this.phase === 'names' && !this.names.length) {
            this.phase = 'complete'
            this.changed()
        }
    }

    nextRequest(now) {
        this.advance(now)
        if (this.pending || now < this.notBefore || this.phase === 'complete') {
            return null
        }
        if (this.phase === 'occupancy') {
            this.attempts++
            this.totalAttempts++
            this.pending = { kind: 'occupancy', generation: this.generation, deadline: now + 4000,
                maxDeadline: now + 12000, seen: new Set(), lastBlockAt: null }
            this.changed()
            return encodeQuery()
        }
        const address = this.names[0]
        if (address === undefined) {
            this.phase = 'complete'
            this.changed()
            return null
        }
        if ((this.points.get(address).kind === 'unsupported_overlap' || this.points.get(address).occupancyConflict)) {
            this.points.get(address).nameStatus = 'unsupported'
            this.names.shift()
            this.changed()
            return null
        }
        if ((this.nameAttempts.get(address) ?? 0) >= 2) {
            this.points.get(address).nameStatus = 'timeout'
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

    ingestErrors(packet, now) {
        const errors = packet.records.filter(record => record.kind === 'error')
        if (!errors.length) {
            return false
        }
        const pending = this.pending
        const exclusive = packet.kind === 'data' && pending?.kind === 'text' &&
            pending.generation === this.generation && !pending.aborted && now < pending.deadline
        const anchors = packet.records.filter(record => ['area', 'query'].includes(record.kind))
        const anchor = anchors[0]
        const clean = packet.records.every(record => ['area', 'query', 'error', 'time', 'ident'].includes(record.kind))
        const matched = exclusive && clean && anchors.length === 1 && errors.length === 1 &&
            anchor.address === pending.address && anchor.ext === pending.ext && errors[0].device === pending.device &&
            (anchor.kind === 'area' ? [0, 1].includes(anchor.device) : anchor.device === pending.device && anchor.queryType === 0x0c)
        if (matched) {
            // A matching address anchor is required even in an exclusive slot.
            // Bare errors have no identity and may be delayed control rejections.
            const point = this.points.get(pending.address)
            point.nameStatus = 'error'
            this.errorCounts.correlated++
            this.pending = null
            this.names.shift()
            this.notBefore = now + 250
            this.changed()
            return true
        }
        for (const error of errors) {
            this.errorCounts.unattributed++
            const meaning = error.code === 0x19 ? 'NichtBelegt' : error.code === 0x18 ? 'FunktionNichtMoeglich' : 'unknown'
            this.diagnose(`unattributed-panel-error code=${addressHex(error.code).slice(2)} meaning=${meaning} context=${exclusive ? 'pending-text' : 'nonexclusive'}`)
        }
        return true
    }

    ingest(packet, now = 0) {
        if (this.ingestErrors(packet, now)) {
            return
        }
        if (packet.kind !== 'data' || this.pending?.generation !== this.generation || this.pending.aborted || now >= this.pending.deadline) {
            return
        }
        if (this.pending.kind === 'occupancy') {
            for (const record of packet.records) {
                if (record.kind === 'block' && record.occupancy) {
                    const accepted = (this.candidate ?? this.occupancy).ingest(record)
                    if (accepted) {
                        this.pending.seen.add(record.ext)
                        this.pending.lastBlockAt = now
                        // Collect split/duplicate blocks until quiet, with a finite
                        // attempt cap if the panel never stops returning blocks.
                        this.pending.deadline = Math.min(this.pending.maxDeadline, now + 4000)
                    }
                    this.coverageBlock({ generation: this.generation, attempt: this.attempts,
                        device: record.device, ext: record.ext, base: record.address,
                        bytes: record.bits.length, end: record.address + record.bits.length * 8 - 1, accepted })
                    this.changed()
                }
            }
            return
        }
        if (packet.records.some(r => r.kind === 'message')) {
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
