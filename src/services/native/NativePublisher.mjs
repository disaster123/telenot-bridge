import {randomUUID, createHash} from 'node:crypto'
import { addressHex } from './Protocol.mjs'
import { MAX_READABLE_POINTS, readableProfile, validReadableProfile, readableKey, readableSuffixes, readableValues, securityAreaFolder } from './ReadablePoints.mjs'
import { scalarProfile, validScalarProfile, profileKey, scalarPrefix, scalarFields, scalarValues, reportingAreaBypass } from './ScalarPoints.mjs'

export default class NativePublisher {
    constructor(mqtt, publishTopic, {diagnose = () => {}, report = () => {}} = {}) {
        this.mqtt = mqtt
        this.base = `${publishTopic}/native`
        this.diagnose = diagnose
        this.report = report
        this.last = new Map()
        this.known = new Map()
        this.validAddresses = new Set()
        this.technicalJournaled = false
        this.sortedPoints = []
        this.inventoryText = null
        this.committedInventoryText = null
        this.closed = false
        this.remembered = new Set()
        this.revision = 0
        this.ready = false
        this.recovery = null
        this.recoveryRejected = false
        this.priorHashes = new Set()
        this.cleanupRetry = null
        this.cleanupAttempt = 0
        this.cleaning = null
        this.inventory = null
        this.scalarPoints = new Map()
        this.scalarDurable = new Set()
        this.pointProfiles = new Map()
        this.pointDurable = new Set()
        this.pointProfileDurable = new Set()
        this.unscopedAddresses = new Set()
        this.readablePoints = new Map()
        this.readableDurable = new Set()
        this.clearedSuffixes = new Set()
        this.readableDesired = new Map()
        this.readableSource = null
        this.cleanupRequested = false
        this.preparingReplay = false
    }

    emit(suffix, payload, format = 'json') {
        if (this.closed) {
            return
        }
        this.clearedSuffixes.delete(suffix)
        const topic = `${this.base}/${suffix}`
        const message = format === 'json' ? JSON.stringify(payload) : payload
        const cached = this.mqtt.latestPublications?.get(topic)
        if (this.last.get(topic) === message && !this.preparingReplay && (!cached || cached.message === message)) {
            return
        }
        this.last.set(topic, message)
        const options = { qos: 1, retain: true }
        if (format === 'scalar') {
            options.payloadFormat = 'scalar'
        }
        if (this.preparingReplay) {
            const entry = this.mqtt.observePublication(topic, message, options)
            if (entry) { entry.retry = true } // Current state, never a transaction tombstone.
            return // Cache-only: the connection owner replays each topic once.
        }
        this.mqtt.queuePublish(topic, message, options, () => {},
            (error) => this.diagnose(`mqtt-publication-failed: ${error.message}`))
    }

    snapshot(discovery, store, live, {structural = true, dirty = null} = {}) {
        structural ||= !this.inventory || this.inventory.generation !== store.generation || this.inventory.valid !== live
        this.discovery = discovery
        const complete = discovery.phase === 'complete'
        const coverage = discovery.occupancy.summary()
        this.readableSource = {store, generation: store.generation}
        if (structural) {
            const points = [...discovery.points.values()].sort((a, b) => a.address - b.address)
            const previous = this.known
            this.known = new Map(points.map(p => [p.address, p]))
            this.sortedPoints = points
            this.validAddresses.clear()
            for (const point of points) {
                this.remembered.add(point.address)
                this.pointProfiles.set(`${point.ext}:${point.address}`, {address: point.address, ext: point.ext})
                if (point.kind === 'unsupported_overlap') {
                    for (const ext of [0x71, 0x72]) { this.pointProfiles.set(`${ext}:${point.address}`, {address: point.address, ext}) }
                }
                const profile = scalarProfile(point)
                if (profile) { this.scalarPoints.set(profileKey(profile), profile) }
            }
            this.updateTechnicalEligibility(points)
            for (const [address, point] of previous) {
                const next = this.known.get(address)
                if (!next || !this.pointJournaled(next)) { this.invalidatePoint(address, store.generation, next ? null : point) }
            }
            this.planReadable()
            this.invalidateStaleReadable()
            this.invalidateStaleScalars(points)
            this.setInventory({schema: 1, panel: 'complex400', scope: this.base,
                generation: store.generation, valid: live, points}, complete && coverage.authoritative && live)
        }
        const addresses = structural || dirty === null ? null : new Set(dirty)
        if (addresses) {
            for (const address of dirty) {
                // A bypass's state/expiry also changes its reporting-area projection.
                if (this.known.get(address)?.kind === 'detection_area_bypass' &&
                    this.known.get(address - 0x80)?.kind === 'detection_area_status') {
                    addresses.add(address - 0x80)
                }
            }
        }
        const points = addresses ? [...addresses].map(address => this.known.get(address)).filter(Boolean) : this.sortedPoints
        this.publishTechnicalSnapshot(points, store, live, store.generation)
        this.publishReadableSnapshot(addresses)
        if (structural) {
            this.emit('discovery', {generation: store.generation, phase: discovery.phase,
                scanComplete: complete, occupancyAuthoritative: coverage.authoritative,
                attempts: discovery.attempts, points: this.known.size, coverage})
        }
        this.publishStatus(coverage)
    }

