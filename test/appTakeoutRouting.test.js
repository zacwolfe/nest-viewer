/**
 * Regression tests for Google Takeout role routing in app.js:
 *  - classifyTakeoutFile() role mapping (bare names, nested folder
 *    webkitRelativePath, zip-style nested prefixes, case-insensitivity)
 *  - prepareFileListUploadInput()/prepareZipUploadInput() isolation of
 *    non-HVAC payloads from the text handed to parseJSONL
 *  - missingFieldsLines isolation (only malformed HVAC lines counted)
 *  - applied state after parse completion (presenceEvents + currentTraits)
 *  - HVAC-only upload compatibility (empty presence/traits, no console errors)
 *
 * Uses node:test + node:assert/strict and drives the real app.js through the
 * shared VM harness. No host-timezone assumptions: HVAC fixtures use
 * interval_start strings and presence fixtures use `time` values without a
 * trailing Z (parsed as UTC by presenceUtils).
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAppContext, makeFile, makeFileList } = require('./helpers/appHarness');

/**
 * Create an app context with a Chart.js stub so the post-parse chart pipeline
 * (driven by setTimeout chains in prepareChartDataFallback) can run to
 * completion without ReferenceErrors.
 */
function createContext() {
    const ctx = createAppContext();
    ctx.context.Chart = class ChartStub {
        constructor() { this.data = { datasets: [] }; this.options = {}; }
        destroy() {}
        update() {}
        resize() {}
    };
    return ctx;
}

/** Round-trip a vm-created value through JSON so deep comparisons use host prototypes. */
function host(value) {
    return JSON.parse(JSON.stringify(value));
}

/** Let the app's setTimeout-driven chart pipeline finish before the test ends. */
function settle(ms = 500) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

/* ------------------------------------------------------------------ */
/* Fixture builders                                                    */
/* ------------------------------------------------------------------ */

/**
 * One well-formed HvacRuntime.jsonl line. `time` is a plain wall-clock
 * string (no offset) so parsing is deterministic across host timezones.
 */
function hvacLine(intervalStart, overrides = {}) {
    return JSON.stringify({
        interval_start: intervalStart,
        interval_end: intervalStart,
        indoor_temp: 21.5,
        outdoor_temp: 8.2,
        indoor_humidity: 42,
        heating_target: 20,
        cooling_target: 25,
        heating_time: 300,
        cooling_time: 0,
        auto_away_time: 900,
        manual_away_time: 0,
        ...overrides
    });
}

/** Deliberately malformed HVAC line: missing indoor_temp. */
function malformedHvacLine(intervalStart) {
    return JSON.stringify({
        interval_start: intervalStart,
        heating_target: 20,
        cooling_target: 25
    });
}

/** Presence line in homeaway_history/structuremode.jsonl style. */
function presenceLine(time, structureMode, changeReason = 'user') {
    return JSON.stringify({ time, structure_mode: structureMode, change_reason: changeReason });
}

/** Trait snapshot file content (payload-wrapped, like Nest exports). */
function traitFileContent(payload) {
    return JSON.stringify({ payload });
}

const TRAIT_PAYLOADS = {
    targetTemperatureSettings: {
        heat: [{ time_zone: 'America/Los_Angeles', days_of_week: [1, 2, 3, 4, 5], setpoint_celsius: 20 }],
        cool: [{ time_zone: 'America/Los_Angeles', days_of_week: [6, 7], setpoint_celsius: 25 }]
    },
    setPointScheduleSettings: {
        schedule: [{ time_zone: 'America/Los_Angeles', days_of_week: [1, 2, 3, 4, 5], setpoint_celsius: 20.5 }]
    },
    structureMode: { home: 'home', away: 'away' },
    ecoModeState: { eco: { mode: 'manual-eco', away_mode: 'eco' } }
};

const TRAIT_BASENAMES = {
    'TargetTemperatureSettingsTrait.jsonl': 'trait:targetTemperatureSettings',
    'SetPointScheduleSettingsTrait.jsonl': 'trait:setPointScheduleSettings',
    'StructureModeTrait.jsonl': 'trait:structureMode',
    'EcoModeStateTrait.jsonl': 'trait:ecoModeState'
};

const PRESENCE_SENTINEL = 'PRESENCE_STRUCTURE_MODE_SENTINEL';
const TRAIT_SENTINEL = 'TRAIT_PAYLOAD_SENTINEL';
const UNKNOWN_SENTINEL = 'UNKNOWN_NESTDATA_SENTINEL';

