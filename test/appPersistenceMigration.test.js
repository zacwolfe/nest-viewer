/**
 * Regression tests for persisted-state migration and dedupe:
 *  1) Legacy v2 payloads ({version:2, data:[...]} without presenceEvents /
 *     currentTraits) restore into a working session with empty presence state.
 *  2) Legacy v1 payloads ({version:1, text:'<jsonl>'}) migrate through
 *     parseJSONL semantics (skipping lines missing interval_start/indoor_temp).
 *  3) Corrupt stored payloads clear storage without throwing and leave
 *     isProcessing false.
 *  4) Repeated restore of the same payload does not duplicate HVAC records or
 *     presence events.
 *  5) Restoring an equivalent v2 payload after a full Takeout upload dedupes
 *     HVAC records on interval_start and presence events on
 *     (timestampMs, structureMode, changeReason).
 *  6) Presence consolidation from legacy state: derived setpointEvents from
 *     auto_away_time/manual_away_time stay available while presenceEvents
 *     remain [] for exact structuremode timestamps.
 *
 * Uses node:test + node:assert/strict and drives the real committed app.js +
 * presenceUtils.js through the shared VM harness (test/helpers/appHarness.js).
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createAppContext, makeFile, makeFileList } = require('./helpers/appHarness');

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/** Create an app context with a Chart.js stub so post-parse chart pipelines
 *  (setTimeout chains) can run headless without ReferenceErrors. */
function createContext() {
    const ctx = createAppContext();
    ctx.context.Chart = class ChartStub {
        constructor() { this.data = { datasets: [] }; this.options = {}; }
        destroy() {}
        update() {}
        resize() {}
    };
    return ctx;
}

/** Round-trip a vm-created value through JSON so deep comparisons use host
 *  prototypes (vm objects have different prototypes than host objects). */
function host(value) {
    return JSON.parse(JSON.stringify(value));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `predicate()` is true or the timeout elapses. */
async function waitFor(predicate, timeoutMs = 4000, intervalMs = 10) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return true;
        await sleep(intervalMs);
    }
    return predicate();
}

/** Let the app's setTimeout-driven chart pipeline finish. */
function settle(ms = 500) {
    return sleep(ms);
}

/** One well-formed HvacRuntime.jsonl line (wall-clock `interval_start`, no
 *  offset, so parsing is deterministic across host timezones). */
function hvacLine(intervalStart, overrides = {}) {
    return JSON.stringify({
        interval_start: intervalStart,
        interval_end: intervalStart,
        indoor_temp: 21.5,
        outdoor_temp: 8.2,
        indoor_humidity: 42,
        heating_target: 20,
        cooling_target: 25,
        heating_time: 300,
        cooling_time: 0,
        auto_away_time: 900,
        manual_away_time: 0,
        ...overrides
    });
}

/** Deliberately malformed HVAC line: missing indoor_temp. */
function malformedHvacLine(intervalStart) {
    return JSON.stringify({
        interval_start: intervalStart,
        heating_target: 20,
        cooling_target: 25
    });
}

/** Presence line in homeaway_history/structuremode.jsonl style. */
function presenceLine(time, structureMode, changeReason = 'user') {
    return JSON.stringify({ time, structure_mode: structureMode, change_reason: changeReason });
}

/** A persisted-state HVAC record with an ISO `timestamp` (serialized v2 form). */
function persistedRecord(intervalStart, overrides = {}) {
    return Object.assign({
        interval_start: intervalStart,
        timestamp: intervalStart,
        heating_target: 20,
        cooling_target: 25,
        indoor_temp: 21.5,
        outdoor_temp: 8.2,
        indoor_humidity: 42,
        heating_time: 300,
        cooling_time: 0,
        auto_away_time: 900,
        manual_away_time: 0,
    }, overrides);
}

/** Build a legacy v2 payload envelope (no presenceEvents/currentTraits). */
function legacyV2Payload(records, overrides = {}) {
    return JSON.stringify(Object.assign({
        version: 2,
        savedAt: '2025-01-01T00:00:00.000Z',
        recordCount: records.length,
        encoding: 'json',
        data: records
    }, overrides));
}

function consoleErrors(ctx) {
    return ctx.logs.filter(entry => entry.level === 'error');
}

/* ------------------------------------------------------------------ */
/* 1) Legacy v2 migration                                             */
/* ------------------------------------------------------------------ */