    planReadable() {
        this.readableDesired.clear()
        const areaFolder = this.resolveSecurityFolder(this.known)
        // The reporting area's lower address puts it into the journal before its bypass.
        for (const point of this.known.values()) {
            const profile = this.readableTarget(point, this.known, areaFolder)
            if (!profile || profile.address !== point.address) { continue }
            const key = readableKey(profile)
            if (this.ready && !this.readablePoints.has(key)) {
                if (this.readablePoints.size >= MAX_READABLE_POINTS) {
                    this.diagnose('readable-journal-limit')
                    continue // Never publish a path that cannot be journaled.
                }
                this.readablePoints.set(key, profile)
            }
            this.readableDesired.set(point.address, profile)
        }
    }

    resolveSecurityFolder(points) {
        if (this.discovery?.occupancy.closed && this.discovery.phase !== 'occupancy') {
            return securityAreaFolder(points)
        }
        return undefined
    }

    readableTarget(point, points, areaFolder) {
        if (point?.kind === 'detection_area_bypass' && this.discovery?.occupancy.closed &&
            this.discovery.phase !== 'occupancy') {
            const area = points.get(point.address - 0x80)
            if (reportingAreaBypass(area, points) === point) {
                const parent = readableProfile(area)
                if (parent && this.readablePoints.has(readableKey(parent))) { return parent }
            }
        }
        return readableProfile(point ?? {}, areaFolder)
    }

    readableReplacement(profile, points, areaFolder) {
        const point = points.get(profile.address)
        if (point?.occupancyConflict || (profile.areaFolder && areaFolder === undefined)) {
            return null // Keep the old journal entry while the occupied point/name is unresolved.
        }
        const target = this.readableTarget(point, points, areaFolder)
        if (target && (target.group === profile.group ||
            profile.group === 'reporting_area_bypasses' && target.group === 'reporting_areas') &&
            this.readablePoints.has(readableKey(target))) {
            return target
        }
        return null
    }

    invalidateReadable(profile) {
        if (!this.ready || !this.readableDurable.has(readableKey(profile))) {
            return // An uncommitted new path has never been published.
        }
        for (const suffix of readableSuffixes(profile)) {
            if (!this.clearedSuffixes.has(suffix)) { this.emit(suffix, 'UNKNOWN', 'scalar') }
        }
    }

    invalidateStaleReadable() {
        const desired = new Set([...this.readableDesired.values()].map(readableKey))
        for (const [key, profile] of this.readablePoints) {
            if (!desired.has(key)) {
                this.invalidateReadable(profile)
            }
        }
    }

    publishReadableSnapshot(addresses = null, currentPoints = this.known) {
        const source = this.readableSource
        if (!this.ready || !source || source.generation !== this.inventory?.generation || source.store.generation !== source.generation) {
            return
        }
        const areaFolder = currentPoints === this.known ? undefined : this.resolveSecurityFolder(currentPoints)
        for (const point of (addresses ? [...addresses].map(address => currentPoints.get(address)).filter(Boolean) : currentPoints.values())) {
            const profile = currentPoints === this.known ? this.readableDesired.get(point.address) :
                this.readableTarget(point, currentPoints, areaFolder)
            if (!profile || profile.address !== point.address || !this.readableDurable.has(readableKey(profile))) {
                continue
            }
            const value = point.occupancyConflict ? {valid: false, state: null} : source.store.get(point.address, point.ext === 0x71 ? 1 : 2)
            const scalar = scalarValues(point, value, currentPoints, source.store)
            const values = readableValues(profile, this.inventory.valid ? scalar.values : {valid: 'false', disabled_valid: 'false'})
            const suffixes = readableSuffixes(profile)
            for (let i = 0; i < suffixes.length; i++) {
                this.emit(suffixes[i], values[i], 'scalar')
            }
        }
    }

    invalidateScalar(profile) {
        if (!this.ready || !this.scalarDurable.has(profileKey(profile))) { return }
        for (const field of scalarFields(profile)) {
            const suffix = `${scalarPrefix(profile)}/${field}`
            if (this.clearedSuffixes.has(suffix)) { continue }
            const text = field.endsWith('valid') ? 'false' : field === 'name_status' ? 'unknown' : 'UNKNOWN'
            this.emit(suffix, text, 'scalar')
        }
    }

    invalidateStaleScalars(points) {
        const desired = new Set(points.map(scalarProfile).filter(Boolean).map(profileKey))
        for (const [key, profile] of this.scalarPoints) {
            if (!desired.has(key)) {
                this.invalidateScalar(profile)
            }
        }
    }