function fullTakeoutFolderFiles() {
    return [
        makeFile('HvacRuntime.jsonl', [
            hvacLine('2026-03-01T08:00:00', { indoor_temp: 21.5 }),
            hvacLine('2026-03-01T09:00:00', { indoor_temp: 21.8 })
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/HvacRuntime.jsonl' }),
        makeFile('structuremode.jsonl', [
            presenceLine('2026-03-01T10:00:00', 'home'),
            presenceLine('2026-03-01T14:00:00', 'away')
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/homeaway_history/structuremode.jsonl' }),
        makeFile('TargetTemperatureSettingsTrait.jsonl', traitFileContent(TRAIT_PAYLOADS.targetTemperatureSettings),
            { webkitRelativePath: 'Takeout/Takeout/Nest/TargetTemperatureSettingsTrait.jsonl' }),
        makeFile('SetPointScheduleSettingsTrait.jsonl', traitFileContent(TRAIT_PAYLOADS.setPointScheduleSettings),
            { webkitRelativePath: 'Takeout/Takeout/Nest/SetPointScheduleSettingsTrait.jsonl' }),
        makeFile('StructureModeTrait.jsonl', traitFileContent(TRAIT_PAYLOADS.structureMode),
            { webkitRelativePath: 'Takeout/Takeout/Nest/StructureModeTrait.jsonl' }),
        makeFile('EcoModeStateTrait.jsonl', traitFileContent(TRAIT_PAYLOADS.ecoModeState),
            { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' })
    ];
}

/** Stub JSZip archive whose entries mirror zip-relative paths. */
function stubJsZip(entries) {
    return {
        loadAsync: async () => ({
            forEach(cb) {
                for (const entry of entries) {
                    cb(entry.name, {
                        name: entry.name,
                        dir: false,
                        async(type) {
                            assert.equal(type, 'string');
                            return entry.data;
                        }
                    });
                }
            }
        })
    };
}

/* ------------------------------------------------------------------ */
/* 1) classifyTakeoutFile role mapping                                 */
/* ------------------------------------------------------------------ */

test('classifyTakeoutFile maps HVAC runtime names to hvac', () => {
    const { createViewer } = createAppContext();
    const viewer = createViewer();

    assert.equal(viewer.classifyTakeoutFile('HvacRuntime.jsonl'), 'hvac');
    assert.equal(viewer.classifyTakeoutFile('Takeout/Nest/2026/HvacRuntime.jsonl'), 'hvac');
    assert.equal(viewer.classifyTakeoutFile('Takeout\\Nest\\2026\\HvacRuntime.jsonl'), 'hvac');
    assert.equal(viewer.classifyTakeoutFile('takeout/nest/hvacruntime.jsonl'), 'hvac');
});

test('classifyTakeoutFile maps structuremode.jsonl to presence', () => {
    const { createViewer } = createAppContext();
    const viewer = createViewer();

    assert.equal(viewer.classifyTakeoutFile('structuremode.jsonl'), 'presence');
    assert.equal(
        viewer.classifyTakeoutFile('Takeout/Nest/homeaway_history/structuremode.jsonl'),
        'presence'
    );
    assert.equal(
        viewer.classifyTakeoutFile('Takeout\\Nest\\homeaway_history\\structuremode.jsonl'),
        'presence'
    );
});

test('classifyTakeoutFile maps the four trait basenames to trait roles', () => {
    const { createViewer } = createAppContext();
    const viewer = createViewer();

    for (const [basename, role] of Object.entries(TRAIT_BASENAMES)) {
        assert.equal(viewer.classifyTakeoutFile(basename), role, basename);
        // Case-insensitive.
        assert.equal(viewer.classifyTakeoutFile(basename.toLowerCase()), role, basename.toLowerCase());
        assert.equal(viewer.classifyTakeoutFile(basename.toUpperCase()), role, basename.toUpperCase());
        // Under nested zip-style prefixes.
        assert.equal(
            viewer.classifyTakeoutFile(`Takeout/Nest/2026/${basename}`),
            role,
            `Takeout/Nest/2026/${basename}`
        );
        assert.equal(
            viewer.classifyTakeoutFile(`Takeout\\Nest\\${basename}`),
            role,
            `Takeout\\Nest\\${basename}`
        );
    }
});

test('classifyTakeoutFile does NOT treat StructureModeTrait.jsonl as presence', () => {
    const { createViewer } = createAppContext();
    const viewer = createViewer();

    assert.notEqual(viewer.classifyTakeoutFile('StructureModeTrait.jsonl'), 'presence');
    assert.equal(viewer.classifyTakeoutFile('StructureModeTrait.jsonl'), 'trait:structureMode');
    assert.notEqual(
        viewer.classifyTakeoutFile('Takeout/Nest/StructureModeTrait.jsonl'),
        'presence'
    );
    // Only the homeaway_history/structuremode.jsonl file is presence.
    assert.equal(
        viewer.classifyTakeoutFile('Takeout/Nest/homeaway_history/structuremode.jsonl'),
        'presence'
    );
});

test('classifyTakeoutFile returns unknown for non-Takeout names and non-strings', () => {
    const { createViewer } = createAppContext();
    const viewer = createViewer();

    assert.equal(viewer.classifyTakeoutFile('README.txt'), 'unknown');
    assert.equal(viewer.classifyTakeoutFile('NestData.jsonl'), 'unknown');
    assert.equal(viewer.classifyTakeoutFile(''), 'unknown');
    assert.equal(viewer.classifyTakeoutFile(null), 'unknown');
    assert.equal(viewer.classifyTakeoutFile(undefined), 'unknown');
    assert.equal(viewer.classifyTakeoutFile(42), 'unknown');
    assert.equal(viewer.classifyTakeoutFile({ name: 'HvacRuntime.jsonl' }), 'unknown');
    assert.equal(viewer.classifyTakeoutFile(['HvacRuntime.jsonl']), 'unknown');
});

/* ------------------------------------------------------------------ */
/* 2) Upload routing through prepareFileListUploadInput / zip          */
/* ------------------------------------------------------------------ */

test('prepareFileListUploadInput isolates HVAC text from presence and trait files', async () => {
    const { createViewer } = createContext();
    const viewer = createViewer();

    const input = await viewer.prepareFileListUploadInput(fullTakeoutFolderFiles());

    // Text contains ONLY the HvacRuntime line content.
    assert.ok(input.text.includes('"interval_start":"2026-03-01T08:00:00"'));
    assert.ok(input.text.includes('"interval_start":"2026-03-01T09:00:00"'));
    // Non-HVAC sentinel payloads must be absent from text.
    assert.ok(!input.text.includes(PRESENCE_SENTINEL));
    assert.ok(!input.text.includes(TRAIT_SENTINEL));
    assert.ok(!input.text.includes('structure_mode'));
    assert.ok(!input.text.includes('payload'));
    assert.ok(!input.text.includes('homeaway'));

    // Presence events parsed with UTC timestamps (time lacks trailing Z).
    assert.ok(Array.isArray(input.presenceEvents));
    assert.ok(input.presenceEvents.length === 2);
    assert.equal(
        input.presenceEvents[0].timestampMs,
        Date.parse('2026-03-01T10:00:00Z')
    );
    assert.equal(input.presenceEvents[1].timestampMs, Date.parse('2026-03-01T14:00:00Z'));
    assert.equal(input.presenceEvents[0].structureMode, 'home');
    assert.equal(input.presenceEvents[1].structureMode, 'away');

    // All four trait snapshots present.
    assert.ok(input.traits && typeof input.traits === 'object');
    assert.deepEqual(Object.keys(input.traits).sort(), [
        'ecoModeState',
        'setPointScheduleSettings',
        'structureMode',
        'targetTemperatureSettings'
    ]);
    assert.deepEqual(host(input.traits.targetTemperatureSettings), TRAIT_PAYLOADS.targetTemperatureSettings);
    assert.deepEqual(host(input.traits.setPointScheduleSettings), TRAIT_PAYLOADS.setPointScheduleSettings);
    assert.deepEqual(host(input.traits.structureMode), TRAIT_PAYLOADS.structureMode);
    assert.deepEqual(host(input.traits.ecoModeState), TRAIT_PAYLOADS.ecoModeState);

    assert.equal(input.warnings.length, 0);
});

test('prepareFileListUploadInput routes single-file uploads by filename only', async () => {
    const { createViewer } = createContext();
    const viewer = createViewer();

    // HVAC single file.
    const hvacInput = await viewer.prepareFileListUploadInput([
        makeFile('HvacRuntime.jsonl', hvacLine('2026-03-01T08:00:00'))
    ]);
    assert.ok(hvacInput.text.includes('"interval_start":"2026-03-01T08:00:00"'));
    assert.equal(hvacInput.presenceEvents.length, 0);
    assert.equal(Object.keys(hvacInput.traits).length, 0);

    // Presence single file.
    const presenceInput = await viewer.prepareFileListUploadInput([
        makeFile('structuremode.jsonl', presenceLine('2026-03-01T10:00:00', 'home'))
    ]);
    assert.equal(presenceInput.text, '');
    assert.equal(presenceInput.presenceEvents.length, 1);
    assert.equal(presenceInput.presenceEvents[0].timestampMs, Date.parse('2026-03-01T10:00:00Z'));
    assert.equal(Object.keys(presenceInput.traits).length, 0);

    // Trait single file.
    const traitInput = await viewer.prepareFileListUploadInput([
        makeFile('TargetTemperatureSettingsTrait.jsonl', traitFileContent(TRAIT_PAYLOADS.targetTemperatureSettings))
    ]);
    assert.equal(traitInput.text, '');
    assert.equal(traitInput.presenceEvents.length, 0);
    assert.deepEqual(host(traitInput.traits.targetTemperatureSettings), TRAIT_PAYLOADS.targetTemperatureSettings);
});

test('prepareFileListUploadInput ignores unknown .jsonl files', async () => {
    const { createViewer } = createAppContext();
    const viewer = createViewer();

    const input = await viewer.prepareFileListUploadInput([
        makeFile('HvacRuntime.jsonl', hvacLine('2026-03-01T08:00:00')),
        makeFile('NestData.jsonl', JSON.stringify({ sentinel: UNKNOWN_SENTINEL }))
    ]);

    assert.ok(!input.text.includes(UNKNOWN_SENTINEL));
    assert.ok(input.text.includes('"interval_start":"2026-03-01T08:00:00"'));
    assert.ok(input.warnings.length === 1);
    assert.ok(input.warnings[0].includes('NestData.jsonl'));
});

test('prepareFileListUploadInput throws when only unknown .jsonl files are present', async () => {
    const { createViewer } = createAppContext();
    const viewer = createViewer();

    await assert.rejects(
        () => viewer.prepareFileListUploadInput([
            makeFile('NestData.jsonl', JSON.stringify({ sentinel: UNKNOWN_SENTINEL })),
            makeFile('README.jsonl', JSON.stringify({ sentinel: UNKNOWN_SENTINEL }))
        ]),
        /No readable JSONL content was found in the selected files\./
    );
});

test('prepareZipUploadInput routes zip entries by nested zip paths', async () => {
    const { context, createViewer } = createAppContext();
    context.JSZip = stubJsZip([
        { name: 'Takeout/Nest/HvacRuntime.jsonl', data: hvacLine('2026-03-01T08:00:00') },
        { name: 'Takeout/Nest/homeaway_history/structuremode.jsonl', data: presenceLine('2026-03-01T10:00:00', 'home') },
        { name: 'Takeout/Nest/TargetTemperatureSettingsTrait.jsonl', data: traitFileContent(TRAIT_PAYLOADS.targetTemperatureSettings) },
        { name: 'Takeout/Nest/SetPointScheduleSettingsTrait.jsonl', data: traitFileContent(TRAIT_PAYLOADS.setPointScheduleSettings) },
        { name: 'Takeout/Nest/StructureModeTrait.jsonl', data: traitFileContent(TRAIT_PAYLOADS.structureMode) },
        { name: 'Takeout/Nest/EcoModeStateTrait.jsonl', data: traitFileContent(TRAIT_PAYLOADS.ecoModeState) },
        { name: 'Takeout/Nest/NestData.jsonl', data: JSON.stringify({ sentinel: UNKNOWN_SENTINEL }) }
    ]);
    const viewer = createViewer();

    const input = await viewer.prepareZipUploadInput(makeFile('takeout.zip', 'fake-zip-bytes'));

    assert.ok(input.text.includes('"interval_start":"2026-03-01T08:00:00"'));
    assert.ok(!input.text.includes(UNKNOWN_SENTINEL));
    assert.ok(!input.text.includes(PRESENCE_SENTINEL));
    assert.equal(input.presenceEvents.length, 1);
    assert.equal(input.presenceEvents[0].timestampMs, Date.parse('2026-03-01T10:00:00Z'));
    assert.deepEqual(Object.keys(input.traits).sort(), [
        'ecoModeState',
        'setPointScheduleSettings',
        'structureMode',
        'targetTemperatureSettings'
    ]);
});

test('prepareZipUploadInput throws when the zip has only unknown .jsonl entries', async () => {
    const { context, createViewer } = createAppContext();
    context.JSZip = stubJsZip([
        { name: 'Takeout/Nest/NestData.jsonl', data: JSON.stringify({ sentinel: UNKNOWN_SENTINEL }) }
    ]);
    const viewer = createViewer();

    await assert.rejects(
        () => viewer.prepareZipUploadInput(makeFile('takeout.zip', 'fake-zip-bytes')),
        /No readable JSONL content was found in the zip archive\./
    );
});

/* ------------------------------------------------------------------ */
/* 3) missingFieldsLines isolation                                     */
/* ------------------------------------------------------------------ */

test('full Takeout upload counts missing-field warnings only for malformed HVAC lines', async () => {
    const { createViewer } = createContext();
    const viewer = createViewer();

    const files = fullTakeoutFolderFiles();
    // Add one deliberately malformed HVAC line (missing indoor_temp) plus a
    // presence line and trait file that would each look "malformed" to a
    // naive HVAC parser if they leaked into parseJSONL.
    files.push(makeFile('HvacRuntime.jsonl', malformedHvacLine('2026-03-01T10:00:00'),
        { webkitRelativePath: 'Takeout/Takeout/Nest/HvacRuntime.jsonl' }));
    files.push(makeFile('structuremode.jsonl', presenceLine('2026-03-01T11:00:00', 'home'),
        { webkitRelativePath: 'Takeout/Takeout/Nest/homeaway_history/structuremode.jsonl' }));

    await viewer.handleUploadFiles(makeFileList(files), 'folder');
    await settle();

    // Exactly one missing-field line: the malformed HvacRuntime line.
    assert.ok(viewer.parseStats, 'parseStats should be populated after upload');
    assert.equal(viewer.parseStats.missingFieldsLines, 1);
    assert.equal(viewer.parseStats.invalidJsonLines, 0);
    // Two valid HVAC records survive; the malformed one is skipped.
    assert.equal(viewer.data.length, 2);
    // Non-HVAC sentinels never reached the parser.
    assert.ok(!JSON.stringify(viewer.data).includes(PRESENCE_SENTINEL));
    assert.ok(!JSON.stringify(viewer.data).includes(TRAIT_SENTINEL));
});

test('clean full Takeout folder yields zero missing-field warnings and HVAC record count', async () => {
    const { createViewer } = createContext();
    const viewer = createViewer();

    await viewer.handleUploadFiles(makeFileList(fullTakeoutFolderFiles()), 'folder');
    await settle();

    assert.ok(viewer.parseStats);
    assert.equal(viewer.parseStats.missingFieldsLines, 0);
    assert.equal(viewer.parseStats.invalidJsonLines, 0);
    assert.equal(viewer.data.length, 2);
    assert.equal(viewer.uploadWarnings.length, 0);
});

/* ------------------------------------------------------------------ */
/* 4) Applied state after parse completion                             */
/* ------------------------------------------------------------------ */

test('parse completion applies deduped presence events and all four traits', async () => {
    const { createViewer } = createContext();
    const viewer = createViewer();

    const files = fullTakeoutFolderFiles();
    // Duplicate presence line (same time/mode/reason) to exercise dedupe.
    files.push(makeFile('structuremode.jsonl', presenceLine('2026-03-01T10:00:00', 'home'),
        { webkitRelativePath: 'Takeout/Takeout/Nest/homeaway_history/structuremode.jsonl' }));

    await viewer.handleUploadFiles(makeFileList(files), 'folder');
    await settle();

    assert.ok(viewer.presenceEvents.length > 0, 'presenceEvents should be non-empty');
    // Deduped: the duplicated 10:00 home event collapses to one record.
    assert.equal(viewer.presenceEvents.length, 2);
    assert.equal(viewer.presenceEvents[0].timestampMs, Date.parse('2026-03-01T10:00:00Z'));
    assert.equal(viewer.presenceEvents[0].structureMode, 'home');
    assert.equal(viewer.presenceEvents[1].timestampMs, Date.parse('2026-03-01T14:00:00Z'));
    assert.equal(viewer.presenceEvents[1].structureMode, 'away');

    assert.ok(viewer.currentTraits.targetTemperatureSettings, 'targetTemperatureSettings applied');
    assert.ok(viewer.currentTraits.setPointScheduleSettings, 'setPointScheduleSettings applied');
    assert.ok(viewer.currentTraits.structureMode, 'structureMode applied');
    assert.ok(viewer.currentTraits.ecoModeState, 'ecoModeState applied');
    assert.deepEqual(host(viewer.currentTraits.targetTemperatureSettings), TRAIT_PAYLOADS.targetTemperatureSettings);
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), TRAIT_PAYLOADS.ecoModeState);

    // Pending metadata is consumed.
    assert.equal(viewer.pendingPresenceEvents.length, 0);
    assert.equal(Object.keys(viewer.pendingTraits).length, 0);
});

/* ------------------------------------------------------------------ */
/* 5) HVAC-only upload compatibility                                   */
/* ------------------------------------------------------------------ */

test('HVAC-only upload leaves presenceEvents empty, currentTraits empty, no console errors', async () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', [
            hvacLine('2026-03-01T08:00:00'),
            hvacLine('2026-03-01T09:00:00')
        ].join('\n'))
    ]), 'file');
    await settle();

    assert.ok(viewer.data.length > 0, 'HVAC records should be parsed');
    assert.equal(viewer.data.length, 2);
    assert.equal(viewer.presenceEvents.length, 0);
    assert.deepEqual(host(viewer.presenceEvents), []);
    assert.equal(Object.keys(viewer.currentTraits).length, 0);
    assert.deepEqual(host(viewer.currentTraits), {});
    assert.equal(viewer.parseStats.missingFieldsLines, 0);

    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'HVAC-only upload should produce no console errors');
});

