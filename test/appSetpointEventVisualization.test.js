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
        assert.equal(row.actorMethod, '');
        assert.equal(row.actorTimeOfAction, null);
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
        assert.equal(cells[7], '—',
            'actor cell is the em dash placeholder without a matched annotation');
        cells.forEach((text) => {
            assert.ok(!String(text).includes('undefined'),
                `no cell may contain 'undefined' (got '${text}')`);
        });
    });
});

test('renderSetpointEventTable() converts displayed temperatures and deltas to the active unit', () => {
    const events = [
        makeEvent({
            timestamp: '2025-06-15T18:00:00Z',
            timestampMs: Date.parse('2025-06-15T18:00:00Z'),
            source: 'scheduled', field: 'cooling_target',
            from: 24, to: 25, delta: 1, indoorTemp: 22.5, presenceAtEvent: 'home'
        }),
    ];
    const { ctx, viewer } = makeTableViewer(events);
    viewer.temperatureUnit = 'F';
    viewer.renderSetpointEventTable();

    const rows = viewer.renderedSetpointEventTable;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].from, 24, 'raw internal row value remains Celsius');
    assert.equal(rows[0].displayUnit, '°F');
    assert.equal(rows[0].fromDisplay, '75.2');
    assert.equal(rows[0].toDisplay, '77');
    assert.equal(rows[0].deltaDisplay, '+1.8');
    assert.equal(rows[0].indoorTempDisplay, '72.5');

    const rowTexts = tbodyCellTexts(ctx.document.getElementById('setpointEventTableBody'));
    assert.equal(rowTexts[0][2], '75.2 → 77');
    assert.equal(rowTexts[0][3], '+1.8');
    assert.equal(rowTexts[0][5], '72.5');
    assert.match(ctx.document.getElementById('setpointFromToHeader').textContent, /°F/);
    assert.match(ctx.document.getElementById('setpointDeltaHeader').textContent, /°F/);
    assert.match(ctx.document.getElementById('setpointIndoorTempHeader').textContent, /°F/);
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
    assert.equal(rows[0].actorMethod, '',
        'rendered rows do not leak the global snapshot method');
    assert.equal(rows[0].actorTimeOfAction, null,
        'rendered rows do not leak the global snapshot timeOfAction');

    // The DOM actor cell stays the em dash placeholder without an annotation.
    const tbody = ctx.document.getElementById('setpointEventTableBody');
    const rowTexts = tbodyCellTexts(tbody);
    assert.equal(rowTexts.length, 1);
    const cells = rowTexts[0];
    assert.ok(!cells[7].includes('HVAC_ACTOR_METHOD_IOS'),
        `actor cell does not carry the global method (got '${cells[7]}')`);
    assert.ok(!cells[7].includes('2025-06-15T19:45:00Z'),
        `actor cell does not carry the global timeOfAction (got '${cells[7]}')`);
    assert.equal(cells[7], '—', 'actor cell is the em dash placeholder');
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
    assert.equal(rows[0].actorMethod, '');
    assert.equal(rows[0].actorTimeOfAction, null);

    const tbody = ctx.document.getElementById('setpointEventTableBody');
    const cells = tbodyCellTexts(tbody)[0];
    assert.ok(!cells[7].includes('HVAC_ACTOR_METHOD_LOCAL'),
        `actor cell does not carry the nested method (got '${cells[7]}')`);
    assert.ok(!cells[7].includes('2025-06-15T16:20:00Z'),
        `actor cell does not carry the nested timeOfAction (got '${cells[7]}')`);
    assert.equal(cells[7], '—', 'actor cell is the em dash placeholder');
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

/* ------------------------------------------------------------------ */
/* 7) Setpoint event-table provenance, actor, context, range contract  */
/* ------------------------------------------------------------------ */

/**
 * Scenario viewer built on makeTableViewer with optional annotation and
 * traitContext extras wired into both chartExtras/filteredChartExtras plus
 * an optional activeDateRange. Returns { ctx, viewer, events }.
 */
function makeScenarioViewer(events, options = {}) {
    const currentTraits = options.currentTraits !== undefined
        ? options.currentTraits : TABLE_TRAIT_SETTINGS;
    const { ctx, viewer } = makeTableViewer(events, currentTraits);
    const extras = {
        setpointEvents: events,
        presenceSpans: [],
        presenceEvents: [],
        currentTraits: currentTraits,
    };
    if (options.annotations) extras.setpointEventAnnotations = options.annotations;
    if (options.traitContext) extras.traitContext = options.traitContext;
    viewer.chartExtras = extras;
    viewer.filteredChartExtras = extras;
    if (options.activeDateRange) viewer.activeDateRange = options.activeDateRange;
    return { ctx, viewer, events };
}

const FIVE_PROVENANCE_LABELS = {
    exact_structuremode: 'exact structuremode',
    runtime_inferred: 'runtime inferred',
    trait_snapshot_latest: 'trait snapshot (latest)',
    utility_seasonal_savings: 'utility/seasonal savings',
    app_notification: 'app notification',
};