    pointJournaled(point) {
        return this.pointDurable.has(point.address) && this.pointProfileDurable.has(`${point.ext}:${point.address}`) &&
            (point.kind !== 'unsupported_overlap' || [0x71, 0x72].every(ext => this.pointProfileDurable.has(`${ext}:${point.address}`)))
    }

    updateTechnicalEligibility(points) {
        // Recheck identities on structural or journal changes only. Dirty
        // cyclic updates maintain freshness without scanning the journal.
        this.technicalJournaled = false
        if (!this.ready) { return }
        for (const point of points) {
            const profile = scalarProfile(point)
            if (!this.pointJournaled(point) || (profile && !this.scalarDurable.has(profileKey(profile)))) { return }
        }
        this.technicalJournaled = true
    }

    publishStatus(coverage = this.discovery?.occupancy.summary()) {
        const generation = this.inventory?.generation ?? 0
        const live = this.inventory?.valid === true
        const scanComplete = this.discovery?.phase === 'complete'
        const store = this.readableSource?.store
        const stateSync = this.ready && this.priorEpoch === this.mqtt.connectionEpoch && this.mqtt.isConnected() &&
            this.technicalJournaled && scanComplete && live && store?.generation === generation && !store.closed &&
            coverage.inputs > 0 && coverage.outputs > 0 && this.validAddresses.size === this.discovery.points.size
        this.emit('status', {generation, live, scanComplete, stateSync})
    }

    invalidatePoint(address, generation, point = null) {
        if (!this.ready || !this.pointDurable.has(address)) { return }
        const hex = addressHex(address)
        const suffix = `points/${hex}/state`
        if (this.clearedSuffixes.has(suffix)) { return }
        this.emit(suffix, {...point, address, addressHex: hex, name: null, nameStatus: 'unknown',
            kind: point?.kind ?? null, rawName: null, areas: null, mb: null, areaDevice: null,
            state: null, rawBit: null, active: null, valid: false, generation})
    }

    publishTechnicalSnapshot(points, store, live, generation) {
        const invalidStore = {get: () => ({valid: false, state: null})}
        for (const point of points) {
            const value = live && !point.occupancyConflict && point.kind !== 'unsupported_overlap'
                ? store.get(point.address, point.ext === 0x71 ? 1 : 2)
                : {state: null, rawBit: null, active: null, valid: false, generation}
            if (value.valid) { this.validAddresses.add(point.address) }
            else { this.validAddresses.delete(point.address) }
            if (!this.ready) { continue }
            if (this.pointJournaled(point)) {
                this.emit(`points/${addressHex(point.address)}/state`, {...point, ...value})
            }
            const scalar = scalarValues(point, value, this.discovery.points, live ? store : invalidStore)
            if (scalar && this.scalarDurable.has(profileKey(scalar.profile))) {
                for (const [field, text] of Object.entries(scalar.values)) {
                    this.emit(`${scalarPrefix(scalar.profile)}/${field}`, text, 'scalar')
                }
            }
        }
    }

    refreshJournaledStates() {
        const generation = this.inventory?.generation ?? 0
        const source = this.readableSource
        const live = this.inventory?.valid && source && !source.store.closed && source.store.generation === generation
        const points = live ? this.discovery.points : new Map()
        this.validAddresses.clear()
        this.updateTechnicalEligibility(points.values())
        for (const address of this.pointDurable) {
            const point = points.get(address)
            if (!point || !this.pointJournaled(point)) { this.invalidatePoint(address, generation) }
        }
        this.invalidateStaleScalars([...points.values()])
        if (!live) {
            for (const profile of this.readablePoints.values()) { this.invalidateReadable(profile) }
            this.publishStatus()
            return
        }
        this.invalidateStaleReadable()
        this.publishTechnicalSnapshot(points.values(), source.store, true, generation)
        this.publishReadableSnapshot(null, points)
        this.publishStatus()
    }

    prepareReplay(discoveryText) {
        this.preparingReplay = true
        try {
            if (discoveryText) { this.emit('discovery', discoveryText, 'json-text') }
            this.publishStatus()
        } finally {
            this.preparingReplay = false
        }
    }

    start() {
        this.ready = false
        this.removeBeforeReplay = this.mqtt.onBeforeReplay?.(() => {
            const discoveryText = this.last.get(`${this.base}/discovery`)
            if (this.resetRecoveryEpoch()) { this.prepareReplay(discoveryText) }
        })
        this.removeConnected = this.mqtt.onConnected(() => {
            this.cleanupRequested = true
            this.beginRecovery()
        })
        this.beginRecovery()
    }

