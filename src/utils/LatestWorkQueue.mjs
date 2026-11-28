/** Serialize asynchronous work, keeping at most one pending task per key.
 * Suitable for retained current state: intermediate pending values coalesce.
 */
export default class LatestWorkQueue {
    constructor(onError) {
        this.pending = new Map()
        this.running = null
        this.onError = onError
        this.stopped = false
    }

    add(key, task) {
        if (this.stopped) {
            return Promise.resolve()
        }
        this.pending.set(key, task)
        if (!this.running) {
            this.running = this.drain().finally(() => {
                this.running = null
                if (this.pending.size && !this.stopped) {
                    const [nextKey, nextTask] = this.pending.entries().next().value
                    this.add(nextKey, nextTask)
                }
            })
        }
        return this.running
    }

    async drain() {
        while (this.pending.size && !this.stopped) {
            const [key, task] = this.pending.entries().next().value
            this.pending.delete(key)
            try {
                await task()
            } catch (error) {
                this.onError(error)
            }
        }
    }

    stop() {
        this.stopped = true
        this.pending.clear()
    }
}
