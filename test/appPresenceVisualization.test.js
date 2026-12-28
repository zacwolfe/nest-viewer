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

/* ------------------------------------------------------------------ */
/* 12) Appended regressions: upgraded presenceChart                   */
/*     - exact spans clipped to the active range with distinct fills  */
/*     - mixed exact/inferred coverage note wording                   */
/*     - presence marker tooltip change_reason/source                */
/*     - current Eco snapshot annotation never spread across history */
/* ------------------------------------------------------------------ */

test('exact presence spans are clipped to the active range and paint a distinct fill from inferred spans', async () => {
    const { ctx, viewer } = makeCapturingViewer();

    const rangeStart = T0 + HOUR;
    const rangeEnd = T0 + 3 * HOUR;
    const records = [];
    for (let i = 0; i <= 16; i += 1) {
        records.push(makeRecord({
            interval_start: new Date(T0 + i * 15 * 60 * 1000).toISOString(),
            auto_away_time: i >= 4 && i < 12 ? 600 : 0,
        }));
    }
    await prepareViewer(viewer, records);
    viewer.activeDateRange = { startMs: rangeStart, endMs: rangeEnd };

    // Exact span extends well beyond both edges of the active window; the
    // derived span covers the full fixture range. With no coverage regions
    // the presenceTransitionMarkers fallback path shades exact spans clamped
    // strictly to the visible chart domain.
    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [],
        presenceSpans: [],
        exactPresenceSpans: [
            { state: 'auto-away', awayClass: 'auto', startMs: T0, endMs: T0 + 6 * HOUR },
        ],
        presenceCoverage: { regions: [], mixed: false, note: '' },
    });
    viewer.createPresenceChart(viewer.timeSeriesData);

    const markerPlugin = findPresencePlugin(viewer.charts.presence);
    assert.ok(markerPlugin, 'the presence chart should carry the presenceTransitionMarkers plugin');

    let chart = makeFillChart({ min: rangeStart, max: rangeEnd });
    markerPlugin.afterDatasetsDraw(chart);
    assert.equal(chart.ctx.fills.length, 1,
        'the clamped exact span should paint exactly one rect inside the visible range');
    const clippedExact = chart.ctx.fills[0];
    assert.ok(clippedExact.x >= -1e-6 && clippedExact.x + clippedExact.w <= 400 + 1e-6,
        `exact fill must stay inside the visible window (x=${clippedExact.x}, w=${clippedExact.w})`);
    assert.ok(Math.abs(clippedExact.x - 0) < 1e-6,
        `exact fill should be clamped to the window start (x=${clippedExact.x})`);
    assert.ok(Math.abs(clippedExact.x + clippedExact.w - 400) < 1e-6,
        `exact fill should be clamped to the window end (x+w=${clippedExact.x + clippedExact.w})`);

    // Mixed coverage: exact region shades the exact span, inferred region
    // shades the derived span, each clamped to its region and the window, and
    // the exact fill style must differ from the inferred fill style.
    const derivedSpans = [
        { state: 'auto-away', startMs: T0, endMs: T0 + 6 * HOUR },
    ];
    const exactSpans = [
        { state: 'auto-away', awayClass: 'auto', startMs: T0, endMs: T0 + 6 * HOUR },
    ];
    const presenceCoverage = {
        mixed: true,
        note: 'Exact log covers the recent part of the window.',
        regions: [
            { provenance: 'exact', startMs: rangeStart, endMs: rangeStart + HOUR },
            { provenance: 'inferred', startMs: rangeStart + HOUR, endMs: rangeEnd },
        ],
    };
    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [],
        presenceSpans: derivedSpans,
        exactPresenceSpans: exactSpans,
        presenceCoverage,
    });

    chart = makeFillChart({ min: rangeStart, max: rangeEnd });
    markerPlugin.afterDatasetsDraw(chart);
    assert.equal(chart.ctx.fills.length, 2,
        'the exact region and inferred region should each paint one rect');
    for (const fill of chart.ctx.fills) {
        assert.ok(fill.x >= -1e-6 && fill.x + fill.w <= 400 + 1e-6,
            `every painted rect must stay inside the visible window (x=${fill.x}, w=${fill.w})`);
    }
    const exactFill = chart.ctx.fills.find((f) => Math.abs(f.x - 0) < 1e-6);
    const inferredFill = chart.ctx.fills.find((f) => Math.abs(f.x - 200) < 1e-6);
    assert.ok(exactFill, 'the exact region fill should start at the window start');
    assert.ok(inferredFill, 'the inferred region fill should start after the exact region');
    assert.notEqual(exactFill.fillStyle, inferredFill.fillStyle,
        'exact spans must paint with a fill style distinct from inferred/derived spans');

    // The presence background plugin clamps its own shading to the same
    // visible window and never paints outside the chart area.
    const backgroundPlugin = viewer.createPresenceBackgroundPlugin();
    chart = makeFillChart({ min: rangeStart, max: rangeEnd });
    backgroundPlugin.beforeDraw(chart);
    assert.ok(chart.ctx.fills.length >= 1, 'the presence background plugin should shade away spans');
    for (const fill of chart.ctx.fills) {
        assert.ok(fill.x >= -1e-6 && fill.x + fill.w <= 400 + 1e-6,
            `background shading must stay inside the visible window (x=${fill.x}, w=${fill.w})`);
    }

    assertNoConsoleErrors(ctx);
});

test('syncPresenceCoverageNote() surfaces mixed exact/inferred wording and stays neutral when coverage is empty', () => {
    const { ctx, viewer } = makeViewer();

    // Mixed coverage: both provenance labels plus the coverage note detail.
    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [{ timestampMs: T0 + HOUR }],
        presenceCoverage: {
            mixed: true,
            note: 'Exact history covers the last 30 days only.',
            regions: [],
        },
    });
    viewer.syncPresenceCoverageNote();
    assert.equal(typeof viewer.presenceCoverageNote, 'string',
        'presenceCoverageNote should be recorded as a plain string');
    assert.ok(viewer.presenceCoverageNote.includes('exact structuremode'),
        `mixed note should mention exact structuremode (got "${viewer.presenceCoverageNote}")`);
    assert.ok(viewer.presenceCoverageNote.includes('runtime inferred'),
        `mixed note should mention runtime inferred (got "${viewer.presenceCoverageNote}")`);
    assert.ok(viewer.presenceCoverageNote.includes('Exact history covers the last 30 days only.'),
        `mixed note should include the coverage note text (got "${viewer.presenceCoverageNote}")`);

    // Empty coverage: neutral base note, no mixed provenance wording.
    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [],
        presenceCoverage: { mixed: false, note: '', regions: [] },
    });
    viewer.syncPresenceCoverageNote();
    assert.equal(viewer.presenceCoverageNote, BASE_NOTE + ' No exact transition log is available for this export.',
        'empty coverage should record the neutral base note with the no-exact-log wording');
    assert.ok(!/Coverage is mixed/i.test(viewer.presenceCoverageNote),
        'empty coverage must not emit mixed-coverage wording');
    assert.ok(!viewer.presenceCoverageNote.includes('exact structuremode'),
        'empty coverage must not mention exact structuremode');
    assert.ok(!viewer.presenceCoverageNote.includes('runtime inferred'),
        'empty coverage must not mention runtime inferred');

    // Non-empty exact events with mixed false keep the plain base note.
    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [{ timestampMs: T0 + HOUR }],
        presenceCoverage: { mixed: false, note: '', regions: [] },
    });
    viewer.syncPresenceCoverageNote();
    assert.equal(viewer.presenceCoverageNote, BASE_NOTE,
        'exact events without mixed coverage should keep the unchanged base note');

    assertNoConsoleErrors(ctx);
});

test('presence chart tooltips include change_reason and source when present and never emit undefined', async () => {
    const { ctx, viewer } = makeCapturingViewer();
    await prepareViewer(viewer, [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', auto_away_time: 600 }),
    ]);

    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [
            { timestampMs: T0 + 15 * 60 * 1000, changeReason: 'eco mode', source: 'homeaway_history' },
        ],
        presenceSpans: [],
        exactPresenceSpans: [],
        presenceCoverage: { regions: [], mixed: false, note: '' },
    });
    viewer.createPresenceChart(viewer.timeSeriesData);

    const chart = viewer.charts.presence;
    assert.ok(chart, 'the presence chart should exist after createPresenceChart()');
    const tooltip = chart.options && chart.options.plugins && chart.options.plugins.tooltip;
    assert.ok(tooltip, 'the presence chart should carry tooltip options');
    const afterBody = tooltip.callbacks && tooltip.callbacks.afterBody;
    assert.equal(typeof afterBody, 'function',
        'the presence chart tooltip should carry an afterBody callback');

    const linesFor = (tooltipItems, options = {}) => {
        const lines = afterBody(tooltipItems, options);
        return Array.isArray(lines) ? lines.join('\n') : String(lines);
    };

    const withReasonAndSource = linesFor([{
        raw: { changeReason: 'eco mode', source: 'homeaway_history' },
    }]);
    assert.ok(withReasonAndSource.includes('eco mode'),
        `tooltip should include the change reason (got "${withReasonAndSource}")`);
    assert.ok(withReasonAndSource.includes('homeaway_history'),
        `tooltip should include the source (got "${withReasonAndSource}")`);
    assert.ok(!withReasonAndSource.includes('undefined'),
        'tooltip must never emit the literal undefined');

    const withLabel = linesFor([{
        presenceEvent: { changeReasonLabel: 'structure mode', sourceLabel: 'structuremode history' },
    }]);
    assert.ok(withLabel.includes('structure mode'),
        `tooltip should include the change reason label (got "${withLabel}")`);
    assert.ok(withLabel.includes('structuremode history'),
        `tooltip should include the source label (got "${withLabel}")`);
    assert.ok(!withLabel.includes('undefined'),
        'tooltip must never emit the literal undefined');

    let missing = '';
    assert.doesNotThrow(() => {
        missing = linesFor([{ raw: {} }], {});
    }, 'tooltip callback must not throw when reason/source are absent');
    assert.ok(!missing.includes('undefined'),
        `tooltip with missing reason/source must not emit undefined (got "${missing}")`);

    assertNoConsoleErrors(ctx);
});

test('current Eco snapshot emits at most one annotation at its own timestamp and never alters historical dataset points', async () => {
    const { ctx, viewer } = makeCapturingViewer();

    const rangeStart = T0;
    const rangeEnd = T0 + 6 * HOUR;
    const snapshotMs = T0 + 2 * HOUR + 15 * 60 * 1000;
    const records = [];
    for (let i = 0; i <= 24; i += 1) {
        records.push(makeRecord({
            interval_start: new Date(T0 + i * 15 * 60 * 1000).toISOString(),
            auto_away_time: i % 4 === 0 ? 300 : 0,
        }));
    }
    await prepareViewer(viewer, records);
    viewer.activeDateRange = { startMs: rangeStart, endMs: rangeEnd };

    const baseExtras = {
        presenceEvents: [],
        presenceSpans: [],
        exactPresenceSpans: [],
        presenceCoverage: { regions: [], mixed: false, note: '' },
    };
    const traitContext = {
        eco: {
            state: 'eco',
            displayState: 'Eco',
            reason: 'structure mode',
            available: true,
            stale: false,
            inRange: true,
            timestampMs: snapshotMs,
        },
    };

    viewer.getFilteredChartExtras = () => Object.assign({}, baseExtras, { traitContext });
    viewer.createPresenceChart(viewer.timeSeriesData);

    const chart = viewer.charts.presence;
    assert.ok(chart, 'the presence chart should exist after createPresenceChart()');
    const markerPlugin = findPresencePlugin(chart);
    assert.ok(markerPlugin, 'the presence chart should carry the presenceTransitionMarkers plugin');

    // Drive the draw hook and capture both strokes (the Eco marker timestamp)
    // and fillText labels (the single latest-snapshot annotation).
    const drawChart = makePluginChart({ min: rangeStart, max: rangeEnd });
    const labels = [];
    drawChart.ctx.fillText = (text, x, y) => { labels.push({ text, x, y }); };
    assert.doesNotThrow(() => markerPlugin.afterDatasetsDraw(drawChart),
        'the marker hook must not throw with an Eco snapshot');

    const expectedPx = ((snapshotMs - rangeStart) / (rangeEnd - rangeStart)) * 400;
    assert.equal(drawChart.ctx.strokes.length, 1,
        `the Eco snapshot should draw exactly one marker stroke (got ${drawChart.ctx.strokes.length})`);
    assert.ok(Math.abs(drawChart.ctx.strokes[0] - expectedPx) < 1e-6,
        `the Eco marker should sit at the snapshot timestamp (got ${drawChart.ctx.strokes[0]}, expected ${expectedPx})`);

    const ecoLabels = labels.filter((entry) => /^Eco \(latest snapshot\):/i.test(entry.text));
    assert.equal(ecoLabels.length, 1,
        `exactly one Eco annotation should be emitted (got ${JSON.stringify(labels.map((l) => l.text))})`);
    assert.ok(ecoLabels[0].text.includes('Eco'),
        `the Eco annotation should carry the current state (got "${ecoLabels[0].text}")`);

    // No historical dataset point is labeled with the current Eco state.
    const datasets = chart.config.data.datasets;
    assert.ok(datasets.length > 0, 'the presence chart should carry datasets');
    let pointCount = 0;
    for (const ds of datasets) {
        assert.ok(Array.isArray(ds.data), `dataset ${ds.label} should carry a data array`);
        pointCount += ds.data.length;
        for (const point of ds.data) {
            assert.ok(!/eco/i.test(JSON.stringify(point)),
                `historical dataset point must not be labeled with the current Eco state (got ${JSON.stringify(point)})`);
        }
    }
    assert.ok(pointCount > 1, 'the fixture should contain many historical buckets');

    const serializeDatasets = (chartObj) => chartObj.config.data.datasets.map((ds) => ({
        label: ds.label,
        stack: ds.stack,
        data: ds.data.map((point) => [
            point.x instanceof Date ? point.x.getTime() : point.x,
            point.y,
        ]),
    }));
    const withEcoDatasets = serializeDatasets(chart);

    // Rebuild the identical fixture without traitContext and compare the
    // dataset arrays: the current Eco snapshot must not alter history.
    viewer.getFilteredChartExtras = () => Object.assign({}, baseExtras);
    viewer.createPresenceChart(viewer.timeSeriesData);
    const withoutEcoDatasets = serializeDatasets(viewer.charts.presence);
    assert.deepEqual(withEcoDatasets, withoutEcoDatasets,
        'the Eco snapshot must leave the historical dataset point count and values unchanged');

    assertNoConsoleErrors(ctx);
});

