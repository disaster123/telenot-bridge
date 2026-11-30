import mqtt from 'mqtt'
import {randomBytes} from 'node:crypto'
import config from '../../config.mjs'
import MqttPublisher, { mqttShutdownError, mqttSupersededError } from './MqttPublisher.mjs'

/**
 * Handles MQTT connections, subscriptions, and message handling.
 */
class MqttHandler {
    /**
     * Creates a new MqttHandler instance.
     * @param {Object} logger - The logger object for logging messages.
     */
    constructor(logger) {
        this.mqttClient = null
        this.closing = false
        this.closePromise = null
        this.logger = logger
        this._isConnected = false
        this.telenot = null
        this.mqttPublisher = null
        this.messageListeners = []
        this.subscriptions = new Set()
        this.subscriptionOptions = new Map()
        this.retryTopics = new Map()
        this.retryTimer = null
        this.connectionSubscriptions = new Map()
        this.latestPublications = new Map()
        this.panelDeadline = 0
        this.panelTimer = null
        const timeout = config.Connection.panelTrafficTimeoutMs ?? 60000
        if (!Number.isFinite(timeout) || timeout <= 0) {
            throw new Error('panelTrafficTimeoutMs must be positive')
        }
        this.panelTrafficTimeoutMs = timeout
        this.connectionPromise = null
        this.connectionEpoch = 0
        this.connectedListeners = new Set()
        this.beforeReplayListeners = new Set()
    }

    async initialize() {
        await this.connect()
        await this.subscribeToCommandTopic()
    }

    // mqtt.js owns reconnects for this one client. Startup rejects on the first
    // connection error; a running client keeps retrying after a broker outage.
    connect() {
        if (this.closing) {
            return Promise.reject(mqttShutdownError)
        }
        if (this.connectionPromise) {
            return this.connectionPromise
        }
        const { broker, port, clientId, username, password, publishTopic } =
            config.Connection.mqttConfig
        this.connectionPromise = new Promise((resolve, reject) => {
            this.rejectConnection = reject
            let connectedOnce = false
            this.mqttClient = mqtt.connect(`${broker}:${port}`, {
                clientId,
                username,
                password,
                clean: true,
                reconnectPeriod: 5000,
                connectTimeout: 30000,
                keepalive: 60,
                resubscribe: false,
                queueQoSZero: false,
                will: { topic: `${publishTopic}/status`, payload: 'offline', qos: 1, retain: true },
            })
            this.mqttPublisher = new MqttPublisher(this.mqttClient, this.logger)
            this.mqttClient.on('message', (topic, message, packet) => {
                if (topic === config.Connection.mqttConfig.commandTopic && packet?.retain) {
                    this.logger.warn('Rejected retained MQTT command delivery')
                    return
                }
                for (const listener of this.messageListeners) {
                    try {
                        Promise.resolve(listener(topic, message.toString(), packet)).catch((error) =>
                            this.logger.error(`MQTT listener failed: ${error}`),
                        )
                    } catch (error) {
                        this.logger.error(`MQTT listener failed: ${error}`)
                    }
                }
            })
            this.mqttClient.on('connect', () => {
                if (this.closing) {
                    return
                }
                this.connectionEpoch++
                this.connectionSubscriptions = new Map()
                this._isConnected = true
                connectedOnce = true
                clearTimeout(this.retryTimer)
                this.retryTimer = null
                this.retryTopics.clear()
                this.logger.info('Connected to MQTT broker')
                for (const listener of this.beforeReplayListeners) {
                    listener()
                }
                this.updateAvailability(true)
                for (const [topic, entry] of this.latestPublications) {
                    entry.published = 0
                    entry.running = null
                    entry.queued = null
                    if (entry.retry === false) { continue }
                    this.flushPublication(topic).catch(
                        (error) =>
                            error !== mqttShutdownError && error !== mqttSupersededError &&
                            this.logger.error(`Retry failed: ${error}`),
                    )
                }
                for (const topic of this.subscriptions) {
                    this.subscribe(topic, this.subscriptionOptions.get(topic)).catch((error) =>
                        this.logger.error(`Subscription failed: ${error}`),
                    )
                }
                for (const listener of this.connectedListeners) {
                    listener()
                }
                resolve()
            })
            this.mqttClient.on('error', (error) => {
                this.logger.error('Connection to MQTT broker failed', error)
                if (!connectedOnce && !this.closing) {
                    this.closing = true
                    this.mqttClient.end(true)
                    reject(error)
                }
            })
            for (const event of ['close', 'offline']) {
                this.mqttClient.on(event, () => {
                    this.connectionEpoch++
                    clearTimeout(this.retryTimer)
                    this.retryTimer = null
                    this.retryTopics.clear()
                    this._isConnected = false
                    this.stopRecoveryReader?.()
                    this.mqttPublisher.cancelPending(new Error('MQTT connection lost'))
                    this.logger.info(`MQTT connection ${event}`)
                    if (!connectedOnce && !this.closing) {
                        this.closing = true
                        this.mqttClient.end(true)
                        reject(new Error('MQTT connection closed before startup completed'))
                    }
                })
            }
            this.mqttClient.on('reconnect', () => this.logger.info('Reconnecting to MQTT broker'))
        })
        return this.connectionPromise
    }

