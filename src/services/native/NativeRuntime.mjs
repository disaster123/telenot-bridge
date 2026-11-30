import Discovery from './Discovery.mjs'
import NameTrafficGate from './NameTrafficGate.mjs'
import AddressStateStore from './AddressStateStore.mjs'
import NativePublisher from './NativePublisher.mjs'
import AlarmEvents from './AlarmEvents.mjs'
import TransmitCoordinator from './TransmitCoordinator.mjs'
import { parseFrame, addressHex, isSemanticPacket, securityAreaAlarm } from './Protocol.mjs'

export default class NativeRuntime {
    constructor(service, config) {
        this.service = service
        this.config = config
        this.live = false
        this.closed = false
        this.invalidated = false
        this.updateTimer = null
        this.structureDirty = true
        this.stateDirty = new Set()
        this.fullStateDirty = true
        this.liveTimer = null
        this.diagnostics = new Set()
        this.progressKey = null
        this.lastFresh = new Set()
        this.freshnessAffected = new Set()
        this.freshnessWarned = false
        this.lastFreshnessWarningAt = -Infinity
        this.resetTraffic()
        const diagnose = message => {
            // A fixed diagnostic vocabulary is logged once per generation.
            if (!this.diagnostics.has(message) && this.diagnostics.size < 64) {
                this.diagnostics.add(message)
                service.logger.warn(`Native discovery: ${message}`)
            }
        }
        const changed = () => { this.structureDirty = true; this.schedule() }
        const freshnessMs = config.Connection.panelTrafficTimeoutMs ?? 60000
        this.discovery = new Discovery({changed, diagnose, coverageBlock: block => {
            // Correlate headers with MQTT/progress, not the private request epoch.
            service.logger.debug(`Native coverage block: generation=${this.store.generation} attempt=${block.attempt} device=${addressHex(block.device).slice(2)} ext=${addressHex(block.ext).slice(2)} base=${addressHex(block.base)} bytes=${block.bytes} end=${addressHex(block.end)} accepted=${block.accepted}`)
        }})
        this.store = new AddressStateStore({changed: address => {
            if (address === undefined) { this.fullStateDirty = true }
            else { this.stateDirty.add(address) }
            this.schedule()
        }, diagnose, freshnessMs, observedBlock: block => {
            const series = block.ext === 1 ? this.traffic.inputs : this.traffic.outputs
            if (series.lastAt !== null) {
                series.gapMs = block.at - series.lastAt
                series.maxGapMs = Math.max(series.maxGapMs, series.gapMs)
            }
            series.blocks++
            series.lastAt = block.at
        }})
        this.publisher = new NativePublisher(service.mqttHandler, config.Connection.mqttConfig.publishTopic, {
            diagnose, report: message => service.logger.info(`Native discovery: ${message}`),
        })
        this.alarmEvents = new AlarmEvents(service.mqttHandler, config.Connection.mqttConfig.publishTopic,
            error => service.logger.warn(`Native alarm event publication failed: ${error.message}`))
        this.nameGate = new NameTrafficGate(this.store, {report: event => {
            const level = event.event === 'waiting' ? 'warn' : event.event === 'refreshed' ? 'debug' : 'info'
            const input = event.inputs
            const output = event.outputs
            service.logger[level](`Native gate: generation=${this.store.generation} event=${event.event} reason=${event.reason ?? 'regular'} batch=${event.batch} bursts=${event.bursts} refreshes=${event.refreshes} input_required=${input.required} input_after=${input.after} output_required=${output.required} output_after=${output.after} missing=${event.missing} oldest_ms=${event.missing ? 'unknown' : event.oldestMs} budget_ms=${event.ageBudgetMs} wait_ms=${event.waitMs}`)
        }})
        this.coordinator = new TransmitCoordinator(service.socketManager, {diagnose,
            allowDiscovery: (discovery, now) => this.nameGate.allow(discovery, now),
            onDiscoverySent: (kind, now) => this.nameGate.sent(kind, now),
            onControlSent: now => this.nameGate.requireRefresh(now, 'control'),
            onControl: () => this.discovery.preempt(Date.now()),
            onPoll: ({query}) => {
                this.traffic[query ? 'queryPolls' : 'ackPolls']++
                this.schedule()
            }})
    }

    start() {
        this.publisher.start()
        this.removeAlarmReplay = this.service.mqttHandler.onBeforeReplay?.(() =>
            this.service.stateManager.prepareReplay())
        this.schedule()
    }

