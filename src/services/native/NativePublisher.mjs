import { addressHex } from './Protocol.mjs'

export default class NativePublisher {
    constructor(mqtt, publishTopic, { diagnose = () => {} } = {}) {
        this.mqtt = mqtt
        this.base = `${publishTopic}/native`
        this.diagnose = diagnose
        this.last = new Map()
        this.known = new Map()
        this.closed = false
    }

    emit(suffix, payload) {
        if (this.closed) {
            return
        }
        const topic = `${this.base}/${suffix}`
        const message = JSON.stringify(payload)
        if (this.last.get(topic) === message) {
            return
        }
        this.last.set(topic, message)
        this.mqtt.queuePublish(topic, message, { qos: 1, retain: true }, () => {},
            (error) => this.diagnose(`mqtt-publication-failed: ${error.message}`))
    }

    snapshot(discovery, store, live) {
        const points = [...discovery.points.values()].sort((a, b) => a.address - b.address)
        this.known = new Map(points.map(p => [p.address, p]))
        const complete = discovery.phase === 'complete'
        const coverage = discovery.occupancy.summary()
        this.emit('inventory', { schema: 1, panel: 'complex400', scope: this.base,
            generation: store.generation, valid: live, points })
        let stateSync = live
        for (const point of points) {
            const value = point.kind === 'unsupported_overlap'
                ? { state: null, rawBit: null, active: null, valid: false, generation: store.generation }
                : store.get(point.address, point.ext === 0x71 ? 1 : 2)
            stateSync &&= value.valid
            this.emit(`points/${addressHex(point.address)}/state`, { ...point, ...value })
        }
        this.emit('discovery', { generation: store.generation, phase: discovery.phase,
            scanComplete: complete, occupancyAuthoritative: coverage.authoritative,
            attempts: discovery.attempts, points: points.length, coverage })
        this.emit('status', { generation: store.generation, live, scanComplete: complete,
            stateSync: complete && stateSync })
    }

    invalidate(generation) {
        for (const point of this.known.values()) {
            this.emit(`points/${point.addressHex}/state`, { ...point, generation,
                state: null, rawBit: null, active: null, valid: false })
        }
        this.emit('inventory', { schema: 1, panel: 'complex400', scope: this.base,
            generation, valid: false, points: [] })
        this.emit('status', { generation, live: false, scanComplete: false, stateSync: false })
    }

    close() {
        this.closed = true
    }
}
