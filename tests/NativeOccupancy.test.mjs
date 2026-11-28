import { describe, it, expect } from '@jest/globals'
import Occupancy from '../src/services/native/Occupancy.mjs'
import Discovery from '../src/services/native/Discovery.mjs'
const block = (address, ext, bits, device = 0) => ({kind: 'block', occupancy: true, address, ext, bits: Buffer.from(bits), device})
describe('occupancy coverage', () => {
    it('keeps all occupied bits, uses LSB order, and separates status', () => {
        const o = new Occupancy()
        o.ingest(block(0x100, 0x71, [0xfa]))
        o.ingest(block(0x530, 0x72, [0xfe]))
        expect([...o.points.keys()]).toEqual([0x100, 0x102, 0x530])
        expect(o.points.get(0x530).name).toBeNull()
        expect(o.ingest({...block(0, 1, [0]), occupancy: false})).toBe(false)
        expect(o.authoritative).toBe(false)
    })
    it('proves coverage across many blocks instead of extension presence', () => {
        const o = new Occupancy()
        for (let a = 0; a < 65536; a += 1024) {
            o.ingest(block(a, 0x71, Buffer.alloc(128, 255)))
        }
        o.ingest(block(0x500, 0x72, Buffer.alloc(79, 255)))
        expect(o.authoritative).toBe(false)
        o.ingest(block(0x778, 0x72, [255]))
        expect(o.authoritative).toBe(true)
    })
    it('diagnoses namespaces and never aliases overlapping inputs/outputs', () => {
        const o = new Occupancy()
        o.ingest(block(0, 0x71, [0], 2))
        expect(o.points.size).toBe(0)
        o.ingest(block(0x500, 0x71, [0xfe]))
        o.ingest(block(0x500, 0x72, [0xfe]))
        expect(o.points.get(0x500).kind).toBe('unsupported_overlap')
        expect(o.authoritative).toBe(false)
    })
    it('bounds attempts when an occupancy namespace is missing', () => {
        const d = new Discovery()
        expect(d.nextRequest(0)).not.toBeNull()
        d.ingest({kind: 'data', records: [block(0, 0x71, [0xfe])]})
        expect(d.nextRequest(3999)).toBeNull()
        expect(d.nextRequest(4000)).toBeNull()
        expect(d.nextRequest(4250)).not.toBeNull()
        expect(d.nextRequest(8500)).toBeNull()
        expect(d.nextRequest(8750)).not.toBeNull()
        expect(d.nextRequest(12750)).toBeNull()
        expect(d.phase).toBe('names')
        expect(d.points.size).toBe(1)
        expect(d.nextRequest(13000)).not.toBeNull()
    })
})

it('F16 reports synthetic observed ranges without treating their sizes as protocol bounds', () => {
    const o = new Occupancy()
    o.ingest(block(0x100, 0x71, Buffer.alloc(34, 255)))
    o.ingest(block(0x300, 0x71, Buffer.alloc(34, 255)))
    o.ingest(block(0x500, 0x72, Buffer.alloc(60, 255)))
    o.ingest(block(0x500, 0x72, Buffer.alloc(60, 255)))
    expect(o.summary()).toMatchObject({inputs: 544, outputs: 480, authoritative: false,
        returned: {inputs: {bits: 544, ranges: ['0100-020F', '0300-040F'], rangesTruncated: false},
            outputs: {bits: 480, ranges: ['0500-06DF']}}})
    expect(o.points.size).toBe(0)
    o.ingest(block(0x780, 0x72, [255]))
    expect(o.summary().returned.outputs.bits).toBe(488)
    expect(o.summary().accepted.outputs.bits).toBe(480)
    expect(o.authoritative).toBe(false)
})

