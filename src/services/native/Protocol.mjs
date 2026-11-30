import { isValidFrame } from '../socket/FrameDecoder.mjs'

export const ACK = Buffer.from('6802026800020216', 'hex')

export function encodeFrame(payload) {
    if (payload.length < 2 || payload.length > 255) {
        throw new RangeError('Invalid FT1.2 payload size')
    }
    return Buffer.from([0x68, payload.length, payload.length, 0x68, ...payload,
        payload.reduce((sum, byte) => sum + byte, 0) & 255, 0x16])
}

// This encoder deliberately exposes only the two read-only discovery operations.
export function encodeQuery(address = null) {
    if (address !== null && (!Number.isInteger(address) || address < 0 || address > 65535)) {
        throw new RangeError('Invalid query address')
    }
    return encodeFrame([0x73, 2, 5, 0x10, 0, (address ?? 0) >> 8,
        (address ?? 0) & 255, address === null ? 0x71 : 0x73, address === null ? 0x24 : 0x0c])
}

export function decodeText(bytes) {
    const special = new Map([[0xe1, 'ä'], [0xef, 'ö'], [0xf5, 'ü'], [0xe2, 'ß']])
    return [...bytes].map((b) => special.get(b) ?? (b >= 32 && b <= 126 ? String.fromCharCode(b) : '?'))
        .join('').trim()
}

export function parseFrame(frame) {
    if (!isValidFrame(frame)) {
        throw new Error('Invalid FT1.2 frame')
    }
    const control = frame[4]
    const fn = control & 15
    const kind = frame[5] !== 2 || ![0x40, 0x60, 0, 0x20, 1, 0x21, 0x53, 0x73].includes(control) ? 'unknown' : fn === 0 ? (control & 0x40 ? 'poll' : 'ack')
        : fn === 3 ? 'data' : fn === 1 ? 'nak' : 'unknown'
    const records = []
    const end = frame.length - 2
    for (let pos = 6; pos < end;) {
        if (pos + 2 > end || pos + 2 + frame[pos] > end) {
            throw new Error('Truncated GMS record')
        }
        const type = frame[pos + 1]
        const raw = Buffer.from(frame.subarray(pos + 2, pos + 2 + frame[pos]))
        const r = { type, raw, kind: 'unknown' }
        if ([2, 0x0c, 0x10, 0x24].includes(type)) {
            const minimum = type === 0x0c ? 6 : type === 0x24 ? 5 : 5
            if (raw.length < minimum) {
                throw new Error('Short typed GMS record')
            }
            Object.assign(r, { device: raw[0], address: (raw[1] << 8) | raw[2], ext: raw[3] })
            if (type === 2) {
                Object.assign(r, { kind: 'message', code: raw[4], restart: (raw[4] & 127) === 0x53 })
            } else if (type === 0x24) {
                Object.assign(r, { kind: 'block', bits: raw.subarray(4), occupancy: [0x71, 0x72].includes(r.ext) })
                if (r.address + r.bits.length * 8 > 65536) {
                    throw new Error('Block exceeds address space')
                }
            } else if (type === 0x0c) {
                Object.assign(r, { kind: 'area', areas: raw[4], mb: raw[5] })
            } else {
                Object.assign(r, { kind: 'query', queryType: raw[4] })
            }
        } else if (type === 0x11) {
            if (raw.length !== 2) {
                throw new Error('Invalid error record')
            }
            Object.assign(r, { kind: 'error', device: raw[0], code: raw[1] })
        } else if (type === 0x54) {
            Object.assign(r, { kind: 'text', text: decodeText(raw) })
        } else if (type === 0x50) {
            if (raw.length !== 7) {
                throw new Error('Invalid time record')
            }
            r.kind = 'time'
        } else if (type === 0x56) {
            r.kind = 'ident'
        }
        records.push(r)
        pos += raw.length + 2
    }
    // A genuine SEND_NORM has no records. Other F=0 frames are not send slots.
    return { control, address: frame[5], kind, poll: kind === 'poll' && records.length === 0, records }
}

export function securityAreaAlarm({control, address, records}) {
    // SmartHome/J ALARM dispatch plus the record layout of the reference capture.
    if (control !== 0x73 || address !== 2 || records.length !== 4) { return null }
    const [message, time, contact, ident] = records
    if (message.kind !== 'message' || message.raw.length !== 5 || message.ext !== 1 ||
        ![0x22, 0xa2].includes(message.code) || time.kind !== 'time' ||
        contact.kind !== 'text' || contact.raw.length !== 16 || ident.kind !== 'ident' ||
        ident.raw.length !== 6) { return null }

    const [year, , month, day, hour, minute, second] = time.raw
    // SBStateMessage assumes the 2000s, ignores the second date byte and reads
    // the components as binary. UTC here is only for calendar validation.
    const date = new Date(Date.UTC(2000 + year, month - 1, day, hour, minute, second))
    if (year > 99 || date.getUTCFullYear() !== 2000 + year || date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day || hour > 23 || minute > 59 || second > 59) { return null }
    return {
        area: addressHex(message.device),
        contact_address: addressHex(message.address),
        // An all-space contact stays nonempty so MQTT does not delete it.
        alarm_contact: contact.text || ' '.repeat(contact.raw.length),
        alarm_set_clear: message.code === 0x22 ? 'ON' : 'OFF',
        alarm_datetime: date.toISOString().slice(0, 19),
    }
}

export function eachBit(block, visit) {
    for (let i = 0; i < block.bits.length * 8; i++) {
        visit(block.address + i, (block.bits[i >> 3] >> (i & 7)) & 1)
    }
}

export function addressHex(address) {
    return address.toString(16).toUpperCase().padStart(4, '0')
}

export function pointKind(address, ext) {
    if (ext === 0x71) {
        return 'input'
    }
    if (address >= 0x0570 && address <= 0x05ef) {
        return 'detection_area_status'
    }
    if (address >= 0x05f0 && address <= 0x066f) {
        return 'detection_area_bypass'
    }
    return address >= 0x0530 && address <= 0x066f ? 'system_status' : 'output'
}

// Only supported panel communication renews link availability. Auxiliary text/
// time/ident records alone have no verified namespace. A supported record in a
// well-formed mixed data frame suffices; malformed frames are rejected atomically.
export function isSemanticPacket(packet) {
    if (packet.address !== 2) { return false }
    if (packet.poll && [0x40, 0x60].includes(packet.control)) { return true }
    if (['ack', 'nak'].includes(packet.kind) && !packet.records.length &&
        [0, 0x20, 1, 0x21].includes(packet.control)) { return true }
    if (packet.kind !== 'data' || ![0x53, 0x73].includes(packet.control)) { return false }
    return packet.records.some(record => {
        if (record.kind === 'block') {
            if (![1, 2, 0x71, 0x72].includes(record.ext) ||
                !(record.device === 0 || record.ext === 1 && record.device === 0x10)) { return false }
            return [1, 0x71].includes(record.ext) ||
                record.address >= 0x500 && record.address + record.bits.length * 8 <= 0x780
        }
        if (record.kind === 'area') { return [0, 1].includes(record.device) && record.ext === 0x73 }
        if (record.kind === 'error') { return record.device === 0 }
        if (record.kind === 'message') { return record.device === 0 && [1, 2].includes(record.ext) }
        if (record.kind === 'query') {
            return record.device === 0 &&
                (record.ext === 0x71 && record.queryType === 0x24 || record.ext === 0x73 && record.queryType === 0x0c)
        }
        return false
    })
}
