import net from 'net'

/**
 * Manages socket connections for communication with a TCP converter.
 */
class SocketManager {
    /**
     * Creates a new SocketManager instance.
     * @param {Object} logger - The logger object for logging messages.
     * @param {Object} config - The configuration object containing connection details.
     * @throws {Error} If the config object is invalid.
     */
    constructor(logger, config) {
        if (!config?.Connection?.telnetConfig) {
            throw new Error('Invalid config: missing Connection.telnetConfig')
        }

        this.logger = logger
        this.config = config
        this.socket = null
        this.closed = false
        this.connectionCallbacks = {}
        this.isConnected = false
        this.reconnectAttempts = 0
        this.reconnectInterval = 5000 // 5 seconds
        this.reconnectTimeout = null // Store the timeout handle for reconnection
    }

    /**
     * Creates a new socket connection.
     * @param {function} onData - Callback function for data events.
     * @param {function} onError - Callback function for error events.
     * @param {function} onClose - Callback function for close events.
     * @returns {net.Socket} The created socket.
     */
    createConnection(onData = () => {}, onError = () => {}, onClose = () => {}) {
        this.closed = false
        this.connectionCallbacks = { onData, onError, onClose }
        this.disposeSocket()
        const socket = new net.Socket()
        this.socket = socket
        const { port, host } = this.config.Connection.telnetConfig
        socket.on('data', onData)
        socket.on('error', (error) => {
            if (this.closed || this.socket !== socket) {
                return
            }
            this.isConnected = false
            onError(error)
            this.handleReconnect()
        })
        socket.on('close', () => {
            if (this.closed || this.socket !== socket) {
                return
            }
            this.isConnected = false
            onClose()
            this.handleReconnect()
        })
        socket.setTimeout(15000)
        socket.on('timeout', () => {
            if (this.closed || this.socket !== socket) {
                return
            }
            this.logger.warn('Socket connection timed out. Ending connection...')
            onClose()
            this.handleReconnect()
        })
        socket.connect(port, host, () => {
            if (this.closed || this.socket !== socket) {
                return
            }
            this.logger.info(`Connected to TCP converter at ${host}:${port}`)
            this.isConnected = true
            this.reconnectAttempts = 0
        })
        return socket
    }

    disposeSocket() {
        const socket = this.socket
        this.socket = null
        if (socket) {
            socket.removeAllListeners()
            socket.on('error', () => {})
            if (!socket.destroyed) {
                socket.destroy()
            }
        }
    }

    handleReconnect() {
        if (this.closed || this.reconnectTimeout) {
            return
        }
        this.isConnected = false
        this.disposeSocket()
        this.reconnectAttempts++
        this.logger.info(`Attempting to reconnect (${this.reconnectAttempts})...`)
        this.reconnectTimeout = setTimeout(() => {
            this.reconnectTimeout = null
            if (!this.closed) {
                const { onData, onError, onClose } = this.connectionCallbacks
                this.createConnection(onData, onError, onClose)
            }
        }, this.reconnectInterval)
    }

    pauseReading() {
        this.socket?.pause()
    }
    resumeReading() {
        this.socket?.resume()
    }

    restartConnection() {
        this.isConnected = false
        this.handleReconnect()
    }

    /**
     * Sends data through the socket.
     * @param {Buffer|string} data - The data to send.
     * @returns {Promise<void>} A promise that resolves when the data is sent, or rejects on error.
     */
    sendData(data) {
        return new Promise((resolve, reject) => {
            if (!this.socket || !this.isConnected) {
                reject(new Error('Socket is not connected'))
                return
            }
            // Ensure data is a Buffer for consistent hex conversion
            const bufferData = Buffer.isBuffer(data) ? data : Buffer.from(data)

            this.socket.write(bufferData, (err) => {
                if (err) {
                    this.logger.error(`Error writing data to socket: ${err}`)
                    reject(err)
                } else {
                    this.logger.debug(
                        `Data successfully written to socket: ${bufferData.toString('hex')}`,
                    )
                    resolve()
                }
            })
        })
    }

    /**
     * Closes the socket connection.
     */
    closeConnection() {
        this.closed = true
        clearTimeout(this.reconnectTimeout)
        this.reconnectTimeout = null
        this.isConnected = false
        this.disposeSocket()
        this.logger.info('Socket connection closed')
    }

    /**
     * Gets the current connection status.
     * @returns {boolean} True if connected, false otherwise.
     */
    getConnectionStatus() {
        return this.isConnected
    }
}

export default SocketManager
