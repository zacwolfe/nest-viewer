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
        constructor(canvas, config) {
            this.canvas = canvas;
            this.config = config || {};
            // Mirror real Chart.js: chart.data/options alias the config objects.
            this.data = this.config.data || {};
            this.options = this.config.options || {};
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
 * No-op path methods record their calls; fillRect() pushes { x, w } into
 * fills and stroke() pushes the current path's x into strokes.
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

/** Count away spans ('auto-away' / 'manual-away') overlapping [startMs, endMs] (inclusive bounds). */
function countOverlappingSpans(spans, startMs, endMs) {
    return spans.filter(span => (span.state === 'auto-away' || span.state === 'manual-away')
        && span.endMs >= startMs && span.startMs <= endMs).length;
}

/**
 * Count setpoint events whose timestamp falls inside [startMs, endMs] AND
 * that satisfy the same visibility rules as viewer.getVisibleSetpointEvents()
 * (source !== 'mode', non-null from/to, gradual hidden when
 * hideGradualAdjustments is set, |delta| below the effective min delta
 * dropped). The setpointMarkers tick pass paints only these events, so this
 * mirrors the strokes the plugin may draw.
 */
function countInRangeSetpoints(viewer, events, startMs, endMs) {
    const minDelta = viewer.getEffectiveMinSetpointDelta();
    const hideGradual = !!viewer.hideGradualAdjustments;
    return events.filter(event => {
        if (!event || typeof event !== 'object') return false;
        if (event.source === 'mode') return false;
        if (event.from === null || event.from === undefined) return false;
        if (event.to === null || event.to === undefined) return false;
        if (hideGradual && event.source === 'gradual') return false;
        const delta = event.delta;
        if (typeof delta === 'number' && isFinite(delta) && Math.abs(delta) < minDelta) return false;
        const ms = typeof event.timestampMs === 'number'
            ? event.timestampMs
            : Date.parse(event.timestamp);
        return ms >= startMs && ms <= endMs;
    }).length;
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
/* ------------------------------------------------------------------ */
/* 6) Range filtering: applyDateFilter / applyQuickFilter /            */
/*    applyDateFilterFromChart / onChartInteraction / reset paths      */
/* ------------------------------------------------------------------ */

/**
 * Build a viewer whose records span three days with presence alternating
 * home -> auto-away -> manual-away -> home and heating-target transitions, so
 * chartExtras.presenceSpans has multiple spans and setpoint/presence events
 * land both inside and outside a middle window.
 */
async function makeRangeViewer() {
    const { ctx, viewer } = makeViewer();

    const specs = [
        // [interval_start, heating_target, presence]
        ['2025-01-01T00:00:00Z', 20, 'home'],
        ['2025-01-01T06:00:00Z', 20, 'auto-away'],
        ['2025-01-01T12:00:00Z', 18, 'manual-away'],
        ['2025-01-01T18:00:00Z', 18, 'home'],
        ['2025-01-02T00:00:00Z', 22, 'home'],
        ['2025-01-02T06:00:00Z', 22, 'auto-away'],
        ['2025-01-02T12:00:00Z', 22, 'manual-away'],
        ['2025-01-02T18:00:00Z', 22, 'home'],
        ['2025-01-03T00:00:00Z', 22, 'home'],
        ['2025-01-03T06:00:00Z', 19, 'auto-away'],
        ['2025-01-03T12:00:00Z', 19, 'manual-away'],
        ['2025-01-03T18:00:00Z', 19, 'home'],
    ];
    viewer.data = specs.map(([intervalStart, heatingTarget, presence]) => makeRecord({
        interval_start: intervalStart,
        heating_target: heatingTarget,
        auto_away_time: presence === 'auto-away' ? 600 : 0,
        manual_away_time: presence === 'manual-away' ? 900 : 0,
    }));

    // Presence events straddling the middle window (01-02T00:00 .. 01-03T00:00).
    viewer.presenceEvents = [
        { timestampMs: Date.parse('2025-01-01T06:00:00Z'), structureMode: 'away' },
        { timestampMs: Date.parse('2025-01-02T06:00:00Z'), structureMode: 'away' },
        { timestampMs: Date.parse('2025-01-03T06:00:00Z'), structureMode: 'away' },
    ];
    viewer.currentTraits = { home_occupancy: false };

    viewer.prepareChartDataFallback();
    await settle();

    const extras = viewer.chartExtras;
    assert.ok(extras.presenceSpans.length >= 4, 'records should derive multiple presence spans');
    assert.ok(extras.setpointEvents.length >= 3, 'heating-target changes should derive setpoint events');
    assert.equal(extras.presenceEvents.length, 3);
    return { ctx, viewer };
}

const MS_0102 = Date.parse('2025-01-02T00:00:00Z');
const MS_0103 = Date.parse('2025-01-03T00:00:00Z');

/** Assert a filtered extras bundle restricts AND clips spans/events to [startMs, endMs]. */
function assertExtrasRestrictedToWindow(extras, startMs, endMs, { expectSome = true } = {}) {
    assert.ok(Array.isArray(extras.presenceSpans));
    assert.ok(Array.isArray(extras.setpointEvents));
    assert.ok(Array.isArray(extras.presenceEvents));

    for (const span of extras.presenceSpans) {
        assert.ok(span.startMs >= startMs, `clipped span start ${span.startMs} escaped below range start ${startMs}`);
        assert.ok(span.endMs <= endMs, `clipped span end ${span.endMs} escaped above range end ${endMs}`);
        assert.equal(span.start, new Date(span.startMs).toISOString());
        assert.equal(span.end, new Date(span.endMs).toISOString());
        assert.ok(['home', 'auto-away', 'manual-away'].includes(span.state));
    }
    if (expectSome) {
        assert.ok(extras.presenceSpans.length > 0, 'the middle window should keep at least one overlapping span');
    }

    const eventMs = (event) => {
        if (typeof event.timestampMs === 'number') return event.timestampMs;
        if (typeof event.timestamp === 'number') return event.timestamp;
        return Date.parse(event.timestamp);
    };
    for (const event of extras.setpointEvents) {
        const ms = eventMs(event);
        assert.ok(ms >= startMs && ms <= endMs,
            `setpoint event at ${new Date(ms).toISOString()} escaped the window`);
    }
    for (const event of extras.presenceEvents) {
        const ms = eventMs(event);
        assert.ok(ms >= startMs && ms <= endMs,
            `presence event at ${new Date(ms).toISOString()} escaped the window`);
    }
}

test('applyDateFilter() restricts and clips spans and events to the middle window', async () => {
    const { ctx, viewer } = await makeRangeViewer();

    const fullSpans = viewer.chartExtras.presenceSpans;
    const fullSetpoints = viewer.chartExtras.setpointEvents;
    const fullPresenceEvents = viewer.chartExtras.presenceEvents;
    const traitsBefore = viewer.chartExtras.currentTraits;

    // Narrow the date inputs to the middle window (UTC-explicit ISO values).
    ctx.document.getElementById('startDate').value = '2025-01-02T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-03T00:00:00Z';

    viewer.applyDateFilter();

    assert.ok(viewer.activeDateRange, 'applyDateFilter should set an active range');
    assert.equal(viewer.activeDateRange.startMs, MS_0102);
    assert.equal(viewer.activeDateRange.endMs, MS_0103);

    const filtered = viewer.filteredChartExtras;
    assertExtrasRestrictedToWindow(filtered, MS_0102, MS_0103);

    // Spans entirely outside the window are dropped; overlapping ones clipped.
    // Full spans overlapping [01-02T00:00, 01-03T00:00]:
    //   home [01-01T18:00, 01-02T06:00) -> clipped to [01-02T00:00, 01-02T06:00)
    //   auto-away [01-02T06:00, 01-02T12:00) kept whole
    //   manual-away [01-02T12:00, 01-02T18:00) kept whole
    //   home [01-02T18:00, 01-03T00:00) kept whole
    assert.equal(filtered.presenceSpans.length, 4);
    const expected = [
        ['home', MS_0102, Date.parse('2025-01-02T06:00:00Z')],
        ['auto-away', Date.parse('2025-01-02T06:00:00Z'), Date.parse('2025-01-02T12:00:00Z')],
        ['manual-away', Date.parse('2025-01-02T12:00:00Z'), Date.parse('2025-01-02T18:00:00Z')],
        ['home', Date.parse('2025-01-02T18:00:00Z'), MS_0103],
    ];
    filtered.presenceSpans.forEach((span, index) => {
        const [state, startMs, endMs] = expected[index];
        assert.equal(span.state, state, `span ${index} state`);
        assert.equal(span.startMs, startMs, `span ${index} clipped startMs`);
        assert.equal(span.endMs, endMs, `span ${index} clipped endMs`);
        assert.equal(span.start, new Date(startMs).toISOString());
        assert.equal(span.end, new Date(endMs).toISOString());
    });

    // The first surviving span is a clipped copy of the full home span that
    // straddled the window start — proof clipping recomputes ISO bounds.
    const straddling = fullSpans.find(span => span.startMs < MS_0102 && span.endMs > MS_0102);
    assert.ok(straddling, 'the full bundle should contain a span straddling the window start');
    assert.equal(filtered.presenceSpans[0].startMs, MS_0102);
    assert.notEqual(filtered.presenceSpans[0].start, straddling.start);

    // Events restricted to the window: setpoint 18->22 at 01-02T00:00 only;
    // presence event at 01-02T06:00 only.
    assert.equal(filtered.setpointEvents.length, 1);
    assert.equal(Date.parse(filtered.setpointEvents[0].timestamp), MS_0102);
    assert.equal(filtered.presenceEvents.length, 1);
    assert.equal(filtered.presenceEvents[0].timestampMs, Date.parse('2025-01-02T06:00:00Z'));

    // currentTraits passes through unchanged.
    assert.equal(filtered.currentTraits, traitsBefore);
    assert.equal(filtered.currentTraits, viewer.currentTraits);

    // Full bundle untouched.
    assert.equal(viewer.chartExtras.presenceSpans.length, fullSpans.length);
    assert.equal(viewer.chartExtras.setpointEvents.length, fullSetpoints.length);
    assert.equal(viewer.chartExtras.presenceEvents.length, fullPresenceEvents.length);
});

test('applyQuickFilter() matches the equivalent date filter and keeps points/extras on one window', async () => {
    // Baseline: date filter on the same window the quick filter produces
    // (last record 2025-01-03T18:00Z, one day back => 2025-01-02T18:00Z).
    const base = await makeRangeViewer();
    base.ctx.document.getElementById('startDate').value = '2025-01-02T18:00:00Z';
    base.ctx.document.getElementById('endDate').value = '2025-01-03T18:00:00Z';
    base.viewer.applyDateFilter();
    const dateFiltered = base.viewer.filteredChartExtras;

    // Same window through the quick filter: 1 day back from the last record.
    const { viewer } = await makeRangeViewer();
    viewer.applyQuickFilter(1);

    assert.ok(viewer.activeDateRange, 'applyQuickFilter should set an active range');
    const lastMs = viewer.data[viewer.data.length - 1].timestamp.getTime();
    assert.equal(viewer.activeDateRange.endMs, lastMs);
    assert.equal(viewer.activeDateRange.startMs, lastMs - 24 * 60 * 60 * 1000);

    const quickFiltered = viewer.filteredChartExtras;
    assertExtrasRestrictedToWindow(quickFiltered,
        viewer.activeDateRange.startMs, viewer.activeDateRange.endMs);

    // Same window => same span/event counts as the equivalent date filter.
    assert.equal(quickFiltered.presenceSpans.length, dateFiltered.presenceSpans.length);
    assert.equal(quickFiltered.setpointEvents.length, dateFiltered.setpointEvents.length);
    assert.equal(quickFiltered.presenceEvents.length, dateFiltered.presenceEvents.length);
    quickFiltered.presenceSpans.forEach((span, index) => {
        assert.equal(span.state, dateFiltered.presenceSpans[index].state);
        assert.equal(span.startMs, dateFiltered.presenceSpans[index].startMs);
        assert.equal(span.endMs, dateFiltered.presenceSpans[index].endMs);
    });

    // Filtered points describe the same window as the extras bundle.
    const points = viewer.getFilteredTimeSeriesData();
    assert.ok(points.length > 0);
    const { startMs, endMs } = viewer.activeDateRange;
    for (const point of points) {
        const x = point.x.getTime();
        assert.ok(x >= startMs && x <= endMs,
            `filtered point x ${new Date(x).toISOString()} escaped the quick-filter window`);
    }

    // getFilteredChartExtras() is the active (filtered) bundle while a range
    // is set, and every surviving span overlaps at least one filtered point.
    const extras = viewer.getFilteredChartExtras();
    assert.equal(extras, quickFiltered);
    const pointTimes = points.map(p => p.x.getTime());
    for (const span of extras.presenceSpans) {
        const overlapsPoint = pointTimes.some(t => t >= span.startMs && t <= span.endMs);
        assert.ok(overlapsPoint,
            `span [${new Date(span.startMs).toISOString()}, ${new Date(span.endMs).toISOString()}] overlaps no filtered point`);
    }
});

test('applyDateFilterFromChart() and onChartInteraction() restrict extras to the zoomed bounds', async () => {
    const { ctx, viewer } = await makeRangeViewer();

    const zoomStart = new Date(Date.parse('2025-01-02T03:00:00Z'));
    const zoomEnd = new Date(Date.parse('2025-01-02T15:00:00Z'));
    const startMs = zoomStart.getTime();
    const endMs = zoomEnd.getTime();

    // applyDateFilterFromChart: synchronous restriction of spans/events.
    viewer.applyDateFilterFromChart(zoomStart, zoomEnd);
    assert.ok(viewer.activeDateRange);
    assert.equal(viewer.activeDateRange.startMs, startMs);
    assert.equal(viewer.activeDateRange.endMs, endMs);
    assertExtrasRestrictedToWindow(viewer.filteredChartExtras, startMs, endMs);
    assert.ok(viewer.filteredChartExtras.presenceSpans.length > 0);

    // onChartInteraction: reads chart.scales.x.min/max and assigns the
    // synchronous filteredChartExtras immediately.
    viewer.onChartInteraction({
        scales: { x: { min: startMs, max: endMs } },
    });
    assert.equal(viewer.activeDateRange.startMs, startMs);
    assert.equal(viewer.activeDateRange.endMs, endMs);
    assertExtrasRestrictedToWindow(viewer.filteredChartExtras, startMs, endMs);

    // Flush the debounced applyDateFilterFromChart and re-assert the same
    // window is still in force.
    await sleep(150);
    assertExtrasRestrictedToWindow(viewer.filteredChartExtras, startMs, endMs);
    assert.equal(viewer.activeDateRange.startMs, startMs);
    assert.equal(viewer.activeDateRange.endMs, endMs);
});

test('resetDateFilter() and resetAllChartsZoom() restore the record-window extras view as copies and clear the range', async () => {
    const { ctx, viewer } = await makeRangeViewer();

    const fullExtras = viewer.chartExtras;
    const { startMs: windowStartMs, endMs: windowEndMs } = viewer.getRecordWindowMs(viewer.data);
    assert.ok(typeof windowStartMs === 'number' && typeof windowEndMs === 'number',
        'the record window should be finite for this dataset');

    // Narrow first so there is something to reset.
    ctx.document.getElementById('startDate').value = '2025-01-02T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-03T00:00:00Z';
    viewer.applyDateFilter();
    assert.ok(viewer.filteredChartExtras.presenceSpans.length < fullExtras.presenceSpans.length);

    viewer.resetDateFilter();
    assert.equal(viewer.activeDateRange, null, 'resetDateFilter clears the active range');
    const restored = viewer.filteredChartExtras;
    // The reset view is clipped to the HVAC record window: it never exceeds
    // the full bundle, and every span lies inside [firstRecordMs, lastRecordMs].
    assert.ok(restored.presenceSpans.length > 0,
        'the reset view keeps the spans overlapping the record window');
    assert.ok(restored.presenceSpans.length <= fullExtras.presenceSpans.length,
        'the reset view never carries more spans than the full bundle');
    for (const span of restored.presenceSpans) {
        assert.ok(span.startMs >= windowStartMs && span.endMs <= windowEndMs,
            `reset span ${new Date(span.startMs).toISOString()}..${new Date(span.endMs).toISOString()} escaped the record window`);
    }
    assert.equal(restored.setpointEvents.length, fullExtras.setpointEvents.length);
    assert.equal(restored.presenceEvents.length, fullExtras.presenceEvents.length);
    // Copies, not aliases: mutating the restored arrays cannot touch the full bundle.
    assert.notEqual(restored.presenceSpans, fullExtras.presenceSpans);
    assert.notEqual(restored.setpointEvents, fullExtras.setpointEvents);
    assert.notEqual(restored.presenceEvents, fullExtras.presenceEvents);
    const restoredSpanCount = restored.presenceSpans.length;
    const fullSpanCount = fullExtras.presenceSpans.length;
    restored.presenceSpans.push({ state: 'mutated' });
    assert.equal(fullExtras.presenceSpans.length, fullSpanCount,
        'mutating the reset view cannot touch the full bundle spans');
    assert.equal(viewer.chartExtras.presenceSpans.length, fullSpanCount,
        'the full bundle on the viewer is unchanged by the mutation');
    assert.equal(restored.presenceSpans.length, restoredSpanCount + 1);
    assert.equal(restored.currentTraits, fullExtras.currentTraits);
    // With no active range the consumer getter serves the record-window view
    // (never the raw full bundle), and all records are visible again.
    assert.equal(viewer.getFilteredChartExtras(), viewer.filteredChartExtras);
    assert.notEqual(viewer.getFilteredChartExtras(), viewer.chartExtras);
    assert.equal(viewer.getFilteredTimeSeriesData().length, viewer.data.length,
        'reset should restore all records to the chart data');

    // Narrow again, then reset through resetAllChartsZoom().
    ctx.document.getElementById('startDate').value = '2025-01-02T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-03T00:00:00Z';
    viewer.applyDateFilter();
    viewer.resetAllChartsZoom();
    assert.equal(viewer.activeDateRange, null, 'resetAllChartsZoom clears the active range');
    const zoomRestored = viewer.filteredChartExtras;
    assert.ok(zoomRestored.presenceSpans.length > 0 && zoomRestored.presenceSpans.length <= fullExtras.presenceSpans.length);
    for (const span of zoomRestored.presenceSpans) {
        assert.ok(span.startMs >= windowStartMs && span.endMs <= windowEndMs,
            'zoom-reset spans stay clipped to the record window');
    }
    assert.equal(zoomRestored.setpointEvents.length, fullExtras.setpointEvents.length);
    assert.equal(zoomRestored.presenceEvents.length, fullExtras.presenceEvents.length);
    assert.notEqual(zoomRestored.presenceSpans, fullExtras.presenceSpans);
    assert.notEqual(zoomRestored.setpointEvents, fullExtras.setpointEvents);
    assert.notEqual(zoomRestored.presenceEvents, fullExtras.presenceEvents);
    assert.equal(viewer.getFilteredTimeSeriesData().length, viewer.data.length,
        'a zoom reset should restore all records to the chart data');
});

test('filterDerivedExtras() treats open/NaN bounds as unfiltered and degrades safely without chartExtras', async () => {
    const { viewer } = await makeRangeViewer();
    const fullExtras = viewer.chartExtras;

    // Open bounds: everything passes through (unclipped copies).
    const open = viewer.filterDerivedExtras(undefined, undefined);
    assert.equal(open.presenceSpans.length, fullExtras.presenceSpans.length);
    assert.equal(open.setpointEvents.length, fullExtras.setpointEvents.length);
    assert.equal(open.presenceEvents.length, fullExtras.presenceEvents.length);
    open.presenceSpans.forEach((span, index) => {
        assert.equal(span.startMs, fullExtras.presenceSpans[index].startMs);
        assert.equal(span.endMs, fullExtras.presenceSpans[index].endMs);
    });

    // NaN bounds: same open-range behavior.
    const nan = viewer.filterDerivedExtras(NaN, NaN);
    assert.equal(nan.presenceSpans.length, fullExtras.presenceSpans.length);
    assert.equal(nan.setpointEvents.length, fullExtras.setpointEvents.length);
    assert.equal(nan.presenceEvents.length, fullExtras.presenceEvents.length);

    // Half-open bounds still filter on the bounded side only.
    const halfOpen = viewer.filterDerivedExtras(MS_0102, undefined);
    for (const span of halfOpen.presenceSpans) {
        assert.ok(span.endMs > MS_0102, 'half-open filtering keeps only spans past the start bound');
    }
    assert.ok(halfOpen.presenceSpans.length > 0);

    // Missing chartExtras degrades to empty arrays without throwing.
    const bare = makeViewer().viewer;
    bare.chartExtras = undefined;
    const degraded = bare.filterDerivedExtras(MS_0102, MS_0103);
    assert.equal(degraded.presenceSpans.length, 0);
    assert.equal(degraded.setpointEvents.length, 0);
    assert.equal(degraded.presenceEvents.length, 0);
    assert.equal(degraded.currentTraits && typeof degraded.currentTraits, 'object');
    assert.equal(Object.keys(degraded.currentTraits).length, 0);
    const degradedOpen = bare.filterDerivedExtras(undefined, undefined);
    assert.equal(degradedOpen.presenceSpans.length, 0);
    assert.equal(degradedOpen.setpointEvents.length, 0);
    assert.equal(degradedOpen.presenceEvents.length, 0);
});

/* ------------------------------------------------------------------ */
/* 7) Consumer delivery: renderedChartExtras / renderedPresenceEventTable */
/*    stay in sync with the filtered bundle across range changes, and   */
/*    reset hides presence events outside the HVAC record window.       */
/* ------------------------------------------------------------------ */

/** Stub chart for exercising the derived-extras plugin draw hooks. */
function makeStubDrawChart() {
    return {
        ctx: {},
        chartArea: { left: 0, right: 100, top: 0, bottom: 100 },
        scales: { x: { getPixelForValue: (v) => v } },
    };
}

test('shading, markers and event table consume the filtered extras before and after a range change', async () => {
    const { ctx, viewer } = await makeRangeViewer();

    // --- Initial delivery: rendered snapshot mirrors the full bundle. ---
    assert.ok(viewer.renderedChartExtras && typeof viewer.renderedChartExtras === 'object',
        'renderedChartExtras should be populated after chart preparation');
    const fullFiltered = viewer.getFilteredChartExtras();
    assert.deepEqual(viewer.renderedChartExtras.presenceSpans, fullFiltered.presenceSpans,
        'rendered presenceSpans should deep-equal the filtered bundle spans');
    assert.deepEqual(viewer.renderedChartExtras.setpointEvents, viewer.chartExtras.setpointEvents,
        'rendered setpointEvents should deep-equal the full setpoint events');
    assert.ok(Array.isArray(viewer.renderedPresenceEventTable),
        'renderedPresenceEventTable should be an array');
    assert.equal(viewer.renderedPresenceEventTable.length, viewer.renderedChartExtras.presenceEvents.length,
        'event table rows should match the delivered presence events one-for-one');
    const firstRow = viewer.renderedPresenceEventTable[0];
    assert.ok('timestamp' in firstRow, 'event table rows should carry a timestamp field');
    assert.ok('structureMode' in firstRow, 'event table rows should carry a structureMode field');
    assert.equal(firstRow.timestampMs, Date.parse('2025-01-01T06:00:00Z'));
    assert.equal(firstRow.structureMode, 'away');

    const beforeSpans = viewer.renderedChartExtras.presenceSpans.length;
    const beforeSetpoints = viewer.renderedChartExtras.setpointEvents.length;
    const beforePresence = viewer.renderedChartExtras.presenceEvents.length;
    assert.ok(beforeSpans > 0 && beforeSetpoints > 0 && beforePresence > 0,
        'the full delivery should carry spans, setpoint events and presence events');

    // --- Narrow via applyDateFilter(): delivery must be restricted. ---
    ctx.document.getElementById('startDate').value = '2025-01-02T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-03T00:00:00Z';
    viewer.applyDateFilter();

    assert.ok(viewer.activeDateRange, 'applyDateFilter should set an active range');
    assert.notEqual(viewer.renderedChartExtras.presenceSpans.length, beforeSpans,
        'rendered spans should change after the range change');
    assert.ok(viewer.renderedChartExtras.presenceSpans.length < beforeSpans,
        'delivered span count should shrink after narrowing');
    assert.ok(viewer.renderedChartExtras.setpointEvents.length < beforeSetpoints,
        'delivered setpoint event count should shrink after narrowing');
    assert.ok(viewer.renderedChartExtras.presenceEvents.length < beforePresence,
        'delivered presence event count should shrink after narrowing');
    assertExtrasRestrictedToWindow(viewer.renderedChartExtras, MS_0102, MS_0103);
    assert.deepEqual(viewer.renderedChartExtras.presenceSpans,
        viewer.getFilteredChartExtras().presenceSpans,
        'rendered spans should match the filtered bundle after applyDateFilter');
    assert.deepEqual(viewer.renderedChartExtras.setpointEvents,
        viewer.getFilteredChartExtras().setpointEvents,
        'rendered setpoint events should match the filtered bundle after applyDateFilter');
    assert.deepEqual(viewer.renderedChartExtras.presenceEvents,
        viewer.getFilteredChartExtras().presenceEvents,
        'rendered presence events should match the filtered bundle after applyDateFilter');
    assert.equal(viewer.renderedPresenceEventTable.length,
        viewer.renderedChartExtras.presenceEvents.length,
        'event table should track the restricted delivery');

    // --- Zoom via applyDateFilterFromChart(): synchronous restriction. ---
    const zoomStart = new Date(Date.parse('2025-01-02T03:00:00Z'));
    const zoomEnd = new Date(Date.parse('2025-01-02T15:00:00Z'));
    const zoomStartMs = zoomStart.getTime();
    const zoomEndMs = zoomEnd.getTime();
    viewer.applyDateFilterFromChart(zoomStart, zoomEnd);

    assert.equal(viewer.activeDateRange.startMs, zoomStartMs);
    assert.equal(viewer.activeDateRange.endMs, zoomEndMs);
    assertExtrasRestrictedToWindow(viewer.renderedChartExtras, zoomStartMs, zoomEndMs);
    assert.deepEqual(viewer.renderedChartExtras.presenceSpans,
        viewer.getFilteredChartExtras().presenceSpans,
        'rendered spans should match the filtered bundle after applyDateFilterFromChart');
    assert.equal(viewer.renderedPresenceEventTable.length,
        viewer.renderedChartExtras.presenceEvents.length,
        'event table should track the zoom delivery');

    // --- onChartInteraction(): synchronous delivery already restricted. ---
    viewer.onChartInteraction({ scales: { x: { min: zoomStartMs, max: zoomEndMs } } });

    assert.equal(viewer.activeDateRange.startMs, zoomStartMs);
    assert.equal(viewer.activeDateRange.endMs, zoomEndMs);
    assertExtrasRestrictedToWindow(viewer.renderedChartExtras, zoomStartMs, zoomEndMs);
    assert.deepEqual(viewer.renderedChartExtras.presenceSpans,
        viewer.getFilteredChartExtras().presenceSpans,
        'rendered spans should match the filtered bundle after onChartInteraction');
    assert.equal(viewer.renderedPresenceEventTable.length,
        viewer.renderedChartExtras.presenceEvents.length,
        'event table should track the interaction delivery');

    // Let the debounced applyDateFilterFromChart from onChartInteraction run
    // so it cannot clobber the assertions above with a stale window.
    await sleep(150);
    assertExtrasRestrictedToWindow(viewer.renderedChartExtras, zoomStartMs, zoomEndMs);

    // --- Plugin draw hooks: ids and non-throwing against a stub chart. ---
    const plugins = viewer.getDerivedExtrasPlugins();
    assert.ok(Array.isArray(plugins), 'getDerivedExtrasPlugins should return an array');
    // Compare element-wise: the plugins array comes from the VM realm, so a
    // deepStrictEqual against a test-realm literal would compare prototypes.
    assert.equal(plugins.length, 2);
    assert.equal(plugins[0] && plugins[0].id, 'presenceShading',
        'the first plugin should be the presence shading plugin');
    assert.equal(plugins[1] && plugins[1].id, 'setpointMarkers',
        'the second plugin should be the setpoint markers plugin');
    const stubChart = makeStubDrawChart();
    for (const plugin of plugins) {
        assert.ok(plugin && typeof plugin === 'object', 'each plugin should be an object');
        if (typeof plugin.beforeDraw === 'function') {
            assert.doesNotThrow(() => plugin.beforeDraw(stubChart),
                `plugin ${plugin.id} beforeDraw should not throw against a stub chart`);
        }
        if (typeof plugin.afterDatasetsDraw === 'function') {
            assert.doesNotThrow(() => plugin.afterDatasetsDraw(stubChart),
                `plugin ${plugin.id} afterDatasetsDraw should not throw against a stub chart`);
        }
    }
    // The shading plugin specifically owns beforeDraw, the markers afterDatasetsDraw.
    const [shading, markers] = plugins;
    assert.equal(typeof shading.beforeDraw, 'function');
    assert.equal(typeof markers.afterDatasetsDraw, 'function');
});

test('reset restores the HVAC window and hides out-of-window presence events', async () => {
    const { ctx, viewer } = await makeRangeViewer();

    // HVAC record window: 2025-01-01T00:00Z .. 2025-01-03T18:00Z.
    const firstRecordMs = Date.parse('2025-01-01T00:00:00Z');
    const lastRecordMs = Date.parse('2025-01-03T18:00:00Z');

    // Seed a presence log straddling the record window: BEFORE the first
    // record, INSIDE the window, and AFTER the last record.
    const beforeEvent = { timestampMs: Date.parse('2024-12-31T12:00:00Z'), structureMode: 'home' };
    const insideEvent = { timestampMs: Date.parse('2025-01-02T06:00:00Z'), structureMode: 'away' };
    const afterEvent = { timestampMs: Date.parse('2025-01-04T12:00:00Z'), structureMode: 'home' };
    viewer.presenceEvents = [beforeEvent, insideEvent, afterEvent];

    viewer.prepareChartDataFallback();
    await settle();

    // The full bundle keeps the exact seeded log, verbatim and unmutated.
    assert.equal(viewer.chartExtras.presenceEvents.length, 3,
        'chartExtras should carry the full seeded presence log');
    assert.equal(viewer.chartExtras.presenceEvents, viewer.presenceEvents,
        'chartExtras.presenceEvents should be echoed verbatim');
    const fullLogLength = viewer.chartExtras.presenceEvents.length;
    const fullLog = viewer.chartExtras.presenceEvents;

    // --- Initial post-prepare consumer view (before any range is applied). ---
    // The raw bundle keeps the whole log, but the derived consumer view is
    // already clipped to the HVAC record window on the very first render.
    assert.equal(viewer.chartExtras.presenceEvents.length, 3,
        'the initial bundle keeps all three seeded events');
    const initialFullMs = viewer.chartExtras.presenceEvents.map(ev => ev.timestampMs);
    assert.ok(initialFullMs.includes(beforeEvent.timestampMs),
        'the initial bundle keeps the pre-window event');
    assert.ok(initialFullMs.includes(afterEvent.timestampMs),
        'the initial bundle keeps the post-window event');

    assert.equal(viewer.activeDateRange, null,
        'no date range is active right after preparation');
    assert.equal(viewer.derivedExtrasFiltered, true,
        'the initial consumer view is a derived (record-window) view');

    const initialFiltered = viewer.getFilteredChartExtras();
    const initialFilteredMs = initialFiltered.presenceEvents.map(ev => ev.timestampMs);
    assert.ok(initialFilteredMs.includes(insideEvent.timestampMs),
        'the initial filtered view keeps the in-window event');
    assert.ok(!initialFilteredMs.includes(beforeEvent.timestampMs),
        'the initial filtered view already hides the pre-window event');
    assert.ok(!initialFilteredMs.includes(afterEvent.timestampMs),
        'the initial filtered view already hides the post-window event');

    for (const event of viewer.renderedChartExtras.presenceEvents) {
        const ms = typeof event.timestampMs === 'number' ? event.timestampMs : Date.parse(event.timestamp);
        assert.ok(ms >= firstRecordMs && ms <= lastRecordMs,
            `initially delivered presence event at ${new Date(ms).toISOString()} escaped the record window`);
    }
    assert.equal(viewer.renderedPresenceEventTable.length, viewer.renderedChartExtras.presenceEvents.length,
        'the initial event table matches the initially delivered presence events');
    const initialRowMs = viewer.renderedPresenceEventTable.map(row => row.timestampMs);
    assert.ok(!initialRowMs.includes(beforeEvent.timestampMs),
        'the initial event table has no row for the pre-window event');
    assert.ok(!initialRowMs.includes(afterEvent.timestampMs),
        'the initial event table has no row for the post-window event');
    assert.ok(initialRowMs.includes(insideEvent.timestampMs),
        'the initial event table has a row for the in-window event');

    assert.notEqual(viewer.filteredChartExtras.presenceEvents, viewer.chartExtras.presenceEvents,
        'the initial filtered view is a distinct array from the full bundle');

    // Row set that must survive a Reset unchanged.
    const initialTableRows = viewer.renderedPresenceEventTable.length;

    // Apply a narrow date filter, then reset.
    ctx.document.getElementById('startDate').value = '2025-01-02T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-03T00:00:00Z';
    viewer.applyDateFilter();
    assert.ok(viewer.activeDateRange, 'the narrow filter should be active before reset');

    viewer.resetDateFilter();

    // Range cleared; the full log is untouched.
    assert.equal(viewer.activeDateRange, null, 'resetDateFilter clears the active range');
    assert.equal(viewer.chartExtras.presenceEvents.length, fullLogLength,
        'chartExtras.presenceEvents must keep the exact full log length');
    assert.equal(viewer.chartExtras.presenceEvents, fullLog,
        'chartExtras.presenceEvents must not be mutated or replaced by the reset');
    const fullLogMs = viewer.chartExtras.presenceEvents.map(ev => ev.timestampMs);
    assert.ok(fullLogMs.includes(beforeEvent.timestampMs), 'the full log keeps the pre-window event');
    assert.ok(fullLogMs.includes(afterEvent.timestampMs), 'the full log keeps the post-window event');

    // The consumer view is clipped to the HVAC record window.
    const filtered = viewer.getFilteredChartExtras();
    const filteredMs = filtered.presenceEvents.map(ev => ev.timestampMs);
    assert.ok(!filteredMs.includes(beforeEvent.timestampMs),
        'the presence event before the first HVAC record must be hidden after reset');
    assert.ok(!filteredMs.includes(afterEvent.timestampMs),
        'the presence event after the last HVAC record must be hidden after reset');
    assert.ok(filteredMs.includes(insideEvent.timestampMs),
        'the in-window presence event should survive the reset');
    for (const event of filtered.presenceEvents) {
        const ms = typeof event.timestampMs === 'number' ? event.timestampMs : Date.parse(event.timestamp);
        assert.ok(ms >= firstRecordMs && ms <= lastRecordMs,
            `filtered presence event at ${new Date(ms).toISOString()} escaped the record window`);
    }

    // Every delivered span lies inside the record window.
    for (const span of viewer.renderedChartExtras.presenceSpans) {
        assert.ok(span.startMs >= firstRecordMs,
            `delivered span start ${new Date(span.startMs).toISOString()} precedes the first record`);
        assert.ok(span.endMs <= lastRecordMs,
            `delivered span end ${new Date(span.endMs).toISOString()} follows the last record`);
    }

    // No aliasing between the filtered view and the full bundle.
    assert.notEqual(viewer.filteredChartExtras.presenceEvents, viewer.chartExtras.presenceEvents,
        'filteredChartExtras.presenceEvents must be a distinct array from chartExtras.presenceEvents');
    assert.notEqual(viewer.filteredChartExtras.presenceSpans, viewer.chartExtras.presenceSpans,
        'filteredChartExtras.presenceSpans must be a distinct array from chartExtras.presenceSpans');

    // The rendered delivery matches the filtered bundle.
    assert.deepEqual(viewer.renderedChartExtras.presenceEvents, filtered.presenceEvents,
        'rendered presence events should match the filtered bundle after reset');
    assert.equal(viewer.renderedPresenceEventTable.length, filtered.presenceEvents.length,
        'the event table should only render in-window events after reset');
    assert.equal(viewer.renderedPresenceEventTable.length, initialTableRows,
        'the event table row set does not change when the user clicks Reset');

    // All records are visible again.
    const points = viewer.getFilteredTimeSeriesData();
    assert.equal(points.length, viewer.data.length,
        'reset should restore all records to the chart data');
});

test('resetAllChartsZoom also hides out-of-window presence events', async () => {
    const { ctx, viewer } = await makeRangeViewer();

    const firstRecordMs = Date.parse('2025-01-01T00:00:00Z');
    const lastRecordMs = Date.parse('2025-01-03T18:00:00Z');

    // Same straddling presence log as the reset test.
    const beforeEvent = { timestampMs: Date.parse('2024-12-31T12:00:00Z'), structureMode: 'home' };
    const insideEvent = { timestampMs: Date.parse('2025-01-02T06:00:00Z'), structureMode: 'away' };
    const afterEvent = { timestampMs: Date.parse('2025-01-04T12:00:00Z'), structureMode: 'home' };
    viewer.presenceEvents = [beforeEvent, insideEvent, afterEvent];

    viewer.prepareChartDataFallback();
    await settle();

    const fullLogLength = viewer.chartExtras.presenceEvents.length;
    assert.equal(fullLogLength, 3);

    // --- Initial pre-zoom consumer view: out-of-window events already hidden. ---
    assert.equal(viewer.activeDateRange, null,
        'no date range is active right after preparation');
    assert.equal(viewer.derivedExtrasFiltered, true,
        'the initial consumer view is a derived (record-window) view');
    const initialFullMs = viewer.chartExtras.presenceEvents.map(ev => ev.timestampMs);
    assert.ok(initialFullMs.includes(beforeEvent.timestampMs) && initialFullMs.includes(afterEvent.timestampMs),
        'the initial bundle keeps both out-of-window events');

    const initialFiltered = viewer.getFilteredChartExtras();
    const initialFilteredMs = initialFiltered.presenceEvents.map(ev => ev.timestampMs);
    assert.ok(!initialFilteredMs.includes(beforeEvent.timestampMs),
        'the pre-window event is hidden before any zoom');
    assert.ok(!initialFilteredMs.includes(afterEvent.timestampMs),
        'the post-window event is hidden before any zoom');
    assert.ok(initialFilteredMs.includes(insideEvent.timestampMs),
        'the in-window event survives before any zoom');
    for (const event of viewer.renderedChartExtras.presenceEvents) {
        const ms = typeof event.timestampMs === 'number' ? event.timestampMs : Date.parse(event.timestamp);
        assert.ok(ms >= firstRecordMs && ms <= lastRecordMs,
            `initially delivered presence event at ${new Date(ms).toISOString()} escaped the record window`);
    }
    assert.equal(viewer.renderedPresenceEventTable.length, viewer.renderedChartExtras.presenceEvents.length,
        'the pre-zoom event table matches the pre-zoom delivery');
    const initialTableRows = viewer.renderedPresenceEventTable.length;
    const initialRowMs = viewer.renderedPresenceEventTable.map(row => row.timestampMs);
    assert.ok(!initialRowMs.includes(beforeEvent.timestampMs) && !initialRowMs.includes(afterEvent.timestampMs),
        'the pre-zoom event table has no out-of-window rows');

    // Zoom to a narrow window through the chart path.
    const zoomStart = new Date(Date.parse('2025-01-02T03:00:00Z'));
    const zoomEnd = new Date(Date.parse('2025-01-02T15:00:00Z'));
    viewer.applyDateFilterFromChart(zoomStart, zoomEnd);
    assert.ok(viewer.activeDateRange, 'the zoom should set an active range');

    // Reset the zoom: the restricted view must survive, not the full log.
    viewer.resetAllChartsZoom();

    assert.equal(viewer.activeDateRange, null, 'resetAllChartsZoom clears the active range');
    assert.equal(viewer.chartExtras.presenceEvents.length, fullLogLength,
        'chartExtras keeps the exact full presence log');

    const filtered = viewer.getFilteredChartExtras();
    const filteredMs = filtered.presenceEvents.map(ev => ev.timestampMs);
    assert.ok(!filteredMs.includes(beforeEvent.timestampMs),
        'the pre-window presence event stays hidden after a zoom reset');
    assert.ok(!filteredMs.includes(afterEvent.timestampMs),
        'the post-window presence event stays hidden after a zoom reset');
    assert.ok(filteredMs.includes(insideEvent.timestampMs),
        'the in-window presence event survives the zoom reset');
    for (const event of filtered.presenceEvents) {
        const ms = typeof event.timestampMs === 'number' ? event.timestampMs : Date.parse(event.timestamp);
        assert.ok(ms >= firstRecordMs && ms <= lastRecordMs,
            `filtered presence event at ${new Date(ms).toISOString()} escaped the record window`);
    }

    for (const span of viewer.renderedChartExtras.presenceSpans) {
        assert.ok(span.startMs >= firstRecordMs && span.endMs <= lastRecordMs,
            'delivered spans stay clipped to the record window after a zoom reset');
    }

    assert.notEqual(viewer.filteredChartExtras.presenceEvents, viewer.chartExtras.presenceEvents,
        'filteredChartExtras.presenceEvents must not alias chartExtras.presenceEvents after a zoom reset');
    assert.deepEqual(viewer.renderedChartExtras.presenceEvents, filtered.presenceEvents,
        'rendered presence events should match the filtered bundle after a zoom reset');
    assert.equal(viewer.renderedPresenceEventTable.length, filtered.presenceEvents.length,
        'the event table should only render in-window events after a zoom reset');
    assert.equal(viewer.renderedPresenceEventTable.length, initialTableRows,
        'the event table row set does not change when the zoom is reset');

    const points = viewer.getFilteredTimeSeriesData();
    assert.equal(points.length, viewer.data.length,
        'a zoom reset should restore all records to the chart data');
});

/* ------------------------------------------------------------------ */
/* 7b) chartDataReady worker path: initial render is record-window     */
/*     derived, exactly like the in-page fallback path.                */
/* ------------------------------------------------------------------ */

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

/** Viewer built with both the Chart and Worker stubs installed up front. */
function makeWorkerViewer() {
    const ctx = createAppContext();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');
    installChartStub(ctx);
    installWorkerStub(ctx);
    const viewer = ctx.createViewer();
    viewer.temperatureUnit = 'C';
    return { ctx, viewer };
}

test('chartDataReady installs the record-window derived view on initial worker render', async () => {
    const { viewer } = makeWorkerViewer();

    // HVAC record window: 2025-01-01T00:00Z .. 2025-01-03T00:00Z.
    const firstRecordMs = Date.parse('2025-01-01T00:00:00Z');
    const lastRecordMs = Date.parse('2025-01-03T00:00:00Z');

    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z' }),
        makeRecord({ interval_start: '2025-01-02T00:00:00Z', heating_target: 18 }),
        makeRecord({ interval_start: '2025-01-03T00:00:00Z' }),
    ];
    viewer.filteredData = [...viewer.data];

    // Same straddling presence log as the fallback-path tests.
    const beforeEvent = { timestampMs: Date.parse('2024-12-31T12:00:00Z'), structureMode: 'home' };
    const insideEvent = { timestampMs: Date.parse('2025-01-02T06:00:00Z'), structureMode: 'away' };
    const afterEvent = { timestampMs: Date.parse('2025-01-04T12:00:00Z'), structureMode: 'home' };
    viewer.presenceEvents = [beforeEvent, insideEvent, afterEvent];
    viewer.currentTraits = { home_occupancy: false };

    // Wire the real handler onto the stub worker, then feed it the payload a
    // real dataWorker.js would post for the first render.
    viewer.prepareChartData();
    assert.ok(viewer.dataWorker, 'the worker stub should be installed on the viewer');
    const prepareMessages = viewer.dataWorker.messages.filter(message => message.type === 'prepareChartData');
    assert.equal(prepareMessages.length, 1, 'prepareChartData() should hand off exactly one worker message');

    const timeSeriesData = viewer.getFilteredTimeSeriesData();
    assert.ok(timeSeriesData.length > 0, 'the worker payload should carry prepared points');

    viewer.dataWorker.onmessage({
        data: {
            type: 'chartDataReady',
            data: timeSeriesData,
            setpointEvents: [],
            presenceSpans: [],
            presenceEvents: viewer.presenceEvents,
            currentTraits: {},
        },
    });
    await settle();

    // The full bundle keeps the seeded log verbatim.
    assert.equal(viewer.chartExtras.presenceEvents.length, 3,
        'chartExtras should carry the full seeded presence log');
    const fullMs = viewer.chartExtras.presenceEvents.map(ev => ev.timestampMs);
    assert.ok(fullMs.includes(beforeEvent.timestampMs), 'the bundle keeps the pre-window event');
    assert.ok(fullMs.includes(insideEvent.timestampMs), 'the bundle keeps the in-window event');
    assert.ok(fullMs.includes(afterEvent.timestampMs), 'the bundle keeps the post-window event');

    // The derived consumer view is already clipped to the record window.
    assert.equal(viewer.activeDateRange, null,
        'the first worker render leaves no active date range');
    assert.equal(viewer.derivedExtrasFiltered, true,
        'chartDataReady installs a derived record-window view');

    const filtered = viewer.getFilteredChartExtras();
    const filteredMs = filtered.presenceEvents.map(ev => ev.timestampMs);
    assert.ok(filteredMs.includes(insideEvent.timestampMs),
        'the worker-delivered filtered view keeps the in-window event');
    assert.ok(!filteredMs.includes(beforeEvent.timestampMs),
        'the worker-delivered filtered view hides the pre-window event');
    assert.ok(!filteredMs.includes(afterEvent.timestampMs),
        'the worker-delivered filtered view hides the post-window event');

    for (const event of viewer.renderedChartExtras.presenceEvents) {
        const ms = typeof event.timestampMs === 'number' ? event.timestampMs : Date.parse(event.timestamp);
        assert.ok(ms >= firstRecordMs && ms <= lastRecordMs,
            `worker-delivered presence event at ${new Date(ms).toISOString()} escaped the record window`);
    }
    assert.deepEqual(viewer.renderedChartExtras.presenceEvents, filtered.presenceEvents,
        'the delivered snapshot matches the filtered bundle');

    assert.equal(viewer.renderedPresenceEventTable.length, viewer.renderedChartExtras.presenceEvents.length,
        'the worker-rendered event table matches the delivered presence events');
    const rowMs = viewer.renderedPresenceEventTable.map(row => row.timestampMs);
    assert.ok(!rowMs.includes(beforeEvent.timestampMs), 'no table row for the pre-window event');
    assert.ok(!rowMs.includes(afterEvent.timestampMs), 'no table row for the post-window event');
    assert.ok(rowMs.includes(insideEvent.timestampMs), 'a table row exists for the in-window event');

    assert.notEqual(viewer.filteredChartExtras.presenceEvents, viewer.chartExtras.presenceEvents,
        'the filtered view does not alias the full bundle');
    assert.equal(viewer.getFilteredTimeSeriesData().length, viewer.data.length,
        'the first worker render exposes every record');
});

/* ------------------------------------------------------------------ */
/* 8) #presenceEventSection visibility + rendered tbody rows           */
/* ------------------------------------------------------------------ */

test('presence event table section is shown and populated after preparation and after a range change', async () => {
    const { ctx, viewer } = await makeRangeViewer();

    const section = ctx.document.getElementById('presenceEventSection');
    const tbody = ctx.document.getElementById('presenceEventTableBody');

    // --- After preparation: section visible, one tbody row per event. ---
    assert.equal(section.style.display, 'block',
        'the presence event section should be revealed once rows are rendered');
    assert.ok(Array.isArray(viewer.renderedPresenceEventTable),
        'renderedPresenceEventTable should be an array after preparation');
    assert.ok(viewer.renderedPresenceEventTable.length >= 1,
        'the seeded presence log should render at least one row');
    assert.equal(tbody.children.length, viewer.renderedPresenceEventTable.length,
        'tbody should hold exactly one row per rendered presence event');
    assert.equal(tbody.children.length, viewer.renderedChartExtras.presenceEvents.length,
        'tbody row count should match the delivered presence events');

    // Row structure: [time cell, state/reason cell].
    const firstRow = tbody.children[0];
    assert.equal(firstRow.children.length, 2, 'each row should carry a time cell and a state cell');
    const firstEvent = viewer.renderedChartExtras.presenceEvents[0];
    const expectedTime = typeof firstEvent.timestampMs === 'number'
        ? new Date(firstEvent.timestampMs).toLocaleString()
        : String(firstEvent.timestamp);
    assert.equal(firstRow.children[0].textContent, expectedTime,
        'the first cell should carry the event time text');
    assert.ok(firstRow.children[1].textContent.includes(String(firstEvent.structureMode)),
        `the state cell should carry the event structureMode (${firstEvent.structureMode})`);
    if (firstEvent.changeReason) {
        assert.ok(firstRow.children[1].textContent.includes(String(firstEvent.changeReason)),
            'the state cell should carry the event changeReason');
    }

    // --- Narrow the window: the table re-renders to the restricted set. ---
    ctx.document.getElementById('startDate').value = '2025-01-02T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-03T00:00:00Z';
    viewer.applyDateFilter();

    assert.ok(viewer.activeDateRange, 'applyDateFilter should set an active range');
    const inRange = viewer.renderedChartExtras.presenceEvents;
    assert.equal(inRange.length, 1, 'the middle window should keep exactly one presence event');
    assert.equal(tbody.children.length, viewer.renderedPresenceEventTable.length,
        'tbody should be re-rendered to the restricted row set');
    assert.equal(tbody.children.length, inRange.length,
        'tbody rows should equal the in-range presence events');
    assert.equal(section.style.display, 'block',
        'the section stays visible while rows remain');
    const narrowedRow = tbody.children[0];
    assert.equal(narrowedRow.children.length, 2);
    assert.ok(narrowedRow.children[1].textContent.includes(String(inRange[0].structureMode)),
        'the re-rendered row should describe the in-range event');

    // --- A window with no presence events hides the section and empties tbody. ---
    // Window holding HVAC records (00:00) but no presence event (first is 06:00).
    ctx.document.getElementById('startDate').value = '2025-01-01T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-01T05:00:00Z';
    viewer.applyDateFilter();

    assert.equal(viewer.renderedChartExtras.presenceEvents.length, 0,
        'this window should contain no presence events');
    assert.equal(tbody.children.length, 0, 'tbody should be emptied when no events are in range');
    assert.equal(tbody.children.length, viewer.renderedPresenceEventTable.length);
    assert.equal(section.style.display, 'none',
        'the section should hide when the active range yields no presence events');
});

test('showSections() reveals the presence event section once rows are rendered', async () => {
    const { ctx, viewer } = await makeRangeViewer();

    const section = ctx.document.getElementById('presenceEventSection');
    assert.ok(viewer.renderedPresenceEventTable.length > 0,
        'preparation should have rendered presence event rows');

    viewer.showSections();
    assert.equal(section.style.display, 'block',
        'showSections() should reveal the presence event section when rows exist');

    // No rows rendered => the section hides again.
    viewer.renderedPresenceEventTable = [];
    viewer.renderPresenceEventTable({ setpointEvents: [], presenceSpans: [], presenceEvents: [] });
    assert.equal(viewer.renderedPresenceEventTable.length, 0);
    assert.equal(section.style.display, 'none',
        'the section should hide again once no rows are rendered');
});

/* ------------------------------------------------------------------ */
/* 9) Rendering layer: retained plugin instances issue zoom-restricted */
/*    draw calls, and existing charts receive update() after range     */
/*    changes (closes filtered_extras_not_consumed at the draw level). */
/* ------------------------------------------------------------------ */

test('retained presence/setpoint plugins render the zoomed window and charts redraw on range change', async () => {
    const { ctx, viewer } = await makeRangeViewer();

    // The constructed temperature chart carries the derived extras plugins.
    const tempChart = viewer.charts.temperature;
    assert.ok(tempChart, 'the temperature chart should exist after preparation');
    const chartPlugins = Array.isArray(tempChart.config && tempChart.config.plugins)
        ? tempChart.config.plugins
        : [];
    const presenceShading = chartPlugins.find(plugin => plugin && plugin.id === 'presenceShading');
    const setpointMarkers = chartPlugins.find(plugin => plugin && plugin.id === 'setpointMarkers');
    assert.ok(presenceShading, 'the constructed chart should carry the presenceShading plugin');
    assert.ok(setpointMarkers, 'the constructed chart should carry the setpointMarkers plugin');

    const firstRecordMs = Date.parse('2025-01-01T00:00:00Z');
    const lastRecordMs = Date.parse('2025-01-03T18:00:00Z');

    // --- Before any zoom: the retained plugins draw the full record window. ---
    const fakeFull = makePluginChart({ min: firstRecordMs, max: lastRecordMs });
    presenceShading.beforeDraw(fakeFull);
    setpointMarkers.afterDatasetsDraw(fakeFull);

    const fullExtras = viewer.getFilteredChartExtras();
    const expectedFullFills = countOverlappingSpans(
        fullExtras.presenceSpans, firstRecordMs, lastRecordMs);
    const expectedFullStrokes = countInRangeSetpoints(
        viewer, fullExtras.setpointEvents, firstRecordMs, lastRecordMs);
    assert.ok(expectedFullFills > 0, 'the full window should overlap at least one presence span');
    assert.ok(expectedFullStrokes > 0, 'the full window should contain setpoint events');
    assert.equal(fakeFull.ctx.fills.length, expectedFullFills,
        'pre-zoom shading fills should match the spans overlapping the full scale');
    assert.equal(fakeFull.ctx.strokes.length, expectedFullStrokes,
        'pre-zoom marker strokes should match the in-range setpoint events');
    const fullFillCount = fakeFull.ctx.fills.length;
    for (const fill of fakeFull.ctx.fills) {
        assert.ok(fill.x >= 0 && fill.x + fill.w <= 400,
            `pre-zoom fill at x=${fill.x} w=${fill.w} escaped the chart area`);
    }

    // --- Narrow via applyDateFilter(): existing charts repaint, retained
    //     plugins now draw only the zoom window. ---
    const tempChartBeforeZoom = viewer.charts.temperature;
    ctx.document.getElementById('startDate').value = '2025-01-02T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-03T00:00:00Z';
    viewer.applyDateFilter();

    assert.ok(viewer.activeDateRange, 'applyDateFilter should set an active range');
    assert.ok(tempChartBeforeZoom.updateCalls > 0,
        'the pre-existing temperature chart should have been repainted via update()');
    assert.ok(viewer.charts.temperature.updateCalls >= 0,
        'the re-created temperature chart should expose an update() counter');

    const middleStartMs = MS_0102;
    const middleEndMs = MS_0103;
    const fakeZoom = makePluginChart({ min: middleStartMs, max: middleEndMs });
    presenceShading.beforeDraw(fakeZoom);
    setpointMarkers.afterDatasetsDraw(fakeZoom);

    const zoomExtras = viewer.getFilteredChartExtras();
    assertExtrasRestrictedToWindow(zoomExtras, middleStartMs, middleEndMs);
    const expectedZoomFills = countOverlappingSpans(
        zoomExtras.presenceSpans, middleStartMs, middleEndMs);
    const expectedZoomStrokes = countInRangeSetpoints(
        viewer, zoomExtras.setpointEvents, middleStartMs, middleEndMs);
    assert.equal(fakeZoom.ctx.fills.length, expectedZoomFills,
        'zoomed shading fills should match the spans overlapping the zoom window');
    assert.ok(fakeZoom.ctx.fills.length < fullFillCount,
        'the zoom window should draw strictly fewer spans than the full window');
    assert.equal(fakeZoom.ctx.strokes.length, expectedZoomStrokes,
        'zoomed marker strokes should match the in-range setpoint events');
    for (const fill of fakeZoom.ctx.fills) {
        assert.ok(fill.x >= 0 && fill.x + fill.w <= 400,
            `zoomed fill at x=${fill.x} w=${fill.w} escaped the chart area`);
    }

    // --- Zoom-range change through the chart path: reset, then re-zoom. ---
    viewer.resetAllChartsZoom();
    assert.equal(viewer.activeDateRange, null, 'resetAllChartsZoom clears the active range');
    const tempChartAfterReset = viewer.charts.temperature;
    const updateCallsAfterReset = tempChartAfterReset.updateCalls;

    viewer.applyDateFilterFromChart(new Date(middleStartMs), new Date(middleEndMs));
    assert.ok(viewer.activeDateRange, 'applyDateFilterFromChart should set an active range');
    assert.equal(viewer.activeDateRange.startMs, middleStartMs);
    assert.equal(viewer.activeDateRange.endMs, middleEndMs);
    assert.ok(viewer.charts.temperature.updateCalls > updateCallsAfterReset,
        'the existing charts should receive update() after a zoom-range change');

    const fakeZoomAgain = makePluginChart({ min: middleStartMs, max: middleEndMs });
    presenceShading.beforeDraw(fakeZoomAgain);
    setpointMarkers.afterDatasetsDraw(fakeZoomAgain);
    const reZoomExtras = viewer.getFilteredChartExtras();
    assert.equal(fakeZoomAgain.ctx.fills.length,
        countOverlappingSpans(reZoomExtras.presenceSpans, middleStartMs, middleEndMs),
        'retained plugins should draw only the zoom window after a zoom-range change');
    assert.equal(fakeZoomAgain.ctx.strokes.length,
        countInRangeSetpoints(viewer, reZoomExtras.setpointEvents, middleStartMs, middleEndMs),
        'retained markers should draw only the zoom-window setpoint events after a zoom-range change');
    for (const fill of fakeZoomAgain.ctx.fills) {
        assert.ok(fill.x >= 0 && fill.x + fill.w <= 400,
            `re-zoom fill at x=${fill.x} w=${fill.w} escaped the chart area`);
    }

    // --- onChartInteraction(): debounced handler keeps the delivery aligned. ---
    viewer.onChartInteraction({ scales: { x: { min: middleStartMs, max: middleEndMs } } });
    await settle();

    assertExtrasRestrictedToWindow(viewer.renderedChartExtras, middleStartMs, middleEndMs);
    const interactionExtras = viewer.getFilteredChartExtras();
    const fakeInteraction = makePluginChart({ min: middleStartMs, max: middleEndMs });
    presenceShading.beforeDraw(fakeInteraction);
    setpointMarkers.afterDatasetsDraw(fakeInteraction);
    assert.equal(fakeInteraction.ctx.fills.length,
        countOverlappingSpans(interactionExtras.presenceSpans, middleStartMs, middleEndMs),
        'retained plugins should stay restricted to the interaction window');
    assert.equal(fakeInteraction.ctx.strokes.length,
        countInRangeSetpoints(viewer, interactionExtras.setpointEvents, middleStartMs, middleEndMs),
        'retained markers should stay restricted to the interaction window');
    for (const fill of fakeInteraction.ctx.fills) {
        assert.ok(fill.x >= 0 && fill.x + fill.w <= 400,
            `interaction fill at x=${fill.x} w=${fill.w} escaped the chart area`);
    }
});

/* ------------------------------------------------------------------ */
/* 7c) Unit toggle on the worker path: recreateChartsWithNewUnits()   */
/*     must route through prepareChartData() so the rebuilt bundle    */
/*     carries presenceEvents/currentTraits, and the active date      */
/*     range, event-table rows and delivered traits must survive the  */
/*     chartDataReady reset (closes unit_toggle_discards_chart_meta). */
/* ------------------------------------------------------------------ */

test('unit toggle on the worker path re-sends metadata and preserves the filtered view', async () => {
    const { ctx, viewer } = makeWorkerViewer();

    // Records spanning 2025-01-01..2025-01-03 with a heating-target change.
    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', heating_target: 20 }),
        makeRecord({ interval_start: '2025-01-02T00:00:00Z', heating_target: 18 }),
        makeRecord({ interval_start: '2025-01-03T00:00:00Z', heating_target: 18 }),
    ];
    viewer.filteredData = [...viewer.data];

    // Presence log straddling the record window: before / inside / after.
    const beforeEvent = { timestampMs: Date.parse('2024-12-31T12:00:00Z'), structureMode: 'home', changeReason: 'manual' };
    const insideEvent = { timestampMs: Date.parse('2025-01-02T06:00:00Z'), structureMode: 'away', changeReason: 'schedule' };
    const afterEvent = { timestampMs: Date.parse('2025-01-04T12:00:00Z'), structureMode: 'home', changeReason: 'manual' };
    viewer.presenceEvents = [beforeEvent, insideEvent, afterEvent];
    viewer.currentTraits = { home_occupancy: false };

    // --- Wire the real handler: the first prepareChartData() hand-off. ---
    viewer.prepareChartData();
    assert.ok(viewer.dataWorker, 'the worker stub should be installed on the viewer');
    const prepareMessages = viewer.dataWorker.messages.filter(message => message.type === 'prepareChartData');
    assert.equal(prepareMessages.length, 1, 'prepareChartData() should hand off exactly one worker message');
    const firstMessage = prepareMessages[0];
    assert.equal(firstMessage.data.presenceEvents, viewer.presenceEvents,
        'the worker message should carry the seeded presenceEvents verbatim');
    assert.deepEqual(firstMessage.data.currentTraits, viewer.currentTraits,
        'the worker message should carry the seeded currentTraits');

    // Feed the payload a real dataWorker.js would post for the first render.
    const extras = viewer.buildChartExtras(viewer.data);
    viewer.dataWorker.onmessage({
        data: {
            type: 'chartDataReady',
            data: viewer.getFilteredTimeSeriesData(),
            setpointEvents: extras.setpointEvents,
            presenceSpans: extras.presenceSpans,
            presenceEvents: viewer.presenceEvents,
            currentTraits: viewer.currentTraits,
        },
    });
    await settle();

    assert.ok(viewer.charts && Object.keys(viewer.charts).length > 0,
        'the charts should exist after the first worker render');

    // --- Narrow the window to the middle day. ---
    ctx.document.getElementById('startDate').value = '2025-01-02T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-03T00:00:00Z';
    viewer.applyDateFilter();

    assert.ok(viewer.activeDateRange, 'applyDateFilter should set an active range');
    const rangeBefore = { ...viewer.activeDateRange };
    const rowsBefore = viewer.renderedPresenceEventTable.length;
    assert.ok(rowsBefore >= 1, 'the in-window presence event should render at least one row');

    // --- Switch units: the worker path must re-send the metadata. ---
    viewer.temperatureUnit = 'F';
    viewer.recreateChartsWithNewUnits();

    const prepareMessagesAfterToggle = viewer.dataWorker.messages.filter(message => message.type === 'prepareChartData');
    assert.equal(prepareMessagesAfterToggle.length, prepareMessages.length + 1,
        'the unit toggle should post exactly one NEW prepareChartData message');
    const posted = prepareMessagesAfterToggle[prepareMessagesAfterToggle.length - 1];
    assert.equal(posted.type, 'prepareChartData',
        'the unit toggle should route through prepareChartData(), not a raw metadata-free message');
    assert.deepEqual(posted.data.presenceEvents, viewer.presenceEvents,
        'the unit-toggle message should carry the presenceEvents log');
    assert.equal(posted.data.presenceEvents.length, viewer.presenceEvents.length);
    assert.deepEqual(posted.data.currentTraits, viewer.currentTraits,
        'the unit-toggle message should carry the currentTraits');
    assert.equal(posted.data.temperatureUnit, 'F',
        'the unit-toggle message should carry the new temperature unit');

    // --- Simulate the worker reply echoing the posted metadata back. ---
    viewer.dataWorker.onmessage({
        data: {
            type: 'chartDataReady',
            data: viewer.getFilteredTimeSeriesData(),
            setpointEvents: [],
            presenceSpans: [],
            presenceEvents: posted.data.presenceEvents || [],
            currentTraits: posted.data.currentTraits || {},
        },
    });
    await settle();

    // --- The filtered view survived the unit rebuild. ---
    // Cross-realm object: compare field-wise (the VM realm's prototype
    // differs from the test realm's, so deepStrictEqual would misfire).
    assert.ok(viewer.activeDateRange, 'the active range should survive the unit toggle');
    assert.equal(viewer.activeDateRange.startMs, rangeBefore.startMs,
        'the active range start should survive the unit-toggle rebuild');
    assert.equal(viewer.activeDateRange.endMs, rangeBefore.endMs,
        'the active range end should survive the unit-toggle rebuild');
    assert.deepEqual(viewer.getFilteredChartExtras().currentTraits, viewer.currentTraits,
        'the delivered currentTraits should not be cleared by the unit toggle');
    assert.equal(viewer.renderedPresenceEventTable.length, rowsBefore,
        'the rendered event-table rows should survive the unit toggle');
    for (const row of viewer.renderedPresenceEventTable) {
        const ms = typeof row.timestampMs === 'number' ? row.timestampMs : Date.parse(row.timestamp);
        assert.ok(ms >= rangeBefore.startMs && ms <= rangeBefore.endMs,
            `rendered row at ${new Date(ms).toISOString()} lies outside the preserved range`);
    }
    assert.equal(ctx.document.getElementById('presenceEventSection').style.display, 'block',
        'the presence event section should stay visible after the unit toggle');

    // --- The non-worker branch regenerates points without throwing. ---
    viewer.dataWorker = null;
    assert.doesNotThrow(() => viewer.recreateChartsWithNewUnits(),
        'the workerless unit toggle should not throw');
    const regenerated = viewer.getFilteredTimeSeriesData();
    assert.ok(regenerated.length > 0, 'the workerless branch should regenerate points');
    for (const point of regenerated) {
        for (const field of NEW_POINT_FIELDS) {
            assert.ok(field in point, `regenerated point should carry ${field}`);
        }
    }
});

/* ------------------------------------------------------------------ */
/* 7d) Unit toggle on the workerless path: recreateChartsWithNewUnits() */
/*     must rebuild point VALUES and the painted chart datasets in the */
/*     new unit while the filtered window survives (closes             */
/*     fallback_unit_toggle_stale_points).                             */
/* ------------------------------------------------------------------ */

/** Find a dataset on a stub chart config by its label. */
function findDatasetByLabel(chart, label) {
    const datasets = (chart && chart.config && chart.config.data &&
        Array.isArray(chart.config.data.datasets)) ? chart.config.data.datasets : [];
    return datasets.find(ds => ds && ds.label === label) || null;
}

test('workerless unit toggle regenerates point values and chart datasets in the new unit', async () => {
    const { ctx, viewer } = makeViewer();

    // No Worker stub is installed, so viewer.dataWorker stays falsy and the
    // synchronous fallback path runs.
    assert.ok(!viewer.dataWorker, 'the fallback viewer must not carry a data worker');

    // Records spanning two days with distinct indoor/outdoor temperatures.
    const specs = [
        ['2025-01-01T00:00:00Z', 21, 12],
        ['2025-01-01T06:00:00Z', 22.5, 10],
        ['2025-01-01T12:00:00Z', 23, 14],
        ['2025-01-02T00:00:00Z', 19, 8],
        ['2025-01-02T06:00:00Z', 20, 9],
        ['2025-01-02T12:00:00Z', 24, 15],
    ];
    viewer.data = specs.map(([intervalStart, indoorTemp, outdoorTemp]) => makeRecord({
        interval_start: intervalStart,
        indoor_temp: indoorTemp,
        outdoor_temp: outdoorTemp,
    }));
    viewer.filteredData = [...viewer.data];

    viewer.prepareChartDataFallback();
    await settle();

    assert.equal(viewer.timeSeriesData.length, viewer.data.length,
        'the fallback path should prepare every record');

    // --- Pre-toggle Celsius baseline: points and painted datasets. ---
    const filteredBaseline = viewer.getFilteredTimeSeriesData();
    assert.equal(filteredBaseline[0].indoorTemp, 21,
        'the filtered series should carry Celsius values before the toggle');
    assert.equal(filteredBaseline[0].outdoorTemp, 12);

    const tempChart = viewer.charts.temperature;
    assert.ok(tempChart, 'the temperature chart should exist after preparation');
    const indoorDataset = findDatasetByLabel(tempChart, 'Indoor Temperature');
    const outdoorDataset = findDatasetByLabel(tempChart, 'Outdoor Temperature');
    assert.ok(indoorDataset && Array.isArray(indoorDataset.data),
        'the temperature chart should carry an Indoor Temperature dataset');
    assert.ok(outdoorDataset && Array.isArray(outdoorDataset.data),
        'the temperature chart should carry an Outdoor Temperature dataset');
    assert.equal(indoorDataset.data[0].y, 21,
        'the painted Indoor Temperature series should carry Celsius values before the toggle');
    assert.equal(outdoorDataset.data[0].y, 12,
        'the painted Outdoor Temperature series should carry Celsius values before the toggle');

    // --- Switch to Fahrenheit: workerless rebuild. ---
    viewer.temperatureUnit = 'F';
    viewer.recreateChartsWithNewUnits();

    // Point VALUES (not just field presence) are now Fahrenheit, computed
    // with the viewer's own converter so float formatting matches.
    const toF = (celsius) => viewer.celsiusToFahrenheit(celsius);
    const expectedByTime = new Map(viewer.data.map(record => [
        record.timestamp.getTime(), record,
    ]));

    assert.ok(viewer.timeSeriesData.length > 0,
        'timeSeriesData should be repopulated in the new unit, not left empty');
    assert.equal(viewer.timeSeriesData.length, viewer.data.length,
        'the workerless toggle should keep every record');
    for (const point of viewer.timeSeriesData) {
        const record = expectedByTime.get(point.x.getTime());
        assert.ok(record, `point at ${point.x.toISOString()} should match a seeded record`);
        assert.equal(point.indoorTemp, toF(record.indoor_temp),
            `indoorTemp should be Fahrenheit after the toggle (got ${point.indoorTemp}, want ${toF(record.indoor_temp)})`);
        assert.equal(point.outdoorTemp, toF(record.outdoor_temp),
            `outdoorTemp should be Fahrenheit after the toggle (got ${point.outdoorTemp}, want ${toF(record.outdoor_temp)})`);
        assert.equal(point.heatingTarget, toF(record.heating_target),
            'heatingTarget should be Fahrenheit after the toggle');
        assert.equal(point.coolingTarget, toF(record.cooling_target),
            'coolingTarget should be Fahrenheit after the toggle');
        assert.equal(point.schedHeatingTarget, toF(record.sched_heating_target),
            'schedHeatingTarget should be Fahrenheit after the toggle');
        assert.equal(point.schedCoolingTarget, toF(record.sched_cooling_target),
            'schedCoolingTarget should be Fahrenheit after the toggle');
        assert.equal(point.awayHeatingTemp, toF(record.away_heating_temp),
            'awayHeatingTemp should be Fahrenheit after the toggle');
        assert.equal(point.awayCoolingTemp, toF(record.away_cooling_temp),
            'awayCoolingTemp should be Fahrenheit after the toggle');
    }

    const filteredAfterToggle = viewer.getFilteredTimeSeriesData();
    assert.equal(filteredAfterToggle.length, viewer.data.length);
    for (const point of filteredAfterToggle) {
        const record = expectedByTime.get(point.x.getTime());
        assert.equal(point.indoorTemp, toF(record.indoor_temp),
            'getFilteredTimeSeriesData() should serve Fahrenheit values after the toggle');
        assert.equal(point.outdoorTemp, toF(record.outdoor_temp),
            'getFilteredTimeSeriesData() should serve Fahrenheit outdoor values after the toggle');
    }

    // The painted datasets reflect the new unit (charts are not stale).
    const tempChartAfterToggle = viewer.charts.temperature;
    assert.ok(tempChartAfterToggle, 'the temperature chart should exist after the toggle');
    const indoorAfterToggle = findDatasetByLabel(tempChartAfterToggle, 'Indoor Temperature');
    const outdoorAfterToggle = findDatasetByLabel(tempChartAfterToggle, 'Outdoor Temperature');
    assert.ok(indoorAfterToggle && Array.isArray(indoorAfterToggle.data),
        'the rebuilt temperature chart should carry an Indoor Temperature dataset');
    assert.ok(outdoorAfterToggle && Array.isArray(outdoorAfterToggle.data),
        'the rebuilt temperature chart should carry an Outdoor Temperature dataset');
    assert.equal(indoorAfterToggle.data[0].y, toF(21),
        'the painted Indoor Temperature series should carry Fahrenheit values after the toggle');
    assert.equal(outdoorAfterToggle.data[0].y, toF(12),
        'the painted Outdoor Temperature series should carry Fahrenheit values after the toggle');
    assert.notEqual(indoorAfterToggle.data[0].y, 21,
        'the painted series must not keep the stale Celsius value');

    // --- Toggle back to Celsius: values return to the originals. ---
    viewer.temperatureUnit = 'C';
    viewer.recreateChartsWithNewUnits();

    assert.equal(viewer.timeSeriesData.length, viewer.data.length,
        'toggling back should keep the same point count');
    for (const point of viewer.timeSeriesData) {
        const record = expectedByTime.get(point.x.getTime());
        assert.equal(point.indoorTemp, record.indoor_temp,
            'indoorTemp should return to Celsius after toggling back');
        assert.equal(point.outdoorTemp, record.outdoor_temp,
            'outdoorTemp should return to Celsius after toggling back');
        assert.equal(point.heatingTarget, record.heating_target);
        assert.equal(point.coolingTarget, record.cooling_target);
        assert.equal(point.schedHeatingTarget, record.sched_heating_target);
        assert.equal(point.schedCoolingTarget, record.sched_cooling_target);
        assert.equal(point.awayHeatingTemp, record.away_heating_temp);
        assert.equal(point.awayCoolingTemp, record.away_cooling_temp);
    }
    const tempChartBackToC = viewer.charts.temperature;
    const indoorBackToC = findDatasetByLabel(tempChartBackToC, 'Indoor Temperature');
    assert.equal(indoorBackToC.data[0].y, 21,
        'the painted Indoor Temperature series should return to Celsius values');

    // --- The narrowed filtered window survives a workerless toggle. ---
    ctx.document.getElementById('startDate').value = '2025-01-02T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-03T00:00:00Z';
    viewer.applyDateFilter();

    assert.ok(viewer.activeDateRange, 'applyDateFilter should set an active range');
    const rangeBefore = viewer.activeDateRange && {
        startMs: viewer.activeDateRange.startMs,
        endMs: viewer.activeDateRange.endMs,
    };
    const countBefore = viewer.getFilteredTimeSeriesData().length;
    assert.ok(countBefore > 0 && countBefore < viewer.data.length,
        'the narrowed window should keep a strict subset of the records');

    viewer.temperatureUnit = 'F';
    viewer.recreateChartsWithNewUnits();

    // The regenerated window matches the preserved range exactly.
    assert.ok(viewer.activeDateRange, 'the active range should survive the workerless toggle');
    assert.equal(viewer.activeDateRange.startMs, rangeBefore.startMs,
        'the preserved range start should survive the workerless toggle');
    assert.equal(viewer.activeDateRange.endMs, rangeBefore.endMs,
        'the preserved range end should survive the workerless toggle');

    const filteredAfterWindowToggle = viewer.getFilteredTimeSeriesData();
    assert.equal(filteredAfterWindowToggle.length, countBefore,
        'the regenerated point count should equal the pre-toggle filtered count');
    for (const point of filteredAfterWindowToggle) {
        const x = point.x.getTime();
        assert.ok(x >= rangeBefore.startMs && x <= rangeBefore.endMs,
            `point at ${new Date(x).toISOString()} escaped the preserved range`);
        const record = expectedByTime.get(x);
        assert.equal(point.indoorTemp, toF(record.indoor_temp),
            'points inside the preserved window should carry Fahrenheit values');
        assert.equal(point.outdoorTemp, toF(record.outdoor_temp),
            'points inside the preserved window should carry Fahrenheit outdoor values');
    }
});

/* ------------------------------------------------------------------ */
/* 7e) Workerless unit toggle inside a filtered window followed by a  */
/*     DIFFERENT equal-count date window: the toggle must cache the   */
/*     FULL series in the new unit (never the filtered subset), so    */
/*     applying another window with the same record count repaints    */
/*     that window's points instead of serving a stale empty cache    */
/*     (closes fallback_unit_toggle_caches_filtered_points).          */
/* ------------------------------------------------------------------ */

test('workerless unit toggle inside a filtered window repaints a different equal-count date window', async () => {
    const { ctx, viewer } = makeViewer();

    // No Worker stub is installed, so viewer.dataWorker stays falsy and the
    // synchronous fallback path runs.
    assert.ok(!viewer.dataWorker, 'the fallback viewer must not carry a data worker');

    // Six records spanning two days with the SAME count per day (3 + 3), so
    // day 1 and day 2 are equal-count windows.
    const specs = [
        ['2025-01-01T00:00:00Z', 21, 12],
        ['2025-01-01T06:00:00Z', 22.5, 10],
        ['2025-01-01T12:00:00Z', 23, 14],
        ['2025-01-02T00:00:00Z', 19, 8],
        ['2025-01-02T06:00:00Z', 20, 9],
        ['2025-01-02T12:00:00Z', 24, 15],
    ];
    viewer.data = specs.map(([intervalStart, indoorTemp, outdoorTemp]) => makeRecord({
        interval_start: intervalStart,
        indoor_temp: indoorTemp,
        outdoor_temp: outdoorTemp,
    }));
    viewer.filteredData = [...viewer.data];

    viewer.prepareChartDataFallback();
    await settle();

    assert.equal(viewer.timeSeriesData.length, viewer.data.length,
        'the fallback path should prepare every record');

    const toF = (celsius) => viewer.celsiusToFahrenheit(celsius);
    const expectedByTime = new Map(viewer.data.map(record => [
        record.timestamp.getTime(), record,
    ]));

    // --- Narrow to day 1 (end bound is INCLUSIVE; 23:59 keeps all three). ---
    ctx.document.getElementById('startDate').value = '2025-01-01T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-01T23:59:00Z';
    viewer.applyDateFilter();

    assert.ok(viewer.activeDateRange, 'applyDateFilter should set an active range');
    const day1Start = Date.parse('2025-01-01T00:00:00Z');
    const day1End = Date.parse('2025-01-01T23:59:00Z');
    assert.equal(viewer.activeDateRange.startMs, day1Start);
    assert.equal(viewer.activeDateRange.endMs, day1End);

    const day1Filtered = viewer.getFilteredTimeSeriesData();
    assert.equal(day1Filtered.length, 3,
        'the day-1 window should keep exactly its three records');
    assert.equal(day1Filtered[0].indoorTemp, 21,
        'the filtered series should carry Celsius values before the toggle');

    // --- Toggle units INSIDE the filtered window: workerless rebuild. ---
    viewer.temperatureUnit = 'F';
    viewer.recreateChartsWithNewUnits();

    // Invariant: the FULL series is cached in the new unit, not the 3-point
    // day-1 subset.
    assert.equal(viewer.timeSeriesData.length, viewer.data.length,
        'the workerless toggle must cache the full series in the new unit, not the filtered subset');
    for (const point of viewer.timeSeriesData) {
        const record = expectedByTime.get(point.x.getTime());
        assert.ok(record, `point at ${point.x.toISOString()} should match a seeded record`);
        assert.equal(point.indoorTemp, toF(record.indoor_temp),
            `indoorTemp should be Fahrenheit after the toggle (got ${point.indoorTemp}, want ${toF(record.indoor_temp)})`);
        assert.equal(point.outdoorTemp, toF(record.outdoor_temp),
            `outdoorTemp should be Fahrenheit after the toggle (got ${point.outdoorTemp}, want ${toF(record.outdoor_temp)})`);
    }

    // The active window is still day 1, and its points are Fahrenheit.
    assert.ok(viewer.activeDateRange, 'the active range should survive the workerless toggle');
    const day1AfterToggle = viewer.getFilteredTimeSeriesData();
    assert.equal(day1AfterToggle.length, 3,
        'the day-1 window should still serve three points after the toggle');
    for (const point of day1AfterToggle) {
        const x = point.x.getTime();
        assert.ok(x >= day1Start && x <= day1End,
            `point at ${new Date(x).toISOString()} escaped the day-1 window`);
        const record = expectedByTime.get(x);
        assert.equal(point.indoorTemp, toF(record.indoor_temp),
            'points inside the day-1 window should carry Fahrenheit values');
        assert.equal(point.outdoorTemp, toF(record.outdoor_temp),
            'points inside the day-1 window should carry Fahrenheit outdoor values');
    }

    // --- Apply the DIFFERENT equal-count window (the defect trigger). ---
    ctx.document.getElementById('startDate').value = '2025-01-02T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-02T23:59:00Z';
    viewer.applyDateFilter();

    assert.ok(viewer.activeDateRange, 'applyDateFilter should set the day-2 range');
    const day2Start = Date.parse('2025-01-02T00:00:00Z');
    const day2End = Date.parse('2025-01-02T23:59:00Z');
    assert.equal(viewer.activeDateRange.startMs, day2Start);
    assert.equal(viewer.activeDateRange.endMs, day2End);

    const day2Filtered = viewer.getFilteredTimeSeriesData();
    assert.equal(day2Filtered.length, 3,
        'the day-2 window must serve its three points, not a stale empty cache');
    const day2Records = viewer.data.filter(record =>
        record.timestamp.getTime() >= day2Start && record.timestamp.getTime() <= day2End);
    assert.equal(day2Records.length, 3, 'the seeded day-2 records should be three');
    for (const point of day2Filtered) {
        const x = point.x.getTime();
        assert.ok(x >= day2Start && x <= day2End,
            `point at ${new Date(x).toISOString()} escaped the day-2 window`);
        const record = expectedByTime.get(x);
        assert.ok(record, `point at ${new Date(x).toISOString()} should match a seeded record`);
        assert.equal(point.indoorTemp, toF(record.indoor_temp),
            'day-2 points should carry Fahrenheit indoor values');
        assert.equal(point.outdoorTemp, toF(record.outdoor_temp),
            'day-2 points should carry Fahrenheit outdoor values');
    }

    // The painted chart reflects the new window with Fahrenheit values.
    const tempChart = viewer.charts.temperature;
    assert.ok(tempChart, 'the temperature chart should exist after the new window');
    const indoorDataset = findDatasetByLabel(tempChart, 'Indoor Temperature');
    const outdoorDataset = findDatasetByLabel(tempChart, 'Outdoor Temperature');
    assert.ok(indoorDataset && Array.isArray(indoorDataset.data),
        'the temperature chart should carry an Indoor Temperature dataset');
    assert.ok(outdoorDataset && Array.isArray(outdoorDataset.data),
        'the temperature chart should carry an Outdoor Temperature dataset');
    assert.equal(indoorDataset.data.length, 3,
        'the painted Indoor Temperature series should hold the day-2 window');
    // Element-wise comparison: the painted arrays come from the VM realm, so
    // deepStrictEqual would reject them on prototype identity alone.
    const expectedIndoorYs = [toF(19), toF(20), toF(24)];
    day2Records.forEach((record, index) => {
        assert.equal(indoorDataset.data[index].y, toF(record.indoor_temp),
            `painted Indoor Temperature point ${index} should carry the day-2 Fahrenheit value`);
        assert.equal(indoorDataset.data[index].y, expectedIndoorYs[index],
            `painted Indoor Temperature point ${index} should equal the expected day-2 value`);
    });
    assert.equal(outdoorDataset.data.length, 3,
        'the painted Outdoor Temperature series should hold the day-2 window');
    day2Records.forEach((record, index) => {
        assert.equal(outdoorDataset.data[index].y, toF(record.outdoor_temp),
            `painted Outdoor Temperature point ${index} should carry the day-2 Fahrenheit value`);
    });

    // Cache invariant still holds: the full series is cached in Fahrenheit,
    // never a filtered subset.
    assert.equal(viewer.timeSeriesData.length, viewer.data.length,
        'timeSeriesData must still cover every record after applying the new window');
});

/* ------------------------------------------------------------------ */
/* 7f) Unit toggle on the worker path: the deferred setupDateFilter() */
/*     must describe the PRESERVED range (not the full dataset), so   */
/*     editing only one bound keeps the other bound instead of        */
/*     silently widening it back to the first record (closes          */
/*     unit_toggle_resets_date_inputs).                               */
/* ------------------------------------------------------------------ */

test('unit toggle keeps date inputs aligned with the restored range so one-bound edits keep the other bound', async () => {
    const { ctx, viewer } = makeWorkerViewer();

    // Records spanning 2025-01-01..2025-01-03.
    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', heating_target: 20 }),
        makeRecord({ interval_start: '2025-01-02T00:00:00Z', heating_target: 18 }),
        makeRecord({ interval_start: '2025-01-03T00:00:00Z', heating_target: 18 }),
    ];
    viewer.filteredData = [...viewer.data];

    const beforeEvent = { timestampMs: Date.parse('2024-12-31T12:00:00Z'), structureMode: 'home', changeReason: 'manual' };
    const insideEvent = { timestampMs: Date.parse('2025-01-02T06:00:00Z'), structureMode: 'away', changeReason: 'schedule' };
    const afterEvent = { timestampMs: Date.parse('2025-01-04T12:00:00Z'), structureMode: 'home', changeReason: 'manual' };
    viewer.presenceEvents = [beforeEvent, insideEvent, afterEvent];
    viewer.currentTraits = { home_occupancy: false };

    // --- First worker render. ---
    viewer.prepareChartData();
    assert.ok(viewer.dataWorker, 'the worker stub should be installed on the viewer');
    const prepareMessages = viewer.dataWorker.messages.filter(message => message.type === 'prepareChartData');
    assert.equal(prepareMessages.length, 1, 'prepareChartData() should hand off exactly one worker message');

    const extras = viewer.buildChartExtras(viewer.data);
    viewer.dataWorker.onmessage({
        data: {
            type: 'chartDataReady',
            data: viewer.getFilteredTimeSeriesData(),
            setpointEvents: extras.setpointEvents,
            presenceSpans: extras.presenceSpans,
            presenceEvents: viewer.presenceEvents,
            currentTraits: viewer.currentTraits,
        },
    });
    await settle();

    // --- Narrow the window to the middle day. ---
    ctx.document.getElementById('startDate').value = '2025-01-02T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-03T00:00:00Z';
    viewer.applyDateFilter();

    assert.ok(viewer.activeDateRange, 'applyDateFilter should set an active range');
    const rangeBefore = { startMs: viewer.activeDateRange.startMs, endMs: viewer.activeDateRange.endMs };
    assert.equal(rangeBefore.startMs, Date.parse('2025-01-02T00:00:00Z'));
    assert.equal(rangeBefore.endMs, Date.parse('2025-01-03T00:00:00Z'));

    // --- Toggle units on the worker path and feed the reply. ---
    viewer.temperatureUnit = 'F';
    viewer.recreateChartsWithNewUnits();

    const prepareMessagesAfterToggle = viewer.dataWorker.messages.filter(message => message.type === 'prepareChartData');
    assert.equal(prepareMessagesAfterToggle.length, prepareMessages.length + 1,
        'the unit toggle should post exactly one NEW prepareChartData message');
    const posted = prepareMessagesAfterToggle[prepareMessagesAfterToggle.length - 1];
    viewer.dataWorker.onmessage({
        data: {
            type: 'chartDataReady',
            data: viewer.getFilteredTimeSeriesData(),
            setpointEvents: [],
            presenceSpans: [],
            presenceEvents: posted.data.presenceEvents || [],
            currentTraits: posted.data.currentTraits || {},
        },
    });
    await settle();

    // --- The inputs now describe the PRESERVED range, not the full dataset. ---
    const startInput = ctx.document.getElementById('startDate');
    const endInput = ctx.document.getElementById('endDate');
    assert.equal(startInput.value, viewer.formatDateForInput(new Date(rangeBefore.startMs)),
        'the start input should hold the preserved range start after the unit toggle');
    assert.equal(endInput.value, viewer.formatDateForInput(new Date(rangeBefore.endMs)),
        'the end input should hold the preserved range end after the unit toggle');
    assert.notEqual(startInput.value, viewer.formatDateForInput(new Date(viewer.data[0].timestamp)),
        'the start input must not fall back to the first record');

    // min/max always describe the full dataset window.
    const firstRecordInput = viewer.formatDateForInput(new Date(viewer.data[0].timestamp));
    const lastRecordInput = viewer.formatDateForInput(viewer.data[viewer.data.length - 1].timestamp);
    assert.equal(startInput.min, firstRecordInput, 'startDate.min should describe the first record');
    assert.equal(startInput.max, lastRecordInput, 'startDate.max should describe the last record');
    assert.equal(endInput.min, firstRecordInput, 'endDate.min should describe the first record');
    assert.equal(endInput.max, lastRecordInput, 'endDate.max should describe the last record');

    // --- Edit ONLY the end bound: the preserved start must survive. ---
    const editedEndMs = Date.parse('2025-01-03T23:59:00Z');
    endInput.value = viewer.formatDateForInput(new Date(editedEndMs));
    viewer.applyDateFilter();

    assert.ok(viewer.activeDateRange, 'applyDateFilter should set an active range after the end edit');
    assert.equal(viewer.activeDateRange.startMs, rangeBefore.startMs,
        'the preserved start bound must survive a one-bound edit');
    assert.equal(viewer.activeDateRange.endMs, editedEndMs,
        'the edited end bound should be applied');
    assert.ok(viewer.activeDateRange.endMs >= rangeBefore.endMs,
        'the edited end bound should not narrow below the preserved range');

    for (const record of viewer.filteredData) {
        assert.ok(record.timestamp.getTime() >= rangeBefore.startMs,
            `record at ${record.timestamp.toISOString()} escaped the preserved start bound`);
    }
    const filteredMs = viewer.filteredData.map(record => record.timestamp.getTime());
    assert.ok(filteredMs.includes(Date.parse('2025-01-02T00:00:00Z')),
        'the 2025-01-02 record should still be present');
    assert.ok(filteredMs.includes(Date.parse('2025-01-03T00:00:00Z')),
        'the 2025-01-03 record should be present after the end edit');
    assert.ok(!filteredMs.includes(Date.parse('2025-01-01T00:00:00Z')),
        'the 2025-01-01 record must stay excluded');

    // --- The reset path still restores full-range inputs. ---
    viewer.resetDateFilter();
    assert.equal(startInput.value, firstRecordInput,
        'resetDateFilter() should restore the first record as the start input');
    assert.equal(endInput.value, lastRecordInput,
        'resetDateFilter() should restore the last record as the end input');
    assert.equal(startInput.min, firstRecordInput, 'resetDateFilter() should keep startDate.min at the first record');
    assert.equal(endInput.min, firstRecordInput, 'resetDateFilter() should keep endDate.min at the first record');
    assert.equal(startInput.max, lastRecordInput, 'resetDateFilter() should keep startDate.max at the last record');
    assert.equal(endInput.max, lastRecordInput, 'resetDateFilter() should keep endDate.max at the last record');
});

/* ------------------------------------------------------------------ */
/* 7g) A worker reply WITHOUT a pending payload (pendingRangeRestore   */
/*     === null, e.g. a late first-render delivery) must keep the      */
/*     active date range and the aligned date inputs, so a later       */
/*     one-bound edit still keeps the other bound (closes the residual */
/*     hole of unit_toggle_resets_date_inputs).                        */
/* ------------------------------------------------------------------ */

test('chartDataReady without a pending payload keeps the active range and date inputs', async () => {
    const { ctx, viewer } = makeWorkerViewer();

    // Records spanning 2025-01-01..2025-01-03.
    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', heating_target: 20 }),
        makeRecord({ interval_start: '2025-01-02T00:00:00Z', heating_target: 18 }),
        makeRecord({ interval_start: '2025-01-03T00:00:00Z', heating_target: 18 }),
    ];
    viewer.filteredData = [...viewer.data];

    const beforeEvent = { timestampMs: Date.parse('2024-12-31T12:00:00Z'), structureMode: 'home', changeReason: 'manual' };
    const insideEvent = { timestampMs: Date.parse('2025-01-02T06:00:00Z'), structureMode: 'away', changeReason: 'schedule' };
    const afterEvent = { timestampMs: Date.parse('2025-01-04T12:00:00Z'), structureMode: 'home', changeReason: 'manual' };
    viewer.presenceEvents = [beforeEvent, insideEvent, afterEvent];
    viewer.currentTraits = { home_occupancy: false };

    // --- First worker render. ---
    viewer.prepareChartData();
    assert.ok(viewer.dataWorker, 'the worker stub should be installed on the viewer');
    const prepareMessages = viewer.dataWorker.messages.filter(message => message.type === 'prepareChartData');
    assert.equal(prepareMessages.length, 1, 'prepareChartData() should hand off exactly one worker message');

    const extras = viewer.buildChartExtras(viewer.data);
    viewer.dataWorker.onmessage({
        data: {
            type: 'chartDataReady',
            data: viewer.getFilteredTimeSeriesData(),
            setpointEvents: extras.setpointEvents,
            presenceSpans: extras.presenceSpans,
            presenceEvents: viewer.presenceEvents,
            currentTraits: viewer.currentTraits,
        },
    });
    await settle();

    // --- Narrow the window to the middle day. ---
    ctx.document.getElementById('startDate').value = '2025-01-02T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-03T00:00:00Z';
    viewer.applyDateFilter();

    assert.ok(viewer.activeDateRange, 'applyDateFilter should set an active range');
    const rangeBefore = { startMs: viewer.activeDateRange.startMs, endMs: viewer.activeDateRange.endMs };
    assert.equal(rangeBefore.startMs, Date.parse('2025-01-02T00:00:00Z'));
    assert.equal(rangeBefore.endMs, Date.parse('2025-01-03T00:00:00Z'));
    const beforeCount = viewer.filteredData.length;
    assert.ok(beforeCount < viewer.data.length,
        'the narrowed window must hold strictly fewer records than the full dataset');

    // --- Second reply WITHOUT any pending payload (no unit toggle in
    // between), so the handler must fall back to the active range. ---
    assert.equal(viewer.pendingRangeRestore, null,
        'precondition: no pending range restore should exist for this reply');
    viewer.dataWorker.onmessage({
        data: {
            type: 'chartDataReady',
            data: viewer.getFilteredTimeSeriesData(),
            setpointEvents: [],
            presenceSpans: [],
            presenceEvents: viewer.presenceEvents,
            currentTraits: viewer.currentTraits,
        },
    });
    await settle();

    // --- The range survived the pending-less reply. ---
    assert.deepEqual(
        { startMs: viewer.activeDateRange.startMs, endMs: viewer.activeDateRange.endMs },
        rangeBefore,
        'the active range must survive a chartDataReady reply without a pending payload');
    assert.equal(viewer.filteredData.length, beforeCount,
        'the filtered subset must survive the pending-less worker reply');
    for (const record of viewer.filteredData) {
        assert.ok(record.timestamp.getTime() >= rangeBefore.startMs,
            `record at ${record.timestamp.toISOString()} escaped the retained start bound`);
    }
    assert.equal(viewer.derivedExtrasFiltered, true,
        'the derived-extras filtered flag must stay set across the pending-less reply');

    // --- The date inputs stayed aligned with the retained range and
    // their min/max still describe the full dataset window. ---
    const startInput = ctx.document.getElementById('startDate');
    const endInput = ctx.document.getElementById('endDate');
    assert.equal(startInput.value, viewer.formatDateForInput(new Date(rangeBefore.startMs)),
        'the start input should hold the retained range start');
    assert.equal(endInput.value, viewer.formatDateForInput(new Date(rangeBefore.endMs)),
        'the end input should hold the retained range end');
    const firstRecordInput = viewer.formatDateForInput(new Date(viewer.data[0].timestamp));
    const lastRecordInput = viewer.formatDateForInput(new Date(viewer.data[viewer.data.length - 1].timestamp));
    assert.equal(startInput.min, firstRecordInput, 'startDate.min should describe the first record');
    assert.equal(endInput.min, firstRecordInput, 'endDate.min should describe the first record');
    assert.equal(startInput.max, lastRecordInput, 'startDate.max should describe the last record');
    assert.equal(endInput.max, lastRecordInput, 'endDate.max should describe the last record');
    assert.notEqual(startInput.value, startInput.min,
        'the start input must not fall back to the first record');

    // --- Edit ONLY the end bound: the retained start must survive. ---
    const editedEndMs = Date.parse('2025-01-03T23:59:00Z');
    endInput.value = viewer.formatDateForInput(new Date(editedEndMs));
    viewer.applyDateFilter();

    assert.ok(viewer.activeDateRange, 'applyDateFilter should set an active range after the end edit');
    assert.equal(viewer.activeDateRange.startMs, rangeBefore.startMs,
        'the retained start bound must survive a one-bound edit');
    assert.equal(viewer.activeDateRange.endMs, editedEndMs,
        'the edited end bound should be applied');
    for (const record of viewer.filteredData) {
        assert.ok(record.timestamp.getTime() >= rangeBefore.startMs,
            `record at ${record.timestamp.toISOString()} escaped the retained start bound after the end edit`);
    }
    const filteredMs = viewer.filteredData.map(record => record.timestamp.getTime());
    assert.ok(filteredMs.includes(Date.parse('2025-01-03T00:00:00Z')),
        'the 2025-01-03 record should be present after the end edit');
    assert.ok(!filteredMs.includes(Date.parse('2025-01-01T00:00:00Z')),
        'the 2025-01-01 record must stay excluded after the end edit');

    // --- The reset path still restores full-range inputs. ---
    viewer.resetDateFilter();
    assert.equal(viewer.activeDateRange, null,
        'resetDateFilter() should clear the active date range');
    assert.equal(startInput.value, firstRecordInput,
        'resetDateFilter() should restore the first record as the start input');
    assert.equal(endInput.value, lastRecordInput,
        'resetDateFilter() should restore the last record as the end input');
    assert.equal(startInput.min, firstRecordInput, 'resetDateFilter() should keep startDate.min at the first record');
    assert.equal(endInput.min, firstRecordInput, 'resetDateFilter() should keep endDate.min at the first record');
    assert.equal(startInput.max, lastRecordInput, 'resetDateFilter() should keep startDate.max at the last record');
    assert.equal(endInput.max, lastRecordInput, 'resetDateFilter() should keep endDate.max at the last record');
});

/* ------------------------------------------------------------------ */
/* 7h) A replacement parseComplete must clear the stale range so the  */
/*     following chartDataReady covers the new dataset instead of     */
/*     re-clipping it to the previous window (blank-chart defect).    */
/* ------------------------------------------------------------------ */

test('a replacement parseComplete clears the stale range so the next chartDataReady covers the new dataset', async () => {
    const { ctx, viewer } = makeWorkerViewer();

    // Records spanning 2025-01-01..2025-01-03.
    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', heating_target: 20 }),
        makeRecord({ interval_start: '2025-01-02T00:00:00Z', heating_target: 18 }),
        makeRecord({ interval_start: '2025-01-03T00:00:00Z', heating_target: 18 }),
    ];
    viewer.filteredData = [...viewer.data];

    const beforeEvent = { timestampMs: Date.parse('2024-12-31T12:00:00Z'), structureMode: 'home', changeReason: 'manual' };
    const insideEvent = { timestampMs: Date.parse('2025-01-02T06:00:00Z'), structureMode: 'away', changeReason: 'schedule' };
    const afterEvent = { timestampMs: Date.parse('2025-01-04T12:00:00Z'), structureMode: 'home', changeReason: 'manual' };
    const juneEvent = { timestampMs: Date.parse('2025-06-02T06:00:00Z'), structureMode: 'away', changeReason: 'schedule' };
    viewer.presenceEvents = [beforeEvent, insideEvent, afterEvent, juneEvent];
    viewer.currentTraits = { home_occupancy: false };

    // --- First worker render over the January dataset. ---
    viewer.prepareChartData();
    assert.ok(viewer.dataWorker, 'the worker stub should be installed on the viewer');
    const prepareMessages = viewer.dataWorker.messages.filter(message => message.type === 'prepareChartData');
    assert.equal(prepareMessages.length, 1, 'prepareChartData() should hand off exactly one worker message');

    const extras = viewer.buildChartExtras(viewer.data);
    viewer.dataWorker.onmessage({
        data: {
            type: 'chartDataReady',
            data: viewer.getFilteredTimeSeriesData(),
            setpointEvents: extras.setpointEvents,
            presenceSpans: extras.presenceSpans,
            presenceEvents: viewer.presenceEvents,
            currentTraits: viewer.currentTraits,
        },
    });
    await settle();

    // --- Narrow the window to the middle January day. ---
    ctx.document.getElementById('startDate').value = '2025-01-02T00:00:00Z';
    ctx.document.getElementById('endDate').value = '2025-01-03T00:00:00Z';
    viewer.applyDateFilter();

    assert.ok(viewer.activeDateRange, 'applyDateFilter should set an active range');
    const staleRange = { startMs: viewer.activeDateRange.startMs, endMs: viewer.activeDateRange.endMs };
    assert.equal(staleRange.startMs, Date.parse('2025-01-02T00:00:00Z'));
    assert.equal(staleRange.endMs, Date.parse('2025-01-03T00:00:00Z'));
    assert.ok(viewer.filteredData.length < viewer.data.length,
        'the narrowed window must hold strictly fewer records than the full dataset');

    // --- Replacement dataset uploaded through the real handler. A fresh
    // upload resets the presence log to the staged Takeout metadata, so stage
    // a straddling log (pre-window / in-new-window / post-window) to model
    // the metadata the worker would echo back with chartDataReady. ---
    viewer.pendingPresenceEvents = [beforeEvent, juneEvent, afterEvent];
    const newRecords = [
        makeRecord({ interval_start: '2025-06-01T00:00:00Z', heating_target: 19 }),
        makeRecord({ interval_start: '2025-06-02T00:00:00Z', heating_target: 19 }),
        makeRecord({ interval_start: '2025-06-03T00:00:00Z', heating_target: 19 }),
    ];
    viewer.handleWorkerMessage({ type: 'parseComplete', data: newRecords, stats: {} });

    assert.equal(viewer.activeDateRange, null,
        'parseComplete must clear the stale active range from the previous dataset');
    assert.equal(viewer.pendingRangeRestore, null,
        'parseComplete must clear any pending range restore');
    assert.equal(viewer.data.length, 3, 'the replacement dataset should hold exactly the new records');
    assert.equal(viewer.filteredData.length, 3,
        'parseComplete must not keep a stale-window subset of the new dataset');
    // The adopted log comes from the sandbox realm, so compare via joined
    // timestamp lists rather than deepEqual (cross-realm array prototypes).
    const adoptedMs = viewer.presenceEvents
        .map(ev => ev.timestampMs)
        .sort((a, b) => a - b)
        .join(',');
    const stagedMs = [beforeEvent.timestampMs, juneEvent.timestampMs, afterEvent.timestampMs]
        .sort((a, b) => a - b)
        .join(',');
    assert.equal(adoptedMs, stagedMs,
        'parseComplete adopts the staged presence log for the new dataset');

    // --- Follow-up worker reply for the new dataset. ---
    const newExtras = viewer.buildChartExtras(viewer.data);
    viewer.dataWorker.onmessage({
        data: {
            type: 'chartDataReady',
            data: viewer.getFilteredTimeSeriesData(),
            setpointEvents: newExtras.setpointEvents,
            presenceSpans: newExtras.presenceSpans,
            presenceEvents: viewer.presenceEvents,
            currentTraits: viewer.currentTraits,
        },
    });
    await settle();

    // --- The new dataset is fully visible, not clipped to the stale range. ---
    assert.equal(viewer.activeDateRange, null,
        'the fresh chartDataReady must not restore the stale January range');
    assert.equal(viewer.filteredData.length, 3,
        'all three replacement records stay in the filtered view');
    const points = viewer.getFilteredTimeSeriesData();
    assert.equal(points.length, 3,
        'the chart data must cover every replacement record (a stale range would yield 0)');
    const newFirstMs = Date.parse('2025-06-01T00:00:00Z');
    const newLastMs = Date.parse('2025-06-03T00:00:00Z');
    for (const point of points) {
        assert.ok(point.x >= newFirstMs && point.x <= newLastMs,
            `point at ${new Date(point.x).toISOString()} escaped the new dataset window`);
    }

    // --- Date inputs describe the new dataset's full record window. ---
    const startInput = ctx.document.getElementById('startDate');
    const endInput = ctx.document.getElementById('endDate');
    const firstRecordInput = viewer.formatDateForInput(new Date(viewer.data[0].timestamp));
    const lastRecordInput = viewer.formatDateForInput(new Date(viewer.data[viewer.data.length - 1].timestamp));
    assert.equal(startInput.value, firstRecordInput,
        'the start input should describe the first record of the new dataset');
    assert.equal(endInput.value, lastRecordInput,
        'the end input should describe the last record of the new dataset');
    assert.equal(startInput.min, firstRecordInput, 'startDate.min should describe the new first record');
    assert.equal(endInput.min, firstRecordInput, 'endDate.min should describe the new first record');
    assert.equal(startInput.max, lastRecordInput, 'startDate.max should describe the new last record');
    assert.equal(endInput.max, lastRecordInput, 'endDate.max should describe the new last record');
    assert.notEqual(startInput.value, viewer.formatDateForInput(new Date(staleRange.startMs)),
        'the inputs must not keep the stale range start');

    // --- The derived extras view follows the new records. ---
    assert.equal(viewer.chartExtras.presenceEvents.length, 3,
        'chartExtras keeps the exact full presence log across the replacement');
    const fullMs = viewer.chartExtras.presenceEvents.map(ev => ev.timestampMs);
    assert.ok(fullMs.includes(beforeEvent.timestampMs), 'the bundle keeps the pre-window event');
    assert.ok(!fullMs.includes(insideEvent.timestampMs),
        'the old January event is not part of the replacement dataset log');
    assert.ok(fullMs.includes(afterEvent.timestampMs), 'the bundle keeps the post-window event');
    assert.ok(fullMs.includes(juneEvent.timestampMs), 'the bundle keeps the new-window event');

    const filtered = viewer.getFilteredChartExtras();
    const filteredMs = filtered.presenceEvents.map(ev => ev.timestampMs);
    assert.ok(filteredMs.includes(juneEvent.timestampMs),
        'the derived view keeps the in-new-window presence event');
    assert.ok(!filteredMs.includes(beforeEvent.timestampMs),
        'the derived view excludes the pre-window presence event');
    assert.ok(!filteredMs.includes(insideEvent.timestampMs),
        'the derived view excludes the out-of-new-window January event');
    assert.ok(!filteredMs.includes(afterEvent.timestampMs),
        'the derived view excludes the post-window presence event');
    assert.notEqual(filtered.presenceEvents, viewer.chartExtras.presenceEvents,
        'the filtered view does not alias the full bundle');

    // --- The merge branch of parseComplete clears the range too. ---
    viewer.applyDateFilter(); // re-establish a stale range over the new dataset
    assert.ok(viewer.activeDateRange, 'precondition: a stale range exists before the merge parse');
    viewer.mergeOnNextParse = true;
    viewer.pendingRangeRestore = { startMs: staleRange.startMs, endMs: staleRange.endMs };
    viewer.handleWorkerMessage({ type: 'parseComplete', data: [newRecords[1]], stats: {} });

    assert.equal(viewer.activeDateRange, null,
        'the merge branch of parseComplete must also clear the active range');
    assert.equal(viewer.pendingRangeRestore, null,
        'the merge branch of parseComplete must also clear the pending range restore');
    assert.equal(viewer.data.length, 3,
        'merging the duplicate interval keeps one record per window slot');
    assert.equal(viewer.filteredData.length, 3,
        'the merge branch must not keep a stale-window subset');
});

/* ------------------------------------------------------------------ */
/* 8) Round 1-3 chart-payload helpers and bundle keys                 */
/* ------------------------------------------------------------------ */

/** Round-trip a sandbox-realm value into plain host-realm data for deepEqual. */
function toPlainData(value) {
    return JSON.parse(JSON.stringify(value));
}

/** Build a traitSnapshots bucket with a single latest entry. */
function makeTraitSnapshotBucket(traitKey, logTimeMs, payload) {
    return {
        traitKey,
        available: true,
        stale: false,
        logTime: logTimeMs,
        latest: {
            traitKey,
            sourcePath: traitKey + '.json',
            payload,
            logTime: logTimeMs,
            available: true,
            stale: false,
        },
    };
}

test('utils.buildExactPresenceSpans clips exact spans to the range, drops out-of-range spans and reports exact coverage', () => {
    const { viewer } = makeViewer();
    const utils = viewer.getPresenceUtils();
    assert.ok(utils && typeof utils.buildExactPresenceSpans === 'function',
        'presenceUtils should expose buildExactPresenceSpans');

    const RANGE_START = Date.parse('2025-03-01T00:00:00Z');
    const RANGE_END = Date.parse('2025-03-02T00:00:00Z');
    const events = [
        { timestampMs: Date.parse('2025-02-27T00:00:00Z'), structureMode: 'home' },
        { timestampMs: Date.parse('2025-02-28T20:00:00Z'), structureMode: 'away' },
        { timestampMs: Date.parse('2025-03-01T04:00:00Z'), structureMode: 'home' },
        { timestampMs: Date.parse('2025-03-01T10:00:00Z'), structureMode: 'away' },
        { timestampMs: Date.parse('2025-03-01T20:00:00Z'), structureMode: 'home' },
        { timestampMs: Date.parse('2025-03-02T06:00:00Z'), structureMode: 'away' },
        { timestampMs: Date.parse('2025-03-02T12:00:00Z'), structureMode: 'home' },
    ];

    const result = utils.buildExactPresenceSpans(events, { rangeStart: RANGE_START, rangeEnd: RANGE_END });
    assert.ok(result && Array.isArray(result.spans), 'result should carry a spans array');
    // coverage bounds are the first/last exact transition timestamps (unclipped).
    assert.equal(result.coverageStartMs, events[0].timestampMs);
    assert.equal(result.coverageEndMs, events[events.length - 1].timestampMs);

    // Four spans survive: the first and last ranges are clipped, the two
    // fully out-of-range spans are dropped.
    assert.equal(result.spans.length, 4, 'only in-range (or clipped) spans should be emitted');
    result.spans.forEach((span, index) => {
        assert.equal(span.provenance, 'exact');
        assert.ok(['HOME', 'AWAY'].includes(span.state));
        assert.ok(span.endMs > span.startMs, 'spans must be non-empty');
        assert.ok(span.startMs >= RANGE_START, 'span start should be clamped to rangeStart');
        assert.ok(span.endMs <= RANGE_END, 'span end should be clamped to rangeEnd');
        if (index > 0) {
            assert.ok(result.spans[index - 1].startMs <= span.startMs, 'spans should be sorted ascending');
            assert.ok(result.spans[index - 1].endMs <= span.startMs, 'spans should not overlap');
        }
    });
    assert.equal(result.spans[0].startMs, RANGE_START, 'a span starting before the range is clipped to rangeStart');
    assert.equal(result.spans[0].state, 'AWAY');
    assert.equal(result.spans[result.spans.length - 1].endMs, RANGE_END,
        'a span ending after the range is clipped to rangeEnd');
    assert.equal(result.spans[result.spans.length - 1].state, 'HOME');

    // Malformed / null inputs yield an empty span list without throwing and
    // null coverage bounds.
    for (const bad of [null, undefined, 'not-an-array', [null, 7, { structureMode: 'home' }]]) {
        const empty = utils.buildExactPresenceSpans(bad, { rangeStart: RANGE_START, rangeEnd: RANGE_END });
        assert.equal(empty.spans.length, 0);
        assert.deepEqual(Array.from(empty.spans), []);
        assert.equal(empty.coverageStartMs, null);
        assert.equal(empty.coverageEndMs, null);
    }
});

test('utils.describePresenceCoverage returns ordered clamped regions and marks partial exact coverage as mixed', () => {
    const { viewer } = makeViewer();
    const utils = viewer.getPresenceUtils();
    assert.ok(utils && typeof utils.describePresenceCoverage === 'function',
        'presenceUtils should expose describePresenceCoverage');

    const rangeStart = Date.parse('2025-03-01T00:00:00Z');
    const rangeEnd = Date.parse('2025-03-01T18:00:00Z');
    const exactSpans = [
        { startMs: Date.parse('2025-03-01T06:00:00Z'), endMs: Date.parse('2025-03-01T12:00:00Z') },
        { startMs: Date.parse('2025-03-01T16:00:00Z'), endMs: rangeEnd + 2 * 60 * 60 * 1000 },
    ];
    const derivedSpans = [
        { startMs: rangeStart - 2 * 60 * 60 * 1000, endMs: rangeEnd + 2 * 60 * 60 * 1000 },
    ];

    const coverage = utils.describePresenceCoverage(exactSpans, derivedSpans, {
        rangeStart,
        rangeEnd,
    });
    assert.equal(coverage.mixed, true, 'partial exact coverage should be reported as mixed');
    assert.deepEqual(Array.from(coverage.regions, region => region.provenance),
        ['inferred', 'exact', 'inferred', 'exact'],
        'regions should alternate inferred/exact in range order');
    coverage.regions.forEach((region, index) => {
        assert.ok(region.endMs > region.startMs, 'each region should be non-empty');
        assert.ok(region.startMs >= rangeStart, 'regions should be clamped to rangeStart');
        assert.ok(region.endMs <= rangeEnd, 'regions should be clamped to rangeEnd');
        if (index > 0) {
            assert.ok(coverage.regions[index - 1].endMs <= region.startMs,
                'regions should be ordered and non-overlapping');
        }
    });
    assert.equal(coverage.regions[0].startMs, rangeStart);
    assert.equal(coverage.regions[0].endMs, Date.parse('2025-03-01T06:00:00Z'));
    assert.equal(coverage.regions[3].startMs, Date.parse('2025-03-01T16:00:00Z'));
    assert.equal(coverage.regions[3].endMs, rangeEnd, 'an exact span past rangeEnd is clamped');
    assert.match(coverage.note, /exact/i, 'mixed note should mention exact coverage');
    assert.match(coverage.note, /inferred|runtime-derived/i,
        'mixed note should mention inferred (runtime-derived) coverage');

    // Exact-only coverage covering the whole range is not mixed.
    const exactOnly = utils.describePresenceCoverage(
        [{ startMs: rangeStart, endMs: rangeEnd }], [], { rangeStart, rangeEnd });
    assert.equal(exactOnly.mixed, false);
    assert.deepEqual(toPlainData(exactOnly.regions), [{ startMs: rangeStart, endMs: rangeEnd, provenance: 'exact' }]);
    assert.match(exactOnly.note, /exact/i);
});

test('filterDerivedExtras() exposes the full bundle keys on bounded and open paths without mutating events', async () => {
    const { viewer } = await makeRangeViewer();
    const fullSetpoints = viewer.chartExtras.setpointEvents;
    const fullPresence = viewer.chartExtras.presenceEvents;
    const fullSetpointsSnapshot = JSON.parse(JSON.stringify(fullSetpoints));
    const fullPresenceSnapshot = JSON.parse(JSON.stringify(fullPresence));
    const requiredKeys = [
        'exactPresenceSpans',
        'presenceCoverage',
        'traitContext',
        'setpointEventAnnotations',
        'presenceEventAnnotations',
    ];

    const bounded = viewer.filterDerivedExtras(MS_0102, MS_0103);
    const open = viewer.filterDerivedExtras(undefined, undefined);

    for (const [label, bundle] of [['bounded', bounded], ['open', open]]) {
        for (const key of requiredKeys) {
            assert.ok(Object.prototype.hasOwnProperty.call(bundle, key),
                `${label} bundle should carry ${key}`);
        }
        assert.ok(Array.isArray(bundle.exactPresenceSpans), `${label} exactPresenceSpans should be an array`);
        assert.ok(bundle.presenceCoverage && Array.isArray(bundle.presenceCoverage.regions),
            `${label} presenceCoverage should carry regions`);
        assert.ok(bundle.traitContext && typeof bundle.traitContext === 'object',
            `${label} traitContext should be an object`);
        assert.ok(Array.isArray(bundle.setpointEventAnnotations));
        assert.ok(Array.isArray(bundle.presenceEventAnnotations));
        assert.equal(bundle.setpointEventAnnotations.length, bundle.setpointEvents.length,
            `${label} setpoint annotations should be index-aligned with setpoint events`);
        assert.equal(bundle.presenceEventAnnotations.length, bundle.presenceEvents.length,
            `${label} presence annotations should be index-aligned with presence events`);
        for (const annotation of bundle.setpointEventAnnotations.concat(bundle.presenceEventAnnotations)) {
            assert.ok(annotation && typeof annotation === 'object',
                `${label} annotations should be plain objects`);
        }
    }

    assert.ok(bounded.setpointEvents.length > 0, 'precondition: bounded setpoint events exist');
    assert.ok(bounded.presenceEvents.length > 0, 'precondition: bounded presence events exist');

    // Open path delivers copies of the full-bundle events, byte-identical.
    assert.deepEqual(toPlainData(open.setpointEvents), fullSetpointsSnapshot,
        'open setpoint events should deep-equal the full bundle events');
    assert.deepEqual(toPlainData(open.presenceEvents), fullPresenceSnapshot,
        'open presence events should deep-equal the full bundle events');

    // Bounded path delivers the original full-bundle event objects, unchanged.
    for (const event of bounded.setpointEvents) {
        const index = fullSetpoints.indexOf(event);
        assert.ok(index >= 0, 'bounded setpoint events should come from the full bundle');
        assert.deepEqual(toPlainData(event), fullSetpointsSnapshot[index],
            'bounded setpoint event should be byte-identical to the full-bundle event');
    }
    for (const event of bounded.presenceEvents) {
        const index = fullPresence.indexOf(event);
        assert.ok(index >= 0, 'bounded presence events should come from the full bundle');
        assert.deepEqual(toPlainData(event), fullPresenceSnapshot[index],
            'bounded presence event should be byte-identical to the full-bundle event');
    }
    // No annotation fields leaked back onto the stored event objects.
    assert.deepEqual(toPlainData(fullSetpoints), fullSetpointsSnapshot,
        'filterDerivedExtras must not mutate the full-bundle setpoint events');
    assert.deepEqual(toPlainData(fullPresence), fullPresenceSnapshot,
        'filterDerivedExtras must not mutate the full-bundle presence events');
});

test('actor matching is tolerance-based and annotations do not spread a trait snapshot across history', () => {
    const { viewer } = makeViewer();
    const utils = viewer.getPresenceUtils();
    const T_EVENT = Date.parse('2025-04-01T12:00:00Z');
    const T_FAR = Date.parse('2025-03-20T00:00:00Z');
    const DAY_MS = 24 * 60 * 60 * 1000;

    viewer.traitSnapshots = {
        targetTemperatureSettings: makeTraitSnapshotBucket('targetTemperatureSettings', T_EVENT, {
            currentActorInfo: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        }),
        ecoModeSettings: makeTraitSnapshotBucket('ecoModeSettings', T_FAR, {
            currentActorInfo: 'HVAC_ACTOR_METHOD_LOCAL',
        }),
    };

    const descriptors = viewer.collectTraitContextDescriptors();
    assert.ok(descriptors.length >= 2, 'precondition: latest-snapshot descriptor table is populated');
    const matchingDescriptors = descriptors.filter(d => d.timestampMs === T_EVENT);
    assert.equal(matchingDescriptors.length, 1, 'exactly one descriptor timestamp equals the event timestamp');
    assert.equal(matchingDescriptors[0].traitKey, 'targetTemperatureSettings');

    // Equal timestamp matches even with zero tolerance.
    const exactViewerMatch = viewer.matchTraitActorForTimestamp(T_EVENT, 0);
    assert.ok(exactViewerMatch, 'an equal timestamp should match at zero tolerance');
    assert.equal(exactViewerMatch.traitKey, 'targetTemperatureSettings');
    assert.equal(exactViewerMatch.actor, 'HVAC_ACTOR_METHOD_MOBILE_APP');
    // Near timestamp within tolerance matches; tightening turns it into null.
    const nearViewerMatch = viewer.matchTraitActorForTimestamp(T_EVENT + 30000, 60000);
    assert.ok(nearViewerMatch, 'a near timestamp within tolerance should match');
    assert.equal(nearViewerMatch.traitKey, 'targetTemperatureSettings');
    assert.equal(viewer.matchTraitActorForTimestamp(T_EVENT + 30000, 1000), null,
        'tightening the tolerance should reject the near timestamp');
    assert.equal(viewer.matchTraitActorForTimestamp(T_EVENT + 1000, 0), null,
        'zero tolerance requires exact equality');
    assert.ok(viewer.matchTraitActorForTimestamp(T_EVENT + 30000),
        'the default tolerance (60000 ms) should accept the near timestamp');
    assert.equal(viewer.matchTraitActorForTimestamp(T_EVENT + 120000, 60000), null,
        'an event outside tolerance should return null');
    assert.equal(viewer.matchTraitActorForTimestamp(NaN, 60000), null);
    assert.equal(viewer.matchTraitActorForTimestamp(Infinity, 60000), null);

    // The pure matcher behaves identically on the same descriptor table.
    const exactUtilsMatch = utils.matchTraitEventAtTimestamp(descriptors, T_EVENT, 0);
    assert.ok(exactUtilsMatch);
    assert.equal(exactUtilsMatch.traitKey, 'targetTemperatureSettings');
    assert.equal(utils.matchTraitEventAtTimestamp(descriptors, T_EVENT + 30000, 60000).traitKey,
        'targetTemperatureSettings');
    assert.equal(utils.matchTraitEventAtTimestamp(descriptors, T_EVENT + 30000, 1000), null);
    assert.equal(utils.matchTraitEventAtTimestamp(descriptors, T_EVENT + 30000, { toleranceMs: 1000 }), null);
    assert.equal(utils.matchTraitEventAtTimestamp(descriptors, T_EVENT + 120000, 60000), null);
    assert.equal(utils.matchTraitEventAtTimestamp(descriptors, NaN, 60000), null);
    assert.equal(utils.matchTraitEventAtTimestamp(descriptors, Infinity, 60000), null);

    // Several historical events: only the event whose timestamp matches the
    // latest snapshot carries actor fields; the rest stay null.
    const setpointEvents = [
        { timestampMs: T_EVENT - 5 * DAY_MS, timestamp: new Date(T_EVENT - 5 * DAY_MS).toISOString(), source: 'manual', from: 20, to: 21, delta: 1 },
        { timestampMs: T_EVENT, timestamp: new Date(T_EVENT).toISOString(), source: 'manual', from: 21, to: 22, delta: 1 },
        { timestampMs: T_EVENT + 5 * DAY_MS, timestamp: new Date(T_EVENT + 5 * DAY_MS).toISOString(), source: 'manual', from: 22, to: 23, delta: 1 },
    ];
    const presenceEvents = [
        { timestampMs: T_EVENT - 5 * DAY_MS, structureMode: 'home' },
        { timestampMs: T_EVENT, structureMode: 'away' },
        { timestampMs: T_EVENT + 5 * DAY_MS, structureMode: 'home' },
    ];
    viewer.chartExtras = {
        setpointEvents,
        presenceSpans: [],
        presenceEvents,
        currentTraits: {},
    };

    const bundle = viewer.filterDerivedExtras(undefined, undefined);
    assert.equal(bundle.setpointEventAnnotations.length, 3);
    assert.equal(bundle.presenceEventAnnotations.length, 3);
    for (const [kind, annotations] of [
        ['setpoint', bundle.setpointEventAnnotations],
        ['presence', bundle.presenceEventAnnotations],
    ]) {
        annotations.forEach((annotation, index) => {
            if (index === 1) {
                assert.equal(annotation.actor, 'HVAC_ACTOR_METHOD_MOBILE_APP',
                    `${kind} annotation at the matching timestamp should carry the actor`);
                assert.equal(annotation.actorLabel, 'Mobile app',
                    `${kind} annotation at the matching timestamp should carry the actor label`);
                assert.equal(annotation.matchedTraitKey, 'targetTemperatureSettings',
                    `${kind} annotation at the matching timestamp should carry the matched trait key`);
            } else {
                assert.equal(annotation.actor, null,
                    `${kind} historical annotation ${index} must not inherit the snapshot actor`);
                assert.equal(annotation.actorLabel, null,
                    `${kind} historical annotation ${index} must not inherit the snapshot actor label`);
                assert.equal(annotation.matchedTraitKey, null,
                    `${kind} historical annotation ${index} must not inherit the matched trait key`);
            }
        });
    }
});

test('utils.buildTraitChartOverlays gates the target marker by range and emits at most one remote sensor point', () => {
    const { viewer } = makeViewer();
    const utils = viewer.getPresenceUtils();
    assert.ok(utils && typeof utils.buildTraitChartOverlays === 'function',
        'presenceUtils should expose buildTraitChartOverlays');

    const rangeStart = Date.parse('2025-05-01T00:00:00Z');
    const rangeEnd = Date.parse('2025-05-02T00:00:00Z');
    const inRangeMs = Date.parse('2025-05-01T10:00:00Z');
    const outOfRangeMs = Date.parse('2025-05-03T10:00:00Z');
    const remoteMs = Date.parse('2025-05-01T15:00:00Z');

    const inRangeContext = {
        targetTemperature: {
            available: true,
            stale: false,
            inRange: true,
            timeOfAction: inRangeMs,
            timestampMs: inRangeMs,
            targets: { heat: 20, cool: 24 },
            method: 'HVAC_ACTOR_METHOD_MOBILE_APP',
            actor: 'HVAC_ACTOR_METHOD_MOBILE_APP',
            actorLabel: 'Mobile app',
        },
        remoteSensor: {
            available: true,
            stale: false,
            inRange: true,
            timestampMs: remoteMs,
            temperature: 22.5,
            status: 'ok',
        },
    };

    const overlays = utils.buildTraitChartOverlays(inRangeContext, {
        chart: 'temperature',
        rangeStart,
        rangeEnd,
    });
    assert.ok(overlays.targetSnapshotMarker, 'in-range target snapshot marker should be emitted');
    assert.equal(overlays.targetSnapshotMarker.timestampMs, inRangeMs);
    assert.equal(overlays.targetSnapshotMarker.source, 'latest snapshot');
    assert.equal(overlays.targetSnapshotMarker.provenance, 'trait snapshot (latest)');
    assert.ok(overlays.remoteSensorPoints.length <= 1, 'at most one remote-sensor point should be emitted');
    assert.equal(overlays.remoteSensorPoints.length, 1);
    assert.equal(overlays.remoteSensorPoints[0].timestampMs, remoteMs,
        'the remote-sensor point should sit at its own timestamp');
    assert.equal(overlays.remoteSensorPoints[0].value, 22.5);
    assert.equal(overlays.remoteSensorPoints[0].source, 'latest snapshot');

    const emitted = [
        overlays.targetSnapshotMarker,
        overlays.comfortBand,
        overlays.weeklyScheduleLayer,
        overlays.holdContext,
        overlays.ecoOverlay,
        overlays.preconditioningAnnotation,
        overlays.ecoCurrentContext,
        ...overlays.remoteSensorPoints,
        ...overlays.ecoThresholdLines,
    ].filter(Boolean);
    assert.ok(emitted.length >= 2, 'precondition: overlays were emitted');
    for (const item of emitted) {
        const label = typeof item.label === 'string' ? item.label : '';
        const source = typeof item.source === 'string' ? item.source : '';
        const provenance = typeof item.provenance === 'string' ? item.provenance : '';
        assert.ok(
            source === 'latest snapshot' || provenance === 'trait snapshot (latest)' || /latest/i.test(label),
            `overlay should carry a latest-snapshot label or provenance: ${JSON.stringify(item)}`
        );
    }

    // Out-of-range target timestamp: marker omitted, no remote point emitted.
    const outOfRangeContext = {
        targetTemperature: {
            available: true,
            stale: false,
            inRange: true,
            timeOfAction: outOfRangeMs,
            timestampMs: outOfRangeMs,
            targets: { heat: 20, cool: 24 },
            method: 'HVAC_ACTOR_METHOD_LOCAL',
            actor: 'HVAC_ACTOR_METHOD_LOCAL',
            actorLabel: 'Local',
        },
        remoteSensor: {
            available: true,
            stale: false,
            inRange: true,
            timestampMs: outOfRangeMs,
            temperature: 19,
            status: 'ok',
        },
    };
    const outOverlays = utils.buildTraitChartOverlays(outOfRangeContext, {
        chart: 'temperature',
        rangeStart,
        rangeEnd,
    });
    assert.equal(outOverlays.targetSnapshotMarker, null,
        'an out-of-range target snapshot must not emit a marker');
    assert.equal(outOverlays.remoteSensorPoints.length, 0,
        'an out-of-range remote sensor must not emit a point');

    // inRange flag false: marker omitted even when the timestamp is in range.
    const flagOffOverlays = utils.buildTraitChartOverlays({
        targetTemperature: {
            available: true,
            stale: false,
            inRange: false,
            timeOfAction: inRangeMs,
            timestampMs: inRangeMs,
        },
    }, { chart: 'temperature', rangeStart, rangeEnd });
    assert.equal(flagOffOverlays.targetSnapshotMarker, null);
});

/* ------------------------------------------------------------------ */
/* 9) Review-fix regressions: weekly-schedule latest-snapshot layer,  */
/*    Eco threshold toggle wiring, trait temperature unit conversion  */
/* ------------------------------------------------------------------ */

test('createTargetChart() appends the hidden optional latest-snapshot weekly schedule layer alongside historical scheduled targets', async () => {
    const { viewer } = makeViewer();

    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', sched_cooling_target: 26, sched_heating_target: 18 }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', sched_cooling_target: 25, sched_heating_target: 19 }),
        makeRecord({ interval_start: '2025-01-01T12:00:00Z', sched_cooling_target: 24, sched_heating_target: 20 }),
    ];
    viewer.prepareChartDataFallback();
    await settle();

    viewer.showSchedCoolingTarget = true;
    viewer.showSchedHeatingTarget = true;

    const TS1 = '2025-01-01T02:00:00Z';
    const TS2 = '2025-01-01T08:00:00Z';
    const schedule = [
        { timestamp: TS1, cool: 23, heat: 17 },
        { timestamp: TS2, cool: 22, heat: 16 },
    ];
    viewer.getFilteredChartExtras = () => ({
        presenceSpans: [],
        presenceEvents: [],
        setpointEvents: [],
        exactPresenceSpans: [],
        traitContext: {
            weeklySchedule: {
                available: true,
                stale: false,
                timestampMs: Date.parse('2025-01-01T03:00:00Z'),
                schedule,
            },
        },
    });

    viewer.createTargetChart(viewer.timeSeriesData);
    const chart = viewer.charts.target;
    assert.ok(chart, 'the target chart should exist after createTargetChart()');

    // Historical scheduled baseline datasets remain unchanged.
    const schedCooling = findDatasetByLabel(chart, 'Scheduled Cooling Target');
    const schedHeating = findDatasetByLabel(chart, 'Scheduled Heating Target');
    assert.ok(schedCooling && Array.isArray(schedCooling.data),
        'the historical Scheduled Cooling Target dataset should still be present');
    assert.ok(schedHeating && Array.isArray(schedHeating.data),
        'the historical Scheduled Heating Target dataset should still be present');
    assert.deepEqual(Array.from(schedCooling.data, (p) => p.y), [26, 25, 24],
        'hist sched cooling values should be untouched by the latest-snapshot layer');
    assert.deepEqual(Array.from(schedHeating.data, (p) => p.y), [18, 19, 20],
        'hist sched heating values should be untouched by the latest-snapshot layer');

    // Optional latest-snapshot layer: hidden + optional, points at schedule timestamps.
    const snapshotDataset = findDatasetByLabel(chart, 'Scheduled Targets (latest snapshot)');
    assert.ok(snapshotDataset, 'the latest-snapshot weekly schedule dataset should be appended');
    assert.equal(snapshotDataset.hidden, true, 'the latest-snapshot layer must be hidden (opt-in)');
    assert.equal(snapshotDataset.optional, true, 'the latest-snapshot layer must be marked optional');
    assert.ok(Array.isArray(snapshotDataset.data), 'the latest-snapshot layer should carry points');

    const expectedTimes = new Set([Date.parse(TS1), Date.parse(TS2)]);
    for (const point of snapshotDataset.data) {
        assert.ok(expectedTimes.has(point.x),
            `snapshot point x ${new Date(point.x).toISOString()} should match an in-range schedule timestamp`);
    }
    const coolPoints = snapshotDataset.data.filter((p) => p.scheduleKind === 'cool');
    const heatPoints = snapshotDataset.data.filter((p) => p.scheduleKind === 'heat');
    assert.deepEqual(toPlainData(Array.from(coolPoints, (p) => ({ x: p.x, y: p.y }))), [
        { x: Date.parse(TS1), y: 23 },
        { x: Date.parse(TS2), y: 22 },
    ], 'cool snapshot points should match the schedule entries');
    assert.deepEqual(toPlainData(Array.from(heatPoints, (p) => ({ x: p.x, y: p.y }))), [
        { x: Date.parse(TS1), y: 17 },
        { x: Date.parse(TS2), y: 16 },
    ], 'heat snapshot points should match the schedule entries');

    // No weeklySchedule in the trait context: the extra dataset is absent.
    viewer.getFilteredChartExtras = () => ({
        presenceSpans: [],
        presenceEvents: [],
        setpointEvents: [],
        exactPresenceSpans: [],
        traitContext: {},
    });
    viewer.createTargetChart(viewer.timeSeriesData);
    assert.equal(findDatasetByLabel(viewer.charts.target, 'Scheduled Targets (latest snapshot)'), null,
        'the latest-snapshot layer must be absent when no weeklySchedule snapshot exists');
    assert.ok(findDatasetByLabel(viewer.charts.target, 'Scheduled Cooling Target'),
        'the historical scheduled target dataset should remain when no snapshot exists');
});

test('enableEcoThresholds change listener flips showEcoThresholdLines, persists the setting and triggers a redraw', () => {
    const { ctx, viewer } = makeViewer();

    assert.equal(viewer.showEcoThresholdLines, true,
        'showEcoThresholdLines should default to true');

    const toggle = ctx.document.getElementById('enableEcoThresholds');
    const listeners = toggle._handlers.get('change');
    assert.ok(Array.isArray(listeners) && listeners.length > 0,
        'a change listener should be registered on #enableEcoThresholds');

    viewer.data = [makeRecord({ interval_start: '2025-01-01T00:00:00Z' })];
    const saveCalls = [];
    const originalSave = viewer.saveSetting.bind(viewer);
    viewer.saveSetting = (key, value) => {
        saveCalls.push({ key, value });
        return originalSave(key, value);
    };
    let debouncedCalls = 0;
    let redraws = 0;
    viewer.debouncedUpdate = (callback) => {
        debouncedCalls += 1;
        if (typeof callback === 'function') callback();
    };
    viewer.updateTemperatureChart = () => { redraws += 1; };

    toggle.dispatchEvent({ type: 'change', target: { checked: false } });
    assert.equal(viewer.showEcoThresholdLines, false,
        'unchecking should clear showEcoThresholdLines');
    assert.ok(saveCalls.some((c) => c.key === 'enableEcoThresholds' && c.value === false),
        'saveSetting(enableEcoThresholds, false) should be invoked');
    const storedOff = JSON.parse(ctx.localStorage.getItem('nestViewer.settings.v1') || '{}');
    assert.equal(storedOff.enableEcoThresholds, false,
        'the disabled preference should be persisted in localStorage');
    assert.equal(debouncedCalls, 1, 'the redraw path should be debounced once');
    assert.equal(redraws, 1, 'updateTemperatureChart should be redrawn once');

    toggle.dispatchEvent({ type: 'change', target: { checked: true } });
    assert.equal(viewer.showEcoThresholdLines, true,
        're-checking should restore showEcoThresholdLines');
    assert.ok(saveCalls.some((c) => c.key === 'enableEcoThresholds' && c.value === true),
        'saveSetting(enableEcoThresholds, true) should be invoked');
    const storedOn = JSON.parse(ctx.localStorage.getItem('nestViewer.settings.v1') || '{}');
    assert.equal(storedOn.enableEcoThresholds, true,
        'the enabled preference should be persisted in localStorage');
    assert.equal(debouncedCalls, 2, 'the redraw path should be debounced on the second toggle');
    assert.equal(redraws, 2, 'updateTemperatureChart should be redrawn on the second toggle');
});

test('getCurrentTraitContext() converts target, hold and weekly schedule temperatures for F and C without mutating sources', () => {
    const { viewer } = makeViewer();
    const T = Date.parse('2025-04-01T12:00:00Z');

    const targetPayload = { targets: { cool: 24, heat: 20 } };
    const holdPayload = { holdTarget: 21, initiatedBy: 'HVAC_ACTOR_METHOD_MOBILE_APP' };
    const schedulePayload = {
        schedule: [
            { timestamp: '2025-04-01T08:00:00Z', cool: 25, heat: 19 },
            { timestamp: '2025-04-01T18:00:00Z', cool: 23, heat: 20 },
        ],
    };
    const targetSnapshot = JSON.stringify(targetPayload);
    const holdSnapshot = JSON.stringify(holdPayload);
    const scheduleSnapshot = JSON.stringify(schedulePayload);

    viewer.traitSnapshots = {
        targetTemperatureSettings: makeTraitSnapshotBucket('targetTemperatureSettings', T, targetPayload),
        scheduleHoldSettings: makeTraitSnapshotBucket('scheduleHoldSettings', T, holdPayload),
        setPointScheduleSettings: makeTraitSnapshotBucket('setPointScheduleSettings', T, schedulePayload),
    };

    // --- Fahrenheit display unit ---
    viewer.temperatureUnit = 'F';
    const toF = (value) => viewer.getTemperatureForDisplay(value);
    const contextF = viewer.getCurrentTraitContext();

    assert.equal(contextF.targetTemperature.available, true,
        'the target temperature snapshot should be available');
    assert.equal(contextF.targetTemperature.targets.cool, toF(24),
        'targetTemperature.targets.cool should be converted to Fahrenheit');
    assert.equal(contextF.targetTemperature.targets.heat, toF(20),
        'targetTemperature.targets.heat should be converted to Fahrenheit');
    assert.equal(contextF.hold.holdTarget, toF(21),
        'hold.holdTarget should be converted to Fahrenheit');
    assert.ok(Array.isArray(contextF.weeklySchedule.schedule),
        'weeklySchedule.schedule should be present');
    assert.equal(contextF.weeklySchedule.schedule.length, 2);
    assert.equal(contextF.weeklySchedule.schedule[0].cool, toF(25),
        'weeklySchedule cool value should be converted to Fahrenheit');
    assert.equal(contextF.weeklySchedule.schedule[0].heat, toF(19),
        'weeklySchedule heat value should be converted to Fahrenheit');
    assert.equal(contextF.weeklySchedule.schedule[0].timestamp, '2025-04-01T08:00:00Z',
        'schedule timestamps must be preserved untouched');
    assert.equal(contextF.weeklySchedule.schedule[1].cool, toF(23));
    assert.equal(contextF.weeklySchedule.schedule[1].heat, toF(20));

    // --- Celsius display unit ---
    viewer.temperatureUnit = 'C';
    const contextC = viewer.getCurrentTraitContext();
    assert.equal(contextC.targetTemperature.targets.cool, 24,
        'targetTemperature.targets.cool should stay Celsius for C display');
    assert.equal(contextC.targetTemperature.targets.heat, 20);
    assert.equal(contextC.hold.holdTarget, 21,
        'hold.holdTarget should stay Celsius for C display');
    assert.equal(contextC.weeklySchedule.schedule[0].cool, 25,
        'weeklySchedule cool value should stay Celsius for C display');
    assert.equal(contextC.weeklySchedule.schedule[0].heat, 19);
    assert.equal(contextC.weeklySchedule.schedule[1].cool, 23);
    assert.equal(contextC.weeklySchedule.schedule[1].heat, 20);

    // Source payloads were never mutated by either conversion pass.
    assert.equal(JSON.stringify(viewer.traitSnapshots.targetTemperatureSettings.latest.payload),
        targetSnapshot, 'target temperature source payload must not be mutated');
    assert.equal(JSON.stringify(viewer.traitSnapshots.scheduleHoldSettings.latest.payload),
        holdSnapshot, 'hold source payload must not be mutated');
    assert.equal(JSON.stringify(viewer.traitSnapshots.setPointScheduleSettings.latest.payload),
        scheduleSnapshot, 'schedule source payload must not be mutated');
});

/* ------------------------------------------------------------------ */
/* 10) Regression: numeric timestamp keys survive trait temperature    */
/*     conversion (F-mode unit conversion must not rewrite epochs).    */
/* ------------------------------------------------------------------ */

test('_convertTraitTemperaturesForDisplay() preserves numeric timestamp keys while converting cool/heat in F mode', () => {
    const { viewer } = makeViewer();
    viewer.temperatureUnit = 'F';
    const toF = (value) => viewer.getTemperatureForDisplay(value);

    // Flat entry with timestampMs + cool/heat.
    const flatEntry = { timestampMs: 1735689600000, cool: 23, heat: 17 };
    const flatSnapshot = JSON.stringify(flatEntry);
    const flatConverted = viewer._convertTraitTemperaturesForDisplay(flatEntry, 'temperature');
    assert.strictEqual(flatConverted.timestampMs, 1735689600000,
        'timestampMs must stay the exact numeric epoch-ms value');
    assert.strictEqual(flatConverted.cool, toF(23), 'cool should be converted for F display');
    assert.strictEqual(flatConverted.heat, toF(17), 'heat should be converted for F display');
    assert.equal(JSON.stringify(flatEntry), flatSnapshot,
        'the source entry must not be mutated by conversion');

    // Entry carrying all timestamp/range keys alongside cool/heat.
    const rangedEntry = {
        timestamp: 1735689600000,
        startMs: 1735603200000,
        endMs: 1735776000000,
        cool: 23,
        heat: 17,
    };
    const rangedSnapshot = JSON.stringify(rangedEntry);
    const rangedConverted = viewer._convertTraitTemperaturesForDisplay(rangedEntry, 'temperature');
    assert.strictEqual(rangedConverted.timestamp, 1735689600000,
        'timestamp must stay the exact numeric epoch-ms value');
    assert.strictEqual(rangedConverted.startMs, 1735603200000,
        'startMs must stay the exact numeric epoch-ms value');
    assert.strictEqual(rangedConverted.endMs, 1735776000000,
        'endMs must stay the exact numeric epoch-ms value');
    assert.strictEqual(rangedConverted.cool, toF(23), 'cool should be converted for F display');
    assert.strictEqual(rangedConverted.heat, toF(17), 'heat should be converted for F display');
    assert.equal(JSON.stringify(rangedEntry), rangedSnapshot,
        'the source ranged entry must not be mutated by conversion');

    // Nested array of schedule entries: every timestampMs survives per entry.
    const entries = [
        { timestampMs: 1735689600000, cool: 23, heat: 17 },
        { timestampMs: 1735718400000, cool: 22, heat: 16 },
    ];
    const entriesSnapshot = JSON.stringify(entries);
    const entriesConverted = viewer._convertTraitTemperaturesForDisplay(entries, 'temperature');
    assert.ok(Array.isArray(entriesConverted), 'an array input should convert to an array');
    assert.equal(entriesConverted.length, 2);
    assert.strictEqual(entriesConverted[0].timestampMs, 1735689600000,
        'first entry timestampMs must stay the exact numeric epoch-ms value');
    assert.strictEqual(entriesConverted[1].timestampMs, 1735718400000,
        'second entry timestampMs must stay the exact numeric epoch-ms value');
    assert.strictEqual(entriesConverted[0].cool, toF(23));
    assert.strictEqual(entriesConverted[0].heat, toF(17));
    assert.strictEqual(entriesConverted[1].cool, toF(22));
    assert.strictEqual(entriesConverted[1].heat, toF(16));
    assert.equal(JSON.stringify(entries), entriesSnapshot,
        'the source array entries must not be mutated by conversion');
});

test('getCurrentTraitContext() keeps numeric schedule timestampMs values intact in F mode without mutating the snapshot payload', () => {
    const { viewer } = makeViewer();
    const T = Date.parse('2025-01-01T03:00:00Z');
    const TS1 = Date.parse('2025-01-01T02:00:00Z');
    const TS2 = Date.parse('2025-01-01T08:00:00Z');
    const schedulePayload = {
        schedule: [
            { timestampMs: TS1, cool: 23, heat: 17 },
            { timestampMs: TS2, cool: 22, heat: 16 },
        ],
    };
    const scheduleSnapshot = JSON.stringify(schedulePayload);

    viewer.traitSnapshots = {
        setPointScheduleSettings: makeTraitSnapshotBucket('setPointScheduleSettings', T, schedulePayload),
    };

    viewer.temperatureUnit = 'F';
    const toF = (value) => viewer.getTemperatureForDisplay(value);
    const context = viewer.getCurrentTraitContext();

    assert.equal(context.weeklySchedule.available, true,
        'the weekly schedule snapshot should be available');
    assert.ok(Array.isArray(context.weeklySchedule.schedule),
        'weeklySchedule.schedule should be an array');
    assert.equal(context.weeklySchedule.schedule.length, 2);
    assert.strictEqual(context.weeklySchedule.schedule[0].timestampMs, TS1,
        'first schedule timestampMs must stay the exact numeric epoch-ms value');
    assert.strictEqual(context.weeklySchedule.schedule[1].timestampMs, TS2,
        'second schedule timestampMs must stay the exact numeric epoch-ms value');
    assert.strictEqual(context.weeklySchedule.schedule[0].cool, toF(23),
        'first schedule cool should be converted for F display');
    assert.strictEqual(context.weeklySchedule.schedule[0].heat, toF(17),
        'first schedule heat should be converted for F display');
    assert.strictEqual(context.weeklySchedule.schedule[1].cool, toF(22),
        'second schedule cool should be converted for F display');
    assert.strictEqual(context.weeklySchedule.schedule[1].heat, toF(16),
        'second schedule heat should be converted for F display');

    // The stored trait snapshot payload was not mutated by conversion.
    assert.equal(JSON.stringify(viewer.traitSnapshots.setPointScheduleSettings.latest.payload),
        scheduleSnapshot, 'schedule source payload must not be mutated');
});

test('createTargetChart() renders the hidden optional latest-snapshot layer in F mode with numeric epoch x values', async () => {
    const { viewer } = makeViewer();

    viewer.data = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', sched_cooling_target: 26, sched_heating_target: 18 }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', sched_cooling_target: 25, sched_heating_target: 19 }),
        makeRecord({ interval_start: '2025-01-01T12:00:00Z', sched_cooling_target: 24, sched_heating_target: 20 }),
    ];
    // Prepare while still in the default Celsius test unit so the historical
    // scheduled-target baseline carries its direct C values.
    viewer.prepareChartDataFallback();
    await settle();

    viewer.showSchedCoolingTarget = true;
    viewer.showSchedHeatingTarget = true;

    // Trait snapshot with numeric timestampMs schedule entries, read in F mode.
    const TS1 = Date.parse('2025-01-01T02:00:00Z');
    const TS2 = Date.parse('2025-01-01T08:00:00Z');
    const T = Date.parse('2025-01-01T03:00:00Z');
    const schedulePayload = {
        schedule: [
            { timestampMs: TS1, cool: 23, heat: 17 },
            { timestampMs: TS2, cool: 22, heat: 16 },
        ],
    };
    const scheduleSnapshot = JSON.stringify(schedulePayload);
    viewer.traitSnapshots = {
        setPointScheduleSettings: makeTraitSnapshotBucket('setPointScheduleSettings', T, schedulePayload),
    };
    viewer.temperatureUnit = 'F';
    const toF = (value) => viewer.getTemperatureForDisplay(value);
    const traitContext = viewer.getCurrentTraitContext();

    viewer.getFilteredChartExtras = () => ({
        presenceSpans: [],
        presenceEvents: [],
        setpointEvents: [],
        exactPresenceSpans: [],
        traitContext,
    });

    viewer.createTargetChart(viewer.timeSeriesData);
    const chart = viewer.charts.target;
    assert.ok(chart, 'the target chart should exist after createTargetChart()');

    // Historical scheduled baseline datasets remain present and unchanged.
    const schedCooling = findDatasetByLabel(chart, 'Scheduled Cooling Target');
    const schedHeating = findDatasetByLabel(chart, 'Scheduled Heating Target');
    assert.ok(schedCooling && Array.isArray(schedCooling.data),
        'the historical Scheduled Cooling Target dataset should still be present');
    assert.ok(schedHeating && Array.isArray(schedHeating.data),
        'the historical Scheduled Heating Target dataset should still be present');
    assert.deepEqual(Array.from(schedCooling.data, (p) => p.y), [26, 25, 24],
        'hist sched cooling values should be unchanged by the latest-snapshot layer');
    assert.deepEqual(Array.from(schedHeating.data, (p) => p.y), [18, 19, 20],
        'hist sched heating values should be unchanged by the latest-snapshot layer');

    // Optional latest-snapshot layer: hidden + optional, epoch-ms x values.
    const snapshotDataset = findDatasetByLabel(chart, 'Scheduled Targets (latest snapshot)');
    assert.ok(snapshotDataset, 'the latest-snapshot weekly schedule dataset should be appended');
    assert.equal(snapshotDataset.hidden, true, 'the latest-snapshot layer must be hidden (opt-in)');
    assert.equal(snapshotDataset.optional, true, 'the latest-snapshot layer must be marked optional');
    assert.ok(Array.isArray(snapshotDataset.data), 'the latest-snapshot layer should carry points');

    const expectedTimes = new Set([TS1, TS2]);
    for (const point of snapshotDataset.data) {
        assert.ok(expectedTimes.has(point.x),
            `snapshot point x ${point.x} should equal an original epoch-ms schedule timestamp`);
    }
    const coolPoints = snapshotDataset.data.filter((p) => p.scheduleKind === 'cool');
    const heatPoints = snapshotDataset.data.filter((p) => p.scheduleKind === 'heat');
    assert.deepEqual(toPlainData(Array.from(coolPoints, (p) => ({ x: p.x, y: p.y }))), [
        { x: TS1, y: toF(23) },
        { x: TS2, y: toF(22) },
    ], 'cool snapshot points should keep epoch-ms x and F-converted y');
    assert.deepEqual(toPlainData(Array.from(heatPoints, (p) => ({ x: p.x, y: p.y }))), [
        { x: TS1, y: toF(17) },
        { x: TS2, y: toF(16) },
    ], 'heat snapshot points should keep epoch-ms x and F-converted y');

    // The stored trait snapshot payload was not mutated by rendering the chart.
    assert.equal(JSON.stringify(viewer.traitSnapshots.setPointScheduleSettings.latest.payload),
        scheduleSnapshot, 'schedule source payload must not be mutated');
});

/* ------------------------------------------------------------------ */
/* 11) Regression: timeOfAction-based target marker gating            */
/* ------------------------------------------------------------------ */

test('targetSnapshotMarker is gated by timeOfAction rather than the export log timestamp', () => {
    const { viewer } = makeViewer();
    const rangeStart = Date.parse('2025-05-01T00:00:00Z');
    const rangeEnd = Date.parse('2025-05-02T00:00:00Z');
    const actionIso = '2025-05-01T12:00:00Z';
    const actionMs = Date.parse(actionIso);
    // Export log timestamp deliberately outside the selected range.
    const logTimeMs = Date.parse('2025-04-20T03:00:00Z');

    viewer.traitSnapshots = {
        targetTemperatureSettings: makeTraitSnapshotBucket(
            'targetTemperatureSettings',
            logTimeMs,
            { targets: { cool: 24, heat: 20 }, timeOfAction: actionIso }
        ),
    };

    const utils = viewer.getPresenceUtils();
    const traitContext = viewer.getCurrentTraitContext();
    assert.equal(traitContext.targetTemperature.timeOfAction, actionIso,
        'context should carry the payload timeOfAction');
    assert.equal(traitContext.targetTemperature.timestampMs, logTimeMs,
        'context timestampMs should remain the export log timestamp');

    const overlays = utils.buildTraitChartOverlays(traitContext, {
        chart: 'temperature',
        rangeStart,
        rangeEnd,
    });
    assert.ok(overlays.targetSnapshotMarker,
        'the marker should be emitted at timeOfAction even when the log time is out of range');
    assert.equal(overlays.targetSnapshotMarker.timestampMs, actionMs,
        'the marker timestamp must equal Date.parse(timeOfAction)');

    // Regression guard: when timeOfAction itself is outside the range the
    // marker must be absent (the log time inside the range must not revive it).
    viewer.traitSnapshots = {
        targetTemperatureSettings: makeTraitSnapshotBucket(
            'targetTemperatureSettings',
            Date.parse('2025-05-01T12:00:00Z'),
            { targets: { cool: 24, heat: 20 }, timeOfAction: '2025-04-25T12:00:00Z' }
        ),
    };
    const outOfRangeOverlays = utils.buildTraitChartOverlays(viewer.getCurrentTraitContext(), {
        chart: 'temperature',
        rangeStart,
        rangeEnd,
    });
    assert.equal(outOfRangeOverlays.targetSnapshotMarker, null,
        'marker must be null when timeOfAction lies outside the selected range');
});

test('targetSnapshotMarker is null when timeOfAction is missing, null or unparseable', () => {
    const { viewer } = makeViewer();
    const rangeStart = Date.parse('2025-05-01T00:00:00Z');
    const rangeEnd = Date.parse('2025-05-02T00:00:00Z');
    const logTimeMs = Date.parse('2025-05-01T10:00:00Z');
    const utils = viewer.getPresenceUtils();

    const payloads = [
        { targets: { cool: 24, heat: 20 } },
        { targets: { cool: 24, heat: 20 }, timeOfAction: null },
        { targets: { cool: 24, heat: 20 }, timeOfAction: 'not-a-timestamp' },
    ];

    for (const payload of payloads) {
        viewer.traitSnapshots = {
            targetTemperatureSettings: makeTraitSnapshotBucket(
                'targetTemperatureSettings',
                logTimeMs,
                payload
            ),
        };
        const traitContext = viewer.getCurrentTraitContext();
        const overlays = utils.buildTraitChartOverlays(traitContext, {
            chart: 'temperature',
            rangeStart,
            rangeEnd,
        });
        assert.equal(overlays.targetSnapshotMarker, null,
            'no marker may be fabricated at the log timestamp when timeOfAction is absent/unparseable');
    }
});

test('targetSnapshotMarker is gated by rangeStart/rangeEnd and supplied plotStart/plotEnd', () => {
    const { viewer } = makeViewer();
    const rangeStart = Date.parse('2025-05-01T00:00:00Z');
    const rangeEnd = Date.parse('2025-05-02T00:00:00Z');
    const actionIso = '2025-05-01T12:00:00Z';
    const utils = viewer.getPresenceUtils();

    viewer.traitSnapshots = {
        targetTemperatureSettings: makeTraitSnapshotBucket(
            'targetTemperatureSettings',
            Date.parse('2025-04-20T00:00:00Z'),
            { targets: { cool: 24, heat: 20 }, timeOfAction: actionIso }
        ),
    };
    const traitContext = viewer.getCurrentTraitContext();

    const outsideRange = utils.buildTraitChartOverlays(traitContext, {
        chart: 'temperature',
        rangeStart: Date.parse('2025-05-01T13:00:00Z'),
        rangeEnd: rangeEnd,
    });
    assert.equal(outsideRange.targetSnapshotMarker, null,
        'marker must be null when timeOfAction is before rangeStart');

    const outsidePlot = utils.buildTraitChartOverlays(traitContext, {
        chart: 'temperature',
        rangeStart,
        rangeEnd,
        plotStart: Date.parse('2025-05-01T13:00:00Z'),
        plotEnd: Date.parse('2025-05-01T18:00:00Z'),
    });
    assert.equal(outsidePlot.targetSnapshotMarker, null,
        'marker must be null when timeOfAction is outside plotStart/plotEnd');

    const afterPlotEnd = utils.buildTraitChartOverlays(traitContext, {
        chart: 'temperature',
        rangeStart,
        rangeEnd,
        plotStart: Date.parse('2025-05-01T06:00:00Z'),
        plotEnd: Date.parse('2025-05-01T10:00:00Z'),
    });
    assert.equal(afterPlotEnd.targetSnapshotMarker, null,
        'marker must be null when timeOfAction is after plotEnd');

    const insideAll = utils.buildTraitChartOverlays(traitContext, {
        chart: 'temperature',
        rangeStart,
        rangeEnd,
        plotStart: Date.parse('2025-05-01T11:00:00Z'),
        plotEnd: Date.parse('2025-05-01T13:00:00Z'),
    });
    assert.ok(insideAll.targetSnapshotMarker,
        'marker should be present when timeOfAction is inside every supplied bound');
    assert.equal(insideAll.targetSnapshotMarker.timestampMs, Date.parse(actionIso));
});

/* ------------------------------------------------------------------ */
/* 12) Regression: natively delivered provenance rows                  */
/* ------------------------------------------------------------------ */

test('buildChartExtras() + filterDerivedExtras() deliver natively annotated provenance rows alongside runtime rows', () => {
    const { viewer } = makeViewer();
    const rangeStart = Date.parse('2025-06-15T17:00:00Z');
    const rangeEnd = Date.parse('2025-06-15T20:00:00Z');

    const targetPayload = { targets: { cool: 24, heat: 20 }, timeOfAction: '2025-06-15T17:10:00Z' };
    const holdPayload = { holdTarget: 21 };
    const schedulePayload = { schedule: [{ cool: 25, heat: 19 }] };
    const targetBucket = makeTraitSnapshotBucket(
        'targetTemperatureSettings',
        Date.parse('2025-06-15T17:10:00Z'),
        targetPayload
    );
    const holdBucket = makeTraitSnapshotBucket(
        'scheduleHoldSettings',
        Date.parse('2025-06-15T17:20:00Z'),
        holdPayload
    );
    const scheduleBucket = makeTraitSnapshotBucket(
        'setPointScheduleSettings',
        Date.parse('2025-06-15T17:30:00Z'),
        schedulePayload
    );
    // The bucket shape carries the latest payload; buildChartExtras reads
    // snapshot entries directly, so mirror it at the bucket top level too.
    targetBucket.payload = targetPayload;
    holdBucket.payload = holdPayload;
    scheduleBucket.payload = schedulePayload;
    viewer.traitSnapshots = {
        targetTemperatureSettings: targetBucket,
        scheduleHoldSettings: holdBucket,
        setPointScheduleSettings: scheduleBucket,
    };
    viewer.presenceEvents = [{
        timestamp: '2025-06-15T17:40:00Z',
        timestampMs: Date.parse('2025-06-15T17:40:00Z'),
        changeReason: 'ECO_MODE_CHANGE_REASON_UTILITY_SAVINGS',
        structureMode: 'away',
    }];
    viewer.data = [
        makeRecord({
            interval_start: '2025-06-15T17:50:00Z',
            heating_target: 20,
            cooling_target: 24,
        }),
        makeRecord({
            interval_start: '2025-06-15T18:00:00Z',
            heating_target: 21,
            cooling_target: 24,
            sched_heating_target: 20,
        }),
        makeRecord({
            interval_start: '2025-06-15T18:20:00Z',
            heating_target: 21,
            cooling_target: 24,
            sched_heating_target: 20,
            source: 'app_notification',
            field: 'heating_target',
            from: 21,
            to: 22,
        }),
    ];

    const extras = viewer.buildChartExtras();
    assert.equal(extras.setpointEventAnnotations, undefined,
        'buildChartExtras() must not attach an injected annotation array');
    viewer.chartExtras = extras;

    const eventsBefore = JSON.stringify(Array.from(extras.setpointEvents));
    const filtered = viewer.filterDerivedExtras(rangeStart, rangeEnd);
    assert.equal(JSON.stringify(Array.from(extras.setpointEvents)), eventsBefore,
        'filterDerivedExtras() must not mutate the source event objects');

    const rows = Array.from(filtered.setpointEvents);
    const annotations = Array.from(filtered.setpointEventAnnotations);
    assert.equal(annotations.length, rows.length,
        'annotations are index-aligned with the returned events');

    const labels = new Set(annotations.map((a) => a && a.provenanceLabel));
    assert.ok(labels.has('trait snapshot (latest)'),
        'trait snapshot rows should resolve to the trait snapshot provenance label');
    assert.ok(labels.has('utility/seasonal savings'),
        'Eco/away presence rows should resolve to the utility/seasonal savings label');
    assert.ok(labels.has('app notification'),
        'app-originated records should resolve to the app notification label');

    // Existing runtime-derived rows are still present and resolve as runtime inferred.
    const runtimeIndex = rows.findIndex((event) => event.source === 'manual');
    assert.ok(runtimeIndex !== -1, 'the runtime-derived manual event should remain present');
    assert.equal(annotations[runtimeIndex].provenance, 'runtime_inferred');
    assert.equal(annotations[runtimeIndex].provenanceLabel, 'runtime inferred');

    // Events carry no direct provenanceKey annotation injection from filterDerivedExtras.
    for (const event of rows) {
        assert.ok(!Object.prototype.hasOwnProperty.call(event, 'provenanceKey'),
            'filterDerivedExtras must not inject provenanceKey onto event objects');
    }
});

/* ------------------------------------------------------------------ */
/* 10) Recurring weekly schedule expansion in the thermostat timezone */
/* ------------------------------------------------------------------ */

test('_buildWeeklyScheduleSnapshotPoints() expands recurring weekday/local-time entries in the thermostat timezone', () => {
    const { viewer } = makeViewer();
    viewer.timeZone = 'America/New_York';

    // Visible range spans Monday 2025-01-06 and Tuesday 2025-01-07 in EST.
    const rangeStart = Date.parse('2025-01-06T05:00:00Z');
    const rangeEnd = Date.parse('2025-01-08T04:59:59Z');
    const layer = { schedule: [{ days_of_week: [1], time: '08:00', cool: 23, heat: 20 }] };
    const before = JSON.stringify(layer);

    const points = viewer._buildWeeklyScheduleSnapshotPoints(layer, rangeStart, rangeEnd);
    assert.equal(JSON.stringify(layer), before, 'the input layer must not be mutated');

    // Monday 2025-01-06 08:00 America/New_York (EST, UTC-5) = 13:00Z.
    const expectedX = Date.parse('2025-01-06T13:00:00Z');
    assert.deepEqual(toPlainData(points), [
        { x: expectedX, y: 23, scheduleKind: 'cool' },
        { x: expectedX, y: 20, scheduleKind: 'heat' },
    ], 'recurring entry should expand to one Monday point outside the shifted UTC range');

    // With open range bounds, recurring expansion emits nothing new.
    assert.deepEqual(toPlainData(viewer._buildWeeklyScheduleSnapshotPoints(layer, undefined, undefined)), [],
        'missing range bounds must skip recurring expansion');
    assert.deepEqual(toPlainData(viewer._buildWeeklyScheduleSnapshotPoints(layer, rangeStart, undefined)), [],
        'missing range end must skip recurring expansion');
});

test('_buildWeeklyScheduleSnapshotPoints() expands nested weekday maps, de-duplicates and stays within finite bounds', () => {
    const { viewer } = makeViewer();
    viewer.timeZone = 'UTC';

    const rangeStart = Date.parse('2025-01-06T00:00:00Z');
    const rangeEnd = Date.parse('2025-01-08T23:59:59Z');

    // Weekday-nested object shape plus a duplicate entry to exercise dedup.
    const layer = {
        schedule: {
            monday: [
                { time: '08:00', cool: 22, heat: 18 },
                { time: '8:00:00', cool: 22, heat: 18 },
                { time: null, cool: 99 },
            ],
            tuesday: { time: '06:30', cool: 24, heat: 19 },
        },
    };
    const points = viewer._buildWeeklyScheduleSnapshotPoints(layer, rangeStart, rangeEnd);
    const expectedMonday = Date.parse('2025-01-06T08:00:00Z');
    const expectedTuesday = Date.parse('2025-01-07T06:30:00Z');
    assert.deepEqual(toPlainData(points), [
        { x: expectedMonday, y: 22, scheduleKind: 'cool' },
        { x: expectedMonday, y: 18, scheduleKind: 'heat' },
        { x: expectedTuesday, y: 24, scheduleKind: 'cool' },
        { x: expectedTuesday, y: 19, scheduleKind: 'heat' },
    ], 'nested weekday entries should resolve per-day, be de-duplicated and sorted ascending');

    // Wide range is capped and never emits points outside the finite bounds.
    const wideStart = Date.parse('2020-01-01T00:00:00Z');
    const wideEnd = Date.parse('2030-01-01T00:00:00Z');
    const widePoints = viewer._buildWeeklyScheduleSnapshotPoints({
        schedule: [{ days: 'mon,fri', clock: '09:15', value: 21 }],
    }, wideStart, wideEnd);
    assert.ok(widePoints.length > 0 && widePoints.length <= 2000,
        'expansion must be capped for runaway ranges');
    for (const p of widePoints) {
        assert.ok(p.x >= wideStart && p.x <= wideEnd,
            'expanded point must lie inside the finite range bounds');
        assert.equal(p.y, 21);
    }
    for (let i = 1; i < widePoints.length; i++) {
        assert.ok(widePoints[i].x >= widePoints[i - 1].x, 'points must be sorted ascending by x');
    }
});

test('_buildWeeklyScheduleSnapshotPoints() keeps absolute-timestamp entries and their values unchanged', () => {
    const { viewer } = makeViewer();
    const TS1 = '2025-01-01T02:00:00Z';
    const TS2 = '2025-01-01T08:00:00Z';
    const rangeStart = Date.parse('2025-01-01T00:00:00Z');
    const rangeEnd = Date.parse('2025-01-01T23:59:59Z');

    const points = viewer._buildWeeklyScheduleSnapshotPoints({
        schedule: [
            { timestamp: TS1, cool: 23, heat: 17 },
            { timestamp: TS2, y: 21 },
            { cool: 25, heat: 19 }, // no resolvable time at all
        ],
    }, rangeStart, rangeEnd);

    assert.deepEqual(toPlainData(points), [
        { x: Date.parse(TS1), y: 23, scheduleKind: 'cool' },
        { x: Date.parse(TS1), y: 17, scheduleKind: 'heat' },
        { x: Date.parse(TS2), y: 21 },
    ], 'absolute-timestamp entries must keep their existing points and unresolvable entries are skipped');
});

test('createTargetChart() emits recurring latest-snapshot weekly schedule points while historical sched_* datasets stay unchanged', async () => {
    const { viewer } = makeViewer();

    viewer.data = [
        makeRecord({
            interval_start: '2025-01-06T05:00:00Z', time_zone: 'America/New_York',
            sched_cooling_target: 26, sched_heating_target: 18,
        }),
        makeRecord({
            interval_start: '2025-01-06T17:00:00Z', time_zone: 'America/New_York',
            sched_cooling_target: 25, sched_heating_target: 19,
        }),
        makeRecord({
            interval_start: '2025-01-07T04:00:00Z', time_zone: 'America/New_York',
            sched_cooling_target: 24, sched_heating_target: 20,
        }),
    ];
    viewer.prepareChartDataFallback();
    await settle();

    viewer.showSchedCoolingTarget = true;
    viewer.showSchedHeatingTarget = true;

    viewer.getFilteredChartExtras = () => ({
        presenceSpans: [],
        presenceEvents: [],
        setpointEvents: [],
        exactPresenceSpans: [],
        traitContext: {
            weeklySchedule: {
                available: true,
                stale: false,
                timestampMs: Date.parse('2025-01-06T03:00:00Z'),
                schedule: [{ days_of_week: [1], time: '08:00', cool: 23, heat: 20 }],
            },
        },
    });

    viewer.createTargetChart(viewer.timeSeriesData);
    const chart = viewer.charts.target;
    assert.ok(chart, 'the target chart should exist after createTargetChart()');

    const schedCooling = findDatasetByLabel(chart, 'Scheduled Cooling Target');
    const schedHeating = findDatasetByLabel(chart, 'Scheduled Heating Target');
    assert.ok(schedCooling && Array.isArray(schedCooling.data),
        'the historical Scheduled Cooling Target dataset should still be present');
    assert.ok(schedHeating && Array.isArray(schedHeating.data),
        'the historical Scheduled Heating Target dataset should still be present');
    assert.deepEqual(Array.from(schedCooling.data, (p) => p.y), [26, 25, 24],
        'hist sched cooling values should be untouched by the recurring snapshot layer');
    assert.deepEqual(Array.from(schedHeating.data, (p) => p.y), [18, 19, 20],
        'hist sched heating values should be untouched by the recurring snapshot layer');

    const snapshotDataset = findDatasetByLabel(chart, 'Scheduled Targets (latest snapshot)');
    assert.ok(snapshotDataset, 'the latest-snapshot weekly schedule dataset should be appended');
    assert.equal(snapshotDataset.hidden, true, 'the latest-snapshot layer must be hidden (opt-in)');
    assert.equal(snapshotDataset.optional, true, 'the latest-snapshot layer must be marked optional');

    // Monday 2025-01-06 08:00 America/New_York (EST) = 13:00Z.
    const expectedX = Date.parse('2025-01-06T13:00:00Z');
    const coolPoints = snapshotDataset.data.filter((p) => p.scheduleKind === 'cool');
    const heatPoints = snapshotDataset.data.filter((p) => p.scheduleKind === 'heat');
    assert.deepEqual(toPlainData(Array.from(coolPoints, (p) => ({ x: p.x, y: p.y }))), [
        { x: expectedX, y: 23 },
    ], 'recurring cool snapshot points should be resolved in the thermostat timezone');
    assert.deepEqual(toPlainData(Array.from(heatPoints, (p) => ({ x: p.x, y: p.y }))), [
        { x: expectedX, y: 20 },
    ], 'recurring heat snapshot points should be resolved in the thermostat timezone');
});

/* ------------------------------------------------------------------ */
/* Humidity chart augmentations (real hydration + chart creation)     */
/* ------------------------------------------------------------------ */

/**
 * Hydrate prepared points through the viewer's real buildPreparedPoint()
 * path, then run the real getFilteredTimeSeriesData() + createHumidityChart()
 * pair. Optional range/traitContext are installed the same way the app
 * installs an active filter and a range-filtered derived extras bundle.
 */
function createHumidityChartFor(viewer, records, options = {}) {
    viewer.data = records;
    viewer.filteredData = records.slice();
    viewer.timeSeriesData = records.map((record) => viewer.buildPreparedPoint(record));
    if (options.range) {
        viewer.activeDateRange = {
            startMs: options.range.startMs,
            endMs: options.range.endMs,
        };
    }
    if (options.traitSnapshots !== undefined) {
        viewer.traitSnapshots = options.traitSnapshots;
    }
    if (options.presenceEvents !== undefined) {
        viewer.presenceEvents = options.presenceEvents;
    }
    let traitContext = null;
    if (options.buildRealTraitContext) {
        traitContext = viewer.getCurrentTraitContext();
    } else if (options.traitContext) {
        traitContext = options.traitContext;
    }
    if (traitContext) {
        viewer.chartExtras = Object.assign({}, viewer.chartExtras, { traitContext });
        viewer.filteredChartExtras = Object.assign({}, viewer.filteredChartExtras, { traitContext });
        viewer.derivedExtrasFiltered = true;
    }
    const points = viewer.getFilteredTimeSeriesData();
    const capturedOverlays = [];
    const originalCreateOverlayPlugin = viewer.createTraitContextOverlayPlugin;
    viewer.createTraitContextOverlayPlugin = function recordingOverlayPlugin(overlays) {
        capturedOverlays.push(overlays);
        return originalCreateOverlayPlugin.call(viewer, overlays);
    };
    try {
        viewer.createHumidityChart(points);
    } finally {
        viewer.createTraitContextOverlayPlugin = originalCreateOverlayPlugin;
    }
    return {
        points,
        chart: viewer.charts.humidity,
        capturedOverlays,
    };
}

test('humidity chart omits Weather Humidity dataset when no record carries weather_humidity', () => {
    const { viewer } = makeViewer();
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', indoor_humidity: 45, outdoor_humidity: 60 }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', indoor_humidity: 47, outdoor_humidity: 58 }),
    ];

    const { chart } = createHumidityChartFor(viewer, records);

    assert.ok(chart, 'the humidity chart should exist after createHumidityChart()');
    assert.equal(findDatasetByLabel(chart, 'Weather Humidity'), null,
        'no Weather Humidity dataset should be created when no record has weather_humidity');
    assert.ok(findDatasetByLabel(chart, 'Indoor Humidity'), 'the base Indoor Humidity dataset should exist');
    assert.ok(findDatasetByLabel(chart, 'Outdoor Humidity'), 'the base Outdoor Humidity dataset should exist');
});

test('humidity chart Weather Humidity dataset maps only records carrying finite weather_humidity values', () => {
    const { viewer } = makeViewer();
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', weather_humidity: 41.5 }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z' }), // missing
        makeRecord({ interval_start: '2025-01-01T12:00:00Z', weather_humidity: null }),
        makeRecord({ interval_start: '2025-01-01T18:00:00Z', weather_humidity: 'N/A' }),
        makeRecord({ interval_start: '2025-01-02T00:00:00Z', weather_humidity: 0 }),
        makeRecord({ interval_start: '2025-01-02T06:00:00Z', weather_humidity: '55.25' }),
    ];

    const { chart, points } = createHumidityChartFor(viewer, records);
    const weatherDataset = findDatasetByLabel(chart, 'Weather Humidity');

    assert.ok(weatherDataset && Array.isArray(weatherDataset.data),
        'the Weather Humidity dataset should exist when at least one record has weather_humidity');

    const expected = [
        [Date.parse('2025-01-01T00:00:00Z'), 41.5],
        [Date.parse('2025-01-02T00:00:00Z'), 0],
        [Date.parse('2025-01-02T06:00:00Z'), 55.25],
    ];
    assert.deepEqual(
        Array.from(weatherDataset.data, (p) => [p.x instanceof Date ? p.x.getTime() : p.x, p.y]),
        expected,
        'weather points must map only finite recorded weather_humidity values with no fabricated fills'
    );
    assert.equal(weatherDataset.data.length, 3,
        'missing/null/non-numeric weather_humidity records must not produce interpolated points');
    // The prepared points keep untouched source mapping (null where absent).
    assert.equal(points[1].weatherHumidity, null);
    assert.equal(points[2].weatherHumidity, null);
    assert.equal(points[3].weatherHumidity, null);
});

test('humidity chart delta dataset derives only from indoor and outdoor humidity and is absent when either is missing', () => {
    const { viewer } = makeViewer();
    const records = [
        // weather_humidity is deliberately unrelated to the indoor/outdoor delta.
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z',
            indoor_humidity: 45, outdoor_humidity: 60, weather_humidity: 99,
        }),
        makeRecord({
            interval_start: '2025-01-01T06:00:00Z',
            indoor_humidity: 50, outdoor_humidity: 40, weather_humidity: 12,
        }),
    ];

    const { chart } = createHumidityChartFor(viewer, records);
    const deltaDataset = findDatasetByLabel(chart, 'Indoor-Outdoor Humidity Delta (derived)');
    assert.ok(deltaDataset && Array.isArray(deltaDataset.data),
        'the derived delta dataset should exist when indoor and outdoor humidity both exist');

    assert.deepEqual(
        Array.from(deltaDataset.data, (p) => [p.x instanceof Date ? p.x.getTime() : p.x, p.y]),
        [
            [Date.parse('2025-01-01T00:00:00Z'), -15],
            [Date.parse('2025-01-01T06:00:00Z'), 10],
        ],
        'delta values must equal recorded indoorHumidity - outdoorHumidity, not weather_humidity'
    );
    assert.notEqual(deltaDataset.data[0].y, 99 - 12,
        'delta must never be computed from weather_humidity');

    // Missing either input on every record: weather exists, delta must not.
    const { viewer: viewer2 } = makeViewer();
    const missingRecords = [
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z',
            indoor_humidity: 45, outdoor_humidity: null, weather_humidity: 70,
        }),
        makeRecord({
            interval_start: '2025-01-01T06:00:00Z',
            indoor_humidity: null, outdoor_humidity: 60, weather_humidity: 65,
        }),
    ];
    const missingResult = createHumidityChartFor(viewer2, missingRecords);
    assert.ok(findDatasetByLabel(missingResult.chart, 'Weather Humidity'),
        'the Weather Humidity dataset should still exist from weather_humidity');
    assert.equal(findDatasetByLabel(missingResult.chart, 'Indoor-Outdoor Humidity Delta (derived)'), null,
        'the delta dataset must stay absent when indoor or outdoor humidity is missing');
});

test('humidity chart remote sensor humidity snapshots appear only at recorded timestamps with latest-snapshot labeling and range clipping', () => {
    const { viewer } = makeViewer();
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', indoor_humidity: 45, outdoor_humidity: 60 }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', indoor_humidity: 47, outdoor_humidity: 58 }),
        makeRecord({ interval_start: '2025-01-01T12:00:00Z', indoor_humidity: 49, outdoor_humidity: 56 }),
    ];
    const remoteTs = Date.parse('2025-01-01T09:00:00Z');
    const ecoTs = Date.parse('2025-01-01T03:00:00Z');
    // Seed the latest snapshots as real traitSnapshots buckets so the trait
    // context is built through viewer.getCurrentTraitContext(), not hand-built.
    const traitSnapshots = {
        remoteComfortSensingState: makeTraitSnapshotBucket('remoteComfortSensingState', remoteTs, {
            humidity: 52,
            status: 'OK',
            activeSensor: 'Bedroom Sensor',
        }),
        ecoModeState: makeTraitSnapshotBucket('ecoModeState', ecoTs, {
            mode: 'ECO',
            displayState: 'Eco',
            changeReason: 'ECO_MODE_CHANGE_REASON_MANUAL',
        }),
    };

    const widenedRange = {
        startMs: Date.parse('2025-01-01T00:00:00Z'),
        endMs: Date.parse('2025-01-01T12:00:00Z'),
    };

    // In-range remote snapshot: only one marker, exactly at the snapshot
    // timestamp (never interpolated onto a record timestamp).
    const inRange = createHumidityChartFor(viewer, records, {
        range: widenedRange,
        traitSnapshots,
        buildRealTraitContext: true,
    });
    const realContext = viewer.getCurrentTraitContext();
    assert.equal(realContext.remoteSensor.humidity, 52,
        'the real trait context should carry the recorded remote sensor humidity');
    assert.equal(realContext.remoteSensor.timestampMs, remoteTs,
        'the real trait context should carry the recorded remote sensor timestamp');
    assert.equal(inRange.points.length, 3, 'all three in-range points should remain');
    assert.equal(inRange.capturedOverlays.length, 1,
        'the trait-context overlay plugin should be created for the humidity chart');
    const remotePoints = inRange.capturedOverlays[0].remoteSensorPoints;
    assert.ok(Array.isArray(remotePoints) && remotePoints.length === 1,
        'exactly one remote sensor humidity snapshot point should be emitted');
    assert.equal(remotePoints[0].timestampMs, remoteTs,
        'the remote point must sit at the recorded snapshot timestamp');
    assert.equal(remotePoints[0].value, 52, 'the remote point value must be the recorded humidity');
    assert.equal(remotePoints[0].label, 'remote sensor humidity snapshot');
    assert.equal(remotePoints[0].source, 'latest snapshot');
    assert.ok(inRange.capturedOverlays[0].ecoOverlay,
        'the Eco overlay should be supplied to the humidity chart overlay plugin');
    assert.equal(inRange.capturedOverlays[0].ecoOverlay.label, 'Eco (latest snapshot)');

    const inRangePluginIds = Array.from(inRange.chart.config.plugins, (p) => p && p.id);
    assert.ok(inRangePluginIds.includes('presenceShading'),
        'the humidity chart should include the presence shading plugin');
    assert.ok(inRangePluginIds.includes('setpointMarkers'),
        'the humidity chart should include the setpoint markers plugin');
    assert.ok(inRangePluginIds.includes('traitContextOverlays'),
        'the humidity chart should include the Eco/overlay plugin when trait context is present');

    // Out-of-range remote snapshot (09:00Z outside 00:00Z-06:00Z): excluded,
    // while the two in-range points remain.
    const outOfRange = createHumidityChartFor(viewer, records, {
        range: {
            startMs: Date.parse('2025-01-01T00:00:00Z'),
            endMs: Date.parse('2025-01-01T06:00:00Z'),
        },
        traitSnapshots,
        buildRealTraitContext: true,
    });
    assert.equal(outOfRange.points.length, 2,
        'range clipping should leave only the two in-range prepared points');
    assert.equal(outOfRange.points[0].x instanceof Date
        ? outOfRange.points[0].x.getTime()
        : outOfRange.points[0].x, Date.parse('2025-01-01T00:00:00Z'));
    assert.equal(outOfRange.points[1].x instanceof Date
        ? outOfRange.points[1].x.getTime()
        : outOfRange.points[1].x, Date.parse('2025-01-01T06:00:00Z'));
    const outOfRangeOverlay = outOfRange.capturedOverlays[0] || {};
    assert.ok(!Array.isArray(outOfRangeOverlay.remoteSensorPoints) ||
        outOfRangeOverlay.remoteSensorPoints.length === 0,
        'a remote snapshot timestamp outside the selected range must be excluded');

    // Widening the range back to include 09:00Z restores the single marker at
    // the same recorded snapshot timestamp.
    const widened = createHumidityChartFor(viewer, records, {
        range: widenedRange,
        traitSnapshots,
        buildRealTraitContext: true,
    });
    assert.equal(widened.points.length, 3,
        'widening the range should restore all three prepared points');
    const widenedRemotePoints = (widened.capturedOverlays[0] || {}).remoteSensorPoints;
    assert.ok(Array.isArray(widenedRemotePoints) && widenedRemotePoints.length === 1,
        'widening the range should restore exactly one remote sensor humidity point');
    assert.equal(widenedRemotePoints[0].timestampMs, remoteTs,
        'the restored remote point must keep the recorded snapshot timestamp');
    assert.equal(widenedRemotePoints[0].value, 52,
        'the restored remote point must keep the recorded humidity value');
    assert.equal(widenedRemotePoints[0].label, 'remote sensor humidity snapshot');
    assert.equal(widenedRemotePoints[0].source, 'latest snapshot');
});

test('humidity chart remote sensor humidity dataset is point-only, autoscaled, placed at the recorded snapshot timestamp, and clipped by range', () => {
    const { viewer } = makeViewer();
    const records = [
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z',
            indoor_temp: 21, outdoor_temp: 12,
            indoor_humidity: 55, outdoor_humidity: 60,
        }),
        makeRecord({
            interval_start: '2025-01-01T06:00:00Z',
            indoor_temp: 22, outdoor_temp: 11,
            indoor_humidity: 58, outdoor_humidity: 57,
        }),
        makeRecord({
            interval_start: '2025-01-01T12:00:00Z',
            indoor_temp: 23, outdoor_temp: 10,
            indoor_humidity: 56, outdoor_humidity: 59,
        }),
    ];
    // The remote humidity (80%) deliberately exceeds every historical humidity
    // record (55-60%) so only a real dataset point can autoscale the y-axis.
    const remoteTs = Date.parse('2025-01-01T09:00:00Z');
    const recordTimestamps = records.map((r) => Date.parse(r.interval_start));
    assert.ok(recordTimestamps.every((ms) => ms !== remoteTs),
        'precondition: the snapshot timestamp must not coincide with any record timestamp');
    const traitSnapshots = {
        remoteComfortSensingState: makeTraitSnapshotBucket('remoteComfortSensingState', remoteTs, {
            humidity: 80,
            status: 'OK',
            activeSensor: 'Bedroom Sensor',
        }),
    };
    const widenedRange = {
        startMs: Date.parse('2025-01-01T00:00:00Z'),
        endMs: Date.parse('2025-01-01T12:00:00Z'),
    };

    const inRange = createHumidityChartFor(viewer, records, {
        range: widenedRange,
        traitSnapshots,
        buildRealTraitContext: true,
    });
    const inRangeDatasets = Array.from(inRange.chart.config.data.datasets);
    const remoteDataset = inRangeDatasets.find((ds) => ds && /Remote sensor humidity/i.test(ds.label));
    assert.ok(remoteDataset, 'the humidity chart should include a labeled remote sensor humidity dataset');
    assert.ok(Array.from(remoteDataset.label.matchAll(/Remote sensor humidity/gi)).length === 1,
        'the remote dataset label should identify the remote sensor humidity series');
    assert.equal(remoteDataset.showLine, false,
        'the remote sensor humidity dataset must be point-only (showLine false)');
    assert.ok(Array.isArray(remoteDataset.data), 'the remote dataset should carry an array of points');
    assert.equal(remoteDataset.data.length, 1,
        'exactly one remote snapshot point should be included at its recorded timestamp');
    assert.equal(remoteDataset.data[0].x, remoteTs,
        'the remote dataset point x must equal the recorded snapshot timestamp (never a record timestamp or interpolated value)');
    assert.equal(remoteDataset.data[0].y, 80,
        'the remote dataset point y must equal the recorded remote humidity');
    assert.ok(recordTimestamps.every((ms) => ms !== remoteDataset.data[0].x),
        'the remote dataset point must not be placed on any record timestamp');
    assert.ok(inRange.chart.config.data.datasets.includes(remoteDataset),
        'the remote point must live in the chart data.datasets so it participates in y-axis autoscaling');
    assert.ok(findDatasetByLabel(inRange.chart, 'Indoor Humidity'),
        'the base Indoor Humidity dataset should remain alongside the remote dataset');
    assert.ok(findDatasetByLabel(inRange.chart, 'Outdoor Humidity'),
        'the base Outdoor Humidity dataset should remain alongside the remote dataset');
    const inRangeOverlay = inRange.capturedOverlays[0] || {};
    assert.equal(inRangeOverlay.remoteSensorPoints.length, 1,
        'the overlay marker should agree with the single dataset point');
    assert.equal(inRangeOverlay.remoteSensorPoints[0].timestampMs, remoteTs);
    assert.equal(inRangeOverlay.remoteSensorPoints[0].value, 80);

    // Narrowing to 00:00Z-06:00Z excludes the 09:00Z snapshot point while the
    // base indoor/outdoor series remain in range.
    const narrowed = createHumidityChartFor(viewer, records, {
        range: {
            startMs: Date.parse('2025-01-01T00:00:00Z'),
            endMs: Date.parse('2025-01-01T06:00:00Z'),
        },
        traitSnapshots,
        buildRealTraitContext: true,
    });
    const narrowedRemoteDataset = Array.from(narrowed.chart.config.data.datasets)
        .find((ds) => ds && /Remote sensor humidity/i.test(ds.label));
    assert.ok(!narrowedRemoteDataset || narrowedRemoteDataset.data.length === 0,
        'narrowing the range to exclude the snapshot timestamp must drop the remote dataset point');
    const narrowedIndoor = findDatasetByLabel(narrowed.chart, 'Indoor Humidity');
    const narrowedOutdoor = findDatasetByLabel(narrowed.chart, 'Outdoor Humidity');
    assert.ok(narrowedIndoor && narrowedIndoor.data.length === 2,
        'the base Indoor Humidity dataset should keep the two in-range records');
    assert.ok(narrowedOutdoor && narrowedOutdoor.data.length === 2,
        'the base Outdoor Humidity dataset should keep the two in-range records');

    // Widening back restores the single point at its recorded timestamp/value.
    const widened = createHumidityChartFor(viewer, records, {
        range: widenedRange,
        traitSnapshots,
        buildRealTraitContext: true,
    });
    const restoredRemoteDataset = Array.from(widened.chart.config.data.datasets)
        .find((ds) => ds && /Remote sensor humidity/i.test(ds.label));
    assert.ok(restoredRemoteDataset, 'widening the range should restore the remote dataset');
    assert.equal(restoredRemoteDataset.showLine, false);
    assert.equal(restoredRemoteDataset.data.length, 1,
        'widening the range should restore exactly one remote sensor point');
    assert.equal(restoredRemoteDataset.data[0].x, remoteTs,
        'the restored point must keep the recorded snapshot timestamp');
    assert.equal(restoredRemoteDataset.data[0].y, 80,
        'the restored point must keep the recorded remote humidity value');
});

test('humidity chart fabricates no comfort band and keeps the derived indoor-outdoor delta as the only derived humidity series', () => {
    const { viewer } = makeViewer();
    const records = [
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z',
            indoor_temp: 21, outdoor_temp: 12,
            indoor_humidity: 55, outdoor_humidity: 60,
        }),
        makeRecord({
            interval_start: '2025-01-01T06:00:00Z',
            indoor_temp: 22, outdoor_temp: 11,
            indoor_humidity: 50, outdoor_humidity: 58,
        }),
    ];
    // An eco snapshot ensures the chart actually creates an overlay bag to inspect.
    const ecoTs = Date.parse('2025-01-01T03:00:00Z');
    const traitSnapshots = {
        ecoModeState: makeTraitSnapshotBucket('ecoModeState', ecoTs, {
            mode: 'ECO',
            displayState: 'Eco',
            changeReason: 'ECO_MODE_CHANGE_REASON_MANUAL',
        }),
    };
    const { chart, points, capturedOverlays } = createHumidityChartFor(viewer, records, {
        traitSnapshots,
        buildRealTraitContext: true,
    });

    const utils = viewer.getPresenceUtils();
    const traitContext = viewer.getCurrentTraitContext();
    const augmentation = utils.buildHumidityChartAugmentations(points, traitContext, {});
    assert.equal(augmentation.comfortShading, null,
        'buildHumidityChartAugmentations must never fabricate a comfort band for ordinary humidity records');
    assert.ok(Array.isArray(augmentation.humidityDeltaSeries) && augmentation.humidityDeltaSeries.length === 2,
        'the derived indoor-outdoor delta series should still be produced');
    assert.deepEqual(
        Array.from(augmentation.humidityDeltaSeries, (p) => [
            p.x instanceof Date ? p.x.getTime() : p.x, p.y,
        ]),
        [
            [Date.parse('2025-01-01T00:00:00Z'), -5],
            [Date.parse('2025-01-01T06:00:00Z'), -8],
        ],
        'the derived delta values must equal indoorHumidity - outdoorHumidity'
    );

    assert.equal(capturedOverlays.length, 1,
        'the eco trait context should produce the overlay bag inspected below');
    const overlayBag = capturedOverlays[0];
    assert.ok(!Object.prototype.hasOwnProperty.call(overlayBag, 'comfortBand'),
        'the humidity chart overlay bag must not emit a comfortBand');
    const comfortBand = overlayBag.comfortBand;
    assert.ok(!comfortBand || !(comfortBand.cool === 30 && comfortBand.heat === 60),
        'no legacy 30/60 comfort band bounds may appear in the overlay bag');

    const deltaDataset = findDatasetByLabel(chart, 'Indoor-Outdoor Humidity Delta (derived)');
    assert.ok(deltaDataset, 'the derived indoor-outdoor delta dataset should remain on the chart');
    const derivedLabels = Array.from(chart.config.data.datasets, (ds) => ds && ds.label)
        .filter((label) => typeof label === 'string' && /derived/i.test(label));
    assert.deepEqual(derivedLabels, ['Indoor-Outdoor Humidity Delta (derived)'],
        'the derived indoor-outdoor delta must be the only derived humidity series');
    const comfortLabels = Array.from(chart.config.data.datasets, (ds) => ds && ds.label)
        .filter((label) => typeof label === 'string' && /comfort/i.test(label));
    assert.deepEqual(comfortLabels, [],
        'no comfort-band dataset should be fabricated on the humidity chart');
});

test('humidity chart keeps the legacy two-dataset payload and derived extras plugins when no new fields or traits exist', () => {
    const { viewer } = makeViewer();
    const records = [
        // No weather_humidity and no outdoor_humidity -> no augmentations.
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', indoor_humidity: 45, outdoor_humidity: null }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', indoor_humidity: 47, outdoor_humidity: null }),
    ];

    const { chart, capturedOverlays } = createHumidityChartFor(viewer, records);
    const labels = Array.from(chart.config.data.datasets, (ds) => ds.label);
    assert.deepEqual(labels, ['Indoor Humidity', 'Outdoor Humidity'],
        'legacy records without new fields should keep exactly the original two base datasets');
    assert.equal(findDatasetByLabel(chart, 'Weather Humidity'), null);
    assert.equal(findDatasetByLabel(chart, 'Indoor-Outdoor Humidity Delta (derived)'), null);
    assert.equal(capturedOverlays.length, 0,
        'no overlays should be installed when no new fields or traits exist');

    const expectedPluginIds = Array.from(viewer.getDerivedExtrasPlugins(), (p) => p.id);
    assert.ok(expectedPluginIds.includes('presenceShading'),
        'getDerivedExtrasPlugins() should expose the presence shading plugin');
    const chartPluginIds = Array.from(chart.config.plugins, (p) => p && p.id);
    assert.deepEqual(chartPluginIds, expectedPluginIds,
        'the legacy humidity chart should carry exactly the getDerivedExtrasPlugins() plugins');
});

/* ------------------------------------------------------------------ */
/* Runtime chart payload regressions (real viewer pipeline + stubs)   */
/* ------------------------------------------------------------------ */

/**
 * Hydrate prepared points through the viewer's real buildPreparedPoint()
 * path, install an optional range and trait context (built through the real
 * getCurrentTraitContext() path when traitSnapshots are supplied), then run
 * the real getFilteredTimeSeriesData() -> createRuntimeChart() ->
 * aggregateRuntimeData() -> updateRuntimeChartWithData() pipeline.
 */
function createRuntimeChartFor(viewer, records, options = {}) {
    viewer.data = records;
    viewer.filteredData = records.slice();
    viewer.timeSeriesData = records.map((record) => viewer.buildPreparedPoint(record));
    if (options.aggregation) viewer.runtimeAggregation = options.aggregation;
    if (options.range) {
        viewer.activeDateRange = {
            startMs: options.range.startMs,
            endMs: options.range.endMs,
        };
    } else {
        viewer.activeDateRange = null;
    }
    if (options.traitSnapshots !== undefined) {
        viewer.traitSnapshots = options.traitSnapshots;
    }
    if (options.presenceEvents !== undefined) {
        viewer.presenceEvents = options.presenceEvents;
    }
    let traitContext = {};
    if (options.buildRealTraitContext) {
        traitContext = viewer.getCurrentTraitContext();
    } else if (options.traitContext) {
        traitContext = options.traitContext;
    }
    const extras = Object.assign({}, viewer.chartExtras, {
        traitContext,
        presenceEvents: options.presenceEvents || [],
        presenceSpans: options.presenceSpans || [],
    });
    viewer.chartExtras = extras;
    viewer.filteredChartExtras = Object.assign({}, extras);
    viewer.derivedExtrasFiltered = true;

    const points = viewer.getFilteredTimeSeriesData();
    viewer.createRuntimeChart(points);
    return {
        points,
        chart: viewer.charts.runtime,
        traitContext,
    };
}

/** Normalize dataset points to [epochMs, y] pairs for stable comparison. */
function runtimePoints(dataset) {
    return Array.from(dataset.data, (p) => [
        p.x instanceof Date ? p.x.getTime() : p.x,
        p.y,
    ]);
}

/** Invoke the real runtimeChartEventMarkers plugin and return painted markers. */
function drawRuntimeMarkers(chart) {
    const plugins = Array.from((chart && chart.config && chart.config.plugins) || []);
    const plugin = plugins.find((p) => p && p.id === 'runtimeChartEventMarkers');
    assert.ok(plugin, 'the runtime chart should carry the runtimeChartEventMarkers plugin');
    const target = {
        ctx: {},
        chartArea: { left: 0, right: 1e16, top: 0, bottom: 100 },
        scales: { x: { getPixelForValue: (ms) => ms } },
    };
    plugin.afterDatasetsDraw(target);
    return Array.isArray(target.$runtimeChartMarkers) ? target.$runtimeChartMarkers : [];
}

test('runtime chart keeps the legacy two-dataset payload when records carry no breakdown fields', () => {
    const { viewer } = makeViewer();
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC' }),
    ];

    const { chart } = createRuntimeChartFor(viewer, records, { aggregation: '15min' });
    assert.ok(chart, 'the runtime chart should exist after createRuntimeChart()');

    const labels = Array.from(chart.config.data.datasets, (ds) => ds.label);
    assert.deepEqual(labels, ['Cooling Time (minutes)', 'Heating Time (minutes)'],
        'legacy records without breakdown fields should yield exactly the two base datasets');
    assert.equal(labels.some((label) => /Heat Stage|Cool Stage|Aux Heat|Emergency Heat|Fan|Airwave|Mode/.test(label)), false,
        'no breakdown dataset should be fabricated for legacy records');
    assert.equal(chart.config.data.datasets.some((ds) => ds.breakdown || ds.breakdownKey), false,
        'no dataset should be flagged as a breakdown series for legacy records');
});

test('runtime chart adds only breakdown datasets whose records carry finite values, with shared labels', () => {
    const { viewer } = makeViewer();
    const records = [
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC',
            heat_stage1_time: 300,
            cool_stage2_time: 180,
            aux_heat_time: 60,
            fan_time: 240,
            airwave_time: 30,
            heat_mode_time: 120,
            heatcool_mode_time: 90,
        }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC' }),
    ];

    const { chart } = createRuntimeChartFor(viewer, records, { aggregation: '15min' });
    const labels = Array.from(chart.config.data.datasets, (ds) => ds.label);
    assert.deepEqual(labels, [
        'Cooling Time (minutes)',
        'Heating Time (minutes)',
        'Heat Stage 1 (minutes)',
        'Cool Stage 2 (minutes)',
        'Aux Heat (minutes)',
        'Fan (minutes)',
        'Airwave (minutes)',
        'Heat Mode (minutes)',
        'Heat/Cool Mode (minutes)',
    ], 'only supplied breakdown fields should produce datasets, using the shared key-list labels');

    const expectedY = {
        'Heat Stage 1 (minutes)': 300 / 60,
        'Cool Stage 2 (minutes)': 180 / 60,
        'Aux Heat (minutes)': 60 / 60,
        'Fan (minutes)': 240 / 60,
        'Airwave (minutes)': 30 / 60,
        'Heat Mode (minutes)': 120 / 60,
        'Heat/Cool Mode (minutes)': 90 / 60,
    };
    for (const [label, y] of Object.entries(expectedY)) {
        const ds = findDatasetByLabel(chart, label);
        assert.ok(ds && ds.breakdown === true, `${label} should be marked as a breakdown dataset`);
        assert.deepEqual(runtimePoints(ds), [[Date.parse('2025-01-01T00:00:00Z'), y]],
            `${label} should carry a point only for the record that supplied a finite value`);
    }

    // Supplied fields must not leak onto the record that omitted them, and
    // fields no record ever supplied must stay absent.
    assert.deepEqual(runtimePoints(findDatasetByLabel(chart, 'Heating Time (minutes)')), [
        [Date.parse('2025-01-01T00:00:00Z'), 300 / 60],
        [Date.parse('2025-01-01T06:00:00Z'), 300 / 60],
    ]);
    for (const absentLabel of ['Heat Stage 2 (minutes)', 'Emergency Heat (minutes)', 'Off Mode (minutes)']) {
        assert.equal(findDatasetByLabel(chart, absentLabel), null,
            `${absentLabel} must not be fabricated when no record supplied the field`);
    }
});

test('runtime chart converts recorded seconds to minutes for 15-minute mode and hours for hourly/daily modes', () => {
    const records = [
        makeRecord({
            interval_start: '2025-01-01T00:05:00Z', time_zone: 'UTC',
            cooling_time: 120, heating_time: 300,
            heat_stage1_time: 300, fan_time: 600,
        }),
        makeRecord({
            interval_start: '2025-01-01T00:20:00Z', time_zone: 'UTC',
            cooling_time: 60, heating_time: 180,
            heat_stage1_time: 120, fan_time: 0,
        }),
    ];

    // --- 15-minute mode: minutes, one bucket per record ---
    const { viewer: viewerMin } = makeViewer();
    const { chart: minuteChart } = createRuntimeChartFor(viewerMin, records, { aggregation: '15min' });
    assert.deepEqual(runtimePoints(findDatasetByLabel(minuteChart, 'Cooling Time (minutes)')), [
        [Date.parse('2025-01-01T00:05:00Z'), 120 / 60],
        [Date.parse('2025-01-01T00:20:00Z'), 60 / 60],
    ], '15-minute cooling totals should equal recorded seconds / 60');
    assert.deepEqual(runtimePoints(findDatasetByLabel(minuteChart, 'Heating Time (minutes)')), [
        [Date.parse('2025-01-01T00:05:00Z'), 300 / 60],
        [Date.parse('2025-01-01T00:20:00Z'), 180 / 60],
    ], '15-minute heating totals should equal recorded seconds / 60');
    assert.deepEqual(runtimePoints(findDatasetByLabel(minuteChart, 'Heat Stage 1 (minutes)')), [
        [Date.parse('2025-01-01T00:05:00Z'), 300 / 60],
        [Date.parse('2025-01-01T00:20:00Z'), 120 / 60],
    ], '15-minute breakdown values should equal recorded seconds / 60');
    assert.deepEqual(runtimePoints(findDatasetByLabel(minuteChart, 'Fan (minutes)')), [
        [Date.parse('2025-01-01T00:05:00Z'), 600 / 60],
        [Date.parse('2025-01-01T00:20:00Z'), 0],
    ], 'explicitly recorded zero fan seconds should remain zero minutes');

    // --- Hourly and daily modes: hours, both records share one bucket ---
    const bucketX = Date.parse('2025-01-01T00:00:00Z');
    for (const aggregation of ['hourly', 'daily']) {
        const { viewer } = makeViewer();
        const { chart } = createRuntimeChartFor(viewer, records, { aggregation });
        const suffix = 'hours';
        const close = (actual, expected, message) => {
            assert.ok(Math.abs(actual - expected) < 1e-9,
                `${message} (got ${actual}, want ${expected})`);
        };

        const cool = findDatasetByLabel(chart, `Cooling Time (${suffix})`);
        const heat = findDatasetByLabel(chart, `Heating Time (${suffix})`);
        const stage1 = findDatasetByLabel(chart, `Heat Stage 1 (${suffix})`);
        const fan = findDatasetByLabel(chart, `Fan (${suffix})`);
        assert.ok(cool && heat && stage1 && fan,
            `${aggregation} mode should label totals and breakdown datasets in hours`);
        assert.equal(findDatasetByLabel(chart, 'Cooling Time (minutes)'), null,
            `${aggregation} mode must not emit minute-labeled datasets`);

        const coolPts = runtimePoints(cool);
        const heatPts = runtimePoints(heat);
        const stage1Pts = runtimePoints(stage1);
        const fanPts = runtimePoints(fan);
        assert.equal(coolPts.length, 1);
        assert.equal(coolPts[0][0], bucketX, `${aggregation} bucket should start at the hour/day boundary`);
        close(coolPts[0][1], (120 + 60) / 3600, `${aggregation} cooling hours`);
        close(heatPts[0][1], (300 + 180) / 3600, `${aggregation} heating hours`);
        close(stage1Pts[0][1], (300 + 120) / 3600, `${aggregation} Heat Stage 1 hours`);
        close(fanPts[0][1], (600 + 0) / 3600, `${aggregation} Fan hours`);
    }
});

test('runtime chart range clipping restricts breakdown points and event markers to the selected window', () => {
    const { viewer } = makeViewer();
    const records = [
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC',
            heat_stage1_time: 300, fan_time: 120,
        }),
        makeRecord({
            interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC',
            heat_stage1_time: 240, fan_time: 60,
        }),
        makeRecord({
            interval_start: '2025-01-01T12:00:00Z', time_zone: 'UTC',
            heat_stage1_time: 180, fan_time: 30,
        }),
    ];
    const startMs = Date.parse('2025-01-01T00:00:00Z');
    const endMs = Date.parse('2025-01-01T06:00:00Z');
    const holdMs = Date.parse('2025-01-01T03:00:00Z');
    const outHoldMs = Date.parse('2025-01-01T09:00:00Z');
    const appInMs = Date.parse('2025-01-01T02:00:00Z');
    const appOutMs = Date.parse('2025-01-01T10:00:00Z');
    const traitSnapshots = {
        scheduleHoldSettings: makeTraitSnapshotBucket('scheduleHoldSettings', holdMs, {
            holdTarget: 21, initiatedBy: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        }),
        seasonalSavingsAction: makeTraitSnapshotBucket('seasonalSavingsAction', outHoldMs, {
            scheduleMode: 'seasonal',
        }),
    };
    const presenceEvents = [
        { timestampMs: appInMs, source: 'app', structureMode: 'home', field: 'setpoint' },
        { timestampMs: appOutMs, source: 'app', structureMode: 'away', field: 'setpoint' },
    ];

    const { chart } = createRuntimeChartFor(viewer, records, {
        aggregation: '15min',
        range: { startMs, endMs },
        traitSnapshots,
        presenceEvents,
        buildRealTraitContext: true,
    });

    for (const label of ['Heat Stage 1 (minutes)', 'Fan (minutes)']) {
        const ds = findDatasetByLabel(chart, label);
        assert.ok(ds && ds.data.length >= 1, `${label} should retain at least one in-range point`);
        const points = runtimePoints(ds);
        assert.ok(points.some(([x]) => x >= startMs && x <= endMs),
            `${label} should have at least one point inside the selected window`);
        for (const [x] of points) {
            assert.ok(x >= startMs && x <= endMs,
                `${label} point at ${new Date(x).toISOString()} must not fall outside the selected window`);
        }
    }
    assert.deepEqual(runtimePoints(findDatasetByLabel(chart, 'Heat Stage 1 (minutes)')), [
        [Date.parse('2025-01-01T00:00:00Z'), 300 / 60],
        [Date.parse('2025-01-01T06:00:00Z'), 240 / 60],
    ], 'only in-range breakdown buckets should survive the date filter');

    const markers = drawRuntimeMarkers(chart);
    assert.ok(markers.length >= 1, 'at least one in-range event marker should be painted');
    for (const marker of markers) {
        assert.ok(marker.timestampMs >= startMs && marker.timestampMs <= endMs,
            `marker ${marker.kind} at ${marker.timestamp} must fall inside the selected window`);
    }
    assert.deepEqual(Array.from(markers, (m) => m.kind).sort(), ['app_notification', 'schedule_hold'],
        'out-of-range utility and app markers must be dropped');
    assert.equal(markers.find((m) => m.kind === 'schedule_hold').timestampMs, holdMs);
    assert.equal(markers.find((m) => m.kind === 'app_notification').timestampMs, appInMs);
});

test('runtime chart event markers keep exact snapshot timestamps, latest-snapshot provenance, range filtering and one shared legend', () => {
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T12:00:00Z', time_zone: 'UTC' }),
    ];
    const HOLD = Date.parse('2025-01-01T00:30:00Z');
    const ECO = Date.parse('2025-01-01T02:00:00Z');
    const UTILITY = Date.parse('2025-01-01T04:00:00Z');
    const PRECOND = Date.parse('2025-01-01T06:00:00Z');
    const APP = Date.parse('2025-01-01T08:00:00Z');
    const traitSnapshots = {
        scheduleHoldSettings: makeTraitSnapshotBucket('scheduleHoldSettings', HOLD, {
            holdTarget: 21, initiatedBy: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        }),
        ecoModeState: makeTraitSnapshotBucket('ecoModeState', ECO, {
            mode: 'ECO', displayState: 'Eco', changeReason: 'ECO_MODE_CHANGE_REASON_MANUAL',
        }),
        seasonalSavingsAction: makeTraitSnapshotBucket('seasonalSavingsAction', UTILITY, {
            scheduleMode: 'seasonal',
        }),
        preconditioning: makeTraitSnapshotBucket('preconditioning', PRECOND, { state: 'active' }),
    };
    const presenceEvents = [
        { timestampMs: APP, source: 'app', structureMode: 'home', field: 'setpoint' },
    ];

    const { viewer } = makeViewer();
    const { chart } = createRuntimeChartFor(viewer, records, {
        aggregation: '15min',
        traitSnapshots,
        presenceEvents,
        buildRealTraitContext: true,
    });
    const markers = drawRuntimeMarkers(chart);
    const byKind = new Map(markers.map((m) => [m.kind, m]));
    assert.deepEqual(Array.from(byKind.keys()).sort(), [
        'app_notification', 'eco_snapshot', 'preconditioning_snapshot',
        'schedule_hold', 'utility_seasonal_savings',
    ], 'all five event families should be present for their recorded timestamps');

    const expectSnapshotMarker = (kind, ms, label) => {
        const marker = byKind.get(kind);
        assert.ok(marker, `${kind} marker should be emitted`);
        assert.equal(marker.timestampMs, ms, `${kind} marker must keep its exact recorded timestamp`);
        assert.equal(marker.timestamp, new Date(ms).toISOString());
        assert.equal(marker.provenance, 'trait snapshot (latest)',
            `${kind} marker should report latest-snapshot provenance`);
        assert.equal(marker.source, 'latest snapshot');
        assert.equal(marker.label, label);
    };
    expectSnapshotMarker('schedule_hold', HOLD, 'Schedule hold (latest snapshot)');
    expectSnapshotMarker('eco_snapshot', ECO, 'Eco mode snapshot (latest snapshot)');
    expectSnapshotMarker('preconditioning_snapshot', PRECOND, 'Preconditioning snapshot (latest snapshot)');
    expectSnapshotMarker('utility_seasonal_savings', UTILITY, 'Utility/seasonal savings (latest snapshot)');
    const app = byKind.get('app_notification');
    assert.equal(app.timestampMs, APP, 'app notification marker should keep its recorded timestamp');
    assert.equal(app.provenance, 'app notification');

    const legend = chart.$runtimeChartMarkerLegend || chart.config.options.$runtimeChartMarkerLegend;
    assert.ok(Array.isArray(legend), 'one shared marker legend should be attached to the runtime chart');
    assert.deepEqual(Array.from(legend, (entry) => entry.kind), [
        'schedule_hold', 'utility_seasonal_savings', 'eco_snapshot',
        'preconditioning_snapshot', 'app_notification',
    ], 'the shared legend should list all five marker families');
    for (const entry of legend) {
        assert.equal(typeof entry.label, 'string');
        assert.ok(entry.label.length > 0);
    }

    // Narrower window: only snapshots/app events whose exact timestamps lie
    // inside [00:00Z, 03:00Z] survive (hold at 00:30Z, eco at 02:00Z).
    const { viewer: narrowViewer } = makeViewer();
    const { chart: narrowChart } = createRuntimeChartFor(narrowViewer, records, {
        aggregation: '15min',
        range: {
            startMs: Date.parse('2025-01-01T00:00:00Z'),
            endMs: Date.parse('2025-01-01T03:00:00Z'),
        },
        traitSnapshots,
        presenceEvents,
        buildRealTraitContext: true,
    });
    const narrowMarkers = drawRuntimeMarkers(narrowChart);
    assert.deepEqual(Array.from(narrowMarkers, (m) => m.kind).sort(), ['eco_snapshot', 'schedule_hold'],
        'out-of-range snapshot and notification timestamps must be dropped');
    for (const marker of narrowMarkers) {
        assert.ok(marker.timestampMs >= Date.parse('2025-01-01T00:00:00Z') &&
            marker.timestampMs <= Date.parse('2025-01-01T03:00:00Z'),
            'remaining markers must sit inside the selected window at their recorded timestamps');
    }
});

test('runtime chart keeps equipment/fan/heat-pump/emergency-heat/power-management context as latest-snapshot notes only', () => {
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC' }),
    ];
    const T = Date.parse('2025-01-01T03:00:00Z');
    const traitSnapshots = {
        equipmentSettings: makeTraitSnapshotBucket('equipmentSettings', T, {
            equipmentType: 'heat_pump', capabilities: ['cooling', 'heating'],
        }),
        fanControl: makeTraitSnapshotBucket('fanControl', T, { state: 'off' }),
        heatPumpControl: makeTraitSnapshotBucket('heatPumpControl', T, { state: 'active' }),
        emergencyHeatSettings: makeTraitSnapshotBucket('emergencyHeatSettings', T, {
            enabled: false, state: 'off',
        }),
        powerManagementSettings: makeTraitSnapshotBucket('powerManagementSettings', T, {
            peakDemandEnabled: true, state: 'active',
        }),
    };

    const { viewer } = makeViewer();
    const { chart } = createRuntimeChartFor(viewer, records, {
        aggregation: '15min',
        traitSnapshots,
        buildRealTraitContext: true,
    });
    const notes = chart.$snapshotNotes || chart.config.options.$snapshotNotes;
    assert.ok(Array.isArray(notes), 'snapshot notes should be attached to the runtime chart');
    assert.deepEqual(Array.from(notes, (note) => note.key), [
        'equipment', 'fan', 'heatPump', 'emergencyHeat', 'powerManagement',
    ], 'all five available snapshot contexts should be emitted as notes');
    for (const note of notes) {
        assert.equal(note.source, 'latest snapshot');
        assert.equal(note.provenance, 'latest snapshot');
        assert.match(note.text, /latest snapshot/,
            'each note should be labeled as latest-snapshot context');
        assert.equal(note.text.startsWith(`${note.label} (latest snapshot)`), true,
            'note text should be prefixed by its labeled latest-snapshot heading');
    }
    assert.match(notes.find((n) => n.key === 'equipment').text, /heat_pump/);
    assert.match(notes.find((n) => n.key === 'fan').text, /state: off/);
    assert.match(notes.find((n) => n.key === 'heatPump').text, /state: active/);
    assert.match(notes.find((n) => n.key === 'emergencyHeat').text, /enabled: false/);
    assert.match(notes.find((n) => n.key === 'powerManagement').text, /peakDemandEnabled: true/);

    const labels = Array.from(chart.config.data.datasets, (ds) => ds.label);
    assert.deepEqual(labels, ['Cooling Time (minutes)', 'Heating Time (minutes)'],
        'snapshot context must never become an extra dataset');
    for (const note of notes) {
        assert.equal(labels.includes(note.text), false);
        assert.equal(labels.includes(note.label), false);
        assert.equal(labels.some((label) => label.includes(note.label)), false,
            `note label ${note.label} must not appear as a dataset label`);
    }
    assert.equal(labels.some((label) => /latest snapshot/i.test(label)), false,
        'no dataset label should be a latest-snapshot note');

    // Unavailable traits produce no fabricated note text.
    const unavailableTs = Date.parse('2025-01-01T04:00:00Z');
    const unavailableSnapshots = {
        equipmentSettings: makeTraitSnapshotBucket('equipmentSettings', unavailableTs, {
            equipmentType: 'furnace',
        }),
        powerManagementSettings: {
            traitKey: 'powerManagementSettings',
            available: false,
            stale: true,
            logTime: unavailableTs,
            latest: {
                traitKey: 'powerManagementSettings',
                sourcePath: 'powerManagementSettings.json',
                payload: { peakDemandEnabled: true, state: 'secret-unavailable-state' },
                logTime: unavailableTs,
                available: false,
                stale: true,
            },
        },
    };
    const { viewer: viewer2 } = makeViewer();
    const { chart: chart2 } = createRuntimeChartFor(viewer2, records, {
        aggregation: '15min',
        traitSnapshots: unavailableSnapshots,
        buildRealTraitContext: true,
    });
    const notes2 = chart2.$snapshotNotes || chart2.config.options.$snapshotNotes;
    assert.deepEqual(Array.from(notes2, (note) => note.key), ['equipment'],
        'unavailable traits must not fabricate notes');
    const serializedNotes = JSON.stringify(notes2);
    assert.equal(serializedNotes.includes('secret-unavailable-state'), false,
        'unavailable trait payload text must never leak into notes');
    assert.equal(serializedNotes.includes('Power management'), false,
        'an unavailable power-management trait must produce no note text');
    assert.equal(Array.from(chart2.config.data.datasets, (ds) => ds.label).some((label) =>
        /Equipment|Fan|Heat pump|Emergency heat|Power management/i.test(label)), false,
    'unavailable snapshot traits must never appear as datasets');
});

/* ------------------------------------------------------------------ */
/* Correlation chart payload regressions (real viewer pipeline)       */
/* ------------------------------------------------------------------ */

/**
 * Hydrate prepared points through buildPreparedPoint(), install optional
 * aggregation/range/trait context (built through getCurrentTraitContext()
 * when traitSnapshots are supplied), then run the real
 * getFilteredTimeSeriesData() -> createCorrelationChart() ->
 * aggregateTemperatureData() -> updateCorrelationChartWithData() pipeline.
 */
function createCorrelationChartFor(viewer, records, options = {}) {
    viewer.data = records;
    viewer.filteredData = records.slice();
    viewer.timeSeriesData = records.map((record) => viewer.buildPreparedPoint(record));
    if (options.aggregation) viewer.correlationAggregation = options.aggregation;
    if (options.range) {
        viewer.activeDateRange = {
            startMs: options.range.startMs,
            endMs: options.range.endMs,
        };
    } else {
        viewer.activeDateRange = null;
    }
    if (options.traitSnapshots !== undefined) {
        viewer.traitSnapshots = options.traitSnapshots;
    }
    if (options.presenceEvents !== undefined) {
        viewer.presenceEvents = options.presenceEvents;
    }
    let traitContext = {};
    if (options.buildRealTraitContext) {
        traitContext = viewer.getCurrentTraitContext();
    } else if (options.traitContext) {
        traitContext = options.traitContext;
    }
    const extras = Object.assign({}, viewer.chartExtras, {
        traitContext,
        presenceEvents: options.presenceEvents || [],
        presenceSpans: options.presenceSpans || [],
    });
    viewer.chartExtras = extras;
    viewer.filteredChartExtras = Object.assign({}, extras);
    viewer.derivedExtrasFiltered = true;

    const points = viewer.getFilteredTimeSeriesData();
    viewer.createCorrelationChart(points);
    return {
        points,
        chart: viewer.charts.correlation,
        traitContext,
    };
}

/** Invoke the real correlationChartEventMarkers plugin and return painted markers. */
function drawCorrelationMarkers(chart) {
    const plugins = Array.from((chart && chart.config && chart.config.plugins) || []);
    const plugin = plugins.find((p) => p && p.id === 'correlationChartEventMarkers');
    assert.ok(plugin, 'the correlation chart should carry the correlationChartEventMarkers plugin');
    const target = {
        ctx: {},
        chartArea: { left: 0, right: 1e16, top: 0, bottom: 100 },
        scales: { x: { getPixelForValue: (ms) => ms } },
    };
    plugin.afterDatasetsDraw(target);
    return Array.isArray(target.$correlationChartMarkers)
        ? target.$correlationChartMarkers : [];
}

test('correlation chart keeps legacy compatibility when records carry no breakdown/weather/humidity fields', () => {
    const { viewer } = makeViewer();
    const records = [
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC',
            outdoor_humidity: undefined, indoor_humidity: undefined,
        }),
        makeRecord({
            interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC',
            outdoor_humidity: undefined, indoor_humidity: undefined,
        }),
    ];

    const { chart } = createCorrelationChartFor(viewer, records, { aggregation: '15min' });
    assert.ok(chart, 'the correlation chart should exist after createCorrelationChart()');

    const labels = Array.from(chart.config.data.datasets, (ds) => ds.label);
    assert.deepEqual(labels.slice(0, 4), [
        'Outdoor Temperature',
        'Total HVAC Runtime (minutes)',
        'Cooling Time (minutes)',
        'Heating Time (minutes)',
    ], 'legacy records should still yield the four base datasets in order');
    assert.equal(labels.some((label) =>
        /Heat Stage|Cool Stage|Aux Heat|Emergency Heat|Alt Heat|Fan|Airwave|Off Mode|Mode|Humidity|Weather/.test(label)), false,
    'no breakdown or secondary-weather dataset should be fabricated for legacy records');
    assert.equal(chart.config.data.datasets.some((ds) =>
        ds && (ds.correlationBreakdown || ds.correlationBreakdownKey || ds.secondary)), false,
    'no legacy dataset should be flagged as a breakdown or secondary series');

    const secondary = chart.$secondaryWeatherSeries || chart.config.options.$secondaryWeatherSeries;
    assert.ok(Array.isArray(secondary), 'secondary weather context should be an array');
    assert.equal(secondary.length, 0,
        'legacy records without humidity/weather fields should expose no secondary weather series');
    assert.equal(secondary.some((series) => series && series.key === 'weatherHumidity'), false,
        'no weatherHumidity points should be fabricated for legacy records');
});

test('correlation chart splits runtime correctly into cooling/heating and keeps Total HVAC Runtime equal to their sum', () => {
    const records = [
        makeRecord({
            interval_start: '2025-01-01T00:05:00Z', time_zone: 'UTC',
            cooling_time: 120, heating_time: 300,
        }),
        makeRecord({
            interval_start: '2025-01-01T00:20:00Z', time_zone: 'UTC',
            cooling_time: 60, heating_time: 180,
        }),
    ];
    const close = (actual, expected, message) => {
        assert.ok(Math.abs(actual - expected) < 1e-9,
            `${message} (got ${actual}, want ${expected})`);
    };

    // 15-minute mode: values are minutes (recorded seconds / 60).
    const { viewer: viewerMin } = makeViewer();
    const { chart: minuteChart } = createCorrelationChartFor(viewerMin, records, { aggregation: '15min' });
    const coolPts = runtimePoints(findDatasetByLabel(minuteChart, 'Cooling Time (minutes)'));
    const heatPts = runtimePoints(findDatasetByLabel(minuteChart, 'Heating Time (minutes)'));
    const totalPts = runtimePoints(findDatasetByLabel(minuteChart, 'Total HVAC Runtime (minutes)'));
    assert.equal(coolPts.length, 2);
    assert.equal(heatPts.length, 2);
    assert.equal(totalPts.length, 2);
    const expectedMinute = [
        [Date.parse('2025-01-01T00:05:00Z'), 120 / 60, 300 / 60],
        [Date.parse('2025-01-01T00:20:00Z'), 60 / 60, 180 / 60],
    ];
    for (let i = 0; i < expectedMinute.length; i++) {
        const [x, coolY, heatY] = expectedMinute[i];
        assert.equal(coolPts[i][0], x);
        assert.equal(heatPts[i][0], x);
        assert.equal(totalPts[i][0], x);
        close(coolPts[i][1], coolY, '15min cooling minutes');
        close(heatPts[i][1], heatY, '15min heating minutes');
        close(totalPts[i][1], coolY + heatY, '15min Total HVAC Runtime should equal cooling + heating');
    }

    // Hourly and daily modes: values are hours, both records share one bucket.
    const bucketX = Date.parse('2025-01-01T00:00:00Z');
    for (const aggregation of ['hourly', 'daily']) {
        const { viewer } = makeViewer();
        const { chart } = createCorrelationChartFor(viewer, records, { aggregation });
        const cool = findDatasetByLabel(chart, 'Cooling Time (hours)');
        const heat = findDatasetByLabel(chart, 'Heating Time (hours)');
        const total = findDatasetByLabel(chart, 'Total HVAC Runtime (hours)');
        assert.ok(cool && heat && total,
            `${aggregation} mode should label the split and total datasets in hours`);
        assert.equal(findDatasetByLabel(chart, 'Cooling Time (minutes)'), null,
            `${aggregation} mode must not emit minute-labeled datasets`);

        const coolPtsH = runtimePoints(cool);
        const heatPtsH = runtimePoints(heat);
        const totalPtsH = runtimePoints(total);
        assert.equal(coolPtsH.length, 1);
        assert.equal(heatPtsH.length, 1);
        assert.equal(totalPtsH.length, 1);
        assert.equal(coolPtsH[0][0], bucketX);
        close(coolPtsH[0][1], (120 + 60) / 3600, `${aggregation} cooling hours`);
        close(heatPtsH[0][1], (300 + 180) / 3600, `${aggregation} heating hours`);
        close(totalPtsH[0][1], ((120 + 60) + (300 + 180)) / 3600,
            `${aggregation} Total HVAC Runtime should equal cooling + heating`);
    }
});

test('correlation chart emits only supplied optional breakdown datasets hidden by default and legend-toggleable', () => {
    const { viewer } = makeViewer();
    const records = [
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC',
            heat_stage1_time: 300,
            cool_stage2_time: 180,
            aux_heat_time: 60,
            fan_time: 240,
            airwave_time: 30,
        }),
        makeRecord({
            interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC',
        }),
    ];

    const { chart } = createCorrelationChartFor(viewer, records, { aggregation: '15min' });
    const labels = Array.from(chart.config.data.datasets, (ds) => ds.label);
    const breakdownLabels = Array.from(
        chart.config.data.datasets.filter((ds) => ds && ds.correlationBreakdown),
        (ds) => ds.label);
    assert.deepEqual(breakdownLabels, [
        'Heat Stage 1 (minutes)',
        'Cool Stage 2 (minutes)',
        'Aux Heat (minutes)',
        'Fan (minutes)',
        'Airwave (minutes)',
    ], 'only supplied breakdown fields should produce datasets, using the shared key-list labels/order');

    const expectedY = {
        'Heat Stage 1 (minutes)': ['heatStage1Time', 300 / 60],
        'Cool Stage 2 (minutes)': ['coolStage2Time', 180 / 60],
        'Aux Heat (minutes)': ['auxHeatTime', 60 / 60],
        'Fan (minutes)': ['fanTime', 240 / 60],
        'Airwave (minutes)': ['airwaveTime', 30 / 60],
    };
    for (const [label, [key, y]] of Object.entries(expectedY)) {
        const ds = findDatasetByLabel(chart, label);
        assert.ok(ds, `${label} should exist`);
        assert.equal(ds.correlationBreakdown, true, `${label} should be flagged as a breakdown series`);
        assert.equal(ds.correlationBreakdownKey, key,
            `${label} should carry its shared breakdown key`);
        assert.equal(ds.hidden, true, `${label} should be hidden by default`);
        assert.equal(ds.correlationDerived, undefined);
        assert.deepEqual(runtimePoints(ds), [[Date.parse('2025-01-01T00:00:00Z'), y]],
            `${label} should carry a point only for the record that supplied a finite value`);
    }
    assert.notEqual(chart.config.options.plugins.legend.display, false,
        'the legend must stay enabled so hidden-by-default breakdown datasets can be toggled on');

    // Fields no record supplied, and omitted values on the second record, must
    // never be fabricated as zero-valued points/datasets.
    for (const absentLabel of [
        'Heat Stage 2 (minutes)', 'Heat Stage 3 (minutes)',
        'Cool Stage 1 (minutes)', 'Cool Stage 3 (minutes)',
        'Emergency Heat (minutes)',
    ]) {
        assert.equal(findDatasetByLabel(chart, absentLabel), null,
            `${absentLabel} must not be fabricated when no record supplied the field`);
    }
    for (const label of Object.keys(expectedY)) {
        const points = runtimePoints(findDatasetByLabel(chart, label));
        assert.equal(points.some(([x]) => x === Date.parse('2025-01-01T06:00:00Z')), false,
            `${label} must not leak a fabricated zero point onto the record that omitted the field`);
    }
});

test('correlation breakdown datasets use hours labels and hour-scaled values in hourly/daily aggregation', () => {
    const { viewer: labelViewer } = makeViewer();
    const utils = labelViewer.getPresenceUtils();
    const labelsByKey = new Map(
        Array.from(utils.RUNTIME_BREAKDOWN_KEYS, (entry) => [entry.key, entry.label]));
    assert.ok(labelsByKey.size > 0, 'RUNTIME_BREAKDOWN_KEYS should provide the shared label map');

    const bucketX = Date.parse('2025-01-01T00:00:00Z');
    const records = [
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC',
            heat_stage1_time: 300,
            cool_stage2_time: 180,
            aux_heat_time: 60,
            fan_time: 240,
            airwave_time: 30,
        }),
        makeRecord({
            interval_start: '2025-01-01T00:30:00Z', time_zone: 'UTC',
            heat_stage1_time: 120,
        }),
    ];
    const expectedHoursByKey = {
        heatStage1Time: (300 + 120) / 3600,
        coolStage2Time: 180 / 3600,
        auxHeatTime: 60 / 3600,
        fanTime: 240 / 3600,
        airwaveTime: 30 / 3600,
    };
    const close = (actual, expected, message) => {
        assert.ok(Math.abs(actual - expected) < 1e-9,
            `${message} (got ${actual}, want ${expected})`);
    };

    for (const aggregation of ['hourly', 'daily']) {
        const { viewer } = makeViewer();
        const { chart } = createCorrelationChartFor(viewer, records, { aggregation });
        const breakdown = Array.from(chart.config.data.datasets,
            (ds) => ds).filter((ds) => ds && ds.correlationBreakdown === true);
        assert.equal(breakdown.length, Object.keys(expectedHoursByKey).length,
            `${aggregation} mode should emit one breakdown dataset per supplied field`);

        for (const ds of breakdown) {
            assert.ok(ds.label.endsWith(' (hours)'),
                `${aggregation} breakdown label ${ds.label} must advertise hours`);
            const stem = ds.label.slice(0, -' (hours)'.length);
            const expectedStem = labelsByKey.get(ds.correlationBreakdownKey);
            assert.ok(expectedStem, `${ds.correlationBreakdownKey} must come from RUNTIME_BREAKDOWN_KEYS`);
            assert.equal(stem, expectedStem,
                `${aggregation} breakdown label stem must match the shared key-list label`);
            assert.equal(findDatasetByLabel(chart, `${stem} (minutes)`), null,
                `${aggregation} mode must not emit a minute-labeled breakdown dataset for ${stem}`);
            assert.equal(ds.hidden, true,
                `${aggregation} breakdown dataset ${ds.label} should stay hidden by default`);

            const expectedY = expectedHoursByKey[ds.correlationBreakdownKey];
            assert.ok(typeof expectedY === 'number',
                `unexpected breakdown key ${ds.correlationBreakdownKey}`);
            const points = runtimePoints(ds);
            assert.equal(points.length, 1,
                `${aggregation} breakdown dataset ${ds.label} should have one bucket`);
            assert.equal(points[0][0], bucketX,
                `${aggregation} breakdown dataset ${ds.label} should sit in the shared bucket`);
            close(points[0][1], expectedY,
                `${aggregation} ${ds.label} should be recorded seconds / 3600`);
        }
    }
});

test('correlation chart exposes secondary weather/humidity only via context and tooltip callbacks', () => {
    const t = Date.parse('2025-01-01T00:00:00Z');
    const { viewer } = makeViewer();
    const records = [
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC',
            outdoor_humidity: 60, weather_humidity: 55, weather_temp: 8,
        }),
    ];

    const { chart } = createCorrelationChartFor(viewer, records, { aggregation: '15min' });
    const secondary = chart.$secondaryWeatherSeries || chart.config.options.$secondaryWeatherSeries;
    assert.ok(Array.isArray(secondary), 'secondary weather series should be exposed on the chart');
    assert.deepEqual(Array.from(secondary, (series) => series.key), [
        'outdoorHumidity', 'weatherHumidity', 'weatherTemp',
    ], 'secondary context should include only the supplied humidity/weather fields');
    for (const series of secondary) {
        assert.equal(series.secondary, true);
        const plainPoints = toPlainData(Array.from(series.points, (p) => [
            p.x instanceof Date ? p.x.getTime() : p.x,
            p.y,
        ]));
        assert.deepEqual(plainPoints,
            [[t, series.key === 'outdoorHumidity' ? 60 : (series.key === 'weatherHumidity' ? 55 : 8)]]);
    }

    const labels = Array.from(chart.config.data.datasets, (ds) => ds.label);
    assert.equal(labels.some((label) => /Humidity|Weather/i.test(label)), false,
        'secondary weather must never become a visible dataset');
    assert.equal(chart.config.data.datasets.some((ds) => ds && (ds.secondary || ds.yAxisID === 'y2')), false,
        'no dataset should be attached to the secondary axis');
    const scales = chart.config.options.scales;
    assert.equal(scales.y2.display, false,
        'the secondary y2 axis must stay hidden by default');
    for (const [key, scale] of Object.entries(scales)) {
        if (scale && scale.title && /Secondary Weather/i.test(String(scale.title.text || ''))) {
            assert.equal(scale.display, false, `${key} secondary axis must not be visible by default`);
        }
    }

    const afterBody = chart.config.options.plugins.tooltip.callbacks.afterBody;
    assert.equal(typeof afterBody, 'function', 'tooltip afterBody callback should be installed');
    const lines = Array.from(afterBody([{ parsed: { x: t } }]));
    assert.ok(lines.includes('Outdoor Humidity: 60%'),
        'tooltip should surface hovered outdoor humidity context');
    assert.ok(lines.includes('Weather Humidity: 55%'),
        'tooltip should surface hovered weather humidity context');
    assert.ok(lines.includes('Weather Temperature: 8\u00b0'),
        'tooltip should surface hovered weather temperature context');

    // weather_humidity must never be synthesized from outdoor_humidity.
    const { viewer: viewerNoWeather } = makeViewer();
    const { chart: noWeatherChart } = createCorrelationChartFor(viewerNoWeather, [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC', outdoor_humidity: 60 }),
    ], { aggregation: '15min' });
    const noWeatherSecondary = noWeatherChart.$secondaryWeatherSeries
        || noWeatherChart.config.options.$secondaryWeatherSeries;
    assert.deepEqual(Array.from(noWeatherSecondary, (series) => series.key), ['outdoorHumidity'],
        'weather_humidity must never appear when no record supplies it');
    const noWeatherLines = Array.from(
        noWeatherChart.config.options.plugins.tooltip.callbacks.afterBody([{ parsed: { x: t } }]));
    assert.equal(noWeatherLines.some((line) => /Weather Humidity/.test(line)), false,
        'tooltip must not fabricate a weather-humidity line');
    assert.equal(Array.from(noWeatherChart.config.data.datasets, (ds) => ds.label)
        .some((label) => /Humidity|Weather/i.test(label)), false,
    'no weather dataset should appear without source weather fields');
});

test('correlation chart clips ranges, preserves exact snapshot marker provenance, and keeps one shared five-family legend', () => {
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T12:00:00Z', time_zone: 'UTC' }),
    ];
    const RANGE_START = Date.parse('2025-01-01T00:00:00Z');
    const RANGE_END = Date.parse('2025-01-01T06:00:00Z');
    const HOLD = Date.parse('2025-01-01T00:30:00Z');
    const ECO = Date.parse('2025-01-01T02:00:00Z');
    const UTILITY = Date.parse('2025-01-01T04:00:00Z');
    const PRECOND = Date.parse('2025-01-01T06:00:00Z');
    const APP = Date.parse('2025-01-01T05:00:00Z');
    const traitSnapshots = {
        scheduleHoldSettings: makeTraitSnapshotBucket('scheduleHoldSettings', HOLD, {
            holdTarget: 21, initiatedBy: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        }),
        ecoModeState: makeTraitSnapshotBucket('ecoModeState', ECO, {
            mode: 'ECO', displayState: 'Eco', changeReason: 'ECO_MODE_CHANGE_REASON_MANUAL',
        }),
        seasonalSavingsAction: makeTraitSnapshotBucket('seasonalSavingsAction', UTILITY, {
            scheduleMode: 'seasonal',
        }),
        preconditioning: makeTraitSnapshotBucket('preconditioning', PRECOND, { state: 'active' }),
    };
    const presenceEvents = [
        { timestampMs: APP, source: 'app', structureMode: 'home', field: 'setpoint' },
    ];

    const { viewer } = makeViewer();
    const { chart } = createCorrelationChartFor(viewer, records, {
        aggregation: '15min',
        range: { startMs: RANGE_START, endMs: RANGE_END },
        traitSnapshots,
        presenceEvents,
        buildRealTraitContext: true,
    });

    // Range clipping applies to the visible datasets.
    for (const label of [
        'Outdoor Temperature', 'Total HVAC Runtime (minutes)',
        'Cooling Time (minutes)', 'Heating Time (minutes)',
    ]) {
        const pts = runtimePoints(findDatasetByLabel(chart, label));
        assert.ok(pts.length > 0, `${label} should retain in-range points`);
        for (const [x] of pts) {
            assert.ok(x >= RANGE_START && x <= RANGE_END,
                `${label} point at ${new Date(x).toISOString()} must stay inside the active range`);
        }
        assert.equal(pts.some(([x]) => x === Date.parse('2025-01-01T12:00:00Z')), false,
            `${label} must drop the out-of-range 12:00Z point`);
    }

    // Derived comfort series (when present) carry only in-range finite points.
    const comfort = chart.$comfortContext || chart.config.options.$comfortContext;
    if (comfort && Array.isArray(comfort.series)) {
        for (const series of comfort.series) {
            assert.equal(series.derived, true);
            assert.ok(series.points.length > 0, `${series.key} derived series should carry points`);
            for (const point of series.points) {
                const x = point.x instanceof Date ? point.x.getTime() : point.x;
                assert.ok(x >= RANGE_START && x <= RANGE_END,
                    `${series.key} point at ${new Date(x).toISOString()} must stay inside the range`);
                assert.equal(typeof point.y, 'number');
                assert.equal(Number.isFinite(point.y), true,
                    `${series.key} derived values must be finite existing values`);
            }
        }
    }
    const derivedDatasets = chart.config.data.datasets.filter((ds) => ds && ds.correlationDerived);
    for (const ds of derivedDatasets) {
        assert.equal(ds.hidden, true, `${ds.label} should be hidden by default`);
        assert.equal(ds.label.startsWith('Derived '), true);
        for (const [x, y] of runtimePoints(ds)) {
            assert.ok(x >= RANGE_START && x <= RANGE_END,
                `${ds.label} point at ${new Date(x).toISOString()} must stay inside the range`);
            assert.equal(Number.isFinite(y), true,
                `${ds.label} values must be finite existing values`);
        }
    }

    const markers = drawCorrelationMarkers(chart);
    const byKind = new Map(markers.map((m) => [m.kind, m]));
    assert.deepEqual(Array.from(byKind.keys()).sort(), [
        'app_notification', 'eco_snapshot', 'preconditioning_snapshot',
        'schedule_hold', 'utility_seasonal_savings',
    ], 'all five event families should be present for their recorded timestamps');
    const expectSnapshotMarker = (kind, ms, label) => {
        const marker = byKind.get(kind);
        assert.ok(marker, `${kind} marker should be emitted`);
        assert.equal(marker.timestampMs, ms, `${kind} marker must keep its exact recorded timestamp`);
        assert.equal(marker.timestamp, new Date(ms).toISOString());
        assert.equal(marker.provenance, 'trait snapshot (latest)');
        assert.equal(marker.source, 'latest snapshot');
        assert.equal(marker.label, label);
    };
    expectSnapshotMarker('schedule_hold', HOLD, 'Schedule hold (latest snapshot)');
    expectSnapshotMarker('eco_snapshot', ECO, 'Eco mode snapshot (latest snapshot)');
    expectSnapshotMarker('preconditioning_snapshot', PRECOND, 'Preconditioning snapshot (latest snapshot)');
    expectSnapshotMarker('utility_seasonal_savings', UTILITY, 'Utility/seasonal savings (latest snapshot)');
    const app = byKind.get('app_notification');
    assert.equal(app.timestampMs, APP);
    assert.equal(app.provenance, 'app notification');

    const legend = chart.$correlationChartMarkerLegend
        || chart.config.options.$correlationChartMarkerLegend;
    assert.ok(Array.isArray(legend), 'one shared marker legend should be attached to the correlation chart');
    assert.deepEqual(Array.from(legend, (entry) => entry.kind), [
        'schedule_hold', 'utility_seasonal_savings', 'eco_snapshot',
        'preconditioning_snapshot', 'app_notification',
    ], 'the shared legend should list all five marker families');
    for (const entry of legend) {
        assert.equal(typeof entry.label, 'string');
        assert.ok(entry.label.length > 0);
    }

    // Narrower window: out-of-range snapshot and notification timestamps drop.
    const NARROW_START = Date.parse('2025-01-01T00:00:00Z');
    const NARROW_END = Date.parse('2025-01-01T03:00:00Z');
    const { viewer: narrowViewer } = makeViewer();
    const { chart: narrowChart } = createCorrelationChartFor(narrowViewer, records, {
        aggregation: '15min',
        range: { startMs: NARROW_START, endMs: NARROW_END },
        traitSnapshots,
        presenceEvents,
        buildRealTraitContext: true,
    });
    const narrowMarkers = drawCorrelationMarkers(narrowChart);
    assert.deepEqual(Array.from(narrowMarkers, (m) => m.kind).sort(), ['eco_snapshot', 'schedule_hold'],
        'out-of-range snapshot and notification timestamps must be dropped');
    for (const marker of narrowMarkers) {
        assert.ok(marker.timestampMs >= NARROW_START && marker.timestampMs <= NARROW_END,
            'remaining markers must sit inside the selected window at their recorded timestamps');
    }
});

test('correlation chart keeps equipment/fan/heat-pump/emergency-heat/power-management context as latest-snapshot notes only', () => {
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC' }),
    ];
    const T = Date.parse('2025-01-01T03:00:00Z');
    const traitSnapshots = {
        equipmentSettings: makeTraitSnapshotBucket('equipmentSettings', T, {
            equipmentType: 'heat_pump', capabilities: ['cooling', 'heating'],
        }),
        fanControl: makeTraitSnapshotBucket('fanControl', T, { state: 'off' }),
        heatPumpControl: makeTraitSnapshotBucket('heatPumpControl', T, { state: 'active' }),
        emergencyHeatSettings: makeTraitSnapshotBucket('emergencyHeatSettings', T, {
            enabled: false, state: 'off',
        }),
        powerManagementSettings: makeTraitSnapshotBucket('powerManagementSettings', T, {
            peakDemandEnabled: true, state: 'active',
        }),
    };

    const { viewer } = makeViewer();
    const { chart } = createCorrelationChartFor(viewer, records, {
        aggregation: '15min',
        traitSnapshots,
        buildRealTraitContext: true,
    });
    const notes = chart.$snapshotNotes || chart.config.options.$snapshotNotes;
    assert.ok(Array.isArray(notes), 'snapshot notes should be attached to the correlation chart');
    assert.deepEqual(Array.from(notes, (note) => note.key), [
        'equipment', 'fan', 'heatPump', 'emergencyHeat', 'powerManagement',
    ], 'all five available snapshot contexts should be emitted as notes');
    for (const note of notes) {
        assert.equal(note.source, 'latest snapshot');
        assert.equal(note.provenance, 'latest snapshot');
        assert.match(note.text, /latest snapshot/,
            'each note should be labeled as latest-snapshot context');
        assert.equal(note.text.startsWith(`${note.label} (latest snapshot)`), true,
            'note text should be prefixed by its labeled latest-snapshot heading');
    }
    assert.match(notes.find((n) => n.key === 'equipment').text, /heat_pump/);
    assert.match(notes.find((n) => n.key === 'fan').text, /state: off/);
    assert.match(notes.find((n) => n.key === 'heatPump').text, /state: active/);
    assert.match(notes.find((n) => n.key === 'emergencyHeat').text, /enabled: false/);
    assert.match(notes.find((n) => n.key === 'powerManagement').text, /peakDemandEnabled: true/);

    const labels = Array.from(chart.config.data.datasets, (ds) => ds.label);
    for (const note of notes) {
        assert.equal(labels.includes(note.text), false);
        assert.equal(labels.includes(note.label), false);
        assert.equal(labels.some((label) => label.includes(note.label)), false,
            `note label ${note.label} must not appear as a dataset label`);
    }
    assert.equal(labels.some((label) => /latest snapshot/i.test(label)), false,
        'no dataset label should be a latest-snapshot note');
    assert.equal(labels.some((label) =>
        /Equipment|Fan|Heat pump|Emergency heat|Power management/i.test(label)), false,
    'snapshot contexts must never become datasets on the correlation chart');

    // Unavailable traits produce no fabricated note text.
    const unavailableTs = Date.parse('2025-01-01T04:00:00Z');
    const unavailableSnapshots = {
        equipmentSettings: makeTraitSnapshotBucket('equipmentSettings', unavailableTs, {
            equipmentType: 'furnace',
        }),
        powerManagementSettings: {
            traitKey: 'powerManagementSettings',
            available: false,
            stale: true,
            logTime: unavailableTs,
            latest: {
                traitKey: 'powerManagementSettings',
                sourcePath: 'powerManagementSettings.json',
                payload: { peakDemandEnabled: true, state: 'secret-unavailable-state' },
                logTime: unavailableTs,
                available: false,
                stale: true,
            },
        },
    };
    const { viewer: viewer2 } = makeViewer();
    const { chart: chart2 } = createCorrelationChartFor(viewer2, records, {
        aggregation: '15min',
        traitSnapshots: unavailableSnapshots,
        buildRealTraitContext: true,
    });
    const notes2 = chart2.$snapshotNotes || chart2.config.options.$snapshotNotes;
    assert.deepEqual(Array.from(notes2, (note) => note.key), ['equipment'],
        'unavailable traits must not fabricate notes');
    const serializedNotes = JSON.stringify(notes2);
    assert.equal(serializedNotes.includes('secret-unavailable-state'), false,
        'unavailable trait payload text must never leak into notes');
    assert.equal(serializedNotes.includes('Power management'), false,
        'an unavailable power-management trait must produce no note text');
    assert.equal(Array.from(chart2.config.data.datasets, (ds) => ds.label).some((label) =>
        /Equipment|Fan|Heat pump|Emergency heat|Power management/i.test(label)), false,
    'unavailable snapshot traits must never appear as datasets');
});

/* ------------------------------------------------------------------ */
/* Cross-chart compatibility regressions (humidity/runtime/correlation) */
/* ------------------------------------------------------------------ */

/** Capture the real overlay bags passed to createTraitContextOverlayPlugin. */
function collectOverlayBags(viewer, run) {
    const bags = [];
    const original = viewer.createTraitContextOverlayPlugin;
    viewer.createTraitContextOverlayPlugin = function captureOverlayBag(overlays) {
        bags.push(overlays);
        return original.call(viewer, overlays);
    };
    try {
        const result = run();
        return { bags, result };
    } finally {
        viewer.createTraitContextOverlayPlugin = original;
    }
}

/** Records carrying every breakdown field used by the compatibility checks. */
function makeCompatBreakdownRecords() {
    return [
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC',
            heat_stage1_time: 300, cool_stage2_time: 180, aux_heat_time: 60,
            fan_time: 240, airwave_time: 30,
        }),
        makeRecord({
            interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC',
            heat_stage1_time: 120, cool_stage2_time: 60, aux_heat_time: 0,
            fan_time: 0, airwave_time: 15,
        }),
    ];
}

/** One shared five-family trait context built through the real pipeline. */
function makeCompatTraitFixture() {
    const HOLD = Date.parse('2025-01-01T00:30:00Z');
    const ECO = Date.parse('2025-01-01T02:00:00Z');
    const UTILITY = Date.parse('2025-01-01T04:00:00Z');
    const PRECOND = Date.parse('2025-01-01T06:00:00Z');
    const APP = Date.parse('2025-01-01T08:00:00Z');
    const traitSnapshots = {
        scheduleHoldSettings: makeTraitSnapshotBucket('scheduleHoldSettings', HOLD, {
            holdTarget: 21, initiatedBy: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        }),
        ecoModeState: makeTraitSnapshotBucket('ecoModeState', ECO, {
            mode: 'ECO', displayState: 'Eco', changeReason: 'ECO_MODE_CHANGE_REASON_MANUAL',
        }),
        seasonalSavingsAction: makeTraitSnapshotBucket('seasonalSavingsAction', UTILITY, {
            scheduleMode: 'seasonal',
        }),
        preconditioning: makeTraitSnapshotBucket('preconditioning', PRECOND, { state: 'active' }),
    };
    const presenceEvents = [
        { timestampMs: APP, source: 'app', structureMode: 'home', field: 'setpoint' },
    ];
    const { viewer: contextViewer } = makeViewer();
    contextViewer.traitSnapshots = traitSnapshots;
    const traitContext = contextViewer.getCurrentTraitContext();
    return { traitSnapshots, presenceEvents, traitContext };
}

test('cross-chart compatibility: runtime and correlation charts share one event-marker legend matching the authoritative helper', () => {
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T12:00:00Z', time_zone: 'UTC' }),
    ];
    const { presenceEvents, traitContext } = makeCompatTraitFixture();

    const { viewer: runtimeViewer } = makeViewer();
    const { chart: runtimeChart } = createRuntimeChartFor(runtimeViewer, records, {
        aggregation: '15min',
        traitContext,
        presenceEvents,
    });
    const runtimeLegend = runtimeChart.$runtimeChartMarkerLegend
        || runtimeChart.config.options.$runtimeChartMarkerLegend;
    assert.ok(Array.isArray(runtimeLegend),
        'the runtime chart should carry the shared event-marker legend');

    const { viewer: correlationViewer } = makeViewer();
    const { chart: correlationChart } = createCorrelationChartFor(correlationViewer, records, {
        aggregation: '15min',
        traitContext,
        presenceEvents,
    });
    const correlationLegend = correlationChart.$correlationChartMarkerLegend
        || correlationChart.config.options.$correlationChartMarkerLegend;
    assert.ok(Array.isArray(correlationLegend),
        'the correlation chart should carry the shared event-marker legend');

    const expectedKinds = [
        'schedule_hold', 'utility_seasonal_savings', 'eco_snapshot',
        'preconditioning_snapshot', 'app_notification',
    ];
    assert.deepEqual(Array.from(runtimeLegend, (entry) => entry.kind), expectedKinds,
        'the runtime legend should list the five families in the shared order');
    assert.deepEqual(Array.from(correlationLegend, (entry) => entry.kind), expectedKinds,
        'the correlation legend should list the five families in the shared order');
    const plainLegend = (legend) => JSON.parse(JSON.stringify(Array.from(legend)));
    assert.deepEqual(plainLegend(runtimeLegend), plainLegend(correlationLegend),
        'runtime and correlation charts must expose the exact same marker legend');

    const authoritativeExtras = Object.assign({}, runtimeViewer.chartExtras, {
        traitContext,
        presenceEvents,
        presenceSpans: [],
    });
    const authoritative = runtimeViewer.getPresenceUtils()
        .buildRuntimeChartEventMarkers(authoritativeExtras, traitContext, {});
    assert.ok(authoritative && authoritative.legend && Array.isArray(authoritative.legend.entries),
        'the authoritative helper should return legend.entries');
    assert.deepEqual(plainLegend(runtimeLegend), plainLegend(authoritative.legend.entries),
        'the runtime legend must be deep-equal to the authoritative helper entries');
    assert.deepEqual(plainLegend(correlationLegend), plainLegend(authoritative.legend.entries),
        'the correlation legend must be deep-equal to the authoritative helper entries');
    for (const entry of runtimeLegend) {
        assert.equal(typeof entry.label, 'string');
        assert.ok(entry.label.length > 0);
    }
});

test('cross-chart compatibility: humidity, runtime and correlation charts share one Eco overlay shape and label', () => {
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC' }),
    ];
    const { presenceEvents, traitContext } = makeCompatTraitFixture();

    const { viewer: humidityViewer } = makeViewer();
    const humidityResult = createHumidityChartFor(humidityViewer, records, { traitContext });
    assert.ok(humidityResult.capturedOverlays.length >= 1,
        'the humidity chart should install a trait-context overlay plugin for the Eco context');
    const humidityEco = humidityResult.capturedOverlays[0].ecoOverlay;
    assert.ok(humidityEco && typeof humidityEco === 'object',
        'the humidity overlay bag should carry the shared Eco overlay');

    const { viewer: runtimeViewer } = makeViewer();
    const runtimeCapture = collectOverlayBags(runtimeViewer, () => createRuntimeChartFor(runtimeViewer, records, {
        aggregation: '15min',
        traitContext,
        presenceEvents,
    }));
    const runtimeEco = runtimeCapture.bags.find((bag) => bag && bag.ecoOverlay);
    assert.ok(runtimeEco, 'the runtime chart should receive an Eco overlay bag');

    const { viewer: correlationViewer } = makeViewer();
    const correlationCapture = collectOverlayBags(correlationViewer, () =>
        createCorrelationChartFor(correlationViewer, records, {
            aggregation: '15min',
            traitContext,
            presenceEvents,
        }));
    const correlationEco = correlationCapture.bags.find((bag) => bag && bag.ecoOverlay);
    assert.ok(correlationEco, 'the correlation chart should receive an Eco overlay bag');

    const humidityOverlay = humidityEco;
    const runtimeOverlay = runtimeEco.ecoOverlay;
    const correlationOverlay = correlationEco.ecoOverlay;
    const plainEco = (overlay) => JSON.parse(JSON.stringify(overlay));
    assert.ok(humidityOverlay && runtimeOverlay && correlationOverlay,
        'all three charts should expose the Eco overlay object');
    assert.equal(humidityOverlay.label, 'Eco (latest snapshot)');
    assert.equal(runtimeOverlay.label, humidityOverlay.label,
        'runtime and humidity charts must use the same Eco overlay label');
    assert.equal(correlationOverlay.label, humidityOverlay.label,
        'correlation and humidity charts must use the same Eco overlay label');
    assert.deepEqual(Object.keys(runtimeOverlay).sort(), Object.keys(humidityOverlay).sort(),
        'runtime and humidity Eco overlays must share one object shape');
    assert.deepEqual(Object.keys(correlationOverlay).sort(), Object.keys(humidityOverlay).sort(),
        'correlation and humidity Eco overlays must share one object shape');
    assert.deepEqual(plainEco(runtimeOverlay), plainEco(humidityOverlay),
        'runtime and humidity Eco overlays should be identical for the same trait context');
    assert.deepEqual(plainEco(correlationOverlay), plainEco(humidityOverlay),
        'correlation and humidity Eco overlays should be identical for the same trait context');
});

test('cross-chart compatibility: breakdown dataset labels and keys come from the shared breakdown key lists', () => {
    const records = makeCompatBreakdownRecords();
    const { viewer: runtimeViewer } = makeViewer();
    const utils = runtimeViewer.getPresenceUtils();
    const runtimeKeys = Array.from(utils.RUNTIME_BREAKDOWN_KEYS, (entry) => entry.key);
    const runtimeLabelsByKey = new Map(
        Array.from(utils.RUNTIME_BREAKDOWN_KEYS, (entry) => [entry.key, entry.label]));
    const optionalKeys = Array.from(utils.CORRELATION_OPTIONAL_BREAKDOWN_KEYS,
        (entry) => entry.key);
    const optionalLabelsByKey = new Map(Array.from(utils.CORRELATION_OPTIONAL_BREAKDOWN_KEYS,
        (entry) => [entry.key, entry.label]));
    const suppliedKeys = [
        'heatStage1Time', 'coolStage2Time', 'auxHeatTime', 'fanTime', 'airwaveTime',
    ];

    const { chart: runtimeChart } = createRuntimeChartFor(runtimeViewer, records,
        { aggregation: '15min' });
    const runtimeDatasets = Array.from(runtimeChart.config.data.datasets);
    const runtimeBreakdown = runtimeDatasets.filter((ds) => ds && ds.breakdown);
    assert.equal(runtimeBreakdown.length, suppliedKeys.length,
        'the runtime chart should emit one breakdown dataset per supplied field');
    const runtimeBreakdownKeys = [];
    for (const ds of runtimeBreakdown) {
        assert.ok(runtimeKeys.includes(ds.breakdownKey),
            `${ds.breakdownKey} must come from RUNTIME_BREAKDOWN_KEYS`);
        const expectedLabel = runtimeLabelsByKey.get(ds.breakdownKey);
        assert.equal(ds.label, `${expectedLabel} (minutes)`,
            `${ds.label} must be the shared key-list label (minutes in 15min mode)`);
        runtimeBreakdownKeys.push(ds.breakdownKey);
    }
    assert.deepEqual(runtimeBreakdownKeys, suppliedKeys,
        'runtime breakdown datasets should follow the shared key-list order');
    for (const ds of runtimeDatasets) {
        if (ds && ds.breakdown) continue;
        assert.equal(ds.label === 'Cooling Time (minutes)' || ds.label === 'Heating Time (minutes)',
            true, `runtime base dataset ${ds.label} should be a total dataset`);
    }

    const { viewer: correlationViewer } = makeViewer();
    const { chart: correlationChart } = createCorrelationChartFor(correlationViewer, records,
        { aggregation: '15min' });
    const correlationDatasets = Array.from(correlationChart.config.data.datasets);
    const correlationBreakdown = correlationDatasets.filter((ds) => ds && ds.correlationBreakdown);
    const correlationBreakdownKeys = Array.from(correlationBreakdown,
        (ds) => ds.correlationBreakdownKey);
    assert.deepEqual(correlationBreakdownKeys, suppliedKeys,
        'correlation breakdown datasets should use the shared supplied keys in order');
    for (const ds of correlationBreakdown) {
        assert.ok(runtimeKeys.includes(ds.correlationBreakdownKey),
            `${ds.correlationBreakdownKey} must come from RUNTIME_BREAKDOWN_KEYS`);
        assert.ok(correlationBreakdownKeys.every((key) => runtimeKeys.includes(key)),
            'correlation breakdown keys must be a subset of the runtime key list');
        assert.ok(optionalKeys.includes(ds.correlationBreakdownKey),
            `${ds.correlationBreakdownKey} must come from CORRELATION_OPTIONAL_BREAKDOWN_KEYS`);
        assert.equal(optionalLabelsByKey.get(ds.correlationBreakdownKey),
            runtimeLabelsByKey.get(ds.correlationBreakdownKey),
            'shared key lists must agree on the breakdown label');
        assert.equal(ds.label,
            `${optionalLabelsByKey.get(ds.correlationBreakdownKey)} (minutes)`,
            `${ds.label} must be the shared key-list label (minutes in 15min mode)`);
    }
    const expectedOptionalSupplied = suppliedKeys.filter((key) => optionalKeys.includes(key));
    assert.deepEqual(correlationBreakdownKeys, expectedOptionalSupplied,
        'correlation breakdown keys should match CORRELATION_OPTIONAL_BREAKDOWN_KEYS for the supplied fields');
    const breakdownLabelPattern = /Heat Stage|Cool Stage|Aux Heat|Emergency Heat|Alt Heat|Fan|Airwave|Off Mode|Heat\/Cool Mode|Heat Mode|Cool Mode/;
    for (const ds of correlationDatasets) {
        if (ds && ds.correlationBreakdown) continue;
        assert.equal(breakdownLabelPattern.test(ds.label), false,
            `correlation dataset ${ds.label} must not invent a breakdown label outside the shared list`);
    }
    for (const ds of runtimeDatasets) {
        if (ds && ds.breakdown) continue;
        assert.equal(breakdownLabelPattern.test(ds.label), false,
            `runtime dataset ${ds.label} must not invent a breakdown label outside the shared list`);
    }
});

test('cross-chart compatibility: runtime and correlation charts agree numerically for identical records and aggregation units', () => {
    const records = makeCompatBreakdownRecords();
    const close = (actual, expected, message) => {
        assert.ok(Math.abs(actual - expected) < 1e-9, `${message} (got ${actual}, want ${expected})`);
    };
    const pointsByX = (dataset) => new Map(runtimePoints(dataset));

    for (const aggregation of ['15min', 'hourly', 'daily']) {
        const suffix = aggregation === '15min' ? 'minutes' : 'hours';
        const divisor = aggregation === '15min' ? 60 : 3600;
        const expectedCool = records.map((r) => r.cooling_time / divisor);
        const expectedHeat = records.map((r) => r.heating_time / divisor);

        const { viewer: runtimeViewer } = makeViewer();
        const { chart: runtimeChart } = createRuntimeChartFor(runtimeViewer, records,
            { aggregation });
        const runtimeCool = pointsByX(findDatasetByLabel(runtimeChart,
            `Cooling Time (${suffix})`));
        const runtimeHeat = pointsByX(findDatasetByLabel(runtimeChart,
            `Heating Time (${suffix})`));
        assert.ok(runtimeCool.size > 0 && runtimeHeat.size > 0,
            `${aggregation} runtime chart should emit cooling and heating totals`);

        const { viewer: correlationViewer } = makeViewer();
        const { chart: correlationChart } = createCorrelationChartFor(correlationViewer, records,
            { aggregation });
        const correlationCool = pointsByX(findDatasetByLabel(correlationChart,
            `Cooling Time (${suffix})`));
        const correlationHeat = pointsByX(findDatasetByLabel(correlationChart,
            `Heating Time (${suffix})`));
        const correlationTotal = pointsByX(findDatasetByLabel(correlationChart,
            `Total HVAC Runtime (${suffix})`));
        assert.ok(correlationCool.size > 0 && correlationHeat.size > 0 &&
            correlationTotal.size > 0,
        `${aggregation} correlation chart should emit cooling, heating and total totals`);
        assert.equal(correlationTotal.size, correlationCool.size,
            `${aggregation} total HVAC runtime should share the cooling/heating buckets`);

        const sumCool = Array.from(runtimeCool.values(), (y) => y)
            .reduce((acc, y) => acc + y, 0);
        const sumHeat = Array.from(runtimeHeat.values(), (y) => y)
            .reduce((acc, y) => acc + y, 0);
        if (aggregation === '15min') {
            close(sumCool, expectedCool.reduce((a, b) => a + b, 0),
                '15min runtime cooling should be recorded seconds / 60');
            close(sumHeat, expectedHeat.reduce((a, b) => a + b, 0),
                '15min runtime heating should be recorded seconds / 60');
        } else {
            close(sumCool, expectedCool.reduce((a, b) => a + b, 0),
                `${aggregation} runtime cooling should be recorded seconds / 3600`);
            close(sumHeat, expectedHeat.reduce((a, b) => a + b, 0),
                `${aggregation} runtime heating should be recorded seconds / 3600`);
        }

        assert.equal(correlationCool.size, runtimeCool.size,
            `${aggregation} runtime and correlation cooling should share bucket count`);
        for (const [x, runtimeY] of runtimeCool) {
            assert.ok(correlationCool.has(x),
                `${aggregation} correlation cooling should have the same bucket at ${x}`);
            close(correlationCool.get(x), runtimeY,
                `${aggregation} cooling values should agree between runtime and correlation charts`);
        }
        for (const [x, runtimeY] of runtimeHeat) {
            assert.ok(correlationHeat.has(x),
                `${aggregation} correlation heating should have the same bucket at ${x}`);
            close(correlationHeat.get(x), runtimeY,
                `${aggregation} heating values should agree between runtime and correlation charts`);
        }
        for (const [x, totalY] of correlationTotal) {
            close(totalY, correlationCool.get(x) + correlationHeat.get(x),
                `${aggregation} Total HVAC Runtime should equal cooling + heating in the shared unit`);
        }
    }
});

test('cross-chart compatibility: legacy records keep original base payloads on humidity, runtime and correlation charts', () => {
    const legacyRecords = [
        makeRecord({
            interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC',
            indoor_humidity: 45, outdoor_humidity: undefined, weather_humidity: undefined,
        }),
        makeRecord({
            interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC',
            indoor_humidity: 47, outdoor_humidity: undefined, weather_humidity: undefined,
        }),
    ];
    const assertNoFabricatedZeroPoints = (chart, name) => {
        for (const ds of chart.config.data.datasets) {
            const data = Array.isArray(ds.data) ? ds.data : [];
            assert.ok(Array.isArray(ds.data), `${name} dataset ${ds.label} should carry a data array`);
            for (const point of data) {
                assert.notEqual(point && point.y, 0,
                    `${name} dataset ${ds.label} must not fabricate zero points from missing fields`);
            }
        }
    };

    const { viewer: humidityViewer } = makeViewer();
    const { chart: humidityChart, capturedOverlays } = createHumidityChartFor(humidityViewer,
        legacyRecords);
    const humidityLabels = Array.from(humidityChart.config.data.datasets, (ds) => ds.label);
    assert.deepEqual(humidityLabels, ['Indoor Humidity', 'Outdoor Humidity'],
        'legacy records should keep exactly the original humidity base datasets');
    assert.equal(capturedOverlays.length, 0,
        'legacy humidity records with no trait snapshots should install no overlays');
    assertNoFabricatedZeroPoints(humidityChart, 'humidity');

    const { viewer: runtimeViewer } = makeViewer();
    const { chart: runtimeChart } = createRuntimeChartFor(runtimeViewer, legacyRecords,
        { aggregation: '15min' });
    const runtimeLabels = Array.from(runtimeChart.config.data.datasets, (ds) => ds.label);
    assert.deepEqual(runtimeLabels, ['Cooling Time (minutes)', 'Heating Time (minutes)'],
        'legacy records should keep exactly the two runtime total datasets');
    assertNoFabricatedZeroPoints(runtimeChart, 'runtime');

    const { viewer: correlationViewer } = makeViewer();
    const { chart: correlationChart } = createCorrelationChartFor(correlationViewer,
        legacyRecords, { aggregation: '15min' });
    const correlationLabels = Array.from(correlationChart.config.data.datasets, (ds) => ds.label);
    assert.deepEqual(correlationLabels.slice(0, 4), [
        'Outdoor Temperature',
        'Total HVAC Runtime (minutes)',
        'Cooling Time (minutes)',
        'Heating Time (minutes)',
    ], 'legacy records should keep the correlation base datasets in their original order');
    assert.equal(correlationLabels.some((label) => /Heat Stage|Cool Stage|Aux Heat|Emergency Heat|Alt Heat|Fan|Airwave|Off Mode/.test(label)),
        false, 'no breakdown dataset should be fabricated for legacy records');
    assert.equal(correlationChart.config.data.datasets.some((ds) =>
        ds && (ds.correlationBreakdown || ds.correlationBreakdownKey || ds.secondary)), false,
    'no legacy dataset should be flagged as a breakdown or secondary series');
    const secondary = correlationChart.$secondaryWeatherSeries
        || correlationChart.config.options.$secondaryWeatherSeries;
    assert.ok(Array.isArray(secondary), 'secondary weather context should be an array');
    assert.equal(secondary.length, 0,
        'legacy records without weather_humidity should expose no secondary weather series');
    assertNoFabricatedZeroPoints(correlationChart, 'correlation');
});

/* ------------------------------------------------------------------ */
/* Eco band regression coverage (range-clipped, provenance-labeled)    */
/* ------------------------------------------------------------------ */

const ECO_BAND_FILL = 'rgba(142, 68, 173, 0.14)';
const AWAY_SHADING_FILLS = [
    'rgba(230, 126, 34, 0.14)',
    'rgba(102, 126, 234, 0.12)',
    'rgba(155, 89, 182, 0.14)',
    'rgba(120, 120, 128, 0.14)',
];

/** Recording context that also tracks fillStyle per fillRect/fillText. */
function makeBandRecordingTarget(rangeStart, rangeEnd) {
    const base = makeRecordingCtx();
    const recorded = { rects: [], labels: [] };
    let currentFillStyle = '';
    Object.defineProperty(base, 'fillStyle', {
        get: () => currentFillStyle,
        set: (value) => { currentFillStyle = value; },
        enumerable: true,
        configurable: true,
    });
    const originalFillRect = base.fillRect;
    base.fillRect = function (x, y, w, h) {
        originalFillRect.call(base, x, y, w, h);
        recorded.rects.push({ x, y, w, h, fillStyle: currentFillStyle });
    };
    base.fillText = function (text, x, y) {
        recorded.labels.push({ text, x, y, fillStyle: currentFillStyle });
    };
    const target = {
        ctx: base,
        chartArea: { left: 0, right: 400, top: 0, bottom: 200 },
        scales: {
            x: {
                min: rangeStart,
                max: rangeEnd,
                getPixelForValue: (ms) => ((ms - rangeStart) / (rangeEnd - rangeStart)) * 400,
            },
            y: { getPixelForValue: () => 100 },
        },
        recorded,
        fills: base.fills,
        strokes: base.strokes,
        calls: base.calls,
    };
    return target;
}

function makeEcoBandRecords() {
    return [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T12:00:00Z', time_zone: 'UTC' }),
    ];
}

function makeEcoBandFixture() {
    const ECO_START = Date.parse('2025-01-01T02:00:00Z');
    const ECO_END = Date.parse('2025-01-01T08:00:00Z');
    // Recorded explicit Eco evidence at start and a non-Eco boundary at end;
    // the structure mode stays HOME throughout, so no away span is created.
    const presenceEvents = [
        {
            timestampMs: ECO_START,
            timestamp: new Date(ECO_START).toISOString(),
            source: 'structuremode',
            structureMode: 'home',
            changeReason: 'ECO',
        },
        {
            timestampMs: ECO_END,
            timestamp: new Date(ECO_END).toISOString(),
            source: 'structuremode',
            structureMode: 'home',
            changeReason: 'SCHEDULE',
        },
    ];
    const traitSnapshots = {
        ecoModeState: makeTraitSnapshotBucket('ecoModeState', ECO_START, {
            mode: 'ECO',
            displayState: 'Eco',
            changeReason: 'ECO',
        }),
    };
    const { viewer: contextViewer } = makeViewer();
    contextViewer.traitSnapshots = traitSnapshots;
    const traitContext = contextViewer.getCurrentTraitContext();
    return {
        ECO_START,
        ECO_END,
        presenceEvents,
        traitSnapshots,
        traitContext,
        records: makeEcoBandRecords(),
    };
}

/**
 * Drive one of the three real charts with Eco evidence seeded on the viewer's
 * recorded event lists (the same source production forwards). No helper
 * methods are wrapped and no events are injected through helper options.
 */
function runEcoChart(kind, fixture, range) {
    const { viewer } = makeViewer();
    // Recorded Eco boundary evidence lives on the viewer, as in production.
    viewer.presenceEvents = fixture.presenceEvents.slice();
    viewer.structureEvents = [];
    const optionsBase = {
        range,
        traitContext: fixture.traitContext,
        traitSnapshots: fixture.traitSnapshots,
    };
    if (kind === 'humidity') {
        const result = createHumidityChartFor(viewer, fixture.records, optionsBase);
        return {
            chart: result.chart,
            overlayBag: result.capturedOverlays[0] || null,
            utils: viewer.getPresenceUtils(),
        };
    }
    const runChart = () => (kind === 'runtime'
        ? createRuntimeChartFor(viewer, fixture.records, Object.assign({
            aggregation: '15min',
            presenceSpans: [],
        }, optionsBase))
        : createCorrelationChartFor(viewer, fixture.records, Object.assign({
            aggregation: '15min',
            presenceSpans: [],
        }, optionsBase)));
    const capture = collectOverlayBags(viewer, runChart);
    const bag = capture.bags.find((candidate) => candidate && candidate.ecoOverlay)
        || capture.bags.find((candidate) => candidate && Array.isArray(candidate.ecoBands))
        || null;
    return {
        chart: capture.result.chart,
        overlayBag: bag,
        utils: viewer.getPresenceUtils(),
    };
}

function drawTraitOverlays(chart, rangeStart, rangeEnd) {
    const plugins = Array.from((chart && chart.config && chart.config.plugins) || []);
    const plugin = plugins.find((p) => p && p.id === 'traitContextOverlays');
    assert.ok(plugin, 'the chart should carry the traitContextOverlays plugin');
    const target = makeBandRecordingTarget(rangeStart, rangeEnd);
    plugin.afterDraw(target);
    return target;
}

function expectedBandGeometry(band, rangeStart, rangeEnd) {
    const toPx = (ms) => ((ms - rangeStart) / (rangeEnd - rangeStart)) * 400;
    return { x: toPx(band.startMs), width: toPx(band.endMs) - toPx(band.startMs) };
}

test('Eco band: explicit recorded Eco interval while structure stays HOME paints a provenance-labeled band distinct from away shading on all three charts', () => {
    const fixture = makeEcoBandFixture();
    const rangeStart = Date.parse('2025-01-01T00:00:00Z');
    const rangeEnd = Date.parse('2025-01-01T12:00:00Z');
    const expectedBands = (() => {
        const { viewer } = makeViewer();
        return viewer.getPresenceUtils().buildEcoBands({
            presenceEvents: fixture.presenceEvents,
        }, { rangeStart, rangeEnd }).bands;
    })();
    assert.equal(expectedBands.length, 1,
        'the recorded Eco interval should produce exactly one band');
    assert.equal(expectedBands[0].startMs, fixture.ECO_START);
    assert.equal(expectedBands[0].endMs, fixture.ECO_END);
    assert.equal(expectedBands[0].provenance, 'exact_structuremode');
    assert.equal(expectedBands[0].label, 'Eco');
    const plainBands = (value) => JSON.parse(JSON.stringify(value));

    for (const kind of ['humidity', 'runtime', 'correlation']) {
        const run = runEcoChart(kind, fixture, { startMs: rangeStart, endMs: rangeEnd });
        assert.ok(run.overlayBag, `${kind} chart should receive an overlay bag`);
        assert.ok(Array.isArray(run.overlayBag.ecoBands) && run.overlayBag.ecoBands.length >= 1,
            `${kind} chart overlay bag should carry the derived Eco band`);
        assert.deepEqual(plainBands(run.overlayBag.ecoBands), plainBands(expectedBands),
            `${kind} chart ecoBands must be deep-equal to the shared helper output`);
        assert.equal(run.overlayBag.ecoBands.length, 1,
            `${kind} chart overlay bag should carry exactly one Eco band`);

        const target = drawTraitOverlays(run.chart, rangeStart, rangeEnd);
        const bandRects = target.recorded.rects.filter((rect) => rect.fillStyle === ECO_BAND_FILL);
        assert.equal(bandRects.length, 1,
            `${kind} chart should paint exactly one Eco band rectangle via fillRect`);
        const expectedGeometry = expectedBandGeometry(expectedBands[0], rangeStart, rangeEnd);
        const rect = bandRects[0];
        assert.ok(Math.abs(rect.x - expectedGeometry.x) < 1e-6,
            `${kind} Eco band x should match the band start pixel`);
        assert.ok(Math.abs(rect.w - expectedGeometry.width) < 1e-6,
            `${kind} Eco band width should match the band interval pixel width`);
        assert.ok(rect.x >= target.chartArea.left && rect.x + rect.w <= target.chartArea.right,
            `${kind} Eco band rectangle must lie inside chartArea`);
        assert.ok(rect.h === target.chartArea.bottom - target.chartArea.top,
            `${kind} Eco band rectangle should span the full chart height`);

        assert.ok(target.recorded.labels.some((label) =>
            label.text === 'Eco (exact_structuremode)' && label.fillStyle === '#8e44ad'),
        `${kind} chart should draw the Eco provenance label`);

        assert.equal(ECO_BAND_FILL === 'rgba(155, 89, 182, 0.14)', false,
            'Eco band fill must differ from the Eco-away presence shading fill');
        const awayRects = target.recorded.rects.filter((r) => AWAY_SHADING_FILLS.includes(r.fillStyle));
        assert.equal(awayRects.length, 0,
            `${kind} chart must not paint away-class presence shading while structure stays HOME`);
    }
});

test('Eco band: narrowing the range clamps painted band geometry to chartArea and excluding it removes the band', () => {
    const fixture = makeEcoBandFixture();
    const narrowStart = Date.parse('2025-01-01T01:00:00Z');
    const narrowEnd = Date.parse('2025-01-01T05:00:00Z');
    const excludeStart = Date.parse('2025-01-01T09:00:00Z');
    const excludeEnd = Date.parse('2025-01-01T12:00:00Z');

    for (const kind of ['humidity', 'runtime', 'correlation']) {
        const narrowed = runEcoChart(kind, fixture, { startMs: narrowStart, endMs: narrowEnd });
        const narrowedBands = (narrowed.overlayBag && narrowed.overlayBag.ecoBands) || [];
        assert.equal(narrowedBands.length, 1,
            `${kind} chart should keep the partially-overlapping Eco band`);
        assert.equal(narrowedBands[0].startMs, Date.parse('2025-01-01T02:00:00Z'),
            `${kind} band start should stay the recorded Eco boundary inside the range`);
        assert.equal(narrowedBands[0].endMs, narrowEnd,
            `${kind} band end should be clipped to the selected range end`);

        const target = drawTraitOverlays(narrowed.chart, narrowStart, narrowEnd);
        const bandRects = target.recorded.rects.filter((rect) => rect.fillStyle === ECO_BAND_FILL);
        assert.equal(bandRects.length, 1,
            `${kind} chart should paint the clipped Eco band rectangle`);
        const rect = bandRects[0];
        const expectedGeometry = expectedBandGeometry(narrowedBands[0], narrowStart, narrowEnd);
        assert.ok(rect.x >= target.chartArea.left && rect.x + rect.w <= target.chartArea.right,
            `${kind} clipped Eco band must stay inside chartArea`);
        assert.ok(Math.abs(rect.x - expectedGeometry.x) < 1e-6,
            `${kind} clipped Eco band x should match the clipped start pixel`);
        assert.ok(Math.abs(rect.w - expectedGeometry.width) < 1e-6,
            `${kind} clipped Eco band width should match the clipped interval width`);
        assert.ok(rect.w < 400, `${kind} clipped band should not span the full range width`);

        const excluded = runEcoChart(kind, fixture, { startMs: excludeStart, endMs: excludeEnd });
        const excludedBands = (excluded.overlayBag && excluded.overlayBag.ecoBands) || [];
        assert.equal(excludedBands.length, 0,
            `${kind} chart should derive no Eco bands when the range excludes the interval`);
        const excludedTarget = drawTraitOverlays(excluded.chart, excludeStart, excludeEnd);
        const excludedBandRects = excludedTarget.recorded.rects
            .filter((r) => r.fillStyle === ECO_BAND_FILL);
        assert.equal(excludedBandRects.length, 0,
            `${kind} chart should paint no band rectangle when the range excludes the interval`);
    }
});

test('Eco band: zooming strictly inside the Eco interval clips the band to the narrowed range and excluding it yields no band on all three charts', () => {
    const fixture = makeEcoBandFixture();
    const zoomStart = Date.parse('2025-01-01T02:30:00Z');
    const zoomEnd = Date.parse('2025-01-01T07:30:00Z');
    assert.ok(zoomStart > fixture.ECO_START && zoomEnd < fixture.ECO_END,
        'the zoom window should sit strictly inside the recorded Eco interval');

    const { viewer: helperViewer } = makeViewer();
    const expectedZoomBands = helperViewer.getPresenceUtils().buildEcoBands({
        presenceEvents: fixture.presenceEvents,
    }, { rangeStart: zoomStart, rangeEnd: zoomEnd }).bands;
    assert.equal(expectedZoomBands.length, 1,
        'the shared helper should clip the Eco interval to the zoom window');
    assert.equal(expectedZoomBands[0].startMs, zoomStart,
        'the clipped band start should equal the zoom window start');
    assert.equal(expectedZoomBands[0].endMs, zoomEnd,
        'the clipped band end should equal the zoom window end');

    const outsideStart = Date.parse('2025-01-01T08:30:00Z');
    const outsideEnd = Date.parse('2025-01-01T11:30:00Z');
    const plainBands = (value) => JSON.parse(JSON.stringify(value));

    for (const kind of ['humidity', 'runtime', 'correlation']) {
        const zoomed = runEcoChart(kind, fixture, { startMs: zoomStart, endMs: zoomEnd });
        assert.ok(zoomed.overlayBag, `${kind} chart should receive an overlay bag when zoomed into Eco`);
        assert.ok(Array.isArray(zoomed.overlayBag.ecoBands) && zoomed.overlayBag.ecoBands.length === 1,
            `${kind} chart should retain the Eco band when zoomed strictly inside the interval`);
        assert.deepEqual(plainBands(zoomed.overlayBag.ecoBands), plainBands(expectedZoomBands),
            `${kind} zoomed ecoBands must be deep-equal to the clipped helper output`);
        assert.equal(zoomed.overlayBag.ecoBands[0].startMs, zoomStart,
            `${kind} zoomed band start should be clipped to the selected range start`);
        assert.equal(zoomed.overlayBag.ecoBands[0].endMs, zoomEnd,
            `${kind} zoomed band end should be clipped to the selected range end`);

        const zoomTarget = drawTraitOverlays(zoomed.chart, zoomStart, zoomEnd);
        const zoomBandRects = zoomTarget.recorded.rects
            .filter((rect) => rect.fillStyle === ECO_BAND_FILL);
        assert.equal(zoomBandRects.length, 1,
            `${kind} chart should paint exactly one clipped Eco band rectangle`);
        const rect = zoomBandRects[0];
        const geometry = expectedBandGeometry(zoomed.overlayBag.ecoBands[0], zoomStart, zoomEnd);
        assert.ok(Math.abs(rect.x - geometry.x) < 1e-6,
            `${kind} zoomed Eco band x should match the clipped start pixel`);
        assert.ok(Math.abs(rect.w - geometry.width) < 1e-6,
            `${kind} zoomed Eco band width should match the clipped interval width`);
        assert.ok(rect.x >= zoomTarget.chartArea.left && rect.x + rect.w <= zoomTarget.chartArea.right,
            `${kind} zoomed Eco band must stay inside chartArea`);

        const outside = runEcoChart(kind, fixture, { startMs: outsideStart, endMs: outsideEnd });
        const outsideBands = (outside.overlayBag && outside.overlayBag.ecoBands) || [];
        assert.equal(outsideBands.length, 0,
            `${kind} chart should derive no Eco bands when the range lies fully outside the interval`);
        const outsideTarget = drawTraitOverlays(outside.chart, outsideStart, outsideEnd);
        const outsideRects = outsideTarget.recorded.rects
            .filter((r) => r.fillStyle === ECO_BAND_FILL);
        assert.equal(outsideRects.length, 0,
            `${kind} chart should paint no Eco band rectangle for a range fully outside the interval`);
    }
});

test('Eco band: a lone latest Eco snapshot yields zero bands with snapshotOnly true and paints no band while keeping the latest-snapshot legend', () => {
    const ecoTs = Date.parse('2025-01-01T03:00:00Z');
    const traitSnapshots = {
        ecoModeState: makeTraitSnapshotBucket('ecoModeState', ecoTs, {
            mode: 'ECO',
            displayState: 'Eco',
            changeReason: 'ECO',
        }),
    };
    const records = makeEcoBandRecords();
    const { viewer } = makeViewer();
    viewer.traitSnapshots = traitSnapshots;
    const traitContext = viewer.getCurrentTraitContext();
    const utils = viewer.getPresenceUtils();

    const helperResult = utils.buildEcoBands({ traitContext }, {});
    assert.equal(helperResult.bands.length, 0,
        'a lone Eco snapshot with no interval evidence must yield no bands');
    assert.equal(helperResult.snapshotOnly, true,
        'a lone Eco snapshot must be reported as snapshotOnly');

    const result = createHumidityChartFor(viewer, records, {
        traitSnapshots,
        buildRealTraitContext: true,
    });
    const bag = result.capturedOverlays[0] || {};
    assert.ok(bag.ecoOverlay, 'the snapshot legend overlay should still be supplied');
    assert.ok(!Array.isArray(bag.ecoBands) || bag.ecoBands.length === 0,
        'no Eco bands should be passed to the overlay plugin for a lone snapshot');

    const rangeStart = Date.parse('2025-01-01T00:00:00Z');
    const rangeEnd = Date.parse('2025-01-01T12:00:00Z');
    const target = drawTraitOverlays(result.chart, rangeStart, rangeEnd);
    const bandRects = target.recorded.rects.filter((rect) => rect.fillStyle === ECO_BAND_FILL);
    assert.equal(bandRects.length, 0,
        'a lone Eco snapshot must not paint any Eco band rectangle');
    assert.equal(target.recorded.labels.some((label) => label.text === 'Eco (exact_structuremode)'), false,
        'no band provenance label should be drawn for a lone snapshot');
    assert.ok(target.recorded.labels.some((label) =>
        /^Eco .*\(latest snapshot\)$/.test(label.text)),
    'the existing Eco latest-snapshot legend label should still be drawn');
});

test('Eco band exposure parity: humidity, runtime and correlation charts carry the same ecoBands as the shared helper', () => {
    const fixture = makeEcoBandFixture();
    const rangeStart = Date.parse('2025-01-01T00:00:00Z');
    const rangeEnd = Date.parse('2025-01-01T12:00:00Z');
    const { viewer: helperViewer } = makeViewer();
    const expected = helperViewer.getPresenceUtils().buildEcoBands({
        presenceEvents: fixture.presenceEvents,
    }, { rangeStart, rangeEnd }).bands;
    assert.equal(expected.length, 1, 'shared helper should derive one Eco band for the fixture');
    const plain = (value) => JSON.parse(JSON.stringify(value));

    const exposed = {};
    for (const kind of ['humidity', 'runtime', 'correlation']) {
        const run = runEcoChart(kind, fixture, { startMs: rangeStart, endMs: rangeEnd });
        assert.ok(run.overlayBag, `${kind} chart should expose an overlay bag`);
        assert.ok(Array.isArray(run.overlayBag.ecoBands),
            `${kind} overlay bag should expose an ecoBands array`);
        exposed[kind] = plain(run.overlayBag.ecoBands);
        assert.deepEqual(exposed[kind], plain(expected),
            `${kind} chart ecoBands must be deep-equal to buildEcoBands() output for the same inputs`);
    }
    assert.deepEqual(exposed.runtime, exposed.humidity,
        'runtime and humidity charts must expose identical ecoBands');
    assert.deepEqual(exposed.correlation, exposed.humidity,
        'correlation and humidity charts must expose identical ecoBands');
});

/** Recorded explicit Eco boundary event (explicit off values never start a band). */
function makeEcoStateEvent(ms, ecoState, structureMode = 'home') {
    const event = {
        timestampMs: ms,
        timestamp: new Date(ms).toISOString(),
        source: 'structuremode',
        structureMode,
    };
    if (ecoState !== undefined) event.eco_mode = ecoState;
    return event;
}

/** Capture the range bounds handed to a presenceUtils helper during a run. */
function recordHelperRangeBounds(viewer, methodName, run) {
    const utils = viewer.getPresenceUtils();
    const original = utils[methodName];
    const records = [];
    if (typeof original === 'function') {
        utils[methodName] = function captureBounds(...args) {
            const options = (args[1] && typeof args[1] === 'object' && !Array.isArray(args[1]))
                ? args[1]
                : ((args[0] && typeof args[0] === 'object' && !Array.isArray(args[0])) ? args[0] : {});
            records.push({ method: methodName, rangeStart: options.rangeStart, rangeEnd: options.rangeEnd });
            return original.apply(this, args);
        };
    }
    try {
        const result = run();
        return { records, result };
    } finally {
        if (typeof original === 'function') utils[methodName] = original;
    }
}

/** Drive runtime/correlation with an explicit aggregation and recorded events. */
function runAggregatedEcoChart(kind, { records, presenceEvents, range, aggregation }) {
    const { viewer } = makeViewer();
    viewer.presenceEvents = presenceEvents.slice();
    viewer.structureEvents = [];
    const options = {
        aggregation,
        range: { startMs: range.startMs, endMs: range.endMs },
        traitSnapshots: {},
        traitContext: {},
        presenceSpans: [],
    };
    let bounds = [];
    const methodName = kind === 'runtime'
        ? 'buildRuntimeChartBreakdownSeries'
        : 'buildCorrelationChartAugmentations';
    const capture = collectOverlayBags(viewer, () => {
        const wrapped = recordHelperRangeBounds(viewer, methodName, () => (kind === 'runtime'
            ? createRuntimeChartFor(viewer, records, options)
            : createCorrelationChartFor(viewer, records, options)));
        bounds = wrapped.records;
        return wrapped.result;
    });
    const bag = capture.bags.find((candidate) => candidate && candidate.ecoOverlay)
        || capture.bags.find((candidate) => candidate && Array.isArray(candidate.ecoBands))
        || null;
    return { viewer, chart: capture.result.chart, overlayBag: bag, bounds };
}

test('Eco band: explicit Eco-off ends a band and never starts one, and off closes over structure HOME', () => {
    const t0 = Date.parse('2025-01-01T00:00:00Z');
    const t1 = Date.parse('2025-01-01T02:00:00Z');
    const t2 = Date.parse('2025-01-01T04:00:00Z');
    const t3 = Date.parse('2025-01-01T06:00:00Z');
    const wideStart = Date.parse('2024-12-31T00:00:00Z');
    const wideEnd = Date.parse('2025-01-03T00:00:00Z');
    const { viewer: helperViewer } = makeViewer();
    const utils = helperViewer.getPresenceUtils();
    const boundsOf = (bands) => Array.from(bands, (band) => [band.startMs, band.endMs]);

    // Active -> explicit off -> active -> explicit off: each active run ends
    // at its off timestamp and the off boundaries never start a band.
    const sequence = [
        makeEcoStateEvent(t0, 'ECO'),
        makeEcoStateEvent(t1, 'ECO_MODE_OFF'),
        makeEcoStateEvent(t2, 'ECO'),
        makeEcoStateEvent(t3, 'ECO_MODE_OFF'),
    ];
    const sequencedBands = utils.buildEcoBands({ presenceEvents: sequence }, {
        rangeStart: wideStart,
        rangeEnd: wideEnd,
    }).bands;
    assert.deepEqual(boundsOf(sequencedBands), [[t0, t1], [t2, t3]],
        'buildEcoBands should produce exactly [[t0, t1], [t2, t3]] for active/off/active/off');
    assert.equal(sequencedBands.some((band) => band.startMs === t1), false,
        'an explicit Eco-off boundary must never start a band');
    assert.equal(sequencedBands.some((band) => band.startMs <= t1 && band.endMs > t1), false,
        'the t1->t2 gap must be unshaded (no band covers the off period)');

    // A lone active->off pair closes the band at the off timestamp.
    const loneBands = utils.buildEcoBands({
        presenceEvents: [
            makeEcoStateEvent(t0, 'ECO'),
            makeEcoStateEvent(t1, 'ECO_MODE_OFF'),
        ],
    }, { rangeStart: wideStart, rangeEnd: wideEnd }).bands;
    assert.deepEqual(boundsOf(loneBands), [[t0, t1]],
        'a lone active->off pair should yield one band ending at the off timestamp');

    // A record carrying structure_mode HOME plus explicit Eco-off closes the
    // preceding band: the off state wins over the structure mode.
    const offWinsBands = utils.buildEcoBands({
        presenceEvents: [
            makeEcoStateEvent(t0, 'ECO'),
            makeEcoStateEvent(t1, 'ECO_MODE_OFF', 'HOME'),
        ],
    }, { rangeStart: wideStart, rangeEnd: wideEnd }).bands;
    assert.deepEqual(boundsOf(offWinsBands), [[t0, t1]],
        'explicit Eco-off plus structure_mode HOME should still close the band at the off timestamp');

    // An off-only record must never start a band.
    const offOnlyBands = utils.buildEcoBands({
        presenceEvents: [makeEcoStateEvent(t1, 'ECO_MODE_OFF', 'HOME')],
    }, { rangeStart: wideStart, rangeEnd: wideEnd }).bands;
    assert.equal(offOnlyBands.length, 0,
        'a lone explicit Eco-off event must not fabricate a band');

    // Chart-level: the real humidity/runtime/correlation drivers forward the
    // clipped active->off band and never a band spanning the off period.
    const chartStart = Date.parse('2025-01-01T00:00:00Z');
    const chartEnd = Date.parse('2025-01-01T12:00:00Z');
    const fixture = {
        presenceEvents: [
            makeEcoStateEvent(t0, 'ECO'),
            makeEcoStateEvent(t1, 'ECO_MODE_OFF'),
        ],
        structureEvents: [],
        traitSnapshots: {},
        traitContext: {},
        records: makeEcoBandRecords(),
    };
    for (const kind of ['humidity', 'runtime', 'correlation']) {
        const run = runEcoChart(kind, fixture, { startMs: chartStart, endMs: chartEnd });
        assert.ok(run.overlayBag, `${kind} chart should receive an overlay bag`);
        assert.ok(Array.isArray(run.overlayBag.ecoBands),
            `${kind} overlay bag should expose an ecoBands array`);
        const bands = Array.from(run.overlayBag.ecoBands);
        assert.equal(bands.length, 1, `${kind} chart should carry exactly one active->off band`);
        assert.equal(bands[0].startMs, t0, `${kind} band should start at the active boundary`);
        assert.equal(bands[0].endMs, t1,
            `${kind} band should end at the explicit Eco-off timestamp`);
        assert.equal(bands.some((band) => band.startMs === t1), false,
            `${kind} chart must not start a band from the off state`);
        assert.equal(bands.some((band) => band.startMs <= t1 && band.endMs > t1), false,
            `${kind} chart must not contain a band spanning the off period`);
    }
});

test('Eco band: weekly aggregation does not widen the selected Monday start to the Sunday bucket timestamp', () => {
    const sundayOnlyStart = Date.parse('2025-01-05T01:00:00Z');
    const sundayOnlyEnd = Date.parse('2025-01-05T03:00:00Z');
    const straddleStart = Date.parse('2025-01-05T22:00:00Z');
    const straddleEnd = Date.parse('2025-01-06T02:00:00Z');
    const mondayStart = Date.parse('2025-01-06T00:00:00Z');
    const mondayEnd = Date.parse('2025-01-06T12:00:00Z');
    // Widened window must enclose the Sunday-only band (01:00-03:00), the
    // straddling band (Sunday 22:00 -> Monday 02:00), and every record
    // (including Monday 06:00) while still containing the Sunday-anchored
    // weekly bucket timestamp (sundayBucketStart).
    const sundayWindowStart = Date.parse('2025-01-04T23:00:00Z');
    const sundayWindowEnd = Date.parse('2025-01-06T18:00:00Z');
    // Weekly buckets are Sunday-anchored: both Sunday 2025-01-05 and Monday
    // 2025-01-06 land in a bucket whose x is Sunday 2025-01-05T00:00:00Z,
    // which precedes the explicit Monday range start.
    const sundayBucketStart = Date.parse('2025-01-05T00:00:00Z');
    const records = [
        makeRecord({ interval_start: '2025-01-05T01:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-05T22:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-06T02:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-06T06:00:00Z', time_zone: 'UTC' }),
    ];
    const presenceEvents = [
        makeEcoStateEvent(sundayOnlyStart, 'ECO'),
        makeEcoStateEvent(sundayOnlyEnd, 'ECO_MODE_OFF'),
        makeEcoStateEvent(straddleStart, 'ECO'),
        makeEcoStateEvent(straddleEnd, 'ECO_MODE_OFF'),
    ];
    const aggregation = 'weekly';

    for (const kind of ['runtime', 'correlation']) {
        const narrowed = runAggregatedEcoChart(kind, {
            records,
            presenceEvents,
            range: { startMs: mondayStart, endMs: mondayEnd },
            aggregation,
        });
        assert.ok(narrowed.overlayBag, `${kind} chart should receive an overlay bag`);
        const narrowedBands = Array.from(narrowed.overlayBag.ecoBands || []);
        assert.equal(narrowedBands.some((band) => band.startMs === sundayOnlyStart
            || band.endMs === sundayOnlyEnd), false,
        `${kind} chart must omit the band wholly before the selected Monday start`);
        assert.equal(narrowedBands.some((band) => band.startMs < mondayStart), false,
            `${kind} chart ecoBands must not start before the selected Monday start`);
        const straddling = narrowedBands.find((band) => band.endMs === straddleEnd);
        assert.ok(straddling, `${kind} chart should keep the straddling Eco band`);
        assert.equal(straddling.startMs, mondayStart,
            `${kind} straddling band must be clipped to the selected Monday start`);
        assert.notEqual(straddling.startMs, sundayBucketStart,
            `${kind} band start must never equal the Sunday weekly-bucket timestamp when it precedes the selected start`);

        assert.ok(narrowed.bounds.length >= 1,
            `${kind} chart should call the real range-aware helper with bounds`);
        for (const bound of narrowed.bounds) {
            assert.equal(bound.rangeStart, mondayStart,
                `${kind} ${bound.method} rangeStart must be the explicit Monday start, not the Sunday bucket timestamp`);
            assert.notEqual(bound.rangeStart, sundayBucketStart,
                `${kind} ${bound.method} rangeStart must not be widened to the Sunday bucket timestamp`);
            assert.equal(bound.rangeEnd, mondayEnd,
                `${kind} ${bound.method} rangeEnd must stay the explicit selected range end`);
        }

        const narrowTarget = drawTraitOverlays(narrowed.chart, mondayStart, mondayEnd);
        const narrowRects = narrowTarget.recorded.rects
            .filter((rect) => rect.fillStyle === ECO_BAND_FILL);
        assert.equal(narrowRects.length, 1,
            `${kind} chart should paint exactly one clipped Eco band rectangle`);
        assert.ok(narrowRects[0].x >= narrowTarget.chartArea.left,
            `${kind} painted band must not extend before the selected Monday start`);

        const widened = runAggregatedEcoChart(kind, {
            records,
            presenceEvents,
            range: { startMs: sundayWindowStart, endMs: sundayWindowEnd },
            aggregation,
        });
        assert.ok(widened.overlayBag, `${kind} widened chart should receive an overlay bag`);
        const widenedBands = Array.from(widened.overlayBag.ecoBands || []);
        assert.equal(widenedBands.length, 2,
            `${kind} widening the range to include Sunday should restore the pre-start band`);
        assert.ok(widenedBands.some((band) => band.startMs === sundayOnlyStart
            && band.endMs === sundayOnlyEnd),
        `${kind} widened chart should restore the Sunday-only band unclipped`);
        assert.ok(widenedBands.some((band) => band.startMs === straddleStart
            && band.endMs === straddleEnd),
        `${kind} widened chart should restore the straddling band unclipped`);
    }
});

test('imported Message Center notifications produce exact-timestamp app_notification markers without synthetic presence events', () => {
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T12:00:00Z', time_zone: 'UTC' }),
    ];
    const notificationMs = Date.parse('2025-01-01T02:00:00Z');
    const notificationText = JSON.stringify({
        timestamp: '2025-01-01T02:00:00Z',
        key: 'APP_NOTIFICATION',
        title: 'Away setpoint changed',
        text: 'Setpoint updated from the app',
        priority: 2,
    });
    const range = {
        startMs: Date.parse('2025-01-01T00:00:00Z'),
        endMs: Date.parse('2025-01-01T12:00:00Z'),
    };

    // Drive the real import/normalization path production import uses: raw
    // user_message_center JSONL -> utils.parseUserMessageCenter() -> the
    // viewer's normalized userMessages list.
    const { viewer } = makeViewer();
    const parsed = viewer.getPresenceUtils().parseUserMessageCenter(notificationText, {
        sourcePath: 'user_message_center.jsonl',
    });
    assert.equal(parsed.length, 1, 'the real parser should normalize the single JSONL record');
    assert.equal(parsed[0].timestampMs, notificationMs, 'the parser should keep the recorded timestamp');
    viewer.userMessages = parsed;
    viewer.presenceEvents = [];
    viewer.traitSnapshots = {};

    const { chart } = createRuntimeChartFor(viewer, records, {
        aggregation: '15min',
        range,
        buildRealTraitContext: true,
        presenceEvents: [],
    });

    const markers = drawRuntimeMarkers(chart);
    assert.equal(Array.from(viewer.presenceEvents).length, 0,
        'no synthetic presence events should be injected for the imported notification');
    assert.equal(markers.some((m) => m.kind === 'schedule_hold' || m.kind === 'utility_seasonal_savings' ||
        m.kind === 'eco_snapshot' || m.kind === 'preconditioning_snapshot'), false,
    'with no snapshots or presence events only the imported notification marker may be emitted');

    const appMarkers = markers.filter((m) => m.kind === 'app_notification');
    assert.equal(appMarkers.length, 1, 'the imported notification should yield exactly one app_notification marker');
    const app = appMarkers[0];
    assert.equal(app.timestampMs, notificationMs,
        'the app_notification marker must sit at the exact recorded timestampMs');
    assert.equal(app.timestamp, new Date(notificationMs).toISOString());
    assert.equal(app.provenance, 'app notification', 'the marker should report app-notification provenance');
    assert.equal(app.source, 'message center', 'the marker should report the message-center source');
    assert.equal(app.label, 'APP_NOTIFICATION',
        'the marker label should come from the parsed notification\'s normalized key');

    const legend = chart.$runtimeChartMarkerLegend || chart.config.options.$runtimeChartMarkerLegend;
    assert.ok(Array.isArray(legend), 'one shared marker legend should be attached to the runtime chart');
    const legendKinds = Array.from(legend, (entry) => entry.kind);
    assert.deepEqual(legendKinds, [
        'schedule_hold', 'utility_seasonal_savings', 'eco_snapshot',
        'preconditioning_snapshot', 'app_notification',
    ], 'the shared legend should list all five families in order, unchanged by the notification source');

    // Narrow the range to exclude the notification timestamp: the marker drops.
    const { viewer: narrowViewer } = makeViewer();
    narrowViewer.userMessages = viewer.getPresenceUtils().parseUserMessageCenter(notificationText, {
        sourcePath: 'user_message_center.jsonl',
    });
    narrowViewer.presenceEvents = [];
    narrowViewer.traitSnapshots = {};
    const { chart: narrowChart } = createRuntimeChartFor(narrowViewer, records, {
        aggregation: '15min',
        range: {
            startMs: Date.parse('2025-01-01T06:00:00Z'),
            endMs: Date.parse('2025-01-01T12:00:00Z'),
        },
        buildRealTraitContext: true,
        presenceEvents: [],
    });
    const narrowMarkers = drawRuntimeMarkers(narrowChart);
    assert.equal(narrowMarkers.some((m) => m.kind === 'app_notification'), false,
        'an out-of-range notification timestamp must not emit an app_notification marker');
    const narrowLegend = narrowChart.$runtimeChartMarkerLegend ||
        narrowChart.config.options.$runtimeChartMarkerLegend;
    assert.deepEqual(Array.from(narrowLegend, (entry) => entry.kind), [
        'schedule_hold', 'utility_seasonal_savings', 'eco_snapshot',
        'preconditioning_snapshot', 'app_notification',
    ], 'narrowing the range should leave the shared five-family legend unchanged');

    // Widen back to the full window: the notification marker is restored.
    const { viewer: wideViewer } = makeViewer();
    wideViewer.userMessages = viewer.getPresenceUtils().parseUserMessageCenter(notificationText, {
        sourcePath: 'user_message_center.jsonl',
    });
    wideViewer.presenceEvents = [];
    wideViewer.traitSnapshots = {};
    const { chart: wideChart } = createRuntimeChartFor(wideViewer, records, {
        aggregation: '15min',
        range,
        buildRealTraitContext: true,
        presenceEvents: [],
    });
    const restored = drawRuntimeMarkers(wideChart).filter((m) => m.kind === 'app_notification');
    assert.equal(restored.length, 1, 'widening the range should restore the notification marker');
    assert.equal(restored[0].timestampMs, notificationMs);
    assert.equal(restored[0].source, 'message center');

    // Remove the imported notifications entirely: no app_notification marker exists,
    // proving the marker came from the imported feed and not synthetic presence data.
    const { viewer: emptyViewer } = makeViewer();
    emptyViewer.userMessages = [];
    emptyViewer.presenceEvents = [];
    emptyViewer.traitSnapshots = {};
    const { chart: emptyChart } = createRuntimeChartFor(emptyViewer, records, {
        aggregation: '15min',
        range,
        buildRealTraitContext: true,
        presenceEvents: [],
    });
    const emptyMarkers = drawRuntimeMarkers(emptyChart);
    assert.equal(emptyMarkers.some((m) => m.kind === 'app_notification'), false,
        'no message-center data must yield no app_notification marker');
    const emptyLegend = emptyChart.$runtimeChartMarkerLegend ||
        emptyChart.config.options.$runtimeChartMarkerLegend;
    assert.deepEqual(Array.from(emptyLegend, (entry) => entry.kind), [
        'schedule_hold', 'utility_seasonal_savings', 'eco_snapshot',
        'preconditioning_snapshot', 'app_notification',
    ], 'removing notifications should leave the shared five-family legend unchanged');
});

/* ------------------------------------------------------------------ */
/* 9) Automation / Comfort-Eco / Equipment-Stage chart registration,   */
/*    range clipping, empty states and equipment metrics               */
/* ------------------------------------------------------------------ */

function makeEquipmentIntervalRecord(startMs, overrides = {}) {
    const startIso = new Date(startMs).toISOString();
    const endIso = new Date(startMs + 15 * 60 * 1000).toISOString();
    return makeRecord(Object.assign({
        interval_start: startIso,
        timestamp: new Date(startMs),
        interval_end: endIso,
        heating_time: 0,
        cooling_time: 0,
    }, overrides));
}

function getChartDatasets(chart) {
    const config = (chart && chart.config) ? chart.config : {};
    const data = (config && config.data) ? config.data : {};
    return Array.isArray(data.datasets) ? Array.from(data.datasets) : [];
}

function assertDatasetPointsInRange(chart, startMs, endMs, label) {
    const datasets = getChartDatasets(chart);
    let pointCount = 0;
    for (const ds of datasets) {
        const data = ds && Array.isArray(ds.data) ? Array.from(ds.data) : [];
        for (const point of data) {
            const rawX = (point && typeof point === 'object') ? point.x : point;
            let x = null;
            if (typeof rawX === 'number' && Number.isFinite(rawX)) x = rawX;
            else if (rawX instanceof Date) x = rawX.getTime();
            else if (typeof rawX === 'string') {
                const parsed = Date.parse(rawX);
                if (Number.isFinite(parsed)) x = parsed;
            }
            if (x === null) continue;
            pointCount += 1;
            assert.ok(x >= startMs && x <= endMs,
                `${label} dataset "${ds.label}" point x=${x} must lie within [${startMs}, ${endMs}]`);
        }
    }
    return pointCount;
}

test('automationTimeline, comfortEco and equipmentStage charts register through createCharts and createChartsProgressively and teardown cleanly', async () => {
    const { viewer } = makeViewer();
    assert.equal(typeof viewer.createAutomationTimelineChart, 'function');
    assert.equal(typeof viewer.createComfortEcoChart, 'function');
    assert.equal(typeof viewer.createEquipmentStageChart, 'function');
    assert.equal(typeof viewer.updateAutomationTimelineChart, 'function');
    assert.equal(typeof viewer.updateComfortEcoChart, 'function');

    const baseMs = Date.parse('2025-07-01T00:00:00Z');
    const records = [0, 1, 2, 3].map((i) => makeEquipmentIntervalRecord(baseMs + i * 15 * 60 * 1000, {
        heating_time: 600000,
        heat_stage1_time: 600000,
        fan_time: 600000,
        heat_mode_time: 600000,
    }));
    viewer.data = records;
    viewer.filteredData = records;
    viewer.traitSnapshots = {};
    viewer.presenceEvents = [];
    viewer.activeDateRange = null;

    viewer.createCharts();
    await settle();

    const charts = viewer.charts || {};
    assert.ok(charts.automationTimeline, 'automationTimeline chart should be registered by createCharts()');
    assert.ok(charts.comfortEco, 'comfortEco chart should be registered by createCharts()');
    assert.ok(charts.equipmentStage, 'equipmentStage chart should be registered by createCharts()');

    const originalAuto = charts.automationTimeline;
    const originalComfort = charts.comfortEco;
    const originalEquip = charts.equipmentStage;
    viewer.destroyExistingCharts();
    assert.equal(viewer.charts.automationTimeline, undefined);
    assert.equal(viewer.charts.comfortEco, undefined);
    assert.equal(viewer.charts.equipmentStage, undefined);
    assert.equal(Object.keys(viewer.charts).length, 0, 'destroyExistingCharts should clear the registry');
    assert.ok(originalAuto && originalComfort && originalEquip);

    // Progressive flow: drive the setTimeout chain and capture progress labels.
    const steps = [];
    viewer.updateProgressStep = (step, message) => {
        steps.push({ step, message: message || '' });
    };
    viewer.createChartsProgressively();
    await settle(1200);

    const progressText = steps.map((entry) => entry.message).join('\n');
    assert.match(progressText, /Automation Timeline Chart/);
    assert.match(progressText, /Comfort & Eco Chart/);
    assert.match(progressText, /Equipment Stage Chart/);
    assert.ok(viewer.charts.automationTimeline, 'progressive flow should register automationTimeline');
    assert.ok(viewer.charts.comfortEco, 'progressive flow should register comfortEco');
    assert.ok(viewer.charts.equipmentStage, 'progressive flow should register equipmentStage');
});

test('automationTimeline, comfortEco and equipmentStage charts clip points, markers and shading bands to viewer.activeDateRange', () => {
    const { viewer } = makeViewer();
    const startMs = Date.parse('2025-05-01T00:00:00Z');
    const endMs = Date.parse('2025-05-01T06:00:00Z');
    const records = [];
    for (let i = 0; i <= 24; i++) {
        const ms = startMs + i * 15 * 60 * 1000;
        records.push(makeEquipmentIntervalRecord(ms, {
            heating_time: 300000,
            heat_stage1_time: 300000,
            fan_time: 300000,
            heat_mode_time: 300000,
        }));
    }

    const clipStart = Date.parse('2025-05-01T01:00:00Z');
    const clipEnd = Date.parse('2025-05-01T02:00:00Z');
    const inRangeTs = Date.parse('2025-05-01T01:30:00Z');
    const outOfRangeTs = Date.parse('2025-05-01T05:00:00Z');

    viewer.data = records;
    viewer.filteredData = records;
    viewer.activeDateRange = { startMs: clipStart, endMs: clipEnd };
    viewer.presenceEvents = [];
    viewer.traitSnapshots = {
        targetTemperatureSettings: makeTraitSnapshotBucket('targetTemperatureSettings', inRangeTs, {
            currentActorInfo: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        }),
        ecoModeSettings: makeTraitSnapshotBucket('ecoModeSettings', outOfRangeTs, {
            currentActorInfo: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        }),
    };

    const dataToUse = viewer.getFilteredTimeSeriesData();
    const autoChart = viewer.createAutomationTimelineChart(dataToUse);
    const comfortChart = viewer.createComfortEcoChart(dataToUse);
    const equipChart = viewer.createEquipmentStageChart(dataToUse);

    assert.ok(autoChart, 'automation chart should be created');
    assert.ok(comfortChart, 'comfort chart should be created');
    assert.ok(equipChart, 'equipment chart should be created');

    assert.ok(assertDatasetPointsInRange(autoChart, clipStart, clipEnd, 'automationTimeline') > 0,
        'automation chart should carry in-range points');
    const autoEvents = Array.from(autoChart.$automationTimelineEvents || []);
    assert.ok(autoEvents.length > 0, 'automation chart should include the in-range trait event');
    for (const ev of autoEvents) {
        assert.ok(ev.timestampMs >= clipStart && ev.timestampMs <= clipEnd,
            'automation event timestamp must lie inside the active range');
    }
    assert.equal(autoEvents.some((ev) => ev.timestampMs === outOfRangeTs), false,
        'out-of-range trait event must be clipped out of the automation chart');

    assert.ok(assertDatasetPointsInRange(comfortChart, clipStart, clipEnd, 'comfortEco') > 0,
        'comfort chart should carry in-range points');
    const comfortMarkers = Array.from(comfortChart.$comfortEcoMarkers || []);
    assert.ok(comfortMarkers.length > 0, 'comfort chart should include the in-range marker');
    for (const marker of comfortMarkers) {
        assert.ok(marker.timestampMs >= clipStart && marker.timestampMs <= clipEnd,
            'comfort marker timestamp must lie inside the active range');
    }
    const spanCollections = [
        ['$comfortEcoRegions', comfortChart.$comfortEcoRegions],
        ['$comfortEcoBands', comfortChart.$comfortEcoBands],
    ];
    for (const [name, collection] of spanCollections) {
        for (const span of Array.from(collection || [])) {
            assert.ok(span.startMs >= clipStart && span.endMs <= clipEnd,
                `${name} span [${span.startMs}, ${span.endMs}] must be clipped to the active range`);
            assert.ok(span.endMs > span.startMs, `${name} span must be non-empty`);
        }
    }

    assert.ok(assertDatasetPointsInRange(equipChart, clipStart, clipEnd, 'equipmentStage') > 0,
        'equipment chart should carry in-range points');
    assert.equal(equipChart.$equipmentStageRange.startMs, clipStart);
    assert.equal(equipChart.$equipmentStageRange.endMs, clipEnd);
});

test('automationTimeline, comfortEco and equipmentStage charts report empty states without throwing, including when PresenceUtils is absent', () => {
    const { ctx, viewer } = makeViewer();
    viewer.data = [];
    viewer.filteredData = [];
    viewer.traitSnapshots = {};
    viewer.presenceEvents = [];
    viewer.activeDateRange = null;

    const autoChart = viewer.createAutomationTimelineChart([]);
    assert.ok(autoChart, 'automation chart object should still be created when the canvas resolves');
    assert.equal(autoChart.$automationTimelineAvailable, false);
    assert.equal(autoChart.$automationTimelineEmpty, true);
    assert.equal(ctx.document.getElementById('automationTimelineEmpty').style.display, 'block');

    const comfortChart = viewer.createComfortEcoChart([]);
    assert.ok(comfortChart, 'comfort chart object should be created');
    assert.equal(comfortChart.$comfortEcoEmpty, true);
    assert.ok(String(ctx.document.getElementById('comfortEcoEmpty').textContent).length > 0,
        'comfort empty state should be populated');

    const equipChart = viewer.createEquipmentStageChart([]);
    assert.equal(equipChart, null, 'equipment chart should return null through showUnavailable');
    assert.equal(viewer.charts.equipmentStage, null);
    assert.ok(String(ctx.document.getElementById('equipmentStageEmpty').textContent).length > 0,
        'equipment empty state should be populated');
    assert.equal(ctx.document.getElementById('equipmentStageChart').style.display, 'none');

    // PresenceUtils helpers unavailable: every creator must fail soft with an explanatory note.
    viewer.getPresenceUtils = () => null;
    const autoNoUtils = viewer.createAutomationTimelineChart([]);
    assert.ok(autoNoUtils);
    assert.equal(autoNoUtils.$automationTimelineAvailable, false);
    assert.equal(ctx.document.getElementById('automationTimelineEmpty').style.display, 'block');

    const comfortNoUtils = viewer.createComfortEcoChart([]);
    assert.ok(comfortNoUtils);
    assert.equal(comfortNoUtils.$comfortEcoEmpty, true);
    assert.match(String(ctx.document.getElementById('comfortEcoEmpty').textContent), /unavailable/i);

    const equipNoUtils = viewer.createEquipmentStageChart([]);
    assert.equal(equipNoUtils, null);
    assert.match(String(ctx.document.getElementById('equipmentStageEmpty').textContent), /unavailable|helpers/i);
});

test('equipmentStageChart renders summarizeEquipmentState stage/mode datasets, runs, short cycles and coverage-gap diagnostics', () => {
    const { viewer } = makeViewer();
    const utils = viewer.getPresenceUtils();
    assert.ok(utils && typeof utils.summarizeEquipmentState === 'function');

    const startMs = Date.parse('2025-08-01T00:00:00Z');
    const fieldNames = [
        'heat_stage1_time', 'heat_stage2_time', 'heat_stage3_time',
        'cool_stage1_time', 'cool_stage2_time', 'cool_stage3_time',
        'aux_heat_time', 'emergency_heat_time', 'alt_heat1_time', 'alt_heat2_time',
        'fan_time', 'airwave_time', 'heat_mode_time', 'cool_mode_time',
        'heatcool_mode_time', 'off_mode_time',
    ];
    const records = [0, 1, 2, 3].map((i) => {
        const overrides = { heating_time: 900000, cooling_time: 0 };
        for (const name of fieldNames) {
            overrides[name] = (i + 1) * 60000;
        }
        return makeEquipmentIntervalRecord(startMs + i * 15 * 60 * 1000, overrides);
    });
    const expectedHeat1 = records.reduce((sum, rec) => sum + rec.heat_stage1_time, 0);

    viewer.data = records;
    viewer.filteredData = records;
    viewer.traitSnapshots = {};
    viewer.presenceEvents = [];
    viewer.activeDateRange = { startMs, endMs: startMs + 4 * 15 * 60 * 1000 };

    const chart = viewer.createEquipmentStageChart(records);
    assert.ok(chart, 'equipment stage chart should be created from valid records');

    const datasets = getChartDatasets(chart);
    const byLabel = new Map(datasets.map((ds) => [ds.label, ds]));
    const stageLabels = [
        'Heat Stage 1 (minutes)', 'Heat Stage 2 (minutes)', 'Heat Stage 3 (minutes)',
        'Cool Stage 1 (minutes)', 'Cool Stage 2 (minutes)', 'Cool Stage 3 (minutes)',
        'Aux Heat (minutes)', 'Emergency Heat (minutes)',
        'Alt Heat 1 (minutes)', 'Alt Heat 2 (minutes)',
        'Fan (minutes)', 'Airwave (minutes)',
    ];
    for (const label of stageLabels) {
        const ds = byLabel.get(label);
        assert.ok(ds, `stage dataset "${label}" should exist`);
        assert.equal(ds.equipmentView, 'stages');
        assert.ok(Array.from(ds.data).length === records.length,
            `stage dataset "${label}" should carry one point per interval`);
    }
    const modeLabels = [
        'Heat Mode (minutes)', 'Cool Mode (minutes)',
        'Heat+Cool Mode (minutes)', 'Off Mode (minutes)',
    ];
    for (const label of modeLabels) {
        const ds = byLabel.get(label);
        assert.ok(ds, `mode dataset "${label}" should exist`);
        assert.equal(ds.equipmentView, 'modes');
    }

    assert.ok(chart.$equipmentStageSummary, 'summary should be attached');
    assert.equal(chart.$equipmentStageSummary.runtime.stages.heat1, expectedHeat1,
        'stage totals should come from summarizeEquipmentState');
    assert.ok(chart.$equipmentStageRuns, 'runs summary should be attached');
    assert.ok(chart.$equipmentStageShortCycles, 'short-cycle summary should be attached');
    assert.ok(Array.isArray(Array.from(chart.$equipmentStageDiagnostics)) &&
        chart.$equipmentStageDiagnostics.length > 0, 'diagnostics should be attached');
    const diagnosticsText = Array.from(chart.$equipmentStageDiagnostics).join('\n');
    assert.match(diagnosticsText, /contiguous runtime intervals only/i);
    assert.match(diagnosticsText, /gaps never bridged/i);
    assert.match(diagnosticsText, /data coverage gaps/i);
    assert.match(diagnosticsText, /not proven outages/i);

    // Deliberate gap fixture: skip the 00:45 interval; runs must not bridge it.
    const gapStart = Date.parse('2025-09-01T00:00:00Z');
    const gapRecords = [0, 1, 2, 4, 5].map((slot) => makeEquipmentIntervalRecord(
        gapStart + slot * 15 * 60 * 1000,
        {
            heating_time: 900000,
            cooling_time: 0,
            heat_stage1_time: 900000,
            fan_time: 900000,
            heat_mode_time: 900000,
        }));
    viewer.data = gapRecords;
    viewer.filteredData = gapRecords;
    viewer.activeDateRange = { startMs: gapStart, endMs: gapStart + 6 * 15 * 60 * 1000 };

    const gapChart = viewer.createEquipmentStageChart(gapRecords);
    assert.ok(gapChart);
    const gaps = Array.from(gapChart.$equipmentStageCoverageGaps || []);
    assert.equal(gaps.length, 1, 'the skipped interval should show up as one coverage gap');
    assert.equal(gaps[0].startMs, gapStart + 3 * 15 * 60 * 1000);
    assert.equal(gaps[0].endMs, gapStart + 4 * 15 * 60 * 1000);
    assert.equal(gapChart.$equipmentStageRuns.count, 2,
        'a coverage gap must split heating into two runs rather than bridging them');

    // Narrow the active range across the gap: reported gap bounds must be clipped.
    viewer.activeDateRange = { startMs: gapStart, endMs: gapStart + 55 * 60 * 1000 };
    const clippedGapChart = viewer.createEquipmentStageChart(gapRecords);
    assert.ok(clippedGapChart);
    const clippedGaps = Array.from(clippedGapChart.$equipmentStageCoverageGaps || []);
    assert.equal(clippedGaps.length, 1);
    assert.equal(clippedGaps[0].startMs, gapStart + 45 * 60 * 1000);
    assert.equal(clippedGaps[0].endMs, gapStart + 55 * 60 * 1000,
        'coverage gap end must be clipped to the active range end');
});

/* ------------------------------------------------------------------ */
/* 10) equipmentStageView control: mode-transition dataset reachability */
/* ------------------------------------------------------------------ */

function makeEquipmentViewFixture(viewer) {
    const startMs = Date.parse('2025-08-01T00:00:00Z');
    const records = [0, 1, 2, 3].map((i) => makeEquipmentIntervalRecord(startMs + i * 15 * 60 * 1000, {
        heating_time: 900000,
        cooling_time: 300000,
        heat_stage1_time: (i + 1) * 60000,
        cool_stage1_time: (i + 1) * 30000,
        aux_heat_time: (i + 1) * 15000,
        fan_time: (i + 1) * 60000,
        airwave_time: (i + 1) * 15000,
        heat_mode_time: (i + 1) * 30000,
        cool_mode_time: (i + 1) * 15000,
        heatcool_mode_time: (i + 1) * 15000,
        off_mode_time: (i + 1) * 15000,
    }));
    viewer.data = records;
    viewer.filteredData = records;
    viewer.traitSnapshots = {};
    viewer.presenceEvents = [];
    viewer.activeDateRange = { startMs, endMs: startMs + 4 * 15 * 60 * 1000 };
    return records;
}

const EQUIPMENT_VIEW_STAGE_LABELS = [
    'Heat Stage 1 (minutes)',
    'Fan (minutes)',
    'Airwave (minutes)',
];
const EQUIPMENT_VIEW_TOTAL_LABELS = [
    'Heating Total (minutes)',
    'Cooling Total (minutes)',
    'Off Total (minutes)',
];
const EQUIPMENT_VIEW_MODE_LABELS = [
    'Heat Mode (minutes)',
    'Cool Mode (minutes)',
    'Heat+Cool Mode (minutes)',
    'Off Mode (minutes)',
];

function equipmentDatasetsByLabel(chart) {
    const datasets = getChartDatasets(chart);
    return new Map(datasets.map((ds) => [ds && ds.label, ds]));
}

test('index.html exposes the equipmentStageView control with stages, totals and modes options', () => {
    const markup = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');
    assert.match(markup, /id="equipmentStageView"/,
        'index.html should contain the #equipmentStageView control element');
    for (const view of ['stages', 'totals', 'modes']) {
        assert.match(markup, new RegExp(`value="${view}"`),
            `index.html should expose an option with value "${view}"`);
    }
});

test('equipmentStageChart defaults to the stages view, hiding the modes group', () => {
    const { viewer } = makeViewer();
    const records = makeEquipmentViewFixture(viewer);
    const chart = viewer.createEquipmentStageChart(records);
    assert.ok(chart, 'equipment stage chart should be created from valid records');
    assert.equal(chart.$equipmentStageView, 'stages');
    assert.equal(chart.options.$equipmentStageView, 'stages');

    const byLabel = equipmentDatasetsByLabel(chart);
    for (const label of EQUIPMENT_VIEW_STAGE_LABELS) {
        const ds = byLabel.get(label);
        assert.ok(ds, `stage dataset "${label}" should exist`);
        assert.ok(!ds.hidden, `stage dataset "${label}" should be visible by default`);
    }
    for (const label of EQUIPMENT_VIEW_TOTAL_LABELS) {
        const ds = byLabel.get(label);
        assert.ok(ds, `totals dataset "${label}" should exist`);
        assert.equal(ds.hidden, true, `totals dataset "${label}" should be hidden by default`);
    }
    for (const label of EQUIPMENT_VIEW_MODE_LABELS) {
        const ds = byLabel.get(label);
        assert.ok(ds, `mode dataset "${label}" should exist`);
        assert.equal(ds.hidden, true, `mode dataset "${label}" should be hidden by default`);
    }
});

test('setEquipmentStageView toggles dataset visibility per equipmentView group and falls back to stages', () => {
    const { viewer } = makeViewer();
    const records = makeEquipmentViewFixture(viewer);
    const chart = viewer.createEquipmentStageChart(records);
    assert.ok(chart, 'equipment stage chart should be created from valid records');

    assert.equal(viewer.setEquipmentStageView('modes'), 'modes');
    assert.equal(chart.$equipmentStageView, 'modes');
    assert.equal(chart.options.$equipmentStageView, 'modes');
    let byLabel = equipmentDatasetsByLabel(chart);
    for (const label of EQUIPMENT_VIEW_MODE_LABELS) {
        const ds = byLabel.get(label);
        assert.ok(ds, `mode dataset "${label}" should exist`);
        assert.ok(!ds.hidden, `mode dataset "${label}" should be visible in modes view`);
    }
    for (const label of [...EQUIPMENT_VIEW_STAGE_LABELS, ...EQUIPMENT_VIEW_TOTAL_LABELS]) {
        const ds = byLabel.get(label);
        assert.ok(ds, `dataset "${label}" should exist`);
        assert.equal(ds.hidden, true, `dataset "${label}" should be hidden in modes view`);
    }

    assert.equal(viewer.setEquipmentStageView('totals'), 'totals');
    assert.equal(chart.$equipmentStageView, 'totals');
    assert.equal(chart.options.$equipmentStageView, 'totals');
    byLabel = equipmentDatasetsByLabel(chart);
    for (const label of EQUIPMENT_VIEW_TOTAL_LABELS) {
        const ds = byLabel.get(label);
        assert.ok(ds, `totals dataset "${label}" should exist`);
        assert.ok(!ds.hidden, `totals dataset "${label}" should be visible in totals view`);
    }
    for (const label of [...EQUIPMENT_VIEW_STAGE_LABELS, ...EQUIPMENT_VIEW_MODE_LABELS]) {
        const ds = byLabel.get(label);
        assert.ok(ds, `dataset "${label}" should exist`);
        assert.equal(ds.hidden, true, `dataset "${label}" should be hidden in totals view`);
    }

    assert.equal(viewer.setEquipmentStageView('stages'), 'stages');
    assert.equal(chart.$equipmentStageView, 'stages');
    assert.equal(chart.options.$equipmentStageView, 'stages');
    byLabel = equipmentDatasetsByLabel(chart);
    for (const label of EQUIPMENT_VIEW_MODE_LABELS) {
        const ds = byLabel.get(label);
        assert.ok(ds, `mode dataset "${label}" should exist`);
        assert.equal(ds.hidden, true, `mode dataset "${label}" should be hidden again in stages view`);
    }
    for (const label of EQUIPMENT_VIEW_STAGE_LABELS) {
        const ds = byLabel.get(label);
        assert.ok(ds, `stage dataset "${label}" should exist`);
        assert.ok(!ds.hidden, `stage dataset "${label}" should be visible again in stages view`);
    }

    // Invalid values fall back to the default stages view.
    viewer.setEquipmentStageView('modes');
    assert.equal(viewer.setEquipmentStageView('not-a-real-view'), 'stages');
    assert.equal(chart.$equipmentStageView, 'stages');
    assert.equal(chart.options.$equipmentStageView, 'stages');
    byLabel = equipmentDatasetsByLabel(chart);
    for (const label of EQUIPMENT_VIEW_MODE_LABELS) {
        const ds = byLabel.get(label);
        assert.equal(ds.hidden, true, `mode dataset "${label}" should be hidden after invalid fallback`);
    }
    for (const label of EQUIPMENT_VIEW_STAGE_LABELS) {
        const ds = byLabel.get(label);
        assert.ok(!ds.hidden, `stage dataset "${label}" should be visible after invalid fallback`);
    }
});

test('the #equipmentStageView change listener registered during viewer construction reveals mode-transition datasets', () => {
    const { ctx, viewer } = makeViewer();
    const control = ctx.document.getElementById('equipmentStageView');
    assert.ok(control, 'the harness document should stub the #equipmentStageView control');
    const handlers = (control && control._handlers) ? control._handlers.get('change') : null;
    assert.ok(Array.isArray(handlers) && handlers.length > 0,
        'a change listener should be registered on #equipmentStageView during viewer construction');

    const records = makeEquipmentViewFixture(viewer);
    const chart = viewer.createEquipmentStageChart(records);
    assert.ok(chart, 'equipment stage chart should be created from valid records');

    // Before the listener fires, mode data is hidden behind the default stages view.
    let byLabel = equipmentDatasetsByLabel(chart);
    for (const label of EQUIPMENT_VIEW_MODE_LABELS) {
        const ds = byLabel.get(label);
        assert.ok(ds, `mode dataset "${label}" should exist`);
        assert.equal(ds.hidden, true, `mode dataset "${label}" should start hidden`);
    }

    try { control.value = 'modes'; } catch (err) { /* read-only stub control */ }
    const event = { type: 'change', target: { value: 'modes' } };
    if (typeof control.dispatchEvent === 'function') {
        control.dispatchEvent(event);
    } else {
        for (const fn of handlers) fn.call(control, event);
    }

    assert.equal(chart.$equipmentStageView, 'modes',
        'the change listener should switch the chart to the modes view');
    byLabel = equipmentDatasetsByLabel(chart);
    for (const label of EQUIPMENT_VIEW_MODE_LABELS) {
        const ds = byLabel.get(label);
        assert.ok(ds, `mode dataset "${label}" should exist`);
        assert.ok(!ds.hidden, `mode dataset "${label}" should be visible after the change event`);
    }
    for (const label of [...EQUIPMENT_VIEW_STAGE_LABELS, ...EQUIPMENT_VIEW_TOTAL_LABELS]) {
        const ds = byLabel.get(label);
        assert.ok(ds, `dataset "${label}" should exist`);
        assert.equal(ds.hidden, true, `dataset "${label}" should be hidden after the change event`);
    }
});

/* ------------------------------------------------------------------ */
/* 11) Regression: mode-only equipment ranges and imported Message     */
/*     Center notifications in the automation timeline                 */
/* ------------------------------------------------------------------ */

test('equipmentStageChart renders a mode-only range with the modes view visible and positive mode values', () => {
    const { ctx, viewer } = makeViewer();
    const startMs = Date.parse('2025-08-01T00:00:00Z');
    const slotMs = 15 * 60 * 1000;
    const records = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => makeEquipmentIntervalRecord(
        startMs + i * slotMs,
        {
            heat_mode_time: 300000,
            cool_mode_time: 120000,
            heatcool_mode_time: 60000,
            off_mode_time: 90000,
        }));

    viewer.data = records;
    viewer.filteredData = records;
    viewer.traitSnapshots = {};
    viewer.presenceEvents = [];
    viewer.activeDateRange = { startMs, endMs: startMs + 8 * slotMs };

    const chart = viewer.createEquipmentStageChart(records);
    assert.ok(chart, 'a mode-only equipment range should produce a chart, not null');
    assert.equal(viewer.charts.equipmentStage, chart,
        'viewer.charts.equipmentStage should reference the created chart');

    const emptyEl = ctx.document.getElementById('equipmentStageEmpty');
    assert.ok(emptyEl, 'the harness document should stub #equipmentStageEmpty');
    assert.notEqual(emptyEl.style && emptyEl.style.display, 'block',
        '#equipmentStageEmpty should not be left showing the unavailable state');
    assert.ok(!/unavailable|nothing to chart|No equipment/i.test(String(emptyEl.textContent || '')),
        '#equipmentStageEmpty should not carry a populated unavailable message');

    const datasets = getChartDatasets(chart);
    const byLabel = new Map(datasets.map((ds) => [ds.label, ds]));
    const modeLabels = [
        'Heat Mode (minutes)',
        'Cool Mode (minutes)',
        'Heat+Cool Mode (minutes)',
        'Off Mode (minutes)',
    ];
    for (const label of modeLabels) {
        const ds = byLabel.get(label);
        assert.ok(ds, `mode dataset "${label}" should exist`);
        assert.equal(ds.equipmentView, 'modes', `dataset "${label}" should be tagged as modes`);
        assert.ok(!ds.hidden, `mode dataset "${label}" should be visible initially`);
    }
    for (const ds of datasets) {
        if (ds.equipmentView === 'stages') {
            assert.equal(ds.hidden, true,
                `stages-only dataset "${ds.label}" should be hidden for a mode-only range`);
        }
    }
    assert.equal(chart.$equipmentStageView, 'modes',
        'the initial visible equipment view should be modes');

    let sawPositiveInRange = false;
    for (const label of modeLabels) {
        const data = Array.from(byLabel.get(label).data || []);
        for (const point of data) {
            const x = point && point.x instanceof Date ? point.x.getTime() : (point ? point.x : null);
            const y = point ? point.y : null;
            if (typeof x === 'number' && x >= startMs && x <= startMs + 8 * slotMs &&
                typeof y === 'number' && y > 0) {
                sawPositiveInRange = true;
            }
        }
    }
    assert.ok(sawPositiveInRange,
        'at least one mode dataset should carry a positive y value inside the active range');
    assert.ok(assertDatasetPointsInRange(chart, startMs, startMs + 8 * slotMs, 'equipmentStage') > 0,
        'mode-only equipment points should all lie within the active range');
});

test('equipmentStageChart renders a totals-only range with the totals view visible and run-length/coverage diagnostics', () => {
    const { ctx, viewer } = makeViewer();
    const startMs = Date.parse('2025-08-03T00:00:00Z');
    const slotMs = 15 * 60 * 1000;
    const records = [
        { heating_time: 900000 },
        { heating_time: 900000 },
        { heating_time: 900000 },
        { heating_time: 900000 },
        { cooling_time: 120000 },
        { cooling_time: 120000 },
        { off_time: 900000 },
        { off_time: 900000 },
    ].map((overrides, i) => makeEquipmentIntervalRecord(startMs + i * slotMs, overrides));
    const endMs = startMs + records.length * slotMs;

    viewer.data = records;
    viewer.filteredData = records;
    viewer.traitSnapshots = {};
    viewer.presenceEvents = [];
    viewer.activeDateRange = { startMs, endMs };

    const chart = viewer.createEquipmentStageChart(records);
    assert.ok(chart, 'a totals-only equipment range should produce a chart, not null');
    assert.equal(viewer.charts.equipmentStage, chart,
        'viewer.charts.equipmentStage should reference the created chart');

    const emptyEl = ctx.document.getElementById('equipmentStageEmpty');
    assert.ok(emptyEl, 'the harness document should stub #equipmentStageEmpty');
    assert.notEqual(emptyEl.style && emptyEl.style.display, 'block',
        '#equipmentStageEmpty should not be left showing the unavailable state');
    assert.ok(!/unavailable|nothing to chart|No equipment/i.test(String(emptyEl.textContent || '')),
        '#equipmentStageEmpty should not carry a populated unavailable message');

    const datasets = getChartDatasets(chart);
    const byLabel = new Map(datasets.map((ds) => [ds.label, ds]));
    const totalsLabels = [
        'Heating Total (minutes)',
        'Cooling Total (minutes)',
        'Off Total (minutes)',
    ];
    for (const label of totalsLabels) {
        const ds = byLabel.get(label);
        assert.ok(ds, `totals dataset "${label}" should exist`);
        assert.equal(ds.equipmentView, 'totals', `dataset "${label}" should be tagged as totals`);
        assert.ok(!ds.hidden, `totals dataset "${label}" should be visible initially`);
    }
    for (const ds of datasets) {
        if (ds.equipmentView === 'stages' || ds.equipmentView === 'modes') {
            assert.equal(ds.hidden, true,
                `${ds.equipmentView}-only dataset "${ds.label}" should be hidden for a totals-only range`);
        }
    }
    assert.equal(chart.$equipmentStageView, 'totals',
        'the initial visible equipment view should be totals');
    assert.equal(chart.options && chart.options.$equipmentStageView, 'totals',
        'chart options should record the initial totals view');

    const diagnostics = Array.isArray(chart.$equipmentStageDiagnostics)
        ? Array.from(chart.$equipmentStageDiagnostics)
        : (chart.options && Array.isArray(chart.options.$equipmentDiagnostics)
            ? Array.from(chart.options.$equipmentDiagnostics)
            : []);
    const diagnosticText = diagnostics.join('\n');
    assert.ok(diagnosticText.length > 0, 'totals-only range should expose summary-derived diagnostics');
    const runLengthLine = diagnostics.find((line) => /Run lengths/i.test(String(line)));
    assert.ok(runLengthLine, 'diagnostics should include a run-length line');
    assert.ok(/count=[1-9]\d*/.test(String(runLengthLine)),
        'contiguous heating fixture should report a run count greater than 0: ' + runLengthLine);
    assert.ok(/Short cycles/i.test(diagnosticText), 'diagnostics should include a short-cycle line');
    assert.ok(/Data coverage/i.test(diagnosticText), 'diagnostics should include a data-coverage line');
    assert.ok(/not proven outages/i.test(diagnosticText),
        'coverage diagnostics should be framed as data coverage rather than proven outages');

    let sawPositiveInRange = false;
    for (const label of totalsLabels) {
        const data = Array.from(byLabel.get(label).data || []);
        for (const point of data) {
            const x = point && point.x instanceof Date ? point.x.getTime() : (point ? point.x : null);
            const y = point ? point.y : null;
            if (typeof x === 'number' && x >= startMs && x <= endMs &&
                typeof y === 'number' && y > 0) {
                sawPositiveInRange = true;
            }
        }
    }
    assert.ok(sawPositiveInRange,
        'at least one totals dataset should carry a positive y value inside the active range');
    assert.ok(assertDatasetPointsInRange(chart, startMs, endMs, 'equipmentStage') > 0,
        'totals-only equipment points should all lie within the active range');
});

test('equipmentStageChart still reports unavailable for zero-only and empty equipment fixtures', () => {
    const startMs = Date.parse('2025-08-02T00:00:00Z');
    const slotMs = 15 * 60 * 1000;
    const zeroRecords = [0, 1, 2, 3].map((i) => makeEquipmentIntervalRecord(startMs + i * slotMs, {
        heat_mode_time: 0,
        cool_mode_time: 0,
        heatcool_mode_time: 0,
        off_mode_time: 0,
    }));

    const { ctx, viewer } = makeViewer();
    viewer.data = zeroRecords;
    viewer.filteredData = zeroRecords;
    viewer.traitSnapshots = {};
    viewer.presenceEvents = [];
    viewer.activeDateRange = { startMs, endMs: startMs + 4 * slotMs };

    const zeroChart = viewer.createEquipmentStageChart(zeroRecords);
    assert.equal(zeroChart, null, 'zero-only equipment records should still yield the unavailable state');
    assert.equal(viewer.charts.equipmentStage, null);
    const emptyEl = ctx.document.getElementById('equipmentStageEmpty');
    assert.ok(String(emptyEl.textContent || '').length > 0,
        'zero-only equipment records should populate the unavailable message');
    assert.equal(emptyEl.style.display, 'block',
        'zero-only equipment records should show the unavailable state');

    const { ctx: emptyCtx, viewer: emptyViewer } = makeViewer();
    emptyViewer.data = [];
    emptyViewer.filteredData = [];
    emptyViewer.traitSnapshots = {};
    emptyViewer.presenceEvents = [];
    emptyViewer.activeDateRange = null;
    const emptyChart = emptyViewer.createEquipmentStageChart([]);
    assert.equal(emptyChart, null, 'an empty equipment fixture should still yield the unavailable state');
    assert.equal(emptyViewer.charts.equipmentStage, null);
    const emptyEmptyEl = emptyCtx.document.getElementById('equipmentStageEmpty');
    assert.ok(String(emptyEmptyEl.textContent || '').length > 0);
    assert.equal(emptyEmptyEl.style.display, 'block');
});

test('automationTimeline includes imported Message Center notifications alongside nonempty trait snapshots', () => {
    const { viewer } = makeViewer();
    const notificationMs = Date.parse('2025-01-01T02:00:00Z');
    const traitMs = Date.parse('2025-01-01T07:00:00Z');
    const notificationText = JSON.stringify({
        timestamp: '2025-01-01T02:00:00Z',
        key: 'APP_NOTIFICATION',
        title: 'Away setpoint changed',
        text: 'Setpoint updated from the app',
        priority: 2,
    });
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T12:00:00Z', time_zone: 'UTC' }),
    ];
    const parsed = viewer.getPresenceUtils().parseUserMessageCenter(notificationText, {
        sourcePath: 'user_message_center.jsonl',
    });
    assert.equal(parsed.length, 1, 'the parser should normalize the single Message Center record');

    viewer.userMessages = parsed;
    viewer.data = records;
    viewer.filteredData = records;
    viewer.presenceEvents = [];
    viewer.traitSnapshots = {
        targetTemperatureSettings: makeTraitSnapshotBucket('targetTemperatureSettings', traitMs, {
            currentActorInfo: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        }),
    };
    viewer.activeDateRange = {
        startMs: Date.parse('2025-01-01T00:00:00Z'),
        endMs: Date.parse('2025-01-01T12:00:00Z'),
    };

    const chart = viewer.createAutomationTimelineChart(records);
    assert.ok(chart, 'automation timeline chart should be created');

    const datasets = getChartDatasets(chart);
    const notificationsDataset = datasets.find((ds) =>
        typeof ds.label === 'string' &&
        /^Notifications\s+—\s+explicit_snapshot$/.test(ds.label));
    assert.ok(notificationsDataset,
        'a Notifications — explicit_snapshot dataset should exist');
    const notificationPoints = Array.from(notificationsDataset.data || []);
    const notificationPoint = notificationPoints.find((p) =>
        p && (p.x instanceof Date ? p.x.getTime() : p.x) === notificationMs);
    assert.ok(notificationPoint,
        'the imported notification should appear at its exact recorded timestamp');
    assert.equal(notificationPoint.provenance, 'explicit_snapshot',
        'the imported notification point should report explicit_snapshot provenance');
    const allowedActorLabels = ['Unknown', 'Schedule learning', 'Mobile app', 'Local', 'System/Utility'];
    assert.ok(allowedActorLabels.includes(notificationPoint.actorLabel),
        `notification actor label "${notificationPoint.actorLabel}" should be in the allowed set`);

    const traitEvent = Array.from(chart.$automationTimelineEvents || []).find((ev) =>
        ev && ev.traitKey === 'targetTemperatureSettings' && ev.timestampMs === traitMs);
    assert.ok(traitEvent,
        'the timestamped trait snapshot event should still be present in the timeline');

    // Narrow the active range to exclude the notification timestamp.
    viewer.activeDateRange = {
        startMs: Date.parse('2025-01-01T06:00:00Z'),
        endMs: Date.parse('2025-01-01T12:00:00Z'),
    };
    const narrowChart = viewer.createAutomationTimelineChart(records);
    assert.ok(narrowChart, 'the narrowed automation timeline chart should still be created');
    const narrowDatasets = getChartDatasets(narrowChart);
    const narrowNotificationPoints = [];
    for (const ds of narrowDatasets) {
        if (typeof ds.label === 'string' && /^Notifications\s+—\s+explicit_snapshot$/.test(ds.label)) {
            for (const point of Array.from(ds.data || [])) {
                narrowNotificationPoints.push(point);
            }
        }
    }
    assert.equal(narrowNotificationPoints.some((p) =>
        p && (p.x instanceof Date ? p.x.getTime() : p.x) === notificationMs), false,
    'the out-of-range notification point should be omitted after narrowing activeDateRange');
});

test('automationTimeline ignores an imported notification with no parseable timestamp without throwing', () => {
    const { viewer } = makeViewer();
    const traitMs = Date.parse('2025-01-01T07:00:00Z');
    const records = [
        makeRecord({ interval_start: '2025-01-01T00:00:00Z', time_zone: 'UTC' }),
        makeRecord({ interval_start: '2025-01-01T06:00:00Z', time_zone: 'UTC' }),
    ];
    viewer.userMessages = [{ title: 'No time', key: 'APP_NOTIFICATION' }];
    viewer.data = records;
    viewer.filteredData = records;
    viewer.presenceEvents = [];
    viewer.traitSnapshots = {
        targetTemperatureSettings: makeTraitSnapshotBucket('targetTemperatureSettings', traitMs, {
            currentActorInfo: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        }),
    };
    viewer.activeDateRange = {
        startMs: Date.parse('2025-01-01T00:00:00Z'),
        endMs: Date.parse('2025-01-01T12:00:00Z'),
    };

    let chart = null;
    assert.doesNotThrow(() => {
        chart = viewer.createAutomationTimelineChart(records);
    }, 'an untimestamped notification must not make chart creation throw');
    assert.ok(chart, 'the automation timeline chart should still be created');

    const events = Array.from(chart.$automationTimelineEvents || []);
    assert.equal(events.some((ev) => ev && ev.label === 'No time'), false,
        'an untimestamped notification should not produce a timeline event');
    assert.equal(events.some((ev) => ev && ev.traitKey === 'app_notification'), false,
        'an untimestamped notification should not produce a notification marker');
});

/* ------------------------------------------------------------------ */
/* 11) Round-1 panel models: device health, maintenance, RCS and      */
/*     utility programs                                               */
/* ------------------------------------------------------------------ */

test('device health panel labels regular coverage without claiming a proven outage', () => {
    const { viewer } = makeViewer();
    const startMs = Date.parse('2025-10-01T00:00:00Z');
    const records = [0, 1, 2, 3].map((i) => makeEquipmentIntervalRecord(startMs + i * 15 * 60 * 1000));
    viewer.data = records;
    viewer.filteredData = records;
    viewer.traitSnapshots = {};
    viewer.traitContext = {};
    viewer.currentTraits = {};
    viewer.presenceEvents = [];
    viewer.activeDateRange = { startMs, endMs: startMs + 3 * 15 * 60 * 1000 };

    const panel = viewer.renderDeviceHealthPanel();
    assert.equal(panel, viewer.deviceHealthPanel,
        'renderDeviceHealthPanel should return the object stored on viewer.deviceHealthPanel');
    assert.equal(panel.hasCoverageGaps, false, 'contiguous 15-minute records have no coverage gaps');
    assert.equal(Array.from(panel.gaps).length, 0, 'contiguous records yield no gap entries');
    assert.equal(panel.sparseRange, false, 'contiguous 15-minute records are not sparse');

    const notice = typeof panel.coverageNotice === 'string' && panel.coverageNotice
        ? panel.coverageNotice : panel.coverageNote;
    assert.equal(typeof notice, 'string', 'the panel should expose a coverage notice string');
    assert.ok(notice.length > 0, 'the coverage notice should not be empty');
    assert.match(notice, /coverage/i, 'the notice should describe data coverage');
    assert.match(notice, /not a proven device outage/i,
        'the coverage notice must explicitly avoid claiming a proven outage');

    assert.ok(Array.isArray(Array.from(panel.warnings)) && Array.from(panel.warnings).length > 0,
        'missing trait snapshots should be reported as warnings rather than offline claims');
    const warnings = Array.from(panel.warnings);
    assert.ok(warnings.every((w) => !/\bdevice is offline\b/i.test(w.message || '')),
        'warnings must not assert the device is offline');
    assert.ok(warnings.some((w) => /availability/i.test(w.message || '')),
        'trait warnings should describe data availability');
});

test('device health panel reports real range gaps with in-range bounds', () => {
    const { viewer } = makeViewer();
    const startMs = Date.parse('2025-10-02T00:00:00Z');
    const endMs = startMs + 60 * 60 * 1000;
    const records = [
        makeEquipmentIntervalRecord(startMs),
        makeEquipmentIntervalRecord(endMs),
    ];
    viewer.data = records;
    viewer.filteredData = records;
    viewer.traitSnapshots = {};
    viewer.traitContext = {};
    viewer.currentTraits = {};
    viewer.presenceEvents = [];
    viewer.activeDateRange = { startMs, endMs };

    const panel = viewer.renderDeviceHealthPanel();
    assert.equal(panel, viewer.deviceHealthPanel);
    assert.equal(panel.hasCoverageGaps, true,
        'a 60-minute jump against the 15-minute nominal interval must set hasCoverageGaps');
    const gaps = Array.from(panel.gaps);
    assert.equal(gaps.length, 1, 'the single skipped hour should be one coverage gap');
    assert.ok(gaps[0].startMs >= startMs && gaps[0].startMs <= endMs,
        'gap start must lie inside the selected range');
    assert.ok(gaps[0].endMs >= startMs && gaps[0].endMs <= endMs,
        'gap end must lie inside the selected range');
    assert.equal(gaps[0].startMs, startMs);
    assert.equal(gaps[0].endMs, endMs);
    const notice = typeof panel.coverageNotice === 'string' && panel.coverageNotice
        ? panel.coverageNotice : panel.coverageNote;
    assert.match(notice, /missing data coverage/i,
        'gaps must be labeled as missing data coverage');
    assert.match(notice, /not a proven device outage/i,
        'gaps must not be labeled as a proven outage');
});

test('maintenance panel exposes snapshot filter fields, reminders and message-center limitations', () => {
    // Unknown filter state: every derived field stays null rather than fabricated.
    const { viewer: emptyViewer } = makeViewer();
    emptyViewer.data = [];
    emptyViewer.filteredData = [];
    emptyViewer.traitSnapshots = {};
    emptyViewer.traitContext = {};
    emptyViewer.currentTraits = {};
    emptyViewer.userMessages = [];
    emptyViewer.activeDateRange = null;

    const emptyPanel = emptyViewer.renderMaintenancePanel();
    assert.equal(emptyPanel, emptyViewer.maintenancePanel,
        'renderMaintenancePanel should return the object stored on viewer.maintenancePanel');
    const emptyFilter = emptyPanel.filter;
    assert.equal(emptyFilter.runtimeHours, null, 'missing runtime must remain null');
    assert.equal(emptyFilter.thresholdHours, null, 'missing threshold must remain null');
    assert.equal(emptyFilter.percentUsed, null, 'missing percent must remain null');
    assert.equal(emptyFilter.replacementNeeded, null, 'missing replacement flag must remain null');
    assert.equal(emptyFilter.level, null, 'missing level must remain null');
    assert.equal(emptyFilter.lastChangedDate, null, 'missing last-changed date must remain null');
    assert.equal(typeof emptyPanel.messageCenterLimitNote, 'string');
    assert.ok(emptyPanel.messageCenterLimitNote.length > 0,
        'messageCenterLimitNote should be a non-empty string');
    assert.match(emptyPanel.messageCenterLimitNote, /message center/i,
        'messageCenterLimitNote should describe message-center limitations');

    // Populated filter + air-filter reminder from the message center.
    const { viewer } = makeViewer();
    const changedMs = Date.parse('2025-03-10T12:00:00Z');
    const reminderMs = Date.parse('2025-03-11T08:30:00Z');
    viewer.data = [];
    viewer.filteredData = [];
    viewer.traitSnapshots = {};
    viewer.currentTraits = {};
    viewer.presenceEvents = [];
    viewer.activeDateRange = null;
    viewer.traitContext = {
        filterReminder: {
            available: true,
            stale: false,
            runtimeHours: 500,
            thresholdHours: 600,
            replacementNeeded: false,
            lastChangedDate: '2025-03-10T12:00:00Z',
        },
    };
    viewer.userMessages = [{
        id: 'filter-msg-1',
        key: 'air_filter_reminder',
        title: 'Air filter reminder',
        text: 'Replace the air filter soon',
        timestampMs: reminderMs,
    }];

    const panel = viewer.renderMaintenancePanel();
    assert.equal(panel, viewer.maintenancePanel);
    const filter = panel.filter;
    assert.equal(filter.runtimeHours, 500, 'runtime hours should come from the filter snapshot');
    assert.equal(filter.thresholdHours, 600, 'replacement threshold should come from the filter snapshot');
    assert.equal(filter.runtimeSeconds, 500 * 3600, 'runtime seconds should derive from runtime hours');
    assert.equal(filter.thresholdSeconds, 600 * 3600,
        'threshold seconds should derive from threshold hours');
    assert.ok(typeof filter.percentUsed === 'number' && Math.abs(filter.percentUsed - (500 / 600) * 100) < 0.01,
        'percent used should derive from runtime vs threshold');
    assert.equal(filter.replacementNeeded, false,
        'replacement needed should reflect runtime below threshold');
    assert.equal(filter.level, 'due_soon', '83% usage should be classified as due soon');
    assert.equal(filter.lastChangedDate, '2025-03-10T12:00:00.000Z',
        'last_changed date should preserve the recorded timestamp');
    assert.equal(filter.filterChangedDate, filter.lastChangedDate);

    const reminders = Array.from(panel.reminders);
    const reminder = reminders.find((r) => r && /air[_\- ]?filter/i.test(`${r.type} ${r.id} ${r.name}`));
    assert.ok(reminder, 'the air_filter_reminder message-center entry should surface in reminders');
    assert.equal(reminder.timestampMs, reminderMs, 'the reminder should preserve its timestamp');
    assert.equal(reminder.timestampIso, new Date(reminderMs).toISOString());
    assert.equal(reminder.provenance, 'user_message_center',
        'the reminder should carry user_message_center provenance');
    assert.ok(reminders.every((r) => r && typeof r.provenance === 'string' && r.provenance.length > 0),
        'every reminder should carry provenance');
});

test('Remote Comfort Sensing panel distinguishes single snapshots from recorded sensor history', () => {
    const snapshotMs = Date.parse('2025-11-01T10:00:00Z');
    const rangeStart = Date.parse('2025-11-01T00:00:00Z');
    const rangeEnd = Date.parse('2025-11-02T00:00:00Z');

    const makeSensorBucket = (traitKey, payload, logTimeMs) => ({
        traitKey,
        available: true,
        stale: false,
        logTime: logTimeMs,
        latest: {
            traitKey,
            sourcePath: traitKey + '.json',
            payload,
            logTime: logTimeMs,
            available: true,
            stale: false,
        },
    });

    const makeSingleSnapshotViewer = () => {
        const { viewer } = makeViewer();
        const identity = {
            entityResourceId: 'sensor-bedroom-1',
            deviceName: 'Bedroom Sensor',
            status: 'ok',
        };
        viewer.data = [];
        viewer.filteredData = [];
        viewer.traitSnapshots = {
            remoteSensorTemperature: makeSensorBucket('remoteSensorTemperature',
                Object.assign({ temperature: 21.5 }, identity), snapshotMs),
            remoteSensorHumidity: makeSensorBucket('remoteSensorHumidity',
                Object.assign({ humidity: 48 }, identity), snapshotMs),
            remoteSensorBattery: makeSensorBucket('remoteSensorBattery',
                Object.assign({ battery: 87 }, identity), snapshotMs),
        };
        viewer.traitContext = {};
        viewer.currentTraits = {};
        viewer.presenceEvents = [];
        viewer.activeDateRange = { startMs: rangeStart, endMs: rangeEnd };
        return viewer;
    };

    const singleViewer = makeSingleSnapshotViewer();
    const singlePanel = singleViewer.renderRcsPanel();
    assert.equal(singlePanel, singleViewer.rcsPanel,
        'renderRcsPanel should return the object stored on viewer.rcsPanel');
    assert.equal(singlePanel.snapshotOnly, true,
        'one timestamp per sensor is snapshot-only');
    assert.equal(singlePanel.hasSensorHistory, false,
        'one timestamp per sensor is not recorded sensor history');
    assert.match(singlePanel.snapshotNotice, /single trait snapshots/i);
    assert.match(singlePanel.snapshotNotice, /must not be read as historical sensor curves/i);

    const singleSensors = Array.from(singlePanel.sensors);
    assert.equal(singleSensors.length, 1, 'the three metric buckets should merge into one sensor');
    const sensor = singleSensors[0];
    assert.equal(sensor.id, 'sensor-bedroom-1', 'sensor rows should preserve entity metadata');
    assert.equal(sensor.entityResourceId, 'sensor-bedroom-1');
    assert.equal(sensor.name, 'Bedroom Sensor');
    assert.equal(sensor.temperature, 21.5);
    assert.equal(sensor.humidity, 48);
    assert.equal(sensor.battery, 87);
    assert.equal(sensor.status, 'ok');
    assert.equal(sensor.timestampMs, snapshotMs);
    assert.ok(typeof sensor.recencyLabel === 'string' && sensor.recencyLabel.length > 0,
        'sensor rows should carry a recency label');
    assert.equal(sensor.recencyMs >= 0, true, 'sensor rows should carry recency milliseconds');

    // Multi-timestamp recorded history for the same sensor in the selected range.
    const { viewer: historyViewer } = makeViewer();
    const historyMs1 = Date.parse('2025-11-01T09:00:00Z');
    const historyMs2 = Date.parse('2025-11-01T10:00:00Z');
    const historyIdentity = {
        entityResourceId: 'sensor-bedroom-1',
        deviceName: 'Bedroom Sensor',
        status: 'ok',
    };
    const historyEntry = (ms, temperature) => ({
        traitKey: 'remoteSensorTemperature',
        sourcePath: 'remoteSensorTemperature.json',
        logTime: ms,
        available: true,
        stale: false,
        payload: Object.assign({ temperature }, historyIdentity),
    });
    historyViewer.data = [];
    historyViewer.filteredData = [];
    historyViewer.traitSnapshots = {
        remoteSensorTemperature: {
            traitKey: 'remoteSensorTemperature',
            available: true,
            stale: false,
            logTime: historyMs2,
            latest: historyEntry(historyMs2, 22),
            entries: [historyEntry(historyMs1, 21), historyEntry(historyMs2, 22)],
        },
    };
    historyViewer.traitContext = {};
    historyViewer.currentTraits = {};
    historyViewer.presenceEvents = [];
    historyViewer.activeDateRange = { startMs: rangeStart, endMs: rangeEnd };

    const historyPanel = historyViewer.renderRcsPanel();
    assert.equal(historyPanel, historyViewer.rcsPanel);
    assert.equal(historyPanel.hasSensorHistory, true,
        'two distinct in-range recorded timestamps should count as sensor history');
    assert.equal(historyPanel.snapshotOnly, false,
        'recorded history should turn off snapshotOnly');
    const historySensors = Array.from(historyPanel.sensors);
    assert.equal(historySensors.length, 1);
    assert.equal(historySensors[0].entityResourceId, 'sensor-bedroom-1');
    assert.equal(historySensors[0].temperature, 22, 'the latest recorded temperature should be shown');
    assert.equal(historySensors[0].timestampMs, historyMs2);
    assert.equal(historySensors[0].sampleCount, 2, 'both in-range timestamps should be counted');
});

test('utility program panel exposes event metadata, excludes out-of-range events and avoids synthesizing history', () => {
    const rangeStart = Date.parse('2025-12-01T00:00:00Z');
    const rangeEnd = Date.parse('2025-12-02T00:00:00Z');
    const seasonalMs = Date.parse('2025-12-01T08:00:00Z');
    const demandMs = Date.parse('2025-12-01T14:00:00Z');
    const outOfRangeMs = Date.parse('2025-11-20T08:00:00Z');

    const actionBucket = (traitKey, entries) => ({
        traitKey,
        available: true,
        stale: false,
        logTime: entries[entries.length - 1].logTime,
        latest: entries[entries.length - 1],
        entries,
    });
    const actionEntry = (traitKey, ms, payload) => ({
        traitKey,
        sourcePath: traitKey + '.json',
        logTime: ms,
        available: true,
        stale: false,
        payload,
    });

    const { viewer } = makeViewer();
    viewer.data = [];
    viewer.filteredData = [];
    viewer.traitContext = {};
    viewer.currentTraits = {};
    viewer.presenceEvents = [];
    viewer.activeDateRange = { startMs: rangeStart, endMs: rangeEnd };
    viewer.traitSnapshots = {
        seasonalSavingsAction: actionBucket('seasonalSavingsAction', [
            actionEntry('seasonalSavingsAction', seasonalMs, {
                eventGuid: 'seasonal-evt-1',
                state: 'active',
                scheduleMode: 'seasonal_shift',
                stopReason: 'schedule_end',
                currentActorInfo: 'HVAC_ACTOR_METHOD_MOBILE_APP',
                timeOfAction: seasonalMs,
            }),
            actionEntry('seasonalSavingsAction', outOfRangeMs, {
                eventGuid: 'seasonal-evt-old',
                state: 'active',
                scheduleMode: 'seasonal_shift',
                stopReason: 'schedule_end',
                timeOfAction: outOfRangeMs,
            }),
        ]),
        demandResponseAction: actionBucket('demandResponseAction', [
            actionEntry('demandResponseAction', demandMs, {
                eventGuid: 'demand-evt-1',
                state: 'active',
                scheduleMode: 'demand_shed',
                stopReason: 'event_complete',
                currentActorInfo: 'HVAC_ACTOR_METHOD_STRUCTURE_OR_UTILITY',
                timeOfAction: demandMs,
            }),
        ]),
    };

    const panel = viewer.renderUtilityProgramPanel();
    assert.equal(panel, viewer.utilityProgramPanel,
        'renderUtilityProgramPanel should return the object stored on viewer.utilityProgramPanel');
    assert.equal(panel.hasProgramEvents, true);
    const events = Array.from(panel.events);
    assert.equal(events.length, 2, 'only in-range events should be exposed');

    const seasonal = events.find((ev) => ev && ev.eventGuid === 'seasonal-evt-1');
    assert.ok(seasonal, 'the in-range seasonal-savings event should be present');
    assert.equal(seasonal.program, 'seasonal-savings');
    assert.equal(seasonal.kind, 'action');
    assert.equal(seasonal.eventGuid, 'seasonal-evt-1');
    assert.equal(seasonal.state, 'active');
    assert.equal(seasonal.scheduleMode, 'seasonal_shift');
    assert.equal(seasonal.stopReason, 'schedule_end');
    assert.equal(typeof seasonal.actorLabel, 'string');
    assert.ok(seasonal.actorLabel.length > 0, 'events should carry an actor label');
    assert.equal(seasonal.provenance, 'utility/seasonal savings');
    assert.equal(seasonal.timestampMs, seasonalMs);
    assert.equal(seasonal.inRange, true);

    const demand = events.find((ev) => ev && ev.eventGuid === 'demand-evt-1');
    assert.ok(demand, 'the in-range demand-response event should be present');
    assert.equal(demand.program, 'demand-response');
    assert.equal(demand.eventGuid, 'demand-evt-1');
    assert.equal(demand.scheduleMode, 'demand_shed');
    assert.equal(demand.stopReason, 'event_complete');
    assert.equal(demand.provenance, 'utility/seasonal savings');
    assert.ok(demand.actorLabel.length > 0, 'demand-response events should carry an actor label');

    assert.equal(events.some((ev) => ev && ev.eventGuid === 'seasonal-evt-old'), false,
        'an event outside activeDateRange must be excluded');
    assert.equal(panel.currentSettings.latestSnapshotOnly, true,
        'currentSettings must remain labeled as latest-snapshot only');
    assert.match(panel.currentSettings.snapshotNotice, /latest snapshot/i);

    // Metadata-only / empty input: no events, warnings present, no throw.
    const { viewer: emptyViewer } = makeViewer();
    emptyViewer.data = [];
    emptyViewer.filteredData = [];
    emptyViewer.traitSnapshots = {};
    emptyViewer.traitContext = {};
    emptyViewer.currentTraits = {};
    emptyViewer.presenceEvents = [];
    emptyViewer.activeDateRange = { startMs: rangeStart, endMs: rangeEnd };
    let emptyPanel = null;
    assert.doesNotThrow(() => {
        emptyPanel = emptyViewer.renderUtilityProgramPanel();
    }, 'empty metadata input must not throw');
    assert.equal(emptyPanel, emptyViewer.utilityProgramPanel);
    assert.equal(emptyPanel.hasProgramEvents, false);
    assert.equal(Array.from(emptyPanel.events).length, 0);
    assert.ok(Array.isArray(Array.from(emptyPanel.warnings)) && Array.from(emptyPanel.warnings).length > 0,
        'missing utility traits should yield warnings');

    // Snapshot-only current-state trait must not synthesize an in-range event.
    const { viewer: snapshotViewer } = makeViewer();
    snapshotViewer.data = [];
    snapshotViewer.filteredData = [];
    snapshotViewer.traitContext = {};
    snapshotViewer.currentTraits = {};
    snapshotViewer.presenceEvents = [];
    snapshotViewer.activeDateRange = { startMs: rangeStart, endMs: rangeEnd };
    snapshotViewer.traitSnapshots = {
        seasonalSavings: makeTraitSnapshotBucket('seasonalSavings', seasonalMs, {
            state: 'enrolled',
            scheduleMode: 'seasonal_shift',
        }),
    };
    let snapshotPanel = null;
    assert.doesNotThrow(() => {
        snapshotPanel = snapshotViewer.renderUtilityProgramPanel();
    }, 'snapshot-only state must not throw');
    assert.equal(snapshotPanel, snapshotViewer.utilityProgramPanel);
    assert.equal(snapshotPanel.hasProgramEvents, false,
        'a snapshot-only current-state trait must not synthesize a historical event');
    assert.equal(Array.from(snapshotPanel.events).length, 0);
    assert.equal(snapshotPanel.currentSettings.latestSnapshotOnly, true);
});

/* ------------------------------------------------------------------ */
/* 10) Remote Comfort Sensing Chart (createRcsChart)                   */
/* ------------------------------------------------------------------ */

function installCountingChartStub(ctx) {
    const BaseChart = ctx.sandbox.Chart;
    const stats = { constructed: 0, destroyed: 0 };
    ctx.sandbox.Chart = class CountingChartStub extends BaseChart {
        constructor(canvas, config) {
            super(canvas, config);
            stats.constructed += 1;
        }
        destroy() {
            stats.destroyed += 1;
            return super.destroy();
        }
    };
    return stats;
}

function makeRcsFixture() {
    const sampleMs1 = Date.parse('2025-11-01T09:00:00Z');
    const sampleMs2 = Date.parse('2025-11-01T10:00:00Z');
    const snapshotMs = Date.parse('2025-11-01T11:00:00Z');
    const rangeStartMs = Date.parse('2025-11-01T00:00:00Z');
    const rangeEndMs = Date.parse('2025-11-02T00:00:00Z');
    const identity = {
        entityResourceId: 'sensor-bedroom-1',
        deviceName: 'Bedroom Sensor',
        status: 'ok',
    };
    const entry = (ms, temperature) => ({
        traitKey: 'remoteSensorTemperature',
        sourcePath: 'remoteSensorTemperature.json',
        logTime: ms,
        available: true,
        stale: false,
        payload: Object.assign({ temperature }, identity),
    });
    const records = [
        {
            x: sampleMs1,
            timestampMs: sampleMs1,
            timestamp: sampleMs1,
            temperature: 21,
            sensorId: 'sensor-bedroom-1',
            sensorName: 'Bedroom Sensor',
            entityResourceId: 'sensor-bedroom-1',
        },
        {
            x: sampleMs2,
            timestampMs: sampleMs2,
            timestamp: sampleMs2,
            temperature: 22,
            sensorId: 'sensor-bedroom-1',
            sensorName: 'Bedroom Sensor',
            entityResourceId: 'sensor-bedroom-1',
        },
    ];
    return {
        sampleMs1,
        sampleMs2,
        snapshotMs,
        rangeStartMs,
        rangeEndMs,
        latestTemperature: 26,
        records,
        traitSnapshots: {
            remoteSensorTemperature: {
                traitKey: 'remoteSensorTemperature',
                available: true,
                stale: false,
                logTime: snapshotMs,
                latest: entry(snapshotMs, 26),
                entries: [
                    entry(sampleMs1, 21),
                    entry(sampleMs2, 22),
                    entry(snapshotMs, 26),
                ],
            },
        },
    };
}

function makeRcsViewer() {
    const { ctx, viewer } = makeViewer();
    const stats = installCountingChartStub(ctx);
    viewer.data = [];
    viewer.filteredData = [];
    viewer.traitSnapshots = {};
    viewer.traitContext = {};
    viewer.currentTraits = {};
    viewer.presenceEvents = [];
    return { ctx, viewer, stats };
}

function makeHistoryRcsViewer() {
    const fixture = makeRcsFixture();
    const created = makeRcsViewer();
    created.viewer.traitSnapshots = fixture.traitSnapshots;
    created.viewer.activeDateRange = {
        startMs: fixture.rangeStartMs,
        endMs: fixture.rangeEndMs,
    };
    return Object.assign(created, { fixture });
}

function assertPlainSerializablePayload(payload, label) {
    assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload),
        `${label}: payload should be a plain object`);
    assert.equal(Object.prototype.toString.call(payload), '[object Object]',
        `${label}: payload should have a plain object tag`);
    let serialized = '';
    assert.doesNotThrow(() => { serialized = JSON.stringify(payload); },
        `${label}: payload should be JSON serializable`);
    assert.equal(typeof serialized, 'string');
    const seen = new Set();
    const visit = (value) => {
        if (!value || typeof value !== 'object') {
            assert.notEqual(typeof value, 'function',
                `${label}: payload must not contain function values`);
            return;
        }
        assert.equal(seen.has(value), false, `${label}: payload must not contain cycles`);
        seen.add(value);
        for (const key of Object.keys(value)) visit(value[key]);
    };
    visit(payload);
    const parsed = JSON.parse(serialized);
    assert.equal(parsed.rendered, payload.rendered,
        `${label}: rendered flag should survive serialization`);
    return parsed;
}

test('Remote Comfort Sensing Chart: createRcsChart builds no Chart without sensor history and destroys an existing instance', () => {
    const { ctx, viewer, stats } = makeRcsViewer();

    // Seed a previously created RCS chart instance via the installed stub.
    const canvas = ctx.sandbox.document.getElementById('rcsChart');
    const existing = new ctx.sandbox.Chart(canvas, { data: { datasets: [] } });
    assert.equal(stats.constructed, 1, 'seeding the existing chart uses one construction');
    stats.constructed = 0;
    stats.destroyed = 0;
    viewer.charts = { rcs: existing };

    let returned;
    assert.doesNotThrow(() => {
        returned = viewer.createRcsChart([]);
    }, 'createRcsChart with no sensor history must not throw');

    assert.equal(returned, null, 'no-sensor-history createRcsChart should return a falsy value');
    assert.equal(stats.constructed, 0, 'no Chart should be constructed without sensor history');
    assert.equal(stats.destroyed, 1, 'the previously created rcsChart should be destroyed');
    assert.equal(viewer.charts.rcs, null, 'the stale rcsChart reference should be cleared');

    const payload = viewer.rcsChartPayload;
    assertPlainSerializablePayload(payload, 'no-history payload');
    assert.equal(payload.rendered, false);
    assert.equal(payload.reason, 'no_sensor_history');
    assert.equal(payload.hasSensorHistory, false);
    assert.equal(payload.snapshotOnly, true);
    assert.equal(Array.from(payload.datasets).length, 0);
    assert.equal(Array.from(payload.points).length, 0);

    const emptyEl = ctx.sandbox.document.getElementById('rcsChartEmptyState');
    assert.equal(emptyEl.style.display, 'block',
        'the empty-state element should be shown when there is no sensor history');
});

test('Remote Comfort Sensing Chart: createRcsChart emits only recorded sensor timestamps and retains sensor identity', () => {
    const { viewer, stats, fixture } = makeHistoryRcsViewer();
    const fixtureTimestamps = new Set([fixture.sampleMs1, fixture.sampleMs2]);
    const chart = viewer.createRcsChart(fixture.records);

    assert.ok(chart, 'a recorded-history chart should be constructed');
    assert.equal(stats.constructed, 1);
    const payload = viewer.rcsChartPayload;
    assert.equal(payload.rendered, true);
    assert.equal(payload.reason, null);

    const points = Array.from(payload.points);
    assert.equal(points.length, fixtureTimestamps.size,
        'one point should be emitted per recorded sample');
    for (const point of points) {
        assert.equal(fixtureTimestamps.has(point.x), true,
            `point x ${point.x} must be an actual recorded fixture timestamp`);
        assert.equal(point.recorded, true);
        assert.equal(point.synthetic, false);
    }
    // No interpolated/forward-filled points between the recorded timestamps.
    for (const point of points) {
        const between = fixture.sampleMs1 < point.x && point.x < fixture.sampleMs2;
        assert.equal(between, false,
            'no point should be synthesized between recorded timestamps');
    }
    // Explicitly verify the gap midpoint did not get a synthetic point.
    const midpoint = Math.floor((fixture.sampleMs1 + fixture.sampleMs2) / 2);
    assert.equal(points.some((point) => point.x === midpoint), false,
        'the midpoint between recorded samples must not be populated');

    const datasets = Array.from(payload.datasets);
    assert.equal(datasets.length, 1);
    const dataset = datasets[0];
    assert.equal(dataset.metric, 'temperature');
    assert.equal(dataset.sensorId, 'sensor-bedroom-1');
    assert.equal(dataset.sensorName, 'Bedroom Sensor');
    assert.equal(dataset.entityResourceId, 'sensor-bedroom-1');
    assert.equal(Array.from(dataset.data).length, fixtureTimestamps.size);
    for (const point of Array.from(dataset.data)) {
        assert.equal(fixtureTimestamps.has(point.x), true);
        assert.equal(point.sensorId, 'sensor-bedroom-1');
        assert.equal(point.sensorName, 'Bedroom Sensor');
        assert.equal(point.entityResourceId, 'sensor-bedroom-1');
    }

    const chartDatasets = getChartDatasets(chart);
    assert.equal(chartDatasets.length, 1);
    assert.equal(chartDatasets[0].sensorId, 'sensor-bedroom-1');
    assert.equal(chartDatasets[0].entityResourceId, 'sensor-bedroom-1');
});

test('Remote Comfort Sensing Chart: createRcsChart keeps latest snapshot values in annotations only', () => {
    const { viewer, fixture } = makeHistoryRcsViewer();
    viewer.createRcsChart(fixture.records);
    const payload = viewer.rcsChartPayload;

    const points = Array.from(payload.points);
    assert.equal(points.some((point) => point.x === fixture.snapshotMs), false,
        'the latest snapshot timestamp must not appear as a historical point');
    assert.equal(points.some((point) => point.y === fixture.latestTemperature), false,
        'the latest snapshot value must not appear in points');

    const annotations = Array.from(payload.annotations);
    assert.ok(annotations.length > 0, 'latest snapshot annotations should be present');
    const latest = annotations.find((annotation) =>
        /latest snapshot/i.test(String(annotation.label || '')) &&
        annotation.metric === 'temperature');
    assert.ok(latest, 'a temperature annotation labeled as latest snapshot should exist');
    assert.equal(latest.type, 'latest_snapshot');
    assert.equal(latest.value, fixture.latestTemperature);
    assert.equal(latest.timestampMs, fixture.snapshotMs,
        'the annotation should record its own timestamp');
    assert.equal(latest.isHistorical, false);
    assert.equal(latest.snapshotOnly, true);
});

test('Remote Comfort Sensing Chart: createRcsChart payload range bounds match the active date range', () => {
    const { viewer, fixture } = makeHistoryRcsViewer();
    viewer.createRcsChart(fixture.records);
    const payload = viewer.rcsChartPayload;
    assert.equal(payload.rangeStartMs, fixture.rangeStartMs);
    assert.equal(payload.rangeEndMs, fixture.rangeEndMs);
    assert.equal(payload.rangeStartMs, viewer.activeDateRange.startMs);
    assert.equal(payload.rangeEndMs, viewer.activeDateRange.endMs);
    for (const dataset of Array.from(payload.datasets)) {
        assert.equal(dataset.rangeStartMs, viewer.activeDateRange.startMs);
        assert.equal(dataset.rangeEndMs, viewer.activeDateRange.endMs);
    }
});

test('Remote Comfort Sensing Chart: createRcsChart is null-safe with missing canvas, missing Chart global and throwing renderRcsPanel', () => {
    // 1) Missing canvas.
    {
        const { ctx, viewer, fixture } = makeHistoryRcsViewer();
        const doc = ctx.sandbox.document;
        const originalGetElementById = doc.getElementById.bind(doc);
        doc.getElementById = (id) => (id === 'rcsChart' ? null : originalGetElementById(id));
        let returned;
        assert.doesNotThrow(() => {
            returned = viewer.createRcsChart(fixture.records);
        }, 'missing canvas must not throw');
        assert.ok(!returned, 'missing canvas should not yield a chart');
        assertPlainSerializablePayload(viewer.rcsChartPayload, 'missing-canvas payload');
    }

    // 2) Missing global Chart constructor.
    {
        const { ctx, viewer, fixture } = makeHistoryRcsViewer();
        delete ctx.sandbox.Chart;
        let returned;
        assert.doesNotThrow(() => {
            returned = viewer.createRcsChart(fixture.records);
        }, 'missing Chart global must not throw');
        assert.ok(!returned, 'missing Chart global should not yield a chart');
        const payload = viewer.rcsChartPayload;
        assertPlainSerializablePayload(payload, 'missing-Chart payload');
        assert.equal(payload.rendered, true);
    }

    // 3) Throwing renderRcsPanel implementation.
    {
        const { viewer, fixture } = makeHistoryRcsViewer();
        viewer.renderRcsPanel = () => { throw new Error('renderRcsPanel exploded'); };
        let returned;
        assert.doesNotThrow(() => {
            returned = viewer.createRcsChart(fixture.records);
        }, 'a throwing renderRcsPanel must not escape createRcsChart');
        const payload = viewer.rcsChartPayload;
        assertPlainSerializablePayload(payload, 'throwing-renderRcsPanel payload');
        assert.equal(typeof payload.rendered, 'boolean');
        assert.equal(payload.reason === 'no_sensor_history' || payload.rendered === true, true,
            'payload must reflect either rendered history or the no-history fallback');
        assert.ok(Array.isArray(Array.from(payload.points)),
            'payload points should remain an array');
        assert.ok(Array.isArray(Array.from(payload.datasets)),
            'payload datasets should remain an array');
    }
});

test('Remote Comfort Sensing Chart: createRcsChart renders recorded samples from trait snapshot buckets with logTime and payload entries', () => {
    const { ctx, viewer, stats } = makeRcsViewer();
    const sampleMs1 = Date.parse('2025-11-01T09:00:00Z');
    const sampleMs2 = Date.parse('2025-11-01T10:00:00Z');
    const snapshotMs = Date.parse('2025-11-01T11:00:00Z');
    const snapshotTemperature = 26;
    const entityResourceId = 'sensor-entity-1';
    const entry = (ms, temperature) => ({
        traitKey: 'remoteSensorTemperature',
        sourcePath: 'remoteSensorTemperature.json',
        available: true,
        stale: false,
        logTime: ms,
        entityResourceId: entityResourceId,
        payload: { temperature, entityResourceId: entityResourceId },
    });
    // Real trait-snapshot upload shape: a RemoteSensorTemperature bucket whose
    // entries carry logTime plus a nested payload, not sensor-tagged chart rows.
    viewer.traitSnapshots = {
        remoteSensorTemperature: {
            traitKey: 'remoteSensorTemperature',
            available: true,
            stale: false,
            entityResourceIds: [entityResourceId],
            sourcePaths: ['remoteSensorTemperature.json'],
            logTime: snapshotMs,
            entries: [
                entry(sampleMs1, 21),
                entry(sampleMs2, 22),
            ],
        },
    };
    // Latest trait snapshot lives in the current trait snapshot, not history.
    viewer.currentTraits = {
        remoteSensorTemperature: {
            traitKey: 'remoteSensorTemperature',
            logTime: snapshotMs,
            payload: { temperature: snapshotTemperature, entityResourceId },
        },
    };
    viewer.activeDateRange = {
        startMs: Date.parse('2025-11-01T00:00:00Z'),
        endMs: Date.parse('2025-11-02T00:00:00Z'),
    };
    const recordedTimestamps = [sampleMs1, sampleMs2];
    const recordedTimestampSet = new Set(recordedTimestamps);
    // Regular HVAC-shaped chart records: no sensor identity and no sensor timestamps.
    const dataToUse = [
        { interval_start: '2025-11-01T09:30:00Z', indoor_temp: 21, heating_target: 20, cooling_target: 24 },
        { interval_start: '2025-11-01T10:30:00Z', indoor_temp: 22, heating_target: 20, cooling_target: 24 },
    ];

    const panel = viewer.renderRcsPanel();
    assert.equal(panel.hasSensorHistory, true,
        'a bucket with two recorded logTime entries must expose sensor history');
    const panelSensor = Array.from(panel.sensors)[0];
    assert.ok(panelSensor, 'the trait snapshot bucket should materialize one sensor');
    assert.equal(panelSensor.entityResourceId, entityResourceId);
    const panelSampleTimes = Array.from(panelSensor.samples).map((sample) => sample.timestampMs);
    assert.equal(panelSampleTimes.includes(sampleMs1), true,
        'panel samples should expose the first recorded logTime');
    assert.equal(panelSampleTimes.includes(sampleMs2), true,
        'panel samples should expose the second recorded logTime');

    const chart = viewer.createRcsChart(dataToUse);
    assert.ok(chart, 'recorded history from a trait snapshot bucket should construct a chart');
    assert.equal(stats.constructed, 1);

    const payload = viewer.rcsChartPayload;
    assertPlainSerializablePayload(payload, 'trait-snapshot-bucket payload');
    assert.equal(payload.rendered, true);
    assert.equal(payload.reason, null);
    assert.equal(payload.hasSensorHistory, true);

    // Points come only from the recorded bucket logTime values, sorted, with no
    // interpolated or synthetic points in between.
    const points = Array.from(payload.points);
    assert.deepEqual(points.map((point) => point.x), recordedTimestamps,
        'payload points should sit at exactly the two recorded logTime timestamps');
    for (const point of points) {
        assert.equal(recordedTimestampSet.has(point.x), true,
            `point x ${point.x} must be a recorded fixture logTime`);
        assert.equal(point.recorded, true);
        assert.equal(point.synthetic, false);
        assert.equal(point.entityResourceId, entityResourceId,
            'each point should retain the entity identity');
        assert.equal(point.sensorId, entityResourceId);
        assert.equal(point.metric, 'temperature');
    }
    const midpoint = Math.floor((sampleMs1 + sampleMs2) / 2);
    assert.equal(points.some((point) => point.x === midpoint), false,
        'the midpoint between recorded logTime entries must not be populated');
    assert.equal(points.some((point) => point.x === sampleMs1 + 1 || point.x === sampleMs2 - 1), false,
        'no synthetic adjacency points may be inserted around recorded timestamps');
    assert.equal(points.length, recordedTimestamps.length,
        'one point should be emitted per recorded logTime entry');

    const datasets = Array.from(payload.datasets);
    assert.equal(datasets.length, 1);
    const dataset = datasets[0];
    assert.equal(dataset.metric, 'temperature');
    assert.equal(dataset.sensorId, entityResourceId);
    assert.equal(dataset.entityResourceId, entityResourceId,
        'the dataset should retain the entity identity');
    assert.deepEqual(Array.from(dataset.data).map((point) => point.x), recordedTimestamps,
        'dataset data should contain exactly the recorded logTime timestamps');
    for (const point of Array.from(dataset.data)) {
        assert.equal(recordedTimestampSet.has(point.x), true);
        assert.equal(point.recorded, true);
        assert.equal(point.synthetic, false);
        assert.equal(point.entityResourceId, entityResourceId);
        assert.equal(point.sensorId, entityResourceId);
    }

    const chartDatasets = getChartDatasets(chart);
    assert.equal(chartDatasets.length, 1);
    assert.deepEqual(Array.from(chartDatasets[0].data).map((point) => point.x), recordedTimestamps);
    assert.equal(chartDatasets[0].entityResourceId, entityResourceId);

    // The latest snapshot value stays annotation-only and is never duplicated
    // into the recorded points.
    assert.equal(points.some((point) => point.x === snapshotMs), false,
        'the latest snapshot timestamp must not appear as a recorded point');
    assert.equal(points.some((point) => point.y === snapshotTemperature), false,
        'the latest snapshot value must not be duplicated into points');
    const annotations = Array.from(payload.annotations);
    assert.equal(annotations.length, 1, 'only the latest snapshot annotation should be emitted');
    const latest = annotations[0];
    assert.equal(latest.type, 'latest_snapshot');
    assert.equal(latest.metric, 'temperature');
    assert.equal(latest.value, snapshotTemperature);
    assert.equal(latest.timestampMs, snapshotMs);
    assert.equal(latest.entityResourceId, entityResourceId);
    assert.equal(latest.snapshotOnly, true);
    assert.equal(latest.isHistorical, false);

    const emptyEl = ctx.sandbox.document.getElementById('rcsChartEmptyState');
    if (emptyEl) {
        assert.equal(emptyEl.style.display, 'none',
            'the empty-state element should be hidden when recorded history renders');
    } else {
        assert.doesNotThrow(() => viewer.createRcsChart(dataToUse),
            'a document without the empty-state element must not throw');
    }
});

test('Remote Comfort Sensing Chart: createRcsChart keeps single-entry trait snapshot buckets with logTime snapshot-only', () => {
    const { ctx, viewer } = makeRcsViewer();
    const sampleMs = Date.parse('2025-11-01T09:00:00Z');
    const entityResourceId = 'sensor-entity-1';
    viewer.traitSnapshots = {
        remoteSensorTemperature: {
            traitKey: 'remoteSensorTemperature',
            available: true,
            stale: false,
            entityResourceIds: [entityResourceId],
            sourcePaths: ['remoteSensorTemperature.json'],
            logTime: sampleMs,
            entries: [{
                traitKey: 'remoteSensorTemperature',
                sourcePath: 'remoteSensorTemperature.json',
                available: true,
                stale: false,
                logTime: sampleMs,
                entityResourceId: entityResourceId,
                payload: { temperature: 21, entityResourceId: entityResourceId },
            }],
        },
    };
    viewer.activeDateRange = {
        startMs: Date.parse('2025-11-01T00:00:00Z'),
        endMs: Date.parse('2025-11-02T00:00:00Z'),
    };

    const panel = viewer.renderRcsPanel();
    assert.equal(panel.hasSensorHistory, false,
        'a single snapshot entry must not count as recorded sensor history');

    const returned = viewer.createRcsChart([
        { interval_start: '2025-11-01T09:30:00Z', indoor_temp: 21, heating_target: 20, cooling_target: 24 },
    ]);
    assert.equal(returned, null, 'snapshot-only bucket must not construct a chart');
    const payload = viewer.rcsChartPayload;
    assertPlainSerializablePayload(payload, 'single-entry snapshot payload');
    assert.equal(payload.rendered, false);
    assert.equal(payload.reason, 'no_sensor_history');
    assert.equal(payload.hasSensorHistory, false);
    assert.equal(Array.from(payload.points).length, 0);
    assert.equal(Array.from(payload.datasets).length, 0);
    assert.equal(Array.from(payload.annotations).length, 1,
        'the single snapshot value belongs in annotations only');
    assert.equal(payload.annotations[0].value, 21);
    assert.equal(payload.annotations[0].timestampMs, sampleMs);

    const emptyEl = ctx.sandbox.document.getElementById('rcsChartEmptyState');
    if (emptyEl) {
        assert.equal(emptyEl.style.display, 'block',
            'the empty-state element should be shown for a single-snapshot bucket');
    }
});

/* ------------------------------------------------------------------ */
/* 12) Utility Program Chart (createUtilityProgramChart)               */
/* ------------------------------------------------------------------ */

function makeUtilityProgramActionBucket(traitKey, entries) {
    return {
        traitKey,
        available: true,
        stale: false,
        logTime: entries[entries.length - 1].logTime,
        latest: entries[entries.length - 1],
        entries,
    };
}

function makeUtilityProgramActionEntry(traitKey, ms, payload) {
    return {
        traitKey,
        sourcePath: traitKey + '.json',
        logTime: ms,
        available: true,
        stale: false,
        payload,
    };
}

function makeUtilityProgramViewer() {
    const { ctx, viewer } = makeViewer();
    const stats = installCountingChartStub(ctx);
    viewer.data = [];
    viewer.filteredData = [];
    viewer.traitSnapshots = {};
    viewer.traitContext = {};
    viewer.currentTraits = {};
    viewer.presenceEvents = [];
    viewer.activeDateRange = {
        startMs: Date.parse('2025-12-01T00:00:00Z'),
        endMs: Date.parse('2025-12-02T00:00:00Z'),
    };
    return { ctx, viewer, stats };
}

test('Utility Program Chart: createUtilityProgramChart emits in-range markers and bands with actor, schedule mode, stop reason, event GUID and provenance', () => {
    const { viewer } = makeUtilityProgramViewer();
    const bandStartMs = Date.parse('2025-12-01T08:00:00Z');
    const bandEndMs = Date.parse('2025-12-01T09:30:00Z');
    const pointMs = Date.parse('2025-12-01T14:00:00Z');

    viewer.traitSnapshots = {
        seasonalSavingsAction: makeUtilityProgramActionBucket('seasonalSavingsAction', [
            makeUtilityProgramActionEntry('seasonalSavingsAction', bandStartMs, {
                eventGuid: 'seasonal-evt-band',
                state: 'active',
                scheduleMode: 'seasonal_shift',
                stopReason: 'schedule_end',
                currentActorInfo: 'HVAC_ACTOR_METHOD_MOBILE_APP',
                timeOfAction: bandStartMs,
                startMs: bandStartMs,
                endMs: bandEndMs,
            }),
        ]),
        demandResponseAction: makeUtilityProgramActionBucket('demandResponseAction', [
            makeUtilityProgramActionEntry('demandResponseAction', pointMs, {
                eventGuid: 'demand-evt-point',
                state: 'active',
                scheduleMode: 'demand_shed',
                stopReason: 'event_complete',
                currentActorInfo: 'HVAC_ACTOR_METHOD_STRUCTURE_OR_UTILITY',
                timeOfAction: pointMs,
            }),
        ]),
    };

    const chart = viewer.createUtilityProgramChart([]);
    assert.ok(chart, 'a chart should be constructed for in-range program events');
    const payload = viewer.utilityProgramChartPayload;
    assert.equal(payload.rendered, true);
    assert.equal(payload.hasProgramEvents, true);

    const events = Array.from(payload.events);
    const markers = Array.from(payload.markers);
    const bands = Array.from(payload.bands);
    assert.equal(events.length, 2);
    assert.equal(markers.length, 2);
    assert.equal(bands.length, 1, 'only the event with startMs < endMs should yield a band');

    const seasonalMarker = markers.find((m) => m.eventGuid === 'seasonal-evt-band');
    assert.ok(seasonalMarker, 'the seasonal band event should emit a marker');
    assert.equal(seasonalMarker.actor, 'Mobile app');
    assert.equal(seasonalMarker.actorLabel, 'Mobile app');
    assert.equal(seasonalMarker.actorKey, 'mobile_app');
    assert.equal(seasonalMarker.scheduleMode, 'seasonal_shift');
    assert.equal(seasonalMarker.stopReason, 'schedule_end');
    assert.equal(seasonalMarker.eventGuid, 'seasonal-evt-band');
    assert.equal(seasonalMarker.provenance, 'utility/seasonal savings');
    assert.equal(seasonalMarker.x, bandStartMs);

    const seasonalBand = bands.find((b) => b.eventGuid === 'seasonal-evt-band');
    assert.ok(seasonalBand, 'the seasonal band event should emit a band');
    assert.equal(seasonalBand.actor, 'Mobile app');
    assert.equal(seasonalBand.actorLabel, 'Mobile app');
    assert.equal(seasonalBand.scheduleMode, 'seasonal_shift');
    assert.equal(seasonalBand.stopReason, 'schedule_end');
    assert.equal(seasonalBand.provenance, 'utility/seasonal savings');
    assert.equal(seasonalBand.startMs, bandStartMs);
    assert.equal(seasonalBand.endMs, bandEndMs);
    assert.equal(seasonalBand.x, bandStartMs);
    assert.equal(seasonalBand.x2, bandEndMs);

    const demandMarker = markers.find((m) => m.eventGuid === 'demand-evt-point');
    assert.ok(demandMarker, 'the demand-response event should emit a marker');
    assert.equal(demandMarker.actor, 'System/Utility');
    assert.equal(demandMarker.actorLabel, 'System/Utility');
    assert.equal(demandMarker.scheduleMode, 'demand_shed');
    assert.equal(demandMarker.stopReason, 'event_complete');
    assert.equal(demandMarker.provenance, 'utility/seasonal savings');
    assert.equal(demandMarker.x, pointMs);

    // The payload events carry the same metadata as their marker/band copies.
    for (const ev of events) {
        assert.equal(typeof ev.actor, 'string');
        assert.ok(ev.actor.length > 0);
        assert.equal(ev.actor, ev.actorLabel);
        assert.ok(ev.eventGuid === 'seasonal-evt-band' || ev.eventGuid === 'demand-evt-point');
        assert.ok(ev.scheduleMode === 'seasonal_shift' || ev.scheduleMode === 'demand_shed');
        assert.ok(typeof ev.stopReason === 'string' && ev.stopReason.length > 0);
        assert.equal(ev.provenance, 'utility/seasonal savings');
    }

    assert.equal(payload.provenanceSummary['utility/seasonal savings'], 2,
        'both in-range events should be counted under their provenance label');
});

test('Utility Program Chart: createUtilityProgramChart excludes out-of-range events and clamps emitted positions to the selected range', () => {
    const { viewer } = makeUtilityProgramViewer();
    const rangeStartMs = viewer.activeDateRange.startMs;
    const rangeEndMs = viewer.activeDateRange.endMs;
    const outBeforeMs = Date.parse('2025-11-20T08:00:00Z');
    const outAfterMs = Date.parse('2025-12-05T08:00:00Z');
    const inRangeMs = Date.parse('2025-12-01T12:00:00Z');
    const clippedStartMs = Date.parse('2025-11-30T20:00:00Z');
    const clippedEndMs = Date.parse('2025-12-01T04:00:00Z');
    const clippedActionMs = Date.parse('2025-12-01T02:00:00Z');

    viewer.traitSnapshots = {
        seasonalSavingsAction: makeUtilityProgramActionBucket('seasonalSavingsAction', [
            makeUtilityProgramActionEntry('seasonalSavingsAction', outBeforeMs, {
                eventGuid: 'seasonal-evt-before',
                state: 'active',
                scheduleMode: 'seasonal_shift',
                stopReason: 'schedule_end',
                timeOfAction: outBeforeMs,
            }),
            makeUtilityProgramActionEntry('seasonalSavingsAction', outAfterMs, {
                eventGuid: 'seasonal-evt-after',
                state: 'active',
                scheduleMode: 'seasonal_shift',
                stopReason: 'schedule_end',
                timeOfAction: outAfterMs,
            }),
            makeUtilityProgramActionEntry('seasonalSavingsAction', clippedActionMs, {
                eventGuid: 'seasonal-evt-clipped',
                state: 'active',
                scheduleMode: 'seasonal_shift',
                stopReason: 'schedule_end',
                timeOfAction: clippedActionMs,
                startMs: clippedStartMs,
                endMs: clippedEndMs,
            }),
        ]),
        demandResponseAction: makeUtilityProgramActionBucket('demandResponseAction', [
            makeUtilityProgramActionEntry('demandResponseAction', inRangeMs, {
                eventGuid: 'demand-evt-in-range',
                state: 'active',
                scheduleMode: 'demand_shed',
                stopReason: 'event_complete',
                timeOfAction: inRangeMs,
            }),
        ]),
    };

    viewer.createUtilityProgramChart([]);
    const payload = viewer.utilityProgramChartPayload;
    assert.equal(payload.rendered, true);
    assert.equal(payload.hasProgramEvents, true);
    assert.equal(payload.rangeStartMs, rangeStartMs);
    assert.equal(payload.rangeEndMs, rangeEndMs);

    const events = Array.from(payload.events);
    const markers = Array.from(payload.markers);
    const bands = Array.from(payload.bands);
    const guids = events.map((ev) => ev.eventGuid);
    assert.equal(guids.includes('seasonal-evt-before'), false,
        'an event before the selected range must be excluded');
    assert.equal(guids.includes('seasonal-evt-after'), false,
        'an event after the selected range must be excluded');
    assert.equal(guids.includes('seasonal-evt-clipped'), true,
        'a band overlapping the selected range should be retained');
    assert.equal(guids.includes('demand-evt-in-range'), true);
    assert.equal(events.length, 2);
    assert.equal(markers.length, 2);
    assert.equal(bands.length, 1);

    for (const marker of markers) {
        assert.ok(marker.x >= rangeStartMs && marker.x <= rangeEndMs,
            `marker x ${marker.x} must fall inside ${rangeStartMs}..${rangeEndMs}`);
        assert.equal(marker.x, marker.timestampMs);
    }
    for (const band of bands) {
        assert.equal(band.eventGuid, 'seasonal-evt-clipped');
        assert.equal(band.startMs, rangeStartMs,
            'a band starting before the range should clamp to rangeStartMs');
        assert.equal(band.endMs, clippedEndMs,
            'a band ending inside the range keeps its end timestamp');
        assert.ok(band.x >= rangeStartMs && band.x <= rangeEndMs);
        assert.ok(band.x2 >= rangeStartMs && band.x2 <= rangeEndMs);
        assert.equal(band.x, band.startMs);
        assert.equal(band.x2, band.endMs);
    }
    const clippedMarker = markers.find((m) => m.eventGuid === 'seasonal-evt-clipped');
    assert.ok(clippedMarker);
    assert.equal(clippedMarker.x, rangeStartMs,
        'the marker for a clamped band should sit at the clamped band start');
});

test('Utility Program Chart: createUtilityProgramChart keeps latest-snapshot settings in annotations only and omits snapshots outside the range', () => {
    const { viewer } = makeUtilityProgramViewer();
    const rangeStartMs = viewer.activeDateRange.startMs;
    const rangeEndMs = viewer.activeDateRange.endMs;
    const eventMs = Date.parse('2025-12-01T09:00:00Z');
    const snapshotMs = Date.parse('2025-12-01T15:00:00Z');

    viewer.traitSnapshots = {
        seasonalSavingsAction: makeUtilityProgramActionBucket('seasonalSavingsAction', [
            makeUtilityProgramActionEntry('seasonalSavingsAction', eventMs, {
                eventGuid: 'seasonal-evt-1',
                state: 'active',
                scheduleMode: 'seasonal_shift',
                stopReason: 'schedule_end',
                currentActorInfo: 'HVAC_ACTOR_METHOD_MOBILE_APP',
                timeOfAction: eventMs,
            }),
        ]),
        seasonalSavings: makeTraitSnapshotBucket('seasonalSavings', snapshotMs, {
            state: 'enrolled',
            scheduleMode: 'seasonal_shift',
            stopReason: 'season_end',
            currentActorInfo: 'HVAC_ACTOR_METHOD_MOBILE_APP',
        }),
    };

    viewer.createUtilityProgramChart([]);
    const payload = viewer.utilityProgramChartPayload;
    assert.equal(payload.rendered, true);

    const markers = Array.from(payload.markers);
    const bands = Array.from(payload.bands);
    const annotations = Array.from(payload.annotations);
    assert.equal(markers.length, 1, 'only the recorded action should become a marker');
    assert.equal(markers[0].eventGuid, 'seasonal-evt-1');
    assert.equal(markers.some((m) => m.x === snapshotMs), false,
        'the latest snapshot timestamp must not be emitted as a marker');
    assert.equal(bands.length, 0);

    assert.ok(annotations.length > 0, 'the in-range latest snapshot should produce an annotation');
    for (const annotation of annotations) {
        assert.equal(annotation.latestSnapshotOnly, true);
        assert.equal(annotation.snapshotOnly, true);
        assert.match(annotation.label, /Latest snapshot/i,
            'snapshot annotations should be labeled as latest snapshot');
    }
    const snapshotAnnotation = annotations.find((a) => a.timestampMs === snapshotMs);
    assert.ok(snapshotAnnotation, 'an annotation at the snapshot timestamp should exist');
    assert.equal(snapshotAnnotation.program, 'seasonal-savings');
    assert.equal(snapshotAnnotation.scheduleMode, 'seasonal_shift');
    assert.equal(snapshotAnnotation.actor, 'Mobile app');
    assert.ok(snapshotAnnotation.x >= rangeStartMs && snapshotAnnotation.x <= rangeEndMs);

    // Snapshot timestamp outside the selected range: no annotation is emitted.
    const { viewer: outOfRangeViewer } = makeUtilityProgramViewer();
    const outOfRangeSnapshotMs = Date.parse('2025-11-20T15:00:00Z');
    outOfRangeViewer.traitSnapshots = {
        seasonalSavings: makeTraitSnapshotBucket('seasonalSavings', outOfRangeSnapshotMs, {
            state: 'enrolled',
            scheduleMode: 'seasonal_shift',
        }),
    };

    outOfRangeViewer.createUtilityProgramChart([]);
    const outPayload = outOfRangeViewer.utilityProgramChartPayload;
    assert.equal(outOfRangeViewer.utilityProgramPanel.currentSettings.timestampMs,
        outOfRangeSnapshotMs, 'the fixture snapshot must really be timestamped outside the range');
    assert.ok(outOfRangeViewer.utilityProgramPanel.currentSettings.timestampMs <
        outOfRangeViewer.activeDateRange.startMs);
    assert.equal(Array.from(outPayload.annotations).length, 0,
        'a latest snapshot outside the selected range must not be annotated');
    assert.equal(Array.from(outPayload.markers).length, 0);
    assert.equal(Array.from(outPayload.bands).length, 0);
    assert.equal(outPayload.hasProgramEvents, false,
        'a snapshot-only trait must not synthesize program events');
    assert.equal(outPayload.rendered, false);
});

test('Utility Program Chart: createUtilityProgramChart skips Chart construction and toggles the empty-state element when no program events are in range', () => {
    const { ctx, viewer, stats } = makeUtilityProgramViewer();
    const emptyEl = ctx.sandbox.document.getElementById('utilityProgramChartEmptyState');
    const canvas = ctx.sandbox.document.getElementById('utilityProgramChart');

    let returned;
    assert.doesNotThrow(() => {
        returned = viewer.createUtilityProgramChart([]);
    }, 'an empty range must not throw');
    assert.ok(!returned, 'no chart should be returned without program events');
    assert.equal(stats.constructed, 0, 'no Chart should be constructed without program events');

    const emptyPayload = viewer.utilityProgramChartPayload;
    assertPlainSerializablePayload(emptyPayload, 'empty utility program payload');
    assert.equal(emptyPayload.rendered, false);
    assert.equal(emptyPayload.hasProgramEvents, false);
    assert.equal(Array.from(emptyPayload.events).length, 0);
    assert.equal(Array.from(emptyPayload.markers).length, 0);
    assert.equal(Array.from(emptyPayload.bands).length, 0);
    assert.equal(emptyEl.style.display, 'block',
        'the empty-state element should be shown when there are no events in range');
    assert.equal(emptyEl.hidden, false);
    assert.equal(canvas.style.display, 'none',
        'the canvas should be hidden when there are no events in range');

    // Add an in-range event: chart is constructed and the empty state is hidden.
    const eventMs = Date.parse('2025-12-01T10:00:00Z');
    viewer.traitSnapshots = {
        demandResponseAction: makeUtilityProgramActionBucket('demandResponseAction', [
            makeUtilityProgramActionEntry('demandResponseAction', eventMs, {
                eventGuid: 'demand-evt-1',
                state: 'active',
                scheduleMode: 'demand_shed',
                stopReason: 'event_complete',
                timeOfAction: eventMs,
            }),
        ]),
    };

    let chart;
    assert.doesNotThrow(() => {
        chart = viewer.createUtilityProgramChart([]);
    }, 'a populated range must not throw');
    assert.ok(chart, 'a chart should be returned once events exist');
    assert.equal(stats.constructed, 1);
    assert.equal(viewer.utilityProgramChartPayload.rendered, true);
    assert.equal(viewer.utilityProgramChartPayload.hasProgramEvents, true);
    assert.equal(viewer.charts.utilityProgram, chart,
        'the constructed chart should be stored on viewer.charts.utilityProgram');
    assert.equal(emptyEl.style.display, 'none',
        'the empty-state element should be hidden once events exist');
    assert.equal(emptyEl.hidden, true);
    assert.equal(canvas.style.display, '',
        'the canvas should be visible again once events exist');
});

test('Utility Program Chart: createUtilityProgramChart is null-safe with missing canvas, missing Chart global and a throwing renderUtilityProgramPanel', () => {
    const makePopulatedViewer = () => {
        const created = makeUtilityProgramViewer();
        const eventMs = Date.parse('2025-12-01T10:00:00Z');
        created.viewer.traitSnapshots = {
            demandResponseAction: makeUtilityProgramActionBucket('demandResponseAction', [
                makeUtilityProgramActionEntry('demandResponseAction', eventMs, {
                    eventGuid: 'demand-evt-1',
                    state: 'active',
                    scheduleMode: 'demand_shed',
                    stopReason: 'event_complete',
                    timeOfAction: eventMs,
                }),
            ]),
        };
        return created;
    };

    // 1) Missing canvas.
    {
        const { ctx, viewer } = makePopulatedViewer();
        const doc = ctx.sandbox.document;
        const originalGetElementById = doc.getElementById.bind(doc);
        doc.getElementById = (id) => (id === 'utilityProgramChart' ? null : originalGetElementById(id));
        let returned;
        assert.doesNotThrow(() => {
            returned = viewer.createUtilityProgramChart([]);
        }, 'a missing canvas must not throw');
        assert.ok(!returned, 'a missing canvas should not yield a chart');
        const payload = viewer.utilityProgramChartPayload;
        assertPlainSerializablePayload(payload, 'missing-canvas utility program payload');
        assert.equal(payload.rendered, false);
        assert.equal(payload.hasProgramEvents, true);
        assert.equal(Array.from(payload.markers).length, 1);
    }

    // 2) Missing Chart global.
    {
        const { ctx, viewer } = makePopulatedViewer();
        delete ctx.sandbox.Chart;
        let returned;
        assert.doesNotThrow(() => {
            returned = viewer.createUtilityProgramChart([]);
        }, 'a missing Chart global must not throw');
        assert.ok(!returned, 'a missing Chart global should not yield a chart');
        const payload = viewer.utilityProgramChartPayload;
        assertPlainSerializablePayload(payload, 'missing-Chart utility program payload');
        assert.equal(payload.rendered, false);
        assert.equal(payload.hasProgramEvents, true);
        assert.equal(Array.from(payload.markers).length, 1);
    }

    // 3) Throwing renderUtilityProgramPanel.
    {
        const { viewer } = makePopulatedViewer();
        viewer.renderUtilityProgramPanel = () => { throw new Error('renderUtilityProgramPanel exploded'); };
        let returned;
        assert.doesNotThrow(() => {
            returned = viewer.createUtilityProgramChart([]);
        }, 'a throwing renderUtilityProgramPanel must not escape createUtilityProgramChart');
        assert.ok(!returned, 'a throwing panel renderer should fall back to no chart');
        const payload = viewer.utilityProgramChartPayload;
        assertPlainSerializablePayload(payload, 'throwing-renderUtilityProgramPanel payload');
        assert.equal(payload.rendered, false);
        assert.equal(payload.hasProgramEvents, false);
        assert.equal(Array.from(payload.events).length, 0);
        assert.equal(Array.from(payload.markers).length, 0);
        assert.equal(Array.from(payload.bands).length, 0);
        assert.equal(payload.rangeStartMs, viewer.activeDateRange.startMs);
        assert.equal(payload.rangeEndMs, viewer.activeDateRange.endMs);
    }
});

/* ------------------------------------------------------------------ */
/* 4) refreshInformationalPanels() hook + index.html section markup    */
/* ------------------------------------------------------------------ */

/** Make every panel renderer a no-op returning null so the hook is isolated. */
function stubAllPanelRenderers(viewer, overrides = {}) {
    const names = [
        'renderDeviceHealthPanel',
        'renderMaintenancePanel',
        'renderRcsPanel',
        'renderUtilityProgramPanel',
    ];
    for (const name of names) {
        if (Object.prototype.hasOwnProperty.call(overrides, name)) {
            viewer[name] = overrides[name];
        } else {
            viewer[name] = () => null;
        }
    }
}

test('refreshInformationalPanels() returns a plain object of stored panel models and tolerates missing DOM ids', () => {
    const { ctx, viewer } = makeViewer();

    const deviceHealth = { source: 'device health', rows: [], warnings: [] };
    const maintenance = { source: 'maintenance', rows: [] };
    const rcs = { source: 'rcs', rows: [] };
    const utilityProgram = { source: 'utility programs', rows: [] };

    stubAllPanelRenderers(viewer, {
        renderDeviceHealthPanel: () => { viewer.deviceHealthPanel = deviceHealth; return deviceHealth; },
        renderMaintenancePanel: () => { viewer.maintenancePanel = maintenance; return maintenance; },
        renderRcsPanel: () => { viewer.rcsPanel = rcs; return rcs; },
        renderUtilityProgramPanel: () => { viewer.utilityProgramPanel = utilityProgram; return utilityProgram; },
    });

    // Simulate a stub document that does not expose the new section ids.
    const doc = ctx.document;
    const originalGetElementById = doc.getElementById.bind(doc);
    const hiddenIds = new Set([
        'deviceHealthSnapshotNotice', 'deviceHealthCoverageNotice',
        'deviceHealthStatus', 'deviceHealthWarnings',
        'rcsChartEmptyState', 'utilityProgramChartEmptyState',
    ]);
    doc.getElementById = (id) => (hiddenIds.has(id) ? null : originalGetElementById(id));

    let result;
    assert.doesNotThrow(() => {
        result = viewer.refreshInformationalPanels();
    }, 'refreshInformationalPanels must not throw when the new DOM ids are absent');

    assert.equal(typeof result, 'object');
    assert.ok(result !== null);
    assert.deepEqual(Object.keys(result).sort(),
        ['deviceHealth', 'maintenance', 'rcs', 'utilityProgram'],
        'the hook should return exactly the four panel keys');
    const proto = Object.getPrototypeOf(result);
    assert.ok(proto === null || proto === Object.prototype ||
        (proto && proto.constructor && proto.constructor.name === 'Object'),
        'the hook should return a plain object, not an array or class instance');
    assert.ok(!Array.isArray(result), 'the hook should not return an array');

    assert.equal(result.deviceHealth, viewer.deviceHealthPanel);
    assert.equal(result.maintenance, viewer.maintenancePanel);
    assert.equal(result.rcs, viewer.rcsPanel);
    assert.equal(result.utilityProgram, viewer.utilityProgramPanel);
    assert.equal(result.deviceHealth, deviceHealth);
    assert.equal(result.maintenance, maintenance);
    assert.equal(result.rcs, rcs);
    assert.equal(result.utilityProgram, utilityProgram);
});

test('refreshInformationalPanels() guards each panel independently: throwing renders null and missing methods are skipped', () => {
    // 1) A throwing RCS renderer yields rcs === null while the others still render.
    {
        const { viewer } = makeViewer();
        const deviceHealth = { source: 'device health' };
        const maintenance = { source: 'maintenance' };
        const utilityProgram = { source: 'utility programs' };

        stubAllPanelRenderers(viewer, {
            renderDeviceHealthPanel: () => deviceHealth,
            renderMaintenancePanel: () => maintenance,
            renderRcsPanel: () => { throw new Error('boom'); },
            renderUtilityProgramPanel: () => utilityProgram,
        });

        let result;
        assert.doesNotThrow(() => {
            result = viewer.refreshInformationalPanels();
        }, 'a throwing panel renderer must not escape the hook');

        assert.equal(result.rcs, null, 'the throwing panel should yield null');
        assert.equal(result.deviceHealth, deviceHealth);
        assert.equal(result.maintenance, maintenance);
        assert.equal(result.utilityProgram, utilityProgram);
    }

    // 2) Missing/undefined panel methods are skipped silently.
    {
        const { viewer } = makeViewer();
        const deviceHealth = { source: 'device health' };
        const rcs = { source: 'rcs' };

        stubAllPanelRenderers(viewer, {
            renderDeviceHealthPanel: () => deviceHealth,
            renderMaintenancePanel: undefined,
            renderRcsPanel: () => rcs,
            renderUtilityProgramPanel: undefined,
        });
        // Ensure an own property shadows the prototype method.
        viewer.renderMaintenancePanel = undefined;
        viewer.renderUtilityProgramPanel = undefined;

        let result;
        assert.doesNotThrow(() => {
            result = viewer.refreshInformationalPanels();
        }, 'missing panel methods must be skipped without throwing');

        assert.equal(result.maintenance, null);
        assert.equal(result.utilityProgram, null);
        assert.equal(result.deviceHealth, deviceHealth);
        assert.equal(result.rcs, rcs);
    }
});

test('refreshInformationalPanels() syncs rcsChartEmptyState and utilityProgramChartEmptyState with payload rendered flags', () => {
    const { ctx, viewer } = makeViewer();
    stubAllPanelRenderers(viewer);

    const doc = ctx.document;
    const rcsEmpty = doc.getElementById('rcsChartEmptyState');
    const utilEmpty = doc.getElementById('utilityProgramChartEmptyState');
    assert.ok(rcsEmpty, 'the harness document should expose #rcsChartEmptyState');
    assert.ok(utilEmpty, 'the harness document should expose #utilityProgramChartEmptyState');

    // 1) Payloads unset: the hook must not throw.
    delete viewer.rcsChartPayload;
    delete viewer.utilityProgramChartPayload;
    assert.doesNotThrow(() => {
        viewer.refreshInformationalPanels();
    }, 'unset chart payloads must not throw');

    // 2) rendered === false: empty states are visible.
    viewer.rcsChartPayload = { rendered: false };
    viewer.utilityProgramChartPayload = { rendered: false };
    viewer.refreshInformationalPanels();
    assert.equal(rcsEmpty.style.display, 'block',
        'rcsChartEmptyState should be visible when rendered === false');
    assert.equal(rcsEmpty.hidden, false);
    assert.equal(utilEmpty.style.display, 'block',
        'utilityProgramChartEmptyState should be visible when rendered === false');
    assert.equal(utilEmpty.hidden, false);

    // 3) rendered === true: empty states are hidden.
    viewer.rcsChartPayload = { rendered: true };
    viewer.utilityProgramChartPayload = { rendered: true };
    viewer.refreshInformationalPanels();
    assert.equal(rcsEmpty.style.display, 'none',
        'rcsChartEmptyState should be hidden when rendered === true');
    assert.equal(rcsEmpty.hidden, true);
    assert.equal(utilEmpty.style.display, 'none',
        'utilityProgramChartEmptyState should be hidden when rendered === true');
    assert.equal(utilEmpty.hidden, true);

    // 4) Absent elements: the hook stays null-safe.
    const originalGetElementById = doc.getElementById.bind(doc);
    doc.getElementById = (id) => (
        id === 'rcsChartEmptyState' || id === 'utilityProgramChartEmptyState'
            ? null : originalGetElementById(id)
    );
    viewer.rcsChartPayload = { rendered: false };
    viewer.utilityProgramChartPayload = { rendered: false };
    assert.doesNotThrow(() => {
        viewer.refreshInformationalPanels();
    }, 'absent empty-state elements must not throw');
});

test('index.html exposes deviceHealthSection, maintenanceSection, rcsSection and utilityProgramSection with latest-snapshot and coverage wording', () => {
    const markup = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');

    const requiredIds = [
        'deviceHealthSection',
        'deviceHealthSnapshotNotice',
        'deviceHealthCoverageNotice',
        'deviceHealthStatus',
        'deviceHealthWarnings',
        'maintenanceSection',
        'maintenanceSnapshotNotice',
        'maintenanceFilterStatus',
        'maintenanceFilterChanged',
        'maintenanceMessageCenterNote',
        'maintenanceReminders',
        'rcsSection',
        'statusRcsSnapshotNotice',
        'statusRcsActiveSensor',
        'statusRcsSelectionSchedule',
        'statusRcsFailsafe',
        'statusRcsInsights',
        'statusRcsAssociatedSensors',
        'rcsChart',
        'rcsChartEmptyState',
        'utilityProgramSection',
        'utilityProgramSnapshotNotice',
        'utilityProgramPanel',
        'utilityProgramChart',
        'utilityProgramChartEmptyState',
    ];
    for (const id of requiredIds) {
        assert.match(markup, new RegExp(`id="${id}"`),
            `index.html should contain the #${id} element`);
    }

    const sectionTag = (id) => {
        const match = markup.match(new RegExp(`<section[^>]*id="${id}"[^>]*>([\\s\\S]*?)<\\/section>`));
        assert.ok(match, `index.html should contain a <section id="${id}">`);
        return match[1];
    };

    const deviceHealthMarkup = sectionTag('deviceHealthSection');
    const maintenanceMarkup = sectionTag('maintenanceSection');
    const rcsMarkup = sectionTag('rcsSection');
    const utilityMarkup = sectionTag('utilityProgramSection');

    assert.ok(maintenanceMarkup.includes('maintenanceSnapshotNotice'),
        'maintenanceSection should contain #maintenanceSnapshotNotice');
    assert.ok(deviceHealthMarkup.includes('Latest snapshot'),
        'the device health section should label its data as the latest snapshot');
    assert.match(deviceHealthMarkup, /Missing data coverage is not a proven device outage/i,
        'device health copy should explain coverage gaps are missing data, not a proven outage');
    assert.ok(!/proven outage/i.test(deviceHealthMarkup.replace(/not a proven device outage/gi, '')),
        'device health copy must not state a coverage gap is a proven outage');

    // Snapshot notice elements carry latest-snapshot labeling.
    const snapshotNoticeIds = [
        'deviceHealthSnapshotNotice',
        'maintenanceSnapshotNotice',
        'statusRcsSnapshotNotice',
        'utilityProgramSnapshotNotice',
    ];
    for (const id of snapshotNoticeIds) {
        const element = markup.match(new RegExp(`<[^>]*id="${id}"[^>]*>([\\s\\S]*?)<\\/[a-z]+>`));
        assert.ok(element, `index.html should contain the content of #${id}`);
        assert.match(element[1], /Latest snapshot/i,
            `#${id} should be labeled as latest snapshot rather than selected-range history`);
    }

    // Each section keeps its expected child ids.
    assert.ok(deviceHealthMarkup.includes('deviceHealthStatus'));
    assert.ok(deviceHealthMarkup.includes('deviceHealthWarnings'));
    assert.ok(deviceHealthMarkup.includes('deviceHealthCoverageNotice'));
    assert.ok(rcsMarkup.includes('statusRcsActiveSensor'));
    assert.ok(rcsMarkup.includes('rcsChart'));
    assert.ok(rcsMarkup.includes('rcsChartEmptyState'));
    assert.ok(utilityMarkup.includes('utilityProgramPanel'));
    assert.ok(utilityMarkup.includes('utilityProgramChart'));
    assert.ok(utilityMarkup.includes('utilityProgramChartEmptyState'));
});

test('Remote Comfort Sensing Chart: createRcsChart keeps temperature and humidity samples in their own datasets', () => {
    const { viewer, stats } = makeRcsViewer();
    const ms1 = Date.parse('2025-11-01T09:00:00Z');
    const ms2 = Date.parse('2025-11-01T10:00:00Z');
    const snapshotMs = Date.parse('2025-11-01T11:00:00Z');
    const entityResourceId = 'sensor-bedroom-1';
    const deviceName = 'Bedroom Sensor';
    const identity = { entityResourceId: entityResourceId, deviceName: deviceName, name: deviceName };

    viewer.traitSnapshots = {
        remoteSensorTemperature: {
            traitKey: 'remoteSensorTemperature',
            available: true,
            stale: false,
            entityResourceIds: [entityResourceId],
            sourcePaths: ['remoteSensorTemperature.json'],
            logTime: snapshotMs,
            entries: [
                {
                    traitKey: 'remoteSensorTemperature',
                    sourcePath: 'remoteSensorTemperature.json',
                    available: true,
                    stale: false,
                    logTime: ms1,
                    entityResourceId: entityResourceId,
                    payload: Object.assign({ temperature: 21 }, identity),
                },
                {
                    traitKey: 'remoteSensorTemperature',
                    sourcePath: 'remoteSensorTemperature.json',
                    available: true,
                    stale: false,
                    logTime: ms2,
                    entityResourceId: entityResourceId,
                    payload: Object.assign({ temperature: 22 }, identity),
                },
            ],
        },
        remoteSensorHumidity: {
            traitKey: 'remoteSensorHumidity',
            available: true,
            stale: false,
            entityResourceIds: [entityResourceId],
            sourcePaths: ['remoteSensorHumidity.json'],
            logTime: snapshotMs,
            entries: [
                {
                    traitKey: 'remoteSensorHumidity',
                    sourcePath: 'remoteSensorHumidity.json',
                    available: true,
                    stale: false,
                    logTime: ms1,
                    entityResourceId: entityResourceId,
                    payload: Object.assign({ humidity: 48 }, identity),
                },
                {
                    traitKey: 'remoteSensorHumidity',
                    sourcePath: 'remoteSensorHumidity.json',
                    available: true,
                    stale: false,
                    logTime: ms2,
                    entityResourceId: entityResourceId,
                    payload: Object.assign({ humidity: 50 }, identity),
                },
            ],
        },
    };
    viewer.currentTraits = {};
    viewer.activeDateRange = {
        startMs: Date.parse('2025-11-01T00:00:00Z'),
        endMs: Date.parse('2025-11-02T00:00:00Z'),
    };
    const recordedTimestamps = [ms1, ms2];
    const recordedTimestampSet = new Set(recordedTimestamps);
    // Regular HVAC-shaped chart records: no sensor identity and no sensor timestamps.
    const dataToUse = [
        { interval_start: '2025-11-01T09:30:00Z', indoor_temp: 21, heating_target: 20, cooling_target: 24 },
        { interval_start: '2025-11-01T10:30:00Z', indoor_temp: 22, heating_target: 20, cooling_target: 24 },
    ];

    const panel = viewer.renderRcsPanel();
    assert.equal(panel.hasSensorHistory, true,
        'two same-entity buckets with recorded entries must expose sensor history');
    const panelSensors = Array.from(panel.sensors);
    assert.equal(panelSensors.length, 1,
        'temperature and humidity buckets for the same entity should merge into one sensor');
    const panelSensor = panelSensors[0];
    assert.equal(panelSensor.entityResourceId, entityResourceId);
    const temperaturePanelSamples = Array.from(panelSensor.samples)
        .filter((sample) => sample.metric === 'temperature');
    const humidityPanelSamples = Array.from(panelSensor.samples)
        .filter((sample) => sample.metric === 'humidity');
    assert.equal(temperaturePanelSamples.length > 0, true,
        'the merged sensor should expose temperature samples');
    assert.equal(humidityPanelSamples.length > 0, true,
        'the merged sensor should expose humidity samples');
    for (const sample of temperaturePanelSamples) {
        assert.equal([21, 22].includes(sample.value), true,
            `temperature sample value ${sample.value} must stay within its own metric`);
    }
    for (const sample of humidityPanelSamples) {
        assert.equal([48, 50].includes(sample.value), true,
            `humidity sample value ${sample.value} must stay within its own metric`);
    }

    const chart = viewer.createRcsChart(dataToUse);
    assert.ok(chart, 'recorded temperature and humidity history should construct a chart');
    assert.equal(stats.constructed, 1);

    const payload = viewer.rcsChartPayload;
    assertPlainSerializablePayload(payload, 'mixed-metric payload');
    assert.equal(payload.rendered, true);
    assert.equal(payload.reason, null);

    const datasets = Array.from(payload.datasets);
    assert.equal(datasets.length, 2,
        'temperature and humidity must stay in their own datasets');
    const temperatureDataset = datasets.filter((dataset) => dataset.metric === 'temperature');
    const humidityDataset = datasets.filter((dataset) => dataset.metric === 'humidity');
    assert.equal(temperatureDataset.length, 1, 'exactly one temperature dataset');
    assert.equal(humidityDataset.length, 1, 'exactly one humidity dataset');

    const tempPoints = Array.from(temperatureDataset[0].data);
    const humPoints = Array.from(humidityDataset[0].data);
    assert.equal(tempPoints.length > 0, true);
    assert.equal(humPoints.length > 0, true);
    for (const point of tempPoints) {
        assert.equal([21, 22].includes(point.y), true,
            `temperature dataset y ${point.y} must be a subset of {21, 22}`);
        assert.equal([48, 50].includes(point.y), false,
            'humidity values must never leak into the temperature dataset');
    }
    for (const point of humPoints) {
        assert.equal([48, 50].includes(point.y), true,
            `humidity dataset y ${point.y} must be a subset of {48, 50}`);
        assert.equal([21, 22].includes(point.y), false,
            'temperature values must never leak into the humidity dataset');
    }

    // Every point sits at a recorded fixture timestamp, sorted, with no
    // interpolated or synthetic points, and retains entity identity.
    for (const dataset of datasets) {
        assert.equal(dataset.entityResourceId, entityResourceId,
            'each dataset should retain the entity identity');
        const data = Array.from(dataset.data);
        assert.equal(data.length > 0, true,
            `${dataset.metric} dataset should contain recorded points`);
        const dataXs = data.map((point) => point.x);
        assert.deepEqual(dataXs, dataXs.slice().sort((a, b) => a - b),
            `${dataset.metric} dataset points must be sorted ascending`);
        for (const x of dataXs) {
            assert.equal(recordedTimestampSet.has(x), true,
                `${dataset.metric} dataset point x ${x} must be a recorded fixture timestamp`);
        }
        for (const point of data) {
            assert.equal(recordedTimestampSet.has(point.x), true,
                `point x ${point.x} must be a recorded fixture timestamp`);
            assert.equal(point.recorded, true);
            assert.equal(point.synthetic, false);
            assert.equal(point.entityResourceId, entityResourceId,
                'each point should retain the entity identity');
            assert.equal(point.sensorId, entityResourceId);
            assert.equal(point.metric, dataset.metric);
        }
    }
    const midpoint = Math.floor((ms1 + ms2) / 2);
    const allPoints = Array.from(payload.points);
    assert.equal(allPoints.some((point) => point.x === midpoint), false,
        'the midpoint between recorded entries must not be populated');
    assert.equal(allPoints.some((point) => point.x === ms1 + 1 || point.x === ms2 - 1), false,
        'no synthetic adjacency points may be inserted around recorded timestamps');
    for (const point of allPoints) {
        assert.equal(recordedTimestampSet.has(point.x), true,
            'payload points should only sit at recorded fixture timestamps');
        assert.equal(point.recorded, true);
        assert.equal(point.synthetic, false);
    }
    assert.equal(allPoints.some((point) => point.metric === 'temperature' && (point.y === 48 || point.y === 50)), false,
        'temperature points must never carry humidity readings');
    assert.equal(allPoints.some((point) => point.metric === 'humidity' && (point.y === 21 || point.y === 22)), false,
        'humidity points must never carry temperature readings');

    const chartDatasets = getChartDatasets(chart);
    assert.equal(chartDatasets.length, 2);
    assert.deepEqual(chartDatasets.map((dataset) => dataset.metric).sort(), ['humidity', 'temperature']);
    for (const dataset of chartDatasets) {
        assert.equal(dataset.entityResourceId, entityResourceId);
        for (const point of Array.from(dataset.data)) {
            assert.equal(recordedTimestampSet.has(point.x), true);
        }
    }

    // Latest-snapshot values remain annotation-only: no recorded point sits at
    // the snapshot timestamp and annotations never add points.
    assert.equal(allPoints.some((point) => point.x === snapshotMs), false,
        'the latest snapshot timestamp must not appear as a recorded point');
    for (const dataset of datasets) {
        assert.equal(Array.from(dataset.data).some((point) => point.x === snapshotMs), false,
            `${dataset.metric} dataset must not contain a recorded point at the snapshot timestamp`);
    }
    const annotations = Array.from(payload.annotations);
    const temperatureAnnotations = annotations.filter((annotation) => annotation.metric === 'temperature');
    for (const annotation of temperatureAnnotations) {
        assert.equal(annotation.type, 'latest_snapshot');
        assert.equal(annotation.snapshotOnly, true);
        assert.equal(annotation.isHistorical, false);
        assert.equal(annotation.entityResourceId, entityResourceId);
        assert.equal(tempPoints.some((point) => point.x === annotation.timestampMs), false,
            'latest snapshot annotations must not duplicate into recorded dataset points');
        assert.equal(tempPoints.some((point) => point.y === annotation.value && point.x !== ms1), false,
            'the latest snapshot value must not be emitted as a recorded point');
    }
    for (const annotation of annotations.filter((entry) => entry.metric === 'humidity')) {
        assert.equal(annotation.type, 'latest_snapshot');
        assert.equal(annotation.snapshotOnly, true);
        assert.equal(annotation.isHistorical, false);
        assert.equal(humPoints.some((point) => point.x === annotation.timestampMs), false,
            'latest snapshot annotations must not duplicate into the humidity dataset');
    }
});

test('Remote Comfort Sensing Chart: temperature-only generic value payloads never produce humidity samples', () => {
    const { viewer } = makeRcsViewer();
    const ms1 = Date.parse('2025-11-05T09:00:00Z');
    const ms2 = Date.parse('2025-11-05T10:00:00Z');
    const snapshotMs = Date.parse('2025-11-05T11:00:00Z');
    const entityResourceId = 'sensor-office-1';
    const recordedTimestamps = [ms1, ms2];
    const recordedTimestampSet = new Set(recordedTimestamps);

    viewer.traitSnapshots = {
        remoteSensorTemperature: {
            traitKey: 'remoteSensorTemperature',
            available: true,
            stale: false,
            entityResourceIds: [entityResourceId],
            sourcePaths: ['remoteSensorTemperature.json'],
            logTime: snapshotMs,
            entries: [
                {
                    traitKey: 'remoteSensorTemperature',
                    sourcePath: 'remoteSensorTemperature.json',
                    available: true,
                    stale: false,
                    logTime: ms1,
                    entityResourceId: entityResourceId,
                    payload: { value: 21, entityResourceId: entityResourceId },
                },
                {
                    traitKey: 'remoteSensorTemperature',
                    sourcePath: 'remoteSensorTemperature.json',
                    available: true,
                    stale: false,
                    logTime: ms2,
                    entityResourceId: entityResourceId,
                    payload: { value: 22, entityResourceId: entityResourceId },
                },
            ],
        },
    };
    viewer.currentTraits = {};
    viewer.activeDateRange = {
        startMs: Date.parse('2025-11-05T00:00:00Z'),
        endMs: Date.parse('2025-11-06T00:00:00Z'),
    };
    const dataToUse = [
        { interval_start: '2025-11-05T09:30:00Z', indoor_temp: 21, heating_target: 20, cooling_target: 24 },
        { interval_start: '2025-11-05T10:30:00Z', indoor_temp: 22, heating_target: 20, cooling_target: 24 },
    ];

    const panel = viewer.renderRcsPanel();
    assert.equal(panel.hasSensorHistory, true,
        'temperature-only generic value entries must expose sensor history');
    const panelSensors = Array.from(panel.sensors);
    assert.equal(panelSensors.length, 1,
        'the temperature bucket should produce a single merged sensor');
    const panelSensor = panelSensors[0];
    assert.equal(panelSensor.entityResourceId, entityResourceId);
    const panelSamples = Array.from(panelSensor.samples);
    assert.equal(panelSamples.every((sample) => sample.metric !== 'humidity'), true,
        'temperature-only generic value payloads must never produce humidity samples');
    const temperatureSamples = panelSamples.filter((sample) => sample.metric === 'temperature');
    assert.equal(temperatureSamples.length >= 2, true,
        'the merged sensor should expose at least two temperature samples');
    for (const sample of temperatureSamples) {
        assert.equal([21, 22].includes(sample.value), true,
            `temperature sample value ${sample.value} must be a subset of {21, 22}`);
    }

    const chart = viewer.createRcsChart(dataToUse);
    assert.ok(chart, 'temperature-only generic value history should construct a chart');
    const payload = viewer.rcsChartPayload;
    assertPlainSerializablePayload(payload, 'temperature-only generic value payload');
    assert.equal(payload.rendered, true);
    assert.equal(payload.reason, null);

    const datasets = Array.from(payload.datasets);
    assert.equal(datasets.length > 0, true, 'the payload should contain at least one dataset');
    for (const dataset of datasets) {
        assert.equal(dataset.metric, 'temperature',
            'every dataset from a temperature-only bucket must be a temperature dataset');
        assert.equal(dataset.metric === 'humidity', false,
            'no dataset may carry the humidity metric');
        assert.equal(/humidity/i.test(String(dataset.label)), false,
            `dataset label ${dataset.label} must not mention humidity`);
        const data = Array.from(dataset.data);
        assert.equal(data.length > 0, true, 'temperature datasets should contain recorded points');
        for (const point of data) {
            assert.equal([21, 22].includes(point.y), true,
                `point y ${point.y} must be a subset of {21, 22}`);
            assert.equal(recordedTimestampSet.has(point.x), true,
                `point x ${point.x} must equal a recorded fixture timestamp (ms1 or ms2)`);
            assert.equal(point.x === ms1 || point.x === ms2, true,
                'points must sit only at recorded fixture timestamps');
        }
    }
    const allPoints = Array.from(payload.points);
    assert.equal(allPoints.length > 0, true, 'the payload should contain recorded temperature points');
    for (const point of allPoints) {
        assert.equal(point.metric, 'temperature',
            'every emitted point from a temperature-only bucket must be temperature');
        assert.equal([21, 22].includes(point.y), true,
            `payload point y ${point.y} must be a subset of {21, 22}`);
        assert.equal(point.x === ms1 || point.x === ms2, true,
            'payload point x must equal ms1 or ms2 with no synthetic interpolation');
    }

    const chartDatasets = getChartDatasets(chart);
    assert.equal(chartDatasets.length > 0, true, 'the chart should receive a temperature dataset');
    for (const dataset of chartDatasets) {
        assert.equal(dataset.metric, 'temperature');
        for (const point of Array.from(dataset.data)) {
            assert.equal(point.x === ms1 || point.x === ms2, true,
                'chart dataset points must sit only at recorded fixture timestamps');
            assert.equal([21, 22].includes(point.y), true,
                'chart dataset point values must be a subset of {21, 22}');
        }
    }
});

test('device health coverage: a populated dataset with a disjoint selected window reports no coverage', () => {
    const { viewer } = makeViewer();
    const recordStartMs = Date.parse('2026-03-01T08:00:00Z');
    const recordEndMs = Date.parse('2026-03-01T12:00:00Z');
    const records = [];
    for (let ms = recordStartMs; ms <= recordEndMs; ms += 15 * 60 * 1000) {
        records.push(makeEquipmentIntervalRecord(ms));
    }
    assert.equal(records.length, 17,
        'fixture should hold 17 contiguous 15-minute records');
    viewer.data = records;
    viewer.filteredData = records;
    viewer.traitSnapshots = {};
    viewer.traitContext = {};
    viewer.currentTraits = {};
    viewer.presenceEvents = [];
    // Prime the prepared-series cache from the populated dataset so the
    // active-range filter is the path getFilteredTimeSeriesData() takes.
    viewer.activeDateRange = null;
    viewer.timeSeriesData = viewer.getFilteredTimeSeriesData();
    assert.equal(viewer.timeSeriesData.length, 17,
        'the dataset itself prepares 17 contiguous 15-minute points');

    viewer.filteredData = [];
    viewer.activeDateRange = {
        startMs: Date.parse('2026-04-10T00:00:00Z'),
        endMs: Date.parse('2026-04-11T00:00:00Z'),
    };

    const panel = viewer.renderDeviceHealthPanel();
    assert.equal(panel, viewer.deviceHealthPanel,
        'renderDeviceHealthPanel should return the object stored on viewer.deviceHealthPanel');
    assert.equal(panel.coverage.intervalCount, 0,
        'a selected window disjoint from every record yields no covered intervals');
    assert.equal(panel.coveragePct, 0,
        'a selected window with no records yields 0% coverage');
    assert.equal(panel.coverage.coveragePct, 0,
        'the coverage sub-object should also report 0% coverage');
    assert.equal(panel.hasCoverageGaps, false,
        'no records in the selected window means no gaps derived from out-of-range records');
    assert.equal(Array.from(panel.gaps || []).length, 0,
        'a disjoint selected window must not report gap spans from the March records');
    const notice = String(panel.coverageNotice || '');
    assert.equal(/2026-03/i.test(notice), false,
        'the coverage notice must not mention out-of-range March 2026 dates');
    assert.equal(/2026-03/i.test(String(panel.coverageNote || '')), false,
        'the coverage note must not mention out-of-range March 2026 dates');
    assert.equal(/regular 15-minute data coverage/i.test(notice), false,
        'the notice must not claim regular 15-minute coverage for an empty selected window');
    assert.match(notice, /coverage/i,
        'the notice should describe data coverage');
    assert.match(notice, /not\b[^.]*outage/i,
        'the notice must still state missing coverage is not a proven device outage');
    assert.match(notice, /no\b[^.]*coverage/i,
        'the notice should indicate the selected range has no coverage');

    // Widening the active range back onto the record window proves the
    // selected window, not the dataset, drives the result.
    viewer.activeDateRange = { startMs: recordStartMs, endMs: recordEndMs };
    const ranged = viewer.renderDeviceHealthPanel();
    assert.ok(ranged.coverage.intervalCount > 0,
        'an overlapping selected window should expose covered intervals');
    assert.equal(ranged.coverage.intervalCount, 17,
        'the full March 08:00Z..12:00Z window should cover all 17 records');
    assert.equal(ranged.sparseRange, false,
        'the overlapping window should not be flagged as sparse');
});

test('maintenance panel: narrowing the selected range excludes out-of-range filter reminders', () => {
    const { ctx, viewer } = makeViewer();
    const febReminderMs = Date.parse('2026-02-10T12:00:00Z');
    const febReminderIso = new Date(febReminderMs).toISOString();
    const snapshotMs = Date.parse('2026-01-15T09:00:00Z');

    viewer.data = [];
    viewer.filteredData = [];
    viewer.currentTraits = {};
    viewer.presenceEvents = [];
    viewer.traitContext = {};
    viewer.traitSnapshots = {
        filterReminder: makeTraitSnapshotBucket('filterReminder', snapshotMs, {
            available: true,
            filterRuntimeHours: 420,
            filterThresholdHours: 600,
            lastChangedDate: '2026-01-15T09:00:00.000Z',
            filterChangedSetDate: '2026-01-20T09:00:00.000Z',
        }),
    };
    viewer.userMessages = [
        {
            id: 'filter-msg-feb',
            key: 'air_filter_reminder',
            title: 'Air filter reminder',
            text: 'Replace the air filter soon',
            timestampMs: febReminderMs,
        },
        {
            id: 'filter-msg-undated',
            key: 'air_filter_reminder',
            title: 'Air filter reminder (undated)',
            text: 'Filter maintenance date not recorded',
        },
    ];

    viewer.activeDateRange = {
        startMs: Date.parse('2026-02-01T00:00:00Z'),
        endMs: Date.parse('2026-02-28T23:59:59Z'),
    };
    viewer.renderMaintenancePanel();
    const panelWide = viewer.maintenancePanel;
    const remindersEl = ctx.document.getElementById('maintenanceReminders');
    assert.ok(remindersEl, 'the harness document should expose the maintenanceReminders element');
    const wideText = String(remindersEl.textContent || '');

    const wideFebReminder = Array.from(panelWide.reminders).find((r) => r
        && r.timestampMs === febReminderMs
        && /air_filter_reminder|filter/i.test(`${r.id} ${r.type} ${r.name} ${r.text}`));
    assert.ok(wideFebReminder,
        'the February air_filter_reminder should be present in reminders for the wide range');
    assert.equal(wideFebReminder.timestampIso, febReminderIso);
    assert.equal(panelWide.excludedReminderCount, 0,
        'no dated reminders should be excluded while the range covers February');

    assert.ok(panelWide.undatedReminders.length >= 1,
        'the undated reminder should land in undatedReminders');
    const wideUndated = Array.from(panelWide.undatedReminders).find((r) => r
        && /undated/i.test(`${r.name} ${r.text}`));
    assert.ok(wideUndated, 'the undated reminder entry should be exposed in undatedReminders');
    assert.equal(wideUndated.undated, true, 'the undated reminder should be flagged undated');
    assert.equal(wideUndated.timestampMs, null, 'an undated reminder should carry no timestamp');

    assert.ok(wideText.includes(febReminderIso),
        'the wide-range maintenanceReminders text should include the February timestamp');

    viewer.activeDateRange = {
        startMs: Date.parse('2026-03-01T00:00:00Z'),
        endMs: Date.parse('2026-03-31T23:59:59Z'),
    };
    viewer.renderMaintenancePanel();
    const panelNarrow = viewer.maintenancePanel;
    const narrowText = String(remindersEl.textContent || '');

    assert.equal(Array.from(panelNarrow.reminders).some((r) => r && r.timestampMs === febReminderMs), false,
        'the February reminder must be absent from reminders for the narrowed March range');
    assert.ok(panelNarrow.excludedReminderCount >= 1,
        'the narrowed range should count the excluded February reminder');
    const outOfRangeFeb = Array.from(panelNarrow.outOfRangeReminders).find((r) => r
        && r.timestampMs === febReminderMs
        && /air_filter_reminder|filter/i.test(`${r.id} ${r.type} ${r.name} ${r.text}`));
    assert.ok(outOfRangeFeb, 'the February reminder should be present in outOfRangeReminders');
    assert.equal(outOfRangeFeb.timestampIso, febReminderIso);

    assert.equal(panelNarrow.filter.runtimeHours, panelWide.filter.runtimeHours,
        'narrowing the range must not change filter runtimeHours');
    assert.equal(panelNarrow.filter.thresholdHours, panelWide.filter.thresholdHours,
        'narrowing the range must not change filter thresholdHours');
    assert.equal(panelNarrow.filter.replacementNeeded, panelWide.filter.replacementNeeded,
        'narrowing the range must not change filter replacementNeeded');
    assert.equal(panelNarrow.filter.percentUsed, panelWide.filter.percentUsed,
        'narrowing the range must not change filter percentUsed');
    assert.equal(panelNarrow.filter.lastChangedDate, panelWide.filter.lastChangedDate,
        'narrowing the range must not change filter lastChangedDate');
    assert.equal(panelNarrow.filter.lastChangedSetDate, panelWide.filter.lastChangedSetDate,
        'narrowing the range must not change filter lastChangedSetDate');

    assert.equal(narrowText.includes(febReminderIso), false,
        'the narrowed maintenanceReminders text must not include the excluded February timestamp');
    assert.equal(panelNarrow.outOfRangeReminders.length >= 1, true);
});

/* ------------------------------------------------------------------ */
/* 13) Utility program panel: settings-only snapshots and entity identity */
/* ------------------------------------------------------------------ */

test('utility program panel: settings-only snapshot renders latest settings text even when its timestamp is outside the selected range', () => {
    const { ctx, viewer } = makeUtilityProgramViewer();
    const snapshotMs = Date.parse('2026-01-10T12:00:00Z');

    viewer.traitSnapshots = {
        seasonalSavingsSettings: makeTraitSnapshotBucket('seasonalSavingsSettings', snapshotMs, {
            state: 'enrolled',
            scheduleMode: 'seasonal_shift',
            partner: 'Acme Energy',
        }),
    };
    viewer.activeDateRange = {
        startMs: Date.parse('2026-05-01T00:00:00Z'),
        endMs: Date.parse('2026-05-02T00:00:00Z'),
    };

    const panel = viewer.renderUtilityProgramPanel();
    assert.equal(panel, viewer.utilityProgramPanel,
        'renderUtilityProgramPanel should return the stored panel model');
    assert.equal(panel.events.length, 0,
        'a settings-only snapshot must not synthesize a historical event');
    assert.equal(panel.hasProgramEvents, false,
        'a settings-only snapshot has no program events');
    assert.equal(panel.hasCurrentSettings, true,
        'the latest settings snapshot should still populate hasCurrentSettings');
    assert.equal(panel.currentSettings.latestSnapshotOnly, true,
        'currentSettings must stay labeled as latest-snapshot only');
    assert.equal(panel.currentSettings.timestampMs, snapshotMs,
        'the settings timestamp should remain the out-of-range snapshot time');
    assert.equal(panel.currentSettings.inRange, false,
        'the out-of-range snapshot must not be marked as in-range');

    const text = panel.currentSettingsText;
    assert.equal(typeof text, 'string');
    assert.ok(text.length > 0, 'currentSettingsText must be a non-empty string');
    assert.ok(text.includes('seasonal-savings'),
        'currentSettingsText should mention the imported program');
    assert.ok(text.includes('enrolled'),
        'currentSettingsText should mention the imported enrollment/state value');
    assert.ok(!/state:\s*active/i.test(text),
        'currentSettingsText must not invent an active event state');
    assert.ok(!text.includes('fabricated'),
        'currentSettingsText must not mention a fabricated event');

    const settingsEl = ctx.document.getElementById('utilityProgramSettings');
    assert.ok(settingsEl, 'the harness document should expose the utilityProgramSettings element');
    const domText = String(settingsEl.textContent || '');
    assert.ok(domText.includes('seasonal-savings'),
        'utilityProgramSettings DOM text should contain the settings summary program');
    assert.ok(domText.includes('enrolled'),
        'utilityProgramSettings DOM text should contain the settings summary state');

    const markup = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');
    assert.match(markup, /id="utilityProgramSettings"/,
        'index.html should contain the utilityProgramSettings region id');
});

test('utility program panel: two entities sharing the same demand-response GUID and timestamp render as two attributable events', () => {
    const { viewer } = makeUtilityProgramViewer();
    const sharedMs = Date.parse('2026-06-01T15:00:00Z');
    const sharedEndMs = Date.parse('2026-06-01T15:30:00Z');

    const devicePayload = (entityResourceId, deviceName) => ({
        eventGuid: 'dr-guid-1',
        state: 'active',
        scheduleMode: 'demand_shed',
        stopReason: 'event_complete',
        startMs: sharedMs,
        endMs: sharedEndMs,
        entityResourceId,
        deviceName,
    });

    const bucket = makeUtilityProgramActionBucket('demandResponseAction', [
        makeUtilityProgramActionEntry('demandResponseAction', sharedMs,
            devicePayload('device-A', 'Upstairs Thermostat')),
        makeUtilityProgramActionEntry('demandResponseAction', sharedMs,
            devicePayload('device-B', 'Downstairs Thermostat')),
    ]);
    viewer.traitSnapshots = { demandResponseAction: bucket };
    viewer.activeDateRange = {
        startMs: Date.parse('2026-06-01T00:00:00Z'),
        endMs: Date.parse('2026-06-02T00:00:00Z'),
    };

    const panel = viewer.renderUtilityProgramPanel();
    const events = Array.from(panel.events);
    assert.equal(events.length, 2,
        'two entities sharing a GUID and timestamp must remain two events');

    const eventA = events.find((ev) => ev && ev.entityResourceId === 'device-A');
    const eventB = events.find((ev) => ev && ev.entityResourceId === 'device-B');
    assert.ok(eventA, 'device-A should be preserved as its own event');
    assert.ok(eventB, 'device-B should be preserved as its own event');
    for (const [ev, deviceName] of [[eventA, 'Upstairs Thermostat'], [eventB, 'Downstairs Thermostat']]) {
        assert.equal(ev.deviceName, deviceName);
        assert.equal(ev.entityKey, ev.entityResourceId,
            'entityKey should identify the entity');
        assert.equal(ev.eventGuid, 'dr-guid-1');
        assert.equal(ev.scheduleMode, 'demand_shed');
        assert.equal(ev.stopReason, 'event_complete');
        assert.equal(ev.provenance, 'utility/seasonal savings',
            'provenance should be the utility-program provenance label');
        assert.equal(ev.timestampMs, sharedMs);
        assert.equal(ev.inRange, true);
    }
    assert.notEqual(eventA.id, eventB.id,
        'the two attributable events must have distinct ids');

    const chart = viewer.createUtilityProgramChart([
        { x: sharedMs, indoorTemp: 21, outdoorTemp: 12 },
        { x: sharedMs + 15 * 60 * 1000, indoorTemp: 21.5, outdoorTemp: 13 },
    ]);
    assert.ok(chart, 'a chart should be constructed when in-range program events exist');
    const payload = viewer.utilityProgramChartPayload;
    const payloadEvents = Array.from(payload.events);
    assert.equal(payloadEvents.length, 2,
        'the chart payload should keep both attributable events');
    const payloadIds = new Set(payloadEvents.map((ev) => ev.entityResourceId));
    assert.ok(payloadIds.has('device-A') && payloadIds.has('device-B'),
        'both entity ids must survive into the chart payload events');
    for (const ev of payloadEvents) {
        assert.equal(ev.eventGuid, 'dr-guid-1');
        assert.ok(ev.entityKey === 'device-A' || ev.entityKey === 'device-B',
            'chart payload events should carry the entity key');
    }

    const attributable = [
        ...Array.from(payload.markers),
        ...Array.from(payload.bands),
    ].filter((item) => item && item.eventGuid === 'dr-guid-1');
    const attributableIds = new Set(attributable.map((item) => item.entityResourceId));
    assert.ok(attributableIds.has('device-A') && attributableIds.has('device-B'),
        'markers/bands should carry entity identity for both devices');
    for (const item of attributable) {
        assert.ok(item.entityKey === 'device-A' || item.entityKey === 'device-B',
            'emitted markers/bands should carry the entity key');
    }
    const markers = Array.from(payload.markers);
    assert.equal(markers.length, 2, 'both events should emit markers');
    const bands = Array.from(payload.bands);
    assert.equal(bands.length, 2, 'both band-shaped events should emit bands');

    // A duplicate row for the SAME entity (same GUID + timestamp + entity id)
    // must still dedupe to one event.
    bucket.entries.push(makeUtilityProgramActionEntry('demandResponseAction', sharedMs,
        devicePayload('device-A', 'Upstairs Thermostat')));
    bucket.latest = bucket.entries[bucket.entries.length - 1];
    const dedupedPanel = viewer.renderUtilityProgramPanel();
    assert.equal(dedupedPanel.events.length, 2,
        'a duplicate row for the same entity should dedupe to a single event');
    const dedupedIds = Array.from(dedupedPanel.events).map((ev) => ev.entityResourceId);
    assert.deepEqual(dedupedIds.slice().sort(), ['device-A', 'device-B']);
});

test('utility program panel: wrapped action rows sharing a GUID and timestamp keep their own entity identity', () => {
    const { viewer } = makeUtilityProgramViewer();
    const eventGuid = 'dr-guid-envelope-1';
    const logTime = Date.parse('2026-06-02T15:00:00Z');

    const rowA = {
        traitKey: 'demandResponseAction',
        sourcePath: 'demandResponseAction.json',
        available: true,
        stale: false,
        logTime,
        payload: {
            eventGuid,
            state: 'active',
            scheduleMode: 'demand_response',
            stopReason: 'opt_out',
            entity_resource_id: 'entity-A',
        },
        envelope: {
            device_resource_id: 'device-A',
        },
    };
    const rowB = makeUtilityProgramActionEntry('demandResponseAction', logTime, {
        eventGuid,
        state: 'active',
        scheduleMode: 'demand_response',
        stopReason: 'opt_out',
        entityResourceId: 'entity-B',
        deviceName: 'Downstairs Thermostat',
    });

    const bucket = makeUtilityProgramActionBucket('demandResponseAction', [rowA, rowB]);
    // bucket.latest belongs to entity B; row A must never borrow it.
    bucket.latest = rowB;
    viewer.traitSnapshots = { demandResponseAction: bucket };
    viewer.activeDateRange = {
        startMs: Date.parse('2026-06-02T00:00:00Z'),
        endMs: Date.parse('2026-06-03T00:00:00Z'),
    };

    const panel = viewer.renderUtilityProgramPanel();
    assertPlainSerializablePayload(toPlainData(panel), 'utility program panel');
    const events = Array.from(panel.events);
    assert.equal(events.length, 2,
        'wrapped rows sharing a GUID and timestamp must remain two events');
    assert.equal(new Set(events.map((ev) => ev.id)).size, 2,
        'the two wrapped rows must have distinct event ids');

    const eventA = events.find((ev) => ev && ev.entityResourceId === 'entity-A');
    const eventB = events.find((ev) => ev && ev.entityResourceId === 'entity-B');
    assert.ok(eventA, 'row A must stay attributed to entity-A via its payload/envelope');
    assert.ok(eventB, 'row B must stay attributed to entity-B');
    assert.equal(eventA.entityKey, 'entity-A',
        'row A entityKey must identify entity-A');
    assert.equal(eventB.entityKey, 'entity-B',
        'row B entityKey must identify entity-B');
    assert.equal(eventB.deviceName, 'Downstairs Thermostat');

    const serializedA = JSON.stringify(eventA);
    const serializedB = JSON.stringify(eventB);
    assert.equal(serializedA.includes('entity-B'), false,
        'row A must not carry entity B identity');
    assert.equal(serializedA.includes('Downstairs Thermostat'), false,
        'row A must not carry entity B device name');
    assert.equal(serializedB.includes('entity-A'), false,
        'row B must not carry entity A identity');
    assert.equal(serializedB.includes('device-A'), false,
        'row B must not carry entity A device identity');

    for (const ev of [eventA, eventB]) {
        assert.equal(ev.eventGuid, eventGuid);
        assert.equal(ev.timestampMs, logTime);
        assert.equal(ev.scheduleMode, 'demand_response');
        assert.equal(ev.stopReason, 'opt_out');
        assert.equal(ev.provenance, 'utility/seasonal savings');
        assert.equal(ev.inRange, true);
    }

    // A duplicate row identical to row A (same GUID, timestamp and identity)
    // must dedupe back to the same two events.
    bucket.entries.push({
        traitKey: 'demandResponseAction',
        sourcePath: 'demandResponseAction.json',
        available: true,
        stale: false,
        logTime,
        payload: {
            eventGuid,
            state: 'active',
            scheduleMode: 'demand_response',
            stopReason: 'opt_out',
            entity_resource_id: 'entity-A',
        },
        envelope: {
            device_resource_id: 'device-A',
        },
    });
    bucket.latest = bucket.entries[bucket.entries.length - 1];
    const dedupedPanel = viewer.renderUtilityProgramPanel();
    assert.equal(dedupedPanel.events.length, 2,
        'a same-entity duplicate row must dedupe to two total events');
    const dedupedIds = Array.from(dedupedPanel.events).map((ev) => ev.entityResourceId);
    assert.deepEqual(dedupedIds.slice().sort(), ['entity-A', 'entity-B']);

    const chart = viewer.createUtilityProgramChart([]);
    assert.ok(chart, 'a chart should be constructed for in-range wrapped program events');
    const payload = viewer.utilityProgramChartPayload;
    assertPlainSerializablePayload(payload, 'utility program chart payload');
    const payloadEvents = Array.from(payload.events);
    const payloadIds = new Set(payloadEvents.map((ev) => ev.entityResourceId));
    assert.ok(payloadIds.has('entity-A') && payloadIds.has('entity-B'),
        'both wrapped entities must survive into chart payload events');
    for (const ev of payloadEvents) {
        assert.equal(ev.eventGuid, eventGuid);
        assert.ok(ev.entityKey === 'entity-A' || ev.entityKey === 'entity-B',
            'chart payload events must carry the entity key');
    }

    const attributable = [
        ...Array.from(payload.markers),
        ...Array.from(payload.bands),
    ].filter((item) => item && item.eventGuid === eventGuid);
    const attributableIds = new Set(attributable.map((item) => item.entityResourceId));
    assert.ok(attributableIds.has('entity-A') && attributableIds.has('entity-B'),
        'emitted markers/bands must carry identity for both wrapped entities');
    for (const item of attributable) {
        assert.ok(item.entityKey === 'entity-A' || item.entityKey === 'entity-B',
            'emitted markers/bands must carry the entity key');
    }
});

/* ------------------------------------------------------------------ */
/* RCS snapshot annotation timing and range gating                     */
/* ------------------------------------------------------------------ */

test('Remote Comfort Sensing Chart: snapshot annotations are drawn at the recorded timestamp and omitted outside the selected range', () => {
    const { viewer, stats } = makeRcsViewer();
    const ms1 = Date.parse('2025-11-10T09:00:00Z');
    const ms2 = Date.parse('2025-11-10T10:00:00Z');
    const ms3 = Date.parse('2025-11-20T11:00:00Z');
    const entityResourceId = 'sensor-rcs-annotation-1';
    const humidityEntityId = 'sensor-rcs-undated-1';
    const tempEntry = (ms, temperature) => ({
        traitKey: 'remoteSensorTemperature',
        sourcePath: 'remoteSensorTemperature.json',
        available: true,
        stale: false,
        logTime: ms,
        entityResourceId: entityResourceId,
        payload: {
            temperature,
            entityResourceId: entityResourceId,
            deviceName: 'Bedroom Sensor',
        },
    });
    viewer.traitSnapshots = {
        remoteSensorTemperature: {
            traitKey: 'remoteSensorTemperature',
            available: true,
            stale: false,
            entityResourceIds: [entityResourceId],
            sourcePaths: ['remoteSensorTemperature.json'],
            logTime: ms3,
            entries: [
                tempEntry(ms1, 21),
                tempEntry(ms2, 22),
                tempEntry(ms3, 26),
            ],
        },
        remoteSensorHumidity: {
            traitKey: 'remoteSensorHumidity',
            available: true,
            stale: false,
            entityResourceIds: [humidityEntityId],
            sourcePaths: ['remoteSensorHumidity.json'],
            entries: [
                {
                    traitKey: 'remoteSensorHumidity',
                    sourcePath: 'remoteSensorHumidity.json',
                    available: true,
                    stale: false,
                    entityResourceId: humidityEntityId,
                    payload: {
                        humidity: 50,
                        entityResourceId: humidityEntityId,
                        deviceName: 'Undated Humidity Sensor',
                    },
                },
            ],
        },
    };
    viewer.currentTraits = {};
    viewer.activeDateRange = {
        startMs: Date.parse('2025-11-10T00:00:00Z'),
        endMs: Date.parse('2025-11-10T23:59:59Z'),
    };
    const dataToUse = [
        {
            interval_start: '2025-11-10T09:30:00Z',
            indoor_temp: 21,
            heating_target: 20,
            cooling_target: 24,
        },
        {
            interval_start: '2025-11-10T10:30:00Z',
            indoor_temp: 22,
            heating_target: 20,
            cooling_target: 24,
        },
    ];

    const chartArea = { left: 40, right: 600, top: 20, bottom: 300 };
    const getAnnotationPlugin = (chart) => {
        const plugins = (chart && chart.config && Array.isArray(chart.config.plugins))
            ? chart.config.plugins : [];
        return plugins.find((plugin) => plugin && typeof plugin.afterDraw === 'function');
    };
    const drawWithRecordingCtx = (chart, xPixels) => {
        const plugin = getAnnotationPlugin(chart);
        assert.ok(plugin, 'chart config must include a plugin exposing afterDraw');
        const recordedCtx = makeRecordingCtx();
        const fillTextCalls = [];
        const requestedXValues = [];
        recordedCtx.fillText = (text, x, y) => {
            fillTextCalls.push({ text, x, y });
            recordedCtx.calls.push({ name: 'fillText', args: [text, x, y] });
        };
        plugin.afterDraw({
            ctx: recordedCtx,
            chartArea: chartArea,
            scales: {
                x: {
                    getPixelForValue: (value) => {
                        requestedXValues.push(value);
                        return xPixels[value];
                    },
                },
                y: {
                    getPixelForValue: (value) => value * 2,
                },
            },
        });
        return { fillTextCalls, requestedXValues };
    };

    // Narrow range: recorded samples are inside, latest snapshot (ms3) is
    // outside, and the humidity snapshot has no recorded timestamp at all.
    const narrowChart = viewer.createRcsChart(dataToUse);
    assert.ok(narrowChart, 'recorded samples should construct a chart in the narrow range');
    assert.equal(stats.constructed, 1);
    const narrowPayload = viewer.rcsChartPayload;
    assert.equal(narrowPayload.rendered, true);
    const narrowAnnotations = Array.from(narrowPayload.annotations);
    assert.equal(narrowAnnotations.some((a) => a && a.timestampMs === ms3), false,
        'the out-of-range latest snapshot must not appear in chart annotations');
    assert.equal(narrowAnnotations.some((a) => !a
        || typeof a.timestampMs !== 'number' || !Number.isFinite(a.timestampMs)), false,
        'no undated annotation may appear in chart annotations');
    assert.equal(narrowAnnotations.length, 0,
        'the narrow range admits neither the out-of-range nor the undated snapshot');

    const panelOnly = Array.from(narrowPayload.panelOnlySnapshotAnnotations
        || narrowPayload.snapshotAnnotations);
    const outOfRangePanel = panelOnly.filter((a) => a && a.timestampMs === ms3);
    assert.equal(outOfRangePanel.length > 0, true,
        'the out-of-range snapshot must be retained on the panel-only companion array');
    for (const annotation of outOfRangePanel) {
        assert.equal(annotation.inRange, false,
            'the retained out-of-range snapshot must be flagged inRange === false');
        assert.equal(annotation.undated, false);
    }
    const undatedPanel = panelOnly.filter((a) => a && a.undated === true);
    assert.equal(undatedPanel.length > 0, true,
        'the undated snapshot must be retained on the panel-only companion array');
    for (const annotation of undatedPanel) {
        assert.equal(annotation.inRange, null,
            'an undated snapshot cannot be classified as in range');
    }

    const narrowDraw = drawWithRecordingCtx(narrowChart, { [ms1]: 120, [ms3]: 340 });
    assert.equal(narrowDraw.fillTextCalls.length, 0,
        'no fillText may be emitted for out-of-range or undated snapshots');
    assert.equal(narrowDraw.requestedXValues.includes(ms3), false,
        'the out-of-range snapshot timestamp must not be projected onto the x scale');
    assertPlainSerializablePayload(narrowPayload, 'rcs annotations payload (narrow range)');

    // Widen the range so ms3 is included: the latest snapshot now becomes the
    // single in-range chart annotation, anchored at its recorded timestamp.
    viewer.activeDateRange = {
        startMs: Date.parse('2025-11-10T00:00:00Z'),
        endMs: Date.parse('2025-11-21T00:00:00Z'),
    };
    const wideChart = viewer.createRcsChart(dataToUse);
    assert.ok(wideChart, 'widening the range should construct a chart');
    assert.equal(stats.constructed, 2);
    const widePayload = viewer.rcsChartPayload;
    assert.equal(widePayload.rendered, true);
    const wideAnnotations = Array.from(widePayload.annotations);
    const temperatureAnnotations = wideAnnotations.filter((a) => a && a.metric === 'temperature');
    assert.equal(temperatureAnnotations.length, 1,
        'exactly one chart annotation should exist for the sensor temperature');
    assert.equal(temperatureAnnotations[0].timestampMs, ms3,
        'the chart annotation must carry the recorded snapshot timestamp');
    assert.equal(temperatureAnnotations[0].x, ms3,
        'the chart annotation x must equal its recorded timestamp');
    assert.equal(wideAnnotations.some((a) => !a
        || typeof a.timestampMs !== 'number' || !Number.isFinite(a.timestampMs)), false,
        'undated snapshots must stay out of the chart annotations even when the range widens');
    assert.equal(wideAnnotations.some((a) => a && a.undated === true), false);

    const wideDraw = drawWithRecordingCtx(wideChart, { [ms1]: 120, [ms3]: 340 });
    assert.equal(wideDraw.fillTextCalls.length, 1,
        'only the in-range dated snapshot may draw a label');
    const drawnLabel = wideDraw.fillTextCalls[0];
    assert.equal(wideDraw.requestedXValues.includes(ms3), true,
        'the annotation label must query the x scale with the recorded timestamp');
    assert.equal(wideDraw.requestedXValues.includes(ms1), false,
        'older recorded sample timestamps are not annotation timestamps');
    assert.equal(drawnLabel.x, 340,
        'label x must be the pixel derived from getPixelForValue(timestampMs)');
    assert.equal(/Latest snapshot/i.test(String(drawnLabel.text)), true,
        'the drawn label should identify the latest snapshot');
    assert.equal(/temperature/i.test(String(drawnLabel.text)), true,
        'the drawn label should identify the temperature metric');

    // The label follows the scale rather than a fixed left offset, and is
    // clamped inside the chart area when the scale projects past it.
    const shiftedDraw = drawWithRecordingCtx(wideChart, { [ms1]: 120, [ms3]: 250 });
    assert.equal(shiftedDraw.fillTextCalls.length, 1);
    assert.equal(shiftedDraw.fillTextCalls[0].x, 250,
        'label x must track the timestamp pixel, not a fixed offset');
    const clampedDraw = drawWithRecordingCtx(wideChart, { [ms1]: 120, [ms3]: 9999 });
    assert.equal(clampedDraw.fillTextCalls.length, 1);
    assert.equal(clampedDraw.fillTextCalls[0].x, chartArea.right - 60,
        'an out-of-area timestamp pixel must clamp to the chart area edge');

    assertPlainSerializablePayload(viewer.rcsChartPayload, 'rcs annotations payload');
});

test('Remote Comfort Sensing panel: a settings-only snapshot with sensing disabled renders the sensing state', () => {
    const { ctx, viewer } = makeRcsViewer();
    const traitMs = Date.parse('2025-11-01T11:00:00Z');
    viewer.activeDateRange = {
        startMs: Date.parse('2025-11-01T00:00:00Z'),
        endMs: Date.parse('2025-11-02T00:00:00Z'),
    };
    // Settings-only fixture: a Remote Comfort Sensing settings trait snapshot
    // with sensing turned off and no recorded sensor history.
    viewer.traitSnapshots = {
        remoteComfortSensingSettings: makeTraitSnapshotBucket('remoteComfortSensingSettings', traitMs, {
            sensingEnabled: false,
        }),
    };

    let panel;
    assert.doesNotThrow(() => {
        panel = viewer.renderRcsPanel();
    }, 'rendering the settings-only RCS panel must not throw');

    assert.equal(panel.snapshotOnly, true,
        'a settings-only snapshot with no recorded sensor samples is snapshot-only');
    assert.equal(panel.hasSensorHistory, false,
        'a settings-only snapshot must not report recorded sensor history');

    let sensingStateRow = panel.sensingStateRow;
    if (!sensingStateRow && Array.isArray(panel.rows)) {
        sensingStateRow = panel.rows.find((row) => row && row.key === 'sensingStateRow');
    }
    assert.ok(sensingStateRow, 'the panel should expose the sensingStateRow');
    assert.equal(sensingStateRow.available, true,
        'sensingEnabled:false should still make the sensing state row available');
    assert.match(String(sensingStateRow.value), /disabled/i,
        'sensingEnabled:false should render a disabled sensing state value');
    assert.match(String(sensingStateRow.detail), /sensing enabled: no/i,
        'the sensing state detail should state that sensing is not enabled');

    const statusEl = ctx.sandbox.document.getElementById('statusRcsSensingState');
    if (statusEl) {
        assert.match(String(statusEl.textContent), /disabled/i,
            'the statusRcsSensingState element should receive the disabled sensing text');
    } else {
        assert.doesNotThrow(() => viewer.renderRcsPanel(),
            'a document without #statusRcsSensingState must not throw');
    }

    const markup = fs.readFileSync(path.join(REPO_ROOT, 'index.html'), 'utf8');
    assert.match(markup, /id="statusRcsSensingState"/,
        'index.html should contain the #statusRcsSensingState element');
    const rcsSectionStart = markup.indexOf('id="rcsSection"');
    assert.notEqual(rcsSectionStart, -1, 'index.html should contain the rcsSection');
    const rcsSectionMarkup = markup.slice(rcsSectionStart);
    assert.match(rcsSectionMarkup, /id="statusRcsSensingState"/,
        'index.html should place #statusRcsSensingState inside the RCS section');
});

test('utility program panel: a device_id-only row and an entityResourceId row sharing a GUID and timestamp both survive', () => {
    const { viewer } = makeUtilityProgramViewer();
    const eventGuid = 'dr-guid-device-row-1';
    const logTime = Date.parse('2026-06-05T15:00:00Z');
    viewer.activeDateRange = {
        startMs: Date.parse('2026-06-05T00:00:00Z'),
        endMs: Date.parse('2026-06-06T00:00:00Z'),
    };

    const rowA = {
        traitKey: 'demandResponseAction',
        sourcePath: 'demandResponseAction.json',
        available: true,
        stale: false,
        logTime,
        payload: {
            eventGuid,
            state: 'active',
            scheduleMode: 'demand_response',
            stopReason: 'opt_out',
            device_id: 'device-row-A',
        },
    };
    const rowB = makeUtilityProgramActionEntry('demandResponseAction', logTime, {
        eventGuid,
        state: 'active',
        scheduleMode: 'demand_response',
        stopReason: 'opt_out',
        entityResourceId: 'entity-row-B',
        deviceName: 'Downstairs Thermostat',
    });

    const bucket = makeUtilityProgramActionBucket('demandResponseAction', [rowA, rowB]);
    bucket.entityResourceIds = ['entity-row-B'];
    bucket.latest = rowB;
    viewer.traitSnapshots = { demandResponseAction: bucket };

    const panel = viewer.renderUtilityProgramPanel();
    assert.equal(panel.events.length, 2,
        'the device_id-only row and the entityResourceId row must both survive as distinct events');
    const eventA = panel.events.find((ev) => ev.whereId === 'device-row-A');
    const eventB = panel.events.find((ev) => ev.entityResourceId === 'entity-row-B');
    assert.ok(eventA, 'row A should expose its own device_id-derived whereId');
    assert.ok(eventB, 'row B should expose its own entityResourceId');
    assert.notEqual(eventA.id, eventB.id, 'the two events must have distinct ids');

    assert.equal(eventA.whereId, 'device-row-A');
    assert.equal(eventA.entityResourceId, null,
        'row A must not inherit row B\'s entity id through the bucket fallback');
    const serializedA = JSON.stringify(eventA);
    assert.equal(serializedA.includes('entity-row-B'), false,
        'row A must not borrow row B\'s entity id');
    assert.equal(serializedA.includes('Downstairs Thermostat'), false,
        'row A must not borrow row B\'s device name');
    assert.equal(eventA.eventGuid, eventGuid);
    assert.equal(eventA.timestampMs, logTime);
    assert.equal(eventA.scheduleMode, 'demand_response');
    assert.equal(eventA.stopReason, 'opt_out');
    assert.equal(typeof eventA.provenance, 'string');
    assert.ok(eventA.provenance.length > 0, 'row A should keep a provenance label');

    assert.equal(eventB.entityResourceId, 'entity-row-B');
    assert.equal(eventB.eventGuid, eventGuid);
    assert.equal(eventB.timestampMs, logTime);
    assert.equal(eventB.scheduleMode, 'demand_response');
    assert.equal(eventB.stopReason, 'opt_out');
    assert.equal(typeof eventB.provenance, 'string');
    assert.ok(eventB.provenance.length > 0, 'row B should keep a provenance label');
    assert.notEqual(eventA.entityKey, eventB.entityKey,
        'the shared GUID rows must keep different entity keys');

    viewer.createUtilityProgramChart([]);
    const payload = viewer.utilityProgramChartPayload;
    assert.equal(payload.events.length, 2,
        'both attributable events should survive into the utility program chart payload');
    const chartEventA = payload.events.find((ev) => ev.eventGuid === eventGuid &&
        ev.whereId === 'device-row-A');
    const chartEventB = payload.events.find((ev) => ev.eventGuid === eventGuid &&
        ev.entityResourceId === 'entity-row-B');
    assert.ok(chartEventA, 'chart events should include row A\'s device_id identity');
    assert.ok(chartEventB, 'chart events should include row B\'s entityResourceId identity');
    assert.notEqual(chartEventA.entityKey, chartEventB.entityKey,
        'shared-GUID chart events must have two distinct identity values');

    const markersForGuid = payload.markers.filter((m) => m.eventGuid === eventGuid);
    assert.equal(markersForGuid.length, 2,
        'both shared-GUID rows should produce markers');
    assert.ok(markersForGuid.some((m) => m.entityKey === 'device-row-A'),
        'the markers should retain row A\'s identity');
    assert.ok(markersForGuid.some((m) => m.entityKey === 'entity-row-B'),
        'the markers should retain row B\'s identity');
    const bandsForGuid = payload.bands.filter((b) => b.eventGuid === eventGuid);
    for (const band of bandsForGuid) {
        assert.ok(band.entityKey === 'device-row-A' || band.entityKey === 'entity-row-B',
            'any shared-GUID band must carry an attributable identity');
    }

    assertPlainSerializablePayload(JSON.parse(JSON.stringify(panel)), 'utility program panel payload');
    assertPlainSerializablePayload(payload, 'utility program chart payload');

    bucket.entries.push(Object.assign({}, rowA, {
        payload: Object.assign({}, rowA.payload),
    }));
    const rerendered = viewer.renderUtilityProgramPanel();
    assert.equal(rerendered.events.length, 2,
        'a same-entity duplicate row must still dedupe to two events');
});

test('Remote Comfort Sensing Chart: a sensor whose temperature snapshot is out of range and humidity snapshot in range annotates only the humidity reading at its own timestamp', () => {
    const { viewer } = makeRcsViewer();
    const ms1 = Date.parse('2025-12-01T09:00:00Z');
    const ms2 = Date.parse('2025-12-01T10:00:00Z');
    const tempSnapMs = Date.parse('2025-11-20T11:00:00Z');
    const humSnapMs = Date.parse('2025-12-01T20:00:00Z');
    const entityResourceId = 'sensor-rcs-split-1';
    const deviceName = 'Hallway Sensor';
    const identity = { entityResourceId, deviceName };
    const tempEntry = {
        traitKey: 'remoteSensorTemperature',
        sourcePath: 'remoteSensorTemperature.json',
        logTime: tempSnapMs,
        available: true,
        stale: false,
        payload: Object.assign({ temperature: 18 }, identity),
    };
    const humEntry = (ms, humidity) => ({
        traitKey: 'remoteSensorHumidity',
        sourcePath: 'remoteSensorHumidity.json',
        logTime: ms,
        available: true,
        stale: false,
        payload: Object.assign({ humidity }, identity),
    });
    const humSnapEntry = humEntry(humSnapMs, 45);

    viewer.activeDateRange = {
        startMs: Date.parse('2025-12-01T08:00:00Z'),
        endMs: Date.parse('2025-12-01T23:00:00Z'),
    };
    viewer.traitSnapshots = {
        remoteSensorTemperature: {
            traitKey: 'remoteSensorTemperature',
            available: true,
            stale: false,
            logTime: tempSnapMs,
            latest: tempEntry,
            entries: [tempEntry],
        },
        remoteSensorHumidity: {
            traitKey: 'remoteSensorHumidity',
            available: true,
            stale: false,
            logTime: humSnapMs,
            latest: humSnapEntry,
            entries: [humEntry(ms1, 40), humEntry(ms2, 42), humSnapEntry],
        },
    };

    const panel = viewer.renderRcsPanel();
    const sensor = Array.from(panel.sensors || []).find((s) =>
        s && s.entityResourceId === entityResourceId);
    assert.ok(sensor, 'the shared entity should produce one RCS sensor');
    assert.equal(sensor.metricTimestamps.temperature, tempSnapMs,
        'the temperature metric should keep its own out-of-range snapshot timestamp');
    assert.equal(sensor.metricTimestamps.humidity, humSnapMs,
        'the humidity metric should keep its own in-range snapshot timestamp');

    viewer.createRcsChart([]);
    const payload = viewer.rcsChartPayload;
    assertPlainSerializablePayload(payload, 'narrow-range RCS payload');
    assert.equal(payload.rendered, true);
    assert.equal(payload.annotations.length, 1,
        'only the in-range humidity snapshot should be chart-annotated');
    assert.equal(payload.annotations[0].metric, 'humidity');
    assert.equal(payload.annotations[0].timestampMs, humSnapMs);
    assert.equal(payload.annotations[0].x, humSnapMs,
        'the humidity annotation x must equal its own timestampMs');

    const panelOnlyTemp = payload.panelOnlySnapshotAnnotations.find((a) =>
        a.metric === 'temperature');
    assert.ok(panelOnlyTemp, 'the temperature snapshot should stay in the panel-only list');
    assert.equal(panelOnlyTemp.timestampMs, tempSnapMs);
    assert.equal(panelOnlyTemp.inRange, false,
        'the out-of-range temperature snapshot should be flagged out of range');
    assert.equal(payload.annotations.some((a) => a.metric === 'temperature'), false,
        'the out-of-range temperature snapshot must not be chart-annotated');

    viewer.activeDateRange = {
        startMs: Date.parse('2025-11-01T00:00:00Z'),
        endMs: Date.parse('2025-12-02T00:00:00Z'),
    };
    viewer.createRcsChart([]);
    const widePayload = viewer.rcsChartPayload;
    assertPlainSerializablePayload(widePayload, 'wide-range RCS payload');
    assert.equal(widePayload.annotations.length, 2,
        'widening the range should bring both per-metric annotations in');
    const tempAnn = widePayload.annotations.find((a) => a.metric === 'temperature');
    const humAnn = widePayload.annotations.find((a) => a.metric === 'humidity');
    assert.ok(tempAnn, 'the temperature annotation should appear after widening');
    assert.ok(humAnn, 'the humidity annotation should remain after widening');
    assert.equal(tempAnn.timestampMs, tempSnapMs);
    assert.equal(tempAnn.x, tempSnapMs,
        'the temperature annotation x must equal its own timestampMs');
    assert.equal(humAnn.timestampMs, humSnapMs);
    assert.equal(humAnn.x, humSnapMs,
        'the humidity annotation x must equal its own timestampMs');
    assert.notEqual(tempAnn.x, humAnn.x,
        'per-metric annotations must not share a sensor-level timestamp');
});

test('utility program panel: rows sharing a GUID, timestamp, and whereId keep distinct device_id identity', () => {
    const { viewer } = makeUtilityProgramViewer();
    const eventGuid = 'dr-guid-shared-location-1';
    const logTime = Date.parse('2026-06-08T15:00:00Z');
    const whereId = 'location-shared-1';
    viewer.activeDateRange = {
        startMs: Date.parse('2026-06-08T00:00:00Z'),
        endMs: Date.parse('2026-06-09T00:00:00Z'),
    };

    const rowA = {
        traitKey: 'demandResponseAction',
        sourcePath: 'demandResponseAction.json',
        available: true,
        stale: false,
        logTime,
        payload: {
            eventGuid,
            state: 'active',
            scheduleMode: 'demand_response',
            stopReason: 'opt_out',
            whereId,
            device_id: 'device-shared-loc-A',
        },
    };
    const rowB = {
        traitKey: 'demandResponseAction',
        sourcePath: 'demandResponseAction.json',
        available: true,
        stale: false,
        logTime,
        payload: {
            eventGuid,
            state: 'active',
            scheduleMode: 'demand_response',
            stopReason: 'opt_out',
            whereId,
            device_id: 'device-shared-loc-B',
        },
    };

    const bucket = makeUtilityProgramActionBucket('demandResponseAction', [rowA, rowB]);
    bucket.entityResourceIds = [];
    bucket.latest = rowB;
    viewer.traitSnapshots = { demandResponseAction: bucket };

    const panel = viewer.renderUtilityProgramPanel();
    assert.equal(panel.events.length, 2,
        'both device_id rows must survive as distinct events despite the shared GUID, timestamp and whereId');
    const eventA = panel.events.find((ev) => ev.deviceId === 'device-shared-loc-A');
    const eventB = panel.events.find((ev) => ev.deviceId === 'device-shared-loc-B');
    assert.ok(eventA, 'row A should expose its own device_id identity');
    assert.ok(eventB, 'row B should expose its own device_id identity');
    assert.notEqual(eventA.id, eventB.id, 'the two events must have distinct ids');
    assert.notEqual(eventA.entityKey, eventB.entityKey,
        'the two events must have distinct entity keys');

    assert.equal(eventA.deviceId, 'device-shared-loc-A');
    assert.equal(eventA.whereId, whereId,
        'row A must keep the shared whereId alongside its own device_id');
    assert.equal(eventA.entityKey, 'device-shared-loc-A',
        'row A entity key must resolve to its own device_id');
    assert.equal(eventB.deviceId, 'device-shared-loc-B');
    assert.equal(eventB.whereId, whereId,
        'row B must keep the shared whereId alongside its own device_id');
    assert.equal(eventB.entityKey, 'device-shared-loc-B',
        'row B entity key must resolve to its own device_id');

    assert.equal(eventA.eventGuid, eventGuid);
    assert.equal(eventA.timestampMs, logTime);
    assert.equal(eventA.scheduleMode, 'demand_response');
    assert.equal(eventA.stopReason, 'opt_out');
    assert.equal(typeof eventA.provenance, 'string');
    assert.ok(eventA.provenance.length > 0, 'row A should keep a provenance label');

    assert.equal(eventB.eventGuid, eventGuid);
    assert.equal(eventB.timestampMs, logTime);
    assert.equal(eventB.scheduleMode, 'demand_response');
    assert.equal(eventB.stopReason, 'opt_out');
    assert.equal(typeof eventB.provenance, 'string');
    assert.ok(eventB.provenance.length > 0, 'row B should keep a provenance label');

    const serializedA = JSON.stringify(eventA);
    const serializedB = JSON.stringify(eventB);
    assert.equal(serializedA.includes('device-shared-loc-B'), false,
        'row A must not absorb row B\'s device identity');
    assert.equal(serializedB.includes('device-shared-loc-A'), false,
        'row B must not absorb row A\'s device identity');

    viewer.createUtilityProgramChart([]);
    const payload = viewer.utilityProgramChartPayload;
    assert.equal(payload.events.length, 2,
        'both device_id identities should survive into the utility program chart payload');
    const chartEventA = payload.events.find((ev) => ev.deviceId === 'device-shared-loc-A');
    const chartEventB = payload.events.find((ev) => ev.deviceId === 'device-shared-loc-B');
    assert.ok(chartEventA, 'chart events should include row A\'s device_id identity');
    assert.ok(chartEventB, 'chart events should include row B\'s device_id identity');
    assert.equal(chartEventA.whereId, whereId,
        'the shared whereId must be preserved on chart event A');
    assert.equal(chartEventB.whereId, whereId,
        'the shared whereId must be preserved on chart event B');
    assert.notEqual(chartEventA.entityKey, chartEventB.entityKey,
        'shared-GUID chart events must keep two distinct entity keys');

    const markersForGuid = payload.markers.filter((m) => m.eventGuid === eventGuid);
    assert.equal(markersForGuid.length, 2,
        'both shared-GUID rows should produce markers');
    const markerA = markersForGuid.find((m) => m.entityKey === 'device-shared-loc-A');
    const markerB = markersForGuid.find((m) => m.entityKey === 'device-shared-loc-B');
    assert.ok(markerA, 'a marker must carry row A\'s device_id identity');
    assert.ok(markerB, 'a marker must carry row B\'s device_id identity');
    assert.equal(markerA.deviceId, 'device-shared-loc-A');
    assert.equal(markerB.deviceId, 'device-shared-loc-B');
    assert.equal(markerA.whereId, whereId);
    assert.equal(markerB.whereId, whereId);

    const bandsForGuid = payload.bands.filter((b) => b.eventGuid === eventGuid);
    for (const band of bandsForGuid) {
        assert.ok(band.entityKey === 'device-shared-loc-A' || band.entityKey === 'device-shared-loc-B',
            'any shared-GUID band must carry one of the two device identities');
    }

    assertPlainSerializablePayload(JSON.parse(JSON.stringify(panel)),
        'shared-location utility program panel payload');
    assertPlainSerializablePayload(payload, 'shared-location utility program chart payload');

    bucket.entries.push(Object.assign({}, rowA, {
        payload: Object.assign({}, rowA.payload),
    }));
    const rerendered = viewer.renderUtilityProgramPanel();
    assert.equal(rerendered.events.length, 2,
        'a same-entity duplicate row must still dedupe to two events');
});

test('Remote Comfort Sensing Chart: undated temperature snapshot stays panel-only beside a dated humidity annotation', () => {
    const { viewer } = makeRcsViewer();
    const humSampleMs1 = Date.parse('2026-06-08T09:00:00Z');
    const humSampleMs2 = Date.parse('2026-06-08T10:00:00Z');
    const humSnapMs = Date.parse('2026-06-08T20:00:00Z');
    const entityResourceId = 'sensor-undated-temp-1';
    const deviceName = 'Attic Sensor';
    const identity = { entityResourceId, deviceName };

    // Undated temperature snapshot: no logTime and no timestamp field anywhere,
    // so the panel can only report the value with a null metric timestamp.
    const tempEntry = {
        traitKey: 'remoteSensorTemperature',
        sourcePath: 'remoteSensorTemperature.json',
        available: true,
        stale: false,
        payload: Object.assign({ temperature: 19 }, identity),
    };
    const humEntry = (ms, humidity) => ({
        traitKey: 'remoteSensorHumidity',
        sourcePath: 'remoteSensorHumidity.json',
        logTime: ms,
        available: true,
        stale: false,
        payload: Object.assign({ humidity }, identity),
    });
    const humSnapEntry = humEntry(humSnapMs, 45);

    viewer.activeDateRange = {
        startMs: Date.parse('2026-06-08T00:00:00Z'),
        endMs: Date.parse('2026-06-09T00:00:00Z'),
    };
    viewer.traitSnapshots = {
        remoteSensorTemperature: {
            traitKey: 'remoteSensorTemperature',
            available: true,
            stale: false,
            logTime: null,
            latest: tempEntry,
            entries: [tempEntry],
        },
        remoteSensorHumidity: {
            traitKey: 'remoteSensorHumidity',
            available: true,
            stale: false,
            logTime: humSnapMs,
            latest: humSnapEntry,
            entries: [humEntry(humSampleMs1, 40), humEntry(humSampleMs2, 42), humSnapEntry],
        },
    };

    const panel = viewer.renderRcsPanel();
    const sensor = Array.from(panel.sensors || []).find((s) =>
        s && s.entityResourceId === entityResourceId);
    assert.ok(sensor, 'the shared entity should produce one RCS sensor');
    assert.equal(sensor.temperature, 19,
        'the undated temperature snapshot value must still be shown');
    assert.equal(sensor.metricTimestamps.temperature, null,
        'the temperature metric must report an undated (null) timestamp');
    assert.equal(sensor.latestByMetric.temperature.timestampMs, null,
        'latestByMetric.temperature must carry the null undated timestamp');
    assert.equal(sensor.metricTimestamps.humidity, humSnapMs,
        'the humidity metric must keep its own dated timestamp');
    assert.equal(sensor.latestByMetric.humidity.timestampMs, humSnapMs);

    viewer.createRcsChart([]);
    const payload = viewer.rcsChartPayload;
    assertPlainSerializablePayload(payload, 'undated-temperature RCS payload');

    // The dated humidity snapshot is the only chart-eligible annotation, and it
    // is drawn at its own timestamp.
    assert.equal(payload.annotations.length, 1,
        'only the dated humidity snapshot should be chart-annotated');
    assert.equal(payload.annotations[0].metric, 'humidity');
    assert.equal(payload.annotations[0].timestampMs, humSnapMs);
    assert.equal(payload.annotations[0].x, humSnapMs,
        'the humidity annotation x must equal its own timestampMs');
    assert.equal(payload.annotations.some((a) => a.metric === 'temperature'), false,
        'the undated temperature snapshot must never be chart-annotated');

    // The undated temperature snapshot is retained panel-only with explicit
    // undated/inRange flags, and never borrows the humidity timestamp.
    const panelOnlyTemp = payload.panelOnlySnapshotAnnotations.find((a) =>
        a.metric === 'temperature');
    assert.ok(panelOnlyTemp, 'the undated temperature snapshot should stay in the panel-only list');
    assert.equal(panelOnlyTemp.undated, true,
        'the temperature snapshot must be flagged undated');
    assert.equal(panelOnlyTemp.timestampMs, null,
        'the undated temperature snapshot must not carry any timestamp');
    assert.equal(panelOnlyTemp.inRange, null,
        'an undated snapshot cannot be in or out of range');
    assert.equal(panelOnlyTemp.x, undefined,
        'the panel-only undated snapshot must not carry a chart x position');
    const fullTemp = payload.snapshotAnnotations.find((a) => a.metric === 'temperature');
    assert.ok(fullTemp, 'the undated temperature snapshot must remain in the full snapshot list');
    assert.equal(fullTemp.undated, true);
    assert.equal(fullTemp.timestampMs, null);
    assert.equal(fullTemp.inRange, null);

    // No temperature point or annotation may appear at the humidity timestamp.
    const pointsAtHumSnap = Array.from(payload.points).filter((p) => p.x === humSnapMs);
    for (const point of pointsAtHumSnap) {
        assert.equal(point.metric, 'humidity',
            'the only point at the humidity snapshot timestamp must be a humidity point');
    }
    assert.equal(payload.points.some((p) => p.x === humSnapMs && p.metric === 'temperature'), false,
        'no temperature point may be placed at the humidity timestamp');
    assert.equal(payload.annotations.some((a) => a.metric === 'temperature' &&
        a.timestampMs === humSnapMs), false,
        'no temperature annotation may appear at the humidity timestamp');

    // The chart datasets carry only the dated humidity samples.
    const chart = viewer.charts.rcs;
    assert.ok(chart, 'a recorded humidity history should construct a chart');
    const datasets = getChartDatasets(chart);
    assert.ok(datasets.length > 0, 'the chart should carry at least one dataset');
    for (const ds of datasets) {
        assert.equal(ds.metric, 'humidity',
            'only humidity datasets should be charted for this sensor');
        for (const point of ds.data) {
            assert.notEqual(point.x, humSnapMs,
                'dataset points must not include the snapshot-only humidity value');
        }
    }
});

/* 12) large datasets are bounded at chart-render time, not in stored data */
test('_limitChartSeriesPoints() bounds large chart series while preserving endpoints and small-series identity', () => {
    const { viewer } = makeViewer();
    const small = [{ x: 1, y: 10 }, { x: 2, y: 20 }];
    assert.strictEqual(viewer._limitChartSeriesPoints(small), small,
        'small series should be returned unchanged with no copy/sampling');

    const large = [];
    for (let i = 0; i < 72169; i += 1) {
        large.push({ x: i * 15 * 60 * 1000, y: i % 7 });
    }
    const sampled = viewer._limitChartSeriesPoints(large);
    assert.ok(sampled.length <= 801,
        `sampled series should be bounded near 800 points, got ${sampled.length}`);
    assert.ok(sampled.length > 500,
        'sampled series should retain enough resolution to remain a meaningful overview');
    assert.strictEqual(sampled[0], large[0],
        'sampling must preserve the first point');
    assert.strictEqual(sampled[sampled.length - 1], large[large.length - 1],
        'sampling must preserve the last point');
    for (let i = 1; i < sampled.length; i += 1) {
        assert.ok(sampled[i].x > sampled[i - 1].x,
            'sampled points must remain sorted strictly ascending');
    }
});
