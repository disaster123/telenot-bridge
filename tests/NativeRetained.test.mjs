import { jest, describe, it, expect } from '@jest/globals'
import Publisher from '../src/services/native/NativePublisher.mjs'
import Discovery from '../src/services/native/Discovery.mjs'
import Store from '../src/services/native/AddressStateStore.mjs'
function setup() {
    const writes = []
    const mqtt = {queuePublish: jest.fn((topic, value) => writes.push([topic, value])),
        publish: jest.fn(async (topic, value) => {writes.push([topic, value])}),
        isConnected: () => true, forgetPublications: jest.fn()}
    const p = new Publisher(mqtt, 'root')
    p.ready = true // Isolated publication tests start after successful journal recovery.
    const d = new Discovery()
    d.phase = 'complete'
    d.occupancy.closed = true
    const store = new Store()
    return {p, d, store, mqtt, writes}
}
const prior = (scope = 'root/native', address = 7) => JSON.stringify({schema: 1, panel: 'complex400', scope,
    points: [{address, addressHex: '0007'}], cleanupAddresses: [8]})
describe('retained native lifecycle', () => {
    it('never deletes after partial occupancy and validates retained scope and addresses', () => {
        const {p, d, store, mqtt} = setup()
        p.readPrior(prior('other/native'))
        p.readPrior(prior('root/native', -1))
        expect(p.remembered.size).toBe(0)
        p.readPrior(prior())
        p.snapshot(d, store, true)
        expect(mqtt.publish.mock.calls.every(([topic]) => topic.endsWith('/inventory'))).toBe(true)
        expect(p.inventory.cleanupAddresses).toEqual([7, 8])
        store.close()
    })
    it('journals deletion knowledge before zero-byte retained clears and commits inventory last', async () => {
        const {p, d, store, writes} = setup()
        p.readPrior(prior())
        d.occupancy.closed = true
    Object.defineProperty(d.occupancy, 'authoritative', {get: () => true})
        p.snapshot(d, store, true)
        await p.cleaning
        const clears = writes.filter(([, value]) => Buffer.isBuffer(value))
        expect(clears.map(([topic]) => topic)).toEqual(['root/native/points/0007/state', 'root/native/points/0008/state'])
        expect(clears.every(([, value]) => value.length === 0)).toBe(true)
        const journalIndex = writes.findIndex(([t, v]) => t.endsWith('/inventory') && JSON.parse(v).cleanupAddresses.length === 2)
        expect(journalIndex).toBeLessThan(writes.findIndex(([, v]) => Buffer.isBuffer(v)))
        expect(JSON.parse(writes.at(-1)[1]).cleanupAddresses).toEqual([])
        expect(p.remembered.size).toBe(0)
        store.close()
    })
    it('preserves the journal on interruption and prevents further deletion after panel reset', async () => {
        const {p, d, store, mqtt} = setup()
        p.readPrior(prior())
        d.occupancy.closed = true
    Object.defineProperty(d.occupancy, 'authoritative', {get: () => true})
        let release
        mqtt.publish.mockImplementationOnce(() => new Promise(r => {release = r}))
        p.snapshot(d, store, true)
        const running = p.cleaning
        p.invalidate(2)
        release()
        await running
        expect(mqtt.publish.mock.calls.every(([topic]) => topic.endsWith('/inventory'))).toBe(true)
        expect(p.inventory.cleanupAddresses).toEqual([7, 8])
        expect(p.remembered.size).toBe(2)
        store.close()
    })
})

it('AP10 invalidates prior-process retained states before partial discovery can leave stale values live', () => {
    const {p, d, store, mqtt} = setup()
    p.readPrior(prior())
    const point = mqtt.queuePublish.mock.calls.find(([topic]) => topic.endsWith('/points/0007/state'))
    expect(JSON.parse(point[1])).toMatchObject({address: 7, state: null, valid: false})
    p.snapshot(d, store, true)
    expect(p.inventory.cleanupAddresses).toEqual([7, 8])
    expect(mqtt.publish.mock.calls.every(([topic]) => topic.endsWith('/inventory'))).toBe(true)
    store.close()
})

