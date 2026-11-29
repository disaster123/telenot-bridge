import { eachBit } from './Protocol.mjs'

export default class AddressStateStore {
    constructor({ changed = () => {}, diagnose = () => {}, now = Date.now, freshnessMs = 60000, observedBlock = () => {} } = {}) {
        this.changed = changed
        this.diagnose = diagnose
        this.now = now
        this.freshnessMs = freshnessMs
        this.observedBlock = observedBlock
        this.generation = 0
        this.values = new Map()
        this.sequence = 0
        this.lastBlocks = new Map()
        this.timer = null
        this.closed = false
    }

    reset() {
        this.generation++
        this.values.clear()
        this.sequence++
        this.lastBlocks.clear()
        clearTimeout(this.timer)
        this.timer = null
        this.changed()
    }

    receipt() {
        return {sequence: ++this.sequence, at: this.now()}
    }

    ingest(packet, receipt = null) {
        if (packet.kind !== 'data' || this.closed) {
            return
        }
        let nextExpiry = Infinity
        for (const block of packet.records) {
            if (block.kind !== 'block' || ![1, 2].includes(block.ext)) {
                continue
            }
            // Public input capture uses 0x10; output capture uses 0x00. These
            // are explicit complex mappings, never a general device-byte mask.
            if (!(block.device === 0 || block.ext === 1 && block.device === 0x10)) {
                this.diagnose('unsupported-status-device')
                continue
            }
            const observedAt = receipt?.at ?? this.now()
            const sequence = receipt?.sequence ?? ++this.sequence
            this.sequence = Math.max(this.sequence, sequence)
            let covered = 0
            eachBit(block, (address, rawBit) => {
                if (block.ext === 2 && (address < 0x500 || address >= 0x780)) {
                    return
                }
                covered++
                const key = `${block.ext}:${address}`
                const previous = this.values.get(key)
                const valid = this.now() - observedAt < this.freshnessMs
                this.values.set(key, {rawBit, observedAt, sequence, valid, generation: this.generation})
                if (valid) { nextExpiry = Math.min(nextExpiry, observedAt + this.freshnessMs) }
                if (!previous || previous.valid !== valid || previous.rawBit !== rawBit ||
                    valid && this.now() - previous.observedAt >= this.freshnessMs) {
                    this.changed(address)
                }
            })
            if (covered) {
                this.lastBlocks.set(block.ext, {observedAt, sequence})
                this.observedBlock({ext: block.ext, at: observedAt})
            }
        }
        this.scheduleExpiry(nextExpiry)
    }

    observation(address, ext) {
        const value = this.values.get(`${ext}:${address}`)
        return value?.generation === this.generation ? value : null
    }

    get(address, ext) {
        const value = this.values.get(`${ext}:${address}`)
        const valid = !!value && value.generation === this.generation && this.now() - value.observedAt < this.freshnessMs
        return { state: valid ? value.rawBit ? 'OFF' : 'ON' : null,
            rawBit: valid ? value.rawBit : null, active: valid ? !value.rawBit : null,
            valid, generation: this.generation }
    }

    alarmState() {
        const bits = [0, 1, 2, 3].map(i => this.get(0x530 + i, 2))
        if (!bits.every(b => b.valid)) {
            return null
        }
        if (bits[3].active) {
            return 'triggered'
        }
        if (bits.slice(0, 3).filter(b => b.active).length !== 1) {
            return null
        }
        return bits[2].active ? 'armed_away' : bits[1].active ? 'armed_home' : 'disarmed'
    }

    scheduleExpiry(candidate = null) {
        if (this.timer && candidate !== null && candidate >= this.expiryAt) { return }
        clearTimeout(this.timer)
        this.timer = null
        let deadline = candidate ?? Infinity
        if (candidate === null) {
            for (const value of this.values.values()) {
                if (value.valid) { deadline = Math.min(deadline, value.observedAt + this.freshnessMs) }
            }
        }
        if (deadline !== Infinity && !this.closed) {
            this.expiryAt = deadline
            this.timer = setTimeout(() => {
                this.timer = null
                for (const [key, value] of this.values) {
                    if (value.valid && this.now() >= value.observedAt + this.freshnessMs) {
                        value.valid = false
                        this.changed(Number(key.split(':')[1]))
                    }
                }
                this.scheduleExpiry()
            }, Math.max(1, deadline - this.now()))
            this.timer.unref?.()
        }
    }

    close() {
        this.closed = true
        this.reset()
    }
}