/* ------------------------------------------------------------------ */
/* 6) Standalone metadata-only uploads via handleUploadFiles          */
/* ------------------------------------------------------------------ */

/**
 * Poll until the viewer finishes processing after an upload. The fallback
 * chart pipeline clears `isProcessing` only after its setTimeout chain
 * completes, so tests wait for that instead of assuming a fixed delay.
 */
async function waitForIdle(viewer, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (viewer.data.length > 0 && !viewer.isProcessing) {
            return;
        }
        await settle(25);
    }
    throw new Error('Viewer never became idle after upload');
}

test('standalone presence upload after HVAC upload leaves HVAC records unchanged and applies presence', async () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    // First upload: HVAC runtime records.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', [
            hvacLine('2026-03-01T08:00:00'),
            hvacLine('2026-03-01T09:00:00')
        ].join('\n'))
    ]), 'file');
    await waitForIdle(viewer);

    const hvacBefore = viewer.data.map(record => record.interval_start).sort();
    assert.equal(hvacBefore.length, 2);

    // Second upload: presence metadata only, no HVAC text.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('structuremode.jsonl', [
            presenceLine('2026-03-01T10:00:00', 'home'),
            presenceLine('2026-03-01T14:00:00', 'away')
        ].join('\n'))
    ]), 'file');
    await settle();

    // HVAC records are untouched: same count and same sorted interval_start values.
    assert.equal(viewer.data.length, 2);
    assert.deepEqual(viewer.data.map(record => record.interval_start).sort(), hvacBefore);

    // Presence metadata applied with UTC timestamps (time lacks trailing Z).
    assert.equal(viewer.presenceEvents.length, 2);
    assert.equal(viewer.presenceEvents[0].timestampMs, Date.parse('2026-03-01T10:00:00Z'));
    assert.equal(viewer.presenceEvents[0].structureMode, 'home');
    assert.equal(viewer.presenceEvents[1].timestampMs, Date.parse('2026-03-01T14:00:00Z'));
    assert.equal(viewer.presenceEvents[1].structureMode, 'away');

    assert.equal(viewer.isProcessing, false);
    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'metadata-only upload should produce no console errors');
});

