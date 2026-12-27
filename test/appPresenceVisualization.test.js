/**
 * Tests for the presence visualization increment: presence chart registration
 * (createCharts / createChartsProgressively), stacked Home / Auto-Away /
 * Manual-Away datasets, bucket-minute math per runtime aggregation, the
 * chart-local presenceTransitionMarkers plugin gating, and the
 * #presenceCoverageNote wording/visibility.
 *
 * The suite also asserts the remaining milestone acceptance criteria:
 * presenceBackground auto/manual shading with distinct tints, presence state
 * in both Temperature and Target tooltips, presenceStats math/DOM output,
 * lastChange gating (structuremode presenceEvents only, '—' placeholder
 * otherwise), away-setpoint unit conversion/omission, and the derived-only
 * demo regression (zero marker strokes, neutral stats, zero console errors).
 *
 * Uses the VM-sandbox harness (test/helpers/appHarness.js) to run the real
 * committed presenceUtils.js + app.js without a browser.
 *
 * Coverage-model contract (post-refactor): one shared observed-coverage model
 * backs both the chart buckets and presenceStats. Stats credit only observed
 * coverage (gaps ignored, no gap-crediting), home buckets are derived from
 * observed coverage rather than nominal bucket-width arithmetic, and away
 * setpoints are converted exactly once. Do not reintroduce nominal-bucket-
 * width home math or gap-crediting stats to satisfy stale expectations.
 *
 * Plugin-id contract: the presence shading plugin id is 'presenceShading',
 * shared by app.js's createPresenceBackgroundPlugin(),
 * test/appChartPayload.test.js and this suite. Shading applies only to
 * non-home (auto-away / manual-away) presence spans; home spans are skipped.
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

/**
 * Read the production gap-cadence fallback cap (PRESENCE_CADENCE_FALLBACK_CAP_MS)
 * straight from app.js source so coverage expectations are derived from the
 * shipped constant instead of a hard-coded guess. Returns the evaluated ms
 * value (the documented 1 h cap).
 */
