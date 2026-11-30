import { jest, describe, it, expect, beforeEach } from '@jest/globals'
import { EventEmitter } from 'node:events'
import config from '../src/config.mjs'

const mqtt = { connect: jest.fn() }
jest.unstable_mockModule('mqtt', () => ({ default: mqtt }))
const { default: MqttHandler } = await import('../src/services/mqtt/MqttHandler.mjs')
let client, handler, logger, retainedRead
beforeEach(() => {
    client = new EventEmitter()
    client.connected = false
    client.publish = jest.fn((topic, message, options, callback) => callback?.())
    client.subscribe = jest.fn((topic, options, callback) => (callback ?? options)())
    client.end = jest.fn((force, callback) => callback?.())
    logger = Object.fromEntries(['info', 'error', 'warn', 'debug'].map((key) => [key, jest.fn()]))
    retainedRead = (reader, topic) => reader.emit('message', topic, Buffer.alloc(0), {retain: true, qos: 1})
    mqtt.connect.mockReset().mockImplementation((url, options) => {
        if (typeof url === 'string') {
            client.options = options
            return client
        }
        const reader = new EventEmitter()
        reader.subscribe = jest.fn((topic, options, callback) => {
            callback(null, [{topic, qos: 1}])
            retainedRead(reader, topic)
        })
        reader.end = jest.fn()
        Promise.resolve().then(() => reader.emit('connect'))
        return reader
    })
    handler = new MqttHandler(logger)
})

async function start() {
    const ready = handler.initialize()
    client.connected = true
    client.emit('connect')
    await ready
}

it('F20 recovers delayed ioBroker inventory without a self-echo or an unsafe early cross-client barrier', async () => {
    const {default: Publisher} = await import('../src/services/native/NativePublisher.mjs')
    const {default: Discovery} = await import('../src/services/native/Discovery.mjs')
    const {default: Store} = await import('../src/services/native/AddressStateStore.mjs')
    await start()
    const publisher = new Publisher(handler, 'example')
    const discovery = new Discovery()
    const store = new Store()
    discovery.occupancy.ingest({occupancy: true, device: 0, address: 0, ext: 0x71, bits: Buffer.from([254])})
    Object.assign(discovery.points.get(0), {name: 'Example', nameStatus: 'known'})
    const inventoryTopic = `${publisher.base}/inventory`
    const probeTopic = `${publisher.base}/_recovery`
    const prior = JSON.stringify({schema: 1, panel: 'complex400', scope: publisher.base, points: [], cleanupAddresses: [7]})
    const retained = {retain: true, qos: 1}
    const handleCommand = jest.fn()
    handler.setTelenotInstance({commandHandler: {handleCommand}})
    let reader
    let storedProbe
    retainedRead = (connection, topic) => {
        reader = connection
        if (topic === probeTopic) {
            const id = connection.subscribe.mock.calls.at(-1)[1].properties.subscriptionIdentifier
            connection.emit('message', topic, Buffer.from(storedProbe), {...retained, properties: {subscriptionIdentifier: id}})
        }
    }
    client.publish.mockImplementation((topic, value, options, callback) => {
        callback?.()
        if (topic === probeTopic) {
            storedProbe = value // ioBroker stores nonretained values too.
            if (!options.retain) {
                reader.emit('message', topic, Buffer.from(value), {qos: 1, retain: false, properties: {subscriptionIdentifier: 2}})
            }
        }
    })
    try {
        publisher.start()
        publisher.snapshot(discovery, store, true)
        await jest.advanceTimersByTimeAsync(1400)
        expect(mqtt.connect.mock.calls[1][0]).toMatchObject({protocolVersion: 5, reconnectPeriod: 0, will: undefined})
        expect(mqtt.connect.mock.calls[1][0].clientId).not.toBe(client.options.clientId)
        expect(reader.subscribe.mock.calls.map(([topic]) => topic)).toEqual([inventoryTopic, probeTopic, probeTopic])
        reader.emit('message', config.Connection.mqttConfig.commandTopic, Buffer.from('ARM_NIGHT'), {qos: 1, retain: false})
        expect(handleCommand).not.toHaveBeenCalled()
        expect(publisher.ready).toBe(false)
        expect(client.publish.mock.calls.some(([topic]) => topic === inventoryTopic ||
            topic.startsWith(`${publisher.base}/points/`) || topic.startsWith(`${publisher.base}/Lesbar/`))).toBe(false)

        reader.emit('message', inventoryTopic, Buffer.from(prior), retained)
        await jest.advanceTimersByTimeAsync(0)
        expect(publisher.ready).toBe(true)
        expect(publisher.inventory.cleanupAddresses).toContain(7)
        expect(client.publish.mock.calls.some(([topic]) => topic === `${publisher.base}/points/0000/state`)).toBe(true)
        expect(reader.end).toHaveBeenCalledTimes(1)

        const staleReader = reader
        client.connected = false; client.emit('offline')
        client.connected = true; client.emit('connect')
        await jest.advanceTimersByTimeAsync(0)
        staleReader.emit('message', inventoryTopic, Buffer.from(prior), retained)
        expect(publisher.ready).toBe(false)
        reader.emit('message', inventoryTopic, Buffer.from(prior), retained)
        await jest.advanceTimersByTimeAsync(0)
        expect(publisher.ready).toBe(true)
    } finally {
        publisher.close(); store.close(); await handler.close()
    }
})

