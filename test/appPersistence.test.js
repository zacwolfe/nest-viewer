/**
 * Regression tests for v2 persist/restore round-trip, lazy setpointEvents
 * recomputation, and HvacRuntime_demo.jsonl compatibility.
 *
 * Uses the VM-sandbox harness (test/helpers/appHarness.js) to run the real
 * committed presenceUtils.js + app.js without a browser.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createAppContext, makeFile, makeFileList } = require('./helpers/appHarness');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEMO_FILE = path.join(REPO_ROOT, 'HvacRuntime_demo.jsonl');

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function makeRecord(overrides = {}) {
    const intervalStart = overrides.interval_start || '2025-01-01T00:00:00Z';
    return Object.assign({
        interval_start: intervalStart,
        timestamp: new Date(intervalStart),
        heating_target: 20,
        cooling_target: 24,
        sched_heating_target: 20,
        sched_cooling_target: 24,
        indoor_temp: 21,
        outdoor_temp: 12,
        indoor_humidity: 45,
        heating_time: 300,
        cooling_time: 0,
        auto_away_time: 0,
        manual_away_time: 0,
    }, overrides);
}

function makeViewer(options = {}) {
    const ctx = createAppContext(options);
    assert.equal(ctx.bootError, null, 'app.js should boot without error');
    const viewer = ctx.createViewer();
    return { ctx, viewer };
}

function isIsoString(value) {
    return typeof value === 'string' &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value) &&
        !Number.isNaN(Date.parse(value));
}

/** Minimal Chart.js constructor stub so the chart pipeline can run headless. */
function installChartStub(ctx) {
    ctx.sandbox.Chart = class ChartStub {
        constructor() {
            this.ctx = {};
            this.chartArea = { top: 0, bottom: 0, left: 0, right: 0 };
            this.scales = {
                x: { getPixelForValue: () => 0 },
                y: { getPixelForValue: () => 0 },
            };
        }
        destroy() {}
        update() {}
    };
}

/** Minimal Worker stub: records postMessage payloads, never auto-responds. */
function installWorkerStub(ctx) {
    ctx.sandbox.Worker = class WorkerStub {
        constructor(url) {
            this.url = url;
            this.onmessage = null;
            this.onerror = null;
            this.messages = [];
        }
        postMessage(message) {
            this.messages.push(message);
        }
        terminate() {}
    };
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

/* ------------------------------------------------------------------ */
/* 1) buildPersistPayload() shape                                     */
/* ------------------------------------------------------------------ */

test('buildPersistPayload() emits a v2 JSON payload with ISO timestamps', async () => {
    const { viewer } = makeViewer();

    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', heating_target: 21 }),
    ];
    viewer.presenceEvents = [{ timestampMs: Date.parse('2025-01-01T00:00:00Z'), structureMode: 'home' }];
    viewer.currentTraits = { home_occupancy: true };

    const payloadStr = await viewer.buildPersistPayload();
    assert.equal(typeof payloadStr, 'string');

    const parsed = JSON.parse(payloadStr);
    assert.equal(parsed.version, 2);
    assert.ok(Array.isArray(parsed.presenceEvents), 'presenceEvents should be an array');
    assert.equal(parsed.presenceEvents.length, 1);
    assert.ok(parsed.currentTraits && typeof parsed.currentTraits === 'object' && !Array.isArray(parsed.currentTraits),
        'currentTraits should be an object');
    assert.equal(parsed.currentTraits.home_occupancy, true);
    assert.equal(parsed.recordCount, viewer.data.length);
    assert.equal(parsed.encoding, 'json', 'harness has no CompressionStream, so encoding must be json');
    assert.ok(Array.isArray(parsed.data), 'data should be an array');
    assert.equal(parsed.data.length, viewer.data.length);
    for (const record of parsed.data) {
        assert.ok(isIsoString(record.timestamp),
            `record timestamp should be an ISO string, got ${JSON.stringify(record.timestamp)}`);
    }
});

