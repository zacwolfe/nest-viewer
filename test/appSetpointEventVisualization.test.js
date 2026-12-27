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
    assert.equal(chart.ctx.strokes.length, 0,
        'no tick stroke is drawn for the null-to-number mode diff');
    assert.equal(chart.ctx.arcs.length, 0,
        'no colored arc is drawn for the null-to-number mode diff');
    assert.equal(chart.ctx.fills.length, 0,
        'no colored fill is drawn for the null-to-number mode diff');
});
/* ------------------------------------------------------------------ */
/* 5) Event table renderer: rows, DOM cells, actor info                */
/* ------------------------------------------------------------------ */

/**
 * Trait snapshot shaped like the TargetTemperatureSettings payload used in
 * test/appTakeoutRouting.test.js, extended with the actor fields the
 * setpoint-event table reads (actorMethod + timeOfAction on the entries).
 */
const TABLE_TRAIT_SETTINGS = {
    targetTemperatureSettings: {
        heat: [{
            time_zone: 'America/Los_Angeles',
            days_of_week: [1, 2, 3, 4, 5],
            setpoint_celsius: 20,
            actorMethod: 'HVAC_ACTOR_METHOD_LOCAL',
            timeOfAction: '2025-06-15T17:58:00Z'
        }],
        cool: [{
            time_zone: 'America/Los_Angeles',
            days_of_week: [6, 7],
            setpoint_celsius: 25,
            actorMethod: 'HVAC_ACTOR_METHOD_LOCAL',
            timeOfAction: '2025-06-15T17:58:00Z'
        }]
    }
};

/**
 * Viewer whose display time zone is pinned via data[0].time_zone (the field
 * getDisplayTimeZone() reads), with a hand-installed filteredChartExtras
 * bundle. Returns { ctx, viewer, events }.
 */
function makeTableViewer(events, currentTraits = TABLE_TRAIT_SETTINGS) {
    const { ctx, viewer } = makeViewer();
    // Pin the display time zone so timeText is deterministic.
    viewer.data = [{ time_zone: 'America/Los_Angeles', timestamp: new Date('2025-06-15T12:00:00Z') }];
    viewer.chartExtras = {
        setpointEvents: events,
        presenceSpans: [],
        presenceEvents: [],
        currentTraits: currentTraits
    };
    viewer.filteredChartExtras = {
        setpointEvents: events,
        presenceSpans: [],
        presenceEvents: [],
        currentTraits: currentTraits
    };
    viewer.derivedExtrasFiltered = true;
    viewer.activeDateRange = null;
    return { ctx, viewer, events };
}

/** Collect the textContent of every td in every row of the tbody stub. */
function tbodyCellTexts(tbody) {
    return tbody.children.map((tr) => tr.children.map((td) => td.textContent));
}

