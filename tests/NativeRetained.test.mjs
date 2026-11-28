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
    const d = new Discovery()
    d.phase = 'complete'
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
        expect(mqtt.publish).not.toHaveBeenCalled()
        expect(p.inventory.cleanupAddresses).toEqual([7, 8])
        store.close()
    })
    it('journals deletion knowledge before zero-byte retained clears and commits inventory last', async () => {
        const {p, d, store, writes} = setup()
        p.readPrior(prior())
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
        Object.defineProperty(d.occupancy, 'authoritative', {get: () => true})
        let release
        mqtt.publish.mockImplementationOnce(() => new Promise(r => {release = r}))
        p.snapshot(d, store, true)
        const running = p.cleaning
        p.invalidate(2)
        release()
        await running
        expect(mqtt.publish).toHaveBeenCalledTimes(1)
        expect(p.inventory.cleanupAddresses).toEqual([7, 8])
        expect(p.remembered.size).toBe(2)
        store.close()
    })
})

it('AP10 invalidates prior-process retained states before partial discovery can leave stale values live', () => {
    const {p, d, store, mqtt} = setup()
    p.readPrior(prior())
    const point = mqtt.queuePublish.mock.calls.find(([topic]) => topic.endsWith('/0007/state'))
    expect(JSON.parse(point[1])).toMatchObject({address: 7, state: null, valid: false})
    p.snapshot(d, store, true)
    expect(p.inventory.cleanupAddresses).toEqual([7, 8])
    expect(mqtt.publish).not.toHaveBeenCalled()
    store.close()
})
