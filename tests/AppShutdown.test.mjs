import { jest, it, expect } from '@jest/globals'
const logger = { info: jest.fn(), error: jest.fn() }
const mqtt = {
    initialize: jest.fn().mockResolvedValue(),
    close: jest.fn().mockResolvedValue(),
    setTelenotInstance: jest.fn(),
}
const telenot = { init: jest.fn().mockResolvedValue(), close: jest.fn().mockResolvedValue() }
const initLogger = jest.fn().mockResolvedValue(logger)
jest.unstable_mockModule('../src/utils/Logger.mjs', () => ({ default: initLogger }))
jest.unstable_mockModule('../src/services/mqtt/MqttHandler.mjs', () => ({
    default: jest.fn(() => mqtt),
}))
jest.unstable_mockModule('../src/services/telenot/TelenotService.mjs', () => ({
    default: jest.fn(() => telenot),
}))

it('F11/F14 signal shutdown starts MQTT close before slow panel teardown and handles repeated signals', async () => {
    const on = jest.spyOn(process, 'on').mockImplementation(() => process)
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => {})
    const previousLevel = process.env.LOGLEVEL
    const previousEnv = process.env.NODE_ENV
    process.env.LOGLEVEL = 'warn'
    process.env.NODE_ENV = 'production'
    try {
        await import('../src/index.mjs')
        for (let i = 0; i < 10; i++) await Promise.resolve()
        expect(initLogger).toHaveBeenCalledWith({ LogLevel: 'warn' })
        const stop = on.mock.calls.find(([signal]) => signal === 'SIGTERM')[1]
        let releasePanel
        telenot.close.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    releasePanel = resolve
                }),
        )
        const shutdown = stop()
        expect(mqtt.close).toHaveBeenCalledTimes(1)
        releasePanel()
        expect(stop()).toBe(shutdown)
        await shutdown
        expect(telenot.close).toHaveBeenCalledTimes(1)
        expect(mqtt.close).toHaveBeenCalledTimes(1)
        expect(mqtt.close.mock.invocationCallOrder[0]).toBeLessThan(
            telenot.close.mock.invocationCallOrder[0],
        )
        expect(exit).toHaveBeenCalledWith(0)
    } finally {
        if (previousLevel === undefined) delete process.env.LOGLEVEL
        else process.env.LOGLEVEL = previousLevel
        if (previousEnv === undefined) delete process.env.NODE_ENV
        else process.env.NODE_ENV = previousEnv
        on.mockRestore()
        exit.mockRestore()
    }
})
