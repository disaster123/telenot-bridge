import { jest, describe, it, expect } from '@jest/globals'
import Gate from '../src/services/native/NameTrafficGate.mjs'
import Store from '../src/services/native/AddressStateStore.mjs'
import Discovery from '../src/services/native/Discovery.mjs'
import Coordinator from '../src/services/native/TransmitCoordinator.mjs'
import { ACK, encodeFrame, parseFrame } from '../src/services/native/Protocol.mjs'
function setup(freshnessMs = 60000) {
    const store = new Store({freshnessMs})
    const discovery = new Discovery()
    const add = (address, ext, bits = [254]) => discovery.occupancy.ingest({occupancy: true, device: 0, address, ext, bits: Buffer.from(bits)})
    add(0x100, 0x71)
    add(0x108, 0x71)
    add(0x500, 0x72)
    discovery.finishOccupancy()
    const report = jest.fn()
    const gate = new Gate(store, {report})
    const status = (address, ext, receipt = null) => store.ingest({kind: 'data', records: [
        {kind: 'block', device: 0, address, ext, bits: Buffer.from([255])}]}, receipt)
    const refresh = () => { status(0x100, 1); status(0x108, 1); status(0x500, 2) }
    return {store, discovery, gate, report, status, refresh, add}
}
describe('adaptive name query gate', () => {
    it('caps real sends at three, requires every split point after the latest query, and keeps per-query ACKs', async () => {
        const {store, discovery, gate, status, refresh, add} = setup()
        add(0x110, 0x71)
        discovery.finishOccupancy()
        refresh()
        status(0x110, 1)
        const transport = {getConnectionStatus: () => true, sendData: jest.fn().mockResolvedValue()}
        const c = new Coordinator(transport, {allowDiscovery: (d, now) => gate.allow(d, now), onDiscoverySent: (kind, now) => gate.sent(kind, now)})
        const poll = parseFrame(encodeFrame([0x40, 2]))
        const request = jest.spyOn(discovery, 'nextRequest')
        for (let n = 0; n < 3; n++) {
            await c.respond(poll, discovery)
            expect(transport.sendData.mock.calls.at(-1)[0].length).toBe(15)
            const address = discovery.pending.address
            discovery.ingest(parseFrame(encodeFrame([0x73, 2, 6, 0x0c, 1, address >> 8,
                address & 255, 0x73, 0, 0, 1, 0x54, 65])), Date.now())
            await c.respond(poll, discovery)
            expect(transport.sendData.mock.calls.at(-1)[0]).toEqual(ACK)
            jest.advanceTimersByTime(300)
        }
        expect(gate.batch).toBe(3)
        const calls = request.mock.calls.length
        await c.respond(poll, discovery)
        expect(discovery.pending).toBeNull()
        expect(request).toHaveBeenCalledTimes(calls)
        status(0x100, 1)
        status(0x500, 2)
        await c.respond(poll, discovery)
        expect(gate.waiting).toBe(true)
        expect(request).toHaveBeenCalledTimes(calls)
        status(0x108, 1)
        status(0x110, 1)
        await c.respond(poll, discovery)
        expect(gate.batch).toBe(1)
        expect(request).toHaveBeenCalledTimes(calls + 1)
        c.close()
        store.close()
    })
    it('stops at the age budget before the third query and requires a new full refresh', () => {
        const {store, discovery, gate, refresh, status} = setup(30000)
        expect(gate.ageBudgetMs).toBe(10000)
        refresh()
        gate.sent('text', Date.now())
        jest.advanceTimersByTime(10000)
        expect(gate.allow(discovery, Date.now())).toBe(false)
        expect(gate.reason).toBe('age-budget')
        expect(gate.batch).toBe(1)
        status(0x100, 1)
        status(0x108, 1)
        expect(gate.allow(discovery, Date.now())).toBe(false)
        status(0x500, 2)
        expect(gate.allow(discovery, Date.now())).toBe(true)
        expect(gate.batch).toBe(0)
        store.close()
    })
    it('does not infer an empty namespace from partial occupancy', () => {
        const {store, discovery, gate, status} = setup()
        discovery.points.delete(0x500)
        status(0x100, 1)
        status(0x108, 1)
        expect(gate.allow(discovery, Date.now())).toBe(false)
        expect(gate.coverage(discovery, Date.now()).outputs.required).toBe(1)
        // The input seen before this wait is not a post-checkpoint full refresh.
        status(0x500, 2)
        expect(gate.allow(discovery, Date.now())).toBe(false)
        status(0x100, 1)
        status(0x108, 1)
        expect(gate.allow(discovery, Date.now())).toBe(true)
        const coverage = discovery.occupancy.coverage.get(0x72)
        coverage.clear()
        for (let a = 0x500; a < 0x780; a++) coverage.set(a, 1)
        gate.requireRefresh(Date.now(), 'test')
        status(0x100, 1)
        status(0x108, 1)
        expect(gate.allow(discovery, Date.now())).toBe(true)
        expect(gate.coverage(discovery, Date.now()).outputs.required).toBe(0)
        store.close()
    })
    it('does not count frames queued before a query or processing time as fresh post-query evidence', () => {
        const {store, discovery, gate, status} = setup()
        const queued = store.receipt()
        gate.sent('text', Date.now())
        gate.sent('text', Date.now())
        gate.sent('text', Date.now())
        status(0x100, 1, queued)
        status(0x108, 1, queued)
        status(0x500, 2, queued)
        expect(gate.allow(discovery, Date.now())).toBe(false)
        const fresh = store.receipt()
        status(0x100, 1, fresh)
        status(0x108, 1, fresh)
        status(0x500, 2, fresh)
        expect(gate.allow(discovery, Date.now())).toBe(true)
        jest.advanceTimersByTime(60001)
        status(0x100, 1, fresh)
        expect(store.get(0x100, 1).valid).toBe(false)
        store.close()
    })
    it('advances timeouts while gated, counts retries, warns about a visible safe pause, and permits controls', async () => {
        const {store, discovery, gate, refresh, report} = setup()
        refresh()
        const transport = {getConnectionStatus: () => true, sendData: jest.fn().mockResolvedValue()}
        const c = new Coordinator(transport, {allowDiscovery: (d, now) => gate.allow(d, now),
            onDiscoverySent: (kind, now) => gate.sent(kind, now), onControl: () => discovery.preempt(Date.now()),
            onControlSent: now => gate.requireRefresh(now, 'control')})
        const poll = parseFrame(encodeFrame([0x40, 2]))
        await c.respond(poll, discovery)
        for (let i = 0; i < 12; i++) { jest.advanceTimersByTime(3200); await c.respond(poll, discovery) }
        expect(gate.batch).toBe(3)
        expect([...discovery.nameAttempts.values()].reduce((a, b) => a + b, 0)).toBe(3)
        expect(discovery.pending).toBeNull()
        expect(discovery.errorCounts.timeouts).toBe(1)
        const attempts = [...discovery.nameAttempts]
        for (let i = 0; i < 32; i++) { jest.advanceTimersByTime(3200); await c.respond(poll, discovery) }
        expect([...discovery.nameAttempts]).toEqual(attempts)
        expect(report.mock.calls.some(([event]) => event.event === 'waiting')).toBe(true)
        const warnings = report.mock.calls.filter(([event]) => event.event === 'waiting')
        expect(warnings.length).toBeLessThanOrEqual(3)
        await c.control(Buffer.from([1]))
        expect(transport.sendData.mock.calls.at(-1)[0]).toEqual(Buffer.from([1]))
        expect(store.get(0x100, 1).valid).toBe(false)
        c.close()
        store.close()
    })
})
