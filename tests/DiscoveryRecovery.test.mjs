import {jest, it, expect, afterEach} from '@jest/globals'
import Discovery from '../src/services/native/Discovery.mjs'
import Store from '../src/services/native/AddressStateStore.mjs'
import Gate from '../src/services/native/NameTrafficGate.mjs'
import {encodeFrame, parseFrame} from '../src/services/native/Protocol.mjs'
afterEach(() => jest.clearAllTimers())
const packet = (ext, value = 255) => parseFrame(encodeFrame([0x73, 2, 5, 0x24, 0,
    ext === 0x72 ? 5 : 0, 0, ext, value]))
function missing(d, start = 0) {
    let now = start
    for (let n = 0; n < 3; n++) {
        expect(d.nextRequest(now)).not.toBeNull()
        d.ingest(packet(0x71), now + 1)
        now += 4001
        d.advance(now)
        now += 251
    }
    return now
}
it('F5 retries genuinely missing occupancy with fresh bounded collections, then stops without extra timers', () => {
    const diagnose = jest.fn()
    const d = new Discovery({diagnose})
    let now = missing(d)
    expect(d.recoveryAt).not.toBeNull()
    for (let round = 1; round <= 2; round++) {
        now = d.recoveryAt
        d.advance(now)
        expect(d.recoveryRound).toBe(round)
        expect(d.phase).toBe('occupancy')
        now = missing(d, now)
    }
    expect(d.totalAttempts).toBe(9)
    expect(d.recoveryAt).toBeNull()
    for (let n = 0; n < 100; n++) expect(d.nextRequest(now + 100000 * n)).toBeNull()
    expect(diagnose).toHaveBeenCalledWith('occupancy-recovery-exhausted: safe partial inventory retained')
    expect(jest.getTimerCount()).toBe(0)
})
it('F5 never rescans a coherent partial address space or stable blank/text-timeout outcomes', () => {
    const d = new Discovery()
    d.nextRequest(0); d.ingest(packet(0x71, 254), 1); d.ingest(packet(0x72), 1)
    d.advance(4001)
    expect(d.occupancy.authoritative).toBe(false)
    expect(d.recoveryAt).toBeNull()
    d.points.get(0).nameStatus = 'timeout'; d.names = []; d.advance(4002)
    expect(d.phase).toBe('complete')
    for (let n = 0; n < 10; n++) expect(d.nextRequest(60000 * (n + 1))).toBeNull()
    expect(d.totalAttempts).toBe(1)
})
it('F5 only an independent coherent collection resolves conflict and does not discard old evidence mid-collection', () => {
    const d = new Discovery()
    d.nextRequest(0)
    d.ingest(packet(0x71, 254), 1); d.ingest(packet(0x71, 255), 2); d.ingest(packet(0x72), 2)
    // A conflict forces all three bounded attempts before recovery scheduling.
    d.advance(12000); d.nextRequest(12251); d.advance(16251); d.nextRequest(16502); d.advance(20502)
    expect(d.points.get(0).occupancyConflict).toBe(true)
    const previous = d.occupancy
    const now = d.recoveryAt
    d.advance(now); d.nextRequest(now)
    d.ingest(packet(0x71, 254), now + 1); d.ingest(packet(0x72), now + 1)
    expect(d.occupancy).toBe(previous)
    expect(previous.closed).toBe(false)
    expect(d.points.get(0).occupancyConflict).toBe(true)
    d.advance(now + 4001)
    expect(d.occupancy).not.toBe(previous)
    expect(d.points.get(0).occupancyConflict).toBeUndefined()
    expect(d.points.get(0).nameStatus).toBe('pending')
    expect(d.recoveryAt).toBeNull()
    d.reset()
    expect(d.recoveryRound).toBe(0)
    expect(d.recoveryAt).toBeNull()
})
it('F5 automatic recovery respects real refresh/control barriers instead of bypassing a paused name gate', () => {
    const store = new Store()
    const d = new Discovery()
    missing(d)
    const gate = new Gate(store)
    gate.requireRefresh(0, 'control')
    d.advance(d.recoveryAt)
    const now = Date.now()
    expect(gate.allow(d, now)).toBe(false)
    expect(d.pending).toBeNull()
    store.ingest({kind: 'data', records: [{kind: 'block', device: 0, ext: 1, address: 0, bits: Buffer.from([255])},
        {kind: 'block', device: 0, ext: 2, address: 0x500, bits: Buffer.from([255])}]})
    expect(gate.allow(d, now)).toBe(true)
    store.close()
})

it('F5 renews transient name lookups within a generation and cancels/preempts recovery replies', () => {
    const d = new Discovery()
    let now = 0
    for (let attempt = 0; attempt < 3; attempt++) {
        d.nextRequest(now); d.ingest(packet(0x71, 254), now + 1)
        now += 4001; d.advance(now); now += 251
    }
    d.points.get(0).nameStatus = 'timeout'; d.nameAttempts.set(0, 2); d.names = []
    now = d.recoveryAt; d.advance(now); d.nextRequest(now)
    d.preempt(now + 1)
    d.ingest(packet(0x72), now + 2)
    expect(d.candidate.received.size).toBe(0)
    d.advance(now + 4001); d.nextRequest(now + 4252)
    d.ingest(packet(0x71, 254), now + 4253); d.ingest(packet(0x72), now + 4253)
    d.advance(now + 8253)
    expect(d.points.get(0).nameStatus).toBe('pending')
    expect(d.names).toEqual([0])
    expect(d.nextRequest(now + 9000)).not.toBeNull()
    expect(d.nameAttempts.get(0)).toBe(1)
    d.reset()
    expect(d.candidate).toBeNull()
    expect(d.pending).toBeNull()
    expect(d.recoveryAt).toBeNull()
})
