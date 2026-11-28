import { jest, describe, it, expect, afterEach } from '@jest/globals'
import config from '../src/config/config.mjs'
import Telenot from '../src/services/telenot/TelenotService.mjs'
import { encodeFrame, encodeQuery, ACK } from '../src/services/native/Protocol.mjs'
const originalTelenot = config.Telenot
const originalNative = config.NativeDiscovery
const originalEnv = process.env.NATIVE_DISCOVERY
const panels = []
afterEach(async () => {
    for (const p of panels.splice(0)) await p.close()
    config.Telenot = originalTelenot
    config.NativeDiscovery = originalNative
    if (originalEnv === undefined) delete process.env.NATIVE_DISCOVERY
    else process.env.NATIVE_DISCOVERY = originalEnv
    jest.clearAllTimers()
})
function panel(legacy = null) {
    config.NativeDiscovery = true
    if (legacy) config.Telenot = legacy
    else delete config.Telenot
    const logger = Object.fromEntries(['info', 'error', 'warn', 'debug', 'verbose'].map(k => [k, jest.fn()]))
    const mqtt = {queuePublish: jest.fn(), publish: jest.fn().mockResolvedValue(), subscribe: jest.fn().mockResolvedValue(),
        onMessage: jest.fn(), removeAllListeners: jest.fn(), onConnected: jest.fn(() => () => {}),
        isConnected: () => true, forgetPublications: jest.fn(), removeMessageListener: jest.fn()}
    const p = new Telenot(logger, mqtt)
    panels.push(p)
    p.socketManager.sendData = jest.fn().mockResolvedValue()
    p.socketManager.getConnectionStatus = () => true
    p.socketManager.closeConnection = jest.fn().mockResolvedValue()
    p.socketManager.createConnection = jest.fn()
    return {p, mqtt, send: p.socketManager.sendData}
}
const block = (base, ext, bytes, device = 0) => encodeFrame([0x73, 2, bytes.length + 4, 0x24, device, base >> 8, base & 255, ext, ...bytes])
const poll = encodeFrame([0x40, 2])
describe('automatic opt-in native lifecycle', () => {
    it('works without static addresses and publishes early cyclic state without waiting for MQTT', async () => {
        const {p, mqtt, send} = panel()
        await p.init()
        mqtt.publish.mockImplementation(() => new Promise(() => {}))
        await p.socketHandler.handleData(block(0, 1, [0x7f], 0x10))
        expect(send).toHaveBeenLastCalledWith(ACK)
        await p.socketHandler.handleData(poll)
        expect(send).toHaveBeenLastCalledWith(encodeQuery())
        await p.socketHandler.handleData(block(0, 0x71, [0x7f]))
        await jest.advanceTimersByTimeAsync(1)
        const state = mqtt.queuePublish.mock.calls.filter(c => c[0].endsWith('/points/0007/state')).at(-1)
        expect(JSON.parse(state[1])).toMatchObject({name: null, state: 'ON', valid: true})
        expect(p.native.discovery.points.size).toBe(1)
    })
    it('derives native-only alarm state from verified cyclic bits and preserves virtual night controls', async () => {
        const {p, mqtt, send} = panel()
        await p.init()
        await p.socketHandler.handleData(block(0x530, 2, [0xfd]))
        await jest.advanceTimersByTimeAsync(1)
        expect(p.stateManager.determineAlarmState()).toBe('armed_home')
        p.commandHandler.handleCommand('ARM_NIGHT')
        await Promise.resolve()
        expect(send).toHaveBeenLastCalledWith(Buffer.from('680909687301050200053102621516', 'hex'))
        await p.socketHandler.handleData(block(0x530, 2, [0xfd]))
        await jest.advanceTimersByTimeAsync(1)
        expect(p.stateManager.determineAlarmState()).toBe('armed_night')
        // Spontaneous disarmed text cannot override the cyclic snapshot.
        const event = encodeFrame([0x73, 2, 5, 2, 0, 5, 0x30, 1, 0xe1])
        await p.socketHandler.handleData(event)
        expect(p.stateManager.determineAlarmState()).toBe('armed_night')
        expect(mqtt.queuePublish.mock.calls.some(c => c[0] === config.Connection.mqttConfig.stateTopic && c[1] === 'armed_night')).toBe(true)
    })
    it('invalidates generations and queued replay on restart/disconnect and rescans only when live', async () => {
        const {p, mqtt, send} = panel()
        await p.init()
        await p.socketHandler.handleData(poll)
        await p.socketHandler.handleData(block(0, 0x71, [0xfe]))
        await p.socketHandler.handleData(block(0, 1, [0xfe]))
        await jest.advanceTimersByTimeAsync(1)
        const before = p.native.store.generation
        await p.socketHandler.handleData(encodeFrame([0x73, 2, 5, 2, 0, 255, 255, 1, 0x53]))
        expect(p.native.store.generation).toBe(before + 1)
        expect(p.native.store.get(0, 1).valid).toBe(false)
        expect(p.native.discovery.points.size).toBe(0)
        expect(mqtt.forgetPublications).toHaveBeenCalledWith(`${config.Connection.mqttConfig.publishTopic}/native/`)
        await p.socketHandler.handleData(poll)
        expect(send).toHaveBeenLastCalledWith(ACK)
        await jest.advanceTimersByTimeAsync(4000)
        await p.socketHandler.handleData(poll)
        expect(send).toHaveBeenLastCalledWith(encodeQuery())
        p.socketHandler.resetConnection()
        expect(p.native.live).toBe(false)
        await jest.advanceTimersByTimeAsync(4000)
        const count = send.mock.calls.length
        expect(send).toHaveBeenCalledTimes(count)
    })
    it('expires panel liveness and clears current state coverage', async () => {
        const {p} = panel()
        await p.init()
        await p.socketHandler.handleData(block(0, 1, [0xfe]))
        await jest.advanceTimersByTimeAsync(60001)
        expect(p.native.live).toBe(false)
        expect(p.native.store.get(0, 1).valid).toBe(false)
    })
    it('leaves native mode disabled by default', () => {
        config.NativeDiscovery = false
        delete process.env.NATIVE_DISCOVERY
        const logger = Object.fromEntries(['info', 'error', 'warn', 'debug'].map(k => [k, jest.fn()]))
        const p = new Telenot(logger, {})
        expect(p.native).toBeNull()
    })
})