/* ------------------------------------------------------------------ */
/* 9) Latest-snapshot stats, trait status panels, event-table         */
/*    provenance, and consistent range filtering                      */
/* ------------------------------------------------------------------ */

const SNAPSHOT_TS = T0 + 2 * HOUR;
const SNAPSHOT_ISO = new Date(SNAPSHOT_TS).toISOString();

function makeSnapshotTraitContext(patch = {}) {
    const base = {
        eco: {
            state: 'eco',
            displayState: 'Eco',
            reason: 'structure mode',
            reasonLabel: 'Structure mode',
            actor: 'user',
            actorLabel: 'User',
            timestampMs: SNAPSHOT_TS,
            timestampIso: SNAPSHOT_ISO,
            available: true,
            stale: false,
            inRange: true,
        },
        ecoSettings: {
            coolTemp: 24,
            heatTemp: 20,
            configuredCoolTemp: 25,
            configuredHeatTemp: 19,
            followStructureMode: true,
            timestampMs: SNAPSHOT_TS,
            timestampIso: SNAPSHOT_ISO,
            available: true,
            stale: false,
            inRange: true,
        },
        presenceStatus: {
            available: true,
            stale: false,
            inRange: true,
            structureMode: 'home',
            reason: 'schedule',
            timestampMs: SNAPSHOT_TS,
            timestampIso: SNAPSHOT_ISO,
            geofencing: { available: true, stale: false, inRange: true, status: 'enabled', timestampMs: SNAPSHOT_TS },
            fan: { available: true, stale: false, inRange: true, state: 'auto', timestampMs: SNAPSHOT_TS },
            heatPump: { available: true, stale: false, inRange: true, state: 'heating', timestampMs: SNAPSHOT_TS },
            filterReminder: { available: true, stale: false, inRange: true, status: 'ok', timestampMs: SNAPSHOT_TS },
        },
        preconditioning: {
            available: true, stale: false, inRange: true, state: 'active', timestampMs: SNAPSHOT_TS,
        },
        remoteSensor: {
            available: true,
            stale: false,
            inRange: true,
            status: 'active',
            temperature: 21.5,
            timestampMs: SNAPSHOT_TS,
            timestampIso: SNAPSHOT_ISO,
        },
        hold: {
            available: true, stale: false, inRange: true, holdTarget: 21, timestampMs: SNAPSHOT_TS,
        },
        weeklySchedule: {
            available: true,
            stale: false,
            schedule: [{ time: '08:00', heat: 20, cool: 24 }],
            timestampMs: SNAPSHOT_TS,
        },
    };
    return Object.assign({}, base, patch);
}

function snapshotStatsRecords() {
    return [
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z',
            auto_away_time: 600,
            manual_away_time: 300,
            away_heating_temp: 15,
            away_cooling_temp: 28,
        }),
        makeRecord({
            interval_start: '2025-01-01T00:15:00Z',
            auto_away_time: 300,
            manual_away_time: 0,
            away_heating_temp: 15,
            away_cooling_temp: 28,
        }),
    ];
}

const HISTORY_STAT_KEYS = [
    'percentHome', 'autoAwayHours', 'manualAwayHours', 'awayEpisodes',
    'avgAwayDurationMs', 'longestAwayDurationMs', 'lastChange',
    'awayHeatingTemp', 'awayCoolingTemp',
];

test('presenceStats.latestSnapshot copies Eco state/actor/reason/timestamp verbatim in the active unit', () => {
    const { ctx, viewer } = makeViewer();
    assert.equal(viewer.temperatureUnit, 'C');
    const records = snapshotStatsRecords();
    const traitContext = makeSnapshotTraitContext();

    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [],
        presenceSpans: [],
        presenceEventAnnotations: [],
        traitContext,
    });
    viewer.renderPresenceStats(records);

    const snapshot = viewer.presenceStats.latestSnapshot;
    assert.ok(snapshot && typeof snapshot === 'object', 'latestSnapshot should be an object');
    assert.equal(snapshot.source, 'latest snapshot');

    // Verbatim Eco state/actor/reason/timestamp copy.
    assert.equal(snapshot.eco.state, 'eco');
    assert.equal(snapshot.eco.displayState, 'Eco');
    assert.equal(snapshot.eco.label, 'Eco');
    assert.equal(snapshot.eco.actor, 'user');
    assert.equal(snapshot.eco.actorLabel, 'User');
    assert.equal(snapshot.eco.reason, 'structure mode');
    assert.equal(snapshot.eco.reasonLabel, 'Structure mode');
    assert.equal(snapshot.eco.timestampMs, SNAPSHOT_TS);
    assert.equal(snapshot.eco.timestampIso, SNAPSHOT_ISO);
    assert.equal(snapshot.eco.available, true);
    assert.equal(snapshot.eco.stale, false);

    // Current + configured targets reported in the active display unit.
    assert.equal(snapshot.ecoSettings.unit, '°C');
    assert.equal(snapshot.ecoSettings.coolTemp, 24);
    assert.equal(snapshot.ecoSettings.heatTemp, 20);
    assert.equal(snapshot.ecoSettings.configuredCoolTemp, 25);
    assert.equal(snapshot.ecoSettings.configuredHeatTemp, 19);
    assert.equal(snapshot.ecoSettings.followStructureMode, true);

    assert.ok(snapshot.availability.label.includes('exact structuremode'),
        `exact snapshot should be labeled exact structuremode (got "${snapshot.availability.label}")`);
    assert.ok(snapshot.availability.label.includes('(latest snapshot)'),
        `availability label should carry the latest-snapshot wording (got "${snapshot.availability.label}")`);

    // Range-history keys stay populated and numeric.
    const stats = viewer.presenceStats;
    for (const key of HISTORY_STAT_KEYS) {
        assert.ok(key in stats, `presenceStats should expose range-history key ${key}`);
    }
    for (const key of ['percentHome', 'autoAwayHours', 'manualAwayHours', 'awayEpisodes',
        'avgAwayDurationMs', 'longestAwayDurationMs', 'awayHeatingTemp', 'awayCoolingTemp']) {
        assert.ok(Number.isFinite(stats[key]), `${key} should be finite (got ${stats[key]})`);
    }
    assert.equal(stats.awayHeatingTemp, 15, 'awayHeatingTemp should reflect the record setpoint');
    assert.equal(stats.awayCoolingTemp, 28, 'awayCoolingTemp should reflect the record setpoint');
    assert.ok(stats.awayEpisodes >= 1, 'awayEpisodes should count the away counters in history');

    assertNoConsoleErrors(ctx);
});

test('presenceStats.latestSnapshot reports ecoSettings in Fahrenheit when temperatureUnit is F', () => {
    const { ctx, viewer } = makeViewer();
    viewer.temperatureUnit = 'F';
    const records = snapshotStatsRecords();
    const traitContext = makeSnapshotTraitContext({
        ecoSettings: {
            coolTemp: 75.2,
            heatTemp: 68,
            configuredCoolTemp: 77,
            configuredHeatTemp: 66.2,
            followStructureMode: false,
            timestampMs: SNAPSHOT_TS,
            timestampIso: SNAPSHOT_ISO,
            available: true,
            stale: false,
            inRange: true,
        },
    });
    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [],
        presenceSpans: [],
        presenceEventAnnotations: [],
        traitContext,
    });
    viewer.renderPresenceStats(records);

    const settings = viewer.presenceStats.latestSnapshot.ecoSettings;
    assert.equal(settings.unit, '°F', 'unit symbol should follow the active display unit');
    assert.equal(settings.coolTemp, 75.2);
    assert.equal(settings.heatTemp, 68);
    assert.equal(settings.configuredCoolTemp, 77);
    assert.equal(settings.configuredHeatTemp, 66.2);
    assert.equal(settings.followStructureMode, false);

    assertNoConsoleErrors(ctx);
});

test('presenceStats.latestSnapshot availability distinguishes inferred/stale/unavailable and never overwrites history stats', () => {
    const { ctx, viewer } = makeViewer();
    const records = snapshotStatsRecords();
    let traitContext = makeSnapshotTraitContext();
    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [],
        presenceSpans: [],
        presenceEventAnnotations: [],
        traitContext,
    });

    viewer.renderPresenceStats(records);
    const baseline = {};
    for (const key of HISTORY_STAT_KEYS) baseline[key] = viewer.presenceStats[key];

    // Changing ONLY the trait context must not alter any range-history stat.
    traitContext = makeSnapshotTraitContext({
        eco: {
            state: 'off',
            displayState: 'Off',
            reason: 'manual',
            reasonLabel: 'Manual',
            actor: 'system',
            actorLabel: 'System',
            timestampMs: T0 + 5 * HOUR,
            timestampIso: new Date(T0 + 5 * HOUR).toISOString(),
            available: true,
            stale: false,
            inRange: true,
        },
        ecoSettings: {
            coolTemp: 27,
            heatTemp: 17,
            configuredCoolTemp: 27,
            configuredHeatTemp: 17,
            followStructureMode: false,
            timestampMs: T0 + 5 * HOUR,
            available: true,
            stale: false,
            inRange: true,
        },
    });
    viewer.renderPresenceStats(records);
    for (const key of HISTORY_STAT_KEYS) {
        assert.deepEqual(viewer.presenceStats[key], baseline[key],
            `${key} must not change when only the trait context changes`);
    }

    // Runtime-inferred availability: usable context with no explicit structuremode/state.
    const inferredContext = makeSnapshotTraitContext({
        eco: { available: true, stale: false, inRange: true, displayState: 'Eco' },
        presenceStatus: { available: true, stale: false, inRange: true, geofencing: { available: true, stale: false, status: 'enabled' } },
    });
    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [],
        presenceSpans: [],
        presenceEventAnnotations: [],
        traitContext: inferredContext,
    });
    viewer.renderPresenceStats(records);
    const inferredLabel = viewer.presenceStats.latestSnapshot.availability.label;
    assert.ok(inferredLabel.includes('runtime inferred'),
        `derived context should be labeled runtime inferred (got "${inferredLabel}")`);
    assert.ok(!inferredLabel.includes('exact structuremode'),
        `derived context must not be labeled exact structuremode (got "${inferredLabel}")`);

    // Stale entry: explicitly unavailable + stale, no stale numeric value surfaced.
    const staleContext = makeSnapshotTraitContext({
        eco: {
            state: 'eco',
            displayState: 'Eco',
            reason: 'structure mode',
            reasonLabel: 'Structure mode',
            actor: 'user',
            actorLabel: 'User',
            timestampMs: SNAPSHOT_TS,
            timestampIso: SNAPSHOT_ISO,
            available: true,
            stale: true,
            inRange: true,
        },
    });
    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [],
        presenceSpans: [],
        presenceEventAnnotations: [],
        traitContext: staleContext,
    });
    viewer.renderPresenceStats(records);
    const staleLabel = viewer.presenceStats.latestSnapshot.availability.label;
    assert.ok(staleLabel.includes('unavailable'),
        `stale context should be labeled unavailable (got "${staleLabel}")`);
    assert.ok(staleLabel.includes('stale'),
        `stale context label should mention stale (got "${staleLabel}")`);
    const staleEco = viewer.presenceStats.latestSnapshot.eco;
    assert.equal(staleEco.available, true);
    assert.equal(staleEco.stale, true);

    // Unavailable entry: explicit unavailable label.
    const unavailableContext = makeSnapshotTraitContext({
        eco: { available: false, stale: false, inRange: false },
        ecoSettings: { available: false, stale: false, inRange: false },
        presenceStatus: { available: false, stale: false, inRange: false },
    });
    viewer.getFilteredChartExtras = () => ({
        presenceEvents: [],
        presenceSpans: [],
        presenceEventAnnotations: [],
        traitContext: unavailableContext,
    });
    viewer.renderPresenceStats(records);
    const unavailableLabel = viewer.presenceStats.latestSnapshot.availability.label;
    assert.ok(unavailableLabel.includes('unavailable'),
        `unavailable context should be labeled unavailable (got "${unavailableLabel}")`);

    // History stats remain identical through every context swap.
    for (const key of HISTORY_STAT_KEYS) {
        assert.deepEqual(viewer.presenceStats[key], baseline[key],
            `${key} must remain the historical value after availability variants`);
    }

    assertNoConsoleErrors(ctx);
});

