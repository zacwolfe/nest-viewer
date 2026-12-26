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

const { createAppContext } = require('./helpers/appHarness');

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