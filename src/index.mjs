import initLogger from './utils/Logger.mjs'
import MqttHandler from './services/mqtt/MqttHandler.mjs'
import Telenot from './services/telenot/TelenotService.mjs'
import config from './config.mjs'

let logger

/**
 * Initializes and starts the application.
 *
 * Sets up the logger and MQTT handler, initializes the Telenot alarm system,
 * Handles graceful shutdown on system signals, and logs any startup failures.
 *
 * @throws {Error} if initialization of any component fails.
 */
async function startApp() {
    logger = await initLogger({ LogLevel: config.LogLevel })

    let mqtt
    let telenot
    let shutdownPromise
    const closeResources = async () => {
        // Stop MQTT writes before panel teardown can change availability.
        // Start both closes even if a serial driver is still completing open.
        const results = await Promise.allSettled([mqtt?.close(), telenot?.close()])
        for (const result of results) {
            if (result.status === 'rejected') {
                throw result.reason
            }
        }
    }
    const shutdown = () => {
        if (!shutdownPromise) {
            logger.info('Shutting down...')
            shutdownPromise = closeResources()
                .then(() => process.exit(0))
                .catch((error) => {
                    logger.error('Shutdown failed:', error)
                    process.exit(1)
                })
        }
        return shutdownPromise
    }
    process.on('SIGINT', shutdown)
    process.on('SIGTERM', shutdown)

    try {
        mqtt = new MqttHandler(logger)
        await mqtt.initialize()
        telenot = new Telenot(logger, mqtt)
        mqtt.setTelenotInstance(telenot)
        await telenot.init()

        // Keep alive
        await new Promise(() => {})
    } catch (error) {
        logger.error('Startup failed:', error)
        await closeResources()
        process.exit(1)
    }
}

startApp().catch((error) => {
    console.error('Failed to start:', error)
    process.exit(1)
})