test('renderSetpointEventTable() renders localized rows with field/from/to/delta/source/indoorTemp/presence/actor info', () => {
    const events = [
        makeEvent({
            timestamp: '2025-06-15T18:00:00Z',
            timestampMs: Date.parse('2025-06-15T18:00:00Z'),
            source: 'scheduled', field: 'cooling_target',
            from: 24, to: 25, delta: 1, indoorTemp: 22.5, presenceAtEvent: 'home'
        }),
        makeEvent({
            timestamp: '2025-06-15T19:00:00Z',
            timestampMs: Date.parse('2025-06-15T19:00:00Z'),
            source: 'manual', field: 'heating_target',
            from: 20, to: 18, delta: -2, indoorTemp: 19.5, presenceAtEvent: 'away'
        }),
    ];
    const { ctx, viewer } = makeTableViewer(events);

    viewer.renderSetpointEventTable();

    const rows = viewer.renderedSetpointEventTable;
    assert.ok(Array.isArray(rows), 'renderedSetpointEventTable is an array');
    assert.equal(rows.length, 2, 'one row per visible event');

    rows.forEach((row, index) => {
        const event = events[index];
        // timeText: non-empty localized string in the pinned display zone.
        assert.equal(typeof row.timeText, 'string');
        assert.ok(row.timeText.length > 0, 'timeText is a non-empty string');
        assert.ok(row.timeText.includes('2025'),
            `timeText '${row.timeText}' should contain the event year`);
        // Cross-check against the viewer's own zone formatter.
        assert.equal(row.timeText, viewer.formatSetpointEventTime(event.timestampMs),
            'timeText matches formatSetpointEventTime in the display time zone');

        assert.equal(row.field, event.field);
        assert.equal(row.from, event.from);
        assert.equal(row.to, event.to);
        assert.equal(typeof row.delta, 'number');
        assert.equal(row.delta, event.delta);
        assert.equal(row.source, event.source);
        assert.equal(row.indoorTemp, event.indoorTemp);
        assert.equal(row.presenceAtEvent, event.presenceAtEvent);
        assert.equal(row.actorMethod, 'HVAC_ACTOR_METHOD_LOCAL');
        assert.equal(row.actorTimeOfAction, '2025-06-15T17:58:00Z');
    });

    // The DOM rows carry the same cell texts, and no cell says 'undefined'.
    const tbody = ctx.document.getElementById('setpointEventTableBody');
    const rowTexts = tbodyCellTexts(tbody);
    assert.equal(rowTexts.length, 2, 'tbody has one row per rendered event');
    rowTexts.forEach((cells, index) => {
        const row = rows[index];
        assert.equal(cells[0], row.timeText, 'time cell matches timeText');
        assert.equal(cells[1], row.field, 'field cell matches');
        assert.equal(cells[2], `${row.from} → ${row.to}`, 'from → to cell matches');
        assert.equal(cells[3], `${row.delta >= 0 ? '+' : ''}${row.delta}`, 'delta cell carries the signed delta');
        assert.equal(cells[4], row.source, 'source cell matches');
        assert.equal(cells[5], String(row.indoorTemp), 'indoor temp cell matches');
        assert.equal(cells[6], row.presenceAtEvent, 'presence cell matches');
        assert.ok(cells[7].includes('HVAC_ACTOR_METHOD_LOCAL'),
            'actor cell carries the actor method');
        assert.ok(cells[7].includes('2025-06-15T17:58:00Z'),
            'actor cell carries the timeOfAction');
        cells.forEach((text) => {
            assert.ok(!String(text).includes('undefined'),
                `no cell may contain 'undefined' (got '${text}')`);
        });
    });
});

/* ------------------------------------------------------------------ */
/* 6) Empty state: mode-only bundle / empty event list                 */
/* ------------------------------------------------------------------ */

test('renderSetpointEventTable() renders an explicit empty-state row for mode-only and empty bundles', () => {
    // Mode-only bundle: from null / to null never qualifies.
    const modeOnly = [makeEvent({
        source: 'mode', from: null, to: null, delta: null,
        timestamp: '2025-06-15T18:00:00Z',
        timestampMs: Date.parse('2025-06-15T18:00:00Z')
    })];
    const { ctx, viewer } = makeTableViewer(modeOnly);

    viewer.renderSetpointEventTable();
    assert.deepEqual(plain(viewer.renderedSetpointEventTable), [],
        'a mode-only bundle renders no rows');
    let tbody = ctx.document.getElementById('setpointEventTableBody');
    assert.equal(tbody.children.length, 1, 'exactly one empty-state row');
    const emptyText = tbody.children[0].children
        .map((td) => td.textContent).join(' ');
    assert.ok(/no setpoint events/i.test(emptyText),
        `empty-state row should mention no matching events (got '${emptyText}')`);

    // Empty event list behaves the same.
    const emptyViewer = makeTableViewer([]).viewer;
    emptyViewer.renderSetpointEventTable();
    assert.deepEqual(plain(emptyViewer.renderedSetpointEventTable), [],
        'an empty event list renders no rows');
    const emptyTbody = ctx.document.getElementById('setpointEventTableBody');
    assert.equal(emptyTbody.children.length, 1, 'still exactly one empty-state row');
    const emptyText2 = emptyTbody.children[0].children
        .map((td) => td.textContent).join(' ');
    assert.ok(/no setpoint events/i.test(emptyText2),
        `empty-state row should mention no matching events (got '${emptyText2}')`);
});

/* ------------------------------------------------------------------ */
/* 7) Derived-only presence with no trait snapshot                     */
/* ------------------------------------------------------------------ */