    markPanelTraffic() {
        if (this.closing) {
            return
        }
        this.panelDeadline = Date.now() + this.panelTrafficTimeoutMs
        clearTimeout(this.panelTimer)
        this.panelTimer = setTimeout(() => this.markPanelUnavailable(), this.panelTrafficTimeoutMs)
        this.panelTimer.unref?.()
        this.updateAvailability()
    }

    markPanelUnavailable() {
        const wasLive = this.panelDeadline > 0
        this.panelDeadline = 0
        clearTimeout(this.panelTimer)
        this.panelTimer = null
        if (wasLive) {
            this.telenot?.native?.invalidate('panel-unavailable')
        }
        this.updateAvailability()
    }

    updateAvailability(replay = false) {
        if (this.closing) {
            return
        }
        const topic = `${config.Connection.mqttConfig.publishTopic}/status`
        const state = this.isConnected() && Date.now() < this.panelDeadline ? 'online' : 'offline'
        if (!replay && this.lastAvailability === state) {
            return
        }
        this.lastAvailability = state
        const options = { retain: true, qos: 1 }
        if (replay) {
            this.observePublication(topic, state, options)
            return
        }
        this.queuePublish(topic, state, options, () => {}, (error) => {
            if (this.isConnected()) {
                this.logger.error(`Availability publication failed: ${error}`)
            }
        })
    }

    /**
     * Checks if the MQTT client is connected.
     * @returns {boolean} True if connected, false otherwise.
     */
    isConnected() {
        if (!this.mqttClient) {
            return false
        }
        return this._isConnected && this.mqttClient.connected
    }

    /**
     * Subscribes to the command topic.
     * @returns {Promise<void>}
     * @private
     */
    async subscribeToCommandTopic() {
        const commandTopic = config.Connection.mqttConfig.commandTopic
        try {
            if (!this.commandListener) {
                this.commandListener = (topic, message, packet) => this.handleCommand(topic, message, packet)
                this.onMessage(this.commandListener)
            }
            await this.subscribe(commandTopic)
        } catch (err) {
            this.logger.error(`Failed to subscribe to command topic: ${err}`)
        }
    }

    /**
     * Subscribes to a specific MQTT topic.
     * @param {string} topic - The topic to subscribe to.
     * @returns {Promise<void>}
     */
    subscribe(topic, options = this.subscriptionOptions.get(topic)) {
        this.subscriptions.add(topic)
        if (options) { this.subscriptionOptions.set(topic, options) }
        const subscriptions = this.connectionSubscriptions
        if (subscriptions.has(topic)) {
            return subscriptions.get(topic)
        }
        const subscription = new Promise((resolve, reject) => {
            if (!this.isConnected()) {
                reject(new Error('Not connected to MQTT broker'))
                return
            }
            const subscribed = (err, granted) => {
                if (!err && options?.qos === 1 && granted?.some(grant => grant.qos !== 1)) { err = new Error('MQTT recovery requires QoS1 subscription') }
                if (!err && granted?.some(grant => grant.qos === 128)) { err = new Error('MQTT subscription rejected') }
                if (err) {
                    this.logger.error(`Failed to subscribe to ${topic}`, err)
                    reject(err)
                } else {
                    this.logger.info(`MQTT Handler subscribed to ${topic}`)
                    resolve()
                }
            }
            if (options) { this.mqttClient.subscribe(topic, options, subscribed) }
            else { this.mqttClient.subscribe(topic, subscribed) }
        })
        subscriptions.set(topic, subscription)
        subscription.catch(() => {
            if (subscriptions.get(topic) === subscription) {
                subscriptions.delete(topic)
            }
        })
        return subscription
    }

