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
