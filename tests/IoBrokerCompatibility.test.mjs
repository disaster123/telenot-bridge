import {readFileSync} from 'node:fs'
import {runInNewContext} from 'node:vm'
import {expect, it, jest} from '@jest/globals'

const source = 'mqtt.2.example.bridge.'
const target = 'mqtt.3.example.legacy.'
const eventBase = source + 'native.events.security_areas.0001.'
const legacy = target + 'ExampleSecurityArea.'
const online = source + 'status'
const native = source + 'native.status'
const state = (val, options = {}) => ({val, ack: true, q: 0, ...options})
const point = (value, generation = 2, valid = true) => state(JSON.stringify({state: value, generation, valid}))
const pointId = address => source + 'native.points.' + address + '.state'
const contact = target + 'TelenotReportingArea.ExampleContact.status'
const bypass = target + 'TelenotReportingArea.ExampleContact.disable'
const input = target + 'TelenotReportingGroup.ExampleInput.status'
const clear = {
    area: '0001', event_id: 'a'.repeat(64), alarm_contact: 'Example contact',
    alarm_set_clear: 'OFF', alarm_datetime: '2005-03-08T10:16:51',
}

it('updates cyclic quality and applies clear actions only to new live deliveries', async () => {
    const script = readFileSync(new URL('../examples/iobroker-openhab-compatibility.js', import.meta.url), 'utf8')
    const subscriptions = new Map()
    const states = new Map([
        [online, state('online')], [native, state({live: true, scanComplete: false, generation: 2})],
        [eventBase + 'alarm_event', state(JSON.stringify(clear))],
        [eventBase + 'alarm_clear_live', state(JSON.stringify({...clear, received_at_ms: Date.now() - 1}))],
        [contact, state('CLOSED')], [bypass, state(false, {ack: false})],
    ])
    const writes = jest.fn()
    const cyclicWrites = jest.fn(async (id, next) => states.set(id, next))
    const interval = jest.fn()
    const readState = async id => {
        if (!states.has(id)) throw new Error('State absent')
        return states.get(id)
    }
    const read = jest.fn(readState)
    runInNewContext(script, {
        Date, setInterval: interval, setState: writes, setStateAsync: cyclicWrites, log: jest.fn(),
        on: ({id}, callback) => subscriptions.set(id, callback),
        getStateAsync: read,
    })
    const update = (id, next) => {
        states.set(id, next)
        subscriptions.get(id)({state: next})
    }
    const tick = () => jest.advanceTimersByTimeAsync(1)
    await tick()
    expect(writes.mock.calls).toEqual([
        [legacy + 'AlarmContact.status', 'Example contact', true],
        [legacy + 'AlarmSetClear.status', 'OFF', true],
    ])
    expect(cyclicWrites.mock.calls).toEqual([
        [contact, state('CLOSED', {q: 0x02})],
        [bypass, state(false, {ack: false, q: 0x02})],
    ])
    writes.mockClear()

    update(pointId('05A4'), point('ON'))
    update(pointId('0624'), point('ON'))
    update(pointId('0042'), point('ON'))
    update(pointId('0530'), point('ON'))
    await tick()
    expect(states.get(contact)).toEqual(state('OPEN'))
    expect(states.get(bypass)).toEqual(state('ON'))
    expect(states.get(input)).toEqual(state('OPEN'))
    expect(states.get(legacy + 'ExampleDisarm.status')).toEqual(state('ON'))
    expect(states.get(legacy + 'ExampleDisarmed.status')).toEqual(state('ON'))

    update(pointId('05A4'), point('OFF', 1))
    update(pointId('0042'), point('OFF', 2, false))
    update(pointId('0624'), {...point('OFF'), q: 1})
    update(pointId('0530'), {...point('OFF'), ack: false})
    await tick()
    expect(states.get(contact)).toEqual(state('OPEN', {q: 0x02}))
    expect(states.get(bypass)).toEqual(state('ON', {q: 0x02}))
    expect(states.get(input)).toEqual(state('OPEN', {q: 0x02}))
    expect(states.get(legacy + 'ExampleDisarm.status')).toEqual(state('ON', {q: 0x02}))
    expect(states.get(legacy + 'ExampleDisarmed.status')).toEqual(state('ON', {q: 0x02}))

    const [refresh, intervalMs] = interval.mock.calls[0]
    expect(intervalMs).toBe(300000)
    states.set(pointId('0530'), point('OFF'))
    refresh()
    await tick()
    expect(states.get(legacy + 'ExampleDisarmed.status')).toEqual(state('OFF'))
    expect(writes).not.toHaveBeenCalled()

    let finishPointRead
    read.mockImplementationOnce(id => Promise.resolve(states.get(id)))
        .mockImplementationOnce(id => Promise.resolve(states.get(id)))
        .mockImplementationOnce(() => new Promise(resolve => {finishPointRead = resolve}))
    cyclicWrites.mockClear()
    update(pointId('05A4'), point('OFF'))
    update(online, state('offline'))
    finishPointRead(point('OFF'))
    await tick()
    expect(cyclicWrites.mock.calls.every(([, next]) => next.q === 0x02)).toBe(true)
    expect(states.get(contact)).toEqual(state('OPEN', {q: 0x02}))
    expect(states.get(legacy + 'ExampleDisarmed.status')).toEqual(state('OFF', {q: 0x02}))
    update(online, state('online'))
    update(native, state({live: false, generation: 2}))
    await tick()
    expect(states.get(contact)).toEqual(state('OPEN', {q: 0x02}))
    update(native, state({live: true, generation: 2}))
    await tick()
    expect(states.get(contact)).toEqual(state('CLOSED'))

    let finishDestinationRead
    read.mockImplementation(id => id === contact
        ? new Promise(resolve => {finishDestinationRead = resolve}) : readState(id))
    update(online, state('offline'))
    await tick()
    cyclicWrites.mockClear()
    update(online, state('online'))
    finishDestinationRead(state('CLOSED'))
    read.mockImplementation(readState)
    await tick()
    expect(cyclicWrites.mock.calls.filter(([id]) => id === contact)).toEqual([[contact, state('CLOSED')]])

    const set = {...clear, event_id: 'b'.repeat(64), alarm_set_clear: 'ON'}
    update(eventBase + 'alarm_event', state(JSON.stringify(set)))
    update(eventBase + 'alarm_event', state(JSON.stringify(clear)))
    update(eventBase + 'alarm_clear_live', state({...clear, received_at_ms: Date.now() - 10001}))
    expect(writes.mock.calls.map(([id]) => id)).toEqual([
        legacy + 'AlarmContact.status', legacy + 'AlarmSetClear.status',
        legacy + 'AlarmContact.status', legacy + 'AlarmSetClear.status',
    ])
    const live = state({...clear, received_at_ms: Date.now()})
    update(eventBase + 'alarm_clear_live', live)
    update(eventBase + 'alarm_clear_live', live)
    expect(writes.mock.calls.filter(([id]) => id === legacy + 'Resetalarm.status')).toEqual([
        [legacy + 'Resetalarm.status', 'OFF', true],
    ])
})
