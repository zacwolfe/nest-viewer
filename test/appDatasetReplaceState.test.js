/**
 * Regression tests for dataset-replace resets in app.js:
 *  1) Restoring a v2 payload WITH presence events + all four trait snapshots,
 *     then uploading ONLY HvacRuntime.jsonl (replace mode) must reset
 *     presenceEvents to [] and currentTraits to {} while keeping HVAC data.
 *  2) A full Takeout upload (HVAC + structuremode + four traits) followed by
 *     a replace-mode HvacRuntime-only upload must clear the previous
 *     dataset's presence/traits (no stale structuremode timestamps survive).
 *  3) Merge mode must NOT reset: existing presenceEvents/currentTraits from
 *     the earlier Takeout upload are retained after an HVAC-only upload.
 *  4) loadSampleData() over a populated session resets presence/traits,
 *     keeps non-empty data, exposes a readable setpointEvents array, and
 *     logs no console errors.
 *  5) A failed upload clears the pending presence/trait staging slots so a
 *     subsequent sample load/upload cannot inherit them.
 *  6) Replace-mode uploads of overlapping runtime files in different nested
 *     paths keep one record per unique interval_start, both before and after
 *     persisting/restoring the deduped payload.
 *  7) A failed loadSampleData() preserves the previously loaded data,
 *     presence events, and traits, and leaves isProcessing false.
 *
 * Uses node:test + node:assert/strict and drives the real app.js through the
 * shared VM harness. The harness leaves Worker undefined, so uploads run the
 * non-worker fallback path (parseJSONL + prepareChartDataFallback).
 * Timezone-deterministic fixtures: HVAC interval_start strings and presence
 * `time` values without a trailing Z (parsed as UTC by presenceUtils).
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { createAppContext, makeFile, makeFileList } = require('./helpers/appHarness');

const REPO_ROOT = path.resolve(__dirname, '..');

/**
 * Create an app context with a Chart.js stub so the post-parse chart pipeline
 * (driven by setTimeout chains in prepareChartDataFallback) can run to
 * completion without ReferenceErrors.
 */
function createContext(options = {}) {
    const ctx = createAppContext(options);
    ctx.context.Chart = class ChartStub {
        constructor() { this.data = { datasets: [] }; this.options = {}; }
        destroy() {}
        update() {}
        resize() {}
    };
    return ctx;
}

/** Round-trip a vm-created value through JSON so deep comparisons use host prototypes. */
function host(value) {
    return JSON.parse(JSON.stringify(value));
}

/** Let the app's setTimeout-driven chart pipeline finish before the test ends. */
function settle(ms = 500) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/** Poll until `predicate()` is true or the timeout elapses. */
async function waitFor(predicate, timeoutMs = 8000, intervalMs = 10) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return true;
        await settle(intervalMs);
    }
    return predicate();
}

/* ------------------------------------------------------------------ */
/* Fixture builders                                                    */
/* ------------------------------------------------------------------ */

/**
 * One well-formed HvacRuntime.jsonl line. `interval_start` is a plain
 * wall-clock string (no offset) so parsing is deterministic across host
 * timezones.
 */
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

/** Presence line in homeaway_history/structuremode.jsonl style. */
function presenceLine(time, structureMode, changeReason = 'user') {
    return JSON.stringify({ time, structure_mode: structureMode, change_reason: changeReason });
}

/** Trait snapshot file content (payload-wrapped, like Nest exports). */
function traitFileContent(payload) {
    return JSON.stringify({ payload });
}

const TRAIT_PAYLOADS = {
    targetTemperatureSettings: {
        heat: [{ time_zone: 'America/Los_Angeles', days_of_week: [1, 2, 3, 4, 5], setpoint_celsius: 20 }],
        cool: [{ time_zone: 'America/Los_Angeles', days_of_week: [6, 7], setpoint_celsius: 25 }]
    },
    setPointScheduleSettings: {
        schedule: [{ time_zone: 'America/Los_Angeles', days_of_week: [1, 2, 3, 4, 5], setpoint_celsius: 20.5 }]
    },
    structureMode: { home: 'home', away: 'away' },
    ecoModeState: { eco: { mode: 'manual-eco', away_mode: 'eco' } }
};

/** Full Takeout folder: HVAC + structuremode presence + all four trait files. */
function fullTakeoutFolderFiles() {
    return [
        makeFile('HvacRuntime.jsonl', [
            hvacLine('2026-03-01T08:00:00', { indoor_temp: 21.5 }),
            hvacLine('2026-03-01T09:00:00', { indoor_temp: 21.8 })
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/HvacRuntime.jsonl' }),
        makeFile('structuremode.jsonl', [
            presenceLine('2026-03-01T10:00:00', 'home'),
            presenceLine('2026-03-01T14:00:00', 'away')
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/homeaway_history/structuremode.jsonl' }),
        makeFile('TargetTemperatureSettingsTrait.jsonl', traitFileContent(TRAIT_PAYLOADS.targetTemperatureSettings),
            { webkitRelativePath: 'Takeout/Takeout/Nest/TargetTemperatureSettingsTrait.jsonl' }),
        makeFile('SetPointScheduleSettingsTrait.jsonl', traitFileContent(TRAIT_PAYLOADS.setPointScheduleSettings),
            { webkitRelativePath: 'Takeout/Takeout/Nest/SetPointScheduleSettingsTrait.jsonl' }),
        makeFile('StructureModeTrait.jsonl', traitFileContent(TRAIT_PAYLOADS.structureMode),
            { webkitRelativePath: 'Takeout/Takeout/Nest/StructureModeTrait.jsonl' }),
        makeFile('EcoModeStateTrait.jsonl', traitFileContent(TRAIT_PAYLOADS.ecoModeState),
            { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' })
    ];
}

/** HVAC-only file list (single HvacRuntime.jsonl). */
function hvacOnlyFiles(intervalStart = '2026-04-01T08:00:00', secondInterval = '2026-04-01T09:00:00') {
    return makeFileList([
        makeFile('HvacRuntime.jsonl', [
            hvacLine(intervalStart, { indoor_temp: 19.9 }),
            hvacLine(secondInterval, { indoor_temp: 20.2 })
        ].join('\n'))
    ]);
}

/** HVAC records in serialized (persisted) form with ISO timestamps. */
function persistedRecords(intervalStarts) {
    return intervalStarts.map(intervalStart => ({
        interval_start: intervalStart,
        timestamp: intervalStart,
        indoor_temp: 21.5,
        outdoor_temp: 8.2,
        indoor_humidity: 42,
        heating_target: 20,
        cooling_target: 25,
        heating_time: 300,
        cooling_time: 0,
        auto_away_time: 900,
        manual_away_time: 0
    }));
}

/** Presence events in the shape presenceUtils.serializePersistedState expects. */
function presenceEventsFor(times) {
    return times.map(({ time, structureMode, changeReason = 'user' }) => ({
        timestampMs: Date.parse(`${time}Z`),
        timestamp: time,
        structureMode,
        changeReason
    }));
}

/**
 * Build a v2 persisted payload with presence events + all four traits using
 * the real PresenceUtils.serializePersistedState, and store it under
 * viewer.storageKey so the constructor's restorePersistedData() picks it up.
 */
function seedPersistedState(ctx, PresenceUtils) {
    const data = persistedRecords(['2026-02-01T08:00:00Z', '2026-02-01T09:00:00Z']);
    const presenceEvents = presenceEventsFor([
        { time: '2026-02-01T10:00:00', structureMode: 'home' },
        { time: '2026-02-01T14:00:00', structureMode: 'away' }
    ]);
    const currentTraits = {
        targetTemperatureSettings: TRAIT_PAYLOADS.targetTemperatureSettings,
        setPointScheduleSettings: TRAIT_PAYLOADS.setPointScheduleSettings,
        structureMode: TRAIT_PAYLOADS.structureMode,
        ecoModeState: TRAIT_PAYLOADS.ecoModeState
    };

    const payload = PresenceUtils.serializePersistedState({ data, presenceEvents, currentTraits });
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', JSON.stringify(payload));
    return { data, presenceEvents, currentTraits };
}

/**
 * Wait for a restore/upload-driven session to finish: data populated AND
 * isProcessing cleared by the chart pipeline (the fallback pipeline ends with
 * a 500ms setTimeout that flips isProcessing back to false).
 */
async function waitUntilIdle(viewer) {
    const ok = await waitFor(() => viewer.data.length > 0 && !viewer.isProcessing, 10000);
    await settle(50);
    return ok;
}

/**
 * Wait for the constructor's automatic restore to finish on its own: the
 * workerless session runs restorePersistedData() -> startChartPipeline() ->
 * prepareChartDataFallback(), and the fallback's chart chain ends with a
 * 500ms setTimeout that flips isProcessing back to false. restoringFromStorage
 * is cleared before the chart pipeline starts, so a subsequent upload is not
 * short-circuited by the isProcessing guard.
 */
async function waitUntilRestoreIdle(viewer) {
    const restored = await waitFor(
        () => viewer.data.length > 0 && !viewer.isProcessing && !viewer.restoringFromStorage,
        10000
    );
    await settle(50);
    return restored;
}

function consoleErrors(ctx) {
    return ctx.logs.filter(entry => entry.level === 'error');
}

/* ------------------------------------------------------------------ */
/* 1) Restore-then-HVAC-only-upload reset                             */
/* ------------------------------------------------------------------ */

test('HVAC-only upload after restoring a v2 payload with presence/traits resets presence and traits', async () => {
    const ctx = createContext();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');

    const seeded = seedPersistedState(ctx, ctx.PresenceUtils);
    const viewer = ctx.createViewer();

    // The constructor kicks off restorePersistedData() without awaiting it.
    // The workerless session must reach the idle state on its own — no manual
    // prepareChartDataFallback() driving (see waitUntilRestoreIdle).
    const restored = await waitUntilRestoreIdle(viewer);
    assert.ok(restored, `v2 restore should populate data and finish on its own (data=${viewer.data.length}, isProcessing=${viewer.isProcessing}, restoringFromStorage=${viewer.restoringFromStorage})`);
    assert.equal(viewer.isProcessing, false, 'restore should leave isProcessing false');
    assert.equal(viewer.restoringFromStorage, false, 'restore should leave restoringFromStorage false');
    assert.equal(viewer.data.length, seeded.data.length, 'restored record count should match the seeded payload');

    // Session is populated with the restored presence events and traits.
    assert.ok(viewer.data.length > 0, 'restored data should be non-empty');
    assert.equal(viewer.presenceEvents.length, 2, 'restored presence events should be present');
    assert.deepEqual(host(viewer.currentTraits.targetTemperatureSettings), TRAIT_PAYLOADS.targetTemperatureSettings);
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), TRAIT_PAYLOADS.ecoModeState);

    // Replace-mode HVAC-only upload must wipe the restored presence/traits.
    await viewer.handleUploadFiles(hvacOnlyFiles(), 'file');
    await waitUntilIdle(viewer);

    assert.ok(viewer.data.length > 0, 'HVAC data should be present after upload');
    assert.deepEqual(host(viewer.presenceEvents), [], 'presenceEvents should reset to []');
    assert.deepEqual(host(viewer.currentTraits), {}, 'currentTraits should reset to {}');
    assert.ok(Array.isArray(viewer.setpointEvents), 'setpointEvents should be a readable array');
    assert.equal(consoleErrors(ctx).length, 0, 'no console errors expected');
});

/* ------------------------------------------------------------------ */
/* 2) Takeout-upload-then-HVAC-only-upload reset (replace mode)       */
/* ------------------------------------------------------------------ */

test('replace-mode HvacRuntime-only upload after a full Takeout upload clears presence and traits', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Full Takeout upload populates presence + traits.
    await viewer.handleUploadFiles(makeFileList(fullTakeoutFolderFiles()), 'folder');
    await waitUntilIdle(viewer);

    assert.ok(viewer.data.length > 0, 'Takeout upload should populate data');
    assert.equal(viewer.presenceEvents.length, 2, 'Takeout upload should populate presence events');
    assert.equal(viewer.presenceEvents[0].structureMode, 'home');
    assert.equal(viewer.presenceEvents[1].structureMode, 'away');
    assert.ok(viewer.currentTraits.targetTemperatureSettings, 'traits should be populated');
    assert.ok(viewer.currentTraits.structureMode, 'traits should be populated');
    assert.deepEqual(host(viewer.presenceEvents[0]), { timestampMs: Date.parse('2026-03-01T10:00:00Z'), timestamp: '2026-03-01T10:00:00', structureMode: 'home', changeReason: 'user' });

    // Replace-mode (default) HVAC-only upload must clear the previous
    // dataset's presence/traits — the old structuremode timestamps must not
    // survive.
    viewer.uploadMode = 'replace';
    await viewer.handleUploadFiles(hvacOnlyFiles(), 'file');
    await waitUntilIdle(viewer);

    assert.ok(viewer.data.length > 0, 'HVAC data should be present after upload');
    assert.deepEqual(host(viewer.presenceEvents), [], 'presenceEvents should be cleared');
    assert.deepEqual(host(viewer.currentTraits), {}, 'currentTraits should be cleared');
    assert.ok(Array.isArray(viewer.setpointEvents), 'setpointEvents should be a readable array');
    assert.equal(consoleErrors(ctx).length, 0, 'no console errors expected');
});

/* ------------------------------------------------------------------ */
/* 3) Merge mode preserved                                            */
/* ------------------------------------------------------------------ */

test('merge-mode HVAC-only upload retains previously loaded presence events and traits', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Full Takeout upload populates presence + traits.
    await viewer.handleUploadFiles(makeFileList(fullTakeoutFolderFiles()), 'folder');
    await waitUntilIdle(viewer);

    assert.equal(viewer.presenceEvents.length, 2);
    assert.ok(viewer.currentTraits.ecoModeState, 'traits populated before merge upload');

    // Merge mode must NOT reset: existing presence/traits survive. The second
    // upload uses intervals that do NOT overlap the Takeout upload's
    // (2026-03-01T08:00/09:00), so every record from both uploads must
    // survive the merge in this workerless session.
    const takeoutStarts = ['2026-03-01T08:00:00', '2026-03-01T09:00:00'];
    const mergeStarts = ['2026-05-01T08:00:00', '2026-05-01T09:00:00'];
    viewer.uploadMode = 'merge';
    await viewer.handleUploadFiles(hvacOnlyFiles('2026-05-01T08:00:00', '2026-05-01T09:00:00'), 'file');
    await waitUntilIdle(viewer);

    const expectedUnion = [...takeoutStarts, ...mergeStarts].sort();
    const actualStarts = host(viewer.data.map(record => record.interval_start).sort());
    assert.deepEqual(actualStarts, expectedUnion, 'merge should keep interval_start values from BOTH uploads');
    assert.equal(viewer.data.length, new Set(expectedUnion).size, 'merged record count should equal the unique union');
    assert.ok(viewer.data.length > 0, 'data should be present after merge upload');
    assert.equal(viewer.presenceEvents.length, 2, 'merge mode should retain presence events');
    assert.equal(viewer.presenceEvents[0].structureMode, 'home');
    assert.equal(viewer.presenceEvents[1].structureMode, 'away');
    assert.ok(viewer.currentTraits.targetTemperatureSettings, 'merge mode should retain traits');
    assert.ok(viewer.currentTraits.ecoModeState, 'merge mode should retain traits');
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), TRAIT_PAYLOADS.ecoModeState);
    assert.deepEqual(host(viewer.currentTraits.structureMode), TRAIT_PAYLOADS.structureMode);
    assert.equal(consoleErrors(ctx).length, 0, 'no console errors expected');
});

