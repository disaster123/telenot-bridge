import { readFileSync } from 'node:fs'
import { describe, it, expect } from '@jest/globals'
import FrameDecoder, { isValidFrame } from '../src/services/socket/FrameDecoder.mjs'
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/gms.json', import.meta.url)))
describe('published reference telegrams', () => {
    for (const [name, hex] of Object.entries(fixtures)) {
        it(`validates ${name} byte exactly and across every split`, () => {
            const frame = Buffer.from(hex, 'hex')
            expect(isValidFrame(frame)).toBe(true)
            for (let split = 0; split <= frame.length; split++) {
                const decoder = new FrameDecoder()
                const frames = []
                decoder.push(frame.subarray(0, split), (f) => frames.push(f))
                decoder.push(frame.subarray(split), (f) => frames.push(f))
                expect(frames).toEqual([frame])
            }
        })
    }
})
