/**
 * Regression tests for the chart payload produced by the app fallback path:
 * prepared point fields (away counters, presence state, schedule/away set
 * points), safe defaults for HvacRuntime_demo-style records, the derived
 * chartExtras bundle, and getFilteredTimeSeriesData() output.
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
        away_heating_temp: 15,
        away_cooling_temp: 28,
        indoor_temp: 21,
        outdoor_temp: 12,
        indoor_humidity: 45,
        outdoor_humidity: 60,
        heating_time: 300,
        cooling_time: 120,
        auto_away_time: 0,
        manual_away_time: 0,
    }, overrides);
}

/** Minimal Chart.js constructor stub so the async chart pipeline can run headless. */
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

function makeViewer(options = {}) {
    const ctx = createAppContext(options);
    assert.equal(ctx.bootError, null, 'app.js should boot without error');
    installChartStub(ctx);
    const viewer = ctx.createViewer();
    // Default unit is Fahrenheit; pin Celsius so expected values are direct.
    viewer.temperatureUnit = 'C';
    return { ctx, viewer };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Let the prepareChartDataFallback() setTimeout chain run to completion. */
async function settle(ms = 200) {
    await sleep(ms);
}

/** The seven fields the chart payload must carry on every prepared point. */
const NEW_POINT_FIELDS = [
    'autoAwayTime',
    'manualAwayTime',
    'presenceState',
    'schedHeatingTarget',
    'schedCoolingTarget',
    'awayHeatingTemp',
    'awayCoolingTemp',
];

/** Fields the chart consumers read off prepared points. */
const CHART_CONSUMED_FIELDS = [
    'x', 'indoorTemp', 'outdoorTemp', 'coolingTarget', 'heatingTarget',
    'indoorHumidity', 'outdoorHumidity', 'coolingTime', 'heatingTime',
];

/** Parse HvacRuntime_demo.jsonl lines the same way app.js parseJSONL does. */
function parseDemoRecords() {
    const text = fs.readFileSync(DEMO_FILE, 'utf8');
    return text.trim().split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
            const record = JSON.parse(line.replace(/^"(.*)"$/, '$1').replace(/""/g, '"'));
            record.timestamp = new Date(record.interval_start);
            return record;
        });
}

/* ------------------------------------------------------------------ */
/* 1) Prepared point fields via prepareChartDataFallback()            */
/* ------------------------------------------------------------------ */

test('prepareChartDataFallback() emits all seven new point fields with manual > auto > home precedence', async () => {
    const { viewer } = makeViewer();

    viewer.data = [
        // manual-away: both counters set -> manual wins.
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z',
            manual_away_time: 900,
            auto_away_time: 600,
        }),
        // auto-away: only the auto counter set.
        makeRecord({
            interval_start: '2025-01-01T00:15:00Z',
            auto_away_time: 600,
        }),
        // home: no counters set.
        makeRecord({
            interval_start: '2025-01-01T00:30:00Z',
        }),
    ];

    viewer.prepareChartDataFallback();
    await settle();

    assert.ok(Array.isArray(viewer.timeSeriesData), 'timeSeriesData should be populated');
    assert.equal(viewer.timeSeriesData.length, 3);

    const [manualPoint, autoPoint, homePoint] = viewer.timeSeriesData;

    for (const point of viewer.timeSeriesData) {
        for (const field of NEW_POINT_FIELDS) {
            assert.ok(field in point, `prepared point should carry ${field}`);
        }
    }

    // manual-away record: manual counter wins even though auto is also set.
    assert.equal(manualPoint.presenceState, 'manual-away');
    assert.equal(manualPoint.manualAwayTime, 900);
    assert.equal(manualPoint.autoAwayTime, 600);
    assert.equal(manualPoint.schedHeatingTarget, 20);
    assert.equal(manualPoint.schedCoolingTarget, 24);
    assert.equal(manualPoint.awayHeatingTemp, 15);
    assert.equal(manualPoint.awayCoolingTemp, 28);

    // auto-away record.
    assert.equal(autoPoint.presenceState, 'auto-away');
    assert.equal(autoPoint.manualAwayTime, 0);
    assert.equal(autoPoint.autoAwayTime, 600);

    // home record.
    assert.equal(homePoint.presenceState, 'home');
    assert.equal(homePoint.manualAwayTime, 0);
    assert.equal(homePoint.autoAwayTime, 0);
});