test('renderTraitStatusPanels fills traitStatusPanels from the latest snapshot in the active unit', () => {
    const { ctx, viewer } = makeViewer();
    const traitContext = makeSnapshotTraitContext();
    viewer.getFilteredChartExtras = () => ({ traitContext });

    const panels = viewer.renderTraitStatusPanels();
    assert.equal(panels, viewer.traitStatusPanels, 'renderTraitStatusPanels should expose traitStatusPanels');
    assert.ok(panels && typeof panels === 'object');
    assert.equal(panels.source, 'latest snapshot');
    assert.ok(Array.isArray(panels.rows), 'panels.rows should be an array');

    const requiredKeys = ['structureMode', 'geofencing', 'rcsSensor', 'preconditioning',
        'fan', 'filterReminder', 'ecoState', 'ecoTargets'];
    const deterministicFields = ['label', 'value', 'detail', 'source', 'provenance',
        'available', 'stale', 'inRange'];
    for (const key of requiredKeys) {
        const row = panels[key];
        assert.ok(row && typeof row === 'object', `panels should carry a ${key} row`);
        assert.equal(row.key, key);
        assert.ok(panels.rows.some((r) => r === row), `${key} row should also appear in panels.rows`);
        for (const field of deterministicFields) {
            assert.ok(field in row, `${key} row should carry the ${field} field`);
            assert.notEqual(row[field], undefined, `${key}.${field} must not be undefined`);
        }
        assert.equal(row.source, 'latest snapshot');
    }

    assert.ok(panels.structureMode.value.includes('home'),
        `structureMode row should carry the mode (got "${panels.structureMode.value}")`);
    assert.equal(panels.structureMode.provenance, 'exact structuremode');
    assert.ok(panels.geofencing.value.includes('enabled'),
        `geofencing row should carry the status (got "${panels.geofencing.value}")`);
    assert.ok(panels.rcsSensor.value.includes('21.5°C'),
        `rcsSensor row should carry the temperature in the active unit (got "${panels.rcsSensor.value}")`);
    assert.ok(panels.preconditioning.value.includes('active'),
        `preconditioning row should carry the state (got "${panels.preconditioning.value}")`);
    assert.ok(panels.fan.value.includes('auto'),
        `fan row should carry the state (got "${panels.fan.value}")`);
    assert.ok(panels.filterReminder.value.includes('ok'),
        `filterReminder row should carry the status (got "${panels.filterReminder.value}")`);
    assert.ok(panels.ecoState.value.includes('Eco'),
        `ecoState row should carry the Eco state (got "${panels.ecoState.value}")`);

    // Eco targets expressed in the active display unit.
    assert.ok(panels.ecoTargets.value.includes('°C'),
        `ecoTargets row should be expressed in the active unit (got "${panels.ecoTargets.value}")`);
    assert.ok(panels.ecoTargets.value.includes('24.0°C'),
        `ecoTargets row should carry the cool target (got "${panels.ecoTargets.value}")`);
    assert.ok(panels.ecoTargets.value.includes('20.0°C'),
        `ecoTargets row should carry the heat target (got "${panels.ecoTargets.value}")`);
    assert.ok(panels.ecoTargets.value.includes('25.0°C'),
        `ecoTargets row should carry the configured cool target (got "${panels.ecoTargets.value}")`);
    assert.ok(panels.ecoTargets.value.includes('19.0°C'),
        `ecoTargets row should carry the configured heat target (got "${panels.ecoTargets.value}")`);

    // Active unit switch changes the Eco targets row unit symbol.
    viewer.temperatureUnit = 'F';
    viewer.getFilteredChartExtras = () => ({
        traitContext: makeSnapshotTraitContext({
            ecoSettings: {
                coolTemp: 75.2,
                heatTemp: 68,
                configuredCoolTemp: 77,
                configuredHeatTemp: 66.2,
                followStructureMode: true,
                timestampMs: SNAPSHOT_TS,
                available: true,
                stale: false,
                inRange: true,
            },
        }),
    });
    const fPanels = viewer.renderTraitStatusPanels();
    assert.ok(fPanels.ecoTargets.value.includes('75.2°F'),
        `ecoTargets row should use Fahrenheit when active (got "${fPanels.ecoTargets.value}")`);
    assert.ok(fPanels.ecoTargets.value.includes('68.0°F'),
        `ecoTargets row should carry the Fahrenheit heat target (got "${fPanels.ecoTargets.value}")`);

    // A stale entry surfaces an unavailable label, never a stale numeric value.
    viewer.temperatureUnit = 'C';
    viewer.getFilteredChartExtras = () => ({
        traitContext: makeSnapshotTraitContext({
            remoteSensor: {
                available: true,
                stale: true,
                inRange: true,
                status: 'active',
                temperature: 21.5,
                timestampMs: SNAPSHOT_TS,
            },
        }),
    });
    const stalePanels = viewer.renderTraitStatusPanels();
    assert.equal(stalePanels.rcsSensor.stale, true);
    assert.ok(stalePanels.rcsSensor.value.includes('unavailable'),
        `stale rcsSensor row should render an unavailable label (got "${stalePanels.rcsSensor.value}")`);
    assert.ok(stalePanels.rcsSensor.value.includes('stale'),
        `stale rcsSensor row should mention stale (got "${stalePanels.rcsSensor.value}")`);
    assert.ok(!stalePanels.rcsSensor.value.includes('21.5'),
        `stale rcsSensor row must not render the stale number (got "${stalePanels.rcsSensor.value}")`);

    assertNoConsoleErrors(ctx);
});

test('renderTraitStatusPanels never throws with missing or throwing trait context', () => {
    const { ctx, viewer } = makeViewer();

    viewer.getFilteredChartExtras = () => ({});
    viewer.getCurrentTraitContext = () => null;
    let panels = null;
    assert.doesNotThrow(() => { panels = viewer.renderTraitStatusPanels(); });
    assert.ok(panels && typeof panels === 'object');
    assert.equal(panels.source, 'latest snapshot');
    assert.ok(Array.isArray(panels.rows));
    assert.equal(panels.rows.length, 8, 'all eight status rows should be present with empty context');
    assert.equal(panels.ecoTargets.value, '—');

    viewer.getFilteredChartExtras = () => { throw new Error('extras boom'); };
    viewer.getCurrentTraitContext = () => { throw new Error('context boom'); };
    assert.doesNotThrow(() => { panels = viewer.renderTraitStatusPanels(); },
        'a throwing context provider must not break renderTraitStatusPanels');
    assert.equal(panels.source, 'latest snapshot');
    assert.ok(Array.isArray(panels.rows) && panels.rows.length === 8);
    for (const row of panels.rows) {
        assert.equal(row.available, false);
        assert.equal(row.value, '—');
        for (const field of ['label', 'value', 'detail', 'source', 'provenance', 'available', 'stale', 'inRange']) {
            assert.ok(field in row, `${row.key} row should still carry ${field}`);
        }
    }

    assertNoConsoleErrors(ctx);
});

test('renderPresenceEventTable carries per-row provenance, actor attribution only on the matched snapshot, and the 2-cell invariant', () => {
    const { ctx, viewer } = makeViewer();
    viewer.activeDateRange = null;
    const traitContext = makeSnapshotTraitContext();

    const events = [
        { timestampMs: T0 + 15 * 60 * 1000, structureMode: 'home', changeReason: 'schedule' },
        { timestampMs: T0 + 45 * 60 * 1000, changeReason: 'inferred' },
        { timestampMs: SNAPSHOT_TS, changeReason: 'eco' },
    ];
    const annotations = [
        { provenanceKey: 'exact_structuremode' },
        { provenanceKey: 'runtime_inferred' },
        {
            provenanceKey: 'runtime_inferred',
            actor: 'user',
            actorLabel: 'User',
            method: 'timestamp-tolerance',
            matchedTraitKey: 'ecoModeState',
            isCurrentSnapshotRow: true,
        },
    ];

    viewer.renderPresenceEventTable({
        presenceEvents: events,
        presenceEventAnnotations: annotations,
        traitContext,
    });

    const rows = viewer.renderedPresenceEventTable;
    assert.ok(Array.isArray(rows), 'renderedPresenceEventTable should be an array');
    assert.equal(rows.length, 3, 'all three in-domain events should render');

    const requiredFields = ['provenanceKey', 'provenanceLabel', 'actor', 'actorLabel',
        'method', 'matchedTraitKey', 'holdContext', 'scheduleContext', 'ecoContext',
        'rcsContext', 'isCurrentSnapshotRow', 'currentSnapshotLabel'];
    for (const row of rows) {
        for (const field of requiredFields) {
            assert.ok(field in row, `rendered row should carry ${field}`);
            assert.notEqual(row[field], undefined, `rendered row ${field} must not be undefined`);
        }
    }

    // Context applicability: range membership is not applicability. Only the
    // row whose timestamp matches the snapshot entries (row 2 at SNAPSHOT_TS)
    // carries context; the unrelated rows stay empty.
    for (const idx of [0, 1]) {
        assert.equal(rows[idx].holdContext, '',
            `row ${idx} does not match the hold snapshot timestamp and must carry no holdContext`);
        assert.equal(rows[idx].scheduleContext, '',
            `row ${idx} does not match the schedule snapshot timestamp and must carry no scheduleContext`);
        assert.equal(rows[idx].ecoContext, '',
            `row ${idx} does not match the eco snapshot timestamp and must carry no ecoContext`);
        assert.equal(rows[idx].rcsContext, '',
            `row ${idx} does not match the remote-sensor snapshot timestamp and must carry no rcsContext`);
    }
    assert.ok(rows[2].holdContext.includes('(latest snapshot)'),
        `holdContext should use the latest-snapshot wording (got "${rows[2].holdContext}")`);
    assert.ok(rows[2].scheduleContext.includes('latest snapshot'),
        `scheduleContext should use the latest-snapshot wording (got "${rows[2].scheduleContext}")`);
    assert.ok(rows[2].ecoContext.includes('(latest snapshot)'),
        `ecoContext should use the latest-snapshot wording (got "${rows[2].ecoContext}")`);
    assert.ok(rows[2].rcsContext.includes('(latest snapshot)'),
        `rcsContext should use the latest-snapshot wording (got "${rows[2].rcsContext}")`);
    assert.equal(rows[2].holdContext, 'Hold (latest snapshot)');
    assert.equal(rows[2].scheduleContext, 'Scheduled targets (latest snapshot layer)');
    assert.equal(rows[2].ecoContext, 'Eco (latest snapshot)');
    assert.ok(rows[2].rcsContext.startsWith('Remote sensor (latest snapshot)'),
        `rcsContext should keep the latest-snapshot wording (got "${rows[2].rcsContext}")`);

    // Latest context is exposed separately with plain fields and the index of
    // the row it applies to.
    const latestEntries = viewer.presenceTableLatestContext;
    assert.ok(Array.isArray(latestEntries), 'presenceTableLatestContext should be an array');
    assert.equal(latestEntries.map((entry) => entry.key).join(','), 'hold,schedule,eco,rcs');
    latestEntries.forEach((entry) => {
        assert.equal(entry.timestampMs, SNAPSHOT_TS,
            `latest context entry '${entry.key}' should expose its snapshot timestamp`);
        assert.equal(entry.applicableRowIndex, 2,
            `latest context entry '${entry.key}' should point at the matched row`);
        assert.ok(typeof entry.label === 'string' && entry.label.includes('latest snapshot'),
            `latest context entry '${entry.key}' should keep the latest-snapshot wording`);
    });

    // Provenance labels per row.
    assert.equal(rows[0].provenanceKey, 'exact_structuremode');
    assert.equal(rows[0].provenanceLabel, 'exact structuremode');
    assert.equal(rows[1].provenanceKey, 'runtime_inferred');
    assert.equal(rows[1].provenanceLabel, 'runtime inferred');
    assert.equal(rows[2].provenanceKey, 'runtime_inferred');
    assert.equal(rows[2].provenanceLabel, 'runtime inferred');

    // Actor attribution ONLY on the tolerance-matched snapshot row.
    for (const idx of [0, 1]) {
        assert.equal(rows[idx].actor, null, `row ${idx} should not carry an actor`);
        assert.equal(rows[idx].actorLabel, null, `row ${idx} should not carry an actorLabel`);
        assert.equal(rows[idx].matchedTraitKey, null, `row ${idx} should not carry a matchedTraitKey`);
        assert.equal(rows[idx].isCurrentSnapshotRow, false, `row ${idx} should not be the current snapshot row`);
        assert.equal(rows[idx].currentSnapshotLabel, '', `row ${idx} should not carry a snapshot label`);
    }
    assert.equal(rows[2].actor, 'user');
    assert.equal(rows[2].actorLabel, 'User');
    assert.equal(rows[2].method, 'timestamp-tolerance');
    assert.equal(rows[2].matchedTraitKey, 'ecoModeState');
    assert.equal(rows[2].isCurrentSnapshotRow, true);
    assert.equal(rows[2].currentSnapshotLabel, 'current snapshot');

    // DOM invariant: every tbody row still carries exactly 2 cells.
    const tbody = ctx.sandbox.document.getElementById('presenceEventTableBody');
    assert.ok(tbody, 'the stub document should provide #presenceEventTableBody');
    assert.equal(tbody.children.length, 3, 'tbody should have one row per rendered event');
    for (const tr of tbody.children) {
        assert.equal(tr.children.length, 2, 'every tbody row must keep exactly 2 cells (time + state)');
        assert.equal(tr.children[0].tagName, 'TD');
        assert.equal(tr.children[1].tagName, 'TD');
    }
    assert.ok(tbody.children[0].children[1].textContent.includes('exact structuremode'),
        'structuremode row state cell should carry the exact structuremode label');
    assert.ok(tbody.children[1].children[1].textContent.includes('runtime inferred'),
        'runtime-only row state cell should carry the runtime inferred label');
    assert.ok(tbody.children[2].children[1].textContent.includes('current snapshot'),
        'matched snapshot row state cell should carry the current snapshot label');
    assert.ok(tbody.children[2].children[1].textContent.includes('actor: User'),
        'matched snapshot row state cell should carry the actor label');

    // A row whose timestamp lies within tolerance of the snapshot entries
    // carries the context; a more distant row stays empty.
    viewer.renderPresenceEventTable({
        presenceEvents: [
            { timestampMs: SNAPSHOT_TS - 120000, structureMode: 'home', changeReason: 'before-tolerance' },
            { timestampMs: SNAPSHOT_TS - 30000, structureMode: 'home', changeReason: 'within-tolerance' },
        ],
        presenceEventAnnotations: [
            { provenanceKey: 'exact_structuremode' },
            { provenanceKey: 'exact_structuremode' },
        ],
        traitContext,
    });
    const toleranceRows = viewer.renderedPresenceEventTable;
    assert.equal(toleranceRows.length, 2);
    for (const field of ['holdContext', 'scheduleContext', 'ecoContext', 'rcsContext']) {
        assert.equal(toleranceRows[0][field], '',
            `out-of-tolerance row must stay empty for ${field}`);
        assert.ok(toleranceRows[1][field].includes('latest snapshot'),
            `tolerance-matched row should carry the latest-snapshot wording for ${field} `
            + `(got "${toleranceRows[1][field]}")`);
    }
    viewer.presenceTableLatestContext.forEach((entry) => {
        assert.equal(entry.applicableRowIndex, 1,
            `tolerance-matched latest context entry '${entry.key}' should point at row 1`);
    });

    // Empty events render zero rows (and clear the tbody), while the latest
    // context remains exposed with applicableRowIndex null.
    viewer.renderPresenceEventTable({ presenceEvents: [], presenceEventAnnotations: [], traitContext });
    assert.equal(viewer.renderedPresenceEventTable.length, 0, 'empty events should render zero rows');
    assert.equal(tbody.children.length, 0, 'empty events should leave the tbody with zero rows');
    assert.equal(viewer.presenceTableLatestContext.length, 4,
        'unmatched latest context is still exposed when there are no rows');
    viewer.presenceTableLatestContext.forEach((entry) => {
        assert.equal(entry.applicableRowIndex, null,
            `latest context entry '${entry.key}' should have applicableRowIndex null when no row matches`);
    });

    assertNoConsoleErrors(ctx);
});

