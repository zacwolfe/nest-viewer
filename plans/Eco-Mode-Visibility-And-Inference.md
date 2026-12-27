# Eco-Mode, Takeout Signals, Chart Upgrades, and Missing Graph Designs

**Target repo:** `/Users/zacwolfe/code/nest-viewer` (Nest Data Viewer, vanilla JS + Chart.js + optional AI analysis)  
**Purpose:** Surface Eco-mode information and the broader useful state/event signals present in a Google Takeout export, use superior data sources where available, enrich existing charts with currently unused datapoints, and design additional graphs/panels that make HVAC, Eco, automation, and device behavior easier to monitor.

## 1. Takeout data sources and semantics

The implementation must support all five source groups below, recognizing real Takeout filenames with prefixes such as `nest.trait.hvac.` and retaining compatibility with simplified fixtures.

### 1.1 Historical state/event sources

#### `thermostats/<device>/YYYY/MM/HvacRuntime.jsonl`
15-minute interval history — the richest historical source. Beyond existing presence/target handling, it carries:

- Runtime/equipment durations:
  - `heating_time`, `cooling_time`, `fan_time`
  - `heat_mode_time`, `cool_mode_time`, `heatcool_mode_time`, `off_mode_time`
  - `aux_heat_time`, `emergency_heat_time`, `alt_heat1_time`, `alt_heat2_time`
  - `heat_stage1_time`, `heat_stage2_time`, `heat_stage3_time`
  - `cool_stage1_time`, `cool_stage2_time`, `cool_stage3_time`
  - `airwave_time`
- Targets and Eco/away behavior:
  - `heating_target`, `cooling_target`
  - `sched_heating_target`, `sched_cooling_target`
  - `away_heating_temp`, `away_cooling_temp`
  - `auto_away_time`, `manual_away_time`
- Environment:
  - `indoor_temp`, `indoor_humidity`, `outdoor_temp`, `outdoor_humidity`, `weather_temp`, `weather_humidity`
- Context:
  - `interval_start`, `interval_end`, `has_ob_wire`, `cool_capable`, `heat_capable`, `firmware_version`, `time_zone`, `postal_code`

There is no explicit per-interval Eco boolean or mode-transition event log; historical events are inferred from interval state/counter changes (quantized to 15 minutes).

#### `homeaway_history/structuremode.jsonl`
Exact `HOME`/`AWAY` transitions with:

- `time` (UTC without trailing `Z`)
- `structure_mode`
- `change_reason` (`ACTIVITY`, `EXTENDED_INACTIVITY`)
- `changed_by_device`, `changed_by_agent`

This is the **superior source for exact presence transition timestamps** in the overlapping recent window (~30 days); it does not cover the full multi-year runtime range.

### 1.2 Change provenance / actor sources

Trait snapshots include actor/time fields (`currentActorInfo`, `originatedBy`, `lastUpdatedBy`, `initiatedBy`, `ecoModeActor`, `hvacActor`) using enum methods such as:

- `HVAC_ACTOR_METHOD_LOCAL` — physical thermostat
- `HVAC_ACTOR_METHOD_IOS` — mobile app / user device
- `HVAC_ACTOR_METHOD_SCHEDULE_LEARNING` — schedule/learning automation
- `HVAC_ACTOR_METHOD_NOBODY` — automated/utility action

Key files:

- `nest.trait.hvac.TargetTemperatureSettingsTrait.jsonl` — current active targets, `setpointType`, last actor/time
- `nest.trait.hvac.SetPointScheduleSettingsTrait.jsonl` — current weekly schedule blocks with per-block actor/time
- `nest.trait.hvac.ScheduleHoldSettingsTrait.jsonl` / `ScheduleHoldTrait.jsonl` — hold setpoint, `initiatedBy`, `lastUpdatedBy`, `lastUserHoldDuration`, `endTime`
- `nest.trait.hvac.EcoModeStateTrait.jsonl` — explicit current Eco mode, actor, change reason, `log_time`
- `nest.trait.occupancy.StructureModeTrait.jsonl` — current structure mode, reason, effective time, occupancy activity/presence
- `nest.trait.occupancy.StructureGeofencingTrait.jsonl` — enhanced auto-away/geofencing status
- `geofence_info/deltaforce_bucket_data.jsonl` — fences, combined presence, device events snapshot

