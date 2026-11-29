import { jest, describe, it, expect } from '@jest/globals'
import Publisher from '../src/services/native/NativePublisher.mjs'
import Discovery from '../src/services/native/Discovery.mjs'
import Store from '../src/services/native/AddressStateStore.mjs'
describe('native MQTT contract', () => {
    it('publishes stable address JSON, null unknown state, and no duplicate unchanged payloads', async () => {
        const mqtt = {queuePublish: jest.fn(), publish: jest.fn().mockResolvedValue(), isConnected: () => true}
        const p = new Publisher(mqtt, 'configured/root')
        p.ready = true
        const d = new Discovery()
        d.occupancy.ingest({occupancy: true, device: 0, address: 7, ext: 0x71, bits: Buffer.from([0xfe])})
        const s = new Store()
        p.snapshot(d, s, true)
        await p.cleaning
        const call = mqtt.queuePublish.mock.calls.find(c => c[0].endsWith('/points/0007/state'))
        expect(JSON.parse(call[1])).toMatchObject({address: 7, addressHex: '0007', name: null,
            kind: 'input', state: null, rawBit: null, valid: false})
        expect(call[2]).toEqual({qos: 1, retain: true})
        const count = mqtt.queuePublish.mock.calls.length
        p.snapshot(d, s, true)
        expect(mqtt.queuePublish).toHaveBeenCalledTimes(count)
        s.ingest({kind: 'data', records: [{kind: 'block', device: 0, address: 7, ext: 1, bits: Buffer.from([0xfe])}]})
        p.snapshot(d, s, true)
        expect(mqtt.publish.mock.calls.filter(c => c[0].endsWith('/inventory'))).toHaveLength(1)
        expect(JSON.parse(mqtt.queuePublish.mock.calls.filter(c => c[0].endsWith('/points/0007/state')).at(-1)[1]).state).toBe('ON')
        s.close()
    })
})
