import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals'
import SocketHandler from '../src/services/socket/SocketHandler.mjs'
import config from '../src/config/config.mjs'
import { completeFrame } from './helpers/frames.mjs'

describe('SocketHandler', () => {
    let mockLogger, mockTelenot, mockSocketManager, mockVirtualStateHandler, socketHandler

    beforeEach(() => {
        // Reset static property
        SocketHandler.readyToSendData.value = false

        mockLogger = {
            info: jest.fn(),
            warn: jest.fn(),
            error: jest.fn(),
            debug: jest.fn(),
            discover: jest.fn(),
        }

        mockTelenot = {
            mqttHandler: {
                publish: jest.fn().mockResolvedValue(),
            },
            decodeHex: jest.fn(),
        }

        mockSocketManager = {
            getConnectionStatus: jest.fn().mockReturnValue(true),
            sendData: jest.fn().mockResolvedValue(),
        }

        mockVirtualStateHandler = {
            mapToExternalState: jest.fn((state) => state),
            mapToInternalState: jest.fn((state) => state),
            resetVirtualModes: jest.fn(),
            isVirtualNightMode: jest.fn().mockReturnValue(false),
        }

        socketHandler = new SocketHandler(
            mockLogger,
            mockTelenot,
            mockSocketManager,
            mockVirtualStateHandler,
        )
    })

    afterEach(() => {
        jest.clearAllMocks()
    })

    describe('Constructor', () => {
        it('should initialize with correct properties', () => {
            expect(socketHandler.logger).toBe(mockLogger)
            expect(socketHandler.telenot).toBe(mockTelenot)
            expect(socketHandler.socketManager).toBe(mockSocketManager)
            expect(socketHandler.virtualStateHandler).toBe(mockVirtualStateHandler)
        })

        it('should throw error if VirtualStateHandler is not provided', () => {
            expect(() => new SocketHandler(mockLogger, mockTelenot, mockSocketManager)).toThrow(
                'VirtualStateHandler is required',
            )
        })
    })

    describe('Static readyToSendData property', () => {
        it('should initialize as false', () => {
            expect(SocketHandler.readyToSendData.get()).toBe(false)
        })

        it('should allow setting and getting value', () => {
            SocketHandler.readyToSendData.set(true)
            expect(SocketHandler.readyToSendData.get()).toBe(true)

            SocketHandler.readyToSendData.set(false)
            expect(SocketHandler.readyToSendData.get()).toBe(false)
        })
    })

    describe('getMsgType', () => {
        it('should return correct message type for known hex strings', () => {
            const testCases = [
                { input: '6802026840024216', expected: 0 }, // SEND_NORM
                { input: '68020268', expected: 0 }, // SEND_NORM
                { input: '682C2C68', expected: 2 }, // MP
                { input: '682c2c68730205020005310162', expected: 5 }, // SYS_INT_ARMED
            ]

            testCases.forEach(({ input, expected }) => {
                expect(socketHandler.getMsgType(input)).toBe(expected)
            })
        })

        it('should return INVALID for unknown hex strings', () => {
            const testCases = ['unknownhex', '12345678', '', 'ABCDEF']
            testCases.forEach((input) => {
                expect(socketHandler.getMsgType(input)).toBe(23) // INVALID
            })
        })
    })

    describe('matchHexStrToMsgType', () => {
        const testCases = [
            {
                name: 'SEND_NORM',
                hex: '6802026840024216',
                expected: 0,
            },
            {
                name: 'CONF_ACK',
                hex: '6802026800020216',
                expected: 4,
            },
            {
                name: 'MP message',
                hex: '68ABCD687302FF240000000116',
                expected: 2,
            },
            {
                name: 'SB message',
                hex: '68ABCD687302FF240005000216',
                expected: 3,
            },
            {
                name: 'SYS_INT_ARMED',
                hex: '682c2c68730205020005310162',
                expected: 5,
            },
            {
                name: 'SYS_EXT_ARMED',
                hex: '682c2c68730205020005320161',
                expected: 6,
            },
            {
                name: 'SYS_DISARMED',
                hex: '682c2c687302050200053001e1',
                expected: 7,
            },
            {
                name: 'ALARM',
                hex: '682c2c6873020502000540',
                expected: 8,
            },
            {
                name: 'INTRUSION',
                hex: '682c2c687302050201001001',
                expected: 9,
            },
            {
                name: 'BATTERY_MALFUNCTION',
                hex: '681a1a687302050200001401',
                expected: 10,
            },
            {
                name: 'POWER_OUTAGE',
                hex: '681a1a687302050200001501',
                expected: 11,
            },
            {
                name: 'OPTICAL_FLASHER_MALFUNCTION',
                hex: '681a1a687302050200001301',
                expected: 12,
            },
            {
                name: 'HORN_1_MALFUNCTION',
                hex: '681a1a687302050200001101',
                expected: 13,
            },
            {
                name: 'HORN_2_MALFUNCTION',
                hex: '681a1a687302050200001201',
                expected: 14,
            },
            {
                name: 'COM_FAULT',
                hex: '681a1a687302050200001701',
                expected: 15,
            },
            {
                name: 'RESTART',
                hex: '68ABCD687302FF0000FFFF015316',
                expected: 16,
            },
            {
                name: 'SEND_NDAT',
                hex: '68FF68730',
                expected: 25,
            },
        ]

        testCases.forEach(({ name, hex, expected }) => {
            it(`should correctly identify ${name} message`, () => {
                expect(socketHandler.matchHexStrToMsgType(hex)).toBe(expected)
            })
        })

        it('should return null for unmatched hex string', () => {
            expect(socketHandler.matchHexStrToMsgType('invalidhexstring')).toBeNull()
        })
    })

    describe('publishToMQTT', () => {
        it('should successfully publish message and log success', async () => {
            await socketHandler.publishToMQTT('test/topic', 'test message')

            expect(mockTelenot.mqttHandler.publish).toHaveBeenCalledWith(
                'test/topic',
                'test message',
                { retain: true },
            )
            expect(mockLogger.debug).toHaveBeenCalledWith("Published 'test message' to test/topic")
        })

        it('should handle publish failure and log error', async () => {
            const error = new Error('Publish failed')
            mockTelenot.mqttHandler.publish.mockRejectedValueOnce(error)

            await socketHandler.publishToMQTT('test/topic', 'test message')

            expect(mockLogger.error).toHaveBeenCalledWith(
                `Failed to publish to test/topic: ${error}`,
            )
        })
    })

    describe('parseData with Virtual State Handling', () => {
        beforeEach(() => {
            config.Connection.mqttConfig = {
                stateTopic: 'telenot/alarm/state',
                diagnosticsTopic: 'telenot/alarm/diagnostics',
            }
        })

        it('F08 publishes ordinary internal arming without an instance config', async () => {
            await socketHandler.parseData(
                '682c2c68730205020005310162',
                completeFrame('682c2c68730205020005310162'),
            )
            expect(mockTelenot.mqttHandler.publish).toHaveBeenCalledWith(
                config.Connection.mqttConfig.stateTopic,
                'armed_home',
                { retain: true },
            )
        })

        it('should handle SYS_INT_ARMED with virtual night mode', async () => {
            mockVirtualStateHandler.mapToExternalState.mockReturnValue('armed_night')
            const hexStr = '682c2c68730205020005310162'
            const hexData = completeFrame(hexStr)

            await socketHandler.parseData(hexStr, hexData)
            await socketHandler.publications.running

            expect(mockVirtualStateHandler.mapToExternalState).toHaveBeenCalledWith('armed_home')
            expect(mockTelenot.mqttHandler.publish).toHaveBeenCalledWith(
                'telenot/alarm/state',
                'armed_night',
                { retain: true },
            )
            expect(mockTelenot.mqttHandler.publish).toHaveBeenCalledWith(
                'telenot/alarm/diagnostics/state',
                expect.stringContaining('"isVirtualMode":true'),
                { retain: true },
            )
        })

        it('should handle SYS_DISARMED with virtual state reset', async () => {
            const hexStr = '682c2c687302050200053001e1'
            const hexData = completeFrame(hexStr)

            await socketHandler.parseData(hexStr, hexData)
            await socketHandler.publications.running

            expect(mockVirtualStateHandler.resetVirtualModes).toHaveBeenCalled()
            expect(mockTelenot.mqttHandler.publish).toHaveBeenCalledWith(
                'telenot/alarm/state',
                'disarmed',
                { retain: true },
            )
        })
    })

    describe('parseData for all message types', () => {
        beforeEach(() => {
            config.Connection.mqttConfig = {
                stateTopic: 'telenot/alarm/state',
                diagnosticsTopic: 'telenot/alarm/diagnostics',
            }
        })

        const CONF_ACK = Buffer.from('6802026800020216', 'hex')

        const messageTests = [
            {
                type: 'SEND_NORM',
                hex: '6802026840024216',
                expectedResponse: CONF_ACK,
                publishChecks: [],
            },
            {
                type: 'CONF_ACK',
                hex: '6802026800020216',
                expectedResponse: CONF_ACK,
                publishChecks: [],
            },
            {
                type: 'MP',
                hex: '68ABCD687302FF240000000116',
                expectedResponse: CONF_ACK,
                publishChecks: [],
            },
            {
                type: 'SB',
                hex: '68ABCD687302FF240005000216',
                expectedResponse: CONF_ACK,
                publishChecks: [],
            },
            {
                type: 'ALARM',
                hex: '682c2c6873020502000540',
                expectedResponse: CONF_ACK,
                publishChecks: [
                    {
                        topic: 'telenot/alarm/state',
                        message: 'triggered',
                    },
                    {
                        topic: 'telenot/alarm/diagnostics/alarm',
                        messageIncludes: [{ state: 'triggered' }, { type: 'alarm' }],
                    },
                ],
            },
            {
                type: 'INTRUSION',
                hex: '682c2c687302050201001001',
                expectedResponse: CONF_ACK,
                publishChecks: [
                    {
                        topic: 'telenot/alarm/diagnostics/intrusion',
                        messageIncludes: [{ state: 'triggered' }, { type: 'intrusion' }],
                    },
                ],
            },
            {
                type: 'BATTERY_MALFUNCTION',
                hex: '681a1a687302050200001401',
                expectedResponse: CONF_ACK,
                publishChecks: [
                    {
                        topic: 'telenot/alarm/diagnostics/battery',
                        messageIncludes: ['malfunction'],
                    },
                ],
            },
            {
                type: 'POWER_OUTAGE',
                hex: '681a1a687302050200001501',
                expectedResponse: CONF_ACK,
                publishChecks: [
                    {
                        topic: 'telenot/alarm/diagnostics/power',
                        messageIncludes: ['outage'],
                    },
                ],
            },
            {
                type: 'ALARM (sensor pattern)',
                hex: '68FF12687302050201002b', // Example of sensor alarm pattern
                expectedResponse: CONF_ACK,
                publishChecks: [
                    {
                        topic: 'telenot/alarm/state',
                        message: 'triggered',
                    },
                    {
                        topic: 'telenot/alarm/diagnostics/alarm',
                        messageIncludes: [{ state: 'triggered' }, { type: 'alarm' }],
                    },
                ],
            },
            {
                type: 'SYS_EXT_ARMED',
                hex: '682c2c68730205020005320161',
                expectedResponse: CONF_ACK,
                publishChecks: [
                    {
                        topic: 'telenot/alarm/state',
                        message: 'armed_away',
                    },
                    {
                        topic: 'telenot/alarm/diagnostics/state',
                        messageIncludes: [{ state: 'armed_away' }, { type: 'external' }],
                    },
                ],
            },
            {
                type: 'OPTICAL_FLASHER_MALFUNCTION',
                hex: '681a1a687302050200001301',
                expectedResponse: CONF_ACK,
                publishChecks: [
                    {
                        topic: 'telenot/alarm/diagnostics/flasher',
                        messageIncludes: [{ state: 'malfunction' }],
                    },
                ],
            },
            {
                type: 'HORN_1_MALFUNCTION',
                hex: '681a1a687302050200001101',
                expectedResponse: CONF_ACK,
                publishChecks: [
                    {
                        topic: 'telenot/alarm/diagnostics/horn1',
                        messageIncludes: [{ state: 'malfunction' }],
                    },
                ],
            },
            {
                type: 'HORN_2_MALFUNCTION',
                hex: '681a1a687302050200001201',
                expectedResponse: CONF_ACK,
                publishChecks: [
                    {
                        topic: 'telenot/alarm/diagnostics/horn2',
                        messageIncludes: [{ state: 'malfunction' }],
                    },
                ],
            },
            {
                type: 'COM_FAULT',
                hex: '681a1a687302050200001701',
                expectedResponse: CONF_ACK,
                publishChecks: [
                    {
                        topic: 'telenot/alarm/diagnostics/communication',
                        messageIncludes: [{ state: 'fault' }],
                    },
                ],
            },
            {
                type: 'RESTART',
                hex: '68ABCD687302FF0000FFFF015316',
                expectedResponse: CONF_ACK,
                publishChecks: [
                    {
                        topic: 'telenot/alarm/diagnostics/restart',
                        messageIncludes: [{ state: 'restart' }],
                    },
                ],
            },
        ]

        messageTests.forEach(({ type, hex, expectedResponse, publishChecks }) => {
            it(`should handle ${type} message correctly`, async () => {
                const response = await socketHandler.parseData(hex, completeFrame(hex))
                await socketHandler.publications.running

                expect(response).toEqual(expectedResponse)

                publishChecks.forEach(({ topic, message, messageIncludes }) => {
                    const publishCall = mockTelenot.mqttHandler.publish.mock.calls.find(
                        (call) => call[0] === topic,
                    )

                    expect(publishCall).toBeDefined()

                    if (message) {
                        expect(publishCall[1]).toBe(message)
                    }

                    if (messageIncludes) {
                        const publishedMessage = JSON.parse(publishCall[1])
                        messageIncludes.forEach((include) => {
                            expect(publishedMessage).toMatchObject({
                                ...(typeof include === 'string' ? { state: include } : include),
                                timestamp: expect.any(String),
                            })
                        })
                    }
                })
            })
        })
    })

    it('F03 ignores malformed frames and ACKs fragmented, concatenated valid unknown frames', async () => {
        const frame = completeFrame('68030368998877')
        mockTelenot.mqttHandler.markPanelTraffic = jest.fn()
        const bad = Buffer.from(frame)
        bad[bad.length - 2] ^= 1
        await socketHandler.handleData(
            Buffer.concat([Buffer.from([0, 104, 255, 255, 104]), bad, frame.subarray(0, 5)]),
        )
        expect(mockSocketManager.sendData).not.toHaveBeenCalled()
        expect(mockTelenot.mqttHandler.markPanelTraffic).not.toHaveBeenCalled()
        await socketHandler.handleData(Buffer.concat([frame.subarray(5), frame]))
        expect(mockSocketManager.sendData).toHaveBeenCalledTimes(2)
        expect(mockTelenot.mqttHandler.markPanelTraffic).toHaveBeenCalledTimes(2)
        expect(await socketHandler.parseData('invalid', bad)).toBeNull()
    })

    it('F09 ACKs and processes later frames while MQTT is blocked, with bounded pending publications', async () => {
        let release
        mockTelenot.mqttHandler.publish.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    release = resolve
                }),
        )
        const home = completeFrame('682c2c68730205020005310162')
        const away = completeFrame('682c2c68730205020005320161')
        const first = socketHandler.handleData(home)
        const second = socketHandler.handleData(away)
        await Promise.all([first, second])
        expect(mockSocketManager.sendData).toHaveBeenCalledTimes(2)
        for (let i = 0; i < 1000; i++) await socketHandler.handleData(away)
        expect(socketHandler.publications.pending.size).toBeLessThanOrEqual(2)
        release()
        await socketHandler.publications.running
        expect(
            mockTelenot.mqttHandler.publish.mock.calls
                .filter(([topic]) => topic.endsWith('/state') && !topic.includes('diagnostics'))
                .map(([, value]) => value),
        ).toEqual(['armed_home', 'armed_away'])
    })

    it('F09 stops accepting a burst on overflow and requests transport recovery', async () => {
        mockSocketManager.restartConnection = jest.fn()
        const frame = Buffer.from('6802026840024216', 'hex')
        await socketHandler.handleData(Buffer.concat(Array(1000).fill(frame)))
        expect(mockSocketManager.restartConnection).toHaveBeenCalledTimes(1)
        expect(socketHandler.frames).toHaveLength(0)
        expect(mockSocketManager.sendData).not.toHaveBeenCalled()
    })

    it('F11 discards queued frames and late ACK callbacks on shutdown', async () => {
        let release
        mockSocketManager.sendData.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    release = resolve
                }),
        )
        const frame = completeFrame('682c2c68730205020005320161')
        const processing = socketHandler.handleData(Buffer.concat([frame, frame]))
        socketHandler.close()
        release()
        await processing
        await socketHandler.handleData(frame)
        expect(mockTelenot.mqttHandler.publish).not.toHaveBeenCalled()
        expect(socketHandler.frames).toHaveLength(0)
        expect(mockSocketManager.sendData).toHaveBeenCalledTimes(1)
    })

    describe('handleData', () => {
        it('should handle error when socket is closed', async () => {
            mockSocketManager.getConnectionStatus.mockReturnValue(false)

            await socketHandler.handleData(Buffer.from('test'))

            expect(mockLogger.error).toHaveBeenCalledWith(
                'Attempted to handle data on a closed socket',
            )
            expect(mockSocketManager.sendData).not.toHaveBeenCalled()
        })

        it('should handle error during data processing', async () => {
            const error = new Error('Processing error')
            mockSocketManager.sendData.mockRejectedValue(error)

            await socketHandler.handleData(Buffer.from('6802026840024216', 'hex'))

            expect(mockLogger.error).toHaveBeenCalledWith(`Error handling data: ${error}`)
        })

        describe('Discovery Mode', () => {
            it('should log to discovery when enabled for unknown message', async () => {
                config.Discover = true
                const unknownHex = completeFrame('68030368998877').toString('hex')

                await socketHandler.parseData(unknownHex, Buffer.from(unknownHex, 'hex'))

                expect(mockLogger.discover).toHaveBeenCalledWith('--- Discovery Detection ---')
                expect(mockLogger.discover).toHaveBeenCalledWith(
                    `Unknown Message Type: ${unknownHex}`,
                )
            })

            it('should log warning when discovery disabled for unknown message', async () => {
                config.Discover = false
                const unknownHex = completeFrame('68030368998877').toString('hex')

                await socketHandler.parseData(unknownHex, Buffer.from(unknownHex, 'hex'))

                expect(mockLogger.discover).not.toHaveBeenCalled()
                expect(mockLogger.warn).toHaveBeenCalledWith(`Unknown Message Type: ${unknownHex}`)
            })
        })
    })
})