/* ------------------------------------------------------------------ */
/* 2) Safe defaults for HvacRuntime_demo-style records                */
/* ------------------------------------------------------------------ */

test('HvacRuntime_demo-style records yield zero counters, home state, and null optional targets', async () => {
    const { viewer } = makeViewer();

    const demoRecords = parseDemoRecords();
    assert.ok(demoRecords.length > 0, 'demo file should parse into records');

    // Demo-style records: keep the runtime field shape but drop the optional
    // schedule/away set-point fields entirely (they are frequently absent).
    // The demo file also carries a few non-zero auto_away_time records; the
    // safe-defaults contract is about records without away activity, so zero
    // the counters to model the common demo shape.
    viewer.data = demoRecords.map((record) => {
        const copy = Object.assign({}, record);
        delete copy.sched_heating_target;
        delete copy.sched_cooling_target;
        delete copy.away_heating_temp;
        delete copy.away_cooling_temp;
        copy.auto_away_time = 0;
        copy.manual_away_time = 0;
        return copy;
    });

    viewer.prepareChartDataFallback();
    await settle();

    assert.equal(viewer.timeSeriesData.length, viewer.data.length);
    for (const point of viewer.timeSeriesData) {
        assert.equal(point.autoAwayTime, 0, 'missing/zero counters must default to 0, not undefined/NaN');
        assert.equal(point.manualAwayTime, 0, 'missing/zero counters must default to 0, not undefined/NaN');
        assert.equal(point.presenceState, 'home');
        assert.equal(point.schedHeatingTarget, null, 'missing schedule target must be null, not undefined/NaN');
        assert.equal(point.schedCoolingTarget, null, 'missing schedule target must be null, not undefined/NaN');
        assert.equal(point.awayHeatingTemp, null, 'missing away temp must be null, not undefined/NaN');
        assert.equal(point.awayCoolingTemp, null, 'missing away temp must be null, not undefined/NaN');
    }
});

/* ------------------------------------------------------------------ */
/* 3) chartExtras bundle after the fallback path                      */
/* ------------------------------------------------------------------ */

test('prepareChartDataFallback() populates chartExtras with setpointEvents, presenceSpans, presenceEvents and currentTraits', async () => {
    const { viewer } = makeViewer();

    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', heating_target: 20 }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', heating_target: 18 }),
        makeRecord({ interval_start: '2025-01-01T00:30:00Z', manual_away_time: 900 }),
    ];
    viewer.presenceEvents = [{ timestampMs: Date.parse('2025-01-01T00:30:00Z'), structureMode: 'away' }];
    viewer.currentTraits = { home_occupancy: false };

    viewer.prepareChartDataFallback();
    await settle();

    const extras = viewer.chartExtras;
    assert.ok(extras && typeof extras === 'object', 'chartExtras should be an object');
    assert.ok(Array.isArray(extras.setpointEvents), 'chartExtras.setpointEvents should be an array');
    assert.ok(Array.isArray(extras.presenceSpans), 'chartExtras.presenceSpans should be an array');
    assert.ok(Array.isArray(extras.presenceEvents), 'chartExtras.presenceEvents should be an array');
    assert.ok(extras.currentTraits && typeof extras.currentTraits === 'object' && !Array.isArray(extras.currentTraits),
        'chartExtras.currentTraits should be an object');

    // Seeded presence state is echoed verbatim.
    assert.equal(extras.presenceEvents, viewer.presenceEvents,
        'presenceEvents should be echoed verbatim from the viewer');
    assert.equal(extras.currentTraits, viewer.currentTraits,
        'currentTraits should be echoed verbatim from the viewer');

    // Setpoint events reflect the heating-target change.
    assert.ok(extras.setpointEvents.length > 0, 'a heating-target change should produce setpoint events');

    // Presence spans carry startMs/endMs/start/end/state.
    assert.ok(extras.presenceSpans.length > 0, 'presence spans should be derived');
    for (const span of extras.presenceSpans) {
        assert.equal(typeof span.startMs, 'number');
        assert.equal(typeof span.endMs, 'number');
        assert.equal(typeof span.start, 'string');
        assert.equal(typeof span.end, 'string');
        assert.ok(['home', 'auto-away', 'manual-away'].includes(span.state),
            `unexpected span state ${span.state}`);
    }
});