test('standalone trait upload after HVAC upload leaves HVAC records unchanged and applies the trait', async () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    // First upload: HVAC runtime records.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', [
            hvacLine('2026-03-01T08:00:00'),
            hvacLine('2026-03-01T09:00:00')
        ].join('\n'))
    ]), 'file');
    await waitForIdle(viewer);

    const hvacBefore = viewer.data.map(record => record.interval_start).sort();
    assert.equal(hvacBefore.length, 2);

    // Second upload: trait snapshot only, no HVAC text.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('TargetTemperatureSettingsTrait.jsonl',
            traitFileContent(TRAIT_PAYLOADS.targetTemperatureSettings))
    ]), 'file');
    await settle();

    // HVAC records are untouched: same count and same sorted interval_start values.
    assert.equal(viewer.data.length, 2);
    assert.deepEqual(viewer.data.map(record => record.interval_start).sort(), hvacBefore);

    // Trait snapshot landed in currentTraits.
    assert.deepEqual(
        host(viewer.currentTraits.targetTemperatureSettings),
        TRAIT_PAYLOADS.targetTemperatureSettings
    );

    assert.equal(viewer.isProcessing, false);
    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'metadata-only upload should produce no console errors');
});

test('standalone metadata upload on a fresh session completes with empty data and applied metadata', async () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    // Fresh session: no prior HVAC data at all.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('structuremode.jsonl', presenceLine('2026-03-01T10:00:00', 'home'))
    ]), 'file');
    await settle();

    assert.equal(viewer.isProcessing, false);
    assert.equal(viewer.data.length, 0);
    assert.equal(viewer.presenceEvents.length, 1);
    assert.equal(viewer.presenceEvents[0].timestampMs, Date.parse('2026-03-01T10:00:00Z'));
    assert.equal(viewer.presenceEvents[0].structureMode, 'home');

    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'metadata-only upload on a fresh session should produce no console errors');
});

