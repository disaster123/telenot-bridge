import {jest, it, expect, afterEach} from '@jest/globals'
import Runtime from '../src/services/native/NativeRuntime.mjs'
import Store from '../src/services/native/AddressStateStore.mjs'
import {encodeFrame} from '../src/services/native/Protocol.mjs'
import {addSyntheticPoint} from './helpers/points.mjs'
const runtimes = []
afterEach(() => {for (const r of runtimes.splice(0)) r.close(); jest.clearAllTimers()})
function setup() {
    const logger = Object.fromEntries(['info', 'warn', 'error', 'debug'].map(key => [key, jest.fn()]))
    const mqtt = {queuePublish: jest.fn(), publish: jest.fn().mockResolvedValue(), forgetPublications: jest.fn(), isConnected: () => true}
    const service = {logger, mqttHandler: mqtt, stateManager: {publishAlarmState: jest.fn().mockResolvedValue()},
        socketManager: {sendData: jest.fn().mockResolvedValue(), getConnectionStatus: () => true}}
    const r = new Runtime(service, {Connection: {panelTrafficTimeoutMs: 60000, mqttConfig: {publishTopic: 'anonymous', stateTopic: 'anonymous/state'}}})
    runtimes.push(r)
    r.publisher.ready = true // Isolate state work after journal recovery.
    addSyntheticPoint(r.discovery, 0, 0x71, 'Anonymous', 'known')
    addSyntheticPoint(r.discovery, 0x570, 0x72, 'Area', 'known')
    addSyntheticPoint(r.discovery, 0x5f0, 0x72, 'Bypass', 'known')
    r.discovery.phase = 'complete'
    const block = (address, ext, byte) => r.observe(encodeFrame([0x73, 2, 5, 0x24, 0, address >> 8, address & 255, ext, byte]))
    const latest = suffix => mqtt.queuePublish.mock.calls.filter(([topic]) => topic === `${r.publisher.base}/${suffix}`).at(-1)?.[1]
    return {r, mqtt, block, latest}
}
it('F7 unchanged polls/cyclic renewals do not rebuild inventory, plan paths or reserialize point states', async () => {
    const {r, mqtt, block, latest} = setup()
    let acknowledge
    mqtt.publish.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve }))
    block(0, 1, 254); block(0x570, 2, 255); block(0x5f0, 2, 255)
    await jest.advanceTimersByTimeAsync(1)
    expect(JSON.parse(latest('status'))).toMatchObject({live: true, scanComplete: true, stateSync: false})
    acknowledge()
    await r.publisher.cleaning
    expect(JSON.parse(latest('status')).stateSync).toBe(true)
    const inventory = jest.spyOn(r.publisher, 'setInventory')
    const paths = jest.spyOn(r.publisher, 'planReadable')
    const snapshot = jest.spyOn(r.publisher, 'snapshot')
    const monitor = jest.spyOn(r, 'monitorFreshness')
    const summary = r.discovery.occupancy.summary()
    mqtt.queuePublish.mockClear()
    for (let n = 0; n < 100; n++) {
        r.observe(encodeFrame([0x40, 2]))
        block(0, 1, 254); block(0x570, 2, 255); block(0x5f0, 2, 255)
        await jest.advanceTimersByTimeAsync(100)
    }
    expect(inventory).not.toHaveBeenCalled()
    expect(paths).not.toHaveBeenCalled()
    expect(snapshot).not.toHaveBeenCalled()
    expect(monitor).not.toHaveBeenCalled()
    expect(mqtt.queuePublish).not.toHaveBeenCalled()
    expect(r.discovery.occupancy.summary()).toBe(summary)
    expect(r.store.get(0, 1).valid).toBe(true)
})
it('F7 dirty address updates and expiry refresh the paired bypass without rebuilding metadata', async () => {
    const {r, block, latest} = setup()
    block(0, 1, 254); block(0x570, 2, 255); block(0x5f0, 2, 255)
    await jest.advanceTimersByTimeAsync(1)
    if (r.publisher.cleaning) await r.publisher.cleaning
    const inventory = jest.spyOn(r.publisher, 'setInventory')
    block(0x5f0, 2, 254)
    await jest.advanceTimersByTimeAsync(1)
    expect(latest('reporting_areas/0570/disabled')).toBe('ON')
    expect(latest('Lesbar/Meldebereiche/Area__0570/Gesperrt')).toBe('ON')
    expect(inventory).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(59000)
    block(0x570, 2, 255); r.observe(encodeFrame([0x40, 2]))
    await jest.advanceTimersByTimeAsync(1002)
    expect(latest('reporting_areas/0570/state')).toBe('OFF')
    expect(latest('reporting_areas/0570/disabled')).toBe('UNKNOWN')
    expect(latest('Lesbar/Meldebereiche/Area__0570/Gesperrt')).toBe('UNKNOWN')
    expect(inventory).not.toHaveBeenCalled()
    block(0x5f0, 2, 254)
    await jest.advanceTimersByTimeAsync(1)
    expect(latest('reporting_areas/0570/disabled')).toBe('ON')
})
it('F7 same-bit stale recovery is dirty even if a delayed expiry callback has not executed', () => {
    const changed = jest.fn()
    const s = new Store({changed})
    const packet = {kind: 'data', records: [{kind: 'block', address: 0, ext: 1, device: 0, bits: Buffer.from([255])}]}
    s.ingest(packet)
    changed.mockClear()
    jest.setSystemTime(Date.now() + 60001)
    expect(s.get(0, 1).valid).toBe(false)
    s.ingest(packet)
    expect(changed).toHaveBeenCalledWith(0)
    expect(s.get(0, 1).valid).toBe(true)
    s.close()
})
