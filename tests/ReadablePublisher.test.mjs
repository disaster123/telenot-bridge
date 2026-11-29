import {addSyntheticPoint} from './helpers/points.mjs'
import { jest, describe, it, expect, afterEach } from '@jest/globals'
import Publisher from '../src/services/native/NativePublisher.mjs'
import Discovery from '../src/services/native/Discovery.mjs'
import Store from '../src/services/native/AddressStateStore.mjs'
import { readableProfile, readableKey, MAX_READABLE_POINTS } from '../src/services/native/ReadablePoints.mjs'
const resources = []
afterEach(() => {for (const {p, s} of resources.splice(0)) {p.close(); s.close()} jest.clearAllTimers()})
function setup() {
    const writes = []
    const mqtt = {connected: true, connectionEpoch: 0,
        queuePublish: jest.fn((topic, value, options) => writes.push({topic, value, options, queued: true})),
        publish: jest.fn(async (topic, value, options) => {writes.push({topic, value, options, queued: false})}),
        isConnected: () => mqtt.connected, forgetPublications: jest.fn(), subscribe: jest.fn().mockResolvedValue(),
        onMessage: jest.fn(), removeMessageListener: jest.fn(),
        onConnected: jest.fn(cb => {mqtt.reconnect = cb; return () => {}})}
    const diagnose = jest.fn()
    const p = new Publisher(mqtt, 'anonymous', {diagnose})
    p.ready = true // Isolated publication tests start after successful journal recovery.
    const d = new Discovery()
    const s = new Store()
    const add = (address = 7, ext = 0x71, name = 'Kontakt Küche', nameStatus = 'known') => {
        addSyntheticPoint(d, address, ext, name, nameStatus)
    }
    const status = (address = 7, ext = 1, bit = 254) => s.ingest({kind: 'data', records: [
        {kind: 'block', address, ext, device: 0, bits: Buffer.from([bit])}]})
    const snapshot = async () => {p.snapshot(d, s, true); await settle(p)}
    const latest = suffix => writes.filter(w => w.topic === `${p.base}/${suffix}`).at(-1)?.value
    const clears = () => writes.filter(w => Buffer.isBuffer(w.value) && w.value.length === 0)
    const result = {p, d, s, mqtt, diagnose, writes, add, status, snapshot, latest, clears}
    resources.push(result)
    return result
}
async function settle(p) {
    for (let i = 0; i < 20; i++) {
        if (!p.cleaning) return
        await p.cleaning
    }
    throw new Error('Cleanup failed to settle')
}
const prior = profiles => JSON.stringify({schema: 1, panel: 'complex400', scope: 'anonymous/native',
    points: [], cleanupAddresses: [], readablePoints: profiles})