describe('F04 MQTT lifecycle', () => {
    it('keeps one client and publisher through repeated disconnect and reconnect events', async () => {
        await start()
        const publisher = handler.mqttPublisher
        await handler.subscribe('extra/topic')
        for (let i = 0; i < 12; i++) {
            client.connected = false
            client.emit('offline')
            client.emit('close')
            client.emit('reconnect')
            client.connected = true
            client.emit('connect')
        }
        expect(mqtt.connect).toHaveBeenCalledTimes(1)
        expect(handler.mqttPublisher).toBe(publisher)
        expect(publisher.mqttClient).toBe(client)
        expect(client.listenerCount('message')).toBe(1)
        expect(
            client.subscribe.mock.calls.filter(([topic]) => topic === 'extra/topic'),
        ).toHaveLength(13)
        await handler.publish('test', 'value')
        expect(client.publish).toHaveBeenCalledWith('test', 'value', {}, expect.any(Function))
    })
    it('rejects startup and ends the client on the first connection error', async () => {
        const ready = handler.initialize()
        const failed = expect(ready).rejects.toThrow('unavailable')
        client.emit('error', new Error('unavailable'))
        await failed
        expect(client.end).toHaveBeenCalledWith(true)
        expect(mqtt.connect).toHaveBeenCalledTimes(1)
    })
    it('rejects startup if the connection closes before connect', async () => {
        const ready = handler.initialize()
        const failed = expect(ready).rejects.toThrow('before startup')
        client.emit('close')
        await failed
    })
    it('shares an in-progress connection and restores subscriptions once per connection', async () => {
        const first = handler.connect()
        expect(handler.connect()).toBe(first)
        client.connected = true
        client.emit('connect')
        await first
        await handler.subscribeToCommandTopic()
        await handler.subscribeToCommandTopic()
        const command = jest.fn()
        handler.setTelenotInstance({ commandHandler: {handleCommand: command} })
        const other = jest.fn()
        handler.onMessage(other)
        client.emit('message', config.Connection.mqttConfig.commandTopic, Buffer.from('arm'))
        expect(command).toHaveBeenCalledTimes(1)
        expect(other).toHaveBeenCalledTimes(1)
        handler.removeAllListeners()
        client.emit('message', 'test', Buffer.from('ignored'))
        expect(other).toHaveBeenCalledTimes(1)
        expect(client.listenerCount('message')).toBe(1)
    })
    it('rejects disconnected publications and subscriptions', async () => {
        await start()
        client.connected = false
        client.emit('offline')
        expect(handler.isConnected()).toBe(false)
        await expect(handler.publish('test', 'value')).rejects.toThrow('Not connected')
        await expect(handler.subscribe('test')).rejects.toThrow('Not connected')
    })
    it('logs subscription failures and ignores unrelated commands', async () => {
        await start()
        client.subscribe.mockImplementation((topic, callback) => callback(new Error('denied')))
        await expect(handler.subscribe('test')).rejects.toThrow('denied')
        const command = jest.fn()
        handler.setTelenotInstance({ commandHandler: {handleCommand: command} })
        handler.handleCommand('unrelated', 'arm')
        expect(command).not.toHaveBeenCalled()
        handler.setTelenotInstance(null)
        handler.handleCommand(config.Connection.mqttConfig.commandTopic, 'arm')
        expect(logger.warn).toHaveBeenCalled()
    })
})

describe('F05 retained publication recovery', () => {
    it('retries unchanged failed state on reconnect and replaces it with the latest state', async () => {
        await start()
        client.publish.mockImplementation((topic, message, options, callback) =>
            callback?.(new Error('lost')),
        )
        await expect(handler.publish('sensor', 'ON', { retain: true })).rejects.toThrow('lost')
        await expect(handler.publish('sensor', 'OFF', { retain: true })).rejects.toThrow('lost')
        client.publish.mockImplementation((topic, message, options, callback) => callback?.())
        client.publish.mockClear()
        client.emit('connect')
        await handler.flushPublication('sensor')
        expect(
            client.publish.mock.calls
                .filter(([topic]) => topic === 'sensor')
                .map(([, value]) => value),
        ).toEqual(['OFF'])
        await handler.publish('sensor', 'OFF', { retain: true })
        expect(client.publish.mock.calls.filter(([topic]) => topic === 'sensor')).toHaveLength(1)
    })
    it('orders callbacks and coalesces pending values without stale writes after the latest', async () => {
        await start()
        const callbacks = []
        client.publish.mockImplementation((topic, message, options, callback) =>
            callbacks.push(callback),
        )
        const first = handler.publish('sensor', 'ON', { retain: true })
        const second = handler.publish('sensor', 'OFF', { retain: true })
        handler.publish('sensor', 'ON', { retain: true })
        expect(callbacks).toHaveLength(1)
        callbacks.shift()()
        await Promise.resolve()
        expect(callbacks).toHaveLength(1)
        callbacks.shift()()
        await Promise.all([first, second])
        expect(
            client.publish.mock.calls
                .filter(([topic]) => topic === 'sensor')
                .map(([, value]) => value),
        ).toEqual(['ON', 'ON'])
    })
})

describe('F06 panel availability', () => {
    it('requires valid traffic and expires even while the broker remains connected', async () => {
        await start()
        const topic = `${config.Connection.mqttConfig.publishTopic}/status`
        await handler.flushPublication(topic)
        expect(client.publish).toHaveBeenLastCalledWith(
            topic,
            'offline',
            { retain: true, qos: 1 },
            expect.any(Function),
        )
        handler.markPanelTraffic()
        await handler.flushPublication(topic)
        expect(client.publish).toHaveBeenLastCalledWith(
            topic,
            'online',
            { retain: true, qos: 1 },
            expect.any(Function),
        )
        jest.advanceTimersByTime(handler.panelTrafficTimeoutMs)
        await handler.flushPublication(topic)
        expect(client.publish).toHaveBeenLastCalledWith(
            topic,
            'offline',
            { retain: true, qos: 1 },
            expect.any(Function),
        )
        expect(handler.isConnected()).toBe(true)
    })
    it('stays offline after transport failure and broker reconnect without new panel traffic', async () => {
        await start()
        handler.markPanelTraffic()
        handler.markPanelUnavailable()
        client.emit('offline')
        client.emit('connect')
        const topic = `${config.Connection.mqttConfig.publishTopic}/status`
        await handler.flushPublication(topic)
        expect(client.publish).toHaveBeenLastCalledWith(
            topic,
            'offline',
            { retain: true, qos: 1 },
            expect.any(Function),
        )
    })
})