    resetRecoveryEpoch() {
        const epoch = this.mqtt.connectionEpoch
        if (this.priorEpoch === epoch) { return false }
        this.priorEpoch = epoch
        this.priorHashes.clear()
        this.stopRecoveryAttempt()
        this.recovery = null
        this.recoveryRejected = false
        this.ready = false
        this.technicalJournaled = false
        this.validAddresses.clear()
        this.cancelCleanupRetry()
        // The new connection may point to an empty broker. Rebuild state only
        // after restoring this connection's journal or acknowledging a new one.
        this.forgetJournalPublications()
        this.committedInventoryText = null
        this.pointDurable.clear()
        this.pointProfileDurable.clear()
        this.scalarDurable.clear()
        this.readableDurable.clear()
        return true
    }

    rejectRecovery() {
        if (this.recoveryRejected) { return }
        this.recoveryRejected = true
        this.ready = false
        this.stopRecoveryAttempt()
        this.recovery = null
        this.cancelCleanupRetry()
        this.forgetJournalPublications()
        this.publishStatus()
    }

    forgetJournalPublications() {
        this.mqtt.forgetPublications(`${this.base}/inventory`, true)
        for (const topic of this.last.keys()) { this.mqtt.forgetPublications(topic, true) }
        this.last.clear()
    }

    stopRecoveryAttempt() {
        clearTimeout(this.readTimer)
        clearTimeout(this.recovery?.probeTimer)
        this.recovery?.reader?.close()
    }

    recoveryCurrent(recovery) {
        return !this.closed && !this.recoveryRejected && this.recovery === recovery &&
            recovery.epoch === this.mqtt.connectionEpoch && this.mqtt.isConnected()
    }

    async beginRecovery() {
        if (this.closed || !this.mqtt.isConnected()) { return }
        this.resetRecoveryEpoch()
        if (this.ready || this.recoveryRejected) { return }
        this.stopRecoveryAttempt()
        this.mqtt.forgetPublications(`${this.base}/_recovery`, true)
        const recovery = {epoch: this.mqtt.connectionEpoch, waiting: 'no retained inventory or verified ordered replay'}
        this.recovery = recovery
        this.readTimer = setTimeout(() => {
            if (!this.recoveryCurrent(recovery) || this.ready) { return }
            this.diagnose(`inventory-recovery-waiting: ${recovery.waiting}; journal publication paused`)
            this.beginRecovery()
        }, 10000)
        this.readTimer.unref?.()
        try {
            recovery.reader = this.mqtt.openRecoveryReader(
                (topic, message, packet) => this.receiveInventory(recovery, topic, message, packet),
                reason => { recovery.waiting = reason },
            )
            if (!await recovery.reader.subscribe(`${this.base}/inventory`) || !this.recoveryCurrent(recovery)) { return }
            recovery.subscribed = true
            this.finishRead(recovery)
            if (!this.ready) {
                // Give a broker that sends an explicit empty inventory the first
                // chance to answer. This delay never authorizes writing a journal.
                recovery.probeTimer = setTimeout(() => this.startRecoveryProbe(recovery), 1000)
                recovery.probeTimer.unref?.()
            }
        } catch {
            recovery.waiting = 'inventory reader or QoS 1 subscription failed'
            recovery.reader?.close()
        }
    }

    receiveInventory(recovery, topic, message, packet) {
        if (!this.recoveryCurrent(recovery)) { return }
        if (topic === `${this.base}/inventory`) {
            if (!packet.retain || packet.qos !== 1) {
                recovery.unqualifiedInventory = true
                recovery.waiting = 'inventory arrived without retained QoS 1 delivery'
                return
            }
            const hash = createHash('sha256').update(message).digest('hex')
            if (this.ready) {
                if (this.priorHashes.has(hash)) { return }
                this.rejectRecovery()
                this.diagnose('inventory-recovery-ordering-violation: publication paused')
            }
            if (message.length && !this.readPrior(message)) {
                this.rejectRecovery()
                return
            }
            if (this.priorHashes.size < 32) { this.priorHashes.add(hash) }
            recovery.journal = message.length ? 'retained inventory restored' : 'explicit empty inventory'
            this.finishRead(recovery)
        } else if (topic === `${this.base}/_recovery` && packet.qos === 1 && recovery.probe && !this.ready) {
            this.receiveRecoveryProbe(recovery, message, packet)
        }
    }

    async startRecoveryProbe(recovery) {
        if (!this.recoveryCurrent(recovery) || this.ready) { return }
        const probe = {stored: randomUUID(), live: randomUUID()}
        recovery.probe = probe
        try {
            await this.mqtt.publish(`${this.base}/_recovery`, probe.stored,
                {qos: 1, retain: true, payloadFormat: 'scalar'}, {retry: false})
            if (!this.recoveryCurrent(recovery) || this.ready) { return }
            probe.subscribed = await recovery.reader.subscribe(`${this.base}/_recovery`, 2)
            this.advanceRecoveryProbe(recovery)
        } catch {
            recovery.waiting = 'retained probe publication or QoS 1 subscription failed'
        }
    }

