/*
 * presenceUtils.js — plain browser script (no ESM).
 * Exposes PresenceUtils on globalThis and module.exports (Node).
 */
(function () {
  'use strict';

  var utils = {};

  // Decode a single JSONL line, handling Nest's double-encoding styles.
  // Returns the parsed object, or null when blank/unparseable (never throws).
  utils.decodeJsonLine = function (line) {
    if (typeof line !== 'string') return null;
    var trimmed = line.trim();
    if (!trimmed) return null;

    // Strip a single pair of surrounding double quotes and unescape "" -> "
    // (mirrors app.js parseJSONL()).
    var candidate = trimmed.replace(/^"(.*)"$/, '$1').replace(/""/g, '"');

    try {
      return JSON.parse(candidate);
    } catch (e) {
      // Retry: genuinely double-encoded JSON strings.
      try {
        return JSON.parse(JSON.parse(candidate));
      } catch (e2) {
        return null;
      }
    }
  };

  // Parse homeaway_history/structuremode.jsonl-style text into
  // { timestampMs, timestamp, structureMode, changeReason } records.
  // `time` is UTC without trailing Z; parse as UTC unless an offset is present.
  // Skips records with NaN timestampMs or missing structureMode.
  // Returns records sorted ascending by timestampMs.
  utils.parsePresenceEvents = function (text) {
    if (typeof text !== 'string') return [];
    var lines = text.split(/\r?\n/);
    var events = [];

    for (var i = 0; i < lines.length; i++) {
      var record = utils.decodeJsonLine(lines[i]);
      if (!record || typeof record !== 'object') continue;

      var time = record.time;
      if (typeof time !== 'string' || !time) continue;

      // Parse as UTC when no trailing Z; do not double-append if an offset exists.
      var normalized = time.endsWith('Z') ? time : time + 'Z';
      var timestampMs = new Date(normalized).getTime();
      if (isNaN(timestampMs)) continue;

      var structureMode = record.structure_mode;
      if (structureMode === undefined || structureMode === null) {
        structureMode = record.structureMode;
      }
      if (structureMode === undefined || structureMode === null) {
        structureMode = record.mode;
      }
      if (structureMode === undefined || structureMode === null) continue;

      var changeReason = record.change_reason;
      if (changeReason === undefined || changeReason === null) {
        changeReason = record.changeReason;
      }
      if (changeReason === undefined || changeReason === null) {
        changeReason = record.reason;
      }

      events.push({
        timestampMs: timestampMs,
        timestamp: time,
        structureMode: structureMode,
        changeReason: changeReason
      });
    }

    events.sort(function (a, b) { return a.timestampMs - b.timestampMs; });
    return events;
  };

  // Parse a trait snapshot file: unwrap payload/value wrappers repeatedly
  // and return the innermost object (last non-empty line if multiple).
  // Returns null when nothing parseable is found. Never throws.
  utils.parseTraitSnapshot = function (text) {
    if (typeof text !== 'string') return null;
    var lines = text.split(/\r?\n/);
    var result = null;

    for (var i = 0; i < lines.length; i++) {
      var parsed = utils.decodeJsonLine(lines[i]);
      if (!parsed || typeof parsed !== 'object') continue;

      // Unwrap payload/value wrappers while the wrapped value is an object.
      var node = parsed;
      var changed = true;
      while (changed) {
        changed = false;
        if (node.payload && typeof node.payload === 'object') {
          node = node.payload;
          changed = true;
        }
        if (node.value && typeof node.value === 'object') {
          node = node.value;
          changed = true;
        }
      }

      result = node;
    }

    return result;
  };

  // Merge two presence-event arrays, deduping by
  // `${timestampMs}|${structureMode}|${changeReason}` (case-normalized).
  // Keeps the first-seen record on conflict. Returns sorted ascending by timestampMs.
  utils.mergePresenceEvents = function (existing, incoming) {
    var seen = Object.create(null);
    var merged = [];

    function addAll(arr) {
      if (!Array.isArray(arr)) return;
      for (var i = 0; i < arr.length; i++) {
        var rec = arr[i];
        if (!rec || typeof rec !== 'object') continue;

        var ts = rec.timestampMs;
        var sm = rec.structureMode;
        var cr = rec.changeReason;

        var key = (ts === undefined || ts === null ? '' : String(ts)) +
          '|' + (sm === undefined || sm === null ? '' : String(sm).toLowerCase()) +
          '|' + (cr === undefined || cr === null ? '' : String(cr).toLowerCase());

        if (seen[key]) continue;
        seen[key] = true;
        merged.push(rec);
      }
    }

    addAll(existing);
    addAll(incoming);

    merged.sort(function (a, b) {
      var at = a.timestampMs;
      var bt = b.timestampMs;
      // Records missing timestampMs sort to the end, stably by insertion order.
      if (at === undefined || at === null || isNaN(at)) return 1;
      if (bt === undefined || bt === null || isNaN(bt)) return -1;
      return at - bt;
    });

    return merged;
  };

  // Classify a single record's presence state. Precedence is manual > auto
  // > home: 'manual-away' when manual_away_time is a finite non-zero number,
  // else 'auto-away' when auto_away_time is a finite non-zero number, else
  // 'home'. Non-object input and missing/zero/NaN/non-numeric counters all
  // resolve to 'home'. Never throws.
  utils.presenceStateFromRecord = function (record) {
    if (!record || typeof record !== 'object') return 'home';

    function awayActive(value) {
      return typeof value === 'number' && isFinite(value) && value !== 0;
    }

    if (awayActive(record.manual_away_time)) return 'manual-away';
    if (awayActive(record.auto_away_time)) return 'auto-away';
    return 'home';
  };

  // Derive setpoint-change events from parsed HVAC records.
  // Each record may carry `timestamp` (Date/number/string) or `interval_start`,
  // plus heating_target/cooling_target/indoor_temp and optional away/schedule
  // fields. Returns events { timestamp, field, from, to, delta, source,
  // presenceAtEvent, indoorTemp } sorted by timestamp. Never throws.
  utils.deriveSetpointEvents = function (records, options) {
    if (!Array.isArray(records)) return [];
    options = options || {};
    var minDelta = typeof options.minDelta === 'number' && isFinite(options.minDelta)
      ? options.minDelta
      : 0;

    function toMs(value) {
      if (value instanceof Date) {
        var t = value.getTime();
        return isNaN(t) ? null : t;
      }
      if (typeof value === 'number') {
        return isFinite(value) ? value : null;
      }
      if (typeof value === 'string' && value) {
        var parsed = Date.parse(value);
        return isNaN(parsed) ? null : parsed;
      }
      return null;
    }

    function num(value) {
      return typeof value === 'number' && isFinite(value) ? value : null;
    }

    function presenceAt(rec) {
      return utils.presenceStateFromRecord(rec);
    }

    function awayActive(rec) {
      var manual = num(rec.manual_away_time);
      var auto = num(rec.auto_away_time);
      return (manual !== null && manual !== 0) || (auto !== null && auto !== 0);
    }

    // Normalize records to { ms, rec }, dropping malformed entries.
    var normalized = [];
    for (var i = 0; i < records.length; i++) {
      var rec = records[i];
      if (!rec || typeof rec !== 'object') continue;
      var ms = toMs(rec.timestamp);
      if (ms === null) ms = toMs(rec.interval_start);
      if (ms === null) continue;
      normalized.push({ ms: ms, rec: rec });
    }
    normalized.sort(function (a, b) { return a.ms - b.ms; });

    function classify(field, prev, next, rec) {
      // null <-> number transitions are mode changes (heat-only operation
      // must not emit spurious numeric events for a null cooling target).
      if ((prev === null) !== (next === null)) return 'mode';
      // Away counters take precedence over schedule comparison.
      if (awayActive(rec)) return 'away';
      var sched = field === 'heating'
        ? num(rec.sched_heating_target)
        : num(rec.sched_cooling_target);
      if (sched !== null && next === sched) return 'scheduled';
      return 'manual';
    }

    var events = [];
    var prevHeating = null;
    var prevCooling = null;

    for (i = 0; i < normalized.length; i++) {
      var rec2 = normalized[i].rec;
      var ms = normalized[i].ms;

      var fields = [
        { field: 'heating', value: num(rec2.heating_target), prev: prevHeating },
        { field: 'cooling', value: num(rec2.cooling_target), prev: prevCooling }
      ];

      for (var f = 0; f < fields.length; f++) {
        var entry = fields[f];
        var prev = entry.prev;
        var next = entry.value;

        // null->null or equal numeric values emit nothing.
        if (prev === next) continue;
        if (prev === null && next === null) continue;

        var delta = (prev === null || next === null) ? null : next - prev;
        var source = classify(entry.field, prev, next, rec2);
        if (source !== 'mode' && delta !== null && Math.abs(delta) < minDelta) {
          source = 'gradual';
        }

        events.push({
          timestamp: new Date(ms).toISOString(),
          field: entry.field,
          from: prev,
          to: next,
          delta: delta,
          source: source,
          presenceAtEvent: presenceAt(rec2),
          indoorTemp: num(rec2.indoor_temp)
        });
      }

      prevHeating = fields[0].value;
      prevCooling = fields[1].value;
    }

    events.sort(function (a, b) {
      return Date.parse(a.timestamp) - Date.parse(b.timestamp);
    });
    return events;
  };

  // Build contiguous presence spans from HVAC records. Timestamps are
  // normalized exactly like deriveSetpointEvents (rec.timestamp else
  // rec.interval_start; Date/number/string accepted); records with
  // unparseable timestamps and non-objects are dropped. Records are sorted
  // ascending and classified with presenceStateFromRecord; consecutive
  // records sharing the same state merge into one span. Returns spans
  // { startMs, endMs, start, end, state } sorted by startMs, contiguous and
  // non-overlapping; the final span ends at the LAST normalized record's
  // timestamp + intervalMs (options.defaultIntervalMs when a finite number, else
  // 900000). `start`/`end` are ISO strings so spans survive postMessage/JSON.
  // Non-array input returns []. Never throws.
  utils.buildPresenceSpans = function (records, options) {
    if (!Array.isArray(records)) return [];
    options = options || {};
    var intervalMs = typeof options.defaultIntervalMs === 'number' &&
      isFinite(options.defaultIntervalMs)
      ? options.defaultIntervalMs
      : 900000;

    function toMs(value) {
      if (value instanceof Date) {
        var t = value.getTime();
        return isNaN(t) ? null : t;
      }
      if (typeof value === 'number') {
        return isFinite(value) ? value : null;
      }
      if (typeof value === 'string' && value) {
        var parsed = Date.parse(value);
        return isNaN(parsed) ? null : parsed;
      }
      return null;
    }

    // Normalize records to { ms, state }, dropping malformed entries.
    var normalized = [];
    for (var i = 0; i < records.length; i++) {
      var rec = records[i];
      if (!rec || typeof rec !== 'object') continue;
      var ms = toMs(rec.timestamp);
      if (ms === null) ms = toMs(rec.interval_start);
      if (ms === null) continue;
      normalized.push({ ms: ms, state: utils.presenceStateFromRecord(rec) });
    }
    normalized.sort(function (a, b) { return a.ms - b.ms; });

    var spans = [];
    for (i = 0; i < normalized.length; i++) {
      var cur = normalized[i];
      var last = spans.length > 0 ? spans[spans.length - 1] : null;
      if (last && last.state === cur.state) {
        // Consecutive same-state record: extend the current span.
        last.endMs = cur.ms;
        last.end = new Date(cur.ms).toISOString();
      } else {
        // State change: close the previous span at this record's timestamp.
        if (last) {
          last.endMs = cur.ms;
          last.end = new Date(cur.ms).toISOString();
        }
        spans.push({
          startMs: cur.ms,
          endMs: cur.ms,
          start: new Date(cur.ms).toISOString(),
          end: new Date(cur.ms).toISOString(),
          state: cur.state
        });
      }
    }

    // Final span ends at the LAST normalized record's timestamp + intervalMs.
    if (spans.length > 0) {
      var lastRecordMs = normalized[normalized.length - 1].ms;
      var finalSpan = spans[spans.length - 1];
      finalSpan.endMs = lastRecordMs + intervalMs;
      finalSpan.end = new Date(finalSpan.endMs).toISOString();
    }

    return spans;
  };

  // Serialize app state into a v2 persisted payload:
  // { version, savedAt, recordCount, data, presenceEvents, currentTraits }.
  // Records become JSON-safe (Date timestamps -> ISO strings); everything
  // else is kept verbatim. Pure: no DOM/localStorage access.
  utils.serializePersistedState = function (state) {
    state = state || {};

    var records = Array.isArray(state.data)
      ? state.data
      : (Array.isArray(state.hvacRecords) ? state.hvacRecords : []);

    var data = records.map(function (record) {
      if (!record || typeof record !== 'object') return record;
      var out = {};
      var keys = Object.keys(record);
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        var value = record[key];
        if (key === 'timestamp' && value instanceof Date) {
          out[key] = value.toISOString();
        } else {
          out[key] = value;
        }
      }
      return out;
    });

    var presenceEvents = Array.isArray(state.presenceEvents)
      ? state.presenceEvents.slice()
      : [];
    presenceEvents.sort(function (a, b) {
      var at = a && a.timestampMs;
      var bt = b && b.timestampMs;
      if (typeof at !== 'number' || isNaN(at)) return 1;
      if (typeof bt !== 'number' || isNaN(bt)) return -1;
      return at - bt;
    });

    var currentTraits = (state.currentTraits && typeof state.currentTraits === 'object')
      ? state.currentTraits
      : {};

    var savedAt = state.savedAt;
    if (savedAt instanceof Date) {
      savedAt = savedAt.toISOString();
    } else if (typeof savedAt !== 'string' || !savedAt) {
      savedAt = new Date().toISOString();
    }

    return {
      version: 2,
      savedAt: savedAt,
      recordCount: data.length,
      data: data,
      presenceEvents: presenceEvents,
      currentTraits: currentTraits
    };
  };

  // Deserialize a persisted payload (JSON string or parsed object) into a
  // normalized state { version, data, presenceEvents, currentTraits, migrated }.
  // Handles v2 payloads (with or without presenceEvents/currentTraits),
  // v2 payloads whose `data` is a JSON string, and legacy v1
  // { version: 1, text: '<jsonl>' } payloads. Returns null for
  // unsupported/unparseable input; never throws.
  utils.deserializePersistedState = function (raw) {
    if (raw === null || raw === undefined) return null;

    var payload = raw;
    if (typeof raw === 'string') {
      var trimmed = raw.trim();
      if (!trimmed) return null;
      try {
        payload = JSON.parse(trimmed);
      } catch (e) {
        return null;
      }
    }
    if (!payload || typeof payload !== 'object') return null;

    function reviveRecords(records) {
      if (!Array.isArray(records)) return null;
      var out = [];
      for (var i = 0; i < records.length; i++) {
        var record = records[i];
        if (!record || typeof record !== 'object') continue;
        var ts = record.timestamp;
        if (ts instanceof Date) {
          // keep as-is
        } else if (typeof ts === 'string' || typeof ts === 'number') {
          var d = new Date(ts);
          if (isNaN(d.getTime())) continue;
          record = Object.assign({}, record, { timestamp: d });
        } else if (record.interval_start) {
          var d2 = new Date(record.interval_start);
          if (isNaN(d2.getTime())) continue;
          record = Object.assign({}, record, { timestamp: d2 });
        } else {
          continue;
        }
        out.push(record);
      }
      return out;
    }

    // Legacy v1: { version: 1, text: '<jsonl>' }
    if (payload.version === 1) {
      if (typeof payload.text !== 'string' || !payload.text.trim()) return null;
      var lines = payload.text.trim().split(/\r?\n/);
      var records = [];
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (!line) continue;
        var record = utils.decodeJsonLine(line);
        if (!record || typeof record !== 'object') continue;
        // Same validation as app.js parseJSONL(): interval_start present and
        // indoor_temp non-null.
        if (!record.interval_start) continue;
        if (record.indoor_temp === undefined || record.indoor_temp === null) continue;
        var d = new Date(record.interval_start);
        if (isNaN(d.getTime())) continue;
        record.timestamp = d;
        records.push(record);
      }
      return {
        version: 1,
        data: records,
        presenceEvents: [],
        currentTraits: {},
        migrated: true
      };
    }

    // v2 payloads (default path).
    if (payload.version !== 2) return null;

    var data = payload.data;
    if (typeof data === 'string') {
      var parsedData = null;
      try {
        parsedData = JSON.parse(data);
      } catch (e) {
        parsedData = null;
      }
      data = parsedData;
    }
    if (!Array.isArray(data)) return null;

    var revived = reviveRecords(data);
    if (revived === null) return null;

    var presenceEvents = Array.isArray(payload.presenceEvents)
      ? payload.presenceEvents
      : [];
    var currentTraits = (payload.currentTraits && typeof payload.currentTraits === 'object')
      ? payload.currentTraits
      : {};
    var migrated = !Array.isArray(payload.presenceEvents) ||
      !payload.currentTraits || typeof payload.currentTraits !== 'object';

    return {
      version: 2,
      data: revived,
      presenceEvents: presenceEvents,
      currentTraits: currentTraits,
      migrated: migrated
    };
  };

  if (typeof globalThis !== 'undefined') {
    globalThis.PresenceUtils = utils;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = utils;
  }
})();
