const test = require('node:test');
const assert = require('node:assert/strict');

const {
    parsePresenceEvents,
    parseTraitSnapshot,
    mergePresenceEvents,
    deriveSetpointEvents,
    serializePersistedState,
    deserializePersistedState,
    decodeJsonLine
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

test('decodeJsonLine does not throw on backslash-escaped outer-quoted lines', () => {
    // Raw file line with backslash-escaped inner quotes: after stripping the
    // outer quotes the remainder is not valid JSON, so the parser must
    // gracefully return null instead of throwing.
    const rawLine = '"{\\"a\\":1}"';
    assert.equal(decodeJsonLine(rawLine), null);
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