    receiveRecoveryProbe(recovery, message, packet) {
        const probe = recovery.probe
        const id = packet.properties?.subscriptionIdentifier
        if (packet.retain && id === 2 && message === probe.stored) { probe.baseline = true }
        if (!packet.retain && id === 2 && message === probe.live && probe.sent) { probe.forwarded = true }
        if (packet.retain && id === 3 && probe.verifying) {
            if (message === probe.stored) { probe.replayed = true }
            if (message === probe.live) {
                probe.storesLive = true
                recovery.waiting = 'broker stores nonretained probes; retained inventory required'
            }
        }
        this.advanceRecoveryProbe(recovery)
        this.finishRead(recovery)
    }

    async advanceRecoveryProbe(recovery) {
        if (!this.recoveryCurrent(recovery) || this.ready) { return }
        const probe = recovery.probe
        try {
            if (probe.subscribed && probe.baseline && !probe.sent) {
                probe.sent = true
                await this.mqtt.publish(`${this.base}/_recovery`, probe.live,
                    {qos: 1, retain: false, payloadFormat: 'scalar'})
                probe.ack = true
            }
            if (this.recoveryCurrent(recovery) && !this.ready && probe.ack && probe.forwarded && !probe.verifying) {
                // A live delivery alone can overtake ioBroker's subscription replay.
                // Check that it left the baseline retained value intact first.
                probe.verifying = true
                probe.verified = await recovery.reader.subscribe(`${this.base}/_recovery`, 3)
                this.finishRead(recovery)
            }
        } catch {
            recovery.waiting = 'live probe publication or replay verification failed'
        }
    }

    readPrior(message) {
        try {
            if (message.length > 32 * 1024 * 1024) {
                throw new Error('Oversized retained inventory')
            }
            let prior
            try { prior = JSON.parse(message) }
            catch { throw new Error('Invalid JSON in retained inventory') }
            if (prior.schema !== 1 || prior.panel !== 'complex400' || prior.scope !== this.base ||
                !Array.isArray(prior.points) || prior.points.length > 65536 ||
                !Array.isArray(prior.cleanupAddresses ?? []) || (prior.cleanupAddresses?.length ?? 0) > 65536) {
                throw new Error('Invalid retained inventory scope or schema')
            }
            const addresses = prior.points.map(p => {
                if (p.addressHex !== addressHex(p.address)) {
                    throw new Error('Invalid retained address encoding')
                }
                return p.address
            }).concat(prior.cleanupAddresses ?? [])
            if (!addresses.every(a => Number.isInteger(a) && a >= 0 && a <= 65535)) {
                throw new Error('Invalid retained address')
            }
            const scalarPoints = prior.scalarPoints ?? []
            if (!Array.isArray(scalarPoints) || scalarPoints.length > 131072 || !scalarPoints.every(validScalarProfile)) {
                throw new Error('Invalid retained scalar address/group')
            }
            const readablePoints = prior.readablePoints ?? []
            if (!Array.isArray(readablePoints) || readablePoints.length > MAX_READABLE_POINTS ||
                !readablePoints.every(validReadableProfile) ||
                new Set([...this.readablePoints.keys(), ...readablePoints.map(readableKey)]).size > MAX_READABLE_POINTS) {
                throw new Error('Invalid retained readable journal')
            }
            const validProfile = profile => Number.isInteger(profile?.address) && profile.address >= 0 && profile.address <= 65535 &&
                (profile.ext === 0x71 || profile.ext === 0x72 && profile.address >= 0x500 && profile.address < 0x780)
            const pointProfiles = prior.pointProfiles ?? []
            const unscoped = prior.unscopedAddresses ?? []
            if (!Array.isArray(pointProfiles) || pointProfiles.length > 131072 || !pointProfiles.every(validProfile) ||
                !Array.isArray(unscoped) || unscoped.length > 65536 || !unscoped.every(a => Number.isInteger(a) && a >= 0 && a <= 65535)) {
                throw new Error('Invalid retained namespace journal')
            }
            if (prior.points.some(point => point.device !== undefined && point.device !== 0 ||
                point.ext !== undefined && !validProfile(point) ||
                point.kind === 'unsupported_overlap' && (point.address < 0x500 || point.address >= 0x780))) { throw new Error('Unsupported retained point namespace') }
            const profiles = [...pointProfiles, ...prior.points.filter(validProfile)]
            const scoped = new Set(profiles.map(profile => profile.address))
            for (const profile of profiles) {
                const key = `${profile.ext}:${profile.address}`
                this.pointProfiles.set(key, {address: profile.address, ext: profile.ext})
                this.pointProfileDurable.add(key)
            }
            for (const point of prior.points.filter(point => point.kind === 'unsupported_overlap')) {
                for (const ext of [0x71, 0x72]) {
                    const key = `${ext}:${point.address}`
                    this.pointProfiles.set(key, {address: point.address, ext})
                    this.pointProfileDurable.add(key)
                }
            }
            const journalAddresses = new Set([...addresses, ...unscoped, ...scoped,
                ...scalarPoints.map(profile => profile.address), ...readablePoints.map(profile => profile.address)])
            for (const address of unscoped) { this.unscopedAddresses.add(address) }
            for (const address of journalAddresses) {
                this.remembered.add(address)
                this.pointDurable.add(address)
                if (!scoped.has(address)) { this.unscopedAddresses.add(address) }
            }
            for (const profile of readablePoints) {
                const safe = {address: profile.address, group: profile.group, outcome: profile.outcome, token: profile.token,
                    ...(profile.areaFolder ? {areaFolder: profile.areaFolder} : {})}
                this.readablePoints.set(readableKey(safe), safe)
                this.readableDurable.add(readableKey(safe))
            }
            for (const profile of scalarPoints) {
                const safe = { address: profile.address, group: profile.group }
                this.scalarPoints.set(profileKey(safe), safe)
                this.scalarDurable.add(profileKey(safe))
            }
            if (this.ready) { this.refreshJournaledStates() }
            if (this.inventory) {
                this.setInventory(this.inventory, this.authoritative)
            }
            return true
        } catch (error) {
            this.diagnose(`retained-inventory-rejected: ${error.message}`)
            return false
        }
    }