Important: these actor fields describe the **latest snapshot** unless tied to a matching `timeOfAction`/`log_time`. They must not be blindly attributed to every historical interval.

### 1.3 Other thermostat state/settings snapshots

Useful current-state/capability traits (single-record snapshots, not histories):

- `EcoModeSettingsTrait.jsonl` / `EcoModeTrait.jsonl` — configured Eco cooling/heating temperatures, `structureModeFollowEnabled`, current Eco target values
- `EcoModeStateTrait.jsonl` — current Eco mode/actor/reason
- `PreconditioningTrait.jsonl` / `PreconditioningSettingsTrait.jsonl` — current preconditioning state and settings
- `FanControlTrait.jsonl` / `FanControlSettingsTrait.jsonl` — current fan speed/state, duty-cycle schedule, timer/schedule settings
- `RemoteComfortSensingStateTrait.jsonl` / `RemoteComfortSensingSettingsTrait.jsonl` — active RCS sensor, selection schedule, failsafe status, sensor insights/data recency, associated sensors
- `nest.trait.sensor.TemperatureTrait.jsonl`, `HumidityTrait.jsonl`, `BatteryVoltageTrait.jsonl` and sensor device data — current sensor readings/health
- `FilterReminderTrait.jsonl` / `FilterReminderSettingsTrait.jsonl` — filter runtime, replacement-needed state, reminder level, last changed dates/threshold
- `SeasonalSavingsTrait.jsonl` / `SeasonalSavingsActionTrait.jsonl` / `SeasonalSavingsSettingsTrait.jsonl` — utility/seasonal-savings event metadata/state, schedule mode, actor, stop reason
- `DemandResponseTrait.jsonl` / `DemandResponseActionTrait.jsonl` / `UtilitySettingsTrait.jsonl` + `partner_programs/deltaforce_bucket_data.jsonl` — demand-response/utility program state/actions/enrollment metadata
- `HeatPumpControlTrait.jsonl` / `HeatPumpControlSettingsTrait.jsonl`, `EmergencyHeatSettingsTrait.jsonl`, `EquipmentSettingsTrait.jsonl`, `WiringTrait.jsonl`, `HvacControlTrait.jsonl`, `SafetyTemperatureTrait.jsonl` / `SafetyTemperatureSettingsTrait.jsonl`, `SafetyShutoffTrait.jsonl` / `SafetyShutoffSettingsTrait.jsonl` — equipment capabilities, heat-pump/emergency heat, lockouts, safety settings
- `AirwaveTrait.jsonl` / `AirwaveSettingsTrait.jsonl`, `SunblockTrait.jsonl` / `SunblockSettingsTrait.jsonl`, `LeafTrait.jsonl`, `DisplaySettingsTrait.jsonl`, `TemperatureLockSettingsTrait.jsonl`, `PowerManagementSettingsTrait.jsonl` — efficiency/display/lock/power settings
- `StructureModeSettingsTrait.jsonl`, `OccupancyInputSettingsTrait.jsonl`, `StructureLocationTrait.jsonl`, `TimezoneTrait.jsonl` — sleep schedule, occupancy inputs, location/timezone/DST offsets

### 1.4 Device health and connectivity snapshots

- `DeviceInfoTrait.jsonl` — `deviceState`, `softwareVersion`, `pairedAt`, radios, model/type
- `SoftwareUpdateTrait.jsonl` — `lastUpdateTime`
- `weave.trait.heartbeat.LivenessTrait.jsonl` — online/heartbeat status, status change times, max inactivity
- `WifiInterfaceTrait.jsonl` / `RadioSignalStrengthTrait.jsonl` — `isOnline`, RSSI, wifi interface
- `FirmwareTrait.jsonl` — firmware snapshot

These are point-in-time snapshots, not historical online-state logs. Data gaps in `HvacRuntime.jsonl` can supplement an inferred gap/availability timeline, but must be labeled as data coverage rather than proven device outages.

