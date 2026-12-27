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