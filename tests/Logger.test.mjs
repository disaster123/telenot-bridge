import { jest, afterEach } from '@jest/globals'
import path from 'path'
import * as fs from 'fs'
import { fileURLToPath } from 'url'

describe('Logger Initialization', () => {
    let logger
    let initLogger

    beforeEach(async () => {
        jest.clearAllMocks()
        jest.resetModules()

        // Mock fs.promises.mkdir
        jest.spyOn(fs.promises, 'mkdir').mockResolvedValue()

        // Mock console.error
        jest.spyOn(console, 'error').mockImplementation(() => {})

        // Import initLogger after mocks are set up
        initLogger = (await import('../src/utils/Logger.mjs')).default
    })

    afterEach(() => {
        jest.restoreAllMocks()
        delete process.env.NODE_ENV
    })

    it('should create the logs directory', async () => {
        await initLogger({ LogLevel: 'info' })
        const logsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../src/logs')
        expect(fs.promises.mkdir).toHaveBeenCalledWith(logsDir, { recursive: true })
    })

    it('should set custom log levels and colors', async () => {
        logger = await initLogger({ LogLevel: 'info' })
        expect(logger.levels).toEqual({
            error: 0,
            warn: 1,
            info: 2,
            verbose: 3,
            debug: 4,
        })
    })

    it('should create a logger with correct configuration', async () => {
        logger = await initLogger({ LogLevel: 'info' })
        expect(logger.level).toBe('info')
        expect(logger.levels).toEqual({
            error: 0,
            warn: 1,
            info: 2,
            verbose: 3,
            debug: 4,
        })
        expect(logger.transports.length).toBeGreaterThan(0)
        expect(logger.format).toBeDefined()
    })

    it('should configure Console and File transports correctly', async () => {
        logger = await initLogger({ LogLevel: 'info' })

        const transportNames = logger.transports.map(
            (t) => t.name || t.constructor.name.toLowerCase(),
        )

        expect(transportNames).toContain('console')
        expect(transportNames).toContain('file')
    })

    it('should log an error if initialization fails', async () => {
        fs.promises.mkdir.mockRejectedValue(new Error('Failed to create logs directory'))
        await initLogger({ LogLevel: 'info' })
        expect(console.error).toHaveBeenCalledWith(
            'Logger initialization failed:',
            expect.any(Error),
        )
    })

    it('should fallback to console logging on initialization failure', async () => {
        // Simulate an error during logger initialization
        jest.spyOn(fs.promises, 'mkdir').mockRejectedValue(new Error('Initialization failed'))
        logger = await initLogger({ LogLevel: 'info' })
        expect(console.error).toHaveBeenCalledWith(
            'Logger initialization failed:',
            expect.any(Error),
        )
        expect(logger.error).toBeInstanceOf(Function)
    })

    it('honors the configured log level in production', async () => {
        process.env.NODE_ENV = 'production'
        logger = await initLogger({ LogLevel: 'warn' })
        expect(logger.level).toBe('warn')
        expect(logger.isLevelEnabled('warn')).toBe(true)
    })

    it('should set log level based on NODE_ENV', async () => {
        jest.resetModules()
        process.env.NODE_ENV = 'development'

        // Re-import initLogger to pick up new environment variable
        initLogger = (await import('../src/utils/Logger.mjs')).default
        logger = await initLogger()
        expect(logger.level).toBe('debug')
    })

    it('should use fallback console logger on initialization failure', async () => {
        // Simulate an error during logger initialization
        jest.spyOn(fs.promises, 'mkdir').mockRejectedValue(new Error('Initialization failed'))
        logger = await initLogger({ LogLevel: 'info' })

        // Spy on console.log
        jest.spyOn(console, 'log').mockImplementation(() => {})

        // Use the fallback logger to log a message
        logger.info('Fallback logger test message')

        // Check if console.log was called with the expected format
        expect(console.log).toHaveBeenCalledWith('[INFO]', 'Fallback logger test message')
    })

    it('should log messages correctly', async () => {
        logger = await initLogger({ LogLevel: 'info' })

        jest.spyOn(logger, 'info')
        logger.info('Test message')

        expect(logger.info).toHaveBeenCalledWith('Test message')
    })

    it('maps the removed discovery log level to ordinary info without a discovery transport', async () => {
        logger = await initLogger({LogLevel: 'discover'})
        expect(logger.level).toBe('info')
        expect(logger.discover).toBeUndefined()
        expect(logger.transports).toHaveLength(3)
    })
})