it('F09 bounds queued publications and delivers the latest observation on reconnect', async () => {
    await start()
    await handler.flushPublication(`${config.Connection.mqttConfig.publishTopic}/status`)
    let release
    client.publish.mockImplementationOnce((topic, message, options, callback) => {
        release = callback
    })
    const success = jest.fn()
    const error = jest.fn()
    handler.queuePublish('sensor', 'first', { retain: true }, success, error)
    for (let i = 0; i < 10000; i++)
        handler.queuePublish('sensor', `latest-${i}`, { retain: true }, success, error)
    expect(handler.latestPublications.get('sensor').message).toBe('latest-9999')
    release(new Error('lost'))
    await handler.latestPublications.get('sensor').running.catch(() => {})
    expect(error).toHaveBeenCalledTimes(1)
    client.publish.mockClear()
    client.emit('connect')
    await handler.flushPublication('sensor')
    expect(
        client.publish.mock.calls.filter(([topic]) => topic === 'sensor').map(([, value]) => value),
    ).toEqual(['latest-9999'])
    expect(success).toHaveBeenCalledTimes(1)
})

describe('F11 MQTT shutdown', () => {
    it('publishes retained offline before graceful end, cancels watchdog and is idempotent', async () => {
        await start()
        handler.markPanelTraffic()
        await handler.flushPublication(`${config.Connection.mqttConfig.publishTopic}/status`)
        const events = []
        client.publish.mockImplementation((topic, value, options, callback) => {
            events.push([value, options])
            callback?.()
        })
        client.end.mockImplementation((force, callback) => {
            events.push(['end', force])
            callback?.()
        })
        const closed = handler.close()
        expect(handler.close()).toBe(closed)
        await closed
        expect(events).toEqual([
            ['offline', { retain: true, qos: 1 }],
            ['end', false],
        ])
        expect(jest.getTimerCount()).toBe(0)
        client.emit('close')
        client.emit('connect')
        handler.markPanelTraffic()
        expect(jest.getTimerCount()).toBe(0)
        expect(handler.isConnected()).toBe(false)
        await expect(handler.publish('test', 'ignored')).rejects.toThrow('closed')
    })
    it('ends a disconnected client and rejects pending startup when closed', async () => {
        const ready = handler.initialize()
        const failure = expect(ready).rejects.toThrow('closed before startup')
        await handler.close()
        await failure
        expect(client.end).toHaveBeenCalledWith(true, expect.any(Function))
        expect(jest.getTimerCount()).toBe(0)
    })
    it('bounds shutdown if the offline publication callback never returns', async () => {
        await start()
        client.publish.mockImplementation(() => {})
        client.stream = { destroy: jest.fn() }
        const closed = handler.close()
        await jest.advanceTimersByTimeAsync(5000)
        await closed
        expect(client.end).toHaveBeenCalledWith(true)
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('shutdown timed out'))
        expect(client.stream.destroy).toHaveBeenCalledTimes(1)
        expect(jest.getTimerCount()).toBe(0)
    })
    it('releases in-flight publications on broker disconnect and ignores late callbacks', async () => {
        await start()
        let staleCallback
        client.publish.mockImplementationOnce((topic, message, options, callback) => {
            staleCallback = callback
        })
        const pending = handler.publish('sensor', 'old', { retain: true })
        const failure = expect(pending).rejects.toThrow('connection lost')
        client.connected = false
        client.emit('offline')
        await failure
        client.connected = true
        handler.queuePublish('sensor', 'latest', { retain: true })
        client.emit('connect')
        await handler.flushPublication('sensor')
        staleCallback()
        expect(handler.latestPublications.get('sensor').message).toBe('latest')
        expect(handler.mqttPublisher.pending.size).toBe(0)
        await handler.close()
    })
})

it('F05/F09 records typed alarm changes immediately while older MQTT writes are pending', async () => {
    const {default: StateManager} = await import('../src/services/telenot/StateManager.mjs')
    const {default: Store} = await import('../src/services/native/AddressStateStore.mjs')
    const {parseFrame, encodeFrame} = await import('../src/services/native/Protocol.mjs')
    await start()
    await handler.flushPublication(`${config.Connection.mqttConfig.publishTopic}/status`)
    const store = new Store()
    const manager = new StateManager(logger, handler)
    manager.source = () => store.alarmState()
    let release
    client.publish.mockImplementationOnce((topic, message, options, callback) => {release = callback})
    const status = bits => parseFrame(encodeFrame([0x73, 2, 5, 0x24, 0, 5, 0x30, 2, bits]))
    store.ingest(status(0xfd))
    await manager.publishAlarmState()
    store.ingest(status(0xfb))
    await manager.publishAlarmState()
    const topic = config.Connection.mqttConfig.stateTopic
    expect(store.alarmState()).toBe('armed_away')
    expect(handler.latestPublications.get(topic).message).toBe('armed_away')
    release()
    await handler.flushPublication(topic)
    expect(client.publish.mock.calls.filter(([t]) => t === topic).map(([, message]) => message))
        .toEqual(['armed_home', 'armed_away'])
    store.close()
    await handler.close()
})

it('F13 subscribes once per connection through panel initialization without losing callbacks', async () => {
    const { default: Telenot } = await import('../src/services/telenot/TelenotService.mjs')
    await start()
    const commandTopic = config.Connection.mqttConfig.commandTopic
    const panel = new Telenot(logger, handler)
    panel.socketManager.createConnection = jest.fn()
    panel.stateManager.publishAlarmState = jest.fn().mockResolvedValue()
    const command = jest.spyOn(panel.commandHandler, 'handleCommand').mockImplementation(() => {})
    handler.setTelenotInstance(panel)
    await panel.init()
    const other = jest.fn()
    handler.onMessage((topic, ...args) => {if (topic === commandTopic) other(...args)})
    for (let connection = 1; connection <= 3; connection++) {
        await Promise.all([handler.subscribe(commandTopic), handler.subscribe(commandTopic)])
        expect(
            client.subscribe.mock.calls.filter(([topic]) => topic === commandTopic),
        ).toHaveLength(connection)
        client.emit('message', commandTopic, Buffer.from('arm'))
        expect(command).toHaveBeenCalledTimes(connection)
        expect(other).toHaveBeenCalledTimes(connection)
        client.connected = false
        client.emit('offline')
        client.connected = true
        client.emit('connect')
    }
    await panel.close()
    await handler.close()
})

