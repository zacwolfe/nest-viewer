/**
 * Tests for the presence visualization increment: presence chart registration
 * (createCharts / createChartsProgressively), stacked Home / Auto-Away /
 * Manual-Away datasets, bucket-minute math per runtime aggregation, the
 * chart-local presenceTransitionMarkers plugin gating, and the
 * #presenceCoverageNote wording/visibility.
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

/**
 * Chart.js constructor stub that retains the full config (including the
 * chart-local plugin list) and the canvas, so tests can reach the presence
 * chart's datasets and its presenceTransitionMarkers plugin.
 */
function installChartStub(ctx) {
    ctx.sandbox.Chart = class ChartStub {
        constructor(canvas, config) {
            this.canvas = canvas;
            this.config = config || {};
            this.ctx = {};
            this.chartArea = { top: 0, bottom: 0, left: 0, right: 0 };
            this.scales = {
                x: { getPixelForValue: () => 0 },
                y: { getPixelForValue: () => 0 },
            };
            this.updateCalls = 0;
        }
        destroy() {}
        update() { this.updateCalls += 1; }
    };
}

/**
 * Recording 2D canvas context for exercising plugin draw hooks headlessly.
 * stroke() pushes the current path's x into strokes; fillRect() pushes
 * { x, w } into fills.
 */
function makeRecordingCtx() {
    const state = { fills: [], strokes: [], calls: [], currentX: null };
    const record = (name) => (...args) => {
        state.calls.push({ name, args });
    };
    return {
        fills: state.fills,
        strokes: state.strokes,
        calls: state.calls,
        save: record('save'),
        restore: record('restore'),
        beginPath() {
            state.calls.push({ name: 'beginPath' });
            state.currentX = null;
        },
        rect: record('rect'),
        clip: record('clip'),
        moveTo(x) {
            state.calls.push({ name: 'moveTo', args: [x] });
            state.currentX = x;
        },
        lineTo(x) {
            state.calls.push({ name: 'lineTo', args: [x] });
            state.currentX = x;
        },
        stroke() {
            state.calls.push({ name: 'stroke' });
            if (state.currentX !== null) state.strokes.push(state.currentX);
        },
        fillRect(x, y, w, h) {
            state.calls.push({ name: 'fillRect', args: [x, y, w, h] });
            state.fills.push({ x, w });
        },
        setLineDash: record('setLineDash'),
    };
}

/**
 * Stub chart carrying a recording context and a linear x scale over
 * [min, max] mapped onto a 400x200 chart area, for driving plugin hooks.
 */