### 1.5 App notifications / maintenance messages

`user/user_message_center.jsonl` contains user-visible messages such as filter reminders (`air_filter_reminder`) and promotional notices with timestamp, `key`, `priority`, `read`, `dismissed`, and parameters. Useful for maintenance context and notification timeline markers, but noisy and not a complete thermostat event log.

### 1.6 Parsing cautions

- Takeout JSONL lines are frequently double-encoded and/or use doubled-quote escaping; use `decodeJsonLine()` robustly.
- Real trait filenames are prefixed (`nest.trait.hvac.EcoModeStateTrait.jsonl`, etc.); `classifyTakeoutFile()` must recognize by suffix, not only exact simplified basename.
- Multiple trait files/entities may exist; collect all snapshots and choose/annotate latest by `log_time` (or trait-specific timestamp), preserving entity/device/resource ids.
- Ignore or mark unavailable traits with empty `{}` payloads or stale 2022 placeholder timestamps; do not present them as live/current truth without provenance.
- Preserve outer envelope metadata (`log_time`, `entity_resource_id`, source path) alongside the unwrapped payload.

## 2. Goals

1. Parse and expose all five source groups when present in the selected dataset, with explicit availability/source provenance.
2. Surface explicit Eco mode (current state, actor, reason, configured/current Eco targets) plus historical Eco/away behavior inferred from runtime counters and refined with exact `structuremode` transitions.
3. Upgrade existing charts wherever a superior source exists (exact `structuremode` transitions over quantized away counters; historical schedule/runtime targets vs current snapshot provenance; per-event actor attribution instead of blanket snapshot actor).
4. Augment existing charts with currently unused datapoints from `HvacRuntime`, trait snapshots, and notification/maintenance sources.
5. Add new graph/panel designs for high-value missing views: automation/actor timeline, equipment stage/aux/fan timeline, comfort/Eco/preconditioning, device health/data quality, remote comfort sensing, utility/seasonal-savings events, and maintenance.
6. Keep `HvacRuntime_demo.jsonl`, single-file uploads, legacy trait filenames, v1/v2 persistence, and existing charts/tests working.

## 3. Data model and pure helpers

Extend `presenceUtils.js` (or add a sibling dual-export helper module such as `takeoutUtils.js` loaded before `app.js`) with pure Node-testable helpers.

### 3.1 Unified trait registry and parser

- Add suffix-based trait classification table covering all real prefixed names and legacy simplified names.
- Add `parseTraitSnapshotWithMeta(text)` returning:

```js
{
  traitKey: "ecoModeState",
  sourcePath: "...",
  available: true,
  logTime: "2026-12-25T06:09:18",
  entityResourceId: "DEVICE_...",
  payload: { ...unwrapped... },
  actor: { method, timeOfAction, ... } | null,
  stale: false
}
```

- Keep `parseTraitSnapshot()` behavior backward compatible for existing callers/tests; new code uses the metadata-preserving parser.
- Add a normalized `traitSnapshots` map on viewer state (persisted under `currentTraits` or a versioned extension) while preserving existing flat keys such as `currentTraits.ecoModeState`, `targetTemperatureSettings`, `setPointScheduleSettings`, `structureMode` so old fixtures/payloads remain readable.
- Normalize actor methods to display labels while keeping raw enum values.

### 3.2 Eco snapshot normalization

Return a normalized Eco snapshot:

```js
{
  available: true,
  rawMode: "ECO_MODE_INACTIVE",
  active: false,              // null if unknown
  displayState: "Inactive",   // "Active" | "Inactive" | "Unknown"
  actorMethod: "HVAC_ACTOR_METHOD_SCHEDULE_LEARNING",
  actorLabel: "Schedule learning",
  actorTimeOfAction: "2026-12-25T06:09:16Z",
  changeReason: "ECO_MODE_CHANGE_REASON_OCCUPANCY",
  changeReasonLabel: "Occupancy",
  logTime: "2026-12-25T06:09:18",
  entityResourceId: "DEVICE_...",
  source: "ecoModeStateTrait"
}
```

