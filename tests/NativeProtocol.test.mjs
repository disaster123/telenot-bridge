import { readFileSync } from 'node:fs'
import { describe, it, expect } from '@jest/globals'
import { parseFrame, encodeQuery, encodeFrame, decodeText } from '../src/services/native/Protocol.mjs'
const f = JSON.parse(readFileSync(new URL('./fixtures/gms.json', import.meta.url)))
describe('native protocol', () => {
    it('encodes only reference read-only requests', () => {
        expect(encodeQuery().toString('hex')).toBe(f.occupancyQuery)
        expect(encodeQuery(7).toString('hex')).toBe(f.textQuery)
        expect(encodeQuery(0x530).toString('hex')).toBe('6809096873020510000530730c3e16')
        expect(() => encodeQuery(-1)).toThrow()
    })
    it('decodes real records without checksum or terminator', () => {
        expect(parseFrame(Buffer.from(f.ALARM, 'hex')).records.map(r => r.kind)).toEqual(['message', 'time', 'text', 'ident'])
        const r = parseFrame(Buffer.from(f.textResponse, 'hex')).records
        expect(r[0]).toMatchObject({address: 7, device: 1, ext: 0x73, mb: 8})
        expect(r[1].text).toBe('MA-MG08')
        expect(parseFrame(Buffer.from(f.NEUSTART, 'hex')).records[0].restart).toBe(true)
        expect(parseFrame(Buffer.from(f.STATUS_INPUTS, 'hex')).records[0].bits).toHaveLength(30)
    })
    it('rejects truncated records but retains unknown length-delimited records', () => {
        expect(() => parseFrame(encodeFrame([0x73, 2, 5, 2, 0]))).toThrow('Truncated')
        expect(() => parseFrame(encodeFrame([0x73, 2, 1, 0x24, 0]))).toThrow('Short')
        expect(parseFrame(encodeFrame([0x73, 2, 1, 0x99, 0x16])).records[0].raw).toEqual(Buffer.from([0x16]))
    })
    it('maps the panel character ROM and padding', () => {
        expect(decodeText([32, 0xe1, 0xef, 0xf5, 0xe2, 1, 32])).toBe('äöüß?')
    })
})