test('renderSetpointEventTable() exposes all five provenance labels via annotations without changing legacy row keys', () => {
    const keys = Object.keys(FIVE_PROVENANCE_LABELS);
    const events = keys.map((key, index) => makeEvent({
        timestamp: `2025-06-15T18:0${index}:00Z`,
        timestampMs: Date.parse(`2025-06-15T18:0${index}:00Z`),
        source: 'manual',
        field: 'heating_target',
        from: 19 + index,
        to: 20 + index,
        delta: 1,
        indoorTemp: 21.5 + index,
        presenceAtEvent: 'home',
    }));
    const annotations = events.map((event, index) => ({
        timestampMs: event.timestampMs,
        provenanceKey: keys[index],
    }));
    const { viewer } = makeScenarioViewer(events, { annotations });

    viewer.renderSetpointEventTable();

    const rows = viewer.renderedSetpointEventTable;
    assert.equal(rows.length, keys.length, 'one row per annotated event');

    rows.forEach((row, index) => {
        const event = events[index];
        const key = keys[index];
        assert.equal(row.provenanceKey, key,
            `row ${index} provenanceKey should be '${key}'`);
        assert.equal(row.provenanceLabel, FIVE_PROVENANCE_LABELS[key],
            `row ${index} provenanceLabel should be the exact required string`);
        assert.equal(typeof row.provenanceLabel, 'string');
        assert.ok(row.provenanceLabel.length > 0);

        // Legacy row keys keep their names and values.
        assert.equal(row.timeText, viewer.formatSetpointEventTime(event.timestampMs));
        assert.equal(row.timestamp, event.timestamp);
        assert.equal(row.timestampMs, event.timestampMs);
        assert.equal(row.field, event.field);
        assert.equal(row.from, event.from);
        assert.equal(row.to, event.to);
        assert.equal(row.delta, event.delta);
        assert.equal(row.source, event.source);
        assert.equal(row.indoorTemp, event.indoorTemp);
        assert.equal(row.presenceAtEvent, event.presenceAtEvent);
        assert.equal(row.actorMethod, '');
        assert.equal(row.actorTimeOfAction, null);
        for (const legacyKey of ['timeText', 'timestamp', 'timestampMs', 'field', 'from', 'to',
            'delta', 'source', 'indoorTemp', 'presenceAtEvent', 'actorMethod', 'actorTimeOfAction']) {
            assert.ok(Object.prototype.hasOwnProperty.call(row, legacyKey),
                `legacy row key '${legacyKey}' must remain present`);
        }
    });
});

test('renderSetpointEventTable() classifies per-event provenance and defaults deterministically without provenance data', () => {
    const events = [
        // Exact: non-scheduled source + structureMode marker.
        makeEvent({
            timestamp: '2025-06-15T18:00:00Z', timestampMs: Date.parse('2025-06-15T18:00:00Z'),
            source: 'manual', structureMode: 'heat', field: 'heating_target',
            from: 20, to: 21, delta: 1, indoorTemp: 22.5, presenceAtEvent: 'home'
        }),
        // Runtime inferred: scheduled changes are runtime-derived.
        makeEvent({
            timestamp: '2025-06-15T18:01:00Z', timestampMs: Date.parse('2025-06-15T18:01:00Z'),
            source: 'scheduled', from: 21, to: 22, delta: 1,
        }),
        // Utility/seasonal savings via per-event provenance string.
        makeEvent({
            timestamp: '2025-06-15T18:02:00Z', timestampMs: Date.parse('2025-06-15T18:02:00Z'),
            source: 'manual', provenance: 'utility/seasonal savings', from: 22, to: 21, delta: -1,
        }),
        // App notification via per-event source classification.
        makeEvent({
            timestamp: '2025-06-15T18:03:00Z', timestampMs: Date.parse('2025-06-15T18:03:00Z'),
            source: 'app_notification', from: 21, to: 23, delta: 2,
        }),
        // No provenance data at all: deterministic runtime-inferred default.
        makeEvent({
            timestamp: '2025-06-15T18:04:00Z', timestampMs: Date.parse('2025-06-15T18:04:00Z'),
            source: '', from: 23, to: 22, delta: -1,
        }),
    ];
    const { ctx, viewer } = makeScenarioViewer(events);

    viewer.renderSetpointEventTable();

    const rows = viewer.renderedSetpointEventTable;
    assert.equal(rows.length, events.length);
    assert.deepEqual(
        plain(rows.map((r) => r.provenanceKey)),
        ['exact_structuremode', 'runtime_inferred', 'utility_seasonal_savings',
            'app_notification', 'runtime_inferred'],
        'per-event classification maps every event to a provenance key'
    );
    assert.deepEqual(
        plain(rows.map((r) => r.provenanceLabel)),
        ['exact structuremode', 'runtime inferred', 'utility/seasonal savings',
            'app notification', 'runtime inferred'],
        'each provenance key resolves to the exact required label'
    );
    for (const row of rows) {
        assert.equal(typeof row.provenanceKey, 'string');
        assert.ok(row.provenanceKey.length > 0, 'provenanceKey is never empty or undefined');
        assert.equal(typeof row.provenanceLabel, 'string');
        assert.ok(row.provenanceLabel.length > 0, 'provenanceLabel is never undefined');
        assert.notEqual(row.provenanceKey, 'undefined');
        assert.notEqual(row.provenanceLabel, 'undefined');
    }

    // No annotations on these rows: DOM stays on the legacy 8-cell contract.
    const tbody = ctx.document.getElementById('setpointEventTableBody');
    const rowTexts = tbodyCellTexts(tbody);
    assert.equal(rowTexts.length, rows.length);
    rowTexts.forEach((cells) => {
        assert.equal(cells.length, 8,
            'event-classified rows without annotations keep exactly 8 cells');
    });
});

