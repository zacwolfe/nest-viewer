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
const { createAppContext, makeFile, makeFileList, makeStubElement } = require('./helpers/appHarness');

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
/* 1b) classifyTakeoutFile delegation to PresenceUtils.classifyTraitFileName */
/* ------------------------------------------------------------------ */

/**
 * Registry-driven routing regression: every source group must route both its
 * prefixed real Takeout filenames (nest.trait.<domain>.<Trait>.jsonl) and its
 * legacy simplified basenames, plus the preserved hvac/presence/unknown/
 * messageCenter outcomes. Uses only synthetic filenames (no repository
 * dataset paths or device ids).
 */
const CLASSIFY_ROUTING_CASES = [
    // --- provenance -------------------------------------------------------
    ['nest.trait.climatecontrol.targettemperaturesettingstrait.jsonl', 'trait:targetTemperatureSettings'],
    ['TargetTemperatureSettingsTrait.jsonl', 'trait:targetTemperatureSettings'],
    ['targettemperaturesettingstrait.jsonl', 'trait:targetTemperatureSettings'],
    ['nest.trait.climatecontrol.setpointschedulesettingstrait.jsonl', 'trait:setPointScheduleSettings'],
    ['SetPointScheduleSettingsTrait.jsonl', 'trait:setPointScheduleSettings'],
    ['setpointschedulesettingstrait.jsonl', 'trait:setPointScheduleSettings'],
    ['nest.trait.climatecontrol.scheduleholdsettingstrait.jsonl', 'trait:scheduleHoldSettings'],
    ['ScheduleHoldSettingsTrait.jsonl', 'trait:scheduleHoldSettings'],
    ['scheduleholdsettingstrait.jsonl', 'trait:scheduleHoldSettings'],
    ['nest.trait.security.structuremodetrait.jsonl', 'trait:structureMode'],
    ['StructureModeTrait.jsonl', 'trait:structureMode'],
    ['structuremodetrait.jsonl', 'trait:structureMode'],
    // --- runtime / structuremode ------------------------------------------
    ['nest.trait.hvac.ecomodestatetrait.jsonl', 'trait:ecoModeState'],
    ['EcoModeStateTrait.jsonl', 'trait:ecoModeState'],
    ['ecomodestatetrait.jsonl', 'trait:ecoModeState'],
    ['nest.trait.security.structuregeofencingtrait.jsonl', 'trait:structureGeofencing'],
    ['StructureGeofencingTrait.jsonl', 'trait:structureGeofencing'],
    ['structuregeofencingtrait.jsonl', 'trait:structureGeofencing'],
    // --- thermostat state / settings ---------------------------------------
    ['nest.trait.hvac.ecomodesettingstrait.jsonl', 'trait:ecoModeSettings'],
    ['EcoModeSettingsTrait.jsonl', 'trait:ecoModeSettings'],
    ['ecomodesettingstrait.jsonl', 'trait:ecoModeSettings'],
    ['nest.trait.hvac.ecomodetrait.jsonl', 'trait:ecoMode'],
    ['EcoModeTrait.jsonl', 'trait:ecoMode'],
    ['ecomodetrait.jsonl', 'trait:ecoMode'],
    ['nest.trait.hvac.fancontrolsettingstrait.jsonl', 'trait:fanControlSettings'],
    ['FanControlSettingsTrait.jsonl', 'trait:fanControlSettings'],
    ['fancontrolsettingstrait.jsonl', 'trait:fanControlSettings'],
    ['nest.trait.hvac.seasonalsavingssettingstrait.jsonl', 'trait:seasonalSavingsSettings'],
    ['SeasonalSavingsSettingsTrait.jsonl', 'trait:seasonalSavingsSettings'],
    ['seasonalsavingssettingstrait.jsonl', 'trait:seasonalSavingsSettings'],
    // --- device health ------------------------------------------------------
    ['nest.trait.device.deviceinfotrait.jsonl', 'trait:deviceInfo'],
    ['DeviceInfoTrait.jsonl', 'trait:deviceInfo'],
    ['deviceinfotrait.jsonl', 'trait:deviceInfo'],
    ['nest.trait.device.softwareupdatetrait.jsonl', 'trait:softwareUpdate'],
    ['SoftwareUpdateTrait.jsonl', 'trait:softwareUpdate'],
    ['softwareupdatetrait.jsonl', 'trait:softwareUpdate'],
    ['nest.trait.weave.heartbeat.livenesstrait.jsonl', 'trait:liveness'],
    ['LivenessTrait.jsonl', 'trait:liveness'],
    ['livenesstrait.jsonl', 'trait:liveness'],
    ['nest.trait.device.wifiinterfacetrait.jsonl', 'trait:wifiInterface'],
    ['WifiInterfaceTrait.jsonl', 'trait:wifiInterface'],
    ['wifiinterfacetrait.jsonl', 'trait:wifiInterface'],
    ['nest.trait.device.radiosignalstrengthtrait.jsonl', 'trait:radioSignalStrength'],
    ['RadioSignalStrengthTrait.jsonl', 'trait:radioSignalStrength'],
    ['radiosignalstrengthtrait.jsonl', 'trait:radioSignalStrength'],
    ['nest.trait.device.firmwaretrait.jsonl', 'trait:firmware'],
    ['FirmwareTrait.jsonl', 'trait:firmware'],
    ['firmwaretrait.jsonl', 'trait:firmware'],
    // --- message center -----------------------------------------------------
    ['Takeout/Nest/user/user_message_center.jsonl', 'messageCenter'],
    ['user_message_center.jsonl', 'messageCenter'],
    // --- preserved hvac / presence / unknown outcomes ----------------------
    ['HvacRuntime_demo.jsonl', 'hvac'],
    ['HvacRuntime.jsonl', 'hvac'],
    ['nest.trait.hvac.hvacruntime.jsonl', 'hvac'],
    ['Takeout/Nest/homeaway_history/structuremode.jsonl', 'presence'],
    ['structuremode.jsonl', 'presence'],
    ['NestData.jsonl', 'unknown'],
    ['README.txt', 'unknown']
];

test('classifyTakeoutFile routes prefixed and legacy names for all source groups', () => {
    const { createViewer } = createAppContext();
    const viewer = createViewer();

    for (const [fileName, expected] of CLASSIFY_ROUTING_CASES) {
        assert.equal(viewer.classifyTakeoutFile(fileName), expected, fileName);
    }
});

