import {addSyntheticPoint} from './helpers/points.mjs'
import { jest, describe, it, expect, afterEach } from '@jest/globals'
import Publisher from '../src/services/native/NativePublisher.mjs'
import Discovery from '../src/services/native/Discovery.mjs'
import Store from '../src/services/native/AddressStateStore.mjs'
import MqttPublisher from '../src/services/mqtt/MqttPublisher.mjs'
import config from '../src/config.mjs'
const jsonMode = config.Connection.mqttConfig.use_json_payload
afterEach(() => { config.Connection.mqttConfig.use_json_payload = jsonMode })
function setup() {
    const mqtt = {queuePublish: jest.fn(), publish: jest.fn().mockResolvedValue(),
        isConnected: () => true, forgetPublications: jest.fn()}
    const p = new Publisher(mqtt, 'test/root')
    p.ready = true // Isolated publication tests start after successful journal recovery.
    const d = new Discovery()
    const s = new Store()
    const add = (address, ext, name = 'Anonymous point', nameStatus = 'known') => {
        addSyntheticPoint(d, address, ext, name, nameStatus)
    }
    const status = (address, ext, raw = 255) => s.ingest({kind: 'data', records: [
        {kind: 'block', address, ext, device: 0, bits: Buffer.from([raw])}]})
    const latest = suffix => mqtt.queuePublish.mock.calls.filter(([t]) => t === `${p.base}/${suffix}`).at(-1)?.[1]
    return {mqtt, p, d, s, add, status, latest}
}
describe('F17 native scalar MQTT contract', () => {
    it('uses only protocol groups, preserves names, and keeps JSON points compatible', async () => {
        const {p, d, s, add, status, latest, mqtt} = setup()
        add(1, 0x71, 'ä Duplicate')
        add(2, 0x71, 'ä Duplicate')
        add(3, 0x71, null, 'blank')
        add(4, 0x71, null, 'timeout')
        add(0x510, 0x72)
        add(0x530, 0x72, 'Original panel name')
        add(0x534, 0x72)
        add(0x537, 0x72)
        add(0x538, 0x72)
        status(0, 1)
        status(0x510, 2, 254)
        p.snapshot(d, s, true)
        await p.cleaning
        expect(latest('inputs/0001/name')).toBe('ä Duplicate')
        expect(latest('inputs/0002/name')).toBe('ä Duplicate')
        expect(latest('inputs/0003/name')).toBe('UNKNOWN')
        expect(latest('inputs/0003/name_status')).toBe('blank')
        expect(latest('inputs/0004/name_status')).toBe('timeout')
        expect(latest('inputs/0004/state')).toBe('OFF')
        expect(latest('inputs/0004/valid')).toBe('true')
        expect(latest('outputs/0510/state')).toBe('ON')
        expect(latest('security_areas/0530/name')).toBe('Original panel name')
        expect(latest('security_areas/0530/state')).toBe('UNKNOWN')
        expect(latest('security_areas/0530/valid')).toBe('false')
        expect(latest('security_areas/0530/area')).toBe('1')
        expect(latest('security_areas/0530/status_label')).toBe('disarmed')
        expect(latest('security_areas/0534/status_label')).toBe('UNKNOWN')
        expect(latest('security_areas/0537/status_label')).toBe('UNKNOWN')
        expect(latest('security_areas/0538/name')).toBeUndefined()
        expect(latest('system_status/0538/name')).toBe('Anonymous point')
        expect(JSON.parse(latest('points/0001/state'))).toMatchObject({address: 1, name: 'ä Duplicate', state: 'OFF', valid: true})
        const count = mqtt.queuePublish.mock.calls.length
        p.snapshot(d, s, true)
        expect(mqtt.queuePublish).toHaveBeenCalledTimes(count)
        s.close()
    })
    it('pairs only occupied protocol-confirmed reporting/bypass addresses, with independent validity', async () => {
        const {p, d, s, add, status, latest} = setup()
        add(0x570, 0x72, 'Same name')
        add(0x571, 0x72, 'Same name')
        add(0x5f0, 0x72, 'Different name')
        add(0x5f1, 0x71, 'Same name')
        status(0x570, 2, 255)
        p.snapshot(d, s, true)
        await p.cleaning
        expect(latest('reporting_areas/0570/state')).toBe('OFF')
        expect(latest('reporting_areas/0570/valid')).toBe('true')
        expect(latest('reporting_areas/0570/disabled')).toBe('UNKNOWN')
        expect(latest('reporting_areas/0570/disabled_valid')).toBe('false')
        status(0x5f0, 2, 254)
        p.snapshot(d, s, true)
        expect(latest('reporting_areas/0570/disabled')).toBe('ON')
        expect(latest('reporting_areas/0570/disabled_valid')).toBe('true')
        expect(latest('reporting_area_bypasses/05F0/state')).toBe('ON')
        // Status coverage alone is not confirmation that 05F1 is occupied.
        expect(latest('reporting_areas/0571/disabled')).toBe('UNKNOWN')
        s.reset()
        status(0x5f0, 2, 255)
        p.snapshot(d, s, true)
        expect(latest('reporting_areas/0570/state')).toBe('UNKNOWN')
        expect(latest('reporting_areas/0570/valid')).toBe('false')
        expect(latest('reporting_areas/0570/disabled')).toBe('OFF')
        expect(latest('reporting_areas/0570/disabled_valid')).toBe('true')
        s.close()
    })
    it('invalidates retained scalars on reset and journals their address/group identity without names', async () => {
        const {p, d, s, add, status, latest} = setup()
        add(0x570, 0x72)
        add(0x5f0, 0x72)
        status(0x570, 2)
        status(0x5f0, 2)
        p.snapshot(d, s, true)
        await p.cleaning
        p.invalidate(2)
        expect(latest('reporting_areas/0570/state')).toBe('UNKNOWN')
        expect(latest('reporting_areas/0570/valid')).toBe('false')
        expect(latest('reporting_areas/0570/disabled')).toBe('UNKNOWN')
        expect(latest('reporting_areas/0570/disabled_valid')).toBe('false')
        expect(p.inventory.scalarPoints).toEqual([
            {address: 0x570, group: 'reporting_areas'}, {address: 0x5f0, group: 'reporting_area_bypasses'}])
        const next = setup()
        next.p.readPrior(JSON.stringify(p.inventory))
        expect(next.latest('reporting_area_bypasses/05F0/valid')).toBe('false')
        expect(next.latest('reporting_areas/0570/disabled')).toBe('UNKNOWN')
        expect(next.p.inventory).toBeNull()
        expect(next.p.scalarPoints.size).toBe(2)
        s.close()
        next.s.close()
    })
    it('passes scalar names/state through use_json_payload=true without parsing, wrapping or warnings', async () => {
        config.Connection.mqttConfig.use_json_payload = true
        const {p, d, s, add, status, mqtt} = setup()
        const logger = Object.fromEntries(['info', 'debug', 'warn', 'error'].map(k => [k, jest.fn()]))
        const client = {connected: true, publish: jest.fn((t, m, o, cb) => cb())}
        const publisher = new MqttPublisher(client, logger)
        const work = []
        mqtt.queuePublish.mockImplementation((t, m, o) => {work.push(publisher.publish(t, m, o))})
        add(1, 0x71, '{"label" : "anonymous"}')
        add(2, 0x71, '[anonymous')
        add(3, 0x71, '"quoted name"')
        status(0, 1)
        p.snapshot(d, s, true)
        await p.cleaning
        await Promise.all(work)
        const sent = suffix => client.publish.mock.calls.find(([t]) => t === `${p.base}/${suffix}`)
        expect(sent('inputs/0001/name')[1]).toBe('{"label" : "anonymous"}')
        expect(sent('inputs/0002/name')[1]).toBe('[anonymous')
        expect(sent('inputs/0003/name')[1]).toBe('"quoted name"')
        expect(sent('inputs/0001/state')[1]).toBe('OFF')
        expect(sent('inputs/0001/valid')[1]).toBe('true')
        expect(sent('inputs/0001/name')[2]).toEqual({qos: 1, retain: true})
        expect(logger.warn).not.toHaveBeenCalled()
        s.close()
    })
})
