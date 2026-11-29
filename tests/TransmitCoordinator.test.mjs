import { jest, describe, it, expect } from '@jest/globals'
import Coordinator from '../src/services/native/TransmitCoordinator.mjs'
import { ACK, parseFrame, encodeQuery, encodeFrame } from '../src/services/native/Protocol.mjs'
const poll = parseFrame(encodeFrame([0x40, 2]))
describe('native transmit owner', () => {
    it('replaces only a genuine poll ACK, and ignores ACK/NAK as send slots', async () => {
        const transport = { sendData: jest.fn().mockResolvedValue(), getConnectionStatus: () => true }
        const c = new Coordinator(transport)
        const discovery = { nextRequest: jest.fn(() => encodeQuery()) }
        await c.respond(parseFrame(encodeFrame([0x73, 2])), discovery)
        expect(transport.sendData).toHaveBeenLastCalledWith(ACK)
        await c.respond(parseFrame(ACK), discovery)
        await c.respond(parseFrame(encodeFrame([1, 2])), discovery)
        expect(discovery.nextRequest).not.toHaveBeenCalled()
        await c.respond(poll, discovery)
        expect(transport.sendData).toHaveBeenLastCalledWith(encodeQuery())
        expect(transport.sendData).toHaveBeenCalledTimes(2)
    })
    it('serializes writes and gives immediate controls an exclusive response window', async () => {
        let finish
        let now = 0
        const transport = { sendData: jest.fn().mockImplementationOnce(() => new Promise(r => {finish = r}))
            .mockResolvedValue(), getConnectionStatus: () => true }
        const preempt = jest.fn()
        const c = new Coordinator(transport, { now: () => now, onControl: preempt })
        const discovery = { nextRequest: jest.fn(() => encodeQuery()) }
        const first = c.respond(poll, discovery)
        const second = c.control(Buffer.from([1]))
        expect(transport.sendData).toHaveBeenCalledTimes(1)
        finish()
        await Promise.all([first, second])
        await c.respond(poll, discovery)
        expect(transport.sendData).toHaveBeenLastCalledWith(ACK)
        expect(preempt).toHaveBeenCalledTimes(1)
        now = 4001
        await c.respond(poll, discovery)
        expect(discovery.nextRequest).toHaveBeenCalledTimes(2)
    })
})

it('AP10 releases a hung old-transport write on reset and ignores its late completion', async () => {
    let oldCallback
    const transport = {getConnectionStatus: () => true,
        sendData: jest.fn().mockImplementationOnce(() => new Promise(r => {oldCallback = r})).mockResolvedValue()}
    const c = new Coordinator(transport)
    const old = c.control(Buffer.from([1]))
    const rejected = expect(old).rejects.toThrow('generation changed')
    c.reset()
    const current = c.respond(poll, {nextRequest: () => encodeQuery()})
    await rejected
    await current
    expect(transport.sendData).toHaveBeenCalledTimes(2)
    oldCallback()
    await Promise.resolve()
    expect(transport.sendData).toHaveBeenCalledTimes(2)
    c.close()
})

it('F18 keeps normal ACKs quiet while preserving NAK and embedded error diagnostics', async () => {
    const diagnose = jest.fn()
    const transport = {getConnectionStatus: () => true, sendData: jest.fn().mockResolvedValue()}
    const c = new Coordinator(transport, {diagnose})
    const discovery = {nextRequest: jest.fn()}
    for (let i = 0; i < 5; i++) await c.respond(parseFrame(ACK), discovery)
    expect(diagnose).not.toHaveBeenCalled()
    await c.respond(parseFrame(encodeFrame([0, 2, 2, 0x11, 0, 0x18])), discovery)
    expect(diagnose).toHaveBeenCalledWith('panel-error code=18 device=00')
    await c.respond(parseFrame(encodeFrame([1, 2])), discovery)
    expect(diagnose).toHaveBeenCalledWith('nak')
    expect(transport.sendData).not.toHaveBeenCalled()
    expect(discovery.nextRequest).not.toHaveBeenCalled()
})

it('F23 reserves an ACK-only poll after every query without starving bounded discovery', async () => {
    const transport = {getConnectionStatus: () => true, sendData: jest.fn().mockResolvedValue()}
    const c = new Coordinator(transport)
    const d = {nextRequest: jest.fn(() => encodeQuery(7)), advance: jest.fn()}
    for (let i = 0; i < 8; i++) await c.respond(poll, d)
    expect(transport.sendData.mock.calls.map(([b]) => b.equals(ACK))).toEqual([false, true, false, true, false, true, false, true])
    expect(d.nextRequest).toHaveBeenCalledTimes(4)
    expect(d.advance).toHaveBeenCalledTimes(8)
    c.close()
})