/* ------------------------------------------------------------------ */
/* 2) persistCurrentData() writes under storageKey, skips empty data  */
/* ------------------------------------------------------------------ */

test('persistCurrentData() writes the v2 payload under viewer.storageKey', async () => {
    const { ctx, viewer } = makeViewer();

    viewer.data = [
        makeRecord({ interval_start: '2025-02-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-02-01T00:15:00Z', heating_target: 19 }),
    ];
    viewer.presenceEvents = [];
    viewer.currentTraits = { away_temp: 16 };

    await viewer.persistCurrentData();

    const stored = ctx.localStorage.getItem(viewer.storageKey);
    assert.ok(stored, 'payload should be written under viewer.storageKey');
    const parsed = JSON.parse(stored);
    assert.equal(parsed.version, 2);
    assert.equal(parsed.recordCount, 2);
    assert.equal(parsed.encoding, 'json');
});

test('persistCurrentData() does NOT write when viewer.data is empty', async () => {
    const { ctx, viewer } = makeViewer();

    assert.equal(viewer.data.length, 0);
    await viewer.persistCurrentData();

    assert.equal(ctx.localStorage.getItem(viewer.storageKey), null,
        'nothing should be persisted for empty data');
});

/* ------------------------------------------------------------------ */
/* 3) restorePersistedData() round-trip                               */
/* ------------------------------------------------------------------ */

test('restorePersistedData() revives Dates, restores presence state, and clears the processing flag', async () => {
    // Build a v2 payload through the real serializer path.
    const { viewer: sourceViewer } = makeViewer();
    sourceViewer.data = [
        makeRecord({ interval_start: '2025-03-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-03-01T00:15:00Z', heating_target: 22 }),
    ];
    sourceViewer.presenceEvents = [{ timestampMs: Date.parse('2025-03-01T00:00:00Z'), structureMode: 'away' }];
    sourceViewer.currentTraits = { home_occupancy: false };
    const payloadStr = await sourceViewer.buildPersistPayload();

    // Fresh viewer with Worker/Chart stubs: the committed restore path hands
    // chart preparation to the worker, which later clears the processing flag
    // once the chart pipeline finishes.
    const { ctx, viewer } = makeViewer();
    installWorkerStub(ctx);
    installChartStub(ctx);
    const freshViewer = ctx.createViewer();
    assert.equal(freshViewer.isProcessing, false, 'fresh viewer starts idle');

    ctx.localStorage.setItem(freshViewer.storageKey, payloadStr);
    await freshViewer.restorePersistedData();

    // Data + presence state restored, timestamps revived as Dates.
    assert.ok(freshViewer.data.length > 0, 'viewer.data should be restored');
    for (const record of freshViewer.data) {
        assert.ok(record.timestamp instanceof Date, 'timestamp should be revived as a Date');
        assert.ok(!Number.isNaN(record.timestamp.getTime()), 'restored Date should be valid');
    }
    assert.ok(Array.isArray(freshViewer.presenceEvents), 'presenceEvents should be restored');
    assert.equal(freshViewer.presenceEvents.length, 1);
    assert.equal(freshViewer.presenceEvents[0].structureMode, 'away');
    assert.ok(freshViewer.currentTraits && typeof freshViewer.currentTraits === 'object');
    assert.equal(freshViewer.currentTraits.home_occupancy, false);
    assert.ok(Array.isArray(freshViewer.setpointEvents), 'setpointEvents should be an array after restore');

    // The restore path sets isProcessing while it works; with a worker
    // attached it delegates chart preparation to the worker. Simulate the
    // worker finishing chart data so the pipeline can complete and clear the
    // processing flag.
    assert.ok(freshViewer.dataWorker, 'worker should be available for chart preparation');
    freshViewer.handleWorkerMessage({ type: 'chartDataReady', data: [] });

    const cleared = await waitFor(() => freshViewer.isProcessing === false, 5000);
    assert.ok(cleared, 'isProcessing should be cleared once the restore pipeline completes');
});

