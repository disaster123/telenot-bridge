import { addressHex, pointKind } from './Protocol.mjs'

const LABELS = new Map([[0x530, 'disarmed'], [0x531, 'armed_home'], [0x532, 'armed_away'],
    [0x533, 'alarm'], [0x535, 'ready_home'], [0x536, 'ready_away']])

export function outputGroup(address) {
    if (address < 0x500 || address >= 0x780) {
        return null
    }
    if (address >= 0x570 && address <= 0x5ef) {
        return 'reporting_areas'
    }
    if (address >= 0x5f0 && address <= 0x66f) {
        return 'reporting_area_bypasses'
    }
    if (address >= 0x530 && address <= 0x537) {
        return 'security_areas'
    }
    return address >= 0x538 && address <= 0x56f ? 'system_status' : 'outputs'
}

export function scalarProfile(point) {
    if (point.device !== 0 || point.kind !== pointKind(point.address, point.ext)) {
        return null
    }
    const group = point.ext === 0x71 ? 'inputs' : point.ext === 0x72 ? outputGroup(point.address) : null
    return group ? { address: point.address, group } : null
}

// Retained journals contain only validated protocol-derived address/group pairs,
// never caller-supplied topic strings, names or dynamic state.
export function validScalarProfile(profile) {
    return profile && Number.isInteger(profile.address) && profile.address >= 0 && profile.address <= 65535 &&
        (profile.group === 'inputs' || profile.group === outputGroup(profile.address))
        && typeof profile.group === 'string'
}

export function profileKey(profile) {
    return `${profile.group}:${profile.address}`
}

export function scalarPrefix(profile) {
    return `${profile.group}/${addressHex(profile.address)}`
}

export function scalarFields(profile) {
    const fields = ['name', 'name_status', 'state', 'valid']
    if (profile.group === 'reporting_areas') {
        fields.push('disabled', 'disabled_valid')
    } else if (profile.group === 'security_areas') {
        fields.push('area', 'status_label')
    }
    return fields
}

export function reportingAreaBypass(point, points) {
    if (!point || point.occupancyConflict || scalarProfile(point)?.group !== 'reporting_areas') {
        return null
    }
    const bypass = points.get(point.address + 0x80)
    return bypass && !bypass.occupancyConflict && scalarProfile(bypass)?.group === 'reporting_area_bypasses' ? bypass : null
}

export function scalarValues(point, value, points, store) {
    const profile = scalarProfile(point)
    if (!profile) {
        return null
    }
    const result = { name: point.name || 'UNKNOWN', name_status: point.nameStatus,
        state: value.valid ? value.state : 'UNKNOWN', valid: String(value.valid) }
    if (profile.group === 'security_areas') {
        result.area = '1'
        result.status_label = LABELS.get(point.address) ?? 'UNKNOWN'
    } else if (profile.group === 'reporting_areas') {
        const bypass = reportingAreaBypass(point, points)
        const disabled = bypass ? store.get(bypass.address, 2) : null
        result.disabled = disabled?.valid ? disabled.state : 'UNKNOWN'
        result.disabled_valid = String(disabled?.valid === true)
    }
    return { profile, values: result }
}