test('renderSetpointEventTable() attributes actor fields only to the tolerance-matched annotation row', () => {
    const baseMs = Date.parse('2025-06-15T18:00:00Z');
    const events = [
        makeEvent({ timestamp: '2025-06-15T18:00:00Z', timestampMs: baseMs, from: 20, to: 21, delta: 1 }),
        makeEvent({ timestamp: '2025-06-15T18:10:00Z', timestampMs: baseMs + 10 * 60000, from: 21, to: 22, delta: 1 }),
        makeEvent({ timestamp: '2025-06-15T18:20:00Z', timestampMs: baseMs + 20 * 60000, from: 22, to: 23, delta: 1 }),
        makeEvent({ timestamp: '2025-06-15T18:30:00Z', timestampMs: baseMs + 30 * 60000, from: 23, to: 24, delta: 1 }),
    ];
    const nullActorAnnotation = (ms) => ({
        timestampMs: ms,
        actor: null,
        actorLabel: null,
        method: null,
        matchedTraitKey: null,
    });
    const annotations = [
        // Row 0: tolerance-matched (30s < 60s default tolerance) full actor data.
        {
            timestampMs: baseMs + 30000,
            actor: 'actor-1',
            actorLabel: 'Alice',
            method: 'manual override',
            matchedTraitKey: 'targetTemperatureSettings',
        },
        // Row 1: exactly aligned annotation with all-null actor fields.
        nullActorAnnotation(baseMs + 10 * 60000),
        // Row 2: actor fields present but timestamp is outside the tolerance.
        {
            timestampMs: baseMs + 20 * 60000 + 120000,
            actor: 'actor-stale',
            actorLabel: 'Stale Actor',
            method: 'should be ignored',
            matchedTraitKey: 'scheduleHoldSettings',
        },
        // Row 3: all-null actor fields.
        nullActorAnnotation(baseMs + 30 * 60000),
    ];
    const { ctx, viewer } = makeScenarioViewer(events, { annotations });

    viewer.renderSetpointEventTable();

    const rows = viewer.renderedSetpointEventTable;
    assert.equal(rows.length, 4);

    // Global targetTemperatureSettings snapshot still exists in extras.
    assert.ok(viewer.getFilteredChartExtras().currentTraits.targetTemperatureSettings,
        'the global targetTemperatureSettings snapshot exists');

    assert.equal(rows[0].actor, 'actor-1');
    assert.equal(rows[0].actorLabel, 'Alice');
    assert.equal(rows[0].method, 'manual override');
    assert.equal(rows[0].matchedTraitKey, 'targetTemperatureSettings');
    assert.equal(rows[0].isCurrentSnapshotRow, true);
    assert.equal(rows[0].currentSnapshotLabel, 'current snapshot');

    for (const index of [1, 2, 3]) {
        const row = rows[index];
        assert.equal(row.actor, null, `row ${index} actor must stay null`);
        assert.equal(row.actorLabel, null, `row ${index} actorLabel must stay null`);
        assert.equal(row.method, null, `row ${index} method must stay null`);
        assert.equal(row.matchedTraitKey, null, `row ${index} matchedTraitKey must stay null`);
        assert.equal(row.isCurrentSnapshotRow, false, `row ${index} is not a current snapshot row`);
        assert.equal(row.currentSnapshotLabel, '', `row ${index} has no current snapshot label`);
        // Unmatched rows never inherit the global snapshot's actor fields.
        assert.equal(row.actorMethod, '', `row ${index} actorMethod must stay empty`);
        assert.equal(row.actorTimeOfAction, null, `row ${index} actorTimeOfAction must stay null`);
    }

    // DOM: only the matched row carries trailing annotation cells; the
    // unmatched rows keep exactly 8 cells and carry no global actor text.
    const tbody = ctx.document.getElementById('setpointEventTableBody');
    const rowTexts = tbodyCellTexts(tbody);
    assert.equal(rowTexts.length, 4);
    assert.ok(rowTexts[0].length > 8, 'matched annotated row appends trailing cells');
    assert.ok(rowTexts[0].some((text) => text.includes('Alice')),
        'matched row exposes its actor label in a trailing cell');
    [1, 2, 3].forEach((index) => {
        assert.equal(rowTexts[index].length, 8,
            `unmatched row ${index} keeps the 8-cell DOM contract`);
        const joined = rowTexts[index].join(' ');
        assert.ok(!joined.includes('HVAC_ACTOR_METHOD_LOCAL'),
            `unmatched row ${index} must not carry the global actor method`);
        assert.ok(!joined.includes('2025-06-15T17:58:00Z'),
            `unmatched row ${index} must not carry the global action timestamp`);
    });
});