describe('AP13 readable source projection', () => {
    it('automatically emits names-first scalar leaves, preserves technical data and deduplicates updates', async () => {
        const {p, s, add, status, snapshot, latest, mqtt} = setup()
        add()
        add(8)
        add(0x510, 0x72, 'Licht')
        status(7, 1, 254)
        status(0x510, 2, 255)
        await snapshot()
        expect(latest('Lesbar/Meldegruppen/Kontakt_Küche__0007')).toBe('ON')
        expect(latest('Lesbar/Meldegruppen/Kontakt_Küche__0008')).toBe('OFF')
        expect(latest('Lesbar/Ausgänge/Licht__0510')).toBe('OFF')
        expect(JSON.parse(latest('points/0007/state'))).toMatchObject({name: 'Kontakt Küche', state: 'ON', valid: true})
        expect(latest('inputs/0007/name')).toBe('Kontakt Küche')
        const readable = mqtt.queuePublish.mock.calls.filter(([t]) => t.includes('/Lesbar/'))
        expect(readable.every(([, value, opts]) => ['ON', 'OFF', 'UNKNOWN'].includes(value) &&
            opts.qos === 1 && opts.retain && opts.payloadFormat === 'scalar')).toBe(true)
        const count = mqtt.queuePublish.mock.calls.length
        await snapshot()
        expect(mqtt.queuePublish).toHaveBeenCalledTimes(count)
        s.reset()
        await snapshot()
        expect(latest('Lesbar/Meldegruppen/Kontakt_Küche__0007')).toBe('UNKNOWN')
        expect(p.readablePoints.size).toBe(3)
    })
    it('never creates pending-name paths and distinguishes final blank/timeout/error outcomes', async () => {
        const {add, status, snapshot, latest, writes} = setup()
        add(7, 0x71, null, 'pending')
        add(8, 0x71, null, 'blank')
        add(9, 0x71, null, 'timeout')
        add(10, 0x71, null, 'error')
        status(7, 1, 255)
        await snapshot()
        expect(writes.some(w => w.topic.includes('/Lesbar/') && w.topic.endsWith('__0007'))).toBe(false)
        expect(latest('Lesbar/Unbenannt/Meldegruppen/Leerer_Text__0008')).toBe('OFF')
        expect(latest('Lesbar/Unbenannt/Meldegruppen/Text_Timeout__0009')).toBe('OFF')
        expect(latest('Lesbar/Unbenannt/Meldegruppen/Textfehler__000A')).toBe('OFF')
        add(7, 0x71, 'Fenster')
        await snapshot()
        expect(latest('Lesbar/Meldegruppen/Fenster__0007')).toBe('OFF')
        expect(writes.some(w => w.topic.includes('/Unbenannt/') && w.topic.endsWith('__0007'))).toBe(false)
    })
    it('uses the same independently valid reporting/bypass source and only verified area-1 status labels', async () => {
        const {d, s, add, status, snapshot, latest, writes} = setup()
        add(0x570, 0x72, 'Bereich')
        add(0x5f0, 0x72, 'Andere Bezeichnung')
        for (const a of [0x530, 0x531, 0x533, 0x534, 0x537, 0x538]) add(a, 0x72, 'Kein Bereichsname')
        d.finishOccupancy()
        status(0x570, 2, 255)
        status(0x530, 2, 254)
        await snapshot()
        expect(latest('Lesbar/Meldebereiche/Bereich__0570/Zustand')).toBe('OFF')
        expect(latest('Lesbar/Meldebereiche/Bereich__0570/Gesperrt')).toBe('UNKNOWN')
        expect(latest('Lesbar/Sicherungsbereiche/Bereich_1/Unscharf__0530')).toBe('ON')
        expect(latest('Lesbar/Sicherungsbereiche/Bereich_1/Intern_scharf__0531')).toBe('OFF')
        expect(writes.some(w => w.topic.includes('/Lesbar/') && /__(0534|0537|0538)$/.test(w.topic))).toBe(false)
        status(0x5f0, 2, 254)
        await snapshot()
        expect(latest('Lesbar/Meldebereiche/Bereich__0570/Gesperrt')).toBe('ON')
        expect(latest('Lesbar/Meldebereiche/Sperrstatus/Andere_Bezeichnung__05F0')).toBeUndefined()
        expect(latest('reporting_area_bypasses/05F0/name')).toBe('Andere Bezeichnung')
        expect(latest('reporting_area_bypasses/05F0/state')).toBe('ON')
        s.reset()
        status(0x5f0, 2, 255)
        await snapshot()
        expect(latest('Lesbar/Meldebereiche/Bereich__0570/Zustand')).toBe('UNKNOWN')
        expect(latest('Lesbar/Meldebereiche/Bereich__0570/Gesperrt')).toBe('OFF')
    })
    it('keeps all published readable leaves distinct from folder prefixes and journal capacity bounded', async () => {
        const {p, add, status, snapshot, writes, diagnose} = setup()
        for (const [a, ext, name] of [[7, 0x71, 'Zustand'], [8, 0x71, 'Zustand.extra'],
            [0x570, 0x72, 'Sperrstatus'], [0x5f0, 0x72, 'Sperrstatus']]) add(a, ext, name)
        status()
        await snapshot()
        const topics = [...new Set(writes.filter(w => w.topic.includes('/Lesbar/')).map(w => w.topic))]
        expect(topics.some(t => topics.some(other => other.startsWith(`${t}/`)))).toBe(false)
        Object.defineProperty(p.readablePoints, 'size', {get: () => MAX_READABLE_POINTS})
        add(9, 0x71, 'Weiterer Kontakt')
        await snapshot()
        expect(diagnose).toHaveBeenCalledWith('readable-journal-limit')
        expect(writes.some(w => w.topic.endsWith('/Lesbar/Meldegruppen/Weiterer_Kontakt__0009'))).toBe(false)
        expect(writes.some(w => w.topic.endsWith('/points/0009/state'))).toBe(true)
    })
})
describe('AP13 readable rename and retained lifecycle', () => {
    it('migrates area-1 folders on corroborated names and retains the fallback for ambiguous text', async () => {
        const first = setup()
        const path = (folder, leaf) => `Lesbar/Sicherungsbereiche/${folder}/${leaf}`
        const leaves = ['Unscharf__0530', 'Intern_scharf__0531']
        const fallback = leaf => path('Bereich_1', leaf)
        const named = leaf => path('Test_Zone__0001', leaf)
        const addAreaStatus = ({add, d}, address, name) => {
            add(address, 0x72, name, name ? 'known' : 'pending')
            if (name) { d.points.get(address).areaDevice = 1 }
        }
        addAreaStatus(first, 0x530, 'Test / Zone')
        addAreaStatus(first, 0x531, null)
        addAreaStatus(first, 0x534, 'Unverified bit')
        first.d.finishOccupancy()
        first.status(0x530, 2, 254)
        await first.snapshot()
        expect(first.latest(fallback(leaves[0]))).toBe('ON')
        expect(first.latest(named(leaves[0]))).toBeUndefined()
        addAreaStatus(first, 0x531, 'Test / Zone')
        await first.snapshot()
        expect(leaves.map(leaf => first.latest(named(leaf)))).toEqual(['ON', 'OFF'])
        expect(first.clears().map(w => w.topic).sort()).toEqual(leaves.map(leaf => `${first.p.base}/${fallback(leaf)}`).sort())
        expect(first.latest('security_areas/0530/name')).toBe('Test / Zone')

        const next = setup()
        expect(next.p.readPrior(JSON.stringify(first.p.inventory))).toBe(true)
        addAreaStatus(next, 0x530, 'Test / Zone')
        addAreaStatus(next, 0x531, null)
        next.d.finishOccupancy()
        next.status(0x530, 2, 254)
        await next.snapshot()
        expect(next.latest(named(leaves[0]))).toBe('UNKNOWN')
        expect(next.clears()).toHaveLength(0)
        addAreaStatus(next, 0x531, 'Test . Zone') // Same sanitized result, different source text.
        await next.snapshot()
        expect(leaves.map(leaf => next.latest(fallback(leaf)))).toEqual(['ON', 'OFF'])
        expect(next.clears().map(w => w.topic).sort()).toEqual(leaves.map(leaf => `${next.p.base}/${named(leaf)}`).sort())
    })

    it('retires only the exact old bypass leaf after the paired Gesperrt ACK and restores independent projection if pairing is lost', async () => {
        const {p, d, add, status, snapshot, latest, clears, writes} = setup()
        const old = 'Lesbar/Meldebereiche/Sperrstatus/Eigener_Text__05F0'
        const paired = 'Lesbar/Meldebereiche/Meldung__0570/Gesperrt'
        add(0x570, 0x72, null, 'pending')
        add(0x5f0, 0x72, 'Eigener Text')
        add(0x5f1, 0x72, 'Meldung') // Same name as the area, wrong address.
        status(0x5f0, 2, 252)
        d.finishOccupancy()
        await snapshot()
        expect(latest(old)).toBe('ON')
        add(0x570, 0x72, 'Meldung')
        await snapshot()
        expect(clears().map(w => w.topic)).toEqual([`${p.base}/${old}`])
        expect(writes.findIndex(w => !w.queued && w.topic === `${p.base}/${paired}` && w.value === 'ON'))
            .toBeLessThan(writes.indexOf(clears()[0]))
        expect(latest('Lesbar/Meldebereiche/Sperrstatus/Meldung__05F1')).toBe('ON')
        expect(latest('reporting_area_bypasses/05F0/state')).toBe('ON')
        Object.assign(d.points.get(0x570), {occupancyConflict: true, nameStatus: 'unsupported'})
        await snapshot()
        expect(latest(old)).toBe('ON')
        expect(clears()).toHaveLength(1)
    })
    it('ACKs journal and replacement before rename clears, preserving technical/missing topics on a partial scan', async () => {
        const {p, d, add, status, snapshot, clears, writes, mqtt} = setup()
        add(7, 0x71, 'Alter Name')
        status()
        await snapshot()
        p.remembered.add(9) // Missing address, no authoritative proof of deletion.
        d.points.get(7).name = 'Neuer Name'
        await snapshot()
        await settle(p)
        const old = `${p.base}/Lesbar/Meldegruppen/Alter_Name__0007`
        const replacement = `${p.base}/Lesbar/Meldegruppen/Neuer_Name__0007`
        expect(clears().map(w => w.topic)).toEqual([old])
        const clearIndex = writes.findIndex(w => Buffer.isBuffer(w.value))
        expect(writes.findIndex(w => !w.queued && w.topic.endsWith('/inventory') && JSON.parse(w.value).readablePoints.length === 2)).toBeLessThan(clearIndex)
        expect(writes.findIndex(w => !w.queued && w.topic === replacement && w.value === 'ON')).toBeLessThan(clearIndex)
        expect(p.inventory.cleanupAddresses).toEqual([9])
        expect(p.inventory.readablePoints).toHaveLength(1)
        expect(mqtt.forgetPublications).toHaveBeenCalledWith(old, true)
        expect(p.last.has(old)).toBe(false)
        expect(p.authoritative).toBe(false)
    })
    it('does not churn paths for same-address sanitization collisions or scalar changes', async () => {
        const {p, d, add, status, snapshot, clears, writes} = setup()
        add(7, 0x71, 'Tür.Küche')
        status()
        await snapshot()
        d.points.get(7).name = 'Tür/Küche'
        await snapshot()
        await settle(p)
        expect(p.readablePoints.size).toBe(1)
        expect(clears()).toHaveLength(0)
        expect(writes.filter(w => w.topic.endsWith('/Lesbar/Meldegruppen/Tür_Küche__0007'))).toHaveLength(1)
    })
    it('invalidates missing paths but never deletes them without authoritative occupancy', async () => {
        const {p, d, s, add, status, snapshot, latest, clears} = setup()
        add()
        status()
        await snapshot()
        p.invalidate(1)
        d.reset()
        s.reset()
        d.phase = 'complete'
    d.occupancy.closed = true
        await snapshot()
        await settle(p)
        expect(latest('Lesbar/Meldegruppen/Kontakt_Küche__0007')).toBe('UNKNOWN')
        expect(clears()).toHaveLength(0)
        expect(p.inventory.readablePoints).toHaveLength(1)
        d.occupancy.closed = true
    Object.defineProperty(d.occupancy, 'authoritative', {get: () => true})
        await snapshot()
        await settle(p)
        expect(clears().some(w => w.topic.endsWith('/Lesbar/Meldegruppen/Kontakt_Küche__0007'))).toBe(true)
        expect(p.inventory.readablePoints).toEqual([])
    })
    it('retains rename cleanup knowledge across failed tombstones and a new process', async () => {
        const first = setup()
        first.add(7, 0x71, 'Alt')
        first.status()
        await first.snapshot()
        first.d.points.get(7).name = 'Neu'
        first.mqtt.publish.mockImplementation(async (topic, value, options) => {
            first.writes.push({topic, value, options})
            if (Buffer.isBuffer(value)) throw new Error('interrupted')
        })
        await first.snapshot()
        await settle(first.p)
        expect(first.p.inventory.readablePoints).toHaveLength(2)
        const next = setup()
        next.p.readPrior(JSON.stringify(first.p.inventory))
        expect(next.latest('Lesbar/Meldegruppen/Alt__0007')).toBe('UNKNOWN')
        expect(next.latest('Lesbar/Meldegruppen/Neu__0007')).toBe('UNKNOWN')
        next.add(7, 0x71, 'Neu')
        next.status()
        await next.snapshot()
        await settle(next.p)
        expect(next.clears().map(w => w.topic)).toEqual([`${next.p.base}/Lesbar/Meldegruppen/Alt__0007`])
        expect(next.p.inventory.readablePoints).toHaveLength(1)
        expect(next.latest('Lesbar/Meldegruppen/Neu__0007')).toBe('ON')
    })
    it('does not allocate transient readable states before the retained inventory read finishes', async () => {
        const {p, add, status, snapshot, latest, writes} = setup()
        p.start()
        add(7, 0x71, 'Neu')
        status()
        await snapshot()
        expect(writes.some(w => w.topic.includes('/Lesbar/'))).toBe(false)
        const old = readableProfile({address: 7, ext: 0x71, device: 0, kind: 'input', name: 'Alt', nameStatus: 'known'})
        p.receiveInventory(`${p.base}/inventory`, prior([old]), {retain: true})
        for (let i = 0; i < 10; i++) await Promise.resolve()
        p.receiveInventory(`${p.base}/_recovery`, p.recovery.token, {retain: false})
        await settle(p)
        expect(latest('Lesbar/Meldegruppen/Neu__0007')).toBe('ON')
        expect(p.inventory.readablePoints.map(readableKey)).toEqual(['Lesbar/Meldegruppen/Neu__0007'])
    })
    it('rejects out-of-scope and injected retained readable journals without publishing or cleanup', async () => {
        const {p, writes} = setup()
        const valid = {address: 7, group: 'inputs', outcome: 'known', token: 'Kontakt__0007'}
        const security = {address: 0x530, group: 'security_areas', outcome: 'protocol', token: 'Unscharf__0530'}
        for (const entry of [{...valid, token: '../../points/0007/state'}, {...valid, token: 'Other__0008'},
            {...valid, group: 'outputs'}, {...security, areaFolder: '../Other__0001'},
            {...security, areaFolder: 'Other__0002'}, {...valid, areaFolder: 'Other__0001'}]) {
            p.readPrior(prior([entry]))
        }
        p.readPrior(JSON.stringify({schema: 1, panel: 'complex400', scope: 'other/native', points: [], readablePoints: [valid]}))
        expect(p.readablePoints.size).toBe(0)
        expect(p.remembered.size).toBe(0)
        expect(writes).toHaveLength(0)
    })
    it('aborts rename cleanup on reset and replays only unknown old paths', async () => {
        const {p, d, add, status, snapshot, latest, clears, mqtt} = setup()
        add(7, 0x71, 'Alt')
        status()
        await snapshot()
        let release
        mqtt.publish.mockImplementationOnce(() => new Promise(resolve => {release = resolve}))
        d.points.get(7).name = 'Neu'
        const initiating = snapshot()
        const running = p.cleaning
        p.invalidate(1)
        release()
        await running
        await initiating
        expect(clears()).toHaveLength(0)
        expect(latest('Lesbar/Meldegruppen/Alt__0007')).toBe('UNKNOWN')
        expect(latest('Lesbar/Meldegruppen/Neu__0007')).toBeUndefined()
        expect(p.inventory.readablePoints).toHaveLength(2)
    })
})