function makePluginChart({ min, max }) {
    return {
        ctx: makeRecordingCtx(),
        chartArea: { left: 0, right: 400, top: 0, bottom: 200 },
        scales: {
            x: {
                min,
                max,
                getPixelForValue: (ms) => ((ms - min) / (max - min)) * 400,
            },
        },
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

/**
 * Prepare viewer.data through the real prepareChartDataFallback() path so the
 * seconds->minutes convention on prepared points is exercised.
 */
async function prepareViewer(viewer, records) {
    viewer.data = records;
    viewer.prepareChartDataFallback();
    await settle();
    assert.ok(Array.isArray(viewer.timeSeriesData) && viewer.timeSeriesData.length === records.length,
        'prepareChartDataFallback should populate timeSeriesData');
    return viewer.timeSeriesData;
}

/** Find the chart-local presenceTransitionMarkers plugin on a created chart. */
function findPresencePlugin(chart) {
    const plugins = (chart && chart.config && Array.isArray(chart.config.plugins)) ? chart.config.plugins : [];
    return plugins.find((plugin) => plugin && plugin.id === 'presenceTransitionMarkers');
}

const BASE_NOTE = 'Presence transitions come from homeaway_history, which covers only the last ~30 days of this export. Home / auto-away / manual-away time is derived from the HVAC runtime away counters.';

/* ------------------------------------------------------------------ */
/* 1) Registration via createCharts() and createChartsProgressively() */
/* ------------------------------------------------------------------ */

test('viewer.createPresenceChart is a function and createCharts() stores viewer.charts.presence', () => {
    const { viewer } = makeViewer();
    assert.equal(typeof viewer.createPresenceChart, 'function',
        'createPresenceChart should be a method on the viewer');

    viewer.createCharts();

    assert.ok(viewer.charts.presence, 'createCharts() should create the presence chart');
    assert.equal(viewer.charts.presence.config.type, 'bar',
        'the presence chart should be built through the stubbed Chart constructor');
    assert.equal(viewer.charts.presence.config.data.datasets.length, 3,
        'the registered presence chart should carry the three stacked datasets');
});

test('createChartsProgressively() registers the presence chart at viewer.charts.presence', async () => {
    const { viewer } = makeViewer();

    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', auto_away_time: 600 }),
    ];
    viewer.prepareChartDataFallback();
    await settle();

    viewer.createChartsProgressively();
    // Six charts at 50ms each plus the completion tail; settle generously.
    await sleep(1200);

    assert.ok(viewer.charts.presence, 'createChartsProgressively() should create the presence chart');
    const chart = viewer.charts.presence;
    assert.equal(chart.config.type, 'bar', 'the presence chart should be a bar chart');
    const datasets = chart.config.data.datasets;
    assert.equal(datasets.length, 3, 'the presence chart should carry three datasets');
    // The chart-local plugin must be present on the progressive path too.
    assert.ok(findPresencePlugin(chart), 'the progressive presence chart should carry the transition-markers plugin');
});

/* ------------------------------------------------------------------ */
/* 2) Dataset shape                                                    */
/* ------------------------------------------------------------------ */

test('createPresenceChart() builds three stacked datasets with {x, y} points', async () => {
    const { viewer } = makeViewer();

    await prepareViewer(viewer, [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', auto_away_time: 600 }),
        makeRecord({ interval_start: '2025-01-01T00:30:00Z', manual_away_time: 300 }),
    ]);

    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const chart = viewer.charts.presence;
    assert.ok(chart, 'the presence chart should exist after createPresenceChart()');
    const datasets = chart.config.data.datasets;
    assert.equal(datasets.length, 3, 'three datasets expected');

    // Labels for Home / Auto-Away / Manual-Away minutes.
    const labels = datasets.map((ds) => ds.label);
    assert.ok(labels.some((label) => /home/i.test(label)), `a dataset should be labelled for Home (got ${labels.join(', ')})`);
    assert.ok(labels.some((label) => /auto.?away/i.test(label)), `a dataset should be labelled for Auto-Away (got ${labels.join(', ')})`);
    assert.ok(labels.some((label) => /manual.?away/i.test(label)), `a dataset should be labelled for Manual-Away (got ${labels.join(', ')})`);

    // All three datasets stacked on the same stack id.
    const stacks = datasets.map((ds) => ds.stack);
    assert.ok(stacks[0], 'datasets should carry a stack id');
    assert.equal(stacks[0], stacks[1], 'all datasets share one stack');
    assert.equal(stacks[1], stacks[2], 'all datasets share one stack');

    // Each dataset data array contains { x, y } points with finite y.
    for (const ds of datasets) {
        assert.ok(Array.isArray(ds.data) && ds.data.length > 0, `dataset ${ds.label} should carry points`);
        for (const point of ds.data) {
            assert.ok(point && typeof point === 'object', 'points should be objects');
            assert.ok(point.x instanceof Date || typeof point.x === 'number',
                'point x should be a Date or numeric timestamp');
            assert.equal(typeof point.y, 'number', 'point y should be numeric');
            assert.ok(Number.isFinite(point.y), `point y should be finite (got ${point.y})`);
        }
    }
});

/* ------------------------------------------------------------------ */
/* 3) Bucket math per runtime aggregation                             */
/* ------------------------------------------------------------------ */

/** Four 15-minute records: each carries auto 600s (10 min) + manual 300s (5 min). */
function fourAwayRecords() {
    return [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', auto_away_time: 600, manual_away_time: 300 }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', auto_away_time: 600, manual_away_time: 300 }),
        makeRecord({ interval_start: '2025-01-01T00:30:00Z', auto_away_time: 600, manual_away_time: 300 }),
        makeRecord({ interval_start: '2025-01-01T00:45:00Z', auto_away_time: 600, manual_away_time: 300 }),
    ];
}