/* ------------------------------------------------------------------ */
/* 4) Lazy setpointEvents recomputation                               */
/* ------------------------------------------------------------------ */

test('setpointEvents recomputes when viewer.data is replaced with a new array', () => {
    const { viewer } = makeViewer();

    viewer.data = [
        makeRecord({ interval_start: '2025-04-01T00:00:00Z', heating_target: 20 }),
        makeRecord({ interval_start: '2025-04-01T00:15:00Z', heating_target: 20 }),
        makeRecord({ interval_start: '2025-04-01T00:30:00Z', heating_target: 18 }), // heating change
    ];

    const first = viewer.setpointEvents;
    assert.ok(Array.isArray(first), 'setpointEvents should be an array');
    assert.ok(first.length > 0, 'a heating-target change should produce setpoint events');

    // Replace data with a NEW array (different length/values, second change).
    viewer.data = [
        makeRecord({ interval_start: '2025-05-01T00:00:00Z', heating_target: 21 }),
        makeRecord({ interval_start: '2025-05-01T00:15:00Z', heating_target: 21 }),
        makeRecord({ interval_start: '2025-05-01T00:30:00Z', heating_target: 17 }),
        makeRecord({ interval_start: '2025-05-01T00:45:00Z', heating_target: 19 }),
    ];

    const second = viewer.setpointEvents;
    assert.notEqual(second, first, 'a replaced data array must not return the stale cached array');
    assert.ok(Array.isArray(second));
    assert.ok(second.length > 0, 'recomputed events should reflect the new data');
    // The new dataset has two heating transitions (21->17 and 17->19).
    assert.ok(second.length >= 2, `expected at least 2 events for two transitions, got ${second.length}`);
});

test('setpointEvents returns [] for empty data and never throws on malformed records', () => {
    const { viewer } = makeViewer();

    viewer.data = [];
    const emptyEvents = viewer.setpointEvents;
    assert.ok(Array.isArray(emptyEvents), 'setpointEvents should be an array');
    assert.equal(emptyEvents.length, 0, 'empty data should yield []');

    viewer.data = [
        null,
        'not-a-record',
        { interval_start: 'not-a-date', heating_target: 20 },
        makeRecord({ interval_start: '2025-06-01T00:00:00Z', heating_target: 20 }),
        makeRecord({ interval_start: '2025-06-01T00:15:00Z', heating_target: 18 }),
    ];
    let events;
    assert.doesNotThrow(() => { events = viewer.setpointEvents; },
        'malformed records must not throw');
    assert.ok(Array.isArray(events));
    assert.ok(events.length > 0, 'valid records among malformed ones should still yield events');
});

/* ------------------------------------------------------------------ */
/* 5)+6) HvacRuntime_demo.jsonl compatibility                         */
/* ------------------------------------------------------------------ */

test('loading HvacRuntime_demo.jsonl yields data with empty presence state and no console errors', async () => {
    const demoText = fs.readFileSync(DEMO_FILE, 'utf8');

    const { ctx, viewer } = makeViewer({
        fetch: async () => ({
            ok: true,
            status: 200,
            text: async () => demoText,
            json: async () => ({}),
        }),
    });

    // Stub the Chart.js constructor so the async chart pipeline scheduled by
    // the no-worker fallback path can run to completion without throwing.
    installChartStub(ctx);

    await viewer.loadSampleData();

    assert.ok(viewer.data.length > 0, 'demo dataset should parse into records');
    assert.ok(Array.isArray(viewer.presenceEvents), 'presenceEvents should be an array');
    assert.equal(viewer.presenceEvents.length, 0, 'demo dataset has no presence events');
    assert.ok(viewer.currentTraits && typeof viewer.currentTraits === 'object');
    assert.equal(Object.keys(viewer.currentTraits).length, 0, 'demo dataset has no current traits');

    // Presence state is derivable from the records' away fields.
    const derived = ctx.PresenceUtils.deriveSetpointEvents(viewer.data);
    assert.ok(Array.isArray(derived), 'deriveSetpointEvents should return an array');
    // The demo records carry auto_away_time/manual_away_time fields.
    assert.ok(viewer.data.every(record =>
        'auto_away_time' in record && 'manual_away_time' in record),
        'demo records should carry away-time fields');

    // 6) setpointEvents remains an array for the demo dataset.
    assert.ok(Array.isArray(viewer.setpointEvents), 'setpointEvents should be an array for demo data');

    const consoleErrors = ctx.logs.filter(entry => entry.level === 'error');
    assert.deepEqual(consoleErrors, [], `no console.error entries expected, got ${JSON.stringify(consoleErrors)}`);
});