it('F13 shares pending subscriptions, installs command callbacks before SUBACK and retries failures', async () => {
    await start()
    let acknowledge
    client.subscribe.mockImplementation((topic, callback) => {
        acknowledge = callback
    })
    const first = handler.subscribe('pending')
    expect(handler.subscribe('pending')).toBe(first)
    acknowledge(new Error('denied'))
    await expect(first).rejects.toThrow('denied')
    const retry = handler.subscribe('pending')
    acknowledge()
    await retry
    handler.removeAllListeners()
    const command = jest.fn()
    handler.setTelenotInstance({ commandHandler: {handleCommand: command} })
    const ready = handler.subscribeToCommandTopic()
    client.emit('message', config.Connection.mqttConfig.commandTopic, Buffer.from('arm'))
    expect(command).toHaveBeenCalledTimes(1)
    await ready
    await handler.close()
})

describe('F14 shutdown publication races', () => {
    it.each(['before', 'after'])(
        'closes quietly when panel teardown occurs %s MQTT close',
        async (order) => {
            await start()
            handler.markPanelTraffic()
            const topic = `${config.Connection.mqttConfig.publishTopic}/status`
            await handler.flushPublication(topic)
            logger.error.mockClear()
            let staleAvailability
            if (order === 'before') {
                client.publish.mockImplementationOnce((topic, value, options, callback) => {
                    staleAvailability = callback
                })
                handler.markPanelUnavailable()
            }
            const closed = handler.close()
            if (order === 'after') handler.markPanelUnavailable()
            await closed
            staleAvailability?.(new Error('late callback'))
            await Promise.resolve()
            expect(logger.error).not.toHaveBeenCalled()
            expect(client.publish).toHaveBeenLastCalledWith(
                topic,
                'offline',
                { retain: true, qos: 1 },
                expect.any(Function),
            )
            expect(client.end).toHaveBeenCalledWith(false, expect.any(Function))
        },
    )

    it('cancels pending sensor and alarm writes without reporting failure or success', async () => {
        await start()
        await handler.flushPublication(`${config.Connection.mqttConfig.publishTopic}/status`)
        const callbacks = []
        client.publish.mockImplementation((topic, value, options, callback) => {
            if (topic.endsWith('/status')) callback()
            else callbacks.push(callback)
        })
        const success = jest.fn()
        const failure = jest.fn()
        handler.queuePublish('sensor', 'ON', { retain: true }, success, failure)
        handler.queuePublish('alarm', 'armed_away', { retain: true }, success, failure)
        const running = [...handler.latestPublications.values()].map((entry) =>
            entry.running?.catch(() => {}),
        )
        logger.error.mockClear()
        await handler.close()
        await Promise.all(running)
        callbacks.forEach((callback) => callback(new Error('late callback')))
        expect(logger.error).not.toHaveBeenCalled()
        expect(success).not.toHaveBeenCalled()
        expect(failure).not.toHaveBeenCalled()
        expect(handler.mqttPublisher.pending.size).toBe(0)
    })

    it('still logs genuine in-flight failures and final offline failures during shutdown', async () => {
        await start()
        await handler.flushPublication(`${config.Connection.mqttConfig.publishTopic}/status`)
        const failure = jest.fn()
        client.publish.mockImplementationOnce((topic, value, options, callback) =>
            callback(new Error('broker denied')),
        )
        handler.queuePublish('sensor', 'ON', { retain: true }, jest.fn(), failure)
        const running = handler.latestPublications.get('sensor').running.catch(() => {})
        client.publish.mockImplementation((topic, value, options, callback) =>
            callback(new Error('offline denied')),
        )
        await handler.close()
        await running
        expect(logger.error).toHaveBeenCalledWith('Failed to publish to sensor: broker denied')
        expect(failure).toHaveBeenCalledWith(expect.objectContaining({ message: 'broker denied' }))
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('offline denied'))
        expect(client.end).toHaveBeenCalledWith(true)
        expect(mqtt.connect.mock.calls[0][1].will).toEqual({
            topic: `${config.Connection.mqttConfig.publishTopic}/status`,
            payload: 'offline',
            qos: 1,
            retain: true,
        })
    })
})

it('AP8 isolates stale completion/finally callbacks across reconnect and panel generations', async () => {
    await start()
    await handler.flushPublication(`${config.Connection.mqttConfig.publishTopic}/status`)
    const callbacks = []
    client.publish.mockImplementation((topic, message, options, callback) => {
        if (topic === 'native/point') callbacks.push(callback)
        else callback?.()
    })
    const oldSuccess = jest.fn()
    handler.queuePublish('native/point', 'ON', {retain: true, qos: 1}, oldSuccess)
    const old = handler.latestPublications.get('native/point').running.catch(() => {})
    client.connected = false
    client.emit('offline')
    handler.forgetPublications('native/')
    const latestSuccess = jest.fn()
    handler.queuePublish('native/point', 'null', {retain: true, qos: 1}, latestSuccess)
    client.connected = true
    client.emit('connect')
    const latest = handler.latestPublications.get('native/point').running
    await old
    expect(handler.latestPublications.get('native/point').running).toBe(latest)
    callbacks[0]()
    callbacks.at(-1)()
    await latest
    expect(oldSuccess).not.toHaveBeenCalled()
    expect(handler.latestPublications.get('native/point').published).toBe(1)
    await handler.close()
})

