'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const REPO_ROOT = path.resolve(__dirname, '..');

const NEW_FIELDS = [
    'autoAwayTime',
    'manualAwayTime',
    'presenceState',
    'schedHeatingTarget',
    'schedCoolingTarget',
    'awayHeatingTemp',
    'awayCoolingTemp'
];
const EXISTING_FIELDS = [
    'x', 'indoorTemp', 'outdoorTemp', 'coolingTarget', 'heatingTarget',
    'indoorHumidity', 'outdoorHumidity', 'coolingTime', 'heatingTime'
];

function loadWorker({ withPresenceUtils = true } = {}) {
    const posted = [];
    const sandbox = {
        console,
        Date,
        Math,
        JSON,
        Number,
        Array,
        Object,
        String,
        RegExp,
        Error,
        Intl,
        isFinite,
        isNaN,
        parseFloat,
        parseInt,
        self: {
            postMessage: (msg) => posted.push(msg),
            onmessage: null
        }
    };
    sandbox.importScripts = withPresenceUtils
        ? (file) => {
            const code = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
            vm.runInContext(code, context);
        }
        : () => {};
    const context = vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(REPO_ROOT, 'dataWorker.js'), 'utf8'), context);
    return { sandbox, context, posted };
}

function runPrepareChartData({ withPresenceUtils = true, message } = {}) {
    const { sandbox, posted } = loadWorker({ withPresenceUtils });
    sandbox.self.onmessage({ data: message });
    const ready = posted.find(m => m.type === 'chartDataReady');
    assert.ok(ready, 'expected a chartDataReady message');
    return { ready, posted };
}

// Values crossing the vm boundary have different realm prototypes; compare
// via JSON round-trip so deepStrictEqual checks contents, not prototypes.
function plain(value) {
    return JSON.parse(JSON.stringify(value));
}

function baseRecord(overrides = {}) {
    return Object.assign({
        interval_start: '2025-04-01T00:00:00Z',
        interval_end: '2025-04-01T00:15:00Z',
        heating_time: 300,
        cooling_time: 600,
        auto_away_time: 0,
        manual_away_time: 0,
        cooling_target: 25,
        heating_target: 20,
        sched_cooling_target: 26,
        sched_heating_target: 18,
        indoor_temp: 22,
        indoor_humidity: 50,
        outdoor_temp: 15,
        outdoor_humidity: 60,
        away_cooling_temp: 30,
        away_heating_temp: 14,
        time_zone: 'America/New_York'
    }, overrides);
}

test('prepareChartData points carry all seven new fields plus unchanged existing fields (F)', () => {
    const rawData = [
        baseRecord(),
        baseRecord({ interval_start: '2025-04-01T00:15:00Z', manual_away_time: 900, auto_away_time: 0 }),
        baseRecord({ interval_start: '2025-04-01T00:30:00Z', manual_away_time: 0, auto_away_time: 900 })
    ];
    const { ready } = runPrepareChartData({
        message: { type: 'prepareChartData', data: { rawData, temperatureUnit: 'F' } }
    });
    const points = ready.data;
    assert.strictEqual(points.length, 3);
    for (const p of points) {
        for (const f of [...NEW_FIELDS, ...EXISTING_FIELDS]) {
            assert.ok(f in p, `point missing field ${f}`);
        }
    }
    // manual > auto > home precedence
    assert.strictEqual(points[0].presenceState, 'home');
    assert.strictEqual(points[1].presenceState, 'manual-away');
    assert.strictEqual(points[2].presenceState, 'auto-away');
    // away/sched temps converted to Fahrenheit
    assert.strictEqual(points[0].awayHeatingTemp, 14 * 9 / 5 + 32);
    assert.strictEqual(points[0].awayCoolingTemp, 30 * 9 / 5 + 32);
    assert.strictEqual(points[0].schedHeatingTarget, 18 * 9 / 5 + 32);
    assert.strictEqual(points[0].schedCoolingTarget, 26 * 9 / 5 + 32);
    // unchanged existing fields
    assert.strictEqual(points[0].indoorTemp, 22 * 9 / 5 + 32);
    assert.strictEqual(points[0].outdoorTemp, 15 * 9 / 5 + 32);
    assert.strictEqual(points[0].coolingTarget, 25 * 9 / 5 + 32);
    assert.strictEqual(points[0].heatingTarget, 20 * 9 / 5 + 32);
    assert.strictEqual(points[0].coolingTime, 10); // 600s -> minutes
    assert.strictEqual(points[0].heatingTime, 5);  // 300s -> minutes
    assert.strictEqual(points[0].indoorHumidity, 50);
    assert.strictEqual(points[0].outdoorHumidity, 60);
    assert.strictEqual(points[0].autoAwayTime, 0);
    assert.strictEqual(points[0].manualAwayTime, 0);
});

