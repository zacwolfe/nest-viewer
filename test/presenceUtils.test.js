const test = require('node:test');
const assert = require('node:assert/strict');

const {
    parsePresenceEvents,
    parseTraitSnapshot,
    mergePresenceEvents,
    deriveSetpointEvents,
    serializePersistedState,
    deserializePersistedState,
    decodeJsonLine,
    classifyTraitFileName,
    traitKeyFromFileName,
    traitGroupForKey,
    TRAIT_REGISTRY,
    parseTraitSnapshotWithMeta,
    parseTraitSnapshotRows,
    normalizeEcoSnapshot,
    normalizeEcoSettings,
    normalizeActorMethodLabel,
    normalizeActorMethod,
    extractTraitActors,
    parseUserMessageCenter,
    normalizeChangeReasonLabel,
    summarizeEcoMode,
    summarizeEquipmentState,
    extractTraitEvents,
    summarizeDeviceHealth,
    collectTraitSnapshots,
    mergeTraitSnapshots,
    deriveFlatTraits,
    TRAIT_SNAPSHOT_EXTENSION_KEY
} = require('../presenceUtils');

// ---------------------------------------------------------------------------
// decodeJsonLine
// ---------------------------------------------------------------------------

test('decodeJsonLine decodes outer-quoted lines with ""-escaped inner quotes', () => {
    // Nest double-encoding style 1: whole line wrapped in outer quotes with
    // inner quotes doubled ("" escaping).
    const decoded = decodeJsonLine('"{""a"":1}"');
    assert.deepEqual(decoded, { a: 1 });
});

test('decodeJsonLine decodes backslash-escaped outer-quoted lines', () => {
    // Raw file line with backslash-escaped inner quotes: the untouched line
    // parses as a JSON string whose value is valid JSON, so the string is
    // unwrapped and decoded instead of being rejected.
    const rawLine = '"{\\"a\\":1}"';
    assert.deepEqual(decodeJsonLine(rawLine), { a: 1 });
});

test('decodeJsonLine decodes ""-escaped JSONL style', () => {
    const decoded = decodeJsonLine('{""a"":1}');
    assert.deepEqual(decoded, { a: 1 });
});

test('decodeJsonLine decodes plain JSON lines', () => {
    const decoded = decodeJsonLine('{"a":1}');
    assert.deepEqual(decoded, { a: 1 });
});

test('decodeJsonLine returns null for blank lines', () => {
    assert.equal(decodeJsonLine(''), null);
    assert.equal(decodeJsonLine('   '), null);
});

test('decodeJsonLine returns null for unparseable lines', () => {
    assert.equal(decodeJsonLine('not json at all'), null);
    assert.equal(decodeJsonLine('{broken'), null);
    assert.equal(decodeJsonLine(null), null);
    assert.equal(decodeJsonLine(undefined), null);
});

test('decodeJsonLine decodes genuinely double-encoded JSON lines', () => {
    const envelope = {
        log_time: '2026-01-03T00:00:00Z',
        entity_resource_id: 'DEVICE_TEST_2',
        payload: { ecoMode: 'ECO_MODE_ACTIVE' }
    };
    assert.deepEqual(decodeJsonLine(JSON.stringify(JSON.stringify(envelope))), envelope);
    // Triple-encoded input also unwraps within the bounded depth.
    assert.deepEqual(
        decodeJsonLine(JSON.stringify(JSON.stringify(JSON.stringify(envelope)))),
        envelope
    );
});

test('decodeJsonLine returns null for blank and garbage input', () => {
    assert.equal(decodeJsonLine(''), null);
    assert.equal(decodeJsonLine('   \t  '), null);
    assert.equal(decodeJsonLine('not json'), null);
    assert.equal(decodeJsonLine('{"unterminated": '), null);
    assert.equal(decodeJsonLine(42), null);
    assert.equal(decodeJsonLine(null), null);
    assert.equal(decodeJsonLine(undefined), null);
});

// ---------------------------------------------------------------------------
// parsePresenceEvents
// ---------------------------------------------------------------------------

test('parsePresenceEvents parses UTC timestamps without trailing Z', () => {
    const time = '2026-01-01T05:30:00';
    const text = JSON.stringify({ time: time, structure_mode: 'home', change_reason: 'schedule' });
    const events = parsePresenceEvents(text);
    assert.equal(events.length, 1);
    assert.equal(events[0].timestampMs, Date.parse(time + 'Z'));
    assert.equal(events[0].timestamp, time);
    assert.equal(events[0].structureMode, 'home');
    assert.equal(events[0].changeReason, 'schedule');
});

test('parsePresenceEvents does not double-suffix timestamps already ending in Z', () => {
    const time = '2026-01-01T05:30:00Z';
    const text = JSON.stringify({ time: time, structure_mode: 'away', change_reason: 'auto' });
    const events = parsePresenceEvents(text);
    assert.equal(events.length, 1);
    assert.equal(events[0].timestampMs, Date.parse(time));
});

test('parsePresenceEvents skips records missing structure_mode or with invalid time', () => {
    const lines = [
        JSON.stringify({ time: '2026-01-01T00:00:00', structure_mode: 'home' }),
        JSON.stringify({ time: '2026-01-01T01:00:00' }), // missing structure_mode
        JSON.stringify({ time: 'not-a-time', structure_mode: 'home' }), // invalid time
        JSON.stringify({ structure_mode: 'home' }), // missing time
        '',
        'garbage'
    ];
    const events = parsePresenceEvents(lines.join('\n'));
    assert.equal(events.length, 1);
    assert.equal(events[0].structureMode, 'home');
    assert.equal(events[0].timestampMs, Date.parse('2026-01-01T00:00:00Z'));
});

test('parsePresenceEvents returns records sorted ascending by timestamp', () => {
    const lines = [
        JSON.stringify({ time: '2026-01-01T03:00:00', structure_mode: 'away', change_reason: 'auto' }),
        JSON.stringify({ time: '2026-01-01T01:00:00', structure_mode: 'home', change_reason: 'schedule' }),
        JSON.stringify({ time: '2026-01-01T02:00:00', structure_mode: 'home', change_reason: 'manual' })
    ];
    const events = parsePresenceEvents(lines.join('\n'));
    assert.equal(events.length, 3);
    assert.deepEqual(
        events.map(e => e.timestampMs),
        [...events.map(e => e.timestampMs)].sort((a, b) => a - b)
    );
    assert.deepEqual(events.map(e => e.timestamp), [
        '2026-01-01T01:00:00',
        '2026-01-01T02:00:00',
        '2026-01-01T03:00:00'
    ]);
});

test('parsePresenceEvents tolerates non-string input', () => {
    assert.deepEqual(parsePresenceEvents(null), []);
    assert.deepEqual(parsePresenceEvents(undefined), []);
    assert.deepEqual(parsePresenceEvents(42), []);
});

// ---------------------------------------------------------------------------
// parseTraitSnapshot
// ---------------------------------------------------------------------------

test('parseTraitSnapshot unwraps nested payload/value wrappers', () => {
    const inner = { hvacMode: 'HEAT', temperature: 21.5 };
    const text = JSON.stringify({ payload: { value: inner } });
    assert.deepEqual(parseTraitSnapshot(text), inner);
});

test('parseTraitSnapshot handles plain objects without wrappers', () => {
    const inner = { temperature: 22 };
    assert.deepEqual(parseTraitSnapshot(JSON.stringify(inner)), inner);
});

test('parseTraitSnapshot returns null for empty or garbage text', () => {
    assert.equal(parseTraitSnapshot(''), null);
    assert.equal(parseTraitSnapshot('\n\n'), null);
    assert.equal(parseTraitSnapshot('not json'), null);
    assert.equal(parseTraitSnapshot(null), null);
});

// ---------------------------------------------------------------------------
// mergePresenceEvents
// ---------------------------------------------------------------------------

test('mergePresenceEvents is idempotent when merging an array with itself', () => {
    const events = [
        { timestampMs: 1000, structureMode: 'home', changeReason: 'schedule' },
        { timestampMs: 2000, structureMode: 'away', changeReason: 'auto' }
    ];
    const merged = mergePresenceEvents(events, events);
    assert.equal(merged.length, 2);
    assert.deepEqual(merged, events);
});

test('mergePresenceEvents keeps same-timestamp records distinct by mode/reason', () => {
    const a = { timestampMs: 1000, structureMode: 'home', changeReason: 'schedule' };
    const b = { timestampMs: 1000, structureMode: 'away', changeReason: 'schedule' };
    const c = { timestampMs: 1000, structureMode: 'home', changeReason: 'manual' };
    const merged = mergePresenceEvents([a], [b, c]);
    assert.equal(merged.length, 3);
});

test('mergePresenceEvents tolerates null/undefined inputs', () => {
    assert.deepEqual(mergePresenceEvents(null, null), []);
    assert.deepEqual(mergePresenceEvents(undefined, undefined), []);
    const events = [{ timestampMs: 1000, structureMode: 'home', changeReason: 'schedule' }];
    assert.deepEqual(mergePresenceEvents(events, null), events);
    assert.deepEqual(mergePresenceEvents(null, events), events);
});

// ---------------------------------------------------------------------------
// deriveSetpointEvents
// ---------------------------------------------------------------------------

test('deriveSetpointEvents classifies scheduled, manual and away changes', () => {
    const records = [
        { timestamp: new Date('2026-01-01T00:00:00Z'), heating_target: 20, sched_heating_target: 20 },
        { timestamp: new Date('2026-01-01T01:00:00Z'), heating_target: 22, sched_heating_target: 20 }, // manual
        { timestamp: new Date('2026-01-01T02:00:00Z'), heating_target: 21, sched_heating_target: 21, auto_away_time: 3600 }, // away
        { timestamp: new Date('2026-01-01T03:00:00Z'), heating_target: 21.5, sched_heating_target: 21 } // gradual (small delta)
    ];
    const events = deriveSetpointEvents(records, { minDelta: 1 });
    // First record emits an initial 'mode' event (null -> 20 baseline).
    assert.equal(events.length, 4);
    assert.equal(events[0].source, 'mode');

    const manual = events.find(e => e.timestamp === new Date('2026-01-01T01:00:00Z').toISOString());
    assert.equal(manual.field, 'heating');
    assert.equal(manual.from, 20);
    assert.equal(manual.to, 22);
    assert.equal(manual.delta, 2);
    assert.equal(manual.source, 'manual');
    assert.equal(manual.presenceAtEvent, 'home');

    const away = events.find(e => e.timestamp === new Date('2026-01-01T02:00:00Z').toISOString());
    assert.equal(away.source, 'away');
    assert.equal(away.presenceAtEvent, 'auto-away');

    const gradual = events.find(e => e.timestamp === new Date('2026-01-01T03:00:00Z').toISOString());
    assert.equal(gradual.source, 'gradual');
    assert.equal(gradual.delta, 0.5);
});

test('deriveSetpointEvents classifies scheduled changes against sched target', () => {
    const records = [
        { timestamp: new Date('2026-01-01T00:00:00Z'), heating_target: 18, sched_heating_target: 18 },
        { timestamp: new Date('2026-01-01T01:00:00Z'), heating_target: 20, sched_heating_target: 20 }
    ];
    const events = deriveSetpointEvents(records);
    // Initial baseline (null -> 18) is a mode event; the change to 20 is scheduled.
    assert.equal(events.length, 2);
    assert.equal(events[0].source, 'mode');
    assert.equal(events[1].source, 'scheduled');
    assert.equal(events[1].to, 20);
});

test('deriveSetpointEvents classifies null<->number cooling transitions as mode', () => {
    const records = [
        { timestamp: new Date('2026-01-01T00:00:00Z'), heating_target: 20, cooling_target: null },
        { timestamp: new Date('2026-01-01T01:00:00Z'), heating_target: 20, cooling_target: 24 },
        { timestamp: new Date('2026-01-01T02:00:00Z'), heating_target: 20, cooling_target: null }
    ];
    const events = deriveSetpointEvents(records);
    // Initial heating baseline (null -> 20) plus both cooling transitions.
    assert.equal(events.length, 3);
    const coolingEvents = events.filter(e => e.field === 'cooling');
    assert.equal(coolingEvents.length, 2);
    assert.ok(coolingEvents.every(e => e.source === 'mode'));
    assert.equal(coolingEvents[0].from, null);
    assert.equal(coolingEvents[0].to, 24);
    assert.equal(coolingEvents[1].from, 24);
    assert.equal(coolingEvents[1].to, null);
});

test('deriveSetpointEvents produces no spurious events for heat-only (null cooling) records', () => {
    const records = [
        { timestamp: new Date('2026-01-01T00:00:00Z'), heating_target: 20, cooling_target: null },
        { timestamp: new Date('2026-01-01T01:00:00Z'), heating_target: 20, cooling_target: null },
        { timestamp: new Date('2026-01-01T02:00:00Z'), heating_target: 20, cooling_target: null }
    ];
    // Only the initial heating baseline event; no cooling events at all.
    const events = deriveSetpointEvents(records);
    assert.equal(events.length, 1);
    assert.equal(events[0].field, 'heating');
    assert.equal(events[0].source, 'mode');
});

test('deriveSetpointEvents returns events sorted by timestamp', () => {
    const records = [
        { timestamp: new Date('2026-01-01T03:00:00Z'), heating_target: 22 },
        { timestamp: new Date('2026-01-01T01:00:00Z'), heating_target: 20 },
        { timestamp: new Date('2026-01-01T02:00:00Z'), heating_target: 21 }
    ];
    const events = deriveSetpointEvents(records);
    assert.equal(events.length, 3);
    const stamps = events.map(e => Date.parse(e.timestamp));
    assert.deepEqual(stamps, [...stamps].sort((a, b) => a - b));
});

test('deriveSetpointEvents tolerates non-array input', () => {
    assert.deepEqual(deriveSetpointEvents(null), []);
    assert.deepEqual(deriveSetpointEvents(undefined), []);
    assert.deepEqual(deriveSetpointEvents('nope'), []);
});

// ---------------------------------------------------------------------------
// Persistence round-trip and migration
// ---------------------------------------------------------------------------

test('serializePersistedState -> deserializePersistedState round-trips state', () => {
    const state = {
        data: [
            { timestamp: new Date('2026-01-01T00:00:00Z'), indoor_temp: 21, heating_target: 20 },
            { timestamp: new Date('2026-01-01T01:00:00Z'), indoor_temp: 22, heating_target: 20 }
        ],
        presenceEvents: [
            { timestampMs: Date.parse('2026-01-01T00:30:00Z'), structureMode: 'home', changeReason: 'schedule' }
        ],
        currentTraits: { targetTemperature: { temperature: 21.5 } }
    };

    const serialized = serializePersistedState(state);
    assert.equal(serialized.version, 2);
    assert.equal(serialized.recordCount, 2);
    // Dates become ISO strings in the serialized payload.
    assert.equal(serialized.data[0].timestamp, '2026-01-01T00:00:00.000Z');

    const restored = deserializePersistedState(serialized);
    assert.ok(restored);
    assert.equal(restored.version, 2);
    assert.equal(restored.data.length, 2);
    assert.ok(restored.data[0].timestamp instanceof Date);
    assert.equal(restored.data[0].timestamp.getTime(), Date.parse('2026-01-01T00:00:00Z'));
    assert.equal(restored.data[1].timestamp.getTime(), Date.parse('2026-01-01T01:00:00Z'));
    assert.equal(restored.data[0].indoor_temp, 21);
    assert.equal(restored.presenceEvents.length, 1);
    assert.equal(restored.presenceEvents[0].timestampMs, Date.parse('2026-01-01T00:30:00Z'));
    assert.deepEqual(restored.currentTraits, { targetTemperature: { temperature: 21.5 } });
});

test('deserializePersistedState migrates legacy v2 {version:2, data:[...]} payload', () => {
    const legacy = {
        version: 2,
        data: [
            { interval_start: '2026-01-01T00:00:00Z', indoor_temp: 21, heating_target: 20 }
        ]
    };
    const restored = deserializePersistedState(legacy);
    assert.ok(restored);
    assert.equal(restored.version, 2);
    assert.equal(restored.data.length, 1);
    assert.ok(restored.data[0].timestamp instanceof Date);
    assert.deepEqual(restored.presenceEvents, []);
    assert.deepEqual(restored.currentTraits, {});
    assert.equal(restored.migrated, true);
});

test('deserializePersistedState migrates legacy v1 {version:1, text} payload', () => {
    const line = JSON.stringify({
        interval_start: '2026-01-01T00:00:00Z',
        indoor_temp: 21,
        heating_target: 20,
        cooling_target: null
    });
    const restored = deserializePersistedState({ version: 1, text: line });
    assert.ok(restored);
    assert.equal(restored.version, 1);
    assert.equal(restored.data.length, 1);
    assert.ok(restored.data[0].timestamp instanceof Date);
    assert.equal(restored.data[0].timestamp.getTime(), Date.parse('2026-01-01T00:00:00Z'));
    assert.deepEqual(restored.presenceEvents, []);
    assert.deepEqual(restored.currentTraits, {});
    assert.equal(restored.migrated, true);
});

test('deserializePersistedState returns null for garbage payloads', () => {
    assert.equal(deserializePersistedState(null), null);
    assert.equal(deserializePersistedState(undefined), null);
    assert.equal(deserializePersistedState(''), null);
    assert.equal(deserializePersistedState('not json'), null);
    assert.equal(deserializePersistedState({ version: 99, data: [] }), null);
    assert.equal(deserializePersistedState({ version: 2, data: 'not json' }), null);
});

test('serializePersistedState round-trips traitSnapshots and userMessages via the versioned extension', () => {
    const snapshots = collectTraitSnapshots([
        {
            name: 'ecomodestatetrait.jsonl',
            text: JSON.stringify({
                log_time: '2026-01-01T00:00:00Z',
                payload: { ecoMode: 'ECO_MODE_ACTIVE', actorMethod: 'HVAC_ACTOR_METHOD_LOCAL' }
            })
        }
    ]);
    const userMessages = parseUserMessageCenter(
        JSON.stringify({ key: 'filter_reminder', priority: 2, read: false, timestamp: '2026-01-02T00:00:00Z' }),
        { sourcePath: 'user_message_center.jsonl' }
    );
    const flatTraits = {
        ecoModeState: { ecoMode: 'ECO_MODE_ACTIVE' },
        targetTemperatureSettings: { coolTarget: 24 }
    };
    const state = {
        data: [{ timestamp: new Date('2026-01-01T00:00:00Z'), indoor_temp: 21 }],
        presenceEvents: [],
        currentTraits: flatTraits,
        traitSnapshots: snapshots,
        userMessages: userMessages
    };

    const serialized = serializePersistedState(state);
    assert.equal(serialized.version, 2);
    // Flat trait keys are preserved exactly as passed in.
    assert.deepEqual(serialized.currentTraits.ecoModeState, { ecoMode: 'ECO_MODE_ACTIVE' });
    assert.deepEqual(serialized.currentTraits.targetTemperatureSettings, { coolTarget: 24 });
    // Extension keys carry the snapshot map, messages and version marker.
    assert.equal(serialized.currentTraits.traitSnapshotVersion, 1);
    assert.ok(serialized.currentTraits.traitSnapshots);
    assert.ok(serialized.currentTraits.traitSnapshots.ecoModeState);
    assert.equal(serialized.currentTraits.traitSnapshots.ecoModeState.entries.length, 1);
    assert.deepEqual(serialized.currentTraits.userMessages, userMessages);
    // The input state is not mutated.
    assert.deepEqual(state.currentTraits, flatTraits);

    const restored = deserializePersistedState(serialized);
    assert.ok(restored);
    assert.equal(restored.version, 2);
    assert.equal(restored.migrated, false);
    // Flat keys round-trip unchanged (extension keys stripped).
    assert.deepEqual(restored.currentTraits, flatTraits);
    // Snapshots hydrate from the extension.
    assert.ok(restored.traitSnapshots.ecoModeState);
    assert.equal(restored.traitSnapshots.ecoModeState.traitKey, 'ecoModeState');
    assert.equal(restored.traitSnapshots.ecoModeState.available, true);
    assert.equal(restored.traitSnapshots.ecoModeState.latest.payload.ecoMode, 'ECO_MODE_ACTIVE');
    // Messages hydrate from the extension.
    assert.deepEqual(restored.userMessages, userMessages);

    // Survives a JSON round-trip (localStorage-style persistence).
    const restoredAgain = deserializePersistedState(JSON.stringify(serialized));
    assert.ok(restoredAgain);
    assert.deepEqual(restoredAgain.currentTraits, flatTraits);
    assert.equal(restoredAgain.traitSnapshots.ecoModeState.entries.length, 1);
    assert.deepEqual(restoredAgain.userMessages, userMessages);
});

test('deserializePersistedState derives traitSnapshots from legacy flat-only v2 payloads', () => {
    const legacy = {
        version: 2,
        data: [{ interval_start: '2026-01-01T00:00:00Z', indoor_temp: 21 }],
        currentTraits: {
            ecoModeState: { ecoMode: 'ECO_MODE_INACTIVE' },
            structureMode: { structureMode: 'HOME' }
        }
    };
    const restored = deserializePersistedState(legacy);
    assert.ok(restored);
    assert.equal(restored.version, 2);
    // Flat keys remain readable exactly as stored.
    assert.deepEqual(restored.currentTraits, legacy.currentTraits);
    // Snapshots are derived from the flat payloads via the parser/aggregation.
    assert.ok(restored.traitSnapshots.ecoModeState);
    assert.equal(restored.traitSnapshots.ecoModeState.traitKey, 'ecoModeState');
    assert.equal(restored.traitSnapshots.ecoModeState.available, true);
    assert.deepEqual(restored.traitSnapshots.ecoModeState.latest.payload, { ecoMode: 'ECO_MODE_INACTIVE' });
    assert.ok(restored.traitSnapshots.structureMode);
    assert.deepEqual(restored.traitSnapshots.structureMode.latest.payload, { structureMode: 'HOME' });
    assert.deepEqual(restored.userMessages, []);
    // Legacy payload without presenceEvents/currentTraits still flags migrated.
    const bare = deserializePersistedState({ version: 2, data: [] });
    assert.ok(bare);
    assert.equal(bare.migrated, true);
    assert.deepEqual(bare.traitSnapshots, {});
    assert.deepEqual(bare.userMessages, []);
});

test('deserializePersistedState migrates v1 payloads with empty traitSnapshots', () => {
    const line = JSON.stringify({
        interval_start: '2026-01-01T00:00:00Z',
        indoor_temp: 21,
        heating_target: 20
    });
    const restored = deserializePersistedState({ version: 1, text: line });
    assert.ok(restored);
    assert.equal(restored.version, 1);
    assert.equal(restored.migrated, true);
    assert.deepEqual(restored.currentTraits, {});
    assert.deepEqual(restored.traitSnapshots, {});
    assert.deepEqual(restored.userMessages, []);
});

test('deserializePersistedState returns null for malformed extension payloads', () => {
    assert.equal(deserializePersistedState('{"version":2,"data":[],"currentTraits":'), null);
    assert.equal(deserializePersistedState({ version: 3, data: [] }), null);
    assert.equal(deserializePersistedState('[]'), null);
});

test('deserializePersistedState strips unavailable flat traits and keeps available ones (no extension)', () => {
    const legacy = {
        version: 2,
        data: [{ interval_start: '2026-01-01T00:00:00Z', indoor_temp: 21 }],
        currentTraits: {
            ecoModeState: {},
            structureMode: { structureMode: 'HOME' }
        }
    };
    const restored = deserializePersistedState(legacy);
    assert.ok(restored);
    // The empty {} flat payload yields an unavailable/stale bucket.
    assert.ok(restored.traitSnapshots.ecoModeState);
    assert.equal(restored.traitSnapshots.ecoModeState.traitKey, 'ecoModeState');
    assert.equal(restored.traitSnapshots.ecoModeState.available, false);
    assert.equal(restored.traitSnapshots.ecoModeState.stale, true);
    // The unavailable flat key is stripped from currentTraits...
    assert.equal('ecoModeState' in restored.currentTraits, false);
    // ...while the available flat key is retained with its payload and bucket.
    assert.deepEqual(restored.currentTraits.structureMode, { structureMode: 'HOME' });
    assert.equal(restored.traitSnapshots.structureMode.available, true);
    assert.equal(restored.traitSnapshots.structureMode.stale, false);
    assert.deepEqual(restored.traitSnapshots.structureMode.latest.payload, { structureMode: 'HOME' });
    // Derived buckets carry the full normalized shape usable by deriveFlatTraits.
    const flat = deriveFlatTraits(restored.traitSnapshots);
    assert.deepEqual(flat.structureMode, { structureMode: 'HOME' });
    assert.equal('ecoModeState' in flat, false);
});

test('deserializePersistedState strips flat traits whose extension bucket is stale/unavailable', () => {
    const staleBucket = {
        traitKey: 'targetTemperatureSettings',
        group: 'provenance',
        entries: [{
            traitKey: 'targetTemperatureSettings',
            sourcePath: 'targettemperaturesettingstrait.jsonl',
            available: false,
            stale: true,
            logTime: '2022-06-01T00:00:00Z',
            entityResourceId: null,
            payload: { targetTemperature: 19 },
            actor: null,
            actorRawMethod: null,
            actorMethodLabel: 'Unknown',
            envelope: null
        }],
        latest: {
            traitKey: 'targetTemperatureSettings',
            sourcePath: 'targettemperaturesettingstrait.jsonl',
            available: false,
            stale: true,
            logTime: '2022-06-01T00:00:00Z',
            entityResourceId: null,
            payload: { targetTemperature: 19 },
            actor: null,
            actorRawMethod: null,
            actorMethodLabel: 'Unknown',
            envelope: null
        },
        available: false,
        stale: true,
        sourcePaths: ['targettemperaturesettingstrait.jsonl'],
        entityResourceIds: [],
        actorRawMethod: null,
        actorMethodLabel: 'Unknown',
        actorTimeOfAction: null,
        logTime: '2022-06-01T00:00:00Z'
    };
    const legacy = {
        version: 2,
        data: [{ interval_start: '2026-01-01T00:00:00Z', indoor_temp: 21 }],
        currentTraits: {
            [TRAIT_SNAPSHOT_EXTENSION_KEY]: {
                targetTemperatureSettings: staleBucket
            },
            targetTemperatureSettings: { targetTemperature: 20 },
            structureMode: { structureMode: 'HOME' }
        }
    };
    const restored = deserializePersistedState(legacy);
    assert.ok(restored);
    // Extension keys are stripped; the stale-bucket flat key is stripped too.
    assert.equal(TRAIT_SNAPSHOT_EXTENSION_KEY in restored.currentTraits, false);
    assert.equal('targetTemperatureSettings' in restored.currentTraits, false);
    // Available siblings remain.
    assert.deepEqual(restored.currentTraits.structureMode, { structureMode: 'HOME' });
    assert.equal(restored.traitSnapshots.targetTemperatureSettings.available, false);
    assert.equal(restored.traitSnapshots.targetTemperatureSettings.stale, true);
});

test('deserializePersistedState keeps flat values matching available buckets and derives readable buckets', () => {
    // Flat key with an available derived bucket and matching flat value keeps
    // the flat value verbatim.
    const legacy = {
        version: 2,
        data: [{ interval_start: '2026-01-01T00:00:00Z', indoor_temp: 21 }],
        currentTraits: {
            ecoModeState: { ecoMode: 'ECO_MODE_ON', timeOfAction: '2026-01-01T00:00:00Z' }
        }
    };
    const restored = deserializePersistedState(legacy);
    assert.ok(restored);
    assert.deepEqual(restored.currentTraits.ecoModeState, legacy.currentTraits.ecoModeState);
    assert.equal(restored.traitSnapshots.ecoModeState.available, true);
    assert.equal(restored.traitSnapshots.ecoModeState.stale, false);
    assert.deepEqual(restored.traitSnapshots.ecoModeState.latest.payload,
        { ecoMode: 'ECO_MODE_ON', timeOfAction: '2026-01-01T00:00:00Z' });

    // A flat value that is missing/meaningless while its bucket is available
    // falls back to bucket.latest.payload.
    const fallback = deserializePersistedState({
        version: 2,
        data: [],
        currentTraits: {
            [TRAIT_SNAPSHOT_EXTENSION_KEY]: {
                ecoModeState: {
                    traitKey: 'ecoModeState',
                    group: 'provenance',
                    entries: [],
                    latest: {
                        traitKey: 'ecoModeState',
                        sourcePath: 'ecomodestatetrait.jsonl',
                        available: true,
                        stale: false,
                        logTime: '2026-01-01T00:00:00Z',
                        entityResourceId: null,
                        payload: { ecoMode: 'ECO_MODE_ON' },
                        actor: null,
                        actorRawMethod: null,
                        actorMethodLabel: 'Unknown',
                        envelope: null
                    },
                    available: true,
                    stale: false,
                    sourcePaths: ['ecomodestatetrait.jsonl'],
                    entityResourceIds: [],
                    actorRawMethod: null,
                    actorMethodLabel: 'Unknown',
                    actorTimeOfAction: null,
                    logTime: '2026-01-01T00:00:00Z'
                }
            },
            ecoModeState: {}
        }
    });
    assert.ok(fallback);
    assert.deepEqual(fallback.currentTraits.ecoModeState, { ecoMode: 'ECO_MODE_ON' });

    // Legacy flat-only v2 payload still derives readable available buckets.
    const flatOnly = deserializePersistedState({
        version: 2,
        data: [],
        currentTraits: {
            structureMode: { structureMode: 'AWAY' }
        }
    });
    assert.ok(flatOnly);
    assert.deepEqual(flatOnly.currentTraits, { structureMode: { structureMode: 'AWAY' } });
    assert.equal(flatOnly.traitSnapshots.structureMode.available, true);
    assert.deepEqual(flatOnly.traitSnapshots.structureMode.latest.payload, { structureMode: 'AWAY' });
});
// ---------------------------------------------------------------------------
// presenceStateFromRecord
// ---------------------------------------------------------------------------

test('presenceStateFromRecord applies manual > auto > home precedence', () => {
    const { presenceStateFromRecord } = require('../presenceUtils');
    assert.equal(presenceStateFromRecord({ manual_away_time: 3600 }), 'manual-away');
    assert.equal(presenceStateFromRecord({ auto_away_time: 3600 }), 'auto-away');
    // Manual wins when both counters are set.
    assert.equal(
        presenceStateFromRecord({ manual_away_time: 100, auto_away_time: 200 }),
        'manual-away'
    );
    assert.equal(presenceStateFromRecord({}), 'home');
});

test('presenceStateFromRecord resolves missing/zero/NaN/non-numeric counters to home', () => {
    const { presenceStateFromRecord } = require('../presenceUtils');
    assert.equal(presenceStateFromRecord({ manual_away_time: 0, auto_away_time: 0 }), 'home');
    assert.equal(presenceStateFromRecord({ manual_away_time: NaN }), 'home');
    assert.equal(presenceStateFromRecord({ auto_away_time: NaN }), 'home');
    assert.equal(presenceStateFromRecord({ manual_away_time: '3600' }), 'home');
    assert.equal(presenceStateFromRecord({ auto_away_time: null }), 'home');
    assert.equal(presenceStateFromRecord({ manual_away_time: 0, auto_away_time: 3600 }), 'auto-away');
    // Non-object input never throws.
    assert.equal(presenceStateFromRecord(null), 'home');
    assert.equal(presenceStateFromRecord(undefined), 'home');
    assert.equal(presenceStateFromRecord(42), 'home');
    assert.equal(presenceStateFromRecord('home'), 'home');
});

// ---------------------------------------------------------------------------
// buildPresenceSpans
// ---------------------------------------------------------------------------