test('classifyTakeoutFile delegates to PresenceUtils.classifyTraitFileName', () => {
    const { createViewer, PresenceUtils } = createAppContext();
    const viewer = createViewer();

    assert.ok(PresenceUtils && typeof PresenceUtils.classifyTraitFileName === 'function',
        'PresenceUtils.classifyTraitFileName should be available in the harness');

    // The viewer agrees with the shared classifier on every case, including
    // names the legacy local checks never handled (e.g. DeviceInfoTrait).
    // Exception: demo-style runtime exports (HvacRuntime_demo.jsonl) are an
    // app-level hvac extension the shared suffix classifier does not cover.
    for (const [fileName] of CLASSIFY_ROUTING_CASES) {
        const classification = host(PresenceUtils.classifyTraitFileName(fileName));
        if (classification.role === 'unknown') continue;
        const expected = classification.role === 'trait'
            ? 'trait:' + classification.traitKey
            : classification.role;
        assert.equal(viewer.classifyTakeoutFile(fileName), expected, fileName);
    }

    // Non-string / empty inputs stay 'unknown' (total function).
    assert.equal(viewer.classifyTakeoutFile(''), 'unknown');
    assert.equal(viewer.classifyTakeoutFile(null), 'unknown');
    assert.equal(viewer.classifyTakeoutFile(undefined), 'unknown');
    assert.equal(viewer.classifyTakeoutFile(42), 'unknown');
});

test('classifyTakeoutFile falls back to local checks when PresenceUtils is absent', () => {
    const { context, createViewer } = createAppContext();
    // Simulate a failed helper-module load: no globalThis.PresenceUtils.
    context.PresenceUtils = undefined;
    const viewer = createViewer();

    // Core legacy outcomes still route correctly without the helper.
    assert.equal(viewer.classifyTakeoutFile('HvacRuntime.jsonl'), 'hvac');
    assert.equal(
        viewer.classifyTakeoutFile('Takeout/Nest/homeaway_history/structuremode.jsonl'),
        'presence'
    );
    assert.equal(viewer.classifyTakeoutFile('TargetTemperatureSettingsTrait.jsonl'), 'trait:targetTemperatureSettings');
    assert.equal(viewer.classifyTakeoutFile('SetPointScheduleSettingsTrait.jsonl'), 'trait:setPointScheduleSettings');
    assert.equal(viewer.classifyTakeoutFile('StructureModeTrait.jsonl'), 'trait:structureMode');
    assert.equal(viewer.classifyTakeoutFile('EcoModeStateTrait.jsonl'), 'trait:ecoModeState');
    assert.equal(viewer.classifyTakeoutFile('NestData.jsonl'), 'unknown');
    assert.equal(viewer.classifyTakeoutFile(''), 'unknown');
    // No throw for registry-only names either; they fall through to 'unknown'.
    assert.equal(viewer.classifyTakeoutFile('DeviceInfoTrait.jsonl'), 'unknown');
});

test('classifyTakeoutFile keeps StructureModeTrait distinct from presence and structureModeSettings', () => {
    const { createViewer } = createAppContext();
    const viewer = createViewer();

    assert.equal(viewer.classifyTakeoutFile('StructureModeTrait.jsonl'), 'trait:structureMode');
    assert.equal(
        viewer.classifyTakeoutFile('Takeout/Nest/homeaway_history/structuremode.jsonl'),
        'presence'
    );
    assert.equal(viewer.classifyTakeoutFile('StructureModeSettingsTrait.jsonl'), 'trait:structureModeSettings');
    assert.equal(viewer.classifyTakeoutFile('structuremodesettingstrait.jsonl'), 'trait:structureModeSettings');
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
/* ------------------------------------------------------------------ */
/* 9) Prefixed Takeout filenames route across all source groups       */
/* ------------------------------------------------------------------ */

test('prefixed Takeout filenames route for every source group in one folder upload', async () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    // One folder upload mixing every recognized source group, all with
    // Takeout-style prefixes. HvacRuntime_demo.jsonl must still be
    // classified and parsed as HVAC runtime.
    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime_demo.jsonl', [
            hvacLine('2026-03-01T08:00:00', { indoor_temp: 21.5 }),
            hvacLine('2026-03-01T09:00:00', { indoor_temp: 21.8 })
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/HvacRuntime_demo.jsonl' }),
        makeFile('structuremode.jsonl', [
            presenceLine('2026-03-01T10:00:00', 'home'),
            presenceLine('2026-03-01T14:00:00', 'away')
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/homeaway_history/structuremode.jsonl' }),
        makeFile('TargetTemperatureSettingsTrait.jsonl', traitFileContent(TRAIT_PAYLOADS.targetTemperatureSettings),
            { webkitRelativePath: 'Takeout/Takeout/Nest/TargetTemperatureSettingsTrait.jsonl' }),
        makeFile('EcoModeStateTrait.jsonl', traitFileContent(TRAIT_PAYLOADS.ecoModeState),
            { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' }),
        makeFile('user_message_center.jsonl', [
            JSON.stringify({ timestamp: '2026-03-01T11:00:00', key: 'filter_check', priority: 'high', params: { title: 'Check filter' } })
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/user/user_message_center.jsonl' })
    ]), 'folder');
    await waitForIdle(viewer);

    // HVAC runtime: both demo-file records parsed.
    assert.equal(viewer.data.length, 2, 'HvacRuntime_demo.jsonl records should be parsed as runtime data');
    assert.deepEqual(
        host(viewer.data.map(record => record.interval_start).sort()),
        ['2026-03-01T08:00:00', '2026-03-01T09:00:00']
    );

    // Presence: structuremode events applied.
    assert.equal(viewer.presenceEvents.length, 2);
    assert.equal(viewer.presenceEvents[0].structureMode, 'home');
    assert.equal(viewer.presenceEvents[1].structureMode, 'away');

    // Traits: snapshot buckets + flat traits applied.
    assert.ok(viewer.traitSnapshots.targetTemperatureSettings, 'trait bucket should exist');
    assert.ok(viewer.traitSnapshots.ecoModeState, 'trait bucket should exist');
    assert.deepEqual(
        host(viewer.currentTraits.targetTemperatureSettings),
        TRAIT_PAYLOADS.targetTemperatureSettings
    );
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), TRAIT_PAYLOADS.ecoModeState);

    // Message center: user messages applied.
    assert.ok(Array.isArray(viewer.userMessages), 'userMessages should be an array');
    assert.equal(viewer.userMessages.length, 1);
    assert.equal(viewer.userMessages[0].key, 'filter_check');

    assert.equal(viewer.isProcessing, false);
    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'mixed Takeout folder upload should produce no console errors');
});

/* ------------------------------------------------------------------ */
/* 10) Trait snapshot metadata retention (sourcePath/logTime/entity/actor) */
/* ------------------------------------------------------------------ */

test('trait snapshots retain sourcePath, logTime, entityResourceId, and actor metadata', async () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    await viewer.handleUploadFiles(makeFileList([
        makeFile('EcoModeStateTrait.jsonl', [
            JSON.stringify({
                log_time: '2026-03-01T12:00:00',
                entity_resource_id: 'DEVICE_A',
                payload: {
                    eco: { mode: 'manual-eco', away_mode: 'eco' },
                    actorMethod: 'HVAC_ACTOR_METHOD_LOCAL',
                    timeOfAction: '2026-03-01T12:00:00'
                }
            })
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' })
    ]), 'file');
    await settle();

    const bucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(bucket, 'ecoModeState trait bucket should exist');
    assert.equal(bucket.entries.length, 1);

    const entry = bucket.entries[0];
    assert.equal(entry.sourcePath, 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl');
    assert.equal(entry.logTime, '2026-03-01T12:00:00');
    assert.equal(entry.entityResourceId, 'DEVICE_A');
    assert.equal(entry.available, true);
    assert.equal(entry.stale, false);

    // Actor raw enum + display label.
    assert.equal(entry.actor.method, 'HVAC_ACTOR_METHOD_LOCAL');
    assert.equal(entry.actorRawMethod, 'HVAC_ACTOR_METHOD_LOCAL');
    assert.equal(entry.actorMethodLabel, 'Local');

    // Bucket-level actor metadata mirrors the latest entry.
    assert.equal(bucket.actorMethodLabel, 'Local');
    assert.equal(bucket.actorRawMethod, 'HVAC_ACTOR_METHOD_LOCAL');
    assert.deepEqual(host(bucket.sourcePaths), ['Takeout/Takeout/Nest/EcoModeStateTrait.jsonl']);
    assert.deepEqual(host(bucket.entityResourceIds), ['DEVICE_A']);

    // Flat traits still populated from the fresh snapshot.
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), {
        eco: { mode: 'manual-eco', away_mode: 'eco' },
        actorMethod: 'HVAC_ACTOR_METHOD_LOCAL',
        timeOfAction: '2026-03-01T12:00:00'
    });

    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'trait metadata upload should produce no console errors');
});