test('renderSetpointEventTable() renders derived-only presence rows with a placeholder actor cell', () => {
    const events = [makeEvent({
        timestamp: '2025-06-15T18:00:00Z',
        timestampMs: Date.parse('2025-06-15T18:00:00Z'),
        source: 'away', field: 'cooling_target',
        from: 24, to: 28, delta: 4, indoorTemp: 23, presenceAtEvent: 'away'
    })];
    // currentTraits without targetTemperatureSettings (presence-only traits).
    const { ctx, viewer } = makeTableViewer(events, { structureMode: { home: 'home', away: 'away' } });

    viewer.renderSetpointEventTable();

    const rows = viewer.renderedSetpointEventTable;
    assert.equal(rows.length, 1, 'the event still renders without a trait snapshot');
    const row = rows[0];
    assert.equal(row.actorMethod, '', 'actorMethod is blank without a trait snapshot');
    assert.equal(row.actorTimeOfAction, null, 'actorTimeOfAction is null without a trait snapshot');
    assert.equal(row.presenceAtEvent, 'away', 'the derived presence value is present');

    const tbody = ctx.document.getElementById('setpointEventTableBody');
    const rowTexts = tbodyCellTexts(tbody);
    assert.equal(rowTexts.length, 1);
    const cells = rowTexts[0];
    assert.equal(cells[7], '—', 'the actor cell is the em dash placeholder');
    assert.equal(cells[6], 'away', 'the presence cell carries the derived value');
    cells.forEach((text) => {
        assert.ok(!String(text).includes('undefined'),
            `no cell may contain 'undefined' (got '${text}')`);
    });
});

/* ------------------------------------------------------------------ */
/* 8) Canvas reuse regression: 'Canvas is already in use'              */
/* ------------------------------------------------------------------ */

/**
 * Strict Chart stub enforcing Chart.js's single-instance-per-canvas rule:
 * the constructor throws Error('Canvas is already in use') when the same
 * canvas element is passed twice in a row without an intervening destroy().
 * Returns { configs, liveCharts } where liveCharts maps canvas -> instance.
 */
function installStrictChartStub(ctx) {
    const configs = [];
    const liveCharts = new Map();
    ctx.sandbox.Chart = class StrictChartStub {
        constructor(canvas, config) {
            if (liveCharts.has(canvas)) {
                throw new Error('Canvas is already in use');
            }
            this.canvas = canvas;
            this.config = config || {};
            this.ctx = {};
            this.chartArea = { top: 0, bottom: 0, left: 0, right: 0 };
            this.scales = {
                x: { getPixelForValue: () => 0 },
                y: { getPixelForValue: () => 0 },
            };
            this.destroyed = false;
            liveCharts.set(canvas, this);
            configs.push(this.config);
        }
        destroy() {
            this.destroyed = true;
            liveCharts.delete(this.canvas);
        }
        update() {}
    };
    return { configs, liveCharts };
}

test('rebuilding the target chart on the same canvas never throws "Canvas is already in use"', () => {
    const ctx = createAppContext();
    assert.equal(ctx.bootError, null, 'app.js should boot without error');
    const { configs, liveCharts } = installStrictChartStub(ctx);
    const viewer = ctx.createViewer();

    viewer.timeSeriesData = [
        makePoint('2025-01-01T00:00:00Z'),
        makePoint('2025-01-01T01:00:00Z'),
    ];

    // Build the initial target chart on the (stable) targetChart canvas.
    viewer.createTargetChart(viewer.getFilteredTimeSeriesData());
    const canvas = ctx.document.getElementById('targetChart');
    const first = liveCharts.get(canvas);
    assert.ok(first, 'the first chart instance is live on the canvas');
    assert.equal(first.destroyed, false);

    // Re-invoking createTargetChart directly must destroy the old instance
    // and install a live replacement without throwing.
    assert.doesNotThrow(() => viewer.createTargetChart(viewer.getFilteredTimeSeriesData()),
        'createTargetChart() rebuilds without "Canvas is already in use"');
    const second = liveCharts.get(canvas);
    assert.ok(second && second !== first, 'a replacement chart instance is live');
    assert.equal(second.destroyed, false);
    assert.equal(first.destroyed, true, 'the previous instance was destroyed');

    // updateTargetChart() (the single helper) is safe too, including when
    // called repeatedly in a row.
    assert.doesNotThrow(() => viewer.updateTargetChart(), 'updateTargetChart() does not throw');
    const third = liveCharts.get(canvas);
    assert.ok(third && third !== second, 'updateTargetChart() installed a live replacement');
    assert.equal(third.destroyed, false);
    assert.equal(second.destroyed, true);
    assert.doesNotThrow(() => viewer.updateTargetChart(),
        'consecutive updateTargetChart() calls stay safe');

    // Drive each of the four setpoint control handlers through their change
    // listeners; each must refresh via updateTargetChart() without throwing
    // and still reach the table/redraw follow-ups.
    const handlers = [
        ['showSchedCoolingTarget', { checked: true }],
        ['showSchedHeatingTarget', { checked: true }],
        ['hideGradualAdjustments', { checked: true }],
        ['minSetpointDelta', { value: '1' }],
    ];
    for (const [id, targetProps] of handlers) {
        const el = ctx.document.getElementById(id);
        const changeHandlers = el._handlers.get('change') || [];
        assert.ok(changeHandlers.length > 0, `${id} should have a change listener`);
        for (const fn of changeHandlers) {
            assert.doesNotThrow(() => fn.call(el, {
                target: Object.assign({ value: el.value, checked: el.checked }, targetProps),
            }), `${id} handler rebuilds the target chart without throwing`);
        }
        const live = liveCharts.get(canvas);
        assert.ok(live && !live.destroyed,
            `${id} left a live target chart instance on the canvas`);
    }

    // Every rebuild captured a fresh config; the last one is the live chart.
    assert.ok(configs.length >= 2 + handlers.length,
        'each rebuild captured a config');
    const latest = liveCharts.get(canvas);
    assert.ok(latest, 'a chart instance remains live after all handlers');
    assert.equal(latest.destroyed, false);
});

