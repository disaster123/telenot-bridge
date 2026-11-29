import {jest, describe, it, expect, beforeEach, afterEach} from '@jest/globals'
import SocketHandler from '../src/services/socket/SocketHandler.mjs'
import {parseFrame, encodeFrame, ACK} from '../src/services/native/Protocol.mjs'
import Coordinator from '../src/services/native/TransmitCoordinator.mjs'

// Framing, transport queues and shutdown regressions run through the sole typed
// path. End-to-end state, alarm, blocked MQTT and TCP/serial tests live alongside.
describe('typed SocketHandler', () => {
    let handler, native, transport, mqtt, logger
    const unknown = encodeFrame([0x73, 2, 1, 0x99, 65])
    beforeEach(() => {
        logger = Object.fromEntries(['info', 'warn', 'error', 'debug'].map(k => [k, jest.fn()]))
        transport = {getConnectionStatus: () => true, sendData: jest.fn().mockResolvedValue(),
            restartConnection: jest.fn(), pauseReading: jest.fn(), resumeReading: jest.fn()}
        mqtt = {markPanelTraffic: jest.fn(), markPanelUnavailable: jest.fn()}
        native = {receive: jest.fn(() => ({at: Date.now(), sequence: 1})), observe: jest.fn(parseFrame),
            invalidate: jest.fn(), coordinator: new Coordinator(transport)}
        handler = new SocketHandler(logger, {native, mqttHandler: mqtt}, transport)
    })
    afterEach(() => {handler.close(); native.coordinator.close(); jest.clearAllTimers()})

    it('ignores invalid checksums and handles fragmented/coalesced valid unknown records safely', async () => {
        const bad = Buffer.from(unknown)
        bad[bad.length - 2] ^= 1
        await handler.handleData(Buffer.concat([Buffer.from([0, 104, 255, 255, 104]), bad, unknown.subarray(0, 5)]))
        expect(transport.sendData).not.toHaveBeenCalled()
        expect(mqtt.markPanelTraffic).not.toHaveBeenCalled()
        await handler.handleData(Buffer.concat([unknown.subarray(5), unknown]))
        expect(transport.sendData).toHaveBeenCalledTimes(2)
        expect(transport.sendData).toHaveBeenLastCalledWith(ACK)
        expect(mqtt.markPanelTraffic).toHaveBeenCalledTimes(2)
        expect(logger.warn).toHaveBeenCalledWith('Unknown native record: type=99 bytes=1')
        expect(logger.warn.mock.calls.flat().join(' ')).not.toContain(unknown.toString('hex'))
    })

    it('diagnoses malformed typed records without preventing the next valid frame', async () => {
        await handler.handleData(Buffer.concat([encodeFrame([0x73, 2, 5, 0x24, 0]), unknown]))
        expect(logger.warn).toHaveBeenCalledWith('Invalid native records: Truncated GMS record')
        expect(native.observe).toHaveBeenCalledTimes(2)
        expect(transport.sendData).toHaveBeenCalledTimes(2)
    })

    it('diagnoses unsupported namespaces without logging names or payloads', async () => {
        await handler.handleData(encodeFrame([0x73, 2, 5, 0x24, 3, 0, 0, 1, 255,
            6, 0x0c, 3, 0, 0, 0x73, 255, 0]))
        expect(logger.warn).toHaveBeenCalledWith('Unsupported native cyclic namespace: device=03 ext=01')
        expect(logger.warn).toHaveBeenCalledWith('Unsupported native text namespace')
    })

    it('bounds bursts and requests transport recovery on overflow', async () => {
        const poll = encodeFrame([0x40, 2])
        await handler.handleData(Buffer.concat(Array(1000).fill(poll)))
        expect(transport.restartConnection).toHaveBeenCalledTimes(1)
        expect(handler.frames).toHaveLength(0)
        expect(transport.sendData).not.toHaveBeenCalled()
        expect(native.invalidate).toHaveBeenCalledWith('transport-reset')
    })

    it('pauses and resumes transport reads around a bounded receive backlog', async () => {
        await handler.handleData(Buffer.concat(Array(65).fill(unknown)))
        expect(transport.pauseReading).toHaveBeenCalledTimes(1)
        expect(transport.resumeReading).toHaveBeenCalledTimes(1)
        expect(handler.frames).toHaveLength(0)
    })

    it('drops queued frames and late write callbacks on shutdown', async () => {
        let release
        transport.sendData.mockImplementationOnce(() => new Promise(resolve => {release = resolve}))
        const processing = handler.handleData(Buffer.concat([unknown, unknown]))
        handler.close()
        native.coordinator.close()
        release()
        await processing
        await handler.handleData(unknown)
        expect(native.observe).toHaveBeenCalledTimes(1)
        expect(handler.frames).toHaveLength(0)
        expect(transport.sendData).toHaveBeenCalledTimes(1)
        expect(logger.warn).not.toHaveBeenCalled()
    })

    it('handles transport failure and refuses reads when disconnected', async () => {
        transport.sendData.mockRejectedValueOnce(new Error('write failed'))
        await handler.handleData(unknown)
        expect(logger.error).toHaveBeenCalledWith('Error handling data: Error: write failed')
        transport.getConnectionStatus = () => false
        await handler.handleData(unknown)
        expect(logger.error).toHaveBeenCalledWith('Attempted to handle data on a closed socket')
    })
})
