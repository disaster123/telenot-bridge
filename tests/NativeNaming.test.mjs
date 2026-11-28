import { describe, it, expect } from '@jest/globals'
import Discovery from '../src/services/native/Discovery.mjs'
import { parseFrame, encodeFrame } from '../src/services/native/Protocol.mjs'
function scanning() {
    const d = new Discovery()
    d.occupancy.ingest({kind: 'block', occupancy: true, device: 0, address: 7, ext: 0x71, bits: Buffer.from([0xfc])})
    d.finishOccupancy()
    d.nextRequest(0)
    return d
}
const reply = (address, text = [65], extra = [], device = 1) => parseFrame(encodeFrame([0x73, 2,
    6, 0x0c, device, address >> 8, address & 255, 0x73, 254, 8, ...extra, text.length, 0x54, ...text]))
describe('correlated text discovery', () => {
    it('accepts time between area and name; keeps duplicates and blank names', () => {
        const d = scanning()
        d.ingest(reply(7, [65], [7, 0x50, 26, 20, 1, 1, 0, 0, 0]), 100)
        expect(d.points.get(7)).toMatchObject({name: 'A', nameStatus: 'known', mb: 8})
        d.nextRequest(500)
        d.ingest(reply(8), 600)
        expect(d.points.get(8).name).toBe('A')
        const blank = scanning()
        blank.ingest(reply(7, [32, 32]), 100)
        expect(blank.points.get(7)).toMatchObject({name: null, nameStatus: 'blank'})
    })
    it('rejects mismatched, unsupported, delayed, duplicate, and unsolicited alarm text', () => {
        const d = scanning()
        d.ingest(reply(8), 50)
        d.ingest(reply(7, [65], [], 2), 60)
        d.ingest(reply(7, [65], [5, 2, 1, 0, 7, 1, 0x22]), 70)
        d.ingest(reply(7), 4001)
        expect(d.points.get(7).nameStatus).toBe('pending')
        d.ingest(reply(7), 100)
        d.nextRequest(500)
        d.ingest(reply(7), 600)
        expect(d.points.get(8).nameStatus).toBe('pending')
    })
    it('never attributes bare errors and preserves timed-out occupied points after one retry', () => {
        const d = scanning()
        d.ingest(parseFrame(encodeFrame([0x73, 2, 2, 0x11, 0, 0x19])), 10)
        expect(d.pending.address).toBe(7)
        d.nextRequest(4000)
        expect(d.nextRequest(4250)).not.toBeNull()
        d.nextRequest(8250)
        expect(d.points.get(7)).toMatchObject({name: null, nameStatus: 'timeout'})
        expect(d.points.size).toBe(2)
        d.reset()
        d.ingest(reply(7), 8300)
        expect(d.points.size).toBe(0)
    })
})

it('AP10 keeps read-only attempts bounded even when controls repeatedly interrupt', () => {
    const d = scanning()
    d.preempt(1)
    d.ingest(reply(7), 10)
    expect(d.points.get(7).nameStatus).toBe('pending')
    d.nextRequest(4001)
    d.nextRequest(4251)
    d.preempt(4300)
    d.nextRequest(8300)
    expect(d.points.get(7).nameStatus).toBe('timeout')
    expect(d.nameAttempts.get(7)).toBe(2)
})