    finishRead(recovery) {
        if (!this.recoveryCurrent(recovery) || this.ready || !recovery.subscribed) { return }
        const probe = recovery.probe
        const orderedReplay = !recovery.unqualifiedInventory && probe?.verified && probe.replayed && !probe.storesLive
        if (!recovery.journal && !orderedReplay) { return }
        this.stopRecoveryAttempt()
        this.ready = true
        this.report(`inventory-recovery-complete: ${recovery.journal ?? 'ordered replay verified'}`)
        if (probe) {
            this.mqtt.publish(`${this.base}/_recovery`, Buffer.alloc(0), {qos: 1, retain: true}, {retry: false})
                .catch(() => this.diagnose('inventory-recovery-probe-clear-failed'))
        }
        this.planReadable()
        this.refreshJournaledStates()
        if (this.inventory) {
            this.setInventory(this.inventory, this.authoritative)
        }
    }

    setInventory(inventory, authoritative) {
        const current = new Set(inventory.points.map(p => p.address))
        const cleanupAddresses = [...this.remembered].filter(a => !current.has(a)).sort((a, b) => a - b)
        const scalarPoints = [...this.scalarPoints.values()].sort((a, b) =>
            a.address - b.address || a.group.localeCompare(b.group))
        const readablePoints = [...this.readablePoints.values()].sort((a, b) => {
            const left = readableKey(a)
            const right = readableKey(b)
            return left < right ? -1 : left > right ? 1 : 0
        })
        const pointProfiles = [...this.pointProfiles.values()].sort((a, b) => a.address - b.address || a.ext - b.ext)
        const unscopedAddresses = [...this.unscopedAddresses].sort((a, b) => a - b)
        const next = { ...inventory, cleanupAddresses, scalarPoints, readablePoints, pointProfiles, unscopedAddresses }
        const text = JSON.stringify(next)
        if (text !== this.inventoryText || authoritative !== this.authoritative) {
            this.revision++
        }
        this.inventory = next
        this.inventoryText = text
        this.authoritative = authoritative
        this.cleanup()
    }

    absenceProof(address, ext) {
        const discovery = this.discovery
        const occupancy = discovery?.occupancy
        return discovery?.phase !== 'occupancy' && occupancy?.closed &&
            !occupancy.isConflicted(address, ext) &&
            (this.authoritative || occupancy.unoccupied(address, ext))
    }

    jsonAbsenceProof(address) {
        if (this.known.has(address) || this.discovery?.points.has(address)) { return false }
        const extensions = new Set([0x71, 0x72].filter(ext => this.pointProfiles.has(`${ext}:${address}`)))
        if (this.unscopedAddresses.has(address) || !extensions.size) {
            extensions.add(0x71)
            if (address >= 0x500 && address < 0x780) { extensions.add(0x72) }
        }
        return [...extensions].every(ext => this.absenceProof(address, ext))
    }