/* ------------------------------------------------------------------ */
/* 9) Row-click zoom: window, activeDateRange, chart.zoomScale, inputs */
/* ------------------------------------------------------------------ */

test('clicking a table row zooms charts, date inputs and the table to the event window', () => {
    const { ctx, viewer } = makeViewer();

    // Small multi-hour record window (Date timestamps) plus a pinned zone.
    const baseMs = Date.parse('2025-06-15T12:00:00Z');
    viewer.data = [0, 1, 2, 3, 4, 5, 6].map((hours) => ({
        time_zone: 'America/Los_Angeles',
        timestamp: new Date(baseMs + hours * 60 * 60 * 1000),
        indoor_temp: 21,
        outdoor_temp: 12,
        heating_target: 20,
        cooling_target: 24,
        away_heating_temp: 15,
        away_cooling_temp: 28,
    }));

    // One event at a known timestamp inside the window, plus an event far
    // outside it so the post-zoom table restriction is observable.
    const eventMs = Date.parse('2025-06-15T14:00:00Z');
    const farMs = Date.parse('2025-06-15T23:00:00Z');
    const events = [
        makeEvent({
            timestamp: '2025-06-15T14:00:00Z', timestampMs: eventMs,
            source: 'manual', field: 'cooling_target',
            from: 24, to: 26, delta: 2, indoorTemp: 22, presenceAtEvent: 'home'
        }),
        makeEvent({
            timestamp: '2025-06-15T23:00:00Z', timestampMs: farMs,
            source: 'scheduled', field: 'cooling_target',
            from: 26, to: 25, delta: -1, indoorTemp: 23, presenceAtEvent: 'home'
        }),
    ];
    viewer.chartExtras = {
        setpointEvents: events,
        presenceSpans: [],
        presenceEvents: [],
        currentTraits: TABLE_TRAIT_SETTINGS
    };
    viewer.filteredChartExtras = {
        setpointEvents: events,
        presenceSpans: [],
        presenceEvents: [],
        currentTraits: TABLE_TRAIT_SETTINGS
    };
    viewer.derivedExtrasFiltered = true;
    viewer.activeDateRange = null;

    // Chart stubs recording zoomScale calls; one without zoomScale must be
    // skipped without throwing.
    const zoomingChart = {
        zoomCalls: [],
        updateCalls: 0,
        zoomScale(scale, range, zoomMode) {
            this.zoomCalls.push({ scale, range, zoomMode });
        },
        update() { this.updateCalls += 1; },
    };
    const plainChart = { updateCalls: 0, update() { this.updateCalls += 1; } };
    viewer.charts = { target: zoomingChart, other: plainChart };

    viewer.renderSetpointEventTable();
    assert.equal(viewer.renderedSetpointEventTable.length, 2,
        'both events render before the zoom');

    // Click the first rendered row via the delegated tbody listener. The
    // harness stub's closest() returns null, so the handler reads
    // target.dataset.timestampMs.
    const tbody = ctx.document.getElementById('setpointEventTableBody');
    const row = tbody.children[0];
    assert.ok(row, 'the table rendered at least one row');
    assert.equal(row.dataset.timestampMs, String(eventMs),
        'the row is tagged with its event timestamp');
    tbody.dispatchEvent({ type: 'click', target: row });

    // The zoom window brackets the event timestamp.
    const window = viewer.lastSetpointEventZoomWindow;
    assert.ok(window, 'lastSetpointEventZoomWindow is set');
    assert.ok(window.startMs <= eventMs && eventMs <= window.endMs,
        `window [${window.startMs}, ${window.endMs}] must contain the event ms ${eventMs}`);

    // activeDateRange matches the zoom window.
    assert.ok(viewer.activeDateRange, 'activeDateRange is set');
    assert.equal(viewer.activeDateRange.startMs, window.startMs);
    assert.equal(viewer.activeDateRange.endMs, window.endMs);

    // Every chart with zoomScale received the same bounds; charts without
    // zoomScale were skipped without throwing.
    assert.equal(zoomingChart.zoomCalls.length, 1, 'the zoomable chart zoomed once');
    const call = zoomingChart.zoomCalls[0];
    assert.equal(call.scale, 'x');
    assert.equal(call.zoomMode, 'none');
    assert.equal(call.range.min, window.startMs);
    assert.equal(call.range.max, window.endMs);
    assert.equal(plainChart.updateCalls > 0, true,
        'the non-zoomable chart was redrawn without throwing');

    // The date inputs were updated via formatDateForInput.
    const startInput = ctx.document.getElementById('startDate');
    const endInput = ctx.document.getElementById('endDate');
    assert.equal(startInput.value, viewer.formatDateForInput(new Date(window.startMs)));
    assert.equal(endInput.value, viewer.formatDateForInput(new Date(window.endMs)));
    assert.ok(startInput.value.length > 0 && endInput.value.length > 0,
        'date inputs carry non-empty values');

    // The table now contains only events inside the zoomed window.
    const afterRows = viewer.renderedSetpointEventTable;
    assert.ok(afterRows.length >= 1, 'at least the clicked event remains');
    afterRows.forEach((r) => {
        assert.ok(r.timestampMs >= window.startMs && r.timestampMs <= window.endMs,
            `row at ${r.timestampMs} must be inside the zoom window`);
    });
    assert.ok(!afterRows.some((r) => r.timestampMs === farMs),
        'the out-of-window event is gone after the zoom');
});

