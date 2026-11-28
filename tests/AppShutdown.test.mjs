import { jest, it, expect } from '@jest/globals'
const logger = { info: jest.fn(), error: jest.fn() }
const mqtt = {
    initialize: jest.fn().mockResolvedValue(),
    close: jest.fn().mockResolvedValue(),
    setTelenotInstance: jest.fn(),
}
const telenot = { init: jest.fn().mockResolvedValue(), close: jest.fn().mockResolvedValue() }
jest.unstable_mockModule('../src/utils/Logger.mjs', () => ({ default: async () => logger }))
jest.unstable_mockModule('../src/services/mqtt/MqttHandler.mjs', () => ({
    default: jest.fn(() => mqtt),
}))
jest.unstable_mockModule('../src/services/telenot/TelenotService.mjs', () => ({
    default: jest.fn(() => telenot),
}))

it('F11 signal shutdown closes panel before MQTT and handles repeated signals', async () => {
    const on = jest.spyOn(process, 'on').mockImplementation(() => process)
    const exit = jest.spyOn(process, 'exit').mockImplementation(() => {})
    try {
        await import('../src/index.mjs')
        for (let i = 0; i < 10; i++) await Promise.resolve()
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
        expect(telenot.close.mock.invocationCallOrder[0]).toBeLessThan(
            mqtt.close.mock.invocationCallOrder[0],
        )
        expect(exit).toHaveBeenCalledWith(0)
    } finally {
        on.mockRestore()
        exit.mockRestore()
    }
})