function readPresenceCadenceCapMs() {
    const source = fs.readFileSync(path.join(REPO_ROOT, 'app.js'), 'utf8');
    const match = source.match(/const\s+PRESENCE_CADENCE_FALLBACK_CAP_MS\s*=\s*([^;]+);/);
    assert.ok(match, 'app.js should define PRESENCE_CADENCE_FALLBACK_CAP_MS');
    const value = new Function(`return (${match[1].trim()});`)();
    assert.equal(typeof value, 'number', 'PRESENCE_CADENCE_FALLBACK_CAP_MS should evaluate to a number');
    return value;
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

test('daily aggregation: one bucket sums away minutes and home = observed coverage minus away (0 here)', async () => {
    const { viewer } = makeViewer();
    viewer.runtimeAggregation = 'daily';

    await prepareViewer(viewer, fourAwayRecords());
    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const datasets = viewer.charts.presence.config.data.datasets;
    const [homeDs, autoDs, manualDs] = datasets;
    assert.equal(autoDs.data.length, 1, 'the four records should collapse into one daily bucket');
    assert.equal(autoDs.data[0].y, 40, 'auto-away daily total should be 40 minutes');
    assert.equal(manualDs.data[0].y, 20, 'manual-away daily total should be 20 minutes');
    // Observed-coverage model: home is the coverage left AFTER recorded away
    // minutes — never the nominal bucket width minus away. The fixture's four
    // 15-minute records cover 4 x 15 = 60 minutes, and the recorded away
    // counters (40 + 20) cover all of it, so home must be exactly 0.
    assert.equal(homeDs.data[0].y, 0,
        'home should be observed coverage (60) minus recorded away minutes (60) = 0, not 1440 - away');
});

test('home-only records yield home = observed coverage (record spacing) and zero away minutes', async () => {
    const { viewer } = makeViewer();
    viewer.runtimeAggregation = '15min';

    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z' }),
    ];
    await prepareViewer(viewer, records);
    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const datasets = viewer.charts.presence.config.data.datasets;
    const [homeDs, autoDs, manualDs] = datasets;
    assert.equal(autoDs.data.length, 2);
    for (const point of autoDs.data) assert.equal(point.y, 0, 'no away minutes expected');
    for (const point of manualDs.data) assert.equal(point.y, 0, 'no away minutes expected');
    // Observed-coverage model: home equals the covered minutes derived from
    // the fixture's record spacing (15 minutes), never a nominal bucket width
    // constant. Derive the expectation from the records themselves.
    const coveredMinutes = (Date.parse(records[1].interval_start) - Date.parse(records[0].interval_start)) / 60000;
    assert.equal(coveredMinutes, 15, 'fixture spacing should be 15 minutes');
    for (const point of homeDs.data) {
        assert.equal(point.y, coveredMinutes,
            `home should equal the observed covered minutes (${coveredMinutes}), not a nominal bucket width`);
    }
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

test('selector refresh: changing runtimeAggregation and calling refreshRuntimeAggregationCharts() re-buckets the presence chart', async () => {
    const { ctx, viewer } = makeViewer();

    // Start on the 15min aggregation with prepared points.
    viewer.runtimeAggregation = '15min';
    await prepareViewer(viewer, fourAwayRecords());
    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const before = viewer.charts.presence.config.data.datasets;
    assert.equal(before[1].data.length, 4, 'the 15min chart should carry four buckets');

    // Switch the aggregation the way the selector listener does, then drive
    // the PRODUCTION combined refresh path the listener invokes — not
    // createPresenceChart() directly.
    viewer.runtimeAggregation = 'hourly';
    assert.equal(typeof viewer.refreshRuntimeAggregationCharts, 'function',
        'the selector listener should call refreshRuntimeAggregationCharts()');
    viewer.refreshRuntimeAggregationCharts();

    const chart = viewer.charts.presence;
    assert.ok(chart, 'the presence chart should still exist after the refresh');
    const datasets = chart.config.data.datasets;
    assert.equal(datasets.length, 3, 'the rebuilt chart should carry three datasets');
    const [homeDs, autoDs, manualDs] = datasets;
    assert.equal(autoDs.data.length, 1,
        'the rebuilt chart should have a single hourly bucket, not four 15-minute buckets');
    // Away minutes equal the summed per-record away minutes: 4 x 10 auto, 4 x 5 manual.
    assert.equal(autoDs.data[0].y, 40, 'hourly auto-away should sum to 40 minutes');
    assert.equal(manualDs.data[0].y, 20, 'hourly manual-away should sum to 20 minutes');
    assert.equal(homeDs.data[0].y, 0, 'hourly home should be observed coverage (60) minus away (60) = 0');

    assertNoConsoleErrors(ctx);
});

test('final-bucket marker: a transition later in the final daily bucket strokes at its event pixel', async () => {
    const { ctx, viewer } = makeViewer();
    viewer.runtimeAggregation = 'daily';

    await prepareViewer(viewer, fourAwayRecords());

    // One structuremode transition later on the same day as the last bucket
    // start (2025-01-01T00:00Z): 00:50 UTC.
    const eventMs = Date.parse('2025-01-01T00:50:00Z');
    viewer.getFilteredChartExtras = () => ({
        presenceSpans: [],
        presenceEvents: [{ timestampMs: eventMs, structureMode: 'away' }],
    });

    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const chart = viewer.charts.presence;
    assert.ok(chart, 'the presence chart should exist');
    const plugin = findPresencePlugin(chart);
    assert.ok(plugin, 'the presence chart should carry the presenceTransitionMarkers plugin');

    // Derive the x-scale limits from the CREATED chart CONFIG (the
    // options.scales.x.min/max the chart was built with), falling back to the
    // dataset x range when absent. The coverage model extends the domain to
    // the last segment's coverage end, so an event inside the final bucket
    // stays within the domain.
    const scales = (chart.config.options && chart.config.options.scales) || {};
    const xScale = scales.x || {};
    let min = xScale.min;
    let max = xScale.max;
    if (typeof min !== 'number' || typeof max !== 'number') {
        const xs = [];
        for (const ds of chart.config.data.datasets) {
            for (const point of ds.data) {
                const ms = (point.x instanceof Date) ? point.x.getTime() : Number(point.x);
                if (Number.isFinite(ms)) xs.push(ms);
            }
        }
        min = Math.min(...xs);
        max = Math.max(...xs);
    }
    assert.ok(Number.isFinite(min) && Number.isFinite(max) && max > min,
        `the chart config should carry finite x-scale limits (got ${min}..${max})`);

    const bucketStart = Date.parse('2025-01-01T00:00:00Z');
    assert.ok(min <= bucketStart && eventMs <= max,
        'the event must sit inside the derived x-domain');

    const markerChart = makePluginChart({ min, max });
    plugin.afterDatasetsDraw(markerChart);

    // Exactly one stroke, at the pixel computed from the event timestamp
    // relative to the derived domain. This fails if the domain were derived
    // from bucket starts only (the event would fall outside the scale).
    assert.equal(markerChart.ctx.strokes.length, 1,
        `exactly one marker stroke expected for the in-final-bucket event (got ${markerChart.ctx.strokes.length})`);
    const expectedPx = ((eventMs - min) / (max - min)) * 400;
    const strokePx = markerChart.ctx.strokes[0];
    assert.ok(Math.abs(strokePx - expectedPx) < 0.001,
        `stroke should land at the event pixel ${expectedPx} (got ${strokePx})`);
    assert.ok(strokePx >= 0 && strokePx <= 400,
        `stroke x should be inside the chart area (got ${strokePx})`);
    const bucketStartPx = ((bucketStart - min) / (max - min)) * 400;
    assert.ok(strokePx > bucketStartPx,
        `the marker must be drawn after the bucket-start pixel (stroke ${strokePx} vs bucket ${bucketStartPx})`);

    assertNoConsoleErrors(ctx);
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
/* ------------------------------------------------------------------ */
/* 6) presenceBackgroundPlugin shading (appended increment)           */
/* ------------------------------------------------------------------ */

/** Assert the stub console logged zero errors for this test's context. */
function assertNoConsoleErrors(ctx, message = 'no console errors expected') {
    const consoleErrors = ctx.logs.filter((entry) => entry.level === 'error');
    assert.equal(consoleErrors.length, 0,
        message + (consoleErrors.length
            ? ` (got ${consoleErrors.length}: ${JSON.stringify(consoleErrors.map((e) => e.args))})`
            : ''));
}

/**
 * Recording 2D context that captures the fillStyle in effect at each
 * fillRect call: fillRect(x, y, w, h) pushes { x, y, w, h, fillStyle }.
 */
function makeFillStyleCtx() {
    const ctx = {
        fillStyle: '',
        fills: [],
        save() {},
        restore() {},
        beginPath() {},
        rect() {},
        clip() {},
        fillRect(x, y, w, h) {
            ctx.fills.push({ x, y, w, h, fillStyle: ctx.fillStyle });
        },
    };
    return ctx;
}

/** Stub chart with a fillStyle-recording ctx and a linear x scale. */
function makeFillChart({ min, max }) {
    return {
        ctx: makeFillStyleCtx(),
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

/**
 * Chart constructor stub that retains the full config (including options and
 * the chart-local plugin list) so tests can inspect the plugins passed to the
 * constructor and the tooltip callbacks appended afterwards.
 */
function installCapturingChartStub(ctx) {
    ctx.sandbox.Chart = class CapturingChartStub {
        constructor(canvas, config) {
            this.canvas = canvas;
            this.config = config || {};
            this.options = this.config.options;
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

/** Build a viewer whose Chart constructor is the capturing stub. */
function makeCapturingViewer(options = {}) {
    const ctx = createAppContext(options);
    assert.equal(ctx.bootError, null, 'app.js should boot without error');
    installCapturingChartStub(ctx);
    const viewer = ctx.createViewer();
    viewer.temperatureUnit = 'C';
    return { ctx, viewer };
}

/** Plugin ids present in a chart config's chart-local plugin list. */
function chartPluginIds(chart) {
    const plugins = (chart && chart.config && Array.isArray(chart.config.plugins)) ? chart.config.plugins : [];
    return plugins.map((plugin) => plugin && plugin.id);
}

const T0 = Date.parse('2025-01-01T00:00:00Z');
const HOUR = 3600 * 1000;

test('createPresenceBackgroundPlugin() returns id presenceShading with beforeDraw that never throws on stub charts', () => {
    const { ctx, viewer } = makeViewer();
    const plugin = viewer.createPresenceBackgroundPlugin();

    assert.equal(plugin.id, 'presenceShading',
        'the plugin should be identified as presenceShading');
    assert.equal(typeof plugin.beforeDraw, 'function',
        'the plugin should expose a beforeDraw hook');

    // Bare {} chart: returns without throwing.
    plugin.beforeDraw({});
    // Chart with no scales: returns without throwing.
    plugin.beforeDraw({ ctx: makeFillStyleCtx(), chartArea: { left: 0, right: 400, top: 0, bottom: 200 } });
    // Chart with no ctx: returns without throwing.
    plugin.beforeDraw({ chartArea: { left: 0, right: 400, top: 0, bottom: 200 }, scales: { x: { min: 0, max: 1 } } });
    // Fully-formed chart but no extras data: still safe.
    const goodChart = makeFillChart({ min: T0, max: T0 + HOUR });
    plugin.beforeDraw(goodChart);
    assert.equal(goodChart.ctx.fills.length, 0, 'no spans available means no fills');

    assertNoConsoleErrors(ctx);
});

test('presenceBackground shades auto-away and manual-away spans with distinct tints and skips home spans', () => {
    const { ctx, viewer } = makeViewer();
    const plugin = viewer.createPresenceBackgroundPlugin();

    const windowMin = T0;
    const windowMax = T0 + HOUR;
    const span = (state, startMs, endMs) => ({ state, startMs, endMs });

    // Home span: zero fillRect calls.
    viewer.getFilteredChartExtras = () => ({
        presenceSpans: [span('home', windowMin + 5 * 60 * 1000, windowMin + 10 * 60 * 1000)],
    });
    let chart = makeFillChart({ min: windowMin, max: windowMax });
    plugin.beforeDraw(chart);
    assert.equal(chart.ctx.fills.length, 0, 'home spans should never be shaded');

    // Auto-away + manual-away spans: one fill each, distinct fillStyle values.
    viewer.getFilteredChartExtras = () => ({
        presenceSpans: [
            span('auto-away', windowMin + 10 * 60 * 1000, windowMin + 20 * 60 * 1000),
            span('manual-away', windowMin + 30 * 60 * 1000, windowMin + 40 * 60 * 1000),
        ],
    });
    chart = makeFillChart({ min: windowMin, max: windowMax });
    plugin.beforeDraw(chart);
    assert.equal(chart.ctx.fills.length, 2, 'each away span should produce exactly one fill');
    const autoFill = chart.ctx.fills.find((f) => f.fillStyle === 'rgba(102, 126, 234, 0.12)');
    const manualFill = chart.ctx.fills.find((f) => f.fillStyle === 'rgba(230, 126, 34, 0.14)');
    assert.ok(autoFill, `an auto-away fill should use the auto-away tint (got ${chart.ctx.fills.map((f) => f.fillStyle).join(', ')})`);
    assert.ok(manualFill, `a manual-away fill should use the manual-away tint (got ${chart.ctx.fills.map((f) => f.fillStyle).join(', ')})`);
    assert.notEqual(autoFill.fillStyle, manualFill.fillStyle,
        'auto-away and manual-away tints must differ');

    // Span entirely outside the visible window (endMs < scale.min): no fills,
    // proving shading clears when the filter range excludes away spans.
    viewer.getFilteredChartExtras = () => ({
        presenceSpans: [
            span('auto-away', windowMin - 2 * HOUR, windowMin - HOUR),
            span('manual-away', windowMin + 2 * HOUR, windowMin + 3 * HOUR),
        ],
    });
    chart = makeFillChart({ min: windowMin, max: windowMax });
    plugin.beforeDraw(chart);
    assert.equal(chart.ctx.fills.length, 0,
        'spans entirely outside the x-scale window should produce no fills');

    // Straddling the window edge: filled only inside the chart area.
    viewer.getFilteredChartExtras = () => ({
        presenceSpans: [
            span('auto-away', windowMin - 10 * 60 * 1000, windowMin + 15 * 60 * 1000),
        ],
    });
    chart = makeFillChart({ min: windowMin, max: windowMax });
    plugin.beforeDraw(chart);
    assert.equal(chart.ctx.fills.length, 1, 'a straddling span should still be filled once');
    const straddle = chart.ctx.fills[0];
    assert.ok(straddle.x >= 0, `clipped fill should start at/after the chart-area left edge (x=${straddle.x})`);
    assert.ok(straddle.x + straddle.w <= 400,
        `clipped fill should end at/before the chart-area right edge (x+w=${straddle.x + straddle.w})`);
    // Left edge of the window maps to pixel 0: the straddling span starts there.
    assert.equal(straddle.x, 0, 'the straddling span should be clamped to the window start');

    assertNoConsoleErrors(ctx);
});

test('getDerivedExtrasPlugins() exposes exactly one presenceShading plugin and both Temperature and Target charts include it', () => {
    const { ctx, viewer } = makeCapturingViewer();

    // Single shading source: exactly one presenceBackground plugin, no
    // duplicate inline presence-shading plugin.
    const derived = viewer.getDerivedExtrasPlugins();
    assert.ok(Array.isArray(derived), 'getDerivedExtrasPlugins() should return an array');
    const presenceShadingCount = derived.filter((plugin) => plugin && plugin.id === 'presenceShading').length;
    assert.equal(presenceShadingCount, 1,
        'getDerivedExtrasPlugins() should contain exactly one presenceShading plugin');
    assert.equal(typeof derived.find((p) => p.id === 'presenceShading').beforeDraw, 'function',
        'the single presenceShading plugin should carry the beforeDraw hook');

    // Drive both chart creators with the capturing stub and inspect the
    // plugin lists handed to the Chart constructor.
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', auto_away_time: 600 }),
    ];
    viewer.data = records;
    viewer.prepareChartDataFallback();
    return settle().then(() => {
        const timeSeriesData = viewer.getFilteredTimeSeriesData();
        viewer.createTemperatureChart(timeSeriesData);
        viewer.createTargetChart(timeSeriesData);

        const tempChart = viewer.charts.temperature;
        const targetChart = viewer.charts.target;
        assert.ok(tempChart, 'the Temperature chart should be created');
        assert.ok(targetChart, 'the Target chart should be created');

        const tempIds = chartPluginIds(tempChart);
        const targetIds = chartPluginIds(targetChart);
        assert.equal(tempIds.filter((id) => id === 'presenceShading').length, 1,
            'the Temperature chart plugin list should include presenceShading exactly once');
        assert.equal(targetIds.filter((id) => id === 'presenceShading').length, 1,
            'the Target chart plugin list should include presenceShading exactly once');
        assert.ok(tempIds.includes('setpointMarkers'),
            'the Temperature chart should also carry the setpoint markers plugin');
        assert.ok(targetIds.includes('setpointMarkers'),
            'the Target chart should also carry the setpoint markers plugin');

        assertNoConsoleErrors(ctx);
    });
});

test('Temperature and Target tooltips surface the presence state for home and away points', async () => {
    const { ctx, viewer } = makeCapturingViewer();

    await prepareViewer(viewer, [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', auto_away_time: 600 }),
        makeRecord({ interval_start: '2025-01-01T00:30:00Z', manual_away_time: 300 }),
    ]);

    const timeSeriesData = viewer.getFilteredTimeSeriesData();
    viewer.createTemperatureChart(timeSeriesData);
    viewer.createTargetChart(timeSeriesData);

    const homePoint = timeSeriesData[0];
    const autoPoint = timeSeriesData[1];
    const manualPoint = timeSeriesData[2];
    assert.equal(homePoint.presenceState, 'home');
    assert.equal(autoPoint.presenceState, 'auto-away');
    assert.equal(manualPoint.presenceState, 'manual-away');

    for (const [name, chart] of [['Temperature', viewer.charts.temperature], ['Target', viewer.charts.target]]) {
        assert.ok(chart, `the ${name} chart should exist`);
        const tooltip = chart.options && chart.options.plugins && chart.options.plugins.tooltip;
        assert.ok(tooltip, `the ${name} chart should carry tooltip options`);
        const afterBody = tooltip.callbacks && tooltip.callbacks.afterBody;
        assert.equal(typeof afterBody, 'function',
            `the ${name} chart tooltip should carry an afterBody presence callback`);

        // Dataset points carry presenceState for every prepared record.
        for (const ds of chart.config.data.datasets) {
            assert.equal(ds.data.length, 3, `${name} dataset ${ds.label} should carry three points`);
            const expectedStates = ['home', 'auto-away', 'manual-away'];
            ds.data.forEach((p, i) => assert.equal(p.presenceState, expectedStates[i],
                `${name} dataset ${ds.label} point ${i} should carry the presence states`));
        }

        // Behavioral assertion: invoke the committed afterBody callback with a
        // minimal synthetic tooltip context.
        const linesFor = (point) => {
            const lines = afterBody([{ raw: point }], {});
            return Array.isArray(lines) ? lines.join('\n') : String(lines);
        };
        assert.match(linesFor(homePoint), /home/i,
            `${name} tooltip should surface the home presence state`);
        assert.match(linesFor(autoPoint), /auto-away/i,
            `${name} tooltip should surface the auto-away presence state`);
        assert.match(linesFor(manualPoint), /manual-away/i,
            `${name} tooltip should surface the manual-away presence state`);
        assert.ok(linesFor(homePoint).includes('Presence: home'),
            `${name} tooltip should use the Presence: <state> label format`);
    }

    // Presence value derived via PresenceUtils matches when the prepared point
    // omits presenceState entirely.
    const utils = ctx.PresenceUtils;
    assert.ok(utils && typeof utils.presenceStateFromRecord === 'function',
        'PresenceUtils.presenceStateFromRecord should be available');
    const stripPresence = (point) => {
        const copy = Object.assign({}, point);
        delete copy.presenceState;
        return copy;
    };
    // presenceStateFromRecord classifies raw record counters; feed it the
    // prepared point's away counters (presenceState omitted) and the derived
    // value must match the prepared point's presenceState.
    const recordShaped = (point) => ({
        auto_away_time: point.autoAwayTime,
        manual_away_time: point.manualAwayTime,
    });
    assert.equal(utils.presenceStateFromRecord(recordShaped(stripPresence(homePoint))), homePoint.presenceState);
    assert.equal(utils.presenceStateFromRecord(recordShaped(stripPresence(autoPoint))), autoPoint.presenceState);
    assert.equal(utils.presenceStateFromRecord(recordShaped(stripPresence(manualPoint))), manualPoint.presenceState);
    assert.equal(utils.presenceStateFromRecord(recordShaped(stripPresence(homePoint))), 'home');
    assert.equal(utils.presenceStateFromRecord(recordShaped(stripPresence(autoPoint))), 'auto-away');
    assert.equal(utils.presenceStateFromRecord(recordShaped(stripPresence(manualPoint))), 'manual-away');
    // And the viewer-level resolver agrees with the prepared states.
    assert.equal(viewer.getPresenceStateForPoint(stripPresence(homePoint)), homePoint.presenceState);
    assert.equal(viewer.getPresenceStateForPoint(stripPresence(autoPoint)), autoPoint.presenceState);
    assert.equal(viewer.getPresenceStateForPoint(stripPresence(manualPoint)), manualPoint.presenceState);

    assertNoConsoleErrors(ctx);
});

/* ------------------------------------------------------------------ */
/* 7) presenceStats math, zero/empty safety, DOM rendering            */
/*    (appended increment)                                             */
/* ------------------------------------------------------------------ */

/**
 * Six records spaced 30 minutes apart (00:00 -> 02:30 UTC). The last record
 * carries interval_minutes: 30 so it also has a duration. States in order:
 * home, auto-away, manual-away, home, auto-away, home.
 */
function makeThirtyMinuteFixture() {
    const starts = [
        '2025-01-01T00:00:00Z',
        '2025-01-01T00:30:00Z',
        '2025-01-01T01:00:00Z',
        '2025-01-01T01:30:00Z',
        '2025-01-01T02:00:00Z',
        '2025-01-01T02:30:00Z',
    ];
    return [
        makeRecord({ interval_start: starts[0] }),
        makeRecord({ interval_start: starts[1], auto_away_time: 1800 }),
        makeRecord({ interval_start: starts[2], manual_away_time: 1800 }),
        makeRecord({ interval_start: starts[3] }),
        makeRecord({ interval_start: starts[4], auto_away_time: 1800 }),
        makeRecord({ interval_start: starts[5], interval_minutes: 30 }),
    ];
}

test('presenceStats math: percentHome, away hours, episodes and durations for 30-minute-interval fixture', () => {
    const { ctx, viewer } = makeViewer();
    viewer.data = makeThirtyMinuteFixture();
    viewer.updateStats();

    const stats = viewer.presenceStats;
    assert.ok(stats, 'presenceStats snapshot should be set by updateStats()');
    // 6 records x 30 min = 180 min total; home covers 90 min (records 0, 3, 5).
    assert.ok(Math.abs(stats.percentHome - 50) < 0.01,
        `percentHome should be ~50, got ${stats.percentHome}`);
    // Auto-away: records 1 + 4 = 60 min = 1.0 h; manual-away: record 2 = 30 min = 0.5 h.
    assert.ok(Math.abs(stats.autoAwayHours - 1.0) < 0.01,
        `autoAwayHours should be ~1.0, got ${stats.autoAwayHours}`);
    assert.ok(Math.abs(stats.manualAwayHours - 0.5) < 0.01,
        `manualAwayHours should be ~0.5, got ${stats.manualAwayHours}`);
    // Episode 1 = auto-away immediately followed by manual-away (one contiguous
    // run); episode 2 = the lone auto-away record. Total 2 episodes.
    assert.equal(stats.awayEpisodes, 2);
    // Away total = 90 min over 2 episodes -> 45 min average.
    assert.equal(stats.avgAwayDurationMs, 2700000);
    // Longest contiguous away run = episode 1 = 60 min.
    assert.equal(stats.longestAwayDurationMs, 3600000);

    assertNoConsoleErrors(ctx);
});

test('renderPresenceStats writes expected DOM text for the 30-minute-interval fixture', () => {
    const { ctx, viewer } = makeViewer();
    const doc = ctx.sandbox.document;
    viewer.data = makeThirtyMinuteFixture();
    viewer.updateStats();

    assert.equal(doc.getElementById('presenceTimeHome').textContent, '50.0%');
    assert.equal(doc.getElementById('presenceAutoAwayHours').textContent, '1.0');
    assert.equal(doc.getElementById('presenceManualAwayHours').textContent, '0.5');
    assert.equal(doc.getElementById('presenceAwayEpisodes').textContent, '2');
    assert.equal(doc.getElementById('presenceAvgAwayDuration').textContent, '0h 45m');
    assert.equal(doc.getElementById('presenceLongestAwayDuration').textContent, '1h 0m');
    // Stats card is visible whenever there is data to describe.
    assert.notEqual(doc.getElementById('presenceStatsCard').style.display, 'none');

    assertNoConsoleErrors(ctx);
});

test('presenceStats is zero/NaN-safe for empty data and a single record without interval fields', () => {
    const { ctx, viewer } = makeViewer();
    const numericFields = ['percentHome', 'autoAwayHours', 'manualAwayHours',
        'avgAwayDurationMs', 'longestAwayDurationMs'];

    // Empty data: updateStats() cannot average temperatures over zero records,
    // so drive the stats path directly via renderPresenceStats (documented
    // fallback); stats must stay finite/zero and nothing may throw.
    viewer.data = [];
    assert.doesNotThrow(() => viewer.renderPresenceStats([]));
    assert.ok(viewer.presenceStats, 'presenceStats should exist for empty data');
    for (const field of numericFields) {
        assert.ok(Number.isFinite(viewer.presenceStats[field]),
            `${field} should be finite for empty data, got ${viewer.presenceStats[field]}`);
    }
    assert.equal(viewer.presenceStats.awayEpisodes, 0);

    // Single record with no interval fields: duration falls back to 0, so all
    // numeric stats remain finite and there are no away episodes.
    viewer.data = [makeRecord({ auto_away_time: 0, manual_away_time: 0 })];
    assert.doesNotThrow(() => viewer.updateStats());
    assert.ok(viewer.presenceStats, 'presenceStats should exist for a single record');
    for (const field of numericFields) {
        assert.ok(Number.isFinite(viewer.presenceStats[field]),
            `${field} should be finite for a single interval-less record, got ${viewer.presenceStats[field]}`);
    }
    assert.equal(viewer.presenceStats.awayEpisodes, 0);

    assertNoConsoleErrors(ctx);
});

/* ------------------------------------------------------------------ */
/* 8) Last-presence-change gating and away-setpoint stats             */
/*    (appended increment)                                             */
/* ------------------------------------------------------------------ */

test('presenceStats.lastChange reflects the LATEST presenceEvents entry, not the first', () => {
    const { ctx, viewer } = makeViewer();

    // getLatestPresenceChange() reads only this.getFilteredChartExtras().
    // presenceEvents; the latest entry (by timestampMs) must win.
    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [
            { timestampMs: Date.parse('2025-01-02T00:00:00Z'), structureMode: 'auto-away', changeReason: 'auto' },
            { timestampMs: Date.parse('2025-01-03T00:00:00Z'), structureMode: 'home', changeReason: 'user' },
        ],
        presenceSpans: [],
    });

    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', auto_away_time: 600 }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', manual_away_time: 300 }),
    ];
    viewer.updateStats();

    // The snapshot object is created inside the VM sandbox, so compare its
    // fields directly (deepStrictEqual would fail on the cross-realm prototype).
    assert.ok(viewer.presenceStats.lastChange && typeof viewer.presenceStats.lastChange === 'object',
        'lastChange should be an object for the latest presenceEvents entry');
    assert.equal(viewer.presenceStats.lastChange.structureMode, 'home',
        'lastChange should carry the latest entry\'s structureMode (home), not the first');
    assert.equal(viewer.presenceStats.lastChange.changeReason, 'user',
        'lastChange should carry the latest entry\'s changeReason (user), not the first');

    const lastChangeEl = ctx.sandbox.document.getElementById('presenceLastChange');
    assert.ok(lastChangeEl.textContent.includes('home'),
        `#presenceLastChange should contain the state (got "${lastChangeEl.textContent}")`);
    assert.ok(lastChangeEl.textContent.includes('user'),
        `#presenceLastChange should contain the reason (got "${lastChangeEl.textContent}")`);

    assertNoConsoleErrors(ctx);
});

test('presenceStats.lastChange stays null with empty presenceEvents even when records carry away data', () => {
    const { ctx, viewer } = makeViewer();

    // Empty presenceEvents: the last-change stat must never be inferred from
    // HVAC records, even when the records carry away counters and setpoints.
    viewer.getFilteredChartExtras = () => ({ presenceEvents: [], presenceSpans: [] });

    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', auto_away_time: 600 }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', manual_away_time: 300, away_heating_temp: 15, away_cooling_temp: 28 }),
    ];
    viewer.updateStats();

    assert.equal(viewer.presenceStats.lastChange, null,
        'lastChange must be null when presenceEvents is empty (never inferred from records)');
    assert.equal(ctx.sandbox.document.getElementById('presenceLastChange').textContent, '—',
        '#presenceLastChange should be exactly the neutral placeholder when no events exist');

    assertNoConsoleErrors(ctx);
});