test('15min aggregation: one bucket per record with auto 10 / manual 5 / home 0 minutes', async () => {
    const { viewer } = makeViewer();
    viewer.runtimeAggregation = '15min';

    await prepareViewer(viewer, fourAwayRecords());
    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const datasets = viewer.charts.presence.config.data.datasets;
    const [homeDs, autoDs, manualDs] = datasets;
    // No zoned bucketing for 15min: each record is its own bucket.
    assert.equal(autoDs.data.length, 4, 'four 15-minute buckets expected');
    for (const point of autoDs.data) {
        assert.equal(point.y, 10, 'auto-away should be 600s / 60 = 10 minutes');
    }
    for (const point of manualDs.data) {
        assert.equal(point.y, 5, 'manual-away should be 300s / 60 = 5 minutes');
    }
    for (const point of homeDs.data) {
        assert.equal(point.y, 0, 'home absorbs the remainder: 15 - (10 + 5) = 0');
    }
});

test('hourly aggregation: four records collapse into one bucket with auto 40 / manual 20', async () => {
    const { viewer } = makeViewer();
    viewer.runtimeAggregation = 'hourly';

    await prepareViewer(viewer, fourAwayRecords());
    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const datasets = viewer.charts.presence.config.data.datasets;
    const [homeDs, autoDs, manualDs] = datasets;
    assert.equal(autoDs.data.length, 1, 'the four records should collapse into one hourly bucket');
    assert.equal(autoDs.data[0].y, 40, 'auto-away should sum to 4 x 10 = 40 minutes');
    assert.equal(manualDs.data[0].y, 20, 'manual-away should sum to 4 x 5 = 20 minutes');
    assert.equal(homeDs.data[0].y, 0, 'home = 60 - (40 + 20) = 0');
});

test('daily aggregation: one bucket sums away minutes and home = max(0, 1440 - away)', async () => {
    const { viewer } = makeViewer();
    viewer.runtimeAggregation = 'daily';

    await prepareViewer(viewer, fourAwayRecords());
    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const datasets = viewer.charts.presence.config.data.datasets;
    const [homeDs, autoDs, manualDs] = datasets;
    assert.equal(autoDs.data.length, 1, 'the four records should collapse into one daily bucket');
    assert.equal(autoDs.data[0].y, 40, 'auto-away daily total should be 40 minutes');
    assert.equal(manualDs.data[0].y, 20, 'manual-away daily total should be 20 minutes');
    // home = max(0, 1440 - away); away here is 60 minutes.
    assert.equal(homeDs.data[0].y, Math.max(0, 1440 - (40 + 20)),
        'home should be the full day minus away minutes');
    assert.equal(homeDs.data[0].y, 1380);
});

test('home-only records yield home = full bucket width and zero away minutes', async () => {
    const { viewer } = makeViewer();
    viewer.runtimeAggregation = '15min';

    await prepareViewer(viewer, [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z' }),
    ]);
    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const datasets = viewer.charts.presence.config.data.datasets;
    const [homeDs, autoDs, manualDs] = datasets;
    assert.equal(autoDs.data.length, 2);
    for (const point of autoDs.data) assert.equal(point.y, 0, 'no away minutes expected');
    for (const point of manualDs.data) assert.equal(point.y, 0, 'no away minutes expected');
    for (const point of homeDs.data) assert.equal(point.y, 15, 'home should fill the whole 15-minute bucket');
});

test('records missing the away counters entirely produce finite y values (no NaN)', async () => {
    const { viewer } = makeViewer();
    viewer.runtimeAggregation = 'hourly';

    // Demo-style records with the away counters deleted entirely.
    const demoRecords = parseDemoRecords();
    assert.ok(demoRecords.length > 0, 'demo file should parse into records');
    const stripped = demoRecords.map((record) => {
        const copy = Object.assign({}, record);
        delete copy.auto_away_time;
        delete copy.manual_away_time;
        return copy;
    });

    await prepareViewer(viewer, stripped);
    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const datasets = viewer.charts.presence.config.data.datasets;
    assert.equal(datasets.length, 3);
    for (const ds of datasets) {
        assert.ok(ds.data.length > 0, `dataset ${ds.label} should carry points`);
        for (const point of ds.data) {
            assert.equal(typeof point.y, 'number', 'y should be numeric');
            assert.ok(Number.isFinite(point.y), `y must not be NaN (got ${point.y})`);
            assert.ok(point.y >= 0, 'bucket minutes should never be negative');
        }
    }
});

/* ------------------------------------------------------------------ */
/* 4) presenceTransitionMarkers plugin gating                         */
/* ------------------------------------------------------------------ */