    cleanup() {
        const inventory = this.inventory
        if (this.closed || !this.ready || !inventory || this.cleanupRetry || !this.mqtt.isConnected()) { return }
        if (this.cleaning) {
            this.cleanupRequested = true
            return
        }
        this.cleanupRequested = false
        const points = new Map(inventory.points.map(point => [point.address, point]))
        const desired = new Set([...points.values()].map(scalarProfile).filter(Boolean).map(profileKey))
        const stale = inventory.scalarPoints.filter(profile => inventory.valid && !desired.has(profileKey(profile)) &&
            this.absenceProof(profile.address, profile.group === 'inputs' ? 0x71 : 0x72))
        const removed = inventory.cleanupAddresses.filter(address => inventory.valid && this.jsonAbsenceProof(address))
        const replacements = new Map()
        const areaFolder = this.resolveSecurityFolder(points)
        const retired = inventory.readablePoints.filter(profile => {
            if (!inventory.valid) { return false }
            const replacement = this.readableReplacement(profile, points, areaFolder)
            if (replacement && readableKey(replacement) === readableKey(profile)) {
                return false
            }
            // A same-point rename or confirmed readable bypass replacement
            // retires a path while the original point is still occupied.
            if (replacement) {
                replacements.set(readableKey(profile), replacement)
                return true
            }
            return this.absenceProof(profile.address, profile.group === 'inputs' ? 0x71 : 0x72)
        })
        const retiring = removed.length || stale.length || retired.length
        if (!retiring && this.inventoryText === this.committedInventoryText) { return }
        const revision = this.revision
        const inventoryText = this.inventoryText
        const proof = this.discovery?.occupancy
        const proofVersion = proof?.version
        const needsAbsence = removed.length || stale.length || retired.some(profile => !replacements.has(readableKey(profile)))
        const epoch = this.mqtt.connectionEpoch
        const scopeCurrent = () => !this.closed && this.ready && !this.recoveryRejected &&
            this.inventory?.generation === inventory.generation &&
            (!this.readableSource || this.readableSource.store.generation === inventory.generation && !this.readableSource.store.closed) &&
            epoch === this.mqtt.connectionEpoch && this.mqtt.isConnected()
        const current = () => scopeCurrent() && this.revision === revision &&
            this.discovery?.occupancy === proof && proof?.version === proofVersion &&
            (!needsAbsence || proof?.closed && this.discovery?.phase !== 'occupancy') && this.inventory?.valid
        const replacementCurrent = (obsolete, expected) => {
            const livePoints = this.discovery.points
            const folder = obsolete.group === 'security_areas' ? this.resolveSecurityFolder(livePoints) : undefined
            const actual = this.readableReplacement(obsolete, livePoints, folder)
            return actual && readableKey(actual) === readableKey(expected)
        }
        const replacementsCurrent = () => retired.every(profile => {
            const expected = replacements.get(readableKey(profile))
            return !expected || replacementCurrent(profile, expected)
        })
        const jsonAddresses = new Map(removed.map(address => [`points/${addressHex(address)}/state`, address]))
        const technical = [...jsonAddresses.keys()]
        for (const profile of stale) {
            technical.push(...scalarFields(profile).map(field => `${scalarPrefix(profile)}/${field}`))
        }
        const readable = retired.flatMap(readableSuffixes)
        const replacementBySuffix = new Map(retired.flatMap(profile =>
            readableSuffixes(profile).map(suffix => [suffix, profile])))
        const retiredKeys = new Set(retired.map(readableKey))
        const removedAddresses = new Set(removed)
        const staleKeys = new Set(stale.map(profileKey))
        let failed = false
        this.cleaning = (async () => {
            // Journal first. A rename also ACKs its replacement before clearing
            // old leaves. No cleanup operation can target outside validated paths.
            await this.mqtt.publish(`${this.base}/inventory`, inventoryText, {qos: 1, retain: true}, {retry: false})
            if (!scopeCurrent()) { return }
            this.committedInventoryText = inventoryText
            for (const point of inventory.points) { this.pointDurable.add(point.address) }
            for (const address of inventory.cleanupAddresses) { this.pointDurable.add(address) }
            for (const profile of inventory.pointProfiles) { this.pointProfileDurable.add(`${profile.ext}:${profile.address}`) }
            for (const profile of inventory.scalarPoints) { this.scalarDurable.add(profileKey(profile)) }
            for (const profile of inventory.readablePoints) {
                this.readableDurable.add(readableKey(profile))
            }
            this.refreshJournaledStates()
            if (!retiring || !current()) { return }
            const uniqueReplacements = new Map([...replacements.values()].map(profile => [readableKey(profile), profile]))
            for (const profile of uniqueReplacements.values()) {
                for (const suffix of readableSuffixes(profile)) {
                    if (!current() || !replacementCurrent(profile, profile)) {
                        return
                    }
                    const topic = `${this.base}/${suffix}`
                    const value = this.last.get(topic) ?? 'UNKNOWN'
                    this.last.set(topic, value)
                    this.clearedSuffixes.delete(suffix)
                    await this.mqtt.publish(topic, value, {qos: 1, retain: true, payloadFormat: 'scalar'})
                }
            }
            if (!current() || !replacementsCurrent()) { return }
            // Pause writes to retiring identities until a journal acknowledges
            // them again. A superseding snapshot can make them current mid-clear.
            this.committedInventoryText = null
            for (const address of removedAddresses) { this.pointDurable.delete(address) }
            for (const key of staleKeys) { this.scalarDurable.delete(key) }
            for (const key of retiredKeys) { this.readableDurable.delete(key) }
            if (removedAddresses.size || staleKeys.size) {
                this.updateTechnicalEligibility(this.discovery.points.values())
                this.publishStatus()
            }
            for (const suffix of [...technical, ...readable]) {
                const topic = `${this.base}/${suffix}`
                this.mqtt.forgetPublications(topic, true)
                this.last.delete(topic)
            }
            for (const suffix of [...technical, ...readable]) {
                const obsolete = replacementBySuffix.get(suffix)
                const replacement = obsolete && replacements.get(readableKey(obsolete))
                // Recheck live collection state even before a coalesced snapshot
                // observes a new scan/revision. Never tombstone a current JSON point.
                const address = jsonAddresses.get(suffix)
                if (address !== undefined && !this.jsonAbsenceProof(address)) { return }
                if (!current() || replacement && !replacementCurrent(obsolete, replacement)) {
                    return
                }
                await this.mqtt.publish(`${this.base}/${suffix}`, Buffer.alloc(0), {qos: 1, retain: true}, {retry: false})
                if (epoch === this.mqtt.connectionEpoch) { this.clearedSuffixes.add(suffix) }
            }
            if (!current() || !replacementsCurrent()) {
                return
            }
            const final = { ...inventory, cleanupAddresses: inventory.cleanupAddresses.filter(address => !removedAddresses.has(address)),
                scalarPoints: inventory.scalarPoints.filter(profile => !staleKeys.has(profileKey(profile))),
                readablePoints: inventory.readablePoints.filter(profile => !retiredKeys.has(readableKey(profile))),
                pointProfiles: inventory.pointProfiles.filter(profile => !removedAddresses.has(profile.address)),
                unscopedAddresses: inventory.unscopedAddresses.filter(address => !removedAddresses.has(address)) }
            const finalText = JSON.stringify(final)
            await this.mqtt.publish(`${this.base}/inventory`, finalText, {qos: 1, retain: true}, {retry: false})
            if (current() && replacementsCurrent()) {
                for (const address of removed) {
                    this.remembered.delete(address)
                    this.unscopedAddresses.delete(address)
                    for (const ext of [0x71, 0x72]) {
                        this.pointProfiles.delete(`${ext}:${address}`)
                        this.pointProfileDurable.delete(`${ext}:${address}`)
                    }
                }
                for (const profile of stale) {
                    this.scalarPoints.delete(profileKey(profile))
                }
                for (const key of retiredKeys) {
                    this.readablePoints.delete(key)
                    this.readableDurable.delete(key)
                }
                for (const suffix of [...technical, ...readable]) {
                    const topic = `${this.base}/${suffix}`
                    this.mqtt.forgetPublications(topic, true)
                    this.last.delete(topic)
                    this.clearedSuffixes.delete(suffix)
                }
                this.inventory = final
                this.inventoryText = finalText
                this.committedInventoryText = finalText
            }
        })().catch(error => {
            failed = true
            if (scopeCurrent()) { this.diagnose(`retained-cleanup-failed: ${error.message}`) }
        }).finally(() => {
            this.cleaning = null
            const retry = this.cleanupRequested || revision !== this.revision || epoch !== this.mqtt.connectionEpoch
            this.cleanupRequested = false
            if (failed && scopeCurrent()) {
                const delay = Math.min(30000, 1000 * 2 ** Math.min(this.cleanupAttempt++, 5))
                this.cleanupRetry = setTimeout(() => {
                    this.cleanupRetry = null
                    if (scopeCurrent()) { this.cleanup() }
                }, delay)
                this.cleanupRetry.unref?.()
            } else {
                this.cleanupAttempt = 0
                if (retry) { this.cleanup() }
            }
        })
    }