    openRecoveryReader(receive, reportError) {
        this.stopRecoveryReader?.()
        const {query, ...options} = this.mqttClient.options
        const readerQuery = {...query}
        delete readerQuery.clientId // A URL query must not replace the reader ID with the main client's ID.
        this.recoveryClientId ??= `tbr${randomBytes(10).toString('hex')}`
        const client = mqtt.connect({...options, query: readerQuery, clientId: this.recoveryClientId,
            protocolVersion: 5, clean: true, will: undefined, reconnectPeriod: 0, resubscribe: false, connectTimeout: 10000})
        let active = true
        let end
        const stopped = new Promise(resolve => { end = resolve })
        const connected = new Promise(resolve => client.once('connect', resolve))
        const close = () => {
            if (!active) { return }
            active = false
            if (this.stopRecoveryReader === close) { this.stopRecoveryReader = null }
            end()
            client.end(true)
        }
        this.stopRecoveryReader = close
        const fail = reason => {
            if (active) {
                close()
                reportError(reason)
            }
        }
        client.on('error', error => fail(error.code === 132 || error.code === 1 ?
            'broker refused MQTT 5 recovery connection' : 'recovery reader connection error'))
        client.on('close', () => fail('recovery reader disconnected'))
        client.on('message', (topic, payload, packet) => {
            if (active) { receive(topic, payload.toString(), packet) }
        })
        return {close, subscribe: async (topic, subscriptionIdentifier) => {
            await Promise.race([connected, stopped])
            if (!active) { return false }
            const requested = {qos: 1, rap: false, rh: 0}
            if (subscriptionIdentifier !== undefined) { requested.properties = {subscriptionIdentifier} }
            const grant = new Promise((resolve, reject) => {
                client.subscribe(topic, requested, (error, granted) => {
                    if (error || granted?.[0]?.qos !== 1) { reject(new Error('recovery subscription requires a QoS 1 grant')) }
                    else { resolve(true) }
                })
            })
            return (await Promise.race([grant, stopped])) === true && active
        }}
    }

    /**
     * Publishes a message to a specific MQTT topic.
     * @param {string} topic - The topic to publish to.
     * @param {string|Buffer} message - The message to publish.
     * @param {Object} [options={}] - Optional MQTT publish options.
     * @param {Object} [policy={}] - Retained publication retry policy.
     * @param {boolean} [policy.retry=true] - Allow automatic retry and reconnect replay.
     * @returns {Promise<void>}
     */
    publish(topic, message, options = {}, {retry = true} = {}) {
        if (this.closing) {
            return Promise.reject(mqttShutdownError)
        }
        if (!options.retain) {
            return this.mqttPublisher.publish(topic, message, options)
        }
        const entry = this.observePublication(topic, message, options)
        entry.retry = retry
        if (!retry && this.retryTopics.delete(topic)) {
            this.scheduleRetries()
        }
        return this.flushPublication(topic)
    }

    observePublication(topic, message, options) {
        let entry = this.latestPublications.get(topic)
        if (!entry) {
            if (this.latestPublications.size >= 650000) {
                throw new Error('Retained publication limit exceeded')
            }
            entry = { version: 0, published: 0, running: null }
            this.latestPublications.set(topic, entry)
        }
        if (
            entry.message !== message ||
            JSON.stringify(entry.options) !== JSON.stringify(options)
        ) {
            entry.message = message
            entry.options = { ...options }
            entry.version++
        }
        return entry
    }