test('away setpoints render as 15.0°C / 28.0°C with the row shown under temperatureUnit C', () => {
    const { ctx, viewer } = makeViewer();
    // makeViewer pins temperatureUnit = 'C'.
    assert.equal(viewer.temperatureUnit, 'C');

    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', away_heating_temp: 15, away_cooling_temp: 28 }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', away_heating_temp: 15, away_cooling_temp: 28 }),
    ];
    viewer.updateStats();

    const setpointsEl = ctx.sandbox.document.getElementById('presenceAwaySetpoints');
    assert.ok(setpointsEl.textContent.includes('Away heating'),
        `#presenceAwaySetpoints should mention Away heating (got "${setpointsEl.textContent}")`);
    assert.ok(setpointsEl.textContent.includes('Away cooling'),
        `#presenceAwaySetpoints should mention Away cooling (got "${setpointsEl.textContent}")`);
    assert.ok(setpointsEl.textContent.includes('15.0°C'),
        `#presenceAwaySetpoints should carry 15.0°C (got "${setpointsEl.textContent}")`);
    assert.ok(setpointsEl.textContent.includes('28.0°C'),
        `#presenceAwaySetpoints should carry 28.0°C (got "${setpointsEl.textContent}")`);

    const row = ctx.sandbox.document.getElementById('presenceAwaySetpointsRow');
    assert.notEqual(row.style.display, 'none',
        'the away setpoints row should be shown when setpoints exist');

    assert.ok(Math.abs(viewer.presenceStats.awayHeatingTemp - 15) < 0.01,
        `presenceStats.awayHeatingTemp should be ~15 in Celsius, got ${viewer.presenceStats.awayHeatingTemp}`);
    assert.ok(Math.abs(viewer.presenceStats.awayCoolingTemp - 28) < 0.01,
        `presenceStats.awayCoolingTemp should be ~28 in Celsius, got ${viewer.presenceStats.awayCoolingTemp}`);

    assertNoConsoleErrors(ctx);
});

