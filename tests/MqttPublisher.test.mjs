import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import MqttPublisher from '../src/services/mqtt/MqttPublisher.mjs'
import config from '../src/config/config.mjs'

describe('MqttPublisher', () => {
    let mockClient, mockLogger, mqttPublisher
    const originalJsonPayload = config.Connection.mqttConfig.use_json_payload

    afterEach(() => {
        config.Connection.mqttConfig.use_json_payload = originalJsonPayload
    })

    beforeEach(() => {
        mockClient = {
            publish: jest.fn(),
            connected: true,
        }

        mockLogger = {
            debug: jest.fn(),
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
        }

        mqttPublisher = new MqttPublisher(mockClient, mockLogger)
    })

    describe('publish', () => {
        it('should publish message to specified topic when connected', async () => {
            mockClient.publish.mockImplementation((topic, message, options, callback) =>
                callback(null),
            )

            await mqttPublisher.publish('test/topic', 'test message')

            expect(mockLogger.debug).toHaveBeenCalledWith(
                'Preparing to publish message to topic: test/topic',
            )
            expect(mockClient.publish).toHaveBeenCalledWith(
                'test/topic',
                'test message',
                { retain: true, qos: 0 },
                expect.any(Function),
            )
            expect(mockLogger.debug).toHaveBeenCalledWith('Successfully published to test/topic')
            expect(mockLogger.info).not.toHaveBeenCalled()
        })

        it('should log and reject if not connected', async () => {
            mockClient.connected = false

            await expect(mqttPublisher.publish('test/topic', 'test message')).rejects.toThrow(
                'Not connected to MQTT broker',
            )
            expect(mockLogger.error).toHaveBeenCalledWith('Not connected to MQTT broker')
            expect(mockClient.publish).not.toHaveBeenCalled()
        })

        it('should use JSON payload if config option is enabled and message is JSON', async () => {
            config.Connection.mqttConfig.use_json_payload = true
            const jsonMessage = JSON.stringify({ key: 'value' })

            mockClient.publish.mockImplementation((topic, message, options, callback) =>
                callback(null),
            )

            await mqttPublisher.publish('test/topic', jsonMessage)

            expect(mockLogger.debug).toHaveBeenCalledWith(
                'Parsed message as JSON for topic test/topic',
            )
            expect(mockClient.publish).toHaveBeenCalledWith(
                'test/topic',
                jsonMessage,
                { retain: true, qos: 0 },
                expect.any(Function),
            )
        })

        it('should log warning and send as plain text if message is invalid JSON', async () => {
            config.Connection.mqttConfig.use_json_payload = true

            const invalidJsonMessage = "{ key: 'value' }"
            mockClient.publish.mockImplementation((topic, message, options, callback) =>
                callback(null),
            )

            await mqttPublisher.publish('test/topic', invalidJsonMessage)

            expect(mockLogger.warn).toHaveBeenCalledWith(
                'Invalid JSON format for message on topic test/topic. Sending as plain text.',
            )
            expect(mockClient.publish).toHaveBeenCalledWith(
                'test/topic',
                invalidJsonMessage,
                { retain: true, qos: 0 },
                expect.any(Function),
            )
        })

        it('should bypass JSON parsing for specified topics', async () => {
            config.Connection.mqttConfig.use_json_payload = true
            const stateTopic = config.Connection.mqttConfig.stateTopic
            const jsonMessage = JSON.stringify({ key: 'value' })

            mockClient.publish.mockImplementation((topic, message, options, callback) =>
                callback(null),
            )

            await mqttPublisher.publish(stateTopic, jsonMessage)

            expect(mockLogger.debug).not.toHaveBeenCalledWith(
                expect.stringContaining('Parsed message as JSON'),
            )
            expect(mockClient.publish).toHaveBeenCalledWith(
                stateTopic,
                jsonMessage,
                { retain: true, qos: 0 },
                expect.any(Function),
            )
        })

        it('should log error and reject if publish fails', async () => {
            const publishError = new Error('Publish error')
            mockClient.publish.mockImplementation((topic, message, options, callback) =>
                callback(publishError),
            )

            await expect(mqttPublisher.publish('test/topic', 'test message')).rejects.toThrow(
                'Publish error',
            )

            expect(mockLogger.error).toHaveBeenCalledWith(
                'Failed to publish to test/topic: Publish error',
            )
        })
    })

    describe('F15 mixed JSON and scalar payloads', () => {
        it.each([true, false])(
            'preserves wire payloads with use_json_payload=%s',
            async (useJson) => {
                config.Connection.mqttConfig.use_json_payload = useJson
                mockClient.publish.mockImplementation((topic, message, options, callback) =>
                    callback(),
                )
                const { publishTopic, stateTopic } = config.Connection.mqttConfig
                const cases = [
                    [`${publishTopic}/status`, 'online', 'online'],
                    [`${publishTopic}/status`, 'offline', 'offline'],
                    [stateTopic, 'armed_away', 'armed_away'],
                    [stateTopic, 'disarmed', 'disarmed'],
                    ['alarm/other', 'armed_home', 'armed_home'],
                    ['sensor', 'ON', 'ON'],
                    ['sensor', 'OFF', 'OFF'],
                    ['json', ' { "state": "ON" } ', '{"state":"ON"}'],
                    ['json', ' [1, 2] ', '[1,2]'],
                    ['json', ' true ', 'true'],
                    ['json', ' "text" ', '"text"'],
                    [stateTopic, ' { "state": "ON" } ', ' { "state": "ON" } '],
                    ['buffer', Buffer.from('offline'), Buffer.from('offline')],
                ]
                for (const [topic, message, normalized] of cases) {
                    await mqttPublisher.publish(topic, message)
                    expect(mockClient.publish).toHaveBeenLastCalledWith(
                        topic,
                        useJson ? normalized : message,
                        { retain: true, qos: 0 },
                        expect.any(Function),
                    )
                }
                expect(mockLogger.warn).not.toHaveBeenCalled()
            },
        )
    })

    describe('isConnected', () => {
        it('should return true if MQTT client is connected', () => {
            mockClient.connected = true
            expect(mqttPublisher.isConnected()).toBe(true)
        })

        it('should return false if MQTT client is not connected', () => {
            mockClient.connected = false
            expect(mqttPublisher.isConnected()).toBe(false)
        })
    })
})

