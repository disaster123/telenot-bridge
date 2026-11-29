import { describe, it, expect } from '@jest/globals'
import { pointKind } from '../src/services/native/Protocol.mjs'
import { sanitizeName, readableProfile, validReadableProfile, readableKey, readableSuffixes, readableValues } from '../src/services/native/ReadablePoints.mjs'
const point = (address, ext = 0x71, name = 'Kontakt Küche', nameStatus = 'known') =>
    ({address, ext, kind: pointKind(address, ext), device: 0, name, nameStatus})
describe('AP13 deterministic German readable paths', () => {
    it('uses names first with an always-present address suffix, independent of scan order', () => {
        const input = [point(7), point(8), point(9, 0x71, 'Kontakt/Küche'), point(10, 0x71, 'Kontakt.Küche')]
        const forward = input.map(p => readableKey(readableProfile(p)))
        const reverse = input.toReversed().map(p => readableKey(readableProfile(p))).toReversed()
        expect(forward).toEqual(reverse)
        expect(forward).toEqual(['Lesbar/Meldegruppen/Kontakt_Küche__0007', 'Lesbar/Meldegruppen/Kontakt_Küche__0008',
            'Lesbar/Meldegruppen/Kontakt_Küche__0009', 'Lesbar/Meldegruppen/Kontakt_Küche__000A'])
        expect(new Set(forward).size).toBe(4)
    })
    it('normalizes Unicode, removes forbidden hierarchy/wildcard/control characters and bounds UTF-8 segments', () => {
        expect(sanitizeName('  Tür\t Küche  ')).toBe('Tür_Küche')
        expect(sanitizeName('Tu\u0308r')).toBe('Tür')
        expect(sanitizeName('Ω-Б-äöüß')).toBe('Ω-Б-äöüß')
        expect(sanitizeName('../+#\\\u0000[]{}:*?"<>|`\n')).toBe('Name')
        expect(sanitizeName('中文😀')).toBe('Name') // Outside the inspected controller ID alphabet.
        const profile = readableProfile(point(7, 0x71, 'Ü'.repeat(200)))
        expect(Buffer.byteLength(profile.token, 'utf8')).toBeLessThanOrEqual(102)
        expect(validReadableProfile(profile)).toBe(true)
        expect(profile.token).not.toContain('\ufffd')
    })
    it('defers pending/unknown names and distinguishes final unnamed outcomes without empty retained leaves', () => {
        for (const status of ['pending', 'unknown']) expect(readableProfile(point(7, 0x71, null, status))).toBeNull()
        expect(readableKey(readableProfile(point(7, 0x71, null, 'blank')))).toBe('Lesbar/Unbenannt/Meldegruppen/Leerer_Text__0007')
        expect(readableKey(readableProfile(point(7, 0x71, null, 'timeout')))).toBe('Lesbar/Unbenannt/Meldegruppen/Text_Timeout__0007')
        expect(readableKey(readableProfile(point(7, 0x71, null, 'error')))).toBe('Lesbar/Unbenannt/Meldegruppen/Textfehler__0007')
    })
    it('uses protocol groups and confirmed security labels, never guessed areas or names', () => {
        expect(readableKey(readableProfile(point(0x510, 0x72, 'Licht')))).toBe('Lesbar/Ausgänge/Licht__0510')
        const area = readableProfile(point(0x570, 0x72, 'Bereich'))
        expect(readableSuffixes(area)).toEqual(['Lesbar/Meldebereiche/Bereich__0570/Zustand', 'Lesbar/Meldebereiche/Bereich__0570/Gesperrt'])
        expect(readableKey(readableProfile(point(0x5f0, 0x72, 'Sperre')))).toBe('Lesbar/Meldebereiche/Sperrstatus/Sperre__05F0')
        expect(readableKey(readableProfile(point(0x531, 0x72, null, 'pending')))).toBe('Lesbar/Sicherungsbereiche/Bereich_1/Intern_scharf__0531')
        for (const address of [0x534, 0x537, 0x538]) expect(readableProfile(point(address, 0x72))).toBeNull()
        expect(readableValues(area, {state: 'ON', valid: 'false', disabled: 'OFF', disabled_valid: 'true'})).toEqual(['UNKNOWN', 'OFF'])
        expect(readableValues(area, {state: 'OFF', valid: 'true', disabled: 'ON', disabled_valid: 'false'})).toEqual(['OFF', 'UNKNOWN'])
    })
    it('rejects retained path injection, invalid groups, wrong suffixes and unverified labels', () => {
        const valid = readableProfile(point(7))
        expect(validReadableProfile(valid)).toBe(true)
        for (const invalid of [{...valid, token: '../points/0007/state'}, {...valid, token: 'Door__0008'},
            {...valid, group: 'outputs'}, {...valid, outcome: 'pending'}, {...valid, token: 'Door.with.dot__0007'},
            {address: 0x534, group: 'security_areas', outcome: 'protocol', token: 'Alarm__0534'}]) {
            expect(validReadableProfile(invalid)).toBe(false)
        }
    })
})