test('presence range filtering drops out-of-window exact and inferred events identically and keeps in-window events', () => {
    const { ctx, viewer } = makeViewer();
    const rangeStart = T0 + 30 * 60 * 1000;
    const rangeEnd = T0 + 90 * 60 * 1000;

    const events = [
        { timestampMs: T0 + 15 * 60 * 1000, structureMode: 'home', changeReason: 'before-exact' },
        { timestampMs: T0 + 45 * 60 * 1000, structureMode: 'away', changeReason: 'inside-exact' },
        { timestampMs: T0 + 75 * 60 * 1000, changeReason: 'inside-inferred' },
        { timestampMs: T0 + 120 * 60 * 1000, changeReason: 'after-inferred' },
    ];
    const annotations = [
        { provenanceKey: 'exact_structuremode' },
        { provenanceKey: 'exact_structuremode' },
        { provenanceKey: 'runtime_inferred' },
        { provenanceKey: 'runtime_inferred' },
    ];
    const traitContext = makeSnapshotTraitContext();

    viewer.activeDateRange = { startMs: rangeStart, endMs: rangeEnd };

    const filtered = viewer._filterPresenceRowsForDomain(events, rangeStart, rangeEnd);
    assert.equal(filtered.length, 2, 'only the two in-window events should survive the domain filter');
    assert.ok(filtered.includes(events[1]), 'the in-window exact event should be kept');
    assert.ok(filtered.includes(events[2]), 'the in-window inferred event should be kept');

    viewer.renderPresenceEventTable({
        presenceEvents: events,
        presenceEventAnnotations: annotations,
        traitContext,
    });
    assert.equal(viewer.renderedPresenceEventTable.length, 2,
        'the rendered table should drop every out-of-window event');
    assert.equal(viewer.renderedPresenceEventTable[0].changeReason, 'inside-exact');
    assert.equal(viewer.renderedPresenceEventTable[1].changeReason, 'inside-inferred');
    const tbody = ctx.sandbox.document.getElementById('presenceEventTableBody');
    assert.equal(tbody.children.length, 2);
    for (const tr of tbody.children) {
        assert.equal(tr.children.length, 2, 'filtered rows must keep exactly 2 cells');
    }

    // Identical predicate for exact and inferred at the same out-of-window timestamp.
    const pair = [
        { timestampMs: T0 + 10 * 60 * 1000, structureMode: 'away' },
        { timestampMs: T0 + 10 * 60 * 1000, changeReason: 'inferred' },
    ];
    assert.equal(viewer._filterPresenceRowsForDomain(pair, rangeStart, rangeEnd).length, 0,
        'an out-of-window exact and inferred pair should both be dropped');
    viewer.renderPresenceEventTable({
        presenceEvents: pair,
        presenceEventAnnotations: [{ provenanceKey: 'exact_structuremode' }, { provenanceKey: 'runtime_inferred' }],
        traitContext,
    });
    assert.equal(viewer.renderedPresenceEventTable.length, 0,
        'the rendered table should drop both the exact and inferred out-of-window pair');

    // No active range: every event is kept regardless of provenance.
    viewer.activeDateRange = null;
    const all = viewer._filterPresenceRowsForDomain(events, undefined, undefined);
    assert.equal(all.length, 4, 'no active range should keep every event');
    viewer.renderPresenceEventTable({
        presenceEvents: events,
        presenceEventAnnotations: annotations,
        traitContext,
    });
    assert.equal(viewer.renderedPresenceEventTable.length, 4,
        'the rendered table should keep every event when no range is active');
    assert.equal(tbody.children.length, 4);
    for (const tr of tbody.children) {
        assert.equal(tr.children.length, 2, 'unfiltered rows must keep exactly 2 cells');
    }

    assertNoConsoleErrors(ctx);
});

/* ------------------------------------------------------------------ */
/* 10) Review-fix regression: ECO_MODE prefix classification          */
/* ------------------------------------------------------------------ */

test('presenceShading classifies ECO_MODE_CHANGE_REASON MANUAL/AUTO spans as manual/auto and only genuine Eco spans as violet', () => {
    const { ctx, viewer } = makeCapturingViewer();
    const plugin = viewer.createPresenceBackgroundPlugin();

    const windowMin = T0;
    const windowMax = T0 + HOUR;
    const MIN = 60 * 1000;

    const runtimeSpans = [
        {
            state: 'manual-away',
            awayClass: 'manual',
            changeReason: 'ECO_MODE_CHANGE_REASON_MANUAL',
            changeReasonLabel: 'Manual',
            startMs: windowMin + 5 * MIN,
            endMs: windowMin + 15 * MIN,
        },
        {
            state: 'auto-away',
            awayClass: 'auto',
            changeReason: 'ECO_MODE_CHANGE_REASON_AUTO',
            changeReasonLabel: 'Unknown',
            startMs: windowMin + 20 * MIN,
            endMs: windowMin + 30 * MIN,
        },
        {
            state: 'auto-away',
            awayClass: 'auto',
            changeReason: 'ECO',
            changeReasonLabel: 'Eco',
            startMs: windowMin + 35 * MIN,
            endMs: windowMin + 45 * MIN,
        },
    ];
    const exactSpans = runtimeSpans.map((span) => Object.assign({}, span, {
        state: 'AWAY',
        provenance: 'exact',
    }));

    const ORANGE = 'rgba(230, 126, 34, 0.14)';
    const BLUE = 'rgba(102, 126, 234, 0.12)';
    const VIOLET = 'rgba(155, 89, 182, 0.14)';

    const px = (minutes) => (minutes / 60) * 400;
    const assertThreeDistinctFills = (chart, label) => {
        const fills = chart.ctx.fills;
        assert.equal(fills.length, 3, `${label}: each away span should produce exactly one fill`);
        const styles = fills.map((f) => f.fillStyle);
        assert.equal(new Set(styles).size, 3, `${label}: three distinct fillStyle values should be used`);

        const manualFill = fills.find((f) => Math.abs(f.x - px(5)) < 0.01);
        const autoFill = fills.find((f) => Math.abs(f.x - px(20)) < 0.01);
        const ecoFill = fills.find((f) => Math.abs(f.x - px(35)) < 0.01);
        assert.ok(manualFill, `${label}: the MANUAL span should be shaded`);
        assert.ok(autoFill, `${label}: the AUTO span should be shaded`);
        assert.ok(ecoFill, `${label}: the genuine Eco span should be shaded`);
        assert.equal(manualFill.fillStyle, ORANGE,
            `${label}: ECO_MODE_CHANGE_REASON_MANUAL must use the manual orange fill, not violet`);
        assert.equal(autoFill.fillStyle, BLUE,
            `${label}: ECO_MODE_CHANGE_REASON_AUTO must use the auto blue tint`);
        assert.equal(ecoFill.fillStyle, VIOLET,
            `${label}: only the genuine Eco span should use the violet Eco tint`);
        assert.notEqual(manualFill.fillStyle, VIOLET,
            `${label}: the manual span must never receive the violet Eco fill`);
        assert.equal(styles.filter((s) => s === VIOLET).length, 1,
            `${label}: exactly one span should use the violet Eco fill`);
    };

    // Runtime (inferred) spans path.
    viewer.getFilteredChartExtras = () => ({
        presenceSpans: runtimeSpans,
        exactPresenceSpans: [],
        presenceCoverage: { regions: [], mixed: false, note: '' },
    });
    let chart = makeFillChart({ min: windowMin, max: windowMax });
    plugin.beforeDraw(chart);
    assertThreeDistinctFills(chart, 'runtime');

    // Exact spans path with exact provenance coverage.
    viewer.getFilteredChartExtras = () => ({
        presenceSpans: [],
        exactPresenceSpans: exactSpans,
        presenceCoverage: {
            regions: [{ startMs: windowMin, endMs: windowMax, provenance: 'exact' }],
            mixed: false,
            note: '',
        },
    });
    chart = makeFillChart({ min: windowMin, max: windowMax });
    plugin.beforeDraw(chart);
    assertThreeDistinctFills(chart, 'exact');

    assertNoConsoleErrors(ctx);
});