it('AP8 preserves true zero-byte retained deletions with JSON handling enabled', async () => {
    const original = config.Connection.mqttConfig.use_json_payload
    config.Connection.mqttConfig.use_json_payload = true
    const client = {connected: true, publish: jest.fn((t, m, o, cb) => cb())}
    const log = {debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn()}
    const publisher = new MqttPublisher(client, log)
    await publisher.publish('root/native/points/0007/state', Buffer.alloc(0), {retain: true, qos: 1})
    expect(client.publish.mock.calls[0][1]).toEqual(Buffer.alloc(0))
    expect(log.warn).not.toHaveBeenCalled()
    config.Connection.mqttConfig.use_json_payload = original
})

it('AP10 removes invalidated QoS1 packets from mqtt.js outgoing replay as well as pending promises', async () => {
    const client = {connected: true, outgoing: {}, publish: jest.fn((t, m, o, cb) => {
        client.outgoing[12] = {cb}
    }), removeOutgoingMessage: jest.fn(id => {delete client.outgoing[id]})}
    const log = {debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn()}
    const publisher = new MqttPublisher(client, log)
    const pending = publisher.publish('root/native/points/0007/state', 'old', {qos: 1, retain: true})
    const expected = expect(pending).rejects.toThrow('invalidated')
    publisher.cancelPending(new Error('invalidated'), 'root/native/')
    await expected
    expect(client.removeOutgoingMessage).toHaveBeenCalledWith(12)
    expect(client.outgoing).toEqual({})
})

it('AP13 exact cancellation preserves unrelated prefix-sharing publications', async () => {
    const {mqttSupersededError} = await import('../src/services/mqtt/MqttPublisher.mjs')
    const callbacks = new Map()
    const client = {connected: true, publish: jest.fn((topic, value, options, cb) => callbacks.set(topic, cb))}
    const logger = Object.fromEntries(['debug', 'info', 'error', 'warn'].map(k => [k, jest.fn()]))
    const publisher = new MqttPublisher(client, logger)
    const topic = 'root/native/Lesbar/Meldegruppen/Alt__0007'
    const first = publisher.publish(topic, 'ON', {retain: true, qos: 1})
    const expected = expect(first).rejects.toBe(mqttSupersededError)
    const other = publisher.publish(`${topic}_other`, 'OFF', {retain: true, qos: 1})
    publisher.cancelPending(mqttSupersededError, topic, true)
    await expected
    expect(publisher.pending.size).toBe(1)
    callbacks.get(topic)()
    callbacks.get(`${topic}_other`)()
    await other
    expect(logger.error).not.toHaveBeenCalled()
})
