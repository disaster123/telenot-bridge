import { eachBit, addressHex, pointKind } from './Protocol.mjs'

// Bounded, inclusive ranges describe observed coverage, never a panel-wide limit.
export function coverageRanges(addresses, limit = 32) {
    const sorted = [...addresses].sort((a, b) => a - b)
    const ranges = []
    for (const address of sorted) {
        const last = ranges.at(-1)
        if (last && address <= last[1] + 1) {
            last[1] = Math.max(last[1], address)
        } else {
            ranges.push([address, address])
        }
    }
    return { bits: sorted.length, ranges: ranges.slice(0, limit).map(([start, end]) =>
        `${addressHex(start)}-${addressHex(end)}`), rangesTruncated: ranges.length > limit }
}

// Fresh coverage proves individual absence. Full namespace coverage is needed
// to mark the collection authoritative.
export default class Occupancy {
    constructor(diagnose = () => {}) {
        this.diagnose = diagnose
        this.coverage = new Map([[0x71, new Map()], [0x72, new Map()]])
        this.returned = new Map([[0x71, new Set()], [0x72, new Set()]])
        this.points = new Map()
        this.freshConflicted = false
        this.historicalOverlaps = new Set()
        this.historicalConflicts = new Map()
        this.closed = false
        this.version = 0
        this.received = new Set()
        this.conflicts = new Map([[0x71, new Set()], [0x72, new Set()]])
        this.unsupported = new Map([[0x71, new Set()], [0x72, new Set()]])
    }

    ingest(block) {
        if (!block.occupancy) {
            return false
        }
        if (block.device !== 0) {
            this.freshConflicted = true
            this.diagnose('unsupported-occupancy-device')
            eachBit(block, address => {
                this.unsupported.get(block.ext)?.add(address)
                const point = this.points.get(address)
                if (point) { this.invalidatePoint(point) }
            })
            this.version++
            return false
        }
        const coverage = this.coverage.get(block.ext)
        if (!coverage) { return false }
        this.received.add(block.ext)
        this.version++
        eachBit(block, (address, rawBit) => {
            this.returned.get(block.ext).add(address)
            if (block.ext === 0x72 && (address < 0x500 || address >= 0x780)) {
                if (!rawBit) {
                    this.freshConflicted = true
                    this.diagnose('unsupported-output-address')
                }
                return
            }
            const previous = coverage.get(address)
            if (previous !== undefined && previous !== rawBit) {
                this.freshConflicted = true
                this.diagnose('inconsistent-occupancy')
                this.conflicts.get(block.ext).add(address)
            }
            coverage.set(address, rawBit)
            if (!rawBit) {
                const existing = this.points.get(address)
                if (existing && existing.ext !== block.ext) {
                    this.freshConflicted = true
                    existing.kind = 'unsupported_overlap'
                    this.conflicts.get(0x71).add(address)
                    this.conflicts.get(0x72).add(address)
                    this.invalidatePoint(existing)
                    this.diagnose('overlapping-input-output-address')
                    return
                }
                if (!existing) {
                    this.points.set(address, { address, addressHex: addressHex(address), device: 0,
                        ext: block.ext, kind: pointKind(address, block.ext), name: null, nameStatus: 'pending',
                        areas: null, mb: null, rawName: null })
                }
            }
            if (this.isConflicted(address, block.ext)) {
                const point = this.points.get(address)
                if (point) { this.invalidatePoint(point) }
            }
        })
        return true
    }

    invalidatePoint(point) {
        Object.assign(point, {occupancyConflict: true, name: null, nameStatus: 'unsupported',
            rawName: null, areas: null, mb: null, areaDevice: null})
    }

    isConflicted(address, ext) {
        const historical = this.historicalConflicts.get(address)
        return this.conflicts.get(ext)?.has(address) || this.unsupported.get(ext)?.has(address) ||
            this.historicalOverlaps.has(address) || (historical !== undefined && historical === ext)
    }

    unoccupied(address, ext) {
        return this.closed && !this.isConflicted(address, ext) && this.coverage.get(ext)?.get(address) === 1
    }

    carryForward(previousPoints) {
        // Keep historical ambiguity separate from fresh contradictions so the
        // next independent collection can resolve either namespace.
        for (const prior of previousPoints.values()) {
            const {address} = prior
            const fresh = this.points.get(address)
            if (fresh?.kind === 'unsupported_overlap') { continue }
            const namespaces = prior.kind === 'unsupported_overlap' ? [0x71, 0x72] : [prior.ext]
            const surviving = namespaces.filter(ext => !this.unoccupied(address, ext))
            if (!surviving.length) { continue }

            const ext = fresh?.ext ?? surviving[0]
            const overlap = surviving.some(namespace => namespace !== ext)
            const point = fresh ?? {...prior, ext, kind: pointKind(address, ext)}
            if (overlap) {
                this.historicalOverlaps.add(address)
                point.kind = 'unsupported_overlap'
            } else if (!fresh && prior.occupancyConflict) {
                // Neither an unambiguous occupied point nor explicit absence
                // resolved the conflict in the surviving namespace.
                this.historicalConflicts.set(address, ext)
            }
            if (overlap || this.isConflicted(address, ext)) { this.invalidatePoint(point) }
            this.points.set(address, point)
        }
        if (this.historicalOverlaps.size) {
            this.diagnose(`carried-occupancy-overlap count=${this.historicalOverlaps.size}`)
        }
        if (this.historicalConflicts.size) {
            this.diagnose(`carried-occupancy-conflict count=${this.historicalConflicts.size}`)
        }
    }

    get conflicted() {
        return this.freshConflicted || this.historicalOverlaps.size > 0 || this.historicalConflicts.size > 0
    }

    get authoritative() {
        return !this.conflicted && this.coverage.get(0x71).size === 65536 && this.coverage.get(0x72).size === 640
    }

    summary() {
        const key = `${this.version}:${this.conflicted}:${this.authoritative}:${this.coverage.get(0x71).size}:${this.coverage.get(0x72).size}:${this.returned.get(0x71).size}:${this.returned.get(0x72).size}`
        if (this.summaryKey === key) { return this.summaryValue }
        this.summaryKey = key
        this.summaryValue = { inputs: this.coverage.get(0x71).size, outputs: this.coverage.get(0x72).size,
            authoritative: this.authoritative, conflicted: this.conflicted,
            returned: { inputs: coverageRanges(this.returned.get(0x71)),
                outputs: coverageRanges(this.returned.get(0x72)) },
            accepted: { inputs: coverageRanges(this.coverage.get(0x71).keys()),
                outputs: coverageRanges(this.coverage.get(0x72).keys()) } }
        return this.summaryValue
    }
}
