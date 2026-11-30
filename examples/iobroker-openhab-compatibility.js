// Paste this script into the ioBroker JavaScript adapter.
(() => {
    // Replace these example prefixes, area, and mappings with your ioBroker IDs.
    const source = 'mqtt.2.example.bridge.';
    const target = 'mqtt.3.example.legacy.';
    const area = '0001';
    const availabilityId = source + 'status';
    const nativeStatusId = source + 'native.status';
    const eventBase = source + 'native.events.security_areas.' + area + '.';
    const legacySecurityArea = target + 'ExampleSecurityArea.';
    const startedAt = Date.now();
    const liveWindowMs = 10000;
    const unavailableQuality = 0x02;

    const reportingAreas = [
        ['ExampleContact', '05A4', '0624'],
    ];
    const reportingGroups = [
        ['ExampleInput', '0042'],
    ];
    const securityArea = [
        ['ExampleDisarmed', '0530'],
        ['ExampleDisarm', '0530'],
    ];

    const mappings = new Map();
    function mapPoint(address, id, asContact = false) {
        const pointId = source + 'native.points.' + address + '.state';
        if (!mappings.has(pointId)) mappings.set(pointId, []);
        mappings.get(pointId).push({ id, asContact });
    }
    for (const [stem, status, disable] of reportingAreas) {
        mapPoint(status, target + 'TelenotReportingArea.' + stem + '.status', true);
        mapPoint(disable, target + 'TelenotReportingArea.' + stem + '.disable');
    }
    for (const [stem, address] of reportingGroups) {
        mapPoint(address, target + 'TelenotReportingGroup.' + stem + '.status', true);
    }
    for (const [stem, address] of securityArea) {
        mapPoint(address, legacySecurityArea + stem + '.status');
    }

    function good(state) {
        return state?.ack === true && state.q === 0;
    }
    function readJson(state) {
        if (!good(state)) return null;
        try {
            const value = typeof state.val === 'string' ? JSON.parse(state.val) : state.val;
            return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
        } catch {
            return null;
        }
    }
    async function readSource(id) {
        try {
            return await getStateAsync(id);
        } catch {
            // A source can be absent until the bridge first publishes it.
            return null;
        }
    }

    // Recheck sources that change during a read and finish each batch of
    // writes before applying the next one.
    const dirty = new Set();
    let reading = false;
    let gateVersion = 0;
    async function updateCyclic() {
        if (reading) return;
        reading = true;
        try {
            while (dirty.size) {
                const ids = [...dirty];
                dirty.clear();
                const version = gateVersion;
                const [availability, status, ...states] = await Promise.all(
                    [availabilityId, nativeStatusId, ...ids].map(readSource),
                );
                if (version !== gateVersion) continue;
                const native = readJson(status);
                const live = good(availability) && availability.val === 'online'
                    && native?.live === true && Number.isSafeInteger(native.generation);
                const writes = ids.flatMap((id, index) => {
                    if (dirty.has(id)) return [];
                    const point = readJson(states[index]);
                    const valid = live && point?.valid === true && point.generation === native.generation
                        && (point.state === 'ON' || point.state === 'OFF');
                    return mappings.get(id).map(async ({ id: destination, asContact }) => {
                        let next;
                        if (valid) {
                            const value = asContact ? (point.state === 'ON' ? 'OPEN' : 'CLOSED') : point.state;
                            next = { val: value, ack: true, q: 0 };
                        } else {
                            const previous = await readSource(destination);
                            if (!previous || previous.notExist || !Object.hasOwn(previous, 'val')
                                || previous.q === unavailableQuality) return;
                            next = { val: previous.val, ack: previous.ack, q: unavailableQuality };
                        }
                        if (version === gateVersion && !dirty.has(id)) await setStateAsync(destination, next);
                    });
                });
                for (const result of await Promise.allSettled(writes)) {
                    if (result.status === 'rejected') {
                        log('Telenot compatibility cyclic write failed: ' + result.reason.message, 'warn');
                    }
                }
            }
        } catch (error) {
            log('Telenot compatibility cyclic update failed: ' + error.message, 'warn');
        } finally {
            reading = false;
            if (dirty.size) void updateCyclic();
        }
    }
    function refreshCyclic() {
        for (const id of mappings.keys()) dirty.add(id);
        void updateCyclic();
    }
    for (const id of mappings.keys()) {
        on({ id, change: 'any', q: '*' }, () => {
            dirty.add(id);
            void updateCyclic();
        });
    }
    for (const id of [availabilityId, nativeStatusId]) {
        on({ id, change: 'any', q: '*' }, () => {
            gateVersion++;
            refreshCyclic();
        });
    }

    function readAlarm(state) {
        const event = readJson(state);
        if (event?.area !== area || typeof event.event_id !== 'string'
            || !/^[a-f0-9]{64}$/.test(event.event_id)
            || typeof event.alarm_contact !== 'string' || !event.alarm_contact.length
            || typeof event.alarm_datetime !== 'string'
            || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(event.alarm_datetime)
            || (event.alarm_set_clear !== 'ON' && event.alarm_set_clear !== 'OFF')) return null;
        return event;
    }

    // The retained event is history. Initialize displays once and update them
    // from the combined payload, so the fields always describe one telegram.
    let lastAlarmId;
    function updateAlarmHistory(event) {
        if (!event || event.event_id === lastAlarmId) return;
        lastAlarmId = event.event_id;
        setState(legacySecurityArea + 'AlarmContact.status', event.alarm_contact, true);
        setState(legacySecurityArea + 'AlarmSetClear.status', event.alarm_set_clear, true);
    }
    const alarmId = eventBase + 'alarm_event';
    on({ id: alarmId, change: 'any', q: '*' }, ({ state }) => updateAlarmHistory(readAlarm(state)));
    getStateAsync(alarmId).then(state => {
        if (lastAlarmId === undefined) updateAlarmHistory(readAlarm(state));
    }).catch(error => log('Telenot compatibility alarm read failed: ' + error.message, 'warn'));

    // ioBroker can store even nonretained MQTT values. Never load this state
    // at startup. Require receipt after script start and within the live window.
    const handledClears = new Set();
    on({ id: eventBase + 'alarm_clear_live', change: 'any', q: '*' }, ({ state }) => {
        const event = readAlarm(state);
        const now = Date.now();
        const receivedAt = event?.received_at_ms;
        if (event?.alarm_set_clear !== 'OFF' || !Number.isSafeInteger(receivedAt)
            || receivedAt <= startedAt || receivedAt > now || now - receivedAt > liveWindowMs) return;
        if (handledClears.has(event.event_id)) return;
        handledClears.add(event.event_id);
        if (handledClears.size > 256) handledClears.delete(handledClears.values().next().value);
        setState(legacySecurityArea + 'Resetalarm.status', 'OFF', true);
    });

    refreshCyclic();
    setInterval(refreshCyclic, 5 * 60 * 1000);
})();