it('F17 replays JSON and scalar state on MQTT reconnect without GMS rediscovery or stale reset values', async () => {
    const oldJson = config.Connection.mqttConfig.use_json_payload
    config.Connection.mqttConfig.use_json_payload = true
    const {default: Telenot} = await import('../src/services/telenot/TelenotService.mjs')
    const {encodeFrame} = await import('../src/services/native/Protocol.mjs')
    let panel
    try {
        await start()
        panel = new Telenot(logger, handler)
        handler.setTelenotInstance(panel)
        panel.socketManager.createConnection = jest.fn()
        panel.socketManager.getConnectionStatus = () => true
        panel.socketManager.sendData = jest.fn().mockResolvedValue()
        panel.socketManager.closeConnection = jest.fn().mockResolvedValue()
        await panel.init()
        await panel.socketHandler.handleData(encodeFrame([0x40, 2]))
        await panel.socketHandler.handleData(encodeFrame([0x73, 2, 5, 0x24, 0, 0, 0, 0x71, 0xfe]))
        await panel.socketHandler.handleData(encodeFrame([0x73, 2, 5, 0x24, 0, 0, 0, 1, 0xfe]))
        await jest.advanceTimersByTimeAsync(1001)
        const count = panel.socketManager.sendData.mock.calls.length
        const gateBeforeReconnect = {batch: panel.native.nameGate.batch, waiting: panel.native.nameGate.waiting,
            checkpoint: panel.native.nameGate.checkpoint, bursts: panel.native.nameGate.bursts}
        client.connected = false
        client.emit('offline')
        client.connected = true
        client.emit('connect')
        await jest.advanceTimersByTimeAsync(0)
        await handler.flushPublication(`${config.Connection.mqttConfig.publishTopic}/native/points/0000/state`)
        expect(panel.socketManager.sendData).toHaveBeenCalledTimes(count)
        const topic = `${config.Connection.mqttConfig.publishTopic}/native/points/0000/state`
        expect(JSON.parse(client.publish.mock.calls.filter(([t]) => t === topic).at(-1)[1])).toMatchObject({valid: true, state: 'ON'})
        expect(panel.native.discovery.attempts).toBe(1)
        expect({batch: panel.native.nameGate.batch, waiting: panel.native.nameGate.waiting,
            checkpoint: panel.native.nameGate.checkpoint, bursts: panel.native.nameGate.bursts}).toEqual(gateBeforeReconnect)
        const scalar = `${config.Connection.mqttConfig.publishTopic}/native/inputs/0000`
        await handler.flushPublication(`${scalar}/state`)
        expect(client.publish.mock.calls.filter(([t]) => t === `${scalar}/state`).at(-1)[1]).toBe('ON')
        expect(client.publish.mock.calls.filter(([t]) => t === `${scalar}/valid`).at(-1)[1]).toBe('true')
        client.connected = false
        client.emit('offline')
        panel.socketHandler.resetConnection()
        await jest.advanceTimersByTimeAsync(1)
        client.connected = true
        client.emit('connect')
        await jest.advanceTimersByTimeAsync(0)
        await handler.flushPublication(`${scalar}/state`)
        await handler.flushPublication(`${scalar}/valid`)
        expect(client.publish.mock.calls.filter(([t]) => t === `${scalar}/state`).at(-1)[1]).toBe('UNKNOWN')
        expect(client.publish.mock.calls.filter(([t]) => t === `${scalar}/valid`).at(-1)[1]).toBe('false')
        expect(panel.socketManager.sendData).toHaveBeenCalledTimes(count)
    } finally {
        await panel?.close()
        await handler.close()
        config.Connection.mqttConfig.use_json_payload = oldJson
    }
})

it('AP13 bounds retained allocation while permitting coalesced updates at capacity', () => {
    handler.observePublication('existing', 'ON', {retain: true})
    Object.defineProperty(handler.latestPublications, 'size', {get: () => 650000})
    expect(() => handler.observePublication('existing', 'UNKNOWN', {retain: true})).not.toThrow()
    expect(() => handler.observePublication('new-readable', 'OFF', {retain: true})).toThrow('limit exceeded')
    expect(handler.latestPublications.get('existing').message).toBe('UNKNOWN')
})

it('AP13 journals readable renames across MQTT epochs, cancels exact old paths and ignores late callbacks', async () => {
    const {default: Publisher} = await import('../src/services/native/NativePublisher.mjs')
    const {default: Discovery} = await import('../src/services/native/Discovery.mjs')
    const {default: Store} = await import('../src/services/native/AddressStateStore.mjs')
    const oldJson = config.Connection.mqttConfig.use_json_payload
    config.Connection.mqttConfig.use_json_payload = true
    await start()
    const p = new Publisher(handler, 'anonymous')
    const d = new Discovery()
    const store = new Store()
    try {
        p.start()
        d.occupancy.ingest({occupancy: true, device: 0, address: 7, ext: 0x71, bits: Buffer.from([254])})
        Object.assign(d.points.get(7), {name: 'Alt', nameStatus: 'known'})
        store.ingest({kind: 'data', records: [{kind: 'block', device: 0, address: 7, ext: 1, bits: Buffer.from([254])}]})
        p.snapshot(d, store, true)
        await jest.advanceTimersByTimeAsync(1001)
        const inventory = `${p.base}/inventory`
        const old = `${p.base}/Lesbar/Meldegruppen/Alt__0007`
        const next = `${p.base}/Lesbar/Meldegruppen/Neu__0007`
        await handler.flushPublication(inventory)
        await handler.flushPublication(old)
        const unrelated = `${old}_unrelated`
        handler.queuePublish(unrelated, 'OFF', {retain: true, qos: 1, payloadFormat: 'scalar'})
        await handler.flushPublication(unrelated)
        let late
        let hold = true
        client.publish.mockImplementation((topic, value, options, cb) => {
            if (topic === inventory && hold) {hold = false; late = cb}
            else cb?.()
        })
        d.points.get(7).name = 'Neu'
        p.snapshot(d, store, true)
        expect(late).toEqual(expect.any(Function))
        const afterRename = client.publish.mock.calls.length
        client.connected = false
        client.emit('offline')
        client.connected = true
        client.emit('connect')
        for (let n = 0; n < 30; n++) {await Promise.resolve(); if (p.cleaning) await p.cleaning}
        late()
        expect(p.cleaning).toBeNull()
        expect(p.inventory.readablePoints.map(profile => profile.token)).toEqual(['Neu__0007'])
        expect(handler.latestPublications.has(old)).toBe(false)
        expect(handler.latestPublications.get(unrelated).message).toBe('OFF')
        await handler.flushPublication(next)
        expect(handler.latestPublications.get(next).message).toBe('ON')
        expect(client.publish.mock.calls.slice(afterRename).filter(([topic]) => topic === old)
            .every(([, value]) => value === 'UNKNOWN' || Buffer.isBuffer(value) && value.length === 0)).toBe(true)
        expect(client.publish.mock.calls.filter(([topic, value]) => Buffer.isBuffer(value) && value.length === 0)
            .every(([topic]) => topic === old)).toBe(true)
        // A reset during a broker outage must replay unknown, never cached ON.
        client.connected = false
        client.emit('offline')
        store.reset()
        p.invalidate(store.generation)
        client.connected = true
        client.emit('connect')
        await jest.advanceTimersByTimeAsync(0)
        await handler.flushPublication(next)
        expect(handler.latestPublications.get(next).message).toBe('UNKNOWN')
    } finally {
        p.close()
        store.close()
        await handler.close()
        config.Connection.mqttConfig.use_json_payload = oldJson
    }
})

