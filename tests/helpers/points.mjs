import {addressHex, pointKind} from '../../src/services/native/Protocol.mjs'

// Publisher-only fixtures declare occupied points directly. Sequential single-
// occupied bytes at adjacent bases would assert contradictory unoccupied bits;
// wire occupancy/coherence is tested separately with complete synthetic blocks.
export function addSyntheticPoint(discovery, address, ext, name, nameStatus) {
    discovery.occupancy.coverage.get(ext).set(address, 0)
    discovery.points.set(address, {address, addressHex: addressHex(address), device: 0,
        ext, kind: pointKind(address, ext), name, nameStatus, areas: null, mb: null, rawName: null})
}