test('away setpoints convert to 59.0°F / 82.4°F under temperatureUnit F', () => {
    const { ctx, viewer } = makeViewer();

    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', away_heating_temp: 15, away_cooling_temp: 28 }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', away_heating_temp: 15, away_cooling_temp: 28 }),
    ];
    viewer.updateStats();

    // Switch the display unit and re-run stats: 15°C -> 59.0°F, 28°C -> 82.4°F.
    viewer.temperatureUnit = 'F';
    viewer.updateStats();

    const setpointsEl = ctx.sandbox.document.getElementById('presenceAwaySetpoints');
    assert.ok(setpointsEl.textContent.includes('59.0°F'),
        `#presenceAwaySetpoints should carry 59.0°F (got "${setpointsEl.textContent}")`);
    assert.ok(setpointsEl.textContent.includes('82.4°F'),
        `#presenceAwaySetpoints should carry 82.4°F (got "${setpointsEl.textContent}")`);

    const row = ctx.sandbox.document.getElementById('presenceAwaySetpointsRow');
    assert.notEqual(row.style.display, 'none',
        'the away setpoints row should stay shown under Fahrenheit');

    assert.ok(Math.abs(viewer.presenceStats.awayHeatingTemp - 59) < 0.01,
        `presenceStats.awayHeatingTemp should be ~59 in Fahrenheit, got ${viewer.presenceStats.awayHeatingTemp}`);
    assert.ok(Math.abs(viewer.presenceStats.awayCoolingTemp - 82.4) < 0.01,
        `presenceStats.awayCoolingTemp should be ~82.4 in Fahrenheit, got ${viewer.presenceStats.awayCoolingTemp}`);

    assertNoConsoleErrors(ctx);
});

test('records without away setpoints hide #presenceAwaySetpointsRow without throwing', () => {
    const { ctx, viewer } = makeViewer();

    // Fresh viewer: no prepared timeSeriesData, and the extras bundle carries
    // neither presence events nor fallback setpoints.
    viewer.getFilteredChartExtras = () => ({ presenceEvents: [], presenceSpans: [] });

    const recordA = makeRecord({ interval_start: '2025-01-01T00:00:00Z', auto_away_time: 600 });
    const recordB = makeRecord({ interval_start: '2025-01-01T00:15:00Z', manual_away_time: 300 });
    recordA.away_heating_temp = null;
    recordA.away_cooling_temp = null;
    delete recordB.away_heating_temp;
    delete recordB.away_cooling_temp;
    viewer.data = [recordA, recordB];

    assert.doesNotThrow(() => viewer.updateStats(),
        'updateStats() must not throw when no away setpoints exist anywhere');

    const row = ctx.sandbox.document.getElementById('presenceAwaySetpointsRow');
    assert.equal(row.style.display, 'none',
        'the away setpoints row should be hidden when both setpoints are absent');
    assert.equal(viewer.presenceStats.awayHeatingTemp, null,
        'presenceStats.awayHeatingTemp should be null when no setpoints exist');
    assert.equal(viewer.presenceStats.awayCoolingTemp, null,
        'presenceStats.awayCoolingTemp should be null when no setpoints exist');

    assertNoConsoleErrors(ctx);
});

/* ------------------------------------------------------------------ */
/* 9) Derived-only end-to-end regression (HvacRuntime_demo.jsonl)     */
/* ------------------------------------------------------------------ */

test('derived-only demo data: charts build, no transition markers, stats stay neutral', async () => {
    const { ctx, viewer } = makeCapturingViewer();
    const records = parseDemoRecords();
    await prepareViewer(viewer, records);

    // Derived-only mode: no structuremode homeaway_history events at all.
    viewer.presenceEvents = [];
    viewer.getFilteredChartExtras = () => ({ presenceEvents: [], presenceSpans: [], awaySetpoints: [] });

    // Run the real chart construction paths over the demo time series.
    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());
    viewer.createTemperatureChart(viewer.getFilteredTimeSeriesData());
    viewer.createTargetChart(viewer.getFilteredTimeSeriesData());

    // Presence chart: three stacked datasets, finite numeric y values.
    const presenceChart = viewer.charts.presence;
    assert.ok(presenceChart, 'the presence chart should exist after createPresenceChart()');
    const datasets = presenceChart.config.data.datasets;
    assert.equal(datasets.length, 3, 'the presence chart should carry three datasets');
    const stacks = datasets.map((ds) => ds.stack);
    assert.ok(stacks[0] !== undefined && stacks[0] !== null, 'datasets should carry a stack id');
    assert.equal(stacks[0], stacks[1], 'all datasets share one stack');
    assert.equal(stacks[1], stacks[2], 'all datasets share one stack');
    let totalPoints = 0;
    for (const ds of datasets) {
        assert.ok(Array.isArray(ds.data), `dataset ${ds.label} should carry a data array`);
        for (const point of ds.data) {
            assert.equal(typeof point.y, 'number', `every ${ds.label} point y should be numeric`);
            assert.ok(Number.isFinite(point.y), `every ${ds.label} point y should be finite`);
            totalPoints += 1;
        }
    }
    assert.ok(totalPoints > 0, 'the presence chart should carry plotted points');

    // presenceBackground plugin registered exactly once on Temperature/Target.
    for (const key of ['temperature', 'target']) {
        const ids = chartPluginIds(viewer.charts[key]);
        const count = ids.filter((id) => id === 'presenceShading').length;
        assert.equal(count, 1, `the ${key} chart should include presenceShading exactly once (got ${ids.join(', ')})`);
    }

    // Transition markers: derived-only mode must draw zero strokes. Drive the
    // chart-local plugin's draw hook with an empty presenceEvents bundle.
    const markerPlugin = findPresencePlugin(presenceChart);
    assert.ok(markerPlugin, 'the presence chart should carry the transition-markers plugin');
    const ts = viewer.getFilteredTimeSeriesData();
    const bucketMin = Math.min(...ts.map((d) => d.x));
    const bucketMax = Math.max(...ts.map((d) => d.x));
    const markerChart = makePluginChart({ min: bucketMin, max: bucketMax });
    assert.doesNotThrow(() => markerPlugin.afterDatasetsDraw(markerChart),
        'the transition-markers hook must not throw in derived-only mode');
    assert.equal(markerChart.ctx.strokes.length, 0,
        'no transition markers should be drawn when presenceEvents is empty');

    // Coverage note: ~30 days wording, visible.
    const note = ctx.sandbox.document.getElementById('presenceCoverageNote');
    assert.ok(note.textContent.includes('~30 days'),
        'the ~30-day coverage wording should be present');
    assert.ok(/no exact transition log/i.test(note.textContent),
        `note should state that no exact transition log is available (got "${note.textContent}")`);
    assert.notEqual(note.style.display, 'none', 'the coverage note should stay visible');

    // Stats: neutral lastChange, sane derived presence numbers.
    viewer.data = records;
    assert.doesNotThrow(() => viewer.updateStats(),
        'updateStats() must not throw on derived-only demo data');
    const stats = viewer.presenceStats;
    assert.ok(Number.isFinite(stats.percentHome) && stats.percentHome >= 0 && stats.percentHome <= 100,
        `percentHome should be finite within [0, 100] (got ${stats.percentHome})`);
    assert.ok(Number.isFinite(stats.autoAwayHours) && stats.autoAwayHours >= 0,
        `autoAwayHours should be finite and >= 0 (got ${stats.autoAwayHours})`);
    assert.ok(Number.isFinite(stats.manualAwayHours) && stats.manualAwayHours >= 0,
        `manualAwayHours should be finite and >= 0 (got ${stats.manualAwayHours})`);
    assert.ok(Number.isFinite(stats.awayEpisodes) && stats.awayEpisodes >= 0,
        `awayEpisodes should be numeric and >= 0 (got ${stats.awayEpisodes})`);
    assert.ok(Number.isFinite(stats.avgAwayDurationMs),
        `avgAwayDurationMs should be finite (got ${stats.avgAwayDurationMs})`);
    assert.ok(Number.isFinite(stats.longestAwayDurationMs),
        `longestAwayDurationMs should be finite (got ${stats.longestAwayDurationMs})`);
    assert.equal(stats.lastChange, null,
        'lastChange must be null in derived-only mode (no structuremode log)');
    assert.equal(ctx.sandbox.document.getElementById('presenceLastChange').textContent, '—',
        '#presenceLastChange should be exactly the neutral placeholder');

    assertNoConsoleErrors(ctx);
});

/* ------------------------------------------------------------------ */
/* 10) Appended regression increment: stats gap/partial-away credits,  */
/*     episode breaks at gaps, last-change timestamp rendering, and    */
/*     prepared-point away-setpoint unit safety                        */
/* ------------------------------------------------------------------ */

const DAY_MS = 24 * HOUR;

test('stats gap regression: an auto-away record followed by a two-day gap credits only observed away time', () => {
    const { ctx, viewer } = makeViewer();

    // An auto-away record (10 recorded away seconds... 600 seconds = 10 min)
    // followed by a two-day gap and then a home record. The unobserved gap
    // must never be credited as away time.
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', auto_away_time: 600 }),
        makeRecord({ interval_start: '2025-01-03T00:00:00Z' }),
    ];
    viewer.data = records;
    viewer.updateStats();

    const stats = viewer.presenceStats;
    // autoAwayHours reflects ONLY the observed away interval (10 minutes),
    // not the two-day gap.
    assert.ok(Math.abs(stats.autoAwayHours - 600 / 3600) < 0.001,
        `autoAwayHours should be ~0.1667 (10 min), got ${stats.autoAwayHours}`);
    // longestAwayDurationMs equals the away episode length, not days.
    assert.equal(stats.longestAwayDurationMs, 600000,
        `longestAwayDurationMs should be the 10-minute episode (600000 ms), got ${stats.longestAwayDurationMs}`);
    // percentHome together with away hours accounts for observed coverage
    // only: the away share equals the recorded 10 minutes and the home share
    // covers the rest of the observed coverage — the two-day gap (172800000
    // ms) is never credited as away time.
    assert.ok(stats.percentHome >= 0 && stats.percentHome <= 100,
        `percentHome should stay within [0, 100], got ${stats.percentHome}`);
    assert.ok(stats.autoAwayHours * 3600000 <= 600000 + 1,
        `away time should never exceed the recorded 600000 ms, got ${stats.autoAwayHours * 3600000}`);
    // The two-day gap must not inflate the away total: away hours stay far
    // below the 48 hours the gap would contribute if it were credited.
    assert.ok(stats.autoAwayHours < 1,
        `autoAwayHours should stay below 1 (the 48h gap is unobserved), got ${stats.autoAwayHours}`);

    // Exact coverage numbers: the gap-based cadence fallback is clamped to
    // the production cap (PRESENCE_CADENCE_FALLBACK_CAP_MS, 1 h), so the
    // observed coverage is exactly 2 x capMs = 2 h — never the 96 h the raw
    // two-day span would imply, and never the ~99.8% the old gap-crediting
    // behaviour produced.
    const capMs = readPresenceCadenceCapMs();
    assert.equal(capMs, 60 * 60 * 1000,
        `the production cadence fallback cap should be the documented 1 h, got ${capMs}`);
    assert.equal(stats.awayEpisodes, 1,
        `the two-day gap should break the run into exactly 1 away episode, got ${stats.awayEpisodes}`);
    const expectedPercentHome = (2 * capMs - 600000) / (2 * capMs) * 100;
    assert.ok(Math.abs(stats.percentHome - expectedPercentHome) < 0.01,
        `percentHome should be exactly ${expectedPercentHome} (2 x 1h coverage minus the 600000 ms away), got ${stats.percentHome}`);
    assert.ok(stats.percentHome < 99,
        `percentHome must stay below 99 (gap-crediting produced ~99.8), got ${stats.percentHome}`);
    // The coverage total implied by percentHome + away hours is exactly 2 h:
    // total = awayMs / (1 - percentHome/100). Explicitly fail on 96 h.
    const impliedCoverageMs = (stats.autoAwayHours * 3600000) / (1 - stats.percentHome / 100);
    assert.ok(Math.abs(impliedCoverageMs - 2 * capMs) < 1,
        `implied coverage total should be 2 x capMs (7200000 ms), got ${impliedCoverageMs}`);
    assert.ok(Math.abs(impliedCoverageMs - 96 * 3600000) > 1,
        `coverage must never be the raw 96 h two-day span, got ${impliedCoverageMs}`);

    assertNoConsoleErrors(ctx);
});

