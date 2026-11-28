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
