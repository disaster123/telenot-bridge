import { addressHex } from './Protocol.mjs'
import { scalarProfile, validScalarProfile } from './ScalarPoints.mjs'

export const MAX_READABLE_POINTS = 131072
const GROUPS = new Map([['inputs', 'Meldegruppen'], ['outputs', 'Ausgänge'],
    ['reporting_areas', 'Meldebereiche'], ['reporting_area_bypasses', 'Meldebereiche/Sperrstatus']])
const OUTCOMES = new Map([['blank', 'Leerer_Text'], ['timeout', 'Text_Timeout'], ['error', 'Textfehler']])
// Only verified area-1 bit meanings. Other system bits remain technical points.
const SECURITY = new Map([[0x530, 'Unscharf'], [0x531, 'Intern_scharf'], [0x532, 'Extern_scharf'],
    [0x533, 'Alarm'], [0x535, 'Intern_bereit'], [0x536, 'Extern_bereit']])
const AREA_ONE_SUFFIX = '__0001'

export function sanitizeName(name) {
    // Conservative subset of the inspected js-controller ID alphabet. Exclude
    // dots, separators, MQTT wildcards, whitespace, controls and format characters.
    const source = name.normalize('NFC').replace(/[^\p{Ll}\p{Lu}\p{Nd}_-]+/gu, '_')
        .replace(/_+/g, '_').replace(/^[_-]+|[_-]+$/g, '')
    let result = ''
    for (const character of source) {
        if (Buffer.byteLength(result + character, 'utf8') > 96) {
            break
        }
        result += character
    }
    return result.replace(/[_-]+$/g, '') || 'Name'
}

export function securityAreaFolder(points) {
    const names = []
    for (const address of SECURITY.keys()) {
        const point = points.get(address)
        if (!point || (point.ext !== 0x72 && point.kind !== 'unsupported_overlap')) { continue }
        if (point.occupancyConflict || !['known', 'blank', 'timeout', 'error'].includes(point.nameStatus)) {
            return undefined // Defer retirement of a prior named folder until evidence settles.
        }
        if (scalarProfile(point)?.group !== 'security_areas' || point.nameStatus !== 'known') { continue }
        const decoded = [0, 1].includes(point.areaDevice) && typeof point.name === 'string' && !point.name.includes('?')
        names.push(decoded ? point.name.normalize('NFC').trim() : null)
    }
    const name = names[0]
    // Compare original decoded names before sanitization can collapse distinctions.
    return names.length >= 2 && name && /[\p{Ll}\p{Lu}\p{Nd}]/u.test(name) && names.every(text => text === name)
        ? `${sanitizeName(name)}${AREA_ONE_SUFFIX}` : null
}

export function readableProfile(point, areaFolder) {
    const profile = scalarProfile(point)
    if (!profile) {
        return null
    }
    const {address, group} = profile
    if (group === 'security_areas') {
        return SECURITY.has(address) ? {address, group, outcome: 'protocol',
            token: `${SECURITY.get(address)}__${addressHex(address)}`, ...(areaFolder ? {areaFolder} : {})} : null
    }
    if (!GROUPS.has(group)) {
        return null
    }
    if (point.nameStatus === 'known' && typeof point.name === 'string' && point.name.trim()) {
        return {address, group, outcome: 'known', token: `${sanitizeName(point.name)}__${addressHex(address)}`}
    }
    if (OUTCOMES.has(point.nameStatus)) {
        return {address, group, outcome: point.nameStatus,
            token: `${OUTCOMES.get(point.nameStatus)}__${addressHex(address)}`}
    }
    return null // Pending/unknown names never create transient readable paths.
}

export function validReadableProfile(profile) {
    if (!profile || !Number.isInteger(profile.address) || profile.address < 0 || profile.address > 65535 ||
        typeof profile.token !== 'string' || Buffer.byteLength(profile.token, 'utf8') > 102) {
        return false
    }
    // Derive the namespace from the protocol, never trust a retained topic string.
    if (!validScalarProfile(profile)) {
        return false
    }
    if (profile.group === 'security_areas') {
        const folder = profile.areaFolder
        if (folder !== undefined) {
            if (typeof folder !== 'string' || Buffer.byteLength(folder, 'utf8') > 102 || !folder.endsWith(AREA_ONE_SUFFIX)) {
                return false
            }
            const name = folder.slice(0, -AREA_ONE_SUFFIX.length)
            if (!/[\p{Ll}\p{Lu}\p{Nd}]/u.test(name) || name !== sanitizeName(name)) { return false }
        }
        return SECURITY.has(profile.address) && profile.outcome === 'protocol' &&
            profile.token === `${SECURITY.get(profile.address)}__${addressHex(profile.address)}`
    }
    if (profile.areaFolder !== undefined || !GROUPS.has(profile.group)) {
        return false
    }
    const suffix = `__${addressHex(profile.address)}`
    if (!profile.token.endsWith(suffix)) {
        return false
    }
    const base = profile.token.slice(0, -suffix.length)
    if (profile.outcome === 'known') {
        return !!base && base === sanitizeName(base)
    }
    return OUTCOMES.has(profile.outcome) && base === OUTCOMES.get(profile.outcome)
}

export function readableKey(profile) {
    const group = profile.group === 'security_areas'
        ? `Sicherungsbereiche/${profile.areaFolder ?? 'Bereich_1'}` : GROUPS.get(profile.group)
    return `Lesbar/${OUTCOMES.has(profile.outcome) ? 'Unbenannt/' : ''}${group}/${profile.token}`
}

export function readableSuffixes(profile) {
    const prefix = readableKey(profile)
    return profile.group === 'reporting_areas' ? [`${prefix}/Zustand`, `${prefix}/Gesperrt`] : [prefix]
}

export function readableValues(profile, scalar) {
    return profile.group === 'reporting_areas' ?
        [scalar.valid === 'true' ? scalar.state : 'UNKNOWN', scalar.disabled_valid === 'true' ? scalar.disabled : 'UNKNOWN'] :
        [scalar.valid === 'true' ? scalar.state : 'UNKNOWN']
}
