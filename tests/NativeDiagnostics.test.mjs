import { jest, describe, it, expect, afterEach } from '@jest/globals'
import Runtime from '../src/services/native/NativeRuntime.mjs'
import { encodeFrame } from '../src/services/native/Protocol.mjs'
const runtimes = []
afterEach(() => { for (const runtime of runtimes.splice(0)) runtime.close(); jest.clearAllTimers() })
function setup(freshnessMs = 60000) {
    const logger = Object.fromEntries(['info', 'warn', 'error', 'debug'].map(k => [k, jest.fn()]))
    const service = {logger,
        mqttHandler: {queuePublish: jest.fn(), publish: jest.fn().mockResolvedValue(), forgetPublications: jest.fn()},
        stateManager: {alarmStateTopics: () => ({disarmed: 'legacy/disarmed'}), recordAlarmState: jest.fn()},
        socketManager: {getConnectionStatus: () => true, sendData: jest.fn().mockResolvedValue()},
    }
    const runtime = new Runtime(service, {Connection: {panelTrafficTimeoutMs: freshnessMs,
        mqttConfig: {publishTopic: 'anonymous', stateTopic: 'anonymous/state'}}})
    runtimes.push(runtime)
    const addPoints = () => {
        for (const [address, ext] of [[0x100, 0x71], [0x500, 0x72]]) {
            runtime.discovery.occupancy.ingest({occupancy: true, device: 0, address, ext, bits: Buffer.from([254])})
        }
        runtime.discovery.phase = 'complete'
    }
    addPoints()
    const block = (address, ext) => runtime.observe(encodeFrame([0x73, 2, 5, 0x24, 0, address >> 8, address & 255, ext, 255]))
    const poll = () => runtime.observe(encodeFrame([0x40, 2]))
    const lines = (level, prefix) => logger[level].mock.calls.filter(([line]) => line.startsWith(prefix))
    return {runtime, logger, block, poll, lines, addPoints}
}
describe('F25 quiet completed traffic and aggregate freshness transitions', () => {
    it('keeps normal completed traffic at debug without any trailing summary timer', async () => {
        const {runtime, block, lines} = setup()
        block(0x100, 1)
        block(0x500, 2)
        await jest.advanceTimersByTimeAsync(1)
        for (let n = 0; n < 25; n++) {
            await jest.advanceTimersByTimeAsync(3200)
            block(0x100, 1)
            block(0x500, 2)
            await jest.advanceTimersByTimeAsync(1)
            expect(runtime.trafficTimer).toBeNull()
            expect(jest.getTimerCount()).toBe(2) // Only link and per-address freshness.
        }
        expect(lines('info', 'Native traffic:')).toHaveLength(0)
        expect(lines('debug', 'Native traffic:').length).toBeGreaterThan(1)
        expect(lines('debug', 'Native traffic:').length).toBeLessThanOrEqual(3)
        expect(lines('warn', 'Native freshness:')).toHaveLength(0)
        expect(lines('info', 'Native scan:').length).toBeGreaterThan(0)
        runtime.close()
        expect(jest.getTimerCount()).toBe(0)
    })
    it('does not warn for startup unknowns; warns once on a real loss and recovers only on full coverage', async () => {
        const {runtime, block, poll, lines} = setup(10000)
        await jest.advanceTimersByTimeAsync(1)
        expect(lines('warn', 'Native freshness:')).toHaveLength(0)
        block(0x100, 1)
        block(0x500, 2)
        await jest.advanceTimersByTimeAsync(1)
        for (let n = 0; n < 4; n++) { await jest.advanceTimersByTimeAsync(3000); poll() }
        await jest.advanceTimersByTimeAsync(1)
        expect(runtime.live).toBe(true)
        expect(runtime.store.get(0x100, 1).valid).toBe(false)
        expect(lines('warn', 'Native freshness:')).toHaveLength(1)
        expect(lines('warn', 'Native freshness:')[0][0]).toContain('affected=2 invalid=2 valid=0 points=2')
        block(0x100, 1)
        await jest.advanceTimersByTimeAsync(1)
        expect(lines('info', 'Native freshness:')).toHaveLength(0)
        block(0x500, 2)
        await jest.advanceTimersByTimeAsync(1)
        expect(lines('info', 'Native freshness:')).toHaveLength(1)
        expect(lines('info', 'Native freshness:')[0][0]).toContain('event=recovered')
        block(0x100, 1)
        block(0x500, 2)
        await jest.advanceTimersByTimeAsync(1)
        expect(lines('info', 'Native freshness:')).toHaveLength(1)
        expect(runtime.trafficTimer).toBeNull()
        runtime.close()
        expect(jest.getTimerCount()).toBe(0)
    })
    it('aggregates staggered loss, rate limits rapid episodes, and retains visible prolonged loss', async () => {
        const {runtime, block, poll, lines} = setup(1000)
        for (let episode = 0; episode < 4; episode++) {
            block(0x100, 1)
            await jest.advanceTimersByTimeAsync(100)
            block(0x500, 2)
            await jest.advanceTimersByTimeAsync(1)
            await jest.advanceTimersByTimeAsync(800)
            poll()
            await jest.advanceTimersByTimeAsync(201)
        }
        expect(lines('warn', 'Native freshness:')).toHaveLength(1)
        expect(runtime.trafficTimer).toBeNull()
        for (let n = 0; n < 32; n++) { poll(); await jest.advanceTimersByTimeAsync(900) }
        expect(lines('warn', 'Native freshness:')).toHaveLength(2)
        block(0x100, 1)
        block(0x500, 2)
        await jest.advanceTimersByTimeAsync(1)
        expect(lines('info', 'Native freshness:').length).toBeLessThanOrEqual(2)
        runtime.close()
        expect(jest.getTimerCount()).toBe(0)
    })
    it('cancels active summary timers on completion and reports generation invalidation/recovery once', async () => {
        const {runtime, block, lines, addPoints} = setup()
        runtime.discovery.phase = 'names'
        block(0x100, 1)
        block(0x500, 2)
        await jest.advanceTimersByTimeAsync(1)
        block(0x100, 1)
        await jest.advanceTimersByTimeAsync(1)
        expect(runtime.trafficTimer).not.toBeNull()
        runtime.discovery.phase = 'complete'
        runtime.schedule()
        await jest.advanceTimersByTimeAsync(1)
        expect(runtime.trafficTimer).toBeNull()
        runtime.invalidate('transport-reset')
        await jest.advanceTimersByTimeAsync(1)
        expect(lines('warn', 'Native freshness:')).toHaveLength(1)
        runtime.invalidate('transport-reset')
        expect(lines('warn', 'Native freshness:')).toHaveLength(1)
        addPoints()
        block(0x100, 1)
        block(0x500, 2)
        await jest.advanceTimersByTimeAsync(1)
        expect(lines('info', 'Native freshness:')).toHaveLength(1)
        runtime.close()
        expect(jest.getTimerCount()).toBe(0)
    })
    it('keeps intentional shutdown quiet while preserving state invalidation', async () => {
        const {runtime, block, lines} = setup()
        block(0x100, 1)
        block(0x500, 2)
        await jest.advanceTimersByTimeAsync(1)
        runtime.invalidate('shutdown')
        expect(runtime.store.get(0x100, 1).valid).toBe(false)
        expect(lines('warn', 'Native freshness:')).toHaveLength(0)
        runtime.close()
        expect(jest.getTimerCount()).toBe(0)
    })

})