test('buildPresenceSpans merges consecutive same-state records into one span', () => {
    const { buildPresenceSpans } = require('../presenceUtils');
    const records = [
        { timestamp: new Date('2026-01-01T00:00:00Z') },
        { timestamp: new Date('2026-01-01T00:15:00Z') },
        { timestamp: new Date('2026-01-01T00:30:00Z') }
    ];
    const spans = buildPresenceSpans(records);
    assert.equal(spans.length, 1);
    assert.equal(spans[0].state, 'home');
    assert.equal(spans[0].startMs, Date.parse('2026-01-01T00:00:00Z'));
    // Final span ends at the LAST record's timestamp + default 15-min interval.
    assert.equal(spans[0].endMs, Date.parse('2026-01-01T00:30:00Z') + 900000);
    assert.equal(spans[0].start, '2026-01-01T00:00:00.000Z');
    assert.equal(spans[0].end, '2026-01-01T00:45:00.000Z');
});

test('buildPresenceSpans final span covers the whole trailing merged run', () => {
    const { buildPresenceSpans } = require('../presenceUtils');
    const records = [
        { timestamp: new Date('2026-01-01T00:00:00Z'), auto_away_time: 3600 },
        { timestamp: new Date('2026-01-01T00:15:00Z') },
        { timestamp: new Date('2026-01-01T00:30:00Z') },
        { timestamp: new Date('2026-01-01T00:45:00Z') }
    ];
    const spans = buildPresenceSpans(records);
    assert.equal(spans.length, 2);
    const last = spans[spans.length - 1];
    assert.equal(last.state, 'home');
    assert.equal(last.startMs, Date.parse('2026-01-01T00:15:00Z'));
    assert.equal(last.endMs, Date.parse('2026-01-01T00:45:00Z') + 900000);
    assert.equal(last.end, new Date(last.endMs).toISOString());
    // Final span end strictly covers every record in the trailing run.
    for (const rec of records.slice(1)) {
        assert.ok(last.endMs > rec.timestamp.getTime());
    }
    // Spans stay contiguous and non-overlapping.
    for (let i = 0; i < spans.length - 1; i++) {
        assert.equal(spans[i].endMs, spans[i + 1].startMs);
        assert.equal(spans[i].end, spans[i + 1].start);
    }
});

test('buildPresenceSpans produces separate spans for state alternation', () => {
    const { buildPresenceSpans } = require('../presenceUtils');
    const records = [
        { timestamp: new Date('2026-01-01T00:00:00Z') },
        { timestamp: new Date('2026-01-01T00:15:00Z'), auto_away_time: 3600 },
        { timestamp: new Date('2026-01-01T00:30:00Z'), auto_away_time: 7200 },
        { timestamp: new Date('2026-01-01T00:45:00Z'), manual_away_time: 60 }
    ];
    const spans = buildPresenceSpans(records);
    assert.equal(spans.length, 3);
    assert.deepEqual(spans.map(s => s.state), ['home', 'auto-away', 'manual-away']);
    // Contiguous and non-overlapping: each span's endMs is the next span's startMs.
    for (let i = 0; i < spans.length - 1; i++) {
        assert.equal(spans[i].endMs, spans[i + 1].startMs);
        assert.equal(spans[i].end, spans[i + 1].start);
    }
    assert.equal(spans[0].startMs, Date.parse('2026-01-01T00:00:00Z'));
    assert.equal(spans[1].startMs, Date.parse('2026-01-01T00:15:00Z'));
    assert.equal(spans[2].startMs, Date.parse('2026-01-01T00:45:00Z'));
    // Final span ends at its record's startMs + default 15-min interval.
    assert.equal(spans[2].endMs, Date.parse('2026-01-01T00:45:00Z') + 900000);
});

test('buildPresenceSpans final span ends at last record + default 15-minute interval', () => {
    const { buildPresenceSpans } = require('../presenceUtils');
    const records = [
        { timestamp: new Date('2026-01-01T00:00:00Z') },
        { timestamp: new Date('2026-01-01T00:15:00Z'), auto_away_time: 3600 }
    ];
    const spans = buildPresenceSpans(records);
    assert.equal(spans.length, 2);
    const last = spans[spans.length - 1];
    assert.equal(last.state, 'auto-away');
    assert.equal(last.startMs, Date.parse('2026-01-01T00:15:00Z'));
    assert.equal(last.endMs, Date.parse('2026-01-01T00:15:00Z') + 900000);
    assert.equal(last.end, new Date(last.endMs).toISOString());
});

test('buildPresenceSpans honors a custom defaultIntervalMs for the final span', () => {
    const { buildPresenceSpans } = require('../presenceUtils');
    const records = [{ timestamp: new Date('2026-01-01T00:00:00Z') }];
    const spans = buildPresenceSpans(records, { defaultIntervalMs: 60000 });
    assert.equal(spans.length, 1);
    assert.equal(spans[0].endMs, Date.parse('2026-01-01T00:01:00Z'));
    assert.equal(spans[0].end, '2026-01-01T00:01:00.000Z');
});

test('buildPresenceSpans returns [] for non-array input', () => {
    const { buildPresenceSpans } = require('../presenceUtils');
    assert.deepEqual(buildPresenceSpans(null), []);
    assert.deepEqual(buildPresenceSpans(undefined), []);
    assert.deepEqual(buildPresenceSpans('nope'), []);
    assert.deepEqual(buildPresenceSpans({}), []);
});

test('buildPresenceSpans accepts records keyed by interval_start instead of timestamp', () => {
    const { buildPresenceSpans } = require('../presenceUtils');
    const records = [
        { interval_start: '2026-01-01T00:00:00Z' },
        { interval_start: '2026-01-01T00:15:00Z', manual_away_time: 60 },
        { interval_start: 'not-a-time' } // dropped: unparseable timestamp
    ];
    const spans = buildPresenceSpans(records);
    assert.equal(spans.length, 2);
    assert.equal(spans[0].startMs, Date.parse('2026-01-01T00:00:00Z'));
    assert.equal(spans[0].state, 'home');
    assert.equal(spans[1].startMs, Date.parse('2026-01-01T00:15:00Z'));
    assert.equal(spans[1].state, 'manual-away');
    assert.equal(spans[1].endMs, Date.parse('2026-01-01T00:15:00Z') + 900000);
});

// ---------------------------------------------------------------------------
// classifyTraitFileName / traitKeyFromFileName
// ---------------------------------------------------------------------------

test('classifyTraitFileName maps prefixed real filenames to trait keys', () => {
    const prefixed = classifyTraitFileName('nest.trait.hvac.EcoModeStateTrait.jsonl');
    assert.equal(prefixed.role, 'trait');
    assert.equal(prefixed.traitKey, 'ecoModeState');
    assert.equal(prefixed.sourcePath, 'nest.trait.hvac.EcoModeStateTrait.jsonl');

    // Nested-folder variant.
    const nested = classifyTraitFileName('takeout/nest/trait/hvac/EcoModeStateTrait.jsonl');
    assert.equal(nested.role, 'trait');
    assert.equal(nested.traitKey, 'ecoModeState');

    // Backslash-separated variant.
    const backslash = classifyTraitFileName('takeout\\nest\\trait\\hvac\\EcoModeStateTrait.jsonl');
    assert.equal(backslash.role, 'trait');
    assert.equal(backslash.traitKey, 'ecoModeState');
});

test('classifyTraitFileName maps legacy simplified basenames to the same trait keys', () => {
    assert.equal(classifyTraitFileName('ecomodestate.jsonl').traitKey, 'ecoModeState');
    assert.equal(classifyTraitFileName('ecomodestatetrait.jsonl').traitKey, 'ecoModeState');
    assert.equal(classifyTraitFileName('ecomodesettings.jsonl').traitKey, 'ecoModeSettings');
    assert.equal(classifyTraitFileName('ecomodesettingstrait.jsonl').traitKey, 'ecoModeSettings');
    assert.equal(classifyTraitFileName('ecomode.jsonl').traitKey, 'ecoMode');
    assert.equal(classifyTraitFileName('structuremodetrait.jsonl').traitKey, 'structureMode');
    assert.equal(classifyTraitFileName('targettemperaturesettings.jsonl').traitKey, 'targetTemperatureSettings');
    assert.equal(classifyTraitFileName('setpointschedulesettings.jsonl').traitKey, 'setPointScheduleSettings');

    // Prefixed and legacy forms resolve to the identical traitKey.
    assert.equal(
        classifyTraitFileName('nest.trait.hvac.EcoModeStateTrait.jsonl').traitKey,
        classifyTraitFileName('ecomodestate.jsonl').traitKey
    );
});

test('classifyTraitFileName distinguishes StructureModeTrait from structuremode.jsonl', () => {
    const trait = classifyTraitFileName('StructureModeTrait.jsonl');
    assert.equal(trait.role, 'trait');
    assert.equal(trait.traitKey, 'structureMode');

    const presence = classifyTraitFileName('homeaway_history/structuremode.jsonl');
    assert.equal(presence.role, 'presence');
    assert.equal(presence.traitKey, null);
    assert.equal(presence.sourcePath, 'homeaway_history/structuremode.jsonl');
});

test('classifyTraitFileName classifies hvac runtime files and unknown names', () => {
    const hvac = classifyTraitFileName('HvacRuntime.jsonl');
    assert.equal(hvac.role, 'hvac');
    assert.equal(hvac.traitKey, null);

    const prefixedHvac = classifyTraitFileName('nest.trait.hvac.HvacRuntime.jsonl');
    assert.equal(prefixedHvac.role, 'hvac');

    const unknown = classifyTraitFileName('some_other_file.jsonl');
    assert.equal(unknown.role, 'unknown');
    assert.equal(unknown.traitKey, null);
});

test('classifyTraitFileName is safe for non-string input', () => {
    for (const input of [null, undefined, 42, {}, []]) {
        const result = classifyTraitFileName(input);
        assert.equal(result.role, 'unknown');
        assert.equal(result.traitKey, null);
    }
});

test('traitKeyFromFileName returns the traitKey only for trait files', () => {
    assert.equal(traitKeyFromFileName('nest.trait.hvac.EcoModeStateTrait.jsonl'), 'ecoModeState');
    assert.equal(traitKeyFromFileName('ecomodestate.jsonl'), 'ecoModeState');
    assert.equal(traitKeyFromFileName('StructureModeTrait.jsonl'), 'structureMode');
    assert.equal(traitKeyFromFileName('homeaway_history/structuremode.jsonl'), null);
    assert.equal(traitKeyFromFileName('HvacRuntime.jsonl'), null);
    assert.equal(traitKeyFromFileName('random.jsonl'), null);
    assert.equal(traitKeyFromFileName(null), null);
});

test('classifyTraitFileName routes provenance-group traits (prefixed + legacy)', () => {
    const provenanceCases = [
        ['nest.trait.hvac.TargetTemperatureSettingsTrait.jsonl', 'targetTemperatureSettings'],
        ['targettemperaturesettings.jsonl', 'targetTemperatureSettings'],
        ['nest.trait.hvac.SetPointScheduleSettingsTrait.jsonl', 'setPointScheduleSettings'],
        ['setpointschedulesettings.jsonl', 'setPointScheduleSettings'],
        ['nest.trait.hvac.ScheduleHoldSettingsTrait.jsonl', 'scheduleHoldSettings'],
        ['scheduleholdsettings.jsonl', 'scheduleHoldSettings'],
        ['nest.trait.hvac.ScheduleHoldTrait.jsonl', 'scheduleHold'],
        ['schedulehold.jsonl', 'scheduleHold'],
        ['nest.trait.hvac.EcoModeStateTrait.jsonl', 'ecoModeState'],
        ['ecomodestate.jsonl', 'ecoModeState'],
        ['nest.trait.hvac.StructureModeTrait.jsonl', 'structureMode'],
        ['structuremodetrait.jsonl', 'structureMode'],
        ['nest.trait.hvac.StructureGeofencingTrait.jsonl', 'structureGeofencing'],
        ['structuregeofencing.jsonl', 'structureGeofencing']
    ];
    for (const [path, expectedKey] of provenanceCases) {
        const result = classifyTraitFileName(path);
        assert.equal(result.role, 'trait', path);
        assert.equal(result.traitKey, expectedKey, path);
        assert.equal(result.sourcePath, path);
    }
    // Prefixed and legacy forms resolve to the identical traitKey.
    assert.equal(
        classifyTraitFileName('nest.trait.hvac.ScheduleHoldSettingsTrait.jsonl').traitKey,
        classifyTraitFileName('scheduleholdsettings.jsonl').traitKey
    );
    // Provenance group membership.
    assert.equal(traitGroupForKey('targetTemperatureSettings'), 'provenance');
    assert.equal(traitGroupForKey('setPointScheduleSettings'), 'provenance');
    assert.equal(traitGroupForKey('scheduleHoldSettings'), 'provenance');
    assert.equal(traitGroupForKey('scheduleHold'), 'provenance');
    assert.equal(traitGroupForKey('ecoModeState'), 'provenance');
    assert.equal(traitGroupForKey('structureMode'), 'provenance');
    assert.equal(traitGroupForKey('structureGeofencing'), 'provenance');
});

test('classifyTraitFileName routes thermostatState-group traits (prefixed + legacy)', () => {
    const thermostatCases = [
        ['nest.trait.hvac.EcoModeSettingsTrait.jsonl', 'ecoModeSettings'],
        ['ecomodesettings.jsonl', 'ecoModeSettings'],
        ['nest.trait.hvac.EcoModeTrait.jsonl', 'ecoMode'],
        ['ecomode.jsonl', 'ecoMode'],
        ['nest.trait.hvac.PreconditioningTrait.jsonl', 'preconditioning'],
        ['preconditioning.jsonl', 'preconditioning'],
        ['nest.trait.hvac.PreconditioningSettingsTrait.jsonl', 'preconditioningSettings'],
        ['preconditioningsettings.jsonl', 'preconditioningSettings'],
        ['nest.trait.hvac.FanControlTrait.jsonl', 'fanControl'],
        ['fancontrol.jsonl', 'fanControl'],
        ['nest.trait.hvac.FanControlSettingsTrait.jsonl', 'fanControlSettings'],
        ['fancontrolsettings.jsonl', 'fanControlSettings'],
        ['nest.trait.hvac.RemoteComfortSensingStateTrait.jsonl', 'remoteComfortSensingState'],
        ['remotecomfortsensingstate.jsonl', 'remoteComfortSensingState'],
        ['nest.trait.hvac.RemoteComfortSensingSettingsTrait.jsonl', 'remoteComfortSensingSettings'],
        ['remotecomfortsensingsettings.jsonl', 'remoteComfortSensingSettings'],
        ['nest.trait.hvac.TemperatureTrait.jsonl', 'temperature'],
        ['temperature.jsonl', 'temperature'],
        ['nest.trait.hvac.HumidityTrait.jsonl', 'humidity'],
        ['humidity.jsonl', 'humidity'],
        ['nest.trait.hvac.BatteryVoltageTrait.jsonl', 'batteryVoltage'],
        ['batteryvoltage.jsonl', 'batteryVoltage'],
        ['nest.trait.hvac.FilterReminderTrait.jsonl', 'filterReminder'],
        ['filterreminder.jsonl', 'filterReminder'],
        ['nest.trait.hvac.FilterReminderSettingsTrait.jsonl', 'filterReminderSettings'],
        ['filterremindersettings.jsonl', 'filterReminderSettings'],
        ['nest.trait.hvac.SeasonalSavingsTrait.jsonl', 'seasonalSavings'],
        ['seasonalsavings.jsonl', 'seasonalSavings'],
        ['nest.trait.hvac.SeasonalSavingsActionTrait.jsonl', 'seasonalSavingsAction'],
        ['seasonalsavingsaction.jsonl', 'seasonalSavingsAction'],
        ['nest.trait.hvac.SeasonalSavingsSettingsTrait.jsonl', 'seasonalSavingsSettings'],
        ['seasonalsavingssettings.jsonl', 'seasonalSavingsSettings'],
        ['nest.trait.hvac.DemandResponseTrait.jsonl', 'demandResponse'],
        ['demandresponse.jsonl', 'demandResponse'],
        ['nest.trait.hvac.DemandResponseActionTrait.jsonl', 'demandResponseAction'],
        ['demandresponseaction.jsonl', 'demandResponseAction'],
        ['nest.trait.hvac.UtilitySettingsTrait.jsonl', 'utilitySettings'],
        ['utilitysettings.jsonl', 'utilitySettings'],
        ['nest.trait.hvac.HeatPumpControlTrait.jsonl', 'heatPumpControl'],
        ['heatpumpcontrol.jsonl', 'heatPumpControl'],
        ['nest.trait.hvac.HeatPumpControlSettingsTrait.jsonl', 'heatPumpControlSettings'],
        ['heatpumpcontrolsettings.jsonl', 'heatPumpControlSettings'],
        ['nest.trait.hvac.EmergencyHeatSettingsTrait.jsonl', 'emergencyHeatSettings'],
        ['emergencyheatsettings.jsonl', 'emergencyHeatSettings'],
        ['nest.trait.hvac.EquipmentSettingsTrait.jsonl', 'equipmentSettings'],
        ['equipmentsettings.jsonl', 'equipmentSettings'],
        ['nest.trait.hvac.WiringTrait.jsonl', 'wiring'],
        ['wiring.jsonl', 'wiring'],
        ['nest.trait.hvac.HVACControlTrait.jsonl', 'hvacControl'],
        ['hvaccontrol.jsonl', 'hvacControl'],
        ['nest.trait.hvac.SafetyTemperatureTrait.jsonl', 'safetyTemperature'],
        ['safetytemperature.jsonl', 'safetyTemperature'],
        ['nest.trait.hvac.SafetyTemperatureSettingsTrait.jsonl', 'safetyTemperatureSettings'],
        ['safetytemperaturesettings.jsonl', 'safetyTemperatureSettings'],
        ['nest.trait.hvac.SafetyShutoffTrait.jsonl', 'safetyShutoff'],
        ['safetyshutoff.jsonl', 'safetyShutoff'],
        ['nest.trait.hvac.SafetyShutoffSettingsTrait.jsonl', 'safetyShutoffSettings'],
        ['safetyshutoffsettings.jsonl', 'safetyShutoffSettings'],
        ['nest.trait.hvac.AirwaveTrait.jsonl', 'airwave'],
        ['airwave.jsonl', 'airwave'],
        ['nest.trait.hvac.AirwaveSettingsTrait.jsonl', 'airwaveSettings'],
        ['airwavesettings.jsonl', 'airwaveSettings'],
        ['nest.trait.hvac.SunblockTrait.jsonl', 'sunblock'],
        ['sunblock.jsonl', 'sunblock'],
        ['nest.trait.hvac.SunblockSettingsTrait.jsonl', 'sunblockSettings'],
        ['sunblocksettings.jsonl', 'sunblockSettings'],
        ['nest.trait.hvac.LeafTrait.jsonl', 'leaf'],
        ['leaf.jsonl', 'leaf'],
        ['nest.trait.hvac.DisplaySettingsTrait.jsonl', 'displaySettings'],
        ['displaysettings.jsonl', 'displaySettings'],
        ['nest.trait.hvac.TemperatureLockSettingsTrait.jsonl', 'temperatureLockSettings'],
        ['temperaturelocksettings.jsonl', 'temperatureLockSettings'],
        ['nest.trait.hvac.PowerManagementSettingsTrait.jsonl', 'powerManagementSettings'],
        ['powermanagementsettings.jsonl', 'powerManagementSettings'],
        ['nest.trait.hvac.StructureModeSettingsTrait.jsonl', 'structureModeSettings'],
        ['structuremodesettings.jsonl', 'structureModeSettings'],
        ['nest.trait.hvac.OccupancyInputSettingsTrait.jsonl', 'occupancyInputSettings'],
        ['occupancyinputsettings.jsonl', 'occupancyInputSettings'],
        ['nest.trait.hvac.StructureLocationTrait.jsonl', 'structureLocation'],
        ['structurelocation.jsonl', 'structureLocation'],
        ['nest.trait.hvac.TimezoneTrait.jsonl', 'timezone'],
        ['timezone.jsonl', 'timezone']
    ];
    for (const [path, expectedKey] of thermostatCases) {
        const result = classifyTraitFileName(path);
        assert.equal(result.role, 'trait', path);
        assert.equal(result.traitKey, expectedKey, path);
        assert.equal(result.sourcePath, path);
    }
    // Prefixed and legacy forms resolve to the identical traitKey.
    assert.equal(
        classifyTraitFileName('nest.trait.hvac.FanControlSettingsTrait.jsonl').traitKey,
        classifyTraitFileName('fancontrolsettings.jsonl').traitKey
    );
    // thermostatState group membership.
    assert.equal(traitGroupForKey('ecoModeSettings'), 'thermostatState');
    assert.equal(traitGroupForKey('ecoMode'), 'thermostatState');
    assert.equal(traitGroupForKey('temperature'), 'thermostatState');
    assert.equal(traitGroupForKey('humidity'), 'thermostatState');
    assert.equal(traitGroupForKey('fanControl'), 'thermostatState');
    assert.equal(traitGroupForKey('timezone'), 'thermostatState');
});

test('classifyTraitFileName routes deviceHealth-group traits (prefixed + legacy)', () => {
    const deviceHealthCases = [
        ['nest.trait.hvac.DeviceInfoTrait.jsonl', 'deviceInfo'],
        ['deviceinfotrait.jsonl', 'deviceInfo'],
        ['nest.trait.hvac.SoftwareUpdateTrait.jsonl', 'softwareUpdate'],
        ['softwareupdatetrait.jsonl', 'softwareUpdate'],
        ['weave.trait.heartbeat.LivenessTrait.jsonl', 'liveness'],
        ['livenesstrait.jsonl', 'liveness'],
        ['nest.trait.hvac.WifiInterfaceTrait.jsonl', 'wifiInterface'],
        ['wifiinterfacetrait.jsonl', 'wifiInterface'],
        ['nest.trait.hvac.RadioSignalStrengthTrait.jsonl', 'radioSignalStrength'],
        ['radiosignalstrengthtrait.jsonl', 'radioSignalStrength'],
        ['nest.trait.hvac.FirmwareTrait.jsonl', 'firmware'],
        ['firmwaretrait.jsonl', 'firmware']
    ];
    for (const [path, expectedKey] of deviceHealthCases) {
        const result = classifyTraitFileName(path);
        assert.equal(result.role, 'trait', path);
        assert.equal(result.traitKey, expectedKey, path);
        assert.equal(result.sourcePath, path);
    }
    // deviceHealth group membership.
    assert.equal(traitGroupForKey('deviceInfo'), 'deviceHealth');
    assert.equal(traitGroupForKey('softwareUpdate'), 'deviceHealth');
    assert.equal(traitGroupForKey('liveness'), 'deviceHealth');
    assert.equal(traitGroupForKey('wifiInterface'), 'deviceHealth');
    assert.equal(traitGroupForKey('radioSignalStrength'), 'deviceHealth');
    assert.equal(traitGroupForKey('firmware'), 'deviceHealth');
});

test('classifyTraitFileName avoids cross-trait suffix collisions', () => {
    // TemperatureTrait must not be swallowed by TargetTemperatureSettingsTrait
    // and vice versa.
    assert.equal(classifyTraitFileName('TemperatureTrait.jsonl').traitKey, 'temperature');
    assert.equal(
        classifyTraitFileName('TargetTemperatureSettingsTrait.jsonl').traitKey,
        'targetTemperatureSettings'
    );
    // StructureModeTrait stays a trait; structuremode.jsonl stays presence;
    // StructureModeSettingsTrait is a distinct thermostatState trait.
    assert.equal(classifyTraitFileName('StructureModeTrait.jsonl').traitKey, 'structureMode');
    assert.equal(classifyTraitFileName('StructureModeSettingsTrait.jsonl').traitKey, 'structureModeSettings');
    assert.equal(classifyTraitFileName('homeaway_history/structuremode.jsonl').role, 'presence');
    // EcoModeState vs EcoModeSettings vs EcoMode stay distinct.
    assert.equal(classifyTraitFileName('EcoModeStateTrait.jsonl').traitKey, 'ecoModeState');
    assert.equal(classifyTraitFileName('EcoModeSettingsTrait.jsonl').traitKey, 'ecoModeSettings');
    assert.equal(classifyTraitFileName('EcoModeTrait.jsonl').traitKey, 'ecoMode');
    // ScheduleHold vs ScheduleHoldSettings stay distinct.
    assert.equal(classifyTraitFileName('ScheduleHoldTrait.jsonl').traitKey, 'scheduleHold');
    assert.equal(classifyTraitFileName('ScheduleHoldSettingsTrait.jsonl').traitKey, 'scheduleHoldSettings');
    // SeasonalSavings vs SeasonalSavingsAction vs SeasonalSavingsSettings.
    assert.equal(classifyTraitFileName('SeasonalSavingsTrait.jsonl').traitKey, 'seasonalSavings');
    assert.equal(classifyTraitFileName('SeasonalSavingsActionTrait.jsonl').traitKey, 'seasonalSavingsAction');
    assert.equal(classifyTraitFileName('SeasonalSavingsSettingsTrait.jsonl').traitKey, 'seasonalSavingsSettings');
    // DemandResponse vs DemandResponseAction.
    assert.equal(classifyTraitFileName('DemandResponseTrait.jsonl').traitKey, 'demandResponse');
    assert.equal(classifyTraitFileName('DemandResponseActionTrait.jsonl').traitKey, 'demandResponseAction');
    // SafetyTemperature vs SafetyTemperatureSettings; SafetyShutoff vs
    // SafetyShutoffSettings; Airwave vs AirwaveSettings; Sunblock vs
    // SunblockSettings; FanControl vs FanControlSettings; Preconditioning vs
    // PreconditioningSettings; HeatPumpControl vs HeatPumpControlSettings;
    // RemoteComfortSensingState vs RemoteComfortSensingSettings.
    assert.equal(classifyTraitFileName('SafetyTemperatureTrait.jsonl').traitKey, 'safetyTemperature');
    assert.equal(classifyTraitFileName('SafetyTemperatureSettingsTrait.jsonl').traitKey, 'safetyTemperatureSettings');
    assert.equal(classifyTraitFileName('SafetyShutoffTrait.jsonl').traitKey, 'safetyShutoff');
    assert.equal(classifyTraitFileName('SafetyShutoffSettingsTrait.jsonl').traitKey, 'safetyShutoffSettings');
    assert.equal(classifyTraitFileName('AirwaveTrait.jsonl').traitKey, 'airwave');
    assert.equal(classifyTraitFileName('AirwaveSettingsTrait.jsonl').traitKey, 'airwaveSettings');
    assert.equal(classifyTraitFileName('SunblockTrait.jsonl').traitKey, 'sunblock');
    assert.equal(classifyTraitFileName('SunblockSettingsTrait.jsonl').traitKey, 'sunblockSettings');
    assert.equal(classifyTraitFileName('FanControlTrait.jsonl').traitKey, 'fanControl');
    assert.equal(classifyTraitFileName('FanControlSettingsTrait.jsonl').traitKey, 'fanControlSettings');
    assert.equal(classifyTraitFileName('PreconditioningTrait.jsonl').traitKey, 'preconditioning');
    assert.equal(classifyTraitFileName('PreconditioningSettingsTrait.jsonl').traitKey, 'preconditioningSettings');
    assert.equal(classifyTraitFileName('HeatPumpControlTrait.jsonl').traitKey, 'heatPumpControl');
    assert.equal(classifyTraitFileName('HeatPumpControlSettingsTrait.jsonl').traitKey, 'heatPumpControlSettings');
    assert.equal(classifyTraitFileName('RemoteComfortSensingStateTrait.jsonl').traitKey, 'remoteComfortSensingState');
    assert.equal(classifyTraitFileName('RemoteComfortSensingSettingsTrait.jsonl').traitKey, 'remoteComfortSensingSettings');
    // FilterReminder vs FilterReminderSettings.
    assert.equal(classifyTraitFileName('FilterReminderTrait.jsonl').traitKey, 'filterReminder');
    assert.equal(classifyTraitFileName('FilterReminderSettingsTrait.jsonl').traitKey, 'filterReminderSettings');
});

test('classifyTraitFileName classifies messageCenter, geofenceSnapshot and partnerProgramData roles', () => {
    const messageCenter = classifyTraitFileName('Takeout/Nest/user/user_message_center.jsonl');
    assert.equal(messageCenter.role, 'messageCenter');
    assert.equal(messageCenter.traitKey, null);
    assert.equal(messageCenter.sourcePath, 'Takeout/Nest/user/user_message_center.jsonl');

    const geofence = classifyTraitFileName('geofence_info/deltaforce_bucket_data.jsonl');
    assert.equal(geofence.role, 'geofenceSnapshot');
    assert.equal(geofence.traitKey, null);
    assert.equal(geofence.sourcePath, 'geofence_info/deltaforce_bucket_data.jsonl');

    const partner = classifyTraitFileName('partner_programs/deltaforce_bucket_data.jsonl');
    assert.equal(partner.role, 'partnerProgramData');
    assert.equal(partner.traitKey, null);
    assert.equal(partner.sourcePath, 'partner_programs/deltaforce_bucket_data.jsonl');

    // Folder-segment roles do not change hvac/presence/unknown behavior.
    assert.equal(classifyTraitFileName('HvacRuntime.jsonl').role, 'hvac');
    assert.equal(classifyTraitFileName('homeaway_history/structuremode.jsonl').role, 'presence');
    assert.equal(classifyTraitFileName('NestData.jsonl').role, 'unknown');
});

test('traitGroupForKey returns the group for registered keys and null otherwise', () => {
    assert.equal(traitGroupForKey('ecoModeState'), 'provenance');
    assert.equal(traitGroupForKey('structureGeofencing'), 'provenance');
    assert.equal(traitGroupForKey('ecoMode'), 'thermostatState');
    assert.equal(traitGroupForKey('timezone'), 'thermostatState');
    assert.equal(traitGroupForKey('firmware'), 'deviceHealth');
    assert.equal(traitGroupForKey('radioSignalStrength'), 'deviceHealth');
    assert.equal(traitGroupForKey('notATrait'), null);
    assert.equal(traitGroupForKey(null), null);
    assert.equal(traitGroupForKey(undefined), null);
    assert.equal(traitGroupForKey(42), null);
});

test('TRAIT_REGISTRY entries all carry a valid group and traitKey', () => {
    const validGroups = ['provenance', 'thermostatState', 'deviceHealth'];
    assert.ok(TRAIT_REGISTRY.length > 0);
    for (const entry of TRAIT_REGISTRY) {
        assert.ok(typeof entry.traitKey === 'string' && entry.traitKey.length > 0);
        assert.ok(Array.isArray(entry.suffixes) && entry.suffixes.length > 0);
        assert.ok(typeof entry.label === 'string' && entry.label.length > 0);
        assert.ok(validGroups.indexOf(entry.group) >= 0, entry.traitKey + ' group');
        for (const suffix of entry.suffixes) {
            assert.ok(typeof suffix === 'string' && suffix.length > 0);
            assert.equal(suffix, suffix.toLowerCase());
        }
    }
    // Every registry key resolves through traitGroupForKey to its group.
    for (const entry of TRAIT_REGISTRY) {
        assert.equal(traitGroupForKey(entry.traitKey), entry.group);
    }
});

// ---------------------------------------------------------------------------
// parseTraitSnapshotWithMeta (double-encoded JSONL + metadata preservation)
// ---------------------------------------------------------------------------