test('legacy v2 payload without presenceEvents/currentTraits restores cleanly', async () => {
    const ctx = createContext();
    const records = [
        persistedRecord('2025-01-01T00:00:00Z'),
        persistedRecord('2025-01-01T00:15:00Z', { heating_target: 21 }),
        persistedRecord('2025-01-01T00:30:00Z', { heating_target: 21 }),
    ];
    // Legacy envelope: no presenceEvents, no currentTraits keys at all.
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', legacyV2Payload(records));

    const viewer = ctx.createViewer();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');

    // The constructor kicks off restorePersistedData() without awaiting it.
    const restored = await waitFor(() => viewer.data.length === records.length);
    assert.ok(restored, `legacy v2 restore should populate data (got ${viewer.data.length})`);

    assert.equal(viewer.data.length, records.length);
    for (const record of viewer.data) {
        assert.ok(record.timestamp instanceof Date, 'timestamp should be revived as a Date');
        assert.ok(!Number.isNaN(record.timestamp.getTime()), 'restored Date should be valid');
    }

    assert.deepEqual(host(viewer.presenceEvents), [], 'presenceEvents should default to []');
    assert.deepEqual(host(viewer.currentTraits), {}, 'currentTraits should default to {}');

    // Derived setpoint events remain available from the restored records.
    assert.ok(Array.isArray(viewer.setpointEvents), 'setpointEvents should be an array');
    assert.ok(viewer.setpointEvents.length > 0,
        'setpoint events should be derivable from restored HVAC records');

    assert.equal(consoleErrors(ctx).length, 0, 'legacy v2 restore should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 2) v1 migration                                                    */
/* ------------------------------------------------------------------ */

test('v1 payload ({version:1, text}) migrates JSONL text into HVAC records', async () => {
    const ctx = createContext();
    const text = [
        hvacLine('2025-02-01T08:00:00'),
        malformedHvacLine('2025-02-01T08:15:00'), // missing indoor_temp -> skipped
        hvacLine('2025-02-01T09:00:00'),
        hvacLine('2025-02-01T09:15:00', { indoor_temp: undefined, heating_target: 19 }), // skipped
        'not json at all', // unparseable -> skipped
    ].join('\n');
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', JSON.stringify({
        version: 1,
        text
    }));

    const viewer = ctx.createViewer();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');

    const restored = await waitFor(() => viewer.data.length === 2);
    assert.ok(restored, `v1 migration should yield 2 valid records (got ${viewer.data.length})`);

    assert.equal(viewer.data.length, 2);
    assert.equal(viewer.data[0].interval_start, '2025-02-01T08:00:00');
    assert.equal(viewer.data[1].interval_start, '2025-02-01T09:00:00');
    for (const record of viewer.data) {
        assert.ok(record.timestamp instanceof Date, 'timestamp should be a Date');
        assert.ok(!Number.isNaN(record.timestamp.getTime()), 'timestamp should be valid');
    }

    assert.deepEqual(host(viewer.presenceEvents), [], 'presenceEvents should be []');
    assert.deepEqual(host(viewer.currentTraits), {}, 'currentTraits should be {}');
    assert.ok(Array.isArray(viewer.setpointEvents), 'setpointEvents should be derivable');

    assert.equal(consoleErrors(ctx).length, 0, 'v1 migration should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 3) Corrupt payload safety                                          */
/* ------------------------------------------------------------------ */

test('corrupt stored payload is cleared without throwing and leaves isProcessing false', async () => {
    const ctx = createContext();
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', '{not json');

    const viewer = ctx.createViewer();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');

    // Give the constructor-triggered restore a chance to run and fail cleanly.
    await settle(50);

    assert.equal(viewer.data.length, 0, 'corrupt payload should not populate data');
    assert.equal(viewer.isProcessing, false, 'isProcessing should stay false');
    assert.equal(ctx.localStorage.getItem(viewer.storageKey), null,
        'corrupt payload should be cleared from storage');
    assert.equal(consoleErrors(ctx).length, 0, 'corrupt payload should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 4) Dedupe on repeated restore                                      */
/* ------------------------------------------------------------------ */

test('restoring the same v2 payload twice does not duplicate records or presence events', async () => {
    const ctx = createContext();
    const records = [
        persistedRecord('2025-03-01T00:00:00Z'),
        persistedRecord('2025-03-01T00:15:00Z', { heating_target: 21 }),
        persistedRecord('2025-03-01T00:30:00Z'),
    ];
    const presenceEvents = [
        { timestampMs: Date.parse('2025-03-01T00:00:00Z'), timestamp: '2025-03-01T00:00:00', structureMode: 'home', changeReason: 'user' },
        { timestampMs: Date.parse('2025-03-01T01:00:00Z'), timestamp: '2025-03-01T01:00:00', structureMode: 'away', changeReason: 'auto' },
    ];
    const payload = JSON.stringify({
        version: 2,
        savedAt: '2025-03-01T02:00:00.000Z',
        recordCount: records.length,
        encoding: 'json',
        data: records,
        presenceEvents,
        currentTraits: { home_occupancy: true }
    });
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', payload);

    const viewer = ctx.createViewer();

    // First restore (constructor-triggered).
    const firstRestored = await waitFor(() => viewer.data.length === records.length);
    assert.ok(firstRestored, 'first restore should populate data');
    assert.equal(viewer.data.length, records.length);
    assert.equal(viewer.presenceEvents.length, presenceEvents.length);

    // In production the chart pipeline clears isProcessing once the restore
    // finishes; simulate that so the second restore actually re-runs the merge.
    viewer.isProcessing = false;

    // Second restore of the identical payload on the same instance.
    await viewer.restorePersistedData();

    const uniqueIntervalStarts = new Set(records.map(r => r.interval_start)).size;
    assert.equal(viewer.data.length, uniqueIntervalStarts,
        'repeated restore must not duplicate HVAC records');

    const uniquePresenceKeys = new Set(
        presenceEvents.map(e => `${e.timestampMs}|${e.structureMode}|${e.changeReason}`)
    ).size;
    assert.equal(viewer.presenceEvents.length, uniquePresenceKeys,
        'repeated restore must not duplicate presence events');

    assert.deepEqual(host(viewer.currentTraits), { home_occupancy: true });
    assert.equal(consoleErrors(ctx).length, 0, 'repeated restore should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 5) Dedupe across upload-then-restore                              */
/* ------------------------------------------------------------------ */

test('restoring an equivalent v2 payload after a Takeout upload dedupes both datasets', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Full Takeout upload: HVAC runtime + structuremode presence + traits.
    const files = makeFileList([
        makeFile('HvacRuntime.jsonl', [
            hvacLine('2026-03-01T08:00:00', { indoor_temp: 21.5 }),
            hvacLine('2026-03-01T09:00:00', { indoor_temp: 21.8 }),
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/HvacRuntime.jsonl' }),
        makeFile('structuremode.jsonl', [
            presenceLine('2026-03-01T10:00:00', 'home'),
            presenceLine('2026-03-01T14:00:00', 'away'),
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/homeaway_history/structuremode.jsonl' }),
        makeFile('TargetTemperatureSettingsTrait.jsonl', JSON.stringify({
            payload: { heat: [{ time_zone: 'America/Los_Angeles', setpoint_celsius: 20 }] }
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/TargetTemperatureSettingsTrait.jsonl' }),
    ]);

    await viewer.handleUploadFiles(files, 'folder');
    await settle();

    assert.equal(viewer.data.length, 2, 'upload should yield 2 HVAC records');
    assert.equal(viewer.presenceEvents.length, 2, 'upload should yield 2 presence events');

    // Build an equivalent v2 payload from the SAME records/events via the
    // committed serializer, then store it and restore on this instance.
    const payload = await viewer.buildPersistPayload();
    ctx.localStorage.setItem(viewer.storageKey, payload);

    // Simulate the chart pipeline finishing so the restore can run.
    viewer.isProcessing = false;
    await viewer.restorePersistedData();

    const uniqueIntervalStarts = new Set(
        viewer.data.map(r => new Date(r.interval_start || r.timestamp).toISOString())
    ).size;
    assert.equal(viewer.data.length, uniqueIntervalStarts,
        'HVAC records must dedupe by interval_start across upload + restore');
    assert.equal(viewer.data.length, 2, 'record count should stay at the unique total');

    const uniquePresenceKeys = new Set(
        viewer.presenceEvents.map(e => `${e.timestampMs}|${e.structureMode}|${e.changeReason}`)
    ).size;
    assert.equal(viewer.presenceEvents.length, uniquePresenceKeys,
        'presence events must dedupe by (timestampMs, structureMode, changeReason)');
    assert.equal(viewer.presenceEvents.length, 2, 'presence count should stay at the unique total');

    assert.equal(consoleErrors(ctx).length, 0, 'upload-then-restore should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 6) Presence consolidation from legacy state                       */
/* ------------------------------------------------------------------ */

test('legacy v2 data-only payload keeps derived setpoint presence state with empty presenceEvents', async () => {
    const ctx = createContext();
    const records = [
        // Away periods expressed purely through auto_away_time/manual_away_time;
        // heating_target changes so deriveSetpointEvents emits events.
        persistedRecord('2025-04-01T08:00:00Z', { auto_away_time: 0, manual_away_time: 0, heating_target: 20 }),
        persistedRecord('2025-04-01T09:00:00Z', { auto_away_time: 1800, manual_away_time: 0, heating_target: 20 }),
        persistedRecord('2025-04-01T10:00:00Z', { auto_away_time: 0, manual_away_time: 3600, heating_target: 21 }),
        persistedRecord('2025-04-01T11:00:00Z', { auto_away_time: 0, manual_away_time: 0, heating_target: 21 }),
    ];
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', legacyV2Payload(records));

    const viewer = ctx.createViewer();
    const restored = await waitFor(() => viewer.data.length === records.length);
    assert.ok(restored, 'legacy v2 restore should populate data');

    // Exact structuremode timestamps are only used when presence events exist.
    assert.deepEqual(host(viewer.presenceEvents), [],
        'presenceEvents must stay [] when the legacy payload carries none');

    // The derived presence state (home/auto-away/manual-away) computed from
    // auto_away_time/manual_away_time is available through the same accessor
    // app.js uses (the setpointEvents getter -> PresenceUtils.deriveSetpointEvents).
    const derived = viewer.setpointEvents;
    assert.ok(Array.isArray(derived), 'setpointEvents should be an array');

    // Cross-check against the committed helper directly.
    const utils = ctx.PresenceUtils;
    assert.ok(utils && typeof utils.deriveSetpointEvents === 'function');
    const direct = utils.deriveSetpointEvents(host(viewer.data));
    assert.deepEqual(host(derived), host(direct),
        'viewer.setpointEvents should match PresenceUtils.deriveSetpointEvents output');

    // The derived events carry presenceAtEvent consolidated from the away
    // counters (home vs auto-away vs manual-away).
    const presenceValues = new Set(derived.map(e => e.presenceAtEvent));
    assert.ok(presenceValues.size > 0, 'derived events should carry presenceAtEvent values');
    assert.ok(presenceValues.has('home') || presenceValues.has('auto-away') || presenceValues.has('manual-away'),
        `expected consolidated presence values, got ${JSON.stringify([...presenceValues])}`);

    assert.equal(consoleErrors(ctx).length, 0, 'legacy presence consolidation should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 7) v2 traitSnapshots extension restore                             */
/* ------------------------------------------------------------------ */

/** A parsed-snapshot entry in the shape parseTraitSnapshotWithMeta emits. */
function snapshotEntry(traitKey, payload, overrides = {}) {
    return Object.assign({
        traitKey,
        sourcePath: '',
        available: true,
        logTime: '2025-06-01T00:00:00Z',
        entityResourceId: null,
        payload,
        actor: null,
        actorRawMethod: null,
        actorMethodLabel: 'Unknown',
        stale: false
    }, overrides);
}

/** A trait bucket in the shape collectTraitSnapshots/mergeTraitSnapshots emit. */
function snapshotBucket(traitKey, entries) {
    const fresh = entries.filter(e => e.available === true && e.stale !== true);
    return {
        traitKey,
        group: null,
        entries,
        latest: entries.length ? entries[entries.length - 1] : null,
        available: fresh.length > 0,
        stale: fresh.length === 0,
        sourcePaths: [],
        entityResourceIds: [],
        actorRawMethod: null,
        actorMethodLabel: 'Unknown',
        actorTimeOfAction: null,
        logTime: entries.length ? (entries[entries.length - 1].logTime || null) : null
    };
}

/** Flat trait payloads shared by the trait-extension migration tests. */
function flatTraitPayloads() {
    return {
        ecoModeState: { ecoMode: 'eco', log_time: '2025-06-01T00:00:00Z' },
        targetTemperatureSettings: { heat: [{ time_zone: 'America/Los_Angeles', setpoint_celsius: 20 }] },
        setPointScheduleSettings: { schedule: [{ day: 'monday', heat: 20 }] },
        structureMode: { structure_mode: 'home', time: '2025-06-01T00:00:00Z' }
    };
}

test('v2 payload with traitSnapshots extension restores snapshots, userMessages, and flat trait keys', async () => {
    const ctx = createContext();
    const records = [persistedRecord('2025-06-01T00:00:00Z')];
    const flat = flatTraitPayloads();
    const traitSnapshots = {
        ecoModeState: snapshotBucket('ecoModeState', [snapshotEntry('ecoModeState', flat.ecoModeState)]),
        structureMode: snapshotBucket('structureMode', [snapshotEntry('structureMode', flat.structureMode)])
    };
    const userMessages = [
        { sourcePath: 'messageCenter.jsonl', timestamp: '2025-06-01T00:00:00Z', key: 'eco', text: 'Eco mode enabled' }
    ];
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', legacyV2Payload(records, {
        currentTraits: Object.assign({}, flat, {
            traitSnapshots,
            userMessages,
            traitSnapshotVersion: ctx.PresenceUtils.TRAIT_SNAPSHOT_PERSIST_VERSION
        })
    }));

    const viewer = ctx.createViewer();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');

    const restored = await waitFor(() => viewer.data.length === records.length);
    assert.ok(restored, 'v2 extension restore should populate data');

    // Normalized snapshot map + message-center metadata restored verbatim.
    assert.deepEqual(host(viewer.traitSnapshots), host(traitSnapshots),
        'traitSnapshots should restore from the versioned extension');
    assert.deepEqual(host(viewer.userMessages), host(userMessages),
        'userMessages should restore from the versioned extension');

    // Flat trait keys stay readable for existing consumers, and the
    // extension keys are stripped from currentTraits.
    const traits = host(viewer.currentTraits);
    assert.deepEqual(traits.ecoModeState, flat.ecoModeState,
        'flat ecoModeState should remain readable');
    assert.deepEqual(traits.targetTemperatureSettings, flat.targetTemperatureSettings,
        'flat targetTemperatureSettings should remain readable');
    assert.deepEqual(traits.setPointScheduleSettings, flat.setPointScheduleSettings,
        'flat setPointScheduleSettings should remain readable');
    assert.deepEqual(traits.structureMode, flat.structureMode,
        'flat structureMode should remain readable');
    assert.ok(!('traitSnapshots' in traits), 'extension key traitSnapshots should be stripped');
    assert.ok(!('userMessages' in traits), 'extension key userMessages should be stripped');
    assert.ok(!('traitSnapshotVersion' in traits), 'extension key traitSnapshotVersion should be stripped');

    assert.equal(consoleErrors(ctx).length, 0, 'v2 extension restore should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 8) Legacy v2 flat-only derivation                                  */
/* ------------------------------------------------------------------ */

test('legacy v2 payload with only flat traits derives one synthetic snapshot entry per trait key', async () => {
    const ctx = createContext();
    const records = [persistedRecord('2025-07-01T00:00:00Z')];
    const flat = flatTraitPayloads();
    // Legacy envelope: flat trait keys only, no extension keys at all.
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', legacyV2Payload(records, {
        currentTraits: flat
    }));

    const viewer = ctx.createViewer();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');

    const restored = await waitFor(() => viewer.data.length === records.length);
    assert.ok(restored, 'legacy flat-only restore should populate data');

    // Flat keys remain readable exactly as persisted.
    const traits = host(viewer.currentTraits);
    for (const key of Object.keys(flat)) {
        assert.deepEqual(traits[key], flat[key], `flat key ${key} should remain readable`);
    }

    // A derived traitSnapshots map exists with a single synthetic entry per
    // trait key (no versioned extension was present).
    const snapshots = host(viewer.traitSnapshots);
    assert.ok(snapshots && typeof snapshots === 'object' && !Array.isArray(snapshots),
        'traitSnapshots should be a derived object map');
    assert.deepEqual(Object.keys(snapshots).sort(), Object.keys(flat).sort(),
        'derived snapshots should cover exactly the flat trait keys');
    for (const key of Object.keys(flat)) {
        const bucket = snapshots[key];
        assert.ok(bucket && typeof bucket === 'object', `bucket for ${key} should exist`);
        assert.equal(bucket.traitKey, key, `bucket for ${key} should carry its traitKey`);
        assert.ok(Array.isArray(bucket.entries), `bucket for ${key} should carry entries`);
        assert.equal(bucket.entries.length, 1,
            `bucket for ${key} should hold exactly one synthetic entry`);
        assert.equal(bucket.entries[0].traitKey, key,
            `synthetic entry for ${key} should carry its traitKey`);
        assert.deepEqual(bucket.entries[0].payload, flat[key],
            `synthetic entry for ${key} should wrap the flat payload`);
    }

    // No message metadata was persisted.
    assert.deepEqual(host(viewer.userMessages), [], 'userMessages should default to []');

    assert.equal(consoleErrors(ctx).length, 0, 'legacy flat-only restore should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 9) v1 migration with empty trait state                            */
/* ------------------------------------------------------------------ */

test('v1 payload {version:1, text} migrates with empty traitSnapshots and currentTraits', async () => {
    const ctx = createContext();
    const text = [
        hvacLine('2025-08-01T08:00:00'),
        hvacLine('2025-08-01T09:00:00', { indoor_temp: 22.1 })
    ].join('\n');
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', JSON.stringify({
        version: 1,
        text
    }));

    const viewer = ctx.createViewer();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');

    const restored = await waitFor(() => viewer.data.length === 2);
    assert.ok(restored, `v1 migration should yield 2 records (got ${viewer.data.length})`);

    assert.equal(viewer.data.length, 2);
    assert.deepEqual(host(viewer.traitSnapshots), {}, 'traitSnapshots should be {} after v1 migration');
    assert.deepEqual(host(viewer.currentTraits), {}, 'currentTraits should be {} after v1 migration');
    assert.deepEqual(host(viewer.userMessages), [], 'userMessages should be [] after v1 migration');
    assert.deepEqual(host(viewer.presenceEvents), [], 'presenceEvents should be [] after v1 migration');

    assert.equal(consoleErrors(ctx).length, 0, 'v1 migration should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 10) Re-save round-trip without duplicate entries                   */
/* ------------------------------------------------------------------ */

test('re-saving after a v2 extension restore round-trips snapshots and messages without duplicates', async () => {
    const ctx = createContext();
    const records = [
        persistedRecord('2025-09-01T00:00:00Z'),
        persistedRecord('2025-09-01T00:15:00Z', { heating_target: 21 })
    ];
    const flat = flatTraitPayloads();
    const traitSnapshots = {
        ecoModeState: snapshotBucket('ecoModeState', [snapshotEntry('ecoModeState', flat.ecoModeState)]),
        targetTemperatureSettings: snapshotBucket('targetTemperatureSettings',
            [snapshotEntry('targetTemperatureSettings', flat.targetTemperatureSettings)]),
        structureMode: snapshotBucket('structureMode', [snapshotEntry('structureMode', flat.structureMode)])
    };
    const userMessages = [
        { sourcePath: 'messageCenter.jsonl', timestamp: '2025-09-01T00:00:00Z', key: 'eco', text: 'Eco mode enabled' },
        { sourcePath: 'messageCenter.jsonl', timestamp: '2025-09-01T01:00:00Z', key: 'schedule', text: 'Schedule updated' }
    ];
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', legacyV2Payload(records, {
        currentTraits: Object.assign({}, flat, {
            traitSnapshots,
            userMessages,
            traitSnapshotVersion: ctx.PresenceUtils.TRAIT_SNAPSHOT_PERSIST_VERSION
        })
    }));

    const viewer = ctx.createViewer();
    const restored = await waitFor(() => viewer.data.length === records.length);
    assert.ok(restored, 'v2 extension restore should populate data');
    assert.deepEqual(host(viewer.traitSnapshots), host(traitSnapshots));
    assert.deepEqual(host(viewer.userMessages), host(userMessages));

    // Let the restore chart pipeline finish, then save again.
    await settle();
    viewer.isProcessing = false;
    await viewer.persistCurrentData();

    const stored = ctx.localStorage.getItem(viewer.storageKey);
    assert.ok(stored, 're-save should write a payload under viewer.storageKey');
    const parsed = JSON.parse(stored);
    assert.equal(parsed.version, 2);

    const savedTraits = parsed.currentTraits;
    assert.ok(savedTraits && typeof savedTraits === 'object');

    // Snapshots round-trip: same keys, same entry counts (no duplication).
    const savedSnapshots = savedTraits.traitSnapshots;
    assert.ok(savedSnapshots && typeof savedSnapshots === 'object' && !Array.isArray(savedSnapshots),
        're-saved payload should carry the traitSnapshots extension');
    assert.deepEqual(Object.keys(savedSnapshots).sort(), Object.keys(traitSnapshots).sort(),
        're-saved snapshot keys should match the restored set');
    for (const key of Object.keys(traitSnapshots)) {
        const before = traitSnapshots[key].entries.length;
        const after = savedSnapshots[key] && Array.isArray(savedSnapshots[key].entries)
            ? savedSnapshots[key].entries.length : -1;
        assert.equal(after, before,
            `re-saved bucket ${key} should keep ${before} entries (got ${after})`);
    }

    // Messages round-trip without duplication.
    assert.ok(Array.isArray(savedTraits.userMessages), 're-saved payload should carry userMessages');
    assert.equal(savedTraits.userMessages.length, userMessages.length,
        're-saved userMessages should not duplicate entries');
    assert.equal(savedTraits.traitSnapshotVersion, ctx.PresenceUtils.TRAIT_SNAPSHOT_PERSIST_VERSION,
        're-saved payload should carry the snapshot persist version');

    // Flat trait keys remain unchanged for existing consumers.
    for (const key of Object.keys(flat)) {
        assert.deepEqual(savedTraits[key], flat[key], `flat key ${key} should round-trip unchanged`);
    }

    assert.equal(consoleErrors(ctx).length, 0, 're-save round-trip should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 11) Empty flat Eco snapshot + available flat sibling                */
/* ------------------------------------------------------------------ */

test('v2 payload with empty flat ecoModeState snapshot strips the flat key while structureMode survives', async () => {
    const ctx = createContext();
    const records = [persistedRecord('2025-06-01T00:00:00Z')];

    // The ecoModeState bucket carries an empty {} payload marked
    // unavailable/stale (the 2022-placeholder shape), while structureMode
    // carries an available flat payload.
    const ecoEntry = snapshotEntry('ecoModeState', {}, { available: false, stale: true });
    const structureEntry = snapshotEntry('structureMode', { structureMode: 'HOME' });
    const traitSnapshots = {
        ecoModeState: snapshotBucket('ecoModeState', [ecoEntry]),
        structureMode: snapshotBucket('structureMode', [structureEntry])
    };
    const flat = {
        ecoModeState: {},
        structureMode: { structureMode: 'HOME' }
    };

    ctx.localStorage.setItem('nestViewer.uploadedData.v1', legacyV2Payload(records, {
        currentTraits: Object.assign({}, flat, {
            traitSnapshots,
            userMessages: [],
            traitSnapshotVersion: ctx.PresenceUtils.TRAIT_SNAPSHOT_PERSIST_VERSION
        })
    }));

    const viewer = ctx.createViewer();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');

    const restored = await waitFor(() => viewer.data.length === records.length);
    assert.ok(restored, 'v2 restore should populate data');

    // The unavailable/stale empty ecoModeState bucket must NOT surface as a
    // live flat trait.
    assert.ok(!('ecoModeState' in viewer.currentTraits),
        'empty/unavailable ecoModeState flat key should be stripped from currentTraits');

    // The available structureMode flat payload survives verbatim.
    assert.deepEqual(host(viewer.currentTraits.structureMode), { structureMode: 'HOME' },
        'available structureMode flat payload should be retained');

    // The diagnostic bucket is preserved on traitSnapshots with its
    // availability/staleness flags intact.
    const ecoBucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(ecoBucket && typeof ecoBucket === 'object',
        'ecoModeState diagnostic bucket should be preserved');
    assert.equal(ecoBucket.available, false,
        'ecoModeState bucket should report available === false');
    assert.equal(ecoBucket.stale, true,
        'ecoModeState bucket should report stale === true');
    assert.equal(ecoBucket.entries.length, 1,
        'ecoModeState bucket should keep its single entry');
    assert.deepEqual(host(ecoBucket.entries[0].payload), {},
        'ecoModeState entry should keep its empty {} payload');

    assert.equal(consoleErrors(ctx).length, 0,
        'empty-flat-eco restore should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 12) Stale 2022 targetTemperatureSettings bucket + available flat    */
/* ------------------------------------------------------------------ */

test('v2 payload with stale 2022 targetTemperatureSettings bucket strips the flat key but keeps available siblings', async () => {
    const ctx = createContext();
    const records = [persistedRecord('2025-06-01T00:00:00Z')];

    // Stale 2022-era placeholder bucket for targetTemperatureSettings
    // (available:false, stale:true) alongside an available flat sibling.
    const staleEntry = snapshotEntry('targetTemperatureSettings',
        { heat: [{ time_zone: 'America/Los_Angeles', setpoint_celsius: 20 }] },
        { available: false, stale: true, logTime: '2022-12-31T23:59:59Z' });
    const traitSnapshots = {
        targetTemperatureSettings: snapshotBucket('targetTemperatureSettings', [staleEntry]),
        structureMode: snapshotBucket('structureMode', [
            snapshotEntry('structureMode', { structureMode: 'HOME' })
        ])
    };
    const flat = {
        targetTemperatureSettings: { heat: [{ time_zone: 'America/Los_Angeles', setpoint_celsius: 20 }] },
        structureMode: { structureMode: 'HOME' }
    };

    ctx.localStorage.setItem('nestViewer.uploadedData.v1', legacyV2Payload(records, {
        currentTraits: Object.assign({}, flat, {
            traitSnapshots,
            userMessages: [],
            traitSnapshotVersion: ctx.PresenceUtils.TRAIT_SNAPSHOT_PERSIST_VERSION
        })
    }));

    const viewer = ctx.createViewer();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');

    const restored = await waitFor(() => viewer.data.length === records.length);
    assert.ok(restored, 'v2 restore should populate data');

    // The stale 2022 bucket's flat key must be stripped from currentTraits.
    assert.ok(!('targetTemperatureSettings' in viewer.currentTraits),
        'stale targetTemperatureSettings flat key should be stripped from currentTraits');

    // Available siblings remain.
    assert.deepEqual(host(viewer.currentTraits.structureMode), { structureMode: 'HOME' },
        'available structureMode sibling should remain in currentTraits');

    // The diagnostic bucket is preserved on traitSnapshots.
    const bucket = viewer.traitSnapshots.targetTemperatureSettings;
    assert.ok(bucket && typeof bucket === 'object',
        'targetTemperatureSettings diagnostic bucket should be preserved');
    assert.equal(bucket.available, false,
        'targetTemperatureSettings bucket should report available === false');
    assert.equal(bucket.stale, true,
        'targetTemperatureSettings bucket should report stale === true');
    assert.equal(bucket.entries.length, 1,
        'targetTemperatureSettings bucket should keep its single stale entry');
    assert.equal(bucket.entries[0].logTime, '2022-12-31T23:59:59Z',
        'stale entry should keep its 2022 logTime');

    assert.equal(consoleErrors(ctx).length, 0,
        'stale-2022 bucket restore should not log console errors');
});
/* ------------------------------------------------------------------ */
/* 13) Partial-extension v2 restore (Gate-2 fixture)                  */
/* ------------------------------------------------------------------ */

test('v2 payload with partial traitSnapshots extension derives diagnostic buckets for missing flat traits', async () => {
    const ctx = createContext();
    const records = [persistedRecord('2025-06-01T00:00:00Z')];

    // Partial extension: the snapshot bucket covers structureMode only,
    // while ecoModeState survives as a legacy empty {} flat payload with no
    // matching bucket in the extension.
    const structureEntry = snapshotEntry('structureMode', { structureMode: 'HOME' });
    const traitSnapshots = {
        structureMode: snapshotBucket('structureMode', [structureEntry])
    };
    const flat = {
        ecoModeState: {},
        structureMode: { structureMode: 'HOME' }
    };

    ctx.localStorage.setItem('nestViewer.uploadedData.v1', legacyV2Payload(records, {
        currentTraits: Object.assign({}, flat, {
            traitSnapshots,
            userMessages: [],
            traitSnapshotVersion: ctx.PresenceUtils.TRAIT_SNAPSHOT_PERSIST_VERSION
        })
    }));

    const viewer = ctx.createViewer();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');

    const restored = await waitFor(() => viewer.data.length === records.length);
    assert.ok(restored, 'partial-extension restore should populate data');

    // The extension bucket for structureMode is preserved unchanged.
    assert.deepEqual(host(viewer.traitSnapshots.structureMode), host(traitSnapshots.structureMode),
        'extension bucket should restore unchanged');

    // The missing-from-extension ecoModeState flat key gains an
    // unavailable/stale diagnostic bucket and is stripped from currentTraits
    // so the viewer never adopts the empty {} payload as live truth.
    const ecoBucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(ecoBucket && typeof ecoBucket === 'object',
        'ecoModeState diagnostic bucket should be derived');
    assert.equal(ecoBucket.available, false,
        'ecoModeState bucket should report available === false');
    assert.equal(ecoBucket.stale, true,
        'ecoModeState bucket should report stale === true');
    assert.ok(!('ecoModeState' in viewer.currentTraits),
        'unavailable ecoModeState flat key should be stripped from currentTraits');

    // The available extension-backed flat key survives verbatim.
    assert.deepEqual(host(viewer.currentTraits.structureMode), { structureMode: 'HOME' },
        'available structureMode flat payload should be retained');

    // Extension keys are stripped from currentTraits.
    const traits = host(viewer.currentTraits);
    assert.ok(!('traitSnapshots' in traits), 'extension key traitSnapshots should be stripped');
    assert.ok(!('traitSnapshotVersion' in traits), 'extension key traitSnapshotVersion should be stripped');

    assert.equal(consoleErrors(ctx).length, 0,
        'partial-extension restore should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 14) Partial-extension flat-availability authority (Gate-2)         */
/* ------------------------------------------------------------------ */

test('partial-extension v2 payload with empty {} ecoModeState flat trait restores unavailable/stale diagnostic bucket and strips the flat key', async () => {
    const ctx = createContext();
    const records = [persistedRecord('2025-06-01T00:00:00Z')];

    // Partial extension: the snapshot bucket covers structureMode only,
    // while ecoModeState survives as a legacy empty {} flat payload with no
    // matching bucket in the extension.
    const structureEntry = snapshotEntry('structureMode', { structureMode: 'HOME' });
    const traitSnapshots = {
        structureMode: snapshotBucket('structureMode', [structureEntry])
    };
    const userMessages = [];
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', legacyV2Payload(records, {
        currentTraits: Object.assign({}, {
            ecoModeState: {},
            structureMode: { structureMode: 'HOME' }
        }, {
            traitSnapshots,
            userMessages,
            traitSnapshotVersion: ctx.PresenceUtils.TRAIT_SNAPSHOT_PERSIST_VERSION
        })
    }));

    const viewer = ctx.createViewer();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');

    const restored = await waitFor(() => viewer.data.length === records.length);
    assert.ok(restored, 'partial-extension restore should populate data');

    // The persisted extension bucket for structureMode is restored unchanged.
    assert.deepEqual(host(viewer.traitSnapshots.structureMode), host(traitSnapshots.structureMode),
        'extension bucket should restore unchanged');

    // The missing-from-extension ecoModeState flat key gains an
    // unavailable/stale diagnostic bucket derived from the flat value itself.
    const ecoBucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(ecoBucket && typeof ecoBucket === 'object',
        'ecoModeState diagnostic bucket should be derived');
    assert.equal(ecoBucket.available, false,
        'ecoModeState bucket should report available === false');
    assert.equal(ecoBucket.stale, true,
        'ecoModeState bucket should report stale === true');

    // The unavailable flat key is stripped from currentTraits; the available
    // extension-backed flat key is retained; extension keys are stripped.
    assert.equal('ecoModeState' in viewer.currentTraits, false,
        'unavailable ecoModeState flat key should be stripped from currentTraits');
    assert.deepEqual(host(viewer.currentTraits.structureMode), { structureMode: 'HOME' },
        'available structureMode flat payload should be retained');
    const traits = host(viewer.currentTraits);
    assert.ok(!('traitSnapshots' in traits), 'extension key traitSnapshots should be stripped');
    assert.ok(!('userMessages' in traits), 'extension key userMessages should be stripped');
    assert.ok(!('traitSnapshotVersion' in traits), 'extension key traitSnapshotVersion should be stripped');

    assert.equal(consoleErrors(ctx).length, 0,
        'partial-extension restore should not log console errors');
});

test('partial-extension v2 payload with 2022-era placeholder flat trait is likewise stripped', async () => {
    const ctx = createContext();
    const records = [persistedRecord('2025-06-01T00:00:00Z')];

    // Same partial-extension shape, but the missing-from-extension flat value
    // is a 2022-era placeholder object instead of an empty {}.
    const structureEntry = snapshotEntry('structureMode', { structureMode: 'HOME' });
    const traitSnapshots = {
        structureMode: snapshotBucket('structureMode', [structureEntry])
    };
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', legacyV2Payload(records, {
        currentTraits: Object.assign({}, {
            targetTemperatureSettings: {
                targetTemperature: 20,
                timeOfAction: '2022-05-01T00:00:00Z'
            },
            structureMode: { structureMode: 'HOME' }
        }, {
            traitSnapshots,
            userMessages: [],
            traitSnapshotVersion: ctx.PresenceUtils.TRAIT_SNAPSHOT_PERSIST_VERSION
        })
    }));

    const viewer = ctx.createViewer();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');

    const restored = await waitFor(() => viewer.data.length === records.length);
    assert.ok(restored, 'partial-extension restore should populate data');

    // The 2022-era placeholder flat key gains an unavailable/stale diagnostic
    // bucket and is stripped from currentTraits.
    assert.equal('targetTemperatureSettings' in viewer.currentTraits, false,
        '2022-placeholder flat key should be stripped from currentTraits');
    const bucket = viewer.traitSnapshots.targetTemperatureSettings;
    assert.ok(bucket && typeof bucket === 'object',
        'targetTemperatureSettings diagnostic bucket should be derived');
    assert.equal(bucket.available, false,
        'targetTemperatureSettings bucket should report available === false');
    assert.equal(bucket.stale, true,
        'targetTemperatureSettings bucket should report stale === true');

    // The extension bucket and the available flat sibling survive.
    assert.deepEqual(host(viewer.traitSnapshots.structureMode), host(traitSnapshots.structureMode),
        'extension bucket should restore unchanged');
    assert.deepEqual(host(viewer.currentTraits.structureMode), { structureMode: 'HOME' },
        'available structureMode flat payload should be retained');

    assert.equal(consoleErrors(ctx).length, 0,
        '2022-placeholder partial-extension restore should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 10) Live/restore parity: partial-extension flat trait survives a   */
/*     metadata-only diagnostic snapshot upload through the shared     */
/*     seed + resolve authority (applyTakeoutMetadataPatch /           */
/*     applyPendingTakeoutMetadata merge branch).                      */
/* ------------------------------------------------------------------ */

test('partial-v2 flat ecoModeState survives a metadata-only empty snapshot upload and persist/restore parity', async () => {
    const ctx = createContext();
    const records = [persistedRecord('2025-06-01T00:00:00Z')];

    // Partial extension: available structureMode bucket only, plus a VALID
    // legacy flat ecoModeState with no ecoModeState bucket in the extension.
    const flatEco = { ecoModeState: 'ECO' };
    const structureEntry = snapshotEntry('structureMode', { structureMode: 'HOME' });
    const traitSnapshots = {
        structureMode: snapshotBucket('structureMode', [structureEntry])
    };
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', legacyV2Payload(records, {
        currentTraits: Object.assign({}, {
            ecoModeState: flatEco,
            structureMode: { structureMode: 'HOME' }
        }, {
            traitSnapshots,
            userMessages: [],
            traitSnapshotVersion: ctx.PresenceUtils.TRAIT_SNAPSHOT_PERSIST_VERSION
        })
    }));

    const viewer = ctx.createViewer();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');

    const restored = await waitFor(() => viewer.data.length === records.length);
    assert.ok(restored, 'partial-extension restore should populate data');

    // Simulate the chart pipeline finishing so the metadata-only upload can
    // run (handleUploadFiles is a no-op while isProcessing is true).
    viewer.isProcessing = false;

    // (a) The valid legacy flat trait survives restore verbatim.
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), flatEco,
        'restored currentTraits.ecoModeState should equal the legacy flat payload');

    // (b) Metadata-only upload of a single prefixed trait file whose only row
    // is an empty {} diagnostic payload (no log_time). The live state must
    // keep the legacy flat value while the bucket becomes available.
    const traitFile = makeFile('nest.trait.hvac.EcoModeStateTrait.jsonl',
        JSON.stringify({ payload: {} }),
        { webkitRelativePath: 'Takeout/Takeout/Nest/nest.trait.hvac.EcoModeStateTrait.jsonl' });
    await viewer.handleUploadFiles(makeFileList([traitFile]), 'file');
    await settle();

    assert.equal(viewer.traitSnapshots.ecoModeState.available, true,
        'ecoModeState bucket should be available after the metadata-only upload');
    assert.equal(viewer.traitSnapshots.ecoModeState.stale, false,
        'ecoModeState bucket should not be stale after the metadata-only upload');
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), flatEco,
        'live currentTraits.ecoModeState should keep the legacy flat payload');

    // (c) Persist and restore into a FRESH viewer: live and restored state
    // must agree.
    await viewer.persistCurrentData();
    const storedPayload = ctx.localStorage.getItem(viewer.storageKey);
    assert.ok(typeof storedPayload === 'string' && storedPayload.length > 0,
        'persistCurrentData should write a payload');

    const freshCtx = createContext();
    freshCtx.localStorage.setItem(viewer.storageKey, storedPayload);
    const freshViewer = freshCtx.createViewer();
    assert.equal(freshCtx.bootError, null, 'fresh viewer should boot without error');
    const freshRestored = await waitFor(() => freshViewer.data.length === records.length);
    assert.ok(freshRestored, 'fresh viewer restore should populate data');

    assert.deepEqual(host(freshViewer.currentTraits.ecoModeState), flatEco,
        'restored currentTraits.ecoModeState should equal the legacy flat payload');
    assert.equal(freshViewer.traitSnapshots.ecoModeState.available, true,
        'restored ecoModeState bucket should be available');
    assert.equal(freshViewer.traitSnapshots.ecoModeState.stale, false,
        'restored ecoModeState bucket should not be stale');

    assert.equal(consoleErrors(ctx).length, 0,
        'live/restore parity scenario should not log console errors');
    assert.equal(consoleErrors(freshCtx).length, 0,
        'fresh viewer restore should not log console errors');
});

test('empty {} ecoModeState snapshot upload with no legacy flat value stays absent live and after restore', async () => {
    const ctx = createContext();
    const records = [persistedRecord('2025-06-01T00:00:00Z')];

    // Baseline session with NO ecoModeState flat value at all.
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', legacyV2Payload(records, {
        currentTraits: { structureMode: { structureMode: 'HOME' } }
    }));

    const viewer = ctx.createViewer();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');
    const restored = await waitFor(() => viewer.data.length === records.length);
    assert.ok(restored, 'baseline restore should populate data');
    assert.equal('ecoModeState' in viewer.currentTraits, false,
        'baseline currentTraits should not carry ecoModeState');

    // Simulate the chart pipeline finishing so the metadata-only upload can
    // run (handleUploadFiles is a no-op while isProcessing is true).
    viewer.isProcessing = false;

    // Upload ONLY an empty {} ecoModeState snapshot (no legacy flat value).
    const traitFile = makeFile('nest.trait.hvac.EcoModeStateTrait.jsonl',
        JSON.stringify({ payload: {} }),
        { webkitRelativePath: 'Takeout/Takeout/Nest/nest.trait.hvac.EcoModeStateTrait.jsonl' });
    await viewer.handleUploadFiles(makeFileList([traitFile]), 'file');
    await settle();

    // Live: the key stays absent and the bucket is unavailable/stale.
    assert.equal('ecoModeState' in viewer.currentTraits, false,
        'live currentTraits should not carry ecoModeState after an empty snapshot upload');
    const liveBucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(liveBucket && typeof liveBucket === 'object',
        'ecoModeState diagnostic bucket should exist');
    assert.equal(liveBucket.available, false,
        'live ecoModeState bucket should report available === false');
    assert.equal(liveBucket.stale, true,
        'live ecoModeState bucket should report stale === true');

    // After restore the same holds.
    await viewer.persistCurrentData();
    const storedPayload = ctx.localStorage.getItem(viewer.storageKey);
    assert.ok(typeof storedPayload === 'string' && storedPayload.length > 0,
        'persistCurrentData should write a payload');

    const freshCtx = createContext();
    freshCtx.localStorage.setItem(viewer.storageKey, storedPayload);
    const freshViewer = freshCtx.createViewer();
    assert.equal(freshCtx.bootError, null, 'fresh viewer should boot without error');
    const freshRestored = await waitFor(() => freshViewer.data.length === records.length);
    assert.ok(freshRestored, 'fresh viewer restore should populate data');

    assert.equal('ecoModeState' in freshViewer.currentTraits, false,
        'restored currentTraits should not carry ecoModeState');
    const restoredBucket = freshViewer.traitSnapshots.ecoModeState;
    assert.ok(restoredBucket && typeof restoredBucket === 'object',
        'restored ecoModeState diagnostic bucket should exist');
    assert.equal(restoredBucket.available, false,
        'restored ecoModeState bucket should report available === false');
    assert.equal(restoredBucket.stale, true,
        'restored ecoModeState bucket should report stale === true');

    assert.equal(consoleErrors(ctx).length, 0,
        'empty-snapshot companion scenario should not log console errors');
    assert.equal(consoleErrors(freshCtx).length, 0,
        'fresh viewer empty-snapshot restore should not log console errors');
});
