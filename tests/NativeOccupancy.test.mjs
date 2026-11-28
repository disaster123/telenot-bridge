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
    it('bounds attempts and waits for multi-block replies', () => {
        const d = new Discovery()
        expect(d.nextRequest(0)).not.toBeNull()
        d.ingest({kind: 'data', records: [block(0, 0x71, [0xfe]), block(0x500, 0x72, [0xfe])]})
        expect(d.nextRequest(3999)).toBeNull()
        expect(d.nextRequest(4000)).toBeNull()
        expect(d.nextRequest(4250)).not.toBeNull()
        expect(d.nextRequest(8500)).toBeNull()
        expect(d.nextRequest(8750)).not.toBeNull()
        expect(d.nextRequest(12750)).toBeNull()
        expect(d.phase).toBe('names')
        expect(d.points.size).toBe(2)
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