    queuePublish(topic, message, options, onSuccess = () => {}, onError = () => {}) {
        if (this.closing) {
            return
        }
        const entry = this.observePublication(topic, message, options)
        entry.retry = true
        entry.onSuccess = onSuccess
        entry.onError = onError
        const epoch = this.connectionEpoch
        if (this.retryTopics.has(topic) || (entry.running && entry.queued === entry.running)) {
            return
        }
        const running = this.flushPublication(topic)
        entry.queued = running
        running
            .catch((error) => {
                if (error !== mqttShutdownError && error !== mqttSupersededError && this.connectionEpoch === epoch && (this.latestPublications.get(topic) === entry || this.closing)) {
                    entry.onError(error)
                }
            })
            .finally(() => {
                if (this.connectionEpoch === epoch && this.latestPublications.get(topic) === entry && entry.queued === running) {
                    entry.queued = null
                }
            })
    }

    // Connection epochs and entry identity protect against callbacks from an old
    // broker connection or a panel generation that has already been discarded.
    flushPublication(topic) {
        const entry = this.latestPublications.get(topic)
        if (!entry) {
            return Promise.resolve()
        }
        if (entry.running) {
            return entry.running
        }
        const retry = this.retryTopics.get(topic)
        if (retry?.entry === entry && retry.epoch === this.connectionEpoch) {
            // An explicit ACK caller must see the failure while the scheduler owns this retry.
            return Promise.reject(retry.error)
        }
        const epoch = this.connectionEpoch
        let failure
        const current = () => !this.closing && epoch === this.connectionEpoch && this.latestPublications.get(topic) === entry
        const running = (async () => {
            while (current() && entry.published !== entry.version) {
                const version = entry.version
                await this.mqttPublisher.publish(topic, entry.message, entry.options)
                if (!current()) {
                    throw mqttSupersededError
                }
                entry.retryAttempt = 0
                this.retryTopics.delete(topic)
                if (!this.retryTopics.size) { clearTimeout(this.retryTimer); this.retryTimer = null }
                entry.published = version
                if (entry.version === version) {
                    entry.onSuccess?.()
                }
            }
        })()
            .catch((error) => {
                failure = error
                throw error
            })
            .finally(() => {
                if (entry.running !== running) {
                    return
                }
                entry.running = null
                if (failure && entry.retry !== false && current() && this.isConnected()) {
                    this.retryPublication(topic, entry, failure)
                }
                if (!failure && current() && entry.published !== entry.version) {
                    this.flushPublication(topic).catch(
                        (error) => error !== mqttShutdownError && error !== mqttSupersededError && this.logger.error(`Retry failed: ${error}`),
                    )
                }
            })
        entry.running = running
        return running
    }

    retryPublication(topic, entry, error) {
        const delay = Math.min(30000, 1000 * 2 ** Math.min(entry.retryAttempt ?? 0, 5))
        entry.retryAttempt = (entry.retryAttempt ?? 0) + 1
        const at = Date.now() + delay
        this.retryTopics.set(topic, {entry, at, epoch: this.connectionEpoch, error})
        this.scheduleRetries(at)
    }

