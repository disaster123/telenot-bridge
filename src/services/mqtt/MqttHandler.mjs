import mqtt from 'mqtt'
import config from '../../config/config.mjs'
import MqttPublisher from './MqttPublisher.mjs'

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
        this.logger = logger
        this._isConnected = false
        this.telenot = null
        this.mqttPublisher = null
        this.messageListeners = []
        this.subscriptions = new Set()
        this.latestPublications = new Map()
        this.panelDeadline = 0
        this.panelTimer = null
        const timeout = config.Connection.panelTrafficTimeoutMs ?? 60000
        if (!Number.isFinite(timeout) || timeout <= 0) {
            throw new Error('panelTrafficTimeoutMs must be positive')
        }
        this.panelTrafficTimeoutMs = timeout
        this.connectionPromise = null
    }

    async initialize() {
        await this.connect()
        await this.subscribeToCommandTopic()
    }

    // mqtt.js owns reconnects for this one client. Startup rejects on the first
    // connection error; a running client keeps retrying after a broker outage.
    connect() {
        if (this.connectionPromise) {
            return this.connectionPromise
        }
        const { broker, port, clientId, username, password, publishTopic } =
            config.Connection.mqttConfig
        this.connectionPromise = new Promise((resolve, reject) => {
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
                will: { topic: `${publishTopic}/status`, payload: 'offline', qos: 1, retain: true },
            })
            this.mqttPublisher = new MqttPublisher(this.mqttClient, this.logger)
            this.mqttClient.on('message', (topic, message) => {
                for (const listener of this.messageListeners) {
                    try {
                        Promise.resolve(listener(topic, message.toString())).catch((error) =>
                            this.logger.error(`MQTT listener failed: ${error}`),
                        )
                    } catch (error) {
                        this.logger.error(`MQTT listener failed: ${error}`)
                    }
                }
            })
            this.mqttClient.on('connect', () => {
                this._isConnected = true
                connectedOnce = true
                this.logger.info('Connected to MQTT broker')
                this.updateAvailability(true)
                for (const [topic, entry] of this.latestPublications) {
                    entry.published = 0
                    this.flushPublication(topic).catch((error) =>
                        this.logger.error(`Retry failed: ${error}`),
                    )
                }
                for (const topic of this.subscriptions) {
                    this.subscribe(topic).catch((error) =>
                        this.logger.error(`Subscription failed: ${error}`),
                    )
                }
                resolve()
            })
            this.mqttClient.on('error', (error) => {
                this.logger.error('Connection to MQTT broker failed', error)
                if (!connectedOnce) {
                    this.mqttClient.end(true)
                    reject(error)
                }
            })
            for (const event of ['close', 'offline']) {
                this.mqttClient.on(event, () => {
                    this._isConnected = false
                    this.logger.info(`MQTT connection ${event}`)
                    if (!connectedOnce) {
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
        this.panelDeadline = Date.now() + this.panelTrafficTimeoutMs
        clearTimeout(this.panelTimer)
        this.panelTimer = setTimeout(() => this.markPanelUnavailable(), this.panelTrafficTimeoutMs)
        this.panelTimer.unref?.()
        this.updateAvailability()
    }

    markPanelUnavailable() {
        this.panelDeadline = 0
        clearTimeout(this.panelTimer)
        this.panelTimer = null
        this.updateAvailability()
    }

    updateAvailability(force = false) {
        const topic = `${config.Connection.mqttConfig.publishTopic}/status`
        const state = this.isConnected() && Date.now() < this.panelDeadline ? 'online' : 'offline'
        if (!force && this.lastAvailability === state) {
            return
        }
        this.lastAvailability = state
        this.publish(topic, state, { retain: true, qos: 1 }).catch((error) => {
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
            await this.subscribe(commandTopic)
            if (!this.commandListener) {
                this.commandListener = (topic, message) => this.handleCommand(topic, message)
                this.onMessage(this.commandListener)
            }
        } catch (err) {
            this.logger.error(`Failed to subscribe to command topic: ${err}`)
        }
    }

    /**
     * Subscribes to a specific MQTT topic.
     * @param {string} topic - The topic to subscribe to.
     * @returns {Promise<void>}
     */
    subscribe(topic) {
        this.subscriptions.add(topic)
        return new Promise((resolve, reject) => {
            if (!this.isConnected()) {
                reject(new Error('Not connected to MQTT broker'))
                return
            }
            this.mqttClient.subscribe(topic, (err) => {
                if (err) {
                    this.logger.error(`Failed to subscribe to ${topic}`, err)
                    reject(err)
                } else {
                    this.logger.info(`MQTT Handler subscribed to ${topic}`)
                    resolve()
                }
            })
        })
    }

    /**
     * Publishes a message to a specific MQTT topic.
     * @param {string} topic - The topic to publish to.
     * @param {string|Buffer} message - The message to publish.
     * @param {Object} [options={}] - Optional MQTT publish options.
     * @returns {Promise<void>}
     */
    publish(topic, message, options = {}) {
        if (!options.retain) {
            return this.mqttPublisher.publish(topic, message, options)
        }
        this.observePublication(topic, message, options)
        return this.flushPublication(topic)
    }

    observePublication(topic, message, options) {
        let entry = this.latestPublications.get(topic)
        if (!entry) {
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
        const entry = this.observePublication(topic, message, options)
        entry.onSuccess = onSuccess
        entry.onError = onError
        if (entry.queued) {
            return
        }
        entry.queued = true
        this.flushPublication(topic)
            .catch((error) => entry.onError(error))
            .finally(() => {
                entry.queued = false
            })
    }

    // Coalesce to the latest retained value, with one write per topic in flight.
    // Only successful callbacks advance published; reconnect retries failures.
    flushPublication(topic) {
        const entry = this.latestPublications.get(topic)
        if (entry.running) {
            return entry.running
        }
        entry.running = (async () => {
            while (entry.published !== entry.version) {
                const version = entry.version
                await this.mqttPublisher.publish(topic, entry.message, entry.options)
                entry.published = version
                if (entry.version === version) {
                    entry.onSuccess?.()
                }
            }
        })().finally(() => {
            entry.running = null
        })
        return entry.running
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
    handleCommand(topic, message) {
        const commandTopic = config.Connection.mqttConfig.commandTopic
        // console.log('Topic comparison:', {
        //     receivedTopic: topic,
        //     configTopic: commandTopic,
        //     areEqual: topic === commandTopic,
        // })
        if (topic === commandTopic) {
            this.logger.info(`Received command on topic: ${commandTopic}`)
            if (this.telenot) {
                this.telenot.handleCommandMessage(message)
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
    async close() {
        this.logger.info('Closing MQTT connection')
        if (this.mqttClient && this.mqttClient.connected) {
            await new Promise((resolve) => this.mqttClient.end(false, resolve))
        }
        this._isConnected = false
    }
}

export default MqttHandler
