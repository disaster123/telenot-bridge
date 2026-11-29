import { jest, describe, it, expect, afterEach } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import net from 'node:net'
import config from '../src/config/config.mjs'
import { encodeFrame, encodeQuery, ACK } from '../src/services/native/Protocol.mjs'
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/gms.json', import.meta.url)))
let serial
jest.unstable_mockModule('serialport', () => ({SerialPort: jest.fn(() => serial)}))
const { default: Telenot } = await import('../src/services/telenot/TelenotService.mjs')
const oldNative = config.NativeDiscovery
const oldTelenot = config.Telenot
const oldPath = config.Connection.serialConfig.path
let p
function wire() {
    const w = new EventEmitter()
    w.isOpen = true
    w.destroyed = false
    w.connect = jest.fn((port, host, cb) => {w.connected = cb})
    w.setTimeout = jest.fn()
    w.write = jest.fn((bytes, cb) => cb())
    w.drain = jest.fn(cb => cb())
    w.close = jest.fn(cb => {w.isOpen = false; w.emit('close'); cb?.()})
    w.destroy = jest.fn(() => {w.destroyed = true; w.emit('close')})
    w.pause = jest.fn()
    w.resume = jest.fn()
    return w
}
afterEach(async () => {
    await p?.close()
    p = null
    config.NativeDiscovery = oldNative
    config.Telenot = oldTelenot
    config.Connection.serialConfig.path = oldPath
    jest.restoreAllMocks()
    jest.clearAllTimers()
})
function block(address, ext, bytes, device = 0) {
    return encodeFrame([0x73, 2, bytes.length + 4, 0x24, device, address >> 8, address & 255, ext, ...bytes])
}
describe.each(['TCP', 'serial'])('native discovery over %s', transport => {
    async function setup() {
        config.NativeDiscovery = true
        delete config.Telenot
        config.Connection.serialConfig.path = transport === 'serial' ? '/dev/test-native' : ''
        serial = wire()
        const tcp = wire()
        jest.spyOn(net, 'Socket').mockImplementation(() => tcp)
        const logger = Object.fromEntries(['info', 'warn', 'error', 'debug', 'verbose'].map(k => [k, jest.fn()]))
        const mqtt = {onMessage: jest.fn(), onConnected: jest.fn(() => () => {}), removeMessageListener: jest.fn(),
            subscribe: jest.fn().mockResolvedValue(), removeAllListeners: jest.fn(), queuePublish: jest.fn(),
            publish: jest.fn().mockResolvedValue(), forgetPublications: jest.fn(), isConnected: () => true}
        p = new Telenot(logger, mqtt)
        await p.init()
        const w = transport === 'serial' ? serial : tcp
        if (transport === 'serial') w.emit('open')
        else w.connected()
        const deliver = async bytes => {
            w.emit('data', bytes)
            await p.socketHandler.processing
        }
        return {w, mqtt, deliver}
    }
    it('handles fragmented/coalesced frames, full multi-block occupancy, names, and quiet completion', async () => {
        const {w, mqtt, deliver} = await setup()
        const poll = Buffer.from(fixtures.poll, 'hex')
        await deliver(Buffer.concat([Buffer.from([0x16, 0x68, 0xff]), block(0, 1, [0x7f], 0x10)]))
        await deliver(poll.subarray(0, 3))
        await deliver(poll.subarray(3))
        expect(w.write).toHaveBeenLastCalledWith(encodeQuery(), expect.any(Function))
        // Complete 16-bit input coverage requires multiple maximum-size-safe frames.
        for (let address = 0; address < 65536; address += 1024) {
            const bits = Buffer.alloc(128, 255)
            if (!address) bits[0] = 0x7f
            await deliver(block(address, 0x71, bits))
        }
        await deliver(block(0x500, 0x72, Buffer.alloc(80, 255)))
        expect(p.native.discovery.occupancy.authoritative).toBe(true)
        await deliver(block(0, 1, [0x7f], 0x10))
        const headers = p.logger.debug.mock.calls.filter(([line]) => line.startsWith('Native coverage block:'))
        expect(headers).toHaveLength(65)
        expect(headers.every(([line]) => line.includes(`generation=${p.native.store.generation} `))).toBe(true)
        await jest.advanceTimersByTimeAsync(4000)
        await deliver(poll)
        await jest.advanceTimersByTimeAsync(250)
        await deliver(poll)
        expect(w.write).toHaveBeenLastCalledWith(encodeQuery(7), expect.any(Function))
        // Current state can change while naming is still pending.
        await deliver(block(0, 1, [255], 0x10))
        // An unsolicited alarm must not steal the pending name.
        await deliver(Buffer.from(fixtures.ALARM, 'hex'))
        expect(p.native.discovery.points.get(7).name).toBeNull()
        await deliver(Buffer.from(fixtures.textResponse, 'hex'))
        await jest.advanceTimersByTimeAsync(250)
        await deliver(poll)
        expect(p.native.discovery.phase).toBe('complete')
        await jest.advanceTimersByTimeAsync(1)
        const summaries = () => p.logger.info.mock.calls.filter(([line]) => line.startsWith('Native scan:'))
        expect(summaries().at(-1)[0]).toContain('phase=complete')
        expect(summaries().at(-1)[0]).toContain('points=1 known=1 blank=0 timeout=0 valid=1')
        expect(summaries().every(([line]) => !line.includes('MA-MG08'))).toBe(true)
        const summaryCount = summaries().length
        const point = mqtt.queuePublish.mock.calls.filter(([t]) => t.endsWith('/points/0007/state')).at(-1)
        expect(JSON.parse(point[1])).toMatchObject({name: 'MA-MG08', state: 'OFF', valid: true})
        const requests = w.write.mock.calls.filter(([b]) => b.length === 15).length
        await deliver(Buffer.concat([poll, block(0, 1, [255]), poll]))
        expect(w.write.mock.calls.filter(([b]) => b.length === 15)).toHaveLength(requests)
        expect(w.write).toHaveBeenLastCalledWith(ACK, expect.any(Function))
        await jest.advanceTimersByTimeAsync(1)
        expect(summaries()).toHaveLength(summaryCount)
        await p.close()
        const count = w.write.mock.calls.length
        w.emit('data', poll)
        await jest.advanceTimersByTimeAsync(60001)
        expect(w.write).toHaveBeenCalledTimes(count)
    })
    it('does not ACK invalid checksums or let unknown records open send slots', async () => {
        const {w, deliver} = await setup()
        const bad = Buffer.from(fixtures.poll, 'hex')
        bad[6] ^= 1
        await deliver(bad)
        expect(w.write).not.toHaveBeenCalled()
        await deliver(encodeFrame([0x73, 2, 1, 0x99, 0x16]))
        expect(w.write).toHaveBeenLastCalledWith(ACK, expect.any(Function))
        expect(p.native.discovery.attempts).toBe(0)
        await deliver(encodeFrame([0x40, 2, 0, 0x99]))
        expect(p.native.discovery.attempts).toBe(0)
        await deliver(ACK)
        expect(w.write).toHaveBeenCalledTimes(2)
    })
    async function seedNaming(deliver) {
        // Anonymous synthetic inventory, deliberately unrelated to a real panel.
        p.native.discovery.occupancy.ingest({occupancy: true, device: 0, address: 0x100,
            ext: 0x71, bits: Buffer.alloc(12, 0)})
        p.native.discovery.occupancy.ingest({occupancy: true, device: 0, address: 0x500,
            ext: 0x72, bits: Buffer.from([255])})
        p.native.discovery.finishOccupancy()
        await deliver(block(0x100, 1, Buffer.alloc(12, 255)))
        await deliver(block(0x500, 2, [255]))
    }

    function anonymousName(address) {
        return encodeFrame([0x73, 2, 6, 0x0c, 1, address >> 8, address & 255, 0x73, 0, 0, 1, 0x54, 65])
    }

    it('F23 maintains fresh changing status during a long scan when queries suppress cyclic blocks', async () => {
        const {w, deliver} = await setup()
        await seedNaming(deliver)
        const started = Date.now()
        let queries = 0
        let consecutive = 0
        let sawOn = false
        let sawOff = false
        for (let tick = 0; tick < 240 && p.native.discovery.phase !== 'complete'; tick++) {
            await jest.advanceTimersByTimeAsync(3200)
            const before = w.write.mock.calls.length
            await deliver(encodeFrame([0x40, 2]))
            const response = w.write.mock.calls[before][0]
            if (response.length === 15) {
                // Model the observed failure mechanism: query slots return text,
                // while cyclic input/output blocks require an ACK-only poll slot.
                expect(consecutive).toBe(0)
                consecutive++
                queries++
                await jest.advanceTimersByTimeAsync(100)
                await deliver(anonymousName((response[9] << 8) | response[10]))
            } else {
                consecutive = 0
                const bits = Buffer.alloc(12, 255)
                if (tick >= 24 && tick < 60) bits[0] = 254
                await deliver(block(0x100, 1, bits))
                await deliver(block(0x500, 2, [255]))
                if (tick >= 24 && tick < 60) {
                    expect(p.native.store.get(0x100, 1).state).toBe('ON')
                    sawOn = true
                } else if (tick >= 60) {
                    expect(p.native.store.get(0x100, 1).state).toBe('OFF')
                    sawOff = true
                }
            }
            expect([...p.native.discovery.points.keys()].every(a => p.native.store.get(a, 1).valid)).toBe(true)
            expect(jest.getTimerCount()).toBeLessThanOrEqual(6)
        }
        await jest.advanceTimersByTimeAsync(1)
        expect(Date.now() - started).toBeGreaterThan(60000)
        expect(p.native.discovery.phase).toBe('complete')
        expect(queries).toBe(96)
        expect(sawOn && sawOff).toBe(true)
        expect(p.native.store.freshnessMs).toBe(60000)
        const logs = p.logger.info.mock.calls.filter(([line]) => line.startsWith('Native traffic:'))
        expect(logs.length).toBeLessThanOrEqual(Math.ceil((Date.now() - started) / 30000) + 1)
        expect(logs.some(([line]) => line.includes('input_gap_ms=6500'))).toBe(true)
        expect(logs.every(([line]) => !line.includes('name=') && !line.includes('state='))).toBe(true)
        await p.close()
        expect(jest.getTimerCount()).toBe(0)
    })

    it('F23 reproduces greedy-slot expiry, safely recovers from fresh blocks, and invalidates on reconnect/restart', async () => {
        const {w, deliver} = await setup()
        await seedNaming(deliver)
        const generation = p.native.store.generation
        // Model the prior policy without the new gate; no production opt-out exists.
        p.native.coordinator.allowDiscovery = () => true
        p.native.coordinator.onDiscoverySent = () => {}
        for (let tick = 0; tick < 22; tick++) {
            await jest.advanceTimersByTimeAsync(3200)
            // Reproduce the previous policy in the panel model, without changing
            // production timeouts: every eligible slot is consumed by a query.
            p.native.coordinator.needsStatusPoll = false
            const before = w.write.mock.calls.length
            await deliver(encodeFrame([0x40, 2]))
            const query = w.write.mock.calls[before][0]
            expect(query.length).toBe(15)
            await jest.advanceTimersByTimeAsync(100)
            await deliver(anonymousName((query[9] << 8) | query[10]))
        }
        await jest.advanceTimersByTimeAsync(1)
        expect(p.native.live).toBe(true)
        expect(p.native.traffic.inputs.blocks).toBe(1)
        expect([...p.native.discovery.points.keys()].every(a => !p.native.store.get(a, 1).valid)).toBe(true)
        expect(p.logger.info.mock.calls.some(([line]) => line.startsWith('Native traffic:') && line.includes('valid=0 points=96'))).toBe(true)
        p.native.coordinator.needsStatusPoll = true
        await jest.advanceTimersByTimeAsync(3200)
        await deliver(encodeFrame([0x40, 2]))
        expect(w.write).toHaveBeenLastCalledWith(ACK, expect.any(Function))
        const bits = Buffer.alloc(12, 255)
        bits[0] = 254
        await deliver(block(0x100, 1, bits))
        await deliver(block(0x500, 2, [255]))
        expect(p.native.store.get(0x100, 1)).toMatchObject({state: 'ON', valid: true, generation})
        expect([...p.native.discovery.points.keys()].every(a => p.native.store.get(a, 1).valid)).toBe(true)
        p.socketHandler.resetConnection()
        expect(p.native.store.generation).toBe(generation + 1)
        expect(p.native.store.get(0x100, 1).valid).toBe(false)
        await jest.advanceTimersByTimeAsync(4100)
        await deliver(encodeFrame([0x40, 2]))
        expect(w.write).toHaveBeenLastCalledWith(encodeQuery(), expect.any(Function))
        await deliver(encodeFrame([0x73, 2, 5, 2, 0, 255, 255, 1, 0x53]))
        expect(p.native.store.generation).toBe(generation + 2)
        expect(p.native.discovery.points.size).toBe(0)
        await p.close()
        expect(jest.getTimerCount()).toBe(0)
    })

    it('F24 advances partial but well-formed acquisition after one quiet attempt without authorizing deletion', async () => {
        const {w, mqtt, deliver} = await setup()
        await deliver(encodeFrame([0x40, 2]))
        await deliver(block(0x100, 0x71, [254]))
        await deliver(block(0x500, 0x72, [254]))
        await deliver(block(0x100, 1, [255]))
        await deliver(block(0x500, 2, [255]))
        for (let tick = 0; tick < 10 && p.native.discovery.phase !== 'complete'; tick++) {
            await jest.advanceTimersByTimeAsync(3200)
            const before = w.write.mock.calls.length
            await deliver(encodeFrame([0x40, 2]))
            const response = w.write.mock.calls[before][0]
            if (response.length === 15) {
                expect(response[11]).toBe(0x73)
                await deliver(anonymousName((response[9] << 8) | response[10]))
            } else {
                await deliver(block(0x100, 1, [255]))
                await deliver(block(0x500, 2, [255]))
            }
        }
        await jest.advanceTimersByTimeAsync(1)
        expect(p.native.discovery.phase).toBe('complete')
        expect(p.native.discovery.attempts).toBe(1)
        expect(p.native.discovery.points.size).toBe(2)
        expect(p.native.discovery.occupancy.authoritative).toBe(false)
        expect(w.write.mock.calls.filter(([b]) => b.length === 15)).toHaveLength(3)
        expect(mqtt.publish.mock.calls.some(([, payload]) => Buffer.isBuffer(payload) && payload.length === 0)).toBe(false)
        expect(p.native.store.get(0x100, 1).valid).toBe(true)
        expect(p.native.store.get(0x500, 2).valid).toBe(true)
    })

    for (const cadence of [3200, 6400]) {
        it(`adaptive F23 waits for consecutive ACK slots and every split block at ${cadence} ms polls`, async () => {
            const {w, deliver} = await setup()
            await seedNaming(deliver)
            let ackStreak = 0
            let batchSends = 0
            let queries = 0
            let refreshes = 0
            let partial = false
            let onSeen = false
            let offSeen = false
            let previousQuery = false
            const limit = cadence === 3200 ? 500 : 120
            for (let tick = 0; tick < limit; tick++) {
                await jest.advanceTimersByTimeAsync(cadence)
                const before = w.write.mock.calls.length
                await deliver(encodeFrame([0x40, 2]))
                const response = w.write.mock.calls[before][0]
                if (response.length === 15) {
                    expect(previousQuery).toBe(false)
                    expect(partial).toBe(false)
                    const oldest = Math.max(...[...p.native.discovery.points.keys()].map(a => Date.now() - p.native.store.observation(a, 1).observedAt))
                    expect(oldest).toBeLessThan(p.native.nameGate.ageBudgetMs)
                    ackStreak = 0
                    previousQuery = true
                    batchSends++
                    queries++
                    expect(batchSends).toBeLessThanOrEqual(3)
                    await jest.advanceTimersByTimeAsync(100)
                    await deliver(anonymousName((response[9] << 8) | response[10]))
                } else {
                    previousQuery = false
                    ackStreak++
                    // One isolated ACK never returns status in this panel model.
                    if (ackStreak === 3) {
                        const bits = Buffer.alloc(6, 255)
                        if (refreshes >= 3 && refreshes < 8) bits[0] = 254
                        await deliver(block(0x100, 1, bits))
                        await deliver(block(0x500, 2, [255]))
                        partial = true
                        expect(p.native.nameGate.waiting).toBe(true)
                        expect(p.native.discovery.pending).toBeNull()
                        if (bits[0] === 254) onSeen = true
                        else if (refreshes >= 8) offSeen = true
                    } else if (ackStreak === 4) {
                        await deliver(block(0x130, 1, Buffer.alloc(6, 255)))
                        await jest.advanceTimersByTimeAsync(1)
                        expect(p.native.nameGate.waiting).toBe(false)
                        expect(p.native.nameGate.batch).toBe(0)
                        batchSends = 0
                        refreshes++
                        partial = false
                    }
                }
                expect([...p.native.discovery.points.keys()].every(a => p.native.store.get(a, 1).valid)).toBe(true)
                expect(jest.getTimerCount()).toBeLessThanOrEqual(6)
                if (p.native.discovery.phase === 'complete' && !p.native.nameGate.batch) break
            }
            expect(refreshes).toBeGreaterThan(3)
            expect(queries).toBeGreaterThan(3)
            if (cadence === 3200) {
                expect(queries).toBe(96)
                expect(p.native.discovery.phase).toBe('complete')
                expect(onSeen && offSeen).toBe(true)
            } else {
                expect(p.logger.info.mock.calls.some(([line]) => line.startsWith('Native gate:') && line.includes('reason=age-budget'))).toBe(true)
            }
            expect(p.logger.info.mock.calls.some(([line]) => line.startsWith('Native gate:') && line.includes('event=resumed'))).toBe(true)
            await p.close()
            expect(jest.getTimerCount()).toBe(0)
        })
    }

    it('adaptive F23 pauses visibly without any status, expires truthfully, permits controls, and resets only with panel generation', async () => {
        const {w, deliver} = await setup()
        await seedNaming(deliver)
        let queries = 0
        for (let tick = 0; tick < 50; tick++) {
            await jest.advanceTimersByTimeAsync(3200)
            const before = w.write.mock.calls.length
            await deliver(encodeFrame([0x40, 2]))
            const response = w.write.mock.calls[before][0]
            if (response.length === 15) {
                queries++
                await jest.advanceTimersByTimeAsync(100)
                await deliver(anonymousName((response[9] << 8) | response[10]))
            }
        }
        expect(queries).toBe(3)
        expect(p.native.discovery.pending).toBeNull()
        expect([...p.native.discovery.nameAttempts.values()].reduce((a, b) => a + b, 0)).toBe(3)
        expect(p.native.live).toBe(true)
        expect(p.native.nameGate.waiting).toBe(true)
        expect([...p.native.discovery.points.keys()].every(a => !p.native.store.get(a, 1).valid)).toBe(true)
        expect(p.logger.warn.mock.calls.some(([line]) => line.startsWith('Native gate:') && line.includes('event=waiting'))).toBe(true)
        await p.intArmArea(1)
        expect(w.write.mock.calls.at(-1)[0][7]).toBe(2)
        await jest.advanceTimersByTimeAsync(4100)
        await deliver(block(0x100, 1, Buffer.alloc(12, 255)))
        await deliver(block(0x500, 2, [255]))
        await deliver(encodeFrame([0x40, 2]))
        expect(w.write.mock.calls.at(-1)[0].length).toBe(15)
        expect(p.native.nameGate.batch).toBe(1)
        const generation = p.native.store.generation
        p.socketHandler.resetConnection()
        expect(p.native.store.generation).toBe(generation + 1)
        expect(p.native.nameGate.batch).toBe(0)
        expect(p.native.nameGate.bursts).toBe(0)
        await jest.advanceTimersByTimeAsync(4100)
        await deliver(encodeFrame([0x40, 2]))
        expect(w.write).toHaveBeenLastCalledWith(encodeQuery(), expect.any(Function))
        await deliver(encodeFrame([0x73, 2, 5, 2, 0, 255, 255, 1, 0x53]))
        expect(p.native.store.generation).toBe(generation + 2)
        expect(p.native.nameGate.batch).toBe(0)
        await p.close()
        expect(jest.getTimerCount()).toBe(0)
    })

    it('adaptive F23 does not accept coalesced pre-query status as the batch refresh barrier', async () => {
        const {w, deliver} = await setup()
        await seedNaming(deliver)
        for (let n = 0; n < 2; n++) {
            await jest.advanceTimersByTimeAsync(3200)
            const before = w.write.mock.calls.length
            await deliver(encodeFrame([0x40, 2]))
            const query = w.write.mock.calls[before][0]
            await deliver(anonymousName((query[9] << 8) | query[10]))
            await jest.advanceTimersByTimeAsync(3200)
            await deliver(encodeFrame([0x40, 2]))
        }
        await jest.advanceTimersByTimeAsync(3200)
        const before = w.write.mock.calls.length
        await deliver(Buffer.concat([encodeFrame([0x40, 2]), block(0x100, 1, Buffer.alloc(12, 255)), block(0x500, 2, [255])]))
        const query = w.write.mock.calls[before][0]
        expect(query.length).toBe(15)
        await deliver(anonymousName((query[9] << 8) | query[10]))
        await jest.advanceTimersByTimeAsync(1)
        expect(p.native.nameGate.batch).toBe(3)
        expect(p.native.nameGate.waiting).toBe(true)
        await jest.advanceTimersByTimeAsync(3200)
        await deliver(encodeFrame([0x40, 2]))
        expect(w.write).toHaveBeenLastCalledWith(ACK, expect.any(Function))
        await deliver(block(0x100, 1, Buffer.alloc(12, 255)))
        await deliver(block(0x500, 2, [255]))
        await jest.advanceTimersByTimeAsync(1)
        expect(p.native.nameGate.waiting).toBe(false)
        expect(p.native.nameGate.batch).toBe(0)
    })

})
