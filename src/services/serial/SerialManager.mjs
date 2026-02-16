import { SerialPort } from 'serialport'
import { InterByteTimeoutParser } from '@serialport/parser-inter-byte-timeout'

/**
 * Manages serial connections for communication with the Telenot RS232 interface.
 */
class SerialManager {
    /**
     * Creates a new SerialManager instance.
     * @param {Object} logger - The logger object for logging messages.
     * @param {Object} config - The configuration object containing serial details.
     * @throws {Error} If the config object is invalid.
     */
    constructor(logger, config) {
        if (!config?.Connection?.serialConfig?.path) {
            throw new Error('Invalid config: missing Connection.serialConfig.path')
        }

        this.logger = logger
        this.config = config
        this.serialPort = null
        this.isConnected = false
        this.reconnectAttempts = 0
        this.maxReconnectAttempts = 5
        this.reconnectInterval = 5000
        this.reconnectTimeout = null
        this.connectionCallbacks = {
            onData: () => {},
            onError: () => {},
            onClose: () => {},
        }
    }

    /**
     * Creates a new serial connection.
     * @param {function} onData - Callback function for data events.
     * @param {function} onError - Callback function for error events.
     * @param {function} onClose - Callback function for close events.
     * @returns {SerialPort} The created serial port.
     */
    createConnection(onData = () => {}, onError = () => {}, onClose = () => {}) {
        const { path, baudRate } = this.config.Connection.serialConfig

        this.connectionCallbacks = { onData, onError, onClose }

        const serialPort = new SerialPort({
            path,
            baudRate,
            dataBits: 8,
            stopBits: 1,
            parity: 'none',
            autoOpen: true,
        })

        const parser = serialPort.pipe(
            new InterByteTimeoutParser({
                interval: 50,
            }),
        )

        serialPort.on('open', () => {
            this.logger.info(`Connected to serial device at ${path} (${baudRate} baud)`)
            this.isConnected = true
            this.reconnectAttempts = 0
        })

        parser.on('data', onData)
        serialPort.on('error', (error) => {
            this.isConnected = false
            onError(error)
            this.handleReconnect()
        })
        serialPort.on('close', () => {
            this.isConnected = false
            onClose()
            this.handleReconnect()
        })

        this.serialPort = serialPort
        return serialPort
    }

    /**
     * Handles reconnection attempts.
     * @private
     */
    handleReconnect() {
        if (this.reconnectAttempts < this.maxReconnectAttempts) {
            this.reconnectAttempts++
            this.logger.info(
                `Attempting to reconnect serial (${this.reconnectAttempts}/${this.maxReconnectAttempts})...`,
            )

            if (this.reconnectTimeout) {
                clearTimeout(this.reconnectTimeout)
            }

            this.reconnectTimeout = setTimeout(() => {
                this.createConnection(
                    this.connectionCallbacks.onData,
                    this.connectionCallbacks.onError,
                    this.connectionCallbacks.onClose,
                )
            }, this.reconnectInterval)
        } else {
            this.logger.error(
                'Max serial reconnection attempts reached. Please check the connection manually.',
            )
        }
    }

    /**
     * Sends data through the serial port.
     * @param {Buffer|string} data - The data to send.
     * @returns {Promise<void>} A promise that resolves when the data is sent, or rejects on error.
     */
    sendData(data) {
        return new Promise((resolve, reject) => {
            if (!this.serialPort || !this.isConnected) {
                reject(new Error('Serial port is not connected'))
                return
            }

            const bufferData = Buffer.isBuffer(data) ? data : Buffer.from(data)

            this.serialPort.write(bufferData, (err) => {
                if (err) {
                    this.logger.error(`Error writing data to serial port: ${err}`)
                    reject(err)
                } else {
                    this.logger.debug(
                        `Data successfully written to serial port: ${bufferData.toString('hex')}`,
                    )
                    resolve()
                }
            })
        })
    }

    /**
     * Closes the serial connection.
     */
    closeConnection() {
        if (this.reconnectTimeout) {
            clearTimeout(this.reconnectTimeout)
        }

        if (this.serialPort && this.serialPort.isOpen) {
            this.serialPort.close(() => {
                this.isConnected = false
                this.logger.info('Serial connection closed')
            })
        }
    }

    /**
     * Gets the current connection status.
     * @returns {boolean} True if connected, false otherwise.
     */
    getConnectionStatus() {
        return this.isConnected
    }
}

export default SerialManager