test('renderSetpointEventTable() gates hold/schedule/Eco/RCS context on the active range and available overlays', () => {
    const baseMs = Date.parse('2025-06-15T17:00:00Z');
    const events = [
        makeEvent({ timestamp: '2025-06-15T18:00:00Z', timestampMs: Date.parse('2025-06-15T18:00:00Z'), from: 20, to: 21, delta: 1 }),
        makeEvent({ timestamp: '2025-06-15T19:00:00Z', timestampMs: Date.parse('2025-06-15T19:00:00Z'), from: 21, to: 22, delta: 1 }),
    ];
    const fullRange = {
        startMs: Date.parse('2025-06-15T17:30:00Z'),
        endMs: Date.parse('2025-06-15T19:30:00Z'),
    };
    const usableTraitContext = () => ({
        hold: {
            available: true, stale: false,
            timestampMs: baseMs + 10 * 60000,
            holdTarget: 21, actorLabel: 'Hold Actor',
        },
        weeklySchedule: {
            available: true, stale: false,
            timestampMs: baseMs + 5 * 60000,
            schedule: [{ days_of_week: [1], setpoint_celsius: 20 }],
            actorLabel: 'Schedule Actor',
        },
        eco: {
            available: true, stale: false,
            timestampMs: baseMs,
            state: 'eco-on', displayState: 'Eco', actorLabel: 'Eco Actor',
        },
        remoteSensor: {
            available: true, stale: false, inRange: true,
            timestampMs: baseMs + 2 * 60000,
            status: 'ok', temperature: 23,
        },
    });

    const row0Ms = events[0].timestampMs;
    const row1Ms = events[1].timestampMs;
    // Forces every usable context source to carry the same timestamp so a
    // row at that timestamp matches all of them within tolerance.
    const alignContextTo = (ctx, ms) => {
        ctx.hold.timestampMs = ms;
        ctx.weeklySchedule.timestampMs = ms;
        ctx.eco.timestampMs = ms;
        ctx.remoteSensor.timestampMs = ms;
        return ctx;
    };

    // (1) Full range + usable context with snapshot timestamps that precede
    // every row: unrelated rows carry no snapshot context (range membership
    // is not applicability), while the unmatched latest context is exposed
    // separately via setpointTableLatestContext with applicableRowIndex null.
    const { viewer } = makeScenarioViewer(events, {
        traitContext: usableTraitContext(), activeDateRange: fullRange,
    });
    viewer.renderSetpointEventTable();

    let rows = viewer.renderedSetpointEventTable;
    assert.equal(rows.length, 2);
    rows.forEach((row) => {
        assert.equal(row.holdContext, '',
            'a row that does not match the hold snapshot timestamp carries no holdContext');
        assert.equal(row.scheduleContext, '',
            'a row that does not match the schedule snapshot timestamp carries no scheduleContext');
        assert.equal(row.ecoContext, '',
            'a row that does not match the eco snapshot timestamp carries no ecoContext');
        assert.equal(row.rcsContext, '',
            'a row that does not match the remote-sensor snapshot timestamp carries no rcsContext');
    });

    const latest = viewer.setpointTableLatestContext;
    assert.ok(Array.isArray(latest), 'setpointTableLatestContext should be an array');
    assert.equal(latest.map((entry) => entry.key).join(','), 'hold,schedule,eco,rcs');
    assert.equal(latest.map((entry) => entry.timestampMs).join(','), [
        baseMs + 10 * 60000,
        baseMs + 5 * 60000,
        baseMs,
        baseMs + 2 * 60000,
    ].join(','));
    latest.forEach((entry) => {
        assert.equal(entry.applicableRowIndex, null,
            `unmatched latest context entry '${entry.key}' should have applicableRowIndex null`);
        assert.ok(typeof entry.label === 'string' && entry.label.includes('latest snapshot'),
            `latest context entry '${entry.key}' should keep the latest-snapshot wording`);
    });
    assert.equal(latest[0].label, 'Hold (latest snapshot)');
    assert.equal(latest[1].label, 'Scheduled targets (latest snapshot layer)');
    assert.equal(latest[2].label, 'Eco (latest snapshot)');
    assert.ok(latest[3].label.startsWith('Remote sensor (latest snapshot) — ok — 23'),
        `latest RCS entry should keep its status/temperature wording, got '${latest[3].label}'`);

    // (1b) A row whose timestamp EQUALS each context entry's timestamp is the
    // only row that receives the context, with the '(latest snapshot)' wording.
    const matched = makeScenarioViewer(events, {
        traitContext: alignContextTo(usableTraitContext(), row0Ms),
        activeDateRange: fullRange,
    });
    matched.viewer.renderSetpointEventTable();
    rows = matched.viewer.renderedSetpointEventTable;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].holdContext, 'Hold (latest snapshot)');
    assert.equal(rows[0].scheduleContext, 'Scheduled targets (latest snapshot layer)');
    assert.equal(rows[0].ecoContext, 'Eco (latest snapshot)');
    assert.ok(rows[0].rcsContext.startsWith('Remote sensor (latest snapshot)'),
        `rcsContext should use the latest-snapshot wording, got '${rows[0].rcsContext}'`);
    assert.ok(rows[0].rcsContext.includes('ok'));
    assert.ok(rows[0].rcsContext.includes('23'));
    for (const field of ['holdContext', 'scheduleContext', 'ecoContext', 'rcsContext']) {
        assert.ok(rows[0][field].includes('latest snapshot'),
            `${field} should carry '(latest snapshot)' wording`);
        assert.equal(rows[1][field], '',
            `the unmatched row must stay empty for ${field}`);
    }
    matched.viewer.setpointTableLatestContext.forEach((entry) => {
        assert.equal(entry.applicableRowIndex, 0,
            `matched latest context entry '${entry.key}' should point at row 0`);
    });

    // (1c) A row timestamp within tolerance of each context entry's timestamp
    // also receives the context (default tolerance is 60s); the other row
    // stays empty.
    const tolMatched = makeScenarioViewer(events, {
        traitContext: alignContextTo(usableTraitContext(), row1Ms - 30000),
        activeDateRange: fullRange,
    });
    tolMatched.viewer.renderSetpointEventTable();
    rows = tolMatched.viewer.renderedSetpointEventTable;
    assert.equal(rows.length, 2);
    assert.equal(rows[1].holdContext, 'Hold (latest snapshot)');
    assert.equal(rows[1].scheduleContext, 'Scheduled targets (latest snapshot layer)');
    assert.equal(rows[1].ecoContext, 'Eco (latest snapshot)');
    assert.ok(rows[1].rcsContext.includes('latest snapshot'));
    for (const field of ['holdContext', 'scheduleContext', 'ecoContext', 'rcsContext']) {
        assert.equal(rows[0][field], '',
            `the out-of-tolerance row must stay empty for ${field}`);
    }
    tolMatched.viewer.setpointTableLatestContext.forEach((entry) => {
        assert.equal(entry.applicableRowIndex, 1,
            `tolerance-matched latest context entry '${entry.key}' should point at row 1`);
    });

    // (2) Move the active range so row 0 (18:00) falls outside and row 1
    // (19:00) stays inside: the out-of-range row is dropped by the shared
    // domain predicate, and the remaining row only carries context whose
    // snapshot timestamp it matches (none here).
    const narrow = makeScenarioViewer(events, {
        traitContext: usableTraitContext(),
        activeDateRange: {
            startMs: Date.parse('2025-06-15T18:30:00Z'),
            endMs: Date.parse('2025-06-15T20:00:00Z'),
        },
    });
    narrow.viewer.renderSetpointEventTable();
    rows = narrow.viewer.renderedSetpointEventTable;
    assert.equal(rows.length, 1, 'out-of-range row is dropped from the table');
    assert.equal(rows[0].timestampMs, Date.parse('2025-06-15T19:00:00Z'));
    assert.equal(rows[0].holdContext, '');
    assert.equal(rows[0].scheduleContext, '');
    assert.equal(rows[0].ecoContext, '');
    assert.equal(rows[0].rcsContext, '');
    narrow.viewer.setpointTableLatestContext.forEach((entry) => {
        assert.equal(entry.applicableRowIndex, null);
    });

    // (3) Drop the context entries: every context field becomes ''.
    const noContext = makeScenarioViewer(events, {
        traitContext: {}, activeDateRange: fullRange,
    });
    noContext.viewer.renderSetpointEventTable();
    rows = noContext.viewer.renderedSetpointEventTable;
    assert.equal(rows.length, 2);
    rows.forEach((row) => {
        assert.equal(row.holdContext, '');
        assert.equal(row.scheduleContext, '');
        assert.equal(row.ecoContext, '');
        assert.equal(row.rcsContext, '');
    });
    assert.equal(noContext.viewer.setpointTableLatestContext.length, 0);

    // (4) RCS only for an available, non-stale remote-sensor entry that has
    // a status or temperature to report. All context sources are aligned to
    // row 0's timestamp so the applicability rule is exercised alongside the
    // usability rule.
    const staleCtx = alignContextTo(usableTraitContext(), row0Ms);
    staleCtx.remoteSensor.stale = true;
    const stale = makeScenarioViewer(events, { traitContext: staleCtx, activeDateRange: fullRange });
    stale.viewer.renderSetpointEventTable();
    rows = stale.viewer.renderedSetpointEventTable;
    assert.equal(rows.length, 2);
    rows.forEach((row) => {
        assert.equal(row.rcsContext, '', 'stale remote sensor yields no rcsContext');
    });
    assert.equal(rows[0].holdContext, 'Hold (latest snapshot)',
        'hold context is unaffected by a stale remote sensor and still applies to the matched row');
    assert.equal(rows[1].holdContext, '', 'the unmatched row still carries no hold context');

    const unavailableCtx = alignContextTo(usableTraitContext(), row0Ms);
    unavailableCtx.remoteSensor.available = false;
    const unavailable = makeScenarioViewer(events, {
        traitContext: unavailableCtx, activeDateRange: fullRange,
    });
    unavailable.viewer.renderSetpointEventTable();
    rows = unavailable.viewer.renderedSetpointEventTable;
    rows.forEach((row) => {
        assert.equal(row.rcsContext, '', 'unavailable remote sensor yields no rcsContext');
    });
    assert.equal(rows[0].holdContext, 'Hold (latest snapshot)');

    const emptyRemoteCtx = alignContextTo(usableTraitContext(), row0Ms);
    emptyRemoteCtx.remoteSensor = { available: true, stale: false, timestampMs: row0Ms };
    const emptyRemote = makeScenarioViewer(events, {
        traitContext: emptyRemoteCtx, activeDateRange: fullRange,
    });
    emptyRemote.viewer.renderSetpointEventTable();
    rows = emptyRemote.viewer.renderedSetpointEventTable;
    rows.forEach((row) => {
        assert.equal(row.rcsContext, '',
            'a remote entry with neither status nor temperature yields no rcsContext');
    });
});