test('metadata-only uploads are never reported as parse failures', async () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    // Fresh session: standalone presence file.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('structuremode.jsonl', presenceLine('2026-03-01T10:00:00', 'home'))
    ]), 'file');
    await settle();

    // Session with HVAC data: standalone trait file.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', hvacLine('2026-03-01T08:00:00'))
    ]), 'file');
    await waitForIdle(viewer);
    await viewer.handleUploadFiles(makeFileList([
        makeFile('TargetTemperatureSettingsTrait.jsonl',
            traitFileContent(TRAIT_PAYLOADS.targetTemperatureSettings))
    ]), 'file');
    await settle();

    // Session with HVAC data: standalone presence file.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('structuremode.jsonl', presenceLine('2026-03-01T14:00:00', 'away'))
    ]), 'file');
    await settle();

    const parseFailureLogs = logs.filter(entry =>
        JSON.stringify(entry.args).includes('No valid data found')
    );
    assert.deepEqual(parseFailureLogs, [], 'no log entry may contain "No valid data found" for metadata-only uploads');
});

/* ------------------------------------------------------------------ */
/* 7) Sequential standalone metadata uploads patch, never clobber      */
/* ------------------------------------------------------------------ */

test('sequential standalone trait uploads patch only the supplied trait', async () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    // Full Takeout folder upload establishes the baseline session.
    await viewer.handleUploadFiles(makeFileList(fullTakeoutFolderFiles()), 'folder');
    await waitForIdle(viewer);

    const hvacBefore = host(viewer.data.map(record => record.interval_start).sort());
    assert.equal(hvacBefore.length, 2);
    assert.equal(viewer.presenceEvents.length, 2);
    assert.equal(viewer.presenceEvents[0].timestampMs, Date.parse('2026-03-01T10:00:00Z'));
    assert.equal(viewer.presenceEvents[1].timestampMs, Date.parse('2026-03-01T14:00:00Z'));

    // Standalone trait upload with a DIFFERENT ecoModeState payload.
    const newEcoPayload = { eco: { mode: 'auto-eco', away_mode: 'eco' } };
    await viewer.handleUploadFiles(makeFileList([
        makeFile('EcoModeStateTrait.jsonl', traitFileContent(newEcoPayload))
    ]), 'file');
    await settle();

    // HVAC records untouched.
    assert.deepEqual(host(viewer.data.map(record => record.interval_start).sort()), hvacBefore);

    // Presence events survive with unchanged timestamps.
    assert.equal(viewer.presenceEvents.length, 2);
    assert.equal(viewer.presenceEvents[0].timestampMs, Date.parse('2026-03-01T10:00:00Z'));
    assert.equal(viewer.presenceEvents[0].structureMode, 'home');
    assert.equal(viewer.presenceEvents[1].timestampMs, Date.parse('2026-03-01T14:00:00Z'));
    assert.equal(viewer.presenceEvents[1].structureMode, 'away');

    // The other three trait snapshots survive unchanged...
    assert.deepEqual(
        host(viewer.currentTraits.targetTemperatureSettings),
        TRAIT_PAYLOADS.targetTemperatureSettings
    );
    assert.deepEqual(
        host(viewer.currentTraits.setPointScheduleSettings),
        TRAIT_PAYLOADS.setPointScheduleSettings
    );
    assert.deepEqual(host(viewer.currentTraits.structureMode), TRAIT_PAYLOADS.structureMode);

    // ...while ecoModeState is patched to the new payload.
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), newEcoPayload);

    assert.equal(viewer.isProcessing, false);
    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'standalone trait patch should produce no console errors');
});

