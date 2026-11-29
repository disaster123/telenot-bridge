import {jest, it, expect} from '@jest/globals'
import StateManager from '../src/services/telenot/StateManager.mjs'
import config from '../src/config.mjs'

it('publishes only current verified alarm states and clears unknown retained state', async () => {
    const mqtt = {queuePublish: jest.fn()}
    const manager = new StateManager({error: jest.fn()}, mqtt)
    expect(manager.determineAlarmState()).toBeNull()
    await manager.publishAlarmState()
    expect(mqtt.queuePublish).toHaveBeenLastCalledWith(config.Connection.mqttConfig.stateTopic,
        Buffer.alloc(0), {retain: true, qos: 1}, expect.any(Function), expect.any(Function))
    for (const state of ['disarmed', 'armed_home', 'armed_away', 'armed_night', 'triggered']) {
        manager.source = () => state
        await manager.publishAlarmState()
        expect(mqtt.queuePublish.mock.calls.at(-1)[1]).toBe(state)
    }
    manager.source = () => null
    await manager.publishAlarmState()
    expect(mqtt.queuePublish.mock.calls.at(-1)[1]).toEqual(Buffer.alloc(0))
})

it('prepares reconnect replay from current source rather than cached state', () => {
    const mqtt = {observePublication: jest.fn()}
    const manager = new StateManager({}, mqtt)
    manager.source = () => 'armed_night'
    manager.prepareReplay()
    expect(mqtt.observePublication).toHaveBeenLastCalledWith(config.Connection.mqttConfig.stateTopic, 'armed_night', {retain: true, qos: 1})
    manager.source = () => null
    manager.prepareReplay()
    expect(mqtt.observePublication.mock.calls.at(-1)[1]).toEqual(Buffer.alloc(0))
})

it('propagates direct publication errors and logs queued publication failures', async () => {
    const logger = {error: jest.fn()}
    const direct = new StateManager(logger, {publish: jest.fn().mockRejectedValue(new Error('offline'))})
    await expect(direct.publishAlarmState()).rejects.toThrow('offline')
    const mqtt = {queuePublish: jest.fn()}
    const manager = new StateManager(logger, mqtt)
    await manager.publishAlarmState()
    mqtt.queuePublish.mock.calls[0][4](new Error('offline'))
    expect(logger.error).toHaveBeenCalledWith('Alarm publication failed: Error: offline')
})