test('actor labels map raw enums to Local/Mobile app/Schedule learning/System-Utility/Unknown', async () => {
    const { createViewer } = createContext();
    const viewer = createViewer();

    // Note: two files share the ecoModeState traitKey but differ in
    // entityResourceId/logTime so both entries are retained.
    const files = [
        makeFile('EcoModeStateTrait.jsonl', JSON.stringify({
            log_time: '2026-03-01T12:00:00',
            entity_resource_id: 'DEVICE_A',
            payload: { eco: { mode: 'manual-eco' }, actorMethod: 'HVAC_ACTOR_METHOD_LOCAL' }
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' }),
        makeFile('TargetTemperatureSettingsTrait.jsonl', JSON.stringify({
            log_time: '2026-03-01T12:01:00',
            entity_resource_id: 'DEVICE_A',
            payload: { heat: [{ setpoint_celsius: 20 }], actorMethod: 'HVAC_ACTOR_METHOD_MOBILE_APP' }
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/TargetTemperatureSettingsTrait.jsonl' }),
        makeFile('SetPointScheduleSettingsTrait.jsonl', JSON.stringify({
            log_time: '2026-03-01T12:02:00',
            entity_resource_id: 'DEVICE_A',
            payload: { schedule: [{ setpoint_celsius: 20.5 }], actorMethod: 'HVAC_ACTOR_METHOD_SCHEDULE_LEARNING' }
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/SetPointScheduleSettingsTrait.jsonl' }),
        makeFile('StructureModeTrait.jsonl', JSON.stringify({
            log_time: '2026-03-01T12:03:00',
            entity_resource_id: 'DEVICE_A',
            payload: { home: 'home', actorMethod: 'HVAC_ACTOR_METHOD_SYSTEM_UTILITY' }
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/StructureModeTrait.jsonl' }),
        makeFile('EcoModeStateTrait.jsonl', JSON.stringify({
            log_time: '2026-03-01T12:04:00',
            entity_resource_id: 'DEVICE_B',
            payload: { eco: { mode: 'auto-eco' }, actorMethod: 'HVAC_ACTOR_METHOD_MYSTERY' }
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' })
    ];

    await viewer.handleUploadFiles(makeFileList(files), 'file');
    await settle();

    const expectedLabels = {
        ecoModeState: ['Local', 'Unknown'],
        targetTemperatureSettings: ['Mobile app'],
        setPointScheduleSettings: ['Schedule learning'],
        structureMode: ['System/Utility']
    };

    for (const [traitKey, labels] of Object.entries(expectedLabels)) {
        const bucket = viewer.traitSnapshots[traitKey];
        assert.ok(bucket, `${traitKey} bucket should exist`);
        const actualLabels = host(bucket.entries.map(entry => entry.actorMethodLabel)).sort();
        assert.deepEqual(actualLabels, [...labels].sort(), `${traitKey} actor labels mismatch`);
    }

    // The ecoModeState bucket has two entries (DEVICE_A + DEVICE_B).
    assert.equal(viewer.traitSnapshots.ecoModeState.entries.length, 2);
});

/* ------------------------------------------------------------------ */
/* 11) Multi-entity trait snapshots (same traitKey, different entities) */
/* ------------------------------------------------------------------ */

test('two trait files for the same traitKey with different entity ids and log times retain both entries', async () => {
    const { createViewer } = createContext();
    const viewer = createViewer();

    await viewer.handleUploadFiles(makeFileList([
        makeFile('EcoModeStateTrait.jsonl', JSON.stringify({
            log_time: '2026-03-01T10:00:00',
            entity_resource_id: 'DEVICE_A',
            payload: { eco: { mode: 'manual-eco', away_mode: 'eco' } }
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' }),
        makeFile('EcoModeStateTrait.jsonl', JSON.stringify({
            log_time: '2026-03-02T10:00:00',
            entity_resource_id: 'DEVICE_B',
            payload: { eco: { mode: 'auto-eco', away_mode: 'auto' } }
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' })
    ]), 'file');
    await settle();

    const bucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(bucket, 'ecoModeState bucket should exist');
    assert.equal(bucket.entries.length, 2, 'both entity snapshots should be retained');

    // Both entity ids exposed on the bucket.
    assert.deepEqual(host(bucket.entityResourceIds).sort(), ['DEVICE_A', 'DEVICE_B']);

    // Latest = newest log_time (DEVICE_B, 2026-03-02).
    assert.ok(bucket.latest, 'latest snapshot should be selected');
    assert.equal(bucket.latest.entityResourceId, 'DEVICE_B');
    assert.equal(bucket.latest.logTime, '2026-03-02T10:00:00');

    // Flat traits reflect the latest snapshot.
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), { eco: { mode: 'auto-eco', away_mode: 'auto' } });
});

/* ------------------------------------------------------------------ */
/* 12) Empty payload + stale placeholder snapshots                     */
/* ------------------------------------------------------------------ */

test('empty {} payload and stale 2022 placeholder are flagged unavailable and absent from currentTraits', async () => {
    const { createViewer } = createContext();
    const viewer = createViewer();

    await viewer.handleUploadFiles(makeFileList([
        // Empty {} payload -> available:false, stale:true.
        makeFile('EcoModeStateTrait.jsonl', JSON.stringify({
            log_time: '2026-03-01T12:00:00',
            entity_resource_id: 'DEVICE_A',
            payload: {}
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' }),
        // Stale 2022 placeholder -> available:false, stale:true.
        makeFile('TargetTemperatureSettingsTrait.jsonl', JSON.stringify({
            log_time: '2022-06-15T08:30:00',
            entity_resource_id: 'DEVICE_A',
            payload: { heat: [{ setpoint_celsius: 20 }] }
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/TargetTemperatureSettingsTrait.jsonl' }),
        // Fresh trait -> available, populates currentTraits.
        makeFile('SetPointScheduleSettingsTrait.jsonl', traitFileContent(TRAIT_PAYLOADS.setPointScheduleSettings),
            { webkitRelativePath: 'Takeout/Takeout/Nest/SetPointScheduleSettingsTrait.jsonl' })
    ]), 'file');
    await settle();

    // Empty payload bucket.
    const emptyBucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(emptyBucket, 'empty-payload bucket should still be collected');
    assert.equal(emptyBucket.entries.length, 1);
    assert.equal(emptyBucket.entries[0].available, false);
    assert.equal(emptyBucket.entries[0].stale, true);
    assert.equal(emptyBucket.available, false);
    assert.equal(emptyBucket.stale, true);

    // Stale placeholder bucket.
    const staleBucket = viewer.traitSnapshots.targetTemperatureSettings;
    assert.ok(staleBucket, 'stale placeholder bucket should still be collected');
    assert.equal(staleBucket.entries.length, 1);
    assert.equal(staleBucket.entries[0].available, false);
    assert.equal(staleBucket.entries[0].stale, true);
    assert.equal(staleBucket.available, false);
    assert.equal(staleBucket.stale, true);

    // Neither empty nor stale trait appears in flat currentTraits.
    assert.equal(viewer.currentTraits.ecoModeState, undefined, 'empty payload must not populate currentTraits');
    assert.equal(viewer.currentTraits.targetTemperatureSettings, undefined, 'stale placeholder must not populate currentTraits');

    // Fresh trait still populates flat keys.
    assert.deepEqual(
        host(viewer.currentTraits.setPointScheduleSettings),
        TRAIT_PAYLOADS.setPointScheduleSettings
    );
});

/* ------------------------------------------------------------------ */
/* 12b) Historical real-format trait stays available (no Date.now()    */
/*      staleness); 2022-era placeholder cutoff still enforced         */
/* ------------------------------------------------------------------ */

test('older (historical) real-format trait snapshot stays available and populates currentTraits', async () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    // Synthesize a log_time clearly in the past relative to the current wall
    // clock (~2 years old) so the fixture does not rot as the clock advances.
    const oldYear = new Date().getUTCFullYear() - 2;
    const oldLogTime = oldYear + '-06-15T08:30:00';
    const oldEcoPayload = { eco: { mode: 'manual-eco', away_mode: 'eco' } };

    await viewer.handleUploadFiles(makeFileList([
        // Historical real-format trait: log_time ~2 years before now.
        makeFile('EcoModeStateTrait.jsonl', JSON.stringify({
            log_time: oldLogTime,
            entity_resource_id: 'DEVICE_A',
            payload: oldEcoPayload
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl' }),
        // Genuine 2022-era placeholder: must remain flagged stale/unavailable.
        makeFile('TargetTemperatureSettingsTrait.jsonl', JSON.stringify({
            log_time: '2022-06-15T08:30:00',
            entity_resource_id: 'DEVICE_A',
            payload: { heat: [{ setpoint_celsius: 20 }] }
        }), { webkitRelativePath: 'Takeout/Takeout/Nest/TargetTemperatureSettingsTrait.jsonl' })
    ]), 'file');
    await settle();

    // Historical trait: staleness must NOT be derived from Date.now().
    const bucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(bucket, 'ecoModeState bucket should exist');
    assert.equal(bucket.entries.length, 1);
    assert.equal(bucket.entries[0].available, true, 'historical trait entry should be available');
    assert.equal(bucket.entries[0].stale, false, 'historical trait entry must not be stale');
    assert.equal(bucket.available, true, 'historical trait bucket should be available');
    assert.equal(bucket.stale, false, 'historical trait bucket must not be stale');
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), oldEcoPayload,
        'historical trait payload should populate currentTraits');

    // Canonical 2022-era placeholder cutoff is preserved.
    const staleBucket = viewer.traitSnapshots.targetTemperatureSettings;
    assert.ok(staleBucket, '2022 placeholder bucket should still be collected');
    assert.equal(staleBucket.entries.length, 1);
    assert.equal(staleBucket.entries[0].available, false);
    assert.equal(staleBucket.entries[0].stale, true);
    assert.equal(staleBucket.available, false);
    assert.equal(staleBucket.stale, true);
    assert.equal(viewer.currentTraits.targetTemperatureSettings, undefined,
        '2022 placeholder must not populate currentTraits');

    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'historical trait upload should produce no console errors');
});

/* ------------------------------------------------------------------ */
/* 13) Message-center file populates userMessages                      */
/* ------------------------------------------------------------------ */

test('user/user_message_center.jsonl content populates viewer.userMessages', async () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    await viewer.handleUploadFiles(makeFileList([
        makeFile('user_message_center.jsonl', [
            JSON.stringify({ timestamp: '2026-03-01T09:00:00', key: 'filter_check', priority: 'high', params: { title: 'Check filter' } }),
            JSON.stringify({ timestamp: '2026-03-01T10:00:00', key: 'eco_summary', priority: 'low', params: { title: 'Eco summary' } })
        ].join('\n'), { webkitRelativePath: 'Takeout/Takeout/Nest/user/user_message_center.jsonl' })
    ]), 'file');
    await settle();

    assert.ok(Array.isArray(viewer.userMessages), 'userMessages should be an array');
    assert.equal(viewer.userMessages.length, 2);
    assert.equal(viewer.userMessages[0].key, 'filter_check');
    assert.equal(viewer.userMessages[1].key, 'eco_summary');

    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'message-center upload should produce no console errors');
});

/* ------------------------------------------------------------------ */
/* 14) Single-file runtime upload leaves trait state empty             */
/* ------------------------------------------------------------------ */

test('single-file runtime upload loads records with empty traitSnapshots and no currentTraits', async () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    await viewer.handleUploadFiles(makeFileList([
        makeFile('HvacRuntime.jsonl', [
            hvacLine('2026-03-01T08:00:00'),
            hvacLine('2026-03-01T09:00:00')
        ].join('\n'))
    ]), 'file');
    await waitForIdle(viewer);

    assert.equal(viewer.data.length, 2, 'runtime records should be loaded');
    assert.deepEqual(host(viewer.traitSnapshots), {}, 'traitSnapshots should be empty');
    assert.deepEqual(host(viewer.currentTraits), {}, 'currentTraits should be empty');
    assert.deepEqual(host(viewer.presenceEvents), [], 'presenceEvents should be empty');
    assert.deepEqual(host(viewer.userMessages), [], 'userMessages should be empty');
    assert.equal(viewer.parseStats.missingFieldsLines, 0);

    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'runtime-only upload should produce no console errors');
});

/* ------------------------------------------------------------------ */
/* 15) Directory-handle (File System Access API) uploads carry         */
/*      relative paths through classification and trait sourcePath     */
/* ------------------------------------------------------------------ */

/** Stub File System Access API file handle. */
function stubFileHandle(name, file) {
    return {
        kind: 'file',
        name,
        async getFile() { return file; }
    };
}

/** Stub File System Access API directory handle backed by a child list. */
function stubDirHandle(name, children) {
    return {
        kind: 'directory',
        name,
        async *values() {
            for (const child of children) {
                yield child;
            }
        }
    };
}

test('directory-handle upload keeps relative paths for same-named nested trait files and routes the demo runtime file', async () => {
    const { createViewer, logs, sandbox } = createContext();

    // Two same-named trait files in different nested folders, plus a
    // top-level demo runtime file.
    const ecoFileA = makeFile('EcoModeStateTrait.jsonl', JSON.stringify({
        log_time: '2026-03-01T12:00:00',
        entity_resource_id: 'DEVICE_A',
        payload: { eco: { mode: 'manual-eco', away_mode: 'eco' } }
    }));
    const ecoFileB = makeFile('EcoModeStateTrait.jsonl', JSON.stringify({
        log_time: '2026-03-02T12:00:00',
        entity_resource_id: 'DEVICE_B',
        payload: { eco: { mode: 'auto-eco', away_mode: 'auto' } }
    }));
    const runtimeFile = makeFile('HvacRuntime_demo.jsonl', [
        hvacLine('2026-03-01T08:00:00'),
        hvacLine('2026-03-01T09:00:00')
    ].join('\n'));

    const rootHandle = stubDirHandle('Takeout', [
        stubFileHandle('HvacRuntime_demo.jsonl', runtimeFile),
        stubDirHandle('nest', [
            stubDirHandle('trait', [
                stubDirHandle('hvac', [
                    stubFileHandle('EcoModeStateTrait.jsonl', ecoFileA)
                ])
            ])
        ]),
        stubDirHandle('leftover', [
            stubDirHandle('other', [
                stubFileHandle('EcoModeStateTrait.jsonl', ecoFileB)
            ])
        ])
    ]);

    // Drive the real showDirectoryPicker branch: stub the picker and invoke
    // the folder-label click handler registered by initializeEventListeners.
    // The harness document.querySelector returns a fresh stub per call, so
    // cache the folder-label stub BEFORE the viewer constructor registers
    // its click handler on it.
    sandbox.showDirectoryPicker = async () => rootHandle;
    const folderLabel = makeStubElement('label');
    const origQuerySelector = sandbox.document.querySelector;
    sandbox.document.querySelector = (selector) => (
        selector === 'label[for="folderInput"]' ? folderLabel : origQuerySelector.call(sandbox.document, selector)
    );

    const viewer = createViewer();
    folderLabel.dispatchEvent({ type: 'click', preventDefault() {} });

    await waitForIdle(viewer);
    await settle();

    // HVAC records parsed from the demo runtime file.
    assert.equal(viewer.data.length, 2, 'demo runtime records should be parsed');

    // Both same-named nested trait files ingested with distinct sourcePaths.
    const bucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(bucket, 'ecoModeState trait bucket should exist');
    assert.equal(bucket.entries.length, 2, 'both nested trait files should be retained');
    const sourcePaths = host(bucket.sourcePaths);
    assert.ok(sourcePaths.includes('Takeout/nest/trait/hvac/EcoModeStateTrait.jsonl'),
        `nested sourcePath missing: ${JSON.stringify(sourcePaths)}`);
    assert.ok(sourcePaths.includes('Takeout/leftover/other/EcoModeStateTrait.jsonl'),
        `nested sourcePath missing: ${JSON.stringify(sourcePaths)}`);
    assert.equal(new Set(sourcePaths).size, 2, 'sourcePaths must be distinct, not collapsed to one basename');

    // No bare-basename collapse anywhere in the bucket.
    for (const entry of bucket.entries) {
        assert.notEqual(entry.sourcePath, 'EcoModeStateTrait.jsonl',
            'sourcePath must not collapse to the bare basename');
    }

    // Latest snapshot reflects the newest log_time (DEVICE_B).
    assert.ok(bucket.latest, 'latest snapshot should be selected');
    assert.equal(bucket.latest.entityResourceId, 'DEVICE_B');

    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'directory-handle upload should produce no console errors');
});

test('readDirectoryHandleFiles attaches full relative paths including the root folder name', async () => {
    const { createViewer } = createContext();
    const viewer = createViewer();

    const fileA = makeFile('EcoModeStateTrait.jsonl', '{}');
    const fileB = makeFile('HvacRuntime_demo.jsonl', '{}');
    const rootHandle = stubDirHandle('Takeout', [
        stubFileHandle('HvacRuntime_demo.jsonl', fileB),
        stubDirHandle('nest', [
            stubDirHandle('trait', [
                stubFileHandle('EcoModeStateTrait.jsonl', fileA)
            ])
        ])
    ]);

    const files = await viewer.readDirectoryHandleFiles(rootHandle);
    assert.equal(files.length, 2);
    const labels = host(files.map(file => viewer.getUploadFileLabel(file)).sort());
    assert.deepEqual(labels, [
        'Takeout/HvacRuntime_demo.jsonl',
        'Takeout/nest/trait/EcoModeStateTrait.jsonl'
    ]);

    // Hidden-input webkitRelativePath still wins when present.
    const webkitFile = makeFile('EcoModeStateTrait.jsonl', '{}', {
        webkitRelativePath: 'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl'
    });
    assert.equal(
        viewer.getUploadFileLabel(webkitFile),
        'Takeout/Takeout/Nest/EcoModeStateTrait.jsonl'
    );

    // Plain single-file behavior unchanged.
    assert.equal(viewer.getUploadFileLabel(makeFile('HvacRuntime.jsonl', '{}')), 'HvacRuntime.jsonl');
});

/* ------------------------------------------------------------------ */
/* 16) Single prefixed trait file with multiple wrapped entity rows    */
/* ------------------------------------------------------------------ */

test('single prefixed trait file with two wrapped entity rows retains both entries, envelopes, and latest', async () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    // One prefixed trait file whose single JSONL text carries two wrapped
    // rows for two distinct synthetic entities. The older ENTITY_A row also
    // carries an extra envelope field (device_resource_id) that must survive
    // verbatim on the parsed entry.
    const olderRow = JSON.stringify({
        log_time: '2026-03-01T10:00:00',
        entity_resource_id: 'ENTITY_A',
        device_resource_id: 'DEVICE_A',
        payload: { eco: { mode: 'manual-eco', away_mode: 'eco' } }
    });
    const newerRow = JSON.stringify({
        log_time: '2026-03-05T10:00:00',
        entity_resource_id: 'ENTITY_B',
        payload: { eco: { mode: 'auto-eco', away_mode: 'auto' } }
    });

    await viewer.handleUploadFiles(makeFileList([
        makeFile('nest.trait.hvac.EcoModeStateTrait.jsonl', [olderRow, newerRow].join('\n'),
            { webkitRelativePath: 'Takeout/Takeout/Nest/nest.trait.hvac.EcoModeStateTrait.jsonl' })
    ]), 'file');
    await settle();

    const bucket = viewer.traitSnapshots.ecoModeState;
    assert.ok(bucket, 'ecoModeState trait bucket should exist');
    assert.equal(bucket.entries.length, 2, 'both wrapped entity rows should be retained');

    // Both entity ids exposed on the bucket.
    const entityIds = host(bucket.entityResourceIds);
    assert.ok(entityIds.includes('ENTITY_A'), `ENTITY_A missing from ${JSON.stringify(entityIds)}`);
    assert.ok(entityIds.includes('ENTITY_B'), `ENTITY_B missing from ${JSON.stringify(entityIds)}`);

    // Extra envelope fields survive verbatim on the matching entry.
    const entryA = bucket.entries.find(entry => entry.entityResourceId === 'ENTITY_A');
    assert.ok(entryA, 'ENTITY_A entry should be present');
    assert.equal(entryA.envelope.device_resource_id, 'DEVICE_A',
        'extra envelope field should be preserved on the parsed entry');

    // Latest = the newer row (ENTITY_B, 2026-03-05).
    assert.ok(bucket.latest, 'latest snapshot should be selected');
    assert.equal(bucket.latest.entityResourceId, 'ENTITY_B', 'newer row should win as latest');
    assert.equal(bucket.latest.logTime, '2026-03-05T10:00:00');

    // Flat traits reflect the newer payload.
    assert.deepEqual(host(viewer.currentTraits.ecoModeState), { eco: { mode: 'auto-eco', away_mode: 'auto' } });

    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'multi-row prefixed trait upload should produce no console errors');
});

/* ------------------------------------------------------------------ */
/* 17) Informational panels after a full Takeout upload                */
/* ------------------------------------------------------------------ */

test('full Takeout upload populates informational panels without console errors', async () => {
    const { createViewer, logs } = createContext();
    const viewer = createViewer();

    await viewer.handleUploadFiles(makeFileList(fullTakeoutFolderFiles()), 'folder');
    await waitForIdle(viewer);

    // All four informational panels are populated plain objects that survive
    // JSON round-tripping (serializable, DOM-free).
    const panelKeys = ['deviceHealthPanel', 'maintenancePanel', 'rcsPanel', 'utilityProgramPanel'];
    for (const key of panelKeys) {
        const panel = viewer[key];
        assert.ok(panel && typeof panel === 'object', `${key} should be populated`);
        assert.equal(Array.isArray(panel), false, `${key} should be a plain object, not an array`);
        const roundTripped = host(panel);
        assert.equal(typeof roundTripped, 'object');
        assert.equal(JSON.stringify(roundTripped), JSON.stringify(panel),
            `${key} should survive JSON round-tripping unchanged`);
        assert.ok(Object.keys(roundTripped).length > 0, `${key} should expose at least one field`);
    }

    // The upload path (derived extras delivery) refreshes the panels itself,
    // so no explicit refreshInformationalPanels() call is needed here.

    // Device-health coverage wording: missing data coverage, not a proven outage.
    const coverageText = typeof viewer.deviceHealthPanel.coverageNotice === 'string'
        ? viewer.deviceHealthPanel.coverageNotice
        : viewer.deviceHealthPanel.coverageNote;
    assert.equal(typeof coverageText, 'string', 'device health panel should expose coverage wording');
    assert.ok(coverageText.length > 0, 'coverage wording should be non-empty');
    assert.match(coverageText, /coverage/i, 'coverage wording should mention coverage');
    assert.match(coverageText, /not\b[^.]*outage/i,
        'coverage wording should explicitly negate a proven outage');

    // Maintenance panel limit note is a non-empty string.
    assert.equal(typeof viewer.maintenancePanel.messageCenterLimitNote, 'string');
    assert.ok(viewer.maintenancePanel.messageCenterLimitNote.trim().length > 0,
        'maintenancePanel.messageCenterLimitNote should be non-empty');

    // Trait-snapshot-only dataset: no sensor history, both charts unrendered.
    assert.equal(viewer.rcsPanel.snapshotOnly, true, 'rcsPanel should be snapshot-only');
    assert.equal(viewer.rcsPanel.hasSensorHistory, false, 'rcsPanel should report no sensor history');
    assert.equal(viewer.rcsChartPayload.rendered, false,
        'rcs chart payload should not render without sensor history');
    assert.equal(viewer.utilityProgramChartPayload.rendered, false,
        'utility program chart payload should not render without utility events');

    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'full Takeout upload should produce no console errors');
});

/* ------------------------------------------------------------------ */
/* 18) Backward-compatible restores and DOM-free panel models          */
/* ------------------------------------------------------------------ */

const PANEL_MODEL_KEYS = ['deviceHealthPanel', 'maintenancePanel', 'rcsPanel', 'utilityProgramPanel'];

function assertPanelModelsSerializable(viewer, contextLabel) {
    for (const key of PANEL_MODEL_KEYS) {
        const panel = viewer[key];
        assert.ok(panel && typeof panel === 'object', `${contextLabel}: ${key} should be populated`);
        assert.equal(Array.isArray(panel), false, `${contextLabel}: ${key} should be a plain object`);
        const roundTripped = host(panel);
        assert.equal(typeof roundTripped, 'object', `${contextLabel}: ${key} should be JSON-serializable`);
        assert.equal(JSON.stringify(roundTripped), JSON.stringify(panel),
            `${contextLabel}: ${key} should survive JSON round-tripping unchanged`);
        assert.ok(Object.keys(roundTripped).length > 0,
            `${contextLabel}: ${key} should expose at least one field`);
    }
}

test('legacy v2 payload with flat currentTraits keys restores and renders panels without errors', async () => {
    const ctx = createContext();
    const storageKey = 'nestViewer.uploadedData.v1';
    const flatTraits = {
        ecoModeState: { eco: { mode: 'manual-eco' } },
        targetTemperatureSettings: {
            heat: [{ time_zone: 'America/Los_Angeles', days_of_week: [1, 2, 3, 4, 5], setpoint_celsius: 20 }]
        }
    };

    // Legacy v2 envelope: flat currentTraits keys only, no traitSnapshots
    // extension (and therefore no userMessages/traitSnapshotVersion either).
    ctx.localStorage.setItem(storageKey, JSON.stringify({
        version: 2,
        savedAt: '2025-01-01T00:00:00.000Z',
        recordCount: 0,
        encoding: 'json',
        data: [],
        presenceEvents: [],
        currentTraits: flatTraits
    }));

    const { createViewer, logs } = ctx;
    const viewer = createViewer();
    await waitForRestoreIdle(viewer);

    // Restore completed with the flat trait keys intact.
    const restoredTraits = host(viewer.currentTraits);
    assert.deepEqual(restoredTraits.ecoModeState, flatTraits.ecoModeState,
        'flat ecoModeState should remain readable after restore');
    assert.deepEqual(restoredTraits.targetTemperatureSettings, flatTraits.targetTemperatureSettings,
        'flat targetTemperatureSettings should remain readable after restore');
    assert.deepEqual(restoredTraits, flatTraits,
        'restored currentTraits should contain exactly the seeded flat keys');

    // Never leak extension keys into currentTraits.
    for (const extensionKey of ['traitSnapshots', 'userMessages', 'traitSnapshotVersion']) {
        assert.ok(!(extensionKey in viewer.currentTraits),
            `extension key ${extensionKey} must not leak into currentTraits`);
    }

    // Metadata-only restore does not run the chart pipeline, so refresh the
    // informational panels explicitly and verify DOM-free model output.
    const panels = viewer.refreshInformationalPanels();
    assert.ok(panels && typeof panels === 'object', 'refreshInformationalPanels should return an object');
    for (const panelKey of ['deviceHealth', 'maintenance', 'rcs', 'utilityProgram']) {
        assert.ok(panelKey in panels, `refreshInformationalPanels should expose ${panelKey}`);
        const panel = panels[panelKey];
        assert.ok(panel && typeof panel === 'object', `${panelKey} panel model should be populated`);
        assert.equal(Array.isArray(panel), false, `${panelKey} panel model should be a plain object`);
    }
    assertPanelModelsSerializable(viewer, 'legacy v2 flat restore');

    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'legacy v2 flat restore should produce no console errors');
});

test('v1 payload migrates with deterministic empty-history panels', async () => {
    const ctx = createContext();
    const storageKey = 'nestViewer.uploadedData.v1';
    const text = [
        hvacLine('2025-08-01T08:00:00'),
        hvacLine('2025-08-01T09:00:00', { indoor_temp: 22.1 })
    ].join('\n');

    ctx.localStorage.setItem(storageKey, JSON.stringify({ version: 1, text }));

    const { createViewer, logs } = ctx;
    const viewer = createViewer();
    await waitForRestoreIdle(viewer);

    // v1 migration yields records with empty trait snapshot/currentTrait state.
    assert.equal(viewer.data.length, 2, 'v1 migration should yield two valid HVAC records');
    assert.deepEqual(host(viewer.traitSnapshots), {}, 'traitSnapshots should be {} after v1 migration');
    assert.deepEqual(host(viewer.currentTraits), {}, 'currentTraits should be {} after v1 migration');
    assert.equal(viewer.isProcessing, false);

    // refreshInformationalPanels must never throw and must return all four
    // panel keys; with no recorded history the panels report deterministic
    // empty-history placeholders and charts stay unrendered.
    let panels;
    assert.doesNotThrow(() => {
        panels = viewer.refreshInformationalPanels();
    }, 'refreshInformationalPanels should not throw after a v1 restore');
    assert.ok(panels && typeof panels === 'object', 'refreshInformationalPanels should return an object');
    for (const panelKey of ['deviceHealth', 'maintenance', 'rcs', 'utilityProgram']) {
        assert.ok(panelKey in panels, `refreshInformationalPanels should expose ${panelKey}`);
        const panel = panels[panelKey];
        assert.ok(panel && typeof panel === 'object', `${panelKey} panel model should be populated`);
        assert.equal(Array.isArray(panel), false, `${panelKey} panel model should be a plain object`);
    }

    assert.equal(viewer.rcsPanel.hasSensorHistory, false,
        'v1 migration has no sensor history');

    if (viewer.rcsChartPayload && typeof viewer.rcsChartPayload === 'object') {
        assert.equal(viewer.rcsChartPayload.rendered, false,
            'rcs chart payload should report rendered === false without sensor history');
    }
    if (viewer.utilityProgramChartPayload && typeof viewer.utilityProgramChartPayload === 'object') {
        assert.equal(viewer.utilityProgramChartPayload.rendered, false,
            'utility program chart payload should report rendered === false without utility events');
    }

    assertPanelModelsSerializable(viewer, 'v1 migration');

    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0, 'v1 migration restore should produce no console errors');
});

/* ------------------------------------------------------------------ */
/* 19) Associated sensor rows rendered into statusRcsAssociatedSensors */
/* ------------------------------------------------------------------ */

test('snapshot-only upload renders each associated sensor in statusRcsAssociatedSensors', async () => {
    const { createViewer, logs, document } = createContext();
    const viewer = createViewer();

    // RemoteSensorTemperaturetrait.jsonl suffix-matches the temperature trait
    // registry entry, so each entity row lands in the temperature bucket as a
    // single-timestamp snapshot (never seven-day sensor history).
    const remoteSensorTraitRow = (logTime, entityResourceId, payload) => JSON.stringify({
        log_time: logTime,
        entity_resource_id: entityResourceId,
        ...JSON.parse(traitFileContent(payload))
    });

    const files = fullTakeoutFolderFiles().concat([
        makeFile('RemoteSensorTemperaturetrait.jsonl',
            remoteSensorTraitRow('2026-03-01T08:00:00', 'sensor-bedroom-1', {
                temperature: 21.4,
                entityResourceId: 'sensor-bedroom-1',
                deviceName: 'Bedroom Sensor',
                name: 'Bedroom Sensor'
            }),
            { webkitRelativePath: 'Takeout/Takeout/Nest/trait/sensor-bedroom-1/RemoteSensorTemperaturetrait.jsonl' }),
        makeFile('RemoteSensorTemperaturetrait.jsonl',
            remoteSensorTraitRow('2026-03-01T08:05:00', 'sensor-kitchen-2', {
                temperature: 22.4,
                entityResourceId: 'sensor-kitchen-2',
                deviceName: 'Kitchen Sensor',
                name: 'Kitchen Sensor'
            }),
            { webkitRelativePath: 'Takeout/Takeout/Nest/trait/sensor-kitchen-2/RemoteSensorTemperaturetrait.jsonl' })
    ]);

    await viewer.handleUploadFiles(makeFileList(files), 'folder');
    await waitForIdle(viewer);

    const rcs = viewer.renderRcsPanel();
    assert.equal(rcs.snapshotOnly, true, 'upload with one snapshot per sensor should stay snapshot-only');
    assert.equal(rcs.hasSensorHistory, false, 'single snapshots must not count as sensor history');
    assert.equal(rcs.sensors.length, 2, 'both remote sensors should be associated');

    assert.equal(rcs.associatedSensorRows.length, 2,
        'associatedSensorRows should have one row per associated sensor');
    const labelTexts = rcs.associatedSensorRows.map(row => row.labelText);
    assert.notEqual(labelTexts[0], labelTexts[1],
        'the two sensor rows should have distinct labels');
    assert.match(labelTexts[0], /bedroom/i, 'first row should identify the bedroom sensor');
    assert.match(labelTexts[1], /kitchen/i, 'second row should identify the kitchen sensor');

    // The harness document stub element is populated via createElement/appendChild.
    const associatedEl = document.getElementById('statusRcsAssociatedSensors');
    const childTexts = Array.isArray(associatedEl.children)
        ? associatedEl.children.map(child => String(child.textContent || ''))
        : [];
    const renderedText = [String(associatedEl.textContent || '')].concat(childTexts).join('\n');
    assert.match(renderedText, /bedroom/i,
        `statusRcsAssociatedSensors should render the bedroom sensor, got: ${renderedText}`);
    assert.match(renderedText, /kitchen/i,
        `statusRcsAssociatedSensors should render the kitchen sensor, got: ${renderedText}`);
    assert.notEqual(renderedText.trim(), '2 associated sensors',
        'statusRcsAssociatedSensors must render sensor rows, not only a count');

    // Snapshot notice stays separate from the associated-sensor rows.
    const noticeEl = document.getElementById('statusRcsSnapshotNotice');
    const noticeText = String(noticeEl.textContent || '');
    assert.ok(noticeText.length > 0, 'statusRcsSnapshotNotice should carry the snapshot notice');
    assert.doesNotMatch(noticeText, /bedroom|kitchen|sensor-bedroom-1|sensor-kitchen-2/i,
        'snapshot notice must not contain associated sensor names');
    assert.ok(!renderedText.includes(rcs.snapshotNotice),
        'associated-sensor rows must not embed the full snapshot-notice sentence');
    assert.ok(!renderedText.includes(noticeText),
        'associated-sensor rows must not duplicate the snapshot notice');

    const consoleErrors = logs.filter(entry => entry.level === 'error');
    assert.equal(consoleErrors.length, 0,
        'snapshot-only associated-sensor upload should produce no console errors');
});
