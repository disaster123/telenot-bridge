import { SerialPort } from 'serialport'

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

        if (this.serialPort) {
            return this.serialPort
        }

        const serialPort = new SerialPort({
            path,
            baudRate,
            dataBits: 8,
            stopBits: 1,
            parity: 'none',
            autoOpen: true,
        })

        serialPort.on('open', () => {
            this.logger.info(`Connected to serial device at ${path} (${baudRate} baud)`)
            this.isConnected = true
            this.reconnectAttempts = 0
            clearTimeout(this.reconnectTimeout)
            this.reconnectTimeout = null
        })

        serialPort.on('data', (data) => this.connectionCallbacks.onData(data))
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
        if (this.reconnectTimeout) {
            return
        }
        this.reconnectAttempts++
        this.logger.info(`Attempting to reconnect serial (${this.reconnectAttempts})...`)
        this.reconnectTimeout = setTimeout(() => {
            this.reconnectTimeout = null
            const port = this.serialPort
            if (!port || port.opening) {
                this.handleReconnect()
                return
            }
            // Reuse the port and its listeners; never open competing handles.
            const reopen = () =>
                port.open((error) => {
                    if (error) {
                        this.handleReconnect()
                    }
                })
            if (port.isOpen) {
                port.close(reopen)
            } else {
                reopen()
            }
        }, this.reconnectInterval)
    }

    pauseReading() {
        this.serialPort?.pause()
    }
    resumeReading() {
        this.serialPort?.resume()
    }

    restartConnection() {
        this.isConnected = false
        this.handleReconnect()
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