test('parseTraitSnapshotWithMeta decodes Nest double-encoded JSONL styles', () => {
    const inner = { ecoMode: 'ECO_MODE_ACTIVE' };

    // Style 1: outer-quoted line with ""-doubled inner quotes.
    const style1 = '"{""log_time"":""2026-01-01T00:00:00Z"",""payload"":' +
        '{""ecoMode"":""ECO_MODE_ACTIVE""}}"';
    const result1 = parseTraitSnapshotWithMeta(style1, { sourcePath: 'ecomodestate.jsonl' });
    assert.ok(result1);
    assert.deepEqual(result1.payload, inner);

    // Style 2: outer-quoted line with the inner JSON left intact (no ""
    // doubling). decodeJsonLine strips the surrounding quotes and parses the
    // envelope directly.
    const envelope = {
        log_time: '2026-01-02T00:00:00Z',
        entity_resource_id: 'DEVICE_TEST_1',
        payload: inner
    };
    const style2 = '"' + JSON.stringify(envelope) + '"';
    const result2 = parseTraitSnapshotWithMeta(style2, { sourcePath: 'ecomodestate.jsonl' });
    assert.ok(result2);
    assert.deepEqual(result2.payload, inner);
    assert.equal(result2.logTime, '2026-01-02T00:00:00Z');
    assert.equal(result2.entityResourceId, 'DEVICE_TEST_1');

    // A genuinely double-encoded JSON string line (JSON.stringify of a JSON
    // string) now decodes to the envelope, matching style 2 metadata.
    const doubleEncodedStringLine = JSON.stringify(JSON.stringify(envelope));
    assert.deepEqual(decodeJsonLine(doubleEncodedStringLine), envelope);
    const result3 = parseTraitSnapshotWithMeta(doubleEncodedStringLine, {
        sourcePath: 'ecomodestate.jsonl'
    });
    assert.ok(result3);
    assert.deepEqual(result3.payload, inner);
    assert.equal(result3.logTime, '2026-01-02T00:00:00Z');
    assert.equal(result3.entityResourceId, 'DEVICE_TEST_1');
});

test('parseTraitSnapshotWithMeta preserves traitKey, sourcePath and availability metadata', () => {
    const payload = {
        ecoMode: 'ECO_MODE_ACTIVE',
        actorMethod: 'HVAC_ACTOR_METHOD_LOCAL',
        timeOfAction: '2026-01-05T10:00:00Z',
        changeReason: 'ECO_MODE_CHANGE_REASON_OCCUPANCY'
    };
    const line = JSON.stringify({
        log_time: '2026-01-05T10:05:00Z',
        entity_resource_id: 'DEVICE_TEST_1',
        payload
    });
    const result = parseTraitSnapshotWithMeta(line, {
        sourcePath: 'nest/trait/hvac/EcoModeStateTrait.jsonl'
    });
    assert.ok(result);
    assert.equal(result.traitKey, 'ecoModeState');
    assert.equal(result.sourcePath, 'nest/trait/hvac/EcoModeStateTrait.jsonl');
    assert.equal(result.available, true);
    assert.equal(result.logTime, '2026-01-05T10:05:00Z');
    assert.equal(result.entityResourceId, 'DEVICE_TEST_1');
    assert.deepEqual(result.payload, payload);
    assert.equal(result.stale, false);
    assert.equal(result.actor.method, 'HVAC_ACTOR_METHOD_LOCAL');
    assert.equal(result.actor.timeOfAction, '2026-01-05T10:00:00Z');

    // Explicit meta.traitKey overrides the filename-derived key.
    const overridden = parseTraitSnapshotWithMeta(line, {
        traitKey: 'customKey',
        sourcePath: 'ecomodestate.jsonl'
    });
    assert.equal(overridden.traitKey, 'customKey');
});

test('parseTraitSnapshotWithMeta picks the latest snapshot by log_time across entities', () => {
    const lines = [
        JSON.stringify({
            log_time: '2026-01-01T00:00:00Z',
            entity_resource_id: 'DEVICE_TEST_1',
            payload: { ecoMode: 'ECO_MODE_INACTIVE' }
        }),
        JSON.stringify({
            log_time: '2026-01-03T00:00:00Z',
            entity_resource_id: 'DEVICE_TEST_2',
            payload: { ecoMode: 'ECO_MODE_ACTIVE' }
        }),
        JSON.stringify({
            log_time: '2026-01-02T00:00:00Z',
            entity_resource_id: 'DEVICE_TEST_1',
            payload: { ecoMode: 'ECO_MODE_INACTIVE' }
        })
    ];
    const result = parseTraitSnapshotWithMeta(lines.join('\n'), {
        sourcePath: 'ecomodestate.jsonl'
    });
    assert.ok(result);
    assert.equal(result.logTime, '2026-01-03T00:00:00Z');
    assert.equal(result.entityResourceId, 'DEVICE_TEST_2');
    assert.deepEqual(result.payload, { ecoMode: 'ECO_MODE_ACTIVE' });
});

test('parseTraitSnapshotWithMeta marks empty {} payloads unavailable and 2022 placeholders stale', () => {
    // Empty {} payload -> unavailable and stale.
    const empty = parseTraitSnapshotWithMeta(JSON.stringify({
        log_time: '2026-01-05T00:00:00Z',
        entity_resource_id: 'DEVICE_TEST_1',
        payload: {}
    }), { sourcePath: 'ecomodestate.jsonl' });
    assert.ok(empty);
    assert.equal(empty.available, false);
    assert.equal(empty.stale, true);

    // Stale 2022-era placeholder timestamp -> unavailable content but stale.
    const placeholder = parseTraitSnapshotWithMeta(JSON.stringify({
        log_time: '2022-06-15T12:00:00Z',
        entity_resource_id: 'DEVICE_TEST_1',
        payload: { ecoMode: 'ECO_MODE_ACTIVE' }
    }), { sourcePath: 'ecomodestate.jsonl' });
    assert.ok(placeholder);
    // A 2022-era placeholder timestamp is never available, but its payload
    // and metadata are preserved for diagnostics.
    assert.equal(placeholder.available, false);
    assert.equal(placeholder.stale, true);
    assert.deepEqual(placeholder.payload, { ecoMode: 'ECO_MODE_ACTIVE' });
    assert.equal(placeholder.logTime, '2022-06-15T12:00:00Z');
    assert.equal(placeholder.entityResourceId, 'DEVICE_TEST_1');

    // Fresh snapshot -> available and not stale.
    const fresh = parseTraitSnapshotWithMeta(JSON.stringify({
        log_time: '2026-01-05T00:00:00Z',
        entity_resource_id: 'DEVICE_TEST_1',
        payload: { ecoMode: 'ECO_MODE_ACTIVE' }
    }), { sourcePath: 'ecomodestate.jsonl' });
    assert.ok(fresh);
    assert.equal(fresh.available, true);
    assert.equal(fresh.stale, false);
});

test('parseTraitSnapshotWithMeta returns null for empty or garbage text', () => {
    assert.equal(parseTraitSnapshotWithMeta('', {}), null);
    assert.equal(parseTraitSnapshotWithMeta('not json', {}), null);
    assert.equal(parseTraitSnapshotWithMeta(null, {}), null);
});

test('parseTraitSnapshot backward compatibility holds alongside the meta parser', () => {
    const inner = { hvacMode: 'HEAT', temperature: 21.5 };
    const wrapped = JSON.stringify({ payload: { value: inner } });
    assert.deepEqual(parseTraitSnapshot(wrapped), inner);
    assert.deepEqual(parseTraitSnapshotWithMeta(wrapped, {}).payload, inner);

    const plain = JSON.stringify({ temperature: 22 });
    assert.deepEqual(parseTraitSnapshot(plain), { temperature: 22 });
    assert.deepEqual(parseTraitSnapshotWithMeta(plain, {}).payload, { temperature: 22 });

    // Last non-empty line wins for the legacy parser on multi-line text.
    const multi = JSON.stringify({ payload: { a: 1 } }) + '\n' + JSON.stringify({ payload: { b: 2 } });
    assert.deepEqual(parseTraitSnapshot(multi), { b: 2 });

    assert.equal(parseTraitSnapshot(''), null);
    assert.equal(parseTraitSnapshot('not json'), null);
    assert.equal(parseTraitSnapshot(null), null);
});

// ---------------------------------------------------------------------------
// normalizeEcoSnapshot
// ---------------------------------------------------------------------------

test('normalizeEcoSnapshot maps Active, Inactive and Unknown states', () => {
    const active = normalizeEcoSnapshot({
        available: true,
        stale: false,
        payload: { ecoMode: 'ECO_MODE_ACTIVE' },
        logTime: '2026-01-05T00:00:00Z',
        entityResourceId: 'DEVICE_TEST_1',
        sourcePath: 'nest/trait/hvac/EcoModeStateTrait.jsonl'
    });
    assert.equal(active.available, true);
    assert.equal(active.rawMode, 'ECO_MODE_ACTIVE');
    assert.equal(active.active, true);
    assert.equal(active.displayState, 'Active');
    assert.equal(active.logTime, '2026-01-05T00:00:00Z');
    assert.equal(active.entityResourceId, 'DEVICE_TEST_1');
    assert.equal(active.source, 'EcoModeStateTrait');

    const inactive = normalizeEcoSnapshot({
        available: true,
        stale: false,
        payload: { ecoMode: 'ECO_MODE_INACTIVE' }
    });
    assert.equal(inactive.available, true);
    assert.equal(inactive.active, false);
    assert.equal(inactive.displayState, 'Inactive');

    // Missing mode -> Unknown with active: null.
    const unknown = normalizeEcoSnapshot({
        available: true,
        stale: false,
        payload: { actorMethod: 'HVAC_ACTOR_METHOD_LOCAL' }
    });
    assert.equal(unknown.rawMode, null);
    assert.equal(unknown.active, null);
    assert.equal(unknown.displayState, 'Unknown');

    // Stale snapshot -> unavailable.
    const stale = normalizeEcoSnapshot({
        available: true,
        stale: true,
        payload: { ecoMode: 'ECO_MODE_ACTIVE' }
    });
    assert.equal(stale.available, false);
    assert.equal(stale.displayState, 'Unknown');
    assert.equal(stale.active, null);

    // Non-object input is safe.
    const none = normalizeEcoSnapshot(null);
    assert.equal(none.available, false);
    assert.equal(none.displayState, 'Unknown');
    assert.equal(none.source, 'ecoModeStateTrait');
});

test('normalizeEcoSnapshot preserves actor method, time and change reason labels', () => {
    const snapshot = normalizeEcoSnapshot({
        available: true,
        stale: false,
        payload: {
            ecoMode: 'ECO_MODE_ACTIVE',
            actorMethod: 'HVAC_ACTOR_METHOD_LOCAL',
            actorTimeOfAction: '2026-01-05T09:30:00Z',
            changeReason: 'ECO_MODE_CHANGE_REASON_OCCUPANCY'
        }
    });
    assert.equal(snapshot.actorMethod, 'HVAC_ACTOR_METHOD_LOCAL');
    assert.equal(snapshot.actorLabel, 'Local');
    assert.equal(snapshot.actorTimeOfAction, '2026-01-05T09:30:00Z');
    assert.equal(snapshot.changeReason, 'ECO_MODE_CHANGE_REASON_OCCUPANCY');
    assert.equal(snapshot.changeReasonLabel, 'Occupancy');

    // Nested actor object variant.
    const nested = normalizeEcoSnapshot({
        available: true,
        stale: false,
        payload: {
            ecoMode: 'ECO_MODE_INACTIVE',
            actor: { method: 'HVAC_ACTOR_METHOD_MOBILE_APP', timeOfAction: '2026-01-06T08:00:00Z' }
        }
    });
    assert.equal(nested.actorMethod, 'HVAC_ACTOR_METHOD_MOBILE_APP');
    assert.equal(nested.actorLabel, 'Mobile app');
    assert.equal(nested.actorTimeOfAction, '2026-01-06T08:00:00Z');
});

test('normalizeActorMethodLabel maps all known actor methods', () => {
    assert.equal(normalizeActorMethodLabel('HVAC_ACTOR_METHOD_LOCAL'), 'Local');
    assert.equal(normalizeActorMethodLabel('HVAC_ACTOR_METHOD_MOBILE_APP'), 'Mobile app');
    assert.equal(normalizeActorMethodLabel('HVAC_ACTOR_METHOD_PHONE'), 'Mobile app');
    assert.equal(normalizeActorMethodLabel('HVAC_ACTOR_METHOD_SCHEDULE_LEARNING'), 'Schedule learning');
    assert.equal(normalizeActorMethodLabel('HVAC_ACTOR_METHOD_STRUCTURE_OR_UTILITY'), 'System/Utility');
    assert.equal(normalizeActorMethodLabel('HVAC_ACTOR_METHOD_SYSTEM'), 'System/Utility');
    assert.equal(normalizeActorMethodLabel('HVAC_ACTOR_METHOD_UTILITY'), 'System/Utility');
    // Bare suffixes and case-insensitivity.
    assert.equal(normalizeActorMethodLabel('local'), 'Local');
    assert.equal(normalizeActorMethodLabel('mobile_app'), 'Mobile app');
    assert.equal(normalizeActorMethodLabel('schedule_learning'), 'Schedule learning');
    // Unknown/missing input.
    assert.equal(normalizeActorMethodLabel('SOMETHING_ELSE'), 'Unknown');
    assert.equal(normalizeActorMethodLabel(null), 'Unknown');
    assert.equal(normalizeActorMethodLabel(undefined), 'Unknown');
    assert.equal(normalizeActorMethodLabel(42), 'Unknown');
});

test('normalizeChangeReasonLabel maps all known change reasons', () => {
    assert.equal(normalizeChangeReasonLabel('ECO_MODE_CHANGE_REASON_OCCUPANCY'), 'Occupancy');
    assert.equal(normalizeChangeReasonLabel('ECO_MODE_CHANGE_REASON_SCHEDULE'), 'Schedule');
    assert.equal(normalizeChangeReasonLabel('ECO_MODE_CHANGE_REASON_GEOFENCE'), 'Geofence');
    assert.equal(normalizeChangeReasonLabel('ECO_MODE_CHANGE_REASON_MANUAL'), 'Manual');
    assert.equal(normalizeChangeReasonLabel('ECO_MODE_CHANGE_REASON_APP'), 'App');
    // Bare suffixes and case-insensitivity.
    assert.equal(normalizeChangeReasonLabel('occupancy'), 'Occupancy');
    assert.equal(normalizeChangeReasonLabel('schedule'), 'Schedule');
    // Unmapped/missing input.
    assert.equal(normalizeChangeReasonLabel('SOMETHING_ELSE'), 'Unknown');
    assert.equal(normalizeChangeReasonLabel(null), 'Unknown');
    assert.equal(normalizeChangeReasonLabel(undefined), 'Unknown');
});

// ---------------------------------------------------------------------------
// normalizeEcoSettings
// ---------------------------------------------------------------------------

test('normalizeEcoSettings extracts targets and structureModeFollowEnabled', () => {
    const settings = normalizeEcoSettings({
        available: true,
        stale: false,
        payload: {
            ecoCoolTemp: 29,
            ecoHeatTemp: 18,
            configuredCoolTemp: 27,
            configuredHeatTemp: 20,
            structureModeFollowEnabled: true
        },
        logTime: '2026-01-05T00:00:00Z',
        entityResourceId: 'DEVICE_TEST_1',
        sourcePath: 'nest/trait/hvac/EcoModeSettingsTrait.jsonl'
    });
    assert.equal(settings.available, true);
    assert.equal(settings.ecoCoolTemp, 29);
    assert.equal(settings.ecoHeatTemp, 18);
    assert.equal(settings.configuredCoolTemp, 27);
    assert.equal(settings.configuredHeatTemp, 20);
    assert.equal(settings.structureModeFollowEnabled, true);
    assert.equal(settings.logTime, '2026-01-05T00:00:00Z');
    assert.equal(settings.entityResourceId, 'DEVICE_TEST_1');
    assert.equal(settings.source, 'EcoModeSettingsTrait');

    // EcoModeTrait payload: current values fall back as configured values.
    const ecoModeTrait = normalizeEcoSettings({
        available: true,
        stale: false,
        payload: { ecoCoolTemp: 28.5, ecoHeatTemp: 17.5, structureModeFollowEnabled: false }
    });
    assert.equal(ecoModeTrait.ecoCoolTemp, 28.5);
    assert.equal(ecoModeTrait.ecoHeatTemp, 17.5);
    assert.equal(ecoModeTrait.configuredCoolTemp, 28.5);
    assert.equal(ecoModeTrait.configuredHeatTemp, 17.5);
    assert.equal(ecoModeTrait.structureModeFollowEnabled, false);

    // Missing follow flag stays null; snake_case variants are tolerated.
    const snake = normalizeEcoSettings({
        available: true,
        stale: false,
        payload: {
            eco_cool_temp: '26',
            eco_heat_temp: '16',
            structure_mode_follow_enabled: 'true'
        }
    });
    assert.equal(snake.ecoCoolTemp, 26);
    assert.equal(snake.ecoHeatTemp, 16);
    assert.equal(snake.structureModeFollowEnabled, true);

    const noFollow = normalizeEcoSettings({
        available: true,
        stale: false,
        payload: { ecoCoolTemp: 24, ecoHeatTemp: 15 }
    });
    assert.equal(noFollow.structureModeFollowEnabled, null);

    // Unavailable/empty snapshots report unavailable with null targets.
    const unavailable = normalizeEcoSettings({ available: true, stale: true, payload: {} });
    assert.equal(unavailable.available, false);
    assert.equal(unavailable.ecoCoolTemp, null);
    assert.equal(unavailable.ecoHeatTemp, null);
    assert.equal(unavailable.structureModeFollowEnabled, null);
    assert.equal(normalizeEcoSettings(null).available, false);
});

// ---------------------------------------------------------------------------
// summarizeEcoMode
// ---------------------------------------------------------------------------

function ecoRecord(iso, extra) {
    const rec = Object.assign({ timestamp: new Date(iso).toISOString() }, extra || {});
    return rec;
}

test('summarizeEcoMode prefers exact structuremode spans over runtime counters inside the covered window', () => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    const t1 = Date.parse('2026-01-01T02:00:00Z');
    // Runtime counters claim manual-away for the whole window, but the exact
    // structuremode history says HOME for the first hour and AWAY for the
    // second hour; the exact spans must win inside the covered window.
    const records = [];
    for (let ms = t0; ms < t1; ms += 900000) {
        records.push(ecoRecord(new Date(ms).toISOString(), { manual_away_time: 3600 }));
    }
    const events = [
        { timestampMs: t0, structureMode: 'HOME', changeReason: 'schedule' },
        { timestampMs: Date.parse('2026-01-01T01:00:00Z'), structureMode: 'AWAY', changeReason: 'geofence_exit' }
    ];
    // exactCoverage extends the exact window to the full range so the AWAY
    // event's span is non-degenerate.
    const summary = summarizeEcoMode(records, events, null, {
        rangeStart: t0,
        rangeEnd: t1,
        exactCoverage: { startMs: t0, endMs: t1 }
    });
    assert.equal(summary.totals.coveredMs, 7200000);
    // First hour is exact HOME, second hour is exact AWAY (counted as autoAway).
    assert.equal(summary.totals.homeMs, 3600000);
    assert.equal(summary.totals.autoAwayMs, 3600000);
    // Runtime manual counters are ignored inside the covered window.
    assert.equal(summary.totals.manualAwayMs, 0);
    assert.equal(summary.awayPct, 50);
    assert.equal(summary.autoAwayPct, 50);
    assert.equal(summary.manualAwayPct, 0);
    assert.equal(summary.ecoModeHistory.provenance, 'exact_structuremode');
    assert.equal(summary.ecoModeHistory.spans.length, 2);
    assert.equal(summary.ecoModeHistory.spans[0].state, 'HOME');
    assert.equal(summary.ecoModeHistory.spans[1].state, 'AWAY');
    assert.equal(summary.availability.exactStructuremodeHistory, true);
    assert.equal(summary.availability.geofenceStatus, 'present');
});

test('summarizeEcoMode falls back to runtime away counters outside the exact window and keeps manual/auto separate', () => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    // Exact window covers only the first 30 minutes (HOME), the rest of the
    // hour plus the following hour fall back to runtime counters.
    const records = [
        ecoRecord('2026-01-01T00:00:00Z', { manual_away_time: 3600 }),
        ecoRecord('2026-01-01T00:15:00Z', { manual_away_time: 3600 }),
        ecoRecord('2026-01-01T00:30:00Z', { auto_away_time: 3600 }),
        ecoRecord('2026-01-01T00:45:00Z', { auto_away_time: 3600 }),
        ecoRecord('2026-01-01T01:00:00Z', { auto_away_time: 3600 })
    ];
    const events = [
        { timestampMs: t0, structureMode: 'HOME', changeReason: 'schedule' },
        { timestampMs: Date.parse('2026-01-01T00:30:00Z'), structureMode: 'AWAY', changeReason: 'geofence_exit' }
    ];
    const summary = summarizeEcoMode(records, events, null, {
        rangeStart: t0,
        rangeEnd: Date.parse('2026-01-01T01:15:00Z'),
        defaultIntervalMs: 900000
    });
    // Exact HOME span covers 00:00-00:30; runtime manual-away covers
    // 00:00-00:30 but is superseded inside the window; runtime auto-away
    // covers 00:30-01:15 outside the window.
    assert.equal(summary.totals.homeMs, 1800000);
    assert.equal(summary.totals.manualAwayMs, 0);
    assert.equal(summary.totals.autoAwayMs, 2700000);
    assert.equal(summary.manualEpisodes.length, 0);
    assert.equal(summary.autoEpisodes.length, 1);
    assert.equal(summary.autoEpisodes[0].source, 'auto-away');
    assert.equal(summary.autoEpisodes[0].start, '2026-01-01T00:30:00.000Z');
    assert.equal(summary.autoEpisodes[0].end, '2026-01-01T01:15:00.000Z');
    // Percentages stay separate per source.
    const expectedAutoPct = (2700000 / 4500000) * 100;
    assert.ok(Math.abs(summary.autoAwayPct - expectedAutoPct) < 1e-9);
    assert.equal(summary.manualAwayPct, 0);
    assert.equal(summary.awayPct, expectedAutoPct);
});

test('summarizeEcoMode clips durations when rangeStart/rangeEnd cut across an away interval', () => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    // Away interval 00:30-01:30, but the active range is 00:45-01:00, so the
    // reported away time must be clipped to 15 minutes.
    const records = [
        ecoRecord('2026-01-01T00:30:00Z', { auto_away_time: 3600 }),
        ecoRecord('2026-01-01T00:45:00Z', { auto_away_time: 3600 }),
        ecoRecord('2026-01-01T01:00:00Z', { auto_away_time: 3600 }),
        ecoRecord('2026-01-01T01:15:00Z', { auto_away_time: 3600 })
    ];
    const summary = summarizeEcoMode(records, [], null, {
        rangeStart: Date.parse('2026-01-01T00:45:00Z'),
        rangeEnd: Date.parse('2026-01-01T01:00:00Z'),
        defaultIntervalMs: 900000
    });
    assert.equal(summary.totals.coveredMs, 900000);
    assert.equal(summary.totals.autoAwayMs, 900000);
    assert.equal(summary.awayPct, 100);
    assert.equal(summary.autoEpisodes.length, 1);
    assert.equal(summary.autoEpisodes[0].start, '2026-01-01T00:45:00.000Z');
    assert.equal(summary.autoEpisodes[0].end, '2026-01-01T01:00:00.000Z');
    assert.equal(summary.autoEpisodes[0].durationMs, 900000);
});

test('summarizeEcoMode explicit snapshot populates only current; provenance reflects exact vs inferred history', () => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    const records = [
        ecoRecord('2026-01-01T00:00:00Z', { auto_away_time: 3600 }),
        ecoRecord('2026-01-01T00:15:00Z', { auto_away_time: 3600 })
    ];
    const traitSnapshots = {
        ecoModeState: {
            available: true,
            stale: false,
            payload: { ecoMode: 'ECO_ACTIVE', actorMethod: 'HVAC_ACTOR_METHOD_LOCAL' }
        }
    };
    // No exact events: historical provenance is inferred_runtime.
    const inferred = summarizeEcoMode(records, [], traitSnapshots, { rangeStart: t0 });
    assert.equal(inferred.currentSource, 'explicit_snapshot');
    assert.equal(inferred.current.available, true);
    assert.equal(inferred.current.displayState, 'Active');
    assert.equal(inferred.ecoModeHistory.provenance, 'inferred_runtime');
    assert.equal(inferred.availability.exactStructuremodeHistory, false);

    // With exact events, historical provenance becomes exact_structuremode
    // while the explicit snapshot still only feeds `current`.
    const withExact = summarizeEcoMode(records, [
        { timestampMs: t0, structureMode: 'HOME', changeReason: 'manual' },
        { timestampMs: Date.parse('2026-01-01T00:30:00Z'), structureMode: 'AWAY', changeReason: 'manual' }
    ], traitSnapshots, { rangeStart: t0 });
    assert.equal(withExact.ecoModeHistory.provenance, 'exact_structuremode');
    assert.equal(withExact.availability.exactStructuremodeHistory, true);
    assert.equal(withExact.currentSource, 'explicit_snapshot');
});

test('summarizeEcoMode toggles all five availability flags', () => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    const records = [ecoRecord('2026-01-01T00:00:00Z', { auto_away_time: 600 })];
    // Baseline: runtime counters only, no snapshots, no exact events.
    const baseline = summarizeEcoMode(records, [], null, { rangeStart: t0 });
    assert.equal(baseline.availability.runtimeAwayCounters, true);
    assert.equal(baseline.availability.explicitEcoSnapshot, false);
    assert.equal(baseline.availability.ecoModeSettings, false);
    assert.equal(baseline.availability.exactStructuremodeHistory, false);
    assert.equal(baseline.availability.geofenceStatus, 'unknown');

    // Add an explicit Eco snapshot and settings trait.
    const withSnapshots = summarizeEcoMode(records, [], {
        ecoModeState: { available: true, stale: false, payload: { ecoMode: 'ECO_INACTIVE' } },
        ecoModeSettings: { available: true, stale: false, payload: { ecoCoolTemp: 26, ecoHeatTemp: 16 } }
    }, { rangeStart: t0 });
    assert.equal(withSnapshots.availability.explicitEcoSnapshot, true);
    assert.equal(withSnapshots.availability.ecoModeSettings, true);
    assert.equal(withSnapshots.ecoModeSettings.ecoCoolTemp, 26);
    assert.equal(withSnapshots.ecoModeSettings.ecoHeatTemp, 16);

    // Exact events without a geofence reason -> geofenceStatus 'absent'.
    const noGeofence = summarizeEcoMode(records, [
        { timestampMs: t0, structureMode: 'HOME', changeReason: 'manual' },
        { timestampMs: Date.parse('2026-01-01T00:30:00Z'), structureMode: 'AWAY', changeReason: 'manual' }
    ], null, { rangeStart: t0 });
    assert.equal(noGeofence.availability.geofenceStatus, 'absent');
    assert.equal(noGeofence.availability.exactStructuremodeHistory, true);

    // Exact events with a geofence reason -> geofenceStatus 'present'.
    const withGeofence = summarizeEcoMode(records, [
        { timestampMs: t0, structureMode: 'HOME', changeReason: 'manual' },
        { timestampMs: Date.parse('2026-01-01T00:30:00Z'), structureMode: 'AWAY', changeReason: 'geofence_exit' }
    ], null, { rangeStart: t0 });
    assert.equal(withGeofence.availability.geofenceStatus, 'present');

    // No runtime counters anywhere.
    const noCounters = summarizeEcoMode([ecoRecord('2026-01-01T00:00:00Z')], [], null, { rangeStart: t0 });
    assert.equal(noCounters.availability.runtimeAwayCounters, false);
});

test('summarizeEcoMode reports away setpoints from away-classified records', () => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    const records = [
        ecoRecord('2026-01-01T00:00:00Z', {
            auto_away_time: 3600,
            away_heating_temp: 16,
            away_cooling_temp: 29
        }),
        ecoRecord('2026-01-01T00:15:00Z', {
            auto_away_time: 3600,
            away_heating_temp: 15,
            away_cooling_temp: 30
        }),
        // Home record setpoints must not leak into away setpoints.
        ecoRecord('2026-01-01T00:30:00Z', { away_heating_temp: 99, away_cooling_temp: 99 })
    ];
    const summary = summarizeEcoMode(records, [], null, { rangeStart: t0 });
    assert.equal(summary.awaySetpoints.heat, 15);
    assert.equal(summary.awaySetpoints.cool, 29);
    assert.deepEqual(summary.awaySetpoints.heatValues, [15, 16]);
    assert.deepEqual(summary.awaySetpoints.coolValues, [29, 30]);
});

test('summarizeEcoMode returns zeroed totals for empty or non-array input', () => {
    const empty = summarizeEcoMode([], [], null, {});
    assert.equal(empty.totals.coveredMs, 0);
    assert.equal(empty.totals.manualAwayMs, 0);
    assert.equal(empty.totals.autoAwayMs, 0);
    assert.equal(empty.totals.awayMs, 0);
    assert.equal(empty.totals.homeMs, 0);
    assert.equal(empty.totals.unknownMs, 0);
    assert.equal(empty.manualAwayPct, 0);
    assert.equal(empty.autoAwayPct, 0);
    assert.equal(empty.awayPct, 0);
    assert.deepEqual(empty.manualEpisodes, []);
    assert.deepEqual(empty.autoEpisodes, []);
    assert.equal(empty.current, null);
    assert.equal(empty.currentSource, null);
    assert.equal(empty.ecoModeSettings, null);
    assert.equal(empty.availability.explicitEcoSnapshot, false);
    assert.equal(empty.availability.ecoModeSettings, false);
    assert.equal(empty.availability.runtimeAwayCounters, false);
    assert.equal(empty.availability.exactStructuremodeHistory, false);
    assert.equal(empty.availability.geofenceStatus, 'unknown');

    // Non-array garbage never throws and yields zeroed totals.
    const garbage = summarizeEcoMode(null, 'nope', 42, null);
    assert.equal(garbage.totals.coveredMs, 0);
    assert.equal(garbage.totals.awayMs, 0);
});

// ---------------------------------------------------------------------------
// summarizeEquipmentState
// ---------------------------------------------------------------------------

test('summarizeEquipmentState sums heating/cooling/off, stage, aux/emergency/alt heat, fan and airwave times', () => {
    const records = [
        {
            timestamp: '2026-01-01T00:00:00Z',
            interval_end: '2026-01-01T00:15:00Z',
            heating_time: 600000,
            cooling_time: 0,
            off_time: 300000,
            heat_stage1_time: 300000,
            heat_stage2_time: 200000,
            heat_stage3_time: 100000,
            cool_stage1_time: 0,
            cool_stage2_time: 0,
            cool_stage3_time: 0,
            aux_heat_time: 120000,
            emergency_heat_time: 60000,
            alt_heat1_time: 30000,
            alt_heat2_time: 20000,
            fan_time: 450000,
            airwave_time: 90000,
            heat_mode_time: 600000,
            cool_mode_time: 0,
            heatcool_mode_time: 0,
            off_mode_time: 300000
        },
        {
            timestamp: '2026-01-01T00:15:00Z',
            interval_end: '2026-01-01T00:30:00Z',
            heating_time: 0,
            cooling_time: 900000,
            off_time: 0,
            heat_stage1_time: 0,
            heat_stage2_time: 0,
            heat_stage3_time: 0,
            cool_stage1_time: 500000,
            cool_stage2_time: 400000,
            cool_stage3_time: 0,
            aux_heat_time: 0,
            emergency_heat_time: 0,
            alt_heat1_time: 0,
            alt_heat2_time: 0,
            fan_time: 300000,
            airwave_time: 0,
            heat_mode_time: 0,
            cool_mode_time: 900000,
            heatcool_mode_time: 0,
            off_mode_time: 0
        }
    ];
    const summary = summarizeEquipmentState(records);
    assert.equal(summary.runtime.heating, 600000);
    assert.equal(summary.runtime.cooling, 900000);
    assert.equal(summary.runtime.off, 300000);
    assert.deepEqual(summary.runtime.stages, {
        heat1: 300000, heat2: 200000, heat3: 100000,
        cool1: 500000, cool2: 400000, cool3: 0
    });
    assert.equal(summary.runtime.auxHeat, 120000);
    assert.equal(summary.runtime.emergencyHeat, 60000);
    assert.equal(summary.runtime.altHeat1, 30000);
    assert.equal(summary.runtime.altHeat2, 20000);
    assert.equal(summary.runtime.fan, 750000);
    assert.equal(summary.runtime.airwave, 90000);
    assert.equal(summary.runtime.heatMode, 600000);
    assert.equal(summary.runtime.coolMode, 900000);
    assert.equal(summary.runtime.heatCoolMode, 0);
    assert.equal(summary.runtime.offMode, 300000);
    assert.equal(summary.runtime.auxHeatIntervals, 1);
    assert.equal(summary.runtime.emergencyHeatIntervals, 1);
    assert.equal(summary.availability.hasStageData, true);
    assert.equal(summary.availability.hasFanData, true);
    assert.equal(summary.availability.hasAuxData, true);
});

