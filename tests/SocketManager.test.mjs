import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import { EventEmitter } from 'node:events'
import net from 'net'
import SocketManager from '../src/services/socket/SocketManager.mjs'

let manager, sockets, callbacks, logger
beforeEach(() => {
    sockets = []
    callbacks = [jest.fn(), jest.fn(), jest.fn()]
    logger = Object.fromEntries(['info', 'warn', 'debug', 'error'].map((key) => [key, jest.fn()]))
    jest.spyOn(net, 'Socket').mockImplementation(() => {
        const socket = new EventEmitter()
        socket.destroyed = false
        socket.connect = jest.fn((port, host, callback) => {
            socket.connected = callback
        })
        socket.destroy = jest.fn(() => {
            socket.destroyed = true
            socket.emit('close')
        })
        socket.setTimeout = jest.fn()
        socket.write = jest.fn((data, callback) => callback())
        socket.pause = jest.fn()
        socket.resume = jest.fn()
        sockets.push(socket)
        return socket
    })
    manager = new SocketManager(logger, {
        Connection: { telnetConfig: { host: 'localhost', port: 1234 } },
    })
})
afterEach(() => {
    manager.closeConnection()
    jest.clearAllTimers()
    jest.restoreAllMocks()
})
describe('F11 TCP lifecycle', () => {
    it('validates configuration and creates a connected transport', () => {
        expect(() => new SocketManager(logger, {})).toThrow('Invalid config')
        manager.createConnection(...callbacks)
        sockets[0].connected()
        expect(manager.getConnectionStatus()).toBe(true)
        sockets[0].emit('data', Buffer.from('data'))
        expect(callbacks[0]).toHaveBeenCalledWith(Buffer.from('data'))
    })
    it('cancels reconnect and ignores late close/error/connect callbacks after intentional close', () => {
        manager.createConnection(...callbacks)
        const old = sockets[0]
        old.emit('error', new Error('lost'))
        expect(jest.getTimerCount()).toBe(1)
        manager.closeConnection()
        old.connected()
        old.emit('close')
        old.emit('error', new Error('late'))
        jest.advanceTimersByTime(60000)
        expect(sockets).toHaveLength(1)
        expect(jest.getTimerCount()).toBe(0)
        expect(manager.getConnectionStatus()).toBe(false)
        expect(old.destroy).toHaveBeenCalledTimes(1)
    })
    it('preserves callbacks, retires old listeners and uses one retry timer across repeated failures', () => {
        manager.createConnection(...callbacks)
        for (let i = 0; i < 12; i++) {
            const old = sockets[i]
            old.emit('error', new Error('lost'))
            old.emit('close')
            manager.handleReconnect()
            expect(old.listenerCount('data')).toBe(0)
            expect(old.destroyed).toBe(true)
            expect(jest.getTimerCount()).toBe(1)
            jest.advanceTimersByTime(5000)
        }
        sockets[12].connected()
        sockets[12].emit('data', Buffer.from('recovered'))
        expect(callbacks[0]).toHaveBeenCalledWith(Buffer.from('recovered'))
        expect(manager.getConnectionStatus()).toBe(true)
    })
    it('reconnects after inactivity and keeps the close callback', () => {
        manager.createConnection(...callbacks)
        sockets[0].emit('timeout')
        expect(callbacks[2]).toHaveBeenCalledTimes(1)
        expect(sockets[0].destroyed).toBe(true)
        jest.advanceTimersByTime(5000)
        sockets[1].emit('close')
        expect(callbacks[2]).toHaveBeenCalledTimes(2)
    })
    it('sends bytes, rejects disconnected sends and propagates write failures', async () => {
        await expect(manager.sendData('data')).rejects.toThrow('not connected')
        manager.createConnection(...callbacks)
        sockets[0].connected()
        await manager.sendData('data')
        expect(sockets[0].write).toHaveBeenCalledWith(Buffer.from('data'), expect.any(Function))
        sockets[0].write.mockImplementation((data, callback) => callback(new Error('write failed')))
        await expect(manager.sendData('data')).rejects.toThrow('write failed')
    })
    it('pauses reading and recovers explicitly after queue overflow', () => {
        manager.createConnection(...callbacks)
        const old = sockets[0]
        manager.pauseReading()
        manager.resumeReading()
        expect(old.pause).toHaveBeenCalledTimes(1)
        expect(old.resume).toHaveBeenCalledTimes(1)
        manager.restartConnection()
        expect(old.destroyed).toBe(true)
        jest.advanceTimersByTime(5000)
        expect(sockets).toHaveLength(2)
    })
})
