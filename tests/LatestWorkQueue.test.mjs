import { jest, it, expect } from '@jest/globals'
import LatestWorkQueue from '../src/utils/LatestWorkQueue.mjs'

it('F09 serializes work, bounds pending states per key, and handles rejection', async () => {
    const seen = []
    const error = jest.fn()
    const queue = new LatestWorkQueue(error)
    let release
    const running = queue.add(
        'sensor',
        () =>
            new Promise((resolve) => {
                release = resolve
            }),
    )
    for (let i = 0; i < 10000; i++) queue.add('sensor', async () => seen.push(i))
    queue.add('bad', async () => {
        throw new Error('failed')
    })
    queue.add('other', async () => seen.push('other'))
    expect(queue.pending.size).toBe(3)
    release()
    await running
    expect(seen).toEqual([9999, 'other'])
    expect(error).toHaveBeenCalledTimes(1)
})