/* ------------------------------------------------------------------ */
/* 10) Nested currentActorInfo payloads + newest-wins actor selection  */
/* ------------------------------------------------------------------ */

/**
 * Trait snapshot whose entries carry nested currentActorInfo payloads (and
 * one older flat actorMethod). The 'auto' entry holds the newest action
 * time, so it must win the selection.
 */
const NESTED_ACTOR_TRAIT_SETTINGS = {
    targetTemperatureSettings: {
        heat: [{
            time_zone: 'America/Los_Angeles',
            days_of_week: [1, 2, 3, 4, 5],
            setpoint_celsius: 20,
            currentActorInfo: {
                method: 'HVAC_ACTOR_METHOD_IOS',
                timeOfAction: '2025-06-15T18:30:00Z'
            }
        }],
        cool: [{
            time_zone: 'America/Los_Angeles',
            days_of_week: [6, 7],
            setpoint_celsius: 25,
            actorMethod: 'HVAC_ACTOR_METHOD_LOCAL',
            timeOfAction: '2025-06-15T17:00:00Z'
        }],
        auto: [{
            time_zone: 'America/Los_Angeles',
            days_of_week: [1, 2, 3, 4, 5, 6, 7],
            setpoint_celsius: 22,
            currentActorInfo: {
                method: 'HVAC_ACTOR_METHOD_IOS',
                timeOfAction: '2025-06-15T19:45:00Z'
            }
        }]
    }
};

test('getSetpointEventActorInfo() picks the latest nested currentActorInfo candidate over older flat actorMethod', () => {
    const events = [makeEvent({
        timestamp: '2025-06-15T18:00:00Z',
        timestampMs: Date.parse('2025-06-15T18:00:00Z'),
        source: 'scheduled', field: 'cooling_target',
        from: 24, to: 25, delta: 1, indoorTemp: 22.5, presenceAtEvent: 'home'
    })];
    const { ctx, viewer } = makeTableViewer(events, NESTED_ACTOR_TRAIT_SETTINGS);

    const info = viewer.getSetpointEventActorInfo();
    assert.ok(info && typeof info === 'object', 'actor info resolves from nested payloads');
    assert.equal(info.actorMethod, 'HVAC_ACTOR_METHOD_IOS',
        'the newest candidate (auto @ 19:45) wins over the older flat actorMethod');
    assert.equal(info.timeOfAction, '2025-06-15T19:45:00Z',
        'timeOfAction is the raw value of the winning candidate');

    // The snapshot was only read, never mutated.
    assert.deepEqual(
        viewer.filteredChartExtras.currentTraits,
        NESTED_ACTOR_TRAIT_SETTINGS,
        'currentTraits is not mutated by the lookup'
    );

    viewer.renderSetpointEventTable();

    const rows = viewer.renderedSetpointEventTable;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actorMethod, 'HVAC_ACTOR_METHOD_IOS',
        'rendered rows report the newest method');
    assert.equal(rows[0].actorTimeOfAction, '2025-06-15T19:45:00Z',
        'rendered rows report the newest timeOfAction');

    // The DOM actor cell shows method + time, no em dash, no 'undefined'.
    const tbody = ctx.document.getElementById('setpointEventTableBody');
    const rowTexts = tbodyCellTexts(tbody);
    assert.equal(rowTexts.length, 1);
    const cells = rowTexts[0];
    assert.ok(cells[7].includes('HVAC_ACTOR_METHOD_IOS'),
        `actor cell carries the method (got '${cells[7]}')`);
    assert.ok(cells[7].includes('2025-06-15T19:45:00Z'),
        `actor cell carries the timeOfAction (got '${cells[7]}')`);
    assert.ok(!cells[7].includes('—'), 'actor cell is not the em dash placeholder');
    cells.forEach((text) => {
        assert.ok(!String(text).includes('undefined'),
            `no cell may contain 'undefined' (got '${text}')`);
    });
});