test('sequential standalone presence upload keeps the other traits', async () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    await viewer.handleUploadFiles(makeFileList(fullTakeoutFolderFiles()), 'folder');
    await waitForIdle(viewer);

    const hvacBefore = host(viewer.data.map(record => record.interval_start).sort());
    assert.equal(hvacBefore.length, 2);

    // Standalone presence upload: one new event plus one duplicate of the
    // existing 10:00 home event (deduped by (timestampMs, structureMode, changeReason)).
    await viewer.handleUploadFiles(makeFileList([
        makeFile('structuremode.jsonl', [
            presenceLine('2026-03-01T10:00:00', 'home'),
            presenceLine('2026-03-01T16:00:00', 'away')
        ].join('\n'))
    ]), 'file');
    await settle();

    // All four trait snapshots still present and unchanged.
    assert.deepEqual(
        host(viewer.currentTraits.targetTemperatureSettings),
        TRAIT_PAYLOADS.targetTemperatureSettings
    );
    assert.deepEqual(
        host(viewer.currentTraits.setPointScheduleSettings),
        TRAIT_PAYLOADS.setPointScheduleSettings
    );
    assert.deepEqual(host(viewer.currentTraits.structureMode), TRAIT_PAYLOADS.structureMode);
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), TRAIT_PAYLOADS.ecoModeState);

    // HVAC records untouched.
    assert.deepEqual(host(viewer.data.map(record => record.interval_start).sort()), hvacBefore);

    // Presence events: original two plus the new 16:00 event; the duplicated
    // 10:00 home event collapses (no duplicate (timestampMs, mode, reason)).
    assert.equal(viewer.presenceEvents.length, 3);
    assert.equal(viewer.presenceEvents[0].timestampMs, Date.parse('2026-03-01T10:00:00Z'));
    assert.equal(viewer.presenceEvents[0].structureMode, 'home');
    assert.equal(viewer.presenceEvents[1].timestampMs, Date.parse('2026-03-01T14:00:00Z'));
    assert.equal(viewer.presenceEvents[1].structureMode, 'away');
    assert.equal(viewer.presenceEvents[2].timestampMs, Date.parse('2026-03-01T16:00:00Z'));
    assert.equal(viewer.presenceEvents[2].structureMode, 'away');

    const seen = new Set();
    for (const event of viewer.presenceEvents) {
        const key = `${event.timestampMs}|${event.structureMode}|${event.changeReason}`;
        assert.ok(!seen.has(key), `duplicate presence event: ${key}`);
        seen.add(key);
    }

    assert.equal(viewer.isProcessing, false);
    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'standalone presence patch should produce no console errors');
});