test('presenceTransitionMarkers strokes markers for in-range events, none when empty, skips out-of-range', async () => {
    const { viewer } = makeViewer();

    await prepareViewer(viewer, [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', auto_away_time: 600 }),
    ]);
    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const chart = viewer.charts.presence;
    const plugin = findPresencePlugin(chart);
    assert.ok(plugin, 'the presence chart should carry the presenceTransitionMarkers plugin');
    assert.equal(typeof plugin.afterDatasetsDraw, 'function');

    const eventA = { timestampMs: Date.parse('2025-01-01T00:05:00Z'), structureMode: 'away' };
    const eventB = { timestampMs: Date.parse('2025-01-01T00:20:00Z'), structureMode: 'home' };

    // The plugin's single read path is getFilteredChartExtras(); stub it.
    const stubExtras = (presenceEvents) => {
        viewer.getFilteredChartExtras = () => ({ presenceSpans: [], presenceEvents });
    };

    // In-range events: the hook issues stroke calls (one per event).
    const windowMin = Date.parse('2025-01-01T00:00:00Z');
    const windowMax = Date.parse('2025-01-01T01:00:00Z');
    stubExtras([eventA, eventB]);
    let pluginChart = makePluginChart({ min: windowMin, max: windowMax });
    plugin.afterDatasetsDraw(pluginChart);
    assert.ok(pluginChart.ctx.strokes.length >= 2,
        `expected stroke calls for in-range events (got ${pluginChart.ctx.strokes.length})`);
    const strokeCount = pluginChart.ctx.strokes.length;

    // Empty presenceEvents: zero stroke calls.
    stubExtras([]);
    pluginChart = makePluginChart({ min: windowMin, max: windowMax });
    plugin.afterDatasetsDraw(pluginChart);
    assert.equal(pluginChart.ctx.strokes.length, 0,
        'no markers should be drawn when presenceEvents is empty');

    // Events outside the x-scale range (window pushed past them): skipped.
    stubExtras([eventA, eventB]);
    const lateMin = Date.parse('2025-01-01T02:00:00Z');
    const lateMax = Date.parse('2025-01-01T03:00:00Z');
    pluginChart = makePluginChart({ min: lateMin, max: lateMax });
    plugin.afterDatasetsDraw(pluginChart);
    assert.equal(pluginChart.ctx.strokes.length, 0,
        'events outside the x-scale range should be skipped');

    // Sanity: the earlier in-range draw really did stroke at the event pixels.
    assert.ok(strokeCount >= 2);
});

/* ------------------------------------------------------------------ */
/* 5) Coverage note                                                    */
/* ------------------------------------------------------------------ */

test('#presenceCoverageNote carries the ~30-day wording and stays visible', async () => {
    const { ctx, viewer } = makeViewer();

    await prepareViewer(viewer, [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
    ]);
    // Seed a presence event so the base wording applies.
    viewer.presenceEvents = [{ timestampMs: Date.parse('2025-01-01T00:00:00Z'), structureMode: 'away' }];
    viewer.prepareChartDataFallback();
    await settle();

    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const note = ctx.sandbox.document.getElementById('presenceCoverageNote');
    assert.ok(note, 'the coverage note element should be reachable');
    assert.ok(note.textContent.includes('~30 days'),
        `note should mention the ~30-day coverage window (got "${note.textContent}")`);
    assert.ok(note.textContent.includes('homeaway_history'),
        'note should attribute transitions to homeaway_history');
    assert.equal(note.style.display, '', 'the note should stay visible');
});

test('#presenceCoverageNote adds the no-exact-transition-log wording when presenceEvents are empty', async () => {
    const { ctx, viewer } = makeViewer();

    await prepareViewer(viewer, [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
    ]);
    // No presence events at all.
    viewer.presenceEvents = [];
    viewer.prepareChartDataFallback();
    await settle();

    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const note = ctx.sandbox.document.getElementById('presenceCoverageNote');
    assert.ok(note.textContent.includes('~30 days'),
        'the ~30-day coverage wording should be present');
    assert.ok(/no exact transition log/i.test(note.textContent),
        `note should state that no exact transition log is available (got "${note.textContent}")`);
    assert.ok(note.textContent.startsWith(BASE_NOTE),
        'the base wording should lead the note');
    assert.equal(note.style.display, '', 'the note should stay visible');
});