Also parse `EcoModeSettingsTrait`/`EcoModeTrait` into configured/current Eco cools/heats and `structureModeFollowEnabled`.

### 3.3 Historical Eco/away and exact-transition helper

Add `summarizeEcoMode(records, presenceEvents, traitSnapshots, options)` and related helpers:

- Prefer exact `structuremode` transitions for HOME/AWAY state and exact transition/spans within their covered window (clip to active range).
- Fall back to `HvacRuntime` away counters (`manual_away_time`, `auto_away_time`) outside exact coverage; retain current shared coverage model and selected-range clipping.
- Preserve separate manual vs auto away/Eco totals, percentages, episodes, durations, away setpoints.
- Explicit Eco snapshot is authoritative only for current Eco state; mark historical Eco as inferred unless exact events exist.
- Include Eco settings from `EcoModeSettingsTrait` / `EcoModeTrait`.
- Availability flags: `explicitEcoSnapshot`, `ecoModeSettings`, `runtimeAwayCounters`, `exactStructuremodeHistory`, `geofenceStatus`.

### 3.4 Equipment/mode transition helper

Add `summarizeEquipmentState(records, options)` deriving per-interval/per-window:

- heating vs cooling vs off time
- stage 1/2/3 heating and cooling time
- `aux_heat_time`, `emergency_heat_time`, `alt_heat1/2_time`, `fan_time`, `airwave_time`
- mode switches between heat/cool/heatcool/off, fan-only, aux/emergency heat intervals
- short-cycle / run-length metrics where intervals are contiguous (with configurable gap tolerance)
- data gaps/coverage availability

### 3.5 Trait actor/event helper

Add `extractTraitEvents(traitSnapshots)`:

- Emit a **snapshot event** only at its actual recorded timestamp (`timeOfAction`, `structureModeEffectiveTime`, `lastUpdateTime`, `log_time`, etc.).
- Label provenance explicitly: `explicit_snapshot` vs `inferred_runtime` vs `exact_structuremode`.
- Map actor methods to labels: Local, Mobile app, Schedule learning, System/Utility, Unknown.
- Do not spread one snapshot across history; current-state-only traits render in status cards/panels, not historical markers.

### 3.6 Device health/coverage helper

Add `summarizeDeviceHealth(records, traitSnapshots, messageCenter)`:

- Data coverage: expected interval cadence vs missing gaps from `HvacRuntime` (record interval spacing / interval_end holes).
- Current snapshots: device state, software version/update time, liveness/online status, wifi/RSSI, firmware, battery.
- Filter maintenance: `filterRuntime` vs threshold, replacement needed/level, last changed dates, message-center filter reminders.
- Warnings for absent/stale traits or sparse data ranges.

## 4. Existing chart upgrades and augmentations

The principle: **historical runtime/event data remains authoritative for history; trait snapshots provide current/latest provenance and settings; exact structuremode overrides quantized presence boundaries where available.**

### 4.1 Temperature Analysis chart (`temperatureChart`)

Existing data: runtime indoor/outdoor temp, active targets, scheduled targets, presence shading/markers, hot threshold.

Upgrade/augment:

- Use exact `structuremode` transitions (not only 15-minute away-counter spans) to drive presence shading boundaries within exact-history coverage; fall back to runtime-derived spans outside. Label inferred vs exact.
- Add Eco-mode context:
  - Eco/away shading distinct from ordinary away or annotate Eco snapshot/state change at `log_time`.
  - Optional dashed Eco threshold lines from `EcoModeSettingsTrait`/`EcoModeTrait` (configured/current Eco cool/heat), toggleable so chart is not cluttered.
  - Current active target snapshot marker at `TargetTemperatureSettingsTrait.timeOfAction` (only when timestamp lies in selected range; labeled “latest snapshot event”).
- Add optional indoor/outdoor comfort band / Leaf threshold overlays from `LeafTrait` if available.
- Add current remote sensor temperature snapshot as a labeled point/marker at its timestamp only (do not fabricate history).

### 4.2 Target vs Actual chart (`targetChart`)