test('summarizeEquipmentState counts mode switches across heat/cool/heatcool/off', () => {
    const records = [
        { timestamp: '2026-01-01T00:00:00Z', interval_end: '2026-01-01T00:15:00Z', heat_mode_time: 900000 },
        { timestamp: '2026-01-01T00:15:00Z', interval_end: '2026-01-01T00:30:00Z', cool_mode_time: 900000 },
        { timestamp: '2026-01-01T00:30:00Z', interval_end: '2026-01-01T00:45:00Z', heat_mode_time: 900000 },
        { timestamp: '2026-01-01T00:45:00Z', interval_end: '2026-01-01T01:00:00Z' }, // all-zero -> off
        { timestamp: '2026-01-01T01:00:00Z', interval_end: '2026-01-01T01:15:00Z', heatcool_mode_time: 900000 }
    ];
    const summary = summarizeEquipmentState(records);
    assert.equal(summary.modeSwitches, 4);
    assert.deepEqual(summary.modeSwitchCounts, {
        'heat->cool': 1,
        'cool->heat': 1,
        'heat->off': 1,
        'off->heatcool': 1
    });
});

test('summarizeEquipmentState merges contiguous runs within gapToleranceMs and splits beyond it', () => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    function rec(startMs, endMs, heating) {
        return {
            timestamp: new Date(startMs).toISOString(),
            interval_end: new Date(endMs).toISOString(),
            heating_time: heating ? endMs - startMs : 0
        };
    }
    // Run A: two heating records with a 60s hole (within a 5-minute tolerance).
    // Run B: heating records separated by a 10-minute hole (beyond tolerance).
    const records = [
        rec(t0, t0 + 300000, true),
        rec(t0 + 360000, t0 + 660000, true),
        rec(t0 + 1260000, t0 + 1560000, true)
    ];
    const tolerant = summarizeEquipmentState(records, { gapToleranceMs: 300000 });
    // Within-tolerance hole keeps one run; its length is the summed observed
    // active runtime (300000 + 300000), NOT the wall-clock span.
    // The 10-minute hole splits the next run (300000).
    assert.equal(tolerant.runs.count, 2);
    assert.deepEqual(tolerant.runs.lengthsMs, [600000, 300000]);
    assert.equal(tolerant.runs.maxMs, 600000);
    assert.equal(tolerant.runs.minMs, 300000);
    assert.equal(tolerant.runs.meanMs, 450000);
    assert.equal(tolerant.runs.medianMs, 450000);

    // With zero tolerance the first hole splits the run into two.
    const strict = summarizeEquipmentState(records, { gapToleranceMs: 0 });
    assert.equal(strict.runs.count, 3);
});

test('summarizeEquipmentState counts short cycles against shortCycleThresholdMs', () => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    const records = [
        // Short heating run: 60s.
        { timestamp: new Date(t0).toISOString(), interval_end: new Date(t0 + 60000).toISOString(), heating_time: 60000 },
        // Off gap, then a long heating run: 10 minutes.
        { timestamp: new Date(t0 + 600000).toISOString(), interval_end: new Date(t0 + 1200000).toISOString(), heating_time: 600000 }
    ];
    const summary = summarizeEquipmentState(records, { shortCycleThresholdMs: 300000 });
    assert.equal(summary.shortCycles.thresholdMs, 300000);
    assert.equal(summary.shortCycles.count, 1);
    assert.deepEqual(summary.shortCycles.lengthsMs, [60000]);
});

test('summarizeEquipmentState reports coverage, gaps and clips to the supplied range', () => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    const records = [
        { timestamp: new Date(t0).toISOString(), interval_end: new Date(t0 + 900000).toISOString(), heating_time: 300000 },
        // 30-minute hole (beyond the 15-minute expected spacing).
        { timestamp: new Date(t0 + 2700000).toISOString(), interval_end: new Date(t0 + 3600000).toISOString(), heating_time: 300000 }
    ];
    const summary = summarizeEquipmentState(records, { expectedIntervalMs: 900000 });
    assert.equal(summary.coverage.intervalCount, 2);
    assert.equal(summary.coverage.coveredMs, 1800000);
    assert.equal(summary.coverage.expectedMs, 3600000);
    assert.equal(summary.coverage.gapCount, 1);
    assert.equal(summary.coverage.gaps[0].startMs, t0 + 900000);
    assert.equal(summary.coverage.gaps[0].endMs, t0 + 2700000);
    assert.equal(summary.coverage.gaps[0].durationMs, 1800000);
    assert.equal(summary.availability.hasGapData, true);
    assert.equal(summary.range.startMs, t0);
    assert.equal(summary.range.endMs, t0 + 3600000);

    // Range clipping: a record entirely outside the range is dropped and a
    // record partially inside is clipped.
    const clipped = summarizeEquipmentState(records, {
        rangeStart: t0 + 450000,
        rangeEnd: t0 + 3150000
    });
    assert.equal(clipped.coverage.intervalCount, 2);
    assert.equal(clipped.range.startMs, t0 + 450000);
    assert.equal(clipped.range.endMs, t0 + 3150000);
    // First record clipped to 450s, second clipped to 450s.
    assert.equal(clipped.coverage.coveredMs, 900000);

    // Empty input yields a zeroed result without throwing.
    const empty = summarizeEquipmentState([]);
    assert.equal(empty.coverage.coveredMs, 0);
    assert.equal(empty.coverage.gapCount, 0);
    assert.equal(empty.availability.hasRecords, false);
    assert.equal(empty.modeSwitches, 0);
});

// ---------------------------------------------------------------------------
// extractTraitEvents
// ---------------------------------------------------------------------------

test('extractTraitEvents emits one event per timestamped snapshot at its exact recorded timestamp', () => {
    const t1 = Date.parse('2026-01-01T00:00:00Z');
    const t2 = Date.parse('2026-03-01T00:00:00Z');
    const snapshots = {
        ecoModeState: JSON.stringify({ timeOfAction: new Date(t2).toISOString(), ecoMode: 'ECO_ACTIVE' }) + '\n' +
            JSON.stringify({ timeOfAction: new Date(t1).toISOString(), ecoMode: 'ECO_INACTIVE' })
    };
    const events = extractTraitEvents(snapshots);
    // Two snapshots -> exactly two events, at their own timestamps, sorted
    // ascending; nothing is synthesized or spread in between.
    assert.equal(events.length, 2);
    assert.equal(events[0].timestampMs, t1);
    assert.equal(events[1].timestampMs, t2);
    assert.equal(events[0].timestamp, new Date(t1).toISOString());
    assert.equal(events[1].timestamp, new Date(t2).toISOString());
    assert.equal(events[0].traitKey, 'ecoModeState');
    assert.equal(events[0].displayState, 'Inactive');
    assert.equal(events[1].displayState, 'Active');
    assert.equal(events.skippedCount, 0);
});

test('extractTraitEvents drops snapshots without parseable timestamps and counts them as skipped', () => {
    const t1 = Date.parse('2026-01-01T00:00:00Z');
    const snapshots = {
        ecoModeState: JSON.stringify({ ecoMode: 'ECO_ACTIVE' }) + '\n' + // no timestamp
            JSON.stringify({ timeOfAction: new Date(t1).toISOString(), ecoMode: 'ECO_ACTIVE' }),
        ecoModeSettings: JSON.stringify({ ecoCoolTemp: 26 }) // no timestamp
    };
    const events = extractTraitEvents(snapshots);
    assert.equal(events.length, 1);
    assert.equal(events[0].timestampMs, t1);
    assert.equal(events.skippedCount, 2);
    const withSkipped = require('../presenceUtils').extractTraitEventsWithSkipped(snapshots);
    assert.equal(withSkipped.skipped, 2);
    assert.equal(withSkipped.events.length, 1);
});

test('extractTraitEvents assigns provenance explicit_snapshot / exact_structuremode / inferred_runtime', () => {
    const t1 = Date.parse('2026-01-01T00:00:00Z');
    const snapshots = {
        ecoModeState: { timeOfAction: new Date(t1).toISOString(), ecoMode: 'ECO_ACTIVE' },
        structureMode: { timeOfAction: new Date(t1 + 60000).toISOString(), structureMode: 'AWAY', changeReason: 'geofence_exit' }
    };
    const events = extractTraitEvents(snapshots);
    assert.equal(events.length, 2);
    assert.equal(events[0].provenance, 'explicit_snapshot');
    assert.equal(events[1].provenance, 'exact_structuremode');
    assert.equal(events[1].changeReasonLabel, 'Geofence');

    // options.provenance forces inferred_runtime for every event.
    const inferred = extractTraitEvents(snapshots, { provenance: 'inferred_runtime' });
    assert.equal(inferred[0].provenance, 'inferred_runtime');
    assert.equal(inferred[1].provenance, 'inferred_runtime');

    // Entries explicitly flagged inferred === true are inferred_runtime.
    const flagged = extractTraitEvents([
        { traitKey: 'ecoModeState', inferred: true, timeOfAction: new Date(t1).toISOString(), ecoMode: 'ECO_ACTIVE' }
    ]);
    assert.equal(flagged.length, 1);
    assert.equal(flagged[0].provenance, 'inferred_runtime');
});

test('extractTraitEvents covers all five actor labels and Eco display states', () => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    const snapshots = [
        { traitKey: 'ecoModeState', timeOfAction: new Date(t0).toISOString(), ecoMode: 'ECO_ACTIVE', actorMethod: 'HVAC_ACTOR_METHOD_LOCAL' },
        { traitKey: 'ecoModeState', timeOfAction: new Date(t0 + 60000).toISOString(), ecoMode: 'ECO_INACTIVE', actorMethod: 'HVAC_ACTOR_METHOD_MOBILE_APP' },
        { traitKey: 'ecoModeState', timeOfAction: new Date(t0 + 120000).toISOString(), ecoMode: 'ECO_ACTIVE', actorMethod: 'HVAC_ACTOR_METHOD_SCHEDULE_LEARNING' },
        { traitKey: 'ecoModeState', timeOfAction: new Date(t0 + 180000).toISOString(), ecoMode: 'ECO_ACTIVE', actorMethod: 'HVAC_ACTOR_METHOD_STRUCTURE_OR_UTILITY' },
        { traitKey: 'ecoModeState', timeOfAction: new Date(t0 + 240000).toISOString(), ecoMode: 'ECO_ACTIVE', actorMethod: 'HVAC_ACTOR_METHOD_SOMETHING_ELSE' }
    ];
    const events = extractTraitEvents(snapshots);
    assert.equal(events.length, 5);
    assert.deepEqual(events.map(e => e.actorLabel), [
        'Local', 'Mobile app', 'Schedule learning', 'System/Utility', 'Unknown'
    ]);
    assert.deepEqual(events.map(e => e.displayState), ['Active', 'Inactive', 'Active', 'Active', 'Active']);
    // Eco-state events carry Eco display labels.
    assert.equal(events[0].label, 'Eco Active');
    assert.equal(events[1].label, 'Eco Inactive');
});

test('extractTraitEvents tolerates non-array/non-object input without throwing', () => {
    assert.deepEqual(extractTraitEvents(null), []);
    assert.deepEqual(extractTraitEvents(undefined), []);
    assert.deepEqual(extractTraitEvents('garbage'), []);
    assert.equal(extractTraitEvents(null).skippedCount, 0);
});

// ---------------------------------------------------------------------------
// summarizeDeviceHealth
// ---------------------------------------------------------------------------

function healthRecord(iso, extra) {
    return Object.assign({ timestamp: new Date(iso).toISOString() }, extra || {});
}

test('summarizeDeviceHealth detects coverage gaps and sparse ranges from synthetic HVAC records', () => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    const records = [
        healthRecord('2026-01-01T00:00:00Z', { heating_time: 300000 }),
        // 30-minute hole beyond the 15-minute expected spacing.
        healthRecord('2026-01-01T00:45:00Z', { heating_time: 300000 })
    ];
    const summary = summarizeDeviceHealth(records, null, null, { expectedIntervalMs: 900000 });
    assert.equal(summary.coverage.intervalCount, 2);
    assert.equal(summary.coverage.gapCount, 1);
    assert.equal(summary.coverage.gaps[0].durationMs, 1800000);
    // 50% coverage is below the 80% minimum, so the range is sparse too.
    assert.equal(summary.coverage.sparse, true);
    const codes = summary.warnings.map(w => w.code);
    assert.ok(codes.includes('data_gap'));
    assert.ok(codes.includes('sparse_range'));

    // Dense records covering the full range are not sparse and warn nothing
    // about coverage.
    const dense = summarizeDeviceHealth([
        healthRecord('2026-01-01T00:00:00Z', { heating_time: 300000 }),
        healthRecord('2026-01-01T00:15:00Z', { heating_time: 300000 }),
        healthRecord('2026-01-01T00:30:00Z', { heating_time: 300000 })
    ], null, null, { expectedIntervalMs: 900000 });
    assert.equal(dense.coverage.sparse, false);
    assert.equal(dense.coverage.gapCount, 0);
    assert.ok(!dense.warnings.some(w => w.code === 'sparse_range'));
    assert.ok(!dense.warnings.some(w => w.code === 'data_gap'));

    // A single interval is sparse and warns.
    const sparse = summarizeDeviceHealth([healthRecord('2026-01-01T00:00:00Z')], null, null, {});
    assert.equal(sparse.coverage.sparse, true);
    assert.ok(sparse.warnings.some(w => w.code === 'sparse_range'));
});

test('summarizeDeviceHealth reports a single missing 15-minute bucket as a data_gap warning', () => {
    const records = [
        healthRecord('2026-03-04T00:00:00Z', { interval_end: '2026-03-04T00:15:00Z', heating_time: 300000 }),
        // The 00:15-00:30 bucket is missing entirely.
        healthRecord('2026-03-04T00:30:00Z', { interval_end: '2026-03-04T00:45:00Z', heating_time: 300000 })
    ];
    const summary = summarizeDeviceHealth(records, null, null, {});
    assert.equal(summary.coverage.gapCount, 1);
    assert.equal(summary.coverage.gaps[0].durationMs, 900000);
    assert.ok(summary.warnings.some(w => w.code === 'data_gap'));
});

test('summarizeDeviceHealth surfaces current device/software/liveness/wifi/firmware/battery snapshots including stale ones', () => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    const traitSnapshots = {
        deviceState: {
            available: true, stale: false, logTime: new Date(t0).toISOString(),
            payload: { hvacMode: 'heat', temperature: 21.5 }
        },
        software: {
            available: true, stale: false, logTime: new Date(t0).toISOString(),
            payload: { softwareVersion: '5.2.1', softwareUpdateTime: new Date(t0 - 86400000).toISOString() }
        },
        liveness: {
            available: true, stale: false, logTime: new Date(t0).toISOString(),
            payload: { online: true }
        },
        wifi: {
            available: true, stale: false, logTime: new Date(t0).toISOString(),
            payload: { wifiRssi: -55, wifiSsid: 'TEST_NETWORK' }
        },
        firmware: {
            available: true, stale: true, logTime: new Date(t0).toISOString(),
            payload: { firmwareVersion: '2.4.0' }
        },
        battery: {
            available: true, stale: false, logTime: new Date(t0).toISOString(),
            payload: { batteryLevel: 82 }
        }
    };
    const summary = summarizeDeviceHealth([], traitSnapshots, null, {});
    assert.equal(summary.device.available, true);
    assert.equal(summary.device.hvacMode, 'heat');
    assert.equal(summary.device.temperature, 21.5);
    assert.equal(summary.device.stale, false);
    assert.equal(summary.software.available, true);
    assert.equal(summary.software.softwareVersion, '5.2.1');
    assert.equal(summary.liveness.available, true);
    assert.equal(summary.liveness.online, true);
    assert.equal(summary.wifi.available, true);
    assert.equal(summary.wifi.rssi, -55);
    assert.equal(summary.wifi.ssid, 'TEST_NETWORK');
    assert.equal(summary.firmware.available, true);
    assert.equal(summary.firmware.firmwareVersion, '2.4.0');
    // Stale snapshot is flagged and warned about.
    assert.equal(summary.firmware.stale, true);
    assert.equal(summary.battery.available, true);
    assert.equal(summary.battery.batteryLevel, 82);
    assert.ok(summary.warnings.some(w => w.code === 'trait_stale' && w.traitKey === 'firmware'));
});

test('summarizeDeviceHealth computes filter runtime vs threshold with message-center reminders sorted by recency', () => {
    const t0 = Date.parse('2026-01-01T00:00:00Z');
    const traitSnapshots = {
        filterRuntime: {
            available: true, stale: false, logTime: new Date(t0).toISOString(),
            payload: { filterRuntimeHours: 90 }
        }
    };
    const messageCenter = {
        messages: [
            { id: 'm1', title: 'Filter reminder', message: 'Replace the filter', timestamp: new Date(t0 - 2 * 86400000).toISOString(), read: false },
            { id: 'm2', title: 'Software update', message: 'New version available', timestamp: new Date(t0 - 86400000).toISOString(), read: true },
            { id: 'm3', title: 'Filter check', message: 'Filter runtime is high', timestamp: new Date(t0).toISOString(), read: false }
        ]
    };
    const summary = summarizeDeviceHealth([], traitSnapshots, messageCenter, { filterRuntimeThresholdHours: 100 });
    assert.equal(summary.filter.runtimeHours, 90);
    assert.equal(summary.filter.runtimeSeconds, 324000);
    assert.equal(summary.filter.thresholdHours, 100);
    assert.equal(summary.filter.thresholdSeconds, 360000);
    assert.equal(summary.filter.replacementNeeded, false);
    assert.ok(Math.abs(summary.filter.levelPct - 10) < 1e-9);
    assert.equal(summary.filter.lastChanged, new Date(t0).toISOString());
    // Reminders: only filter-mentioning messages, sorted newest first.
    assert.equal(summary.messageCenter.totalCount, 3);
    assert.equal(summary.messageCenter.unreadCount, 2);
    assert.equal(summary.messageCenter.reminders.length, 2);
    assert.equal(summary.messageCenter.reminders[0].id, 'm3');
    assert.equal(summary.messageCenter.reminders[1].id, 'm1');
    assert.deepEqual(summary.filter.reminders.map(r => r.id), ['m3', 'm1']);

    // Runtime at/over threshold flips replacementNeeded and warns.
    const over = summarizeDeviceHealth([], {
        filterRuntime: {
            available: true, stale: false, logTime: new Date(t0).toISOString(),
            payload: { filterRuntimeSeconds: 400000 }
        }
    }, null, { filterRuntimeThresholdHours: 100 });
    assert.equal(over.filter.replacementNeeded, true);
    assert.ok(over.warnings.some(w => w.code === 'filter_replacement_needed'));
});

test('summarizeDeviceHealth warns for absent traits and degrades to nulls without throwing', () => {
    // Absent trait snapshot -> trait_missing warning.
    const summary = summarizeDeviceHealth([], {
        ecoModeState: { available: false, stale: false, payload: null }
    }, null, {});
    assert.ok(summary.warnings.some(w => w.code === 'trait_missing'));
    assert.equal(summary.device, null);
    assert.equal(summary.software, null);
    assert.equal(summary.liveness, null);
    assert.equal(summary.wifi, null);
    assert.equal(summary.firmware, null);
    assert.equal(summary.battery, null);
    assert.equal(summary.filter.runtimeHours, null);
    assert.equal(summary.filter.replacementNeeded, null);
    assert.equal(summary.filter.levelPct, null);
    assert.deepEqual(summary.filter.reminders, []);
    assert.equal(summary.messageCenter.totalCount, 0);
    assert.equal(summary.messageCenter.unreadCount, 0);
    assert.ok(summary.warnings.some(w => w.code === 'filter_runtime_missing'));

    // Garbage inputs never throw.
    const garbage = summarizeDeviceHealth(null, 'nope', 42, null);
    assert.equal(garbage.coverage.intervalCount, 0);
    assert.equal(garbage.device, null);
    assert.ok(Array.isArray(garbage.warnings));
});

test('summarizeDeviceHealth never surfaces current values from a 2022-placeholder snapshot', () => {
    // A trait snapshot whose winning log_time is a 2022-era placeholder is
    // parsed as unavailable+stale, so it must not supply any current value
    // and must emit a stale/missing warning.
    const placeholderLine = JSON.stringify({
        log_time: '2022-06-15T12:00:00Z',
        entity_resource_id: 'DEVICE_TEST_1',
        payload: {
            hvacMode: 'heat',
            temperature: 21.5,
            softwareVersion: '5.2.1',
            online: true,
            wifiRssi: -55,
            firmwareVersion: '2.4.0',
            batteryLevel: 82,
            filterRuntimeHours: 90
        }
    });
    const traitSnapshots = {
        deviceState: placeholderLine,
        software: placeholderLine,
        liveness: placeholderLine,
        wifi: placeholderLine,
        firmware: placeholderLine,
        battery: placeholderLine,
        filterRuntime: placeholderLine
    };
    const summary = summarizeDeviceHealth([], traitSnapshots, null, {});

    // No current value is surfaced from the placeholder snapshot.
    assert.equal(summary.device, null);
    assert.equal(summary.software, null);
    assert.equal(summary.liveness, null);
    assert.equal(summary.wifi, null);
    assert.equal(summary.firmware, null);
    assert.equal(summary.battery, null);
    assert.equal(summary.filter.runtimeHours, null);
    assert.equal(summary.filter.replacementNeeded, null);

    // The trait is reported unavailable+stale and warned about.
    assert.equal(summary.traits.deviceState.available, false);
    assert.equal(summary.traits.deviceState.stale, true);
    assert.ok(summary.warnings.some(
        w => (w.code === 'trait_stale' || w.code === 'trait_missing') &&
             w.traitKey === 'deviceState'));
    // Filter runtime could not be sourced, so it warns as missing.
    assert.ok(summary.warnings.some(w => w.code === 'filter_runtime_missing'));
});

// ---------------------------------------------------------------------------
// Gate-2 regressions: Eco default range, snapshot without history range,
// exact away classification/episodes, away-setpoint scoping, trait-key
// routing, equipment clipping/coverage/runs, trait-event provenance.
// All fixtures below are inline and synthetic.
// ---------------------------------------------------------------------------

test('summarizeEcoMode single runtime record without interval_end reports the full default away duration', () => {
    const t0 = Date.parse('2026-02-01T00:00:00Z');
    // One runtime record with auto_away_time and NO interval_end, no range
    // options at all: the default 15-minute interval must fill the away
    // duration instead of reporting zero.
    const records = [{ timestamp: new Date(t0).toISOString(), auto_away_time: 3600 }];
    const summary = summarizeEcoMode(records, [], null);
    assert.equal(summary.totals.coveredMs, 900000);
    assert.equal(summary.totals.autoAwayMs, 900000);
    assert.equal(summary.totals.awayMs, 900000);
    assert.equal(summary.totals.manualAwayMs, 0);
    assert.equal(summary.awayPct, 100);
    assert.equal(summary.autoAwayPct, 100);
    assert.equal(summary.autoEpisodes.length, 1);
    assert.equal(summary.autoEpisodes[0].start, '2026-02-01T00:00:00.000Z');
    assert.equal(summary.autoEpisodes[0].end, '2026-02-01T00:15:00.000Z');
    assert.equal(summary.autoEpisodes[0].durationMs, 900000);
    assert.equal(summary.autoEpisodes[0].source, 'auto-away');
    assert.deepEqual(summary.manualEpisodes, []);

    // A configured defaultIntervalMs replaces the 900000 default.
    const configured = summarizeEcoMode(records, [], null, { defaultIntervalMs: 600000 });
    assert.equal(configured.totals.coveredMs, 600000);
    assert.equal(configured.totals.autoAwayMs, 600000);
    assert.equal(configured.autoEpisodes[0].durationMs, 600000);
    assert.equal(configured.autoEpisodes[0].end, '2026-02-01T00:10:00.000Z');
});

test('summarizeEcoMode explicit snapshot without any history range reports current with zeroed totals', () => {
    const summary = summarizeEcoMode([], [], {
        ecoModeState: { available: true, stale: false, payload: { ecoMode: 'ECO_MODE_ACTIVE' } }
    });
    // No derivable history range: totals stay zeroed but the explicit
    // snapshot still resolves `current`.
    assert.equal(summary.totals.coveredMs, 0);
    assert.equal(summary.totals.awayMs, 0);
    assert.equal(summary.totals.homeMs, 0);
    assert.ok(summary.current);
    assert.equal(summary.current.available, true);
    assert.equal(summary.current.displayState, 'Active');
    assert.equal(summary.currentSource, 'explicit_snapshot');
    assert.equal(summary.availability.explicitEcoSnapshot, true);
    assert.equal(summary.availability.runtimeAwayCounters, false);
    assert.equal(summary.availability.exactStructuremodeHistory, false);
    assert.equal(summary.availability.geofenceStatus, 'unknown');
    assert.deepEqual(summary.manualEpisodes, []);
    assert.deepEqual(summary.autoEpisodes, []);
});

test('summarizeEcoMode classifies exact AWAY spans by changeReason with matching episodes', () => {
    const t0 = Date.parse('2026-02-02T00:00:00Z');
    const t1 = Date.parse('2026-02-02T00:30:00Z');
    const t2 = Date.parse('2026-02-02T01:00:00Z');

    // Manual AWAY reason -> manualAwayMs with a matching manual episode.
    // The range/coverage extend past the last event so its AWAY span is
    // non-degenerate (the same pattern the existing exact-window tests use).
    const manual = summarizeEcoMode([], [
        { timestampMs: t0, structureMode: 'HOME', changeReason: 'schedule' },
        { timestampMs: t1, structureMode: 'AWAY', changeReason: 'manual' }
    ], null, {
        rangeStart: t0,
        rangeEnd: t2,
        exactCoverage: { startMs: t0, endMs: t2 }
    });
    assert.equal(manual.totals.manualAwayMs, 1800000);
    assert.equal(manual.totals.autoAwayMs, 0);
    assert.equal(manual.totals.unclassifiedAwayMs, 0);
    assert.equal(manual.totals.homeMs, 1800000);
    assert.equal(manual.manualEpisodes.length, 1);
    assert.equal(manual.manualEpisodes[0].start, '2026-02-02T00:30:00.000Z');
    assert.equal(manual.manualEpisodes[0].end, '2026-02-02T01:00:00.000Z');
    assert.equal(manual.manualEpisodes[0].durationMs, 1800000);
    assert.deepEqual(manual.autoEpisodes, []);

    // Occupancy/geofence AWAY reason -> autoAwayMs with a matching auto episode.
    const auto = summarizeEcoMode([], [
        { timestampMs: t0, structureMode: 'HOME', changeReason: 'schedule' },
        { timestampMs: t1, structureMode: 'AWAY', changeReason: 'geofence_exit' }
    ], null, {
        rangeStart: t0,
        rangeEnd: t2,
        exactCoverage: { startMs: t0, endMs: t2 }
    });
    assert.equal(auto.totals.autoAwayMs, 1800000);
    assert.equal(auto.totals.manualAwayMs, 0);
    assert.equal(auto.totals.unclassifiedAwayMs, 0);
    assert.equal(auto.autoEpisodes.length, 1);
    assert.equal(auto.autoEpisodes[0].start, '2026-02-02T00:30:00.000Z');
    assert.equal(auto.autoEpisodes[0].end, '2026-02-02T01:00:00.000Z');
    assert.equal(auto.autoEpisodes[0].durationMs, 1800000);
    assert.deepEqual(auto.manualEpisodes, []);

    // Reason-less AWAY span contributes only unclassifiedAwayMs.
    const unclassified = summarizeEcoMode([], [
        { timestampMs: t0, structureMode: 'HOME', changeReason: 'schedule' },
        { timestampMs: t1, structureMode: 'AWAY' }
    ], null, {
        rangeStart: t0,
        rangeEnd: t2,
        exactCoverage: { startMs: t0, endMs: t2 }
    });
    assert.equal(unclassified.totals.unclassifiedAwayMs, 1800000);
    assert.equal(unclassified.totals.manualAwayMs, 0);
    assert.equal(unclassified.totals.autoAwayMs, 0);
    assert.equal(unclassified.totals.awayMs, 1800000);
    assert.deepEqual(unclassified.manualEpisodes, []);
    assert.deepEqual(unclassified.autoEpisodes, []);
});

test('summarizeEcoMode away setpoints are scoped to the active range and to exact precedence', () => {
    const t0 = Date.parse('2026-02-03T00:00:00Z');
    // (a) An away record entirely before rangeStart contributes no setpoints.
    const beforeRange = [
        ecoRecord('2026-02-02T23:00:00Z', { auto_away_time: 3600, away_heating_temp: 12, away_cooling_temp: 31 }),
        ecoRecord('2026-02-02T23:30:00Z', { auto_away_time: 3600, away_heating_temp: 13, away_cooling_temp: 32 })
    ];
    const scoped = summarizeEcoMode(beforeRange, [], null, {
        rangeStart: t0,
        rangeEnd: Date.parse('2026-02-03T01:00:00Z')
    });
    assert.equal(scoped.awaySetpoints.heat, null);
    assert.equal(scoped.awaySetpoints.cool, null);
    assert.deepEqual(scoped.awaySetpoints.heatValues, []);
    assert.deepEqual(scoped.awaySetpoints.coolValues, []);

    // (b) A runtime-away record covered by an exact HOME span contributes no
    // away setpoints even though the runtime counter says away.
    const coveredByExactHome = [
        ecoRecord('2026-02-03T00:00:00Z', { auto_away_time: 3600, away_heating_temp: 14, away_cooling_temp: 33 }),
        ecoRecord('2026-02-03T00:15:00Z', { auto_away_time: 3600, away_heating_temp: 15, away_cooling_temp: 34 })
    ];
    const exactHome = summarizeEcoMode(coveredByExactHome, [
        { timestampMs: t0, structureMode: 'HOME', changeReason: 'schedule' }
    ], null, {
        rangeStart: t0,
        rangeEnd: Date.parse('2026-02-03T00:45:00Z'),
        exactCoverage: { startMs: t0, endMs: Date.parse('2026-02-03T00:45:00Z') }
    });
    assert.equal(exactHome.totals.homeMs, 2700000);
    assert.equal(exactHome.totals.autoAwayMs, 0);
    assert.deepEqual(exactHome.awaySetpoints.heatValues, []);
    assert.deepEqual(exactHome.awaySetpoints.coolValues, []);
    assert.equal(exactHome.awaySetpoints.heat, null);
    assert.equal(exactHome.awaySetpoints.cool, null);
});

test('summarizeEcoMode routes trait snapshots given as mixed-casing filename keys', () => {
    const t0 = Date.parse('2026-02-04T00:00:00Z');
    const records = [ecoRecord('2026-02-04T00:00:00Z', { auto_away_time: 600 })];
    // Filename-form keys in mixed casing must resolve through the registry.
    const summary = summarizeEcoMode(records, [], {
        'nest.trait.hvac.EcoModeStateTrait.jsonl': {
            available: true,
            stale: false,
            payload: { ecoMode: 'ECO_MODE_INACTIVE' }
        },
        'EcoModeSettingsTrait': {
            available: true,
            stale: false,
            payload: { ecoCoolTemp: 27, ecoHeatTemp: 17, structureModeFollowEnabled: true }
        }
    }, { rangeStart: t0 });
    assert.ok(summary.current);
    assert.equal(summary.current.available, true);
    assert.equal(summary.current.displayState, 'Inactive');
    assert.equal(summary.currentSource, 'explicit_snapshot');
    assert.equal(summary.availability.explicitEcoSnapshot, true);
    assert.ok(summary.ecoModeSettings);
    assert.equal(summary.ecoModeSettings.ecoCoolTemp, 27);
    assert.equal(summary.ecoModeSettings.ecoHeatTemp, 17);
    assert.equal(summary.ecoModeSettings.structureModeFollowEnabled, true);
    assert.equal(summary.availability.ecoModeSettings, true);
});