it('AP10 preserves static legacy topics and alarm mappings alongside native discovery', async () => {
    const {p, mqtt} = panel({
        alarmStateTopics: {armed_home: 'legacy/contact'},
        MELDEGRUPPEN: {name: 'MELDEGRUPPEN', offset: 12,
            positions: [{name: 'Legacy sensor', name_ha: 'Existing label', topic: 'legacy/contact', hex: '00', inverted: false}]},
    })
    await p.init()
    expect(p.native.usesNativeAlarm).toBe(false)
    await p.socketHandler.handleData(block(0, 1, [255]))
    const call = mqtt.queuePublish.mock.calls.find(([topic]) => topic === 'legacy/contact')
    expect(JSON.parse(call[1])).toMatchObject({name: 'Existing label', state: 'ON'})
    expect(call[2]).toEqual({retain: true})
    expect(p.stateManager.determineAlarmState()).toBe('armed_home')
})

it('F21 consumes typed discovery records without raw INVALID logs and preserves mixed legacy cyclic blocks', async () => {
    const {p, mqtt} = panel({
        MELDEGRUPPEN: {name: 'MELDEGRUPPEN', offset: 12, positions: [
            {name: 'Anonymous input', name_ha: 'Anonymous input', topic: 'legacy/input', hex: '00', inverted: false},
            {name: 'Anonymous split', name_ha: 'Anonymous split', topic: 'legacy/split', hex: '08', inverted: false}]},
        MELDEBEREICHE: {name: 'MELDEBEREICHE', offset: 10, positions: [
            {name: 'Anonymous status', name_ha: 'Anonymous status', topic: 'legacy/output', hex: '10', inverted: false}]},
    })
    await p.init()
    const records = [5, 0x24, 0, 0, 0, 0x71, 254,
        6, 0x0c, 1, 0, 7, 0x73, 254, 8, 1, 0x54, 65,
        2, 0x11, 0, 0x19, 5, 0x24, 0, 0, 0, 1, 254,
        5, 0x24, 0, 5, 0, 2, 255]
    await p.socketHandler.handleData(encodeFrame([0x73, 2, ...records]))
    const sent = topic => JSON.parse(mqtt.queuePublish.mock.calls.filter(([t]) => t === topic).at(-1)[1])
    expect(sent('legacy/input').state).toBe('OFF')
    expect(sent('legacy/output').state).toBe('ON')
    await p.socketHandler.handleData(encodeFrame([0x73, 2, 1, 0x99, 66, 5, 0x24, 0, 0, 8, 1, 255]))
    expect(sent('legacy/split').state).toBe('ON')
    expect(p.logger.warn).toHaveBeenCalledWith('Unknown native record: type=99 bytes=1')
    expect(p.logger.warn.mock.calls.flat().join(' ')).not.toMatch(/Unknown Message Type|INVALID|6873/)
    expect(p.logger.debug.mock.calls.flat().join(' ')).not.toContain('INVALID')
    await p.socketHandler.handleData(encodeFrame([0x73, 2, 5, 0x24, 0]))
    expect(p.logger.warn).toHaveBeenCalledWith('Invalid native records: Truncated GMS record')
})

it('F21 reports unknown native records even without static configuration', async () => {
    const {p} = panel()
    await p.init()
    await p.socketHandler.handleData(encodeFrame([0x73, 2, 1, 0x99, 65]))
    expect(p.logger.warn).toHaveBeenCalledWith('Unknown native record: type=99 bytes=1')
})
