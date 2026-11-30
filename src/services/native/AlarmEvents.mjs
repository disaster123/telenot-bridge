import {createHash} from 'node:crypto'

const recentEventLimit = 256
const liveWindowMs = 10000

export default class AlarmEvents {
    constructor(mqtt, publishTopic, reportError) {
        this.mqtt = mqtt
        this.prefix = `${publishTopic}/native/events/`
        this.reportError = reportError
        this.recent = new Map()
        this.pending = new Map()
        this.liveClears = []
    }

    observe(alarm, receipt) {
        const eventId = createHash('sha256').update(JSON.stringify(alarm)).digest('hex')
        let recent = this.recent.get(alarm.area)
        if (!recent) {
            recent = new Set()
            this.recent.set(alarm.area, recent)
        }
        if (recent.has(eventId)) { return }
        recent.add(eventId)
        if (recent.size > recentEventLimit) { recent.delete(recent.values().next().value) }
        const event = {...alarm, event_id: eventId}
        this.pending.set(event.area, event)
        if (event.alarm_set_clear === 'OFF' && receipt?.mqttConnected) {
            this.liveClears.push({event, receivedAt: receipt.at, epoch: receipt.mqttEpoch})
        }
    }

    flush() {
        for (const event of this.pending.values()) {
            const base = `${this.prefix}security_areas/${event.area}`
            for (const field of ['alarm_contact', 'alarm_set_clear', 'alarm_datetime']) {
                this.mqtt.queuePublish(`${base}/${field}`, event[field],
                    {qos: 1, retain: true, payloadFormat: 'scalar'}, undefined, this.reportError)
            }
            this.mqtt.queuePublish(`${base}/alarm_event`, JSON.stringify(event),
                {qos: 1, retain: true}, undefined, this.reportError)
        }
        this.pending.clear()
        for (const {event, receivedAt, epoch} of this.liveClears.splice(0)) {
            const age = Date.now() - receivedAt
            if (epoch !== this.mqtt.connectionEpoch || !this.mqtt.isConnected() ||
                age < 0 || age > liveWindowMs) { continue }
            const topic = `${this.prefix}security_areas/${event.area}/alarm_clear_live`
            // Best effort, with no offline queue or retained replay by the bridge.
            this.mqtt.publish(topic, JSON.stringify({...event, received_at_ms: receivedAt}),
                {qos: 0, retain: false}).catch(this.reportError)
        }
    }
}