it('AP13 samples actual readable freshness before reconnect replay when expiry callbacks have not run', async () => {
    const {default: Publisher} = await import('../src/services/native/NativePublisher.mjs')
    const {default: Discovery} = await import('../src/services/native/Discovery.mjs')
    const {default: Store} = await import('../src/services/native/AddressStateStore.mjs')
    await start()
    const p = new Publisher(handler, 'anonymous')
    const d = new Discovery()
    const store = new Store()
    try {
        p.start()
        d.occupancy.ingest({occupancy: true, device: 0, address: 7, ext: 0x71, bits: Buffer.from([254])})
        Object.assign(d.points.get(7), {name: 'Kontakt', nameStatus: 'known'})
        const fresh = () => store.ingest({kind: 'data', records: [{kind: 'block', device: 0, address: 7, ext: 1, bits: Buffer.from([254])}]})
        fresh()
        p.snapshot(d, store, true)
        await jest.advanceTimersByTimeAsync(1001)
        const readable = `${p.base}/Lesbar/Meldegruppen/Kontakt__0007`
        await handler.flushPublication(readable)
        expect(handler.latestPublications.get(readable).message).toBe('ON')
        client.connected = false
        client.emit('offline')
        // Advance wall time only, simulating a suspended event loop: the store's
        // expiry callback has not executed and the retained cache still says ON.
        jest.setSystemTime(Date.now() + 60001)
        expect(handler.latestPublications.get(readable).message).toBe('ON')
        const before = client.publish.mock.calls.length
        client.connected = true
        client.emit('connect')
        await jest.advanceTimersByTimeAsync(0)
        await handler.flushPublication(readable)
        const replay = client.publish.mock.calls.slice(before).filter(([topic]) => topic === readable)
        expect(replay.map(([, value]) => value)).toEqual(['UNKNOWN'])
        expect(JSON.parse(handler.latestPublications.get(`${p.base}/points/0007/state`).message).valid).toBe(false)
        expect(handler.latestPublications.get(`${p.base}/inputs/0007/state`).message).toBe('UNKNOWN')
        expect(handler.latestPublications.get(`${p.base}/inputs/0007/valid`).message).toBe('false')
        fresh()
        p.snapshot(d, store, true)
        await handler.flushPublication(readable)
        expect(handler.latestPublications.get(readable).message).toBe('ON')
    } finally {
        p.close()
        store.close()
        await handler.close()
    }
})

it('AP12 never replays a stale or reset general alarm after a delayed callback or reconnect', async () => {
    const {default: Telenot} = await import('../src/services/telenot/TelenotService.mjs')
    const {encodeFrame} = await import('../src/services/native/Protocol.mjs')
    await start()
    const panel = new Telenot(logger, handler)
    panel.socketManager.createConnection = jest.fn()
    panel.socketManager.getConnectionStatus = () => true
    panel.socketManager.sendData = jest.fn().mockResolvedValue()
    panel.socketManager.closeConnection = jest.fn().mockResolvedValue()
    try {
        await panel.init()
        await jest.advanceTimersByTimeAsync(1001)
        const topic = config.Connection.mqttConfig.stateTopic
        await handler.flushPublication(topic)
        let oldCallback
        const publish = client.publish.getMockImplementation()
        client.publish.mockImplementation((t, message, options, callback) => {
            if (t === topic && message === 'armed_home' && !oldCallback) oldCallback = callback
            else publish(t, message, options, callback)
        })
        const home = encodeFrame([0x73, 2, 5, 0x24, 0, 5, 0x30, 2, 0xfd])
        await panel.socketHandler.handleData(home)
        await jest.advanceTimersByTimeAsync(1)
        expect(oldCallback).toBeDefined()
        client.connected = false
        client.emit('offline')
        // Simulate event-loop suspension: no expiry timer has run before connect.
        jest.setSystemTime(Date.now() + 60001)
        const count = client.publish.mock.calls.length
        client.connected = true
        client.emit('connect')
        await handler.flushPublication(topic)
        oldCallback()
        expect(client.publish.mock.calls.slice(count).filter(([t]) => t === topic).map(([, value]) => value))
            .toEqual([Buffer.alloc(0)])
        await panel.socketHandler.handleData(home)
        await jest.advanceTimersByTimeAsync(1)
        await handler.flushPublication(topic)
        expect(handler.latestPublications.get(topic).message).toBe('armed_home')
        panel.socketHandler.resetConnection()
        await handler.flushPublication(topic)
        expect(handler.latestPublications.get(topic).message).toEqual(Buffer.alloc(0))
    } finally {
        await panel.close()
        await handler.close()
    }
})

it('AP12 preserves bounded latest-value coalescing under a large native update burst', async () => {
    await start()
    await handler.flushPublication(`${config.Connection.mqttConfig.publishTopic}/status`)
    const topic = `${config.Connection.mqttConfig.publishTopic}/native/inputs/0000/state`
    let release
    client.publish.mockImplementationOnce((topic, message, options, callback) => {release = callback})
    const options = {retain: true, qos: 1, payloadFormat: 'scalar'}
    handler.queuePublish(topic, 'ON', options)
    for (let i = 0; i < 10000; i++) handler.queuePublish(topic, i % 2 ? 'ON' : 'OFF', options)
    handler.queuePublish(topic, 'UNKNOWN', options)
    expect(handler.latestPublications.size).toBe(2) // Availability and one point.
    expect(handler.mqttPublisher.pending.size).toBe(1)
    expect(client.publish.mock.calls.filter(([t]) => t === topic)).toHaveLength(1)
    release()
    await handler.flushPublication(topic)
    expect(client.publish.mock.calls.filter(([t]) => t === topic).map(([, message]) => message))
        .toEqual(['ON', 'UNKNOWN'])
    expect(handler.mqttPublisher.pending.size).toBe(0)
    await handler.close()
})