test('prepareChartData converts away/sched temps for C unit', () => {
    const rawData = [baseRecord()];
    const { ready } = runPrepareChartData({
        message: { type: 'prepareChartData', data: { rawData, temperatureUnit: 'C' } }
    });
    const p = ready.data[0];
    assert.strictEqual(p.awayHeatingTemp, 14);
    assert.strictEqual(p.awayCoolingTemp, 30);
    assert.strictEqual(p.schedHeatingTarget, 18);
    assert.strictEqual(p.schedCoolingTarget, 26);
    assert.strictEqual(p.indoorTemp, 22);
    assert.strictEqual(p.outdoorTemp, 15);
    assert.strictEqual(p.presenceState, 'home');
});

test('HvacRuntime_demo.jsonl records yield counters 0, presenceState home, null optional targets', () => {
    const lines = fs.readFileSync(path.join(REPO_ROOT, 'HvacRuntime_demo.jsonl'), 'utf8')
        .split('\n')
        .map(l => l.trim())
        .filter(Boolean)
        .map(l => JSON.parse(l.replace(/^"(.*)"$/, '$1').replace(/""/g, '"')));
    assert.ok(lines.length > 0, 'demo file should contain records');
    const { ready } = runPrepareChartData({
        message: { type: 'prepareChartData', data: { rawData: lines, temperatureUnit: 'F' } }
    });
    assert.strictEqual(ready.data.length, lines.length);
    let sawNullSchedTarget = false;
    let sawHome = false;
    for (let i = 0; i < lines.length; i++) {
        const p = ready.data[i];
        const src = lines[i];
        // Counters default to 0 when missing/non-finite; demo records carry
        // numeric counters and must never yield undefined/NaN.
        assert.strictEqual(p.autoAwayTime, Number.isFinite(src.auto_away_time) ? src.auto_away_time : 0);
        assert.strictEqual(p.manualAwayTime, Number.isFinite(src.manual_away_time) ? src.manual_away_time : 0);
        // Demo records are all manual_away_time === 0; records with zero
        // counters resolve to 'home', non-zero auto counters to 'auto-away'.
        const expectedState = (Number.isFinite(src.manual_away_time) && src.manual_away_time !== 0)
            ? 'manual-away'
            : (Number.isFinite(src.auto_away_time) && src.auto_away_time !== 0)
                ? 'auto-away'
                : 'home';
        assert.strictEqual(p.presenceState, expectedState);
        if (expectedState === 'home') sawHome = true;
        for (const f of [...NEW_FIELDS, ...EXISTING_FIELDS]) {
            assert.ok(f in p, `point missing field ${f}`);
            assert.ok(!(typeof p[f] === 'number' && Number.isNaN(p[f])), `field ${f} is NaN`);
        }
        // Optional targets: null source -> null point (never undefined/NaN).
        if (src.sched_heating_target == null) {
            assert.strictEqual(p.schedHeatingTarget, null);
            sawNullSchedTarget = true;
        } else {
            assert.strictEqual(p.schedHeatingTarget, src.sched_heating_target * 9 / 5 + 32);
        }
        if (src.sched_cooling_target == null) {
            assert.strictEqual(p.schedCoolingTarget, null);
        } else {
            assert.strictEqual(p.schedCoolingTarget, src.sched_cooling_target * 9 / 5 + 32);
        }
        assert.ok(Number.isFinite(p.awayHeatingTemp));
        assert.ok(Number.isFinite(p.awayCoolingTemp));
    }
    assert.ok(sawNullSchedTarget, 'demo file should contain records with null sched targets');
    assert.ok(sawHome, 'demo file should contain home-state records');
});