test('summarizeEquipmentState clips runtime contributions when rangeStart/rangeEnd cut an interval', () => {
    const t0 = Date.parse('2026-02-05T00:00:00Z');
    // Record spans 00:00-00:30 but the range starts at 00:15: only the
    // in-range half of the interval contributes.
    const records = [
        {
            timestamp: new Date(t0).toISOString(),
            interval_end: new Date(t0 + 1800000).toISOString(),
            heating_time: 600000
        },
        {
            timestamp: new Date(t0 + 1800000).toISOString(),
            interval_end: new Date(t0 + 2700000).toISOString(),
            heating_time: 300000
        }
    ];
    const summary = summarizeEquipmentState(records, {
        rangeStart: t0 + 900000,
        rangeEnd: t0 + 2250000
    });
    // First record clipped to 15 of 30 minutes -> heating 300000;
    // second record clipped to 7.5 of 15 minutes -> heating 150000.
    assert.equal(summary.runtime.heating, 450000);
    // Coverage reflects the clipped durations, not the declared intervals.
    assert.equal(summary.coverage.coveredMs, 1350000);
});

test('summarizeEquipmentState reports leading and trailing coverage gaps sorted ascending', () => {
    const t0 = Date.parse('2026-02-06T00:00:00Z');
    // Records cover 00:15-00:45 within an explicit 00:00-01:00 range, so a
    // leading gap (00:00-00:15) and a trailing gap (00:45-01:00) exist.
    const records = [
        {
            timestamp: new Date(t0 + 900000).toISOString(),
            interval_end: new Date(t0 + 1800000).toISOString(),
            heating_time: 300000
        },
        {
            timestamp: new Date(t0 + 1800000).toISOString(),
            interval_end: new Date(t0 + 2700000).toISOString(),
            heating_time: 300000
        }
    ];
    const summary = summarizeEquipmentState(records, {
        rangeStart: t0,
        rangeEnd: t0 + 3600000
    });
    assert.equal(summary.coverage.gapCount, 2);
    assert.equal(summary.coverage.gaps.length, 2);
    // Gaps sorted ascending by startMs: leading gap first, trailing gap last.
    assert.equal(summary.coverage.gaps[0].startMs, t0);
    assert.equal(summary.coverage.gaps[0].endMs, t0 + 900000);
    assert.equal(summary.coverage.gaps[0].durationMs, 900000);
    assert.equal(summary.coverage.gaps[1].startMs, t0 + 2700000);
    assert.equal(summary.coverage.gaps[1].endMs, t0 + 3600000);
    assert.equal(summary.coverage.gaps[1].durationMs, 900000);
    const starts = summary.coverage.gaps.map(g => g.startMs);
    assert.deepEqual(starts, [...starts].sort((a, b) => a - b));
    assert.ok(summary.coverage.coveragePct < 100);
    assert.equal(summary.availability.hasGapData, true);
});

test('summarizeEquipmentState run lengths use summed active-runtime spans with gap tolerance and short-cycle filtering', () => {
    const t0 = Date.parse('2026-02-07T00:00:00Z');
    function heatRec(startMs, endMs, heatingMs) {
        return {
            timestamp: new Date(startMs).toISOString(),
            interval_end: new Date(endMs).toISOString(),
            heating_time: heatingMs
        };
    }
    // Run lengths are summed observed active runtime, not wall-clock spans:
    // two 5-minute buckets separated by a 60s hole (within a 5-minute
    // tolerance) stay in ONE run whose length is 120000 + 180000 = 300000.
    const records = [
        heatRec(t0, t0 + 300000, 120000),
        heatRec(t0 + 360000, t0 + 660000, 180000),
        // Preceded by a hole LARGER than the tolerance -> splits into its
        // own run; the following hole is exactly gapToleranceMs (5 minutes),
        // so the next record stays in the SAME run.
        heatRec(t0 + 1260000, t0 + 1560000, 300000),
        heatRec(t0 + 1860000, t0 + 2160000, 300000),
        // Preceded by a hole larger than the tolerance -> splits again.
        heatRec(t0 + 2760000, t0 + 3060000, 300000)
    ];
    const summary = summarizeEquipmentState(records, {
        gapToleranceMs: 300000,
        shortCycleThresholdMs: 300000
    });
    // Run 1: 120000 + 180000 = 300000 of observed active runtime.
    // Run 2: the tolerance-equal hole keeps the two 300000 records in ONE
    // run -> 300000 + 300000 = 600000.
    // Run 3: 300000; the larger hole split the run.
    assert.equal(summary.runs.count, 3);
    assert.deepEqual(summary.runs.lengthsMs, [600000, 300000, 300000]);
    assert.equal(summary.runs.maxMs, 600000);
    assert.equal(summary.runs.minMs, 300000);
    // Short cycles: runs within shortCycleThresholdMs (<= 300000).
    assert.equal(summary.shortCycles.thresholdMs, 300000);
    assert.equal(summary.shortCycles.count, 2);
    assert.deepEqual(summary.shortCycles.lengthsMs, [300000, 300000]);
});

test('summarizeEquipmentState treats a 15-minute bucket with 60s of heating as a short cycle', () => {
    const t0 = Date.parse('2026-03-01T00:00:00Z');
    const records = [
        {
            timestamp: new Date(t0).toISOString(),
            interval_end: new Date(t0 + 900000).toISOString(),
            heating_time: 60000
        }
    ];
    // Default options: shortCycleThresholdMs defaults to 300000.
    const summary = summarizeEquipmentState(records);
    assert.equal(summary.shortCycles.thresholdMs, 300000);
    assert.deepEqual(summary.runs.lengthsMs, [60000]);
    assert.equal(summary.shortCycles.count, 1);
    assert.deepEqual(summary.shortCycles.lengthsMs, [60000]);
});

test('summarizeEquipmentState excludes off periods from runs and short cycles', () => {
    const t0 = Date.parse('2026-03-02T00:00:00Z');
    const records = [
        {
            timestamp: new Date(t0).toISOString(),
            interval_end: new Date(t0 + 900000).toISOString(),
            heating_time: 120000
        },
        // Off period: no time fields at all.
        {
            timestamp: new Date(t0 + 900000).toISOString(),
            interval_end: new Date(t0 + 1800000).toISOString()
        },
        {
            timestamp: new Date(t0 + 1800000).toISOString(),
            interval_end: new Date(t0 + 2700000).toISOString(),
            heating_time: 120000
        }
    ];
    // With zero tolerance the off record splits the two heating records into
    // separate runs; the off period contributes no run or short-cycle entry.
    const summary = summarizeEquipmentState(records, { gapToleranceMs: 0 });
    assert.equal(summary.runs.count, 2);
    assert.deepEqual(summary.runs.lengthsMs, [120000, 120000]);
    assert.equal(summary.shortCycles.count, 2);
    assert.deepEqual(summary.shortCycles.lengthsMs, [120000, 120000]);

    // An off-only record set reports no runs and no short cycles.
    const offOnly = summarizeEquipmentState([
        { timestamp: new Date(t0).toISOString(), interval_end: new Date(t0 + 900000).toISOString() }
    ], { gapToleranceMs: 0 });
    assert.equal(offOnly.runs.count, 0);
    assert.deepEqual(offOnly.runs.lengthsMs, []);
    assert.equal(offOnly.shortCycles.count, 0);
});

test('summarizeEquipmentState reports a single missing 15-minute bucket as one gap', () => {
    const t0 = Date.parse('2026-03-03T00:00:00Z');
    const records = [
        {
            timestamp: new Date(t0).toISOString(),
            interval_end: new Date(t0 + 900000).toISOString(),
            heating_time: 300000
        },
        // The 00:15-00:30 bucket is missing entirely.
        {
            timestamp: new Date(t0 + 1800000).toISOString(),
            interval_end: new Date(t0 + 2700000).toISOString(),
            heating_time: 300000
        }
    ];
    // Default options: gapToleranceMs = 0, so the missing bucket yields one
    // 900000 ms gap.
    const summary = summarizeEquipmentState(records);
    assert.equal(summary.coverage.intervalCount, 2);
    assert.equal(summary.coverage.gapCount, 1);
    assert.deepEqual(summary.coverage.gaps, [{
        startMs: t0 + 900000,
        endMs: t0 + 1800000,
        durationMs: 900000
    }]);
    assert.equal(summary.coverage.expectedMs, 2700000);
    assert.equal(summary.coverage.coveredMs, 1800000);
    assert.ok(summary.coverage.coveragePct < 100);
    assert.equal(summary.availability.hasGapData, true);

    // A contiguous 15-minute cadence produces no gaps.
    const contiguous = summarizeEquipmentState([
        {
            timestamp: new Date(t0).toISOString(),
            interval_end: new Date(t0 + 900000).toISOString(),
            heating_time: 300000
        },
        {
            timestamp: new Date(t0 + 900000).toISOString(),
            interval_end: new Date(t0 + 1800000).toISOString(),
            heating_time: 300000
        },
        {
            timestamp: new Date(t0 + 1800000).toISOString(),
            interval_end: new Date(t0 + 2700000).toISOString(),
            heating_time: 300000
        }
    ]);
    assert.equal(contiguous.coverage.gapCount, 0);
});

// ---------------------------------------------------------------------------
// Gate-3 regressions: Eco trait-key routing fix. A targets-only EcoModeTrait
// map must populate ecoModeSettings without fabricating `current`; legacy
// ecomodesettingstrait / ecomodestatetrait keys must route correctly; state
// evidence must be enforced. All fixtures inline and synthetic.
// ---------------------------------------------------------------------------

test('summarizeEcoMode targets-only EcoModeTrait map populates settings but no current', () => {
    const summary = summarizeEcoMode([], [], {
        ecoMode: {
            available: true,
            stale: false,
            payload: {
                ecoCoolTemp: 78,
                ecoHeatTemp: 62,
                structureModeFollowEnabled: true
            }
        }
    });
    // Targets-only payload carries no Eco state field, so `current` must not
    // be fabricated from it.
    assert.equal(summary.current, null);
    assert.equal(summary.currentSource, null);
    assert.equal(summary.availability.explicitEcoSnapshot, false);
    // The same entry still feeds ecoModeSettings.
    assert.ok(summary.ecoModeSettings);
    assert.equal(summary.ecoModeSettings.ecoCoolTemp, 78);
    assert.equal(summary.ecoModeSettings.ecoHeatTemp, 62);
    assert.equal(summary.ecoModeSettings.structureModeFollowEnabled, true);
    assert.equal(summary.availability.ecoModeSettings, true);
    // Committed availability shape stays intact.
    assert.deepEqual(Object.keys(summary.availability).sort(), [
        'ecoModeSettings',
        'exactStructuremodeHistory',
        'explicitEcoSnapshot',
        'geofenceStatus',
        'runtimeAwayCounters'
    ].sort());
});

test('summarizeEcoMode filename-form EcoModeTrait key behaves identically to the bare key', () => {
    const fixture = {
        available: true,
        stale: false,
        payload: {
            ecoCoolTemp: 78,
            ecoHeatTemp: 62,
            structureModeFollowEnabled: true
        }
    };
    // Real filename form with mixed casing resolves through the registry to
    // the same ecoModeSettings bucket as the bare 'ecoMode' key.
    const summary = summarizeEcoMode([], [], {
        'nest.trait.hvac.EcoModeTrait.jsonl': fixture
    });
    assert.equal(summary.current, null);
    assert.equal(summary.currentSource, null);
    assert.equal(summary.availability.explicitEcoSnapshot, false);
    assert.ok(summary.ecoModeSettings);
    assert.equal(summary.ecoModeSettings.ecoCoolTemp, 78);
    assert.equal(summary.ecoModeSettings.ecoHeatTemp, 62);
    assert.equal(summary.ecoModeSettings.structureModeFollowEnabled, true);
    assert.equal(summary.availability.ecoModeSettings, true);
});

test('summarizeEcoMode legacy ecomodesettingstrait / EcoModeSettingsTrait keys populate ecoModeSettings', () => {
    // Legacy simplified basename key (all-lowercase filename form).
    const legacy = summarizeEcoMode([], [], {
        ecomodesettingstrait: {
            available: true,
            stale: false,
            payload: {
                ecoCoolTemp: 79,
                ecoHeatTemp: 61,
                configuredCoolTemp: 77,
                configuredHeatTemp: 60,
                structureModeFollowEnabled: false
            }
        }
    });
    assert.ok(legacy.ecoModeSettings);
    assert.equal(legacy.ecoModeSettings.ecoCoolTemp, 79);
    assert.equal(legacy.ecoModeSettings.ecoHeatTemp, 61);
    assert.equal(legacy.ecoModeSettings.configuredCoolTemp, 77);
    assert.equal(legacy.ecoModeSettings.configuredHeatTemp, 60);
    assert.equal(legacy.ecoModeSettings.structureModeFollowEnabled, false);
    assert.equal(legacy.availability.ecoModeSettings, true);
    // Settings-only entries carry no state evidence: no `current`.
    assert.equal(legacy.current, null);
    assert.equal(legacy.currentSource, null);
    assert.equal(legacy.availability.explicitEcoSnapshot, false);

    // Mixed-case bare trait-name key resolves the same way.
    const mixedCase = summarizeEcoMode([], [], {
        EcoModeSettingsTrait: {
            available: true,
            stale: false,
            payload: { ecoCoolTemp: 75, ecoHeatTemp: 65 }
        }
    });
    assert.ok(mixedCase.ecoModeSettings);
    assert.equal(mixedCase.ecoModeSettings.ecoCoolTemp, 75);
    assert.equal(mixedCase.ecoModeSettings.ecoHeatTemp, 65);
    assert.equal(mixedCase.availability.ecoModeSettings, true);
});

test('summarizeEcoMode legacy ecomodestatetrait key populates current with explicit_snapshot', () => {
    const summary = summarizeEcoMode([], [], {
        ecomodestatetrait: {
            available: true,
            stale: false,
            payload: { ecoMode: 'ECO_MODE_ACTIVE' }
        }
    });
    assert.ok(summary.current);
    assert.equal(summary.current.displayState, 'Active');
    assert.equal(summary.currentSource, 'explicit_snapshot');
    assert.equal(summary.availability.explicitEcoSnapshot, true);
});

test('summarizeEcoMode target-only payload under ecoModeState key yields no current', () => {
    // State-evidence enforcement: a targets-only payload sitting under the
    // ecoModeState key is NOT state evidence, so `current` stays null.
    const summary = summarizeEcoMode([], [], {
        ecoModeState: {
            available: true,
            stale: false,
            payload: { ecoCoolTemp: 78, ecoHeatTemp: 62 }
        }
    });
    assert.equal(summary.current, null);
    assert.equal(summary.currentSource, null);
    assert.equal(summary.availability.explicitEcoSnapshot, false);
    // Settings are only sourced from ecoModeSettings/ecoMode keys (or an
    // unmatched map), so a targets-only payload under ecoModeState does not
    // fabricate settings either.
    assert.equal(summary.ecoModeSettings, null);
    assert.equal(summary.availability.ecoModeSettings, false);
});

test('summarizeEcoMode enforces state evidence and envelope availability', () => {
    // (a) Explicit state snapshot with an unrecognized raw mode string still
    // counts as evidence: displayState 'Unknown' + explicit_snapshot.
    const unknownMode = summarizeEcoMode([], [], {
        ecoModeState: {
            available: true,
            stale: false,
            payload: { ecoMode: 'ECO_MODE_SOMETHING_NEW' }
        }
    });
    assert.ok(unknownMode.current);
    assert.equal(unknownMode.current.displayState, 'Unknown');
    assert.equal(unknownMode.currentSource, 'explicit_snapshot');
    assert.equal(unknownMode.availability.explicitEcoSnapshot, true);

    // (b) An unavailable envelope never supplies `current` even when the
    // payload carries a recognized mode.
    const unavailable = summarizeEcoMode([], [], {
        ecoModeState: {
            available: false,
            stale: false,
            payload: { ecoMode: 'ECO_MODE_ACTIVE' }
        }
    });
    assert.equal(unavailable.current, null);
    assert.equal(unavailable.currentSource, null);
    assert.equal(unavailable.availability.explicitEcoSnapshot, false);

    // (c) A stale envelope never supplies `current` either.
    const stale = summarizeEcoMode([], [], {
        ecoModeState: {
            available: true,
            stale: true,
            payload: { ecoMode: 'ECO_MODE_ACTIVE' }
        }
    });
    assert.equal(stale.current, null);
    assert.equal(stale.currentSource, null);
    assert.equal(stale.availability.explicitEcoSnapshot, false);
});

test('extractTraitEvents assigns structureMode snapshot provenance explicit_snapshot vs exact_structuremode vs inferred_runtime', () => {
    const t0 = Date.parse('2026-02-08T00:00:00Z');
    // (a) Plain structureMode trait snapshot with only a mode value.
    const plain = extractTraitEvents({
        structureMode: { timeOfAction: new Date(t0).toISOString(), structureMode: 'AWAY' }
    });
    assert.equal(plain.length, 1);
    assert.equal(plain[0].provenance, 'explicit_snapshot');

    // (b) Entry flagged exact: true -> exact_structuremode.
    const flaggedExact = extractTraitEvents({
        structureMode: {
            exact: true,
            timeOfAction: new Date(t0 + 60000).toISOString(),
            structureMode: 'AWAY'
        }
    });
    assert.equal(flaggedExact.length, 1);
    assert.equal(flaggedExact[0].provenance, 'exact_structuremode');

    // (c) Recorded transition timestamp plus changeReason -> exact_structuremode.
    const transition = extractTraitEvents({
        structureMode: {
            timeOfAction: new Date(t0 + 120000).toISOString(),
            structureMode: 'AWAY',
            changeReason: 'geofence_exit'
        }
    });
    assert.equal(transition.length, 1);
    assert.equal(transition[0].provenance, 'exact_structuremode');
    assert.equal(transition[0].changeReasonLabel, 'Geofence');

    // (d) inferred_runtime wins when requested via options.
    const inferred = extractTraitEvents({
        structureMode: {
            timeOfAction: new Date(t0 + 180000).toISOString(),
            structureMode: 'AWAY',
            changeReason: 'geofence_exit'
        }
    }, { provenance: 'inferred_runtime' });
    assert.equal(inferred.length, 1);
    assert.equal(inferred[0].provenance, 'inferred_runtime');

    // (e) inferred === true on the entry also wins over exact flags.
    const inferredFlagged = extractTraitEvents({
        structureMode: {
            inferred: true,
            exact: true,
            timeOfAction: new Date(t0 + 240000).toISOString(),
            structureMode: 'AWAY',
            changeReason: 'manual'
        }
    });
    assert.equal(inferredFlagged.length, 1);
    assert.equal(inferredFlagged[0].provenance, 'inferred_runtime');
});

test('extractTraitEvents stamps exact_structuremode events with the payload transition timestamp over envelope logTime', () => {
    // Regression: the exact structuremode history feed records an envelope
    // log_time that can differ from the actual transition time. exact_structuremode
    // events must be stamped with the recorded transition timestamp
    // (payload timeOfAction / structureModeEffectiveTime), NOT the envelope
    // logTime. Fixture: envelope logTime 2026-01-02T00:30:00Z vs payload
    // transition 2026-01-02T00:00:00Z.
    const transitionMs = Date.parse('2026-01-02T00:00:00Z');

    // (1) parseTraitSnapshotWithMeta-style envelope (via inline JSONL) whose
    // logTime differs from the payload transition timestamp.
    const jsonlLine = JSON.stringify({
        log_time: '2026-01-02T00:30:00Z',
        payload: {
            structureMode: 'AWAY',
            timeOfAction: '2026-01-02T00:00:00Z',
            changeReason: 'geofence_exit'
        }
    });
    const parsed = parseTraitSnapshotWithMeta(jsonlLine, { traitKey: 'structureMode' });
    assert.ok(parsed);
    assert.equal(parsed.logTime, '2026-01-02T00:30:00Z');

    const events = extractTraitEvents({ structureMode: parsed });
    assert.equal(events.length, 1);
    assert.equal(events[0].provenance, 'exact_structuremode');
    assert.equal(events[0].timestampMs, transitionMs);
    assert.equal(events[0].timestamp, new Date(transitionMs).toISOString());
    assert.equal(events[0].changeReasonLabel, 'Geofence');

    // The same envelope as a plain object (logTime on the envelope itself).
    const plainEnvelopeEvents = extractTraitEvents({
        structureMode: {
            available: true,
            stale: false,
            logTime: '2026-01-02T00:30:00Z',
            payload: {
                structureMode: 'AWAY',
                timeOfAction: '2026-01-02T00:00:00Z',
                changeReason: 'geofence_exit'
            }
        }
    });
    assert.equal(plainEnvelopeEvents.length, 1);
    assert.equal(plainEnvelopeEvents[0].provenance, 'exact_structuremode');
    assert.equal(plainEnvelopeEvents[0].timestampMs, transitionMs);
    assert.equal(plainEnvelopeEvents[0].timestamp, new Date(transitionMs).toISOString());
    assert.equal(plainEnvelopeEvents[0].changeReasonLabel, 'Geofence');

    // (2) structureModeEffectiveTime / structure_mode_effective_time as the
    // recorded transition timestamp also wins over a differing logTime.
    const effectiveTimeEvents = extractTraitEvents({
        structureMode: {
            available: true,
            stale: false,
            log_time: '2026-01-02T00:30:00Z',
            payload: {
                structureMode: 'AWAY',
                structureModeEffectiveTime: '2026-01-02T00:00:00Z',
                changeReason: 'geofence_exit'
            }
        }
    });
    assert.equal(effectiveTimeEvents.length, 1);
    assert.equal(effectiveTimeEvents[0].provenance, 'exact_structuremode');
    assert.equal(effectiveTimeEvents[0].timestampMs, transitionMs);
    assert.equal(effectiveTimeEvents[0].timestamp, new Date(transitionMs).toISOString());

    const snakeCaseEvents = extractTraitEvents({
        structureMode: {
            available: true,
            stale: false,
            log_time: '2026-01-02T00:30:00Z',
            payload: {
                structure_mode: 'AWAY',
                structure_mode_effective_time: '2026-01-02T00:00:00Z',
                change_reason: 'geofence_exit'
            }
        }
    });
    assert.equal(snakeCaseEvents.length, 1);
    assert.equal(snakeCaseEvents[0].provenance, 'exact_structuremode');
    assert.equal(snakeCaseEvents[0].timestampMs, transitionMs);
    assert.equal(snakeCaseEvents[0].timestamp, new Date(transitionMs).toISOString());

    // (3a) An entry flagged exact: true that carries a transition timestamp
    // plus a differing logTime uses the transition timestamp.
    const flaggedWithTs = extractTraitEvents({
        structureMode: {
            exact: true,
            structureMode: 'AWAY',
            timeOfAction: '2026-01-02T00:00:00Z',
            logTime: '2026-01-02T00:30:00Z'
        }
    });
    assert.equal(flaggedWithTs.length, 1);
    assert.equal(flaggedWithTs[0].provenance, 'exact_structuremode');
    assert.equal(flaggedWithTs[0].timestampMs, transitionMs);
    assert.equal(flaggedWithTs[0].timestamp, new Date(transitionMs).toISOString());

    // (3b) A flagged exact: true entry with NO recorded transition timestamp
    // is a log-only snapshot: an observation, not a transition. It stays
    // 'explicit_snapshot' and keeps the logTime-first timestamp.
    const flaggedNoTs = extractTraitEvents({
        structureMode: {
            exact: true,
            structureMode: 'AWAY',
            logTime: '2026-01-02T00:30:00Z'
        }
    });
    assert.equal(flaggedNoTs.length, 1);
    assert.equal(flaggedNoTs[0].provenance, 'explicit_snapshot');
    assert.equal(flaggedNoTs[0].timestampMs, Date.parse('2026-01-02T00:30:00Z'));
    assert.equal(flaggedNoTs[0].timestamp, new Date(Date.parse('2026-01-02T00:30:00Z')).toISOString());

    // (4) Non-exact regression: a plain structureMode snapshot (mode value
    // only, no recorded transition timestamp + reason, no exact flag) keeps
    // provenance 'explicit_snapshot' and the logTime-first timestamp, proving
    // the transition-timestamp rule is scoped to exact_structuremode.
    const plainSnapshot = extractTraitEvents({
        structureMode: {
            structureMode: 'AWAY',
            timeOfAction: '2026-01-02T00:00:00Z',
            logTime: '2026-01-02T00:30:00Z'
        }
    });
    assert.equal(plainSnapshot.length, 1);
    assert.equal(plainSnapshot[0].provenance, 'explicit_snapshot');
    assert.equal(plainSnapshot[0].timestampMs, Date.parse('2026-01-02T00:30:00Z'));
    assert.equal(plainSnapshot[0].timestamp, new Date(Date.parse('2026-01-02T00:30:00Z')).toISOString());
});

// ---------------------------------------------------------------------------
// gate-2 regressions: overlapping-record coverage, bucket-aligned range
// clipping, raw-reason away classification, eco settings candidate
// usability, and log-only structuremode provenance. All fixtures below are
// inline synthetic data (DEVICE_TEST_* ids, 2026-01-01 timestamps).
// ---------------------------------------------------------------------------

test('summarizeEquipmentState coverage unions overlapping records and reports the missing bucket gap', () => {
    // Range 00:00-00:45 with 00:00-00:15 duplicated twice, 00:30-00:45
    // present, and 00:15-00:30 missing entirely. Coverage is the UNION of
    // clipped record intervals: duplicates count once, intervalCount counts
    // records, and the missing bucket yields exactly one gap.
    const rangeStart = Date.parse('2026-01-01T00:00:00Z');
    const rangeEnd = Date.parse('2026-01-01T00:45:00Z');
    const records = [
        {
            timestamp: '2026-01-01T00:00:00Z',
            interval_end: '2026-01-01T00:15:00Z',
            heating_time: 900000
        },
        {
            timestamp: '2026-01-01T00:00:00Z',
            interval_end: '2026-01-01T00:15:00Z',
            heating_time: 900000
        },
        {
            timestamp: '2026-01-01T00:30:00Z',
            interval_end: '2026-01-01T00:45:00Z',
            heating_time: 900000
        }
    ];

    const summary = summarizeEquipmentState(records, { rangeStart, rangeEnd });
    assert.equal(summary.coverage.coveredMs, 1800000);
    assert.equal(summary.coverage.expectedMs, 2700000);
    assert.ok(summary.coverage.coveragePct < 100);
    assert.ok(Math.abs(summary.coverage.coveragePct - 66.66666666666666) < 1e-6);
    assert.equal(summary.coverage.intervalCount, 3);
    assert.equal(summary.coverage.gapCount, 1);
    assert.deepEqual(summary.coverage.gaps, [{
        startMs: Date.parse('2026-01-01T00:15:00Z'),
        endMs: Date.parse('2026-01-01T00:30:00Z'),
        durationMs: 900000
    }]);
    assert.equal(summary.availability.hasGapData, true);

    // The device-health summary reuses the same coverage: one gap, sparse
    // range (coverage below the 80% minimum), and a data_gap warning.
    const health = summarizeDeviceHealth(records, null, null, { rangeStart, rangeEnd });
    assert.equal(health.coverage.gapCount, 1);
    assert.equal(health.coverage.sparse, true);
    const dataGapWarning = health.warnings.find((w) => w.code === 'data_gap');
    assert.ok(dataGapWarning);
    assert.equal(dataGapWarning.severity, 'warning');

    // Three back-to-back 15-minute buckets: full coverage, no gaps.
    const contiguous = [
        {
            timestamp: '2026-01-01T00:00:00Z',
            interval_end: '2026-01-01T00:15:00Z',
            heating_time: 900000
        },
        {
            timestamp: '2026-01-01T00:15:00Z',
            interval_end: '2026-01-01T00:30:00Z',
            heating_time: 900000
        },
        {
            timestamp: '2026-01-01T00:30:00Z',
            interval_end: '2026-01-01T00:45:00Z',
            heating_time: 900000
        }
    ];
    const contiguousSummary = summarizeEquipmentState(contiguous, { rangeStart, rangeEnd });
    assert.equal(contiguousSummary.coverage.gapCount, 0);
    assert.equal(contiguousSummary.coverage.coveragePct, 100);
    assert.equal(contiguousSummary.availability.hasGapData, false);
});

test('summarizeEquipmentState clips bucket-aligned records to the range without inventing mode switches', () => {
    // Heating 00:00-00:15, cooling 00:15-00:30, off 00:30-00:45, summarized
    // over the middle bucket only: the adjacent buckets are dropped
    // entirely (zero-length clipped spans contribute nothing), so exactly
    // one record remains and no mode switch is reported.
    const records = [
        {
            timestamp: '2026-01-01T00:00:00Z',
            interval_end: '2026-01-01T00:15:00Z',
            heating_time: 900000
        },
        {
            timestamp: '2026-01-01T00:15:00Z',
            interval_end: '2026-01-01T00:30:00Z',
            cooling_time: 900000
        },
        {
            timestamp: '2026-01-01T00:30:00Z',
            interval_end: '2026-01-01T00:45:00Z',
            off_time: 900000
        }
    ];

    const summary = summarizeEquipmentState(records, {
        rangeStart: Date.parse('2026-01-01T00:15:00Z'),
        rangeEnd: Date.parse('2026-01-01T00:30:00Z')
    });
    assert.equal(summary.coverage.intervalCount, 1);
    assert.equal(summary.modeSwitches, 0);
    assert.deepEqual(summary.modeSwitchCounts, {});
    assert.equal(summary.runtime.heating, 0);
    assert.equal(summary.runtime.off, 0);
    assert.equal(summary.runtime.cooling, 900000);
});

test('summarizeEcoMode classifies exact away spans by the raw recorded change reason', () => {
    // Inline JSONL presence feed: AWAY at 00:00 and HOME at 00:30 on
    // 2026-01-01, with the raw change_reason carried through
    // parsePresenceEvents into summarizeEcoMode.
    const rangeStart = Date.parse('2026-01-01T00:00:00Z');
    const rangeEnd = Date.parse('2026-01-01T00:30:00Z');

    // (a) change_reason 'auto' -> autoAwayMs, one auto episode, nothing
    // manual or unclassified.
    const autoJsonl = [
        JSON.stringify({
            time: '2026-01-01T00:00:00Z',
            structure_mode: 'AWAY',
            change_reason: 'auto'
        }),
        JSON.stringify({
            time: '2026-01-01T00:30:00Z',
            structure_mode: 'HOME',
            change_reason: 'auto'
        })
    ].join('\n');
    const autoEvents = parsePresenceEvents(autoJsonl);
    assert.equal(autoEvents.length, 2);
    const autoSummary = summarizeEcoMode([], autoEvents, null, { rangeStart, rangeEnd });
    assert.equal(autoSummary.totals.autoAwayMs, 1800000);
    assert.equal(autoSummary.totals.manualAwayMs, 0);
    assert.equal(autoSummary.totals.unclassifiedAwayMs, 0);
    assert.equal(autoSummary.autoAwayPct, 100);
    assert.equal(autoSummary.autoEpisodes.length, 1);
    assert.equal(autoSummary.autoEpisodes[0].start, '2026-01-01T00:00:00.000Z');
    assert.equal(autoSummary.autoEpisodes[0].end, '2026-01-01T00:30:00.000Z');
    assert.equal(autoSummary.autoEpisodes[0].durationMs, 1800000);

    // (b) change_reason 'manual' -> manualAwayMs, one manual episode.
    const manualJsonl = [
        JSON.stringify({
            time: '2026-01-01T00:00:00Z',
            structure_mode: 'AWAY',
            change_reason: 'manual'
        }),
        JSON.stringify({
            time: '2026-01-01T00:30:00Z',
            structure_mode: 'HOME',
            change_reason: 'manual'
        })
    ].join('\n');
    const manualEvents = parsePresenceEvents(manualJsonl);
    const manualSummary = summarizeEcoMode([], manualEvents, null, { rangeStart, rangeEnd });
    assert.equal(manualSummary.totals.manualAwayMs, 1800000);
    assert.equal(manualSummary.manualEpisodes.length, 1);
    assert.equal(manualSummary.totals.autoAwayMs, 0);

    // (c) AWAY with no change reason at all -> only unclassifiedAwayMs is
    // positive; both episode lists stay empty.
    const reasonlessJsonl = [
        JSON.stringify({
            time: '2026-01-01T00:00:00Z',
            structure_mode: 'AWAY'
        }),
        JSON.stringify({
            time: '2026-01-01T00:30:00Z',
            structure_mode: 'HOME'
        })
    ].join('\n');
    const reasonlessEvents = parsePresenceEvents(reasonlessJsonl);
    const reasonlessSummary = summarizeEcoMode([], reasonlessEvents, null, { rangeStart, rangeEnd });
    assert.ok(reasonlessSummary.totals.unclassifiedAwayMs > 0);
    assert.equal(reasonlessSummary.totals.manualAwayMs, 0);
    assert.equal(reasonlessSummary.totals.autoAwayMs, 0);
    assert.equal(reasonlessSummary.manualEpisodes.length, 0);
    assert.equal(reasonlessSummary.autoEpisodes.length, 0);
});