/* ------------------------------------------------------------------ */
/* 7) Trait snapshot persistence                                       */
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

test('buildPersistPayload() writes traitSnapshots + traitSnapshotVersion while flat trait keys stay unchanged', async () => {
    const { viewer } = makeViewer();

    viewer.data = [
        makeRecord({ interval_start: '2025-06-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-06-01T00:15:00Z', heating_target: 21 })
    ];
    viewer.presenceEvents = [];
    const flatTraits = {
        ecoModeState: { ecoMode: 'eco', log_time: '2025-06-01T00:00:00Z' },
        structureMode: { structure_mode: 'home', time: '2025-06-01T00:00:00Z' }
    };
    viewer.currentTraits = flatTraits;
    viewer.traitSnapshots = {
        ecoModeState: snapshotBucket('ecoModeState', [snapshotEntry('ecoModeState', flatTraits.ecoModeState)]),
        structureMode: snapshotBucket('structureMode', [snapshotEntry('structureMode', flatTraits.structureMode)])
    };
    viewer.userMessages = [
        { sourcePath: 'messageCenter.jsonl', timestamp: '2025-06-01T00:00:00Z', key: 'eco', text: 'Eco mode enabled' }
    ];

    const payloadStr = await viewer.buildPersistPayload();
    assert.equal(typeof payloadStr, 'string');
    const parsed = JSON.parse(payloadStr);
    assert.equal(parsed.version, 2);

    const traits = parsed.currentTraits;
    assert.ok(traits && typeof traits === 'object' && !Array.isArray(traits),
        'currentTraits should be an object');

    // Versioned extension keys are written.
    assert.ok(traits.traitSnapshots && typeof traits.traitSnapshots === 'object' && !Array.isArray(traits.traitSnapshots),
        'persisted currentTraits should carry the traitSnapshots extension');
    assert.deepEqual(Object.keys(traits.traitSnapshots).sort(), ['ecoModeState', 'structureMode'],
        'persisted traitSnapshots should cover the collected snapshot keys');
    assert.equal(traits.traitSnapshots.ecoModeState.entries.length, 1,
        'persisted ecoModeState bucket should keep its single entry');
    assert.equal(traits.traitSnapshotVersion, 1,
        'persisted currentTraits should carry traitSnapshotVersion');
    assert.ok(Array.isArray(traits.userMessages), 'persisted currentTraits should carry userMessages');
    assert.equal(traits.userMessages.length, 1, 'persisted userMessages should round-trip');

    // Flat trait keys are unchanged for existing consumers.
    assert.deepEqual(traits.ecoModeState, flatTraits.ecoModeState,
        'flat ecoModeState should be persisted unchanged');
    assert.deepEqual(traits.structureMode, flatTraits.structureMode,
        'flat structureMode should be persisted unchanged');

    // The in-memory session state is not mutated by serialization.
    assert.deepEqual(Object.keys(viewer.currentTraits).sort(), ['ecoModeState', 'structureMode'],
        'viewer.currentTraits should keep only flat keys after serialization');
    assert.equal(viewer.traitSnapshots.ecoModeState.entries.length, 1,
        'viewer.traitSnapshots should be untouched by serialization');
});

/* ------------------------------------------------------------------ */
/* 8) Stale/empty trait buckets survive persistence but stay unavailable */
/* ------------------------------------------------------------------ */

