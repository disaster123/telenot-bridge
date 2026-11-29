import config from '../../config.mjs'

const UNKNOWN = Buffer.alloc(0)

/** Publishes the general alarm contract from the current verified native source. */
export default class StateManager {
    constructor(logger, mqttHandler) {
        this.logger = logger
        this.mqttHandler = mqttHandler
        this.source = () => null
    }

    determineAlarmState() {
        return this.source()
    }

    alarmPublication() {
        // An empty retained payload removes an obsolete alarm state when area-1
        // coverage is missing, stale or inconsistent. Never guess disarmed.
        return {topic: config.Connection.mqttConfig.stateTopic,
            message: this.determineAlarmState() ?? UNKNOWN,
            options: {retain: true, qos: 1}}
    }

    prepareReplay() {
        const {topic, message, options} = this.alarmPublication()
        this.mqttHandler.observePublication(topic, message, options)
    }

    async publishAlarmState() {
        const {topic, message, options} = this.alarmPublication()
        if (this.mqttHandler.queuePublish) {
            this.mqttHandler.queuePublish(topic, message, options, () => {},
                error => this.logger.error(`Alarm publication failed: ${error}`))
        } else {
            await this.mqttHandler.publish(topic, message, options)
        }
    }
}