test('stats partial-away interval: 600 recorded away seconds in a 30-minute record yield ~10 away and ~20 home minutes', async () => {
    const { ctx, viewer } = makeViewer();

    // A 30-minute record carrying auto_away_time: 600 (10 minutes), followed
    // by a home record 30 minutes later. The partial-away record's own
    // coverage must split into 10 recorded away minutes + 20 home minutes.
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', interval_minutes: 30, auto_away_time: 600 }),
        makeRecord({ interval_start: '2025-01-01T00:30:00Z', interval_minutes: 30 }),
    ];
    viewer.data = records;
    viewer.updateStats();

    const stats = viewer.presenceStats;
    // 10 recorded away minutes out of the observed coverage.
    assert.ok(Math.abs(stats.autoAwayHours - 10 / 60) < 0.001,
        `autoAwayHours should be ~10/60, got ${stats.autoAwayHours}`);
    // The remaining 20 minutes of the partial-away record count as home: the
    // observed coverage is 60 minutes (2 x 30), 10 of them away, so home
    // covers the other 50 minutes (the 20 from the partial record plus the
    // 30 from the following home record).
    assert.ok(Math.abs(stats.percentHome - (50 / 60) * 100) < 0.5,
        `percentHome should be ~83.3 (50 of 60 observed minutes), got ${stats.percentHome}`);
    assert.equal(stats.longestAwayDurationMs, 600000,
        `longestAwayDurationMs should be the 600000 ms partial-away interval, got ${stats.longestAwayDurationMs}`);

    // The chart built from the same records must agree: the bucket covering
    // the partial-away record carries 10 auto-away minutes and 20 home
    // minutes — the remaining 20 minutes of that record counted as home.
    viewer.runtimeAggregation = '15min';
    await prepareViewer(viewer, records);
    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());
    const datasets = viewer.charts.presence.config.data.datasets;
    const [homeDs, autoDs] = datasets;
    assert.ok(autoDs.data.length >= 1 && homeDs.data.length >= 1,
        'the presence chart should carry bucket points for the fixture');
    assert.ok(Math.abs(autoDs.data[0].y - 10) < 0.001,
        `first bucket auto-away should be ~10 minutes, got ${autoDs.data[0].y}`);
    assert.ok(Math.abs(homeDs.data[0].y - 20) < 0.001,
        `first bucket home should be ~20 minutes (30 - 10), got ${homeDs.data[0].y}`);
    const autoTotal = autoDs.data.reduce((sum, point) => sum + point.y, 0);
    assert.ok(Math.abs(autoTotal - 10) < 0.001,
        `chart auto-away total should be ~10 minutes, got ${autoTotal}`);

    assertNoConsoleErrors(ctx);
});

test('awayEpisodes break at a multi-day coverage gap but stay one run across a contiguous auto-away -> manual-away pair', () => {
    const { ctx, viewer } = makeViewer();

    // Case A: an away record, a multi-day gap, then another away record. The
    // records carry 15-minute intervals, so the multi-day gap exceeds the
    // nominal coverage and breaks the run: two episodes.
    const gapped = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', interval_minutes: 15, auto_away_time: 600 }),
        makeRecord({ interval_start: '2025-01-04T00:00:00Z', interval_minutes: 15, auto_away_time: 600 }),
    ];
    viewer.data = gapped;
    viewer.updateStats();
    assert.equal(viewer.presenceStats.awayEpisodes, 2,
        `a multi-day gap should break the away run into 2 episodes, got ${viewer.presenceStats.awayEpisodes}`);

    // Case B: a contiguous auto-away -> manual-away pair is one episode.
    const contiguous = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', auto_away_time: 600 }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', manual_away_time: 300 }),
    ];
    viewer.data = contiguous;
    viewer.updateStats();
    assert.equal(viewer.presenceStats.awayEpisodes, 1,
        `a contiguous auto-away -> manual-away pair should be 1 episode, got ${viewer.presenceStats.awayEpisodes}`);

    assertNoConsoleErrors(ctx);
});

test('presenceStats.lastChange carries timestampMs and #presenceLastChange renders state, reason and a time', () => {
    const { ctx, viewer } = makeViewer();

    const latestMs = Date.parse('2025-01-03T04:05:00Z');
    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [
            { timestampMs: latestMs, structureMode: 'home', changeReason: 'user' },
        ],
        presenceSpans: [],
        awaySetpoints: [],
    });
    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', auto_away_time: 600 }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', manual_away_time: 300 }),
    ];
    viewer.updateStats();

    const lastChange = viewer.presenceStats.lastChange;
    assert.ok(lastChange && typeof lastChange === 'object',
        'lastChange should be an object for the latest presenceEvents entry');
    // Deep-equal on the documented keys (cross-realm objects: compare fields).
    assert.equal(lastChange.structureMode, 'home',
        `lastChange.structureMode should be 'home', got ${lastChange.structureMode}`);
    assert.equal(lastChange.changeReason, 'user',
        `lastChange.changeReason should be 'user', got ${lastChange.changeReason}`);
    assert.equal(lastChange.timestampMs, latestMs,
        `lastChange.timestampMs should be ${latestMs}, got ${lastChange.timestampMs}`);
    assert.deepEqual(
        { structureMode: lastChange.structureMode, changeReason: lastChange.changeReason, timestampMs: lastChange.timestampMs },
        { structureMode: 'home', changeReason: 'user', timestampMs: latestMs },
        'lastChange should deep-equal the documented keys');

    const lastChangeEl = ctx.sandbox.document.getElementById('presenceLastChange');
    assert.ok(lastChangeEl.textContent.includes('home'),
        `#presenceLastChange should contain the state (got "${lastChangeEl.textContent}")`);
    assert.ok(lastChangeEl.textContent.includes('user'),
        `#presenceLastChange should contain the reason (got "${lastChangeEl.textContent}")`);
    // A rendered time beyond state/reason: either a clock time or the
    // localized date of that timestamp.
    const renderedTime = /\d{1,2}:\d{2}/.test(lastChangeEl.textContent)
        || lastChangeEl.textContent.includes(new Date(latestMs).toLocaleDateString());
    assert.ok(renderedTime,
        `#presenceLastChange should carry a rendered time (got "${lastChangeEl.textContent}")`);

    assertNoConsoleErrors(ctx);
});

test('away setpoints from already display-unit prepared points are not converted a second time', async () => {
    // Celsius mode: prepared points already carry display-unit values.
    {
        const { ctx, viewer } = makeViewer();
        assert.equal(viewer.temperatureUnit, 'C');

        const rawRecords = [
            makeRecord({ interval_start: '2025-01-01T00:00:00Z', away_heating_temp: 15, away_cooling_temp: 28 }),
            makeRecord({ interval_start: '2025-01-01T00:15:00Z', away_heating_temp: 15, away_cooling_temp: 28 }),
        ];
        await prepareViewer(viewer, rawRecords);
        assert.ok(viewer.timeSeriesData.every((point) => point.awayHeatingTemp === 15 && point.awayCoolingTemp === 28),
            'prepared points should carry display-unit setpoints in C mode');

        // Records WITHOUT the raw away setpoint fields: the fallback source
        // (prepared points) must be used, and not converted again.
        const stripped = rawRecords.map((record) => {
            const copy = Object.assign({}, record);
            delete copy.away_heating_temp;
            delete copy.away_cooling_temp;
            return copy;
        });
        viewer.data = stripped;
        viewer.updateStats();

        const setpointsEl = ctx.sandbox.document.getElementById('presenceAwaySetpoints');
        assert.ok(setpointsEl.textContent.includes('15.0°C'),
            `#presenceAwaySetpoints should carry 15.0°C, got "${setpointsEl.textContent}"`);
        assert.ok(setpointsEl.textContent.includes('28.0°C'),
            `#presenceAwaySetpoints should carry 28.0°C, got "${setpointsEl.textContent}"`);
        assert.ok(Math.abs(viewer.presenceStats.awayHeatingTemp - 15) < 0.01,
            `presenceStats.awayHeatingTemp should be ~15, got ${viewer.presenceStats.awayHeatingTemp}`);
        assert.ok(Math.abs(viewer.presenceStats.awayCoolingTemp - 28) < 0.01,
            `presenceStats.awayCoolingTemp should be ~28, got ${viewer.presenceStats.awayCoolingTemp}`);

        assertNoConsoleErrors(ctx);
    }

    // Fahrenheit mode: the same raw record values convert once to 59.0°F / 82.4°F.
    {
        const { ctx, viewer } = makeViewer();
        viewer.temperatureUnit = 'F';

        const rawRecords = [
            makeRecord({ interval_start: '2025-01-01T00:00:00Z', away_heating_temp: 15, away_cooling_temp: 28 }),
            makeRecord({ interval_start: '2025-01-01T00:15:00Z', away_heating_temp: 15, away_cooling_temp: 28 }),
        ];
        await prepareViewer(viewer, rawRecords);
        assert.ok(viewer.timeSeriesData.every((point) => Math.abs(point.awayHeatingTemp - 59) < 0.01 && Math.abs(point.awayCoolingTemp - 82.4) < 0.01),
            'prepared points should carry display-unit setpoints in F mode');

        const stripped = rawRecords.map((record) => {
            const copy = Object.assign({}, record);
            delete copy.away_heating_temp;
            delete copy.away_cooling_temp;
            return copy;
        });
        viewer.data = stripped;
        viewer.updateStats();

        const setpointsEl = ctx.sandbox.document.getElementById('presenceAwaySetpoints');
        assert.ok(setpointsEl.textContent.includes('59.0°F'),
            `#presenceAwaySetpoints should carry 59.0°F, got "${setpointsEl.textContent}"`);
        assert.ok(setpointsEl.textContent.includes('82.4°F'),
            `#presenceAwaySetpoints should carry 82.4°F, got "${setpointsEl.textContent}"`);
        assert.ok(Math.abs(viewer.presenceStats.awayHeatingTemp - 59) < 0.01,
            `presenceStats.awayHeatingTemp should be ~59, got ${viewer.presenceStats.awayHeatingTemp}`);
        assert.ok(Math.abs(viewer.presenceStats.awayCoolingTemp - 82.4) < 0.01,
            `presenceStats.awayCoolingTemp should be ~82.4, got ${viewer.presenceStats.awayCoolingTemp}`);

        assertNoConsoleErrors(ctx);
    }
});

