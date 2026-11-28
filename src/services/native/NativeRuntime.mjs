import Discovery from './Discovery.mjs'
import AddressStateStore from './AddressStateStore.mjs'
import NativePublisher from './NativePublisher.mjs'
import TransmitCoordinator from './TransmitCoordinator.mjs'
import { parseFrame, addressHex } from './Protocol.mjs'

export default class NativeRuntime {
    constructor(service, config) {
        this.service = service
        this.config = config
        this.live = false
        this.closed = false
        this.invalidated = false
        this.updateTimer = null
        this.liveTimer = null
        this.diagnostics = new Set()
        this.progressKey = null
        const diagnose = message => {
            // A fixed diagnostic vocabulary is logged once per generation.
            if (!this.diagnostics.has(message) && this.diagnostics.size < 64) {
                this.diagnostics.add(message)
                service.logger.warn(`Native discovery: ${message}`)
            }
        }
        const changed = () => this.schedule()
        const freshnessMs = config.Connection.panelTrafficTimeoutMs ?? 60000
        this.discovery = new Discovery({changed, diagnose, coverageBlock: block => {
            // Correlate headers with MQTT/progress, not the private request epoch.
            service.logger.debug(`Native coverage block: generation=${this.store.generation} attempt=${block.attempt} device=${addressHex(block.device).slice(2)} ext=${addressHex(block.ext).slice(2)} base=${addressHex(block.base)} bytes=${block.bytes} end=${addressHex(block.end)} accepted=${block.accepted}`)
        }})
        this.store = new AddressStateStore({changed, diagnose, freshnessMs})
        this.publisher = new NativePublisher(service.mqttHandler, config.Connection.mqttConfig.publishTopic, {diagnose})
        this.coordinator = new TransmitCoordinator(service.socketManager, {diagnose,
            onControl: () => this.discovery.preempt(Date.now())})
        this.usesNativeAlarm = Object.keys(service.stateManager.alarmStateTopics()).length === 0
        this.legacyConfigured = Object.values(config.Telenot ?? {}).some(c => c?.positions?.length)
    }

    start() {
        this.publisher.start()
        this.schedule()
    }

    observe(frame) {
        const packet = parseFrame(frame)
        if (packet.kind === 'data' && packet.records.some(r => r.kind === 'message' && r.restart && r.device === 0)) {
            this.invalidate('panel-restart')
        }
        this.live = true
        this.invalidated = false
        clearTimeout(this.liveTimer)
        this.liveTimer = setTimeout(() => this.invalidate('panel-liveness-timeout'), this.store.freshnessMs)
        this.liveTimer.unref?.()
        this.store.ingest(packet)
        this.discovery.ingest(packet, Date.now())
        this.schedule()
        return packet
    }

    schedule() {
        if (this.closed || this.updateTimer) {
            return
        }
        // Coalesce a whole received frame before building inventory. MQTT work is
        // always outside the wire response path, including broker disconnects.
        this.updateTimer = setTimeout(() => {
            this.updateTimer = null
            if (!this.closed) {
                this.publisher.snapshot(this.discovery, this.store, this.live)
                this.publishAlarm()
                this.logProgress()
            }
        }, 0)
        this.updateTimer.unref?.()
    }

    logProgress() {
        const phase = this.live ? this.discovery.phase : 'waiting'
        const key = `${this.store.generation}:${phase}`
        if (this.progressKey === key) {
            return
        }
        this.progressKey = key
        const points = [...this.discovery.points.values()]
        const count = status => points.filter(point => point.nameStatus === status).length
        const valid = points.filter(point => point.kind !== 'unsupported_overlap' &&
            this.store.get(point.address, point.ext === 0x71 ? 1 : 2).valid).length
        const coverage = this.discovery.occupancy.summary()
        // One summary per phase/generation, with counts only; never panel names
        // or individual state values in the shareable progress diagnostics.
        this.service.logger.info(`Native scan: generation=${this.store.generation} phase=${phase} attempts=${this.discovery.attempts} points=${points.length} known=${count('known')} blank=${count('blank')} timeout=${count('timeout')} valid=${valid} inputs=${coverage.inputs} outputs=${coverage.outputs} authoritative=${coverage.authoritative} name_errors=${count('error')} unattributed_errors=${this.discovery.errorCounts.unattributed} name_timeouts=${this.discovery.errorCounts.timeouts}`)
    }

    publishAlarm() {
        if (!this.usesNativeAlarm) {
            return
        }
        const internal = this.live ? this.store.alarmState() : null
        if (!internal) {
            this.service.stateManager.recordAlarmState(null)
            return
        }
        if (internal === 'disarmed') {
            this.service.virtualStateHandler.resetVirtualModes()
        }
        const state = this.service.virtualStateHandler.mapToExternalState(internal)
        this.service.stateManager.recordAlarmState(state)
        const topic = this.config.Connection.mqttConfig.stateTopic
        this.service.mqttHandler.queuePublish(topic, state, {retain: true}, () => {},
            error => this.service.logger.error(`Native alarm publication failed: ${error}`))
    }

    invalidate(reason) {
        if (this.closed || this.invalidated) {
            return
        }
        this.invalidated = true
        this.live = false
        clearTimeout(this.liveTimer)
        this.liveTimer = null
        this.diagnostics.clear()
        this.coordinator.reset()
        this.discovery.reset()
        // Without a protocol transaction ID, a quiet window also rejects common
        // late replies from the previous transport/panel generation.
        this.discovery.notBefore = Date.now() + 4000
        this.store.reset()
        this.publisher.invalidate(this.store.generation)
        if (this.usesNativeAlarm) {
            this.service.stateManager.recordAlarmState(null)
            this.service.mqttHandler.forgetPublications(this.config.Connection.mqttConfig.stateTopic)
        }
        this.service.logger.info(`Native scan invalidated: ${reason}`)
        this.schedule()
    }

    close() {
        this.closed = true
        clearTimeout(this.updateTimer)
        clearTimeout(this.liveTimer)
        this.coordinator.close()
        this.store.close()
        this.publisher.close()
    }
}
