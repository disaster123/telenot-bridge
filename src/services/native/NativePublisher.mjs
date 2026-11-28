import { addressHex } from './Protocol.mjs'
import { scalarProfile, validScalarProfile, profileKey, scalarPrefix, scalarFields, scalarValues } from './ScalarPoints.mjs'

export default class NativePublisher {
    constructor(mqtt, publishTopic, { diagnose = () => {} } = {}) {
        this.mqtt = mqtt
        this.base = `${publishTopic}/native`
        this.diagnose = diagnose
        this.last = new Map()
        this.known = new Map()
        this.closed = false
        this.remembered = new Set()
        this.revision = 0
        this.ready = true
        this.cleaning = null
        this.inventory = null
        this.scalarPoints = new Map()
    }

    emit(suffix, payload, format = 'json') {
        if (this.closed) {
            return
        }
        const topic = `${this.base}/${suffix}`
        const message = format === 'scalar' ? payload : JSON.stringify(payload)
        if (this.last.get(topic) === message) {
            return
        }
        this.last.set(topic, message)
        const options = { qos: 1, retain: true }
        if (format === 'scalar') {
            options.payloadFormat = 'scalar'
        }
        this.mqtt.queuePublish(topic, message, options, () => {},
            (error) => this.diagnose(`mqtt-publication-failed: ${error.message}`))
    }

    snapshot(discovery, store, live) {
        const points = [...discovery.points.values()].sort((a, b) => a.address - b.address)
        this.known = new Map(points.map(p => [p.address, p]))
        const complete = discovery.phase === 'complete'
        const coverage = discovery.occupancy.summary()
        for (const point of points) {
            this.remembered.add(point.address)
            const profile = scalarProfile(point)
            if (profile) {
                this.scalarPoints.set(profileKey(profile), profile)
            }
        }
        this.invalidateStaleScalars(points)
        this.setInventory({ schema: 1, panel: 'complex400', scope: this.base,
            generation: store.generation, valid: live, points }, complete && coverage.authoritative && live)
        let stateSync = live && coverage.inputs > 0 && coverage.outputs > 0
        for (const point of points) {
            const value = point.kind === 'unsupported_overlap'
                ? { state: null, rawBit: null, active: null, valid: false, generation: store.generation }
                : store.get(point.address, point.ext === 0x71 ? 1 : 2)
            stateSync &&= value.valid
            this.emit(`points/${addressHex(point.address)}/state`, { ...point, ...value })
            const scalar = scalarValues(point, value, discovery.points, store)
            if (scalar) {
                for (const [field, text] of Object.entries(scalar.values)) {
                    this.emit(`${scalarPrefix(scalar.profile)}/${field}`, text, 'scalar')
                }
            }
        }
        this.emit('discovery', { generation: store.generation, phase: discovery.phase,
            scanComplete: complete, occupancyAuthoritative: coverage.authoritative,
            attempts: discovery.attempts, points: points.length, coverage })
        this.emit('status', { generation: store.generation, live, scanComplete: complete,
            stateSync: complete && stateSync })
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

    start() {
        this.ready = false
        this.receiveInventory = (topic, message, packet) => {
            if (topic !== `${this.base}/inventory` || !packet?.retain) {
                return
            }
            this.readPrior(message)
            this.finishRead()
        }
        this.mqtt.onMessage(this.receiveInventory)
        this.removeConnected = this.mqtt.onConnected(() => this.cleanup())
        // Reading is asynchronous and never holds the panel wire. A late retained
        // packet is still merged into the journal after this bounded startup wait.
        this.readTimer = setTimeout(() => this.finishRead(), 1000)
        this.readTimer.unref?.()
        this.mqtt.subscribe(`${this.base}/inventory`).catch(error => this.diagnose(`inventory-subscribe: ${error.message}`))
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
            for (const address of addresses) {
                this.remembered.add(address)
            }
            for (const profile of scalarPoints) {
                const safe = { address: profile.address, group: profile.group }
                this.scalarPoints.set(profileKey(safe), safe)
                this.remembered.add(safe.address)
            }
            this.invalidateStaleScalars([...this.known.values()])
            // A process restart has no current cyclic coverage. Do not leave a
            // previous process's valid retained state attached to a partial scan.
            for (const point of prior.points) {
                if (!this.known.has(point.address)) {
                    this.emit(`points/${addressHex(point.address)}/state`, {
                        address: point.address, addressHex: addressHex(point.address), name: null,
                        nameStatus: 'unknown', kind: null, state: null, rawBit: null,
                        active: null, valid: false, generation: this.inventory?.generation ?? 0,
                    })
                }
            }
            if (this.inventory) {
                this.setInventory(this.inventory, this.authoritative)
            }
        } catch (error) {
            this.diagnose(`retained-inventory-rejected: ${error.message}`)
        }
    }