test('range/domain predicate and table renderer filter exact and inferred events identically', () => {
    const startMs = Date.parse('2025-06-15T17:30:00Z');
    const endMs = Date.parse('2025-06-15T19:30:00Z');
    const events = [
        makeEvent({
            timestamp: '2025-06-15T16:00:00Z', timestampMs: Date.parse('2025-06-15T16:00:00Z'),
            source: 'manual', structureMode: 'heat', from: 18, to: 19, delta: 1,
        }),
        makeEvent({
            timestamp: '2025-06-15T18:00:00Z', timestampMs: Date.parse('2025-06-15T18:00:00Z'),
            source: 'manual', structureMode: 'heat', from: 20, to: 21, delta: 1,
        }),
        makeEvent({
            timestamp: '2025-06-15T18:30:00Z', timestampMs: Date.parse('2025-06-15T18:30:00Z'),
            source: 'scheduled', from: 21, to: 22, delta: 1,
        }),
        makeEvent({
            timestamp: '2025-06-15T20:00:00Z', timestampMs: Date.parse('2025-06-15T20:00:00Z'),
            source: 'scheduled', from: 22, to: 23, delta: 1,
        }),
    ];
    const { viewer } = makeScenarioViewer(events, {
        activeDateRange: { startMs: startMs, endMs: endMs },
    });

    // Predicate drops every out-of-range event regardless of provenance and
    // keeps every in-range event.
    const kept = viewer._filterSetpointRowsForDomain(events, startMs, endMs);
    assert.deepEqual(
        plain(kept.map((e) => e.timestampMs)),
        [Date.parse('2025-06-15T18:00:00Z'), Date.parse('2025-06-15T18:30:00Z')],
        '_filterSetpointRowsForDomain keeps exactly the in-range exact and inferred events'
    );

    // renderSetpointEventTable applies the same predicate through the same
    // active range, before building rows.
    viewer.renderSetpointEventTable(events);
    const rows = viewer.renderedSetpointEventTable;
    assert.equal(rows.length, 2, 'only in-range events render');
    assert.deepEqual(
        plain(rows.map((r) => r.timestampMs)),
        [Date.parse('2025-06-15T18:00:00Z'), Date.parse('2025-06-15T18:30:00Z')]
    );
    assert.deepEqual(
        plain(rows.map((r) => r.provenanceKey)),
        ['exact_structuremode', 'runtime_inferred'],
        'the kept exact and inferred rows report distinct provenance keys'
    );

    // getVisibleSetpointEvents rules stay intact under the same active range.
    const mixed = [
        makeEvent({ source: 'mode', from: null, to: 24, delta: null, timestamp: '2025-06-15T18:00:00Z' }),
        makeEvent({ source: 'scheduled', from: 24, to: null, delta: null, timestamp: '2025-06-15T18:01:00Z' }),
        makeEvent({ source: 'gradual', from: 22, to: 22.2, delta: 0.2, timestamp: '2025-06-15T18:02:00Z' }),
        makeEvent({ source: 'scheduled', from: 20, to: 21, delta: 1, timestamp: '2025-06-15T18:03:00Z' }),
    ];
    const visible = viewer.getVisibleSetpointEvents(mixed);
    assert.deepEqual(
        plain(visible.map((e) => e.source)),
        ['scheduled'],
        'mode/null-endpoint/min-delta rules remain intact'
    );
});