test('summarizeEcoMode falls back to a usable combined ecoMode entry when the dedicated settings entry is unusable', () => {
    // (a) Registry-key form: an unavailable/stale dedicated ecoModeSettings
    // entry must not block the usable combined ecoMode entry, whose payload
    // carries the eco targets and structure-mode-follow flag.
    const fallback = summarizeEcoMode([], [], {
        ecoModeSettings: { available: false, stale: true, payload: {} },
        ecoMode: {
            available: true,
            stale: false,
            payload: {
                ecoCoolTemp: 78,
                ecoHeatTemp: 62,
                structureModeFollowEnabled: true
            }
        }
    });
    assert.ok(fallback.ecoModeSettings);
    assert.equal(fallback.ecoModeSettings.ecoCoolTemp, 78);
    assert.equal(fallback.ecoModeSettings.ecoHeatTemp, 62);
    assert.equal(fallback.ecoModeSettings.structureModeFollowEnabled, true);
    assert.equal(fallback.availability.ecoModeSettings, true);
    // The combined entry carries no eco state field, so no current snapshot.
    assert.equal(fallback.current, null);
    assert.equal(fallback.currentSource, null);
    assert.equal(fallback.availability.explicitEcoSnapshot, false);

    // (b) Filename-form keys resolve through the registry the same way.
    const filenameFallback = summarizeEcoMode([], [], {
        'nest.trait.hvac.EcoModeSettingsTrait.jsonl': {
            available: false,
            stale: true,
            payload: {}
        },
        'nest.trait.hvac.EcoModeTrait.jsonl': {
            available: true,
            stale: false,
            payload: {
                ecoCoolTemp: 78,
                ecoHeatTemp: 62,
                structureModeFollowEnabled: true
            }
        }
    });
    assert.ok(filenameFallback.ecoModeSettings);
    assert.equal(filenameFallback.ecoModeSettings.ecoCoolTemp, 78);
    assert.equal(filenameFallback.ecoModeSettings.ecoHeatTemp, 62);
    assert.equal(filenameFallback.ecoModeSettings.structureModeFollowEnabled, true);
    assert.equal(filenameFallback.availability.ecoModeSettings, true);
    assert.equal(filenameFallback.current, null);
    assert.equal(filenameFallback.currentSource, null);
    assert.equal(filenameFallback.availability.explicitEcoSnapshot, false);

    // (c) A usable dedicated ecoModeSettings entry still wins over a usable
    // combined entry when both are present.
    const dedicatedWins = summarizeEcoMode([], [], {
        ecoModeSettings: {
            available: true,
            stale: false,
            payload: {
                ecoCoolTemp: 70,
                ecoHeatTemp: 60,
                structureModeFollowEnabled: false
            }
        },
        ecoMode: {
            available: true,
            stale: false,
            payload: {
                ecoCoolTemp: 78,
                ecoHeatTemp: 62,
                structureModeFollowEnabled: true
            }
        }
    });
    assert.ok(dedicatedWins.ecoModeSettings);
    assert.equal(dedicatedWins.ecoModeSettings.ecoCoolTemp, 70);
    assert.equal(dedicatedWins.ecoModeSettings.ecoHeatTemp, 60);
    assert.equal(dedicatedWins.ecoModeSettings.structureModeFollowEnabled, false);
});

test('extractTraitEvents keeps a log-only structureMode snapshot at explicit_snapshot even when flagged exact', () => {
    // (a) A structureMode snapshot with ONLY a logTime (no transition
    // timestamp field) is an observation, not a transition: even with
    // exact: true it stays 'explicit_snapshot' stamped at the log time.
    const logOnly = extractTraitEvents({
        structureMode: {
            exact: true,
            structureMode: 'AWAY',
            logTime: '2026-01-01T00:30:00Z'
        }
    });
    assert.equal(logOnly.length, 1);
    assert.equal(logOnly[0].provenance, 'explicit_snapshot');
    assert.equal(logOnly[0].timestampMs, Date.parse('2026-01-01T00:30:00Z'));
    assert.equal(logOnly[0].timestamp, '2026-01-01T00:30:00.000Z');

    // (b) The same entry plus a recorded transition timestamp (timeOfAction)
    // is a genuine exact structuremode transition: provenance
    // 'exact_structuremode' stamped at the transition timestamp.
    const withTransition = extractTraitEvents({
        structureMode: {
            exact: true,
            structureMode: 'AWAY',
            logTime: '2026-01-01T00:30:00Z',
            timeOfAction: '2026-01-01T00:00:00Z'
        }
    });
    assert.equal(withTransition.length, 1);
    assert.equal(withTransition[0].provenance, 'exact_structuremode');
    assert.equal(withTransition[0].timestampMs, Date.parse('2026-01-01T00:00:00Z'));
    assert.equal(withTransition[0].timestamp, '2026-01-01T00:00:00.000Z');
});

test('summarizeEquipmentState no-range coverage unions nested overlapping intervals', () => {
    // The third record (00:35-00:40) is nested inside the second
    // (00:30-01:00): coverage must union intervals, not double-count,
    // yielding 2700000 covered ms of the 3600000 ms span (75%) with a
    // single 900000 ms gap between 00:15 and 00:30.
    const records = [
        { timestamp: '2026-01-01T00:00:00Z', interval_end: '2026-01-01T00:15:00Z', heating_time: 900000 },
        { timestamp: '2026-01-01T00:30:00Z', interval_end: '2026-01-01T01:00:00Z', heating_time: 1800000 },
        { timestamp: '2026-01-01T00:35:00Z', interval_end: '2026-01-01T00:40:00Z', heating_time: 300000 }
    ];

    const summary = summarizeEquipmentState(records);
    const coverage = summary.coverage;

    assert.equal(coverage.startMs, Date.parse('2026-01-01T00:00:00Z'));
    assert.equal(coverage.endMs, Date.parse('2026-01-01T01:00:00Z'));
    assert.equal(coverage.coveredMs, 2700000);
    assert.equal(coverage.expectedMs, 3600000);
    assert.equal(coverage.coveragePct, 75);
    assert.equal(coverage.gapCount, 1);
    assert.deepEqual(coverage.gaps, [
        {
            startMs: Date.parse('2026-01-01T00:15:00Z'),
            endMs: Date.parse('2026-01-01T00:30:00Z'),
            durationMs: 900000
        }
    ]);
    assert.equal(summary.availability.hasGapData, true);
});

test('summarizeDeviceHealth no-range reports sparse coverage and gap warnings for nested overlaps', () => {
    const records = [
        { timestamp: '2026-01-01T00:00:00Z', interval_end: '2026-01-01T00:15:00Z', heating_time: 900000 },
        { timestamp: '2026-01-01T00:30:00Z', interval_end: '2026-01-01T01:00:00Z', heating_time: 1800000 },
        { timestamp: '2026-01-01T00:35:00Z', interval_end: '2026-01-01T00:40:00Z', heating_time: 300000 }
    ];

    const health = summarizeDeviceHealth(records);

    assert.equal(health.coverage.endMs, Date.parse('2026-01-01T01:00:00Z'));
    assert.equal(health.coverage.gapCount, 1);
    // 75% coverage is below the default 80% minimum.
    assert.equal(health.coverage.sparse, true);

    const codes = health.warnings.map((warning) => warning.code);
    assert.ok(codes.includes('sparse_range'));
    assert.ok(codes.includes('data_gap'));
});

test('summarizeEcoMode array form routes state-only and settings snapshots to their own roles', () => {
    // (a) [stateSnapshot, settingsSnapshot]: the state-only snapshot must
    // NOT occupy the settings role; both roles resolve from their own
    // snapshot regardless of array ordering.
    const stateSnapshot = { available: true, stale: false, payload: { ecoMode: 'ECO_MODE_ACTIVE' } };
    const settingsSnapshot = {
        available: true,
        stale: false,
        payload: { ecoCoolTemp: 78, ecoHeatTemp: 62, structureModeFollowEnabled: true }
    };

    const summary = summarizeEcoMode([], [], [stateSnapshot, settingsSnapshot]);
    assert.notEqual(summary.current, null);
    assert.equal(summary.current.displayState, 'Active');
    assert.equal(summary.currentSource, 'explicit_snapshot');
    assert.equal(summary.availability.explicitEcoSnapshot, true);
    assert.notEqual(summary.ecoModeSettings, null);
    assert.equal(summary.ecoModeSettings.ecoCoolTemp, 78);
    assert.equal(summary.ecoModeSettings.ecoHeatTemp, 62);
    assert.equal(summary.ecoModeSettings.structureModeFollowEnabled, true);
    assert.equal(summary.availability.ecoModeSettings, true);

    // (b) Reverse ordering behaves identically.
    const reversed = summarizeEcoMode([], [], [settingsSnapshot, stateSnapshot]);
    assert.notEqual(reversed.current, null);
    assert.equal(reversed.current.displayState, 'Active');
    assert.equal(reversed.currentSource, 'explicit_snapshot');
    assert.equal(reversed.availability.explicitEcoSnapshot, true);
    assert.notEqual(reversed.ecoModeSettings, null);
    assert.equal(reversed.ecoModeSettings.ecoCoolTemp, 78);
    assert.equal(reversed.ecoModeSettings.ecoHeatTemp, 62);
    assert.equal(reversed.ecoModeSettings.structureModeFollowEnabled, true);
    assert.equal(reversed.availability.ecoModeSettings, true);

    // (c) A boolean false follow flag is a valid normalized settings field.
    const followOffSnapshot = {
        available: true,
        stale: false,
        payload: { ecoCoolTemp: 78, ecoHeatTemp: 62, structureModeFollowEnabled: false }
    };
    const followOff = summarizeEcoMode([], [], [stateSnapshot, followOffSnapshot]);
    assert.notEqual(followOff.ecoModeSettings, null);
    assert.equal(followOff.ecoModeSettings.structureModeFollowEnabled, false);
    assert.equal(followOff.availability.ecoModeSettings, true);
});

// ---------------------------------------------------------------------------
// normalizeActorMethod / extractTraitActors / parseUserMessageCenter
// ---------------------------------------------------------------------------

test('normalizeActorMethod returns raw enum and display label', () => {
    assert.deepEqual(
        normalizeActorMethod('HVAC_ACTOR_METHOD_LOCAL'),
        { raw: 'HVAC_ACTOR_METHOD_LOCAL', label: 'Local' }
    );
    assert.deepEqual(
        normalizeActorMethod('HVAC_ACTOR_METHOD_MOBILE_APP'),
        { raw: 'HVAC_ACTOR_METHOD_MOBILE_APP', label: 'Mobile app' }
    );
    assert.deepEqual(
        normalizeActorMethod('HVAC_ACTOR_METHOD_IOS'),
        { raw: 'HVAC_ACTOR_METHOD_IOS', label: 'Mobile app' }
    );
    assert.deepEqual(
        normalizeActorMethod('HVAC_ACTOR_METHOD_SCHEDULE_LEARNING'),
        { raw: 'HVAC_ACTOR_METHOD_SCHEDULE_LEARNING', label: 'Schedule learning' }
    );
    assert.deepEqual(
        normalizeActorMethod('HVAC_ACTOR_METHOD_NOBODY'),
        { raw: 'HVAC_ACTOR_METHOD_NOBODY', label: 'System/Utility' }
    );
    assert.deepEqual(
        normalizeActorMethod('HVAC_ACTOR_METHOD_UTILITY'),
        { raw: 'HVAC_ACTOR_METHOD_UTILITY', label: 'System/Utility' }
    );
    assert.deepEqual(
        normalizeActorMethod('HVAC_ACTOR_METHOD_SYSTEM'),
        { raw: 'HVAC_ACTOR_METHOD_SYSTEM', label: 'System/Utility' }
    );
    // Unknown / missing input -> raw null, label 'Unknown'.
    assert.deepEqual(normalizeActorMethod('SOMETHING_ELSE'),
        { raw: 'SOMETHING_ELSE', label: 'Unknown' });
    assert.deepEqual(normalizeActorMethod(null), { raw: null, label: 'Unknown' });
    assert.deepEqual(normalizeActorMethod(undefined), { raw: null, label: 'Unknown' });
    assert.deepEqual(normalizeActorMethod(''), { raw: null, label: 'Unknown' });
    assert.deepEqual(normalizeActorMethod(42), { raw: null, label: 'Unknown' });
});

test('parseTraitSnapshotWithMeta adds actorRawMethod and actorMethodLabel', () => {
    const payload = {
        ecoMode: 'ECO_MODE_ACTIVE',
        actorMethod: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        timeOfAction: '2026-01-05T10:00:00Z'
    };
    const line = JSON.stringify({
        log_time: '2026-01-05T10:05:00Z',
        entity_resource_id: 'DEVICE_TEST_1',
        payload
    });
    const result = parseTraitSnapshotWithMeta(line, {
        sourcePath: 'nest/trait/hvac/EcoModeStateTrait.jsonl'
    });
    assert.ok(result);
    // Existing contract unchanged.
    assert.deepEqual(result.actor, {
        method: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        timeOfAction: '2026-01-05T10:00:00Z'
    });
    assert.equal(result.traitKey, 'ecoModeState');
    assert.equal(result.available, true);
    assert.equal(result.stale, false);
    // Additive actor metadata.
    assert.equal(result.actorRawMethod, 'HVAC_ACTOR_METHOD_MOBILE_APP');
    assert.equal(result.actorMethodLabel, 'Mobile app');

    // No actor anywhere -> raw null, label 'Unknown'.
    const noActor = parseTraitSnapshotWithMeta(JSON.stringify({
        log_time: '2026-01-05T10:05:00Z',
        payload: { ecoMode: 'ECO_MODE_ACTIVE' }
    }), { sourcePath: 'ecomodestate.jsonl' });
    assert.ok(noActor);
    assert.equal(noActor.actor, null);
    assert.equal(noActor.actorRawMethod, null);
    assert.equal(noActor.actorMethodLabel, 'Unknown');

    // Provenance fallback: currentActorInfo object supplies the actor.
    const provenance = parseTraitSnapshotWithMeta(JSON.stringify({
        log_time: '2026-01-05T10:05:00Z',
        payload: {
            ecoMode: 'ECO_MODE_ACTIVE',
            currentActorInfo: {
                method: 'HVAC_ACTOR_METHOD_SCHEDULE_LEARNING',
                timeOfAction: '2026-01-05T09:00:00Z'
            }
        }
    }), { sourcePath: 'ecomodestate.jsonl' });
    assert.ok(provenance);
    assert.equal(provenance.actor.method, 'HVAC_ACTOR_METHOD_SCHEDULE_LEARNING');
    assert.equal(provenance.actor.timeOfAction, '2026-01-05T09:00:00Z');
    assert.equal(provenance.actorRawMethod, 'HVAC_ACTOR_METHOD_SCHEDULE_LEARNING');
    assert.equal(provenance.actorMethodLabel, 'Schedule learning');
});

test('extractTraitActors reads all six provenance fields (string and object forms)', () => {
    const payload = {
        currentActorInfo: 'HVAC_ACTOR_METHOD_LOCAL',
        originatedBy: { method: 'HVAC_ACTOR_METHOD_MOBILE_APP', timeOfAction: '2026-01-01T00:00:00Z' },
        lastUpdatedBy: { method: 'HVAC_ACTOR_METHOD_SCHEDULE_LEARNING', time_of_action: '2026-01-02T00:00:00Z' },
        initiatedBy: 'HVAC_ACTOR_METHOD_NOBODY',
        ecoModeActor: { method: 'HVAC_ACTOR_METHOD_UTILITY' },
        hvacActor: 'HVAC_ACTOR_METHOD_SYSTEM'
    };
    const actors = extractTraitActors(payload);
    assert.equal(actors.length, 6);
    assert.deepEqual(actors[0], {
        field: 'currentActorInfo',
        method: 'HVAC_ACTOR_METHOD_LOCAL',
        methodLabel: 'Local',
        timeOfAction: null
    });
    assert.deepEqual(actors[1], {
        field: 'originatedBy',
        method: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        methodLabel: 'Mobile app',
        timeOfAction: '2026-01-01T00:00:00Z'
    });
    assert.deepEqual(actors[2], {
        field: 'lastUpdatedBy',
        method: 'HVAC_ACTOR_METHOD_SCHEDULE_LEARNING',
        methodLabel: 'Schedule learning',
        timeOfAction: '2026-01-02T00:00:00Z'
    });
    assert.deepEqual(actors[3], {
        field: 'initiatedBy',
        method: 'HVAC_ACTOR_METHOD_NOBODY',
        methodLabel: 'System/Utility',
        timeOfAction: null
    });
    assert.deepEqual(actors[4], {
        field: 'ecoModeActor',
        method: 'HVAC_ACTOR_METHOD_UTILITY',
        methodLabel: 'System/Utility',
        timeOfAction: null
    });
    assert.deepEqual(actors[5], {
        field: 'hvacActor',
        method: 'HVAC_ACTOR_METHOD_SYSTEM',
        methodLabel: 'System/Utility',
        timeOfAction: null
    });

    // Missing/empty payloads and unrelated fields yield no actors.
    assert.deepEqual(extractTraitActors(null), []);
    assert.deepEqual(extractTraitActors({}), []);
    assert.deepEqual(extractTraitActors({ someOtherField: 'HVAC_ACTOR_METHOD_LOCAL' }), []);
    // Object without a method is skipped.
    assert.deepEqual(extractTraitActors({ ecoModeActor: { timeOfAction: 'x' } }), []);
});

test('parseUserMessageCenter parses and sorts JSONL message entries', () => {
    const lines = [
        JSON.stringify({
            id: 'msg-2',
            key: 'air_filter_reminder',
            priority: 2,
            read: false,
            dismissed: false,
            time: '2026-01-03T00:00:00Z',
            params: { filterType: 'primary' }
        }),
        JSON.stringify({
            id: 'msg-1',
            key: 'air_filter_reminder',
            priority: 1,
            read: true,
            time: '2026-01-01T00:00:00Z'
        }),
        // Wrapped record shape.
        JSON.stringify({
            payload: {
                id: 'msg-3',
                key: 'software_update',
                priority: 3,
                dismissed: true,
                time: '2026-01-02T00:00:00Z'
            }
        }),
        // Double-encoded JSONL line.
        JSON.stringify(JSON.stringify({
            id: 'msg-4',
            key: 'air_filter_reminder',
            priority: 2,
            time: '2026-01-04T00:00:00Z'
        })),
        // Malformed / empty lines are skipped, never thrown on.
        'not json at all',
        '',
        '   '
    ];
    const entries = parseUserMessageCenter(lines.join('\n'), {
        sourcePath: 'nest/user_message_center.jsonl'
    });
    assert.equal(entries.length, 4);
    // Sorted ascending by timestamp.
    assert.deepEqual(entries.map(e => e.key),
        ['air_filter_reminder', 'software_update', 'air_filter_reminder', 'air_filter_reminder']);
    assert.deepEqual(entries.map(e => e.timestamp), [
        '2026-01-01T00:00:00.000Z',
        '2026-01-02T00:00:00.000Z',
        '2026-01-03T00:00:00.000Z',
        '2026-01-04T00:00:00.000Z'
    ]);
    assert.equal(entries[0].sourcePath, 'nest/user_message_center.jsonl');
    assert.equal(entries[0].read, true);
    assert.equal(entries[0].dismissed, false);
    assert.equal(entries[0].priority, 1);
    assert.equal(entries[1].dismissed, true);
    assert.equal(entries[1].read, false);
    assert.deepEqual(entries[2].params, { filterType: 'primary' });
    assert.equal(entries[3].params, null);

    // Defaults: missing read/dismissed -> false, missing priority -> null,
    // missing key -> ''.
    const minimal = parseUserMessageCenter(
        JSON.stringify({ id: 'm', time: '2026-02-01T00:00:00Z' }), {});
    assert.equal(minimal.length, 1);
    assert.equal(minimal[0].key, '');
    assert.equal(minimal[0].priority, null);
    assert.equal(minimal[0].read, false);
    assert.equal(minimal[0].dismissed, false);

    // Non-string / garbage input never throws.
    assert.deepEqual(parseUserMessageCenter(null), []);
    assert.deepEqual(parseUserMessageCenter(undefined), []);
    assert.deepEqual(parseUserMessageCenter('garbage\nmore garbage'), []);
    assert.deepEqual(parseUserMessageCenter(42), []);
});

// ---------------------------------------------------------------------------
// collectTraitSnapshots / mergeTraitSnapshots / deriveFlatTraits
// ---------------------------------------------------------------------------

test('collectTraitSnapshots retains prefixed + legacy entries from two entities and derives flat traits', () => {
    const older = JSON.stringify({
        log_time: '2026-01-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: {
            ecoModeState: 'MINIMAL',
            actorMethod: 'HVAC_ACTOR_METHOD_LOCAL',
            timeOfAction: '2026-01-01T00:00:00Z'
        }
    });
    const newer = JSON.stringify({
        log_time: '2026-02-01T00:00:00Z',
        entity_resource_id: 'entity-beta',
        payload: {
            ecoModeState: 'ECO',
            actorMethod: 'HVAC_ACTOR_METHOD_MOBILE_APP',
            timeOfAction: '2026-02-01T00:00:00Z'
        }
    });

    const snapshots = collectTraitSnapshots([
        // Prefixed filename shape (name).
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: older },
        // Legacy filename shape (sourcePath).
        { sourcePath: 'ecomodestatetrait.jsonl', text: newer },
        // Non-trait entries are skipped.
        { name: 'HvacRuntime.jsonl', text: JSON.stringify({ a: 1 }) },
        { name: 'structuremode.jsonl', text: JSON.stringify({ b: 2 }) },
        { name: 'random.txt', text: 'not json' }
    ]);

    const bucket = snapshots.ecoModeState;
    assert.ok(bucket, 'ecoModeState bucket exists');
    assert.equal(bucket.traitKey, 'ecoModeState');
    assert.equal(bucket.group, 'provenance');
    // Both entries retained (no provenance collapse).
    assert.equal(bucket.entries.length, 2);
    assert.deepEqual(bucket.entityResourceIds, ['entity-alpha', 'entity-beta']);
    assert.deepEqual(bucket.sourcePaths,
        ['nest.trait.hvac.EcoModeStateTrait.jsonl', 'ecomodestatetrait.jsonl']);
    // Latest is the newest by log_time.
    assert.equal(bucket.latest.logTime, '2026-02-01T00:00:00Z');
    assert.equal(bucket.latest.entityResourceId, 'entity-beta');
    assert.equal(bucket.available, true);
    assert.equal(bucket.stale, false);
    assert.equal(bucket.logTime, '2026-02-01T00:00:00Z');
    assert.equal(bucket.actorRawMethod, 'HVAC_ACTOR_METHOD_MOBILE_APP');
    assert.equal(bucket.actorMethodLabel, 'Mobile app');
    assert.equal(bucket.actorTimeOfAction, '2026-02-01T00:00:00Z');

    // Flat map emits the available bucket's latest payload.
    const flat = deriveFlatTraits(snapshots);
    assert.deepEqual(flat.ecoModeState, {
        ecoModeState: 'ECO',
        actorMethod: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        timeOfAction: '2026-02-01T00:00:00Z'
    });

    // Extension key constant is exported for persistence reuse.
    assert.equal(TRAIT_SNAPSHOT_EXTENSION_KEY, 'traitSnapshots');
});

test('collectTraitSnapshots retains both rows and prefers the fresh snapshot over a stale 2022 placeholder', () => {
    const staleLine = JSON.stringify({
        log_time: '2022-06-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { ecoModeState: 'MINIMAL' }
    });
    const freshLine = JSON.stringify({
        log_time: '2026-03-01T00:00:00Z',
        entity_resource_id: 'entity-beta',
        payload: { ecoModeState: 'ECO' }
    });

    const snapshots = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: staleLine + '\n' + freshLine }
    ]);

    const bucket = snapshots.ecoModeState;
    // Both rows are retained: one stale placeholder and one available row.
    assert.equal(bucket.entries.length, 2);
    assert.equal(bucket.entries.filter(e => e.stale === true).length, 1);
    assert.equal(bucket.entries.filter(e => e.available === true).length, 1);
    // latest/available come from the fresh snapshot, not the placeholder.
    assert.equal(bucket.latest.logTime, '2026-03-01T00:00:00Z');
    assert.equal(bucket.latest.entityResourceId, 'entity-beta');
    assert.equal(bucket.available, true);
    assert.equal(bucket.stale, false);

    const flat = deriveFlatTraits(snapshots);
    assert.deepEqual(flat.ecoModeState, { ecoModeState: 'ECO' });
});

test('collectTraitSnapshots retains every row of a two-thermostat file', () => {
    const thermostatA = JSON.stringify({
        log_time: '2026-01-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        device_resource_id: 'device-alpha',
        payload: { ecoModeState: 'ECO' }
    });
    const thermostatB = JSON.stringify({
        log_time: '2026-02-01T00:00:00Z',
        entity_resource_id: 'entity-beta',
        device_resource_id: 'device-beta',
        payload: { ecoModeState: 'MINIMAL' }
    });

    const snapshots = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl',
          text: thermostatA + '\n' + thermostatB }
    ]);

    const bucket = snapshots.ecoModeState;
    assert.equal(bucket.entries.length, 2);
    assert.deepEqual(bucket.entityResourceIds, ['entity-alpha', 'entity-beta']);
    assert.deepEqual(bucket.sourcePaths,
        ['nest.trait.hvac.EcoModeStateTrait.jsonl']);
    // Each entry keeps its own envelope and logTime.
    assert.equal(bucket.entries[0].logTime, '2026-01-01T00:00:00Z');
    assert.equal(bucket.entries[1].logTime, '2026-02-01T00:00:00Z');
    assert.equal(bucket.entries[0].envelope.device_resource_id, 'device-alpha');
    assert.equal(bucket.entries[1].envelope.device_resource_id, 'device-beta');
    // latest is the newest row.
    assert.equal(bucket.latest.entityResourceId, 'entity-beta');
    assert.equal(bucket.available, true);
    assert.equal(bucket.stale, false);
});

test('collectTraitSnapshots keeps distinct payloads as separate entries when identity matches', () => {
    const base = JSON.stringify({
        log_time: '2026-03-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { ecoModeState: 'MINIMAL' }
    });
    const updated = JSON.stringify({
        log_time: '2026-03-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { ecoModeState: 'ECO' }
    });

    // Same sourcePath + entityResourceId + logTime, different payload:
    // both entries are retained (dedupe only applies to identical canonical
    // equivalence records); latest is the later entry.
    const snapshots = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: base },
        { name: 'ecomodestatetrait.jsonl', text: updated }
    ]);
    assert.equal(snapshots.ecoModeState.entries.length, 2);
    assert.deepEqual(snapshots.ecoModeState.latest.payload, { ecoModeState: 'ECO' });

    // Re-uploading the identical file again is still idempotent: the exact
    // record already exists, so the entry count stays at 2.
    const again = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: updated }
    ]);
    const merged = mergeTraitSnapshots(snapshots, again);
    assert.equal(merged.ecoModeState.entries.length, 2);
    assert.deepEqual(merged.ecoModeState.latest.payload, { ecoModeState: 'ECO' });
});

test('collectTraitSnapshots keeps same-entity rows with different payload timestamps distinct', () => {
    const rowA = JSON.stringify({
        entity_resource_id: 'entity-alpha',
        payload: { ecoModeState: 'MINIMAL', timeOfAction: '2026-01-01T00:00:00Z' }
    });
    const rowB = JSON.stringify({
        entity_resource_id: 'entity-alpha',
        payload: { ecoModeState: 'ECO', timeOfAction: '2026-03-01T00:00:00Z' }
    });

    const snapshots = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowA + '\n' + rowB }
    ]);

    const bucket = snapshots.ecoModeState;
    // No log_time on either row, but the trait-specific payload timestamps
    // differ: both rows are retained instead of being collapsed.
    assert.equal(bucket.entries.length, 2);
    // latest is the newer payload.
    assert.deepEqual(bucket.latest.payload, {
        ecoModeState: 'ECO', timeOfAction: '2026-03-01T00:00:00Z'
    });
    assert.equal(bucket.available, true);
    assert.equal(bucket.stale, false);

    const flat = deriveFlatTraits(snapshots);
    assert.deepEqual(flat.ecoModeState, {
        ecoModeState: 'ECO', timeOfAction: '2026-03-01T00:00:00Z'
    });
});

test('collectTraitSnapshots and mergeTraitSnapshots preserve the parsed envelope', () => {
    const wrapped = JSON.stringify({
        log_time: '2026-01-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        device_resource_id: 'device-alpha',
        structure_resource_id: 'structure-alpha',
        payload: { ecoModeState: 'ECO' }
    });

    const snapshots = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: wrapped }
    ]);

    const bucket = snapshots.ecoModeState;
    assert.equal(bucket.entries.length, 1);
    const entry = bucket.entries[0];
    assert.equal(entry.sourcePath, 'ecomodestatetrait.jsonl');
    assert.equal(entry.logTime, '2026-01-01T00:00:00Z');
    assert.equal(entry.entityResourceId, 'entity-alpha');
    assert.ok(entry.envelope, 'entry keeps the parsed envelope');
    assert.equal(entry.envelope.device_resource_id, 'device-alpha');
    assert.equal(entry.envelope.structure_resource_id, 'structure-alpha');
    assert.equal(entry.envelope.entity_resource_id, 'entity-alpha');

    // Merging the bucket preserves the envelope on the entry.
    const merged = mergeTraitSnapshots(snapshots, null);
    assert.equal(merged.ecoModeState.entries.length, 1);
    const mergedEntry = merged.ecoModeState.entries[0];
    assert.ok(mergedEntry.envelope, 'merged entry keeps the envelope');
    assert.equal(mergedEntry.envelope.device_resource_id, 'device-alpha');
    assert.equal(mergedEntry.envelope.structure_resource_id, 'structure-alpha');

    // Merging an identical collection stays idempotent and keeps envelopes.
    const again = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: wrapped }
    ]);
    const mergedTwice = mergeTraitSnapshots(snapshots, again);
    assert.equal(mergedTwice.ecoModeState.entries.length, 1);
    assert.equal(mergedTwice.ecoModeState.entries[0].envelope.device_resource_id,
        'device-alpha');
});