/* ------------------------------------------------------------------ */
/* 11) Appended regressions: mid-bucket daily first bucket inside the */
/*     x-domain (presence_domain_clips_first_bucket), and no          */
/*     aggregateRuntime re-request from the runtimeAggregated handler  */
/*     (runtime_aggregated_presence_refresh_loop)                     */
/* ------------------------------------------------------------------ */

test('daily aggregation with a mid-bucket date filter keeps the first daily bucket inside the x-domain', async () => {
    const { ctx, viewer } = makeViewer();
    viewer.runtimeAggregation = 'daily';

    // Four 15-minute records starting MID-DAY (14:30 UTC), each carrying away
    // counters so the daily bucket is non-empty: 4 x (auto 10 + manual 5).
    const records = [
        makeRecord({ interval_start: '2025-01-01T14:30:00Z', auto_away_time: 600, manual_away_time: 300 }),
        makeRecord({ interval_start: '2025-01-01T14:45:00Z', auto_away_time: 600, manual_away_time: 300 }),
        makeRecord({ interval_start: '2025-01-01T15:00:00Z', auto_away_time: 600, manual_away_time: 300 }),
        makeRecord({ interval_start: '2025-01-01T15:15:00Z', auto_away_time: 600, manual_away_time: 300 }),
    ];
    await prepareViewer(viewer, records);

    // Active date filter starting mid-bucket: 14:30 -> 15:30 UTC. The daily
    // bucket for 2025-01-01 starts at 00:00 UTC, far below the filter start.
    const filterStartMs = Date.parse('2025-01-01T14:30:00Z');
    const filterEndMs = Date.parse('2025-01-01T15:30:00Z');
    viewer.activeDateRange = { startMs: filterStartMs, endMs: filterEndMs };

    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const chart = viewer.charts.presence;
    assert.ok(chart, 'the presence chart should exist after createPresenceChart()');
    const xScale = ((chart.config.options || {}).scales || {}).x || {};
    assert.equal(typeof xScale.min, 'number',
        `the chart config should carry a numeric x-scale min (got ${xScale.min})`);
    assert.equal(typeof xScale.max, 'number',
        `the chart config should carry a numeric x-scale max (got ${xScale.max})`);

    // The first plotted bucket is the daily bucket for 2025-01-01, drawn at
    // its bucket start (00:00 UTC). Under the old bucket-start-clipped domain
    // (min = filter start 14:30) this bar fell OUTSIDE the scale; the domain
    // must cover every plotted bucket x.
    const datasets = chart.config.data.datasets;
    assert.equal(datasets.length, 3, 'the presence chart should carry three datasets');
    const [homeDs, autoDs, manualDs] = datasets;
    assert.equal(autoDs.data.length, 1, 'the four records should collapse into one daily bucket');
    const firstBucketMs = (autoDs.data[0].x instanceof Date)
        ? autoDs.data[0].x.getTime()
        : Number(autoDs.data[0].x);
    assert.ok(firstBucketMs >= xScale.min,
        `the first plotted bucket x (${firstBucketMs}) must be >= xScale.min (${xScale.min})`);
    assert.ok(firstBucketMs <= xScale.max,
        `the first plotted bucket x (${firstBucketMs}) must be <= xScale.max (${xScale.max})`);

    // The bucket is plotted, not dropped: it still carries the summed away
    // minutes for the fixture (4 x 10 auto, 4 x 5 manual; home = 60 - 60 = 0).
    assert.equal(autoDs.data[0].y, 40, 'the daily bucket should carry 4 x 10 = 40 auto-away minutes');
    assert.equal(manualDs.data[0].y, 20, 'the daily bucket should carry 4 x 5 = 20 manual-away minutes');
    assert.equal(homeDs.data[0].y, 0, 'home should be observed coverage (60) minus away (60) = 0');

    // Final-bucket marker contract intact: the x-domain max still covers the
    // last record's covered end (15:15 + 15-minute spacing = 15:30 UTC), so a
    // transition inside the final bucket stays within the scale range.
    const lastRecordEndMs = Date.parse('2025-01-01T15:15:00Z') + 15 * 60 * 1000;
    assert.ok(xScale.max >= lastRecordEndMs,
        `xScale.max (${xScale.max}) must cover the final record's covered end (${lastRecordEndMs})`);

    assertNoConsoleErrors(ctx);
});

test('runtimeAggregated handler rebuilds the presence chart without re-requesting aggregateRuntime from the worker', async () => {
    const { ctx, viewer } = makeViewer();

    // The harness document caches stub elements by id, so #presenceChart is
    // always reachable; updatePresenceChart()/createPresenceChart() rely on it.
    const canvas = ctx.sandbox.document.getElementById('presenceChart');
    assert.ok(canvas, 'the stub document should provide a #presenceChart element');

    // 1500 raw 15-minute records (first four carry away counters) so the
    // filtered series exceeds the >1000-point worker threshold and any
    // createRuntimeChart() call would take the dataWorker.postMessage path.
    const bigRecords = [];
    const bigBaseMs = Date.parse('2025-01-01T00:00:00Z');
    for (let i = 0; i < 1500; i += 1) {
        const iso = new Date(bigBaseMs + i * 15 * 60 * 1000).toISOString();
        const away = i < 4 ? { auto_away_time: 600, manual_away_time: 300 } : {};
        bigRecords.push(makeRecord(Object.assign({ interval_start: iso }, away)));
    }
    await prepareViewer(viewer, bigRecords);

    assert.ok(viewer.getFilteredTimeSeriesData().length > 1000,
        'the filtered series should exceed the 1000-point worker threshold');

    // Recording dataWorker stub: every postMessage is captured.
    const posted = [];
    viewer.dataWorker = { postMessage: (msg) => { posted.push(msg); } };
    viewer.showLoading = () => {};

    // Dispatch ONE synthetic runtimeAggregated worker message into the real
    // handler. The payload shape matches handleWorkerMessage()'s destructuring
    // ({ type, data, aggregationType }) and the worker's own reply contract.
    const aggregatedRuntime = [
        { x: new Date(Date.parse('2025-01-01T00:00:00Z')), coolingTime: 2, heatingTime: 3 },
    ];
    viewer.handleWorkerMessage({
        type: 'runtimeAggregated',
        data: aggregatedRuntime,
        aggregationType: '15min',
    });

    // Zero aggregateRuntime re-requests from the handler: the presence rebuild
    // must never re-enter the worker (the old loop re-posted here forever).
    assert.equal(posted.length, 0,
        `the runtimeAggregated handler must not post any worker message (got ${posted.length}: ${JSON.stringify(posted.map((m) => m && m.type))})`);

    // ...while the presence chart IS rebuilt from the current filtered series
    // (1500 fifteen-minute buckets; the first four carry the away counters).
    const chart = viewer.charts.presence;
    assert.ok(chart, 'the runtimeAggregated handler should rebuild viewer.charts.presence');
    assert.equal(chart.config.data.datasets.length, 3,
        'the rebuilt presence chart should carry three datasets');
    const [homeDs, autoDs, manualDs] = chart.config.data.datasets;
    assert.equal(autoDs.data.length, 1500,
        'the rebuilt chart should bucket all 1500 records as 15-minute points');
    assert.equal(autoDs.data[0].y, 10, 'auto-away should be 600s / 60 = 10 minutes');
    assert.equal(manualDs.data[0].y, 5, 'manual-away should be 300s / 60 = 5 minutes');
    assert.equal(homeDs.data[0].y, 0, 'home absorbs the remainder: 15 - (10 + 5) = 0');
    // The runtime chart was also rebuilt from the delivered aggregated data.
    assert.ok(viewer.charts.runtime, 'the runtime chart should be rebuilt by the handler');

    assertNoConsoleErrors(ctx);
});

test('refreshRuntimeAggregationCharts() still posts exactly one aggregateRuntime message for a >1000-point viewer', async () => {
    const { ctx, viewer } = makeViewer();

    // Same >1000-point setup as the loop regression: the selector refresh path
    // must still request aggregation exactly once (not zero, not twice).
    const bigRecords = [];
    const bigBaseMs = Date.parse('2025-01-01T00:00:00Z');
    for (let i = 0; i < 1500; i += 1) {
        bigRecords.push(makeRecord({
            interval_start: new Date(bigBaseMs + i * 15 * 60 * 1000).toISOString(),
        }));
    }
    await prepareViewer(viewer, bigRecords);

    const posted = [];
    viewer.dataWorker = { postMessage: (msg) => { posted.push(msg); } };
    viewer.showLoading = () => {};

    assert.equal(typeof viewer.refreshRuntimeAggregationCharts, 'function',
        'the selector listener should call refreshRuntimeAggregationCharts()');
    viewer.refreshRuntimeAggregationCharts();

    assert.equal(posted.length, 1,
        `the selector refresh path should post exactly one worker message (got ${posted.length})`);
    assert.equal(posted[0].type, 'aggregateRuntime',
        `the single posted message should be the aggregateRuntime request (got ${posted[0].type})`);
    assert.equal(posted[0].data.aggregationType, viewer.runtimeAggregation,
        'the aggregateRuntime request should carry the current aggregation type');

    // The presence chart is rebuilt from the same filtered series.
    assert.ok(viewer.charts.presence, 'the refresh path should rebuild the presence chart');
    assert.equal(viewer.charts.presence.config.data.datasets.length, 3,
        'the rebuilt presence chart should carry three datasets');

    assertNoConsoleErrors(ctx);
});

/* ------------------------------------------------------------------ */
/* 12) Appended regressions: exact two-day-gap coverage numbers,      */
/*     mid-interval filter agreement between chart and stats, the     */
/*     pre-first-bucket transition marker pixel, and out-of-selection */
/*     away setpoint omission with single-conversion rendering        */
/* ------------------------------------------------------------------ */