test('active range that excludes every event renders exactly one empty-state row and [] rows', () => {
    const events = [
        makeEvent({
            timestamp: '2025-06-15T18:00:00Z', timestampMs: Date.parse('2025-06-15T18:00:00Z'),
            source: 'manual', structureMode: 'heat', from: 20, to: 21, delta: 1,
        }),
        makeEvent({
            timestamp: '2025-06-15T18:10:00Z', timestampMs: Date.parse('2025-06-15T18:10:00Z'),
            source: 'scheduled', from: 21, to: 22, delta: 1,
        }),
    ];
    const { ctx, viewer } = makeScenarioViewer(events, {
        activeDateRange: {
            startMs: Date.parse('2025-06-16T00:00:00Z'),
            endMs: Date.parse('2025-06-16T12:00:00Z'),
        },
    });

    viewer.renderSetpointEventTable();

    assert.deepEqual(plain(viewer.renderedSetpointEventTable), [],
        'renderedSetpointEventTable is an empty array when nothing qualifies');
    const tbody = ctx.document.getElementById('setpointEventTableBody');
    const rowTexts = tbodyCellTexts(tbody);
    assert.equal(rowTexts.length, 1, 'exactly one empty-state row renders');
    assert.equal(rowTexts[0].length, 1);
    assert.equal(rowTexts[0][0], 'No setpoint events match the current filters.');
});

test('base fixture without annotations or trait context keeps the exact 8-cell DOM contract', () => {
    const events = [
        makeEvent({
            timestamp: '2025-06-15T18:00:00Z', timestampMs: Date.parse('2025-06-15T18:00:00Z'),
            source: 'scheduled', field: 'cooling_target',
            from: 24, to: 25, delta: 1, indoorTemp: 22.5, presenceAtEvent: 'home'
        }),
        makeEvent({
            timestamp: '2025-06-15T19:00:00Z', timestampMs: Date.parse('2025-06-15T19:00:00Z'),
            source: 'manual', field: 'heating_target',
            from: 20, to: 18, delta: -2, indoorTemp: 19.5, presenceAtEvent: 'away'
        }),
    ];
    // No annotations, no traitContext.
    const { ctx, viewer } = makeScenarioViewer(events);

    viewer.renderSetpointEventTable();

    const rows = viewer.renderedSetpointEventTable;
    assert.equal(rows.length, 2);
    const tbody = ctx.document.getElementById('setpointEventTableBody');
    const rowTexts = tbodyCellTexts(tbody);
    assert.equal(rowTexts.length, 2);

    rowTexts.forEach((cells, index) => {
        const row = rows[index];
        assert.equal(cells.length, 8,
            'unannotated rows without context render exactly 8 cells');
        assert.equal(cells[0], row.timeText);
        assert.equal(cells[1], row.field);
        assert.equal(cells[2], `${row.from} → ${row.to}`);
        assert.equal(cells[3], `${row.delta >= 0 ? '+' : ''}${row.delta}`);
        assert.equal(cells[4], row.source);
        assert.equal(cells[5], String(row.indoorTemp));
        assert.equal(cells[6], row.presenceAtEvent);
        assert.ok(!cells[7].includes('HVAC_ACTOR_METHOD_LOCAL'),
            'cell 7 must not carry the global actorMethod');
        assert.ok(!cells[7].includes('2025-06-15T17:58:00Z'),
            'cell 7 must not carry the global timeOfAction');
        assert.equal(row.holdContext, '');
        assert.equal(row.scheduleContext, '');
        assert.equal(row.ecoContext, '');
        assert.equal(row.rcsContext, '');
    });

    // Trailing cells never appear when no annotation/context data exists.
    assert.equal(rowTexts[0].length, 8);
    assert.equal(rowTexts[1].length, 8);
});

/* ------------------------------------------------------------------ */
/* 8) Real extras-bundle provenance coverage (all five labels)        */
/* ------------------------------------------------------------------ */