test('collectTraitSnapshots reports only-stale buckets unavailable and omits them from the flat map', () => {
    const staleLine = JSON.stringify({
        log_time: '2022-06-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { ecoModeState: 'MINIMAL' }
    });

    const snapshots = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: staleLine }
    ]);

    const bucket = snapshots.ecoModeState;
    assert.equal(bucket.available, false);
    assert.equal(bucket.stale, true);
    // latest still records the diagnostic snapshot.
    assert.ok(bucket.latest, 'diagnostic latest retained');
    assert.equal(bucket.latest.logTime, '2022-06-01T00:00:00Z');

    const flat = deriveFlatTraits(snapshots);
    assert.equal(Object.prototype.hasOwnProperty.call(flat, 'ecoModeState'), false);
    assert.deepEqual(flat, {});
});

test('collectTraitSnapshots treats empty {} payloads as unavailable and omits them from the flat map', () => {
    const emptyLine = JSON.stringify({
        log_time: '2026-03-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: {}
    });

    const snapshots = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: emptyLine }
    ]);

    const bucket = snapshots.ecoModeState;
    assert.equal(bucket.entries.length, 1);
    assert.equal(bucket.available, false);
    assert.equal(bucket.stale, true);
    assert.ok(bucket.latest, 'diagnostic latest retained for empty payload');

    const flat = deriveFlatTraits(snapshots);
    assert.deepEqual(flat, {});
});

test('collectTraitSnapshots dedupes identical re-uploads (idempotent)', () => {
    const line = JSON.stringify({
        log_time: '2026-03-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { ecoModeState: 'ECO' }
    });

    const first = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: line }
    ]);
    assert.equal(first.ecoModeState.entries.length, 1);

    // Re-upload the same file twice more: no duplication.
    const second = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: line },
        { name: 'ecomodestatetrait.jsonl', text: line }
    ]);
    assert.equal(second.ecoModeState.entries.length, 1);

    // Merging the same collection again also stays idempotent.
    const merged = mergeTraitSnapshots(first, second);
    assert.equal(merged.ecoModeState.entries.length, 1);
    assert.equal(merged.ecoModeState.available, true);
});

test('mergeTraitSnapshots merge mode unions entries and recomputes; replace mode drops previous', () => {
    const alphaLine = JSON.stringify({
        log_time: '2026-01-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { ecoModeState: 'MINIMAL' }
    });
    const betaLine = JSON.stringify({
        log_time: '2026-02-01T00:00:00Z',
        entity_resource_id: 'entity-beta',
        payload: { ecoModeState: 'ECO' }
    });

    const existing = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: alphaLine }
    ]);
    const incoming = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: betaLine }
    ]);

    // Default merge mode: union of entries, latest/availability recomputed.
    const merged = mergeTraitSnapshots(existing, incoming);
    assert.equal(merged.ecoModeState.entries.length, 2);
    assert.deepEqual(merged.ecoModeState.entityResourceIds,
        ['entity-alpha', 'entity-beta']);
    assert.equal(merged.ecoModeState.latest.logTime, '2026-02-01T00:00:00Z');
    assert.equal(merged.ecoModeState.available, true);
    assert.equal(merged.ecoModeState.stale, false);

    // Explicit merge mode behaves identically.
    const mergedExplicit = mergeTraitSnapshots(existing, incoming, { mode: 'merge' });
    assert.equal(mergedExplicit.ecoModeState.entries.length, 2);

    // Replace mode: previous entries for that traitKey are dropped.
    const replaced = mergeTraitSnapshots(existing, incoming, { mode: 'replace' });
    assert.equal(replaced.ecoModeState.entries.length, 1);
    assert.deepEqual(replaced.ecoModeState.entityResourceIds, ['entity-beta']);
    assert.equal(replaced.ecoModeState.latest.logTime, '2026-02-01T00:00:00Z');
    assert.equal(replaced.ecoModeState.available, true);

    // Trait keys only in existing survive a replace merge.
    const structureExisting = collectTraitSnapshots([
        { name: 'structuremodetrait.jsonl', text: JSON.stringify({
            log_time: '2026-01-01T00:00:00Z',
            entity_resource_id: 'entity-alpha',
            payload: { structureMode: 'AWAY' }
        }) }
    ]);
    const kept = mergeTraitSnapshots(structureExisting, incoming, { mode: 'replace' });
    assert.ok(kept.structureMode, 'existing-only trait key survives replace');
    assert.equal(kept.structureMode.entries.length, 1);
    assert.equal(kept.ecoModeState.entries.length, 1);

    // Inputs are not mutated.
    assert.equal(existing.ecoModeState.entries.length, 1);
    assert.equal(incoming.ecoModeState.entries.length, 1);
});

test('collectTraitSnapshots and deriveFlatTraits never throw on garbage input', () => {
    assert.deepEqual(collectTraitSnapshots(null), {});
    assert.deepEqual(collectTraitSnapshots(undefined), {});
    assert.deepEqual(collectTraitSnapshots('garbage'), {});
    assert.deepEqual(collectTraitSnapshots([null, 42, {}, { name: 'x.txt' },
        { name: 'ecomodestatetrait.jsonl', text: 'not json' }]), {});
    assert.deepEqual(deriveFlatTraits(null), {});
    assert.deepEqual(deriveFlatTraits('garbage'), {});
    assert.deepEqual(deriveFlatTraits([]), {});
    assert.deepEqual(mergeTraitSnapshots(null, null), {});
});

// ---------------------------------------------------------------------------
// parseTraitSnapshotRows (row-level parsing + decoded outer envelope)
// ---------------------------------------------------------------------------

test('parseTraitSnapshotRows returns one row per parseable line with independent fields', () => {
    const lines = [
        JSON.stringify({
            log_time: '2024-06-01T10:00:00Z',
            entity_resource_id: 'ENTITY_A',
            payload: { mode: 'heat', actorMethod: 'manual' }
        }),
        JSON.stringify({
            log_time: '2024-06-02T11:00:00Z',
            entity_resource_id: 'ENTITY_B',
            payload: { mode: 'cool', actor_method: 'schedule' }
        }),
        JSON.stringify({
            log_time: '2024-06-03T12:00:00Z',
            entity_resource_id: 'ENTITY_A',
            payload: { mode: 'auto' }
        })
    ];
    const rows = parseTraitSnapshotRows(lines.join('\n'), {
        sourcePath: 'ecomodestate.jsonl'
    });

    assert.equal(rows.length, 3);

    // Row 1: ENTITY_A, heat, manual actor.
    assert.equal(rows[0].entityResourceId, 'ENTITY_A');
    assert.equal(rows[0].logTime, '2024-06-01T10:00:00Z');
    assert.deepEqual(rows[0].payload, { mode: 'heat', actorMethod: 'manual' });
    assert.equal(rows[0].available, true);
    assert.equal(rows[0].stale, false);
    assert.equal(rows[0].actorRawMethod, 'manual');
    assert.equal(rows[0].actorMethodLabel, normalizeActorMethodLabel('manual'));

    // Row 2: ENTITY_B, cool, schedule actor — no collapse into row 1.
    assert.equal(rows[1].entityResourceId, 'ENTITY_B');
    assert.equal(rows[1].logTime, '2024-06-02T11:00:00Z');
    assert.deepEqual(rows[1].payload, { mode: 'cool', actor_method: 'schedule' });
    assert.equal(rows[1].available, true);
    assert.equal(rows[1].stale, false);
    assert.equal(rows[1].actorRawMethod, 'schedule');
    assert.equal(rows[1].actorMethodLabel, normalizeActorMethodLabel('schedule'));

    // Row 3: ENTITY_A again, auto, no actor.
    assert.equal(rows[2].entityResourceId, 'ENTITY_A');
    assert.equal(rows[2].logTime, '2024-06-03T12:00:00Z');
    assert.deepEqual(rows[2].payload, { mode: 'auto' });
    assert.equal(rows[2].available, true);
    assert.equal(rows[2].stale, false);
    assert.equal(rows[2].actorRawMethod, null);
    assert.equal(rows[2].actorMethodLabel, 'Unknown');

    // File order preserved; traitKey/sourcePath shared from meta.
    assert.deepEqual(rows.map(r => r.entityResourceId),
        ['ENTITY_A', 'ENTITY_B', 'ENTITY_A']);
    for (const row of rows) {
        assert.equal(row.traitKey, 'ecoModeState');
        assert.equal(row.sourcePath, 'ecomodestate.jsonl');
    }
});

test('parseTraitSnapshotRows keeps the full decoded outer envelope per row', () => {
    const wrapped = JSON.stringify({
        log_time: '2024-06-01T10:00:00Z',
        entity_resource_id: 'ENTITY_A',
        device_resource_id: 'DEVICE_A',
        structure_resource_id: 'STRUCTURE_A',
        payload: { mode: 'heat' }
    });

    const rows = parseTraitSnapshotRows(wrapped, { sourcePath: 'ecomodestate.jsonl' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].envelope.device_resource_id, 'DEVICE_A');
    assert.equal(rows[0].envelope.structure_resource_id, 'STRUCTURE_A');
    assert.equal(rows[0].envelope.entity_resource_id, 'ENTITY_A');
    assert.equal(rows[0].entityResourceId, 'ENTITY_A');

    const winner = parseTraitSnapshotWithMeta(wrapped, { sourcePath: 'ecomodestate.jsonl' });
    assert.equal(winner.envelope.device_resource_id, 'DEVICE_A');
    assert.equal(winner.envelope.structure_resource_id, 'STRUCTURE_A');
    assert.equal(winner.envelope.entity_resource_id, 'ENTITY_A');
    assert.equal(winner.entityResourceId, 'ENTITY_A');
});

test('parseTraitSnapshotRows marks empty {} payloads unavailable and 2022 placeholders stale; skips garbage', () => {
    const emptyRow = parseTraitSnapshotRows(JSON.stringify({
        log_time: '2024-06-01T10:00:00Z',
        entity_resource_id: 'ENTITY_A',
        payload: {}
    }), { sourcePath: 'structuremode.jsonl' });
    assert.equal(emptyRow.length, 1);
    assert.equal(emptyRow[0].available, false);
    assert.equal(emptyRow[0].stale, true);

    const placeholderRow = parseTraitSnapshotRows(JSON.stringify({
        log_time: '2022-06-01T10:00:00Z',
        entity_resource_id: 'ENTITY_A',
        payload: { mode: 'heat' }
    }), { sourcePath: 'structuremode.jsonl' });
    assert.equal(placeholderRow.length, 1);
    assert.equal(placeholderRow[0].available, false);
    assert.equal(placeholderRow[0].stale, true);

    // Same rules apply when these rows win via parseTraitSnapshotWithMeta.
    const emptyWinner = parseTraitSnapshotWithMeta(JSON.stringify({
        log_time: '2024-06-01T10:00:00Z',
        entity_resource_id: 'ENTITY_A',
        payload: {}
    }), { sourcePath: 'structuremode.jsonl' });
    assert.equal(emptyWinner.available, false);
    assert.equal(emptyWinner.stale, true);

    const placeholderWinner = parseTraitSnapshotWithMeta(JSON.stringify({
        log_time: '2022-06-01T10:00:00Z',
        entity_resource_id: 'ENTITY_A',
        payload: { mode: 'heat' }
    }), { sourcePath: 'structuremode.jsonl' });
    assert.equal(placeholderWinner.available, false);
    assert.equal(placeholderWinner.stale, true);

    // Garbage lines are skipped; mixed files return only valid rows.
    const mixed = [
        'not json at all',
        JSON.stringify({
            log_time: '2024-06-01T10:00:00Z',
            entity_resource_id: 'ENTITY_A',
            payload: { mode: 'heat' }
        }),
        '',
        '{broken json',
        JSON.stringify({
            log_time: '2024-06-02T11:00:00Z',
            entity_resource_id: 'ENTITY_B',
            payload: { mode: 'cool' }
        })
    ].join('\n');
    const mixedRows = parseTraitSnapshotRows(mixed, { sourcePath: 'structuremode.jsonl' });
    assert.equal(mixedRows.length, 2);
    assert.deepEqual(mixedRows.map(r => r.entityResourceId), ['ENTITY_A', 'ENTITY_B']);

    // Non-string and fully unparseable input return [].
    assert.deepEqual(parseTraitSnapshotRows(null, {}), []);
    assert.deepEqual(parseTraitSnapshotRows(undefined, {}), []);
    assert.deepEqual(parseTraitSnapshotRows('not json', {}), []);
    assert.deepEqual(parseTraitSnapshotRows('', {}), []);
});

// ---------------------------------------------------------------------------
// deriveSnapshotsFromFlatTraits: non-object flat values pass through verbatim
// ---------------------------------------------------------------------------

test('deserializePersistedState keeps non-object flat traits verbatim without buckets', () => {
    const legacy = {
        version: 2,
        data: [{ interval_start: '2026-01-01T00:00:00Z', indoor_temp: 21 }],
        currentTraits: {
            home_occupancy: true,
            structureMode: { structureMode: 'HOME' },
            ecoModeState: {}
        }
    };
    const restored = deserializePersistedState(legacy);
    assert.ok(restored);

    // (a) Boolean flat values are not trait payloads: they pass through
    // verbatim and get no bucket at all.
    assert.equal(restored.currentTraits.home_occupancy, true);
    assert.equal('home_occupancy' in restored.traitSnapshots, false);

    // Available plain-object flat values keep their payload and derive an
    // available, non-stale bucket with the full normalized shape.
    assert.deepEqual(restored.currentTraits.structureMode, { structureMode: 'HOME' });
    assert.equal(restored.traitSnapshots.structureMode.available, true);
    assert.equal(restored.traitSnapshots.structureMode.stale, false);
    assert.deepEqual(restored.traitSnapshots.structureMode.latest.payload, { structureMode: 'HOME' });

    // Empty {} flat values still yield unavailable/stale buckets and are
    // stripped from the restored currentTraits.
    assert.ok(restored.traitSnapshots.ecoModeState);
    assert.equal(restored.traitSnapshots.ecoModeState.available, false);
    assert.equal(restored.traitSnapshots.ecoModeState.stale, true);
    assert.equal('ecoModeState' in restored.currentTraits, false);

    // Only the two expected keys exist in the snapshot map.
    assert.deepEqual(Object.keys(restored.traitSnapshots).sort(), ['ecoModeState', 'structureMode']);
});

test('deserializePersistedState passes through string/number/array flat traits without buckets', () => {
    const legacy = {
        version: 2,
        data: [],
        currentTraits: {
            home_occupancy: true,
            someString: 'away',
            someNumber: 42,
            someArray: [1, 2, 3]
        }
    };
    const restored = deserializePersistedState(legacy);
    assert.ok(restored);
    assert.equal(restored.currentTraits.home_occupancy, true);
    assert.equal(restored.currentTraits.someString, 'away');
    assert.equal(restored.currentTraits.someNumber, 42);
    assert.deepEqual(restored.currentTraits.someArray, [1, 2, 3]);
    assert.deepEqual(restored.traitSnapshots, {});
});

test('deserializePersistedState still strips 2022-placeholder object payloads', () => {
    const legacy = {
        version: 2,
        data: [],
        currentTraits: {
            structureMode: { structureMode: 'HOME', timeOfAction: '2022-06-01T00:00:00Z' }
        }
    };
    const restored = deserializePersistedState(legacy);
    assert.ok(restored);
    assert.ok(restored.traitSnapshots.structureMode);
    assert.equal(restored.traitSnapshots.structureMode.available, false);
    assert.equal(restored.traitSnapshots.structureMode.stale, true);
    assert.equal('structureMode' in restored.currentTraits, false);
});

// ---------------------------------------------------------------------------
// Provenance-aware dedupe: identity + canonical envelope provenance digest
// ---------------------------------------------------------------------------

test('collectTraitSnapshots retains rows differing only in envelope device_resource_id', () => {
    const rowA = JSON.stringify({
        log_time: '2026-03-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        device_resource_id: 'device-alpha',
        payload: { ecoModeState: 'ECO' }
    });
    const rowB = JSON.stringify({
        log_time: '2026-03-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        device_resource_id: 'device-beta',
        payload: { ecoModeState: 'ECO' }
    });

    // Same sourcePath + entity_resource_id + log_time, different envelope
    // device_resource_id: both entries are retained with both envelopes.
    const snapshots = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: rowA + '\n' + rowB }
    ]);

    const bucket = snapshots.ecoModeState;
    assert.equal(bucket.entries.length, 2,
        'rows differing only in envelope device_resource_id are both retained');
    const deviceIds = bucket.entries.map(e => e.envelope.device_resource_id).sort();
    assert.deepEqual(deviceIds, ['device-alpha', 'device-beta'],
        'both envelope device ids survive');
    assert.ok(bucket.latest, 'latest should still be selected');
});

test('mergeTraitSnapshots merge mode retains rows differing only in envelope device_resource_id', () => {
    const rowA = JSON.stringify({
        log_time: '2026-03-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        device_resource_id: 'device-alpha',
        payload: { ecoModeState: 'ECO' }
    });
    const rowB = JSON.stringify({
        log_time: '2026-03-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        device_resource_id: 'device-beta',
        payload: { ecoModeState: 'ECO' }
    });

    // Two separate collect calls (same trait file name), merged in merge
    // mode: both provenances are retained instead of collapsing.
    const first = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: rowA }
    ]);
    const second = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: rowB }
    ]);
    const merged = mergeTraitSnapshots(first, second);

    const bucket = merged.ecoModeState;
    assert.equal(bucket.entries.length, 2,
        'merged buckets retain both envelope provenances');
    const deviceIds = bucket.entries.map(e => e.envelope.device_resource_id).sort();
    assert.deepEqual(deviceIds, ['device-alpha', 'device-beta'],
        'both envelope device ids survive the merge');

    // Inputs are not mutated.
    assert.equal(first.ecoModeState.entries.length, 1);
    assert.equal(second.ecoModeState.entries.length, 1);
});

test('collectTraitSnapshots and mergeTraitSnapshots keep both entries for same provenance with a different payload', () => {
    const base = JSON.stringify({
        log_time: '2026-03-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        device_resource_id: 'device-alpha',
        payload: { ecoModeState: 'MINIMAL' }
    });
    const updated = JSON.stringify({
        log_time: '2026-03-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        device_resource_id: 'device-alpha',
        payload: { ecoModeState: 'ECO' }
    });

    // Same provenance (identity + envelope), different payload: both entries
    // are retained and latest is the later entry's payload.
    const snapshots = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: base },
        { name: 'ecomodestatetrait.jsonl', text: updated }
    ]);
    assert.equal(snapshots.ecoModeState.entries.length, 2);
    assert.deepEqual(snapshots.ecoModeState.latest.payload, { ecoModeState: 'ECO' });

    // Merge mode applies the same rule: the differing payload is appended as
    // a separate entry rather than replacing the stored one.
    const merged = mergeTraitSnapshots(
        collectTraitSnapshots([{ name: 'ecomodestatetrait.jsonl', text: base }]),
        collectTraitSnapshots([{ name: 'ecomodestatetrait.jsonl', text: updated }])
    );
    assert.equal(merged.ecoModeState.entries.length, 2);
    assert.deepEqual(merged.ecoModeState.latest.payload, { ecoModeState: 'ECO' });
});

test('identical re-uploads remain idempotent under provenance-aware dedupe', () => {
    const line = JSON.stringify({
        log_time: '2026-03-01T00:00:00Z',
        entity_resource_id: 'entity-alpha',
        device_resource_id: 'device-alpha',
        structure_resource_id: 'structure-alpha',
        payload: { ecoModeState: 'ECO' }
    });

    // Identical file collected twice and merged: still one entry.
    const first = collectTraitSnapshots([{ name: 'ecomodestatetrait.jsonl', text: line }]);
    const second = collectTraitSnapshots([{ name: 'ecomodestatetrait.jsonl', text: line }]);
    const merged = mergeTraitSnapshots(first, second);
    assert.equal(merged.ecoModeState.entries.length, 1);
    assert.deepEqual(merged.ecoModeState.latest.payload, { ecoModeState: 'ECO' });

    // Re-collecting the same file within one call is also idempotent.
    const again = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: line },
        { name: 'ecomodestatetrait.jsonl', text: line }
    ]);
    assert.equal(again.ecoModeState.entries.length, 1);
});

// ---------------------------------------------------------------------------
// Partial-extension v2 restore (Gate-2: restore_exposes_unavailable_flat_traits)
// ---------------------------------------------------------------------------

test('deserializePersistedState derives diagnostic buckets for recognized flat traits missing from a partial extension', () => {
    // Partial-extension payload: the extension covers structureMode only,
    // while ecoModeState survives as a legacy empty {} flat payload.
    const structureModeBucket = {
        traitKey: 'structureMode',
        group: 'presence',
        entries: [{
            traitKey: 'structureMode',
            sourcePath: 'structuremode.jsonl',
            available: true,
            stale: false,
            logTime: '2026-01-01T00:00:00Z',
            entityResourceId: null,
            payload: { structureMode: 'HOME' },
            actor: null,
            actorRawMethod: null,
            actorMethodLabel: 'Unknown',
            envelope: null
        }],
        latest: null,
        available: true,
        stale: false,
        sourcePaths: ['structuremode.jsonl'],
        entityResourceIds: [],
        actorRawMethod: null,
        actorMethodLabel: 'Unknown',
        actorTimeOfAction: null,
        logTime: '2026-01-01T00:00:00Z'
    };
    structureModeBucket.latest = structureModeBucket.entries[0];
    const restored = deserializePersistedState({
        version: 2,
        data: [{ interval_start: '2026-01-01T00:00:00Z', indoor_temp: 21 }],
        currentTraits: {
            [TRAIT_SNAPSHOT_EXTENSION_KEY]: { structureMode: structureModeBucket },
            ecoModeState: {},
            structureMode: { structureMode: 'HOME' }
        }
    });
    assert.ok(restored);
    // The missing-from-extension ecoModeState flat key gains an
    // unavailable/stale diagnostic bucket...
    assert.ok(restored.traitSnapshots.ecoModeState);
    assert.equal(restored.traitSnapshots.ecoModeState.traitKey, 'ecoModeState');
    assert.equal(restored.traitSnapshots.ecoModeState.available, false);
    assert.equal(restored.traitSnapshots.ecoModeState.stale, true);
    // ...and is stripped from currentTraits so the viewer never adopts it.
    assert.equal('ecoModeState' in restored.currentTraits, false);
    // The available extension bucket is preserved unchanged and its flat
    // value keeps passing through.
    assert.deepEqual(restored.traitSnapshots.structureMode, structureModeBucket);
    assert.deepEqual(restored.currentTraits.structureMode, { structureMode: 'HOME' });
    // The derived bucket carries the normalized shape deriveFlatTraits uses
    // (unavailable buckets are omitted from the flat view).
    const flat = deriveFlatTraits(restored.traitSnapshots);
    assert.deepEqual(flat.structureMode, { structureMode: 'HOME' });
    assert.equal('ecoModeState' in flat, false);
});

test('deserializePersistedState strips 2022-placeholder flat payloads missing from a partial extension', () => {
    // Same partial-extension shape, but the legacy flat payload is a
    // 2022-era placeholder object rather than an empty {}.
    const structureModeBucket = {
        traitKey: 'structureMode',
        group: 'presence',
        entries: [{
            traitKey: 'structureMode',
            sourcePath: 'structuremode.jsonl',
            available: true,
            stale: false,
            logTime: '2026-01-01T00:00:00Z',
            entityResourceId: null,
            payload: { structureMode: 'HOME' },
            actor: null,
            actorRawMethod: null,
            actorMethodLabel: 'Unknown',
            envelope: null
        }],
        latest: null,
        available: true,
        stale: false,
        sourcePaths: ['structuremode.jsonl'],
        entityResourceIds: [],
        actorRawMethod: null,
        actorMethodLabel: 'Unknown',
        actorTimeOfAction: null,
        logTime: '2026-01-01T00:00:00Z'
    };
    structureModeBucket.latest = structureModeBucket.entries[0];
    const restored = deserializePersistedState({
        version: 2,
        data: [],
        currentTraits: {
            [TRAIT_SNAPSHOT_EXTENSION_KEY]: { structureMode: structureModeBucket },
            targetTemperatureSettings: {
                targetTemperature: 19,
                timeOfAction: '2022-06-01T00:00:00Z'
            },
            structureMode: { structureMode: 'HOME' }
        }
    });
    assert.ok(restored);
    // The 2022-era placeholder object is treated as unavailable/stale and
    // stripped from currentTraits with a diagnostic bucket preserved.
    assert.equal('targetTemperatureSettings' in restored.currentTraits, false);
    assert.ok(restored.traitSnapshots.targetTemperatureSettings);
    assert.equal(restored.traitSnapshots.targetTemperatureSettings.available, false);
    assert.equal(restored.traitSnapshots.targetTemperatureSettings.stale, true);
    // Available siblings survive untouched.
    assert.deepEqual(restored.currentTraits.structureMode, { structureMode: 'HOME' });
    assert.deepEqual(restored.traitSnapshots.structureMode, structureModeBucket);
});

test('deserializePersistedState does not add synthetic buckets for available flat keys missing from a partial extension', () => {
    // Partial extension with an available flat object key (structureMode)
    // that the extension does not cover: the flat value passes through and
    // NO synthetic bucket is added for it.
    const ecoModeStateBucket = {
        traitKey: 'ecoModeState',
        group: 'provenance',
        entries: [{
            traitKey: 'ecoModeState',
            sourcePath: 'ecomodestatetrait.jsonl',
            available: true,
            stale: false,
            logTime: '2026-01-01T00:00:00Z',
            entityResourceId: null,
            payload: { ecoMode: 'ECO_MODE_ON' },
            actor: null,
            actorRawMethod: null,
            actorMethodLabel: 'Unknown',
            envelope: null
        }],
        latest: null,
        available: true,
        stale: false,
        sourcePaths: ['ecomodestatetrait.jsonl'],
        entityResourceIds: [],
        actorRawMethod: null,
        actorMethodLabel: 'Unknown',
        actorTimeOfAction: null,
        logTime: '2026-01-01T00:00:00Z'
    };
    ecoModeStateBucket.latest = ecoModeStateBucket.entries[0];
    const restored = deserializePersistedState({
        version: 2,
        data: [],
        currentTraits: {
            [TRAIT_SNAPSHOT_EXTENSION_KEY]: { ecoModeState: ecoModeStateBucket },
            structureMode: { structureMode: 'AWAY' },
            home_occupancy: true
        }
    });
    assert.ok(restored);
    // Available flat object key: flat value preserved, no synthetic bucket.
    assert.deepEqual(restored.currentTraits.structureMode, { structureMode: 'AWAY' });
    assert.equal('structureMode' in restored.traitSnapshots, false);
    // Non-object legacy scalars pass through verbatim with no bucket.
    assert.equal(restored.currentTraits.home_occupancy, true);
    assert.equal('home_occupancy' in restored.traitSnapshots, false);
    // The extension bucket is preserved unchanged.
    assert.deepEqual(restored.traitSnapshots.ecoModeState, ecoModeStateBucket);
});

// ---------------------------------------------------------------------------
// Snapshot equivalence: ONE canonical envelope+payload record shared by
// collectTraitSnapshots and mergeTraitSnapshots (merge mode)
// ---------------------------------------------------------------------------

test('collectTraitSnapshots keeps both rows of one file when they differ only by envelope device_resource_id', () => {
    const sharedTime = '2026-03-05T12:00:00Z';
    const rowA = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        device_resource_id: 'DEVICE_A',
        payload: { ecoModeState: 'ECO', timeOfAction: sharedTime }
    });
    const rowB = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        device_resource_id: 'DEVICE_B',
        payload: { ecoModeState: 'ECO', timeOfAction: sharedTime }
    });

    const snapshots = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: rowA + '\n' + rowB }
    ]);

    const bucket = snapshots.ecoModeState;
    assert.ok(bucket, 'ecoModeState bucket exists');
    // Same sourcePath + entity_resource_id + log_time, but the envelope
    // provenance differs: BOTH rows (and both envelopes) are retained.
    assert.equal(bucket.entries.length, 2,
        'rows differing only by envelope device_resource_id are both retained');
    const deviceIds = bucket.entries
        .map(entry => entry.envelope && entry.envelope.device_resource_id)
        .sort();
    assert.deepEqual(deviceIds, ['DEVICE_A', 'DEVICE_B'],
        'both envelope device ids survive on the retained entries');
    assert.ok(bucket.latest, 'latest is defined');
    assert.equal(bucket.available, true);
    assert.equal(bucket.stale, false);
});

test('mergeTraitSnapshots merge mode keeps colliding rows that differ only by envelope provenance', () => {
    const sharedTime = '2026-03-05T12:00:00Z';
    const rowA = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        device_resource_id: 'DEVICE_A',
        payload: { ecoModeState: 'ECO', timeOfAction: sharedTime }
    });
    const rowB = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        device_resource_id: 'DEVICE_B',
        payload: { ecoModeState: 'ECO', timeOfAction: sharedTime }
    });

    // The same two rows arrive as TWO separate collect results (as when two
    // metadata-only uploads of the same prefixed file are merged).
    const collectedA = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: rowA }
    ]);
    const collectedB = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: rowB }
    ]);

    const merged = mergeTraitSnapshots(collectedA, collectedB, { mode: 'merge' });
    const bucket = merged.ecoModeState;
    assert.ok(bucket, 'ecoModeState bucket exists after merge');
    // Merge must not drop the incoming row: both provenances survive.
    assert.equal(bucket.entries.length, 2,
        'merge keeps both rows that differ only by envelope provenance');
    const deviceIds = bucket.entries
        .map(entry => entry.envelope && entry.envelope.device_resource_id)
        .sort();
    assert.deepEqual(deviceIds, ['DEVICE_A', 'DEVICE_B']);
    assert.ok(bucket.latest, 'latest is defined');

    // Inputs are not mutated.
    assert.equal(collectedA.ecoModeState.entries.length, 1);
    assert.equal(collectedB.ecoModeState.entries.length, 1);
});

test('collectTraitSnapshots keeps rows whose envelope provenance is nested inside a wrapper container', () => {
    const sharedTime = '2026-03-05T12:00:00Z';

    // Case 1: provenance id nested under `params` ALONGSIDE a top-level
    // entity_resource_id. The old name-based digest dropped `params`
    // entirely, collapsing the two rows.
    const paramsRowA = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        params: { device_resource_id: 'DEVICE_A' },
        payload: { ecoModeState: 'ECO', timeOfAction: sharedTime }
    });
    const paramsRowB = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        params: { device_resource_id: 'DEVICE_B' },
        payload: { ecoModeState: 'ECO', timeOfAction: sharedTime }
    });

    const paramsSnapshots = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl',
          text: paramsRowA + '\n' + paramsRowB }
    ]);
    const paramsBucket = paramsSnapshots.ecoModeState;
    assert.equal(paramsBucket.entries.length, 2,
        'rows differing only by a params-nested device_resource_id are both retained');
    const paramsDeviceIds = paramsBucket.entries
        .map(entry => entry.envelope && entry.envelope.params
            && entry.envelope.params.device_resource_id)
        .sort();
    assert.deepEqual(paramsDeviceIds, ['DEVICE_A', 'DEVICE_B']);

    // Case 2: provenance id nested inside a `value` wrapper that ALSO carries
    // the payload (instead of a top-level device_resource_id).
    const valueRowA = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        value: { device_resource_id: 'DEVICE_C', payload: { ecoModeState: 'ECO', timeOfAction: sharedTime } }
    });
    const valueRowB = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        value: { device_resource_id: 'DEVICE_D', payload: { ecoModeState: 'ECO', timeOfAction: sharedTime } }
    });

    const valueSnapshots = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl',
          text: valueRowA + '\n' + valueRowB }
    ]);
    const valueBucket = valueSnapshots.ecoModeState;
    assert.equal(valueBucket.entries.length, 2,
        'rows differing only by a value-nested device_resource_id are both retained');
    const valueDeviceIds = valueBucket.entries
        .map(entry => entry.envelope && entry.envelope.value
            && entry.envelope.value.device_resource_id)
        .sort();
    assert.deepEqual(valueDeviceIds, ['DEVICE_C', 'DEVICE_D']);
});

