import {randomUUID, createHash} from 'node:crypto'
import { addressHex } from './Protocol.mjs'
import { MAX_READABLE_POINTS, readableProfile, validReadableProfile, readableKey, readableSuffixes, readableValues, securityAreaFolder } from './ReadablePoints.mjs'
import { scalarProfile, validScalarProfile, profileKey, scalarPrefix, scalarFields, scalarValues, reportingAreaBypass } from './ScalarPoints.mjs'

export default class NativePublisher {
    constructor(mqtt, publishTopic, { diagnose = () => {} } = {}) {
        this.mqtt = mqtt
        this.base = `${publishTopic}/native`
        this.diagnose = diagnose
        this.last = new Map()
        this.known = new Map()
        this.validAddresses = new Set()
        this.sortedPoints = []
        this.inventoryText = null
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
        this.pointProfiles = new Map()
        this.unscopedAddresses = new Set()
        this.readablePoints = new Map()
        this.readableDurable = new Set()
        this.readableDesired = new Map()
        this.readableSource = null
        this.cleanupRequested = false
        this.preparingReplay = false
    }

    emit(suffix, payload, format = 'json') {
        if (this.closed) {
            return
        }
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
            for (const [address, point] of previous) {
                if (!this.known.has(address)) {
                    this.emit(`points/${addressHex(address)}/state`, {...point, name: null, nameStatus: 'unknown',
                        rawName: null, areas: null, mb: null, state: null, rawBit: null, active: null,
                        valid: false, generation: store.generation})
                }
            }
            for (const point of points) {
                this.remembered.add(point.address)
                this.pointProfiles.set(`${point.ext}:${point.address}`, {address: point.address, ext: point.ext})
                if (point.kind === 'unsupported_overlap') {
                    for (const ext of [0x71, 0x72]) { this.pointProfiles.set(`${ext}:${point.address}`, {address: point.address, ext}) }
                }
                const profile = scalarProfile(point)
                if (profile) { this.scalarPoints.set(profileKey(profile), profile) }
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
        for (const point of points) {
            const value = (point.kind === 'unsupported_overlap' || point.occupancyConflict)
                ? {state: null, rawBit: null, active: null, valid: false, generation: store.generation}
                : store.get(point.address, point.ext === 0x71 ? 1 : 2)
            if (value.valid) { this.validAddresses.add(point.address) }
            else { this.validAddresses.delete(point.address) }
            this.emit(`points/${addressHex(point.address)}/state`, {...point, ...value})
            const scalar = scalarValues(point, value, discovery.points, store)
            if (scalar) {
                for (const [field, text] of Object.entries(scalar.values)) {
                    this.emit(`${scalarPrefix(scalar.profile)}/${field}`, text, 'scalar')
                }
            }
        }
        this.publishReadableSnapshot(addresses)
        if (structural) {
            this.emit('discovery', {generation: store.generation, phase: discovery.phase,
                scanComplete: complete, occupancyAuthoritative: coverage.authoritative,
                attempts: discovery.attempts, points: this.known.size, coverage})
        }
        this.emit('status', {generation: store.generation, live, scanComplete: complete,
            stateSync: complete && live && coverage.inputs > 0 && coverage.outputs > 0 && this.validAddresses.size === this.known.size})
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
        if (!this.readableDurable.has(readableKey(profile))) {
            return // An uncommitted new path has never been published.
        }
        for (const suffix of readableSuffixes(profile)) {
            const cached = this.mqtt.latestPublications?.get(`${this.base}/${suffix}`)?.message
            if (this.preparingReplay && Buffer.isBuffer(cached) && !cached.length) {
                continue // Preserve an already selected tombstone for a retired path.
            }
            this.emit(suffix, 'UNKNOWN', 'scalar')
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

    publishReadableSnapshot(addresses = null) {
        const source = this.readableSource
        if (!this.ready || !source || source.generation !== this.inventory?.generation || source.store.generation !== source.generation) {
            return
        }
        for (const point of (addresses ? [...addresses].map(address => this.known.get(address)).filter(Boolean) : this.known.values())) {
            const profile = this.readableDesired.get(point.address)
            if (!profile || !this.readablePoints.has(readableKey(profile)) || !this.readableDurable.has(readableKey(profile))) {
                continue
            }
            const value = point.occupancyConflict ? {valid: false, state: null} : source.store.get(point.address, point.ext === 0x71 ? 1 : 2)
            const scalar = scalarValues(point, value, this.known, source.store)
            const values = readableValues(profile, this.inventory.valid ? scalar.values : {valid: 'false', disabled_valid: 'false'})
            const suffixes = readableSuffixes(profile)
            for (let i = 0; i < suffixes.length; i++) {
                this.emit(suffixes[i], values[i], 'scalar')
            }
        }
    }

    invalidateScalar(profile) {
        for (const field of scalarFields(profile)) {
            const text = field.endsWith('valid') ? 'false' : field === 'name_status' ? 'unknown' : 'UNKNOWN'
            this.emit(`${scalarPrefix(profile)}/${field}`, text, 'scalar')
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

    prepareTechnicalReplay() {
        const source = this.readableSource
        const current = source && !source.store.closed && this.inventory?.valid &&
            source.generation === this.inventory.generation && source.store.generation === source.generation
        const store = current ? source.store : {get: () => ({valid: false, state: null})}
        this.validAddresses.clear()
        for (const point of this.known.values()) {
            const value = current && !point.occupancyConflict && point.kind !== 'unsupported_overlap'
                ? store.get(point.address, point.ext === 0x71 ? 1 : 2)
                : {state: null, rawBit: null, active: null, valid: false, generation: this.inventory?.generation ?? 0}
            if (value.valid) { this.validAddresses.add(point.address) }
            this.emit(`points/${addressHex(point.address)}/state`, {...point, ...value})
            const scalar = scalarValues(point, value, this.known, store)
            if (scalar) {
                for (const [field, text] of Object.entries(scalar.values)) {
                    this.emit(`${scalarPrefix(scalar.profile)}/${field}`, text, 'scalar')
                }
            }
        }
        const complete = this.discovery?.phase === 'complete'
        const coverage = this.discovery?.occupancy.summary()
        this.emit('status', {generation: this.inventory?.generation ?? 0, live: !!this.inventory?.valid,
            scanComplete: complete, stateSync: !!(complete && current && coverage.inputs > 0 && coverage.outputs > 0 &&
                this.validAddresses.size === this.known.size)})
    }

    prepareReadableReplay() {
        if (this.closed) {
            return
        }
        this.preparingReplay = true
        try {
            this.prepareTechnicalReplay()
            const source = this.readableSource
            if (!this.ready || !source || source.store.closed || source.store.generation !== source.generation ||
                source.generation !== this.inventory?.generation || !this.inventory.valid) {
                for (const profile of this.readablePoints.values()) {
                    this.invalidateReadable(profile)
                }
            } else {
                this.invalidateStaleReadable()
                this.publishReadableSnapshot()
            }
        } finally {
            this.preparingReplay = false
        }
    }

    start() {
        this.ready = false
        this.removeBeforeReplay = this.mqtt.onBeforeReplay?.(() => {
            if (this.resetRecoveryEpoch()) { this.prepareReadableReplay() }
        })
        this.receiveInventory = (topic, message, packet) => {
            if (this.closed || !this.mqtt.isConnected()) { return }
            if (topic === `${this.base}/inventory` && packet?.retain) {
                const hash = createHash('sha256').update(message).digest('hex')
                if (this.ready && !this.priorHashes.has(hash)) {
                    this.rejectRecovery()
                    this.diagnose('inventory-recovery-ordering-violation: publication paused')
                }
                if (!this.readPrior(message)) {
                    this.rejectRecovery()
                } else if (this.priorHashes.size < 32) {
                    this.priorHashes.add(hash)
                }
            } else if (topic === `${this.base}/_recovery` && !packet?.retain &&
                this.recovery && message === this.recovery.token && this.recovery.epoch === this.mqtt.connectionEpoch) {
                this.recovery.echo = true
                this.finishRead()
            }
        }
        this.mqtt.onMessage(this.receiveInventory)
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
        this.recovery = null
        this.recoveryRejected = false
        this.ready = false
        clearTimeout(this.readTimer)
        // Never replay an unrecovered inventory over broker cleanup knowledge.
        this.mqtt.forgetPublications(`${this.base}/inventory`, true)
        this.last.delete(`${this.base}/inventory`)
        return true
    }

    rejectRecovery() {
        if (this.recoveryRejected) { return }
        this.recoveryRejected = true
        this.ready = false
        this.recovery = null
        clearTimeout(this.readTimer)
        this.mqtt.forgetPublications(`${this.base}/inventory`, true)
    }

    beginRecovery() {
        if (this.closed || !this.mqtt.isConnected()) { return }
        this.resetRecoveryEpoch()
        if (this.ready || this.recoveryRejected) { return }
        clearTimeout(this.readTimer)
        this.mqtt.forgetPublications(`${this.base}/_recovery`, true)
        const recovery = {epoch: this.mqtt.connectionEpoch, token: randomUUID(), echo: false, ack: false}
        this.recovery = recovery
        const current = () => !this.closed && this.recovery === recovery &&
            recovery.epoch === this.mqtt.connectionEpoch && this.mqtt.isConnected()
        // A timeout never means an empty broker. Retry only the nonretained probe;
        // all journal/new-readable publication remains blocked until its barrier.
        this.readTimer = setTimeout(() => {
            if (!current()) { return }
            this.diagnose('inventory-recovery-waiting: journal publication paused')
            this.beginRecovery()
        }, 10000)
        this.readTimer.unref?.()
        ;(async () => {
            await this.mqtt.subscribe(`${this.base}/inventory`, {qos: 1})
            if (!current()) { return }
            await this.mqtt.subscribe(`${this.base}/_recovery`, {qos: 1})
            if (!current()) { return }
            await this.mqtt.publish(`${this.base}/_recovery`, recovery.token,
                {qos: 1, retain: false, payloadFormat: 'scalar'})
            if (current()) {
                recovery.ack = true
                this.finishRead()
            }
        })().catch(error => {
            if (current()) { this.diagnose(`inventory-recovery-failed: ${error.message}`) }
        })
    }

    readPrior(message) {
        try {
            if (message.length > 32 * 1024 * 1024) {
                throw new Error('Oversized retained inventory')
            }
            const prior = JSON.parse(message)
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
                this.pointProfiles.set(`${profile.ext}:${profile.address}`, {address: profile.address, ext: profile.ext})
            }
            for (const point of prior.points.filter(point => point.kind === 'unsupported_overlap')) {
                for (const ext of [0x71, 0x72]) { this.pointProfiles.set(`${ext}:${point.address}`, {address: point.address, ext}) }
            }
            const journalAddresses = new Set([...addresses, ...unscoped, ...scoped,
                ...scalarPoints.map(profile => profile.address), ...readablePoints.map(profile => profile.address)])
            for (const address of unscoped) { this.unscopedAddresses.add(address) }
            for (const address of journalAddresses) {
                this.remembered.add(address)
                if (!scoped.has(address)) { this.unscopedAddresses.add(address) }
            }
            for (const profile of readablePoints) {
                const safe = {address: profile.address, group: profile.group, outcome: profile.outcome, token: profile.token,
                    ...(profile.areaFolder ? {areaFolder: profile.areaFolder} : {})}
                this.readablePoints.set(readableKey(safe), safe)
                this.readableDurable.add(readableKey(safe))
            }
            this.invalidateStaleReadable()
            for (const profile of scalarPoints) {
                const safe = { address: profile.address, group: profile.group }
                this.scalarPoints.set(profileKey(safe), safe)
            }
            this.invalidateStaleScalars([...this.known.values()])
            // Incomplete scans and interrupted deletions can leave old JSON
            // values at addresses known only through the journal.
            for (const address of journalAddresses) {
                if (!this.known.has(address)) {
                    const hex = addressHex(address)
                    this.emit(`points/${hex}/state`, {
                        address, addressHex: hex, name: null,
                        nameStatus: 'unknown', kind: null, state: null, rawBit: null,
                        active: null, valid: false, generation: this.inventory?.generation ?? 0,
                    })
                }
            }
            if (this.inventory) {
                this.setInventory(this.inventory, this.authoritative)
            }
            return true
        } catch (error) {
            this.diagnose(`retained-inventory-rejected: ${error.message}`)
            return false
        }
    }

    finishRead() {
        if (this.closed || this.ready || this.recoveryRejected || !this.recovery?.echo || !this.recovery.ack ||
            this.recovery.epoch !== this.mqtt.connectionEpoch || !this.mqtt.isConnected()) { return }
        clearTimeout(this.readTimer)
        this.ready = true
        this.planReadable()
        this.invalidateStaleReadable()
        if (this.inventory) {
            this.setInventory(this.inventory, this.authoritative)
            this.publishReadableSnapshot()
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
        if (this.ready) {
            if (!this.cleaning) { this.emit('inventory', text, 'json-text') }
            this.cleanup()
        }
    }

    absenceProof(address, ext) {
        const discovery = this.discovery
        const occupancy = discovery?.occupancy
        return discovery?.phase !== 'occupancy' && occupancy?.closed &&
            !occupancy.isConflicted(address, ext) &&
            (this.authoritative || occupancy.unoccupied(address, ext))
    }

    jsonAbsenceProof(address) {
        if (this.known.has(address)) { return false }
        const extensions = new Set([0x71, 0x72].filter(ext => this.pointProfiles.has(`${ext}:${address}`)))
        if (this.unscopedAddresses.has(address) || !extensions.size) {
            extensions.add(0x71)
            if (address >= 0x500 && address < 0x780) { extensions.add(0x72) }
        }
        return [...extensions].every(ext => this.absenceProof(address, ext))
    }

    cleanup() {
        if (this.cleaning) {
            this.cleanupRequested = true
            return
        }
        this.cleanupRequested = false
        const inventory = this.inventory
        const points = new Map((inventory?.points ?? []).map(point => [point.address, point]))
        const desired = new Set([...points.values()].map(scalarProfile).filter(Boolean).map(profileKey))
        const stale = (inventory?.scalarPoints ?? []).filter(profile => !desired.has(profileKey(profile)) &&
            this.absenceProof(profile.address, profile.group === 'inputs' ? 0x71 : 0x72))
        const removed = (inventory?.cleanupAddresses ?? []).filter(address => this.jsonAbsenceProof(address))
        const replacements = new Map()
        const areaFolder = this.resolveSecurityFolder(points)
        const retired = (inventory?.readablePoints ?? []).filter(profile => {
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
        const uncommitted = (inventory?.readablePoints ?? []).some(profile => !this.readableDurable.has(readableKey(profile)))
        if (this.closed || !this.ready || !inventory?.valid ||
            !(removed.length || stale.length || retired.length || uncommitted) || !this.mqtt.isConnected()) {
            return
        }
        const revision = this.revision
        const inventoryText = this.inventoryText
        const proof = this.discovery?.occupancy
        const proofVersion = proof?.version
        const needsAbsence = removed.length || stale.length || retired.some(profile => !replacements.has(readableKey(profile)))
        const epoch = this.mqtt.connectionEpoch
        const current = () => !this.closed && this.ready && !this.recoveryRejected && this.revision === revision &&
            this.discovery?.occupancy === proof && proof?.version === proofVersion &&
            (!needsAbsence || proof?.closed && this.discovery?.phase !== 'occupancy') && this.inventory?.valid &&
            epoch === this.mqtt.connectionEpoch && this.mqtt.isConnected() &&
            this.readableSource?.store.generation === inventory.generation && !this.readableSource.store.closed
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
        const readableSet = new Set(readable)
        const retiredKeys = new Set(retired.map(readableKey))
        const removedAddresses = new Set(removed)
        const staleKeys = new Set(stale.map(profileKey))
        let failed = false
        clearTimeout(this.cleanupRetry)
        this.cleanupRetry = null
        this.cleaning = (async () => {
            // Journal first. A rename also ACKs its replacement before clearing
            // old leaves. No cleanup operation can target outside validated paths.
            await this.mqtt.publish(`${this.base}/inventory`, inventoryText, {qos: 1, retain: true}, {retry: false})
            if (!current()) {
                return
            }
            for (const profile of inventory.readablePoints) {
                this.readableDurable.add(readableKey(profile))
            }
            this.publishReadableSnapshot()
            if (!(removed.length || stale.length || retired.length)) {
                return // Creation needs one journal ACK, no redundant final write.
            }
            const uniqueReplacements = new Map([...replacements.values()].map(profile => [readableKey(profile), profile]))
            for (const profile of uniqueReplacements.values()) {
                for (const suffix of readableSuffixes(profile)) {
                    if (!current() || !replacementCurrent(profile, profile)) {
                        return
                    }
                    await this.mqtt.publish(`${this.base}/${suffix}`, this.last.get(`${this.base}/${suffix}`) ?? 'UNKNOWN',
                        {qos: 1, retain: true, payloadFormat: 'scalar'})
                }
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
                if (readableSet.has(suffix)) {
                    // Exact cancellation matters: a leaf name can be a prefix of
                    // another valid name. Never cancel an unrelated publication.
                    this.mqtt.forgetPublications(`${this.base}/${suffix}`, true)
                }
                await this.mqtt.publish(`${this.base}/${suffix}`, Buffer.alloc(0), {qos: 1, retain: true}, {retry: false})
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
                    for (const ext of [0x71, 0x72]) { this.pointProfiles.delete(`${ext}:${address}`) }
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
                }
                this.inventory = final
                this.inventoryText = finalText
                this.last.set(`${this.base}/inventory`, finalText)
            }
        })().catch(error => {
            failed = true
            if (current()) { this.diagnose(`retained-cleanup-failed: ${error.message}`) }
        }).finally(() => {
            this.cleaning = null
            if (failed && this.ready && !this.closed && this.mqtt.isConnected()) {
                const delay = Math.min(30000, 1000 * 2 ** Math.min(this.cleanupAttempt++, 5))
                this.cleanupRetry = setTimeout(() => { this.cleanupRetry = null; this.cleanup() }, delay)
                this.cleanupRetry.unref?.()
            } else if (!failed) { this.cleanupAttempt = 0 }
            const retry = (!failed || !current()) && (this.cleanupRequested || revision !== this.revision || epoch !== this.mqtt.connectionEpoch)
            this.cleanupRequested = false
            if (retry && this.ready && !this.closed && this.mqtt.isConnected()) {
                this.emit('inventory', this.inventoryText, 'json-text')
                this.cleanup()
            }
        })
    }

    invalidate(generation) {
        this.revision++
        clearTimeout(this.cleanupRetry)
        this.cleanupRetry = null
        this.authoritative = false
        this.validAddresses.clear()
        this.readableSource = null
        this.mqtt.forgetPublications?.(`${this.base}/`)
        this.last.clear()
        for (const profile of this.readablePoints.values()) {
            this.invalidateReadable(profile)
        }
        for (const profile of this.scalarPoints.values()) {
            this.invalidateScalar(profile)
        }
        for (const point of this.known.values()) {
            this.emit(`points/${point.addressHex}/state`, { ...point, generation,
                state: null, rawBit: null, active: null, valid: false })
        }
        this.setInventory({ schema: 1, panel: 'complex400', scope: this.base,
            generation, valid: false, points: [] }, false)
        this.emit('status', { generation, live: false, scanComplete: false, stateSync: false })
    }

    close() {
        this.closed = true
        this.revision++
        clearTimeout(this.readTimer)
        clearTimeout(this.cleanupRetry)
        this.removeConnected?.()
        this.removeBeforeReplay?.()
        this.mqtt.removeMessageListener?.(this.receiveInventory)
    }
}
