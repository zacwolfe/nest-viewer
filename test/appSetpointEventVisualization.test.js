/**
 * Regression tests for the setpoint-event visualization layer:
 *  - stepped target datasets (active + sched overlays) in createTargetChart(),
 *  - the read-only getVisibleSetpointEvents() visibility filter,
 *  - the source-colored setpoint marker plugin (hitboxes, colors, reset).
 *
 * Uses the VM-sandbox harness (test/helpers/appHarness.js) to run the real
 * committed presenceUtils.js + app.js without a browser, mirroring the helper
 * style of test/appChartPayload.test.js.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createAppContext } = require('./helpers/appHarness');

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
 * Chart.js constructor stub that retains the full config (datasets, options,
 * plugins) and pushes every config onto a caller-visible array so tests can
 * inspect the datasets of the most recently constructed chart.
 */
function installChartStub(ctx) {
    const configs = [];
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
            configs.push(this.config);
        }
        destroy() {}
        update() { this.updateCalls += 1; }
    };
    return configs;
}

/**
 * Recording 2D canvas context for exercising plugin draw hooks headlessly.
 * arc() records { x, y, radius }; fill() records the CURRENT fillStyle into
 * fills so tests can assert per-source colors without asserting exact values.
 */
function makeRecordingCtx() {
    const state = { arcs: [], fills: [], strokes: [], calls: [] };
    const record = (name) => (...args) => {
        state.calls.push({ name, args });
    };
    return {
        arcs: state.arcs,
        fills: state.fills,
        strokes: state.strokes,
        calls: state.calls,
        fillStyle: 'rgba(0, 0, 0, 0)',
        strokeStyle: '',
        lineWidth: 1,
        save: record('save'),
        restore: record('restore'),
        beginPath: record('beginPath'),
        closePath: record('closePath'),
        moveTo: record('moveTo'),
        lineTo: record('lineTo'),
        rect: record('rect'),
        clip: record('clip'),
        arc(x, y, radius) {
            state.calls.push({ name: 'arc', args: [x, y, radius] });
            state.arcs.push({ x, y, radius });
        },
        fill() {
            state.calls.push({ name: 'fill' });
            state.fills.push(this.fillStyle);
        },
        stroke() {
            state.calls.push({ name: 'stroke' });
            state.strokes.push(this.strokeStyle);
        },
        fillRect: record('fillRect'),
        strokeRect: record('strokeRect'),
        clearRect: record('clearRect'),
        setLineDash: record('setLineDash'),
        measureText: () => ({ width: 10 }),
        fillText: record('fillText'),
        translate: record('translate'),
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
    const configs = installChartStub(ctx);
    const viewer = ctx.createViewer();
    // Default unit is Fahrenheit; pin Celsius so expected values are direct.
    viewer.temperatureUnit = 'C';
    return { ctx, viewer, configs };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Let any pending setTimeout chains run to completion. */
async function settle(ms = 200) {
    await sleep(ms);
}

/** A prepared-chart-style point with the fields createTargetChart reads. */
function makePoint(iso, overrides = {}) {
    return Object.assign({
        x: new Date(iso),
        indoorTemp: 21,
        coolingTarget: 24,
        heatingTarget: 20,
        schedCoolingTarget: 23.5,
        schedHeatingTarget: 19.5,
        presenceState: 'home',
    }, overrides);
}

/** Hand-written setpoint event with sane defaults for the filter/plugin. */
function makeEvent(overrides = {}) {
    return Object.assign({
        timestamp: '2025-01-01T06:00:00Z',
        timestampMs: Date.parse('2025-01-01T06:00:00Z'),
        source: 'scheduled',
        from: 20,
        to: 21,
        delta: 1,
    }, overrides);
}

/**
 * Copy a (possibly VM-realm) array into the test realm. node:assert/strict's
 * deepEqual is deepStrictEqual, which compares prototypes, so VM-realm arrays
 * must be normalized before comparing against test-realm literals.
 */
const plain = (arr) => Array.from(arr);

/** Find a dataset by label; throws when absent. */
function datasetByLabel(datasets, label) {
    const ds = datasets.find((d) => d.label === label);
    assert.ok(ds, `datasets should contain a '${label}' dataset`);
    return ds;
}

/* ------------------------------------------------------------------ */
/* 1) Target chart datasets: stepped active targets, no sched overlay  */
/* ------------------------------------------------------------------ */

test('createTargetChart() renders stepped active targets without sched overlays by default', () => {
    const { viewer, configs } = makeViewer();

    viewer.timeSeriesData = [
        makePoint('2025-01-01T00:00:00Z'),
        makePoint('2025-01-01T01:00:00Z', { coolingTarget: 25, heatingTarget: 19 }),
        makePoint('2025-01-01T02:00:00Z', { presenceState: 'auto-away' }),
    ];

    assert.equal(viewer.showSchedCoolingTarget, false, 'sched cooling toggle defaults off');
    assert.equal(viewer.showSchedHeatingTarget, false, 'sched heating toggle defaults off');

    viewer.createTargetChart(viewer.timeSeriesData);

    assert.ok(configs.length > 0, 'the Chart stub should have captured a config');
    const config = configs[configs.length - 1];
    const datasets = config.data.datasets;
    assert.ok(Array.isArray(datasets) && datasets.length >= 3);

    // Active target datasets: stepped, no tension smoothing.
    const cooling = datasetByLabel(datasets, 'Cooling Target');
    const heating = datasetByLabel(datasets, 'Heating Target');
    for (const [label, ds] of [['Cooling Target', cooling], ['Heating Target', heating]]) {
        assert.equal(ds.stepped, 'before', `${label} should be stepped 'before'`);
        assert.ok(ds.tension === undefined || ds.tension === 0,
            `${label} must not smooth (tension undefined or 0), got ${ds.tension}`);
        assert.equal(ds.data.length, viewer.timeSeriesData.length);
    }
    assert.equal(cooling.data[1].y, 25);
    assert.equal(heating.data[1].y, 19);

    // Indoor temperature keeps its smooth curve.
    const indoor = datasetByLabel(datasets, 'Indoor Temperature');
    assert.equal(indoor.tension, 0.3, 'Indoor Temperature keeps tension 0.3');
    assert.notEqual(indoor.stepped, 'before', 'Indoor Temperature is not stepped');

    // No scheduled overlay datasets while the toggles are false.
    for (const ds of datasets) {
        assert.ok(!String(ds.label).includes('Scheduled'),
            `no dataset should be labelled 'Scheduled' while toggles are off (found '${ds.label}')`);
    }
});

/* ------------------------------------------------------------------ */
/* 2) Sched overlay datasets gated by the toggles                      */
/* ------------------------------------------------------------------ */

test('createTargetChart() adds dashed stepped sched overlays when the toggles are on', () => {
    const { viewer, configs } = makeViewer();

    viewer.timeSeriesData = [
        makePoint('2025-01-01T00:00:00Z'),
        makePoint('2025-01-01T01:00:00Z', { schedCoolingTarget: 26, schedHeatingTarget: 18 }),
        makePoint('2025-01-01T02:00:00Z', { schedCoolingTarget: null, schedHeatingTarget: null }),
    ];

    viewer.showSchedCoolingTarget = true;
    viewer.showSchedHeatingTarget = true;
    viewer.createTargetChart(viewer.timeSeriesData);

    const config = configs[configs.length - 1];
    const datasets = config.data.datasets;

    const schedCooling = datasetByLabel(datasets, 'Scheduled Cooling Target');
    const schedHeating = datasetByLabel(datasets, 'Scheduled Heating Target');

    for (const [label, ds] of [
        ['Scheduled Cooling Target', schedCooling],
        ['Scheduled Heating Target', schedHeating],
    ]) {
        assert.equal(ds.stepped, 'before', `${label} should be stepped 'before'`);
        assert.deepEqual(plain(ds.borderDash), [5, 5], `${label} should be dashed [5, 5]`);
        assert.equal(ds.pointRadius, 0, `${label} should draw no points`);
        assert.ok(ds.tension === undefined || ds.tension === 0,
            `${label} must not smooth (tension undefined or 0), got ${ds.tension}`);
    }

    // Data taken from the sched fields, nulls preserved as gaps.
    assert.deepEqual(plain(schedCooling.data.map((p) => p.y)), [23.5, 26, null]);
    assert.deepEqual(plain(schedHeating.data.map((p) => p.y)), [19.5, 18, null]);
    assert.deepEqual(plain(schedCooling.data.map((p) => p.x)), plain(viewer.timeSeriesData.map((p) => p.x)));

    // The active (non-sched) datasets are still present and stepped.
    const cooling = datasetByLabel(datasets, 'Cooling Target');
    const heating = datasetByLabel(datasets, 'Heating Target');
    assert.equal(cooling.stepped, 'before');
    assert.equal(heating.stepped, 'before');
});

/* ------------------------------------------------------------------ */
/* 3) getVisibleSetpointEvents() visibility filter                     */
/* ------------------------------------------------------------------ */

/**
 * Build a viewer whose chartExtras/filteredChartExtras carry a hand-written
 * setpoint-event bundle covering every filter rule.
 */
function makeFilterViewer() {
    const { viewer } = makeViewer();

    const events = [
        // Survives every default rule.
        makeEvent({ source: 'scheduled', from: 20, to: 21, delta: 1, timestamp: '2025-01-01T06:00:00Z' }),
        makeEvent({ source: 'manual', from: 21, to: 19, delta: -2, timestamp: '2025-01-01T07:00:00Z' }),
        makeEvent({ source: 'away', from: 19, to: 22, delta: 3, timestamp: '2025-01-01T08:00:00Z' }),
        // Gradual adjustment below the default 0.5 threshold.
        makeEvent({ source: 'gradual', from: 22, to: 22.2, delta: 0.2, timestamp: '2025-01-01T09:00:00Z' }),
        // Scheduled change below the default 0.5 threshold.
        makeEvent({ source: 'scheduled', from: 22.2, to: 22.5, delta: 0.3, timestamp: '2025-01-01T10:00:00Z' }),
        // Mode event with a null cooling target endpoint — never visible.
        { source: 'mode', from: null, to: 24, delta: null, timestamp: '2025-01-01T11:00:00Z' },
        // Null-endpoint (non-mode) event — never visible.
        makeEvent({ source: 'scheduled', from: 24, to: null, delta: null, timestamp: '2025-01-01T12:00:00Z' }),
    ];

    viewer.chartExtras = {
        setpointEvents: events,
        presenceSpans: [],
        presenceEvents: [],
        currentTraits: {},
    };
    viewer.filteredChartExtras = {
        setpointEvents: events,
        presenceSpans: [],
        presenceEvents: [],
        currentTraits: {},
    };
    viewer.derivedExtrasFiltered = true;
    viewer.activeDateRange = null;

    return { viewer, events };
}

test('getVisibleSetpointEvents() applies mode/null/gradual/min-delta rules without mutating', () => {
    const { viewer, events } = makeFilterViewer();
    const snapshot = JSON.parse(JSON.stringify(events));

    // Default settings: min delta 0.5, gradual adjustments visible.
    assert.equal(viewer.getEffectiveMinSetpointDelta(), 0.5,
        'the effective min delta defaults to 0.5');

    const visible = viewer.getVisibleSetpointEvents(events);

    // A NEW array, never the source array itself.
    assert.ok(Array.isArray(visible));
    assert.notEqual(visible, events, 'getVisibleSetpointEvents must return a new array');
    assert.notEqual(visible, viewer.filteredChartExtras.setpointEvents);

    // Mode events and null-endpoint events never surface.
    for (const event of visible) {
        assert.notEqual(event.source, 'mode', 'mode events must be dropped');
        assert.notEqual(event.from, null, 'null from must be dropped');
        assert.notEqual(event.to, null, 'null to must be dropped');
    }

    // Default min delta 0.5 drops the 0.2 gradual and the 0.3 scheduled change.
    const sources = plain(visible.map((e) => e.source));
    assert.deepEqual(sources, ['scheduled', 'manual', 'away'],
        'only events at/above the min delta survive by default');
    assert.ok(!sources.includes('gradual'));

    // No mutation of the input array, and the filtered bundle is untouched
    // (no re-derivation either — same event objects, same order).
    assert.deepEqual(events, snapshot, 'the input events array must not be mutated');
    assert.deepEqual(viewer.filteredChartExtras.setpointEvents, snapshot,
        'filteredChartExtras.setpointEvents must not be mutated or re-derived');

    // hideGradualAdjustments additionally drops gradual events (the 0.2 one
    // is already below the delta threshold; add a large gradual to prove it).
    const bigGradual = makeEvent({ source: 'gradual', from: 22.5, to: 24.5, delta: 2, timestamp: '2025-01-01T13:00:00Z' });
    events.push(bigGradual);
    const visibleWithBigGradual = viewer.getVisibleSetpointEvents(events);
    assert.ok(visibleWithBigGradual.some((e) => e.source === 'gradual' && e.delta === 2),
        'a large gradual event survives while hideGradualAdjustments is false');

    viewer.hideGradualAdjustments = true;
    const visibleHidden = viewer.getVisibleSetpointEvents(events);
    assert.ok(!visibleHidden.some((e) => e.source === 'gradual'),
        'gradual events are dropped when hideGradualAdjustments is true');
    // The non-gradual survivors are unchanged.
    assert.deepEqual(plain(visibleHidden.map((e) => e.source)), ['scheduled', 'manual', 'away']);

    // A custom min delta re-applies: 2.5 keeps only the away (delta 3) and
    // big gradual (delta 2 is still below 2.5).
    viewer.hideGradualAdjustments = false;
    viewer.minSetpointDelta = 2.5;
    assert.equal(viewer.getEffectiveMinSetpointDelta(), 2.5);
    const strict = viewer.getVisibleSetpointEvents(events);
    assert.deepEqual(plain(strict.map((e) => e.delta)), [3],
        'a custom min delta drops every smaller |delta|');

    // The bundle still matches the snapshot after all of the above.
    assert.deepEqual(plain(viewer.filteredChartExtras.setpointEvents), snapshot.concat([bigGradual]),
        'the filtered bundle keeps the appended event verbatim');
    assert.deepEqual(plain(events), snapshot.concat([bigGradual]),
        'the input array keeps the appended event verbatim');
});

test('getVisibleSetpointEvents() falls back to the filtered extras bundle', () => {
    const { viewer } = makeFilterViewer();

    // With no argument, the filter reads getFilteredChartExtras().setpointEvents.
    const visible = viewer.getVisibleSetpointEvents();
    assert.ok(Array.isArray(visible));
    assert.deepEqual(plain(visible.map((e) => e.source)), ['scheduled', 'manual', 'away']);
    assert.notEqual(visible, viewer.filteredChartExtras.setpointEvents,
        'the fallback call also returns a new array');
});

/* ------------------------------------------------------------------ */
/* 4) setpointMarkers plugin: colors, hitboxes, reset                  */
/* ------------------------------------------------------------------ */

/** Pull the 'setpointMarkers' plugin out of getDerivedExtrasPlugins(). */
function getMarkersPlugin(viewer) {
    const plugins = viewer.getDerivedExtrasPlugins();
    const plugin = plugins.find((p) => p && p.id === 'setpointMarkers');
    assert.ok(plugin, 'getDerivedExtrasPlugins should expose a setpointMarkers plugin');
    assert.equal(typeof plugin.afterDatasetsDraw, 'function');
    return plugin;
}

test('setpointMarkers plugin draws source-colored hitboxes at x-scale positions', () => {
    const { viewer } = makeFilterViewer();
    const plugin = getMarkersPlugin(viewer);

    const min = Date.parse('2025-01-01T00:00:00Z');
    const max = Date.parse('2025-01-02T00:00:00Z');
    const chart = makePluginChart({ min, max });

    plugin.afterDatasetsDraw(chart);

    const markers = chart.$setpointMarkers;
    assert.ok(Array.isArray(markers), 'the plugin should populate chart.$setpointMarkers');

    // One hitbox per visible in-range event (scheduled/manual/away survive;
    // the 0.2 gradual, 0.3 scheduled, mode and null-endpoint events do not).
    assert.equal(markers.length, 3, 'one hitbox per visible in-range event');

    // Hitbox x positions match the x-scale pixel mapping (clamped to area).
    const xScale = chart.scales.x;
    for (const marker of markers) {
        const tsMs = typeof marker.event.timestampMs === 'number'
            ? marker.event.timestampMs
            : Date.parse(marker.event.timestamp);
        const expected = Math.max(chart.chartArea.left,
            Math.min(chart.chartArea.right, xScale.getPixelForValue(tsMs)));
        assert.ok(Math.abs(marker.x - expected) <= 1,
            `hitbox x ${marker.x} should match the x-scale pixel ${expected} within 1px`);
        assert.ok(marker.x >= chart.chartArea.left && marker.x <= chart.chartArea.right,
            'hitboxes stay clamped inside the chart area');
    }

    // Distinct fillStyle per source: collect the fillStyle recorded at fill
    // time for each drawn arc.
    const fills = chart.ctx.fills;
    const arcs = chart.ctx.arcs;
    assert.ok(fills.length >= markers.length, 'each visible event should draw a colored fill');
    arcs.forEach((arc, index) => {
        assert.equal(typeof fills[index], 'string', 'fillStyle should be set at fill time');
    });
    // Map each marker's source to the fill color drawn for it (arcs and fills
    // are recorded in the same order); distinct sources must differ.
    const sourceColors = markers.map((marker, index) => {
        const arc = arcs[index];
        assert.ok(arc, `an arc should be drawn for the ${marker.event.source} event`);
        assert.ok(Math.abs(arc.x - marker.x) <= 1,
            `arc x ${arc.x} should sit at the ${marker.event.source} marker x ${marker.x}`);
        return { source: marker.event.source, color: fills[index] };
    });
    for (let i = 0; i < sourceColors.length; i++) {
        for (let j = i + 1; j < sourceColors.length; j++) {
            if (sourceColors[i].source !== sourceColors[j].source) {
                assert.notEqual(sourceColors[i].color, sourceColors[j].color,
                    `${sourceColors[i].source} and ${sourceColors[j].source} must use distinct colors`);
            }
        }
    }

    // Re-running the hook resets $setpointMarkers (no stale entries).
    chart.$setpointMarkers.push({ x: 999, y: 999, radius: 9, event: { source: 'stale' } });
    plugin.afterDatasetsDraw(chart);
    assert.equal(chart.$setpointMarkers.length, 3,
        'a re-run must reset hitboxes, not accumulate stale entries');
    assert.ok(!chart.$setpointMarkers.some((m) => m.event.source === 'stale'));
});

test('setpointMarkers plugin draws nothing for a heat-only mode diff bundle', () => {
    const { viewer } = makeFilterViewer();
    const plugin = getMarkersPlugin(viewer);

    // A bundle containing ONLY the heat-only mode diff: cooling_target null,
    // source 'mode', from null.
    const modeOnly = [{
        source: 'mode',
        from: null,
        to: 24,
        delta: null,
        timestamp: '2025-01-01T06:00:00Z',
        timestampMs: Date.parse('2025-01-01T06:00:00Z'),
    }];
    viewer.chartExtras = {
        setpointEvents: modeOnly,
        presenceSpans: [],
        presenceEvents: [],
        currentTraits: {},
    };
    viewer.filteredChartExtras = {
        setpointEvents: modeOnly,
        presenceSpans: [],
        presenceEvents: [],
        currentTraits: {},
    };
    viewer.derivedExtrasFiltered = true;

    const min = Date.parse('2025-01-01T00:00:00Z');
    const max = Date.parse('2025-01-02T00:00:00Z');
    const chart = makePluginChart({ min, max });

    plugin.afterDatasetsDraw(chart);

    assert.equal(chart.$setpointMarkers.length, 0,
        'a mode-only bundle produces zero markers');
    assert.equal(chart.ctx.arcs.length, 0,
        'no colored arc is drawn for the null-to-number mode diff');
    assert.equal(chart.ctx.fills.length, 0,
        'no colored fill is drawn for the null-to-number mode diff');
});