test('renderSetpointEventTable() exposes all five provenance labels from a real buildChartExtras() bundle', () => {
    const { ctx, viewer } = makeViewer();
    const rangeStart = Date.parse('2025-06-15T17:30:00Z');
    const rangeEnd = Date.parse('2025-06-15T19:30:00Z');
    const holdTsMs = Date.parse('2025-06-15T18:00:00Z');

    viewer.data = [
        { time_zone: 'America/Los_Angeles', timestamp: new Date('2025-06-15T12:00:00Z') },
        makeRecord({
            interval_start: '2025-06-15T18:30:00Z',
            heating_target: 21,
            cooling_target: 24,
            sched_heating_target: 22,
        }),
        makeRecord({
            interval_start: '2025-06-15T18:40:00Z',
            heating_target: 21,
            cooling_target: 24,
            sched_heating_target: 22,
            source: 'app_notification',
            field: 'heating_target',
            from: 21,
            to: 22,
        }),
        makeRecord({
            interval_start: '2025-06-15T19:00:00Z',
            heating_target: 22,
            cooling_target: 24,
            sched_heating_target: 22,
        }),
    ];

    const targetPayload = { targets: { cool: 24, heat: 20 } };
    const holdPayload = { holdTarget: 21, actorMethod: 'HVAC_ACTOR_METHOD_MOBILE_APP' };
    const schedulePayload = { schedule: [{ cool: 25, heat: 19 }] };
    const makeSnapshotBucket = (traitKey, logTime, payload) => ({
        traitKey,
        available: true,
        stale: false,
        logTime,
        payload,
        latest: {
            traitKey,
            sourcePath: traitKey + '.json',
            payload,
            logTime,
            available: true,
            stale: false,
        },
    });
    viewer.traitSnapshots = {
        targetTemperatureSettings: makeSnapshotBucket(
            'targetTemperatureSettings',
            Date.parse('2025-06-15T17:00:00Z'),
            targetPayload
        ),
        scheduleHoldSettings: makeSnapshotBucket(
            'scheduleHoldSettings',
            holdTsMs,
            holdPayload
        ),
        setPointScheduleSettings: makeSnapshotBucket(
            'setPointScheduleSettings',
            Date.parse('2025-06-15T17:10:00Z'),
            schedulePayload
        ),
    };
    viewer.presenceEvents = [{
        timestamp: '2025-06-15T18:20:00Z',
        timestampMs: Date.parse('2025-06-15T18:20:00Z'),
        changeReason: 'ECO_MODE_CHANGE_REASON_UTILITY_SAVINGS',
        structureMode: 'away',
    }];

    const extras = viewer.buildChartExtras();
    // One runtime event that is not derived from HVAC record transitions.
    extras.setpointEvents.push(makeEvent({
        timestamp: '2025-06-15T18:50:00Z',
        timestampMs: Date.parse('2025-06-15T18:50:00Z'),
        source: 'manual',
        structureMode: 'heat',
        field: 'heating_target',
        from: 20,
        to: 21,
        delta: 1,
    }));
    viewer.chartExtras = extras;

    const filtered = viewer.filterDerivedExtras(rangeStart, rangeEnd);
    // buildProvenanceEventRows() emits provenance rows with from: null and
    // delta: null; the renderer's visibility filter keeps only rows with
    // non-null endpoints. Fill a non-null placeholder `from` on fresh copies
    // of those natively delivered rows (timestamps, provenance and the
    // index-aligned annotations are unchanged) so all five labels can render.
    const renderEvents = Array.from(filtered.setpointEvents, (event) => {
        if (!event || typeof event !== 'object') return event;
        if (event.from !== null && event.from !== undefined) return event;
        return Object.assign({}, event, { from: 0, delta: null });
    });
    viewer.chartExtras = Object.assign({}, extras, { setpointEvents: renderEvents });
    viewer.filteredChartExtras = Object.assign({}, filtered, {
        setpointEvents: renderEvents,
        setpointEventAnnotations: filtered.setpointEventAnnotations,
    });
    viewer.derivedExtrasFiltered = true;
    viewer.activeDateRange = null;

    viewer.renderSetpointEventTable();

    const rows = Array.from(viewer.renderedSetpointEventTable);
    assert.ok(rows.length >= 5, 'all provenance rows plus runtime events render');

    // Every row's label matches its key under the five-label contract.
    for (const row of rows) {
        assert.equal(FIVE_PROVENANCE_LABELS[row.provenanceKey], row.provenanceLabel,
            `provenanceKey '${row.provenanceKey}' must map to its required label`);
    }
    const labels = new Set(rows.map((row) => row.provenanceLabel));
    for (const key of Object.keys(FIVE_PROVENANCE_LABELS)) {
        assert.ok(labels.has(FIVE_PROVENANCE_LABELS[key]),
            `rendered rows must cover the required label '${FIVE_PROVENANCE_LABELS[key]}'`);
    }

    // Actor fields are populated only on the row timestamp-matched to the hold snapshot.
    const actorRows = rows.filter((row) =>
        row.actor !== null || row.actorLabel !== null || row.method !== null);
    assert.equal(actorRows.length, 1,
        'exactly one timestamp-matched row should carry actor fields');
    assert.equal(actorRows[0].timestampMs, holdTsMs);
    assert.equal(actorRows[0].provenanceKey, 'trait_snapshot_latest');
    assert.ok(actorRows[0].actor, 'the matched row carries the resolved actor');
    assert.ok(actorRows[0].method, 'the matched row carries the resolved method');

    // Unrelated rows carry no hold/schedule/Eco/RCS context.
    for (const row of rows) {
        if (row === actorRows[0]) {
            assert.equal(row.holdContext, 'Hold (latest snapshot)',
                'the timestamp-matched row receives the hold context');
            assert.equal(row.scheduleContext, '');
            assert.equal(row.ecoContext, '');
            assert.equal(row.rcsContext, '');
        } else {
            assert.equal(row.holdContext, '', 'unrelated row carries no holdContext');
            assert.equal(row.scheduleContext, '', 'unrelated row carries no scheduleContext');
            assert.equal(row.ecoContext, '', 'unrelated row carries no ecoContext');
            assert.equal(row.rcsContext, '', 'unrelated row carries no rcsContext');
        }
    }

    const tbody = ctx.document.getElementById('setpointEventTableBody');
    const rowTexts = tbodyCellTexts(tbody);
    assert.equal(rowTexts.length, rows.length,
        'the DOM renders one row per rendered table row');
});