test('getSetpointEventActorInfo() reads a nested-only currentActorInfo shape with no flat actorMethod anywhere', () => {
    const events = [makeEvent({
        timestamp: '2025-06-15T18:00:00Z',
        timestampMs: Date.parse('2025-06-15T18:00:00Z'),
        source: 'manual', field: 'heating_target',
        from: 20, to: 18, delta: -2, indoorTemp: 19.5, presenceAtEvent: 'away'
    })];
    // No flat actorMethod / method / timeOfAction on any entry — only the
    // nested currentActorInfo payload carries the actor data.
    const nestedOnlyTraits = {
        targetTemperatureSettings: {
            heat: [{
                setpoint_celsius: 20,
                currentActorInfo: {
                    method: 'HVAC_ACTOR_METHOD_LOCAL',
                    timeOfAction: '2025-06-15T16:20:00Z'
                }
            }]
        }
    };
    const { ctx, viewer } = makeTableViewer(events, nestedOnlyTraits);

    const info = viewer.getSetpointEventActorInfo();
    assert.ok(info, 'nested-only payload resolves without any flat actor fields');
    assert.equal(info.actorMethod, 'HVAC_ACTOR_METHOD_LOCAL');
    assert.equal(info.timeOfAction, '2025-06-15T16:20:00Z');

    viewer.renderSetpointEventTable();
    const rows = viewer.renderedSetpointEventTable;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actorMethod, 'HVAC_ACTOR_METHOD_LOCAL');
    assert.equal(rows[0].actorTimeOfAction, '2025-06-15T16:20:00Z');

    const tbody = ctx.document.getElementById('setpointEventTableBody');
    const cells = tbodyCellTexts(tbody)[0];
    assert.ok(cells[7].includes('HVAC_ACTOR_METHOD_LOCAL'),
        `actor cell carries the nested method (got '${cells[7]}')`);
    assert.ok(cells[7].includes('2025-06-15T16:20:00Z'),
        `actor cell carries the nested timeOfAction (got '${cells[7]}')`);
    assert.ok(!cells[7].includes('—'), 'actor cell is not the em dash placeholder');
    cells.forEach((text) => {
        assert.ok(!String(text).includes('undefined'),
            `no cell may contain 'undefined' (got '${text}')`);
    });
});

/* ------------------------------------------------------------------ */
/* 11) Event-filter handlers preserve the live Target chart instance  */
/* ------------------------------------------------------------------ */

/**
 * Viewer with a hand-written setpoint-event bundle and a live stub chart
 * installed as viewer.charts.target. The stub records destroy()/update()
 * calls and carries a sentinel id so identity assertions are unambiguous.
 */
