import { jest, describe, it, expect, afterEach } from '@jest/globals'
import config from '../src/config.mjs'
import Telenot from '../src/services/telenot/TelenotService.mjs'
import { encodeFrame, encodeQuery, ACK } from '../src/services/native/Protocol.mjs'
const panels = []
afterEach(async () => {
    for (const p of panels.splice(0)) await p.close()
    jest.clearAllTimers()
})
function panel() {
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
describe('automatic native lifecycle', () => {
    it('keeps wire traffic moving while early cyclic state waits for the inventory ACK', async () => {
        const {p, mqtt, send} = panel()
        let acknowledge
        mqtt.publish.mockImplementation(async (topic, value) => {
            if (topic.endsWith('/_recovery')) {
                p.native.publisher.receiveInventory(topic, value, {retain: false})
            } else {
                await new Promise(resolve => { acknowledge = resolve })
            }
        })
        await p.init()
        await p.socketHandler.handleData(block(0, 1, [0x7f], 0x10))
        expect(send).toHaveBeenLastCalledWith(ACK)
        await p.socketHandler.handleData(poll)
        expect(send).toHaveBeenLastCalledWith(encodeQuery())
        await p.socketHandler.handleData(block(0, 0x71, [0x7f]))
        await jest.advanceTimersByTimeAsync(1)
        expect(mqtt.queuePublish.mock.calls.some(c => c[0].endsWith('/points/0007/state'))).toBe(false)
        acknowledge()
        await p.native.publisher.cleaning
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
    it('always enables native mode even when obsolete flags are supplied', async () => {
        const previous = process.env.NATIVE_DISCOVERY
        process.env.NATIVE_DISCOVERY = 'false'
        try {
            const {p} = panel()
            expect(p.native).toBeTruthy()
            await p.init()
            expect(p.native.publisher).toBeTruthy()
        } finally {
            if (previous === undefined) delete process.env.NATIVE_DISCOVERY
            else process.env.NATIVE_DISCOVERY = previous
        }
    })
})

it('F21 consumes typed discovery records without sensitive logs and preserves mixed cyclic blocks', async () => {
    const {p, mqtt} = panel()
    await p.init()
    const records = [5, 0x24, 0, 0, 0, 0x71, 254,
        6, 0x0c, 1, 0, 7, 0x73, 254, 8, 1, 0x54, 65,
        2, 0x11, 0, 0x19, 5, 0x24, 0, 0, 0, 1, 254,
        5, 0x24, 0, 5, 0, 2, 255]
    await p.socketHandler.handleData(encodeFrame([0x73, 2, ...records]))
    expect(p.native.store.get(0, 1).state).toBe('ON')
    expect(p.native.store.get(0x500, 2).state).toBe('OFF')
    await p.socketHandler.handleData(encodeFrame([0x73, 2, 1, 0x99, 66, 5, 0x24, 0, 0, 8, 1, 255]))
    expect(p.native.store.get(8, 1).state).toBe('OFF')
    expect(mqtt.queuePublish.mock.calls.every(([topic]) => !topic.startsWith('legacy/'))).toBe(true)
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

it('AP12 derives every general alarm state only from fresh verified area-1 cyclic bits', async () => {
    const {p, mqtt} = panel()
    await p.init()
    const alarm = () => mqtt.queuePublish.mock.calls.filter(([topic]) => topic === config.Connection.mqttConfig.stateTopic).at(-1)[1]
    expect(alarm()).toEqual(Buffer.alloc(0))
    for (const [bits, state] of [[0xfe, 'disarmed'], [0xfd, 'armed_home'], [0xfb, 'armed_away'], [0xf7, 'triggered']]) {
        await p.socketHandler.handleData(block(0x530, 2, [bits]))
        await jest.advanceTimersByTimeAsync(1)
        expect(p.stateManager.determineAlarmState()).toBe(state)
        expect(alarm()).toBe(state)
    }
    // Neither occupancy nor historical messages can replace current cyclic data.
    await p.socketHandler.handleData(block(0x530, 0x72, [0xfe]))
    await p.socketHandler.handleData(encodeFrame([0x73, 2, 5, 2, 0, 5, 0x30, 1, 0xe1]))
    await jest.advanceTimersByTimeAsync(1)
    expect(alarm()).toBe('triggered')
    await p.socketHandler.handleData(block(0x530, 2, [0xfc])) // Contradictory modes, no alarm.
    await jest.advanceTimersByTimeAsync(1)
    expect(p.stateManager.determineAlarmState()).toBeNull()
    expect(alarm()).toEqual(Buffer.alloc(0))
    await p.socketHandler.handleData(block(0x530, 2, [0xfd]))
    await jest.advanceTimersByTimeAsync(1)
    // Link traffic continues while per-address area coverage expires.
    await jest.advanceTimersByTimeAsync(59000)
    await p.socketHandler.handleData(poll)
    await jest.advanceTimersByTimeAsync(1001)
    expect(p.native.live).toBe(true)
    expect(p.stateManager.determineAlarmState()).toBeNull()
    expect(alarm()).toEqual(Buffer.alloc(0))
    await p.socketHandler.handleData(block(0x530, 2, [0xfe]))
    await jest.advanceTimersByTimeAsync(1)
    expect(alarm()).toBe('disarmed')
    p.socketHandler.resetConnection()
    expect(p.stateManager.determineAlarmState()).toBeNull()
    expect(alarm()).toEqual(Buffer.alloc(0))
})

it('F8 rejects malformed/unsupported-only activity for liveness while accepting supported mixed traffic and real link polls/ACKs', async () => {
    const {p, mqtt} = panel()
    mqtt.markPanelTraffic = jest.fn()
    await p.init()
    const unsupported = encodeFrame([0x73, 2, 5, 0x24, 3, 0, 0, 1, 254])
    const unknown = encodeFrame([0x73, 2, 1, 0x99, 65])
    await p.socketHandler.handleData(unknown)
    await p.socketHandler.handleData(unsupported)
    await p.socketHandler.handleData(encodeFrame([0x73, 2, 5, 0x24, 0]))
    expect(p.native.live).toBe(false)
    expect(mqtt.markPanelTraffic).not.toHaveBeenCalled()
    await p.socketHandler.handleData(poll)
    expect(p.native.live).toBe(true)
    await p.socketHandler.handleData(block(0x530, 2, [0xfd]))
    await jest.advanceTimersByTimeAsync(30000)
    await p.socketHandler.handleData(ACK)
    for (let tick = 0; tick < 4; tick++) {
        await jest.advanceTimersByTimeAsync(16000)
        await p.socketHandler.handleData(unknown)
        await p.socketHandler.handleData(unsupported)
    }
    expect(p.native.live).toBe(false)
    expect(p.native.store.alarmState()).toBeNull()
    expect(mqtt.markPanelTraffic).toHaveBeenCalledTimes(3)
    await p.socketHandler.handleData(encodeFrame([0x73, 2, 1, 0x99, 65, 5, 0x24, 0, 5, 0x30, 2, 0xfe]))
    expect(p.native.live).toBe(true)
    expect(p.native.store.alarmState()).toBe('disarmed')
})

it('F6 occupancy contradictions suppress the general alarm despite otherwise fresh verified cyclic bits', async () => {
    const {p} = panel()
    await p.init()
    await p.socketHandler.handleData(block(0x530, 2, [0xfd]))
    expect(p.stateManager.determineAlarmState()).toBe('armed_home')
    p.native.discovery.occupancy.ingest({occupancy: true, device: 0, address: 0x530, ext: 0x72, bits: Buffer.from([254])})
    p.native.discovery.occupancy.ingest({occupancy: true, device: 0, address: 0x530, ext: 0x72, bits: Buffer.from([255])})
    expect(p.stateManager.determineAlarmState()).toBeNull()
    await p.socketHandler.handleData(block(0x530, 2, [0xfd]))
    expect(p.stateManager.determineAlarmState()).toBeNull()
})