test('identical re-uploads stay idempotent and same-envelope different-payload keeps both entries', () => {
    const sharedTime = '2026-03-05T12:00:00Z';
    const base = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        device_resource_id: 'DEVICE_A',
        payload: { ecoModeState: 'MINIMAL', timeOfAction: sharedTime }
    });
    const updated = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        device_resource_id: 'DEVICE_A',
        payload: { ecoModeState: 'ECO', timeOfAction: sharedTime }
    });

    // Identical re-upload of the same file: idempotent, one entry.
    const first = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: base }
    ]);
    assert.equal(first.ecoModeState.entries.length, 1);
    const reupload = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: base }
    ]);
    const mergedReupload = mergeTraitSnapshots(first, reupload, { mode: 'merge' });
    assert.equal(mergedReupload.ecoModeState.entries.length, 1,
        'identical re-upload stays idempotent (entries length unchanged)');

    // Same envelope provenance, different payload: appended as a separate
    // entry; latest is the later entry's payload.
    const replaced = mergeTraitSnapshots(first, collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: updated }
    ]), { mode: 'merge' });
    assert.equal(replaced.ecoModeState.entries.length, 2,
        'same-envelope different-payload keeps both entries');
    assert.deepEqual(replaced.ecoModeState.latest.payload,
        { ecoModeState: 'ECO', timeOfAction: sharedTime },
        'the newer payload wins as latest');

    // Replace mode still honors its semantics: incoming buckets replace.
    const replacedMode = mergeTraitSnapshots(first, collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: updated }
    ]), { mode: 'replace' });
    assert.equal(replacedMode.ecoModeState.entries.length, 1);
    assert.deepEqual(replacedMode.ecoModeState.latest.payload,
        { ecoModeState: 'ECO', timeOfAction: sharedTime });
});

// ---------------------------------------------------------------------------
// Flat-availability authority (Gate-2: restore_exposes_unavailable_flat_traits)
// Derived flat-key buckets are the single availability authority for every v2
// payload; no registry/group gate may skip derivation.
// ---------------------------------------------------------------------------

test('deserializePersistedState strips empty {} flat traits missing from a partial extension regardless of registry membership', () => {
    // Partial extension covering ecoModeState only; the flat payload for an
    // UNRECOGNIZED (non-registry) trait key is an empty {} object. The
    // availability decision must be driven by the derived bucket for that
    // flat value, not by a trait-group lookup heuristic.
    const ecoModeStateBucket = {
        traitKey: 'ecoModeState',
        group: 'provenance',
        entries: [{
            traitKey: 'ecoModeState',
            sourcePath: 'ecomodestatetrait.jsonl',
            available: true,
            stale: false,
            logTime: '2026-01-01T00:00:00Z',
            entityResourceId: null,
            payload: { ecoMode: 'ECO_MODE_ON' },
            actor: null,
            actorRawMethod: null,
            actorMethodLabel: 'Unknown',
            envelope: null
        }],
        latest: null,
        available: true,
        stale: false,
        sourcePaths: ['ecomodestatetrait.jsonl'],
        entityResourceIds: [],
        actorRawMethod: null,
        actorMethodLabel: 'Unknown',
        actorTimeOfAction: null,
        logTime: '2026-01-01T00:00:00Z'
    };
    ecoModeStateBucket.latest = ecoModeStateBucket.entries[0];
    const restored = deserializePersistedState({
        version: 2,
        data: [],
        currentTraits: {
            [TRAIT_SNAPSHOT_EXTENSION_KEY]: { ecoModeState: ecoModeStateBucket },
            legacyUnknownTrait: {},
            structureMode: { structureMode: 'HOME' }
        }
    });
    assert.ok(restored);
    // The empty {} flat value gains an unavailable/stale derived bucket and
    // is stripped from currentTraits even though its key is not in the
    // trait registry.
    assert.equal('legacyUnknownTrait' in restored.currentTraits, false,
        'empty {} flat key should be stripped regardless of registry membership');
    assert.ok(restored.traitSnapshots.legacyUnknownTrait,
        'empty {} flat key should gain a derived diagnostic bucket');
    assert.equal(restored.traitSnapshots.legacyUnknownTrait.traitKey, 'legacyUnknownTrait');
    assert.equal(restored.traitSnapshots.legacyUnknownTrait.available, false);
    assert.equal(restored.traitSnapshots.legacyUnknownTrait.stale, true);
    // The available flat object key missing from the extension keeps its
    // flat value with NO synthetic bucket (derived bucket is available).
    assert.deepEqual(restored.currentTraits.structureMode, { structureMode: 'HOME' });
    assert.equal('structureMode' in restored.traitSnapshots, false,
        'available flat key missing from the extension should gain no synthetic bucket');
    // The extension bucket is preserved unchanged.
    assert.deepEqual(restored.traitSnapshots.ecoModeState, ecoModeStateBucket);
});

test('deserializePersistedState strips 2022-placeholder flat payloads missing from a partial extension regardless of registry membership', () => {
    // Same partial-extension shape, but the legacy flat payload for an
    // unrecognized trait key is a 2022-era placeholder object.
    const ecoModeStateBucket = {
        traitKey: 'ecoModeState',
        group: 'provenance',
        entries: [{
            traitKey: 'ecoModeState',
            sourcePath: 'ecomodestatetrait.jsonl',
            available: true,
            stale: false,
            logTime: '2026-01-01T00:00:00Z',
            entityResourceId: null,
            payload: { ecoMode: 'ECO_MODE_ON' },
            actor: null,
            actorRawMethod: null,
            actorMethodLabel: 'Unknown',
            envelope: null
        }],
        latest: null,
        available: true,
        stale: false,
        sourcePaths: ['ecomodestatetrait.jsonl'],
        entityResourceIds: [],
        actorRawMethod: null,
        actorMethodLabel: 'Unknown',
        actorTimeOfAction: null,
        logTime: '2026-01-01T00:00:00Z'
    };
    ecoModeStateBucket.latest = ecoModeStateBucket.entries[0];
    const restored = deserializePersistedState({
        version: 2,
        data: [],
        currentTraits: {
            [TRAIT_SNAPSHOT_EXTENSION_KEY]: { ecoModeState: ecoModeStateBucket },
            legacyUnknownTrait: {
                targetTemperature: 20,
                timeOfAction: '2022-05-01T00:00:00Z'
            },
            structureMode: { structureMode: 'HOME' }
        }
    });
    assert.ok(restored);
    // The 2022-era placeholder object is unavailable/stale and stripped even
    // though its key is not in the trait registry.
    assert.equal('legacyUnknownTrait' in restored.currentTraits, false,
        '2022-placeholder flat key should be stripped regardless of registry membership');
    assert.ok(restored.traitSnapshots.legacyUnknownTrait,
        '2022-placeholder flat key should gain a derived diagnostic bucket');
    assert.equal(restored.traitSnapshots.legacyUnknownTrait.available, false);
    assert.equal(restored.traitSnapshots.legacyUnknownTrait.stale, true);
    // Available siblings survive untouched.
    assert.deepEqual(restored.currentTraits.structureMode, { structureMode: 'HOME' });
    assert.deepEqual(restored.traitSnapshots.ecoModeState, ecoModeStateBucket);
});

test('deserializePersistedState keeps non-object legacy scalars verbatim with no bucket in partial-extension payloads', () => {
    // Non-object legacy scalars (booleans, strings, numbers) derive no
    // bucket and pass through verbatim even when a partial extension is
    // present.
    const ecoModeStateBucket = {
        traitKey: 'ecoModeState',
        group: 'provenance',
        entries: [{
            traitKey: 'ecoModeState',
            sourcePath: 'ecomodestatetrait.jsonl',
            available: true,
            stale: false,
            logTime: '2026-01-01T00:00:00Z',
            entityResourceId: null,
            payload: { ecoMode: 'ECO_MODE_ON' },
            actor: null,
            actorRawMethod: null,
            actorMethodLabel: 'Unknown',
            envelope: null
        }],
        latest: null,
        available: true,
        stale: false,
        sourcePaths: ['ecomodestatetrait.jsonl'],
        entityResourceIds: [],
        actorRawMethod: null,
        actorMethodLabel: 'Unknown',
        actorTimeOfAction: null,
        logTime: '2026-01-01T00:00:00Z'
    };
    ecoModeStateBucket.latest = ecoModeStateBucket.entries[0];
    const restored = deserializePersistedState({
        version: 2,
        data: [],
        currentTraits: {
            [TRAIT_SNAPSHOT_EXTENSION_KEY]: { ecoModeState: ecoModeStateBucket },
            home_occupancy: true,
            legacyLabel: 'home',
            legacyCount: 7
        }
    });
    assert.ok(restored);
    assert.equal(restored.currentTraits.home_occupancy, true);
    assert.equal('home_occupancy' in restored.traitSnapshots, false);
    assert.equal(restored.currentTraits.legacyLabel, 'home');
    assert.equal('legacyLabel' in restored.traitSnapshots, false);
    assert.equal(restored.currentTraits.legacyCount, 7);
    assert.equal('legacyCount' in restored.traitSnapshots, false);
    assert.deepEqual(restored.traitSnapshots.ecoModeState, ecoModeStateBucket);
});

// ---------------------------------------------------------------------------
// Payload-provenance equivalence (Gate-2: snapshot_dedupe_ignores_payload_timestamp)
// Two rows sharing sourcePath + entity_resource_id + log_time whose PAYLOADS
// carry different identifier values must never collapse: the payload
// provenance digest is part of the ONE canonical equivalence record.
// ---------------------------------------------------------------------------

test('collectTraitSnapshots keeps rows whose payloads carry different identifier values', () => {
    const sharedTime = '2026-03-01T00:00:00Z';
    const rowA = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        payload: { device_resource_id: 'DEVICE_A', ecoModeState: 'ECO' }
    });
    const rowB = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        payload: { device_resource_id: 'DEVICE_B', ecoModeState: 'ECO' }
    });

    const snapshots = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: rowA + '\n' + rowB }
    ]);

    const bucket = snapshots.ecoModeState;
    assert.equal(bucket.entries.length, 2,
        'rows differing only by a payload identifier are both retained');
    const payloadIds = bucket.entries
        .map(entry => entry.payload && entry.payload.device_resource_id)
        .sort();
    assert.deepEqual(payloadIds, ['DEVICE_A', 'DEVICE_B'],
        'both payload device ids survive');
});

test('mergeTraitSnapshots merge mode keeps rows whose payloads carry different identifier values', () => {
    const sharedTime = '2026-03-01T00:00:00Z';
    const rowA = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        payload: { device_resource_id: 'DEVICE_A', ecoModeState: 'ECO' }
    });
    const rowB = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        payload: { device_resource_id: 'DEVICE_B', ecoModeState: 'ECO' }
    });

    const first = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: rowA }
    ]);
    const second = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: rowB }
    ]);
    const merged = mergeTraitSnapshots(first, second, { mode: 'merge' });

    assert.equal(merged.ecoModeState.entries.length, 2,
        'merged buckets retain both payload provenances');
    const payloadIds = merged.ecoModeState.entries
        .map(entry => entry.payload && entry.payload.device_resource_id)
        .sort();
    assert.deepEqual(payloadIds, ['DEVICE_A', 'DEVICE_B']);
    // Inputs are not mutated.
    assert.equal(first.ecoModeState.entries.length, 1);
    assert.equal(second.ecoModeState.entries.length, 1);
});

test('collectTraitSnapshots keeps rows whose identifier is nested deeper in the payload', () => {
    const sharedTime = '2026-03-01T00:00:00Z';
    const rowA = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        payload: { nested: { resource_id: 'RES_A' }, ecoModeState: 'ECO' }
    });
    const rowB = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        payload: { nested: { resource_id: 'RES_B' }, ecoModeState: 'ECO' }
    });

    const snapshots = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: rowA + '\n' + rowB }
    ]);

    const bucket = snapshots.ecoModeState;
    assert.equal(bucket.entries.length, 2,
        'deeply nested payload identifiers keep both rows distinct');
    const nestedIds = bucket.entries
        .map(entry => entry.payload && entry.payload.nested && entry.payload.nested.resource_id)
        .sort();
    assert.deepEqual(nestedIds, ['RES_A', 'RES_B']);
});

test('payload-provenance dedupe stays idempotent and keeps same-provenance payloads as separate entries', () => {
    const sharedTime = '2026-03-01T00:00:00Z';
    const base = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        payload: { device_resource_id: 'DEVICE_A', ecoModeState: 'MINIMAL' }
    });
    const updated = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        payload: { device_resource_id: 'DEVICE_A', ecoModeState: 'ECO' }
    });

    // Identical re-upload: one entry (idempotent).
    const first = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: base }
    ]);
    const reupload = collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: base }
    ]);
    assert.equal(mergeTraitSnapshots(first, reupload, { mode: 'merge' })
        .ecoModeState.entries.length, 1, 'identical re-upload stays idempotent');

    // Same payload provenance, different payload VALUES: both entries are
    // retained and latest is the later entry's payload.
    const replaced = mergeTraitSnapshots(first, collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: updated }
    ]), { mode: 'merge' });
    assert.equal(replaced.ecoModeState.entries.length, 2,
        'same-provenance different payload keeps both entries');
    assert.deepEqual(replaced.ecoModeState.latest.payload,
        { device_resource_id: 'DEVICE_A', ecoModeState: 'ECO' },
        'the newer payload wins as latest');

    // Replace mode still honors its semantics.
    const replaceMode = mergeTraitSnapshots(first, collectTraitSnapshots([
        { name: 'nest.trait.hvac.EcoModeStateTrait.jsonl', text: updated }
    ]), { mode: 'replace' });
    assert.equal(replaceMode.ecoModeState.entries.length, 1);
    assert.deepEqual(replaceMode.ecoModeState.latest.payload,
        { device_resource_id: 'DEVICE_A', ecoModeState: 'ECO' });
});

test('legacy trait file keeps same-device different-mode rows without timestamps as separate entries', () => {
    // Gate-2 regression (snapshot_dedupe_ignores_payload_timestamp): a legacy
    // trait file with two rows for the SAME device, DIFFERENT ecoModeState
    // values and NO log_time / payload timestamps. Dedupe must only collapse
    // identical canonical equivalence records, so both rows are retained and
    // latest is the later entry's payload.
    const rowA = JSON.stringify({
        entity_resource_id: 'ENTITY_A',
        device_resource_id: 'DEVICE_A',
        payload: { ecoModeState: 'MINIMAL' }
    });
    const rowB = JSON.stringify({
        entity_resource_id: 'ENTITY_A',
        device_resource_id: 'DEVICE_A',
        payload: { ecoModeState: 'ECO' }
    });

    const snapshots = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowA + '\n' + rowB }
    ]);

    const bucket = snapshots.ecoModeState;
    assert.equal(bucket.entries.length, 2,
        'same-device different-mode rows without timestamps are both retained');
    assert.deepEqual(bucket.latest.payload, { ecoModeState: 'ECO' },
        'latest is the later entry payload');

    // Merge mode applies the identical rule without mutating inputs.
    const first = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowA }
    ]);
    const second = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowB }
    ]);
    const merged = mergeTraitSnapshots(first, second, { mode: 'merge' });
    assert.equal(merged.ecoModeState.entries.length, 2,
        'merge mode keeps both untimestamped same-device rows');
    assert.deepEqual(merged.ecoModeState.latest.payload, { ecoModeState: 'ECO' });
    assert.equal(first.ecoModeState.entries.length, 1);
    assert.equal(second.ecoModeState.entries.length, 1);

    // Exact re-upload stays idempotent (both rows, no duplicates).
    const again = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowA + '\n' + rowB }
    ]);
    const mergedAgain = mergeTraitSnapshots(merged, again, { mode: 'merge' });
    assert.equal(mergedAgain.ecoModeState.entries.length, 2,
        'exact re-upload does not duplicate untimestamped rows');
});

// ---------------------------------------------------------------------------
// Shared flat-trait availability authority (resolveCurrentTraitsFromSnapshots /
// seedTraitSnapshotsWithFlatTraits) — partial-extension restore parity.
// ---------------------------------------------------------------------------

const {
    resolveCurrentTraitsFromSnapshots,
    seedTraitSnapshotsWithFlatTraits
} = require('../presenceUtils');

function authorityBucket(traitKey, available, stale, payload) {
    return {
        traitKey: traitKey,
        group: null,
        entries: [{
            traitKey: traitKey,
            sourcePath: '',
            available: available,
            stale: stale,
            logTime: '2026-01-01T00:00:00Z',
            entityResourceId: null,
            payload: payload,
            actor: null,
            actorRawMethod: null,
            actorMethodLabel: 'Unknown',
            envelope: null
        }],
        latest: {
            traitKey: traitKey,
            sourcePath: '',
            available: available,
            stale: stale,
            logTime: '2026-01-01T00:00:00Z',
            entityResourceId: null,
            payload: payload,
            actor: null,
            actorRawMethod: null,
            actorMethodLabel: 'Unknown',
            envelope: null
        },
        available: available,
        stale: stale,
        sourcePaths: [],
        entityResourceIds: [],
        actorRawMethod: null,
        actorMethodLabel: 'Unknown',
        actorTimeOfAction: null,
        logTime: '2026-01-01T00:00:00Z'
    };
}

test('resolveCurrentTraitsFromSnapshots keeps unbucketed keys and available values, strips unavailable/stale', () => {
    const flatTraits = {
        home_occupancy: true,
        structureMode: { structureMode: 'HOME' },
        ecoModeState: { ecoModeState: 'ECO' },
        targetTemperatureSettings: { targetTemperature: 20 },
        setPointScheduleSettings: { schedule: [] }
    };
    const snapshots = {
        structureMode: authorityBucket('structureMode', true, false, { structureMode: 'AWAY' }),
        ecoModeState: authorityBucket('ecoModeState', false, true, { ecoModeState: 'MINIMAL' }),
        targetTemperatureSettings: authorityBucket('targetTemperatureSettings', true, true, { targetTemperature: 19 })
    };

    const resolved = resolveCurrentTraitsFromSnapshots(flatTraits, snapshots);

    // No bucket at all -> kept verbatim (including legacy scalars).
    assert.equal(resolved.home_occupancy, true);
    // Available, fresh bucket -> flat value preserved (not replaced by latest).
    assert.deepEqual(resolved.structureMode, { structureMode: 'HOME' });
    // available:false / stale:true buckets strip their flat key.
    assert.equal('ecoModeState' in resolved, false);
    assert.equal('targetTemperatureSettings' in resolved, false);
    // Extension keys are stripped.
    const withExtension = resolveCurrentTraitsFromSnapshots(
        { traitSnapshots: {}, userMessages: [], ecoModeState: { ecoModeState: 'ECO' } }, {});
    assert.deepEqual(Object.keys(withExtension), ['ecoModeState']);
    // Never throws / never mutates on garbage input.
    assert.deepEqual(resolveCurrentTraitsFromSnapshots(null, null), {});
    assert.deepEqual(resolveCurrentTraitsFromSnapshots(flatTraits, null).home_occupancy, true);
    assert.deepEqual(flatTraits.structureMode, { structureMode: 'HOME' });
});

test('seedTraitSnapshotsWithFlatTraits seeds only valid legacy flat object traits with no bucket entries', () => {
    const flatTraits = {
        ecoModeState: { ecoModeState: 'ECO' },
        structureMode: { structureMode: 'HOME' },
        home_occupancy: true,
        emptyTrait: {},
        staleTrait: { ecoModeState: null }
    };

    // No buckets at all: available flat object traits get seeded buckets.
    const seeded = seedTraitSnapshotsWithFlatTraits(flatTraits, {});
    assert.ok(seeded.ecoModeState, 'ecoModeState is seeded when no bucket exists');
    assert.equal(seeded.ecoModeState.available, true);
    assert.equal(seeded.ecoModeState.stale, false);
    assert.deepEqual(seeded.ecoModeState.latest.payload, { ecoModeState: 'ECO' });
    assert.ok(seeded.structureMode);
    // Non-object legacy scalars and empty payloads are never seeded.
    assert.equal('home_occupancy' in seeded, false);
    assert.equal('emptyTrait' in seeded, false);
    assert.equal('staleTrait' in seeded, false);

    // Existing non-empty bucket is left untouched.
    const existing = authorityBucket('ecoModeState', false, true, { ecoModeState: 'MINIMAL' });
    const withExisting = seedTraitSnapshotsWithFlatTraits(flatTraits, { ecoModeState: existing });
    assert.equal(withExisting.ecoModeState, existing,
        'a non-empty existing bucket is preserved verbatim');

    // Zero-entry bucket counts as absent and gets seeded.
    const emptyBucket = authorityBucket('ecoModeState', false, true, null);
    emptyBucket.entries = [];
    emptyBucket.latest = null;
    const filled = seedTraitSnapshotsWithFlatTraits(flatTraits, { ecoModeState: emptyBucket });
    assert.equal(filled.ecoModeState.available, true);
    assert.deepEqual(filled.ecoModeState.latest.payload, { ecoModeState: 'ECO' });

    // Inputs are not mutated.
    assert.deepEqual(Object.keys(flatTraits),
        ['ecoModeState', 'structureMode', 'home_occupancy', 'emptyTrait', 'staleTrait']);
    assert.deepEqual(Object.keys({ ecoModeState: existing }), ['ecoModeState']);
    assert.deepEqual(resolveCurrentTraitsFromSnapshots(flatTraits, {}), flatTraits);
});

test('seeded legacy flat trait survives a merge with an empty diagnostic snapshot', () => {
    const legacyFlat = { ecoModeState: { ecoModeState: 'ECO' } };
    const seeded = seedTraitSnapshotsWithFlatTraits(legacyFlat, {});

    // A collected diagnostic/empty ecoModeState snapshot (no usable payload).
    const diagnostic = collectTraitSnapshots([
        {
            name: 'nest.trait.hvac.EcoModeStateTrait.jsonl',
            text: JSON.stringify({ log_time: '2026-02-01T00:00:00Z', payload: {} })
        }
    ]);

    const merged = mergeTraitSnapshots(seeded, diagnostic, { mode: 'merge' });
    assert.equal(merged.ecoModeState.available, true,
        'the seeded legacy payload keeps the merged bucket available');
    assert.equal(merged.ecoModeState.stale, false);
    assert.deepEqual(merged.ecoModeState.latest.payload, { ecoModeState: 'ECO' },
        'the legacy flat payload remains the visible latest payload');

    const resolved = resolveCurrentTraitsFromSnapshots(legacyFlat, merged);
    assert.deepEqual(resolved.ecoModeState, { ecoModeState: 'ECO' },
        'ecoModeState stays visible through the shared authority after the merge');
});

test('deserializePersistedState partial extension keeps legacy flat traits without synthesizing buckets', () => {
    const structureBucket = authorityBucket('structureMode', true, false, { structureMode: 'HOME' });
    const legacy = {
        version: 2,
        data: [{ interval_start: '2026-01-01T00:00:00Z', indoor_temp: 21 }],
        currentTraits: {
            [TRAIT_SNAPSHOT_EXTENSION_KEY]: { structureMode: structureBucket },
            structureMode: { structureMode: 'HOME' },
            ecoModeState: { ecoModeState: 'ECO' },
            emptyEco: {}
        }
    };
    const restored = deserializePersistedState(legacy);
    assert.ok(restored);
    // The valid legacy flat trait survives even though the extension omits it.
    assert.deepEqual(restored.currentTraits.ecoModeState, { ecoModeState: 'ECO' });
    // No synthetic eco bucket is added to the restored snapshot map.
    assert.equal('ecoModeState' in restored.traitSnapshots, false);
    // The empty flat payload is still stripped.
    assert.equal('emptyEco' in restored.currentTraits, false);
    // Extension keys stay stripped and the persisted extension bucket survives.
    assert.equal(TRAIT_SNAPSHOT_EXTENSION_KEY in restored.currentTraits, false);
    assert.deepEqual(restored.traitSnapshots.structureMode, structureBucket);
});

test('collectTraitSnapshots keeps rows that differ only by a wrapped payload identifier', () => {
    const rowA = JSON.stringify({
        log_time: '2026-04-05T12:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { deviceId: { value: 'sensor-a' }, ecoModeState: 'ECO' }
    });
    const rowB = JSON.stringify({
        log_time: '2026-04-05T12:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { deviceId: { value: 'sensor-b' }, ecoModeState: 'ECO' }
    });

    // Same sourcePath + entity_resource_id + log_time; only the wrapped
    // payload identifier differs. Both rows must be retained.
    const snapshots = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowA + '\n' + rowB }
    ]);

    const bucket = snapshots.ecoModeState;
    assert.ok(bucket, 'ecoModeState bucket exists');
    assert.equal(bucket.entries.length, 2,
        'both wrapped-identifier rows survive as separate entries');
    const wrappedIds = bucket.entries
        .map(entry => entry.payload && entry.payload.deviceId && entry.payload.deviceId.value)
        .sort();
    assert.deepEqual(wrappedIds, ['sensor-a', 'sensor-b'],
        'both wrapped device id values are present on the retained entries');

    // Separate collectTraitSnapshots calls merged in merge mode keep both.
    const a = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowA }
    ]);
    const b = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowB }
    ]);
    assert.equal(a.ecoModeState.entries.length, 1);
    assert.equal(b.ecoModeState.entries.length, 1);
    const merged = mergeTraitSnapshots(a, b, { mode: 'merge' });
    assert.equal(merged.ecoModeState.entries.length, 2,
        'merge mode keeps both wrapped-identifier rows from separate collections');

    // Identical re-upload stays idempotent.
    const again = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowA + '\n' + rowB }
    ]);
    const mergedAgain = mergeTraitSnapshots(merged, again, { mode: 'merge' });
    assert.equal(mergedAgain.ecoModeState.entries.length, 2,
        'identical re-upload does not duplicate wrapped-identifier rows');

    // Same provenance (identical wrapped identifier) with different payload
    // values keeps both entries; latest is the later entry's payload.
    const rowC = JSON.stringify({
        log_time: '2026-04-05T12:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { deviceId: { value: 'sensor-a' }, ecoModeState: 'ECO' }
    });
    const rowD = JSON.stringify({
        log_time: '2026-04-05T12:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { deviceId: { value: 'sensor-a' }, ecoModeState: 'MINIMAL' }
    });
    const replaced = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowC },
        { name: 'ecomodestatetrait.jsonl', text: rowD }
    ]);
    assert.equal(replaced.ecoModeState.entries.length, 2,
        'same wrapped identifier with different payload values keeps both entries');
    assert.deepEqual(replaced.ecoModeState.latest.payload,
        { deviceId: { value: 'sensor-a' }, ecoModeState: 'MINIMAL' },
        'the newer payload wins as latest');
});

test('collectTraitSnapshots keeps rows that differ only by an array-wrapped payload identifier', () => {
    const rowA = JSON.stringify({
        log_time: '2026-04-05T12:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { resource_id: [{ value: 'R_A' }], ecoModeState: 'ECO' }
    });
    const rowB = JSON.stringify({
        log_time: '2026-04-05T12:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { resource_id: [{ value: 'R_B' }], ecoModeState: 'ECO' }
    });

    const snapshots = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowA + '\n' + rowB }
    ]);

    const bucket = snapshots.ecoModeState;
    assert.ok(bucket, 'ecoModeState bucket exists');
    assert.equal(bucket.entries.length, 2,
        'both array-wrapped-identifier rows survive as separate entries');
    const wrappedIds = bucket.entries
        .map(entry => entry.payload && entry.payload.resource_id &&
            entry.payload.resource_id[0] && entry.payload.resource_id[0].value)
        .sort();
    assert.deepEqual(wrappedIds, ['R_A', 'R_B'],
        'both array-wrapped identifier values are present on the retained entries');
});

// ---------------------------------------------------------------------------
// Plural/collection identifier provenance (deviceIds / device_ids)
// ---------------------------------------------------------------------------

test('collectTraitSnapshots keeps rows that differ only by plural identifier keys', () => {
    // (a) plural-camel keys: deviceIds: [{ value: ... }]
    const rowA = JSON.stringify({
        log_time: '2026-04-05T12:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { deviceIds: [{ value: 'sensor-a' }], ecoModeState: 'ECO' }
    });
    const rowB = JSON.stringify({
        log_time: '2026-04-05T12:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { deviceIds: [{ value: 'sensor-b' }], ecoModeState: 'ECO' }
    });

    const snapshots = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowA + '\n' + rowB }
    ]);

    const bucket = snapshots.ecoModeState;
    assert.ok(bucket, 'ecoModeState bucket exists');
    assert.equal(bucket.entries.length, 2,
        'plural-camel identifier rows survive as separate entries');
    const camelIds = bucket.entries
        .map(entry => entry.payload && entry.payload.deviceIds &&
            entry.payload.deviceIds[0] && entry.payload.deviceIds[0].value)
        .sort();
    assert.deepEqual(camelIds, ['sensor-a', 'sensor-b'],
        'both plural-camel identifier values are recoverable from the retained entries');

    // (b) plural-snake array keys: device_ids: ['...']
    const rowSnakeA = JSON.stringify({
        log_time: '2026-04-05T12:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { device_ids: ['DEV_A'], ecoModeState: 'ECO' }
    });
    const rowSnakeB = JSON.stringify({
        log_time: '2026-04-05T12:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { device_ids: ['DEV_B'], ecoModeState: 'ECO' }
    });

    const snakeSnapshots = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowSnakeA + '\n' + rowSnakeB }
    ]);

    const snakeBucket = snakeSnapshots.ecoModeState;
    assert.ok(snakeBucket, 'ecoModeState bucket exists for plural-snake rows');
    assert.equal(snakeBucket.entries.length, 2,
        'plural-snake identifier rows survive as separate entries');
    const snakeIds = snakeBucket.entries
        .map(entry => entry.payload && entry.payload.device_ids && entry.payload.device_ids[0])
        .sort();
    assert.deepEqual(snakeIds, ['DEV_A', 'DEV_B'],
        'both plural-snake identifier values are recoverable from the retained entries');

    // (c) Separate collectTraitSnapshots calls merged with mergeTraitSnapshots
    // keep both rows; an exact re-upload stays idempotent; and two rows with
    // the SAME plural identifier values but a different non-identifier payload
    // field still collapse to one slot carrying the newer payload.
    const a = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowA }
    ]);
    const b = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowB }
    ]);
    assert.equal(a.ecoModeState.entries.length, 1);
    assert.equal(b.ecoModeState.entries.length, 1);
    const merged = mergeTraitSnapshots(a, b, { mode: 'merge' });
    assert.equal(merged.ecoModeState.entries.length, 2,
        'merge mode keeps both plural-identifier rows from separate collections');

    // Exact re-upload of both rows stays idempotent.
    const again = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowA + '\n' + rowB }
    ]);
    const mergedAgain = mergeTraitSnapshots(merged, again, { mode: 'merge' });
    assert.equal(mergedAgain.ecoModeState.entries.length, 2,
        'exact re-upload does not duplicate plural-identifier rows');

    // Same plural identifier values, different non-identifier payload field:
    // both entries are retained and latest is the later entry's payload.
    const rowSameC = JSON.stringify({
        log_time: '2026-04-05T12:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { deviceIds: [{ value: 'sensor-a' }], ecoModeState: 'ECO' }
    });
    const rowSameD = JSON.stringify({
        log_time: '2026-04-05T12:00:00Z',
        entity_resource_id: 'entity-alpha',
        payload: { deviceIds: [{ value: 'sensor-a' }], ecoModeState: 'MINIMAL' }
    });
    const replaced = collectTraitSnapshots([
        { name: 'ecomodestatetrait.jsonl', text: rowSameC },
        { name: 'ecomodestatetrait.jsonl', text: rowSameD }
    ]);
    assert.equal(replaced.ecoModeState.entries.length, 2,
        'same plural identifier with different payload values keeps both entries');
    assert.deepEqual(replaced.ecoModeState.latest.payload,
        { deviceIds: [{ value: 'sensor-a' }], ecoModeState: 'MINIMAL' },
        'the newer payload wins as latest');
});