/* ------------------------------------------------------------------ */
/* 9) Non-runtime provenance rows bypass only the null from/to drop    */
/* ------------------------------------------------------------------ */

test('renderSetpointEventTable() renders non-runtime provenance rows with null from/to while dropping legacy runtime rows', () => {
    const { ctx, viewer } = makeViewer();
    const holdTsMs = Date.parse('2025-06-15T18:00:00Z');
    const legacyMs = Date.parse('2025-06-15T18:55:00Z');

    viewer.data = [
        { time_zone: 'America/Los_Angeles', timestamp: new Date('2025-06-15T12:00:00Z') },
        makeRecord({
            interval_start: '2025-06-15T18:30:00Z',
            heating_target: 21,
            cooling_target: 24,
            sched_heating_target: 22,
        }),
        makeRecord({
            interval_start: '2025-06-15T18:40:00Z',
            heating_target: 21,
            cooling_target: 24,
            sched_heating_target: 22,
            source: 'app_notification',
            field: 'heating_target',
            from: 21,
            to: 22,
        }),
        makeRecord({
            interval_start: '2025-06-15T19:00:00Z',
            heating_target: 22,
            cooling_target: 24,
            sched_heating_target: 22,
        }),
    ];

    const targetPayload = { targets: { cool: 24, heat: 20 } };
    const holdPayload = { holdTarget: 21, actorMethod: 'HVAC_ACTOR_METHOD_MOBILE_APP' };
    const schedulePayload = { schedule: [{ cool: 25, heat: 19 }] };
    const makeSnapshotBucket = (traitKey, logTime, payload) => ({
        traitKey,
        available: true,
        stale: false,
        logTime,
        payload,
        latest: {
            traitKey,
            sourcePath: traitKey + '.json',
            payload,
            logTime,
            available: true,
            stale: false,
        },
    });
    viewer.traitSnapshots = {
        targetTemperatureSettings: makeSnapshotBucket(
            'targetTemperatureSettings',
            Date.parse('2025-06-15T17:00:00Z'),
            targetPayload
        ),
        scheduleHoldSettings: makeSnapshotBucket(
            'scheduleHoldSettings',
            holdTsMs,
            holdPayload
        ),
        setPointScheduleSettings: makeSnapshotBucket(
            'setPointScheduleSettings',
            Date.parse('2025-06-15T17:10:00Z'),
            schedulePayload
        ),
    };
    viewer.presenceEvents = [{
        timestamp: '2025-06-15T18:20:00Z',
        timestampMs: Date.parse('2025-06-15T18:20:00Z'),
        changeReason: 'ECO_MODE_CHANGE_REASON_UTILITY_SAVINGS',
        structureMode: 'away',
    }];

    const extras = viewer.buildChartExtras();
    // Legacy runtime event: null endpoints must still be dropped.
    extras.setpointEvents.push(makeEvent({
        timestamp: '2025-06-15T18:55:00Z',
        timestampMs: legacyMs,
        source: 'manual',
        field: 'heating_target',
        from: null,
        to: null,
        delta: null,
    }));
    viewer.chartExtras = extras;
    const rangeStart = Date.parse('2025-06-15T17:30:00Z');
    const rangeEnd = Date.parse('2025-06-15T19:30:00Z');
    viewer.activeDateRange = null;

    const filtered = viewer.filterDerivedExtras(rangeStart, rangeEnd);
    viewer.filteredChartExtras = filtered;
    viewer.derivedExtrasFiltered = true;

    const visibleExtras = viewer.getFilteredChartExtras();
    viewer.renderSetpointEventTable(visibleExtras.setpointEvents);

    const rows = Array.from(viewer.renderedSetpointEventTable);
    const labels = new Set(rows.map((row) => row.provenanceLabel));
    assert.ok(labels.has('trait snapshot (latest)'),
        'trait snapshot (latest) row renders through the null from/to filter');
    assert.ok(labels.has('utility/seasonal savings'),
        'utility/seasonal savings row renders through the null from/to filter');
    assert.ok(labels.has('app notification'),
        'app notification row renders through the null from/to filter');
    assert.ok(rows.some((row) => row.provenanceKey === 'exact_structuremode' ||
        row.provenanceKey === 'runtime_inferred'),
        'runtime rows still render alongside provenance rows');

    assert.ok(!rows.some((row) => row.timestampMs === legacyMs),
        'legacy runtime event with null from/to is still dropped');

    const actorRows = rows.filter((row) =>
        row.actor !== null || row.actorLabel !== null || row.method !== null);
    assert.equal(actorRows.length, 1,
        'actor fields are non-null only for the timestamp-matched row');
    assert.equal(actorRows[0].timestampMs, holdTsMs);
    assert.equal(actorRows[0].provenanceKey, 'trait_snapshot_latest');

    const tbody = ctx.document.getElementById('setpointEventTableBody');
    const rowTexts = tbodyCellTexts(tbody);
    assert.equal(rowTexts.length, rows.length,
        'the DOM renders one row per rendered table row');
    rowTexts.forEach((cells) => {
        assert.ok(cells.length >= 8, 'each row keeps at least the 8-cell DOM contract');
        cells.forEach((text) => {
            assert.ok(!String(text).includes('undefined'),
                `no cell may contain 'undefined' (got '${text}')`);
        });
    });
});
