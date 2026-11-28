import initLogger from './utils/Logger.mjs'
import MqttHandler from './services/mqtt/MqttHandler.mjs'
import Telenot from './services/telenot/TelenotService.mjs'
import HomeAssistantDiscovery from './services/homeassistant/HomeAssistantDiscovery.mjs'
import dotenv from 'dotenv'
import { fileURLToPath } from 'url'
import { dirname, join } from 'path'
import config from './config/config.mjs'

dotenv.config({ path: join(dirname(fileURLToPath(import.meta.url)), '.env') })

let logger

/**
 * Sets up Home Assistant discovery.
 *
 * Publishes discovery messages for all sensors to the configured MQTT broker.
 *
 * @throws {Error} if MQTT connection fails
 */
async function setupHomeAssistant(mqtt) {
    logger.info('Starting Home Assistant discovery...')
    const discovery = new HomeAssistantDiscovery(logger, mqtt)
    const sensors = [
        ...(config.Telenot?.SICHERUNGSBEREICH?.positions ?? []),
        ...(config.Telenot?.SICHERUNGSBEREICH2?.positions ?? []),
        ...(config.Telenot?.MELDEBEREICHE?.positions ?? []),
        ...(config.Telenot?.MELDEGRUPPEN?.positions ?? []),
    ]
    await discovery.publishDiscoveryMessages(sensors)
    logger.info(`Published discovery for ${sensors.length} sensors`)
}

/**
 * Initializes and starts the application.
 *
 * Sets up the logger and MQTT handler, initializes the Telenot alarm system,
 * and optionally sets up Home Assistant discovery based on configuration.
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
        if (config.homeassistant_autodiscovery) {
            await setupHomeAssistant(mqtt)
            await new Promise((resolve) => setTimeout(resolve, 1000))
        }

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