    cancelCleanupRetry() {
        clearTimeout(this.cleanupRetry)
        this.cleanupRetry = null
        this.cleanupAttempt = 0
    }

    invalidate(generation, preservedPrefix) {
        this.revision++
        this.cancelCleanupRetry()
        this.authoritative = false
        this.technicalJournaled = false
        this.validAddresses.clear()
        this.readableSource = null
        // Confirmed alarm history has a different lifetime from cyclic state.
        this.mqtt.forgetPublications?.(`${this.base}/`, false, preservedPrefix)
        this.last.clear()
        for (const profile of this.readablePoints.values()) {
            this.invalidateReadable(profile)
        }
        for (const profile of this.scalarPoints.values()) {
            this.invalidateScalar(profile)
        }
        for (const address of this.pointDurable) {
            this.invalidatePoint(address, generation, this.known.get(address))
        }
        this.setInventory({ schema: 1, panel: 'complex400', scope: this.base,
            generation, valid: false, points: [] }, false)
        this.emit('status', { generation, live: false, scanComplete: false, stateSync: false })
    }

    close() {
        this.closed = true
        this.revision++
        this.stopRecoveryAttempt()
        this.cancelCleanupRetry()
        this.removeConnected?.()
        this.removeBeforeReplay?.()
    }
}
