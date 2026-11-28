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

// No capture proves an input ceiling. Only coverage of the entire 16-bit input
// namespace can authorize deletion; receiving one input/output block cannot.
export default class Occupancy {
    constructor(diagnose = () => {}) {
        this.diagnose = diagnose
        this.coverage = new Map([[0x71, new Map()], [0x72, new Map()]])
        this.returned = new Map([[0x71, new Set()], [0x72, new Set()]])
        this.points = new Map()
        this.conflicted = false
    }

    ingest(block) {
        if (!block.occupancy) {
            return false
        }
        if (block.device !== 0) {
            this.conflicted = true
            this.diagnose('unsupported-occupancy-device')
            return false
        }
        const coverage = this.coverage.get(block.ext)
        eachBit(block, (address, rawBit) => {
            this.returned.get(block.ext).add(address)
            if (block.ext === 0x72 && (address < 0x500 || address >= 0x780)) {
                if (!rawBit) {
                    this.conflicted = true
                    this.diagnose('unsupported-output-address')
                }
                return
            }
            const previous = coverage.get(address)
            if (previous !== undefined && previous !== rawBit) {
                this.conflicted = true
                this.diagnose('inconsistent-occupancy')
            }
            coverage.set(address, rawBit)
            if (!rawBit) {
                const existing = this.points.get(address)
                if (existing && existing.ext !== block.ext) {
                    this.conflicted = true
                    existing.kind = 'unsupported_overlap'
                    this.diagnose('overlapping-input-output-address')
                    return
                }
                if (!existing) {
                    this.points.set(address, { address, addressHex: addressHex(address), device: 0,
                        ext: block.ext, kind: pointKind(address, block.ext), name: null, nameStatus: 'pending',
                        areas: null, mb: null, rawName: null })
                }
            }
        })
        return true
    }

    get authoritative() {
        return !this.conflicted && this.coverage.get(0x71).size === 65536 && this.coverage.get(0x72).size === 640
    }

    summary() {
        return { inputs: this.coverage.get(0x71).size, outputs: this.coverage.get(0x72).size,
            authoritative: this.authoritative, conflicted: this.conflicted,
            returned: { inputs: coverageRanges(this.returned.get(0x71)),
                outputs: coverageRanges(this.returned.get(0x72)) },
            accepted: { inputs: coverageRanges(this.coverage.get(0x71).keys()),
                outputs: coverageRanges(this.coverage.get(0x72).keys()) } }
    }
}