Existing data: runtime active/scheduled targets, target step lines, setpoint markers, presence shading, tooltip presence state.

Upgrade/augment:

- Historical scheduled baseline stays from `HvacRuntime.sched_*_target` (superior historical source); do **not** replace historical schedule with current trait snapshot.
- Add current weekly schedule profile/overlay from `SetPointScheduleSettingsTrait` only as a clearly labeled “current schedule (latest snapshot)” optional layer.
- Add current hold/override context from `ScheduleHoldSettingsTrait`/`ScheduleHoldTrait` when its time is relevant; show hold target/initiatedBy/lastUpdatedBy in detail panel/tooltips.
- Add Eco target lines/overlays from `EcoModeSettingsTrait`/`EcoModeTrait` and away targets from runtime; distinguish away/Eco vs schedule vs manual hold.
- Upgrade event provenance: attach `TargetTemperatureSettingsTrait`/schedule/hold actor only to the matching latest timestamp (`timeOfAction` within tolerance); historical events remain classified from runtime with explicit inferred/manual/scheduled/away/Eco/system labels. Never apply the current actor to every historical event.
- Add current preconditioning state snapshot (`PreconditioningTrait`) as a labeled status annotation if its timestamp falls in range.

### 4.3 Humidity Analysis chart (`humidityChart`)

Existing data: indoor/outdoor humidity.

Augment:

- Add `weather_humidity` series from `HvacRuntime` when present.
- Add indoor–outdoor humidity delta or dew-point/comfort shading if useful (derived from existing fields).
- Add presence/Eco shading and target/Eco/away context where relevant.
- Add labeled current remote sensor humidity snapshot(s) if sensor traits are available.

### 4.4 HVAC Runtime chart (`runtimeChart`)

Existing data: heating/cooling runtime totals by aggregation.

Upgrade/augment:

- Keep heating/cooling totals, but add toggleable breakdown datasets from unused `HvacRuntime` fields:
  - heat stages 1/2/3, cool stages 1/2/3
  - `aux_heat_time`, `emergency_heat_time`, `alt_heat1/2_time`
  - `fan_time`, `airwave_time`, `off_mode_time`
  - `heat_mode_time`, `cool_mode_time`, `heatcool_mode_time`
- Show Eco/away shading/overlay.
- Add actor/automation event markers for matching timestamps (schedule hold, utility seasonal savings, Eco mode snapshot, preconditioning snapshot, app notifications) using a consistent legend.
- Add current equipment/fan/heat-pump status context in chart notes/detail panel from traits (`FanControlTrait`/Settings, `HeatPumpControlTrait`, `EquipmentSettingsTrait`, `EmergencyHeatSettingsTrait`, `PowerManagementSettingsTrait`).

### 4.5 Outdoor Temperature vs HVAC Runtime correlation chart (`correlationChart`)

Existing data: outdoor temp vs runtime aggregation.

Augment:

- Add cooling/heating split and optional stage/aux/fan/Airwave series (not just total runtime).
- Add outdoor humidity/weather data to a secondary tooltip or optional axis; avoid overcrowding by default.
- Add Eco/away shading and utility/seasonal-savings/Eco/preconditioning event markers.
- Add comfort/target-delta context if useful (outdoor vs indoor delta vs runtime).

### 4.6 Presence / Away chart (`presenceChart`)

Existing data: Home/Auto-Away/Manual-Away buckets and structuremode exact transition markers.

Upgrade/augment:

- **Superior presence spans:** when `structuremode.jsonl` events exist, use exact transition timestamps to define HOME/AWAY spans in their covered range rather than only 15-minute counter interpolation; clip to active filter; show explicit note for mixed exact/inferred regions.
- Keep exact markers; label marker tooltips with `change_reason` and source.
- Add explicit Eco snapshot annotation/panel; historical Eco/away buckets remain inferred from runtime counters where exact Eco history is unavailable.
- Add configured Eco temperatures and current Eco state detail rows; do not imply historical Eco state from the current snapshot.
- Optionally overlay geofencing/enhanced auto-away enabled/disabled status and occupancy activity/presence current snapshot.