it('F16 caps range diagnostics and logs only block headers during a pending occupancy request', () => {
    const headers = []
    const d = new Discovery({coverageBlock: b => headers.push(b)})
    const packet = {kind: 'data', records: [block(0x100, 0x71, [0xff])]}
    d.ingest(packet)
    expect(headers).toEqual([])
    d.nextRequest(0)
    d.ingest(packet, 1)
    expect(headers).toEqual([{generation: 1, attempt: 1, device: 0, ext: 0x71, base: 0x100,
        bytes: 1, end: 0x107, accepted: true}])
    for (let i = 0; i < 40; i++) d.occupancy.ingest(block(0x1000 + i * 16, 0x71, [255]))
    expect(d.occupancy.summary().returned.inputs.ranges).toHaveLength(32)
    expect(d.occupancy.summary().returned.inputs.rangesTruncated).toBe(true)
})

it('F24 finishes acquisition after both well-formed namespaces and quiet, independently of deletion authority', () => {
    const d = new Discovery()
    d.nextRequest(0)
    d.ingest({kind: 'data', records: [block(0x100, 0x71, [254]), block(0x500, 0x72, [254])]}, 0)
    // A later split block extends collection instead of being dropped at the
    // first reply's fixed deadline. No installation-specific sizes are assumed.
    d.ingest({kind: 'data', records: [block(0x200, 0x71, [254])]}, 3900)
    expect(d.nextRequest(4000)).toBeNull()
    expect(d.phase).toBe('occupancy')
    expect(d.nextRequest(7899)).toBeNull()
    expect(d.nextRequest(7900)).toBeNull()
    expect(d.phase).toBe('names')
    expect(d.attempts).toBe(1)
    expect(d.points.size).toBe(3)
    expect(d.occupancy.authoritative).toBe(false)
    expect(d.nextRequest(8150)).not.toBeNull()
    expect(d.pending.kind).toBe('text')
    expect(d.attempts).toBe(1)
})

it('F24 retains bounded retries for conflicting occupancy without dropping occupied points', () => {
    const d = new Discovery()
    let now = 0
    for (let attempt = 0; attempt < 3; attempt++) {
        expect(d.nextRequest(now)).not.toBeNull()
        d.ingest({kind: 'data', records: [block(0x100, 0x71, [254]), block(0x500, 0x72, [254])]}, now)
        d.ingest({kind: 'data', records: [block(0x100, 0x71, [255])]}, now)
        now += 4000
        expect(d.nextRequest(now)).toBeNull()
        now += 250
    }
    expect(d.attempts).toBe(3)
    expect(d.phase).toBe('names')
    expect(d.points.has(0x100)).toBe(true)
    expect(d.occupancy.authoritative).toBe(false)
})

it('F24 does not complete acquisition from unsolicited, wrong-device or expired occupancy replies', () => {
    const d = new Discovery()
    const valid = {kind: 'data', records: [block(0x100, 0x71, [255]), block(0x500, 0x72, [255])]}
    d.ingest(valid, 0)
    expect(d.points.size).toBe(0)
    d.nextRequest(0)
    d.ingest({kind: 'data', records: [block(0x100, 0x71, [255], 2), block(0x500, 0x72, [255])]}, 0)
    d.ingest(valid, 4001)
    d.nextRequest(4001)
    expect(d.phase).toBe('occupancy')
    expect(d.attempts).toBe(1)
    d.nextRequest(4251)
    expect(d.attempts).toBe(2)
})

it('F24 caps a never-quiet collection window and cannot let duplicate blocks stall acquisition forever', () => {
    const d = new Discovery()
    let start = 0
    for (let attempt = 0; attempt < 3; attempt++) {
        d.nextRequest(start)
        for (let delay = 0; delay < 12000; delay += 3000) {
            d.ingest({kind: 'data', records: [block(0x100, 0x71, [255]), block(0x500, 0x72, [255])]}, start + delay)
            expect(d.nextRequest(start + delay + 1)).toBeNull()
        }
        d.nextRequest(start + 12000)
        start += 12250
    }
    expect(d.attempts).toBe(3)
    expect(d.phase).toBe('complete')
    expect(d.occupancy.authoritative).toBe(false)
})