it('F1 rejects retained command replays before every listener across reconnect, but preserves live commands', async () => {
    await start()
    const command = jest.fn()
    const listener = jest.fn()
    handler.setTelenotInstance({commandHandler: {handleCommand: command}})
    handler.onMessage(listener)
    const topic = config.Connection.mqttConfig.commandTopic
    for (let connection = 0; connection < 3; connection++) {
        for (const payload of ['DISARM', 'ARM_HOME', 'ARM_AWAY', 'ARM_NIGHT', 'RESET']) {
            client.emit('message', topic, Buffer.from(payload), {retain: true})
        }
        expect(command).toHaveBeenCalledTimes(connection)
        expect(listener).toHaveBeenCalledTimes(connection)
        client.emit('message', topic, Buffer.from('ARM_NIGHT'), {retain: false})
        expect(command).toHaveBeenCalledTimes(connection + 1)
        client.connected = false; client.emit('offline')
        client.connected = true; client.emit('connect')
    }
    await handler.close()
})

it('F4 retries an unchanged retained value while connected, then cancels old retries on reset/close', async () => {
    await start()
    const topic = 'anonymous/native/inputs/0000/state'
    const original = client.publish.getMockImplementation()
    let failures = 2
    client.publish.mockImplementation((t, message, options, callback) => {
        if (t === topic && failures-- > 0) callback(new Error('temporary'))
        else original(t, message, options, callback)
    })
    handler.queuePublish(topic, 'ON', {qos: 1, retain: true, payloadFormat: 'scalar'})
    await jest.advanceTimersByTimeAsync(1)
    expect(handler.retryTopics.size).toBe(1)
    await jest.advanceTimersByTimeAsync(3000)
    expect(handler.latestPublications.get(topic).published).toBe(handler.latestPublications.get(topic).version)
    expect(client.publish.mock.calls.filter(([t]) => t === topic)).toHaveLength(3)
    failures = 100
    handler.queuePublish(topic, 'OFF', {qos: 1, retain: true, payloadFormat: 'scalar'})
    await jest.advanceTimersByTimeAsync(1)
    handler.forgetPublications(topic, true)
    const count = client.publish.mock.calls.length
    await jest.advanceTimersByTimeAsync(60000)
    expect(client.publish.mock.calls.length).toBe(count)
    await handler.close()
    expect(handler.retryTimer).toBeNull()
    expect(handler.retryTopics.size).toBe(0)
})

it('F4 transaction-owned failures never inherit generic retries or reconnect replay', async () => {
    await start()
    const topic = 'anonymous/native/old/state'
    client.publish.mockImplementationOnce((t, message, options, callback) => callback(new Error('temporary')))
    await expect(handler.publish(topic, Buffer.alloc(0), {qos: 1, retain: true}, {retry: false})).rejects.toThrow('temporary')
    expect(handler.retryTopics.has(topic)).toBe(false)
    const before = client.publish.mock.calls.length
    client.connected = false; client.emit('offline')
    client.connected = true; client.emit('connect')
    await jest.advanceTimersByTimeAsync(30001)
    expect(client.publish.mock.calls.slice(before).some(([t]) => t === topic)).toBe(false)
    handler.queuePublish(topic, 'UNKNOWN', {qos: 1, retain: true, payloadFormat: 'scalar'})
    await handler.flushPublication(topic)
    expect(handler.latestPublications.get(topic).message).toBe('UNKNOWN')
    await handler.close()
})

it('F4 a failed tombstone cannot delete a path after collection proof is withdrawn or suppress UNKNOWN repair', async () => {
    const {default: Publisher} = await import('../src/services/native/NativePublisher.mjs')
    const {default: Discovery} = await import('../src/services/native/Discovery.mjs')
    const {default: Store} = await import('../src/services/native/AddressStateStore.mjs')
    await start()
    const p = new Publisher(handler, 'anonymous'); const d = new Discovery(); const store = new Store()
    const topic = `${p.base}/Lesbar/Meldegruppen/Old__0007`
    const original = client.publish.getMockImplementation()
    let failed = false
    client.publish.mockImplementation((t, value, options, callback) => {
        if (t === topic && Buffer.isBuffer(value) && !failed) {failed = true; callback(new Error('temporary'))}
        else original(t, value, options, callback)
    })
    try {
        p.start()
        p.readPrior(JSON.stringify({schema: 1, panel: 'complex400', scope: p.base,
            points: [{address: 7, addressHex: '0007', ext: 0x71, device: 0}],
            readablePoints: [{address: 7, group: 'inputs', outcome: 'known', token: 'Old__0007'}]}))
        d.occupancy.ingest({occupancy: true, device: 0, address: 0, ext: 0x71, bits: Buffer.from([255])})
        d.finishOccupancy(); d.phase = 'complete'; p.snapshot(d, store, true)
        for (let n = 0; n < 30; n++) {await Promise.resolve(); if (p.cleaning) await p.cleaning}
        expect(failed).toBe(true)
        expect(handler.retryTopics.has(topic)).toBe(false)
        expect(p.inventory.cleanupAddresses).toContain(7)
        // The proof changes before the next coalesced snapshot/retry executes.
        d.occupancy.closed = false; d.phase = 'occupancy'
        const before = client.publish.mock.calls.length
        client.connected = false; client.emit('offline')
        client.connected = true; client.emit('connect')
        for (let n = 0; n < 30; n++) {await Promise.resolve(); if (p.cleaning) await p.cleaning}
        await jest.advanceTimersByTimeAsync(2001)
        expect(client.publish.mock.calls.slice(before).filter(([t]) => t === topic).every(([, value]) => value === 'UNKNOWN')).toBe(true)
        expect(handler.latestPublications.get(topic).message).toBe('UNKNOWN')
        expect(p.inventory.cleanupAddresses).toContain(7)
    } finally {
        p.close(); store.close(); await handler.close()
    }
})