test('stale/empty trait buckets persist but never surface as live flat currentTraits after restore', async () => {
    const { ctx, viewer } = makeViewer();

    // A stale bucket (placeholder-era timestamp) and an empty bucket.
    const staleEntry = snapshotEntry('ecoModeState',
        { ecoMode: 'eco', log_time: '2022-06-01T00:00:00Z' },
        { available: false, stale: true, logTime: '2022-06-01T00:00:00Z' });
    const traitSnapshots = {
        ecoModeState: snapshotBucket('ecoModeState', [staleEntry]),
        structureMode: snapshotBucket('structureMode', [])
    };

    const payloadStr = await (async () => {
        viewer.data = [makeRecord({ interval_start: '2025-06-01T00:00:00Z' })];
        viewer.presenceEvents = [];
        viewer.currentTraits = {};
        viewer.traitSnapshots = traitSnapshots;
        viewer.userMessages = [];
        return viewer.buildPersistPayload();
    })();

    // Fresh viewer restores the persisted payload through the harness storage.
    const { ctx: ctx2, viewer: freshViewer } = makeViewer();
    installWorkerStub(ctx2);
    installChartStub(ctx2);
    ctx2.localStorage.setItem(freshViewer.storageKey, payloadStr);
    await freshViewer.restorePersistedData();

    // The stale/empty buckets survive persistence verbatim.
    const restoredSnapshots = freshViewer.traitSnapshots;
    assert.ok(restoredSnapshots && typeof restoredSnapshots === 'object' && !Array.isArray(restoredSnapshots),
        'traitSnapshots should be restored');
    assert.ok(restoredSnapshots.ecoModeState, 'stale ecoModeState bucket should survive persistence');
    assert.equal(restoredSnapshots.ecoModeState.available, false,
        'stale bucket should stay unavailable after restore');
    assert.equal(restoredSnapshots.ecoModeState.stale, true,
        'stale bucket should stay stale after restore');
    assert.ok(restoredSnapshots.structureMode, 'empty structureMode bucket should survive persistence');
    assert.equal(restoredSnapshots.structureMode.available, false,
        'empty bucket should stay unavailable after restore');
    assert.equal(restoredSnapshots.structureMode.entries.length, 0,
        'empty bucket should stay empty after restore');

    // They are never surfaced as live flat currentTraits values.
    const traits = freshViewer.currentTraits;
    assert.ok(traits && typeof traits === 'object');
    assert.ok(!('ecoModeState' in traits),
        'stale bucket must not become a live flat ecoModeState value');
    assert.ok(!('structureMode' in traits),
        'empty bucket must not become a live flat structureMode value');

    // The committed deriveFlatTraits helper agrees: nothing is exposed.
    const flat = ctx2.PresenceUtils.deriveFlatTraits(hostValue(restoredSnapshots));
    assert.deepEqual(hostValue(flat), {}, 'deriveFlatTraits should expose nothing for stale/empty buckets');

    assert.equal(ctx2.logs.filter(entry => entry.level === 'error').length, 0,
        'stale/empty bucket restore should not log console errors');
});

/** JSON round-trip a vm-created value so host comparisons use host prototypes. */
function hostValue(value) {
    return JSON.parse(JSON.stringify(value));
}

/* ------------------------------------------------------------------ */
/* 9) Envelope identifier round-trip: upload -> persist -> restore     */
/* ------------------------------------------------------------------ */