    receive() {
        const mqtt = this.service.mqttHandler
        return {...this.store.receipt(), mqttConnected: mqtt.isConnected(), mqttEpoch: mqtt.connectionEpoch}
    }

    observe(frame, receipt = null) {
        const packet = parseFrame(frame)
        const alarm = securityAreaAlarm(packet)
        if (alarm) {
            this.alarmEvents.observe(alarm, receipt)
            this.schedule()
        }
        if (packet.kind === 'data' && packet.records.some(r => r.kind === 'message' && r.restart && r.device === 0)) {
            this.invalidate('panel-restart')
        }
        if (!isSemanticPacket(packet)) {
            return packet
        }
        if (!this.live) { this.structureDirty = true }
        this.live = true
        this.invalidated = false
        clearTimeout(this.liveTimer)
        this.liveTimer = setTimeout(() => this.invalidate('panel-liveness-timeout'), this.store.freshnessMs)
        this.liveTimer.unref?.()
        this.store.ingest(packet, receipt)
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
                this.nameGate.observe(this.discovery)
                if (this.structureDirty || this.fullStateDirty || this.stateDirty.size) {
                    const structural = this.structureDirty || this.fullStateDirty
                    const dirty = this.stateDirty
                    this.structureDirty = false
                    this.fullStateDirty = false
                    this.stateDirty = new Set()
                    this.monitorFreshness()
                    this.publisher.snapshot(this.discovery, this.store, this.live, {structural, dirty})
                }
                if (this.freshnessAffected.size && !this.freshnessWarned) {
                    this.warnFreshness('coverage-unavailable', this.lastFresh.size, this.discovery.points.size)
                }
                this.publishAlarm()
                this.alarmEvents.flush()
                this.logProgress()
                this.logTraffic()
            }
        }, 0)
        this.updateTimer.unref?.()
    }

    resetTraffic() {
        clearTimeout(this.trafficTimer)
        this.trafficTimer = null
        this.lastTrafficAt = -Infinity
        this.lastTrafficSignature = null
        const series = () => ({blocks: 0, lastAt: null, gapMs: null, maxGapMs: 0})
        this.traffic = {inputs: series(), outputs: series(), ackPolls: 0, queryPolls: 0}
    }

    logTraffic(force = false) {
        if (this.closed) {
            return
        }
        const now = Date.now()
        const completed = this.discovery.phase === 'complete'
        if (completed) {
            clearTimeout(this.trafficTimer)
            this.trafficTimer = null
        }
        if (!force && now - this.lastTrafficAt < 30000) {
            if (!completed && !this.trafficTimer) {
                // Active discovery alone needs a trailing diagnostic timer.
                this.trafficTimer = setTimeout(() => {
                    this.trafficTimer = null
                    this.logTraffic(true)
                }, 30000 - (now - this.lastTrafficAt))
                this.trafficTimer.unref?.()
            }
            return
        }
        const valid = [...this.discovery.points.values()].filter(point => !point.occupancyConflict &&
            point.kind !== 'unsupported_overlap' && this.store.get(point.address, point.ext === 0x71 ? 1 : 2).valid).length
        const pointCount = this.discovery.points.size
        const {inputs, outputs, ackPolls, queryPolls} = this.traffic
        const signature = `${this.store.generation}:${this.live}:${this.discovery.phase}:${inputs.blocks}:${outputs.blocks}:${ackPolls}:${queryPolls}:${valid}:${pointCount}`
        if (signature === this.lastTrafficSignature) {
            return
        }
        clearTimeout(this.trafficTimer)
        this.trafficTimer = null
        this.lastTrafficAt = now
        this.lastTrafficSignature = signature
        const age = series => series.lastAt === null ? 'unknown' : now - series.lastAt
        this.service.logger[completed ? 'debug' : 'info'](`Native traffic: generation=${this.store.generation} phase=${this.discovery.phase} input_blocks=${inputs.blocks} output_blocks=${outputs.blocks} input_age_ms=${age(inputs)} output_age_ms=${age(outputs)} input_gap_ms=${inputs.gapMs ?? 'unknown'} output_gap_ms=${outputs.gapMs ?? 'unknown'} max_input_gap_ms=${inputs.maxGapMs} max_output_gap_ms=${outputs.maxGapMs} ack_polls=${ackPolls} query_polls=${queryPolls} valid=${valid} points=${pointCount}`)
    }

    warnFreshness(reason, valid, total) {
        if (!this.freshnessAffected.size || this.freshnessWarned || Date.now() - this.lastFreshnessWarningAt < 30000) {
            return
        }
        this.freshnessWarned = true
        this.lastFreshnessWarningAt = Date.now()
        this.service.logger.warn(`Native freshness: generation=${this.store.generation} event=stale reason=${reason} affected=${this.freshnessAffected.size} invalid=${total - valid} valid=${valid} points=${total}`)
    }

    monitorFreshness() {
        const points = [...this.discovery.points.values()]
        const present = new Set(points.map(point => point.address))
        const fresh = new Set(points.filter(point => !point.occupancyConflict && point.kind !== 'unsupported_overlap' &&
            this.store.get(point.address, point.ext === 0x71 ? 1 : 2).valid).map(point => point.address))
        for (const address of this.lastFresh) {
            if (present.has(address) && !fresh.has(address)) {
                this.freshnessAffected.add(address)
            }
        }
        this.lastFresh = fresh
        if (!this.freshnessAffected.size) {
            return
        }
        if (points.length && fresh.size === points.length && this.discovery.phase !== 'occupancy') {
            // Report recovery once for the current known inventory, not per point.
            // During a rescan, wait until occupancy collection has ended first.
            if (this.freshnessWarned) {
                this.service.logger.info(`Native freshness: generation=${this.store.generation} event=recovered scope=current-inventory affected=${this.freshnessAffected.size} valid=${fresh.size} points=${points.length}`)
            }
            this.freshnessAffected.clear()
            this.freshnessWarned = false
        } else {
            // Event-driven only. Suppressed rapid repeat episodes can become
            // visible after the rate limit on later traffic, without a log timer.
            this.warnFreshness('coverage-unavailable', fresh.size, points.length)
        }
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
        const valid = points.filter(point => !point.occupancyConflict && point.kind !== 'unsupported_overlap' &&
            this.store.get(point.address, point.ext === 0x71 ? 1 : 2).valid).length
        const coverage = this.discovery.occupancy.summary()
        // One summary per phase/generation, with counts only; never panel names
        // or individual state values in the shareable progress diagnostics.
        this.service.logger.info(`Native scan: generation=${this.store.generation} phase=${phase} attempts=${this.discovery.attempts} points=${points.length} known=${count('known')} blank=${count('blank')} timeout=${count('timeout')} valid=${valid} inputs=${coverage.inputs} outputs=${coverage.outputs} authoritative=${coverage.authoritative} name_errors=${count('error')} unattributed_errors=${this.discovery.errorCounts.unattributed} name_timeouts=${this.discovery.errorCounts.timeouts}`)
    }

    alarmState() {
        const conflict = [0x530, 0x531, 0x532, 0x533].some(address => this.discovery.occupancy.isConflicted(address, 0x72))
        const internal = this.live && !conflict ? this.store.alarmState() : null
        if (internal === 'disarmed') {
            this.service.virtualStateHandler.resetVirtualModes()
        }
        return internal ? this.service.virtualStateHandler.mapToExternalState(internal) : null
    }

    publishAlarm() {
        this.service.stateManager.publishAlarmState().catch(error =>
            this.service.logger.error(`Native alarm publication failed: ${error}`))
    }

    invalidate(reason) {
        if (this.closed || this.invalidated) {
            return
        }
        if (reason !== 'shutdown') {
            for (const address of this.lastFresh) {
                this.freshnessAffected.add(address)
            }
            this.warnFreshness(reason, 0, this.discovery.points.size)
        }
        this.lastFresh.clear()
        this.invalidated = true
        this.live = false
        clearTimeout(this.liveTimer)
        this.liveTimer = null
        this.diagnostics.clear()
        this.resetTraffic()
        this.coordinator.reset()
        this.discovery.reset()
        // Without a protocol transaction ID, a quiet window also rejects common
        // late replies from the previous transport/panel generation.
        this.discovery.notBefore = Date.now() + 4000
        this.store.reset()
        this.nameGate.reset()
        this.publisher.invalidate(this.store.generation, this.alarmEvents.prefix)
        // Supersede queued old-generation alarm publications immediately.
        this.service.mqttHandler.forgetPublications?.(this.config.Connection.mqttConfig.stateTopic, true)
        this.publishAlarm()
        this.service.logger.info(`Native scan invalidated: ${reason}`)
        this.schedule()
    }

    close() {
        this.closed = true
        this.removeAlarmReplay?.()
        clearTimeout(this.updateTimer)
        clearTimeout(this.liveTimer)
        clearTimeout(this.trafficTimer)
        this.coordinator.close()
        this.store.close()
        this.publisher.close()
    }
}