    finishRead() {
        clearTimeout(this.readTimer)
        this.ready = true
        if (this.inventory) {
            this.setInventory(this.inventory, this.authoritative)
        }
    }

    setInventory(inventory, authoritative) {
        const current = new Set(inventory.points.map(p => p.address))
        const cleanupAddresses = [...this.remembered].filter(a => !current.has(a)).sort((a, b) => a - b)
        const scalarPoints = [...this.scalarPoints.values()].sort((a, b) =>
            a.address - b.address || a.group.localeCompare(b.group))
        const next = { ...inventory, cleanupAddresses, scalarPoints }
        if (JSON.stringify(next) !== JSON.stringify(this.inventory) || authoritative !== this.authoritative) {
            this.revision++
        }
        this.inventory = next
        this.authoritative = authoritative
        if (this.ready) {
            this.emit('inventory', next)
            this.cleanup()
        }
    }

    cleanup() {
        const inventory = this.inventory
        const desired = new Set((inventory?.points ?? []).map(scalarProfile).filter(Boolean).map(profileKey))
        const stale = (inventory?.scalarPoints ?? []).filter(profile => !desired.has(profileKey(profile)))
        if (this.closed || !this.ready || this.cleaning || !this.authoritative ||
            !inventory || !(inventory.cleanupAddresses.length || stale.length) || !this.mqtt.isConnected()) {
            return
        }
        const revision = this.revision
        const current = () => !this.closed && this.revision === revision && this.authoritative
        const suffixes = inventory.cleanupAddresses.map(address => `points/${addressHex(address)}/state`)
        for (const profile of stale) {
            suffixes.push(...scalarFields(profile).map(field => `${scalarPrefix(profile)}/${field}`))
        }
        let failed = false
        this.cleaning = (async () => {
            // The same retained journal protects JSON and scalar deletion. Keep
            // address/group entries until every tombstone and final inventory ACK.
            await this.mqtt.publish(`${this.base}/inventory`, JSON.stringify(inventory), {qos: 1, retain: true})
            for (const suffix of suffixes) {
                if (!current()) {
                    return
                }
                await this.mqtt.publish(`${this.base}/${suffix}`, Buffer.alloc(0), {qos: 1, retain: true})
            }
            if (!current()) {
                return
            }
            const final = { ...inventory, cleanupAddresses: [],
                scalarPoints: inventory.scalarPoints.filter(profile => desired.has(profileKey(profile))) }
            await this.mqtt.publish(`${this.base}/inventory`, JSON.stringify(final), {qos: 1, retain: true})
            if (current()) {
                for (const address of inventory.cleanupAddresses) {
                    this.remembered.delete(address)
                }
                for (const profile of stale) {
                    this.scalarPoints.delete(profileKey(profile))
                }
                for (const suffix of suffixes) {
                    const topic = `${this.base}/${suffix}`
                    this.mqtt.forgetPublications(topic)
                    this.last.delete(topic)
                }
                this.inventory = final
                this.last.set(`${this.base}/inventory`, JSON.stringify(final))
            }
        })().catch(error => {
            failed = true
            this.diagnose(`retained-cleanup-failed: ${error.message}`)
        }).finally(() => {
            this.cleaning = null
            if (!failed && revision !== this.revision) {
                this.cleanup()
            }
        })
    }

    invalidate(generation) {
        this.revision++
        this.authoritative = false
        this.mqtt.forgetPublications?.(`${this.base}/`)
        this.last.clear()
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
        this.removeConnected?.()
        this.mqtt.removeMessageListener?.(this.receiveInventory)
    }
}