test('envelope identifiers (entity/device/structure) survive upload, persist, and restore', async () => {
    // Synthesized in-memory upload: one prefixed trait file whose single
    // wrapped JSONL row carries the full envelope (no repository datasets,
    // no hardcoded device ids).
    const traitLine = JSON.stringify({
        log_time: '2025-06-01T00:00:00Z',
        entity_resource_id: 'ENTITY_RT',
        device_resource_id: 'DEVICE_RT',
        structure_resource_id: 'STRUCTURE_RT',
        payload: { ecoMode: 'eco', mode: 'ACTIVE' }
    });
    const files = makeFileList([
        makeFile('nest.trait.hvac.EcoModeStateTrait.jsonl', traitLine)
    ]);

    const { ctx, viewer } = makeViewer();
    await viewer.handleUploadFiles(files, 'file');
    await settleUpload();

    // (a) The collected snapshot entries retain the FULL envelope.
    const ecoBucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(ecoBucket, 'ecoModeState bucket should exist after upload');
    assert.equal(ecoBucket.entries.length, 1, 'bucket should hold the single uploaded row');
    const entry = ecoBucket.entries[0];
    assert.ok(entry.envelope && typeof entry.envelope === 'object',
        'snapshot entry should carry the full decoded envelope');
    assert.equal(entry.envelope.entity_resource_id, 'ENTITY_RT',
        'envelope should retain entity_resource_id');
    assert.equal(entry.envelope.device_resource_id, 'DEVICE_RT',
        'envelope should retain device_resource_id alongside entity_resource_id');
    assert.equal(entry.envelope.structure_resource_id, 'STRUCTURE_RT',
        'envelope should retain structure_resource_id alongside entity_resource_id');
    assert.equal(entry.entityResourceId, 'ENTITY_RT',
        'entry entityResourceId should mirror the envelope identifier');

    // Flat currentTraits matches the payload.
    assert.deepEqual(hostValue(viewer.currentTraits.ecoModeState),
        { ecoMode: 'eco', mode: 'ACTIVE' },
        'flat ecoModeState should match the uploaded payload');

    // (b) Persistence keeps the envelope identifiers on the snapshot entry.
    await viewer.persistCurrentData();
    const stored = ctx.localStorage.getItem(viewer.storageKey);
    assert.ok(stored, 'payload should be persisted under viewer.storageKey');
    const parsed = JSON.parse(stored);
    const persistedEntry = parsed.currentTraits.traitSnapshots.ecoModeState.entries[0];
    assert.ok(persistedEntry.envelope && typeof persistedEntry.envelope === 'object',
        'persisted entry should carry the envelope');
    assert.equal(persistedEntry.envelope.entity_resource_id, 'ENTITY_RT',
        'persisted envelope should retain entity_resource_id');
    assert.equal(persistedEntry.envelope.device_resource_id, 'DEVICE_RT',
        'persisted envelope should retain device_resource_id');
    assert.equal(persistedEntry.envelope.structure_resource_id, 'STRUCTURE_RT',
        'persisted envelope should retain structure_resource_id');

    // (c) A fresh viewer restored from that payload keeps the identifiers and
    // the flat currentTraits.
    const { ctx: ctx2, viewer: freshViewer } = makeViewer();
    installWorkerStub(ctx2);
    installChartStub(ctx2);
    ctx2.localStorage.setItem(freshViewer.storageKey, stored);
    await freshViewer.restorePersistedData();

    const restoredEntry = freshViewer.traitSnapshots.ecoModeState.entries[0];
    assert.ok(restoredEntry.envelope && typeof restoredEntry.envelope === 'object',
        'restored entry should carry the envelope');
    assert.equal(restoredEntry.envelope.entity_resource_id, 'ENTITY_RT',
        'restored envelope should retain entity_resource_id');
    assert.equal(restoredEntry.envelope.device_resource_id, 'DEVICE_RT',
        'restored envelope should retain device_resource_id');
    assert.equal(restoredEntry.envelope.structure_resource_id, 'STRUCTURE_RT',
        'restored envelope should retain structure_resource_id');
    assert.deepEqual(hostValue(freshViewer.currentTraits.ecoModeState),
        { ecoMode: 'eco', mode: 'ACTIVE' },
        'restored flat ecoModeState should match the payload');

    // (d) No console errors anywhere in the round-trip.
    assert.deepEqual(ctx.logs.filter(e => e.level === 'error'), [],
        'upload/persist should not log console errors');
    assert.deepEqual(ctx2.logs.filter(e => e.level === 'error'), [],
        'restore should not log console errors');
});

/** Let the metadata-only upload pipeline (setTimeout chains) finish. */
function settleUpload() {
    return sleep(50);
}