test('mid-interval filter: chart buckets and presence stats agree on exactly 22 observed minutes', async () => {
    const { ctx, viewer } = makeViewer();
    viewer.runtimeAggregation = '15min';

    // Four 15-minute records; the second carries the recorded away counter.
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', interval_minutes: 15 }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', interval_minutes: 15, auto_away_time: 600 }),
        makeRecord({ interval_start: '2025-01-01T00:30:00Z', interval_minutes: 15 }),
        makeRecord({ interval_start: '2025-01-01T00:45:00Z', interval_minutes: 15 }),
    ];
    await prepareViewer(viewer, records);

    // Filter ending MID-interval: 22 observed minutes (00:00 -> 00:22).
    const startMs = Date.parse('2025-01-01T00:00:00Z');
    const endMs = Date.parse('2025-01-01T00:22:00Z');
    viewer.activeDateRange = { startMs, endMs };

    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());
    viewer.updateStats();

    const chart = viewer.charts.presence;
    assert.ok(chart, 'the presence chart should exist after createPresenceChart()');
    const datasets = chart.config.data.datasets;
    assert.equal(datasets.length, 3, 'the presence chart should carry three datasets');

    // Chart side: the three datasets summed over all buckets total exactly
    // the 22 observed minutes — the mid-interval filter end clips coverage,
    // it never extends it to the full 60-minute record span.
    const chartTotalMinutes = datasets.reduce((sum, ds) =>
        sum + ds.data.reduce((bucketSum, point) => bucketSum + point.y, 0), 0);
    assert.ok(Math.abs(chartTotalMinutes - 22) < 0.001,
        `chart bucket minutes should total exactly 22, got ${chartTotalMinutes}`);

    // Away hours from the chart match the stats snapshot.
    const autoDs = datasets.find((ds) => /auto.?away/i.test(ds.label));
    assert.ok(autoDs, 'the chart should carry an Auto-Away dataset');
    const chartAutoMinutes = autoDs.data.reduce((sum, point) => sum + point.y, 0);
    const stats = viewer.presenceStats;
    assert.ok(Math.abs(chartAutoMinutes / 60 - stats.autoAwayHours) < 0.001,
        `chart auto-away hours (${chartAutoMinutes / 60}) should match stats autoAwayHours (${stats.autoAwayHours})`);

    // Stats side: away hours + home share account for exactly the 22 observed
    // minutes (not the 60-minute full-record span). The 00:15 record's away
    // counter is proportionally clipped to the 7 in-window minutes, so the
    // observed split is 4.667 away + 17.333 home minutes.
    const statsTotalMinutes = stats.autoAwayHours * 60 + (stats.percentHome / 100) * 22;
    assert.ok(Math.abs(statsTotalMinutes - 22) < 0.001,
        `stats coverage implied by away hours + home share should be 22 minutes, got ${statsTotalMinutes}`);
    const clippedAwayMinutes = (600 * (7 / 15)) / 60; // 4.667 away minutes
    assert.ok(Math.abs(stats.autoAwayHours - clippedAwayMinutes / 60) < 0.001,
        `autoAwayHours should be the clipped ${clippedAwayMinutes} away minutes, got ${stats.autoAwayHours}`);
    assert.ok(Math.abs(stats.percentHome - ((22 - clippedAwayMinutes) / 22) * 100) < 0.01,
        `percentHome should be the ${22 - clippedAwayMinutes} home minutes of the 22 observed minutes, got ${stats.percentHome}`);
    assert.ok(stats.autoAwayHours * 3600000 <= 600000 + 1,
        `away time should never exceed the recorded 600000 ms, got ${stats.autoAwayHours * 3600000}`);

    assertNoConsoleErrors(ctx);
});

test('pre-first-bucket transition: the 10:08 marker lies inside the x-domain and strokes at its exact pixel', async () => {
    const { ctx, viewer } = makeViewer();
    viewer.runtimeAggregation = '15min';

    // Records at 10:15 / 10:30 / 10:45 with 15-minute intervals; the filter
    // starts at 10:05, BEFORE the first retained record.
    const records = [
        makeRecord({ interval_start: '2025-01-01T10:15:00Z', interval_minutes: 15 }),
        makeRecord({ interval_start: '2025-01-01T10:30:00Z', interval_minutes: 15 }),
        makeRecord({ interval_start: '2025-01-01T10:45:00Z', interval_minutes: 15 }),
    ];
    await prepareViewer(viewer, records);

    const filterStartMs = Date.parse('2025-01-01T10:05:00Z');
    const filterEndMs = Date.parse('2025-01-01T10:55:00Z');
    viewer.activeDateRange = { startMs: filterStartMs, endMs: filterEndMs };

    // A transition at 10:08 — between the filter start and the first retained
    // record (10:15). It must never be clipped by the bucket starts.
    const transitionMs = Date.parse('2025-01-01T10:08:00Z');
    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [{ timestampMs: transitionMs, structureMode: 'away', changeReason: 'auto' }],
        presenceSpans: [],
        awaySetpoints: [],
    });

    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const chart = viewer.charts.presence;
    assert.ok(chart, 'the presence chart should exist after createPresenceChart()');

    // Derive the x-domain from the chart config (fallback: dataset x range).
    const xScaleOptions = ((chart.config.options || {}).scales || {}).x || {};
    let min = xScaleOptions.min;
    let max = xScaleOptions.max;
    if (typeof min !== 'number' || typeof max !== 'number') {
        const allX = chart.config.data.datasets.flatMap((ds) => ds.data.map((point) => (
            point.x instanceof Date ? point.x.getTime() : Number(point.x)
        )));
        min = Math.min(...allX);
        max = Math.max(...allX);
    }
    assert.ok(typeof min === 'number' && typeof max === 'number' && isFinite(min) && isFinite(max),
        `the x-domain should be finite numeric bounds (got min=${min}, max=${max})`);
    assert.ok(min <= transitionMs && transitionMs <= max,
        `the x-domain [${min}, ${max}] must contain the 10:08 transition (${transitionMs})`);

    // The first retained bucket starts at 10:15; the domain must not clip it.
    const datasets = chart.config.data.datasets;
    const firstBucketMs = datasets.reduce((earliest, ds) => {
        if (!ds.data.length) return earliest;
        const x = ds.data[0].x instanceof Date ? ds.data[0].x.getTime() : Number(ds.data[0].x);
        return Math.min(earliest, x);
    }, Infinity);
    assert.ok(firstBucketMs >= min,
        `the first retained bucket (${firstBucketMs}) must be >= x-domain min (${min})`);

    // Drive the chart-local presenceTransitionMarkers hook against a linear
    // scale over the same [min, max]: exactly one stroke, at the 10:08 pixel.
    const markerPlugin = findPresencePlugin(chart);
    assert.ok(markerPlugin, 'the presence chart should carry the transition-markers plugin');
    const markerChart = makePluginChart({ min, max });
    markerPlugin.afterDatasetsDraw(markerChart);
    assert.equal(markerChart.ctx.strokes.length, 1,
        `exactly one marker stroke expected, got ${markerChart.ctx.strokes.length}`);
    const expectedPixel = ((transitionMs - min) / (max - min)) * 400;
    assert.ok(Math.abs(markerChart.ctx.strokes[0] - expectedPixel) <= 1,
        `the marker stroke should land at the 10:08 pixel (~${expectedPixel}), got ${markerChart.ctx.strokes[0]}`);
    // The marker is never drawn left of the x-domain start: the 10:08
    // transition sits between the filter start (10:05) and the first retained
    // bucket (10:15), so its pixel must be >= the domain-left pixel and
    // strictly left of the first bucket's pixel (never clipped away).
    const firstBucketPixel = ((firstBucketMs - min) / (max - min)) * 400;
    assert.ok(markerChart.ctx.strokes[0] >= 0,
        `the marker pixel (${markerChart.ctx.strokes[0]}) must be >= the domain-left pixel (0)`);
    assert.ok(markerChart.ctx.strokes[0] < firstBucketPixel,
        `the 10:08 marker pixel (${markerChart.ctx.strokes[0]}) should sit left of the first bucket pixel (${firstBucketPixel})`);

    assertNoConsoleErrors(ctx);
});

test('out-of-selection away setpoints are omitted under a C->F toggle; an in-range 15°C setpoint converts exactly once', () => {
    const { ctx, viewer } = makeViewer();

    // In-window record carries the raw 15°C / 28°C setpoints; the only other
    // setpoint-bearing record sits AFTER the selection ends (10:00 > 09:55).
    const inRange = makeRecord({ interval_start: '2025-01-01T09:00:00Z', away_heating_temp: 15, away_cooling_temp: 28 });
    const outOfRange = makeRecord({ interval_start: '2025-01-01T10:00:00Z', away_heating_temp: 15, away_cooling_temp: 28 });
    viewer.data = [inRange, outOfRange];
    viewer.activeDateRange = {
        startMs: Date.parse('2025-01-01T08:00:00Z'),
        endMs: Date.parse('2025-01-01T09:55:00Z'),
    };

    // Start in Celsius: the in-range raw values render as 15.0°C / 28.0°C.
    assert.equal(viewer.temperatureUnit, 'C');
    viewer.updateStats();
    const setpointsEl = ctx.sandbox.document.getElementById('presenceAwaySetpoints');
    assert.ok(setpointsEl.textContent.includes('15.0°C'),
        `Celsius mode should carry 15.0°C (got "${setpointsEl.textContent}")`);

    // Toggle to Fahrenheit: 15°C converts exactly once to 59.0°F. No double
    // conversion (which would yield ~102°F) and no raw '15'/'28' leakage.
    viewer.temperatureUnit = 'F';
    viewer.updateStats();
    assert.ok(setpointsEl.textContent.includes('59.0°F'),
        `Fahrenheit mode should carry 59.0°F (got "${setpointsEl.textContent}")`);
    assert.ok(!setpointsEl.textContent.includes('15'),
        `the raw 15 value must not leak into the rendered text (got "${setpointsEl.textContent}")`);
    assert.ok(!setpointsEl.textContent.includes('28'),
        `the raw 28 value must not leak into the rendered text (got "${setpointsEl.textContent}")`);
    assert.ok(Math.abs(viewer.presenceStats.awayHeatingTemp - 59) < 0.01,
        `presenceStats.awayHeatingTemp should be ~59 in Fahrenheit, got ${viewer.presenceStats.awayHeatingTemp}`);
    assert.ok(Math.abs(viewer.presenceStats.awayCoolingTemp - 82.4) < 0.01,
        `presenceStats.awayCoolingTemp should be ~82.4 in Fahrenheit, got ${viewer.presenceStats.awayCoolingTemp}`);

    // Now move the selection entirely past the setpoint-bearing records: the
    // out-of-selection setpoints must be omitted and the row hidden.
    viewer.activeDateRange = {
        startMs: Date.parse('2025-01-01T11:00:00Z'),
        endMs: Date.parse('2025-01-01T12:00:00Z'),
    };
    viewer.updateStats();
    const row = ctx.sandbox.document.getElementById('presenceAwaySetpointsRow');
    assert.equal(row.style.display, 'none',
        'the away setpoints row should be hidden when no setpoint exists in the selection');
    assert.equal(setpointsEl.textContent, '',
        `the setpoints text should be empty out-of-selection (got "${setpointsEl.textContent}")`);
    assert.ok(!setpointsEl.textContent.includes('59'),
        `no '59' text should remain out-of-selection (got "${setpointsEl.textContent}")`);
    assert.equal(viewer.presenceStats.awayHeatingTemp, null,
        'presenceStats.awayHeatingTemp should be null out-of-selection');
    assert.equal(viewer.presenceStats.awayCoolingTemp, null,
        'presenceStats.awayCoolingTemp should be null out-of-selection');

    assertNoConsoleErrors(ctx);
});

/* ------------------------------------------------------------------ */
/* 13) Appended regressions: interval_end-driven coverage agreement   */
/*     between presence chart and stats, including the real           */
/*     date-filter path (cycle-3 counterexample) and the             */
/*     normalizePresencePoints() interval_end fallback lock.          */
/* ------------------------------------------------------------------ */