function makeLiveChartViewer() {
    const { ctx, viewer } = makeViewer();

    const events = [
        // Survives the default rules (|delta| >= 0.5, not gradual).
        makeEvent({ source: 'scheduled', from: 20, to: 21, delta: 1, timestamp: '2025-01-01T06:00:00Z' }),
        makeEvent({ source: 'manual', from: 21, to: 19, delta: -2, timestamp: '2025-01-01T07:00:00Z' }),
        // Gradual event above the delta threshold: only hideGradualAdjustments
        // can drop it.
        makeEvent({ source: 'gradual', from: 22, to: 24, delta: 2, timestamp: '2025-01-01T08:00:00Z' }),
        // Small delta above the 0.5 default but below 1: only a raised
        // minSetpointDelta can drop it.
        makeEvent({ source: 'away', from: 19, to: 19.6, delta: 0.6, timestamp: '2025-01-01T09:00:00Z' }),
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

    const liveChart = {
        id: 'sentinel-target-chart',
        destroyCalls: 0,
        updateCalls: 0,
        destroy() { this.destroyCalls += 1; },
        update() { this.updateCalls += 1; },
    };
    viewer.charts = { target: liveChart };

    return { ctx, viewer, liveChart, events };
}

/** Fire every change listener of an element with the given target props. */
function fireChange(ctx, id, targetProps) {
    const el = ctx.document.getElementById(id);
    const handlers = el._handlers.get('change') || [];
    assert.ok(handlers.length > 0, `${id} should have a change listener`);
    for (const fn of handlers) {
        fn.call(el, {
            target: Object.assign({ value: el.value, checked: el.checked }, targetProps),
        });
    }
    return el;
}

test('hideGradualAdjustments handler preserves the live Target chart instance', () => {
    const { ctx, viewer, liveChart } = makeLiveChartViewer();

    // Baseline: all four events are visible with default settings.
    assert.equal(viewer.getVisibleSetpointEvents().length, 4);
    assert.equal(liveChart.updateCalls, 0, 'no redraw has happened yet');

    fireChange(ctx, 'hideGradualAdjustments', { checked: true });

    // (1) The chart reference is the SAME object; nothing was destroyed.
    assert.equal(viewer.charts.target, liveChart,
        'viewer.charts.target is still the exact same chart object');
    assert.equal(liveChart.destroyCalls, 0,
        'the handler must not destroy the existing Target chart');
    assert.equal(liveChart.updateCalls > 0, true,
        'the handler repaints the existing chart via redrawChartsWithDerivedExtras()');

    // (2) State was updated.
    assert.equal(viewer.hideGradualAdjustments, true);

    // (3) The table re-render path ran and reflects the new filter: the
    // gradual event is gone, the other three remain. No exception was thrown
    // (fireChange would have propagated any).
    const rows = viewer.renderedSetpointEventTable;
    assert.ok(Array.isArray(rows), 'renderedSetpointEventTable is an array');
    assert.equal(rows.length, 3, 'the gradual event is dropped, three remain');
    assert.ok(!rows.some((r) => r.source === 'gradual'),
        'no gradual row survives hideGradualAdjustments');
    assert.deepEqual(plain(rows.map((r) => r.source).sort()), ['away', 'manual', 'scheduled']);

    // (4) The setpointMarkers plugin, driven with the existing chart, paints
    // only the visible events after the filter change.
    const plugin = getMarkersPlugin(viewer);
    const min = Date.parse('2025-01-01T00:00:00Z');
    const max = Date.parse('2025-01-02T00:00:00Z');
    const chart = makePluginChart({ min, max });
    plugin.afterDatasetsDraw(chart);
    const markers = chart.$setpointMarkers;
    assert.equal(markers.length, 3, 'one hitbox per visible event');
    assert.ok(!markers.some((m) => m.event.source === 'gradual'),
        'no marker is painted for the hidden gradual event');
    assert.deepEqual(
        plain(markers.map((m) => m.event.source).sort()),
        ['away', 'manual', 'scheduled'],
        'markers match getVisibleSetpointEvents() exactly'
    );
});

test('minSetpointDelta handler preserves the live Target chart instance', () => {
    const { ctx, viewer, liveChart } = makeLiveChartViewer();

    fireChange(ctx, 'minSetpointDelta', { value: '1' });

    // (1) Same chart object, no destroy.
    assert.equal(viewer.charts.target, liveChart,
        'viewer.charts.target is still the exact same chart object');
    assert.equal(liveChart.destroyCalls, 0,
        'the handler must not destroy the existing Target chart');
    assert.equal(liveChart.updateCalls > 0, true,
        'the handler repaints the existing chart via redrawChartsWithDerivedExtras()');

    // (2) State was updated (parsed to a number).
    assert.equal(viewer.minSetpointDelta, 1);

    // (3) The table re-render path ran: the 0.4-delta away event is dropped,
    // the |delta| >= 1 events remain. No exception was thrown.
    const rows = viewer.renderedSetpointEventTable;
    assert.ok(Array.isArray(rows), 'renderedSetpointEventTable is an array');
    assert.equal(rows.length, 3, 'the sub-threshold event is dropped, three remain');
    assert.ok(!rows.some((r) => r.source === 'away'),
        'the 0.6-delta event is gone under minSetpointDelta = 1');
    assert.deepEqual(plain(rows.map((r) => r.source).sort()), ['gradual', 'manual', 'scheduled']);

    // (4) The plugin paints only the visible events after the filter change.
    const plugin = getMarkersPlugin(viewer);
    const min = Date.parse('2025-01-01T00:00:00Z');
    const max = Date.parse('2025-01-02T00:00:00Z');
    const chart = makePluginChart({ min, max });
    plugin.afterDatasetsDraw(chart);
    const markers = chart.$setpointMarkers;
    assert.equal(markers.length, 3, 'one hitbox per visible event');
    assert.ok(!markers.some((m) => m.event.source === 'away'),
        'no marker is painted for the sub-threshold event');
    assert.deepEqual(
        plain(markers.map((m) => m.event.source).sort()),
        ['gradual', 'manual', 'scheduled'],
        'markers match getVisibleSetpointEvents() exactly'
    );
});

test('scheduled-overlay handlers still rebuild the Target chart (contrast)', () => {
    const { ctx, viewer, liveChart } = makeLiveChartViewer();

    // These handlers must keep calling updateTargetChart(): with a live chart
    // installed, updateTargetChart() destroys it and installs a replacement.
    const rebuilds = [];
    const originalUpdate = viewer.updateTargetChart.bind(viewer);
    viewer.updateTargetChart = function () {
        rebuilds.push(this.charts.target);
        return originalUpdate();
    };

    fireChange(ctx, 'showSchedCoolingTarget', { checked: true });
    fireChange(ctx, 'showSchedHeatingTarget', { checked: true });

    assert.equal(rebuilds.length, 2,
        'each sched-overlay handler still rebuilds the Target chart');
    assert.ok(liveChart.destroyCalls > 0,
        'the rebuild path destroys the previously installed chart');
    assert.notEqual(viewer.charts.target, liveChart,
        'the sched handlers replace the chart instance (unlike the event filters)');
});

/* ------------------------------------------------------------------ */
/* Structural regression: shared target-toggle control group           */
/* ------------------------------------------------------------------ */

test('index.html groups all four target toggles in one shared .chart-controls block', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');

    // (1) Each toggle id appears exactly once in the whole file.
    const ids = ['showCoolingTarget', 'showHeatingTarget',
        'showSchedCoolingTarget', 'showSchedHeatingTarget'];
    for (const id of ids) {
        const occurrences = html.match(new RegExp('id="' + id + '"', 'g')) || [];
        assert.equal(occurrences.length, 1,
            'id "' + id + '" should appear exactly once in index.html');
    }

    // (2) The .chart-controls block containing showCoolingTarget spans through
    // its closing </div> and includes all four toggles.
    const controlsStart = html.indexOf('showCoolingTarget');
    assert.ok(controlsStart !== -1, 'showCoolingTarget must exist in index.html');
    const blockOpen = html.lastIndexOf('<div class="chart-controls"', controlsStart);
    assert.ok(blockOpen !== -1,
        'showCoolingTarget must live inside a .chart-controls block');
    const blockClose = html.indexOf('</div>', controlsStart);
    assert.ok(blockClose !== -1, 'the .chart-controls block must be closed');
    const block = html.slice(blockOpen, blockClose);
    for (const id of ids) {
        assert.ok(block.includes(id),
            'the shared .chart-controls block must contain "' + id + '"');
    }
    // The scheduled labels keep their visible text.
    assert.ok(block.includes('Scheduled cooling target'),
        'the shared block keeps the "Scheduled cooling target" label text');
    assert.ok(block.includes('Scheduled heating target'),
        'the shared block keeps the "Scheduled heating target" label text');

    // (3) hideGradualAdjustments and minSetpointDelta remain inside the Target
    // chart container (the block preceding #targetChart).
    const targetChartIndex = html.indexOf('id="targetChart"');
    assert.ok(targetChartIndex !== -1, '#targetChart must exist in index.html');
    const containerStart = html.lastIndexOf('<div class="chart-container"', targetChartIndex);
    assert.ok(containerStart !== -1, '#targetChart must live in a .chart-container');
    const targetContainer = html.slice(containerStart, targetChartIndex);
    assert.ok(targetContainer.includes('id="hideGradualAdjustments"'),
        'hideGradualAdjustments stays in the Target chart container above #targetChart');
    assert.ok(targetContainer.includes('id="minSetpointDelta"'),
        'minSetpointDelta stays in the Target chart container above #targetChart');
    // ...and the sched toggles are no longer in that container.
    assert.ok(!targetContainer.includes('showSchedCoolingTarget'),
        'showSchedCoolingTarget moved out of the Target chart container');
    assert.ok(!targetContainer.includes('showSchedHeatingTarget'),
        'showSchedHeatingTarget moved out of the Target chart container');
});