    scheduleRetries(candidate = null) {
        if (this.retryTimer && candidate !== null && candidate >= this.retryAt) { return }
        clearTimeout(this.retryTimer)
        this.retryTimer = null
        if (this.closing || !this.isConnected() || !this.retryTopics.size) { return }
        let at = Infinity
        for (const retry of this.retryTopics.values()) { at = Math.min(at, retry.at) }
        this.retryAt = at
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null
            for (const [topic, retry] of this.retryTopics) {
                if (retry.at > Date.now()) { continue }
                this.retryTopics.delete(topic)
                if (retry.epoch === this.connectionEpoch && this.latestPublications.get(topic) === retry.entry) {
                    this.flushPublication(topic).catch(error => {
                        if (error !== mqttSupersededError && error !== mqttShutdownError && this.isConnected()) {
                            this.logger.error(`MQTT retained retry failed: ${error.message}`)
                        }
                    })
                }
            }
            this.scheduleRetries()
        }, Math.max(1, at - Date.now()))
        this.retryTimer.unref?.()
    }

    forgetPublications(prefix, exact = false, preservedPrefix) {
        for (const topic of (exact ? [prefix] : this.latestPublications.keys())) {
            if ((exact || topic.startsWith(prefix)) && !(preservedPrefix && topic.startsWith(preservedPrefix))) {
                this.latestPublications.delete(topic)
                this.retryTopics.delete(topic)
            }
        }
        this.scheduleRetries()
        this.mqttPublisher?.cancelPending(mqttSupersededError, prefix, exact, preservedPrefix)
    }

    onBeforeReplay(callback) {
        this.beforeReplayListeners.add(callback)
        return () => this.beforeReplayListeners.delete(callback)
    }

    onConnected(callback) {
        this.connectedListeners.add(callback)
        return () => this.connectedListeners.delete(callback)
    }

    removeMessageListener(callback) {
        this.messageListeners = this.messageListeners.filter(listener => listener !== callback)
    }

    /**
     * Adds a message listener.
     * @param {function} callback - The callback function to handle messages.
     */
    onMessage(callback) {
        this.messageListeners.push(callback)
    }

    /**
     * Removes all message listeners.
     */
    removeAllListeners() {
        this.messageListeners = []
        this.commandListener = null
    }

    /**
     * Handles incoming command messages.
     * @param {string} topic - The topic of the command message.
     * @param {string} message - The command message.
     * @private
     */
    handleCommand(topic, message, packet) {
        const commandTopic = config.Connection.mqttConfig.commandTopic
        if (topic === commandTopic && !packet?.retain) {
            this.logger.info(`Received command on topic: ${commandTopic}`)
            if (this.telenot) {
                this.telenot.commandHandler.handleCommand(message)
            } else {
                this.logger.warn('Telenot instance not set, cannot handle command')
            }
        }
    }

    /**
     * Sets the Telenot instance for command handling.
     * @param {Object} telenotInstance - The Telenot instance.
     */
    setTelenotInstance(telenotInstance) {
        this.telenot = telenotInstance
    }

    /**
     * Closes the MQTT connection.
     * @returns {Promise<void>}
     */
    close() {
        if (this.closePromise) {
            return this.closePromise
        }
        this.closing = true
        this.stopRecoveryReader?.()
        clearTimeout(this.retryTimer)
        this.retryTimer = null
        this.retryTopics.clear()
        this.connectedListeners.clear()
        this.beforeReplayListeners.clear()
        this.rejectConnection?.(new Error('MQTT handler closed before startup completed'))
        this.mqttPublisher?.cancelPending(mqttShutdownError)
        this.panelDeadline = 0
        clearTimeout(this.panelTimer)
        this.panelTimer = null
        this.removeAllListeners()
        this.closePromise = this.disconnect()
        return this.closePromise
    }

    async disconnect() {
        this.logger.info('Closing MQTT connection')
        const client = this.mqttClient
        if (!client) {
            return
        }
        // Prevent new automatic reconnects during the bounded graceful close.
        if (client.options) {
            client.options.reconnectPeriod = 0
        }
        let timer
        try {
            await new Promise((resolve, reject) => {
                timer = setTimeout(() => reject(new Error('MQTT shutdown timed out')), 5000)
                const end = () => client.end(false, resolve)
                if (client.connected) {
                    // Bypass the normal state queue: already-issued writes precede
                    // this final offline value, and closing prevents further writes.
                    client.publish(
                        `${config.Connection.mqttConfig.publishTopic}/status`,
                        'offline',
                        { retain: true, qos: 1 },
                        (error) => {
                            if (error) {
                                reject(error)
                            } else {
                                end()
                            }
                        },
                    )
                } else {
                    client.end(true, resolve)
                }
            })
        } catch (error) {
            this.logger.error(`MQTT graceful close failed: ${error}`)
            client.end(true)
            // mqtt.js ignores a second end() while a graceful end is pending.
            // Destroying the transport also bounds that case.
            client.stream?.destroy()
        } finally {
            clearTimeout(timer)
            this._isConnected = false
            this.latestPublications.clear()
            client.removeAllListeners()
            client.on('error', () => {})
        }
    }
}

export default MqttHandler