/* ------------------------------------------------------------------ */
/* 3a) Merge-mode overlapping interval takes the incoming value       */
/* ------------------------------------------------------------------ */

test('merge-mode overlapping interval takes the incoming record value', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Full Takeout upload: 2026-03-01T08:00:00 (indoor_temp 21.5) and 09:00.
    await viewer.handleUploadFiles(makeFileList(fullTakeoutFolderFiles()), 'folder');
    await waitUntilIdle(viewer);

    const takeoutRecord = viewer.data.find(record => record.interval_start === '2026-03-01T08:00:00');
    assert.ok(takeoutRecord, 'Takeout record for 2026-03-01T08:00:00 should be present');
    assert.equal(takeoutRecord.indoor_temp, 21.5, 'Takeout record should carry indoor_temp 21.5 before the merge');

    // Merge mode: same interval_start with a corrected indoor_temp, plus a
    // non-overlapping interval. The incoming correction must win.
    viewer.uploadMode = 'merge';
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', [
            hvacLine('2026-03-01T08:00:00', { indoor_temp: 18.4 }),
            hvacLine('2026-06-01T08:00:00', { indoor_temp: 20.1 })
        ].join('\n'))
    ]), 'file');
    await waitUntilIdle(viewer);

    const expectedUnion = ['2026-03-01T08:00:00', '2026-03-01T09:00:00', '2026-06-01T08:00:00'];
    const actualStarts = host(viewer.data.map(record => record.interval_start).sort());
    assert.deepEqual(actualStarts, expectedUnion, 'merge should keep the union of interval_start values from both uploads');
    assert.equal(viewer.data.length, new Set(expectedUnion).size, 'merged record count should equal the unique union (one record per interval)');

    const mergedRecord = viewer.data.find(record => record.interval_start === '2026-03-01T08:00:00');
    assert.ok(mergedRecord, 'overlapping interval should survive the merge');
    assert.equal(mergedRecord.indoor_temp, 18.4, 'the incoming corrected indoor_temp should win over the Takeout value');
    assert.equal(consoleErrors(ctx).length, 0, 'no console errors expected');
});

/* ------------------------------------------------------------------ */
/* 3b) Replace-mode dedupe across nested runtime files               */
/* ------------------------------------------------------------------ */