it('F17 journals scalar cleanup across interruptions and never deletes on partial coverage', async () => {
    const {p, d, store, mqtt, writes} = setup()
    p.readPrior(JSON.stringify({schema: 1, panel: 'complex400', scope: 'root/native', points: [],
        cleanupAddresses: [0x570], scalarPoints: [{address: 0x570, group: 'reporting_areas'}]}))
    p.snapshot(d, store, true)
    await p.cleaning
    expect(mqtt.publish.mock.calls.every(([topic]) => topic.endsWith('/inventory'))).toBe(true)
    expect(p.inventory.scalarPoints).toEqual([{address: 0x570, group: 'reporting_areas'}])
    d.occupancy.closed = true
    Object.defineProperty(d.occupancy, 'authoritative', {get: () => true})
    mqtt.publish.mockImplementation(async (topic, value) => {
        writes.push([topic, value])
        if (topic.endsWith('/reporting_areas/0570/state')) throw new Error('interrupted')
    })
    p.snapshot(d, store, true)
    await p.cleaning
    expect(p.inventory.cleanupAddresses).toEqual([0x570])
    expect(p.inventory.scalarPoints).toHaveLength(1)
    const next = setup()
    next.p.readPrior(JSON.stringify(p.inventory))
    next.d.occupancy.closed = true
    Object.defineProperty(next.d.occupancy, 'authoritative', {get: () => true})
    next.p.snapshot(next.d, next.store, true)
    await next.p.cleaning
    const clears = next.writes.filter(([, v]) => Buffer.isBuffer(v))
    expect(clears.map(([t]) => t)).toEqual(['root/native/points/0570/state',
        ...['name', 'name_status', 'state', 'valid', 'disabled', 'disabled_valid'].map(f => `root/native/reporting_areas/0570/${f}`)])
    expect(clears.every(([, v]) => v.length === 0)).toBe(true)
    expect(JSON.parse(next.writes.at(-1)[1])).toMatchObject({cleanupAddresses: [], scalarPoints: []})
    expect(JSON.parse(next.writes.find(([t, v]) => t.endsWith('/inventory') && typeof v === 'string')[1]).scalarPoints).toHaveLength(1)
    store.close()
    next.store.close()
})

it('F17 rejects untrusted scalar journal groups before adding cleanup knowledge', () => {
    const {p, store} = setup()
    for (const profile of [{address: 1, group: 'outputs'}, {address: -1, group: 'inputs'},
        {address: 0x570, group: '../reporting_areas'}, {address: 0x570, group: 'security_areas'}]) {
        p.readPrior(JSON.stringify({schema: 1, panel: 'complex400', scope: 'root/native', points: [],
            cleanupAddresses: [1], scalarPoints: [profile]}))
    }
    expect(p.scalarPoints.size).toBe(0)
    expect(p.remembered.size).toBe(0)
    store.close()
})

it('F17 invalidates a superseded namespace but clears its scalar topics only after authoritative coverage', async () => {
    const {p, d, store, mqtt, writes} = setup()
    p.readPrior(JSON.stringify({schema: 1, panel: 'complex400', scope: 'root/native', points: [],
        cleanupAddresses: [], scalarPoints: [{address: 0x510, group: 'inputs'}]}))
    d.occupancy.ingest({occupancy: true, device: 0, address: 0x510, ext: 0x72, bits: Buffer.from([254])})
    p.snapshot(d, store, true)
    expect(mqtt.queuePublish.mock.calls.filter(([t]) => t.endsWith('/inputs/0510/valid')).at(-1)[1]).toBe('false')
    await p.cleaning
    expect(mqtt.publish.mock.calls.every(([topic]) => topic.endsWith('/inventory'))).toBe(true)
    d.occupancy.closed = true
    Object.defineProperty(d.occupancy, 'authoritative', {get: () => true})
    p.snapshot(d, store, true)
    await p.cleaning
    const clears = writes.filter(([, v]) => Buffer.isBuffer(v)).map(([t]) => t)
    expect(clears).toEqual(['name', 'name_status', 'state', 'valid'].map(f => `root/native/inputs/0510/${f}`))
    expect(p.inventory.scalarPoints).toEqual([{address: 0x510, group: 'outputs'}])
    store.close()
})