test('payload carries derived setpointEvents/presenceSpans and echoes presenceEvents/currentTraits', () => {
    const rawData = [
        baseRecord(),
        baseRecord({ interval_start: '2025-04-01T00:15:00Z', manual_away_time: 900 }),
        baseRecord({ interval_start: '2025-04-01T00:30:00Z', manual_away_time: 0, auto_away_time: 900 })
    ];
    const presenceUtils = require('../presenceUtils.js');
    const expectedSetpointEvents = presenceUtils.deriveSetpointEvents(rawData);
    const expectedSpans = presenceUtils.buildPresenceSpans(rawData);

    const presenceEvents = [{ type: 'away', timestamp: '2025-04-01T00:15:00Z' }];
    const currentTraits = { heating: true, away: false };
    const { ready } = runPrepareChartData({
        message: {
            type: 'prepareChartData',
            data: { rawData, temperatureUnit: 'F', presenceEvents, currentTraits }
        }
    });

    assert.deepStrictEqual(plain(ready.setpointEvents), plain(expectedSetpointEvents));
    assert.deepStrictEqual(plain(ready.presenceSpans), plain(expectedSpans));
    assert.ok(Array.isArray(ready.setpointEvents));
    assert.ok(Array.isArray(ready.presenceSpans));
    for (const span of ready.presenceSpans) {
        assert.ok('startMs' in span && 'endMs' in span && 'start' in span && 'end' in span && 'state' in span);
    }
    assert.deepStrictEqual(plain(ready.presenceEvents), presenceEvents);
    assert.deepStrictEqual(plain(ready.currentTraits), currentTraits);
});

test('presenceEvents/currentTraits default to []/{} when omitted', () => {
    const { ready } = runPrepareChartData({
        message: { type: 'prepareChartData', data: { rawData: [baseRecord()], temperatureUnit: 'F' } }
    });
    assert.deepStrictEqual(plain(ready.presenceEvents), []);
    assert.deepStrictEqual(plain(ready.currentTraits), {});
});

test('handler degrades gracefully when PresenceUtils is unavailable', () => {
    const rawData = [
        baseRecord(),
        baseRecord({ interval_start: '2025-04-01T00:15:00Z', manual_away_time: 900 }),
        baseRecord({ interval_start: '2025-04-01T00:30:00Z', manual_away_time: 0, auto_away_time: 900 })
    ];
    const { ready, posted } = runPrepareChartData({
        withPresenceUtils: false,
        message: { type: 'prepareChartData', data: { rawData, temperatureUnit: 'F' } }
    });
    assert.ok(!posted.some(m => m.type === 'error'), 'no error message expected');
    assert.deepStrictEqual(plain(ready.setpointEvents), []);
    assert.deepStrictEqual(plain(ready.presenceSpans), []);
    assert.strictEqual(ready.data.length, 3);
    assert.strictEqual(ready.data[0].presenceState, 'home');
    assert.strictEqual(ready.data[1].presenceState, 'manual-away');
    assert.strictEqual(ready.data[2].presenceState, 'auto-away');
    for (const p of ready.data) {
        for (const f of [...NEW_FIELDS, ...EXISTING_FIELDS]) {
            assert.ok(f in p, `point missing field ${f}`);
        }
    }
});