test('replace-mode overlapping runtime files keep one record per unique interval_start, before and after persistence', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Two recognized runtime files in different nested paths with overlapping
    // intervals: A+B in 2026, B+C in 2025. Replace mode must dedupe to 3
    // unique interval_start values (B appears once), not 4.
    const overlapFiles = makeFileList([
        makeFile('HvacRuntime.jsonl', [
            hvacLine('2026-01-01T08:00:00', { indoor_temp: 21.1 }),
            hvacLine('2026-01-01T09:00:00', { indoor_temp: 21.2 })
        ].join('\n'), { webkitRelativePath: 'Takeout/Nest/2026/HvacRuntime.jsonl' }),
        makeFile('HvacRuntime.jsonl', [
            hvacLine('2026-01-01T09:00:00', { indoor_temp: 22.2 }),
            hvacLine('2026-01-01T10:00:00', { indoor_temp: 21.3 })
        ].join('\n'), { webkitRelativePath: 'Takeout/Nest/2025/HvacRuntime.jsonl' })
    ]);

    viewer.uploadMode = 'replace';
    await viewer.handleUploadFiles(overlapFiles, 'folder');
    await waitUntilIdle(viewer);

    const expectedStarts = ['2026-01-01T08:00:00', '2026-01-01T09:00:00', '2026-01-01T10:00:00'];
    const startsBefore = viewer.data.map(record => record.interval_start);
    assert.equal(viewer.data.length, 3, 'overlapping intervals should collapse to 3 unique records');
    assert.deepEqual([...startsBefore].sort(), expectedStarts, 'unique interval_start set should match the union');
    assert.equal(new Set(startsBefore).size, startsBefore.length, 'no interval_start should repeat');
    assert.equal(viewer.isProcessing, false, 'replace upload should finish idle');

    // Persist the deduped session and restore it into a fresh viewer: the
    // restored payload must not collapse further or duplicate anything.
    await viewer.persistCurrentData();
    const storedPayload = ctx.localStorage.getItem(viewer.storageKey);
    assert.ok(storedPayload, 'persistCurrentData should store the deduped payload');

    const ctx2 = createContext();
    ctx2.localStorage.setItem(viewer.storageKey, storedPayload);
    const viewer2 = ctx2.createViewer();
    const restored = await waitUntilRestoreIdle(viewer2);
    assert.ok(restored, 'fresh viewer should restore the deduped payload on its own');

    assert.equal(viewer2.data.length, 3, 'restored record count should match the deduped payload');
    assert.deepEqual(host(viewer2.data.map(record => record.interval_start).sort()), expectedStarts, 'restored interval set should be identical (no post-restore collapse)');
    const presence2 = host(viewer2.presenceEvents);
    assert.equal(new Set(presence2.map(event => event.timestampMs)).size, presence2.length, 'restored presenceEvents should not be duplicated');
    assert.equal(consoleErrors(ctx2).length, 0, 'restore should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 3c) Failed sample load preserves the active session               */
/* ------------------------------------------------------------------ */

test('failed loadSampleData preserves previously loaded data, presence events, and traits', async () => {
    const ctx = createContext({
        fetch: async () => ({ ok: false, status: 500, text: async () => '' })
    });
    const viewer = ctx.createViewer();

    // Populate the session with a full Takeout upload first.
    await viewer.handleUploadFiles(makeFileList(fullTakeoutFolderFiles()), 'folder');
    await waitUntilIdle(viewer);

    const takeoutStarts = viewer.data.map(record => record.interval_start).sort();
    const presenceBefore = host(viewer.presenceEvents);
    const traitsBefore = host(viewer.currentTraits);
    assert.ok(takeoutStarts.length > 0, 'Takeout upload should populate data');
    assert.equal(presenceBefore.length, 2, 'presence populated before failed sample load');
    assert.ok(Object.keys(traitsBefore).length > 0, 'traits populated before failed sample load');

    // The harness fetch rejects/returns 500, so loadSampleData() hits its
    // error path. A console error is expected here, so we do not assert on
    // consoleErrors() for this test.
    await viewer.loadSampleData();
    await settle(50);

    assert.deepEqual(viewer.data.map(record => record.interval_start).sort(), takeoutStarts, 'data should still hold the Takeout intervals');
    assert.deepEqual(host(viewer.presenceEvents), presenceBefore, 'presenceEvents should survive the failed sample load');
    assert.deepEqual(host(viewer.currentTraits), traitsBefore, 'currentTraits should survive the failed sample load');
    assert.equal(viewer.isProcessing, false, 'failed sample load should leave isProcessing false');
});

/* ------------------------------------------------------------------ */
/* 3d) Successful sample response with no valid records preserves the session */
/* ------------------------------------------------------------------ */

test('successful sample response with no valid HVAC records preserves the active session', async () => {
    const ctx = createContext({
        fetch: async () => ({ ok: true, status: 200, text: async () => '{"foo":1}\nnot valid json\n' })
    });
    const viewer = ctx.createViewer();

    // Populate the session with a full Takeout upload first.
    await viewer.handleUploadFiles(makeFileList(fullTakeoutFolderFiles()), 'folder');
    await waitUntilIdle(viewer);

    const takeoutStarts = viewer.data.map(record => record.interval_start).sort();
    const presenceBefore = host(viewer.presenceEvents);
    const traitsBefore = host(viewer.currentTraits);
    assert.ok(takeoutStarts.length > 0, 'Takeout upload should populate data');
    assert.equal(presenceBefore.length, 2, 'presence populated before sample load');
    assert.ok(Object.keys(traitsBefore).length > 0, 'traits populated before sample load');

    // The response succeeds (ok/200) but contains no valid HVAC records, so
    // loadSampleData() hits its error path. A console error is expected here,
    // so we do not assert on consoleErrors() for this test.
    await viewer.loadSampleData();
    await settle(50);

    assert.deepEqual(viewer.data.map(record => record.interval_start).sort(), takeoutStarts, 'data should still hold the Takeout intervals');
    assert.deepEqual(host(viewer.presenceEvents), presenceBefore, 'presenceEvents should survive the invalid sample response');
    assert.deepEqual(host(viewer.currentTraits), traitsBefore, 'currentTraits should survive the invalid sample response');
    assert.equal(viewer.data.length, takeoutStarts.length, 'record count should be unchanged');
    assert.equal(viewer.isProcessing, false, 'invalid sample response should leave isProcessing false');
});

/* ------------------------------------------------------------------ */
/* 4) Sample load reset                                               */
/* ------------------------------------------------------------------ */

test('loadSampleData over a populated session resets presence/traits and keeps readable setpoint events', async () => {
    const demoText = fs.readFileSync(path.join(REPO_ROOT, 'HvacRuntime_demo.jsonl'), 'utf8');
    const ctx = createContext({
        fetch: async () => ({
            ok: true,
            status: 200,
            text: async () => demoText,
            json: async () => ({})
        })
    });
    const viewer = ctx.createViewer();

    // Populate the session with a full Takeout upload first.
    await viewer.handleUploadFiles(makeFileList(fullTakeoutFolderFiles()), 'folder');
    await waitUntilIdle(viewer);

    assert.ok(viewer.data.length > 0);
    assert.equal(viewer.presenceEvents.length, 2, 'presence populated before sample load');
    assert.ok(viewer.currentTraits.ecoModeState, 'traits populated before sample load');

    // Sample load must reset presence/traits and load the demo dataset.
    await viewer.loadSampleData();
    await waitUntilIdle(viewer);

    assert.ok(viewer.data.length > 0, 'sample data should populate data');
    assert.deepEqual(host(viewer.presenceEvents), [], 'presenceEvents should reset to []');
    assert.deepEqual(host(viewer.currentTraits), {}, 'currentTraits should reset to {}');
    assert.ok(Array.isArray(viewer.setpointEvents), 'setpointEvents should be a readable array');
    assert.equal(consoleErrors(ctx).length, 0, 'sample load should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 5) Failed upload clears staging                                    */
/* ------------------------------------------------------------------ */

test('failed upload clears pending presence/trait staging slots', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Stage metadata from a Takeout folder into the pending slots.
    const input = await viewer.prepareFileListUploadInput(fullTakeoutFolderFiles());
    viewer.pendingPresenceEvents = input.presenceEvents;
    viewer.pendingTraits = input.traits;
    assert.ok(viewer.pendingPresenceEvents.length > 0, 'staging should hold presence events');
    assert.ok(Object.keys(viewer.pendingTraits).length > 0, 'staging should hold traits');

    // Force the failure path: a zero-byte file passes the files.length guard
    // but prepareUploadInput throws 'No readable files were found in your
    // upload.', hitting the catch block that clears the staging slots.
    await viewer.handleUploadFiles(makeFileList([makeFile('empty.jsonl', '')]), 'file');
    await settle(50);

    assert.deepEqual(host(viewer.pendingPresenceEvents), [], 'failed upload should clear pendingPresenceEvents');
    assert.deepEqual(host(viewer.pendingTraits), {}, 'failed upload should clear pendingTraits');
    assert.equal(viewer.isProcessing, false, 'failed upload should leave isProcessing false');
    assert.equal(consoleErrors(ctx).length, 0, 'failed upload should not log console errors');
});
/* ------------------------------------------------------------------ */
/* 8) Full dataset replace drops stale snapshot buckets                */
/* ------------------------------------------------------------------ */

test('full dataset replace drops snapshot buckets for traits absent from the new upload', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Full Takeout upload: HVAC + presence + all four trait buckets.
    await viewer.handleUploadFiles(makeFileList(fullTakeoutFolderFiles()), 'folder');
    await waitUntilIdle(viewer);

    assert.equal(viewer.data.length, 2, 'Takeout upload should populate data');
    assert.deepEqual(
        host(Object.keys(viewer.traitSnapshots).sort()),
        ['ecoModeState', 'setPointScheduleSettings', 'structureMode', 'targetTemperatureSettings'],
        'all four trait buckets should exist after the Takeout upload'
    );
    assert.equal(viewer.presenceEvents.length, 2);

    // Replace-mode upload: brand-new HVAC runtime + ONLY a new eco-mode trait
    // file. Buckets for traits absent from the new upload must be dropped.
    viewer.uploadMode = 'replace';
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', [
            hvacLine('2026-04-01T08:00:00', { indoor_temp: 19.9 }),
            hvacLine('2026-04-01T09:00:00', { indoor_temp: 20.2 })
        ].join('\n')),
        makeFile('EcoModeStateTrait.jsonl', JSON.stringify({
            log_time: '2026-04-01T10:00:00',
            entity_resource_id: 'DEVICE_A',
            payload: { eco: { mode: 'auto-eco', away_mode: 'eco' } }
        }))
    ]), 'file');
    await waitUntilIdle(viewer);

    // Data replaced with the new runtime records.
    assert.deepEqual(
        host(viewer.data.map(record => record.interval_start).sort()),
        ['2026-04-01T08:00:00', '2026-04-01T09:00:00'],
        'replace upload should swap in the new runtime records'
    );

    // Only the newly uploaded trait bucket survives; the other three are gone.
    assert.deepEqual(
        host(Object.keys(viewer.traitSnapshots).sort()),
        ['ecoModeState'],
        'replace upload should drop snapshot buckets absent from the new upload'
    );
    assert.equal(viewer.traitSnapshots.ecoModeState.entries.length, 1);
    assert.equal(viewer.traitSnapshots.ecoModeState.available, true);
    assert.equal(viewer.traitSnapshots.ecoModeState.stale, false);

    // Flat traits reflect only the surviving bucket.
    assert.deepEqual(
        host(viewer.currentTraits.ecoModeState),
        { eco: { mode: 'auto-eco', away_mode: 'eco' } }
    );
    assert.equal(viewer.currentTraits.targetTemperatureSettings, undefined, 'dropped trait must not survive in currentTraits');
    assert.equal(viewer.currentTraits.setPointScheduleSettings, undefined, 'dropped trait must not survive in currentTraits');
    assert.equal(viewer.currentTraits.structureMode, undefined, 'dropped trait must not survive in currentTraits');

    // Replace mode also resets presence (no presence file in the new upload).
    assert.deepEqual(host(viewer.presenceEvents), [], 'replace upload should clear presenceEvents');
    assert.equal(viewer.isProcessing, false);
    assert.equal(consoleErrors(ctx).length, 0, 'no console errors expected');
});

/* ------------------------------------------------------------------ */
/* 9) Metadata-only upload preserves data and merges snapshots         */
/* ------------------------------------------------------------------ */

