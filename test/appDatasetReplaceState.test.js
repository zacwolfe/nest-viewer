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
function hvacOnlyFiles(intervalStart = '2026-04-01T08:00:00') {
    return makeFileList([
        makeFile('HvacRuntime.jsonl', [
            hvacLine(intervalStart, { indoor_temp: 19.9 }),
            hvacLine('2026-04-01T09:00:00', { indoor_temp: 20.2 })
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
 * The harness leaves Worker undefined, so the constructor's auto-restore runs
 * restorePersistedData() -> prepareChartData(), which is a no-op without a
 * worker and leaves isProcessing/restoringFromStorage set. In a real browser
 * the worker pipeline would clear those flags; here we drive the same
 * non-worker fallback pipeline (which also resets restoringFromStorage via
 * persistCurrentData) so a subsequent upload is not short-circuited by the
 * isProcessing guard.
 */
async function finishRestorePipeline(viewer) {
    const restored = await waitFor(() => viewer.data.length > 0, 10000);
    if (!restored) return false;
    viewer.prepareChartDataFallback();
    await waitUntilIdle(viewer);
    return !viewer.isProcessing && !viewer.restoringFromStorage;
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
    // Drive the non-worker fallback pipeline to clear isProcessing so the
    // subsequent upload is not short-circuited (see finishRestorePipeline).
    const restored = await finishRestorePipeline(viewer);
    assert.ok(restored, `v2 restore should populate data and finish (data=${viewer.data.length}, isProcessing=${viewer.isProcessing})`);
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

    // Merge mode must NOT reset: existing presence/traits survive.
    viewer.uploadMode = 'merge';
    await viewer.handleUploadFiles(hvacOnlyFiles(), 'file');
    await waitUntilIdle(viewer);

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