/* ------------------------------------------------------------------ */
/* 8) Fresh-session metadata-only uploads persist and reload           */
/* ------------------------------------------------------------------ */

/** Poll until the viewer is no longer restoring/processing. */
async function waitForRestoreIdle(viewer, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (!viewer.isProcessing && !viewer.restoringFromStorage) {
            return;
        }
        await settle(25);
    }
    throw new Error('Viewer never finished restoring persisted data');
}

test('standalone presence upload on a fresh session persists a metadata-only payload that reloads', async () => {
    const ctx = createContext();
    const { createViewer, logs } = ctx;
    const viewer = createViewer();
    const storageKey = viewer.storageKey;

    await viewer.handleUploadFiles(makeFileList([
        makeFile('structuremode.jsonl', presenceLine('2026-03-01T10:00:00', 'home'))
    ]), 'file');
    await settle();

    // A version-2 payload with empty data and one presence event was written.
    const raw = ctx.localStorage.getItem(storageKey);
    assert.ok(typeof raw === 'string' && raw.length > 0, 'persisted payload should be written');
    const parsed = JSON.parse(raw);
    assert.equal(parsed.version, 2);
    assert.ok(Array.isArray(parsed.data), 'persisted data must be an array');
    assert.equal(parsed.data.length, 0, 'metadata-only session persists no HVAC records');
    assert.equal(parsed.presenceEvents.length, 1);
    assert.equal(parsed.presenceEvents[0].timestampMs, Date.parse('2026-03-01T10:00:00Z'));
    assert.equal(parsed.presenceEvents[0].structureMode, 'home');

    // Second context: seed the same payload and reload.
    const second = createContext();
    second.localStorage.setItem(storageKey, raw);
    const secondViewer = second.createViewer();
    await waitForRestoreIdle(secondViewer);

    assert.equal(secondViewer.data.length, 0);
    assert.equal(secondViewer.presenceEvents.length, 1);
    assert.equal(secondViewer.presenceEvents[0].timestampMs, Date.parse('2026-03-01T10:00:00Z'));
    assert.equal(secondViewer.presenceEvents[0].structureMode, 'home');
    assert.equal(secondViewer.isProcessing, false);

    const consoleErrors = second.logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'reload of metadata-only payload should produce no console errors');
});

test('standalone trait upload on a fresh session persists and reloads', async () => {
    const ctx = createContext();
    const { createViewer } = ctx;
    const viewer = createViewer();
    const storageKey = viewer.storageKey;

    await viewer.handleUploadFiles(makeFileList([
        makeFile('TargetTemperatureSettingsTrait.jsonl',
            traitFileContent(TRAIT_PAYLOADS.targetTemperatureSettings))
    ]), 'file');
    await settle();

    const raw = ctx.localStorage.getItem(storageKey);
    assert.ok(typeof raw === 'string' && raw.length > 0, 'persisted payload should be written');
    const parsed = JSON.parse(raw);
    assert.equal(parsed.version, 2);
    assert.ok(Array.isArray(parsed.data));
    assert.equal(parsed.data.length, 0);

    // Second context: seed the same payload and reload.
    const second = createContext();
    second.localStorage.setItem(storageKey, raw);
    const secondViewer = second.createViewer();
    await waitForRestoreIdle(secondViewer);

    assert.equal(secondViewer.data.length, 0);
    assert.deepEqual(
        host(secondViewer.currentTraits.targetTemperatureSettings),
        TRAIT_PAYLOADS.targetTemperatureSettings
    );
    assert.equal(secondViewer.isProcessing, false);

    const consoleErrors = second.logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'reload of trait-only payload should produce no console errors');
});