test('metadata-only upload preserves loaded data and presence events while merging snapshots', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Full Takeout upload: HVAC + presence + all four trait buckets. The eco
    // trait file carries an explicit entity_resource_id/log_time so the merged
    // bucket exposes both entity ids below.
    const initialFiles = fullTakeoutFolderFiles().map(file => {
        if (file.name === 'EcoModeStateTrait.jsonl') {
            return makeFile('EcoModeStateTrait.jsonl', JSON.stringify({
                log_time: '2026-03-01T12:00:00',
                entity_resource_id: 'DEVICE_A',
                payload: { eco: { mode: 'manual-eco', away_mode: 'eco' } }
            }), { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' });
        }
        return file;
    });
    await viewer.handleUploadFiles(makeFileList(initialFiles), 'folder');
    await waitUntilIdle(viewer);

    const dataBefore = host(viewer.data.map(record => record.interval_start).sort());
    const presenceBefore = host(viewer.presenceEvents);
    assert.equal(viewer.data.length, 2);
    assert.equal(viewer.presenceEvents.length, 2);
    assert.deepEqual(
        host(Object.keys(viewer.traitSnapshots).sort()),
        ['ecoModeState', 'setPointScheduleSettings', 'structureMode', 'targetTemperatureSettings']
    );

    // Metadata-only upload: a new eco-mode snapshot (different entity/logTime,
    // so it merges as a second entry) plus a message-center file. No HVAC
    // runtime file, so the existing dataset must be preserved untouched.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('EcoModeStateTrait.jsonl', JSON.stringify({
            log_time: '2026-03-05T10:00:00',
            entity_resource_id: 'DEVICE_B',
            payload: { eco: { mode: 'manual-eco', away_mode: 'eco' } }
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' }),
        makeFile('user_message_center.jsonl', [
            JSON.stringify({ timestamp: '2026-03-05T11:00:00', key: 'filter_check', priority: 'high', params: { title: 'Check filter' } })
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/user/user_message_center.jsonl' })
    ]), 'file');
    await settle();

    // HVAC data and presence events untouched.
    assert.deepEqual(
        host(viewer.data.map(record => record.interval_start).sort()),
        dataBefore,
        'metadata-only upload should preserve the loaded HVAC records'
    );
    assert.equal(viewer.data.length, 2);
    assert.deepEqual(host(viewer.presenceEvents), presenceBefore, 'metadata-only upload should preserve presence events');

    // Snapshot buckets merged: all four survive, ecoModeState gains a second
    // entry (different entityResourceId + logTime identity).
    assert.deepEqual(
        host(Object.keys(viewer.traitSnapshots).sort()),
        ['ecoModeState', 'setPointScheduleSettings', 'structureMode', 'targetTemperatureSettings'],
        'metadata-only upload should keep every existing snapshot bucket'
    );
    const ecoBucket = viewer.traitSnapshots.ecoModeState;
    assert.equal(ecoBucket.entries.length, 2, 'new eco snapshot should merge alongside the existing one');
    assert.deepEqual(host(ecoBucket.entityResourceIds).sort(), ['DEVICE_A', 'DEVICE_B']);
    assert.equal(ecoBucket.latest.entityResourceId, 'DEVICE_B', 'newer log_time should win as latest');

    // Flat traits updated from the merged (latest) snapshot.
    assert.deepEqual(
        host(viewer.currentTraits.ecoModeState),
        { eco: { mode: 'manual-eco', away_mode: 'eco' } }
    );

    // Message-center entries added.
    assert.ok(Array.isArray(viewer.userMessages));
    assert.equal(viewer.userMessages.length, 1);
    assert.equal(viewer.userMessages[0].key, 'filter_check');

    assert.equal(viewer.isProcessing, false);
    assert.equal(consoleErrors(ctx).length, 0, 'metadata-only upload should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 10) Metadata-only patch with same-entity rows distinguished only   */
/*     by trait-specific payload timestamps                            */
/* ------------------------------------------------------------------ */

test('metadata-only patch retains both same-entity rows and latest follows payload timeOfAction', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Baseline: paired runtime + trait dataset (HVAC + a targetTemperature
    // trait file) so the session has loaded HVAC records and a trait snapshot
    // bucket before the metadata-only patch arrives.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', [
            hvacLine('2026-03-01T08:00:00', { indoor_temp: 21.5 }),
            hvacLine('2026-03-01T09:00:00', { indoor_temp: 21.8 })
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/HvacRuntime.jsonl' }),
        makeFile('TargetTemperatureSettingsTrait.jsonl',
            traitFileContent(TRAIT_PAYLOADS.targetTemperatureSettings),
            { webkitRelativePath: 'Takeout/Takeout/Nest/TargetTemperatureSettingsTrait.jsonl' })
    ]), 'folder');
    await waitUntilIdle(viewer);

    assert.equal(viewer.data.length, 2, 'baseline HVAC records should be loaded');
    const dataBefore = host(viewer.data.map(record => record.interval_start).sort());
    assert.ok(viewer.traitSnapshots.targetTemperatureSettings,
        'baseline trait snapshot bucket should exist');
    assert.equal(viewer.traitSnapshots.ecoModeState, undefined,
        'no ecoModeState bucket before the metadata-only patch');

    // Metadata-only trait upload: TWO rows for the SAME traitKey and SAME
    // entity_resource_id, NO log_time, but DIFFERENT trait-specific payload
    // timestamps (timeOfAction older vs newer) and different payload values.
    // No HVAC runtime file, so the loaded dataset must be preserved.
    const olderPayload = { eco: { mode: 'manual-eco', away_mode: 'eco' }, timeOfAction: '2026-03-02T09:00:00' };
    const newerPayload = { eco: { mode: 'auto-eco', away_mode: 'auto' }, timeOfAction: '2026-03-04T09:00:00' };
    await viewer.handleUploadFiles(makeFileList([
        makeFile('EcoModeStateTrait.jsonl', [
            JSON.stringify({ entity_resource_id: 'ENTITY_A', payload: olderPayload }),
            JSON.stringify({ entity_resource_id: 'ENTITY_A', payload: newerPayload })
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' })
    ]), 'file');
    await settle();

    // Both rows retained: same entity but distinct payload timestamps keep
    // them as separate entries (no log_time collapse).
    const ecoBucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(ecoBucket, 'ecoModeState bucket should survive the metadata-only patch');
    assert.equal(ecoBucket.entries.length, 2,
        'both same-entity rows should be retained when payload timestamps differ');

    // Latest = the newer payload-timestamped row.
    assert.ok(ecoBucket.latest, 'latest snapshot should be selected');
    assert.deepEqual(host(ecoBucket.latest.payload), newerPayload,
        'latest should be the row with the newer timeOfAction');

    // Flat traits reflect the newer payload.
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), newerPayload,
        'currentTraits should equal the newer payload');

    // Already-loaded HVAC data preserved untouched.
    assert.deepEqual(
        host(viewer.data.map(record => record.interval_start).sort()),
        dataBefore,
        'metadata-only patch should preserve the loaded HVAC records'
    );
    assert.equal(viewer.data.length, 2);

    assert.equal(viewer.isProcessing, false);
    assert.equal(consoleErrors(ctx).length, 0, 'metadata-only patch should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 11) Metadata-only trait uploads whose colliding rows differ only   */
/*     by envelope device_resource_id keep BOTH provenances           */
/* ------------------------------------------------------------------ */

test('metadata-only trait uploads with colliding rows keep both envelope device ids', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Two SEPARATE metadata-only trait uploads for the SAME prefixed trait
    // filename. Each carries one row with the same log_time and
    // entity_resource_id but a different envelope device_resource_id.
    // Identity-only dedupe would collapse these; provenance-aware dedupe
    // must retain both.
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

    await viewer.handleUploadFiles(makeFileList([
        makeFile('nest.trait.hvac.EcoModeStateTrait.jsonl', rowA,
            { webkitRelativePath: 'Takeout/Takeout/Nest/nest.trait.hvac.EcoModeStateTrait.jsonl' })
    ]), 'file');
    await settle();

    await viewer.handleUploadFiles(makeFileList([
        makeFile('nest.trait.hvac.EcoModeStateTrait.jsonl', rowB,
            { webkitRelativePath: 'Takeout/Takeout/Nest/nest.trait.hvac.EcoModeStateTrait.jsonl' })
    ]), 'file');
    await settle();

    const ecoBucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(ecoBucket, 'ecoModeState bucket should exist after the uploads');
    assert.equal(ecoBucket.entries.length, 2,
        'both colliding rows should survive as separate entries');

    const deviceIds = ecoBucket.entries
        .map(entry => entry.envelope && entry.envelope.device_resource_id)
        .sort();
    assert.deepEqual(host(deviceIds), ['DEVICE_A', 'DEVICE_B'],
        'both envelope device ids survive the merge');
    assert.ok(ecoBucket.latest, 'latest should be defined');

    assert.equal(viewer.isProcessing, false);
    assert.equal(consoleErrors(ctx).length, 0,
        'metadata-only uploads should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 12) Two separate metadata-only trait uploads of the same prefixed  */
/*     filename whose rows collide on log_time + entity_resource_id   */
/*     but differ by envelope device_resource_id keep BOTH entries    */
/* ------------------------------------------------------------------ */

test('two metadata-only trait uploads with colliding rows keep both envelope device ids', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Two SEPARATE metadata-only trait uploads (settling between them) of
    // the SAME prefixed trait filename. Row 1 and row 2 share log_time and
    // entity_resource_id but carry different envelope device_resource_id
    // values. The shared equivalence rule must retain both entries instead
    // of collapsing the second upload onto the first.
    const sharedTime = '2026-04-05T12:00:00Z';
    const traitFileName = 'nest.trait.hvac.EcoModeStateTrait.jsonl';
    const row1 = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        device_resource_id: 'DEVICE_A',
        payload: { ecoModeState: 'ECO', timeOfAction: sharedTime }
    });
    const row2 = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        device_resource_id: 'DEVICE_B',
        payload: { ecoModeState: 'ECO', timeOfAction: sharedTime }
    });

    await viewer.handleUploadFiles(makeFileList([
        makeFile(traitFileName, row1,
            { webkitRelativePath: 'Takeout/Takeout/Nest/' + traitFileName })
    ]), 'file');
    await settle();

    await viewer.handleUploadFiles(makeFileList([
        makeFile(traitFileName, row2,
            { webkitRelativePath: 'Takeout/Takeout/Nest/' + traitFileName })
    ]), 'file');
    await settle();

    const ecoBucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(ecoBucket, 'ecoModeState bucket should exist after the two uploads');
    assert.equal(ecoBucket.entries.length, 2,
        'both colliding rows should survive as separate entries');

    const deviceIds = ecoBucket.entries
        .map(entry => entry.envelope && entry.envelope.device_resource_id)
        .sort();
    assert.deepEqual(host(deviceIds), ['DEVICE_A', 'DEVICE_B'],
        'both envelope device ids survive on the retained entries');
    assert.ok(ecoBucket.latest, 'latest should be defined');

    assert.equal(viewer.isProcessing, false);
    assert.equal(consoleErrors(ctx).length, 0,
        'metadata-only uploads should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 12) Payload identifier provenance survives two metadata-only uploads */
/* ------------------------------------------------------------------ */

test('two metadata-only uploads of the same trait file keep payload-identifier-distinct rows through persist/restore', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Seed a runtime dataset so the session has data to preserve.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', hvacLine('2026-03-01T08:00:00'))
    ]), 'file');
    await waitUntilIdle(viewer);

    // Two metadata-only uploads of the SAME prefixed trait file. Both rows
    // share log_time + entity_resource_id; only the payload's identifier
    // value differs, so the payload-provenance digest must keep them apart.
    const sharedTime = '2026-04-05T12:00:00Z';
    const traitFileName = 'nest.trait.hvac.EcoModeStateTrait.jsonl';
    const rowA = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_SHARED',
        payload: { device_resource_id: 'DEVICE_ONE', ecoModeState: 'ECO' }
    });
    const rowB = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_SHARED',
        payload: { device_resource_id: 'DEVICE_TWO', ecoModeState: 'ECO' }
    });

    await viewer.handleUploadFiles(makeFileList([
        makeFile(traitFileName, rowA,
            { webkitRelativePath: 'Takeout/Takeout/Nest/' + traitFileName })
    ]), 'file');
    await settle();

    await viewer.handleUploadFiles(makeFileList([
        makeFile(traitFileName, rowB,
            { webkitRelativePath: 'Takeout/Takeout/Nest/' + traitFileName })
    ]), 'file');
    await settle();

    const ecoBucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(ecoBucket, 'ecoModeState bucket should exist after the two uploads');
    assert.equal(ecoBucket.entries.length, 2,
        'both payload-identifier rows survive as separate entries');
    const payloadIds = ecoBucket.entries
        .map(entry => entry.payload && entry.payload.device_resource_id)
        .sort();
    assert.deepEqual(host(payloadIds), ['DEVICE_ONE', 'DEVICE_TWO'],
        'both payload device ids survive on the retained entries');

    // Persist and restore into a fresh viewer: no post-restore collapse.
    await viewer.persistCurrentData();
    const storedPayload = ctx.localStorage.getItem(viewer.storageKey);
    assert.ok(storedPayload, 'persistCurrentData should store the session payload');

    const ctx2 = createContext();
    ctx2.localStorage.setItem(viewer.storageKey, storedPayload);
    const viewer2 = ctx2.createViewer();
    const restored = await waitUntilRestoreIdle(viewer2);
    assert.ok(restored, 'fresh viewer should restore the persisted payload');

    const restoredBucket = viewer2.traitSnapshots.ecoModeState;
    assert.ok(restoredBucket, 'restored session should keep the ecoModeState bucket');
    assert.equal(restoredBucket.entries.length, 2,
        'restored session retains both payload-identifier rows');
    const restoredIds = restoredBucket.entries
        .map(entry => entry.payload && entry.payload.device_resource_id)
        .sort();
    assert.deepEqual(host(restoredIds), ['DEVICE_ONE', 'DEVICE_TWO'],
        'both payload device ids survive the persist/restore round-trip');

    assert.equal(viewer.isProcessing, false);
    assert.equal(consoleErrors(ctx).length, 0,
        'metadata-only uploads should not log console errors');
    assert.equal(consoleErrors(ctx2).length, 0,
        'restore should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 13) Wrapped payload identifier provenance survives two uploads     */
/* ------------------------------------------------------------------ */

test('two metadata-only uploads with wrapped payload device ids keep both rows through persist/restore', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Seed a runtime dataset so the session has data to preserve.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', hvacLine('2026-03-01T08:00:00'))
    ]), 'file');
    await waitUntilIdle(viewer);

    // Two metadata-only uploads of the SAME prefixed trait file. Both rows
    // share log_time + entity_resource_id; only the wrapped payload device id
    // differs, so the payload-provenance digest must keep them apart.
    const sharedTime = '2026-04-05T12:00:00Z';
    const traitFileName = 'nest.trait.hvac.EcoModeStateTrait.jsonl';
    const rowA = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        payload: { deviceId: { value: 'sensor-a' }, ecoModeState: 'ECO' }
    });
    const rowB = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        payload: { deviceId: { value: 'sensor-b' }, ecoModeState: 'ECO' }
    });

    await viewer.handleUploadFiles(makeFileList([
        makeFile(traitFileName, rowA,
            { webkitRelativePath: 'Takeout/Takeout/Nest/' + traitFileName })
    ]), 'file');
    await settle();

    await viewer.handleUploadFiles(makeFileList([
        makeFile(traitFileName, rowB,
            { webkitRelativePath: 'Takeout/Takeout/Nest/' + traitFileName })
    ]), 'file');
    await settle();

    const ecoBucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(ecoBucket, 'ecoModeState bucket should exist after the two uploads');
    assert.equal(ecoBucket.entries.length, 2,
        'both wrapped-identifier rows survive as separate entries');
    const wrappedIds = ecoBucket.entries
        .map(entry => entry.payload && entry.payload.deviceId && entry.payload.deviceId.value)
        .sort();
    assert.deepEqual(host(wrappedIds), ['sensor-a', 'sensor-b'],
        'both wrapped device ids appear on the retained entries');
    assert.ok(ecoBucket.latest, 'latest should be defined');

    // Persist and restore into a fresh viewer: no post-restore collapse.
    await viewer.persistCurrentData();
    const storedPayload = ctx.localStorage.getItem(viewer.storageKey);
    assert.ok(storedPayload, 'persistCurrentData should store the session payload');

    const ctx2 = createContext();
    ctx2.localStorage.setItem(viewer.storageKey, storedPayload);
    const viewer2 = ctx2.createViewer();
    const restored = await waitUntilRestoreIdle(viewer2);
    assert.ok(restored, 'fresh viewer should restore the persisted payload');

    const restoredBucket = viewer2.traitSnapshots.ecoModeState;
    assert.ok(restoredBucket, 'restored session should keep the ecoModeState bucket');
    assert.equal(restoredBucket.entries.length, 2,
        'restored session retains both wrapped-identifier rows');
    const restoredIds = restoredBucket.entries
        .map(entry => entry.payload && entry.payload.deviceId && entry.payload.deviceId.value)
        .sort();
    assert.deepEqual(host(restoredIds), ['sensor-a', 'sensor-b'],
        'both wrapped device ids survive the persist/restore round-trip');

    assert.equal(viewer.isProcessing, false);
    assert.equal(consoleErrors(ctx).length, 0,
        'metadata-only uploads should not log console errors');
    assert.equal(consoleErrors(ctx2).length, 0,
        'restore should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 14) Out-of-order older trait uploads must not override the merged  */
/*     bucket's newer latest payload on either live merge path        */
/* ------------------------------------------------------------------ */

test('out-of-order older Eco snapshots keep the newer bucket latest payload on both live merge paths', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Seed a runtime dataset so the session has HVAC records before the
    // metadata-only uploads below.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', hvacLine('2026-04-20T08:00:00', { indoor_temp: 21.0 }))
    ]), 'file');
    await waitUntilIdle(viewer);

    const traitFileName = 'nest.trait.hvac.EcoModeStateTrait.jsonl';
    const newerPayload = { eco: { mode: 'NEWER_MODE', away_mode: 'eco' } };
    const olderPayload = { eco: { mode: 'OLDER_MODE', away_mode: 'eco' } };

    // (a) Newer Eco snapshot upload (metadata-only trait file).
    await viewer.handleUploadFiles(makeFileList([
        makeFile(traitFileName, JSON.stringify({
            log_time: '2026-05-10T12:00:00',
            entity_resource_id: 'ENTITY_A',
            payload: newerPayload
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/' + traitFileName })
    ]), 'file');
    await waitUntilIdle(viewer);

    const newerBucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(newerBucket, 'ecoModeState bucket should exist after the newer upload');
    assert.deepEqual(host(newerBucket.latest.payload), newerPayload,
        'latest should carry the newer payload after the newer upload');
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), newerPayload,
        'currentTraits should equal the newer payload after the newer upload');

    // (b) OLDER, non-stale Eco snapshot for the SAME entity, uploaded as a
    // metadata-only trait upload. The merged bucket's latest must stay the
    // newer payload and currentTraits must NOT take the older incoming one.
    await viewer.handleUploadFiles(makeFileList([
        makeFile(traitFileName, JSON.stringify({
            log_time: '2026-05-01T12:00:00',
            entity_resource_id: 'ENTITY_A',
            payload: olderPayload
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/' + traitFileName })
    ]), 'file');
    await settle();

    const bucketAfterOlder = viewer.traitSnapshots.ecoModeState;
    assert.ok(bucketAfterOlder, 'ecoModeState bucket should survive the older upload');
    assert.equal(bucketAfterOlder.entries.length, 2,
        'both the newer and older rows should be retained as separate entries');
    assert.deepEqual(host(bucketAfterOlder.latest.payload), newerPayload,
        'latest should still be the newer payload after the older upload');
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), newerPayload,
        'currentTraits should still equal the newer payload, not the older incoming one');

    // (c) The same through the full-upload Merge path: a full folder with a
    // runtime file + the OLDER trait row. The merged bucket latest must stay
    // the newer payload and currentTraits must not regress.
    viewer.uploadMode = 'merge';
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl',
            hvacLine('2026-05-20T08:00:00', { indoor_temp: 20.5 }),
            { webkitRelativePath: 'Takeout/Takeout/Nest/HvacRuntime.jsonl' }),
        makeFile(traitFileName, JSON.stringify({
            log_time: '2026-05-01T12:00:00',
            entity_resource_id: 'ENTITY_A',
            payload: olderPayload
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/' + traitFileName })
    ]), 'folder');
    await waitUntilIdle(viewer);

    assert.deepEqual(host(viewer.traitSnapshots.ecoModeState.latest.payload), newerPayload,
        'latest should still be the newer payload after the merge-mode full upload');
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), newerPayload,
        'currentTraits should still equal the newer payload after the merge-mode full upload');

    // (d) Persist and restore into a fresh viewer: the restored session must
    // carry the same newer latest payload and flat trait.
    await viewer.persistCurrentData();
    const storedPayload = ctx.localStorage.getItem(viewer.storageKey);
    assert.ok(storedPayload, 'persistCurrentData should store the session payload');

    const ctx2 = createContext();
    ctx2.localStorage.setItem(viewer.storageKey, storedPayload);
    const viewer2 = ctx2.createViewer();
    const restored = await waitUntilRestoreIdle(viewer2);
    assert.ok(restored, 'fresh viewer should restore the persisted payload');

    assert.deepEqual(host(viewer2.traitSnapshots.ecoModeState.latest.payload), newerPayload,
        'restored latest should still be the newer payload');
    assert.deepEqual(host(viewer2.currentTraits.ecoModeState), newerPayload,
        'restored currentTraits should still equal the newer payload');

    assert.equal(viewer.isProcessing, false);
    assert.equal(consoleErrors(ctx).length, 0, 'no console errors expected');
    assert.equal(consoleErrors(ctx2).length, 0, 'restore should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 15) Plural payload identifier provenance survives two metadata-only */
/*     uploads of the same prefixed trait file through persist/restore */
/* ------------------------------------------------------------------ */

test('two metadata-only uploads with plural payload device ids keep both rows through persist/restore', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    // Seed a runtime dataset so the session has data to preserve.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', hvacLine('2026-03-01T08:00:00'))
    ]), 'file');
    await waitUntilIdle(viewer);

    // Two metadata-only uploads of the SAME prefixed trait file. Both rows
    // share log_time + entity_resource_id; only the plural payload identifier
    // value differs, so the payload-provenance digest must keep them apart.
    const sharedTime = '2026-04-05T12:00:00Z';
    const traitFileName = 'nest.trait.hvac.EcoModeStateTrait.jsonl';
    const rowA = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        payload: { deviceIds: [{ value: 'sensor-a' }], ecoModeState: 'ECO' }
    });
    const rowB = JSON.stringify({
        log_time: sharedTime,
        entity_resource_id: 'ENTITY_A',
        payload: { deviceIds: [{ value: 'sensor-b' }], ecoModeState: 'ECO' }
    });

    await viewer.handleUploadFiles(makeFileList([
        makeFile(traitFileName, rowA,
            { webkitRelativePath: 'Takeout/Takeout/Nest/' + traitFileName })
    ]), 'file');
    await settle();

    await viewer.handleUploadFiles(makeFileList([
        makeFile(traitFileName, rowB,
            { webkitRelativePath: 'Takeout/Takeout/Nest/' + traitFileName })
    ]), 'file');
    await settle();

    const ecoBucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(ecoBucket, 'ecoModeState bucket should exist after the two uploads');
    assert.equal(ecoBucket.entries.length, 2,
        'both plural-identifier rows survive as separate entries');
    const wrappedIds = ecoBucket.entries
        .map(entry => entry.payload && entry.payload.deviceIds && entry.payload.deviceIds[0] && entry.payload.deviceIds[0].value)
        .sort();
    assert.deepEqual(host(wrappedIds), ['sensor-a', 'sensor-b'],
        'both wrapped device ids appear on the retained entries');
    assert.ok(ecoBucket.latest, 'latest should be defined');

    // Persist and restore into a fresh viewer: no post-restore collapse.
    await viewer.persistCurrentData();
    const storedPayload = ctx.localStorage.getItem(viewer.storageKey);
    assert.ok(storedPayload, 'persistCurrentData should store the session payload');

    const ctx2 = createContext();
    ctx2.localStorage.setItem(viewer.storageKey, storedPayload);
    const viewer2 = ctx2.createViewer();
    const restored = await waitUntilRestoreIdle(viewer2);
    assert.ok(restored, 'fresh viewer should restore the persisted payload');

    const restoredBucket = viewer2.traitSnapshots.ecoModeState;
    assert.ok(restoredBucket, 'restored session should keep the ecoModeState bucket');
    assert.equal(restoredBucket.entries.length, 2,
        'restored session retains both plural-identifier rows');
    const restoredIds = restoredBucket.entries
        .map(entry => entry.payload && entry.payload.deviceIds && entry.payload.deviceIds[0] && entry.payload.deviceIds[0].value)
        .sort();
    assert.deepEqual(host(restoredIds), ['sensor-a', 'sensor-b'],
        'both wrapped device ids survive the persist/restore round-trip');

    assert.equal(viewer.isProcessing, false);
    assert.equal(consoleErrors(ctx).length, 0,
        'metadata-only uploads should not log console errors');
    assert.equal(consoleErrors(ctx2).length, 0,
        'restore should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 16) merge_flat_traits_ignore_latest parity: unbucketed legacy flat  */
/*     keys pass through both live merge paths, a seeded legacy-only   */
/*     bucket keeps its legacy payload, and live state matches the     */
/*     restored state after persist + restore.                         */
/* ------------------------------------------------------------------ */

test('merge-path flat-trait parity: unbucketed passthrough, seeded legacy bucket, live/restore parity', async () => {
    const ctx = createContext();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');
    const PresenceUtils = ctx.PresenceUtils;
    assert.ok(PresenceUtils, 'PresenceUtils should be available in the harness');

    /* Synthesize every fixture inline: no repository dataset paths, no
     * hardcoded device ids. */
    const legacyFlatNote = 'legacy-note-value';
    const legacyEcoPayload = { eco: { mode: 'manual-eco', away_mode: 'eco' }, timeOfAction: '2026-02-01T08:00:00' };
    const freshEcoPayload = { eco: { mode: 'auto-eco', away_mode: 'auto' }, timeOfAction: '2026-06-01T09:00:00' };
    const diagnosticEcoPayload = {};

    /**
     * Fully-formed synthetic extension bucket with the same shape the real
     * parser/aggregator produces (entry + derived fields), built through the
     * real parseTraitSnapshotWithMeta so availability/stale/latest semantics
     * match production exactly.
     */
    function syntheticExtensionBucket(traitKey, payload, logTime) {
        const entry = PresenceUtils.parseTraitSnapshotWithMeta(
            JSON.stringify({ log_time: logTime, payload }),
            { traitKey, sourcePath: '' }
        );
        assert.ok(entry, `synthetic entry for ${traitKey} should parse`);
        return {
            traitKey,
            entries: [entry],
            sourcePaths: entry.sourcePath ? [entry.sourcePath] : [],
            entityResourceIds: entry.entityResourceId ? [entry.entityResourceId] : [],
            latest: entry,
            available: entry.available === true,
            stale: entry.stale === true,
            logTime: entry.logTime || null,
            actorRawMethod: entry.actorRawMethod || null,
            actorMethodLabel: entry.actorMethodLabel || 'Unknown',
            actorTimeOfAction: entry.actor && entry.actor.timeOfAction ? entry.actor.timeOfAction : null
        };
    }

    /* ---------------------------------------------------------------- */
    /* Seed a partial-extension v2 payload:                             */
    /*  - legacyFlatNote: scalar non-trait flat key with NO snapshot    */
    /*    bucket anywhere (unbucketed legacy flat key),                 */
    /*  - ecoModeState: valid legacy flat eco payload but NO            */
    /*    ecoModeState bucket in the traitSnapshots extension           */
    /*    (legacy-only bucket),                                         */
    /*  - structureMode: one real extension bucket (unrelated, kept).   */
    /* ---------------------------------------------------------------- */
    const seedData = persistedRecords(['2026-02-01T08:00:00Z']);
    const seedPayload = {
        version: 2,
        savedAt: '2026-02-02T00:00:00.000Z',
        recordCount: seedData.length,
        data: seedData,
        presenceEvents: [],
        encoding: 'json',
        currentTraits: {
            legacyFlatNote,
            ecoModeState: legacyEcoPayload,
            traitSnapshots: {
                structureMode: syntheticExtensionBucket('structureMode', TRAIT_PAYLOADS.structureMode, '2026-02-01T07:00:00')
            },
            traitSnapshotVersion: PresenceUtils.TRAIT_SNAPSHOT_PERSIST_VERSION
        }
    };
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', JSON.stringify(seedPayload));

    const viewer = ctx.createViewer();
    const restored = await waitUntilRestoreIdle(viewer);
    assert.ok(restored, 'seeded v2 payload should restore into an idle session');
    assert.equal(viewer.data.length, 1, 'restored record count should match the seeded payload');

    // Restore keeps the unbucketed legacy flat key verbatim and the legacy
    // eco payload (no bucket in the extension to override it).
    assert.equal(viewer.currentTraits.legacyFlatNote, legacyFlatNote,
        'restored session should keep the unbucketed legacy flat key');
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), legacyEcoPayload,
        'restored session should keep the legacy flat eco payload');
    assert.equal(viewer.traitSnapshots.ecoModeState, undefined,
        'seeded payload should not carry an ecoModeState bucket');

    /* ---------------------------------------------------------------- */
    /* (a) Unbucketed legacy flat key passthrough through the metadata  */
    /*     patch path: upload a fresh prefixed eco trait (metadata-only) */
    /*     and confirm the unbucketed key survives unchanged while the  */
    /*     fresh trait key is populated from its bucket latest payload. */
    /* ---------------------------------------------------------------- */
    const traitFileName = 'nest.trait.hvac.EcoModeStateTrait.jsonl';
    await viewer.handleUploadFiles(makeFileList([
        makeFile(traitFileName, JSON.stringify({
            log_time: '2026-06-01T09:00:00',
            payload: freshEcoPayload
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/' + traitFileName })
    ]), 'file');
    await settle();

    assert.equal(viewer.currentTraits.legacyFlatNote, legacyFlatNote,
        'unbucketed legacy flat key should pass through the metadata patch unchanged');
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), freshEcoPayload,
        'fresh eco trait should be populated from its bucket latest payload');
    assert.deepEqual(host(viewer.traitSnapshots.ecoModeState.latest.payload), freshEcoPayload,
        'ecoModeState bucket latest should carry the fresh payload');

    /* ---------------------------------------------------------------- */
    /* (b) Seeded legacy-only bucket preservation: the ecoModeState     */
    /*     bucket was absent before the upload; the merge path must     */
    /*     seed it from the live legacy flat trait so the legacy        */
    /*     payload survives as the bucket's latest payload. Upload a    */
    /*     metadata-only file carrying BOTH an OLDER fresh eco row      */
    /*     (whose pending flat payload must NOT win over the seeded     */
    /*     bucket's newer legacy latest) and an empty {} diagnostic eco */
    /*     row (retained as an entry but never exposed), then assert    */
    /*     the seeded bucket is available with the legacy payload.      */
    /* ---------------------------------------------------------------- */
    // Reset storage to the ORIGINAL seeded payload before creating the fresh
    // viewer: the metadata-only upload above auto-persisted the post-upload
    // session, and the seeded legacy-only scenario needs the pre-upload state
    // (no ecoModeState bucket) restored.
    ctx.localStorage.setItem('nestViewer.uploadedData.v1', JSON.stringify(seedPayload));
    const viewerB = ctx.createViewer();
    const restoredB = await waitUntilRestoreIdle(viewerB);
    assert.ok(restoredB, 'fresh viewer should restore the seeded payload');
    assert.equal(viewerB.traitSnapshots.ecoModeState, undefined,
        'fresh viewer should start without an ecoModeState bucket');

    // The older fresh row's payload timestamp (2026-01-15) is OLDER than the
    // legacy flat payload's timeOfAction (2026-02-01), so the seeded legacy
    // entry must stay the merged bucket's latest and the upload's own pending
    // flat payload must not win over it.
    const olderIncomingEcoPayload = { eco: { mode: 'OLDER_INCOMING', away_mode: 'eco' }, timeOfAction: '2026-01-15T12:00:00' };
    await viewerB.handleUploadFiles(makeFileList([
        makeFile(traitFileName, [
            JSON.stringify({
                log_time: '2026-01-15T12:00:00',
                payload: olderIncomingEcoPayload
            }),
            JSON.stringify({
                log_time: '2026-06-02T10:00:00',
                payload: diagnosticEcoPayload
            })
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/' + traitFileName })
    ]), 'file');
    await settle();

    const seededBucket = viewerB.traitSnapshots.ecoModeState;
    assert.ok(seededBucket, 'ecoModeState bucket should be seeded from the legacy flat trait');
    assert.equal(seededBucket.available, true, 'seeded legacy-only bucket should be available');
    assert.equal(seededBucket.entries.length, 3,
        'seeded legacy entry + older incoming row + diagnostic row all retained');
    assert.deepEqual(host(seededBucket.latest.payload), legacyEcoPayload,
        'seeded bucket latest should equal the legacy flat payload');
    assert.deepEqual(host(viewerB.currentTraits.ecoModeState), legacyEcoPayload,
        'currentTraits.ecoModeState should still deep-equal the legacy flat payload');
    assert.notDeepEqual(host(viewerB.currentTraits.ecoModeState), olderIncomingEcoPayload,
        'the older incoming pending flat payload must not override the bucket latest');
    assert.equal(viewerB.currentTraits.legacyFlatNote, legacyFlatNote,
        'unbucketed legacy flat key should survive the second merge path too');

    /* ---------------------------------------------------------------- */
    /* (c) Both maps before and after reload: persist the live session  */
    /*     and restore it into a fresh viewer; every trait key present  */
    /*     in the live currentTraits must deep-equal the restored       */
    /*     currentTraits value AND the restored bucket latest payload,  */
    /*     and unavailable/stale keys must be absent from both.         */
    /* ---------------------------------------------------------------- */
    await viewerB.persistCurrentData();
    const storedPayload = ctx.localStorage.getItem(viewerB.storageKey);
    assert.ok(storedPayload, 'persistCurrentData should store the session payload');

    const ctx2 = createContext();
    ctx2.localStorage.setItem(viewerB.storageKey, storedPayload);
    const viewer2 = ctx2.createViewer();
    const restored2 = await waitUntilRestoreIdle(viewer2);
    assert.ok(restored2, 'fresh viewer should restore the persisted payload');

    const liveTraitKeys = Object.keys(viewerB.currentTraits);
    assert.ok(liveTraitKeys.length > 0, 'live session should carry trait keys');
    for (const traitKey of liveTraitKeys) {
        const liveValue = viewerB.currentTraits[traitKey];
        assert.deepEqual(host(viewer2.currentTraits[traitKey]), host(liveValue),
            `restored currentTraits.${traitKey} should deep-equal the live value`);
        const liveBucket = viewerB.traitSnapshots[traitKey];
        const restoredBucket = viewer2.traitSnapshots[traitKey];
        if (liveBucket && liveBucket.available === true && liveBucket.stale !== true) {
            assert.ok(restoredBucket, `restored session should keep the ${traitKey} bucket`);
            assert.deepEqual(host(restoredBucket.latest.payload), host(liveBucket.latest.payload),
                `restored ${traitKey} bucket latest should deep-equal the live bucket latest`);
            assert.deepEqual(host(liveValue), host(liveBucket.latest.payload),
                `live currentTraits.${traitKey} should deep-equal the live bucket latest payload`);
        }
    }
    // The legacy-only eco bucket survived the round-trip with its legacy
    // payload on BOTH maps.
    assert.deepEqual(host(viewer2.currentTraits.ecoModeState), legacyEcoPayload,
        'restored currentTraits.ecoModeState should equal the legacy flat payload');
    assert.deepEqual(host(viewer2.traitSnapshots.ecoModeState.latest.payload), legacyEcoPayload,
        'restored ecoModeState bucket latest should equal the legacy flat payload');
    assert.equal(viewer2.currentTraits.legacyFlatNote, legacyFlatNote,
        'restored session should keep the unbucketed legacy flat key');

    /* ---------------------------------------------------------------- */
    /* (d) Zero console errors in every context.                        */
    /* ---------------------------------------------------------------- */
    assert.equal(viewer.isProcessing, false);
    assert.equal(viewerB.isProcessing, false);
    assert.equal(viewer2.isProcessing, false);
    assert.equal(consoleErrors(ctx).length, 0, 'no console errors expected in the primary context');
    assert.equal(consoleErrors(ctx2).length, 0, 'no console errors expected in the restore context');
});

/* ------------------------------------------------------------------ */
/* 17) snapshot_dedupe_ignores_payload_timestamp: legacy simplified    */
/*     'ecomodestatetrait.jsonl' metadata-only uploads with no log_time */
/*     and no payload timestamp must retain BOTH same-device rows      */
/*     (dedupe ignores payload timestamps), an exact re-upload is      */
/*     idempotent, and both entries survive persist/restore.           */
/* ------------------------------------------------------------------ */

test('legacy simplified ecomodestatetrait.jsonl metadata-only uploads keep both timestamp-free rows, re-upload is idempotent, and persist/restore survives', async () => {
    const ctx = createContext();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');
    const viewer = ctx.createViewer();

    /* Seed a runtime dataset with a full folder upload so the session has
     * loaded runtime data before the metadata-only trait uploads. */
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl',
            hvacLine('2026-03-01T08:00:00', { indoor_temp: 21.5 }),
            { webkitRelativePath: 'Takeout/Takeout/Nest/HvacRuntime.jsonl' })
    ]), 'folder');
    await waitUntilIdle(viewer);

    assert.equal(viewer.data.length, 1, 'seeded runtime dataset should be loaded');
    const dataBefore = host(viewer.data.map(record => record.interval_start));

    /* Two SEPARATE metadata-only trait uploads of the SAME legacy simplified
     * filename. Both rows are wrapped rows for the SAME device with NO
     * log_time and NO payload timestamp; only the payload mode differs.
     * The nested webkitRelativePath is identical for both uploads so
     * sourcePath matches. */
    const legacyTraitFileName = 'ecomodestatetrait.jsonl';
    const legacyTraitPath = 'Takeout/Nest/' + legacyTraitFileName;
    const manualRow = JSON.stringify({
        entity_resource_id: 'ENTITY_A',
        payload: { ecoModeState: 'MANUAL' }
    });
    const ecoRow = JSON.stringify({
        entity_resource_id: 'ENTITY_A',
        payload: { ecoModeState: 'ECO' }
    });

    await viewer.handleUploadFiles(makeFileList([
        makeFile(legacyTraitFileName, manualRow, { webkitRelativePath: legacyTraitPath })
    ]), 'file');
    await waitUntilIdle(viewer);

    await viewer.handleUploadFiles(makeFileList([
        makeFile(legacyTraitFileName, ecoRow, { webkitRelativePath: legacyTraitPath })
    ]), 'file');
    await waitUntilIdle(viewer);

    /* Both payloads retained as separate entries: the earlier 'MANUAL' one
     * is NOT discarded even though neither row carries a log_time or a
     * payload timestamp (dedupe ignores payload timestamps). */
    const ecoBucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(ecoBucket, 'ecoModeState bucket should exist after the two uploads');
    assert.equal(ecoBucket.entries.length, 2,
        'both timestamp-free same-device rows should be retained as separate entries');
    const retainedModes = ecoBucket.entries
        .map(entry => entry.payload && entry.payload.ecoModeState)
        .sort();
    assert.deepEqual(host(retainedModes), ['ECO', 'MANUAL'],
        'both retained payloads carry the MANUAL and ECO modes');

    /* Tie-breaker: the later upload wins as latest. */
    assert.deepEqual(host(ecoBucket.latest.payload), { ecoModeState: 'ECO' },
        'latest payload should be the later-uploaded ECO row');
    assert.equal(ecoBucket.latest.payload.ecoModeState, 'ECO',
        'latest payload ecoModeState should be ECO');

    /* Flat traits reflect the latest payload. */
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), { ecoModeState: 'ECO' },
        'currentTraits.ecoModeState should deep-equal the latest payload');

    /* Metadata-only uploads must not wipe the runtime records. */
    assert.deepEqual(
        host(viewer.data.map(record => record.interval_start)),
        dataBefore,
        'metadata-only uploads should preserve the loaded HVAC records'
    );
    assert.equal(viewer.data.length, 1);
    assert.equal(viewer.isProcessing, false);
    assert.equal(consoleErrors(ctx).length, 0,
        'metadata-only uploads should not log console errors');

    /* Exact re-upload idempotence: a THIRD metadata-only upload of the
     * identical row 2 file must not add or change any entry. */
    await viewer.handleUploadFiles(makeFileList([
        makeFile(legacyTraitFileName, ecoRow, { webkitRelativePath: legacyTraitPath })
    ]), 'file');
    await waitUntilIdle(viewer);

    assert.equal(viewer.traitSnapshots.ecoModeState.entries.length, 2,
        'exact re-upload should be idempotent (entries.length unchanged at 2)');
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), { ecoModeState: 'ECO' },
        'currentTraits.ecoModeState should be unchanged after the exact re-upload');
    assert.equal(consoleErrors(ctx).length, 0,
        'exact re-upload should not log console errors');

    /* Reload persistence: persist the live session, read the stored payload
     * from the harness storage stub into a fresh ctx, and restore into a
     * fresh viewer. */
    await viewer.persistCurrentData();
    const storedPayload = ctx.localStorage.getItem(viewer.storageKey);
    assert.ok(storedPayload, 'persistCurrentData should store the session payload');

    const ctx2 = createContext();
    ctx2.localStorage.setItem(viewer.storageKey, storedPayload);
    const viewer2 = ctx2.createViewer();
    const restored = await waitUntilRestoreIdle(viewer2);
    assert.ok(restored, 'fresh viewer should restore the persisted payload');

    const restoredBucket = viewer2.traitSnapshots.ecoModeState;
    assert.ok(restoredBucket, 'restored session should keep the ecoModeState bucket');
    assert.equal(restoredBucket.entries.length, 2,
        'restored session retains both timestamp-free rows');
    const restoredModes = restoredBucket.entries
        .map(entry => entry.payload && entry.payload.ecoModeState)
        .sort();
    assert.deepEqual(host(restoredModes), ['ECO', 'MANUAL'],
        'both MANUAL and ECO payloads survive the persist/restore round-trip');
    assert.deepEqual(host(restoredBucket.latest.payload), { ecoModeState: 'ECO' },
        'restored latest payload should deep-equal { ecoModeState: ECO }');
    assert.deepEqual(host(viewer2.currentTraits.ecoModeState), { ecoModeState: 'ECO' },
        'restored currentTraits.ecoModeState should deep-equal the latest payload');
    assert.equal(viewer2.data.length, viewer.data.length,
        'restored runtime data length should match the live session');

    assert.equal(viewer.isProcessing, false);
    assert.equal(viewer2.isProcessing, false);
    assert.equal(consoleErrors(ctx).length, 0,
        'no console errors expected in the primary context');
    assert.equal(consoleErrors(ctx2).length, 0,
        'restore should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 18) Replace-mode resets trait snapshot metadata and refreshes      */
/*     informational panels                                            */
/* ------------------------------------------------------------------ */

test('replace-mode upload resets prior trait snapshot metadata and refreshes informational panels', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    const oldSentinel = 'OLD_TRAIT_SENTINEL';
    const newSentinel = 'NEW_TRAIT_SENTINEL';

    // Full Takeout upload where every trait payload carries a unique old
    // sentinel, so any stale snapshot/panel content is detectable below.
    const oldFiles = fullTakeoutFolderFiles().map(file => {
        if (!/Trait\.jsonl$/.test(file.name)) return file;
        const parsed = JSON.parse(file._text);
        const payload = Object.assign({}, parsed.payload, { payload_sentinel: oldSentinel });
        return makeFile(file.name, traitFileContent(payload), {
            webkitRelativePath: file.webkitRelativePath
        });
    });
    await viewer.handleUploadFiles(makeFileList(oldFiles), 'folder');
    await waitUntilIdle(viewer);

    assert.deepEqual(
        host(Object.keys(viewer.traitSnapshots).sort()),
        ['ecoModeState', 'setPointScheduleSettings', 'structureMode', 'targetTemperatureSettings'],
        'baseline Takeout upload should populate all four trait buckets'
    );
    assert.ok(
        JSON.stringify(host(viewer.currentTraits)).includes(oldSentinel),
        'baseline currentTraits should carry the old trait sentinel'
    );

    // Snapshot the informational panels before the replace so refresh wiring
    // is proven to exist and a pre-replace model is recorded.
    assert.equal(typeof viewer.refreshInformationalPanels, 'function',
        'viewer should expose the informational panel refresh hook');
    const beforePanels = viewer.refreshInformationalPanels();
    assert.ok(beforePanels && typeof beforePanels === 'object',
        'refreshInformationalPanels should return a panel model object');
    const beforePanelModels = {
        deviceHealth: host(viewer.deviceHealthPanel),
        maintenance: host(viewer.maintenancePanel),
        rcs: host(viewer.rcsPanel),
        utilityProgram: host(viewer.utilityProgramPanel)
    };
    for (const key of ['deviceHealth', 'maintenance', 'rcs', 'utilityProgram']) {
        assert.ok(beforePanelModels[key] && typeof beforePanelModels[key] === 'object',
            `baseline ${key} panel model should exist before replace`);
    }

    // Replace-mode upload: new HVAC runtime plus ONLY a single new
    // EcoModeState trait file with a new sentinel payload.
    viewer.uploadMode = 'replace';
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', [
            hvacLine('2026-04-01T08:00:00', { indoor_temp: 19.9 }),
            hvacLine('2026-04-01T09:00:00', { indoor_temp: 20.2 })
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/HvacRuntime.jsonl' }),
        makeFile('EcoModeStateTrait.jsonl', JSON.stringify({
            log_time: '2026-04-01T10:00:00',
            entity_resource_id: 'DEVICE_NEW',
            payload: { eco: { mode: 'auto-eco', away_mode: 'eco' }, payload_sentinel: newSentinel }
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' })
    ]), 'file');
    await waitUntilIdle(viewer);

    // Trait snapshot buckets collapse to the newly uploaded trait only, with
    // clean availability/staleness and new entity metadata.
    assert.deepEqual(
        host(Object.keys(viewer.traitSnapshots)),
        ['ecoModeState'],
        'replace-mode upload should collapse trait snapshots to the new trait'
    );
    const bucket = viewer.traitSnapshots.ecoModeState;
    assert.equal(bucket.entries.length, 1, 'new bucket should hold exactly one entry');
    assert.equal(bucket.available, true, 'surviving bucket should be available');
    assert.equal(bucket.stale, false, 'surviving bucket should not be stale');
    assert.deepEqual(host(bucket.entityResourceIds), ['DEVICE_NEW'],
        'surviving bucket should retain only the new entity metadata');

    const afterTraitsJson = JSON.stringify(host(viewer.currentTraits));
    assert.ok(afterTraitsJson.includes(newSentinel),
        'currentTraits should carry the new trait sentinel after replace');
    assert.ok(!afterTraitsJson.includes(oldSentinel),
        'dropped dataset old trait sentinel must not survive in currentTraits');
    assert.deepEqual(
        host(viewer.currentTraits.ecoModeState),
        { eco: { mode: 'auto-eco', away_mode: 'eco' }, payload_sentinel: newSentinel },
        'currentTraits.ecoModeState should equal the new payload'
    );

    // Refresh the informational panels after the replace; every panel model
    // must be rebuilt without the dropped dataset sentinel.
    const refreshedPanels = viewer.refreshInformationalPanels();
    assert.ok(refreshedPanels && typeof refreshedPanels === 'object',
        'refreshInformationalPanels should return panel models after replace');
    const panelModels = {
        deviceHealth: viewer.deviceHealthPanel,
        maintenance: viewer.maintenancePanel,
        rcs: viewer.rcsPanel,
        utilityProgram: viewer.utilityProgramPanel
    };
    for (const key of ['deviceHealth', 'maintenance', 'rcs', 'utilityProgram']) {
        const model = panelModels[key];
        assert.ok(model && typeof model === 'object',
            `${key} informational panel should render after replace`);
        const serialized = JSON.stringify(host(model));
        assert.ok(!serialized.includes(oldSentinel),
            `${key} informational panel must not retain the dropped dataset sentinel`);
    }

    assert.equal(viewer.isProcessing, false);
    assert.equal(consoleErrors(ctx).length, 0, 'replace-mode upload should not log console errors');
});

