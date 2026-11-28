import { jest, describe, it, expect, afterEach } from '@jest/globals'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import net from 'node:net'
import config from '../src/config/config.mjs'
import { encodeFrame, encodeQuery, ACK } from '../src/services/native/Protocol.mjs'
const fixtures = JSON.parse(readFileSync(new URL('./fixtures/gms.json', import.meta.url)))
let serial
jest.unstable_mockModule('serialport', () => ({SerialPort: jest.fn(() => serial)}))
const { default: Telenot } = await import('../src/services/telenot/TelenotService.mjs')
const oldNative = config.NativeDiscovery
const oldTelenot = config.Telenot
const oldPath = config.Connection.serialConfig.path
let p
function wire() {
    const w = new EventEmitter()
    w.isOpen = true
    w.destroyed = false
    w.connect = jest.fn((port, host, cb) => {w.connected = cb})
    w.setTimeout = jest.fn()
    w.write = jest.fn((bytes, cb) => cb())
    w.drain = jest.fn(cb => cb())
    w.close = jest.fn(cb => {w.isOpen = false; w.emit('close'); cb?.()})
    w.destroy = jest.fn(() => {w.destroyed = true; w.emit('close')})
    w.pause = jest.fn()
    w.resume = jest.fn()
    return w
}
afterEach(async () => {
    await p?.close()
    p = null
    config.NativeDiscovery = oldNative
    config.Telenot = oldTelenot
    config.Connection.serialConfig.path = oldPath
    jest.restoreAllMocks()
    jest.clearAllTimers()
})
function block(address, ext, bytes, device = 0) {
    return encodeFrame([0x73, 2, bytes.length + 4, 0x24, device, address >> 8, address & 255, ext, ...bytes])
}
describe.each(['TCP', 'serial'])('native discovery over %s', transport => {
    async function setup() {
        config.NativeDiscovery = true
        delete config.Telenot
        config.Connection.serialConfig.path = transport === 'serial' ? '/dev/test-native' : ''
        serial = wire()
        const tcp = wire()
        jest.spyOn(net, 'Socket').mockImplementation(() => tcp)
        const logger = Object.fromEntries(['info', 'warn', 'error', 'debug', 'verbose'].map(k => [k, jest.fn()]))
        const mqtt = {onMessage: jest.fn(), onConnected: jest.fn(() => () => {}), removeMessageListener: jest.fn(),
            subscribe: jest.fn().mockResolvedValue(), removeAllListeners: jest.fn(), queuePublish: jest.fn(),
            publish: jest.fn().mockResolvedValue(), forgetPublications: jest.fn(), isConnected: () => true}
        p = new Telenot(logger, mqtt)
        await p.init()
        const w = transport === 'serial' ? serial : tcp
        if (transport === 'serial') w.emit('open')
        else w.connected()
        const deliver = async bytes => {
            w.emit('data', bytes)
            await p.socketHandler.processing
        }
        return {w, mqtt, deliver}
    }
    it('handles fragmented/coalesced frames, full multi-block occupancy, names, and quiet completion', async () => {
        const {w, mqtt, deliver} = await setup()
        const poll = Buffer.from(fixtures.poll, 'hex')
        await deliver(Buffer.concat([Buffer.from([0x16, 0x68, 0xff]), block(0, 1, [0x7f], 0x10)]))
        await deliver(poll.subarray(0, 3))
        await deliver(poll.subarray(3))
        expect(w.write).toHaveBeenLastCalledWith(encodeQuery(), expect.any(Function))
        // Complete 16-bit input coverage requires multiple maximum-size-safe frames.
        for (let address = 0; address < 65536; address += 1024) {
            const bits = Buffer.alloc(128, 255)
            if (!address) bits[0] = 0x7f
            await deliver(block(address, 0x71, bits))
        }
        await deliver(block(0x500, 0x72, Buffer.alloc(80, 255)))
        expect(p.native.discovery.occupancy.authoritative).toBe(true)
        const headers = p.logger.debug.mock.calls.filter(([line]) => line.startsWith('Native coverage block:'))
        expect(headers).toHaveLength(65)
        expect(headers.every(([line]) => line.includes(`generation=${p.native.store.generation} `))).toBe(true)
        await jest.advanceTimersByTimeAsync(4000)
        await deliver(poll)
        await jest.advanceTimersByTimeAsync(250)
        await deliver(poll)
        expect(w.write).toHaveBeenLastCalledWith(encodeQuery(7), expect.any(Function))
        // Current state can change while naming is still pending.
        await deliver(block(0, 1, [255], 0x10))
        // An unsolicited alarm must not steal the pending name.
        await deliver(Buffer.from(fixtures.ALARM, 'hex'))
        expect(p.native.discovery.points.get(7).name).toBeNull()
        await deliver(Buffer.from(fixtures.textResponse, 'hex'))
        await jest.advanceTimersByTimeAsync(250)
        await deliver(poll)
        expect(p.native.discovery.phase).toBe('complete')
        await jest.advanceTimersByTimeAsync(1)
        const summaries = () => p.logger.info.mock.calls.filter(([line]) => line.startsWith('Native scan:'))
        expect(summaries().at(-1)[0]).toContain('phase=complete')
        expect(summaries().at(-1)[0]).toContain('points=1 known=1 blank=0 timeout=0 valid=1')
        expect(summaries().every(([line]) => !line.includes('MA-MG08'))).toBe(true)
        const summaryCount = summaries().length
        const point = mqtt.queuePublish.mock.calls.filter(([t]) => t.endsWith('/points/0007/state')).at(-1)
        expect(JSON.parse(point[1])).toMatchObject({name: 'MA-MG08', state: 'OFF', valid: true})
        const requests = w.write.mock.calls.filter(([b]) => b.length === 15).length
        await deliver(Buffer.concat([poll, block(0, 1, [255]), poll]))
        expect(w.write.mock.calls.filter(([b]) => b.length === 15)).toHaveLength(requests)
        expect(w.write).toHaveBeenLastCalledWith(ACK, expect.any(Function))
        await jest.advanceTimersByTimeAsync(1)
        expect(summaries()).toHaveLength(summaryCount)
        await p.close()
        const count = w.write.mock.calls.length
        w.emit('data', poll)
        await jest.advanceTimersByTimeAsync(60001)
        expect(w.write).toHaveBeenCalledTimes(count)
    })
    it('does not ACK invalid checksums or let unknown records open send slots', async () => {
        const {w, deliver} = await setup()
        const bad = Buffer.from(fixtures.poll, 'hex')
        bad[6] ^= 1
        await deliver(bad)
        expect(w.write).not.toHaveBeenCalled()
        await deliver(encodeFrame([0x73, 2, 1, 0x99, 0x16]))
        expect(w.write).toHaveBeenLastCalledWith(ACK, expect.any(Function))
        expect(p.native.discovery.attempts).toBe(0)
        await deliver(encodeFrame([0x40, 2, 0, 0x99]))
        expect(p.native.discovery.attempts).toBe(0)
        await deliver(ACK)
        expect(w.write).toHaveBeenCalledTimes(2)
    })
})