test('interval_end-only records: chart and stats agree on 30 observed minutes through the production date-filter path', async () => {
    const { ctx, viewer } = makeViewer();

    // Two interval_end-only records (no interval / interval_minutes fields):
    // 10:00-10:15 with a 600 s auto-away counter, 10:30-10:45 home. The
    // 10:15 -> 10:30 gap is unobserved and must never be credited.
    const records = [
        makeRecord({
            interval_start: '2025-01-01T10:00:00Z',
            interval_end: '2025-01-01T10:15:00Z',
            auto_away_time: 600,
        }),
        makeRecord({
            interval_start: '2025-01-01T10:30:00Z',
            interval_end: '2025-01-01T10:45:00Z',
        }),
    ];
    await prepareViewer(viewer, records);

    // Apply the 10:00-11:00 selection through the PRODUCTION filter path:
    // filters filteredData, sets activeDateRange, rebuilds filteredChartExtras
    // and calls updateStats().
    viewer.applyDateFilterFromChart(new Date('2025-01-01T10:00:00Z'), new Date('2025-01-01T11:00:00Z'));
    assert.ok(viewer.activeDateRange, 'applyDateFilterFromChart should set activeDateRange');
    assert.equal(viewer.activeDateRange.startMs, Date.parse('2025-01-01T10:00:00Z'));
    assert.equal(viewer.activeDateRange.endMs, Date.parse('2025-01-01T11:00:00Z'));

    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());
    const presenceChart = viewer.charts.presence;
    assert.ok(presenceChart, 'the presence chart should exist after createPresenceChart()');
    const datasets = presenceChart.config.data.datasets;
    assert.equal(datasets.length, 3, 'the presence chart should carry three datasets');

    const sumDataset = (label) => datasets
        .find((ds) => ds.label === label)
        .data.reduce((acc, point) => acc + point.y, 0);
    const chartTotalMinutes = datasets.reduce(
        (acc, ds) => acc + ds.data.reduce((sum, point) => sum + point.y, 0), 0);
    const chartAutoMinutes = sumDataset('Auto-Away (minutes)');
    const chartHomeMinutes = sumDataset('Home (minutes)');
    const chartManualMinutes = sumDataset('Manual-Away (minutes)');

    // The interval_end-derived cadence credits exactly the two observed
    // 15-minute spans: 30 minutes total (the old spacing-based cadence that
    // spanned the 10:15 -> 10:30 gap produced 60).
    assert.ok(Math.abs(chartTotalMinutes - 30) < 0.001,
        `chart datasets should total exactly 30 observed minutes, got ${chartTotalMinutes}`);
    assert.ok(Math.abs(chartAutoMinutes - 10) < 0.001,
        `Auto-Away dataset should total 10 minutes (600 s), got ${chartAutoMinutes}`);
    assert.ok(Math.abs(chartHomeMinutes - 20) < 0.001,
        `Home dataset should total 20 minutes, got ${chartHomeMinutes}`);
    assert.ok(Math.abs(chartManualMinutes) < 0.001,
        `Manual-Away dataset should total 0 minutes, got ${chartManualMinutes}`);

    // 15-minute aggregation over the 10:00-11:00 window: only the two covered
    // buckets exist (10:00 and 10:30), never the gap bucket.
    const bucketCount = datasets.find((ds) => ds.label === 'Home (minutes)').data.length;
    assert.equal(bucketCount, 2,
        `the chart should carry exactly 2 fifteen-minute buckets, got ${bucketCount}`);

    // Stats side (updateStats() ran inside applyDateFilterFromChart):
    const stats = viewer.presenceStats;
    assert.ok(stats, 'presenceStats snapshot should be set by updateStats()');
    assert.ok(Math.abs(stats.autoAwayHours - (10 / 60)) < 0.001,
        `autoAwayHours should be 10/60, got ${stats.autoAwayHours}`);
    assert.ok(Math.abs(stats.percentHome - ((20 / 30) * 100)) < 0.01,
        `percentHome should be (20/30)*100, got ${stats.percentHome}`);
    assert.equal(stats.awayEpisodes, 1,
        `awayEpisodes should be 1 (the gap breaks any second run), got ${stats.awayEpisodes}`);
    assert.ok(stats.autoAwayHours * 3600000 <= 600000 + 1,
        `away time should never exceed the recorded 600000 ms, got ${stats.autoAwayHours * 3600000}`);

    // Chart / stats agreement on the away total and the observed coverage.
    assert.ok(Math.abs((chartAutoMinutes / 60) - stats.autoAwayHours) < 0.001,
        `chart away minutes (${chartAutoMinutes}) and stats autoAwayHours (${stats.autoAwayHours}) should agree`);
    const statsTotalMinutes = stats.autoAwayHours * 60
        + stats.manualAwayHours * 60
        + (stats.percentHome / 100) * 30;
    assert.ok(Math.abs(statsTotalMinutes - 30) < 0.01,
        `stats-implied observed total should be 30 minutes, got ${statsTotalMinutes}`);

    assertNoConsoleErrors(ctx);
});

test('interval_end records alongside a no-interval record: fallback cadence credits exactly 45 observed minutes', async () => {
    const { ctx, viewer } = makeViewer();

    // Three 15-minute-spaced records: the first two carry interval_end, the
    // last carries NO interval information at all, so the cadence fallback
    // must still credit it exactly 15 minutes (the observed spacing), never
    // the full gap and never a spacing-based cadence other than 15 min.
    const records = [
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z',
            interval_end: '2025-01-01T00:15:00Z',
            auto_away_time: 300,
        }),
        makeRecord({
            interval_start: '2025-01-01T00:15:00Z',
            interval_end: '2025-01-01T00:30:00Z',
        }),
        makeRecord({ interval_start: '2025-01-01T00:30:00Z' }),
    ];
    await prepareViewer(viewer, records);
    viewer.updateStats();
    viewer.createPresenceChart(viewer.getFilteredTimeSeriesData());

    const presenceChart = viewer.charts.presence;
    assert.ok(presenceChart, 'the presence chart should exist after createPresenceChart()');
    const datasets = presenceChart.config.data.datasets;
    assert.equal(datasets.length, 3, 'the presence chart should carry three datasets');

    const sumDataset = (label) => datasets
        .find((ds) => ds.label === label)
        .data.reduce((acc, point) => acc + point.y, 0);
    const chartTotalMinutes = datasets.reduce(
        (acc, ds) => acc + ds.data.reduce((sum, point) => sum + point.y, 0), 0);
    const chartAutoMinutes = sumDataset('Auto-Away (minutes)');
    const chartHomeMinutes = sumDataset('Home (minutes)');

    // 3 x 15 = 45 observed minutes exactly; 5 away minutes (300 s) on the
    // first record, 40 home minutes.
    assert.ok(Math.abs(chartTotalMinutes - 45) < 0.001,
        `chart datasets should total exactly 45 observed minutes, got ${chartTotalMinutes}`);
    assert.ok(Math.abs(chartAutoMinutes - 5) < 0.001,
        `Auto-Away dataset should total 5 minutes (300 s), got ${chartAutoMinutes}`);
    assert.ok(Math.abs(chartHomeMinutes - 40) < 0.001,
        `Home dataset should total 40 minutes, got ${chartHomeMinutes}`);

    // Each of the three buckets is a 15-minute bucket whose y values sum to
    // exactly 15 minutes (guards against crediting the last record the full
    // gap or a non-15-minute cadence for the first two).
    const homeData = datasets.find((ds) => ds.label === 'Home (minutes)').data;
    const autoData = datasets.find((ds) => ds.label === 'Auto-Away (minutes)').data;
    const manualData = datasets.find((ds) => ds.label === 'Manual-Away (minutes)').data;
    assert.equal(homeData.length, 3, `expected 3 buckets, got ${homeData.length}`);
    for (let i = 0; i < 3; i++) {
        const bucketMinutes = homeData[i].y + autoData[i].y + manualData[i].y;
        assert.ok(Math.abs(bucketMinutes - 15) < 0.001,
            `bucket ${i} should sum to 15 minutes, got ${bucketMinutes}`);
    }

    // Stats side agrees with the chart on the same observed totals.
    const stats = viewer.presenceStats;
    assert.ok(stats, 'presenceStats snapshot should be set by updateStats()');
    assert.ok(Math.abs(stats.autoAwayHours - (5 / 60)) < 0.001,
        `autoAwayHours should be 5/60, got ${stats.autoAwayHours}`);
    assert.ok(Math.abs(stats.percentHome - ((40 / 45) * 100)) < 0.01,
        `percentHome should be (40/45)*100, got ${stats.percentHome}`);
    assert.ok(Math.abs((chartAutoMinutes / 60) - stats.autoAwayHours) < 0.001,
        `chart away minutes (${chartAutoMinutes}) and stats autoAwayHours (${stats.autoAwayHours}) should agree`);
    const statsAwayMinutes = (stats.autoAwayHours + stats.manualAwayHours) * 60;
    assert.ok(Math.abs(statsAwayMinutes - chartAutoMinutes) < 0.001,
        `stats away minutes (${statsAwayMinutes}) should agree with the chart (${chartAutoMinutes})`);

    assertNoConsoleErrors(ctx);
});

test('normalizePresencePoints() preserves the interval_end-derived ownIntervalMs, including the prepared-point fallback path', async () => {
    const { ctx, viewer } = makeViewer();

    // A fresh prepared pair: one record with interval_end, one with no
    // interval information at all.
    const records = [
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z',
            interval_end: '2025-01-01T00:15:00Z',
            auto_away_time: 300,
        }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z' }),
    ];
    const points = await prepareViewer(viewer, records);
    assert.equal(points.length, 2, 'prepareViewer should produce two prepared points');

    // Direct call on the prepared points: the interval_end record keeps its
    // export-owned 15-minute interval; the interval-less record stays null.
    const normalized = viewer.normalizePresencePoints(points);
    assert.equal(normalized.length, 2, 'normalizePresencePoints should return one item per point');
    assert.equal(normalized[0].ownIntervalMs, 900000,
        `the interval_end record should keep ownIntervalMs === 900000, got ${normalized[0].ownIntervalMs}`);
    assert.equal(normalized[1].ownIntervalMs, null,
        `the record with no interval information should keep ownIntervalMs === null, got ${normalized[1].ownIntervalMs}`);

    // Lock the fix on the prepared-point fallback branch too: with
    // viewer.data cleared, getPresenceCoverageSegments() falls back to the
    // prepared points, and normalizePresencePoints() must still derive the
    // interval_end interval from the point itself.
    viewer.data = [];
    const fallbackNormalized = viewer.normalizePresencePoints(points);
    assert.equal(fallbackNormalized.length, 2, 'normalizePresencePoints should still return one item per point');
    assert.equal(fallbackNormalized[0].ownIntervalMs, 900000,
        `with viewer.data cleared, the interval_end point should still yield ownIntervalMs === 900000, got ${fallbackNormalized[0].ownIntervalMs}`);
    assert.equal(fallbackNormalized[1].ownIntervalMs, null,
        `with viewer.data cleared, the interval-less point should still yield ownIntervalMs === null, got ${fallbackNormalized[1].ownIntervalMs}`);

    // The fallback branch must actually be exercised end-to-end: the shared
    // coverage build on the prepared points still credits the interval_end
    // record its 15 minutes and never the gap.
    const segments = viewer.getPresenceCoverageSegments({ points });
    assert.equal(segments.length, 2, 'coverage segments should be built from the prepared points');
    assert.ok(Math.abs(segments[0].coverageMs - 900000) < 0.001,
        `the interval_end point should carry 900000 ms of coverage, got ${segments[0].coverageMs}`);

    assertNoConsoleErrors(ctx);
});