### 4.7 Setpoint events table and Presence/Setpoint event table

Augment columns/details and provenance:

- Source/provenance column: `exact structuremode`, `runtime inferred`, `trait snapshot (latest)`, `utility/seasonal savings`, `app notification`.
- Actor/method column when timestamp matches trait actor; actor label (`Local`, `iOS`, `Schedule learning`, `Nobody/Utility`).
- Hold/schedule/Eco context (`ScheduleHoldSettingsTrait`, `EcoModeSettingsTrait`, `SetPointScheduleSettingsTrait`) only when applicable to that event/time; current snapshot rows clearly marked.
- Add RCS active sensor / remote sensor context columns when data exists.
- Filter exact vs inferred rows consistently with active range and visible chart domain.

### 4.8 Presence stats card and existing status panels

Augment:

- Explicit Eco state badge/actor/reason/timestamp.
- Configured/current Eco cool/heat targets in active unit.
- Explicit-vs-derived Eco/away availability labels.
- Current structure mode/reason, geofencing status, RCS active sensor/status, preconditioning state, fan state, filter reminder status where available.
- Distinguish “latest snapshot” from “selected range history.”

## 5. New graphs and panels

### 5.1 Automation / Actor Timeline (new chart: `automationTimelineChart`)

**Purpose:** Show when changes were manual vs automated and what caused them.

- **Sources:** exact `structuremode` events, `EcoModeStateTrait`, `TargetTemperatureSettingsTrait`, `SetPointScheduleSettingsTrait`, `ScheduleHoldSettingsTrait`, `SeasonalSavingsActionTrait`/`SeasonalSavingsTrait`, `DemandResponseActionTrait`, `PreconditioningTrait`, `FanControlTrait`, `StructureModeTrait` (`structureModeEffectiveTime`), `user_message_center.jsonl` reminders.
- **Visual:** horizontal event lanes or marker rows by category (Presence, Eco, Setpoint/Schedule/Hold, Utility/Seasonal Savings, Preconditioning/Fan, Notifications), colored by actor (Local, Mobile, Schedule learning, System/Utility, Unknown).
- **Provenance:** trait-derived markers only at recorded `timeOfAction`/`log_time`/snapshot times; inferred runtime events labeled dashed. Empty timeline state when no event timestamps exist.
- **Why useful:** explains “why did the setpoint/Eco state change?” at a glance and distinguishes human vs schedule/utility actions.

### 5.2 Comfort, Eco Setback & Preconditioning chart (new chart: `comfortEcoChart`)

**Purpose:** Understand comfort impact of Eco/away, schedule changes, and preconditioning/recovery.

- **Sources:** runtime indoor/outdoor temp, active targets, scheduled targets, away/Eco targets, `auto_away_time`/`manual_away_time`, `PreconditioningTrait`/Settings, `EcoModeSettingsTrait`/`EcoModeTrait`, `TargetTemperatureSettingsTrait`, exact structuremode transitions, RCS sensor temperature snapshots when available.
- **Visual:** indoor temp vs home scheduled target vs Eco/away target; shaded home vs Eco/away regions; comfort deviation band/line; markers for schedule/hold/Eco/preconditioning events. Optional home vs away comfort summary panel.
- **Provenance:** historical target/Eco behavior inferred from runtime; current trait settings shown as reference lines labeled latest snapshot.

### 5.3 Equipment Stage, Aux/Emergency & Airwave chart (new chart: `equipmentStageChart`)

**Purpose:** Show how the HVAC actually runs, not just total runtime.

- **Sources:** runtime stage/aux/emergency/alt/heatcool/off/fan/Airwave counters, `EquipmentSettingsTrait`, `WiringTrait`, `HeatPumpControlTrait`/Settings, `EmergencyHeatSettingsTrait`, `FanControlTrait`/Settings, `AirwaveTrait`/Settings, `SunblockTrait`, `PowerManagementSettingsTrait`.
- **Visual:** stacked/area timeline of heating/cooling stages, aux/emergency/alt heat, fan/Airwave, off time; toggle between “aggregate totals,” “stage breakdown,” and “mode timeline”; overlay outdoor temp/Delta T for load context.
- **Diagnostics:** derive short-cycling/run-length stats from contiguous runtime intervals; show current lockout/equipment snapshot state in a side note.
- **Why useful:** reveals auxiliary heat reliance, Airwave fan-only behavior, multi-stage usage, and equipment cycling that total runtime alone hides.

