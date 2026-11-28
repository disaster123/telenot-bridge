import { jest, afterEach, describe, it, expect, beforeEach } from '@jest/globals'

let mockSerialPort
let mockParser

jest.unstable_mockModule('serialport', () => ({
    SerialPort: jest.fn(() => mockSerialPort),
}))

jest.unstable_mockModule('@serialport/parser-inter-byte-timeout', () => ({
    InterByteTimeoutParser: jest.fn((options) => ({ options })),
}))

const { SerialPort } = await import('serialport')
const { default: SerialManager } = await import('../src/services/serial/SerialManager.mjs')

describe('SerialManager', () => {
    let mockLogger
    let mockConfig
    let serialManager
    let onData
    let onError
    let onClose

    beforeEach(() => {
        jest.useFakeTimers()

        mockLogger = {
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            debug: jest.fn(),
        }

        mockConfig = {
            Connection: {
                serialConfig: {
                    path: '/dev/ttyUSB0',
                    baudRate: 9600,
                },
            },
        }

        mockSerialPort = {
            open: jest.fn((callback) => callback()),
            on: jest.fn(),
            removeAllListeners: jest.fn(),
            pipe: jest.fn(() => mockParser),
            write: jest.fn(),
            close: jest.fn((callback) => callback && callback()),
            isOpen: true,
        }

        mockParser = {
            on: jest.fn(),
        }

        serialManager = new SerialManager(mockLogger, mockConfig)
        onData = jest.fn()
        onError = jest.fn()
        onClose = jest.fn()
    })

    afterEach(() => {
        jest.clearAllTimers()
        jest.clearAllMocks()
        jest.restoreAllMocks()
        jest.useRealTimers()
    })

    it('should throw if config is missing Connection.serialConfig.path', () => {
        expect(() => new SerialManager(mockLogger, {})).toThrow(
            'Invalid config: missing Connection.serialConfig.path',
        )
    })

    it('should create a serial connection and register listeners', () => {
        serialManager.createConnection(onData, onError, onClose)

        expect(SerialPort).toHaveBeenCalledWith({
            path: '/dev/ttyUSB0',
            baudRate: 9600,
            dataBits: 8,
            stopBits: 1,
            parity: 'none',
            autoOpen: true,
        })

        expect(mockSerialPort.on).toHaveBeenCalledWith('open', expect.any(Function))
        expect(mockSerialPort.on).toHaveBeenCalledWith('data', expect.any(Function))
        expect(mockSerialPort.on).toHaveBeenCalledWith('error', expect.any(Function))
        expect(mockSerialPort.on).toHaveBeenCalledWith('close', expect.any(Function))

        const onOpen = mockSerialPort.on.mock.calls.find((call) => call[0] === 'open')[1]
        onOpen()

        expect(serialManager.isConnected).toBe(true)
        expect(mockLogger.info).toHaveBeenCalledWith(
            'Connected to serial device at /dev/ttyUSB0 (9600 baud)',
        )
    })

    it('should reconnect on error', () => {
        serialManager.createConnection(onData, onError, onClose)

        const onSerialError = mockSerialPort.on.mock.calls.find((call) => call[0] === 'error')[1]
        const error = new Error('serial failed')
        onSerialError(error)

        expect(serialManager.isConnected).toBe(false)
        expect(onError).toHaveBeenCalledWith(error)
        expect(serialManager.reconnectAttempts).toBe(1)

        jest.advanceTimersByTime(serialManager.reconnectInterval)
        expect(mockSerialPort.open).toHaveBeenCalledTimes(1)
    })

    it('F02 retries beyond five failures with one port, timer and listener set', () => {
        serialManager.createConnection(onData, onError, onClose)
        mockSerialPort.isOpen = false
        mockSerialPort.open.mockImplementation((callback) => callback(new Error('unplugged')))
        serialManager.handleReconnect()
        serialManager.handleReconnect()
        for (let attempt = 0; attempt < 12; attempt++) {
            expect(jest.getTimerCount()).toBe(1)
            jest.advanceTimersByTime(5000)
        }
        expect(mockSerialPort.open).toHaveBeenCalledTimes(12)
        expect(serialManager.reconnectAttempts).toBe(13)
        expect(mockSerialPort.on.mock.calls.filter(([event]) => event === 'open')).toHaveLength(1)
        mockSerialPort.open.mockImplementation((callback) => callback())
        jest.advanceTimersByTime(5000)
        mockSerialPort.on.mock.calls.find(([event]) => event === 'open')[1]()
        expect(serialManager.isConnected).toBe(true)
        expect(jest.getTimerCount()).toBe(0)
    })

    it('F11 intentional close cancels retries and ignores late events', async () => {
        serialManager.createConnection(onData, onError, onClose)
        const error = mockSerialPort.on.mock.calls.find(([event]) => event === 'error')[1]
        const closed = mockSerialPort.on.mock.calls.find(([event]) => event === 'close')[1]
        error(new Error('lost'))
        await serialManager.closeConnection()
        closed()
        error(new Error('late'))
        jest.advanceTimersByTime(60000)
        expect(jest.getTimerCount()).toBe(0)
        expect(mockSerialPort.open).not.toHaveBeenCalled()
        expect(serialManager.getConnectionStatus()).toBe(false)
    })

    it('F11 closes an in-flight open when the driver completes', async () => {
        mockSerialPort.isOpen = false
        mockSerialPort.opening = true
        serialManager.createConnection(onData, onError, onClose)
        const opened = mockSerialPort.on.mock.calls.find(([event]) => event === 'open')[1]
        const close = serialManager.closeConnection()
        expect(mockSerialPort.close).not.toHaveBeenCalled()
        mockSerialPort.isOpen = true
        mockSerialPort.opening = false
        opened()
        await close
        expect(mockSerialPort.close).toHaveBeenCalledTimes(1)
        expect(serialManager.serialPort).toBeNull()
        expect(jest.getTimerCount()).toBe(0)
    })

    it('F11 retires destroyed streams before opening one replacement', () => {
        serialManager.createConnection(onData, onError, onClose)
        const retired = mockSerialPort
        retired.destroyed = true
        retired.isOpen = false
        mockSerialPort = { ...retired, destroyed: false, on: jest.fn() }
        serialManager.handleReconnect()
        jest.advanceTimersByTime(5000)
        expect(retired.removeAllListeners).toHaveBeenCalledTimes(1)
        expect(serialManager.serialPort).toBe(mockSerialPort)
        expect(mockSerialPort.on).toHaveBeenCalledWith('data', expect.any(Function))
    })

    it('should send data through serial port when connected', async () => {
        serialManager.serialPort = mockSerialPort
        serialManager.isConnected = true
        mockSerialPort.write.mockImplementation((data, callback) => callback())

        await serialManager.sendData('hello')

        expect(mockSerialPort.write).toHaveBeenCalledWith(
            Buffer.from('hello'),
            expect.any(Function),
        )
        expect(mockLogger.debug).toHaveBeenCalledWith(
            'Data successfully written to serial port: 68656c6c6f',
        )
    })

    it('should reject sendData when serial port is disconnected', async () => {
        serialManager.serialPort = null
        serialManager.isConnected = false

        await expect(serialManager.sendData('hello')).rejects.toThrow(
            'Serial port is not connected',
        )
    })

    it('should close serial connection', () => {
        serialManager.serialPort = mockSerialPort
        serialManager.isConnected = true

        serialManager.closeConnection()

        expect(mockSerialPort.close).toHaveBeenCalled()
        expect(serialManager.isConnected).toBe(false)
        expect(mockLogger.info).toHaveBeenCalledWith('Serial connection closed')
    })
})
