import {jest, it, expect, afterEach} from '@jest/globals'
import Publisher from '../src/services/native/NativePublisher.mjs'
import Discovery from '../src/services/native/Discovery.mjs'
import Store from '../src/services/native/AddressStateStore.mjs'
const resources = []
afterEach(() => {for (const {p, store} of resources.splice(0)) {p.close(); store.close()} jest.clearAllTimers()})
const tick = async () => {for (let i = 0; i < 20; i++) await Promise.resolve()}
function setup() {
    const mqtt = {connectionEpoch: 1, connected: true, isConnected: () => mqtt.connected,
        queuePublish: jest.fn(), observePublication: jest.fn(), publish: jest.fn().mockResolvedValue(), subscribe: jest.fn().mockResolvedValue(true),
        openRecoveryReader: jest.fn(receive => {mqtt.read = receive; return {close: jest.fn(), subscribe: mqtt.subscribe}}),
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
const retained = {retain: true, qos: 1}
async function barrier(p, mqtt) {
    await tick()
    mqtt.read(`${p.base}/inventory`, '', retained)
    await tick()
    if (p.cleaning) await p.cleaning
}
it('F2 waits through delayed SUBACK and retained delivery without overwriting cleanup knowledge', async () => {
    const {p, mqtt} = setup()
    let acknowledge
    mqtt.subscribe.mockImplementationOnce(() => new Promise(resolve => {acknowledge = resolve}))
    p.beginRecovery()
    await jest.advanceTimersByTimeAsync(5000)
    expect(p.ready).toBe(false)
    expect(mqtt.queuePublish.mock.calls.some(([topic]) => topic.endsWith('/inventory') || topic.includes('/Lesbar/'))).toBe(false)
    mqtt.read(`${p.base}/inventory`, old, retained)
    expect(p.ready).toBe(false)
    acknowledge(true); await tick()
    if (p.cleaning) await p.cleaning
    expect(p.ready).toBe(true)
    expect(p.inventory.cleanupAddresses).toContain(7)
    expect(p.inventory.scalarPoints).toContainEqual({address: 7, group: 'inputs'})
    expect(p.inventory.readablePoints.some(profile => profile.token === 'Old__0007')).toBe(true)
})
it('F2 supports an empty ordered broker only after live delivery and retained readback', async () => {
    const {p, mqtt, diagnose} = setup()
    await tick()
    expect(p.ready).toBe(false)
    await jest.advanceTimersByTimeAsync(10001)
    expect(p.ready).toBe(false)
    expect(mqtt.openRecoveryReader.mock.results[0].value.close).toHaveBeenCalledTimes(1)
    expect(diagnose).toHaveBeenCalledWith('inventory-recovery-waiting: no retained inventory or verified ordered replay; journal publication paused')
    await jest.advanceTimersByTimeAsync(1000)
    const probeTopic = `${p.base}/_recovery`
    const probe = (id, retain) => ({qos: 1, retain, properties: {subscriptionIdentifier: id}})
    const baseline = mqtt.publish.mock.calls.at(-1)[1]
    mqtt.read(probeTopic, baseline, probe(2, true)); await tick()
    const live = mqtt.publish.mock.calls.at(-1)[1]
    mqtt.read(probeTopic, live, probe(2, false)); await tick()
    expect(p.ready).toBe(false)
    mqtt.read(probeTopic, baseline, probe(2, true)); await tick()
    expect(p.ready).toBe(false)
    mqtt.read(probeTopic, baseline, probe(3, true)); await tick()
    if (p.cleaning) await p.cleaning
    expect(p.ready).toBe(true)

    // A reconnect may land on a fresh broker with the same locally desired journal.
    const journal = p.inventoryText
    mqtt.publish.mockClear()
    mqtt.connectionEpoch++; mqtt.before(); mqtt.connect()
    await tick()
    expect(mqtt.publish.mock.calls.some(([topic]) => topic.endsWith('/inventory'))).toBe(false)
    await barrier(p, mqtt)
    expect(mqtt.publish).toHaveBeenCalledWith(`${p.base}/inventory`, journal,
        {qos: 1, retain: true}, {retry: false})
})
it('F2 rejects stale epoch probes and fails closed on malformed or late unseen retained journals', async () => {
    const {p, mqtt, diagnose} = setup()
    await tick()
    const stale = mqtt.read
    mqtt.connectionEpoch++; mqtt.before(); mqtt.connect()
    await tick()
    stale(`${p.base}/inventory`, '', retained)
    expect(p.ready).toBe(false)
    await barrier(p, mqtt)
    mqtt.read(`${p.base}/inventory`, old, retained)
    expect(p.ready).toBe(false)
    expect(diagnose).toHaveBeenCalledWith('inventory-recovery-ordering-violation: publication paused')
    expect(p.remembered.has(7)).toBe(true)
    const next = setup()
    next.mqtt.read(`${next.p.base}/inventory`, '{broken', retained)
    next.mqtt.read(`${next.p.base}/inventory`, '', retained)
    await tick()
    expect(next.p.ready).toBe(false)
    expect(next.mqtt.queuePublish.mock.calls.some(([topic]) => topic.endsWith('/inventory'))).toBe(false)
})
it('F4 retries journal/rename cleanup failure from latest source with bounded backoff and cancels on close', async () => {
    const {p, mqtt} = setup()
    mqtt.publish.mockImplementation(async (topic) => {if (topic.endsWith('/inventory')) throw new Error('temporary')})
    await barrier(p, mqtt)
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