test('presenceShading paints exact structuremode span bounds over conflicting runtime spans and ignores overlapping runtime HOME spans', () => {
    const { ctx, viewer } = makeViewer();
    const plugin = viewer.createPresenceBackgroundPlugin();

    const windowMin = T0;
    const windowMax = T0 + HOUR;
    const MIN = 60 * 1000;
    const T1 = T0 + 10 * MIN;
    const T3 = T0 + 30 * MIN;

    const ORANGE = 'rgba(230, 126, 34, 0.14)';
    const BLUE = 'rgba(102, 126, 234, 0.12)';
    const VIOLET = 'rgba(155, 89, 182, 0.14)';

    viewer.getFilteredChartExtras = () => ({
        // Exact structuremode span with a missing/unrecognized change reason.
        exactPresenceSpans: [
            { state: 'AWAY', changeReason: 'SOMETHING_UNKNOWN', startMs: T1, endMs: T3 },
        ],
        presenceCoverage: {
            regions: [{ startMs: T1, endMs: T3, provenance: 'exact' }],
            mixed: false,
            note: '',
        },
        // Runtime-derived spans with conflicting boundaries plus an overlapping
        // HOME span that used to suppress the exact AWAY span.
        presenceSpans: [
            { state: 'home', startMs: T0 + 5 * MIN, endMs: T0 + 20 * MIN },
            { state: 'auto-away', startMs: T0 + 15 * MIN, endMs: T0 + 25 * MIN },
        ],
    });

    const chart = makeFillChart({ min: windowMin, max: windowMax });
    plugin.beforeDraw(chart);

    assert.ok(chart.ctx.fills.length >= 1, 'the exact AWAY span should paint at least one fillRect');
    const expectedStartPx = ((T1 - windowMin) / HOUR) * 400;
    const expectedEndPx = ((T3 - windowMin) / HOUR) * 400;
    const exactFill = chart.ctx.fills.find((f) => Math.abs(f.x - expectedStartPx) < 0.5);
    assert.ok(exactFill, `a painted rect should start at the exact span start pixel (${expectedStartPx}); got ${JSON.stringify(chart.ctx.fills.map((f) => ({ x: f.x, w: f.w })))}`);
    assert.ok(Math.abs((exactFill.x + exactFill.w) - expectedEndPx) < 0.5,
        `the painted rect should end at the exact span end pixel (${expectedEndPx}); got ${exactFill.x + exactFill.w}`);
    assert.equal(chart.ctx.fills.length, 1,
        'only the exact span should paint; the conflicting runtime spans (including HOME) should produce no fillRect');
    assert.notEqual(exactFill.fillStyle, ORANGE, 'neutral away fill must not be manual orange');
    assert.notEqual(exactFill.fillStyle, BLUE, 'neutral away fill must not be auto blue');
    assert.notEqual(exactFill.fillStyle, VIOLET, 'neutral away fill must not be Eco violet');

    assertNoConsoleErrors(ctx);
});

test('presenceShading clamps painted rects to chartArea and the visible window when exact spans extend beyond the view', () => {
    const { ctx, viewer } = makeViewer();
    const plugin = viewer.createPresenceBackgroundPlugin();

    const windowMin = T0;
    const windowMax = T0 + HOUR;
    const H2 = 2 * HOUR;

    viewer.getFilteredChartExtras = () => ({
        exactPresenceSpans: [
            { state: 'AWAY', changeReason: 'ECO_MODE_CHANGE_REASON_AUTO', startMs: windowMin - H2, endMs: windowMax + H2 },
        ],
        presenceCoverage: {
            regions: [{ startMs: windowMin - H2, endMs: windowMax + H2, provenance: 'exact' }],
            mixed: false,
            note: '',
        },
        presenceSpans: [],
    });

    const chart = makeFillChart({ min: windowMin, max: windowMax });
    const area = chart.chartArea; // { left: 0, right: 400, top: 0, bottom: 200 }
    const viewMinPx = chart.scales.x.getPixelForValue(windowMin);
    const viewMaxPx = chart.scales.x.getPixelForValue(windowMax);
    plugin.beforeDraw(chart);

    assert.ok(chart.ctx.fills.length >= 1, 'the out-of-window exact span should paint a clamped rect');
    chart.ctx.fills.forEach((f) => {
        assert.ok(f.x >= area.left, `rect x should be at/after chartArea.left (x=${f.x})`);
        assert.ok(f.x + f.w <= area.right, `rect right edge should be at/before chartArea.right (x+w=${f.x + f.w})`);
        assert.ok(f.x >= viewMinPx, `rect should not start before the view min pixel (x=${f.x}, viewMinPx=${viewMinPx})`);
        assert.ok(f.x + f.w <= viewMaxPx, `rect should not end after the view max pixel (x+w=${f.x + f.w}, viewMaxPx=${viewMaxPx})`);
        assert.ok(f.w > 0, 'painted rect should have positive width');
    });

    assertNoConsoleErrors(ctx);
});

test('presenceShading paints runtime spans in inferred regions but never substitutes runtime data in exact regions', () => {
    const { ctx, viewer } = makeViewer();
    const plugin = viewer.createPresenceBackgroundPlugin();

    const windowMin = T0;
    const windowMax = T0 + HOUR;
    const MIN = 60 * 1000;
    const T1 = T0 + 10 * MIN;
    const T3 = T0 + 30 * MIN;
    const BLUE = 'rgba(102, 126, 234, 0.12)';
    const ORANGE = 'rgba(230, 126, 34, 0.14)';

    const runtimeSpans = [
        { state: 'auto-away', startMs: T1, endMs: T3 },
        { state: 'manual-away', startMs: T0 + 40 * MIN, endMs: T0 + 50 * MIN },
    ];

    // Inferred region: runtime-derived spans are painted with their hues.
    viewer.getFilteredChartExtras = () => ({
        exactPresenceSpans: [],
        presenceCoverage: {
            regions: [{ startMs: T1, endMs: T3, provenance: 'inferred' }],
            mixed: false,
            note: '',
        },
        presenceSpans: runtimeSpans,
    });
    let chart = makeFillChart({ min: windowMin, max: windowMax });
    plugin.beforeDraw(chart);
    assert.equal(chart.ctx.fills.length, 1, 'inferred region should paint the overlapping runtime span once');
    assert.equal(chart.ctx.fills[0].fillStyle, BLUE,
        'inferred region should paint the runtime auto-away span with the auto blue tint');

    // Exact region with no exact spans: runtime data must not be used.
    viewer.getFilteredChartExtras = () => ({
        exactPresenceSpans: [],
        presenceCoverage: {
            regions: [{ startMs: T1, endMs: T3, provenance: 'exact' }],
            mixed: false,
            note: '',
        },
        presenceSpans: runtimeSpans,
    });
    chart = makeFillChart({ min: windowMin, max: windowMax });
    plugin.beforeDraw(chart);
    assert.equal(chart.ctx.fills.length, 0,
        'an exact-provenance region must never fall back to runtime-derived spans');

    // Manual runtime span in an inferred region keeps the manual orange hue.
    viewer.getFilteredChartExtras = () => ({
        exactPresenceSpans: [],
        presenceCoverage: {
            regions: [{ startMs: T0 + 35 * MIN, endMs: T0 + 55 * MIN, provenance: 'inferred' }],
            mixed: false,
            note: '',
        },
        presenceSpans: [runtimeSpans[1]],
    });
    chart = makeFillChart({ min: windowMin, max: windowMax });
    plugin.beforeDraw(chart);
    assert.equal(chart.ctx.fills.length, 1, 'inferred region should paint the runtime manual span');
    assert.equal(chart.ctx.fills[0].fillStyle, ORANGE,
        'inferred region should paint the runtime manual-away span with the manual orange tint');

    assertNoConsoleErrors(ctx);
});

/* ------------------------------------------------------------------ */
/* 22) Presence transition marker hit-testing + pointer-driven tooltip */
/* ------------------------------------------------------------------ */

const MARKER_MIN = T0;
const MARKER_MAX = T0 + HOUR;
const MARKER_EVENTS = [
    {
        timestampMs: T0 + 15 * 60 * 1000,
        structureMode: 'auto-away',
        changeReason: 'eco mode',
        source: 'homeaway_history',
    },
    {
        timestampMs: T0 + 30 * 60 * 1000,
        structureMode: 'home',
        changeReasonLabel: 'Scheduled',
        sourceLabel: 'structuremode history',
    },
    {
        timestampMs: T0 + 10 * HOUR,
        structureMode: 'home',
        changeReason: 'out of range',
        source: 'elsewhere',
    },
];

async function makeMarkerViewer() {
    const { ctx, viewer } = makeCapturingViewer();
    await prepareViewer(viewer, [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', auto_away_time: 600 }),
    ]);
    viewer.getFilteredChartExtras = () => ({
        presenceEvents: MARKER_EVENTS,
        presenceSpans: [],
        exactPresenceSpans: [],
        presenceCoverage: { regions: [], mixed: false, note: '' },
    });
    viewer.createPresenceChart(viewer.timeSeriesData);
    return { ctx, viewer };
}

test('presenceTransitionMarkers records painted exact transitions and hit-tests the nearest marker', async () => {
    const { ctx, viewer } = await makeMarkerViewer();
    const presenceChart = viewer.charts.presence;
    const plugin = findPresencePlugin(presenceChart);
    assert.ok(plugin, 'the presence chart should carry the presenceTransitionMarkers plugin');
    assert.equal(typeof plugin.afterEvent, 'function',
        'the marker plugin should expose an afterEvent hit-test hook');

    const chart = makePluginChart({ min: MARKER_MIN, max: MARKER_MAX });
    plugin.afterDatasetsDraw(chart);

    // Only the two in-scale transitions are painted and recorded.
    assert.equal(chart.ctx.strokes.length, 2,
        'exactly the two in-range transitions should be painted');
    assert.equal(chart.$presenceTransitionMarkers.length, 2,
        'the chart should record each painted marker');
    assert.equal(viewer.presenceTransitionMarkers.length, 2,
        'the viewer should mirror the recorded painted markers');

    const recorded = chart.$presenceTransitionMarkers;
    assert.equal(recorded[0].px, 100, 'the 15-min transition should map to x=100');
    assert.equal(recorded[0].timestampMs, T0 + 15 * 60 * 1000);
    assert.equal(recorded[0].changeReason, 'eco mode');
    assert.equal(recorded[0].source, 'homeaway_history');
    assert.equal(recorded[0].structureMode, 'auto-away');
    assert.equal(recorded[0].event, MARKER_EVENTS[0]);
    assert.equal(recorded[1].px, 200, 'the 30-min transition should map to x=200');
    assert.equal(recorded[1].changeReasonLabel, 'Scheduled');
    assert.equal(recorded[1].source, 'structuremode history');

    const hit = viewer.resolvePresenceTransitionAtPoint(chart, 102, 100);
    assert.ok(hit, 'a point within the pixel radius should resolve a marker');
    assert.equal(hit.changeReason, 'eco mode');
    assert.equal(hit.source, 'homeaway_history');

    const nearSecond = viewer.resolvePresenceTransitionAtPoint(chart, 204, 50);
    assert.ok(nearSecond, 'the nearest recorded marker should win inside the radius');
    assert.equal(nearSecond.changeReasonLabel, 'Scheduled');
    assert.equal(nearSecond.timestampMs, T0 + 30 * 60 * 1000);

    assert.equal(viewer.resolvePresenceTransitionAtPoint(chart, 150, 100), null,
        'a point between markers beyond the radius should resolve null');
    assert.equal(viewer.resolvePresenceTransitionAtPoint(chart, 100, 400), null,
        'a point vertically outside chartArea should resolve null');
    assert.equal(viewer.resolvePresenceTransitionAtPoint(chart, 102, 100, 1), null,
        'a radius smaller than the distance should resolve null');

    assertNoConsoleErrors(ctx);
});

