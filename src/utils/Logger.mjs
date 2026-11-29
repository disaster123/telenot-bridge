import { fileURLToPath } from 'url'
import path from 'path'
import fs from 'fs'
import winston from 'winston'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const customLevels = {
    levels: {
        error: 0,
        warn: 1,
        info: 2,
        verbose: 3,
        debug: 4,
    },
    colors: {
        error: 'red',
        warn: 'yellow',
        info: 'green',
        mqtt: 'cyan',
        http: 'magenta',
        verbose: 'blue',
        debug: 'white',
        silly: 'grey',
    },
}

/**
 * Initializes a winston logger with custom levels, colors, and transports.
 * @param {object} [options] - Options object.
 * @param {string} [options.LogLevel] - The initial log level. Defaults to
 *   `'debug'` in development mode or `'info'` otherwise.
 * @returns {winston.Logger} A winston logger instance with custom transports
 *   and format.
 */
async function initLogger({ LogLevel } = {}) {
    try {
        const logsDir = path.join(__dirname, '..', 'logs')
        await fs.promises.mkdir(logsDir, { recursive: true })

        winston.addColors(customLevels.colors)

        const logLevel = (LogLevel === 'discover' ? 'info' : LogLevel) || (process.env.NODE_ENV === 'development' ? 'debug' : 'info')

        const logFormat = winston.format.printf(({ level, message, label, timestamp }) => {
            message = message
                .split('\n')
                .map((line, i) => (i === 0 ? line : `    ${line}`))
                .join('\n')

            return `${timestamp} [${label}] ${level}: ${message}`
        })

        const logger = winston.createLogger({
            level: logLevel,
            levels: customLevels.levels,
            format: winston.format.combine(
                winston.format.label({ label: 'Telenot' }),
                winston.format.timestamp({
                    format: 'YYYY-MM-DD HH:mm:ss',
                }),
                logFormat,
            ),
            transports: [
                // Console Transport
                new winston.transports.Console({
                    format: winston.format.combine(
                        winston.format.colorize({ all: true }),
                        logFormat,
                    ),
                }),
                // File Transport for Errors
                new winston.transports.File({
                    filename: path.join(logsDir, 'error.log'),
                    level: 'error',
                }),
                // Combined File Transport
                new winston.transports.File({
                    filename: path.join(logsDir, 'combined.log'),
                }),

            ],
        })

        return logger
    } catch (error) {
        console.error('Logger initialization failed:', error)
        return Object.fromEntries(
            Object.keys(customLevels.levels).map((level) => [
                level,
                // eslint-disable-next-line no-console
                (...args) => console.log(`[${level.toUpperCase()}]`, ...args),
            ]),
        )
    }
}

export default initLogger