### 5.4 Device Health, Connectivity & Data Quality panel/graph (new: `deviceHealthSection`)

**Purpose:** Distinguish missing data / connectivity / update issues from HVAC behavior.

- **Sources:** `HvacRuntime` interval coverage/gaps, `DeviceInfoTrait`, `SoftwareUpdateTrait`, `FirmwareTrait`, `LivenessTrait`, `WifiInterfaceTrait`, `RadioSignalStrengthTrait`, `sensor.BatteryVoltageTrait`, `FilterReminderTrait`/Settings, `user_message_center.jsonl` (`air_filter_reminder`), current trait staleness.
- **Visual:** data-gap timeline derived from missing/irregular 15-minute intervals; current status cards for online/liveness, RSSI, device state, software version/update time, firmware; maintenance progress bar for filter runtime vs threshold/last changed; notices for stale/empty traits.
- **Provenance:** gap timeline labeled as missing data coverage, not proven outage; online/RSSI/firmware status labeled snapshot-only unless multiple snapshots exist.

### 5.5 Remote Comfort Sensing / Multi-Sensor panel (new: `rcsSection`, conditional graph when sensor data exists)

**Purpose:** Explain which sensor drives temperature control and whether sensors are healthy.

- **Sources:** `RemoteComfortSensingStateTrait`/Settings, associated sensor device data, sensor Temperature/Humidity/Battery traits, `StructureLocationTrait`/`LocatedAnnotationsTrait` room labels, `StructureModeTrait`/Settings.
- **Visual:** when historical sensor records exist, multi-series temperature/humidity chart plus active-sensor band timeline; otherwise snapshot comparison cards/table showing each sensor’s current temperature/humidity/battery/status/recency/insights and active RCS selection/schedule/failsafe.
- **Provenance:** clearly state snapshot-only when only trait snapshots are present; never imply historical sensor curves from single values.

### 5.6 Utility, Seasonal Savings & Demand Response timeline (new: `utilityProgramSection` / `utilityProgramChart`)

**Purpose:** Separate utility/program-driven changes from user schedule/manual changes.

- **Sources:** `SeasonalSavingsTrait`, `SeasonalSavingsActionTrait`, `SeasonalSavingsSettingsTrait`, `DemandResponseTrait`/Action, `UtilitySettingsTrait`, `partner_programs/deltaforce_bucket_data.jsonl`, related runtime stage/behavior during event periods.
- **Visual:** timeline markers/bands for seasonal savings/DR events (`eventGuid`, state, scheduleMode, stopReason, actor, partner), with runtime/target context during active windows; card for current program enrollment/settings and `HVAC_ACTOR_METHOD_NOBODY` events.
- **Why useful:** explains automated cloud/utility interventions that can look like thermostat faults or unusual runtime/setpoints.

### 5.7 Maintenance & Hardware panel (can live inside Device Health section)

- Filter runtime vs replacement threshold, replacement needed/reminder level, `filterChangedDate`/`filterChangedSetDate`, filter reminder messages.
- Software update time, device paired/configured state, battery status, liveness/connectivity snapshots.
- If multiple snapshots/history become available, render trends; otherwise show current status plus timestamp/provenance.

## 6. Persistence, merging, and filtering behavior

- Persist parsed trait snapshots (with source metadata) in v2 `currentTraits` while preserving old flat trait keys for compatibility and v1 migration.
- Replace-mode upload resets prior trait snapshots/current metadata; merge-mode updates matching trait keys using existing merge rules and preserves source availability.
- Metadata-only trait/takeout uploads should show status panels and empty-history states without errors.
- Filter/date-range changes update:
  - historical charts/events from runtime and exact structuremode,
  - current snapshot panels/annotations remain clearly labeled as latest snapshot, with marker omitted if snapshot timestamp is outside selected range.