test('presence tooltip afterBody emits hovered painted transition metadata for a real pointer and nothing extra otherwise', async () => {
    const { ctx, viewer } = await makeMarkerViewer();
    const presenceChart = viewer.charts.presence;
    const plugin = findPresencePlugin(presenceChart);
    const tooltip = presenceChart.options && presenceChart.options.plugins
        && presenceChart.options.plugins.tooltip;
    const afterBody = tooltip && tooltip.callbacks && tooltip.callbacks.afterBody;
    assert.equal(typeof afterBody, 'function', 'afterBody should be present');

    const interactionChart = makePluginChart({ min: MARKER_MIN, max: MARKER_MAX });
    interactionChart.options = presenceChart.options;
    interactionChart.config = presenceChart.config;
    // Present the interaction chart as the active presence chart so the
    // pointer-driven plugin state and the tooltip read the same chart surface.
    viewer.charts.presence = interactionChart;
    plugin.afterDatasetsDraw(interactionChart);
    assert.equal(interactionChart.$presenceTransitionMarkers.length, 2);

    // Real pointer path: event.x / event.y over the first painted marker.
    plugin.afterEvent(interactionChart, { x: 100, y: 100 });
    assert.ok(interactionChart.$hoveredPresenceMarker,
        'afterEvent should store the resolved hovered marker on the chart');
    assert.equal(interactionChart.$hoveredPresenceMarker.changeReason, 'eco mode');
    assert.ok(viewer._hoveredPresenceMarker,
        'afterEvent should store the resolved hovered marker on the viewer');
    assert.equal(viewer._hoveredPresenceMarker.source, 'homeaway_history');

    let lines = afterBody([{ raw: {} }], {});
    let text = Array.isArray(lines) ? lines.join('\n') : String(lines);
    assert.ok(text.includes('Change reason: eco mode | Source: homeaway_history'),
        `hovered marker metadata should reach the tooltip (got "${text}")`);
    assert.ok(!text.includes('undefined'), 'tooltip must never emit the literal undefined');

    // Native event coordinates over the second painted marker (label preferred).
    plugin.afterEvent(interactionChart, { native: { offsetX: 200, offsetY: 50 } });
    assert.equal(interactionChart.$hoveredPresenceMarker.changeReasonLabel, 'Scheduled');
    lines = afterBody([{ raw: {} }], {});
    text = Array.isArray(lines) ? lines.join('\n') : String(lines);
    assert.ok(text.includes('Change reason: Scheduled | Source: structuremode history'),
        `the second marker's label/source should reach the tooltip (got "${text}")`);

    // Pointer well away from any marker clears the hovered state.
    plugin.afterEvent(interactionChart, { x: 350, y: 50 });
    assert.equal(interactionChart.$hoveredPresenceMarker, null,
        'a pointer away from markers should clear chart hover state');
    assert.equal(viewer._hoveredPresenceMarker, null,
        'a pointer away from markers should clear viewer hover state');
    lines = afterBody([{ raw: {} }], {});
    text = Array.isArray(lines) ? lines.join('\n') : String(lines);
    assert.ok(!text.includes('Change reason:'),
        `no marker hovered means no extra change reason line (got "${text}")`);
    assert.ok(!text.includes('undefined'), 'tooltip must never emit the literal undefined');

    // Tooltip-event-position fallback resolves the chart's recorded marker list.
    interactionChart.tooltip = { _eventPosition: { x: 100, y: 100 } };
    lines = afterBody([{ raw: {} }], {});
    text = Array.isArray(lines) ? lines.join('\n') : String(lines);
    assert.ok(text.includes('Change reason: eco mode | Source: homeaway_history'),
        `tooltip position should resolve the recorded marker (got "${text}")`);

    // Active-element stub shape also feeds the pointer hit-test.
    const activeChart = makePluginChart({ min: MARKER_MIN, max: MARKER_MAX });
    activeChart.getActiveElements = () => [{ element: { x: 200, y: 60 } }];
    plugin.afterDatasetsDraw(activeChart);
    plugin.afterEvent(activeChart, {});
    assert.ok(activeChart.$hoveredPresenceMarker,
        'getActiveElements should feed the pointer hit-test');
    assert.equal(activeChart.$hoveredPresenceMarker.changeReasonLabel, 'Scheduled');

    // Existing item-based tooltip path stays intact and takes precedence.
    const itemLines = afterBody([{ raw: { changeReason: 'from item', source: 'item source' } }], {});
    const itemText = Array.isArray(itemLines) ? itemLines.join('\n') : String(itemLines);
    assert.ok(itemText.includes('from item') && itemText.includes('item source'),
        `item metadata should still win when present (got "${itemText}")`);

    // A chart rebuild clears stale hovered-marker state.
    interactionChart.$hoveredPresenceMarker = { changeReason: 'stale' };
    viewer._hoveredPresenceMarker = { changeReason: 'stale' };
    viewer.createPresenceChart(viewer.timeSeriesData);
    assert.equal(viewer._hoveredPresenceMarker, null,
        'rebuilding the presence chart should clear stale hover state');
    assert.equal(viewer.presenceTransitionMarkers.length, 0,
        'rebuilding the presence chart should clear stale recorded markers');

    assertNoConsoleErrors(ctx);
});

/* ------------------------------------------------------------------ */
/* 10) Raw trait buckets flow through getCurrentTraitContext() into    */
/*     renderTraitStatusPanels() with real status values               */
/* ------------------------------------------------------------------ */

test('raw trait buckets surface real geofencing/fan/filter/RCS status and active sensor identity in the status panels', () => {
    const { ctx, viewer } = makeViewer();
    const TS = SNAPSHOT_TS;
    const rawBucket = (traitKey, payload) => ({
        traitKey,
        available: true,
        stale: false,
        logTime: TS,
        latest: {
            traitKey,
            sourcePath: traitKey + '.json',
            log_time: TS,
            logTime: TS,
            payload,
            available: true,
            stale: false,
        },
    });

    viewer.traitSnapshots = {
        structureGeofencing: rawBucket('structureGeofencing', {
            geofencingState: 'enabled',
            enabled: true,
        }),
        fanControl: rawBucket('fanControl', {
            state: 'running',
            speed: 45,
        }),
        filterReminder: rawBucket('filterReminder', {
            status: 'replace_soon',
            remainingDays: 7,
        }),
        remoteComfortSensingState: rawBucket('remoteComfortSensingState', {
            temperature: 22.5,
            status: 'sensing',
            activeSensor: 'Bedroom Sensor',
            deviceName: 'RCS-1',
            entityResourceId: 'entity-rcs-1',
        }),
    };

    const context = viewer.getCurrentTraitContext();
    assert.ok(context && context.presenceStatus, 'context should expose presenceStatus');
    const presence = context.presenceStatus;

    assert.equal(presence.geofencing.available, true);
    assert.equal(presence.geofencing.stale, false);
    assert.equal(presence.geofencing.status, 'enabled');
    assert.equal(presence.geofencing.geofencingState, 'enabled');
    assert.equal(presence.geofencing.enabled, true);
    assert.equal(presence.geofencing.timestampMs, TS,
        'bucket metadata must stay authoritative');

    assert.equal(presence.fan.available, true);
    assert.equal(presence.fan.state, 'running');
    assert.equal(presence.fan.speed, 45);

    assert.equal(presence.filterReminder.available, true);
    assert.equal(presence.filterReminder.status, 'replace_soon');
    assert.equal(presence.filterReminder.statusLabel, 'replace_soon');
    assert.equal(presence.filterReminder.remainingDays, 7);

    const remote = context.remoteSensor;
    assert.ok(remote, 'context should expose remoteSensor');
    assert.equal(remote.available, true);
    assert.equal(remote.temperature, 22.5);
    assert.equal(remote.status, 'sensing');
    assert.equal(remote.activeSensor, 'Bedroom Sensor');
    assert.equal(remote.deviceName, 'RCS-1');
    assert.equal(remote.entityResourceId, 'entity-rcs-1');

    const panels = viewer.renderTraitStatusPanels();
    assert.equal(panels.geofencing.value, 'enabled');
    assert.equal(panels.fan.value, 'running');
    assert.equal(panels.filterReminder.value, 'replace_soon');
    assert.equal(panels.rcsSensor.value, 'sensing — 22.5°C');
    assert.ok(panels.rcsSensor.detail.includes('Bedroom Sensor'),
        `RCS detail should surface the active sensor (got "${panels.rcsSensor.detail}")`);
    assert.ok(panels.rcsSensor.detail.includes('entity-rcs-1'),
        `RCS detail should surface the entity resource id (got "${panels.rcsSensor.detail}")`);

    assertNoConsoleErrors(ctx);
});

test('unavailable or stale raw trait buckets still render an unavailable label', () => {
    const { ctx, viewer } = makeViewer();
    const TS = SNAPSHOT_TS;
    viewer.traitSnapshots = {
        structureGeofencing: {
            traitKey: 'structureGeofencing',
            available: true,
            stale: true,
            logTime: TS,
            latest: {
                traitKey: 'structureGeofencing',
                logTime: TS,
                payload: { geofencingState: 'enabled' },
                available: false,
                stale: true,
            },
        },
        remoteComfortSensingState: {
            traitKey: 'remoteComfortSensingState',
            available: false,
            stale: true,
            logTime: TS,
            latest: {
                traitKey: 'remoteComfortSensingState',
                logTime: TS,
                payload: { temperature: 22.5, status: 'sensing', activeSensor: 'Bedroom Sensor' },
                available: false,
                stale: true,
            },
        },
    };

    const context = viewer.getCurrentTraitContext();
    assert.equal(context.presenceStatus.geofencing.available, false);
    const remote = context.remoteSensor;
    assert.ok(remote);
    assert.equal(remote.available, false);
    assert.equal(remote.stale, true);

    const panels = viewer.renderTraitStatusPanels();
    assert.equal(panels.geofencing.available, false);
    assert.ok(panels.geofencing.value.includes('unavailable'),
        `stale geofencing should render an unavailable label (got "${panels.geofencing.value}")`);
    assert.equal(panels.rcsSensor.available, false);
    assert.ok(panels.rcsSensor.value.includes('unavailable'),
        `stale RCS sensor should render an unavailable label (got "${panels.rcsSensor.value}")`);

    assertNoConsoleErrors(ctx);
});

/* ------------------------------------------------------------------ */
/* 11) Provenance/actor labels, no snapshot spreading, and the        */
/*     comfortEco latest-snapshot vs inferred-history distinction     */
/* ------------------------------------------------------------------ */

const ALLOWED_ACTOR_LABELS = new Set([
    'Local', 'Mobile app', 'Schedule learning', 'System/Utility', 'Unknown',
]);

/** Build a map-shaped traitSnapshots entry carrying a recorded log time. */
function snapEntry(traitKey, logTimeMs, payload, extra = {}) {
    return Object.assign({
        traitKey,
        logTime: logTimeMs,
        payload: payload || {},
    }, extra);
}

test('automationTimelineChart emits provenance datasets, dashes only inferred_runtime, and allowed actor labels', async () => {
    const { ctx, viewer } = makeViewer();
    await prepareViewer(viewer, [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z' }),
    ]);
    const rangeStart = T0;
    const rangeEnd = T0 + 6 * HOUR;
    viewer.activeDateRange = { startMs: rangeStart, endMs: rangeEnd };

    // Explicit user-driven Local actor, Mobile app actor, inferred runtime,
    // exact structuremode transition, and an absent actor (Unknown).
    const explicitTs = T0 + 30 * 60 * 1000;
    const mobileTs = T0 + HOUR;
    const inferredTs = T0 + 90 * 60 * 1000;
    const exactTs = T0 + 2 * HOUR;
    const unknownTs = T0 + 150 * 60 * 1000;
    viewer.traitSnapshots = {
        preconditioning: snapEntry('preconditioning', explicitTs, {
            state: 'active',
            actorMethod: 'HVAC_ACTOR_METHOD_LOCAL',
        }),
        ecoModeState: snapEntry('ecoModeState', mobileTs, {
            ecoMode: 'ACTIVE',
            actorMethod: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        }),
        fanControl: snapEntry('fanControl', inferredTs, {
            state: 'running',
            actorMethod: 'HVAC_ACTOR_METHOD_SCHEDULE_LEARNING',
        }, { inferred: true }),
        structureMode: snapEntry('structureMode', exactTs, {
            structureMode: 'AWAY',
            timeOfAction: exactTs,
            changeReason: 'ECO_MODE_CHANGE_REASON_SCHEDULE',
            actorMethod: 'HVAC_ACTOR_METHOD_STRUCTURE_OR_UTILITY',
        }),
        // Absent actor fields -> Unknown.
        hold: snapEntry('hold', unknownTs, { holdTarget: 21 }),
    };
    viewer.getFilteredChartExtras = () => ({ traitContext: {}, presenceEvents: [], structureEvents: [] });

    viewer.createAutomationTimelineChart(viewer.getFilteredTimeSeriesData());
    const chart = viewer.charts.automationTimeline;
    assert.ok(chart, 'the automation timeline chart should exist');

    const datasets = chart.config.data.datasets;
    assert.ok(datasets.length > 0, 'the chart should carry datasets');
    const provenances = new Set(datasets.map((ds) => ds.$provenance));
    for (const prov of ['explicit_snapshot', 'inferred_runtime', 'exact_structuremode']) {
        assert.ok(provenances.has(prov), `datasets should cover provenance ${prov} (got ${[...provenances].join(', ')})`);
    }
    for (const ds of datasets) {
        assert.ok(ds.$provenance, `dataset "${ds.label}" should carry $provenance`);
        assert.ok(ds.label.includes(' \u2014 '), `dataset label should be "lane \u2014 provenance" (got "${ds.label}")`);
        assert.ok(ds.label.endsWith(ds.$provenance), `dataset label "${ds.label}" should end with its provenance`);
        if (ds.$provenance === 'inferred_runtime') {
            assert.ok(Array.isArray(ds.borderDash) && ds.borderDash[0] > 0,
                `inferred_runtime dataset should be dashed (got ${JSON.stringify(ds.borderDash)})`);
        } else {
            assert.ok(!Array.isArray(ds.borderDash) || ds.borderDash.length === 0,
                `non-inferred dataset "${ds.label}" should not be dashed`);
        }
    }

    const legend = chart.$automationTimelineLegendEntries;
    assert.ok(Array.isArray(legend) && legend.length === 3, 'legend entries should cover the 3 provenances');
    for (const entry of legend) {
        assert.equal(entry.dashed, entry.provenance === 'inferred_runtime',
            `only inferred_runtime should be dashed (got ${entry.provenance}: ${entry.dashed})`);
        assert.equal(entry.present, true, `all three provenances should be present (${entry.provenance})`);
    }

    // Actor labels appear both in the recorded actors and in each point payload.
    const actors = chart.$automationTimelineActors;
    assert.ok(Array.isArray(actors) && actors.length > 0, 'actors should be recorded');
    for (const actor of actors) {
        assert.ok(ALLOWED_ACTOR_LABELS.has(actor), `actor label "${actor}" must come from the allowed set`);
    }
    assert.ok(actors.includes('Local'), 'a user-driven Local actor should be covered');
    assert.ok(actors.includes('Mobile app'), 'a Mobile app actor should be covered');
    assert.ok(actors.includes('Unknown'), 'an absent/unknown actor should be covered');

    const pointActors = [];
    for (const ds of datasets) {
        for (const point of ds.data) {
            pointActors.push(point.actorLabel);
            assert.ok(ALLOWED_ACTOR_LABELS.has(point.actorLabel),
                `point actorLabel "${point.actorLabel}" must come from the allowed set`);
        }
    }
    assert.ok(pointActors.includes('Local'), 'point payloads should include a Local actor');
    assert.ok(pointActors.includes('Unknown'), 'point payloads should include an Unknown actor');

    const eventActors = chart.$automationTimelineEvents.map((ev) => ev.actorLabel);
    for (const actor of eventActors) {
        assert.ok(ALLOWED_ACTOR_LABELS.has(actor), `event actorLabel "${actor}" must come from the allowed set`);
    }

    assertNoConsoleErrors(ctx);
});

