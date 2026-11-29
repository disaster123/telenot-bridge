import {jest, it, expect, afterEach} from '@jest/globals'
import Publisher from '../src/services/native/NativePublisher.mjs'
import Discovery from '../src/services/native/Discovery.mjs'
import Store from '../src/services/native/AddressStateStore.mjs'
import Gate from '../src/services/native/NameTrafficGate.mjs'
const resources = []
afterEach(() => {for (const {p, s} of resources.splice(0)) {p.close(); s.close()} jest.clearAllTimers()})
function setup(address = 7, ext = 0x71) {
    const writes = []
    const mqtt = {isConnected: () => true, connectionEpoch: 1, forgetPublications: jest.fn(),
        queuePublish: jest.fn((topic, value) => writes.push([topic, value])),
        publish: jest.fn(async (topic, value) => {writes.push([topic, value])})}
    const p = new Publisher(mqtt, 'anonymous'); p.ready = true
    const d = new Discovery(); const s = new Store()
    const group = ext === 0x71 ? 'inputs' : 'outputs'
    p.readPrior(JSON.stringify({schema: 1, panel: 'complex400', scope: p.base,
        points: [{address, addressHex: address.toString(16).toUpperCase().padStart(4, '0'), device: 0, ext}],
        scalarPoints: [{address, group}], readablePoints: [{address, group, outcome: 'known', token: `Old__${address.toString(16).toUpperCase().padStart(4, '0')}`}]}))
    const ingest = (base, ext, byte) => d.occupancy.ingest({occupancy: true, device: 0, address: base, ext, bits: Buffer.from([byte])})
    const run = async () => {p.snapshot(d, s, true); for (let n = 0; n < 10 && p.cleaning; n++) await p.cleaning}
    const clears = () => writes.filter(([, value]) => Buffer.isBuffer(value)).map(([topic]) => topic)
    const result = {p, d, s, mqtt, writes, ingest, run, clears}
    resources.push(result); return result
}
it('F3 clears only explicitly observed unoccupied historical profiles after completed partial collection', async () => {
    const {p, d, ingest, run, clears} = setup()
    ingest(0, 0x71, 255)
    await run()
    expect(clears()).toEqual([]) // Collection still open.
    d.finishOccupancy(); d.phase = 'complete'
    await run()
    expect(d.occupancy.authoritative).toBe(false)
    expect(clears()).toContain(`${p.base}/points/0007/state`)
    expect(clears()).toContain(`${p.base}/inputs/0007/state`)
    expect(clears()).toContain(`${p.base}/Lesbar/Meldegruppen/Old__0007`)
    expect(p.inventory.cleanupAddresses).toEqual([])
})
it('F3 preserves unobserved addresses and conflicting bits even if another address is proven empty', async () => {
    const {p, d, ingest, run, clears} = setup()
    ingest(8, 0x71, 255)
    d.finishOccupancy(); d.phase = 'complete'; await run()
    expect(clears()).toEqual([])
    expect(p.inventory.cleanupAddresses).toContain(7)
    ingest(0, 0x71, 127); ingest(0, 0x71, 255)
    await run()
    expect(d.points.get(7)).toMatchObject({occupancyConflict: true, name: null, nameStatus: 'unsupported'})
    expect(clears()).toEqual([])
    expect(d.occupancy.unoccupied(7, 0x71)).toBe(false)
})
it('F3 namespace-specific scalar/readable retirement never tombstones a current JSON counterpart', async () => {
    const {p, d, ingest, run, clears} = setup(0x510)
    ingest(0x510, 0x71, 255)
    ingest(0x510, 0x72, 254)
    Object.assign(d.points.get(0x510), {name: 'Current', nameStatus: 'known'})
    d.finishOccupancy(); d.phase = 'complete'; await run()
    expect(clears()).toContain(`${p.base}/inputs/0510/state`)
    expect(clears()).not.toContain(`${p.base}/points/0510/state`)
    expect(clears().some(topic => topic.includes('/outputs/'))).toBe(false)
    expect(p.inventory.scalarPoints).toEqual([{address: 0x510, group: 'outputs'}])
})
it('F3 ambiguous old JSON needs both relevant namespaces while each known old scalar may retire separately', async () => {
    const {p, d, ingest, run, clears} = setup(0x510)
    p.unscopedAddresses.add(0x510)
    ingest(0x510, 0x71, 255)
    d.finishOccupancy(); d.phase = 'complete'; await run()
    expect(clears()).not.toContain(`${p.base}/points/0510/state`)
    expect(clears()).toContain(`${p.base}/inputs/0510/state`)
    ingest(0x510, 0x72, 255); await run()
    expect(clears()).toContain(`${p.base}/points/0510/state`)
})
it('F6 contradictions are sticky, invalidate metadata/state and cannot permanently block safe names', async () => {
    const {p, d, s, ingest, run, mqtt} = setup()
    ingest(0, 0x71, 127)
    Object.assign(d.points.get(7), {name: 'Anonymous', nameStatus: 'known', rawName: '41'})
    ingest(0, 0x71, 255); ingest(0, 0x71, 127)
    ingest(8, 0x71, 254)
    d.finishOccupancy()
    expect(d.names).toEqual([8])
    s.ingest({kind: 'data', records: [{kind: 'block', device: 0, address: 0, ext: 1, bits: Buffer.from([0, 0])},
        {kind: 'block', device: 0, address: 0x500, ext: 2, bits: Buffer.from([255])}]})
    await run()
    const point = mqtt.queuePublish.mock.calls.filter(([topic]) => topic === `${p.base}/points/0007/state`).at(-1)
    expect(JSON.parse(point[1])).toMatchObject({valid: false, state: null, name: null, nameStatus: 'unsupported', rawName: null})
    const gate = new Gate(s)
    expect(gate.coverage(d, Date.now()).inputs.required).toBe(1)
    expect(gate.allow(d, Date.now())).toBe(true)
    expect(d.occupancy.unoccupied(7, 0x71)).toBe(false)
})
it('F3 interrupted tombstones retain namespace proof knowledge and reset aborts pending old cleanup', async () => {
    const {p, d, mqtt, ingest, run, clears} = setup()
    ingest(0, 0x71, 255); d.finishOccupancy(); d.phase = 'complete'
    mqtt.publish.mockImplementation(async (topic, value) => {if (Buffer.isBuffer(value)) throw new Error('temporary')})
    await run()
    expect(p.inventory.pointProfiles).toContainEqual({address: 7, ext: 0x71})
    expect(p.inventory.cleanupAddresses).toContain(7)
    p.invalidate(2)
    mqtt.publish.mockResolvedValue()
    await jest.advanceTimersByTimeAsync(10000)
    expect(clears()).toEqual([])
})