/* ------------------------------------------------------------------ */
/* 19) Merge-mode updates matching trait key while preserving source  */
/*     availability/entity metadata and informational panels           */
/* ------------------------------------------------------------------ */

test('merge-mode upload updates a matching trait key while preserving source availability and entity metadata, and informational panels still render', async () => {
    const ctx = createContext();
    const viewer = ctx.createViewer();

    const olderPayload = { eco: { mode: 'manual-eco', away_mode: 'eco' } };
    const newerPayload = { eco: { mode: 'auto-eco', away_mode: 'eco' } };
    const basePath = 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl';
    const mergePath = 'Takeout/Takeout/Nest/merge/EcoModeStateTrait.jsonl';

    // Baseline: HVAC runtime + one EcoModeState trait with explicit entity and
    // log_time metadata.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', [
            hvacLine('2026-03-01T08:00:00', { indoor_temp: 21.5 }),
            hvacLine('2026-03-01T09:00:00', { indoor_temp: 21.8 })
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/HvacRuntime.jsonl' }),
        makeFile('EcoModeStateTrait.jsonl', JSON.stringify({
            log_time: '2026-03-01T12:00:00',
            entity_resource_id: 'DEVICE_A',
            payload: olderPayload
        }), { webkitRelativePath: basePath })
    ]), 'folder');
    await waitUntilIdle(viewer);

    assert.equal(viewer.traitSnapshots.ecoModeState.available, true,
        'baseline ecoModeState bucket should be available');
    assert.equal(viewer.traitSnapshots.ecoModeState.stale, false,
        'baseline ecoModeState bucket should not be stale');
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), olderPayload,
        'baseline currentTraits.ecoModeState should equal the original payload');

    // Merge-mode upload: second EcoModeState trait for a different entity and
    // newer log_time with a changed payload.
    viewer.uploadMode = 'merge';
    await viewer.handleUploadFiles(makeFileList([
        makeFile('EcoModeStateTrait.jsonl', JSON.stringify({
            log_time: '2026-03-05T10:00:00',
            entity_resource_id: 'DEVICE_B',
            payload: newerPayload
        }), { webkitRelativePath: mergePath })
    ]), 'file');
    await settle();
    await waitUntilIdle(viewer);

    const bucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(bucket, 'ecoModeState bucket should survive the merge upload');
    assert.equal(bucket.entries.length, 2,
        'merge upload should retain both entries on the matching trait key');
    assert.equal(bucket.available, true, 'merged bucket should remain available');
    assert.equal(bucket.stale, false, 'merged bucket should remain not stale');
    assert.deepEqual(host(bucket.entityResourceIds).sort(), ['DEVICE_A', 'DEVICE_B'],
        'merged bucket should preserve both entity resource ids');
    assert.deepEqual(host(bucket.sourcePaths).sort(), [basePath, mergePath].sort(),
        'merged bucket should preserve both source paths');
    assert.ok(bucket.entries.every(entry => entry.available === true),
        'both merged entries should retain available source metadata');
    assert.equal(bucket.latest.entityResourceId, 'DEVICE_B',
        'newer log_time entry should be the merged bucket latest');
    assert.deepEqual(host(bucket.latest.payload), newerPayload,
        'merged bucket latest payload should equal the newer payload');
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), newerPayload,
        'currentTraits.ecoModeState should reflect the newer merged payload');
    assert.equal(viewer.isProcessing, false);

    // Informational panels still render after the merge and every stored panel
    // model round-trips through host(...) as a serializable object.
    assert.equal(typeof viewer.refreshInformationalPanels, 'function',
        'viewer should expose the informational panel refresh hook');
    const refreshedPanels = viewer.refreshInformationalPanels();
    assert.ok(refreshedPanels && typeof refreshedPanels === 'object',
        'refreshInformationalPanels should return panel models after merge');
    for (const key of ['deviceHealth', 'maintenance', 'rcs', 'utilityProgram']) {
        assert.ok(refreshedPanels[key] && typeof refreshedPanels[key] === 'object',
            `${key} panel should render after the merge`);
    }
    const panelModels = {
        deviceHealth: viewer.deviceHealthPanel,
        maintenance: viewer.maintenancePanel,
        rcs: viewer.rcsPanel,
        utilityProgram: viewer.utilityProgramPanel
    };
    for (const key of ['deviceHealth', 'maintenance', 'rcs', 'utilityProgram']) {
        const model = panelModels[key];
        assert.ok(model && typeof model === 'object',
            `stored ${key} panel should remain a non-null object after merge`);
        const roundTripped = host(model);
        assert.ok(roundTripped && typeof roundTripped === 'object' && !Array.isArray(roundTripped),
            `${key} panel should round-trip through host(...) as an object`);
    }

    assert.equal(consoleErrors(ctx).length, 0, 'merge-mode upload should not log console errors');
});
