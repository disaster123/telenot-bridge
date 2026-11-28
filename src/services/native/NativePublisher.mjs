import { addressHex } from './Protocol.mjs'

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
        for (const point of points) {
            this.remembered.add(point.address)
        }
        this.setInventory({ schema: 1, panel: 'complex400', scope: this.base,
            generation: store.generation, valid: live, points }, complete && coverage.authoritative && live)
        let stateSync = live && coverage.inputs > 0 && coverage.outputs > 0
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
            for (const address of addresses) {
                this.remembered.add(address)
            }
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
        const next = { ...inventory, cleanupAddresses }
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
        if (this.closed || !this.ready || this.cleaning || !this.authoritative || !this.inventory?.cleanupAddresses.length || !this.mqtt.isConnected()) {
            return
        }
        const revision = this.revision
        const inventory = this.inventory
        const current = () => !this.closed && this.revision === revision && this.authoritative
        let failed = false
        this.cleaning = (async () => {
            // Persist the journal before clearing any points. If interrupted, the
            // next process learns every unfinished deletion from retained inventory.
            await this.mqtt.publish(`${this.base}/inventory`, JSON.stringify(inventory), {qos: 1, retain: true})
            for (const address of inventory.cleanupAddresses) {
                if (!current()) {
                    return
                }
                await this.mqtt.publish(`${this.base}/points/${addressHex(address)}/state`, Buffer.alloc(0), {qos: 1, retain: true})
            }
            if (!current()) {
                return
            }
            const final = { ...inventory, cleanupAddresses: [] }
            await this.mqtt.publish(`${this.base}/inventory`, JSON.stringify(final), {qos: 1, retain: true})
            if (current()) {
                for (const address of inventory.cleanupAddresses) {
                    this.remembered.delete(address)
                    const topic = `${this.base}/points/${addressHex(address)}/state`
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
