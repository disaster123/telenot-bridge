/** Variable frames used by the existing ACK and command generator:
 * 68 L L 68 [L payload bytes] [payload sum modulo 256] 16.
 * At most 255 payload bytes plus six framing bytes are retained.
 */
export function isValidFrame(frame) {
    if (frame.length < 8 || frame[0] !== 0x68 || frame[3] !== 0x68) {
        return false
    }
    const length = frame[1]
    if (length < 2 || length !== frame[2] || frame.length !== length + 6) {
        return false
    }
    if (frame[frame.length - 1] !== 0x16) {
        return false
    }
    let sum = 0
    for (let i = 4; i < frame.length - 2; i++) {
        sum += frame[i]
    }
    return (sum & 0xff) === frame[frame.length - 2]
}

export default class FrameDecoder {
    constructor() {
        this.buffer = Buffer.alloc(0)
    }

    reset() {
        this.buffer = Buffer.alloc(0)
    }

    push(chunk, onFrame) {
        for (const byte of chunk) {
            this.buffer = Buffer.concat([this.buffer, Buffer.from([byte])])
            while (this.buffer.length) {
                if (this.buffer[0] !== 0x68) {
                    this.buffer = this.buffer.subarray(1)
                    continue
                }
                if (this.buffer.length < 4) {
                    break
                }
                const length = this.buffer[1]
                if (length < 2 || length !== this.buffer[2] || this.buffer[3] !== 0x68) {
                    this.buffer = this.buffer.subarray(1)
                    continue
                }
                if (this.buffer.length < length + 6) {
                    // A damaged length must not hide a subsequent complete valid frame.
                    let next = -1
                    for (let i = 4; i + 8 <= this.buffer.length; i++) {
                        const size = this.buffer[i + 1] + 6
                        if (isValidFrame(this.buffer.subarray(i, i + size))) {
                            next = i
                            break
                        }
                    }
                    if (next < 0) {
                        break
                    }
                    this.buffer = this.buffer.subarray(next)
                    continue
                }
                const frame = this.buffer.subarray(0, length + 6)
                if (isValidFrame(frame)) {
                    this.buffer = this.buffer.subarray(frame.length)
                    onFrame(frame)
                } else {
                    this.buffer = this.buffer.subarray(1)
                }
            }
        }
    }
}
