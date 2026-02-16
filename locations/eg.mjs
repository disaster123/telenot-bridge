const TOPIC_PREFIX = 'telenot/alarm/eg'

const eg = {
    meldegruppen: [
        {
            hex: '0x029',
            name: 'Fenster Straße gekippt',
            name_ha: 'eg_wohnzimmer_fenster_strasse_gekippt',
            type: 'magnetkontakt',
            topic: `${TOPIC_PREFIX}/wohnzimmer/fenster_strasse_gekippt`,
            location: 'Wohnzimmer',
            inverted: true,
        },
        {
            hex: '0x028',
            name: 'Fenster Straße offen',
            name_ha: 'eg_wohnzimmer_fenster_strasse_offen',
            type: 'magnetkontakt',
            topic: `${TOPIC_PREFIX}/wohnzimmer/fenster_strasse_offen`,
            location: 'Wohnzimmer',
            inverted: true,
        },
        {
            hex: '0x02B',
            name: 'Fenster Auffahrt gekippt',
            name_ha: 'eg_wohnzimmer_fenster_auffahrt_gekippt',
            type: 'magnetkontakt',
            topic: `${TOPIC_PREFIX}/wohnzimmer/fenster_auffahrt_gekippt`,
            location: 'Wohnzimmer',
            inverted: true,
        },
        {
            hex: '0x02A',
            name: 'Fenster Auffahrt offen',
            name_ha: 'eg_wohnzimmer_fenster_auffahrt_offen',
            type: 'magnetkontakt',
            topic: `${TOPIC_PREFIX}/wohnzimmer/fenster_auffahrt_offen`,
            location: 'Wohnzimmer',
            inverted: true,
        },
        {
            hex: '0x100',
            name: 'Haustür offen',
            name_ha: 'eg_flur_haustuer_offen',
            type: 'magnetkontakt',
            topic: `${TOPIC_PREFIX}/flur/haustuer_offen`,
            location: 'Flur EG',
            inverted: true,
        },
        {
            hex: '0x101',
            name: 'Haustür abgeschlossen',
            name_ha: 'eg_flur_haustuer_abgeschlossen',
            type: 'schliesskontakt',
            topic: `${TOPIC_PREFIX}/flur/haustuer_abgeschlossen`,
            location: 'Flur EG',
            inverted: true,
        },
    ],
}

export default eg
