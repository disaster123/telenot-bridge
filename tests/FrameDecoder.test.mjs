import { describe, it, expect } from '@jest/globals'
import FrameDecoder, { isValidFrame } from '../src/services/socket/FrameDecoder.mjs'

describe('F03 frame boundaries', () => {
    const ack = Buffer.from('6802026800020216', 'hex')
    it('validates the existing ACK and rejects each structural corruption', () => {
        expect(isValidFrame(ack)).toBe(true)
        for (const index of [0, 1, 2, 3, 4, 6, 7]) {
            const bad = Buffer.from(ack)
            bad[index] ^= 1
            expect(isValidFrame(bad)).toBe(false)
        }
    })
    it('resynchronizes with bounded memory through noise and bogus lengths', () => {
        const decoder = new FrameDecoder()
        const received = []
        for (let i = 0; i < 1000; i++) {
            decoder.push(Buffer.from('68ffff6800', 'hex'), (frame) => received.push(frame))
            expect(decoder.buffer.length).toBeLessThanOrEqual(261)
        }
        decoder.push(ack, (frame) => received.push(frame))
        expect(received).toEqual([ack])
        decoder.reset()
        for (const byte of Buffer.concat([ack, ack]))
            decoder.push([byte], (frame) => received.push(frame))
        expect(received).toHaveLength(3)
    })
})
