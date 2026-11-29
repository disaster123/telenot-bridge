// Discovery scheduling only. This gate never changes observations, freshness,
// MQTT state, control priority, or the occupancy/deletion authority decision.
export default class NameTrafficGate {
    constructor(store, { report = () => {} } = {}) {
        this.store = store
        this.report = report
        this.ageBudgetMs = Math.min(store.freshnessMs / 3, 20000)
        this.reset()
    }

    reset() {
        this.batch = 0
        this.bursts = 0
        this.refreshes = 0
        this.checkpoint = this.store.sequence
        this.waiting = false
        this.reason = null
        this.waitStarted = null
        this.pauseReported = false
        this.lastWaitingReport = -Infinity
    }

    requireRefresh(now, reason) {
        this.checkpoint = this.store.sequence
        if (!this.waiting) {
            this.waitStarted = now
        }
        this.waiting = true
        this.reason = reason
        this.pauseReported = false
    }

    sent(kind, now) {
        if (kind === 'occupancy') {
            this.requireRefresh(now, 'bootstrap')
            return
        }
        if (!this.batch) {
            this.bursts++
        }
        this.batch++
        this.checkpoint = this.store.sequence
        if (this.batch >= 3) {
            this.requireRefresh(now, 'batch-limit')
        }
    }

    coverage(discovery, now) {
        const result = {ready: true, full: true, oldestMs: 0, missing: 0}
        for (const [label, ext, statusExt, size] of [['inputs', 0x71, 1, 65536], ['outputs', 0x72, 2, 640]]) {
            const points = [...discovery.points.values()].filter(p => p.ext === ext && !p.occupancyConflict && p.kind !== 'unsupported_overlap')
            const covered = discovery.occupancy.coverage.get(ext)
            // Only the existing conservative complete namespace bounds prove
            // emptiness. A partial response with no points is not absence proof.
            const empty = !points.length && !discovery.occupancy.conflicted && covered.size === size &&
                [...covered.values()].every(bit => bit === 1)
            let observations = points.map(p => p.kind === 'unsupported_overlap' ? null : this.store.observation(p.address, statusExt))
            if (!points.length && !empty) {
                // Unknown empty namespace must still have an observed regular
                // stream; do not silently exempt it on partial occupancy evidence.
                observations = [this.store.lastBlocks.get(statusExt) ?? null]
            }
            let fresh = 0
            let after = 0
            for (const value of observations) {
                const age = value ? now - value.observedAt : null
                if (age === null) {
                    result.missing++
                } else {
                    result.oldestMs = Math.max(result.oldestMs, age)
                }
                if (age !== null && age >= 0 && age < this.ageBudgetMs) {
                    fresh++
                    if (value.sequence > this.checkpoint) {
                        after++
                    }
                }
            }
            result[label] = {required: observations.length, fresh, after, empty}
            result.ready &&= fresh === observations.length
            result.full &&= after === observations.length
        }
        result.full &&= result.ready
        return result
    }

    emit(event, now, coverage) {
        this.report({event, reason: this.reason, batch: this.batch, bursts: this.bursts,
            refreshes: this.refreshes, waitMs: this.waitStarted === null ? 0 : now - this.waitStarted,
            ageBudgetMs: this.ageBudgetMs, ...coverage})
    }

    observe(discovery, now = Date.now()) {
        if (discovery.phase === 'occupancy' && !discovery.recoveryRound) {
            return
        }
        if (discovery.phase === 'complete' && !this.batch) {
            this.waiting = false
            this.reason = null
            return
        }
        let coverage = this.coverage(discovery, now)
        if (!this.waiting && !coverage.ready && (discovery.phase === 'names' || discovery.recoveryRound && discovery.phase === 'occupancy')) {
            // If no query is in this batch, require a new complete refresh, not
            // merely a heartbeat or a single repaired stale address.
            if (!this.batch) {
                this.checkpoint = this.store.sequence
            }
            this.waiting = true
            this.reason = coverage.missing ? 'missing-coverage' : 'age-budget'
            this.waitStarted = now
            this.pauseReported = false
            coverage = this.coverage(discovery, now)
        }
        if (coverage.full && (this.waiting || this.batch)) {
            this.refreshes++
            this.emit(this.waiting ? 'resumed' : 'refreshed', now, coverage)
            this.batch = 0
            this.waiting = false
            this.reason = null
            this.waitStarted = null
            this.pauseReported = false
            this.checkpoint = this.store.sequence
            return
        }
        if (this.waiting) {
            if (!this.pauseReported) {
                this.emit('paused', now, coverage)
                this.pauseReported = true
            }
            // Event-driven diagnostics only: no timer retries and no degraded
            // query burst when the real regular stream remains absent.
            if (now - this.waitStarted >= Math.max(60000, this.store.freshnessMs) && now - this.lastWaitingReport >= 30000) {
                this.emit('waiting', now, coverage)
                this.lastWaitingReport = now
            }
        }
    }

    allow(discovery, now) {
        this.observe(discovery, now)
        if (discovery.phase !== 'names' && !(discovery.recoveryRound && discovery.phase === 'occupancy')) {
            return true // Initial occupancy bootstrap stays bounded by existing limits.
        }
        if (discovery.pending || now < discovery.notBefore) {
            return false
        }
        return !this.waiting && this.batch < 3
    }
}
