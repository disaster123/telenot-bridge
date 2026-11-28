// Complete historical prefix fixtures for transport tests. Classification still
// uses the original prefixes; padding is synthetic, not a panel capture.
export function completeFrame(prefix) {
    const source = Buffer.from(prefix, 'hex')
    const length = Math.max(2, source[1])
    const frame = Buffer.alloc(length + 6)
    frame.set([0x68, length, length, 0x68])
    source.subarray(4, Math.min(source.length, length + 4)).copy(frame, 4)
    frame[frame.length - 2] =
        frame.subarray(4, length + 4).reduce((sum, byte) => sum + byte, 0) & 255
    frame[frame.length - 1] = 0x16
    return frame
}