/* ------------------------------------------------------------------ */
/* 4) getFilteredTimeSeriesData() carries the new fields              */
/* ------------------------------------------------------------------ */

test('getFilteredTimeSeriesData() carries the new fields on both the regenerated and filtered branches', async () => {
    const { viewer } = makeViewer();

    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', auto_away_time: 600 }),
        makeRecord({ interval_start: '2025-01-01T00:30:00Z', manual_away_time: 900 }),
    ];
    viewer.prepareChartDataFallback();
    await settle();

    // Filtered branch: matching length + an active range. timeSeriesData is
    // already populated by the fallback path, so the filter branch runs.
    const startMs = Date.parse('2025-01-01T00:05:00Z');
    const endMs = Date.parse('2025-01-01T00:35:00Z');
    viewer.activeDateRange = { startMs, endMs };
    let points = viewer.getFilteredTimeSeriesData();
    assert.ok(points.length > 0, 'the active range should keep at least one point');
    assert.ok(points.length < 3, 'the active range should exclude the out-of-range point');
    for (const point of points) {
        for (const field of NEW_POINT_FIELDS) {
            assert.ok(field in point, `filtered point should carry ${field}`);
        }
        assert.ok(point.x >= new Date(startMs) && point.x <= new Date(endMs),
            'filtered points should fall inside the active range');
    }
    assert.equal(points[0].presenceState, 'auto-away');
    assert.equal(points[1].presenceState, 'manual-away');

    // Regenerated branch: mismatched timeSeriesData length.
    viewer.timeSeriesData = [];
    points = viewer.getFilteredTimeSeriesData();
    assert.equal(points.length, 3);
    for (const point of points) {
        for (const field of NEW_POINT_FIELDS) {
            assert.ok(field in point, `regenerated point should carry ${field}`);
        }
    }
    assert.equal(points[1].presenceState, 'auto-away');
    assert.equal(points[2].presenceState, 'manual-away');
});

/* ------------------------------------------------------------------ */
/* 5) Unchanged chart-consumed shape                                  */
/* ------------------------------------------------------------------ */

test('prepared points keep the chart-consumed shape and unit conversions', async () => {
    const { viewer } = makeViewer();

    const record = makeRecord({
        interval_start: '2025-01-01T00:00:00Z',
        heating_time: 300,
        cooling_time: 120,
    });
    viewer.data = [record];

    viewer.prepareChartDataFallback();
    await settle();

    const point = viewer.timeSeriesData[0];
    for (const field of CHART_CONSUMED_FIELDS) {
        assert.ok(field in point, `prepared point should still carry ${field}`);
    }
    assert.equal(point.x, record.timestamp, 'x should be the record timestamp');
    assert.equal(point.coolingTime, record.cooling_time / 60, 'coolingTime should be cooling_time / 60');
    assert.equal(point.heatingTime, record.heating_time / 60, 'heatingTime should be heating_time / 60');
    assert.equal(point.indoorTemp, record.indoor_temp);
    assert.equal(point.outdoorTemp, record.outdoor_temp);
    assert.equal(point.coolingTarget, record.cooling_target);
    assert.equal(point.heatingTarget, record.heating_target);
    assert.equal(point.indoorHumidity, record.indoor_humidity);
    assert.equal(point.outdoorHumidity, record.outdoor_humidity);
});