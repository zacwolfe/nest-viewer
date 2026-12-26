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