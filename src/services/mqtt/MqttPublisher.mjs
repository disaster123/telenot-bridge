import config from '../../config.mjs'

export const mqttShutdownError = new Error('MQTT handler closed')
export const mqttSupersededError = new Error('MQTT publication superseded')

/**
 * Handles MQTT message publishing.
 */
class MqttPublisher {
    /**
     * Creates a new MqttPublisher instance.
     * @param {Object} mqttClient - The MQTT client used for publishing messages.
     * @param {Object} logger - The logger object for logging messages.
     */
    constructor(mqttClient, logger) {
        this.mqttClient = mqttClient
        this.logger = logger
        this.pending = new Set()
    }

    /**
     * Publishes a message to a specified MQTT topic.
     * @param {string} topic - The MQTT topic to publish to.
     * @param {string|Buffer} message - The message to publish.
     * @param {Object} [options={ retain: true, qos: 0 }] - Optional MQTT publish options.
     * @returns {Promise<void>} A promise that resolves when the message is published, or rejects on error.
     */
    publish(topic, message, options = { retain: true, qos: 0 }) {
        return new Promise((resolve, reject) => {
            if (!this.isConnected()) {
                const error = new Error('Not connected to MQTT broker')
                this.logger.error(error.message)
                reject(error)
                return
            }

            this.logger.debug(`Preparing to publish message to topic: ${topic}`)
            const { payloadFormat, ...publishOptions } = options
            let payload = message

            if (payloadFormat !== 'scalar' && config.Connection.mqttConfig.use_json_payload && typeof message === 'string') {
                // Skip JSON parsing for specified topics
                const skipJsonParsing = topic === config.Connection.mqttConfig.stateTopic

                if (!skipJsonParsing) {
                    try {
                        const messageObj = JSON.parse(message)
                        payload = JSON.stringify(messageObj)
                        this.logger.debug(`Parsed message as JSON for topic ${topic}`)
                    } catch {
                        // Status and alarm states intentionally use scalar text.
                        if (['{', '[', '"'].includes(message.trimStart()[0])) {
                            this.logger.warn(
                                `Invalid JSON format for message on topic ${topic}. Sending as plain text.`,
                            )
                        }
                        payload = message
                    }
                } else {
                    // For specified topics, use the message as is
                    payload = message
                }
            }

            const complete = (err) => {
                if (!this.pending.delete(complete)) {
                    return
                }
                if (err) {
                    if (err !== mqttShutdownError && err !== mqttSupersededError) {
                        this.logger.error(`Failed to publish to ${topic}: ${err.message}`)
                    }
                    reject(err)
                } else {
                    this.logger.debug(`Successfully published to ${topic}`)
                    resolve()
                }
            }
            complete.topic = topic
            this.pending.add(complete)
            try {
                this.mqttClient.publish(topic, payload, publishOptions, complete)
            } catch (error) {
                complete(error)
            }
        })
    }

    cancelPending(error, prefix = '', exact = false, preservedPrefix) {
        for (const complete of this.pending) {
            if ((exact ? complete.topic !== prefix : !complete.topic.startsWith(prefix)) ||
                (preservedPrefix && complete.topic.startsWith(preservedPrefix))) {
                continue
            }
            complete(error)
            // mqtt.js retains unacknowledged QoS1 packets independently of our
            // promises. Remove these too, so reconnect cannot resend invalid state.
            // Callback identity selects only packets owned by this publisher.
            for (const [id, outgoing] of Object.entries(this.mqttClient.outgoing ?? {})) {
                if (outgoing.cb === complete) {
                    this.mqttClient.removeOutgoingMessage?.(Number(id))
                }
            }
        }
    }

    /**
     * Checks if the MQTT client is currently connected.
     * @returns {boolean} True if connected, false otherwise.
     */
    isConnected() {
        return this.mqttClient.connected
    }
}

export default MqttPublisher