test('automationTimelineChart never spreads snapshots: only recorded timestamps, current-state traits skipped, out-of-range excluded', async () => {
    const { ctx, viewer } = makeViewer();
    await prepareViewer(viewer, [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z' }),
    ]);
    const rangeStart = T0;
    const rangeEnd = T0 + 6 * HOUR;
    viewer.activeDateRange = { startMs: rangeStart, endMs: rangeEnd };

    const tsA = T0 + 15 * 60 * 1000;
    const tsB = T0 + 45 * 60 * 1000;
    const tsOut = T0 + 10 * HOUR;
    viewer.traitSnapshots = {
        // Timestamped entries with recorded log_time.
        ecoModeState: snapEntry('ecoModeState', tsA, { ecoMode: 'ACTIVE', actorMethod: 'HVAC_ACTOR_METHOD_LOCAL' }),
        preconditioning: snapEntry('preconditioning', tsB, { state: 'active' }),
        // Recorded but outside the selected activeDateRange.
        hold: snapEntry('hold', tsOut, { holdTarget: 21 }),
        // Current-state-only entries with no parseable timestamp.
        fanControl: {
            traitKey: 'fanControl',
            available: true,
            stale: false,
            payload: { state: 'auto' },
        },
        filterReminder: {
            traitKey: 'filterReminder',
            available: true,
            stale: false,
            payload: { status: 'ok' },
        },
    };
    viewer.getFilteredChartExtras = () => ({ traitContext: {}, presenceEvents: [], structureEvents: [] });

    viewer.createAutomationTimelineChart(viewer.getFilteredTimeSeriesData());
    const chart = viewer.charts.automationTimeline;
    assert.ok(chart, 'the automation timeline chart should exist');

    const recordedSet = new Set([tsA, tsB]);
    for (const ds of chart.config.data.datasets) {
        for (const point of ds.data) {
            assert.ok(recordedSet.has(point.x),
                `point x=${point.x} must equal a recorded in-range event timestamp`);
        }
    }

    const events = chart.$automationTimelineEvents;
    assert.ok(Array.isArray(events), 'events should be recorded');
    for (const ev of events) {
        assert.ok(recordedSet.has(ev.timestampMs),
            `event timestamp ${ev.timestampMs} must be a recorded in-range timestamp`);
        assert.ok(ev.timestampMs >= rangeStart && ev.timestampMs <= rangeEnd,
            'every recorded event must fall inside activeDateRange');
    }
    assert.ok(!events.some((ev) => ev.timestampMs === tsOut),
        'an event outside activeDateRange must be excluded');
    assert.ok(!events.some((ev) => ev.traitKey === 'fanControl' || ev.traitKey === 'filterReminder'),
        'current-state-only traits must contribute zero events');
    assert.ok(chart.$automationTimelineSkipped > 0,
        `current-state-only traits should be counted as skipped (got ${chart.$automationTimelineSkipped})`);

    assertNoConsoleErrors(ctx);
});

test('comfortEcoChart separates latest-snapshot Eco references from inferred history and omits out-of-range latest markers', async () => {
    const { ctx, viewer } = makeViewer();
    const records = [];
    for (let i = 0; i <= 8; i += 1) {
        records.push(makeRecord({
            interval_start: new Date(T0 + i * 30 * 60 * 1000).toISOString(),
            auto_away_time: 600,
            away_heating_temp: 15,
            away_cooling_temp: 28,
        }));
    }
    await prepareViewer(viewer, records);
    const rangeStart = T0;
    const rangeEnd = T0 + 6 * HOUR;
    viewer.activeDateRange = { startMs: rangeStart, endMs: rangeEnd };

    const inferredTs = T0 + HOUR;
    const latestTs = T0 + 2 * HOUR;
    viewer.traitSnapshots = {
        ecoModeState: snapEntry('ecoModeState', inferredTs, {
            ecoMode: 'ACTIVE',
            changeReason: 'ECO_MODE_CHANGE_REASON_OCCUPANCY',
        }, { inferred: true }),
        preconditioning: snapEntry('preconditioning', latestTs, {
            state: 'active',
            actorMethod: 'HVAC_ACTOR_METHOD_LOCAL',
        }),
    };
    const traitContext = {
        eco: {
            state: 'eco', displayState: 'Eco', reason: 'structure mode',
            actorLabel: 'Local', timestampMs: latestTs, available: true, stale: false, inRange: true,
        },
        ecoSettings: {
            coolTemp: 24, heatTemp: 20, configuredCoolTemp: 25, configuredHeatTemp: 19,
            followStructureMode: true, actorLabel: 'Local',
            timestampMs: latestTs, available: true, stale: false, inRange: true,
        },
        preconditioning: {
            state: 'active', actorLabel: 'Local',
            timestampMs: latestTs, available: true, stale: false, inRange: true,
        },
    };
    viewer.getFilteredChartExtras = () => ({ traitContext, presenceEvents: [], structureEvents: [] });

    viewer.createComfortEcoChart(viewer.getFilteredTimeSeriesData());
    const chart = viewer.charts.comfortEco;
    assert.ok(chart, 'the comfortEco chart should exist');

    // Configured Eco thresholds are labelled latest snapshot.
    const thresholds = chart.$comfortEcoThresholds;
    assert.ok(Array.isArray(thresholds) && thresholds.length > 0, 'Eco thresholds should be derived');
    for (const line of thresholds) {
        assert.equal(line.source, 'latest snapshot', 'threshold source should be latest snapshot');
        assert.ok(/snapshot/i.test(String(line.provenance)),
            `threshold provenance should mention snapshot (got "${line.provenance}")`);
    }
    assert.ok(chart.$comfortEcoEcoOverlay, 'latest-snapshot Eco overlay should be documented');
    assert.equal(chart.$comfortEcoEcoOverlay.source, 'latest snapshot');
    assert.ok(/latest snapshot/i.test(chart.$comfortEcoEcoOverlay.label),
        `Eco overlay label should mention latest snapshot (got "${chart.$comfortEcoEcoOverlay.label}")`);
    assert.ok(chart.$comfortEcoPreconditioning, 'latest-snapshot preconditioning context should be documented');
    assert.equal(chart.$comfortEcoPreconditioning.source, 'latest snapshot');
    assert.ok(/latest snapshot/i.test(chart.$comfortEcoPreconditioning.label),
        `preconditioning label should mention latest snapshot (got "${chart.$comfortEcoPreconditioning.label}")`);

    // Inferred and latest-snapshot markers are distinguishable.
    const inferredMarkers = chart.$comfortEcoInferredMarkers;
    const latestMarkers = chart.$comfortEcoLatestSnapshotMarkers;
    assert.ok(Array.isArray(inferredMarkers) && inferredMarkers.length > 0,
        'inferred Eco history should produce inferred markers');
    assert.ok(Array.isArray(latestMarkers) && latestMarkers.length > 0,
        'latest-snapshot traits should produce latest-snapshot markers');
    for (const marker of inferredMarkers) {
        assert.equal(marker.provenance, 'runtime_inferred');
        assert.ok(!/latest snapshot/i.test(String(marker.label || '')),
            `inferred marker must never carry the latest-snapshot label (got "${marker.label}")`);
    }
    for (const marker of latestMarkers) {
        assert.equal(marker.provenance, 'trait_snapshot_latest');
        assert.ok(/latest snapshot/i.test(String(marker.label || '')),
            `latest-snapshot marker should be labelled latest snapshot (got "${marker.label}")`);
    }
    assert.ok(inferredMarkers.every((m) => !latestMarkers.includes(m)),
        'inferred markers must not be in the latest-snapshot marker list');

    const datasets = chart.config.data.datasets;
    const inferredHistory = datasets.filter((ds) => ds.inferredHistory === true);
    assert.ok(inferredHistory.length > 0, 'historical Eco/away datasets should be marked inferredHistory');
    for (const ds of inferredHistory) {
        assert.ok(/inferred/i.test(ds.label), `inferred history dataset should be labelled inferred (got "${ds.label}")`);
        assert.ok(!/latest snapshot/i.test(ds.label), 'inferred history must not be labelled latest snapshot');
    }
    const latestDatasets = datasets.filter((ds) => ds.latestSnapshot === true);
    assert.ok(latestDatasets.length > 0, 'latest-snapshot reference datasets should exist');
    for (const ds of latestDatasets) {
        assert.ok(/latest snapshot/i.test(ds.label), `latest snapshot dataset should say so (got "${ds.label}")`);
    }

    // Out-of-range latest-snapshot trait timestamp: marker omitted, references kept.
    const outOfRangeTs = T0 + 20 * HOUR;
    const inRangePrecondTs = T0 + 3 * HOUR;
    viewer.traitSnapshots = {
        ecoModeState: snapEntry('ecoModeState', inferredTs, {
            ecoMode: 'ACTIVE',
            changeReason: 'ECO_MODE_CHANGE_REASON_OCCUPANCY',
        }, { inferred: true }),
        preconditioning: snapEntry('preconditioning', outOfRangeTs, { state: 'active' }),
    };
    const outContext = {
        eco: {
            state: 'eco', displayState: 'Eco', reason: 'structure mode',
            actorLabel: 'Local', timestampMs: outOfRangeTs, available: true, stale: false, inRange: true,
        },
        ecoSettings: {
            coolTemp: 24, heatTemp: 20, actorLabel: 'Local',
            timestampMs: outOfRangeTs, available: true, stale: false, inRange: true,
        },
        preconditioning: {
            state: 'active', actorLabel: 'Local',
            timestampMs: inRangePrecondTs, available: true, stale: false, inRange: true,
        },
    };
    viewer.getFilteredChartExtras = () => ({ traitContext: outContext, presenceEvents: [], structureEvents: [] });
    viewer.createComfortEcoChart(viewer.getFilteredTimeSeriesData());
    const chart2 = viewer.charts.comfortEco;
    assert.ok(chart2, 'the comfortEco chart should be rebuilt');

    const markers2 = chart2.$comfortEcoMarkers || [];
    assert.ok(!markers2.some((m) => m.timestampMs === outOfRangeTs),
        'an out-of-range latest-snapshot marker must be omitted');
    assert.ok(!(chart2.$comfortEcoLatestSnapshotMarkers || []).some((m) => m.timestampMs === outOfRangeTs),
        'out-of-range latest-snapshot marker must be omitted from $comfortEcoLatestSnapshotMarkers');
    for (const marker of markers2) {
        assert.ok(marker.timestampMs >= rangeStart && marker.timestampMs <= rangeEnd,
            'every recorded comfortEco marker must fall inside activeDateRange');
    }
    assert.ok((chart2.$comfortEcoInferredMarkers || []).length > 0,
        'in-range inferred markers should still be recorded');

    // Reference lines/overlays remain documented even though the marker is omitted.
    assert.ok(Array.isArray(chart2.$comfortEcoThresholds) && chart2.$comfortEcoThresholds.length > 0,
        'Eco threshold reference lines should remain documented');
    assert.ok(chart2.$comfortEcoEcoOverlay && chart2.$comfortEcoEcoOverlay.source === 'latest snapshot',
        'Eco overlay should remain documented as latest snapshot');
    assert.ok(chart2.$comfortEcoPreconditioning &&
        chart2.$comfortEcoPreconditioning.source === 'latest snapshot',
        'in-range preconditioning snapshot should remain documented');
    assert.equal(chart2.$comfortEcoPreconditioning.timestampMs, inRangePrecondTs);

    assertNoConsoleErrors(ctx);
});