it('publishes verified alarm history and only emits a live clear on its original connection', async () => {
    const {readFileSync} = await import('node:fs')
    const {default: Telenot} = await import('../src/services/telenot/TelenotService.mjs')
    const {encodeFrame, ACK} = await import('../src/services/native/Protocol.mjs')
    const fixtures = JSON.parse(readFileSync(new URL('./fixtures/gms.json', import.meta.url)))
    const set = Buffer.from(fixtures.ALARM, 'hex')
    const edited = changes => {
        const bytes = [...set.subarray(4, -2)]
        for (const [index, value] of Object.entries(changes)) bytes[index - 4] = value
        return encodeFrame(bytes)
    }
    const clear = edited({12: 0xa2, 21: 0x33})
    const base = config.Connection.mqttConfig.publishTopic + '/native/events/security_areas/0001/'
    const calls = suffix => client.publish.mock.calls.filter(([topic]) => topic === base + suffix)
    const lastEvent = () => JSON.parse(calls('alarm_event').at(-1)[1])
    await start()
    expect(client.options.queueQoSZero).toBe(false)
    const panel = new Telenot(logger, handler)
    handler.setTelenotInstance(panel)
    panel.socketManager.createConnection = jest.fn()
    panel.socketManager.getConnectionStatus = () => true
    panel.socketManager.sendData = jest.fn().mockResolvedValue()
    panel.socketManager.closeConnection = jest.fn().mockResolvedValue()
    const receive = async frame => {
        await panel.socketHandler.handleData(frame)
        await jest.advanceTimersByTimeAsync(1)
        expect(panel.socketManager.sendData).toHaveBeenLastCalledWith(ACK)
    }
    try {
        await panel.init()
        // A cyclic alarm bit, arming, a different event code, a wrong record
        // layout and an invalid panel calendar date cannot publish an alarm.
        for (const frame of [
            encodeFrame([0x73, 2, 5, 0x24, 0, 5, 0x30, 2, 0xf7]),
            Buffer.from(fixtures.EXTERN_SCHARF, 'hex'),
            edited({12: 0x23}),
            edited({23: 0x53}),
            edited({17: 2, 18: 29}),
        ]) await receive(frame)
        expect(client.publish.mock.calls.some(([topic]) => topic.startsWith(base))).toBe(false)

        await receive(set)
        expect(lastEvent()).toEqual({
            area: '0001', contact_address: '0001', alarm_contact: 'MA-MG02',
            alarm_set_clear: 'ON', alarm_datetime: '2005-03-08T10:16:50',
            event_id: expect.stringMatching(/^[a-f0-9]{64}$/),
        })
        expect(calls('alarm_contact').at(-1).slice(1, 3)).toEqual(['MA-MG02', {qos: 1, retain: true}])
        expect(calls('alarm_set_clear').at(-1)[1]).toBe('ON')
        expect(calls('alarm_datetime').at(-1)[1]).toBe('2005-03-08T10:16:50')
        expect(calls('alarm_clear_live')).toHaveLength(0)
        await receive(set)
        expect(calls('alarm_event')).toHaveLength(1)

        await receive(clear)
        const firstClear = lastEvent()
        expect(firstClear).toMatchObject({alarm_set_clear: 'OFF', alarm_datetime: '2005-03-08T10:16:51'})
        expect(calls('alarm_clear_live')).toHaveLength(1)
        const [, clearJson, clearOptions] = calls('alarm_clear_live')[0]
        expect(JSON.parse(clearJson)).toEqual({...firstClear, received_at_ms: expect.any(Number)})
        expect(clearOptions).toEqual({qos: 0, retain: false})

        // A replay of the set after the clear must keep the newer history.
        await receive(set)
        expect(calls('alarm_event')).toHaveLength(2)
        expect(lastEvent()).toEqual(firstClear)
        await receive(Buffer.from(fixtures.NEUSTART, 'hex'))
        await receive(clear)
        expect(calls('alarm_event')).toHaveLength(2)
        expect(calls('alarm_clear_live')).toHaveLength(1)

        client.connected = false
        client.emit('offline')
        client.connected = true
        client.emit('connect')
        await jest.advanceTimersByTimeAsync(1)
        expect(lastEvent()).toEqual(firstClear)
        expect(calls('alarm_event')).toHaveLength(3)
        expect(calls('alarm_clear_live')).toHaveLength(1)

        client.connected = false
        client.emit('offline')
        await receive(edited({12: 0xa2, 21: 0x34}))
        expect(calls('alarm_event')).toHaveLength(3)
        client.connected = true
        client.emit('connect')
        await jest.advanceTimersByTimeAsync(1)
        expect(lastEvent()).toMatchObject({alarm_set_clear: 'OFF', alarm_datetime: '2005-03-08T10:16:52'})
        expect(calls('alarm_clear_live')).toHaveLength(1)

        // Replaying the earlier clear must not overwrite history or reset again.
        await receive(clear)
        expect(lastEvent().alarm_datetime).toBe('2005-03-08T10:16:52')
        expect(calls('alarm_clear_live')).toHaveLength(1)

        // Hold the first frame's ACK so the next frame is received before it
        // can be observed. Connection changes in that gap must not enable a clear.
        const queuedClear = async (second, beforeReceipt, beforeObserve) => {
            let finishAck
            panel.socketManager.sendData.mockImplementationOnce(() => new Promise(resolve => {finishAck = resolve}))
            beforeReceipt()
            const processing = panel.socketHandler.handleData(Buffer.concat([set, edited({12: 0xa2, 21: second})]))
            await beforeObserve()
            finishAck()
            await processing
            await jest.advanceTimersByTimeAsync(1)
            expect(lastEvent().alarm_datetime).toBe(`2005-03-08T10:16:${second}`)
            expect(calls('alarm_clear_live')).toHaveLength(1)
        }
        const disconnect = () => { client.connected = false; client.emit('offline') }
        const reconnect = () => { client.connected = true; client.emit('connect') }
        await queuedClear(53, disconnect, reconnect)
        await queuedClear(54, () => {}, () => { disconnect(); reconnect() })
        await queuedClear(55, () => {}, () => jest.advanceTimersByTimeAsync(10001))

        await receive(edited({8: 2, 9: 0x0a, 10: 0xbc}))
        const secondArea = base.replace('/0001/', '/0002/') + 'alarm_event'
        const [, payload] = client.publish.mock.calls.find(([topic]) => topic === secondArea)
        expect(JSON.parse(payload)).toMatchObject({area: '0002', contact_address: '0ABC', alarm_set_clear: 'ON'})
    } finally {
        await panel.close()
        await handler.close()
    }
})