test('merge upload into a restored metadata-only session keeps restored presence events', async () => {
    // 1) Context A: build a metadata-only session (presence, no HVAC records).
    const ctxA = createContext();
    const viewerA = ctxA.createViewer();
    await viewerA.handleUploadFiles(makeFileList([
        makeFile('structuremode.jsonl', [
            presenceLine('2026-03-01T10:00:00', 'home'),
            presenceLine('2026-03-01T14:00:00', 'away')
        ].join('\n'))
    ]), 'file');
    await settle();

    const storageKey = viewerA.storageKey;
    const raw = ctxA.localStorage.getItem(storageKey);
    assert.ok(typeof raw === 'string' && raw.length > 0, 'metadata-only payload should be persisted');
    const parsedA = JSON.parse(raw);
    assert.equal(parsedA.version, 2);
    assert.ok(Array.isArray(parsedA.data));
    assert.equal(parsedA.data.length, 0, 'metadata-only session persists no HVAC records');
    assert.equal(parsedA.presenceEvents.length, 2);

    // 2) Context B: restore the metadata-only session from storage.
    const ctxB = createContext();
    ctxB.localStorage.setItem(storageKey, raw);
    const merged = ctxB.createViewer();
    await waitForRestoreIdle(merged);

    assert.equal(merged.data.length, 0, 'restored session has no HVAC records');
    assert.equal(merged.presenceEvents.length, 2, 'restored presence events are loaded');

    // 3) Select Merge and upload a folder with HVAC records plus a different
    //    metadata type, but NO presence file.
    merged.uploadMode = 'merge';
    await merged.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', hvacLine('2026-03-01T08:00:00') + '\n' + hvacLine('2026-03-01T09:00:00'),
            { webkitRelativePath: 'Takeout/Takeout/Nest/HvacRuntime.jsonl' }),
        makeFile('EcoModeStateTrait.jsonl', traitFileContent({ eco: { mode: 'auto-eco', away_mode: 'eco' } }),
            { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' })
    ]), 'folder');
    await waitForIdle(merged);
    await settle();

    // 4) The merged viewer keeps the restored presence history and applies the
    //    incoming HVAC records + trait snapshot.
    assert.equal(merged.data.length, 2);
    assert.deepEqual(
        host(merged.currentTraits.ecoModeState),
        { eco: { mode: 'auto-eco', away_mode: 'eco' } }
    );
    assert.equal(merged.presenceEvents.length, 2, 'restored presence events survive the merge');
    assert.equal(merged.presenceEvents[0].timestampMs, Date.parse('2026-03-01T10:00:00Z'));
    assert.equal(merged.presenceEvents[0].structureMode, 'home');
    assert.equal(merged.presenceEvents[1].timestampMs, Date.parse('2026-03-01T14:00:00Z'));
    assert.equal(merged.presenceEvents[1].structureMode, 'away');
    assert.equal(merged.isProcessing, false);

    const consoleErrors = ctxB.logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'merge into a restored session should produce no console errors');

    // 5) The persisted v2 payload contains both the HVAC records and the
    //    restored presence events (the merge persist did not drop them).
    const stored = JSON.parse(ctxB.localStorage.getItem(storageKey));
    assert.equal(stored.version, 2);
    assert.ok(Array.isArray(stored.data));
    assert.equal(stored.data.length, 2);
    assert.equal(stored.presenceEvents.length, 2, 'restored presence events were persisted, not lost');
    assert.deepEqual(host(stored.currentTraits.ecoModeState), { eco: { mode: 'auto-eco', away_mode: 'eco' } });

    // 6) No duplicate presence events.
    const seen = new Set();
    for (const event of merged.presenceEvents) {
        const key = `${event.timestampMs}|${event.structureMode}|${event.changeReason}`;
        assert.ok(!seen.has(key), `duplicate presence event: ${key}`);
        seen.add(key);
    }
    assert.equal(seen.size, merged.presenceEvents.length);
});

test('HVAC-only upload via worker parseComplete message applies empty presence state', () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    // Drive the worker message path directly (as dataWorker.js would).
    const parsed = viewer.parseJSONL(hvacLine('2026-03-01T08:00:00'));
    viewer.handleWorkerMessage({
        type: 'parseComplete',
        data: parsed,
        stats: { invalidJsonLines: 0, missingFieldsLines: 0, emptyLines: 0 }
    });

    assert.ok(viewer.data.length > 0);
    assert.equal(viewer.presenceEvents.length, 0);
    assert.deepEqual(host(viewer.presenceEvents), []);
    assert.equal(Object.keys(viewer.currentTraits).length, 0);
    assert.deepEqual(host(viewer.currentTraits), {});
    assert.equal(viewer.parseStats.missingFieldsLines, 0);
    assert.equal(logs.filter(entry => entry.level === 'error').length, 0);
});