test('comfortEcoChart exposes an explicit empty state when Eco and preconditioning data are missing', async () => {
    const { ctx, viewer } = makeViewer();
    await prepareViewer(viewer, [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', auto_away_time: 0, manual_away_time: 0 }),
        makeRecord({ interval_start: '2025-01-01T00:15:00Z', auto_away_time: 0, manual_away_time: 0 }),
    ]);
    viewer.traitSnapshots = {};
    viewer.getFilteredChartExtras = () => ({ traitContext: {}, presenceEvents: [], structureEvents: [] });

    let chart = null;
    assert.doesNotThrow(() => {
        chart = viewer.createComfortEcoChart(viewer.getFilteredTimeSeriesData());
    }, 'missing Eco/preconditioning data must never throw');
    assert.ok(chart, 'the comfortEco chart object should still be created');
    assert.equal(chart.$comfortEcoEmpty, true, '$comfortEcoEmpty should be true');
    assert.equal(chart.$comfortEcoAvailable, false, 'the chart should report unavailable');
    const emptyText = chart.$comfortEcoEmptyText;
    assert.equal(typeof emptyText, 'string');
    assert.ok(/eco/i.test(emptyText), `empty text should explain the missing Eco data (got "${emptyText}")`);
    assert.ok(/preconditioning/i.test(emptyText),
        `empty text should explain the missing preconditioning data (got "${emptyText}")`);
    const emptyEl = ctx.sandbox.document.getElementById('comfortEcoEmpty');
    assert.ok(emptyEl, 'the stub document should provide #comfortEcoEmpty');
    assert.equal(emptyEl.textContent, emptyText, '#comfortEcoEmpty should display the explanatory text');
    assert.notEqual(emptyEl.style.display, 'none', '#comfortEcoEmpty should be visible');

    assertNoConsoleErrors(ctx);
});

test('comfortEcoChart never projects the latest-snapshot weekly schedule across the selected range', async () => {
    const { ctx, viewer } = makeViewer();
    const records = [];
    for (let i = 0; i <= 8; i += 1) {
        records.push(makeRecord({
            interval_start: new Date(T0 + i * 30 * 60 * 1000).toISOString(),
            sched_heating_target: 20,
            sched_cooling_target: 24,
            heating_target: 20,
            cooling_target: 24,
            indoor_temp: 21 + (i % 3),
        }));
    }
    await prepareViewer(viewer, records);
    const rangeStart = T0;
    const rangeEnd = T0 + 6 * HOUR;
    viewer.activeDateRange = { startMs: rangeStart, endMs: rangeEnd };

    const snapshotTs = T0 + 2 * HOUR;
    const scheduleSnapshot = {
        available: true,
        stale: false,
        inRange: true,
        timestampMs: snapshotTs,
        actorLabel: 'Local',
        schedule: [
            { day: 'mon', time: '08:00', heat: 20, cool: 24 },
            { day: 'tue', time: '12:00', heat: 19, cool: 25 },
            { day: 'wed', time: '18:00', heat: 21, cool: 23 },
        ],
    };
    viewer.traitSnapshots = {
        weeklySchedule: snapEntry('weeklySchedule', snapshotTs, {
            schedule: scheduleSnapshot.schedule,
        }),
    };
    const traitContext = {
        weeklySchedule: scheduleSnapshot,
        eco: {
            state: 'eco', displayState: 'Eco', reason: 'structure mode',
            actorLabel: 'Local', timestampMs: snapshotTs, available: true, stale: false, inRange: true,
        },
        preconditioning: {
            state: 'active', actorLabel: 'Local',
            timestampMs: snapshotTs, available: true, stale: false, inRange: true,
        },
    };
    viewer.getFilteredChartExtras = () => ({ traitContext, presenceEvents: [], structureEvents: [] });

    const recordedSet = new Set(records
        .map((record) => Date.parse(record.interval_start))
        .filter((ms) => ms >= rangeStart && ms <= rangeEnd));
    const toXMs = (x) => (x instanceof Date ? x.getTime() : (typeof x === 'number' ? x : Date.parse(x)));

    viewer.createComfortEcoChart(viewer.getFilteredTimeSeriesData());
    const chart = viewer.charts.comfortEco;
    assert.ok(chart, 'the comfortEco chart should exist');

    const datasets = chart.config.data.datasets;
    assert.ok(datasets.length > 0, 'the chart should carry datasets');
    for (const ds of datasets) {
        assert.ok(!/Scheduled Targets \(latest snapshot\)/i.test(String(ds.label || '')),
            `no dataset may project the latest-snapshot weekly schedule (got "${ds.label}")`);
        const points = Array.from(ds.data || []);
        for (const point of points) {
            const xMs = toXMs(point.x);
            assert.ok(xMs >= rangeStart && xMs <= rangeEnd,
                `dataset "${ds.label}" point x=${point.x} must fall inside the active range`);
            assert.ok(recordedSet.has(xMs),
                `dataset "${ds.label}" point x=${point.x} must sit at a recorded timestamp, not a schedule-derived point`);
        }
        if (ds.latestSnapshot === true && ds.referenceLine !== true) {
            assert.ok(points.length <= 1,
                `latest-snapshot annotation dataset "${ds.label}" may only sit at one recorded timestamp`);
        }
    }

    // Latest-snapshot schedule/Eco context stays exposed as non-historical metadata.
    const chartOptions = (chart.config && chart.config.options) ? chart.config.options : {};
    const notes = Array.isArray(chartOptions.$comfortEcoSnapshotNotes)
        ? chartOptions.$comfortEcoSnapshotNotes : [];
    assert.ok(notes.some((note) => /Scheduled targets/i.test(String(note)) && /latest snapshot/i.test(String(note))),
        `snapshot notes should document the latest-snapshot scheduled targets (got ${JSON.stringify(notes)})`);
    const latestMarkers = Array.from(chart.$comfortEcoLatestSnapshotMarkers || []);
    const scheduleMarker = latestMarkers.find((marker) =>
        marker.kind === 'schedule_hold' && marker.timestampMs === snapshotTs);
    assert.ok(scheduleMarker, 'the weekly schedule snapshot marker should be recorded at its own timestamp');
    assert.equal(scheduleMarker.provenance, 'trait_snapshot_latest');
    for (const marker of latestMarkers) {
        assert.ok(marker.timestampMs >= rangeStart && marker.timestampMs <= rangeEnd,
            'every latest-snapshot marker must fall inside the active range');
    }
    assert.ok(chart.$comfortEcoEcoOverlay && chart.$comfortEcoEcoOverlay.source === 'latest snapshot',
        'latest-snapshot Eco context should remain documented');
    assert.ok(chart.$comfortEcoPreconditioning && chart.$comfortEcoPreconditioning.source === 'latest snapshot',
        'latest-snapshot preconditioning context should remain documented');

    assertNoConsoleErrors(ctx);
});

test('comfortEcoChart never labels an active hold target as the Home scheduled target', async () => {
    const { ctx, viewer } = makeViewer();
    const rowTimes = [0, 1, 2, 3].map((i) => T0 + i * 30 * 60 * 1000);
    const activeOnlyMs = rowTimes[2];
    const records = [
        makeRecord({
            interval_start: new Date(rowTimes[0]).toISOString(),
            sched_heating_target: 20, sched_cooling_target: 24,
            heating_target: 20, cooling_target: 24,
            indoor_temp: 21, away_heating_temp: 15, away_cooling_temp: 28,
        }),
        makeRecord({
            interval_start: new Date(rowTimes[1]).toISOString(),
            sched_heating_target: 21, sched_cooling_target: 25,
            heating_target: 21, cooling_target: 25,
            indoor_temp: 22, away_heating_temp: 15, away_cooling_temp: 28,
        }),
        makeRecord({
            interval_start: new Date(activeOnlyMs).toISOString(),
            sched_heating_target: null, sched_cooling_target: null,
            heating_target: 17, cooling_target: 29,
            indoor_temp: 22, away_heating_temp: 15, away_cooling_temp: 28,
        }),
        makeRecord({
            interval_start: new Date(rowTimes[3]).toISOString(),
            sched_heating_target: 20, sched_cooling_target: 24,
            heating_target: 20, cooling_target: 24,
            indoor_temp: 21, away_heating_temp: 15, away_cooling_temp: 28,
        }),
    ];
    await prepareViewer(viewer, records);
    const rangeStart = rowTimes[0];
    const rangeEnd = rowTimes[3];
    viewer.activeDateRange = { startMs: rangeStart, endMs: rangeEnd };

    const snapshotTs = rowTimes[1];
    viewer.traitSnapshots = {
        ecoModeState: snapEntry('ecoModeState', T0 + HOUR, {
            ecoMode: 'ACTIVE', changeReason: 'ECO_MODE_CHANGE_REASON_OCCUPANCY',
        }, { inferred: true }),
    };
    const traitContext = {
        eco: {
            state: 'eco', displayState: 'Eco', reason: 'structure mode',
            actorLabel: 'Local', timestampMs: snapshotTs, available: true, stale: false, inRange: true,
        },
        preconditioning: {
            state: 'active', actorLabel: 'Local',
            timestampMs: snapshotTs, available: true, stale: false, inRange: true,
        },
    };
    viewer.getFilteredChartExtras = () => ({ traitContext, presenceEvents: [], structureEvents: [] });

    const toXMs = (x) => (x instanceof Date ? x.getTime() : (typeof x === 'number' ? x : Date.parse(x)));
    const xSet = (ds) => new Set(Array.from(ds.data || []).map((point) => toXMs(point.x)));
    const scheduledTimes = new Set([rowTimes[0], rowTimes[1], rowTimes[3]]);

    viewer.createComfortEcoChart(viewer.getFilteredTimeSeriesData());
    const chart = viewer.charts.comfortEco;
    assert.ok(chart, 'the comfortEco chart should exist');
    const datasets = Array.from(chart.config.data.datasets || []);

    const homeHeat = datasets.find((ds) => ds.label === 'Home Scheduled Heating Target');
    const homeCool = datasets.find((ds) => ds.label === 'Home Scheduled Cooling Target');
    assert.ok(homeHeat, 'the Home Scheduled Heating Target dataset should exist');
    assert.ok(homeCool, 'the Home Scheduled Cooling Target dataset should exist');
    for (const ds of [homeHeat, homeCool]) {
        assert.equal(ds.data.length, 3,
            `dataset "${ds.label}" should contain only recorded scheduled-target rows`);
        const times = xSet(ds);
        assert.ok(!times.has(activeOnlyMs),
            `dataset "${ds.label}" must not include the active-only hold row's timestamp`);
        for (const ms of times) {
            assert.ok(scheduledTimes.has(ms),
                `dataset "${ds.label}" x=${ms} must be a timestamp with a recorded scheduled target`);
        }
    }

    const deviation = datasets.find((ds) => ds.comfortDeviation === true);
    assert.ok(deviation, 'the comfort-deviation dataset should exist');
    assert.equal(deviation.data.length, 3,
        'comfort deviation should be computed only from recorded scheduled targets');
    assert.ok(!xSet(deviation).has(activeOnlyMs),
        'the comfort-deviation dataset must exclude the active-only hold row');

    const activeDatasets = datasets.filter((ds) => ds.activeTarget === true);
    assert.equal(activeDatasets.length, 2, 'recorded active targets should form separate active-target datasets');
    for (const ds of activeDatasets) {
        assert.ok(!/Scheduled/i.test(String(ds.label || '')),
            `active-target dataset label must not contain "Scheduled" (got "${ds.label}")`);
        assert.ok(xSet(ds).has(activeOnlyMs),
            `active-target dataset "${ds.label}" should carry the active-only hold row`);
    }
    const activeHeat = activeDatasets.find((ds) => /Heating/i.test(String(ds.label || '')));
    const activeCool = activeDatasets.find((ds) => /Cooling/i.test(String(ds.label || '')));
    assert.ok(activeHeat && activeCool, 'both active heating and cooling target datasets should exist');
    const activeHeatPoint = Array.from(activeHeat.data).find((point) => toXMs(point.x) === activeOnlyMs);
    const activeCoolPoint = Array.from(activeCool.data).find((point) => toXMs(point.x) === activeOnlyMs);
    assert.equal(activeHeatPoint.y, 17, 'active heating target should carry the hold value');
    assert.equal(activeCoolPoint.y, 29, 'active cooling target should carry the hold value');

    const awayDatasets = datasets.filter((ds) => ds.inferredHistory === true &&
        /Eco\/Away/.test(String(ds.label || '')));
    assert.equal(awayDatasets.length, 2, 'Eco/Away target datasets should remain unaffected');
    for (const ds of awayDatasets) {
        assert.equal(ds.data.length, 4,
            `Eco/Away dataset "${ds.label}" should still cover every row with away targets`);
    }

    assertNoConsoleErrors(ctx);
});
