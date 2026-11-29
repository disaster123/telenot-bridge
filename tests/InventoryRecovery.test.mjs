import {jest, it, expect, afterEach} from '@jest/globals'
import Publisher from '../src/services/native/NativePublisher.mjs'
import Discovery from '../src/services/native/Discovery.mjs'
import Store from '../src/services/native/AddressStateStore.mjs'
const resources = []
afterEach(() => {for (const {p, store} of resources.splice(0)) {p.close(); store.close()} jest.clearAllTimers()})
const tick = async () => {for (let i = 0; i < 20; i++) await Promise.resolve()}
function setup() {
    const mqtt = {connectionEpoch: 1, connected: true, isConnected: () => mqtt.connected,
        queuePublish: jest.fn(), observePublication: jest.fn(), publish: jest.fn().mockResolvedValue(), subscribe: jest.fn().mockResolvedValue(),
        forgetPublications: jest.fn(), onMessage: jest.fn(), removeMessageListener: jest.fn(),
        onConnected: jest.fn(cb => {mqtt.connect = cb; return () => {}}),
        onBeforeReplay: jest.fn(cb => {mqtt.before = cb; return () => {}})}
    const diagnose = jest.fn()
    const p = new Publisher(mqtt, 'anonymous', {diagnose})
    const d = new Discovery()
    d.occupancy.ingest({occupancy: true, device: 0, ext: 0x71, address: 0, bits: Buffer.from([254])})
    Object.assign(d.points.get(0), {name: 'Anonymous', nameStatus: 'known'})
    const store = new Store()
    const result = {p, d, store, mqtt, diagnose}
    resources.push(result)
    p.start(); p.snapshot(d, store, true)
    return result
}
const old = JSON.stringify({schema: 1, panel: 'complex400', scope: 'anonymous/native', points: [], cleanupAddresses: [7],
    scalarPoints: [{address: 7, group: 'inputs'}], readablePoints: [{address: 7, group: 'inputs', outcome: 'known', token: 'Old__0007'}]})
async function barrier(p) {
    await tick()
    p.receiveInventory(`${p.base}/_recovery`, p.recovery.token, {retain: false})
    await tick()
    if (p.cleaning) await p.cleaning
}
it('F2 waits through delayed SUBACK and retained delivery without overwriting cleanup knowledge', async () => {
    const {p, mqtt} = setup()
    let suback
    mqtt.subscribe.mockImplementationOnce(() => new Promise(resolve => {suback = resolve}))
    p.beginRecovery()
    await jest.advanceTimersByTimeAsync(5000)
    expect(p.ready).toBe(false)
    expect(mqtt.queuePublish.mock.calls.some(([topic]) => topic.endsWith('/inventory') || topic.includes('/Lesbar/'))).toBe(false)
    p.receiveInventory(`${p.base}/inventory`, old, {retain: true})
    suback(); await barrier(p)
    expect(p.ready).toBe(true)
    expect(p.inventory.cleanupAddresses).toContain(7)
    expect(p.inventory.scalarPoints).toContainEqual({address: 7, group: 'inputs'})
    expect(p.inventory.readablePoints.some(profile => profile.token === 'Old__0007')).toBe(true)
})
it('F2 supports an empty broker only after the current probe echo AND PUBACK, never just SUBACK or timeout', async () => {
    const {p, mqtt, diagnose} = setup()
    await tick()
    expect(p.ready).toBe(false)
    await jest.advanceTimersByTimeAsync(10000)
    expect(p.ready).toBe(false)
    expect(diagnose).toHaveBeenCalledWith('inventory-recovery-waiting: journal publication paused')
    await barrier(p)
    expect(p.ready).toBe(true)
    expect(mqtt.publish.mock.calls.filter(([topic]) => topic.endsWith('/_recovery')).every(([, , options]) =>
        options.retain === false && options.qos === 1)).toBe(true)

    // A reconnect may land on a fresh broker with the same locally desired journal.
    const journal = p.inventoryText
    mqtt.queuePublish.mockClear()
    mqtt.connectionEpoch++; mqtt.before(); mqtt.connect()
    await tick()
    expect(mqtt.queuePublish.mock.calls.some(([topic]) => topic.endsWith('/inventory'))).toBe(false)
    await barrier(p)
    expect(mqtt.queuePublish).toHaveBeenCalledWith(`${p.base}/inventory`, journal,
        {qos: 1, retain: true}, expect.any(Function), expect.any(Function))
})
it('F2 rejects stale epoch probes and fails closed on malformed or late unseen retained journals', async () => {
    const {p, mqtt, diagnose} = setup()
    await tick()
    const stale = p.recovery.token
    mqtt.connectionEpoch++; mqtt.before(); mqtt.connect()
    await tick()
    p.receiveInventory(`${p.base}/_recovery`, stale, {retain: false})
    expect(p.ready).toBe(false)
    await barrier(p)
    p.receiveInventory(`${p.base}/inventory`, old, {retain: true})
    expect(p.ready).toBe(false)
    expect(diagnose).toHaveBeenCalledWith('inventory-recovery-ordering-violation: publication paused')
    expect(p.remembered.has(7)).toBe(true)
    const next = setup()
    const rejectedProbe = next.p.recovery.token
    next.p.receiveInventory(`${next.p.base}/inventory`, '{broken', {retain: true})
    next.p.receiveInventory(`${next.p.base}/_recovery`, rejectedProbe, {retain: false})
    await tick()
    expect(next.p.ready).toBe(false)
    expect(next.mqtt.queuePublish.mock.calls.some(([topic]) => topic.endsWith('/inventory'))).toBe(false)
})
it('F4 retries journal/rename cleanup failure from latest source with bounded backoff and cancels on close', async () => {
    const {p, mqtt} = setup()
    mqtt.publish.mockImplementation(async (topic) => {if (topic.endsWith('/inventory')) throw new Error('temporary')})
    await barrier(p)
    expect(p.readableDurable.size).toBe(0)
    const before = mqtt.publish.mock.calls.length
    mqtt.publish.mockResolvedValue()
    await jest.advanceTimersByTimeAsync(1001)
    await tick()
    if (p.cleaning) await p.cleaning
    expect(mqtt.publish.mock.calls.length).toBeGreaterThan(before)
    expect(p.readableDurable.size).toBe(1)
    p.close(); await jest.advanceTimersByTimeAsync(60000)
    expect(p.cleanupRetry).toBeNull()
})