it('AP13 defers stale/missing names on startup and preserves the partial journal through a generation reset', async () => {
    const {p, d, s, add, status, snapshot, latest, clears} = setup()
    add(7, 0x71, 'Alt')
    status()
    await snapshot()
    const before = JSON.stringify(p.inventory)
    p.invalidate(1)
    d.reset()
    s.reset()
    add(7, 0x71, null, 'pending')
    await snapshot()
    expect(latest('Lesbar/Meldegruppen/Alt__0007')).toBe('UNKNOWN')
    expect(clears()).toHaveLength(0)
    const next = setup()
    next.p.readPrior(before)
    expect(next.latest('Lesbar/Meldegruppen/Alt__0007')).toBe('UNKNOWN')
    next.add(7, 0x71, null, 'timeout')
    next.status(7, 1, 255)
    await next.snapshot()
    await settle(next.p)
    expect(next.latest('Lesbar/Unbenannt/Meldegruppen/Text_Timeout__0007')).toBe('OFF')
    expect(next.clears().map(w => w.topic)).toEqual([`${next.p.base}/Lesbar/Meldegruppen/Alt__0007`])
})

it('AP13 persists creation knowledge before the first leaf and uses the latest source after a delayed ACK', async () => {
    const {p, add, status, snapshot, latest, writes, mqtt} = setup()
    add()
    status()
    let release
    mqtt.publish.mockImplementationOnce((topic, value, options) => {
        writes.push({topic, value, options, queued: false})
        return new Promise(resolve => {release = resolve})
    })
    const publishing = snapshot()
    expect(writes.some(w => w.topic.includes('/Lesbar/'))).toBe(false)
    status(7, 1, 255) // Changed while the metadata ACK is pending.
    release()
    await publishing
    expect(latest('Lesbar/Meldegruppen/Kontakt_Küche__0007')).toBe('OFF')
    expect(mqtt.publish).toHaveBeenCalledTimes(1)
    expect(p.readableDurable.size).toBe(1)
})

it('AP13 does not clear a path that becomes current again while a replacement ACK is pending', async () => {
    const {p, d, add, status, snapshot, clears, mqtt, writes} = setup()
    add(7, 0x71, 'Alt')
    status()
    await snapshot()
    let release
    let hold = true
    mqtt.publish.mockImplementation((topic, value, options) => {
        writes.push({topic, value, options, queued: false})
        if (topic.endsWith('/Lesbar/Meldegruppen/Neu__0007') && hold) {
            hold = false
            return new Promise(resolve => {release = resolve})
        }
        return Promise.resolve()
    })
    d.points.get(7).name = 'Neu'
    const renaming = snapshot()
    for (let n = 0; n < 10 && !release; n++) await Promise.resolve()
    expect(release).toEqual(expect.any(Function))
    d.points.get(7).name = 'Alt' // Metadata mutates before the next publication tick.
    release()
    await renaming
    expect(clears()).toHaveLength(0)
    await snapshot()
    expect(clears().map(w => w.topic)).toEqual([`${p.base}/Lesbar/Meldegruppen/Neu__0007`])
    expect(p.inventory.readablePoints.map(profile => profile.token)).toEqual(['Alt__0007'])
})