- Unit toggles convert all displayed temperatures/setpoint values once at render time; raw Celsius remains canonical.

## 7. Files likely affected

- `presenceUtils.js` (or new `takeoutUtils.js`)
  - trait suffix classifier, metadata-preserving parser, actor normalization, Eco/equipment/health/event helpers.
- `app.js`
  - trait ingestion, state/persistence, upgraded chart plugins/data, new charts/panels, event table/provenance, filter/unit handling, AI summary inputs.
- `index.html`
  - new chart/panel markup, toggles/legends, responsive styles, provenance notes.
- `dataWorker.js` if needed for additional runtime fields/aggregations used by charts.
- `ai/summarizers/summarizeHVACData.js`
  - Eco/away, automation/actors, equipment/stage, device/data quality, filter maintenance, utility events, exact-vs-inferred availability.
- `ai/prompts/buildHVACAnalysisPrompt.js`
  - instructions for Eco/away semantics, actor provenance, snapshot-vs-history caveats, utility/automated events, device data gaps, remote sensing.
- Tests:
  - `test/presenceUtils.test.js`
  - `test/appPresenceVisualization.test.js`
  - `test/appChartPayload.test.js`
  - `test/appTakeoutRouting.test.js`
  - `test/appDatasetReplaceState.test.js`
  - `test/summarizeHVACData.test.js`
  - `test/prompts.test.js`
  - new tests for trait parser, chart upgrades, new graph helpers.

## 8. Implementation phases

1. **Parser and trait registry**
   - Suffix-based recognition for all prefixed Takeout trait names; preserve envelope metadata; normalize actor labels/enums; tests with actual double-encoded shapes and empty/stale traits.
2. **Pure data helpers**
   - Eco snapshot/summary, exact-vs-inferred presence spans, equipment modes/stages, trait event extraction, device health/gap/filter helpers, utility event extraction.
3. **Existing chart upgrades**
   - Temperature/Target/Presence/Humidity/Runtime/Correlation data + overlay/provenance changes; event tables/status cards; Eco controls/status.
4. **New charts/panels**
   - Automation/Actor timeline, Comfort/Eco/Preconditioning, Equipment Stage/Aux, Device Health/Data Quality, RCS panel, Utility program section, Maintenance.
5. **AI summary/prompt integration**
   - Include new sections with explicit provenance/availability caveats and Eco/away semantics.
6. **Regression + browser verification**
   - `node --check` touched JS; full `npm test`; desktop/mobile browser smoke with demo, partial Takeout (HVAC + structuremode + traits), trait-only, and empty/no-Eco datasets.

## 9. Acceptance criteria

- [ ] All five source groups are recognized, parsed, and available with explicit provenance/availability.
- [ ] Prefixed real Takeout trait filenames work; legacy simplified names still work; malformed/empty/stale traits do not throw or mislead.
- [ ] Explicit Eco snapshot displays state/actor/reason/log time/config/current Eco targets; historical Eco/away totals/setpoints/transitions display when available with exact-vs-inferred labels.
- [ ] Presence charts/stats use exact structuremode transitions as the superior boundary source when available and fall back to runtime counters outside coverage.
- [ ] Target/setpoint actor attribution only applies to matching snapshot timestamps; historical events retain inferred/manual/scheduled/away/Eco/system provenance.
- [ ] Existing charts are augmented with unused runtime fields (fan/Airwave/stage/aux/emergency/off/weather humidity) and trait context without regressing default rendering or demo compatibility.
- [ ] New Automation/Actor timeline, Comfort/Eco/Preconditioning, Equipment Stage, Device Health/Data Quality, RCS, Utility/Seasonal Savings, and Maintenance views are implemented with empty/partial-data states.
- [ ] Trait snapshots persist/restore/merge/reset correctly; v1/v2 migration and single-file/demo behavior remain green.
- [ ] AI summary/prompt uses new context only when available, distinguishes exact history from latest snapshots, and preserves away/Eco comfort judgment rules.
- [ ] Full test suite passes and browser verification shows correct desktop/mobile rendering with no console errors.
