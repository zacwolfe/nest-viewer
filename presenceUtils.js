/*
 * presenceUtils.js — plain browser script (no ESM).
 * Exposes PresenceUtils on globalThis and module.exports (Node).
 */
(function () {
  'use strict';

  var utils = {};

  // Decode a single JSONL line, handling Nest's double-encoding styles.
  // Returns the parsed value, or null when blank/unparseable (never throws).
  // When a parse step yields a string, keep parsing that string (bounded
  // depth) so genuinely double-encoded lines decode to their real payload.
  utils.decodeJsonLine = function (line) {
    if (typeof line !== 'string') return null;
    var trimmed = line.trim();
    if (!trimmed) return null;

    // Keep parsing string results up to a small bounded depth until a
    // non-string value or a parse failure.
    function unwrapStrings(value) {
      var depth = 0;
      while (typeof value === 'string' && depth < 5) {
        var next;
        try {
          next = JSON.parse(value);
        } catch (e) {
          return value; // unparseable string: stop unwrapping
        }
        value = next;
        depth++;
      }
      return value;
    }

    // (a) Parse the untouched trimmed line; unwrap any string result.
    try {
      return unwrapStrings(JSON.parse(trimmed));
    } catch (e) {
      // fall through to Nest doubled-quote normalization
    }

    // (b) Strip a single pair of surrounding double quotes and unescape
    // "" -> " (mirrors app.js parseJSONL()), then unwrap string results.
    var candidate = trimmed.replace(/^"(.*)"$/, '$1').replace(/""/g, '"');
    try {
      return unwrapStrings(JSON.parse(candidate));
    } catch (e2) {
      return null;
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
      result = unwrapSnapshotNode(parsed);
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

    // Persist the normalized snapshot map and message-center metadata inside
    // the currentTraits object under dedicated non-colliding extension keys,
    // leaving all flat trait keys exactly as passed in.
    var persistedTraits = {};
    var traitKeys = Object.keys(currentTraits);
    for (var t = 0; t < traitKeys.length; t++) {
      persistedTraits[traitKeys[t]] = currentTraits[traitKeys[t]];
    }
    var traitSnapshots = state.traitSnapshots;
    if (traitSnapshots && typeof traitSnapshots === 'object' && !Array.isArray(traitSnapshots)) {
      persistedTraits[utils.TRAIT_SNAPSHOT_EXTENSION_KEY] = jsonSafeClone(traitSnapshots);
    }
    if (Array.isArray(state.userMessages)) {
      persistedTraits.userMessages = jsonSafeClone(state.userMessages);
    }
    persistedTraits.traitSnapshotVersion = utils.TRAIT_SNAPSHOT_PERSIST_VERSION;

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
      currentTraits: persistedTraits
    };
  };

  // Deep-clone a value into a JSON-safe form (via JSON round-trip). Returns
  // null when the value cannot be serialized. Never throws.
  function jsonSafeClone(value) {
    try {
      var text = JSON.stringify(value);
      if (typeof text !== 'string') return null;
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  }

  // Derive a normalized trait snapshot map from legacy flat
  // { traitKey: payload } currentTraits: each flat payload is wrapped as a
  // single-file synthetic snapshot and parsed through the existing
  // parser/aggregation helpers. Reserved extension keys are skipped. Returns
  // {} when there is nothing to derive; never throws.
  function deriveSnapshotsFromFlatTraits(flatTraits) {
    var result = {};
    if (!flatTraits || typeof flatTraits !== 'object' || Array.isArray(flatTraits)) {
      return result;
    }
    var keys = Object.keys(flatTraits);
    for (var i = 0; i < keys.length; i++) {
      var traitKey = keys[i];
      if (TRAIT_EXTENSION_KEYS[traitKey]) continue;
      var payload = flatTraits[traitKey];
      if (payload === undefined || payload === null) {
        // Payload-less flat values still get a bucket so the snapshot map is
        // authoritative: an empty bucket is unavailable/stale.
        var emptyBucket = createTraitBucket(traitKey);
        recomputeTraitBucket(emptyBucket);
        result[traitKey] = emptyBucket;
        continue;
      }
      // Legacy flat values that are NOT plain objects (booleans such as
      // home_occupancy, strings, numbers, arrays) are not trait payloads:
      // skip them entirely so no bucket is created and the authoritative
      // strip loop in deserializePersistedState keeps the original flat
      // value verbatim in the returned currentTraits (backwards
      // compatibility for legacy v2 payloads carrying non-trait scalar
      // keys).
      if (typeof payload !== 'object' || Array.isArray(payload)) continue;
      // Wrap the flat payload as a single-file synthetic snapshot (payload
      // wrapper) so the existing parser/aggregation treats it as a real
      // snapshot line.
      var text;
      try {
        text = JSON.stringify({ payload: payload });
      } catch (e) {
        continue;
      }
      if (typeof text !== 'string') continue;
      var parsed = utils.parseTraitSnapshotWithMeta(text, {
        traitKey: traitKey,
        sourcePath: ''
      });
      if (!parsed) continue;
      var bucket = createTraitBucket(traitKey);
      bucket.entries.push(parsed);
      recomputeTraitBucket(bucket);
      result[traitKey] = bucket;
    }
    return result;
  }

  // Shared flat-trait availability authority: builds the live currentTraits
  // map from persisted flat keys filtered through the authoritative snapshot
  // map. Returns a NEW plain object; never mutates inputs and never throws.
  //
  // Rules:
  // - Reserved extension keys (traitSnapshots/userMessages/traitSnapshotVersion)
  //   are stripped.
  // - Flat key with NO matching bucket: kept verbatim (backwards compatible).
  // - Flat key whose bucket is NOT available (bucket.available !== true ||
  //   bucket.stale === true): dropped so an unavailable payload never becomes
  //   live truth.
  // - Flat key with an available bucket: prefer bucket.latest.payload only
  //   when the flat value is missing or meaningless; otherwise keep the
  //   restored flat value.
  utils.resolveCurrentTraitsFromSnapshots = function (flatTraits, traitSnapshots) {
    var currentTraits = {};
    if (!flatTraits || typeof flatTraits !== 'object' || Array.isArray(flatTraits)) {
      return currentTraits;
    }
    var snapshots = (traitSnapshots && typeof traitSnapshots === 'object'
      && !Array.isArray(traitSnapshots)) ? traitSnapshots : {};
    var flatKeys = Object.keys(flatTraits);
    for (var fk = 0; fk < flatKeys.length; fk++) {
      var flatKey = flatKeys[fk];
      if (TRAIT_EXTENSION_KEYS[flatKey]) continue;
      var bucket = snapshots[flatKey];
      if (bucket && typeof bucket === 'object') {
        if (bucket.available !== true || bucket.stale === true) continue;
        var flatValue = flatTraits[flatKey];
        var flatMissingOrMeaningless =
          flatValue === undefined || flatValue === null ||
          (typeof flatValue === 'object' && payloadIsMeaningless(flatValue));
        if (flatMissingOrMeaningless &&
            bucket.latest && bucket.latest.payload !== undefined &&
            bucket.latest.payload !== null) {
          currentTraits[flatKey] = bucket.latest.payload;
        } else {
          currentTraits[flatKey] = flatValue;
        }
      } else {
        currentTraits[flatKey] = flatTraits[flatKey];
      }
    }
    return currentTraits;
  };

  // Seed a trait snapshot map with derived buckets for valid legacy flat
  // traits so they become merge candidates the moment a real snapshot bucket
  // is added. Returns a NEW map (neither input is mutated); never throws.
  //
  // For every bucket derived from deriveSnapshotsFromFlatTraits(flatTraits)
  // that is available && !stale AND whose flat value is a plain object AND
  // for which traitSnapshots has no bucket or a bucket with zero entries, the
  // derived bucket is inserted. Keys with an existing non-empty bucket,
  // unavailable/stale derived buckets and non-object legacy scalars
  // (home_occupancy: true) are left untouched.
  utils.seedTraitSnapshotsWithFlatTraits = function (flatTraits, traitSnapshots) {
    var seeded = {};
    var source = (traitSnapshots && typeof traitSnapshots === 'object'
      && !Array.isArray(traitSnapshots)) ? traitSnapshots : {};
    var sourceKeys = Object.keys(source);
    for (var sk = 0; sk < sourceKeys.length; sk++) {
      seeded[sourceKeys[sk]] = source[sourceKeys[sk]];
    }
    if (!flatTraits || typeof flatTraits !== 'object' || Array.isArray(flatTraits)) {
      return seeded;
    }
    var derived = deriveSnapshotsFromFlatTraits(flatTraits);
    var derivedKeys = Object.keys(derived);
    for (var dk = 0; dk < derivedKeys.length; dk++) {
      var traitKey = derivedKeys[dk];
      var derivedBucket = derived[traitKey];
      if (!derivedBucket || typeof derivedBucket !== 'object') continue;
      if (derivedBucket.available !== true || derivedBucket.stale === true) continue;
      var flatValue = flatTraits[traitKey];
      if (!flatValue || typeof flatValue !== 'object' || Array.isArray(flatValue)) {
        continue;
      }
      var existing = seeded[traitKey];
      if (existing && typeof existing === 'object' &&
          Array.isArray(existing.entries) && existing.entries.length > 0) {
        continue;
      }
      seeded[traitKey] = derivedBucket;
    }
    return seeded;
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
        traitSnapshots: {},
        userMessages: [],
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
    var persistedTraits = (payload.currentTraits && typeof payload.currentTraits === 'object')
      ? payload.currentTraits
      : {};

    // Hydrate the trait snapshot map and message-center metadata from the
    // versioned extension when present; otherwise derive snapshots from the
    // legacy flat keys. The returned currentTraits keeps only the flat
    // trait keys (extension keys stripped) so legacy consumers are unaffected.
    //
    // Flat-availability authority: derivedSnapshotsFromFlatTraits runs for
    // EVERY v2 payload (extension or flat-only) and its output is the single
    // authority used by the availability filter below, so no branch can skip
    // flat-key derivation. The extension remains authoritative for the
    // buckets it contains; derived buckets fill in for keys the extension
    // omits (unavailable/stale derived buckets strip their flat keys, while
    // available derived buckets keep the flat value with no synthetic bucket
    // in the returned map). Non-object legacy scalars derive no bucket and
    // pass through verbatim.
    var extension = persistedTraits[utils.TRAIT_SNAPSHOT_EXTENSION_KEY];
    var hasExtension = !!(extension &&
      typeof extension === 'object' && !Array.isArray(extension));

    var derivedSnapshots = deriveSnapshotsFromFlatTraits(persistedTraits);

    // ONE authoritative map for the availability decision: extension buckets
    // shallow-copied when the extension is present (so the persisted input is
    // never mutated), overlaid with derivedSnapshots. Derived buckets win for
    // keys the extension omits; extension buckets stay authoritative for keys
    // it contains.
    var authoritativeSnapshots = {};
    if (hasExtension) {
      var extensionBucketKeys = Object.keys(extension);
      for (var ebk = 0; ebk < extensionBucketKeys.length; ebk++) {
        var extensionBucketKey = extensionBucketKeys[ebk];
        authoritativeSnapshots[extensionBucketKey] = extension[extensionBucketKey];
      }
    }
    var derivedKeys = Object.keys(derivedSnapshots);
    for (var dk = 0; dk < derivedKeys.length; dk++) {
      var derivedKey = derivedKeys[dk];
      if (hasExtension && authoritativeSnapshots[derivedKey]) continue;
      authoritativeSnapshots[derivedKey] = derivedSnapshots[derivedKey];
    }

    // Compute the returned traitSnapshots. When the extension is present, start
    // from the shallow-copied extension buckets and add ONLY unavailable/stale
    // derived buckets for keys the extension omits (keeps the invariant that
    // restored traitSnapshots deep-equals the persisted extension for
    // available-flat-key payloads). When no extension is present, return the
    // full derivedSnapshots map.
    var traitSnapshots;
    if (hasExtension) {
      traitSnapshots = {};
      var extensionKeys = Object.keys(extension);
      for (var ek = 0; ek < extensionKeys.length; ek++) {
        var extensionKey = extensionKeys[ek];
        traitSnapshots[extensionKey] = extension[extensionKey];
      }
      for (dk = 0; dk < derivedKeys.length; dk++) {
        var derivedKey2 = derivedKeys[dk];
        if (traitSnapshots[derivedKey2]) continue;
        var derivedBucket2 = derivedSnapshots[derivedKey2];
        if (derivedBucket2.available === true && derivedBucket2.stale !== true) continue;
        traitSnapshots[derivedKey2] = derivedBucket2;
      }
    } else {
      traitSnapshots = derivedSnapshots;
    }

    var userMessages = Array.isArray(persistedTraits.userMessages)
      ? persistedTraits.userMessages
      : [];

    // Build the returned currentTraits through the shared flat-availability
    // authority (utils.resolveCurrentTraitsFromSnapshots): extension keys are
    // stripped, unavailable/stale buckets strip their flat keys, available
    // buckets prefer bucket.latest.payload only when the flat value is missing
    // or meaningless, and flat keys with no matching bucket are kept verbatim.
    var currentTraits = utils.resolveCurrentTraitsFromSnapshots(
      persistedTraits, authoritativeSnapshots);

    var migrated = !Array.isArray(payload.presenceEvents) ||
      !payload.currentTraits || typeof payload.currentTraits !== 'object';

    return {
      version: 2,
      data: revived,
      presenceEvents: presenceEvents,
      currentTraits: currentTraits,
      traitSnapshots: traitSnapshots,
      userMessages: userMessages,
      migrated: migrated
    };
  };

  // ---------------------------------------------------------------------
  // Trait-classification registry (data-driven: new traits only need an
  // entry here). Suffixes are matched case-insensitively against the
  // lowercased basename, longest suffix first.
  // ---------------------------------------------------------------------
  utils.TRAIT_REGISTRY = [
    // --- provenance -------------------------------------------------------
    {
      traitKey: 'ecoModeState',
      suffixes: ['ecomodestatetrait.jsonl', 'ecomodestate.jsonl'],
      label: 'Eco Mode State',
      group: 'provenance'
    },
    {
      traitKey: 'structureMode',
      suffixes: ['structuremodetrait.jsonl'],
      label: 'Structure Mode',
      group: 'provenance'
    },
    {
      traitKey: 'structureGeofencing',
      suffixes: ['structuregeofencingtrait.jsonl', 'structuregeofencing.jsonl'],
      label: 'Structure Geofencing',
      group: 'provenance'
    },
    {
      traitKey: 'targetTemperatureSettings',
      suffixes: ['targettemperaturesettingstrait.jsonl', 'targettemperaturesettings.jsonl'],
      label: 'Target Temperature Settings',
      group: 'provenance'
    },
    {
      traitKey: 'setPointScheduleSettings',
      suffixes: ['setpointschedulesettingstrait.jsonl', 'setpointschedulesettings.jsonl'],
      label: 'Set Point Schedule Settings',
      group: 'provenance'
    },
    {
      traitKey: 'scheduleHoldSettings',
      suffixes: ['scheduleholdsettingstrait.jsonl', 'scheduleholdsettings.jsonl'],
      label: 'Schedule Hold Settings',
      group: 'provenance'
    },
    {
      traitKey: 'scheduleHold',
      suffixes: ['scheduleholdtrait.jsonl', 'schedulehold.jsonl'],
      label: 'Schedule Hold',
      group: 'provenance'
    },
    // --- thermostatState --------------------------------------------------
    {
      traitKey: 'ecoModeSettings',
      suffixes: ['ecomodesettingstrait.jsonl', 'ecomodesettings.jsonl'],
      label: 'Eco Mode Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'ecoMode',
      suffixes: ['ecomodetrait.jsonl', 'ecomode.jsonl'],
      label: 'Eco Mode',
      group: 'thermostatState'
    },
    {
      traitKey: 'preconditioning',
      suffixes: ['preconditioningtrait.jsonl', 'preconditioning.jsonl'],
      label: 'Preconditioning',
      group: 'thermostatState'
    },
    {
      traitKey: 'preconditioningSettings',
      suffixes: ['preconditioningsettingstrait.jsonl', 'preconditioningsettings.jsonl'],
      label: 'Preconditioning Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'fanControl',
      suffixes: ['fancontroltrait.jsonl', 'fancontrol.jsonl'],
      label: 'Fan Control',
      group: 'thermostatState'
    },
    {
      traitKey: 'fanControlSettings',
      suffixes: ['fancontrolsettingstrait.jsonl', 'fancontrolsettings.jsonl'],
      label: 'Fan Control Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'remoteComfortSensingState',
      suffixes: ['remotecomfortsensingstatetrait.jsonl', 'remotecomfortsensingstate.jsonl'],
      label: 'Remote Comfort Sensing State',
      group: 'thermostatState'
    },
    {
      traitKey: 'remoteComfortSensingSettings',
      suffixes: ['remotecomfortsensingsettingstrait.jsonl', 'remotecomfortsensingsettings.jsonl'],
      label: 'Remote Comfort Sensing Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'temperature',
      suffixes: ['temperaturetrait.jsonl', 'temperature.jsonl'],
      label: 'Temperature',
      group: 'thermostatState'
    },
    {
      traitKey: 'humidity',
      suffixes: ['humiditytrait.jsonl', 'humidity.jsonl'],
      label: 'Humidity',
      group: 'thermostatState'
    },
    {
      traitKey: 'batteryVoltage',
      suffixes: ['batteryvoltagetrait.jsonl', 'batteryvoltage.jsonl'],
      label: 'Battery Voltage',
      group: 'thermostatState'
    },
    {
      traitKey: 'filterReminder',
      suffixes: ['filterremindertrait.jsonl', 'filterreminder.jsonl'],
      label: 'Filter Reminder',
      group: 'thermostatState'
    },
    {
      traitKey: 'filterReminderSettings',
      suffixes: ['filterremindersettingstrait.jsonl', 'filterremindersettings.jsonl'],
      label: 'Filter Reminder Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'seasonalSavings',
      suffixes: ['seasonalsavingstrait.jsonl', 'seasonalsavings.jsonl'],
      label: 'Seasonal Savings',
      group: 'thermostatState'
    },
    {
      traitKey: 'seasonalSavingsAction',
      suffixes: ['seasonalsavingsactiontrait.jsonl', 'seasonalsavingsaction.jsonl'],
      label: 'Seasonal Savings Action',
      group: 'thermostatState'
    },
    {
      traitKey: 'seasonalSavingsSettings',
      suffixes: ['seasonalsavingssettingstrait.jsonl', 'seasonalsavingssettings.jsonl'],
      label: 'Seasonal Savings Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'demandResponse',
      suffixes: ['demandresponsetrait.jsonl', 'demandresponse.jsonl'],
      label: 'Demand Response',
      group: 'thermostatState'
    },
    {
      traitKey: 'demandResponseAction',
      suffixes: ['demandresponseactiontrait.jsonl', 'demandresponseaction.jsonl'],
      label: 'Demand Response Action',
      group: 'thermostatState'
    },
    {
      traitKey: 'utilitySettings',
      suffixes: ['utilitysettingstrait.jsonl', 'utilitysettings.jsonl'],
      label: 'Utility Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'heatPumpControl',
      suffixes: ['heatpumpcontroltrait.jsonl', 'heatpumpcontrol.jsonl'],
      label: 'Heat Pump Control',
      group: 'thermostatState'
    },
    {
      traitKey: 'heatPumpControlSettings',
      suffixes: ['heatpumpcontrolsettingstrait.jsonl', 'heatpumpcontrolsettings.jsonl'],
      label: 'Heat Pump Control Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'emergencyHeatSettings',
      suffixes: ['emergencyheatsettingstrait.jsonl', 'emergencyheatsettings.jsonl'],
      label: 'Emergency Heat Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'equipmentSettings',
      suffixes: ['equipmentsettingstrait.jsonl', 'equipmentsettings.jsonl'],
      label: 'Equipment Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'wiring',
      suffixes: ['wiringtrait.jsonl', 'wiring.jsonl'],
      label: 'Wiring',
      group: 'thermostatState'
    },
    {
      traitKey: 'hvacControl',
      suffixes: ['hvaccontroltrait.jsonl', 'hvaccontrol.jsonl'],
      label: 'HVAC Control',
      group: 'thermostatState'
    },
    {
      traitKey: 'safetyTemperature',
      suffixes: ['safetytemperaturetrait.jsonl', 'safetytemperature.jsonl'],
      label: 'Safety Temperature',
      group: 'thermostatState'
    },
    {
      traitKey: 'safetyTemperatureSettings',
      suffixes: ['safetytemperaturesettingstrait.jsonl', 'safetytemperaturesettings.jsonl'],
      label: 'Safety Temperature Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'safetyShutoff',
      suffixes: ['safetyshutofftrait.jsonl', 'safetyshutoff.jsonl'],
      label: 'Safety Shutoff',
      group: 'thermostatState'
    },
    {
      traitKey: 'safetyShutoffSettings',
      suffixes: ['safetyshutoffsettingstrait.jsonl', 'safetyshutoffsettings.jsonl'],
      label: 'Safety Shutoff Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'airwave',
      suffixes: ['airwavetrait.jsonl', 'airwave.jsonl'],
      label: 'Airwave',
      group: 'thermostatState'
    },
    {
      traitKey: 'airwaveSettings',
      suffixes: ['airwavesettingstrait.jsonl', 'airwavesettings.jsonl'],
      label: 'Airwave Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'sunblock',
      suffixes: ['sunblocktrait.jsonl', 'sunblock.jsonl'],
      label: 'Sunblock',
      group: 'thermostatState'
    },
    {
      traitKey: 'sunblockSettings',
      suffixes: ['sunblocksettingstrait.jsonl', 'sunblocksettings.jsonl'],
      label: 'Sunblock Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'leaf',
      suffixes: ['leaftrait.jsonl', 'leaf.jsonl'],
      label: 'Leaf',
      group: 'thermostatState'
    },
    {
      traitKey: 'displaySettings',
      suffixes: ['displaysettingstrait.jsonl', 'displaysettings.jsonl'],
      label: 'Display Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'temperatureLockSettings',
      suffixes: ['temperaturelocksettingstrait.jsonl', 'temperaturelocksettings.jsonl'],
      label: 'Temperature Lock Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'powerManagementSettings',
      suffixes: ['powermanagementsettingstrait.jsonl', 'powermanagementsettings.jsonl'],
      label: 'Power Management Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'structureModeSettings',
      suffixes: ['structuremodesettingstrait.jsonl', 'structuremodesettings.jsonl'],
      label: 'Structure Mode Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'occupancyInputSettings',
      suffixes: ['occupancyinputsettingstrait.jsonl', 'occupancyinputsettings.jsonl'],
      label: 'Occupancy Input Settings',
      group: 'thermostatState'
    },
    {
      traitKey: 'structureLocation',
      suffixes: ['structurelocationtrait.jsonl', 'structurelocation.jsonl'],
      label: 'Structure Location',
      group: 'thermostatState'
    },
    {
      traitKey: 'timezone',
      suffixes: ['timezonetrait.jsonl', 'timezone.jsonl'],
      label: 'Timezone',
      group: 'thermostatState'
    },
    // --- deviceHealth -----------------------------------------------------
    {
      traitKey: 'deviceInfo',
      suffixes: ['deviceinfotrait.jsonl'],
      label: 'Device Info',
      group: 'deviceHealth'
    },
    {
      traitKey: 'softwareUpdate',
      suffixes: ['softwareupdatetrait.jsonl'],
      label: 'Software Update',
      group: 'deviceHealth'
    },
    {
      traitKey: 'liveness',
      suffixes: ['weave.trait.heartbeat.livenesstrait.jsonl', 'livenesstrait.jsonl'],
      label: 'Liveness',
      group: 'deviceHealth'
    },
    {
      traitKey: 'wifiInterface',
      suffixes: ['wifiinterfacetrait.jsonl'],
      label: 'Wifi Interface',
      group: 'deviceHealth'
    },
    {
      traitKey: 'radioSignalStrength',
      suffixes: ['radiosignalstrengthtrait.jsonl'],
      label: 'Radio Signal Strength',
      group: 'deviceHealth'
    },
    {
      traitKey: 'firmware',
      suffixes: ['firmwaretrait.jsonl'],
      label: 'Firmware',
      group: 'deviceHealth'
    }
  ];

  // Folder-segment roles: matched against the lowercased normalized path
  // before generic basename matching, so folder-specific data files are not
  // mis-routed by a generic trait suffix.
  var PATH_SEGMENT_ROLES = [
    { segment: 'geofence_info/', role: 'geofenceSnapshot', basename: 'deltaforce_bucket_data.jsonl' },
    { segment: 'partner_programs/', role: 'partnerProgramData', basename: 'deltaforce_bucket_data.jsonl' },
    { segment: '', role: 'messageCenter', basename: 'user_message_center.jsonl' }
  ];

  // Look up the group for a trait key (or null when unknown).
  utils.traitGroupForKey = function (traitKey) {
    if (typeof traitKey !== 'string' || !traitKey) return null;
    for (var i = 0; i < utils.TRAIT_REGISTRY.length; i++) {
      var entry = utils.TRAIT_REGISTRY[i];
      if (entry && entry.traitKey === traitKey) {
        return entry.group || null;
      }
    }
    return null;
  };

  // Basename suffixes that classify a file as hvac/runtime data.
  var HVAC_BASENAME_SUFFIXES = ['hvacruntime.jsonl'];

  // Basename suffixes that classify a file as presence/history data.
  var PRESENCE_BASENAME_SUFFIXES = ['structuremode.jsonl'];

  // Extract the basename from a path with either separator style.
  function basenameOf(path) {
    var normalized = String(path).replace(/\\/g, '/');
    var idx = normalized.lastIndexOf('/');
    return idx >= 0 ? normalized.slice(idx + 1) : normalized;
  }

  // Find the longest registry suffix matching the lowercased basename.
  // Returns { traitKey, matchedSuffix } or null.
  function matchRegistrySuffix(lowerBasename) {
    var best = null;
    for (var i = 0; i < utils.TRAIT_REGISTRY.length; i++) {
      var entry = utils.TRAIT_REGISTRY[i];
      if (!entry || !entry.suffixes) continue;
      for (var j = 0; j < entry.suffixes.length; j++) {
        var suffix = entry.suffixes[j];
        if (typeof suffix !== 'string' || !suffix) continue;
        if (lowerBasename.length >= suffix.length &&
            lowerBasename.slice(-suffix.length) === suffix) {
          if (best === null || suffix.length > best.matchedSuffix.length) {
            best = { traitKey: entry.traitKey, matchedSuffix: suffix };
          }
        }
      }
    }
    return best;
  }

  // Classify a Takeout filename/path into a role + optional traitKey.
  // Pure and never throws. Returns
  // { role: 'trait' | 'hvac' | 'presence' | 'unknown',
  //   traitKey, sourcePath, matchedSuffix }.
  utils.classifyTraitFileName = function (fileName) {
    if (typeof fileName !== 'string' || !fileName) {
      return { role: 'unknown', traitKey: null, sourcePath: '', matchedSuffix: null };
    }

    var sourcePath = fileName;
    var normalized = String(fileName).replace(/\\/g, '/').toLowerCase();
    var lowerBasename = basenameOf(fileName).toLowerCase();

    // 0) Folder-segment roles (messageCenter, geofenceSnapshot,
    //    partnerProgramData). Checked before generic basename matching so a
    //    folder-specific file is never mis-routed by a trait suffix.
    for (var s = 0; s < PATH_SEGMENT_ROLES.length; s++) {
      var seg = PATH_SEGMENT_ROLES[s];
      if (lowerBasename === seg.basename) {
        var hasSegment = seg.segment === '' || normalized.indexOf(seg.segment) >= 0;
        if (hasSegment) {
          return {
            role: seg.role,
            traitKey: null,
            sourcePath: sourcePath,
            matchedSuffix: seg.basename
          };
        }
      }
    }

    // 1) Trait registry (longest suffix wins).
    var match = matchRegistrySuffix(lowerBasename);
    if (match) {
      return {
        role: 'trait',
        traitKey: match.traitKey,
        sourcePath: sourcePath,
        matchedSuffix: match.matchedSuffix
      };
    }

    // 2) HVAC/runtime files (e.g. HvacRuntime.jsonl, prefixed variants).
    for (var i = 0; i < HVAC_BASENAME_SUFFIXES.length; i++) {
      var hvacSuffix = HVAC_BASENAME_SUFFIXES[i];
      if (lowerBasename.length >= hvacSuffix.length &&
          lowerBasename.slice(-hvacSuffix.length) === hvacSuffix) {
        return {
          role: 'hvac',
          traitKey: null,
          sourcePath: sourcePath,
          matchedSuffix: hvacSuffix
        };
      }
    }

    // 3) Presence/history files (e.g. structuremode.jsonl).
    for (var k = 0; k < PRESENCE_BASENAME_SUFFIXES.length; k++) {
      var presenceSuffix = PRESENCE_BASENAME_SUFFIXES[k];
      if (lowerBasename.length >= presenceSuffix.length &&
          lowerBasename.slice(-presenceSuffix.length) === presenceSuffix) {
        return {
          role: 'presence',
          traitKey: null,
          sourcePath: sourcePath,
          matchedSuffix: presenceSuffix
        };
      }
    }

    return { role: 'unknown', traitKey: null, sourcePath: sourcePath, matchedSuffix: null };
  };

  // Convenience: just the traitKey, or null when not a registry match.
  utils.traitKeyFromFileName = function (fileName) {
    var result = utils.classifyTraitFileName(fileName);
    return result && result.role === 'trait' ? result.traitKey : null;
  };

  // Normalize a timestamp value (Date/number/string) to epoch ms.
  // Strings without an explicit timezone designator are treated as UTC
  // (same convention as parsePresenceEvents). Returns null when unparseable.
  function normalizeTimestampMs(value) {
    if (value instanceof Date) {
      var t = value.getTime();
      return isNaN(t) ? null : t;
    }
    if (typeof value === 'number') {
      return isFinite(value) ? value : null;
    }
    if (typeof value !== 'string' || !value) return null;
    var trimmed = value.trim();
    if (!trimmed) return null;
    var hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
    var normalized = hasZone ? trimmed : trimmed + 'Z';
    var ms = Date.parse(normalized);
    return isNaN(ms) ? null : ms;
  }

  // True when `value` is a parseable timestamp at or before
  // 2022-12-31T23:59:59Z (a 2022-era placeholder), OR — when
  // `referenceTime` is supplied and parseable — older than
  // referenceTime by more than one year. Missing/unparseable values
  // are NOT placeholders (false); availability/staleness handling for
  // absent payloads lives in parseTraitSnapshotWithMeta.
  utils.isStalePlaceholderTimestamp = function (value, referenceTime) {
    var ms = normalizeTimestampMs(value);
    if (ms === null) return false;

    // 2022-era placeholder cutoff.
    var PLACEHOLDER_CUTOFF_MS = Date.parse('2023-01-01T00:00:00Z');
    if (ms <= PLACEHOLDER_CUTOFF_MS) return true;

    if (referenceTime !== undefined && referenceTime !== null) {
      var refMs = normalizeTimestampMs(referenceTime);
      if (refMs !== null) {
        var ONE_YEAR_MS = 365 * 24 * 60 * 60 * 1000;
        if (refMs - ms > ONE_YEAR_MS) return true;
      }
    }
    return false;
  };

  // Unwrap repeated payload/value object wrappers to the innermost object.
  // Shared by parseTraitSnapshot and parseTraitSnapshotWithMeta.
  function unwrapSnapshotNode(node) {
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
    return node;
  }

  // Extract the outer envelope metadata from a parsed JSONL line.
  function envelopeMeta(parsed) {
    var logTime = parsed.log_time;
    if (logTime === undefined || logTime === null) logTime = parsed.logTime;
    if (logTime === undefined || logTime === null) logTime = parsed.timestamp;

    var entityResourceId = parsed.entity_resource_id;
    if (entityResourceId === undefined || entityResourceId === null) {
      entityResourceId = parsed.entityResourceId;
    }
    if (entityResourceId === undefined || entityResourceId === null) {
      entityResourceId = parsed.device_id;
    }

    return {
      logTime: (logTime === undefined || logTime === null) ? null : logTime,
      entityResourceId: (entityResourceId === undefined || entityResourceId === null)
        ? null : entityResourceId
    };
  }

  // Pick the trait-specific timestamp inside an unwrapped payload.
  function payloadTimestampMs(payload) {
    var candidates = ['timeOfAction', 'time_of_action',
      'structureModeEffectiveTime', 'structure_mode_effective_time',
      'lastUpdateTime', 'last_update_time'];
    for (var i = 0; i < candidates.length; i++) {
      var ms = normalizeTimestampMs(payload[candidates[i]]);
      if (ms !== null) return ms;
    }
    return null;
  }

  // Extract actor info from an unwrapped payload: { method, timeOfAction }
  // or null when absent. Accepts actorMethod/actor_method/actor fields;
  // when the actor is an object, take its method/timeOfAction.
  function extractActor(payload) {
    if (!payload || typeof payload !== 'object') return null;

    var method = payload.actorMethod;
    if (method === undefined || method === null) method = payload.actor_method;

    var actor = payload.actor;
    if (actor && typeof actor === 'object') {
      if (method === undefined || method === null) method = actor.method;
      var timeOfAction = actor.timeOfAction;
      if (timeOfAction === undefined || timeOfAction === null) {
        timeOfAction = actor.time_of_action;
      }
      if (method === undefined || method === null) return null;
      return {
        method: method,
        timeOfAction: (timeOfAction === undefined || timeOfAction === null)
          ? null : timeOfAction
      };
    }

    if (method === undefined || method === null) return null;
    var flatTime = payload.timeOfAction;
    if (flatTime === undefined || flatTime === null) flatTime = payload.time_of_action;
    return {
      method: method,
      timeOfAction: (flatTime === undefined || flatTime === null) ? null : flatTime
    };
  }

  // True when the payload is missing, an empty {} object, or has no
  // meaningful (non-null/undefined) keys.
  function payloadIsMeaningless(payload) {
    if (!payload || typeof payload !== 'object') return true;
    var keys = Object.keys(payload);
    if (keys.length === 0) return true;
    for (var i = 0; i < keys.length; i++) {
      if (payload[keys[i]] !== undefined && payload[keys[i]] !== null) return false;
    }
    return true;
  }

  // Deep-clone a JSON-safe value so callers cannot mutate the decoded
  // envelope (and so extra envelope fields survive verbatim).
  function cloneJsonValue(value) {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (e) {
      return value;
    }
  }

  // Internal rows parser shared by parseTraitSnapshotRows and
  // parseTraitSnapshotWithMeta. Returns one entry per parseable JSONL line
  // in file order, each with the public row fields plus internal
  // _hasWrapper/_timeMs/_hasTime selection metadata. Never throws; returns
  // [] for non-string or unparseable input.
  function parseTraitSnapshotRowsInternal(text, meta) {
    if (typeof text !== 'string') return [];
    meta = (meta && typeof meta === 'object') ? meta : {};

    var traitKey = (typeof meta.traitKey === 'string' && meta.traitKey)
      ? meta.traitKey
      : utils.traitKeyFromFileName(meta.sourcePath);
    var sourcePath = (typeof meta.sourcePath === 'string') ? meta.sourcePath : '';

    var rows = [];
    var lines = text.split(/\r?\n/);

    for (var i = 0; i < lines.length; i++) {
      var parsed = utils.decodeJsonLine(lines[i]);
      if (!parsed || typeof parsed !== 'object') continue;

      var env = envelopeMeta(parsed);
      var hasWrapper = !!(  (parsed.payload && typeof parsed.payload === 'object') ||
        (parsed.value && typeof parsed.value === 'object'));
      var payload = unwrapSnapshotNode(parsed);
      if (!payload || typeof payload !== 'object') continue;

      // Candidate time: envelope log_time first, then payload timestamp.
      var timeMs = normalizeTimestampMs(env.logTime);
      var hasTime = timeMs !== null;
      if (!hasTime) {
        timeMs = payloadTimestampMs(payload);
        hasTime = timeMs !== null;
      }

      // Lines without any payload/value wrapper, or with an empty/meaningless
      // payload, are never available.
      var hasContent = hasWrapper && !payloadIsMeaningless(payload);

      // Staleness: contentless snapshots are stale; a snapshot with content is
      // stale when its winning timestamp is a 2022-era placeholder (or >1 year
      // older than meta.referenceTime when supplied).
      var stale = !hasContent;
      if (hasContent && hasTime &&
          utils.isStalePlaceholderTimestamp(timeMs, meta.referenceTime)) {
        stale = true;
      }

      // Stale snapshots are never available: placeholders must not supply
      // current values. Payload and metadata are still returned for
      // diagnostics.
      var available = hasContent && !stale;

      var entityResourceId = env.entityResourceId;
      if (entityResourceId === null &&
          typeof meta.entityResourceId === 'string' && meta.entityResourceId) {
        entityResourceId = meta.entityResourceId;
      }

      var row = {
        traitKey: traitKey || null,
        sourcePath: sourcePath,
        available: available,
        logTime: env.logTime,
        entityResourceId: entityResourceId,
        payload: payload,
        actor: extractActor(payload),
        actorRawMethod: null, // filled below
        actorMethodLabel: 'Unknown', // filled below
        stale: stale,
        envelope: cloneJsonValue(parsed),
        _hasWrapper: hasWrapper,
        _timeMs: hasTime ? timeMs : 0,
        _hasTime: hasTime
      };

      // Additive actor metadata: prefer the existing actor extraction, then
      // the first non-empty raw method among provenance-field candidates;
      // keep the first parseable timeOfAction across candidates. Existing
      // fields above are unchanged for backwards compatibility.
      var actorInfo = utils.normalizeActorMethod(row.actor ? row.actor.method : null);
      if (!actorInfo.raw) {
        var provenanceActors = utils.extractTraitActors(payload);
        for (var p = 0; p < provenanceActors.length; p++) {
          if (provenanceActors[p].method) {
            actorInfo = utils.normalizeActorMethod(provenanceActors[p].method);
            // Fall back to the first provenance actor for `actor` when the
            // classic actorMethod/actor extraction found nothing.
            if (!row.actor) {
              row.actor = {
                method: provenanceActors[p].method,
                timeOfAction: provenanceActors[p].timeOfAction
              };
            }
            break;
          }
        }
      }
      row.actorRawMethod = actorInfo.raw;
      row.actorMethodLabel = actorInfo.label;

      rows.push(row);
    }

    return rows;
  }

  // Parse every parseable JSONL line into an array of snapshot rows, in file
  // order. Each row keeps the same field shape as parseTraitSnapshotWithMeta
  // results, plus `envelope`: the FULL decoded outer line object (before any
  // payload/value unwrapping), so extra identifiers such as
  // device_resource_id/structure_resource_id survive alongside
  // entity_resource_id. Lines that decode to nothing or have no object
  // payload are skipped. Never throws; returns [] for non-string or
  // unparseable input.
  utils.parseTraitSnapshotRows = function (text, meta) {
    var rows = parseTraitSnapshotRowsInternal(text, meta);
    var result = [];
    for (var i = 0; i < rows.length; i++) {
      var row = rows[i];
      result.push({
        traitKey: row.traitKey,
        sourcePath: row.sourcePath,
        available: row.available,
        logTime: row.logTime,
        entityResourceId: row.entityResourceId,
        payload: row.payload,
        actor: row.actor,
        actorRawMethod: row.actorRawMethod,
        actorMethodLabel: row.actorMethodLabel,
        stale: row.stale,
        envelope: row.envelope
      });
    }
    return result;
  };

  // Parse a trait snapshot preserving envelope metadata.
  // `meta` is optional: { traitKey, sourcePath, entityResourceId,
  // referenceTime }. When meta.traitKey is missing it is derived from
  // meta.sourcePath via traitKeyFromFileName.
  // Returns the winning row object { traitKey, sourcePath, available,
  // logTime, entityResourceId, payload, actor, actorRawMethod,
  // actorMethodLabel, stale, envelope } or null when nothing parseable is
  // found. Selection: prefer lines that carried a payload wrapper; among
  // those prefer timestamped; among timestamped the latest effective time
  // wins (later line wins ties via >=); untimestamped lose to timestamped.
  utils.parseTraitSnapshotWithMeta = function (text, meta) {
    var rows = parseTraitSnapshotRowsInternal(text, meta);
    if (rows.length === 0) return null;

    var best = rows[0];
    for (var i = 1; i < rows.length; i++) {
      var row = rows[i];
      // Prefer entities with a timestamp; among timestamped candidates the
      // latest wins; untimestamped candidates only win when nothing better
      // exists (later line wins ties via >=).
      var better;
      if (row._hasWrapper && !best._hasWrapper) {
        better = true; // prefer lines that actually carried a payload wrapper
      } else if (!row._hasWrapper && best._hasWrapper) {
        better = false;
      } else if (row._hasTime && !best._hasTime) {
        better = true;
      } else if (row._hasTime && best._hasTime) {
        better = row._timeMs >= best._timeMs;
      } else {
        better = true; // both untimestamped: later line wins
      }
      if (better) best = row;
    }

    return {
      traitKey: best.traitKey,
      sourcePath: best.sourcePath,
      available: best.available,
      logTime: best.logTime,
      entityResourceId: best.entityResourceId,
      payload: best.payload,
      actor: best.actor,
      actorRawMethod: best.actorRawMethod,
      actorMethodLabel: best.actorMethodLabel,
      stale: best.stale,
      envelope: best.envelope
    };
  };

  // -----------------------------------------------------------------
  // Multi-entity trait snapshot aggregation.
  //
  // collectTraitSnapshots turns a list of uploaded files (file-list or zip
  // shapes: { name | sourcePath, text }) into a normalized map keyed by
  // traitKey. mergeTraitSnapshots unions or replaces previously collected
  // buckets. deriveFlatTraits derives the backward-compatible flat
  // { traitKey: payload } map for legacy consumers.
  // -----------------------------------------------------------------

  // Persistence key under which the trait snapshot map is stored.
  utils.TRAIT_SNAPSHOT_EXTENSION_KEY = 'traitSnapshots';

  // Version marker stored alongside the persisted trait snapshot extension
  // (currentTraits.traitSnapshotVersion). Bump when the persisted snapshot
  // shape changes.
  utils.TRAIT_SNAPSHOT_PERSIST_VERSION = 1;

  // Keys reserved for the persisted trait/message-center extension inside
  // currentTraits. They never collide with registry traitKeys.
  var TRAIT_EXTENSION_KEYS = {
    traitSnapshots: true,
    userMessages: true,
    traitSnapshotVersion: true
  };

  // Create an empty bucket for a traitKey.
  function createTraitBucket(traitKey) {
    return {
      traitKey: traitKey,
      group: utils.traitGroupForKey(traitKey) || null,
      entries: [],
      latest: null,
      available: false,
      stale: true,
      sourcePaths: [],
      entityResourceIds: [],
      actorRawMethod: null,
      actorMethodLabel: 'Unknown',
      actorTimeOfAction: null,
      logTime: null
    };
  }

  // Effective timestamp (epoch ms) of a parsed snapshot: envelope log_time
  // first, then the trait-specific payload timestamp (same candidates as
  // parseTraitSnapshotWithMeta). Returns null when unparseable.
  function snapshotEffectiveMs(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return null;
    var ms = normalizeTimestampMs(snapshot.logTime);
    if (ms !== null) return ms;
    var payload = snapshot.payload;
    if (payload && typeof payload === 'object') {
      return payloadTimestampMs(payload);
    }
    return null;
  }

  // Group key for snapshot dedupe: sourcePath + entityResourceId +
  // effective timestamp. The effective timestamp is snapshot.logTime when
  // present, otherwise the trait-specific payload timestamp computed the
  // same way as snapshotEffectiveMs (payloadTimestampMs on snapshot.payload,
  // falling back to the payload nested inside snapshot.envelope). This keeps
  // two snapshots that share sourcePath + entityResourceId but carry
  // different payload timestamps (and no log_time) distinct instead of
  // collapsing them. Returns null when all identity components are empty so
  // callers never dedupe anonymous snapshots.
  function snapshotGroupKey(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return null;
    var sourcePath = (typeof snapshot.sourcePath === 'string') ? snapshot.sourcePath : '';
    var entityResourceId = (snapshot.entityResourceId === undefined ||
      snapshot.entityResourceId === null) ? '' : String(snapshot.entityResourceId);

    // Effective timestamp: logTime first, then the trait-specific payload
    // timestamp (snapshot.payload, then the envelope's payload).
    var effectiveTime = '';
    if (snapshot.logTime !== undefined && snapshot.logTime !== null &&
        snapshot.logTime !== '') {
      effectiveTime = String(snapshot.logTime);
    } else {
      var payload = snapshot.payload;
      if (payload && typeof payload === 'object') {
        var payloadMs = payloadTimestampMs(payload);
        if (payloadMs !== null) effectiveTime = String(payloadMs);
      }
      if (!effectiveTime) {
        var envelope = snapshot.envelope;
        if (envelope && typeof envelope === 'object' &&
            envelope.payload && typeof envelope.payload === 'object') {
          var envelopeMs = payloadTimestampMs(envelope.payload);
          if (envelopeMs !== null) effectiveTime = String(envelopeMs);
        }
      }
    }

    if (!sourcePath && !entityResourceId && !effectiveTime) return null;
    return sourcePath + '\u0000' + entityResourceId + '\u0000' + effectiveTime;
  }

  // Canonical JSON serialization of a value: object keys sorted
  // alphabetically (recursively) so property order cannot cause false
  // mismatches, JSON-safe primitives, and a String(value) fallback when
  // JSON.stringify throws (circular structures, BigInt, ...).
  function canonicalJsonValue(value) {
    if (value === null || value === undefined) return 'null';
    var type = typeof value;
    if (type === 'string') return JSON.stringify(value);
    if (type === 'number') return isFinite(value) ? String(value) : 'null';
    if (type === 'boolean') return value ? 'true' : 'false';
    if (type === 'function' || type === 'symbol') return 'null';
    if (Array.isArray(value)) {
      var items = [];
      for (var i = 0; i < value.length; i++) {
        items.push(canonicalJsonValue(value[i]));
      }
      return '[' + items.join(',') + ']';
    }
    if (type === 'object') {
      try {
        var keys = Object.keys(value).sort();
        var parts = [];
        for (var k = 0; k < keys.length; k++) {
          parts.push(JSON.stringify(keys[k]) + ':' + canonicalJsonValue(value[keys[k]]));
        }
        return '{' + parts.join(',') + '}';
      } catch (e) {
        // Fall through to the String fallback below.
      }
    }
    try {
      return JSON.stringify(String(value));
    } catch (e2) {
      return 'null';
    }
  }

  // True when a payload key looks like an identifier: exactly `id`, or
  // ending in `_id`, `Id`, `ID`, `Ids`, `IDs` or `_ids` (entity_resource_id,
  // device_resource_id, structure_resource_id, resource_id, deviceId,
  // deviceID, deviceIds, deviceIDs, device_ids, ...). Plural/collection
  // identifier keys are identifier-shaped too: their values are recorded as
  // canonical JSON (object/array values included) AND walked recursively for
  // nested identifier leaves by payloadProvenanceKey.
  function isIdentifierKey(key) {
    if (typeof key !== 'string' || !key) return false;
    if (key === 'id') return true;
    if (key.length >= 3 && key.slice(-3) === '_id') return true;
    if (key.length >= 2 && key.slice(-2) === 'Id') return true;
    if (key.length >= 2 && key.slice(-2) === 'ID') return true;
    if (key.length >= 3 && key.slice(-3) === 'Ids') return true;
    if (key.length >= 3 && key.slice(-3) === 'IDs') return true;
    if (key.length >= 4 && key.slice(-4) === '_ids') return true;
    return false;
  }

  // Payload-provenance digest for ONE payload: walks the payload recursively
  // (arrays included, depth-guarded) and collects every leaf whose KEY looks
  // like an identifier, serializing them as sorted `path=canonicalJsonValue`
  // pairs joined with \u0001. Identifier keys whose value is an object/array
  // ALSO record their own canonical value (so wrapped identifiers such as
  // `deviceId: { value: 'sensor-a' }` are distinguished) AND recurse into the
  // value to collect nested identifier-like leaves. Returns '' when the
  // payload carries no identifier leaves. Never throws.
  function payloadProvenanceKey(payload) {
    var collected = [];
    var guard = 0;
    function walk(node, path, depth) {
      if (guard++ > 4096) return;
      if (depth > 24) return;
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        for (var i = 0; i < node.length; i++) {
          walk(node[i], path + '[' + i + ']', depth + 1);
        }
        return;
      }
      var keys;
      try {
        keys = Object.keys(node);
      } catch (e) {
        return;
      }
      for (var k = 0; k < keys.length; k++) {
        var key = keys[k];
        var childPath = path ? (path + '.' + key) : key;
        var value = node[key];
        if (isIdentifierKey(key)) {
          collected.push(childPath + '=' + canonicalJsonValue(value));
          if (value && typeof value === 'object') {
            walk(value, childPath, depth + 1);
          }
        } else if (value && typeof value === 'object') {
          walk(value, childPath, depth + 1);
        }
      }
    }
    try {
      walk(payload, '', 0);
    } catch (e2) {
      return '';
    }
    collected.sort();
    return collected.join('\u0001');
  }

  // Walk the unwrap chain (payload/value nesting, the same rule
  // unwrapSnapshotNode applies) starting at `node`. When the fully unwrapped
  // node's canonical JSON matches payloadDigestForCompare, return the key
  // chain from the root key down to the nested key that PRODUCED the payload
  // (e.g. ['value', 'payload']); otherwise return null. Only the final hop
  // of the chain is the producing container key; earlier hops are wrappers
  // whose other keys (provenance identifiers) must stay in the envelope
  // digest.
  function findPayloadProducerPath(node, payloadDigestForCompare, chain) {
    var current = node;
    var currentChain = chain;
    var bestChain = null;
    var guard = 0;
    while (current && typeof current === 'object' &&
        !Array.isArray(current) && guard++ < 32) {
      var unwrapped = unwrapSnapshotNode(current);
      if (canonicalJsonValue(unwrapped) === payloadDigestForCompare) {
        // Remember this chain, but keep descending: the DEEPEST matching
        // chain ends at the key that directly holds the payload, so only
        // that one hop is deleted and wrapper siblings survive.
        bestChain = currentChain;
      }
      var descended = false;
      if (current.payload && typeof current.payload === 'object' &&
          !Array.isArray(current.payload)) {
        current = current.payload;
        currentChain = currentChain.concat(['payload']);
        descended = true;
      } else if (current.value && typeof current.value === 'object' &&
          !Array.isArray(current.value)) {
        current = current.value;
        currentChain = currentChain.concat(['value']);
        descended = true;
      }
      if (!descended) break;
    }
    return bestChain;
  }

  // Canonical equivalence PARTS for ONE snapshot: the group key
  // (sourcePath + entityResourceId + effective timestamp), the FULL decoded
  // envelope serialized with all own keys — excluding ONLY the container
  // key(s) that produced the unwrapped payload (detected by identity, never
  // by hardcoded field names, so provenance identifiers nested inside wrapper
  // containers such as params/value still count) — and the payload's
  // canonical JSON (sorted keys). Returns null when the group key is null so
  // callers never dedupe anonymous snapshots.
  function snapshotEquivalenceParts(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return null;
    var groupKey = snapshotGroupKey(snapshot);
    if (groupKey === null) return null;

    var envelope = (snapshot.envelope && typeof snapshot.envelope === 'object'
      && !Array.isArray(snapshot.envelope)) ? snapshot.envelope : null;
    var payload = (snapshot.payload && typeof snapshot.payload === 'object'
      && !Array.isArray(snapshot.payload)) ? snapshot.payload : null;

    // Paths (key chains) inside the envelope that produced the unwrapped
    // payload, walked with the SAME payload/value nesting the parser uses
    // (unwrapSnapshotNode). Only the specific container key(s) on those
    // paths are excluded from the envelope digest so the payload is not
    // double-counted; any OTHER keys of a wrapper container (e.g. a
    // device_resource_id nested next to the payload) stay in the digest.
    // The envelope is a decoded CLONE of the source line, so the comparison
    // is canonical-JSON based rather than object-identity based.
    var producedPaths = [];
    if (envelope && payload !== null) {
      var payloadDigestForCompare = canonicalJsonValue(payload);
      var envKeys = Object.keys(envelope);
      for (var i = 0; i < envKeys.length; i++) {
        var path = findPayloadProducerPath(envelope[envKeys[i]],
          payloadDigestForCompare, [envKeys[i]]);
        if (path) producedPaths.push(path);
      }
    }

    // Deep-clone the envelope minus the produced paths, then digest every
    // remaining own key with canonical JSON (sorted keys).
    var digestSource = cloneJsonValue(envelope);
    for (var p = 0; p < producedPaths.length; p++) {
      var chain = producedPaths[p];
      var node = digestSource;
      for (var c = 0; c < chain.length - 1; c++) {
        if (!node || typeof node !== 'object' ||
            node[chain[c]] === undefined || node[chain[c]] === null) {
          node = null;
          break;
        }
        node = node[chain[c]];
      }
      if (node && typeof node === 'object') {
        delete node[chain[chain.length - 1]];
      }
    }

    var envParts = [];
    if (digestSource && typeof digestSource === 'object') {
      var keys = Object.keys(digestSource);
      for (var k = 0; k < keys.length; k++) {
        var envKey = keys[k];
        envParts.push(envKey + '=' +
          canonicalJsonValue(digestSource[envKey]));
      }
    }
    envParts.sort();

    return {
      groupKey: groupKey,
      envelopeDigest: envParts.join('\u0001'),
      payloadProvenance: payloadProvenanceKey(payload),
      payloadDigest: canonicalJsonValue(payload)
    };
  }

  // Shared key-building helper: the ONE canonical equivalence record string
  // for a snapshotEquivalenceParts result. Used by snapshotEquivalenceRecord,
  // buildSnapshotEquivalenceIndex AND insertSnapshotIntoBucket so the index
  // and the insert path can never drift apart.
  function recordForParts(parts) {
    if (!parts) return null;
    return parts.groupKey + '\u0000' + parts.envelopeDigest +
      '\u0000' + parts.payloadProvenance + '\u0000' + parts.payloadDigest;
  }

  // Canonical equivalence record (string key) for ONE snapshot, assembled
  // from snapshotEquivalenceParts. Returns null for anonymous snapshots.
  function snapshotEquivalenceRecord(snapshot) {
    var parts = snapshotEquivalenceParts(snapshot);
    if (parts === null) return null;
    return recordForParts(parts);
  }

  // Build the equivalence index for a bucket's entries: map of
  // equivalenceRecord -> slot index. Both collectTraitSnapshots and
  // mergeTraitSnapshots build their index with THIS helper so slot indices
  // can never drift between the two call sites.
  function buildSnapshotEquivalenceIndex(entries) {
    var index = Object.create(null);
    if (!Array.isArray(entries)) return index;
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!entry || typeof entry !== 'object') continue;
      var parts = snapshotEquivalenceParts(entry);
      if (parts === null) continue;
      index[recordForParts(parts)] = { parts: parts, slot: i };
    }
    return index;
  }

  // Shared insert helper used by BOTH collectTraitSnapshots and
  // mergeTraitSnapshots (merge mode): ONE rule — dedupe on the full canonical
  // equivalence record (groupKey + envelopeDigest + payloadProvenance +
  // payloadDigest, built by recordForParts). An identical record is an
  // idempotent exact re-upload (no-op); EVERYTHING else is appended, so
  // distinct payloads for the same group key / envelope provenance are kept
  // as separate entries. Latest selection is handled by selectTraitBucketLatest
  // (newest effective timestamp wins; ties -> later entry wins; timestamped
  // beats untimestamped). Keeps bucket.entries and equivalenceIndex slots in
  // sync. Never throws.
  function insertSnapshotIntoBucket(bucket, equivalenceIndex, snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    var parts = snapshotEquivalenceParts(snapshot);
    if (parts === null) {
      // Anonymous snapshot: never deduped, always appended.
      bucket.entries.push(snapshot);
      return;
    }
    var record = recordForParts(parts);
    if (Object.prototype.hasOwnProperty.call(equivalenceIndex, record)) {
      // Identical canonical equivalence record: idempotent re-upload, no-op.
      return;
    }
    var newSlot = bucket.entries.length;
    bucket.entries.push(snapshot);
    equivalenceIndex[record] = { parts: parts, slot: newSlot };
  }

  // True when the snapshot carries a non-empty payload object.
  function snapshotHasPayload(snapshot) {
    return !!(snapshot && typeof snapshot === 'object' &&
      snapshot.payload && typeof snapshot.payload === 'object' &&
      !payloadIsMeaningless(snapshot.payload));
  }

  // Select the latest snapshot of a bucket's entries.
  //
  // Preference order:
  //   1. available && !stale snapshots with the newest effective timestamp
  //      (ties: later entry wins, matching parseTraitSnapshotWithMeta);
  //   2. otherwise the newest diagnostic snapshot (stale/unavailable), so
  //      latest still records something for diagnostics.
  // Returns null when there are no entries.
  function selectTraitBucketLatest(bucket) {
    var entries = bucket.entries;
    if (!entries || entries.length === 0) return null;

    var bestFresh = null;
    var bestFreshMs = -Infinity;
    var bestAny = null;
    var bestAnyMs = -Infinity;

    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!entry || typeof entry !== 'object') continue;
      var ms = snapshotEffectiveMs(entry);
      var hasTime = ms !== null;
      var isFresh = entry.available === true && entry.stale !== true;

      // Fresh candidates: prefer timestamped; newest wins; ties -> later.
      if (isFresh) {
        var freshBetter;
        if (bestFresh === null) {
          freshBetter = true;
        } else if (hasTime && bestFreshMs > -Infinity) {
          freshBetter = ms >= bestFreshMs;
        } else if (!hasTime && bestFreshMs > -Infinity) {
          freshBetter = false; // timestamped beats untimestamped
        } else {
          freshBetter = true; // both untimestamped: later wins
        }
        if (freshBetter) {
          bestFresh = entry;
          bestFreshMs = hasTime ? ms : -Infinity;
        }
        continue;
      }

      // Diagnostic candidates: newest effective timestamp wins; untimestamped
      // lose to timestamped; ties -> later.
      var anyBetter;
      if (bestAny === null) {
        anyBetter = true;
      } else if (hasTime && bestAnyMs > -Infinity) {
        anyBetter = ms >= bestAnyMs;
      } else if (!hasTime && bestAnyMs > -Infinity) {
        anyBetter = false;
      } else {
        anyBetter = true;
      }
      if (anyBetter) {
        bestAny = entry;
        bestAnyMs = hasTime ? ms : -Infinity;
      }
    }

    return bestFresh || bestAny;
  }

  // Recompute the derived fields of a bucket (latest/available/stale/logTime
  // /actor metadata/sourcePaths/entityResourceIds) from its entries.
  // Mutates and returns the bucket.
  function recomputeTraitBucket(bucket) {
    var entries = bucket.entries || [];

    // De-duplicated union lists.
    var sourcePaths = [];
    var entityResourceIds = [];
    var seenSource = Object.create(null);
    var seenEntity = Object.create(null);
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.sourcePath === 'string' && entry.sourcePath &&
          !seenSource[entry.sourcePath]) {
        seenSource[entry.sourcePath] = true;
        sourcePaths.push(entry.sourcePath);
      }
      if (entry.entityResourceId !== undefined && entry.entityResourceId !== null &&
          !seenEntity[entry.entityResourceId]) {
        seenEntity[entry.entityResourceId] = true;
        entityResourceIds.push(entry.entityResourceId);
      }
    }
    bucket.sourcePaths = sourcePaths;
    bucket.entityResourceIds = entityResourceIds;

    var latest = selectTraitBucketLatest(bucket);
    bucket.latest = latest;

    var available = false;
    var stale = true;
    for (var j = 0; j < entries.length; j++) {
      var cand = entries[j];
      if (!cand || typeof cand !== 'object') continue;
      if (cand.available === true && cand.stale !== true) {
        available = true;
        break;
      }
    }
    bucket.available = available;

    if (available) {
      bucket.stale = false;
    } else {
      // Only stale/empty snapshots exist (or none): stale is true —
      // placeholders and contentless snapshots must never look fresh.
      bucket.stale = true;
    }

    if (latest && typeof latest === 'object') {
      bucket.logTime = (latest.logTime === undefined || latest.logTime === null)
        ? null : latest.logTime;
      bucket.actorRawMethod = (latest.actorRawMethod === undefined ||
        latest.actorRawMethod === null) ? null : latest.actorRawMethod;
      bucket.actorMethodLabel = (typeof latest.actorMethodLabel === 'string' &&
        latest.actorMethodLabel) ? latest.actorMethodLabel : 'Unknown';
      var actor = latest.actor;
      bucket.actorTimeOfAction = (actor && actor.timeOfAction !== undefined &&
        actor.timeOfAction !== null) ? actor.timeOfAction : null;
    } else {
      bucket.logTime = null;
      bucket.actorRawMethod = null;
      bucket.actorMethodLabel = 'Unknown';
      bucket.actorTimeOfAction = null;
    }

    return bucket;
  }

  // Collect trait snapshots from uploaded entries into a normalized map
  // keyed by traitKey.
  //
  // entries: array of { name | sourcePath, text }. `name` is the file-list
  // shape; `sourcePath` is the zip shape; either is accepted and both are
  // honored (name wins when both are present). Each entry is classified
  // with classifyTraitFileName; non-trait entries (hvac/presence/unknown)
  // are skipped. Trait entries are parsed with parseTraitSnapshotWithMeta
  // and aggregated so that every parsed snapshot is retained (multi-entity /
  // multi-file provenance is never collapsed).
  //
  // options: { referenceTime } — forwarded to parseTraitSnapshotWithMeta
  // for staleness reference. Never throws on garbage input.
  //
  // Returns an object map keyed by traitKey with bucket shape
  // { traitKey, group, entries, latest, available, stale, sourcePaths,
  //   entityResourceIds, actorRawMethod, actorMethodLabel,
  //   actorTimeOfAction, logTime }.
  utils.collectTraitSnapshots = function (entries, options) {
    var opts = (options && typeof options === 'object' && !Array.isArray(options))
      ? options : {};
    var result = {};
    if (!Array.isArray(entries)) return result;

    // Equivalence index for idempotent re-uploads: traitKey -> map of
    // canonical equivalence record -> { parts, slot } in that bucket's
    // entries (kept in sync with bucket.entries as entries are added).
    // Built with the SAME helper mergeTraitSnapshots uses.
    var equivalenceIndexes = {};

    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (entry === null || entry === undefined) continue;

      // Accept both { name, text } and { sourcePath, text } shapes.
      var sourcePath = '';
      if (typeof entry === 'object' && !Array.isArray(entry)) {
        if (typeof entry.name === 'string' && entry.name) {
          sourcePath = entry.name;
        } else if (typeof entry.sourcePath === 'string' && entry.sourcePath) {
          sourcePath = entry.sourcePath;
        }
      } else if (typeof entry === 'string') {
        sourcePath = entry;
      }
      var text = (entry && typeof entry === 'object') ? entry.text : null;
      if (typeof text !== 'string') continue;

      var classification = utils.classifyTraitFileName(sourcePath);
      if (!classification || classification.role !== 'trait') continue;
      var traitKey = classification.traitKey;
      if (!traitKey) continue;

      // Parse EVERY parseable row of the file (multi-row trait files keep
      // all rows: two thermostats in one prefixed JSONL file retain both
      // entityResourceId/envelope/logTime/sourcePath values). Falls back to
      // a single-row parse when parseTraitSnapshotRows is unavailable
      // (degraded environment).
      var parsedRows;
      if (typeof utils.parseTraitSnapshotRows === 'function') {
        parsedRows = utils.parseTraitSnapshotRows(text, {
          traitKey: traitKey,
          sourcePath: sourcePath,
          referenceTime: opts.referenceTime
        });
        if (!Array.isArray(parsedRows)) parsedRows = [];
      } else {
        var single = utils.parseTraitSnapshotWithMeta(text, {
          traitKey: traitKey,
          sourcePath: sourcePath,
          referenceTime: opts.referenceTime
        });
        parsedRows = single ? [single] : [];
      }
      if (parsedRows.length === 0) continue;

      var bucket = result[traitKey];
      if (!bucket) {
        bucket = createTraitBucket(traitKey);
        result[traitKey] = bucket;
        equivalenceIndexes[traitKey] = buildSnapshotEquivalenceIndex(
          bucket.entries);
      }

      for (var r = 0; r < parsedRows.length; r++) {
        var parsed = parsedRows[r];
        if (!parsed || typeof parsed !== 'object') continue;

        // Dedupe on the ONE canonical equivalence record (group key +
        // full envelope provenance + payload) so re-uploads are idempotent.
        // An identical record is a no-op; every other snapshot (including
        // distinct payloads for the same group key / envelope provenance)
        // is appended as a separate entry — latest selection is handled by
        // selectTraitBucketLatest.
        insertSnapshotIntoBucket(bucket, equivalenceIndexes[traitKey],
          parsed);
      }
    }

    // Recompute derived fields for every bucket.
    var keys = Object.keys(result);
    for (var k = 0; k < keys.length; k++) {
      recomputeTraitBucket(result[keys[k]]);
    }
    return result;
  };

  // Merge two trait snapshot maps produced by collectTraitSnapshots.
  //
  // existing: the previously stored map (or null/undefined).
  // incoming: freshly collected map (or null/undefined).
  // options: { mode } — 'merge' (default) unions entries per traitKey and
  //   recomputes latest/availability; 'replace' drops previous entries for
  //   any traitKey present in incoming.
  //
  // Returns a new map; neither input is mutated. Never throws.
  utils.mergeTraitSnapshots = function (existing, incoming, options) {
    var opts = (options && typeof options === 'object' && !Array.isArray(options))
      ? options : {};
    var mode = (opts.mode === 'replace') ? 'replace' : 'merge';
    var result = {};

    function cloneBucket(bucket) {
      if (!bucket || typeof bucket !== 'object') return null;
      var copy = createTraitBucket(bucket.traitKey || null);
      copy.entries = Array.isArray(bucket.entries) ? bucket.entries.slice() : [];
      return copy;
    }

    function mergeInto(target, source) {
      if (!source || typeof source !== 'object') return;
      var keys = Object.keys(source);
      for (var k = 0; k < keys.length; k++) {
        var traitKey = keys[k];
        var sourceBucket = source[traitKey];
        if (!sourceBucket || typeof sourceBucket !== 'object') continue;
        var targetBucket = target[traitKey];
        if (!targetBucket) {
          target[traitKey] = cloneBucket(sourceBucket);
          continue;
        }
        if (mode === 'replace') {
          target[traitKey] = cloneBucket(sourceBucket);
          continue;
        }
        // merge: union entries through the SAME canonical equivalence rule
        // used by collectTraitSnapshots. Build a fresh entries array +
        // equivalence index from the target entries with the shared index
        // builder, then fold in the source entries with the shared insert
        // helper so neither input is mutated and the merge matches
        // collection exactly.
        var mergedEntries = Array.isArray(targetBucket.entries)
          ? targetBucket.entries.slice() : [];
        var equivalenceIndex = buildSnapshotEquivalenceIndex(mergedEntries);
        var sourceEntries = Array.isArray(sourceBucket.entries)
          ? sourceBucket.entries : [];
        for (var s = 0; s < sourceEntries.length; s++) {
          insertSnapshotIntoBucket({ entries: mergedEntries },
            equivalenceIndex, sourceEntries[s]);
        }
        targetBucket.entries = mergedEntries;
      }
    }

    mergeInto(result, existing);
    mergeInto(result, incoming);

    // Recompute derived fields for every merged bucket.
    var resultKeys = Object.keys(result);
    for (var r = 0; r < resultKeys.length; r++) {
      recomputeTraitBucket(result[resultKeys[r]]);
    }
    return result;
  };

  // Derive the backward-compatible flat map { traitKey: payload } from a
  // trait snapshot map. Includes ONLY trait keys whose bucket is
  // available && !stale and whose latest payload is a non-empty object
  // (empty {} payloads and stale placeholders are never exposed). This keeps
  // legacy consumers (worker, chart extras, UI) working.
  // Never throws on garbage input.
  utils.deriveFlatTraits = function (traitSnapshots) {
    var flat = {};
    if (!traitSnapshots || typeof traitSnapshots !== 'object'
        || Array.isArray(traitSnapshots)) {
      return flat;
    }
    var keys = Object.keys(traitSnapshots);
    for (var i = 0; i < keys.length; i++) {
      var traitKey = keys[i];
      var bucket = traitSnapshots[traitKey];
      if (!bucket || typeof bucket !== 'object') continue;
      if (bucket.available !== true || bucket.stale === true) continue;
      var latest = bucket.latest;
      if (!latest || typeof latest !== 'object') continue;
      var payload = latest.payload;
      if (!payload || typeof payload !== 'object') continue;
      if (payloadIsMeaningless(payload)) continue;
      flat[traitKey] = payload;
    }
    return flat;
  };

  // -----------------------------------------------------------------
  // Eco snapshot / settings normalization helpers.
  // These map raw Nest enum values to display labels while preserving
  // the raw values wherever they are stored. Pure ES5; never throws.
  // -----------------------------------------------------------------

  // Normalize a raw actor-method enum value into { raw, label }. `raw` is
  // the original enum string (or null when absent/non-string); `label` is
  // the display label from normalizeActorMethodLabel ('Local', 'Mobile app',
  // 'Schedule learning', 'System/Utility', 'Unknown'). Raw values are never
  // modified. Never throws.
  utils.normalizeActorMethod = function (method) {
    var raw = (typeof method === 'string' && method) ? method : null;
    return {
      raw: raw,
      label: utils.normalizeActorMethodLabel(raw)
    };
  };

  // Extract actor candidates from documented provenance fields of an
  // (unwrapped) payload: currentActorInfo, originatedBy, lastUpdatedBy,
  // initiatedBy, ecoModeActor and hvacActor. Each field may hold a string
  // method or an object with .method/.timeOfAction/.time_of_action.
  // Returns an array of { field, method, methodLabel, timeOfAction } for
  // every field carrying a non-empty raw method, in field order. Never
  // throws.
  utils.extractTraitActors = function (payload) {
    var fields = ['currentActorInfo', 'originatedBy', 'lastUpdatedBy',
      'initiatedBy', 'ecoModeActor', 'hvacActor'];
    var actors = [];
    if (!payload || typeof payload !== 'object') return actors;
    for (var i = 0; i < fields.length; i++) {
      var field = fields[i];
      var value = payload[field];
      if (value === undefined || value === null) continue;
      var method = null;
      var timeOfAction = null;
      if (typeof value === 'string') {
        method = value;
      } else if (typeof value === 'object' && !Array.isArray(value)) {
        if (typeof value.method === 'string') method = value.method;
        timeOfAction = value.timeOfAction;
        if (timeOfAction === undefined || timeOfAction === null) {
          timeOfAction = value.time_of_action;
        }
      }
      if (!method) continue;
      actors.push({
        field: field,
        method: method,
        methodLabel: utils.normalizeActorMethodLabel(method),
        timeOfAction: (timeOfAction === undefined || timeOfAction === null)
          ? null : timeOfAction
      });
    }
    return actors;
  };

  // Map raw actor-method enum values to display labels. Accepts fully
  // qualified values (HVAC_ACTOR_METHOD_LOCAL, ..._MOBILE_APP, ..._PHONE,
  // ..._APP, ..._SCHEDULE_LEARNING, ..._STRUCTURE_OR_UTILITY, ..._SYSTEM,
  // ..._UTILITY), bare suffixes, and case-insensitive variants. Unknown or
  // missing input -> 'Unknown'. Raw values are never modified here.
  utils.normalizeActorMethodLabel = function (method) {
    if (typeof method !== 'string' || !method) return 'Unknown';
    var key = method.toUpperCase();
    // Strip a common enum prefix if present so bare suffixes also match.
    var prefix = 'HVAC_ACTOR_METHOD_';
    if (key.indexOf(prefix) === 0) key = key.slice(prefix.length);

    if (key.indexOf('SCHEDULE_LEARNING') !== -1) return 'Schedule learning';
    if (key.indexOf('MOBILE_APP') !== -1 ||
        key.indexOf('PHONE') !== -1 ||
        key.indexOf('IOS') !== -1 ||
        key === 'APP' || key.indexOf('_APP') !== -1) {
      return 'Mobile app';
    }
    if (key.indexOf('LOCAL') !== -1) return 'Local';
    if (key.indexOf('STRUCTURE_OR_UTILITY') !== -1 ||
        key.indexOf('SYSTEM') !== -1 ||
        key.indexOf('UTILITY') !== -1 ||
        key.indexOf('NOBODY') !== -1) {
      return 'System/Utility';
    }
    return 'Unknown';
  };

  // Map raw change-reason enum values to display labels. Accepts fully
  // qualified values (ECO_MODE_CHANGE_REASON_OCCUPANCY, ..._SCHEDULE,
  // ..._APP, ..._MANUAL, ..._GEOFENCE, ..._UNKNOWN) and bare suffixes,
  // case-insensitively. Unmapped/missing input -> 'Unknown'.
  utils.normalizeChangeReasonLabel = function (reason) {
    if (typeof reason !== 'string' || !reason) return 'Unknown';
    var key = reason.toUpperCase();
    var prefix = 'ECO_MODE_CHANGE_REASON_';
    if (key.indexOf(prefix) === 0) key = key.slice(prefix.length);

    if (key === 'OCCUPANCY' || key.indexOf('OCCUPANCY') !== -1) return 'Occupancy';
    if (key.indexOf('SCHEDULE') !== -1) return 'Schedule';
    if (key.indexOf('GEOFENCE') !== -1 || key.indexOf('GEO_FENCE') !== -1) return 'Geofence';
    if (key === 'MANUAL' || key.indexOf('MANUAL') !== -1) return 'Manual';
    if (key === 'APP' || key.indexOf('APP') !== -1 || key.indexOf('PHONE') !== -1) return 'App';
    return 'Unknown';
  };

  // Derive a boolean active state from a raw eco mode value. Handles
  // boolean modes and raw enum strings (..._ACTIVE -> true, ..._INACTIVE
  // -> false). Returns null for missing/unrecognized values so callers can
  // distinguish "unknown" from an explicit false.
  function ecoActiveFromRawMode(rawMode) {
    if (typeof rawMode === 'boolean') return rawMode;
    if (typeof rawMode !== 'string' || !rawMode) return null;
    var key = rawMode.toUpperCase();
    if (key.indexOf('INACTIVE') !== -1) return false;
    if (key.indexOf('ACTIVE') !== -1) return true;
    return null;
  }

  // Pick the first non-null value among candidate keys of `obj`.
  function firstNonNull(obj, keys) {
    for (var i = 0; i < keys.length; i++) {
      var v = obj[keys[i]];
      if (v !== undefined && v !== null) return v;
    }
    return null;
  }

  // Derive a source name from a snapshot's sourcePath basename
  // (e.g. '.../ecomodestatetrait.jsonl' -> 'ecomodestatetrait').
  function sourceFromSnapshot(snapshot) {
    var sourcePath = null;
    if (snapshot && typeof snapshot === 'object') {
      sourcePath = snapshot.sourcePath;
      if (sourcePath === undefined || sourcePath === null) {
        sourcePath = snapshot.source_path;
      }
    }
    if (typeof sourcePath !== 'string' || !sourcePath) return null;
    var base = sourcePath;
    var slash = base.lastIndexOf('/');
    if (slash !== -1) base = base.slice(slash + 1);
    var dot = base.lastIndexOf('.');
    if (dot > 0) base = base.slice(0, dot);
    return base || null;
  }

  // Normalize an Eco snapshot into a display-ready record.
  // Accepts:
  //   - a parseTraitSnapshotWithMeta result ({ available, payload, ... }),
  //   - a raw unwrapped payload object,
  //   - a traitSnapshots-style map entry (same shape as above).
  // Returns { available, rawMode, active, displayState, actorMethod,
  // actorLabel, actorTimeOfAction, changeReason, changeReasonLabel,
  // logTime, entityResourceId, source }. `source` defaults to
  // 'ecoModeStateTrait' (or the snapshot's sourcePath-derived name) and can
  // be overridden via options.source. Never throws on non-object input.
  utils.normalizeEcoSnapshot = function (snapshot, options) {
    var opts = (options && typeof options === 'object') ? options : {};

    var result = {
      available: false,
      rawMode: null,
      active: null,
      displayState: 'Unknown',
      actorMethod: null,
      actorLabel: 'Unknown',
      actorTimeOfAction: null,
      changeReason: null,
      changeReasonLabel: 'Unknown',
      logTime: null,
      entityResourceId: null,
      source: 'ecoModeStateTrait'
    };

    if (!snapshot || typeof snapshot !== 'object') return result;

    // Envelope metadata: parseTraitSnapshotWithMeta results carry
    // available/logTime/entityResourceId/stale; raw payloads do not.
    var hasEnvelope = Object.prototype.hasOwnProperty.call(snapshot, 'available') ||
      Object.prototype.hasOwnProperty.call(snapshot, 'stale') ||
      Object.prototype.hasOwnProperty.call(snapshot, 'payload');

    var available = false;
    var payload = null;
    if (hasEnvelope) {
      payload = (snapshot.payload && typeof snapshot.payload === 'object')
        ? snapshot.payload : null;
      if (snapshot.available === undefined) {
        // traitSnapshots-style entry without an explicit availability flag.
        available = !payloadIsMeaningless(payload);
      } else {
        available = snapshot.available === true && snapshot.stale !== true;
      }
    } else {
      // Raw payload or traitSnapshots-style entry: look for a nested
      // payload/value wrapper, otherwise treat the object itself as payload.
      var nested = snapshot.payload || snapshot.value || snapshot.data;
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        payload = nested;
      } else {
        payload = snapshot;
      }
      available = !payloadIsMeaningless(payload);
    }

    if (snapshot.logTime !== undefined && snapshot.logTime !== null) {
      result.logTime = snapshot.logTime;
    }
    if (snapshot.entityResourceId !== undefined && snapshot.entityResourceId !== null) {
      result.entityResourceId = snapshot.entityResourceId;
    }

    // Source: explicit override > sourcePath-derived name > default.
    if (typeof opts.source === 'string' && opts.source) {
      result.source = opts.source;
    } else {
      var derived = sourceFromSnapshot(snapshot);
      if (derived) result.source = derived;
    }

    if (!available || !payload) return result;
    result.available = true;

    // Raw mode from ecoMode/mode/ecoModeState/currentEcoMode-style fields.
    var rawMode = firstNonNull(payload, [
      'ecoMode', 'eco_mode', 'mode', 'ecoModeState', 'eco_mode_state',
      'currentEcoMode', 'current_eco_mode'
    ]);
    result.rawMode = (rawMode === null) ? null : rawMode;

    var active = ecoActiveFromRawMode(rawMode);
    result.active = active;
    result.displayState = (active === null) ? 'Unknown' : (active ? 'Active' : 'Inactive');

    // Actor method/time of action.
    var actor = payload.actor;
    var actorMethod = firstNonNull(payload, ['actorMethod', 'actor_method']);
    var actorTime = firstNonNull(payload, [
      'actorTimeOfAction', 'actor_time_of_action', 'timeOfAction', 'time_of_action'
    ]);
    if (actor && typeof actor === 'object') {
      if (actorMethod === null) actorMethod = firstNonNull(actor, ['method']);
      if (actorTime === null) {
        actorTime = firstNonNull(actor, ['timeOfAction', 'time_of_action', 'methodTime', 'method_time']);
      }
    }
    result.actorMethod = (actorMethod === null) ? null : actorMethod;
    result.actorLabel = utils.normalizeActorMethodLabel(actorMethod);
    result.actorTimeOfAction = (actorTime === null) ? null : actorTime;

    // Change reason.
    var changeReason = firstNonNull(payload, ['changeReason', 'change_reason']);
    result.changeReason = (changeReason === null) ? null : changeReason;
    result.changeReasonLabel = utils.normalizeChangeReasonLabel(changeReason);

    return result;
  };

  // Coerce a value that may be a number or numeric string into a finite
  // number; returns null otherwise.
  function toFiniteNumber(value) {
    if (typeof value === 'number' && isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      var n = Number(value);
      if (isFinite(n)) return n;
    }
    return null;
  }

  // Normalize an EcoModeSettingsTrait / EcoModeTrait payload into configured
  // and current Eco targets plus structureModeFollowEnabled. Tolerates
  // camelCase/snake_case variants and numeric-string values. Returns
  // { available, ecoCoolTemp, ecoHeatTemp, configuredCoolTemp,
  // configuredHeatTemp, structureModeFollowEnabled, logTime,
  // entityResourceId, source }. structureModeFollowEnabled is null when
  // absent. Never throws on non-object input.
  utils.normalizeEcoSettings = function (snapshot, options) {
    var opts = (options && typeof options === 'object') ? options : {};

    var result = {
      available: false,
      ecoCoolTemp: null,
      ecoHeatTemp: null,
      configuredCoolTemp: null,
      configuredHeatTemp: null,
      structureModeFollowEnabled: null,
      logTime: null,
      entityResourceId: null,
      source: 'ecoModeSettingsTrait'
    };

    if (!snapshot || typeof snapshot !== 'object') return result;

    var hasEnvelope = Object.prototype.hasOwnProperty.call(snapshot, 'available') ||
      Object.prototype.hasOwnProperty.call(snapshot, 'stale') ||
      Object.prototype.hasOwnProperty.call(snapshot, 'payload');

    var available = false;
    var payload = null;
    if (hasEnvelope) {
      payload = (snapshot.payload && typeof snapshot.payload === 'object')
        ? snapshot.payload : null;
      if (snapshot.available === undefined) {
        // traitSnapshots-style entry without an explicit availability flag.
        available = !payloadIsMeaningless(payload);
      } else {
        available = snapshot.available === true && snapshot.stale !== true;
      }
    } else {
      var nested = snapshot.payload || snapshot.value || snapshot.data;
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        payload = nested;
      } else {
        payload = snapshot;
      }
      available = !payloadIsMeaningless(payload);
    }

    if (snapshot.logTime !== undefined && snapshot.logTime !== null) {
      result.logTime = snapshot.logTime;
    }
    if (snapshot.entityResourceId !== undefined && snapshot.entityResourceId !== null) {
      result.entityResourceId = snapshot.entityResourceId;
    }

    if (typeof opts.source === 'string' && opts.source) {
      result.source = opts.source;
    } else {
      var derived = sourceFromSnapshot(snapshot);
      if (derived) result.source = derived;
    }

    if (!available || !payload) return result;
    result.available = true;

    // Current Eco targets.
    var ecoCool = firstNonNull(payload, ['ecoCoolTemp', 'eco_cool_temp', 'ecoCoolingTemp', 'eco_cooling_temp']);
    var ecoHeat = firstNonNull(payload, ['ecoHeatTemp', 'eco_heat_temp', 'ecoHeatingTemp', 'eco_heating_temp']);
    result.ecoCoolTemp = toFiniteNumber(ecoCool);
    result.ecoHeatTemp = toFiniteNumber(ecoHeat);

    // Configured Eco targets (settings trait); fall back to the current
    // values when only the current pair is present.
    var cfgCool = firstNonNull(payload, [
      'configuredCoolTemp', 'configured_cool_temp', 'configuredEcoCoolTemp',
      'configured_eco_cool_temp', 'ecoModeSettingsCoolTemp', 'eco_mode_settings_cool_temp'
    ]);
    var cfgHeat = firstNonNull(payload, [
      'configuredHeatTemp', 'configured_heat_temp', 'configuredEcoHeatTemp',
      'configured_eco_heat_temp', 'ecoModeSettingsHeatTemp', 'eco_mode_settings_heat_temp'
    ]);
    result.configuredCoolTemp = toFiniteNumber(cfgCool);
    result.configuredHeatTemp = toFiniteNumber(cfgHeat);
    if (result.configuredCoolTemp === null) result.configuredCoolTemp = result.ecoCoolTemp;
    if (result.configuredHeatTemp === null) result.configuredHeatTemp = result.ecoHeatTemp;

    // structureModeFollowEnabled: boolean or truthy/falsy string variants.
    var follow = firstNonNull(payload, [
      'structureModeFollowEnabled', 'structure_mode_follow_enabled',
      'followStructureMode', 'follow_structure_mode',
      'structureModeFollow', 'structure_mode_follow'
    ]);
    if (follow !== null) {
      if (typeof follow === 'boolean') {
        result.structureModeFollowEnabled = follow;
      } else if (typeof follow === 'string') {
        var f = follow.toLowerCase();
        if (f === 'true' || f === '1' || f === 'yes') result.structureModeFollowEnabled = true;
        else if (f === 'false' || f === '0' || f === 'no') result.structureModeFollowEnabled = false;
      } else if (typeof follow === 'number') {
        result.structureModeFollowEnabled = follow !== 0;
      }
    }

    return result;
  };

  // -----------------------------------------------------------------
  // summarizeEcoMode: historical Eco/away summary with exact
  // structuremode preference, runtime away-counter fallback, clipping to
  // the active range, and per-source availability flags. Pure; never throws.
  // -----------------------------------------------------------------

  // Clip a span [startMs, endMs] to [rangeStartMs, rangeEndMs]. Returns the
  // clipped { startMs, endMs }, or null when the clipped span is inverted or
  // empty — zero-length spans (endMs <= startMs, e.g. a span that merely
  // touches a range endpoint) are rejected. Never throws.
  function clipSpanToRange(startMs, endMs, rangeStartMs, rangeEndMs) {
    if (typeof startMs !== 'number' || typeof endMs !== 'number' ||
        !isFinite(startMs) || !isFinite(endMs)) {
      return null;
    }
    if (typeof rangeStartMs === 'number' && isFinite(rangeStartMs) && startMs < rangeStartMs) {
      startMs = rangeStartMs;
    }
    if (typeof rangeEndMs === 'number' && isFinite(rangeEndMs) && endMs > rangeEndMs) {
      endMs = rangeEndMs;
    }
    if (endMs <= startMs) return null;
    return { startMs: startMs, endMs: endMs };
  }

  // Classify a raw structuremode value into 'home' | 'away' | null.
  // Accepts HOME/AWAY family values case-insensitively (HOME, AWAY,
  // ..._HOME, ..._AWAY). Non-strings and unrecognized values -> null.
  function classifyStructureModeValue(value) {
    if (typeof value !== 'string' || !value) return null;
    var key = value.toUpperCase();
    if (key.indexOf('AWAY') !== -1) return 'away';
    if (key.indexOf('HOME') !== -1) return 'home';
    return null;
  }

  // Classify the RAW recorded change reason of an exact AWAY span into
  // 'manual' | 'auto' | 'unclassified'. The raw value is normalized by
  // uppercasing, stripping a leading ECO_MODE_CHANGE_REASON_ prefix and
  // collapsing non-alphanumerics, so snake/kebab/camel variants match.
  // Manual family (MANUAL/USER/LOCAL) -> 'manual'; automatic family
  // (OCCUPANCY/SCHEDULE/GEOFENCE/APP/PHONE/MOBILE/AUTO/AUTOMATIC and
  // composites such as AUTO_AWAY or GEOFENCE_EXIT) -> 'auto'; absent,
  // empty, non-string or unrecognized values -> 'unclassified'.
  function classifyExactAwayReason(rawReason) {
    if (typeof rawReason !== 'string' || !rawReason) return 'unclassified';
    var key = rawReason.toUpperCase();
    var prefix = 'ECO_MODE_CHANGE_REASON_';
    if (key.indexOf(prefix) === 0) key = key.slice(prefix.length);
    key = key.replace(/[^A-Z0-9]+/g, '');
    if (!key) return 'unclassified';
    if (key.indexOf('MANUAL') !== -1 || key.indexOf('USER') !== -1 ||
        key.indexOf('LOCAL') !== -1) {
      return 'manual';
    }
    if (key.indexOf('OCCUPANCY') !== -1 || key.indexOf('SCHEDULE') !== -1 ||
        key.indexOf('GEOFENCE') !== -1 || key.indexOf('APP') !== -1 ||
        key.indexOf('PHONE') !== -1 || key.indexOf('MOBILE') !== -1 ||
        key.indexOf('AUTO') !== -1) {
      return 'auto';
    }
    return 'unclassified';
  }

  // -----------------------------------------------------------------
  // buildExactPresenceSpans / describePresenceCoverage: pure exact
  // structuremode span builder and exact-vs-inferred coverage reporter.
  // -----------------------------------------------------------------

  // Build contiguous HOME/AWAY spans from exact structuremode events.
  //
  // presenceEvents: the same event shapes summarizeEcoMode accepts
  //   ({ timestampMs, timestamp, time; structureMode, structure_mode,
  //   mode; changeReason, change_reason, reason }). Each entry is
  //   classified with classifyStructureModeValue / classifyExactAwayReason
  //   (no new heuristics); malformed or unclassifiable entries are skipped
  //   and the remaining events are sorted ascending by timestamp.
  // options: { rangeStart, rangeEnd } — finite values clip spans to the
  //   requested range; spans falling entirely outside the range are
  //   dropped and no span with endMs <= startMs is ever emitted.
  //
  // Returns { spans, coverageStartMs, coverageEndMs } where each span is
  //   { startMs, endMs, state, awayClass, changeReason, changeReasonLabel,
  //   sourceTimestampMs, provenance: 'exact' } running from one transition
  //   to the next (the final transition has no successor, so its span ends
  //   at the coverage end and is dropped), and coverageStartMs /
  //   coverageEndMs are the first/last exact transition timestamps — null
  //   when there are no valid events. Pure; never throws.
  utils.buildExactPresenceSpans = function (presenceEvents, options) {
    var opts = (options && typeof options === 'object') ? options : {};
    var rangeStartMs = normalizeTimestampMs(opts.rangeStart);
    var rangeEndMs = normalizeTimestampMs(opts.rangeEnd);

    // ---- Normalize + classify exact structuremode events --------------
    var evList = Array.isArray(presenceEvents) ? presenceEvents : [];
    var events = [];
    for (var i = 0; i < evList.length; i++) {
      var ev = evList[i];
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
      var evMs = normalizeTimestampMs(ev.timestampMs);
      if (evMs === null) evMs = normalizeTimestampMs(ev.timestamp);
      if (evMs === null) evMs = normalizeTimestampMs(ev.time);
      if (evMs === null) continue;
      var rawMode = firstNonNull(ev, ['structureMode', 'structure_mode', 'mode']);
      var cls = classifyStructureModeValue(rawMode);
      if (cls === null) continue; // not an exact HOME/AWAY transition
      var rawReason = firstNonNull(ev, ['changeReason', 'change_reason', 'reason']);
      events.push({
        ms: evMs,
        cls: cls,
        changeReason: (rawReason === null) ? null : rawReason,
        changeReasonLabel: utils.normalizeChangeReasonLabel(rawReason),
        awayClass: classifyExactAwayReason(rawReason)
      });
    }
    events.sort(function (a, b) { return a.ms - b.ms; });

    if (events.length === 0) {
      return { spans: [], coverageStartMs: null, coverageEndMs: null };
    }

    var coverageStartMs = events[0].ms;
    var coverageEndMs = events[events.length - 1].ms;

    // ---- Contiguous transition-to-transition spans --------------------
    var spans = [];
    for (i = 0; i < events.length; i++) {
      var spanStart = events[i].ms;
      var spanEnd = (i + 1 < events.length) ? events[i + 1].ms : coverageEndMs;
      var clipped = clipSpanToRange(spanStart, spanEnd, rangeStartMs, rangeEndMs);
      if (!clipped || clipped.endMs <= clipped.startMs) continue;
      spans.push({
        startMs: clipped.startMs,
        endMs: clipped.endMs,
        state: events[i].cls === 'away' ? 'AWAY' : 'HOME',
        awayClass: events[i].awayClass,
        changeReason: events[i].changeReason,
        changeReasonLabel: events[i].changeReasonLabel,
        sourceTimestampMs: events[i].ms,
        provenance: 'exact'
      });
    }

    return {
      spans: spans,
      coverageStartMs: coverageStartMs,
      coverageEndMs: coverageEndMs
    };
  };

  // Describe exact-vs-inferred presence coverage over a requested range.
  //
  // exactSpans: result.spans from utils.buildExactPresenceSpans (or any
  //   array of { startMs, endMs } spans); derivedSpans: runtime-derived
  //   spans (e.g. utils.buildPresenceSpans output) used only to widen the
  //   default range when no explicit range is given.
  // options: { rangeStart, rangeEnd } — the range the regions cover. When
  //   omitted, the union of both span inputs is used.
  //
  // Returns { regions, mixed, note } where regions is an ordered list of
  //   { startMs, endMs, provenance: 'exact' | 'inferred' } covering the
  //   requested range (clamped to it), marking 'exact' where an exact span
  //   exists and 'inferred' elsewhere; mixed is true when both an 'exact'
  //   and an 'inferred' region exist; note is a deterministic
  //   human-readable string. Pure; never throws — null/undefined/non-array
  //   inputs yield empty regions, mixed false and a neutral note.
  utils.describePresenceCoverage = function (exactSpans, derivedSpans, options) {
    var opts = (options && typeof options === 'object') ? options : {};

    function spanList(value) {
      return Array.isArray(value) ? value : [];
    }

    function finiteMs(value) {
      var ms = normalizeTimestampMs(value);
      return (ms !== null && isFinite(ms)) ? ms : null;
    }

    // Collect valid [startMs, endMs] pairs from a span list, dropping
    // malformed entries and inverted/empty spans.
    function validSpans(list) {
      var out = [];
      for (var i = 0; i < list.length; i++) {
        var sp = list[i];
        if (!sp || typeof sp !== 'object' || Array.isArray(sp)) continue;
        var s = finiteMs(sp.startMs);
        var e = finiteMs(sp.endMs);
        if (s === null || e === null || e <= s) continue;
        out.push({ startMs: s, endMs: e });
      }
      return out;
    }

    var exact = validSpans(spanList(exactSpans));
    var derived = validSpans(spanList(derivedSpans));

    // ---- Requested range (explicit, else union of both inputs) --------
    var rangeStart = finiteMs(opts.rangeStart);
    var rangeEnd = finiteMs(opts.rangeEnd);
    if (rangeStart === null || rangeEnd === null || rangeEnd < rangeStart) {
      var lo = null;
      var hi = null;
      var all = exact.concat(derived);
      for (var i = 0; i < all.length; i++) {
        if (lo === null || all[i].startMs < lo) lo = all[i].startMs;
        if (hi === null || all[i].endMs > hi) hi = all[i].endMs;
      }
      if (rangeStart === null) rangeStart = lo;
      if (rangeEnd === null) rangeEnd = hi;
    }
    if (rangeStart === null || rangeEnd === null || rangeEnd <= rangeStart) {
      return {
        regions: [],
        mixed: false,
        note: 'No presence coverage range: no exact or derived spans available.'
      };
    }

    // ---- Sweep exact spans, emitting exact/inferred regions -----------
    // Exact spans are clipped to the range; the cursor walks the range
    // left-to-right, emitting 'exact' regions where exact coverage exists
    // and 'inferred' regions in the gaps.
    var clippedExact = [];
    for (i = 0; i < exact.length; i++) {
      var c = clipSpanToRange(exact[i].startMs, exact[i].endMs, rangeStart, rangeEnd);
      if (!c || c.endMs <= c.startMs) continue;
      clippedExact.push(c);
    }
    clippedExact.sort(function (a, b) { return a.startMs - b.startMs; });

    var regions = [];
    var cursor = rangeStart;
    for (i = 0; i < clippedExact.length; i++) {
      var ex = clippedExact[i];
      if (ex.endMs <= cursor) continue; // fully covered by an earlier exact span
      var exStart = Math.max(ex.startMs, cursor);
      if (exStart > cursor) {
        regions.push({ startMs: cursor, endMs: exStart, provenance: 'inferred' });
      }
      regions.push({ startMs: exStart, endMs: ex.endMs, provenance: 'exact' });
      cursor = ex.endMs;
    }
    if (cursor < rangeEnd) {
      regions.push({ startMs: cursor, endMs: rangeEnd, provenance: 'inferred' });
    }

    var hasExact = false;
    var hasInferred = false;
    for (i = 0; i < regions.length; i++) {
      if (regions[i].provenance === 'exact') hasExact = true;
      else hasInferred = true;
    }
    var mixed = hasExact && hasInferred;

    var note;
    if (hasExact && hasInferred) {
      note = 'Mixed coverage: exact structuremode transitions cover part of the range; '
        + 'runtime-derived spans cover the remainder.';
    } else if (hasExact) {
      note = 'Fully exact coverage: exact structuremode transitions cover the entire range.';
    } else {
      note = 'Fully inferred coverage: no exact structuremode transitions in range; '
        + 'coverage is runtime-derived only.';
    }

    return { regions: regions, mixed: mixed, note: note };
  };

  // Split a record interval [startMs, endMs] against the exact covered
  // window [exactStartMs, exactEndMs]: returns the portions OUTSIDE the
  // window (before and/or after segments). With no exact window, the whole
  // interval is returned. Never throws.
  function outsideExactWindow(startMs, endMs, exactStartMs, exactEndMs) {
    if (endMs <= startMs) return [];
    if (exactStartMs === null || exactEndMs === null || exactEndMs <= exactStartMs) {
      return [{ startMs: startMs, endMs: endMs }];
    }
    var segments = [];
    if (startMs < exactStartMs) {
      segments.push({ startMs: startMs, endMs: Math.min(endMs, exactStartMs) });
    }
    if (endMs > exactEndMs) {
      segments.push({ startMs: Math.max(startMs, exactEndMs), endMs: endMs });
    }
    return segments;
  }

  // Sweep sorted, clipped, classified intervals and accumulate per-class
  // durations, resolving overlaps by first-listed priority (earlier entries
  // win). Returns { manualAwayMs, autoAwayMs, homeMs, unclassifiedAwayMs,
  // unknownMs } where unclassifiedAwayMs is the union time of spans with
  // cls 'unclassifiedAwayMs' and unknownMs = coveredMs - union(classified
  // time). Never throws.
  function accumulateClassifiedMs(intervals, coveredMs) {
    var sorted = intervals.slice().sort(function (a, b) { return a.startMs - b.startMs; });
    var acc = { manualAwayMs: 0, autoAwayMs: 0, homeMs: 0, unclassifiedAwayMs: 0 };
    var covered = 0;
    var cursor = null; // { endMs, class }

    for (var i = 0; i < sorted.length; i++) {
      var iv = sorted[i];
      if (iv.endMs <= iv.startMs) continue;
      if (cursor === null || iv.startMs >= cursor.endMs) {
        cursor = { endMs: iv.endMs, cls: iv.cls };
        covered += iv.endMs - iv.startMs;
        acc[iv.cls] += iv.endMs - iv.startMs;
        continue;
      }
      // Overlap with the running cursor: advance only the uncovered tail.
      if (iv.endMs > cursor.endMs) {
        var addMs = iv.endMs - cursor.endMs;
        covered += addMs;
        acc[iv.cls] += addMs;
        cursor.endMs = iv.endMs;
      }
    }

    var classified = acc.manualAwayMs + acc.autoAwayMs + acc.homeMs + acc.unclassifiedAwayMs;
    if (classified > coveredMs) classified = coveredMs;
    var unknownMs = coveredMs - classified;
    if (unknownMs < 0) unknownMs = 0;

    return {
      manualAwayMs: acc.manualAwayMs,
      autoAwayMs: acc.autoAwayMs,
      homeMs: acc.homeMs,
      unclassifiedAwayMs: acc.unclassifiedAwayMs,
      unknownMs: unknownMs
    };
  }

  // Merge a sorted list of { startMs, endMs, source } intervals into
  // contiguous episodes, tolerating gaps up to gapToleranceMs between
  // consecutive intervals of the same source. Returns episodes
  // { start, end, durationMs, source } sorted by start.
  function mergeAwayIntervals(intervals, gapToleranceMs) {
    var gap = (typeof gapToleranceMs === 'number' && isFinite(gapToleranceMs) && gapToleranceMs > 0)
      ? gapToleranceMs : 0;
    var episodes = [];
    var sorted = intervals.slice().sort(function (a, b) { return a.startMs - b.startMs; });

    for (var i = 0; i < sorted.length; i++) {
      var cur = sorted[i];
      var last = episodes.length > 0 ? episodes[episodes.length - 1] : null;
      if (last && last.source === cur.source && cur.startMs - last.endMs <= gap) {
        last.endMs = Math.max(last.endMs, cur.endMs);
      } else {
        episodes.push({
          startMs: cur.startMs,
          endMs: cur.endMs,
          source: cur.source
        });
      }
    }

    return episodes.map(function (ep) {
      return {
        start: new Date(ep.startMs).toISOString(),
        end: new Date(ep.endMs).toISOString(),
        durationMs: ep.endMs - ep.startMs,
        source: ep.source
      };
    });
  }

  // Summarize historical Eco/away behavior for a Takeout window.
  //
  // records: HVAC records (rec.timestamp else rec.interval_start; optional
  //   interval_end). Per-interval away classification uses
  //   presenceStateFromRecord (manual > auto > home).
  // presenceEvents: exact structuremode events as produced by
  //   parsePresenceEvents ({ timestampMs, timestamp, structureMode,
  //   changeReason }); tolerated variants (timestamp/time, structure_mode,
  //   mode, change_reason/reason) are accepted.
  // traitSnapshots: either a map keyed by traitKey (e.g. ecoModeState,
  //   ecoMode, ecoModeSettings) whose values are parseTraitSnapshotWithMeta
  //   results or raw payloads, or a single snapshot object.
  // options: { rangeStart, rangeEnd, defaultIntervalMs, gapToleranceMs,
  //   exactCoverage: { startMs, endMs } }.
  //
  // Returns a pure, JSON-serializable summary:
  // { range, totals, manualAwayPct, autoAwayPct, awayPct, manualEpisodes,
  //   autoEpisodes, awaySetpoints, current, currentSource, ecoModeSettings,
  //   ecoModeHistory, availability }, where totals is
  //   { coveredMs, manualAwayMs, autoAwayMs, unclassifiedAwayMs, awayMs,
  //   homeMs, unknownMs } (awayMs = manual + auto + unclassified) and
  //   manualEpisodes/autoEpisodes are derived from the same clipped
  //   classified spans that produce the totals.
  // Missing/empty/non-array inputs yield zeroed totals and false
  // availability flags; never throws.
  utils.summarizeEcoMode = function (records, presenceEvents, traitSnapshots, options) {
    var opts = (options && typeof options === 'object') ? options : {};
    var intervalMs = (typeof opts.defaultIntervalMs === 'number' && isFinite(opts.defaultIntervalMs))
      ? opts.defaultIntervalMs : 900000;
    var gapToleranceMs = (typeof opts.gapToleranceMs === 'number' && isFinite(opts.gapToleranceMs))
      ? opts.gapToleranceMs : 0;

    // ---- Normalize HVAC records -------------------------------------
    var recList = Array.isArray(records) ? records : [];
    var normRecords = [];
    for (var i = 0; i < recList.length; i++) {
      var rec = recList[i];
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
      var ms = normalizeTimestampMs(rec.timestamp);
      if (ms === null) ms = normalizeTimestampMs(rec.interval_start);
      if (ms === null) continue;
      var endMs = normalizeTimestampMs(rec.interval_end);
      var effectiveEndMs = (endMs !== null && endMs > ms) ? endMs : ms + intervalMs;
      normRecords.push({
        ms: ms,
        endMs: endMs,
        effectiveEndMs: effectiveEndMs,
        state: utils.presenceStateFromRecord(rec),
        rec: rec
      });
    }
    normRecords.sort(function (a, b) { return a.ms - b.ms; });

    // ---- Normalize exact structuremode events ------------------------
    var evList = Array.isArray(presenceEvents) ? presenceEvents : [];
    var exactEvents = [];
    for (i = 0; i < evList.length; i++) {
      var ev = evList[i];
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
      var evMs = normalizeTimestampMs(ev.timestampMs);
      if (evMs === null) evMs = normalizeTimestampMs(ev.timestamp);
      if (evMs === null) evMs = normalizeTimestampMs(ev.time);
      if (evMs === null) continue;
      var rawMode = firstNonNull(ev, ['structureMode', 'structure_mode', 'mode']);
      var cls = classifyStructureModeValue(rawMode);
      if (cls === null) continue; // not an exact HOME/AWAY transition
      var rawReason = firstNonNull(ev, ['changeReason', 'change_reason', 'reason']);
      exactEvents.push({
        ms: evMs,
        cls: cls,
        rawMode: rawMode,
        changeReason: (rawReason === null) ? null : rawReason,
        changeReasonLabel: utils.normalizeChangeReasonLabel(rawReason),
        awayClass: classifyExactAwayReason(rawReason)
      });
    }
    exactEvents.sort(function (a, b) { return a.ms - b.ms; });

    // ---- Active range -------------------------------------------------
    var rangeStartMs = normalizeTimestampMs(opts.rangeStart);
    var rangeEndMs = normalizeTimestampMs(opts.rangeEnd);

    var dataMin = null;
    var dataMax = null;
    for (i = 0; i < normRecords.length; i++) {
      var rEnd = normRecords[i].effectiveEndMs;
      if (dataMin === null || normRecords[i].ms < dataMin) dataMin = normRecords[i].ms;
      if (dataMax === null || rEnd > dataMax) dataMax = rEnd;
    }
    for (i = 0; i < exactEvents.length; i++) {
      if (dataMin === null || exactEvents[i].ms < dataMin) dataMin = exactEvents[i].ms;
      if (dataMax === null || exactEvents[i].ms > dataMax) dataMax = exactEvents[i].ms;
    }

    if (rangeStartMs === null) rangeStartMs = dataMin;
    if (rangeEndMs === null) rangeEndMs = dataMax;

    // ---- Current explicit Eco snapshot + settings (history-independent) --
    // Resolved before the empty-range early return so an explicit snapshot
    // is reported even when no derivable history range exists.
    var currentSnapshot = null;
    var currentSource = null;

    // Resolve a trait-snapshot map key to its registry traitKey: the key is
    // classified through the committed registry (utils.classifyTraitFileName
    // / utils.traitKeyFromFileName, which tolerate filename forms and any
    // casing); when the key is not a registry filename it falls back to the
    // raw key lowercased. Never throws.
    function registryTraitKeyForKey(key) {
      if (typeof key !== 'string' || !key) return '';
      var derived = utils.traitKeyFromFileName(key);
      if (derived) return derived;
      // Bare (non-filename) keys: match the lowercased key (with _/-
      // separators removed) against the committed registry's own suffixes
      // with the .jsonl extension removed, so 'ecoModeSettingsTrait' and
      // 'ECO_MODE_SETTINGS' resolve to 'ecoModeSettings' through the
      // registry rather than substring guessing.
      var lower = key.toLowerCase();
      var norm = lower.replace(/[_-]/g, '');
      var registry = utils.TRAIT_REGISTRY || [];
      for (var i = 0; i < registry.length; i++) {
        var entry = registry[i];
        if (!entry || !entry.suffixes || !entry.traitKey) continue;
        for (var j = 0; j < entry.suffixes.length; j++) {
          var suffix = entry.suffixes[j];
          if (typeof suffix !== 'string' || !suffix) continue;
          // Lowercase both sides so legacy keys like
          // 'ecomodesettingstrait', 'EcoModeStateTrait' and
          // 'ECO_MODE_SETTINGS' all resolve deterministically.
          var bare = suffix.replace(/\.jsonl$/, '').toLowerCase();
          if (lower === bare || norm === bare) return entry.traitKey;
        }
      }
      return lower;
    }

    // Collect the first non-null entry per resolved registry traitKey, keyed
    // case-insensitively (registry traitKeys are camelCase, the raw-key
    // fallback is lowercased; both are stored under the lowercase form).
    // Keys are matched case-insensitively, so 'ecoModeState',
    // 'EcoModeStateTrait.jsonl' and 'ecomodestatetrait' all resolve to the
    // same bucket.
    function collectEntriesByTraitKey(map) {
      var byKey = {};
      var keys = Object.keys(map);
      for (var k = 0; k < keys.length; k++) {
        var entry = map[keys[k]];
        if (entry === undefined || entry === null) continue;
        var rk = registryTraitKeyForKey(keys[k]).toLowerCase();
        if (rk && byKey[rk] === undefined) byKey[rk] = entry;
      }
      return byKey;
    }

    // True only when the entry's payload carries an explicit Eco state
    // field with a non-null value (the same field family
    // normalizeEcoSnapshot reads), looked through a payload/value/data
    // wrapper or the entry itself. Envelope availability is honored: an
    // entry with available === false or stale === true has no evidence.
    // The mode value does NOT need to be recognized as ACTIVE/INACTIVE --
    // an unrecognized raw mode string still counts as evidence so that
    // displayState: 'Unknown' is reachable for an explicit snapshot.
    function hasEcoStateEvidence(entry) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
      if (entry.available === false || entry.stale === true) return false;
      var stateFields = [
        'ecoMode', 'eco_mode', 'mode', 'ecoModeState', 'eco_mode_state',
        'currentEcoMode', 'current_eco_mode'
      ];
      var nested = entry.payload || entry.value || entry.data;
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        if (firstNonNull(nested, stateFields) !== null) return true;
      }
      return firstNonNull(entry, stateFields) !== null;
    }

    // Usability-based candidate selection: candidates are ordered per role
    // and the FIRST candidate that is actually usable wins -- presence of a
    // registry key is never enough on its own. An entry is usable for the
    // state role when it carries explicit Eco state evidence AND
    // normalizeEcoSnapshot reports it available. The settings role requires
    // normalizeEcoSettings to report it available AND at least one settings
    // field to have actually normalized (ecoCoolTemp, ecoHeatTemp,
    // configuredCoolTemp, configuredHeatTemp or structureModeFollowEnabled
    // non-null); snapshot availability alone is never proof of usable
    // settings, so a fresh state-only Eco snapshot must not be misrouted
    // into the settings role. A boolean `false` follow flag counts as a
    // valid normalized field. Unavailable or stale entries are skipped so
    // they cannot block a usable later candidate (e.g. an unavailable
    // dedicated ecoModeSettings entry no longer blocks a usable combined
    // EcoModeTrait entry), and targets-only entries never qualify for the
    // state role.
    function hasUsableEcoSettingsFields(normalized) {
      if (!normalized || typeof normalized !== 'object') return false;
      return normalized.ecoCoolTemp !== null ||
        normalized.ecoHeatTemp !== null ||
        normalized.configuredCoolTemp !== null ||
        normalized.configuredHeatTemp !== null ||
        normalized.structureModeFollowEnabled !== null;
    }
    function isStateCandidateUsable(candidate) {
      if (!candidate || typeof candidate !== 'object') return false;
      if (!hasEcoStateEvidence(candidate)) return false;
      return utils.normalizeEcoSnapshot(candidate).available;
    }
    function isSettingsCandidateUsable(candidate) {
      if (!candidate || typeof candidate !== 'object') return false;
      var normalized = utils.normalizeEcoSettings(candidate);
      if (!normalized || !normalized.available) return false;
      return hasUsableEcoSettingsFields(normalized);
    }
    // Ordered candidate list for a role (falsy entries dropped, duplicates
    // of the same object removed so a combined entry is not probed twice).
    function orderedCandidates(a, b) {
      var list = [];
      if (a && typeof a === 'object') list.push(a);
      if (b && typeof b === 'object' && b !== a) list.push(b);
      return list;
    }

    var isMap = traitSnapshots && typeof traitSnapshots === 'object' && !Array.isArray(traitSnapshots);
    var stateCandidate = null;
    var settingsCandidate = null;
    if (isMap) {
      var entriesByKey = collectEntriesByTraitKey(traitSnapshots);
      // State candidates: ecoModeState first, then the combined ecoMode
      // entry; take the first that carries explicit Eco state evidence and
      // normalizes as available (do not stop at the first PRESENT entry).
      var stateCandidates = orderedCandidates(entriesByKey.ecomodestate, entriesByKey.ecomode);
      // Settings candidates: the dedicated ecoModeSettings entry first,
      // then the combined ecoMode entry; take the first whose
      // normalizeEcoSettings is available AND that actually normalized at
      // least one settings field (a boolean false follow flag counts).
      // Snapshot availability alone never qualifies a candidate for the
      // settings role. A dedicated entry is preferred when both are usable,
      // but an unavailable or settings-less dedicated entry no longer blocks
      // a usable combined entry.
      var settingsCandidates = orderedCandidates(entriesByKey.ecomodesettings, entriesByKey.ecomode);
      var candIdx;
      for (candIdx = 0; candIdx < stateCandidates.length; candIdx++) {
        if (isStateCandidateUsable(stateCandidates[candIdx])) {
          stateCandidate = stateCandidates[candIdx];
          break;
        }
      }
      for (candIdx = 0; candIdx < settingsCandidates.length; candIdx++) {
        if (isSettingsCandidateUsable(settingsCandidates[candIdx])) {
          settingsCandidate = settingsCandidates[candIdx];
          break;
        }
      }
      // Nothing matched known registry keys: treat the object itself as a
      // single snapshot candidate (raw payload or envelope) for both roles,
      // probed with the same usability checks.
      var hasRelevantKey = entriesByKey.ecomodestate !== undefined ||
        entriesByKey.ecomode !== undefined ||
        entriesByKey.ecomodesettings !== undefined;
      if (!hasRelevantKey) {
        if (isStateCandidateUsable(traitSnapshots)) stateCandidate = traitSnapshots;
        if (isSettingsCandidateUsable(traitSnapshots)) settingsCandidate = traitSnapshots;
      }
    } else if (Array.isArray(traitSnapshots)) {
      // Array of snapshots: state picks the first object that carries
      // explicit Eco state evidence and normalizes as available; settings
      // picks the first object whose normalizeEcoSettings is available AND
      // that actually normalized at least one settings field (a boolean
      // false follow flag counts) -- snapshot availability alone is never
      // proof of usable settings.
      for (i = 0; i < traitSnapshots.length; i++) {
        var cand = traitSnapshots[i];
        if (!cand || typeof cand !== 'object') continue;
        if (stateCandidate === null && isStateCandidateUsable(cand)) {
          stateCandidate = cand;
        }
        if (settingsCandidate === null && isSettingsCandidateUsable(cand)) {
          settingsCandidate = cand;
        }
      }
    }

    // Build `current`/`currentSource` from the chosen state candidate. It
    // already passed the usability check above, so availability is true;
    // when no candidate qualified, both stay null and
    // availability.explicitEcoSnapshot is false (a targets-only
    // EcoModeTrait entry must not be misrouted).
    if (stateCandidate) {
      var normalizedCurrent = utils.normalizeEcoSnapshot(stateCandidate);
      if (normalizedCurrent.available) {
        currentSnapshot = normalizedCurrent;
        currentSource = 'explicit_snapshot';
      }
    }

    // Settings come from the chosen settings candidate -- the first
    // candidate whose normalizeEcoSettings is available AND that actually
    // normalized at least one settings field (a boolean false follow flag
    // counts). When both a dedicated ecoModeSettings entry and a combined
    // entry are usable, the dedicated entry wins because it is ordered
    // first.
    var ecoModeSettings = null;
    if (settingsCandidate) {
      var normalizedSettings = utils.normalizeEcoSettings(settingsCandidate);
      if (normalizedSettings.available) ecoModeSettings = normalizedSettings;
    }

    var zeroTotals = {
      coveredMs: 0, manualAwayMs: 0, autoAwayMs: 0, unclassifiedAwayMs: 0,
      awayMs: 0, homeMs: 0, unknownMs: 0
    };

    // No range and no data: zeroed summary, all availability flags false.
    if (rangeStartMs === null || rangeEndMs === null || rangeEndMs < rangeStartMs) {
      return {
        range: { start: null, end: null, startMs: null, endMs: null },
        totals: zeroTotals,
        manualAwayPct: 0,
        autoAwayPct: 0,
        awayPct: 0,
        manualEpisodes: [],
        autoEpisodes: [],
        awaySetpoints: { heat: null, cool: null, heatValues: [], coolValues: [] },
        current: currentSnapshot,
        currentSource: currentSource,
        ecoModeSettings: ecoModeSettings,
        ecoModeHistory: { provenance: 'none', spans: [] },
        availability: {
          explicitEcoSnapshot: currentSnapshot !== null,
          ecoModeSettings: ecoModeSettings !== null,
          runtimeAwayCounters: false,
          exactStructuremodeHistory: false,
          geofenceStatus: 'unknown'
        }
      };
    }

    var range = {
      start: new Date(rangeStartMs).toISOString(),
      end: new Date(rangeEndMs).toISOString(),
      startMs: rangeStartMs,
      endMs: rangeEndMs
    };

    // ---- Exact covered window ----------------------------------------
    var exactStartMs = null;
    var exactEndMs = null;
    if (exactEvents.length > 0) {
      exactStartMs = exactEvents[0].ms;
      exactEndMs = exactEvents[exactEvents.length - 1].ms;
    }
    var coverage = (opts.exactCoverage && typeof opts.exactCoverage === 'object')
      ? opts.exactCoverage : null;
    if (coverage) {
      var covStart = normalizeTimestampMs(coverage.startMs !== undefined ? coverage.startMs : coverage.start);
      var covEnd = normalizeTimestampMs(coverage.endMs !== undefined ? coverage.endMs : coverage.end);
      if (covStart !== null) exactStartMs = (exactStartMs === null) ? covStart : Math.min(exactStartMs, covStart);
      if (covEnd !== null) exactEndMs = (exactEndMs === null) ? covEnd : Math.max(exactEndMs, covEnd);
    }
    var hasExactWindow = exactStartMs !== null && exactEndMs !== null && exactEndMs >= exactStartMs;

    // ---- Exact HOME/AWAY spans covering the full exact window ----------
    // The first span is extended back to exactStartMs (when exactCoverage
    // extends before the first event) so exact spans cover the entire
    // covered window; the final span ends at the window end.
    var exactSpans = [];
    if (hasExactWindow) {
      for (i = 0; i < exactEvents.length; i++) {
        var spanStart = exactEvents[i].ms;
        if (i === 0 && exactStartMs < spanStart) spanStart = exactStartMs;
        var spanEnd = (i + 1 < exactEvents.length) ? exactEvents[i + 1].ms : exactEndMs;
        var clipped = clipSpanToRange(spanStart, spanEnd, rangeStartMs, rangeEndMs);
        if (!clipped || clipped.endMs <= clipped.startMs) continue;
        exactSpans.push({
          start: new Date(clipped.startMs).toISOString(),
          end: new Date(clipped.endMs).toISOString(),
          startMs: clipped.startMs,
          endMs: clipped.endMs,
          durationMs: clipped.endMs - clipped.startMs,
          state: exactEvents[i].cls === 'away' ? 'AWAY' : 'HOME',
          rawMode: exactEvents[i].rawMode,
          changeReason: exactEvents[i].changeReason,
          changeReasonLabel: exactEvents[i].changeReasonLabel,
          awayClass: exactEvents[i].awayClass,
          source: 'exact_structuremode'
        });
      }
    }

    // ---- Runtime intervals (fallback OUTSIDE the exact window) ---------
    // Each record interval is split against the exact covered window; only
    // the before/after segments fall back to runtime away counters, so no
    // time inside the window is double-counted or dropped.
    var manualIntervals = [];
    var autoIntervals = [];
    var runtimeHomeIntervals = [];
    var runtimeAwayCountersSeen = false;

    for (i = 0; i < normRecords.length; i++) {
      var nr = normRecords[i];
      var recEnd = nr.effectiveEndMs;
      if (recEnd <= nr.ms) continue;

      var hasManual = typeof nr.rec.manual_away_time === 'number' && isFinite(nr.rec.manual_away_time);
      var hasAuto = typeof nr.rec.auto_away_time === 'number' && isFinite(nr.rec.auto_away_time);
      if (hasManual || hasAuto) runtimeAwayCountersSeen = true;

      var segments = outsideExactWindow(nr.ms, recEnd, exactStartMs, exactEndMs);
      for (var s = 0; s < segments.length; s++) {
        var seg = segments[s];
        if (seg.endMs <= seg.startMs) continue;
        if (nr.state === 'manual-away') {
          manualIntervals.push({ startMs: seg.startMs, endMs: seg.endMs, source: 'manual-away' });
        } else if (nr.state === 'auto-away') {
          autoIntervals.push({ startMs: seg.startMs, endMs: seg.endMs, source: 'auto-away' });
        } else {
          runtimeHomeIntervals.push({ startMs: seg.startMs, endMs: seg.endMs, source: 'home' });
        }
      }
    }

    // Clip runtime intervals to the active range.
    function clipIntervals(intervals) {
      var out = [];
      for (var j = 0; j < intervals.length; j++) {
        var c = clipSpanToRange(intervals[j].startMs, intervals[j].endMs, rangeStartMs, rangeEndMs);
        if (!c || c.endMs <= c.startMs) continue;
        out.push({ startMs: c.startMs, endMs: c.endMs, source: intervals[j].source });
      }
      return out;
    }
    var clippedManual = clipIntervals(manualIntervals);
    var clippedAuto = clipIntervals(autoIntervals);
    var clippedHome = clipIntervals(runtimeHomeIntervals);

    // ---- Single source of truth: the classified-span list --------------
    // Every span is clipped to the active range and classified exactly once:
    // exact structuremode spans (with precedence inside the covered window)
    // contribute homeMs or an away class derived from the RAW recorded
    // changeReason via classifyExactAwayReason; runtime away/home intervals
    // outside the window
    // contribute manualAwayMs/autoAwayMs/homeMs. Totals, percentages and
    // episode lists are all derived from this one list, so exact-only
    // history never reports away time without a matching episode.
    var classifiedSpans = [];
    for (i = 0; i < exactSpans.length; i++) {
      var exClip = clipSpanToRange(exactSpans[i].startMs, exactSpans[i].endMs, rangeStartMs, rangeEndMs);
      if (!exClip || exClip.endMs <= exClip.startMs) continue;
      var exCls;
      if (exactSpans[i].state === 'AWAY') {
        if (exactSpans[i].awayClass === 'manual') {
          exCls = 'manualAwayMs';
        } else if (exactSpans[i].awayClass === 'auto') {
          exCls = 'autoAwayMs';
        } else {
          exCls = 'unclassifiedAwayMs';
        }
      } else {
        exCls = 'homeMs';
      }
      classifiedSpans.push({ startMs: exClip.startMs, endMs: exClip.endMs, cls: exCls });
    }
    for (i = 0; i < clippedManual.length; i++) {
      var manClip = clipSpanToRange(clippedManual[i].startMs, clippedManual[i].endMs, rangeStartMs, rangeEndMs);
      if (!manClip || manClip.endMs <= manClip.startMs) continue;
      classifiedSpans.push({ startMs: manClip.startMs, endMs: manClip.endMs, cls: 'manualAwayMs' });
    }
    for (i = 0; i < clippedAuto.length; i++) {
      var autoClip = clipSpanToRange(clippedAuto[i].startMs, clippedAuto[i].endMs, rangeStartMs, rangeEndMs);
      if (!autoClip || autoClip.endMs <= autoClip.startMs) continue;
      classifiedSpans.push({ startMs: autoClip.startMs, endMs: autoClip.endMs, cls: 'autoAwayMs' });
    }
    for (i = 0; i < clippedHome.length; i++) {
      var homeClip = clipSpanToRange(clippedHome[i].startMs, clippedHome[i].endMs, rangeStartMs, rangeEndMs);
      if (!homeClip || homeClip.endMs <= homeClip.startMs) continue;
      classifiedSpans.push({ startMs: homeClip.startMs, endMs: homeClip.endMs, cls: 'homeMs' });
    }

    // Episodes: per-class interval arrays taken directly from the classified
    // span list, merged with the same gap tolerance as before.
    var manualSpanIntervals = [];
    var autoSpanIntervals = [];
    for (i = 0; i < classifiedSpans.length; i++) {
      if (classifiedSpans[i].cls === 'manualAwayMs') {
        manualSpanIntervals.push({
          startMs: classifiedSpans[i].startMs,
          endMs: classifiedSpans[i].endMs,
          source: 'manual-away'
        });
      } else if (classifiedSpans[i].cls === 'autoAwayMs') {
        autoSpanIntervals.push({
          startMs: classifiedSpans[i].startMs,
          endMs: classifiedSpans[i].endMs,
          source: 'auto-away'
        });
      }
    }
    var manualEpisodes = mergeAwayIntervals(manualSpanIntervals, gapToleranceMs);
    var autoEpisodes = mergeAwayIntervals(autoSpanIntervals, gapToleranceMs);

    // ---- Totals via union sweep of the same classified spans ------------
    // Exact spans take precedence inside the covered window (runtime
    // intervals were already restricted to the window complement); outside
    // it, runtime classifications apply; unclassified time is unknown.
    var coveredMs = rangeEndMs - rangeStartMs;
    var acc = accumulateClassifiedMs(classifiedSpans, coveredMs);
    var manualAwayMs = acc.manualAwayMs;
    var autoAwayMs = acc.autoAwayMs;
    var homeMs = acc.homeMs;
    var unknownMs = acc.unknownMs;
    // Unclassified away: exact AWAY spans whose recorded changeReason was
    // absent or unknown. Counted in awayMs/awayPct but kept out of
    // manualAwayMs/autoAwayMs.
    var unclassifiedAwayMs = acc.unclassifiedAwayMs;
    var awayMs = manualAwayMs + autoAwayMs + unclassifiedAwayMs;
    if (awayMs > coveredMs) awayMs = coveredMs;

    var totals = {
      coveredMs: coveredMs,
      manualAwayMs: manualAwayMs,
      autoAwayMs: autoAwayMs,
      unclassifiedAwayMs: unclassifiedAwayMs,
      awayMs: awayMs,
      homeMs: homeMs,
      unknownMs: unknownMs
    };

    var manualAwayPct = coveredMs > 0 ? (manualAwayMs / coveredMs) * 100 : 0;
    var autoAwayPct = coveredMs > 0 ? (autoAwayMs / coveredMs) * 100 : 0;
    var awayPct = coveredMs > 0 ? (awayMs / coveredMs) * 100 : 0;

    // ---- Away setpoints observed on away-classified records ------------
    // Only records whose clipped interval overlaps at least one selected-
    // range span classified away (manual, auto or unclassified) after exact
    // precedence contribute; records fully outside the active range and
    // runtime-away records covered by an exact HOME span contribute nothing.
    var awaySpans = [];
    for (i = 0; i < classifiedSpans.length; i++) {
      if (classifiedSpans[i].cls === 'manualAwayMs' ||
          classifiedSpans[i].cls === 'autoAwayMs' ||
          classifiedSpans[i].cls === 'unclassifiedAwayMs') {
        awaySpans.push(classifiedSpans[i]);
      }
    }
    // Records are sorted by start time, so advance a cursor through the
    // sorted away spans instead of rescanning every span for every record
    // (a full multi-year 15-minute export × dozens of away spans is otherwise
    // quadratic and dominates comfort/Eco chart construction).
    awaySpans.sort(function (a, b) {
      return (a.startMs - b.startMs) || (a.endMs - b.endMs);
    });
    var awaySpanCursor = 0;
    var heatValues = [];
    var coolValues = [];
    for (i = 0; i < normRecords.length; i++) {
      var sr = normRecords[i];
      var srClip = clipSpanToRange(sr.ms, sr.effectiveEndMs, rangeStartMs, rangeEndMs);
      if (!srClip || srClip.endMs <= srClip.startMs) continue;
      while (awaySpanCursor < awaySpans.length &&
             awaySpans[awaySpanCursor].endMs <= srClip.startMs) {
        awaySpanCursor++;
      }
      var overlapsAway = false;
      for (var a = awaySpanCursor; a < awaySpans.length; a++) {
        if (awaySpans[a].startMs >= srClip.endMs) break;
        if (srClip.startMs < awaySpans[a].endMs && awaySpans[a].startMs < srClip.endMs) {
          overlapsAway = true;
          break;
        }
      }
      if (!overlapsAway) continue;
      var heat = toFiniteNumber(firstNonNull(sr.rec, ['away_heating_temp', 'awayHeatingTemp']));
      var cool = toFiniteNumber(firstNonNull(sr.rec, ['away_cooling_temp', 'awayCoolingTemp']));
      if (heat !== null && heatValues.indexOf(heat) === -1) heatValues.push(heat);
      if (cool !== null && coolValues.indexOf(cool) === -1) coolValues.push(cool);
    }
    heatValues.sort(function (a, b) { return a - b; });
    coolValues.sort(function (a, b) { return a - b; });
    var awaySetpoints = {
      heat: heatValues.length > 0 ? heatValues[0] : null,
      cool: coolValues.length > 0 ? coolValues[0] : null,
      heatValues: heatValues,
      coolValues: coolValues
    };

    // ---- Eco history provenance ----------------------------------------
    var ecoProvenance = 'inferred_runtime';
    if (hasExactWindow && exactSpans.length > 0) {
      ecoProvenance = 'exact_structuremode';
    } else if (currentSnapshot === null && ecoModeSettings === null && awayMs === 0) {
      ecoProvenance = 'none';
    }

    // ---- Availability flags ---------------------------------------------
    var geofenceStatus = 'unknown';
    var geofenceSeen = false;
    for (i = 0; i < exactEvents.length; i++) {
      if (exactEvents[i].changeReasonLabel === 'Geofence') { geofenceSeen = true; break; }
    }
    if (geofenceSeen) geofenceStatus = 'present';
    else if (exactEvents.length > 0) geofenceStatus = 'absent';

    var availability = {
      explicitEcoSnapshot: currentSnapshot !== null,
      ecoModeSettings: ecoModeSettings !== null,
      runtimeAwayCounters: runtimeAwayCountersSeen,
      exactStructuremodeHistory: hasExactWindow && exactSpans.length > 0,
      geofenceStatus: geofenceStatus
    };

    return {
      range: range,
      totals: totals,
      manualAwayPct: manualAwayPct,
      autoAwayPct: autoAwayPct,
      awayPct: awayPct,
      manualEpisodes: manualEpisodes,
      autoEpisodes: autoEpisodes,
      awaySetpoints: awaySetpoints,
      current: currentSnapshot,
      currentSource: currentSource,
      ecoModeSettings: ecoModeSettings,
      ecoModeHistory: { provenance: ecoProvenance, spans: exactSpans },
      availability: availability
    };
  };

  // -----------------------------------------------------------------
  // summarizeEquipmentState: per-window equipment metrics from
  // normalized HvacRuntime records (heating/cooling/off times, stage
  // times, aux/emergency/alt heat, fan, airwave, mode times, mode
  // switches, contiguous run lengths / short cycles, and data-gap
  // coverage). Tolerates snake_case/camelCase field names and numeric
  // strings. Pure ES5; never throws.
  // -----------------------------------------------------------------

  // First finite numeric value among the given field names (numeric
  // strings accepted), else 0. Never throws.
  function firstNumericFieldMs(rec, names) {
    for (var i = 0; i < names.length; i++) {
      var n = toFiniteNumber(rec[names[i]]);
      if (n !== null) return n;
    }
    return 0;
  }

  // Positive-valued variant of firstNumericFieldMs (negative/zero values
  // contribute 0). Never throws.
  function positiveFieldMs(rec, names) {
    var v = firstNumericFieldMs(rec, names);
    return v > 0 ? v : 0;
  }

  // Derive the per-record mode label 'heat' | 'cool' | 'heatcool' | 'off'
  // from the per-interval mode time fields. When several mode times are
  // positive, heatcool wins; otherwise heat wins over cool; all-zero is
  // 'off'. Never throws.
  function classifyEquipmentMode(rec) {
    var heatCool = positiveFieldMs(rec, ['heatcool_mode_time', 'heatCoolModeTime']);
    var heat = positiveFieldMs(rec, ['heat_mode_time', 'heatModeTime']);
    var cool = positiveFieldMs(rec, ['cool_mode_time', 'coolModeTime']);
    if (heatCool > 0) return 'heatcool';
    if (heat > 0) return 'heat';
    if (cool > 0) return 'cool';
    return 'off';
  }

  // Classify a record into 'heating' | 'cooling' | 'off' for run grouping:
  // heating if heating_time > 0, cooling if cooling_time > 0, else off.
  // Never throws.
  function classifyEquipmentRun(rec) {
    if (positiveFieldMs(rec, ['heating_time', 'heatingTime']) > 0) return 'heating';
    if (positiveFieldMs(rec, ['cooling_time', 'coolingTime']) > 0) return 'cooling';
    return 'off';
  }

  // Median of a numeric array (ascending copy; even length averages the
  // middle pair). Empty input -> 0. Never throws.
  function medianOfNumbers(values) {
    if (!values || values.length === 0) return 0;
    var sorted = values.slice().sort(function (a, b) { return a - b; });
    var mid = Math.floor(sorted.length / 2);
    if (sorted.length % 2 === 1) return sorted[mid];
    return (sorted[mid - 1] + sorted[mid]) / 2;
  }

  utils.summarizeEquipmentState = function (records, options) {
    var opts = (options && typeof options === 'object') ? options : {};

    var defaultIntervalMs = toFiniteNumber(opts.defaultIntervalMs);
    if (defaultIntervalMs === null || defaultIntervalMs <= 0) defaultIntervalMs = 900000;
    var gapToleranceRaw = toFiniteNumber(opts.gapToleranceMs);
    var gapToleranceMs = (gapToleranceRaw !== null && gapToleranceRaw >= 0) ? gapToleranceRaw : 0;
    var shortCycleThresholdRaw = toFiniteNumber(opts.shortCycleThresholdMs);
    var shortCycleThresholdMs = (shortCycleThresholdRaw !== null && shortCycleThresholdRaw >= 0)
      ? shortCycleThresholdRaw : 300000;
    var expectedIntervalMs = toFiniteNumber(opts.expectedIntervalMs);
    if (expectedIntervalMs !== null && expectedIntervalMs <= 0) expectedIntervalMs = null;
    // Range bounds accept numbers or parseable timestamps (Date/string).
    var rangeStart = normalizeTimestampMs(opts.rangeStart);
    if (rangeStart === null) rangeStart = toFiniteNumber(opts.rangeStart);
    var rangeEnd = normalizeTimestampMs(opts.rangeEnd);
    if (rangeEnd === null) rangeEnd = toFiniteNumber(opts.rangeEnd);

    // ---- Normalize HVAC records -------------------------------------
    var recList = Array.isArray(records) ? records : [];
    var normRecords = [];
    var i;
    for (i = 0; i < recList.length; i++) {
      var rec = recList[i];
      if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
      var ms = normalizeTimestampMs(rec.timestamp);
      if (ms === null) ms = normalizeTimestampMs(rec.interval_start);
      if (ms === null) continue;
      var endMs = normalizeTimestampMs(rec.interval_end);
      var duration = (endMs !== null && endMs - ms > 0) ? endMs - ms : defaultIntervalMs;
      // Clip to the supplied range when present; drop records that fall
      // entirely outside it. Invariant: only records with positive
      // in-range duration enter the aggregate, so zero-length clipped
      // spans (e.g. a bucket ending exactly at rangeStart or starting
      // exactly at rangeEnd) contribute to nothing downstream.
      var clipped = clipSpanToRange(ms, ms + duration, rangeStart, rangeEnd);
      if (clipped === null || clipped.endMs <= clipped.startMs ||
          clipped.endMs - clipped.startMs <= 0) continue;
      normRecords.push({
        ms: clipped.startMs,
        endMs: clipped.endMs,
        duration: clipped.endMs - clipped.startMs,
        fullDuration: duration,
        rec: rec
      });
    }
    normRecords.sort(function (a, b) { return a.ms - b.ms; });

    // ---- Zeroed result shape ----------------------------------------
    var result = {
      range: { startMs: null, endMs: null },
      runtime: {
        heating: 0,
        cooling: 0,
        off: 0,
        stages: { heat1: 0, heat2: 0, heat3: 0, cool1: 0, cool2: 0, cool3: 0 },
        auxHeat: 0,
        emergencyHeat: 0,
        altHeat1: 0,
        altHeat2: 0,
        fan: 0,
        airwave: 0,
        heatMode: 0,
        coolMode: 0,
        heatCoolMode: 0,
        offMode: 0,
        auxHeatIntervals: 0,
        emergencyHeatIntervals: 0
      },
      stages: { heat1: 0, heat2: 0, heat3: 0, cool1: 0, cool2: 0, cool3: 0 },
      modeSwitches: 0,
      modeSwitchCounts: {},
      runs: { count: 0, lengthsMs: [], meanMs: 0, medianMs: 0, maxMs: 0, minMs: 0 },
      shortCycles: { thresholdMs: shortCycleThresholdMs, count: 0, lengthsMs: [] },
      coverage: {
        startMs: null,
        endMs: null,
        coveredMs: 0,
        expectedMs: 0,
        coveragePct: 0,
        intervalCount: 0,
        gapCount: 0,
        gaps: []
      },
      availability: {
        hasRecords: false,
        hasStageData: false,
        hasFanData: false,
        hasAuxData: false,
        hasGapData: false
      }
    };

    if (normRecords.length === 0) {
      return result;
    }

    // ---- Aggregate runtime times ------------------------------------
    var runtime = result.runtime;
    var auxIntervals = 0;
    var emergencyIntervals = 0;
    var hasStageData = false;
    var hasFanData = false;
    var hasAuxData = false;
    var heatStage1 = 0, heatStage2 = 0, heatStage3 = 0;
    var coolStage1 = 0, coolStage2 = 0, coolStage3 = 0;
    var auxHeat = 0, emergencyHeat = 0, altHeat1 = 0, altHeat2 = 0;
    var fan = 0, airwave = 0;
    var heatMode = 0, coolMode = 0, heatCoolMode = 0, offMode = 0;

    for (i = 0; i < normRecords.length; i++) {
      var r = normRecords[i].rec;
      // Inclusion factor: when the record's declared interval extends past
      // the supplied range (or was clipped), only the in-range fraction of
      // each field's time contributes. Records fully inside the range keep
      // a factor of 1. Presence flags below use the unclipped values.
      var fullDuration = normRecords[i].fullDuration;
      var factor = (fullDuration > 0) ? normRecords[i].duration / fullDuration : 1;
      runtime.heating += positiveFieldMs(r, ['heating_time', 'heatingTime']) * factor;
      runtime.cooling += positiveFieldMs(r, ['cooling_time', 'coolingTime']) * factor;
      runtime.off += positiveFieldMs(r, ['off_time', 'offTime']) * factor;

      var s1 = positiveFieldMs(r, ['heat_stage1_time', 'heatStage1Time']);
      var s2 = positiveFieldMs(r, ['heat_stage2_time', 'heatStage2Time']);
      var s3 = positiveFieldMs(r, ['heat_stage3_time', 'heatStage3Time']);
      var c1 = positiveFieldMs(r, ['cool_stage1_time', 'coolStage1Time']);
      var c2 = positiveFieldMs(r, ['cool_stage2_time', 'coolStage2Time']);
      var c3 = positiveFieldMs(r, ['cool_stage3_time', 'coolStage3Time']);
      heatStage1 += s1 * factor; heatStage2 += s2 * factor; heatStage3 += s3 * factor;
      coolStage1 += c1 * factor; coolStage2 += c2 * factor; coolStage3 += c3 * factor;
      if (s1 > 0 || s2 > 0 || s3 > 0 || c1 > 0 || c2 > 0 || c3 > 0) hasStageData = true;

      var aux = positiveFieldMs(r, ['aux_heat_time', 'auxHeatTime']);
      var emg = positiveFieldMs(r, ['emergency_heat_time', 'emergencyHeatTime']);
      var a1 = positiveFieldMs(r, ['alt_heat1_time', 'altHeat1Time']);
      var a2 = positiveFieldMs(r, ['alt_heat2_time', 'altHeat2Time']);
      var fn = positiveFieldMs(r, ['fan_time', 'fanTime']);
      var aw = positiveFieldMs(r, ['airwave_time', 'airwaveTime']);
      auxHeat += aux * factor; emergencyHeat += emg * factor;
      altHeat1 += a1 * factor; altHeat2 += a2 * factor;
      fan += fn * factor; airwave += aw * factor;
      if (aux > 0) { auxIntervals++; hasAuxData = true; }
      if (emg > 0) { emergencyIntervals++; hasAuxData = true; }
      if (a1 > 0 || a2 > 0) hasAuxData = true;
      if (fn > 0 || aw > 0) hasFanData = true;

      heatMode += positiveFieldMs(r, ['heat_mode_time', 'heatModeTime']) * factor;
      coolMode += positiveFieldMs(r, ['cool_mode_time', 'coolModeTime']) * factor;
      heatCoolMode += positiveFieldMs(r, ['heatcool_mode_time', 'heatCoolModeTime']) * factor;
      offMode += positiveFieldMs(r, ['off_mode_time', 'offModeTime']) * factor;
    }

    runtime.stages.heat1 = heatStage1;
    runtime.stages.heat2 = heatStage2;
    runtime.stages.heat3 = heatStage3;
    runtime.stages.cool1 = coolStage1;
    runtime.stages.cool2 = coolStage2;
    runtime.stages.cool3 = coolStage3;
    runtime.auxHeat = auxHeat;
    runtime.emergencyHeat = emergencyHeat;
    runtime.altHeat1 = altHeat1;
    runtime.altHeat2 = altHeat2;
    runtime.fan = fan;
    runtime.airwave = airwave;
    runtime.heatMode = heatMode;
    runtime.coolMode = coolMode;
    runtime.heatCoolMode = heatCoolMode;
    runtime.offMode = offMode;
    runtime.auxHeatIntervals = auxIntervals;
    runtime.emergencyHeatIntervals = emergencyIntervals;
    result.stages = runtime.stages;

    // ---- Mode switches ----------------------------------------------
    var modeSwitchCounts = {};
    var modeSwitches = 0;
    var prevMode = null;
    for (i = 0; i < normRecords.length; i++) {
      var mode = classifyEquipmentMode(normRecords[i].rec);
      if (prevMode !== null && mode !== prevMode) {
        modeSwitches++;
        var key = prevMode + '->' + mode;
        modeSwitchCounts[key] = (modeSwitchCounts[key] || 0) + 1;
      }
      prevMode = mode;
    }
    result.modeSwitches = modeSwitches;
    result.modeSwitchCounts = modeSwitchCounts;

    // ---- Contiguous runs / short cycles ------------------------------
    // Group records into runs where the hole between one record's clipped
    // end and the next record's clipped start is <= gapToleranceMs (a hole
    // exactly equal to the tolerance counts as contiguous). Within each
    // run, split on classification changes. A run's length is the summed
    // clipped observed active runtime across its contiguous same-class
    // records: heating_time for heating runs, cooling_time for cooling
    // runs, each scaled by the record's in-range inclusion factor
    // (duration / fullDuration when fullDuration > 0, else 1). Off runs
    // contribute no active time; they split adjacent active runs but are
    // never reported. Only runs whose class is 'heating' or 'cooling' and
    // whose accumulated active length is > 0 enter runs.lengthsMs
    // (sorted descending); shortCycles.lengthsMs holds exactly those
    // reported active runs with length <= shortCycleThresholdMs.
    var runLengths = [];
    var runClass = classifyEquipmentRun(normRecords[0].rec);
    var runActiveMs = 0;

    function recordActiveMs(nr) {
      var fullDur = nr.fullDuration;
      var f = (fullDur > 0) ? nr.duration / fullDur : 1;
      var r = nr.rec;
      if (runClass === 'heating') {
        return positiveFieldMs(r, ['heating_time', 'heatingTime']) * f;
      }
      if (runClass === 'cooling') {
        return positiveFieldMs(r, ['cooling_time', 'coolingTime']) * f;
      }
      return 0;
    }

    function flushRun() {
      if ((runClass === 'heating' || runClass === 'cooling') && runActiveMs > 0) {
        runLengths.push(runActiveMs);
      }
    }

    runActiveMs = recordActiveMs(normRecords[0]);

    for (i = 1; i < normRecords.length; i++) {
      var prev = normRecords[i - 1];
      var cur = normRecords[i];
      var hole = cur.ms - prev.endMs;
      var cls = classifyEquipmentRun(cur.rec);
      if (hole > gapToleranceMs || cls !== runClass) {
        flushRun();
        runClass = cls;
        runActiveMs = recordActiveMs(cur);
      } else {
        // Contiguous same-class record: add its observed active runtime.
        runActiveMs += recordActiveMs(cur);
      }
    }
    flushRun();

    var runCount = runLengths.length;
    var runMean = 0;
    var runMedian = 0;
    var runMax = 0;
    var runMin = 0;
    var shortCycleLengths = [];
    if (runCount > 0) {
      var sum = 0;
      for (i = 0; i < runCount; i++) sum += runLengths[i];
      runMean = sum / runCount;
      runMedian = medianOfNumbers(runLengths);
      var sortedLengths = runLengths.slice().sort(function (a, b) { return a - b; });
      runMin = sortedLengths[0];
      runMax = sortedLengths[sortedLengths.length - 1];
      for (i = 0; i < runCount; i++) {
        if (runLengths[i] <= shortCycleThresholdMs) shortCycleLengths.push(runLengths[i]);
      }
    }
    result.runs = {
      count: runCount,
      lengthsMs: runLengths.slice().sort(function (a, b) { return b - a; }), // descending
      meanMs: runMean,
      medianMs: runMedian,
      maxMs: runMax,
      minMs: runMin
    };
    result.shortCycles = {
      thresholdMs: shortCycleThresholdMs,
      count: shortCycleLengths.length,
      lengthsMs: shortCycleLengths
    };

    // ---- Coverage / data gaps ----------------------------------------
    // Union rule: coverage is the UNION of the clipped record intervals —
    // overlapping or duplicate buckets are counted exactly once, so
    // coveredMs is the total length of the disjoint union segments. Gaps
    // are derived from the union segments, not from adjacent raw records:
    // (a) the head gap between the span start and the first union segment,
    // (b) any hole between consecutive union segments larger than
    // gapToleranceMs (strictly greater; a hole exactly equal to the
    // tolerance counts as contiguous), and (c) the tail gap between the
    // last union segment end and the span end. With the default
    // gapToleranceMs = 0 a single missing 15-minute bucket produces one
    // gap of 900000 ms. The span start/end come from the explicit supplied
    // range (rangeStart/rangeEnd) when given; otherwise they are the bounds
    // of the union segments themselves — startMs is unionSegments[0].startMs
    // (the first union segment start, equal to the first record start) and
    // endMs is the LAST union segment's endMs (the furthest covered end),
    // NOT the end of the last record by start time. Deriving the default
    // end from the union prevents nested/overlapping buckets (e.g. a
    // 00:35-00:40 record inside 00:30-01:00) from shrinking the expected
    // span or inflating coveragePct past the true union ratio. Gaps are
    // sorted ascending by startMs.
    // coverage.intervalCount is the number of clipped records (duplicates
    // included, since it counts records).
    // options.expectedIntervalMs is still accepted but no longer used to
    // suppress gaps.
    function unionIntervals(sortedRecords) {
      var segments = [];
      var curStart = sortedRecords[0].ms;
      var curEnd = sortedRecords[0].endMs;
      for (var j = 1; j < sortedRecords.length; j++) {
        var next = sortedRecords[j];
        if (next.ms <= curEnd) {
          // Overlaps or touches the current union segment: extend it.
          if (next.endMs > curEnd) curEnd = next.endMs;
        } else {
          segments.push({ startMs: curStart, endMs: curEnd });
          curStart = next.ms;
          curEnd = next.endMs;
        }
      }
      segments.push({ startMs: curStart, endMs: curEnd });
      var coveredMsTotal = 0;
      for (j = 0; j < segments.length; j++) {
        coveredMsTotal += segments[j].endMs - segments[j].startMs;
      }
      return { segments: segments, coveredMs: coveredMsTotal };
    }

    var union = unionIntervals(normRecords);
    var unionSegments = union.segments;
    var coveredMs = union.coveredMs;
    var startMs = rangeStart !== null ? rangeStart : unionSegments[0].startMs;
    var endMs = rangeEnd !== null ? rangeEnd : unionSegments[unionSegments.length - 1].endMs;
    var gapThreshold = gapToleranceMs;
    var gaps = [];
    if (unionSegments[0].startMs > startMs) {
      gaps.push({
        startMs: startMs,
        endMs: unionSegments[0].startMs,
        durationMs: unionSegments[0].startMs - startMs
      });
    }
    for (i = 1; i < unionSegments.length; i++) {
      var prevUnionEnd = unionSegments[i - 1].endMs;
      var nextUnionStart = unionSegments[i].startMs;
      var gapDuration = nextUnionStart - prevUnionEnd;
      if (gapDuration > gapThreshold) {
        gaps.push({ startMs: prevUnionEnd, endMs: nextUnionStart, durationMs: gapDuration });
      }
    }
    var lastUnionEnd = unionSegments[unionSegments.length - 1].endMs;
    if (endMs > lastUnionEnd) {
      gaps.push({ startMs: lastUnionEnd, endMs: endMs, durationMs: endMs - lastUnionEnd });
    }
    gaps.sort(function (a, b) { return a.startMs - b.startMs; });
    var expectedMs = endMs - startMs;
    var coveragePct = expectedMs > 0 ? (coveredMs / expectedMs) * 100 : 0;
    if (coveragePct < 0) coveragePct = 0;
    if (coveragePct > 100) coveragePct = 100;

    result.range = { startMs: startMs, endMs: endMs };
    result.coverage = {
      startMs: startMs,
      endMs: endMs,
      coveredMs: coveredMs,
      expectedMs: expectedMs,
      coveragePct: coveragePct,
      intervalCount: normRecords.length,
      gapCount: gaps.length,
      gaps: gaps
    };
    result.availability = {
      hasRecords: true,
      hasStageData: hasStageData,
      hasFanData: hasFanData,
      hasAuxData: hasAuxData,
      hasGapData: gaps.length > 0
    };

    return result;
  };

  // -----------------------------------------------------------------
  // extractTraitEvents: turn trait snapshots into timestamped events.
  //
  // RULES (deterministic, documented):
  //   - Exactly ONE event per snapshot that has a parseable timestamp,
  //     placed at its ACTUAL recorded timestamp. Snapshots are never
  //     synthesized, interpolated, carried forward, or spread across
  //     history; a multi-month span of snapshots yields only the
  //     snapshots' own timestamps.
  //   - Snapshots with no parseable timestamp are current-state-only:
  //     they are dropped from the timeline and counted in `skipped`.
  //   - Provenance is one of 'explicit_snapshot' (default),
  //     'exact_structuremode' (an entry that genuinely IS an exact
  //     structuremode transition: traitKey 'structureMode' AND either an
  //     explicit flag — options.provenance === 'exact_structuremode',
  //     entry/payload `exact === true`, or entry/payload
  //     provenance === 'exact_structuremode' — or a payload/envelope that
  //     carries a recorded transition timestamp (timeOfAction /
  //     time_of_action / structureModeEffectiveTime /
  //     structure_mode_effective_time) together with a changeReason /
  //     change_reason value, matching the exact structuremode history
  //     feed), or
  //     'inferred_runtime' (requested via options.provenance, or an
  //     entry explicitly flagged with inferred === true).
  //     Precedence: inferred_runtime > exact_structuremode >
  //     explicit_snapshot. Ordinary structureMode trait snapshots that
  //     carry only a mode value (no transition timestamp + reason and no
  //     explicit flag) are explicit_snapshot.
  //   - The returned array is sorted ascending by timestampMs and is
  //     JSON-serializable. The skipped count is exposed as a
  //     non-enumerable `skippedCount` property on the array and via
  //     utils.extractTraitEventsWithSkipped(). The input is never
  //     mutated. Never throws on non-object/non-array input.
  // -----------------------------------------------------------------

  // True when `traitKey` matches a TRAIT_REGISTRY entry.
  function isRegistryTraitKey(traitKey) {
    if (typeof traitKey !== 'string' || !traitKey) return false;
    for (var i = 0; i < utils.TRAIT_REGISTRY.length; i++) {
      if (utils.TRAIT_REGISTRY[i].traitKey === traitKey) return true;
    }
    return false;
  }

  // Label for a traitKey from TRAIT_REGISTRY, or null when unknown.
  function registryLabelForTraitKey(traitKey) {
    if (typeof traitKey !== 'string' || !traitKey) return null;
    for (var i = 0; i < utils.TRAIT_REGISTRY.length; i++) {
      var entry = utils.TRAIT_REGISTRY[i];
      if (entry && entry.traitKey === traitKey && typeof entry.label === 'string') {
        return entry.label;
      }
    }
    return null;
  }

  // Resolve the traitKey for a map key: recognized registry traitKeys win;
  // otherwise derive via traitKeyFromFileName; otherwise fall back to the
  // key itself (deterministic, never null for a non-empty string key).
  function resolveTraitKeyForMapKey(key) {
    if (typeof key !== 'string' || !key) return null;
    if (isRegistryTraitKey(key)) return key;
    var derived = utils.traitKeyFromFileName(key);
    return derived || key;
  }

  // Timestamp candidate keys searched on a raw payload/envelope object,
  // in priority order (payloadTimestampMs covers the first six; the
  // envelope-style keys are checked here as well).
  var EVENT_TIMESTAMP_KEYS = [
    'timeOfAction', 'time_of_action',
    'structureModeEffectiveTime', 'structure_mode_effective_time',
    'lastUpdateTime', 'last_update_time',
    'log_time', 'logTime', 'timestamp'
  ];

  // Resolve the actual recorded timestamp (epoch ms) for a snapshot
  // candidate. Checks the envelope `logTime` first, then payloadTimestampMs
  // candidates, then the remaining envelope-style keys. Returns null when
  // nothing parseable is found (never throws).
  function resolveEventTimestampMs(candidate) {
    if (!candidate || typeof candidate !== 'object') return null;

    var ms = normalizeTimestampMs(candidate.logTime);
    if (ms !== null) return ms;

    // Payload timestamp candidates (timeOfAction, structureModeEffectiveTime,
    // lastUpdateTime families) over the candidate and any nested payload.
    var nested = (candidate.payload && typeof candidate.payload === 'object')
      ? candidate.payload : null;
    if (nested) {
      ms = payloadTimestampMs(nested);
      if (ms !== null) return ms;
    }
    ms = payloadTimestampMs(candidate);
    if (ms !== null) return ms;

    // Remaining envelope-style keys on the candidate and nested payload.
    for (var i = 0; i < EVENT_TIMESTAMP_KEYS.length; i++) {
      ms = normalizeTimestampMs(candidate[EVENT_TIMESTAMP_KEYS[i]]);
      if (ms !== null) return ms;
      if (nested) {
        ms = normalizeTimestampMs(nested[EVENT_TIMESTAMP_KEYS[i]]);
        if (ms !== null) return ms;
      }
    }
    return null;
  }

  // Resolve the recorded structuremode transition timestamp (epoch ms) for a
  // candidate: checks the transition-timestamp keys (structureModeEffectiveTime /
  // structure_mode_effective_time / timeOfAction / time_of_action) on the
  // payload first, then on the envelope. Returns the first non-null epoch ms,
  // or null when nothing parseable is found. Tolerates null/non-object
  // arguments and never throws.
  function resolveStructureModeTransitionTimestampMs(payload, envelope) {
    var sources = [payload, envelope];
    for (var s = 0; s < sources.length; s++) {
      var src = sources[s];
      if (!src || typeof src !== 'object') continue;
      for (var i = 0; i < STRUCTUREMODE_TRANSITION_TS_KEYS.length; i++) {
        var ms = normalizeTimestampMs(src[STRUCTUREMODE_TRANSITION_TS_KEYS[i]]);
        if (ms !== null) return ms;
      }
    }
    return null;
  }

  // Unwrap a snapshot candidate into { payload, envelope }:
  //   - parseTraitSnapshotWithMeta result: payload = .payload, envelope = the
  //     result itself (carries logTime/available/stale).
  //   - object with a nested payload/value/data object: unwrap one level.
  //   - plain object: treated as the payload itself.
  function unwrapEventCandidate(candidate) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      return { payload: null, envelope: null };
    }
    var isEnvelope = Object.prototype.hasOwnProperty.call(candidate, 'available') ||
      Object.prototype.hasOwnProperty.call(candidate, 'stale') ||
      Object.prototype.hasOwnProperty.call(candidate, 'payload');
    if (isEnvelope) {
      var envPayload = (candidate.payload && typeof candidate.payload === 'object')
        ? candidate.payload : null;
      return { payload: envPayload, envelope: candidate };
    }
    var nested = candidate.payload || candidate.value || candidate.data;
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      return { payload: nested, envelope: candidate };
    }
    return { payload: candidate, envelope: null };
  }

  // Transition-timestamp keys that mark a recorded structuremode transition
  // (the exact structuremode history feed records one of these alongside a
  // changeReason). This list is the ONLY recognized transition-timestamp
  // field set: an envelope logTime/log_time alone does NOT count as a
  // recorded transition timestamp.
  var STRUCTUREMODE_TRANSITION_TS_KEYS = [
    'structureModeEffectiveTime', 'structure_mode_effective_time',
    'timeOfAction', 'time_of_action',
    'structureModeTransitionTime', 'structure_mode_transition_time',
    'transitionTime', 'transition_time'
  ];

  // True when a recorded transition timestamp (any key in
  // STRUCTUREMODE_TRANSITION_TS_KEYS) exists on the payload or the envelope
  // (payload checked first). Returns false for missing/garbage input and
  // never throws.
  function hasRecordedTransitionTimestamp(payload, envelope) {
    var sources = [payload, envelope];
    for (var s = 0; s < sources.length; s++) {
      var src = sources[s];
      if (!src || typeof src !== 'object') continue;
      for (var i = 0; i < STRUCTUREMODE_TRANSITION_TS_KEYS.length; i++) {
        if (normalizeTimestampMs(src[STRUCTUREMODE_TRANSITION_TS_KEYS[i]]) !== null) {
          return true;
        }
      }
    }
    return false;
  }

  // True when `obj` (payload or envelope) carries a recorded transition
  // timestamp AND a changeReason value — the signature of an exact
  // structuremode transition record. Never throws on garbage input.
  function hasRecordedTransitionTimestampAndReason(obj) {
    if (!obj || typeof obj !== 'object') return false;
    var hasTs = false;
    for (var i = 0; i < STRUCTUREMODE_TRANSITION_TS_KEYS.length; i++) {
      if (normalizeTimestampMs(obj[STRUCTUREMODE_TRANSITION_TS_KEYS[i]]) !== null) {
        hasTs = true;
        break;
      }
    }
    if (!hasTs) return false;
    var reason = firstNonNull(obj, ['changeReason', 'change_reason']);
    return reason !== null && reason !== undefined && reason !== '';
  }

  // True when the entry genuinely IS an exact structuremode transition.
  // PRECONDITION: a recorded transition timestamp from the enumerated
  // transition field set (STRUCTUREMODE_TRANSITION_TS_KEYS, payload or
  // envelope) must exist — an envelope logTime/log_time alone does NOT
  // qualify. On top of that timestamp, EITHER:
  //   - an explicit flag: `exact === true` or `provenance ===
  //     'exact_structuremode'` on the entry, its payload, or its envelope;
  //   - OR the payload/envelope also carries a changeReason /
  //     change_reason value (hasRecordedTransitionTimestampAndReason).
  // A plain structureMode trait snapshot carrying only a HOME/AWAY mode
  // value — even when explicitly flagged exact without any transition
  // timestamp — is an observation, not a transition, and returns false.
  // Never throws.
  function isExactStructureModeEntry(entry, payload, envelope) {
    if (!hasRecordedTransitionTimestamp(payload, envelope)) return false;
    var sources = [entry, payload, envelope];
    for (var s = 0; s < sources.length; s++) {
      var src = sources[s];
      if (!src || typeof src !== 'object') continue;
      if (src.exact === true) return true;
      if (src.provenance === 'exact_structuremode') return true;
    }
    if (hasRecordedTransitionTimestampAndReason(payload) ||
        hasRecordedTransitionTimestampAndReason(envelope)) {
      return true;
    }
    return false;
  }

  // Build one event from a resolved snapshot candidate.
  // `traitKey`/`sourcePath` come from the map key or the entry itself;
  // `inferredFlag` is true when the entry was explicitly flagged inferred;
  // `forceExactStructuremode` is true when options.provenance ===
  // 'exact_structuremode' (it forces exact provenance for structureMode
  // entries only, after the inferred_runtime precedence check).
  function buildTraitEvent(candidate, traitKey, sourcePath, inferredFlag, defaultProvenance, forceExactStructuremode) {
    var unwrapped = unwrapEventCandidate(candidate);
    var payload = unwrapped.payload;
    var envelope = unwrapped.envelope;

    // Provenance rule (deterministic, precedence order):
    //   1. 'inferred_runtime' when options.provenance === 'inferred_runtime'
    //      or the entry carries inferred === true (beats everything).
    //   2. 'exact_structuremode' when the traitKey is 'structureMode' AND
    //      a recorded transition timestamp exists (any key in
    //      STRUCTUREMODE_TRANSITION_TS_KEYS on the payload or envelope —
    //      an envelope logTime/log_time alone does NOT qualify) AND either
    //      an explicit exact flag (options.provenance ===
    //      'exact_structuremode', entry/payload `exact === true`, or
    //      entry/payload provenance === 'exact_structuremode') OR a
    //      changeReason / change_reason value alongside that timestamp.
    //      Ordinary structureMode trait snapshots with only a mode value —
    //      including log-only HOME/AWAY snapshots stamped at their observed
    //      log time — fall through to explicit_snapshot, even when flagged
    //      exact without a transition timestamp.
    //   3. otherwise 'explicit_snapshot'.
    //
    // Timestamp rule: exact_structuremode events are stamped with the
    // recorded transition timestamp (STRUCTUREMODE_TRANSITION_TS_KEYS on the
    // payload first, then the envelope) because the envelope log_time can
    // differ from the transition time; the resolveEventTimestampMs(candidate)
    // fallback is only reachable when a transition timestamp on
    // payload/envelope could not be parsed. All other provenances
    // (explicit_snapshot, inferred_runtime) keep the logTime-first
    // resolution from resolveEventTimestampMs(candidate) unchanged.
    var provenance = defaultProvenance;
    if (inferredFlag === true || provenance === 'inferred_runtime') {
      provenance = 'inferred_runtime';
    } else if (traitKey === 'structureMode' &&
      ((forceExactStructuremode === true &&
        hasRecordedTransitionTimestamp(payload, envelope)) ||
        isExactStructureModeEntry(candidate, payload, envelope))) {
      provenance = 'exact_structuremode';
    }

    // Actor/reason from the payload (extractActor tolerates missing pieces).
    var actor = extractActor(payload) || extractActor(candidate);
    var actorMethod = actor ? actor.method : null;
    var actorLabel = utils.normalizeActorMethodLabel(actorMethod);
    var changeReason = null;
    if (payload && typeof payload === 'object') {
      changeReason = firstNonNull(payload, ['changeReason', 'change_reason']);
    }
    if (changeReason === null && envelope) {
      changeReason = firstNonNull(envelope, ['changeReason', 'change_reason']);
    }
    var changeReasonLabel = utils.normalizeChangeReasonLabel(changeReason);

    // Timestamp resolution (after provenance is known): exact_structuremode
    // uses the recorded transition timestamp with a logTime-first fallback;
    // every other provenance uses resolveEventTimestampMs(candidate) exactly
    // as before.
    var timestampMs;
    if (provenance === 'exact_structuremode') {
      timestampMs = resolveStructureModeTransitionTimestampMs(payload, envelope);
      if (timestampMs === null) {
        timestampMs = resolveEventTimestampMs(candidate);
      }
    } else {
      timestampMs = resolveEventTimestampMs(candidate);
    }
    if (timestampMs === null) return null;

    // Eco-state traits: displayState/labels via normalizeEcoSnapshot so they
    // match the normalized snapshot exactly. Other traits: displayState null.
    var displayState = null;
    var ecoNormalized = null;
    if (traitKey === 'ecoModeState' || traitKey === 'ecoMode') {
      ecoNormalized = utils.normalizeEcoSnapshot(candidate);
      displayState = ecoNormalized.displayState;
    }

    // Label: Eco-state events use the normalized Eco display label; settings
    // traits use the TRAIT_REGISTRY label (no hardcoded per-filename strings).
    var label = null;
    if (ecoNormalized && ecoNormalized.available) {
      label = ecoNormalized.displayState === 'Active'
        ? 'Eco Active'
        : (ecoNormalized.displayState === 'Inactive' ? 'Eco Inactive' : 'Eco Unknown');
    } else {
      label = registryLabelForTraitKey(traitKey);
    }

    return {
      timestampMs: timestampMs,
      timestamp: new Date(timestampMs).toISOString(),
      traitKey: traitKey || null,
      sourcePath: (typeof sourcePath === 'string') ? sourcePath : '',
      provenance: provenance,
      actorMethod: (actorMethod === undefined) ? null : actorMethod,
      actorLabel: actorLabel,
      changeReason: (changeReason === null || changeReason === undefined) ? null : changeReason,
      changeReasonLabel: changeReasonLabel,
      label: label,
      displayState: displayState,
      payload: payload || null
    };
  }

  // Parse raw snapshot text into per-line snapshot candidates so that a
  // multi-line JSONL file yields one candidate per recorded snapshot
  // (parseTraitSnapshotWithMeta alone would collapse them to the latest).
  // Each candidate is an unwrapped payload object plus its envelope
  // metadata (logTime/entityResourceId). Entries that parse to nothing are
  // skipped; never throws.
  function parseSnapshotTextCandidates(text, traitKey, sourcePath) {
    var candidates = [];
    if (typeof text !== 'string') return candidates;
    var lines = text.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var parsed = utils.decodeJsonLine(lines[i]);
      if (!parsed || typeof parsed !== 'object') continue;
      var env = envelopeMeta(parsed);
      var payload = unwrapSnapshotNode(parsed);
      if (!payload || typeof payload !== 'object') continue;
      candidates.push({
        payload: payload,
        logTime: env.logTime,
        entityResourceId: env.entityResourceId,
        traitKey: traitKey || null,
        sourcePath: (typeof sourcePath === 'string') ? sourcePath : ''
      });
    }
    return candidates;
  }

  // Extract timestamped events from trait snapshots.
  //
  // traitSnapshots: either
  //   (a) an object map keyed by traitKey/sourcePath whose values are raw
  //       snapshot text, parseTraitSnapshotWithMeta results, or raw
  //       payloads, or
  //   (b) an array of snapshot entries/strings.
  //   null/undefined entries and non-object/non-string values are skipped
  //   without throwing. Map keys that are not recognized traitKeys are
  //   derived via traitKeyFromFileName.
  // options: { provenance, exactStructuremode } — provenance ===
  //   'inferred_runtime' forces inferred provenance for every emitted
  //   event; provenance === 'exact_structuremode' forces exact
  //   structuremode provenance for structureMode entries only (after the
  //   inferred_runtime precedence check); exactStructuremode === true is an
  //   equivalent shorthand; anything else keeps the default rule.
  //
  // Returns an array of events sorted ascending by timestampMs. The skipped
  // count (entries dropped for lacking a parseable timestamp) is exposed as
  // a non-enumerable `skippedCount` property on the returned array.
  utils.extractTraitEvents = function (traitSnapshots, options) {
    var opts = (options && typeof options === 'object') ? options : {};
    var defaultProvenance = (opts.provenance === 'inferred_runtime')
      ? 'inferred_runtime' : 'explicit_snapshot';
    var forceExactStructuremode = (opts.provenance === 'exact_structuremode') ||
      (opts.exactStructuremode === true);

    var events = [];
    var skipped = 0;

    if (!traitSnapshots || typeof traitSnapshots !== 'object') {
      attachSkippedCount(events, 0);
      return events;
    }

    var i;
    if (Array.isArray(traitSnapshots)) {
      // (b) Array of snapshot entries/strings.
      for (i = 0; i < traitSnapshots.length; i++) {
        var entry = traitSnapshots[i];
        if (entry === null || entry === undefined) continue;
        if (typeof entry === 'string') {
          var textCandidates = parseSnapshotTextCandidates(entry, null, '');
          if (textCandidates.length === 0) { skipped++; continue; }
          for (var tc = 0; tc < textCandidates.length; tc++) {
            var cand = textCandidates[tc];
            var candKey = cand.traitKey ||
              ((typeof cand.sourcePath === 'string' && cand.sourcePath)
                ? utils.traitKeyFromFileName(cand.sourcePath) : null);
            var textEvent = buildTraitEvent(cand, candKey, cand.sourcePath, false, defaultProvenance, forceExactStructuremode);
            if (textEvent) events.push(textEvent); else skipped++;
          }
          continue;
        }
        if (typeof entry !== 'object' || Array.isArray(entry)) continue;
        var entryKey = (typeof entry.traitKey === 'string' && entry.traitKey)
          ? entry.traitKey
          : ((typeof entry.sourcePath === 'string' && entry.sourcePath)
            ? (utils.traitKeyFromFileName(entry.sourcePath) || entry.sourcePath)
            : null);
        var entrySource = (typeof entry.sourcePath === 'string') ? entry.sourcePath : '';
        var inferred = entry.inferred === true;
        var ev = buildTraitEvent(entry, entryKey, entrySource, inferred, defaultProvenance, forceExactStructuremode);
        if (ev) events.push(ev); else skipped++;
      }
    } else {
      // (a) Object map keyed by traitKey/sourcePath.
      var keys = Object.keys(traitSnapshots);
      for (i = 0; i < keys.length; i++) {
        var key = keys[i];
        var value = traitSnapshots[key];
        if (value === null || value === undefined) continue;
        var traitKey = resolveTraitKeyForMapKey(key);
        if (typeof value === 'string') {
          var textCandidates = parseSnapshotTextCandidates(value, traitKey, key);
          if (textCandidates.length === 0) { skipped++; continue; }
          for (var tc2 = 0; tc2 < textCandidates.length; tc2++) {
            var cand2 = textCandidates[tc2];
            var textEv = buildTraitEvent(cand2, traitKey, key, false, defaultProvenance, forceExactStructuremode);
            if (textEv) events.push(textEv); else skipped++;
          }
          continue;
        }
        if (typeof value !== 'object' || Array.isArray(value)) continue;
        var valueKey = (typeof value.traitKey === 'string' && value.traitKey)
          ? value.traitKey : traitKey;
        var valueSource = (typeof value.sourcePath === 'string' && value.sourcePath)
          ? value.sourcePath : key;
        var valueInferred = value.inferred === true;
        var mapEv = buildTraitEvent(value, valueKey, valueSource, valueInferred, defaultProvenance, forceExactStructuremode);
        if (mapEv) events.push(mapEv); else skipped++;
      }
    }

    events.sort(function (a, b) { return a.timestampMs - b.timestampMs; });
    attachSkippedCount(events, skipped);
    return events;
  };

  // Attach the skipped count as a non-enumerable property so the array stays
  // JSON-serializable and free of cyclic references.
  function attachSkippedCount(events, skipped) {
    try {
      Object.defineProperty(events, 'skippedCount', {
        value: skipped,
        enumerable: false,
        writable: true,
        configurable: true
      });
    } catch (e) {
      // Environments without defineProperty support: silently ignore.
    }
  }

  // Companion helper: same extraction, but returns
  // { events, skipped } instead of relying on the array property.
  utils.extractTraitEventsWithSkipped = function (traitSnapshots, options) {
    var events = utils.extractTraitEvents(traitSnapshots, options);
    return { events: events, skipped: events.skippedCount || 0 };
  };

  // -----------------------------------------------------------------
  // summarizeDeviceHealth: device-health summary combining coverage of
  // normalized HVAC records, current per-trait snapshots, filter-runtime
  // maintenance state, message-center reminders, and deterministic
  // warnings.
  //
  // WARNING CODES (deterministic, documented here):
  //   - trait_missing            (warning)  a supplied trait snapshot is
  //                                         absent or unavailable
  //   - trait_stale              (warning)  a supplied trait snapshot is
  //                                         present but stale
  //   - sparse_range             (warning)  coverage below
  //                                         options.minCoveragePct (default
  //                                         80) or fewer than 2 intervals
  //   - data_gap                 (warning)  cadence gaps detected between
  //                                         consecutive HVAC records
  //   - filter_runtime_missing   (warning)  no filter runtime available
  //                                         from snapshots or records
  //   - filter_replacement_needed (warning) filter runtime has reached the
  //                                         configured threshold
  //
  // No hardcoded device IDs, paths, or dataset names. Pure ES5; never
  // throws on non-array/non-object/garbage input.
  // -----------------------------------------------------------------

  // Normalize the messageCenter input into an array of message objects.
  // Accepts an array, or an object wrapping one ({ messages: [...] } /
  // { items: [...] }). Returns [] for anything else. Never throws.
  function normalizeMessageList(messageCenter) {
    if (Array.isArray(messageCenter)) return messageCenter;
    if (messageCenter && typeof messageCenter === 'object') {
      var wrapped = firstNonNull(messageCenter, ['messages', 'items']);
      if (Array.isArray(wrapped)) return wrapped;
    }
    return [];
  }

  // Normalize one message-center entry into
  // { id, title, message, timestampMs, timestamp, read }. Tolerates
  // title/message/body/text, timestamp/time/createdAt, and
  // read/dismissed field spellings. Never throws.
  function normalizeMessageEntry(entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
    var id = firstNonNull(entry, ['id']);
    var title = firstNonNull(entry, ['title']);
    var message = firstNonNull(entry, ['message', 'body', 'text']);
    var rawTime = firstNonNull(entry, ['timestamp', 'time', 'createdAt']);
    var timestampMs = normalizeTimestampMs(rawTime);
    var read = firstNonNull(entry, ['read', 'dismissed']);
    return {
      id: (typeof id === 'string' || typeof id === 'number') ? id : null,
      title: (typeof title === 'string') ? title : null,
      message: (typeof message === 'string') ? message : null,
      timestampMs: timestampMs,
      timestamp: (timestampMs !== null) ? new Date(timestampMs).toISOString() : null,
      read: read === true || read === 'true' || read === 1 || read === '1'
    };
  }

  // True when the text contains 'filter' (case-insensitive). Never throws.
  function mentionsFilter(text) {
    return typeof text === 'string' && text.toLowerCase().indexOf('filter') !== -1;
  }

  // Build a current-snapshot summary object for one surfaced snapshot:
  // { available, logTime, source, stale, ...extra }. `extra` carries the
  // snapshot-specific value fields. Never throws.
  function buildSnapshotSummary(payload, logTime, source, stale, extra) {
    var summary = {
      available: !!(payload && typeof payload === 'object' && !payloadIsMeaningless(payload)),
      logTime: (logTime === undefined || logTime === null) ? null : logTime,
      source: (typeof source === 'string' && source) ? source : null,
      stale: stale === true
    };
    if (extra && typeof extra === 'object') {
      var keys = Object.keys(extra);
      for (var i = 0; i < keys.length; i++) {
        summary[keys[i]] = extra[keys[i]];
      }
    }
    return summary;
  }

  // Pick the first non-null numeric value among candidate keys (numeric
  // strings accepted), else null. Never throws.
  function firstNumericField(payload, names) {
    if (!payload || typeof payload !== 'object') return null;
    for (var i = 0; i < names.length; i++) {
      var n = toFiniteNumber(payload[names[i]]);
      if (n !== null) return n;
    }
    return null;
  }

  utils.summarizeDeviceHealth = function (records, traitSnapshots, messageCenter, options) {
    var opts = (options && typeof options === 'object' && !Array.isArray(options))
      ? options : {};

    var result = {
      coverage: {
        startMs: null,
        endMs: null,
        coveredMs: 0,
        expectedMs: 0,
        coveragePct: 0,
        intervalCount: 0,
        gapCount: 0,
        gaps: [],
        sparse: true
      },
      traits: {},
      device: null,
      software: null,
      liveness: null,
      wifi: null,
      firmware: null,
      battery: null,
      filter: {
        runtimeHours: null,
        runtimeSeconds: null,
        thresholdHours: null,
        thresholdSeconds: null,
        replacementNeeded: null,
        levelPct: null,
        lastChanged: null,
        reminders: []
      },
      messageCenter: {
        totalCount: 0,
        unreadCount: 0,
        reminders: []
      },
      warnings: []
    };

    function warn(code, severity, message, traitKey) {
      var w = { code: code, severity: severity, message: message };
      if (typeof traitKey === 'string' && traitKey) w.traitKey = traitKey;
      result.warnings.push(w);
    }

    // ---- 1. Coverage ------------------------------------------------
    // Reuse summarizeEquipmentState's coverage (same normalization
    // convention: record timestamp, falling back to interval_start; the
    // span runs to interval_end). Sparse when coveragePct is below
    // options.minCoveragePct (default 80) or fewer than 2 intervals.
    var equipment = utils.summarizeEquipmentState(records, opts);
    var equipmentCoverage = equipment.coverage;
    var minCoveragePct = toFiniteNumber(opts.minCoveragePct);
    if (minCoveragePct === null || minCoveragePct < 0 || minCoveragePct > 100) {
      minCoveragePct = 80;
    }
    var coverage = {
      startMs: equipmentCoverage.startMs,
      endMs: equipmentCoverage.endMs,
      coveredMs: equipmentCoverage.coveredMs,
      expectedMs: equipmentCoverage.expectedMs,
      coveragePct: equipmentCoverage.coveragePct,
      intervalCount: equipmentCoverage.intervalCount,
      gapCount: equipmentCoverage.gapCount,
      gaps: equipmentCoverage.gaps,
      sparse: equipmentCoverage.intervalCount < 2 ||
        equipmentCoverage.coveragePct < minCoveragePct
    };
    result.coverage = coverage;

    if (coverage.sparse) {
      warn('sparse_range', 'warning',
        'Data range is sparse: coverage ' + coverage.coveragePct.toFixed(1) +
        '% with ' + coverage.intervalCount + ' interval(s) (minimum '
        + minCoveragePct + '%, at least 2 intervals required).');
    }
    if (coverage.gapCount > 0) {
      warn('data_gap', 'warning',
        coverage.gapCount + ' cadence gap(s) detected in the record range.');
    }

    // ---- 2. Current trait snapshots -------------------------------
    // Normalize traitSnapshots (map keyed by traitKey/sourcePath, array of
    // entries, or entries carrying raw text) into parsed snapshot records
    // via parseTraitSnapshotWithMeta, then build per-trait summaries and
    // surface the recognized current snapshots.
    var snapshots = []; // { traitKey, label, available, stale, logTime, sourcePath, entityResourceId, payload }

    function pushSnapshot(parsed, fallbackTraitKey, fallbackSourcePath) {
      if (!parsed || typeof parsed !== 'object') return;
      var traitKey = parsed.traitKey || fallbackTraitKey || null;
      var sourcePath = parsed.sourcePath || fallbackSourcePath || '';
      var label = registryLabelForTraitKey(traitKey);
      snapshots.push({
        traitKey: traitKey,
        label: label,
        available: parsed.available === true,
        stale: parsed.stale === true,
        logTime: parsed.logTime || null,
        sourcePath: sourcePath,
        entityResourceId: parsed.entityResourceId || null,
        payload: (parsed.payload && typeof parsed.payload === 'object')
          ? parsed.payload : null
      });
    }

    if (traitSnapshots && typeof traitSnapshots === 'object') {
      var i;
      if (Array.isArray(traitSnapshots)) {
        for (i = 0; i < traitSnapshots.length; i++) {
          var entry = traitSnapshots[i];
          if (entry === null || entry === undefined) continue;
          if (typeof entry === 'string') {
            var entrySource = '';
            var parsedText = utils.parseTraitSnapshotWithMeta(entry, { sourcePath: entrySource });
            pushSnapshot(parsedText, null, entrySource);
            continue;
          }
          if (typeof entry !== 'object' || Array.isArray(entry)) continue;
          var entryTraitKey = (typeof entry.traitKey === 'string' && entry.traitKey)
            ? entry.traitKey : null;
          var entrySourcePath = (typeof entry.sourcePath === 'string') ? entry.sourcePath : '';
          if (!entryTraitKey && entrySourcePath) {
            entryTraitKey = utils.traitKeyFromFileName(entrySourcePath);
          }
          // Entries carrying raw text alongside metadata.
          var entryText = firstNonNull(entry, ['text', 'raw', 'content']);
          if (typeof entryText === 'string') {
            var parsedEntryText = utils.parseTraitSnapshotWithMeta(entryText, {
              traitKey: entryTraitKey,
              sourcePath: entrySourcePath,
              entityResourceId: entry.entityResourceId || entry.entity_resource_id || null
            });
            pushSnapshot(parsedEntryText, entryTraitKey, entrySourcePath);
            continue;
          }
          // parseTraitSnapshotWithMeta result or raw payload object.
          var hasEnvelope = Object.prototype.hasOwnProperty.call(entry, 'available') ||
            Object.prototype.hasOwnProperty.call(entry, 'stale') ||
            Object.prototype.hasOwnProperty.call(entry, 'payload');
          if (hasEnvelope) {
            // The entry already carries envelope fields; reuse it directly
            // as the parsed snapshot record.
            pushSnapshot({
              traitKey: entryTraitKey,
              sourcePath: entrySourcePath,
              available: entry.available === true,
              logTime: entry.logTime || null,
              entityResourceId: entry.entityResourceId || entry.entity_resource_id || null,
              payload: (entry.payload && typeof entry.payload === 'object') ? entry.payload : null,
              stale: entry.stale === true
            }, entryTraitKey, entrySourcePath);
            continue;
          }
          // Raw payload: treat as available unless meaningless.
          pushSnapshot({
            traitKey: entryTraitKey,
            sourcePath: entrySourcePath,
            available: !payloadIsMeaningless(entry),
            logTime: entry.logTime || entry.log_time || entry.timestamp || null,
            entityResourceId: entry.entityResourceId || entry.entity_resource_id || null,
            payload: entry,
            stale: false
          }, entryTraitKey, entrySourcePath);
        }
      } else {
        var keys = Object.keys(traitSnapshots);
        for (i = 0; i < keys.length; i++) {
          var mapKey = keys[i];
          var mapValue = traitSnapshots[mapKey];
          if (mapValue === null || mapValue === undefined) continue;
          var mapTraitKey = resolveTraitKeyForMapKey(mapKey);
          if (typeof mapValue === 'string') {
            var parsedMapText = utils.parseTraitSnapshotWithMeta(mapValue, {
              traitKey: mapTraitKey,
              sourcePath: mapKey
            });
            pushSnapshot(parsedMapText, mapTraitKey, mapKey);
            continue;
          }
          if (typeof mapValue !== 'object' || Array.isArray(mapValue)) continue;
          var mapHasEnvelope = Object.prototype.hasOwnProperty.call(mapValue, 'available') ||
            Object.prototype.hasOwnProperty.call(mapValue, 'stale') ||
            Object.prototype.hasOwnProperty.call(mapValue, 'payload');
          if (mapHasEnvelope) {
            pushSnapshot({
              traitKey: mapTraitKey,
              sourcePath: mapKey,
              available: mapValue.available === true,
              logTime: mapValue.logTime || null,
              entityResourceId: mapValue.entityResourceId || null,
              payload: (mapValue.payload && typeof mapValue.payload === 'object')
                ? mapValue.payload : null,
              stale: mapValue.stale === true
            }, mapTraitKey, mapKey);
            continue;
          }
          pushSnapshot({
            traitKey: mapTraitKey,
            sourcePath: mapKey,
            available: !payloadIsMeaningless(mapValue),
            logTime: mapValue.logTime || mapValue.log_time || mapValue.timestamp || null,
            entityResourceId: mapValue.entityResourceId || mapValue.entity_resource_id || null,
            payload: mapValue,
            stale: false
          }, mapTraitKey, mapKey);
        }
      }
    }

    // Per-trait summaries keyed by traitKey (or sourcePath when the key is
    // unknown), with absent/stale warnings for every supplied snapshot.
    for (var s = 0; s < snapshots.length; s++) {
      var snap = snapshots[s];
      var traitSummaryKey = snap.traitKey || snap.sourcePath;
      if (!traitSummaryKey) continue;
      result.traits[traitSummaryKey] = {
        traitKey: snap.traitKey,
        label: snap.label,
        available: snap.available,
        stale: snap.stale,
        logTime: snap.logTime,
        sourcePath: snap.sourcePath,
        entityResourceId: snap.entityResourceId
      };
      if (!snap.available) {
        warn('trait_missing', 'warning',
          'Trait snapshot is absent or unavailable' +
          (snap.label ? ' (' + snap.label + ')' : '') + '.',
          snap.traitKey || undefined);
      } else if (snap.stale) {
        warn('trait_stale', 'warning',
          'Trait snapshot is stale' +
          (snap.label ? ' (' + snap.label + ')' : '') + '.',
          snap.traitKey || undefined);
      }
    }

    // Find the newest available snapshot whose payload carries any of the
    // given field names (used to locate device-state / filter-runtime
    // payloads). Returns null when nothing matches.
    function findSnapshotWithFields(fieldNames) {
      var best = null;
      var bestMs = -1;
      for (var f = 0; f < snapshots.length; f++) {
        var cand = snapshots[f];
        if (!cand.available || !cand.payload) continue;
        var hasField = false;
        for (var n = 0; n < fieldNames.length; n++) {
          if (cand.payload[fieldNames[n]] !== undefined &&
              cand.payload[fieldNames[n]] !== null) {
            hasField = true;
            break;
          }
        }
        if (!hasField) continue;
        var candMs = normalizeTimestampMs(cand.logTime);
        if (candMs === null) candMs = 0;
        if (candMs >= bestMs) {
          bestMs = candMs;
          best = cand;
        }
      }
      return best;
    }

    // ---- Surfaced current snapshots -------------------------------
    // Each surfaced snapshot is { available, value(s)..., logTime, source,
    // stale } or null when the corresponding trait/payload is absent.

    // device: device-state fields from any snapshot carrying them.
    var deviceSnap = findSnapshotWithFields([
      'hvacMode', 'hvac_mode', 'mode', 'fanMode', 'fan_mode',
      'ecoMode', 'eco_mode', 'structureMode', 'structure_mode',
      'temperature', 'humidity', 'ambientTemperature', 'ambient_temperature'
    ]);
    if (deviceSnap) {
      var deviceExtra = {};
      var deviceFields = [
        ['hvacMode', ['hvacMode', 'hvac_mode', 'mode']],
        ['fanMode', ['fanMode', 'fan_mode']],
        ['ecoMode', ['ecoMode', 'eco_mode']],
        ['structureMode', ['structureMode', 'structure_mode']],
        ['temperature', ['temperature']],
        ['humidity', ['humidity']],
        ['ambientTemperature', ['ambientTemperature', 'ambient_temperature']]
      ];
      for (var d = 0; d < deviceFields.length; d++) {
        var dv = firstNonNull(deviceSnap.payload, deviceFields[d][1]);
        if (dv !== null) deviceExtra[deviceFields[d][0]] = dv;
      }
      result.device = buildSnapshotSummary(
        deviceSnap.payload, deviceSnap.logTime, deviceSnap.sourcePath,
        deviceSnap.stale, deviceExtra);
    }

    // software: softwareVersion + softwareUpdateTime.
    var softwareSnap = findSnapshotWithFields([
      'softwareVersion', 'software_version',
      'softwareUpdateTime', 'software_update_time', 'updateTime'
    ]);
    if (softwareSnap) {
      var swVersion = firstNonNull(softwareSnap.payload, [
        'softwareVersion', 'software_version'
      ]);
      var swUpdateTime = firstNonNull(softwareSnap.payload, [
        'softwareUpdateTime', 'software_update_time', 'updateTime'
      ]);
      if (swVersion !== null || swUpdateTime !== null) {
        result.software = buildSnapshotSummary(
          softwareSnap.payload, softwareSnap.logTime, softwareSnap.sourcePath,
          softwareSnap.stale, {
            softwareVersion: (swVersion === undefined) ? null : swVersion,
            softwareUpdateTime: (swUpdateTime === undefined) ? null : swUpdateTime
          });
      }
    }

    // liveness: online/isOnline/liveness/status/lastOnline.
    var livenessSnap = findSnapshotWithFields([
      'online', 'isOnline', 'is_online', 'liveness', 'status', 'lastOnline', 'last_online'
    ]);
    if (livenessSnap) {
      var livenessValue = firstNonNull(livenessSnap.payload, [
        'online', 'isOnline', 'is_online', 'liveness', 'status', 'lastOnline', 'last_online'
      ]);
      if (livenessValue !== null) {
        result.liveness = buildSnapshotSummary(
          livenessSnap.payload, livenessSnap.logTime, livenessSnap.sourcePath,
          livenessSnap.stale, { online: livenessValue });
      }
    }

    // wifi: wifiRssi/wifi_rssi/rssi/signalStrength (+ optional wifiSsid).
    var wifiSnap = findSnapshotWithFields([
      'wifiRssi', 'wifi_rssi', 'rssi', 'signalStrength', 'signal_strength', 'wifiSsid', 'wifi_ssid'
    ]);
    if (wifiSnap) {
      var rssi = firstNumericField(wifiSnap.payload, [
        'wifiRssi', 'wifi_rssi', 'rssi', 'signalStrength', 'signal_strength'
      ]);
      var ssid = firstNonNull(wifiSnap.payload, ['wifiSsid', 'wifi_ssid']);
      if (rssi !== null || ssid !== null) {
        result.wifi = buildSnapshotSummary(
          wifiSnap.payload, wifiSnap.logTime, wifiSnap.sourcePath,
          wifiSnap.stale, {
            rssi: rssi,
            ssid: (ssid === undefined) ? null : ssid
          });
      }
    }

    // firmware: firmwareVersion/firmware_version, falling back to the
    // newest HVAC record's firmware_version field.
    var firmwareSnap = findSnapshotWithFields(['firmwareVersion', 'firmware_version']);
    var firmwareValue = null;
    var firmwareLogTime = null;
    var firmwareSource = null;
    var firmwareStale = false;
    if (firmwareSnap) {
      firmwareValue = firstNonNull(firmwareSnap.payload, ['firmwareVersion', 'firmware_version']);
      firmwareLogTime = firmwareSnap.logTime;
      firmwareSource = firmwareSnap.sourcePath;
      firmwareStale = firmwareSnap.stale;
    }
    if (firmwareValue === null && Array.isArray(records)) {
      var newestRec = null;
      var newestRecMs = -1;
      for (var fr = 0; fr < records.length; fr++) {
        var rec = records[fr];
        if (!rec || typeof rec !== 'object' || Array.isArray(rec)) continue;
        if (rec.firmware_version === undefined || rec.firmware_version === null) continue;
        var recMs = normalizeTimestampMs(rec.timestamp);
        if (recMs === null) recMs = normalizeTimestampMs(rec.interval_start);
        if (recMs === null) recMs = 0;
        if (recMs >= newestRecMs) {
          newestRecMs = recMs;
          newestRec = rec;
        }
      }
      if (newestRec) {
        firmwareValue = newestRec.firmware_version;
        firmwareLogTime = newestRec.timestamp || newestRec.interval_start || null;
        firmwareSource = null;
      }
    }
    if (firmwareValue !== null && firmwareValue !== undefined) {
      result.firmware = {
        available: true,
        firmwareVersion: firmwareValue,
        logTime: firmwareLogTime,
        source: firmwareSource,
        stale: firmwareStale
      };
    }

    // battery: batteryLevel/battery_level/batteryVoltage/battery_status.
    var batterySnap = findSnapshotWithFields([
      'batteryLevel', 'battery_level', 'batteryVoltage', 'battery_voltage', 'batteryStatus', 'battery_status'
    ]);
    if (batterySnap) {
      var batteryLevel = firstNumericField(batterySnap.payload, [
        'batteryLevel', 'battery_level'
      ]);
      var batteryVoltage = firstNumericField(batterySnap.payload, [
        'batteryVoltage', 'battery_voltage'
      ]);
      var batteryStatus = firstNonNull(batterySnap.payload, [
        'batteryStatus', 'battery_status'
      ]);
      if (batteryLevel !== null || batteryVoltage !== null || batteryStatus !== null) {
        result.battery = buildSnapshotSummary(
          batterySnap.payload, batterySnap.logTime, batterySnap.sourcePath,
          batterySnap.stale, {
            batteryLevel: batteryLevel,
            batteryVoltage: batteryVoltage,
            batteryStatus: (batteryStatus === undefined) ? null : batteryStatus
          });
      }
    }

    // ---- 3. Filter maintenance ------------------------------------
    // Runtime from a filter-runtime trait snapshot (seconds or hours,
    // tolerant of snake_case/camelCase and numeric strings) plus an optional
    // HVAC-record filter_runtime fallback. Compared against
    // options.filterRuntimeThresholdHours / options.filterThreshold.
    var filterSnap = findSnapshotWithFields([
      'filterRuntime', 'filter_runtime', 'filterRuntimeSeconds',
      'filter_runtime_seconds', 'filterRuntimeHours', 'filter_runtime_hours',
      'filterRuntimeUpdatedAt', 'filter_runtime_updated_at'
    ]);
    var runtimeSeconds = null;
    var filterLogTime = null;
    var filterSource = null;
    var filterStale = false;
    if (filterSnap) {
      var seconds = firstNumericField(filterSnap.payload, [
        'filterRuntimeSeconds', 'filter_runtime_seconds'
      ]);
      var hours = firstNumericField(filterSnap.payload, [
        'filterRuntimeHours', 'filter_runtime_hours'
      ]);
      var plain = firstNumericField(filterSnap.payload, [
        'filterRuntime', 'filter_runtime'
      ]);
      if (seconds !== null) {
        runtimeSeconds = seconds;
      } else if (hours !== null) {
        runtimeSeconds = hours * 3600;
      } else if (plain !== null) {
        // Ambiguous plain value: treat values >= 1000 as seconds, else hours.
        runtimeSeconds = (plain >= 1000) ? plain : plain * 3600;
      }
      filterLogTime = filterSnap.logTime;
      filterSource = filterSnap.sourcePath;
      filterStale = filterSnap.stale;
    }
    if (runtimeSeconds === null && Array.isArray(records)) {
      // HVAC-record fallback: filter_runtime in the newest record (seconds).
      var filterRec = null;
      var filterRecMs = -1;
      for (var fk = 0; fk < records.length; fk++) {
        var frec = records[fk];
        if (!frec || typeof frec !== 'object' || Array.isArray(frec)) continue;
        var frt = toFiniteNumber(frec.filter_runtime);
        if (frt === null) frt = toFiniteNumber(frec.filterRuntime);
        if (frt === null) continue;
        var frtMs = normalizeTimestampMs(frec.timestamp);
        if (frtMs === null) frtMs = normalizeTimestampMs(frec.interval_start);
        if (frtMs === null) frtMs = 0;
        if (frtMs >= filterRecMs) {
          filterRecMs = frtMs;
          filterRec = { seconds: frt, time: frec.timestamp || frec.interval_start || null };
        }
      }
      if (filterRec) {
        runtimeSeconds = filterRec.seconds;
        filterLogTime = filterRec.time;
        filterSource = null;
      }
    }

    var thresholdHours = toFiniteNumber(opts.filterRuntimeThresholdHours);
    if (thresholdHours === null) {
      thresholdHours = toFiniteNumber(opts.filterThreshold);
    }
    var thresholdSeconds = (thresholdHours !== null && thresholdHours >= 0)
      ? thresholdHours * 3600 : null;

    var runtimeHours = (runtimeSeconds !== null) ? runtimeSeconds / 3600 : null;
    var replacementNeeded = null;
    var levelPct = null;
    if (runtimeSeconds !== null && thresholdSeconds !== null && thresholdSeconds > 0) {
      replacementNeeded = runtimeSeconds >= thresholdSeconds;
      levelPct = Math.max(0, Math.min(100, (1 - runtimeSeconds / thresholdSeconds) * 100));
    }

    // lastChanged: filter-runtime snapshot timestamp when available.
    var lastChangedMs = normalizeTimestampMs(filterLogTime);
    var lastChanged = (lastChangedMs !== null) ? new Date(lastChangedMs).toISOString() : null;

    // ---- 4. Message center ----------------------------------------
    var messages = normalizeMessageList(messageCenter);
    var normalizedMessages = [];
    for (var m = 0; m < messages.length; m++) {
      var normMsg = normalizeMessageEntry(messages[m]);
      if (normMsg) normalizedMessages.push(normMsg);
    }
    var unreadCount = 0;
    var filterMessages = [];
    for (var mm = 0; mm < normalizedMessages.length; mm++) {
      var msg = normalizedMessages[mm];
      if (!msg.read) unreadCount++;
      var rawType = messages[mm] && typeof messages[mm] === 'object'
        ? firstNonNull(messages[mm], ['type', 'category']) : null;
      if (mentionsFilter(msg.title) || mentionsFilter(msg.message) || mentionsFilter(rawType)) {
        filterMessages.push(msg);
      }
    }
    filterMessages.sort(function (a, b) {
      var at = (a.timestampMs === null) ? -Infinity : a.timestampMs;
      var bt = (b.timestampMs === null) ? -Infinity : b.timestampMs;
      return bt - at; // descending by timestamp
    });

    result.messageCenter = {
      totalCount: normalizedMessages.length,
      unreadCount: unreadCount,
      reminders: filterMessages
    };
    result.filter = {
      runtimeHours: runtimeHours,
      runtimeSeconds: runtimeSeconds,
      thresholdHours: (thresholdHours !== null) ? thresholdHours : null,
      thresholdSeconds: thresholdSeconds,
      replacementNeeded: replacementNeeded,
      levelPct: levelPct,
      lastChanged: lastChanged,
      reminders: filterMessages
    };

    // ---- 5. Filter warnings ---------------------------------------
    if (runtimeSeconds === null) {
      warn('filter_runtime_missing', 'warning',
        'Filter runtime is missing or unavailable from trait snapshots and records.');
    } else if (replacementNeeded === true) {
      warn('filter_replacement_needed', 'warning',
        'Filter runtime (' + runtimeHours.toFixed(1) + 'h) has reached the '
        + 'configured threshold (' + thresholdHours + 'h); replacement is needed.');
    }

    return result;
  };

  // Parse a user_message_center JSONL file into normalized entries.
  // Each line is decoded with decodeJsonLine (never throws) and may be a
  // plain record or wrapped in payload/value wrappers (unwrapped here).
  // Returns an array of { sourcePath, timestamp, timestampMs, key,
  // priority, read, dismissed, params } sorted by timestamp ascending
  // (untimestamped entries last, stable). Unparseable/empty lines and
  // non-object records are skipped. `meta` is optional
  // { sourcePath }. Never throws.
  utils.parseUserMessageCenter = function (text, meta) {
    meta = (meta && typeof meta === 'object') ? meta : {};
    var sourcePath = (typeof meta.sourcePath === 'string') ? meta.sourcePath : '';
    var entries = [];
    if (typeof text !== 'string') return entries;

    var lines = text.split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line || !line.trim()) continue;

      var parsed = utils.decodeJsonLine(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;

      // Accept real Takeout shapes: fields at top level or nested under a
      // payload/value wrapper.
      var record = unwrapSnapshotNode(parsed);
      if (!record || typeof record !== 'object' || Array.isArray(record)) continue;

      var rawKey = firstNonNull(record, ['key']);
      var key = (typeof rawKey === 'string') ? rawKey : '';

      var rawPriority = firstNonNull(record, ['priority']);
      var priority = (typeof rawPriority === 'number' && isFinite(rawPriority))
        ? rawPriority
        : ((typeof rawPriority === 'string' && /^-?\d+(\.\d+)?$/.test(rawPriority.trim()))
          ? Number(rawPriority)
          : null);

      var rawRead = firstNonNull(record, ['read']);
      var read = rawRead === true || rawRead === 'true' || rawRead === 1 || rawRead === '1';
      var rawDismissed = firstNonNull(record, ['dismissed']);
      var dismissed = rawDismissed === true || rawDismissed === 'true'
        || rawDismissed === 1 || rawDismissed === '1';

      var rawTime = firstNonNull(record, ['timestamp', 'time', 'timeOfAction',
        'time_of_action', 'createdAt', 'created_at']);
      var timestampMs = normalizeTimestampMs(rawTime);

      var params = record.params;
      if (params === undefined || params === null) params = record.parameters;
      if (params === undefined || params === null) params = null;

      entries.push({
        sourcePath: sourcePath,
        timestamp: (timestampMs !== null) ? new Date(timestampMs).toISOString() : null,
        timestampMs: timestampMs,
        key: key,
        priority: priority,
        read: read,
        dismissed: dismissed,
        params: params
      });
    }

    entries.sort(function (a, b) {
      var at = (a.timestampMs === null) ? Infinity : a.timestampMs;
      var bt = (b.timestampMs === null) ? Infinity : b.timestampMs;
      return at - bt;
    });
    return entries;
  };

  // -----------------------------------------------------------------
  // Latest-trait-snapshot layer (trait-driven UI context).
  //
  // Pure helpers that select the latest snapshot descriptor per relevant
  // trait group from a traitSnapshots map/array, reusing the committed
  // registry (utils.classifyTraitFileName / utils.traitKeyFromFileName),
  // the normalizers (utils.normalizeEcoSnapshot / utils.normalizeEcoSettings)
  // and the actor extraction (utils.extractTraitActors) instead of new
  // guessing. Envelope availability/staleness (available === false /
  // stale === true) is surfaced on the descriptor rather than discarded,
  // and entity information (entityResourceId) is never dropped.
  // -----------------------------------------------------------------

  // Provenance label constants. Exactly the five required strings; the
  // descriptor provenance field uses the 'trait snapshot (latest)' value.
  utils.PROVENANCE_LABELS = Object.freeze({
    exact_structuremode: 'exact structuremode',
    runtime_inferred: 'runtime inferred',
    trait_snapshot_latest: 'trait snapshot (latest)',
    utility_seasonal_savings: 'utility/seasonal savings',
    app_notification: 'app notification'
  });

  // Default timestamp-match tolerance (ms) for
  // utils.matchTraitEventAtTimestamp; callers may override per call.
  utils.TRAIT_SNAPSHOT_MATCH_TOLERANCE_MS = 60000;

  // Trait keys relevant to the trait-driven UI context. The remote/RCS
  // sensor traits are included when present. Order is deterministic and is
  // the output order of utils.collectTraitEventSnapshots.
  var TRAIT_SNAPSHOT_RELEVANT_KEYS = [
    'ecoModeState',
    'ecoModeSettings',
    'targetTemperatureSettings',
    'setPointScheduleSettings',
    'scheduleHoldSettings',
    'scheduleHold',
    'preconditioning',
    'leaf',
    'remoteComfortSensingState',
    'remoteComfortSensingSettings'
  ];

  // Resolve a map key to its registry traitKey using the same pattern as
  // summarizeEcoMode: registry filename classification first, then bare
  // (non-filename) keys matched case-insensitively (with _/- separators
  // removed) against the committed registry's own suffixes, then the
  // lowercased key as a deterministic fallback. Never throws.
  function snapshotRegistryTraitKeyForKey(key) {
    if (typeof key !== 'string' || !key) return '';
    var derived = utils.traitKeyFromFileName(key);
    if (derived) return derived;
    var lower = key.toLowerCase();
    var norm = lower.replace(/[_-]/g, '');
    var registry = utils.TRAIT_REGISTRY || [];
    for (var i = 0; i < registry.length; i++) {
      var entry = registry[i];
      if (!entry || !entry.suffixes || !entry.traitKey) continue;
      for (var j = 0; j < entry.suffixes.length; j++) {
        var suffix = entry.suffixes[j];
        if (typeof suffix !== 'string' || !suffix) continue;
        var bare = suffix.replace(/\.jsonl$/, '').toLowerCase();
        if (lower === bare || norm === bare) return entry.traitKey;
      }
    }
    return lower;
  }

  // True when the entry is a plain object (not an array) that is a valid
  // snapshot candidate: an object with a payload/value/data wrapper, or a
  // raw payload object. Strings (raw snapshot text) are handled separately.
  function isSnapshotObjectEntry(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  // Payload of an entry: unwrap a payload/value/data wrapper when present,
  // otherwise the entry itself. Returns null for non-object input.
  function snapshotEntryPayload(value) {
    if (!isSnapshotObjectEntry(value)) return null;
    var nested = value.payload || value.value || value.data;
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      return nested;
    }
    return value;
  }

  // Envelope availability/staleness of an entry. Explicit available/stale
  // flags win; otherwise an entry without flags is available when its
  // payload is meaningful. Returns { available, stale }.
  function snapshotEntryAvailability(value) {
    var stale = (value && value.stale === true);
    if (value && value.available !== undefined) {
      return { available: value.available === true && !stale, stale: stale };
    }
    var payload = snapshotEntryPayload(value);
    return { available: !payloadIsMeaningless(payload), stale: stale };
  }

  // Latest timestamp (epoch ms) for an entry: envelope log_time/logTime
  // first, then the trait-specific timestamp (timeOfAction,
  // structureModeEffectiveTime, lastUpdateTime families) on the payload or
  // the entry itself. Returns null when nothing parseable is found.
  function snapshotEntryTimestampMs(value) {
    if (!isSnapshotObjectEntry(value)) return null;
    var ms = normalizeTimestampMs(value.log_time);
    if (ms === null) ms = normalizeTimestampMs(value.logTime);
    if (ms === null) ms = normalizeTimestampMs(value.timestamp);
    if (ms !== null) return ms;
    var payload = snapshotEntryPayload(value);
    ms = payloadTimestampMs(payload);
    if (ms !== null) return ms;
    ms = payloadTimestampMs(value);
    return ms;
  }

  // Build one latest-snapshot descriptor for a trait key. Reuses
  // normalizeEcoSnapshot / normalizeEcoSettings / extractTraitActors for
  // the payload-derived fields. Never throws.
  function buildTraitSnapshotDescriptor(traitKey, entry, sourcePath) {
    var payload = snapshotEntryPayload(entry);
    var availability = snapshotEntryAvailability(entry);
    var timestampMs = snapshotEntryTimestampMs(entry);

    // Entity information is never discarded: envelope entityResourceId /
    // entity_resource_id / device_id first, then the payload's own field.
    var entityResourceId = null;
    if (isSnapshotObjectEntry(entry)) {
      entityResourceId = firstNonNull(entry, [
        'entityResourceId', 'entity_resource_id', 'device_id'
      ]);
    }
    if (entityResourceId === null && payload) {
      entityResourceId = firstNonNull(payload, [
        'entityResourceId', 'entity_resource_id', 'device_id'
      ]);
    }

    // Actor resolution via the documented provenance fields of the payload
    // (extractTraitActors), falling back to the actor fields normalizeEco
    // Snapshot reads. The first actor candidate wins; its method label comes
    // from normalizeActorMethodLabel.
    var actor = null;
    var actorLabel = 'Unknown';
    if (payload) {
      var actors = utils.extractTraitActors(payload);
      if (actors.length > 0) {
        actor = actors[0].method;
        actorLabel = actors[0].methodLabel;
      }
    }
    if (actor === null && payload) {
      var actorField = firstNonNull(payload, ['actorMethod', 'actor_method']);
      if (actorField === null) {
        var actorObj = payload.actor;
        if (actorObj && typeof actorObj === 'object') {
          actorField = firstNonNull(actorObj, ['method']);
        }
      }
      if (actorField !== null) {
        actor = actorField;
        actorLabel = utils.normalizeActorMethodLabel(actor);
      }
    }

    // Method: the resolved actor method (raw enum string or null).
    var method = (typeof actor === 'string' && actor) ? actor : null;

    // Payload-derived display fields via the committed normalizers.
    var ecoNormalized = utils.normalizeEcoSnapshot(entry);
    var settingsNormalized = utils.normalizeEcoSettings(entry);

    var label = registryLabelForTraitKey(traitKey) || traitKey;

    return {
      traitKey: traitKey,
      label: label,
      timestampMs: timestampMs,
      timestampIso: (timestampMs === null) ? null : new Date(timestampMs).toISOString(),
      actor: actor,
      actorLabel: actorLabel,
      method: method,
      payload: payload,
      available: availability.available,
      stale: availability.stale,
      sourcePath: (typeof sourcePath === 'string') ? sourcePath : '',
      provenance: utils.PROVENANCE_LABELS.trait_snapshot_latest,
      entityResourceId: entityResourceId,
      displayState: ecoNormalized.displayState,
      ecoActive: ecoNormalized.active,
      ecoSettings: settingsNormalized
    };
  }

  // Collect the latest snapshot descriptor per relevant trait group.
  //
  // traitSnapshots: either an object map keyed by traitKey/sourcePath (or
  // raw snapshot text / parseTraitSnapshotWithMeta results / raw payloads),
  // or an array of snapshot entries/strings. Entries whose resolved trait
  // key is not in the relevant set are ignored. For each relevant trait key
  // the entry with the latest timestamp wins (envelope log_time first, then
  // trait-specific timestamps); ties keep the first-seen entry in input
  // order. available === false / stale === true envelope entries are
  // surfaced as such (available/stale flags on the descriptor) rather than
  // treated as usable values.
  //
  // Returns an ordered list (TRAIT_SNAPSHOT_RELEVANT_KEYS order) of
  // descriptors, each carrying { traitKey, label, timestampMs, timestampIso,
  // actor, actorLabel, method, payload, available, stale, sourcePath,
  // provenance: 'trait snapshot (latest)' } plus entityResourceId and
  // normalizer-derived display fields. Never throws on null/undefined/
  // non-array input.
  utils.collectTraitEventSnapshots = function (traitSnapshots, options) {
    var opts = (options && typeof options === 'object') ? options : {};
    var descriptors = [];
    if (!traitSnapshots || typeof traitSnapshots !== 'object') {
      return descriptors;
    }

    // Pass 1: group entries by resolved registry traitKey (lowercase bucket,
    // registry traitKeys are camelCase). Multiple entries per key are kept
    // so the latest can be selected; entity information is preserved per
    // entry.
    var buckets = {};
    var i;
    var keys;

    function addCandidate(traitKey, entry, sourcePath) {
      if (!traitKey) return;
      var bucket = traitKey.toLowerCase();
      if (!buckets[bucket]) buckets[bucket] = [];
      buckets[bucket].push({ entry: entry, sourcePath: sourcePath });
    }

    if (Array.isArray(traitSnapshots)) {
      for (i = 0; i < traitSnapshots.length; i++) {
        var entry = traitSnapshots[i];
        if (entry === null || entry === undefined) continue;
        if (typeof entry === 'string') {
          // Raw snapshot text: parse lines into candidates. Each line's own
          // traitKey/sourcePath field (when present) is used so entity
          // information is not lost; lines without any trait attribution
          // are skipped (only relevant trait groups are collected).
          var lines = entry.split(/\r?\n/);
          for (var li = 0; li < lines.length; li++) {
            var parsed = utils.decodeJsonLine(lines[li]);
            if (!parsed || typeof parsed !== 'object') continue;
            var lineKey = (typeof parsed.traitKey === 'string' && parsed.traitKey)
              ? parsed.traitKey
              : ((typeof parsed.sourcePath === 'string' && parsed.sourcePath)
                ? utils.traitKeyFromFileName(parsed.sourcePath)
                : ((typeof parsed.source_path === 'string' && parsed.source_path)
                  ? utils.traitKeyFromFileName(parsed.source_path) : null));
            if (!lineKey) continue;
            var linePayload = unwrapSnapshotNode(parsed);
            if (!linePayload || typeof linePayload !== 'object') continue;
            var lineEnv = envelopeMeta(parsed);
            addCandidate(snapshotRegistryTraitKeyForKey(lineKey), {
              payload: linePayload,
              logTime: lineEnv.logTime,
              entityResourceId: lineEnv.entityResourceId,
              available: parsed.available,
              stale: parsed.stale
            }, (typeof parsed.sourcePath === 'string') ? parsed.sourcePath : '');
          }
          continue;
        }
        if (!isSnapshotObjectEntry(entry)) continue;
        var entryKey = (typeof entry.traitKey === 'string' && entry.traitKey)
          ? entry.traitKey
          : ((typeof entry.sourcePath === 'string' && entry.sourcePath)
            ? utils.traitKeyFromFileName(entry.sourcePath) : null);
        if (!entryKey) continue;
        var entrySource = (typeof entry.sourcePath === 'string') ? entry.sourcePath : '';
        addCandidate(snapshotRegistryTraitKeyForKey(entryKey), entry, entrySource);
      }
    } else {
      keys = Object.keys(traitSnapshots);
      for (i = 0; i < keys.length; i++) {
        var key = keys[i];
        var value = traitSnapshots[key];
        if (value === null || value === undefined) continue;
        var mapKey = snapshotRegistryTraitKeyForKey(key);
        if (typeof value === 'string') {
          var textCandidates = parseSnapshotTextCandidates(value, mapKey || null, key);
          for (var tc2 = 0; tc2 < textCandidates.length; tc2++) {
            var cand2 = textCandidates[tc2];
            var candKey2 = cand2.traitKey || mapKey;
            if (!candKey2) continue;
            addCandidate(snapshotRegistryTraitKeyForKey(candKey2), cand2, key);
          }
          continue;
        }
        if (!isSnapshotObjectEntry(value)) continue;
        var valueKey = (typeof value.traitKey === 'string' && value.traitKey)
          ? value.traitKey : mapKey;
        if (!valueKey) continue;
        var valueSource = (typeof value.sourcePath === 'string' && value.sourcePath)
          ? value.sourcePath : key;
        addCandidate(snapshotRegistryTraitKeyForKey(valueKey), value, valueSource);
      }
    }

    // Pass 2: for each relevant trait key (deterministic order), select the
    // entry with the latest timestamp (ties: first-seen) and build one
    // descriptor. Unparseable-timestamp entries still produce a descriptor
    // (timestampMs null) so availability/staleness is surfaced.
    for (i = 0; i < TRAIT_SNAPSHOT_RELEVANT_KEYS.length; i++) {
      var traitKey = TRAIT_SNAPSHOT_RELEVANT_KEYS[i];
      var bucket = buckets[traitKey.toLowerCase()];
      if (!bucket || bucket.length === 0) continue;
      var best = bucket[0];
      var bestMs = snapshotEntryTimestampMs(best.entry);
      for (var b = 1; b < bucket.length; b++) {
        var ms = snapshotEntryTimestampMs(bucket[b].entry);
        if (ms === null) continue;
        if (bestMs === null || ms > bestMs) {
          best = bucket[b];
          bestMs = ms;
        }
      }
      descriptors.push(buildTraitSnapshotDescriptor(traitKey, best.entry, best.sourcePath));
    }

    return descriptors;
  };

  // Find the single descriptor whose timestampMs is within toleranceMs of
  // the supplied timestamp (tightest match first), else null. The default
  // tolerance is utils.TRAIT_SNAPSHOT_MATCH_TOLERANCE_MS (60000 ms); the
  // third argument may be a number (toleranceMs) or an options object with
  // a toleranceMs field. Non-finite or out-of-range timestamps return null.
  // Never throws.
  utils.matchTraitEventAtTimestamp = function (descriptors, timestampMs, toleranceMs) {
    var tolerance;
    if (toleranceMs && typeof toleranceMs === 'object') {
      tolerance = toleranceMs.toleranceMs;
    } else {
      tolerance = toleranceMs;
    }
    if (tolerance === undefined || tolerance === null) {
      tolerance = utils.TRAIT_SNAPSHOT_MATCH_TOLERANCE_MS;
    }
    if (typeof tolerance !== 'number' || !isFinite(tolerance) || tolerance < 0) {
      tolerance = utils.TRAIT_SNAPSHOT_MATCH_TOLERANCE_MS;
    }

    var targetMs = (typeof timestampMs === 'number' && isFinite(timestampMs))
      ? timestampMs : normalizeTimestampMs(timestampMs);
    if (targetMs === null) return null;

    if (!Array.isArray(descriptors) || descriptors.length === 0) return null;

    var best = null;
    var bestDelta = Infinity;
    for (var i = 0; i < descriptors.length; i++) {
      var d = descriptors[i];
      if (!d || typeof d !== 'object') continue;
      var dMs = (typeof d.timestampMs === 'number' && isFinite(d.timestampMs))
        ? d.timestampMs : null;
      if (dMs === null) continue;
      var delta = Math.abs(dMs - targetMs);
      if (delta > tolerance) continue;
      if (delta < bestDelta) {
        best = d;
        bestDelta = delta;
      }
    }
    return best;
  };

  // -----------------------------------------------------------------
  // Prefix-aware explicit Eco-reason classification, mirroring the app's
  // isExplicitEcoReason predicate. Raw enum values carry a leading
  // 'ECO_MODE_CHANGE_REASON_' prefix whose bare 'ECO' substring must not be
  // mistaken for an Eco trigger. Never throws.
  // -----------------------------------------------------------------
  function normalizeEcoReasonValue(value) {
    if (typeof value !== 'string') return '';
    var key = value.trim().toUpperCase();
    var prefix = 'ECO_MODE_CHANGE_REASON_';
    if (key.indexOf(prefix) === 0) key = key.slice(prefix.length);
    return key;
  }

  function isExplicitEcoReason(value) {
    var key = normalizeEcoReasonValue(value);
    if (!key) return false;
    var compact = key.replace(/[^A-Z0-9]+/g, '');
    if (!compact) return false;
    if (compact === 'MANUAL' || compact === 'AUTO' ||
        compact === 'MANUALAWAY' || compact === 'AUTOAWAY') {
      return false;
    }
    return compact.indexOf('ECO') !== -1 || compact.indexOf('ECONOMY') !== -1;
  }

  // Classify an explicit Eco state/mode value as 'active', 'off' or
  // 'unknown'. Unlike isExplicitEcoReason (which only detects the presence of
  // an Eco token), this separates explicit off states (ECO_MODE_OFF,
  // ECOS_MODE_STATE_OFF, ECO_MODE_DISABLED, ECO_MODE_INACTIVE, ECO_OFF, ...)
  // from active ones so an off record never starts an Eco band. Reuses the
  // same normalization as normalizeEcoReasonValue. Never throws.
  function classifyExplicitEcoState(value) {
    if (typeof value === 'boolean') return value ? 'active' : 'off';
    if (typeof value !== 'string') return 'unknown';
    var key = normalizeEcoReasonValue(value);
    if (!key) return 'unknown';
    var compact = key.replace(/[^A-Z0-9]+/g, '');
    if (!compact) return 'unknown';
    var offTokens = ['OFF', 'DISABLED', 'INACTIVE', 'NOTACTIVE', 'NONE'];
    for (var i = 0; i < offTokens.length; i++) {
      var token = offTokens[i];
      if (compact === token) return 'off';
      if (compact.length > token.length) {
        if (compact.slice(compact.length - token.length) === token) return 'off';
        if (compact.slice(0, token.length) === token) return 'off';
      }
    }
    if (compact === 'MANUAL' || compact === 'AUTO' ||
        compact === 'MANUALAWAY' || compact === 'AUTOAWAY') {
      return 'unknown';
    }
    if (compact.indexOf('ECO') !== -1 || compact.indexOf('ECONOMY') !== -1) {
      return 'active';
    }
    return 'unknown';
  }
  // -----------------------------------------------------------------
  // buildEcoBands: pure, deterministic, null-safe derivation of explicit
  // Eco time bands from recorded event boundaries. Accepts a sources bag
  // shaped { presenceEvents, structureEvents, records, extras, traitContext }
  // (or null/non-object) and options { rangeStart, rangeEnd }. Only recorded
  // explicit Eco evidence is used; no inference authority exists for Eco
  // intervals in this repository, and away/presence spans and away counters
  // are never consulted. A lone latest Eco trait snapshot yields bands: []
  // and snapshotOnly: true. Never mutates inputs and never throws.
  // -----------------------------------------------------------------
  utils.buildEcoBands = function (sources, options) {
    var labels = utils.PROVENANCE_LABELS || {};
    var provenanceLabels = {
      exact_structuremode: (typeof labels.exact_structuremode === 'string' && labels.exact_structuremode)
        ? labels.exact_structuremode : 'exact structuremode',
      runtime_inferred: (typeof labels.runtime_inferred === 'string' && labels.runtime_inferred)
        ? labels.runtime_inferred : 'runtime inferred',
      trait_snapshot_latest: (typeof labels.trait_snapshot_latest === 'string' && labels.trait_snapshot_latest)
        ? labels.trait_snapshot_latest : 'trait snapshot (latest)'
    };
    var opts = (options && typeof options === 'object' && !Array.isArray(options)) ? options : {};
    var src = (sources && typeof sources === 'object' && !Array.isArray(sources)) ? sources : {};
    var rangeStartMs = normalizeTimestampMs(opts.rangeStart);
    var rangeEndMs = normalizeTimestampMs(opts.rangeEnd);

    function isPlainObject(value) {
      return !!value && typeof value === 'object' && !Array.isArray(value);
    }

    function hasEcoSnapshot(ctx) {
      if (!isPlainObject(ctx)) return false;
      var keys = ['eco', 'ecoState', 'ecoModeState', 'ecoMode'];
      for (var i = 0; i < keys.length; i++) {
        var v = ctx[keys[i]];
        if (typeof v === 'string' && v) return true;
        if (isPlainObject(v)) return true;
      }
      return false;
    }

    var extras = isPlainObject(src.extras) ? src.extras : null;
    var optExtras = isPlainObject(opts.extras) ? opts.extras : null;

    // Collect the event lists without mutating any input. Duplicate array
    // references (e.g. extras.presenceEvents also passed directly) are read
    // once.
    var eventLists = [];
    var seenLists = [];
    function addEventList(list, sourceName) {
      if (!Array.isArray(list)) return;
      if (seenLists.indexOf(list) !== -1) return;
      seenLists.push(list);
      eventLists.push({ list: list, sourceName: sourceName });
    }

    addEventList(src.presenceEvents, 'presenceEvents');
    addEventList(src.structureEvents, 'structureEvents');
    addEventList(src.records, 'records');
    if (extras) {
      addEventList(extras.presenceEvents, 'presenceEvents');
      addEventList(extras.structureEvents, 'structureEvents');
      addEventList(extras.records, 'records');
    }
    addEventList(opts.presenceEvents, 'presenceEvents');
    addEventList(opts.structureEvents, 'structureEvents');
    addEventList(opts.records, 'records');
    if (optExtras) {
      addEventList(optExtras.presenceEvents, 'presenceEvents');
      addEventList(optExtras.structureEvents, 'structureEvents');
      addEventList(optExtras.records, 'records');
    }

    var tsKeys = ['timestampMs', 'timestamp', 'time', 'interval_start', 'log_time', 'logTime', 'ts'];
    var ecoSpecificModeKeys = [
      'ecoMode', 'eco_mode', 'ecoModeState', 'eco_mode_state',
      'currentEcoMode', 'current_eco_mode', 'ecoState', 'eco_state'
    ];
    var genericModeKeys = [
      'structureMode', 'structure_mode', 'mode', 'state'
    ];
    var modeKeys = ecoSpecificModeKeys.concat(genericModeKeys);
    var reasonKeys = [
      'changeReason', 'change_reason', 'reason', 'ecoReason', 'eco_reason',
      'reasonLabel', 'changeReasonLabel'
    ];

    function eventTimestampMs(ev) {
      for (var i = 0; i < tsKeys.length; i++) {
        var ms = normalizeTimestampMs(ev[tsKeys[i]]);
        if (ms !== null && isFinite(ms)) return ms;
      }
      return null;
    }

    // Build a timestamp-indexed boundary set. A recorded event is a boundary
    // only when it carries a recognized mode/state or change reason; plain
    // interval records without state/reason metadata are ignored. Explicit
    // Eco evidence marks the boundary as Eco; any other recognized state or
    // reason closes a preceding Eco interval.
    var boundaries = [];
    var boundaryIndex = Object.create(null);
    for (var li = 0; li < eventLists.length; li++) {
      var list = eventLists[li].list;
      var listSource = eventLists[li].sourceName;
      for (var ei = 0; ei < list.length; ei++) {
        var ev = list[ei];
        if (!isPlainObject(ev)) continue;
        var evMs = eventTimestampMs(ev);
        if (evMs === null) continue;
        var rawReason = firstNonNull(ev, reasonKeys);
        var hasReason = rawReason !== null && rawReason !== '';
        // Scan eco-specific state keys first, then generic mode/state keys.
        // Any explicit off state on the record wins over an active one.
        var modeSamples = [];
        for (var mi = 0; mi < modeKeys.length; mi++) {
          var modeValue = ev[modeKeys[mi]];
          if (modeValue === undefined || modeValue === null) continue;
          if (typeof modeValue === 'string' && modeValue === '') continue;
          modeSamples.push(modeValue);
        }
        var hasMode = modeSamples.length > 0;
        if (!hasMode && !hasReason) continue;
        var explicitEcoState = 'unknown';
        for (var si = 0; si < modeSamples.length; si++) {
          var classified = classifyExplicitEcoState(modeSamples[si]);
          if (classified === 'off') {
            explicitEcoState = 'off';
            break;
          }
          if (classified === 'active') explicitEcoState = 'active';
        }
        var isEcoEvidence = false;
        if (explicitEcoState === 'unknown') {
          for (var pi = 0; pi < modeSamples.length; pi++) {
            if (isExplicitEcoReason(modeSamples[pi])) {
              isEcoEvidence = true;
              break;
            }
          }
          if (!isEcoEvidence) isEcoEvidence = isExplicitEcoReason(rawReason);
        }
        var key = String(evMs);
        var idx = boundaryIndex[key];
        if (idx === undefined) {
          idx = boundaries.length;
          boundaryIndex[key] = idx;
          boundaries.push({
            ms: evMs,
            eco: false,
            source: (typeof ev.source === 'string' && ev.source) ? ev.source : listSource
          });
        }
        if (explicitEcoState === 'off') {
          boundaries[idx].eco = false;
        } else if (explicitEcoState === 'active' || isEcoEvidence) {
          boundaries[idx].eco = true;
          boundaries[idx].source = (typeof ev.source === 'string' && ev.source)
            ? ev.source : listSource;
        }
      }
    }
    boundaries.sort(function (a, b) { return a.ms - b.ms; });

    // Only recorded explicit Eco evidence produces bands. Each band runs from
    // an Eco boundary to the next recorded boundary (non-Eco state change or
    // the next Eco evidence). A final boundary with no successor yields no
    // interval and is dropped, so a lone Eco event never fabricates a span.
    var bands = [];
    for (var bi = 0; bi < boundaries.length; bi++) {
      if (!boundaries[bi].eco) continue;
      if (bi + 1 >= boundaries.length) continue;
      var rawStart = boundaries[bi].ms;
      var rawEnd = boundaries[bi + 1].ms;
      if (typeof rawStart !== 'number' || typeof rawEnd !== 'number' ||
          !isFinite(rawStart) || !isFinite(rawEnd)) {
        continue;
      }
      var clipped = clipSpanToRange(rawStart, rawEnd, rangeStartMs, rangeEndMs);
      if (!clipped || clipped.endMs <= clipped.startMs) continue;
      bands.push({
        startMs: clipped.startMs,
        endMs: clipped.endMs,
        label: 'Eco',
        source: boundaries[bi].source || 'recorded',
        provenance: 'exact_structuremode'
      });
    }

    // Snapshot-only detection: a latest Eco trait snapshot (traitContext.eco/
    // ecoState/etc.) never becomes an interval; when no bands were derived it
    // is reported as snapshotOnly so callers keep it as a point/label only.
    var snapshotPresent = hasEcoSnapshot(src);
    if (!snapshotPresent && isPlainObject(src.traitContext)) {
      snapshotPresent = hasEcoSnapshot(src.traitContext);
    }
    if (!snapshotPresent && extras && isPlainObject(extras.traitContext)) {
      snapshotPresent = hasEcoSnapshot(extras.traitContext);
    }
    if (!snapshotPresent && optExtras && isPlainObject(optExtras.traitContext)) {
      snapshotPresent = hasEcoSnapshot(optExtras.traitContext);
    }
    if (!snapshotPresent && isPlainObject(opts.traitContext)) {
      snapshotPresent = hasEcoSnapshot(opts.traitContext);
    }
    var snapshotOnly = snapshotPresent && bands.length === 0;

    return {
      bands: bands,
      snapshotOnly: snapshotOnly,
      provenanceLabels: provenanceLabels
    };
  };

  // Build range-gated, latest-snapshot-labeled chart overlay descriptors from
  // the normalized trait context produced by getCurrentTraitContext(). Reads
  // only the already-normalized entries (never re-parses payloads) and never
  // throws on malformed/null input.
  utils.buildTraitChartOverlays = function (traitContext, options) {
    var opts = (options && typeof options === 'object') ? options : {};
    var context = (traitContext && typeof traitContext === 'object' && !Array.isArray(traitContext))
      ? traitContext : {};
    var provenanceLabels = utils.PROVENANCE_LABELS || {};

    function toMs(value) {
      if (typeof value === 'number' && isFinite(value)) return value;
      return normalizeTimestampMs(value);
    }

    function entryIsUsable(entry) {
      return !!entry && typeof entry === 'object' &&
        entry.available === true && entry.stale !== true;
    }

    function entryTimeMs(entry) {
      if (!entry || typeof entry !== 'object') return null;
      if (typeof entry.timestampMs === 'number' && isFinite(entry.timestampMs)) {
        return entry.timestampMs;
      }
      var actionMs = toMs(entry.timeOfAction);
      return actionMs;
    }

    function entryInRange(entry) {
      if (!entryIsUsable(entry)) return false;
      if (entry.inRange !== true) return false;
      var ms = entryTimeMs(entry);
      if (ms === null) return false;
      var startMs = toMs(opts.rangeStart);
      var endMs = toMs(opts.rangeEnd);
      if (startMs !== null && ms < startMs) return false;
      if (endMs !== null && ms > endMs) return false;
      return true;
    }

    function finiteNumber(value) {
      if (typeof value === 'number' && isFinite(value)) return value;
      if (typeof value === 'string' && value.trim() !== '') {
        var n = Number(value);
        if (isFinite(n)) return n;
      }
      return null;
    }

    var labels = {
      exact: provenanceLabels.exact_structuremode !== undefined
        ? provenanceLabels.exact_structuremode : 'exact structuremode',
      inferred: provenanceLabels.runtime_inferred !== undefined
        ? provenanceLabels.runtime_inferred : 'runtime inferred',
      latestSnapshot: provenanceLabels.trait_snapshot_latest !== undefined
        ? provenanceLabels.trait_snapshot_latest : 'trait snapshot (latest)'
    };
    var snapshotProvenance = labels.latestSnapshot;

    var result = {
      labels: labels,
      ecoThresholdLines: [],
      ecoCurrentContext: null,
      targetSnapshotMarker: null,
      comfortBand: null,
      remoteSensorPoints: [],
      weeklyScheduleLayer: null,
      holdContext: null,
      ecoOverlay: null,
      ecoBands: [],
      preconditioningAnnotation: null
    };

    try {
      var ecoSettings = context.ecoSettings;
      if (entryIsUsable(ecoSettings)) {
        var unit = (typeof ecoSettings.temperatureUnit === 'string' && ecoSettings.temperatureUnit)
          ? ecoSettings.temperatureUnit : '';
        var formatTemp = function (val) {
          if (val === null) return null;
          return unit ? (val + '\u00b0' + unit.replace(/^\u00b0/, '')) : String(val);
        };
        var settingsTs = toMs(ecoSettings.timestampMs);
        var settingsActor = (typeof ecoSettings.actorLabel === 'string' && ecoSettings.actorLabel)
          ? ecoSettings.actorLabel : 'Unknown';

        var coolTemp = finiteNumber(ecoSettings.coolTemp);
        if (coolTemp === null) coolTemp = finiteNumber(ecoSettings.configuredCoolTemp);
        var heatTemp = finiteNumber(ecoSettings.heatTemp);
        if (heatTemp === null) heatTemp = finiteNumber(ecoSettings.configuredHeatTemp);

        if (coolTemp !== null) {
          result.ecoThresholdLines.push({
            value: coolTemp,
            kind: 'cool',
            label: 'Eco cool threshold',
            displayValue: formatTemp(coolTemp),
            source: 'latest snapshot',
            provenance: snapshotProvenance,
            timestampMs: settingsTs,
            actorLabel: settingsActor
          });
        }
        if (heatTemp !== null) {
          result.ecoThresholdLines.push({
            value: heatTemp,
            kind: 'heat',
            label: 'Eco heat threshold',
            displayValue: formatTemp(heatTemp),
            source: 'latest snapshot',
            provenance: snapshotProvenance,
            timestampMs: settingsTs,
            actorLabel: settingsActor
          });
        }

        if (coolTemp !== null || heatTemp !== null ||
            finiteNumber(ecoSettings.configuredCoolTemp) !== null ||
            finiteNumber(ecoSettings.configuredHeatTemp) !== null) {
          result.ecoCurrentContext = {
            coolTemp: coolTemp,
            heatTemp: heatTemp,
            configuredCoolTemp: finiteNumber(ecoSettings.configuredCoolTemp),
            configuredHeatTemp: finiteNumber(ecoSettings.configuredHeatTemp),
            followStructureMode: (typeof ecoSettings.followStructureMode === 'boolean')
              ? ecoSettings.followStructureMode
              : ((ecoSettings.followStructureMode === null || ecoSettings.followStructureMode === undefined)
                ? null : (ecoSettings.followStructureMode === true)),
            label: 'Eco current settings (latest snapshot)',
            source: 'latest snapshot',
            provenance: snapshotProvenance,
            timestampMs: settingsTs,
            actorLabel: settingsActor
          };
        }
      }

      // The target marker is a latest-snapshot EVENT placed at the trait's
      // action time (timeOfAction), not a historical series. The export log
      // timestamp (timestampMs) is intentionally ignored for gating and for
      // the marker's timestamp.
      var targetEntry = context.targetTemperature;
      if (entryIsUsable(targetEntry)) {
        var targetTs = toMs(targetEntry.timeOfAction);
        if (targetTs !== null) {
          var markerBounds = [
            [opts.rangeStart, opts.rangeEnd],
            [
              opts.plotStart !== undefined ? opts.plotStart : opts.visibleStartMs,
              opts.plotEnd !== undefined ? opts.plotEnd : opts.visibleEndMs
            ]
          ];
          for (var b = 0; b < markerBounds.length; b++) {
            var boundStart = toMs(markerBounds[b][0]);
            var boundEnd = toMs(markerBounds[b][1]);
            if (boundStart !== null && targetTs < boundStart) targetTs = null;
            if (boundEnd !== null && targetTs !== null && targetTs > boundEnd) targetTs = null;
          }
        }
        // Preserve an explicit legacy inRange:false flag only when its log
        // timestamp is itself inside the selected bounds (i.e. the flag was
        // not merely computed from an out-of-range log timestamp).
        if (targetTs !== null && targetEntry.inRange === false &&
            typeof targetEntry.timestampMs === 'number' && isFinite(targetEntry.timestampMs)) {
          var logStartMs = toMs(opts.rangeStart);
          var logEndMs = toMs(opts.rangeEnd);
          var logInsideStart = (logStartMs === null || targetEntry.timestampMs >= logStartMs);
          var logInsideEnd = (logEndMs === null || targetEntry.timestampMs <= logEndMs);
          if (logInsideStart && logInsideEnd) targetTs = null;
        }
        if (targetTs !== null) {
          result.targetSnapshotMarker = {
            timestampMs: targetTs,
            targets: (targetEntry.targets !== undefined) ? targetEntry.targets : null,
            method: (targetEntry.method !== undefined) ? targetEntry.method : null,
            actor: (targetEntry.actor !== undefined) ? targetEntry.actor : null,
            actorLabel: (typeof targetEntry.actorLabel === 'string' && targetEntry.actorLabel)
              ? targetEntry.actorLabel : 'Unknown',
            label: 'latest target snapshot event',
            source: 'latest snapshot',
            provenance: snapshotProvenance
          };
        }
      }

      var comfortEntry = context.comfortBand;
      if (entryIsUsable(comfortEntry) &&
          (opts.requireInRange !== true || entryInRange(comfortEntry))) {
        var band = (comfortEntry.thresholdsDisplay && typeof comfortEntry.thresholdsDisplay === 'object')
          ? comfortEntry.thresholdsDisplay
          : ((comfortEntry.thresholds && typeof comfortEntry.thresholds === 'object')
            ? comfortEntry.thresholds : null);
        if (band) {
          var bandHeat = finiteNumber(band.heat);
          var bandCool = finiteNumber(band.cool);
          if (bandHeat !== null || bandCool !== null) {
            result.comfortBand = {
              heat: bandHeat,
              cool: bandCool,
              label: 'Leaf comfort band (latest snapshot)',
              source: 'latest snapshot',
              timestampMs: toMs(comfortEntry.timestampMs)
            };
          }
        }
      }

      var remoteEntry = context.remoteSensor;
      if (entryInRange(remoteEntry)) {
        var remoteTs = toMs(remoteEntry.timestampMs);
        if (remoteTs !== null) {
          var remoteValue = finiteNumber(remoteEntry.temperature);
          if (remoteValue === null) remoteValue = finiteNumber(remoteEntry.value);
          result.remoteSensorPoints.push({
            timestampMs: remoteTs,
            value: remoteValue,
            status: (remoteEntry.status !== undefined) ? remoteEntry.status : null,
            label: 'remote sensor snapshot',
            source: 'latest snapshot'
          });
        }
      }

      var scheduleEntry = context.weeklySchedule;
      if (entryIsUsable(scheduleEntry) &&
          scheduleEntry.schedule !== null && scheduleEntry.schedule !== undefined) {
        result.weeklyScheduleLayer = {
          schedule: scheduleEntry.schedule,
          label: 'Scheduled targets (latest snapshot layer)',
          source: 'latest snapshot',
          provenance: snapshotProvenance,
          timestampMs: toMs(scheduleEntry.timestampMs),
          actorLabel: (typeof scheduleEntry.actorLabel === 'string' && scheduleEntry.actorLabel)
            ? scheduleEntry.actorLabel : 'Unknown',
          optional: true
        };
      }

      var holdEntry = context.hold;
      if (entryIsUsable(holdEntry)) {
        result.holdContext = {
          holdTarget: (holdEntry.holdTarget !== undefined) ? holdEntry.holdTarget : null,
          initiatedBy: (holdEntry.initiatedBy !== undefined) ? holdEntry.initiatedBy : null,
          lastUpdatedBy: (holdEntry.lastUpdatedBy !== undefined) ? holdEntry.lastUpdatedBy : null,
          timeOfAction: (holdEntry.timeOfAction !== undefined) ? holdEntry.timeOfAction : null,
          label: 'Hold (latest snapshot)',
          source: 'latest snapshot',
          timestampMs: toMs(holdEntry.timestampMs),
          actorLabel: (typeof holdEntry.actorLabel === 'string' && holdEntry.actorLabel)
            ? holdEntry.actorLabel : 'Unknown'
        };
      }

      var ecoEntry = context.eco;
      var ecoUsable = entryIsUsable(ecoEntry);
      var settingsUsable = entryIsUsable(context.ecoSettings);
      if (ecoUsable || settingsUsable) {
        var overlayEco = ecoUsable ? ecoEntry : {};
        var overlaySettings = settingsUsable ? context.ecoSettings : {};
        var overlayCool = finiteNumber(overlaySettings.coolTemp);
        if (overlayCool === null) overlayCool = finiteNumber(overlaySettings.configuredCoolTemp);
        var overlayHeat = finiteNumber(overlaySettings.heatTemp);
        if (overlayHeat === null) overlayHeat = finiteNumber(overlaySettings.configuredHeatTemp);
        var overlayTs = toMs(overlayEco.timestampMs);
        if (overlayTs === null) overlayTs = toMs(overlaySettings.timestampMs);
        var overlayActor = (typeof overlayEco.actorLabel === 'string' && overlayEco.actorLabel)
          ? overlayEco.actorLabel
          : ((typeof overlaySettings.actorLabel === 'string' && overlaySettings.actorLabel)
            ? overlaySettings.actorLabel : 'Unknown');
        result.ecoOverlay = {
          state: (overlayEco.state !== undefined) ? overlayEco.state : null,
          displayState: (typeof overlayEco.displayState === 'string' && overlayEco.displayState)
            ? overlayEco.displayState : 'Unknown',
          reason: (overlayEco.reason !== undefined) ? overlayEco.reason : null,
          reasonLabel: (typeof overlayEco.reasonLabel === 'string' && overlayEco.reasonLabel)
            ? overlayEco.reasonLabel : 'Unknown',
          coolTemp: overlayCool,
          heatTemp: overlayHeat,
          label: 'Eco (latest snapshot)',
          source: 'latest snapshot',
          timestampMs: overlayTs,
          actorLabel: overlayActor
        };
      }

      var precondEntry = context.preconditioning;
      if (entryInRange(precondEntry)) {
        result.preconditioningAnnotation = {
          state: (precondEntry.state !== undefined) ? precondEntry.state : null,
          label: 'Preconditioning (latest snapshot)',
          source: 'latest snapshot',
          timestampMs: entryTimeMs(precondEntry),
          actorLabel: (typeof precondEntry.actorLabel === 'string' && precondEntry.actorLabel)
            ? precondEntry.actorLabel : 'Unknown'
        };
      }

      if (typeof utils.buildEcoBands === 'function') {
        var ecoBandResult = utils.buildEcoBands({
          presenceEvents: opts.presenceEvents,
          structureEvents: opts.structureEvents,
          records: opts.records,
          extras: opts.extras,
          traitContext: context
        }, {
          rangeStart: opts.rangeStart,
          rangeEnd: opts.rangeEnd
        });
        if (ecoBandResult && Array.isArray(ecoBandResult.bands)) {
          result.ecoBands = ecoBandResult.bands;
        }
      }
    } catch (err) {
      // Degrade to the well-formed empty shape built above.
    }

    return result;
  };

  // -----------------------------------------------------------------
  // buildHumidityChartAugmentations: pure, deterministic helper that
  // derives humidity-chart overlays from prepared time-series points and
  // the normalized trait context. Never mutates its inputs, never
  // substitutes one humidity field for another, and never throws on
  // null/non-array points or null/array traitContext. No comfort band is
  // fabricated: comfortShading always stays null, since the old 30/60
  // indoor-humidity bounds were hard-coded constants unrelated to the
  // recorded values while being labeled 'derived'. The derived
  // indoor-outdoor humidity delta (humidityDeltaSeries) is the delivered
  // comfort-context alternative.
  //
  // options = { rangeStart, rangeEnd }
  // -----------------------------------------------------------------
  utils.buildHumidityChartAugmentations = function (points, traitContext, options) {
    var opts = (options && typeof options === 'object' && !Array.isArray(options))
      ? options : {};
    var context = (traitContext && typeof traitContext === 'object' && !Array.isArray(traitContext))
      ? traitContext : {};
    var sourcePoints = Array.isArray(points) ? points : [];

    var result = {
      weatherHumiditySeries: [],
      humidityDeltaSeries: [],
      comfortShading: null,
      remoteSensorHumidityPoints: [],
      ecoOverlay: null,
      ecoBands: []
    };

    function finiteNumber(value) {
      if (typeof value === 'number' && isFinite(value)) return value;
      if (typeof value === 'string' && value.trim() !== '') {
        var n = Number(value);
        if (isFinite(n)) return n;
      }
      return null;
    }

    function strictFinite(value) {
      return (typeof value === 'number' && isFinite(value)) ? value : null;
    }

    function toMs(value) {
      if (typeof value === 'number' && isFinite(value)) return value;
      if (typeof normalizeTimestampMs === 'function') return normalizeTimestampMs(value);
      return null;
    }

    function entryIsUsable(entry) {
      return !!entry && typeof entry === 'object' &&
        entry.available === true && entry.stale !== true;
    }

    try {
      // 1) weatherHumiditySeries: only points that actually carry a finite
      // weatherHumidity. Never substitute outdoorHumidity or any other field.
      for (var i = 0; i < sourcePoints.length; i++) {
        var point = sourcePoints[i];
        if (!point || typeof point !== 'object') continue;
        var weatherHumidity = strictFinite(point.weatherHumidity);
        if (weatherHumidity !== null && point.x !== undefined && point.x !== null) {
          result.weatherHumiditySeries.push({ x: point.x, y: weatherHumidity });
        }
      }

      // 2) humidityDeltaSeries: only points where BOTH indoorHumidity and
      // outdoorHumidity are finite. weatherHumidity is never used as a stand-in.
      for (var j = 0; j < sourcePoints.length; j++) {
        var deltaPoint = sourcePoints[j];
        if (!deltaPoint || typeof deltaPoint !== 'object') continue;
        var indoorHumidity = strictFinite(deltaPoint.indoorHumidity);
        var outdoorHumidity = strictFinite(deltaPoint.outdoorHumidity);
        if (indoorHumidity !== null && outdoorHumidity !== null &&
            deltaPoint.x !== undefined && deltaPoint.x !== null) {
          result.humidityDeltaSeries.push({
            x: deltaPoint.x,
            y: indoorHumidity - outdoorHumidity
          });
        }
      }

      // 3) comfortShading is intentionally left null: no comfort band is
      // fabricated. humidityDeltaSeries above carries the derived
      // comfort-context signal instead.

      // 4) remoteSensorHumidityPoints: latest-snapshot labeled points built
      // only from traitContext.remoteSensor, reusing the usability/range logic
      // of buildTraitChartOverlays and requiring a finite timestamp and a
      // finite humidity value (accept humidity or value fields).
      var remoteEntry = context.remoteSensor;
      if (entryIsUsable(remoteEntry)) {
        var remoteTs = toMs(remoteEntry.timestampMs);
        if (remoteTs !== null && remoteEntry.inRange !== false) {
          var remoteHumidity = finiteNumber(remoteEntry.humidity);
          if (remoteHumidity === null) remoteHumidity = finiteNumber(remoteEntry.value);
          if (remoteHumidity !== null) {
            var startMs = (typeof opts.rangeStart === 'number' && isFinite(opts.rangeStart))
              ? opts.rangeStart : null;
            var endMs = (typeof opts.rangeEnd === 'number' && isFinite(opts.rangeEnd))
              ? opts.rangeEnd : null;
            var insideStart = (startMs === null || remoteTs >= startMs);
            var insideEnd = (endMs === null || remoteTs <= endMs);
            if (insideStart && insideEnd) {
              result.remoteSensorHumidityPoints.push({
                timestampMs: remoteTs,
                value: remoteHumidity,
                status: (remoteEntry.status !== undefined) ? remoteEntry.status : null,
                label: 'remote sensor humidity snapshot',
                source: 'latest snapshot'
              });
            }
          }
        }
      }

      // 5) ecoOverlay: same derivation shape as buildTraitChartOverlays.
      var ecoEntry = context.eco;
      var ecoUsable = entryIsUsable(ecoEntry);
      var settingsUsable = entryIsUsable(context.ecoSettings);
      if (ecoUsable || settingsUsable) {
        var overlayEco = ecoUsable ? ecoEntry : {};
        var overlaySettings = settingsUsable ? context.ecoSettings : {};
        var overlayCool = finiteNumber(overlaySettings.coolTemp);
        if (overlayCool === null) overlayCool = finiteNumber(overlaySettings.configuredCoolTemp);
        var overlayHeat = finiteNumber(overlaySettings.heatTemp);
        if (overlayHeat === null) overlayHeat = finiteNumber(overlaySettings.configuredHeatTemp);
        var overlayTs = toMs(overlayEco.timestampMs);
        if (overlayTs === null) overlayTs = toMs(overlaySettings.timestampMs);
        var overlayActor = (typeof overlayEco.actorLabel === 'string' && overlayEco.actorLabel)
          ? overlayEco.actorLabel
          : ((typeof overlaySettings.actorLabel === 'string' && overlaySettings.actorLabel)
            ? overlaySettings.actorLabel : 'Unknown');
        result.ecoOverlay = {
          state: (overlayEco.state !== undefined) ? overlayEco.state : null,
          displayState: (typeof overlayEco.displayState === 'string' && overlayEco.displayState)
            ? overlayEco.displayState : 'Unknown',
          reason: (overlayEco.reason !== undefined) ? overlayEco.reason : null,
          reasonLabel: (typeof overlayEco.reasonLabel === 'string' && overlayEco.reasonLabel)
            ? overlayEco.reasonLabel : 'Unknown',
          coolTemp: overlayCool,
          heatTemp: overlayHeat,
          label: 'Eco (latest snapshot)',
          source: 'latest snapshot',
          timestampMs: overlayTs,
          actorLabel: overlayActor
        };
      }

      if (typeof utils.buildEcoBands === 'function') {
        var ecoBandResult = utils.buildEcoBands({
          presenceEvents: opts.presenceEvents,
          structureEvents: opts.structureEvents,
          records: opts.records,
          extras: opts.extras,
          traitContext: context
        }, {
          rangeStart: opts.rangeStart,
          rangeEnd: opts.rangeEnd
        });
        if (ecoBandResult && Array.isArray(ecoBandResult.bands)) {
          result.ecoBands = ecoBandResult.bands;
        }
      }
    } catch (err) {
      // Degrade to the well-formed shape built above.
    }

    return result;
  };

  // Ordered runtime-chart breakdown field list shared by the chart wiring
  // and tests. Values are already expressed in minutes by the aggregation
  // step; the helper below never synthesizes zeros for absent fields.
  utils.RUNTIME_BREAKDOWN_KEYS = Object.freeze([
    Object.freeze({ key: 'heatStage1Time', label: 'Heat Stage 1' }),
    Object.freeze({ key: 'heatStage2Time', label: 'Heat Stage 2' }),
    Object.freeze({ key: 'heatStage3Time', label: 'Heat Stage 3' }),
    Object.freeze({ key: 'coolStage1Time', label: 'Cool Stage 1' }),
    Object.freeze({ key: 'coolStage2Time', label: 'Cool Stage 2' }),
    Object.freeze({ key: 'coolStage3Time', label: 'Cool Stage 3' }),
    Object.freeze({ key: 'auxHeatTime', label: 'Aux Heat' }),
    Object.freeze({ key: 'emergencyHeatTime', label: 'Emergency Heat' }),
    Object.freeze({ key: 'altHeat1Time', label: 'Alt Heat 1' }),
    Object.freeze({ key: 'altHeat2Time', label: 'Alt Heat 2' }),
    Object.freeze({ key: 'fanTime', label: 'Fan' }),
    Object.freeze({ key: 'airwaveTime', label: 'Airwave' }),
    Object.freeze({ key: 'offModeTime', label: 'Off Mode' }),
    Object.freeze({ key: 'heatModeTime', label: 'Heat Mode' }),
    Object.freeze({ key: 'coolModeTime', label: 'Cool Mode' }),
    Object.freeze({ key: 'heatcoolModeTime', label: 'Heat/Cool Mode' })
  ]);

  // -----------------------------------------------------------------
  // buildRuntimeChartBreakdownSeries: pure, deterministic helper that
  // derives runtime-chart breakdown series descriptors, the shared Eco
  // overlay and the range-clipped presence/away spans. Never mutates its
  // inputs, never throws on null/non-array aggregatedData, and never
  // synthesizes zeros for absent breakdown fields.
  //
  // options = { traitContext, presenceSpans, extras, rangeStart, rangeEnd }
  // (traitContext may instead be passed directly as the second argument)
  // -----------------------------------------------------------------
  utils.buildRuntimeChartBreakdownSeries = function (aggregatedData, options) {
    var opts = (options && typeof options === 'object' && !Array.isArray(options))
      ? options : {};
    var buckets = Array.isArray(aggregatedData) ? aggregatedData : [];

    var result = {
      series: [],
      ecoOverlay: null,
      ecoBands: [],
      presenceSpans: []
    };

    function strictFinite(value) {
      return (typeof value === 'number' && isFinite(value)) ? value : null;
    }

    // Resolve traitContext: explicit options.traitContext first, otherwise a
    // directly-passed second argument (when it is not itself an options bag).
    var context = null;
    if (opts.traitContext && typeof opts.traitContext === 'object' &&
        !Array.isArray(opts.traitContext)) {
      context = opts.traitContext;
    } else if (options && typeof options === 'object' && !Array.isArray(options)) {
      var looksLikeOptions =
        options.rangeStart !== undefined ||
        options.rangeEnd !== undefined ||
        options.presenceSpans !== undefined ||
        options.extras !== undefined ||
        options.traitContext !== undefined;
      if (!looksLikeOptions) context = options;
    }

    try {
      // 1) series: one descriptor per breakdown key that actually carries at
      // least one finite numeric value in the aggregated buckets.
      var keys = Array.isArray(utils.RUNTIME_BREAKDOWN_KEYS)
        ? utils.RUNTIME_BREAKDOWN_KEYS : [];
      for (var k = 0; k < keys.length; k++) {
        var entry = keys[k];
        if (!entry || typeof entry !== 'object') continue;
        var field = entry.key;
        var points = [];
        for (var i = 0; i < buckets.length; i++) {
          var bucket = buckets[i];
          if (!bucket || typeof bucket !== 'object') continue;
          var value = strictFinite(bucket[field]);
          if (value === null) continue;
          points.push({ x: bucket.x, y: value });
        }
        if (points.length > 0) {
          result.series.push({
            key: field,
            label: entry.label,
            unit: 'minutes',
            derived: false,
            hasData: true,
            points: points
          });
        }
      }

      // 2) ecoOverlay: reuse the buildTraitChartOverlays derivation shape so
      // runtime-chart Eco/away shading matches the temperature/humidity charts.
      if (typeof utils.buildTraitChartOverlays === 'function') {
        var overlays = utils.buildTraitChartOverlays(context || {}, {
          rangeStart: opts.rangeStart,
          rangeEnd: opts.rangeEnd,
          presenceEvents: opts.presenceEvents,
          structureEvents: opts.structureEvents,
          records: opts.records,
          extras: opts.extras
        });
        if (overlays && overlays.ecoOverlay && typeof overlays.ecoOverlay === 'object') {
          result.ecoOverlay = overlays.ecoOverlay;
        }
        if (overlays && Array.isArray(overlays.ecoBands)) {
          result.ecoBands = overlays.ecoBands.map(function (band) {
            return (band && typeof band === 'object') ? Object.assign({}, band) : band;
          });
        }
      }

      // 3) presenceSpans: pass through supplied spans, clipped to finite
      // rangeStart/rangeEnd bounds. Never mutates the input spans.
      var sourceSpans = [];
      if (Array.isArray(opts.presenceSpans)) {
        sourceSpans = opts.presenceSpans;
      } else if (opts.extras && typeof opts.extras === 'object' &&
          Array.isArray(opts.extras.presenceSpans)) {
        sourceSpans = opts.extras.presenceSpans;
      }
      var hasStart = typeof opts.rangeStart === 'number' && isFinite(opts.rangeStart);
      var hasEnd = typeof opts.rangeEnd === 'number' && isFinite(opts.rangeEnd);
      var startMs = hasStart ? opts.rangeStart : null;
      var endMs = hasEnd ? opts.rangeEnd : null;
      for (var s = 0; s < sourceSpans.length; s++) {
        var span = sourceSpans[s];
        if (!span || typeof span !== 'object') continue;
        var spanStart = strictFinite(span.startMs);
        var spanEnd = strictFinite(span.endMs);
        if (spanStart === null || spanEnd === null) {
          result.presenceSpans.push(Object.assign({}, span));
          continue;
        }
        if (startMs !== null && spanEnd <= startMs) continue;
        if (endMs !== null && spanStart >= endMs) continue;
        var clippedStart = (startMs !== null) ? Math.max(spanStart, startMs) : spanStart;
        var clippedEnd = (endMs !== null) ? Math.min(spanEnd, endMs) : spanEnd;
        var copy = Object.assign({}, span, {
          startMs: clippedStart,
          endMs: clippedEnd
        });
        if (typeof span.start === 'string') copy.start = new Date(clippedStart).toISOString();
        if (typeof span.end === 'string') copy.end = new Date(clippedEnd).toISOString();
        result.presenceSpans.push(copy);
      }
    } catch (err) {
      // Degrade to the well-formed shape built above.
    }

    return result;
  };

  // Ordered correlation-chart breakdown subset (stages 1-3, aux heat,
  // emergency heat, fan and Airwave) derived from RUNTIME_BREAKDOWN_KEYS.
  utils.CORRELATION_OPTIONAL_BREAKDOWN_KEYS = (function () {
    var wanted = {
      heatStage1Time: true,
      heatStage2Time: true,
      heatStage3Time: true,
      coolStage1Time: true,
      coolStage2Time: true,
      coolStage3Time: true,
      auxHeatTime: true,
      emergencyHeatTime: true,
      fanTime: true,
      airwaveTime: true
    };
    var source = Array.isArray(utils.RUNTIME_BREAKDOWN_KEYS) ? utils.RUNTIME_BREAKDOWN_KEYS : [];
    var out = [];
    for (var i = 0; i < source.length; i++) {
      var entry = source[i];
      if (!entry || typeof entry !== 'object') continue;
      if (wanted[entry.key] === true) {
        out.push(Object.freeze({ key: entry.key, label: entry.label }));
      }
    }
    return Object.freeze(out);
  })();

  // -----------------------------------------------------------------
  // buildCorrelationChartAugmentations: pure, deterministic helper that
  // derives correlation-chart augmentation descriptors from aggregated
  // buckets and the normalized trait context. Reuses
  // buildRuntimeChartBreakdownSeries for breakdown extraction and the
  // Eco/presence overlay derivation. Never mutates its inputs, never
  // throws on null/non-array aggregatedData or non-object options.
  //
  // options = { traitContext, presenceSpans, extras, rangeStart, rangeEnd }
  // (traitContext may instead be passed directly as the second argument)
  // -----------------------------------------------------------------
  utils.buildCorrelationChartAugmentations = function (aggregatedData, options) {
    var opts = (options && typeof options === 'object' && !Array.isArray(options))
      ? options : {};
    var buckets = Array.isArray(aggregatedData) ? aggregatedData : [];

    function strictFinite(value) {
      return (typeof value === 'number' && isFinite(value)) ? value : null;
    }

    function hasX(bucket) {
      return bucket && bucket.x !== undefined && bucket.x !== null;
    }

    // Resolve traitContext: explicit options.traitContext first, otherwise a
    // directly-passed second argument (when it is not itself an options bag).
    var context = {};
    if (opts.traitContext && typeof opts.traitContext === 'object' &&
        !Array.isArray(opts.traitContext)) {
      context = opts.traitContext;
    } else if (options && typeof options === 'object' && !Array.isArray(options)) {
      var looksLikeOptions =
        options.rangeStart !== undefined ||
        options.rangeEnd !== undefined ||
        options.presenceSpans !== undefined ||
        options.extras !== undefined ||
        options.traitContext !== undefined;
      if (!looksLikeOptions) context = options;
    }

    var result = {
      breakdownSeries: [],
      secondaryWeather: { series: [] },
      comfortContext: null,
      ecoOverlay: null,
      ecoBands: [],
      presenceSpans: []
    };

    try {
      // 1) breakdownSeries: reuse the runtime breakdown extraction and then
      // filter/re-order its descriptors to the correlation subset.
      var runtimeResult = null;
      if (typeof utils.buildRuntimeChartBreakdownSeries === 'function') {
        runtimeResult = utils.buildRuntimeChartBreakdownSeries(aggregatedData, {
          traitContext: context,
          presenceSpans: opts.presenceSpans,
          presenceEvents: opts.presenceEvents,
          structureEvents: opts.structureEvents,
          records: opts.records,
          extras: opts.extras,
          rangeStart: opts.rangeStart,
          rangeEnd: opts.rangeEnd
        });
      }

      var runtimeSeries = (runtimeResult && Array.isArray(runtimeResult.series))
        ? runtimeResult.series : [];
      var byKey = Object.create(null);
      for (var r = 0; r < runtimeSeries.length; r++) {
        var rs = runtimeSeries[r];
        if (!rs || typeof rs !== 'object' || typeof rs.key !== 'string') continue;
        byKey[rs.key] = rs;
      }
      var subset = Array.isArray(utils.CORRELATION_OPTIONAL_BREAKDOWN_KEYS)
        ? utils.CORRELATION_OPTIONAL_BREAKDOWN_KEYS : [];
      for (var c = 0; c < subset.length; c++) {
        var sub = subset[c];
        var subKey = (typeof sub === 'string') ? sub : (sub && sub.key);
        if (typeof subKey !== 'string') continue;
        var descriptor = byKey[subKey];
        if (!descriptor || !Array.isArray(descriptor.points) || descriptor.points.length === 0) {
          continue;
        }
        var subLabel = (typeof sub === 'object' && sub && typeof sub.label === 'string')
          ? sub.label
          : (typeof descriptor.label === 'string' ? descriptor.label : subKey);
        result.breakdownSeries.push({
          key: subKey,
          label: subLabel,
          unit: (typeof descriptor.unit === 'string') ? descriptor.unit : 'minutes',
          derived: false,
          hasData: true,
          hiddenDefault: true,
          points: descriptor.points.map(function (p) {
            return { x: p.x, y: p.y };
          })
        });
      }

      // 2) secondaryWeather: build descriptors ONLY from finite bucket values.
      // weatherHumidity never falls back to outdoorHumidity.
      var outdoorHumidityPoints = [];
      var weatherHumidityPoints = [];
      var weatherTempPoints = [];
      for (var i = 0; i < buckets.length; i++) {
        var bucket = buckets[i];
        if (!bucket || typeof bucket !== 'object' || !hasX(bucket)) continue;
        var outdoorHumidity = strictFinite(bucket.outdoorHumidity);
        if (outdoorHumidity !== null) {
          outdoorHumidityPoints.push({ x: bucket.x, y: outdoorHumidity });
        }
        var weatherHumidity = strictFinite(bucket.weatherHumidity);
        if (weatherHumidity !== null) {
          weatherHumidityPoints.push({ x: bucket.x, y: weatherHumidity });
        }
        var weatherTemp = strictFinite(bucket.weatherTemp);
        if (weatherTemp !== null) {
          weatherTempPoints.push({ x: bucket.x, y: weatherTemp });
        }
      }
      if (outdoorHumidityPoints.length > 0) {
        result.secondaryWeather.series.push({
          key: 'outdoorHumidity',
          label: 'Outdoor Humidity',
          unit: '%',
          secondary: true,
          points: outdoorHumidityPoints
        });
      }
      if (weatherHumidityPoints.length > 0) {
        result.secondaryWeather.series.push({
          key: 'weatherHumidity',
          label: 'Weather Humidity',
          unit: '%',
          secondary: true,
          points: weatherHumidityPoints
        });
      }
      if (weatherTempPoints.length > 0) {
        result.secondaryWeather.series.push({
          key: 'weatherTemp',
          label: 'Weather Temperature',
          unit: '\u00b0',
          secondary: true,
          points: weatherTempPoints
        });
      }

      // 3) comfortContext: derived only from finite existing bucket values.
      var indoorOutdoorDeltaPoints = [];
      var targetDeltaPoints = [];
      for (var t = 0; t < buckets.length; t++) {
        var cBucket = buckets[t];
        if (!cBucket || typeof cBucket !== 'object' || !hasX(cBucket)) continue;
        var indoorTemp = strictFinite(cBucket.indoorTemp);
        var outdoorTemp = strictFinite(cBucket.outdoorTemp);
        if (indoorTemp !== null && outdoorTemp !== null) {
          indoorOutdoorDeltaPoints.push({ x: cBucket.x, y: indoorTemp - outdoorTemp });
        }
        var coolingTarget = strictFinite(cBucket.coolingTarget);
        var heatingTarget = strictFinite(cBucket.heatingTarget);
        var hasTarget = coolingTarget !== null || heatingTarget !== null;
        if (indoorTemp !== null && hasTarget) {
          var targetValue;
          if (coolingTarget !== null && heatingTarget !== null) {
            targetValue = (coolingTarget + heatingTarget) / 2;
          } else {
            targetValue = (coolingTarget !== null) ? coolingTarget : heatingTarget;
          }
          if (isFinite(targetValue)) {
            targetDeltaPoints.push({ x: cBucket.x, y: indoorTemp - targetValue });
          }
        }
      }
      var comfortSeries = [];
      if (indoorOutdoorDeltaPoints.length > 0) {
        comfortSeries.push({
          key: 'indoorOutdoorDelta',
          label: 'Indoor/Outdoor Delta',
          unit: '\u00b0',
          derived: true,
          derivedFrom: ['indoorTemp', 'outdoorTemp'],
          points: indoorOutdoorDeltaPoints
        });
      }
      if (targetDeltaPoints.length > 0) {
        comfortSeries.push({
          key: 'targetDelta',
          label: 'Indoor/Target Delta',
          unit: '\u00b0',
          derived: true,
          derivedFrom: ['indoorTemp', 'coolingTarget', 'heatingTarget'],
          points: targetDeltaPoints
        });
      }
      if (comfortSeries.length > 0) {
        result.comfortContext = {
          derived: true,
          series: comfortSeries
        };
      }

      // 4) ecoOverlay / presenceSpans: reuse the derivation shape (and result)
      // of buildTraitChartOverlays / buildRuntimeChartBreakdownSeries.
      if (runtimeResult && runtimeResult.ecoOverlay &&
          typeof runtimeResult.ecoOverlay === 'object') {
        result.ecoOverlay = runtimeResult.ecoOverlay;
      } else if (typeof utils.buildTraitChartOverlays === 'function') {
        var overlays = utils.buildTraitChartOverlays(context, {
          rangeStart: opts.rangeStart,
          rangeEnd: opts.rangeEnd,
          presenceEvents: opts.presenceEvents,
          structureEvents: opts.structureEvents,
          records: opts.records,
          extras: opts.extras
        });
        if (overlays && overlays.ecoOverlay && typeof overlays.ecoOverlay === 'object') {
          result.ecoOverlay = overlays.ecoOverlay;
        }
        if (overlays && Array.isArray(overlays.ecoBands) &&
            (!runtimeResult || !Array.isArray(runtimeResult.ecoBands) || runtimeResult.ecoBands.length === 0)) {
          result.ecoBands = overlays.ecoBands.map(function (band) {
            return (band && typeof band === 'object') ? Object.assign({}, band) : band;
          });
        }
      }
      if (runtimeResult && Array.isArray(runtimeResult.ecoBands)) {
        result.ecoBands = runtimeResult.ecoBands.map(function (band) {
          return (band && typeof band === 'object') ? Object.assign({}, band) : band;
        });
      }
      if (runtimeResult && Array.isArray(runtimeResult.presenceSpans)) {
        result.presenceSpans = runtimeResult.presenceSpans.map(function (span) {
          return Object.assign({}, span);
        });
      }
    } catch (err) {
      // Degrade to the well-formed shape built above.
    }

    return result;
  };

  // -----------------------------------------------------------------
  // buildProvenanceEventRows: turn latest trait snapshots, Eco/away
  // presence events and app-originated records/events into plain
  // setpoint-event-like rows carrying one of the five PROVENANCE_LABELS
  // keys. Pure, range-clipped, sorted and de-duplicated; never mutates
  // its inputs and never throws.
  //
  // options = { traitSnapshots, presenceEvents, records, rangeStart,
  //             rangeEnd, toleranceMs }
  // -----------------------------------------------------------------
  utils.buildProvenanceEventRows = function (options) {
    var opts = (options && typeof options === 'object' && !Array.isArray(options))
      ? options : null;
    if (!opts) return [];

    var labels = utils.PROVENANCE_LABELS || {};
    var labelFor = function (key, fallback) {
      if (typeof labels[key] === 'string' && labels[key]) return labels[key];
      return fallback || key;
    };

    var startMs = normalizeTimestampMs(opts.rangeStart);
    var endMs = normalizeTimestampMs(opts.rangeEnd);

    function inRange(ms) {
      if (typeof ms !== 'number' || !isFinite(ms)) return false;
      if (startMs !== null && ms < startMs) return false;
      if (endMs !== null && ms > endMs) return false;
      return true;
    }

    function toIso(ms) {
      try {
        return new Date(ms).toISOString();
      } catch (err) {
        return String(ms);
      }
    }

    function pickFinite(obj, keys) {
      if (!obj || typeof obj !== 'object') return null;
      for (var i = 0; i < keys.length; i++) {
        var v = obj[keys[i]];
        if (v === undefined || v === null) continue;
        var n = toFiniteNumber(v);
        if (n !== null) return n;
      }
      return null;
    }

    function eventTimestampMs(obj) {
      if (!obj || typeof obj !== 'object') return null;
      if (typeof obj.timestampMs === 'number' && isFinite(obj.timestampMs)) {
        return obj.timestampMs;
      }
      var candidates = [
        'timestamp', 'time', 'timestampIso', 'timestamp_iso', 'interval_start',
        'log_time', 'logTime', 'ts'
      ];
      for (var i = 0; i < candidates.length; i++) {
        var ms = normalizeTimestampMs(obj[candidates[i]]);
        if (ms !== null) return ms;
      }
      return null;
    }

    var rows = [];
    var seen = Object.create(null);

    function pushRow(partial) {
      if (!partial || typeof partial !== 'object') return;
      var ms = partial.timestampMs;
      if (typeof ms !== 'number' || !isFinite(ms)) return;
      if (!inRange(ms)) return;
      var provenance = partial.provenance;
      if (!provenance) return;
      var field = (partial.field === undefined || partial.field === null)
        ? '' : String(partial.field);
      var dedupeKey = ms + '|' + field + '|' + provenance;
      if (seen[dedupeKey]) return;
      seen[dedupeKey] = true;

      var row = {
        timestampMs: ms,
        timestamp: toIso(ms),
        field: field,
        from: partial.from !== undefined ? partial.from : null,
        to: partial.to !== undefined ? partial.to : null,
        delta: partial.delta !== undefined ? partial.delta : null,
        source: (typeof partial.source === 'string') ? partial.source : '',
        provenance: provenance,
        provenanceLabel: labelFor(provenance, partial.provenanceLabel),
        derivedFrom: (typeof partial.derivedFrom === 'string' && partial.derivedFrom)
          ? partial.derivedFrom : provenance
      };
      if (partial.actor !== undefined) row.actor = partial.actor;
      if (partial.actorLabel !== undefined) row.actorLabel = partial.actorLabel;
      if (partial.method !== undefined) row.method = partial.method;
      rows.push(row);
    }

    // ---- 1. Trait snapshot rows -----------------------------------
    var descriptors = [];
    if (opts.traitSnapshots !== undefined && opts.traitSnapshots !== null) {
      try {
        descriptors = utils.collectTraitEventSnapshots(opts.traitSnapshots, opts) || [];
      } catch (err) {
        descriptors = [];
      }
    }

    function descriptorIsUsable(descriptor) {
      return !!descriptor && typeof descriptor === 'object' &&
        descriptor.available === true && descriptor.stale !== true;
    }

    function uniquePairs(pairs) {
      var out = [];
      var seenFields = Object.create(null);
      for (var i = 0; i < pairs.length; i++) {
        var pair = pairs[i];
        if (!pair || typeof pair.field !== 'string' || !pair.field) continue;
        if (typeof pair.value !== 'number' || !isFinite(pair.value)) continue;
        if (seenFields[pair.field]) continue;
        seenFields[pair.field] = true;
        out.push(pair);
      }
      return out;
    }

    function traitSetpointPairs(descriptor) {
      var pairs = [];
      var payload = descriptor.payload;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return pairs;
      }
      var traitKey = descriptor.traitKey;

      function add(field, value) {
        if (typeof value === 'number' && isFinite(value)) {
          pairs.push({ field: field, value: value });
        }
      }

      var coolKeys = [
        'cool', 'cooling', 'coolTarget', 'cool_target', 'coolingTarget',
        'cooling_target', 'coolTemp', 'cool_temp', 'targetCool', 'target_cool',
        'coolingTargetTemp', 'cooling_target_temp'
      ];
      var heatKeys = [
        'heat', 'heating', 'heatTarget', 'heat_target', 'heatingTarget',
        'heating_target', 'heatTemp', 'heat_temp', 'targetHeat', 'target_heat',
        'heatingTargetTemp', 'heating_target_temp'
      ];

      if (traitKey === 'targetTemperatureSettings') {
        var targets = payload.targets;
        if (targets && typeof targets === 'object' && !Array.isArray(targets)) {
          add('cool', pickFinite(targets, coolKeys));
          add('heat', pickFinite(targets, heatKeys));
        }
        add('cool', pickFinite(payload, coolKeys));
        add('heat', pickFinite(payload, heatKeys));
        if (pairs.length === 0) {
          add('target', pickFinite(payload, [
            'targetTemperature', 'target_temperature', 'targetTemp',
            'target_temp', 'temperature', 'target'
          ]));
        }
      } else if (traitKey === 'ecoModeSettings') {
        var ecoSettings = utils.normalizeEcoSettings(payload);
        if (!ecoSettings.available) {
          ecoSettings = utils.normalizeEcoSettings(descriptor);
        }
        var ecoCool = ecoSettings.ecoCoolTemp !== null
          ? ecoSettings.ecoCoolTemp : ecoSettings.configuredCoolTemp;
        var ecoHeat = ecoSettings.ecoHeatTemp !== null
          ? ecoSettings.ecoHeatTemp : ecoSettings.configuredHeatTemp;
        add('eco_cool_temp', ecoCool);
        add('eco_heat_temp', ecoHeat);
      } else if (traitKey === 'ecoModeState') {
        var stateSettings = utils.normalizeEcoSettings(payload);
        if (!stateSettings.available) {
          stateSettings = utils.normalizeEcoSettings(descriptor);
        }
        var stateCool = stateSettings.ecoCoolTemp !== null
          ? stateSettings.ecoCoolTemp : stateSettings.configuredCoolTemp;
        var stateHeat = stateSettings.ecoHeatTemp !== null
          ? stateSettings.ecoHeatTemp : stateSettings.configuredHeatTemp;
        add('eco_cool_temp', stateCool);
        add('eco_heat_temp', stateHeat);
      } else if (traitKey === 'scheduleHoldSettings' || traitKey === 'scheduleHold') {
        var holdKeys = [
          'holdTarget', 'hold_target', 'target', 'holdTemperature',
          'hold_temperature', 'holdTemp', 'hold_temp', 'setpoint',
          'setPoint', 'set_point', 'temperature'
        ];
        var holdValue = pickFinite(payload, holdKeys);
        if (holdValue === null && payload.hold && typeof payload.hold === 'object') {
          holdValue = pickFinite(payload.hold, holdKeys);
        }
        add('hold', holdValue);
      } else if (traitKey === 'setPointScheduleSettings') {
        var schedule = payload.schedule !== undefined ? payload.schedule
          : (payload.weeklySchedule !== undefined ? payload.weeklySchedule
            : (payload.scheduleSettings !== undefined ? payload.scheduleSettings : null));
        if (Array.isArray(schedule)) {
          var foundCool = false;
          var foundHeat = false;
          for (var si = 0; si < schedule.length; si++) {
            var item = schedule[si];
            if (!item || typeof item !== 'object') continue;
            if (!foundCool) {
              var itemCool = pickFinite(item, coolKeys);
              if (itemCool !== null) {
                add('schedule_cool', itemCool);
                foundCool = true;
              }
            }
            if (!foundHeat) {
              var itemHeat = pickFinite(item, heatKeys);
              if (itemHeat !== null) {
                add('schedule_heat', itemHeat);
                foundHeat = true;
              }
            }
            if (foundCool && foundHeat) break;
          }
        } else {
          var scheduleObj = (schedule && typeof schedule === 'object' && !Array.isArray(schedule))
            ? schedule : payload;
          add('schedule_cool', pickFinite(scheduleObj, coolKeys));
          add('schedule_heat', pickFinite(scheduleObj, heatKeys));
        }
      }

      return uniquePairs(pairs);
    }

    for (var di = 0; di < descriptors.length; di++) {
      var descriptor = descriptors[di];
      if (!descriptorIsUsable(descriptor)) continue;
      var descriptorMs = (typeof descriptor.timestampMs === 'number' &&
        isFinite(descriptor.timestampMs)) ? descriptor.timestampMs : null;
      if (descriptorMs === null) continue;
      if (!inRange(descriptorMs)) continue;
      var pairs = traitSetpointPairs(descriptor);
      if (pairs.length === 0) continue;
      var actor = descriptor.actor !== undefined ? descriptor.actor : null;
      var actorLabel = (typeof descriptor.actorLabel === 'string' && descriptor.actorLabel)
        ? descriptor.actorLabel : 'Unknown';
      var method = descriptor.method !== undefined ? descriptor.method
        : ((typeof actor === 'string' && actor) ? actor : null);
      for (var pi = 0; pi < pairs.length; pi++) {
        pushRow({
          timestampMs: descriptorMs,
          field: pairs[pi].field,
          from: null,
          to: pairs[pi].value,
          delta: null,
          source: 'trait snapshot',
          provenance: 'trait_snapshot_latest',
          provenanceLabel: labelFor('trait_snapshot_latest', 'trait snapshot (latest)'),
          derivedFrom: 'trait snapshot',
          actor: actor,
          actorLabel: actorLabel,
          method: method
        });
      }
    }

    // ---- Shared marker helpers ------------------------------------
    function reasonKey(raw) {
      if (typeof raw !== 'string' || !raw) return '';
      var key = raw.toUpperCase();
      var prefix = 'ECO_MODE_CHANGE_REASON_';
      if (key.indexOf(prefix) === 0) key = key.slice(prefix.length);
      return key.replace(/[^A-Z0-9]+/g, '');
    }

    var APP_MARKER_RE = /(?:app|notification|mobile)/i;

    function markerStrings(obj) {
      var out = [];
      if (!obj || typeof obj !== 'object') return out;
      var keys = [
        'source', 'origin', 'provenance', 'changeReason', 'change_reason',
        'reason', 'actorMethod', 'actor_method', 'actor', 'method',
        'initiatedBy', 'initiated_by', 'lastUpdatedBy', 'last_updated_by',
        'ecoReason', 'eco_reason', 'notification', 'notificationType'
      ];
      for (var i = 0; i < keys.length; i++) {
        var v = obj[keys[i]];
        if (typeof v === 'string' && v) {
          out.push(v);
        } else if (v && typeof v === 'object' && !Array.isArray(v)) {
          var nestedKeys = ['method', 'methodLabel', 'label', 'source', 'origin', 'type'];
          for (var j = 0; j < nestedKeys.length; j++) {
            var nv = v[nestedKeys[j]];
            if (typeof nv === 'string' && nv) out.push(nv);
          }
        }
      }
      return out;
    }

    function hasAppMarker(obj) {
      var strings = markerStrings(obj);
      for (var i = 0; i < strings.length; i++) {
        if (APP_MARKER_RE.test(strings[i])) return true;
      }
      return false;
    }

    function stateString(obj, fallback) {
      if (obj && typeof obj === 'object') {
        var keys = [
          'structureMode', 'structure_mode', 'mode', 'state', 'ecoState',
          'eco_state', 'awayState', 'away_state', 'status'
        ];
        for (var i = 0; i < keys.length; i++) {
          var v = obj[keys[i]];
          if (typeof v === 'string' && v.trim()) return v;
        }
      }
      return fallback;
    }

    // ---- 2. Utility / seasonal savings rows -----------------------
    var presenceEvents = Array.isArray(opts.presenceEvents) ? opts.presenceEvents : [];

    function isUtilityReason(rawReason, ev) {
      if (hasAppMarker(ev)) return false;
      var key = reasonKey(rawReason);
      if (key) {
        if (key.indexOf('UTILITY') !== -1 || key.indexOf('SEASONAL') !== -1 ||
            key.indexOf('SAVINGS') !== -1 || key.indexOf('SAVING') !== -1) {
          return true;
        }
        if (key.indexOf('ECO') !== -1 || key.indexOf('AWAY') !== -1) return true;
        if (classifyExactAwayReason(rawReason) !== 'unclassified') return true;
        return false;
      }
      var sourceStrings = markerStrings(ev);
      for (var i = 0; i < sourceStrings.length; i++) {
        var lower = String(sourceStrings[i]).toLowerCase();
        if (/(?:utility|seasonal|saving|eco|away)/.test(lower)) return true;
      }
      return false;
    }

    for (var ui = 0; ui < presenceEvents.length; ui++) {
      var utilityEvent = presenceEvents[ui];
      if (!utilityEvent || typeof utilityEvent !== 'object') continue;
      var utilityMs = eventTimestampMs(utilityEvent);
      if (utilityMs === null) continue;
      var rawReason = firstNonNull(utilityEvent, [
        'changeReason', 'change_reason', 'reason', 'ecoReason', 'eco_reason'
      ]);
      if (!isUtilityReason(rawReason, utilityEvent)) continue;
      var awayState = stateString(utilityEvent, null);
      if (awayState === null) {
        var rKey = reasonKey(rawReason);
        if (classifyExactAwayReason(rawReason) !== 'unclassified' ||
            rKey.indexOf('AWAY') !== -1) {
          awayState = 'away';
        } else {
          awayState = 'eco';
        }
      }
      pushRow({
        timestampMs: utilityMs,
        field: 'eco_state',
        from: null,
        to: awayState,
        delta: null,
        source: 'eco/away',
        provenance: 'utility_seasonal_savings',
        provenanceLabel: labelFor('utility_seasonal_savings', 'utility/seasonal savings'),
        derivedFrom: 'utility/seasonal savings'
      });
    }

    // ---- 3. App notification rows ---------------------------------
    function recordField(record, stateValue) {
      var fieldKeys = ['field', 'metric', 'setpointField', 'setpoint_field'];
      for (var i = 0; i < fieldKeys.length; i++) {
        var v = record[fieldKeys[i]];
        if (typeof v === 'string' && v) return v;
      }
      if (stateValue !== null) return 'eco_state';
      return 'app_notification';
    }

    function recordDelta(from, to) {
      if (typeof from === 'number' && isFinite(from) &&
          typeof to === 'number' && isFinite(to)) {
        return to - from;
      }
      return null;
    }

    function pushAppRow(obj, ms, fieldOverride, sourceLabel) {
      var stateValue = stateString(obj, null);
      var field = fieldOverride || recordField(obj, stateValue);
      var fromVal = firstNonNull(obj, ['from', 'previous', 'prev', 'oldValue', 'old_value']);
      var toVal = firstNonNull(obj, [
        'to', 'next', 'value', 'newValue', 'new_value', 'setpoint',
        'target', 'temperature'
      ]);
      if (toVal === null && stateValue !== null) toVal = stateValue;
      var delta = recordDelta(fromVal, toVal);
      var actorField = firstNonNull(obj, ['actor', 'actorMethod', 'actor_method', 'method']);
      var actor = null;
      var method = null;
      if (actorField && typeof actorField === 'object') {
        method = firstNonNull(actorField, ['method']);
        actor = (typeof method === 'string' && method) ? method : null;
      } else if (typeof actorField === 'string' && actorField) {
        actor = actorField;
        method = actorField;
      }
      var actorLabel = null;
      if (typeof obj.actorLabel === 'string' && obj.actorLabel) {
        actorLabel = obj.actorLabel;
      } else if (typeof method === 'string' && method) {
        actorLabel = utils.normalizeActorMethodLabel(method);
      }
      var partial = {
        timestampMs: ms,
        field: field,
        from: fromVal !== undefined ? fromVal : null,
        to: toVal !== undefined ? toVal : null,
        delta: delta,
        source: sourceLabel,
        provenance: 'app_notification',
        provenanceLabel: labelFor('app_notification', 'app notification'),
        derivedFrom: 'app notification'
      };
      if (actor !== null) {
        partial.actor = actor;
        partial.method = method;
      }
      if (actorLabel !== null) partial.actorLabel = actorLabel;
      pushRow(partial);
    }

    for (var ai = 0; ai < presenceEvents.length; ai++) {
      var appEvent = presenceEvents[ai];
      if (!appEvent || typeof appEvent !== 'object') continue;
      if (!hasAppMarker(appEvent)) continue;
      var appEventMs = eventTimestampMs(appEvent);
      if (appEventMs === null) continue;
      pushAppRow(appEvent, appEventMs, null, 'app notification');
    }

    var records = Array.isArray(opts.records) ? opts.records : [];
    for (var ri = 0; ri < records.length; ri++) {
      var record = records[ri];
      if (!record || typeof record !== 'object') continue;
      if (!hasAppMarker(record)) continue;
      var recordMs = eventTimestampMs(record);
      if (recordMs === null) continue;
      pushAppRow(record, recordMs, null, 'app notification');
    }

    rows.sort(function (a, b) {
      if (a.timestampMs === b.timestampMs) return 0;
      return a.timestampMs - b.timestampMs;
    });
    return rows;
  };

  // -----------------------------------------------------------------
  // buildRuntimeChartEventMarkers: pure helper that emits the five event
  // families required by the runtime chart (schedule hold, utility/seasonal
  // savings, Eco mode snapshot, preconditioning snapshot and app
  // notification) plus one shared legend map. Trait-context families are
  // latest-snapshot markers that keep their exact recorded timestamp (never
  // re-timestamped or spread across the range); app notifications are
  // derived from the same source buildProvenanceEventRows uses. Never
  // mutates its inputs and never throws.
  //
  // options = { rangeStart, rangeEnd }
  // -----------------------------------------------------------------
  utils.buildRuntimeChartEventMarkers = function (extras, traitContext, options) {
    var families = [
      { kind: 'schedule_hold', label: 'Schedule hold' },
      { kind: 'utility_seasonal_savings', label: 'Utility/seasonal savings' },
      { kind: 'eco_snapshot', label: 'Eco mode snapshot' },
      { kind: 'preconditioning_snapshot', label: 'Preconditioning snapshot' },
      { kind: 'app_notification', label: 'App notification' }
    ];
    var legendEntries = [];
    for (var fi = 0; fi < families.length; fi++) {
      legendEntries.push({ kind: families[fi].kind, label: families[fi].label });
    }
    var result = { markers: [], legend: { entries: legendEntries } };

    var extrasObj = (extras && typeof extras === 'object' && !Array.isArray(extras))
      ? extras : {};
    var context = (traitContext && typeof traitContext === 'object' && !Array.isArray(traitContext))
      ? traitContext : {};
    var opts = (options && typeof options === 'object' && !Array.isArray(options))
      ? options : {};
    var labels = utils.PROVENANCE_LABELS || {};
    var snapshotProvenance = (typeof labels.trait_snapshot_latest === 'string' && labels.trait_snapshot_latest)
      ? labels.trait_snapshot_latest : 'trait snapshot (latest)';
    var startMs = normalizeTimestampMs(opts.rangeStart);
    var endMs = normalizeTimestampMs(opts.rangeEnd);

    function inRange(ms) {
      if (typeof ms !== 'number' || !isFinite(ms)) return false;
      if (startMs !== null && ms < startMs) return false;
      if (endMs !== null && ms > endMs) return false;
      return true;
    }

    function toIso(ms) {
      try {
        return new Date(ms).toISOString();
      } catch (err) {
        return String(ms);
      }
    }

    function entryAcceptable(entry) {
      return !!entry && typeof entry === 'object' && !Array.isArray(entry) &&
        entry.available !== false && entry.stale !== true;
    }

    function entryTimeMs(entry) {
      if (!entry || typeof entry !== 'object') return null;
      var direct = normalizeTimestampMs(entry.timestampMs);
      if (direct !== null) return direct;
      var keys = ['timeOfAction', 'time_of_action', 'timestamp', 'timestampIso',
        'timestamp_iso', 'lastUpdateTime', 'last_update_time', 'logTime', 'log_time'];
      for (var i = 0; i < keys.length; i++) {
        var ms = normalizeTimestampMs(entry[keys[i]]);
        if (ms !== null) return ms;
      }
      return null;
    }

    function entryActor(entry) {
      if (!entry || typeof entry !== 'object') return null;
      if (typeof entry.actor === 'string' && entry.actor) return entry.actor;
      if (entry.actor && typeof entry.actor === 'object') {
        if (typeof entry.actor.method === 'string' && entry.actor.method) return entry.actor.method;
      }
      var keys = ['initiatedBy', 'initiated_by', 'lastUpdatedBy', 'last_updated_by', 'method'];
      for (var i = 0; i < keys.length; i++) {
        if (typeof entry[keys[i]] === 'string' && entry[keys[i]]) return entry[keys[i]];
      }
      if (typeof entry.actorLabel === 'string' && entry.actorLabel) return entry.actorLabel;
      return null;
    }

    function pushMarker(kind, label, ms, provenance, source, actor) {
      if (typeof ms !== 'number' || !isFinite(ms)) return;
      if (!inRange(ms)) return;
      result.markers.push({
        kind: kind,
        label: label,
        timestampMs: ms,
        timestamp: toIso(ms),
        provenance: provenance,
        source: source,
        actor: actor !== undefined ? actor : null
      });
    }

    function pushSnapshotMarker(kind, familyLabel, entry) {
      if (!entryAcceptable(entry)) return;
      var ms = entryTimeMs(entry);
      if (ms === null) return;
      pushMarker(kind, familyLabel + ' (latest snapshot)', ms,
        snapshotProvenance, 'latest snapshot', entryActor(entry));
    }

    try {
      // 1) Schedule hold snapshot (hold or scheduleHold entry).
      var holdEntry = context.hold || context.scheduleHold;
      pushSnapshotMarker('schedule_hold', 'Schedule hold', holdEntry);

      // 2) Utility/seasonal savings snapshot.
      var utilityEntry = context.utilitySavings || context.seasonalSavings;
      pushSnapshotMarker('utility_seasonal_savings', 'Utility/seasonal savings', utilityEntry);

      // 3) Eco mode snapshot via the same explicit derivation path used by
      // buildTraitChartOverlays.
      var ecoOverlay = null;
      try {
        if (typeof utils.buildTraitChartOverlays === 'function') {
          var overlays = utils.buildTraitChartOverlays(context, {
            rangeStart: opts.rangeStart,
            rangeEnd: opts.rangeEnd
          });
          if (overlays && overlays.ecoOverlay && typeof overlays.ecoOverlay === 'object') {
            ecoOverlay = overlays.ecoOverlay;
          }
        }
      } catch (err) {
        ecoOverlay = null;
      }
      if (ecoOverlay) {
        var ecoMs = normalizeTimestampMs(ecoOverlay.timestampMs);
        if (ecoMs === null) {
          var ecoEntry = context.eco || context.ecoSettings;
          ecoMs = entryTimeMs(ecoEntry);
        }
        if (ecoMs !== null) {
          var ecoEntryForActor = context.eco || context.ecoSettings;
          var ecoActor = entryActor(ecoEntryForActor);
          if (ecoActor === null && typeof ecoOverlay.actorLabel === 'string' &&
              ecoOverlay.actorLabel && ecoOverlay.actorLabel !== 'Unknown') {
            ecoActor = ecoOverlay.actorLabel;
          }
          pushMarker('eco_snapshot', 'Eco mode snapshot (latest snapshot)', ecoMs,
            snapshotProvenance, 'latest snapshot', ecoActor);
        }
      } else {
        var fallbackEco = context.eco || context.ecoSettings;
        pushSnapshotMarker('eco_snapshot', 'Eco mode snapshot', fallbackEco);
      }

      // 4) Preconditioning snapshot.
      pushSnapshotMarker('preconditioning_snapshot', 'Preconditioning snapshot',
        context.preconditioning);

      // 5) App notifications derived from the same source
      // buildProvenanceEventRows uses for app_notification rows.
      if (typeof utils.buildProvenanceEventRows === 'function') {
        var presenceEvents = Array.isArray(extrasObj.presenceEvents)
          ? extrasObj.presenceEvents
          : (Array.isArray(opts.presenceEvents) ? opts.presenceEvents : []);
        var records = Array.isArray(extrasObj.records)
          ? extrasObj.records
          : (Array.isArray(opts.records) ? opts.records : []);
        var provenanceRows = [];
        try {
          provenanceRows = utils.buildProvenanceEventRows({
            presenceEvents: presenceEvents,
            records: records,
            rangeStart: opts.rangeStart,
            rangeEnd: opts.rangeEnd
          }) || [];
        } catch (err) {
          provenanceRows = [];
        }
        for (var ri = 0; ri < provenanceRows.length; ri++) {
          var row = provenanceRows[ri];
          if (!row || typeof row !== 'object') continue;
          if (row.provenance !== 'app_notification') continue;
          var rowMs = normalizeTimestampMs(row.timestampMs);
          if (rowMs === null) continue;
          var rowActor = (row.actor !== undefined && row.actor !== null)
            ? row.actor
            : ((typeof row.actorLabel === 'string' && row.actorLabel) ? row.actorLabel : null);
          var appProvenance = (typeof labels.app_notification === 'string' && labels.app_notification)
            ? labels.app_notification : 'app notification';
          pushMarker('app_notification', 'App notification', rowMs,
            appProvenance,
            (typeof row.source === 'string' && row.source) ? row.source : 'app notification',
            rowActor);
        }
      }

      // 5b) Imported message-center notifications. Each entry is emitted at
      // its recorded timestamp (never re-timestamped or spread across the
      // range); out-of-range, missing-timestamp and non-finite entries drop.
      var notificationLists = [];
      if (Array.isArray(extrasObj.messageCenterNotifications)) {
        notificationLists.push(extrasObj.messageCenterNotifications);
      }
      if (Array.isArray(opts.messageCenterNotifications) &&
          opts.messageCenterNotifications !== extrasObj.messageCenterNotifications) {
        notificationLists.push(opts.messageCenterNotifications);
      }
      for (var ni = 0; ni < notificationLists.length; ni++) {
        var notifications = notificationLists[ni];
        for (var nj = 0; nj < notifications.length; nj++) {
          var notification = notifications[nj];
          if (!notification || typeof notification !== 'object' || Array.isArray(notification)) continue;
          var notificationMs = normalizeTimestampMs(notification.timestampMs);
          if (notificationMs === null) notificationMs = normalizeTimestampMs(notification.timestamp);
          if (notificationMs === null) continue;
          var notificationLabel = '';
          if (typeof notification.title === 'string' && notification.title.trim()) {
            notificationLabel = notification.title.trim();
          } else if (typeof notification.text === 'string' && notification.text.trim()) {
            notificationLabel = notification.text.trim();
          }
          if (!notificationLabel) notificationLabel = 'App notification';
          var notificationActor = entryActor(notification);
          if (notificationActor === null) {
            var deviceKeys = ['device', 'deviceName', 'device_name', 'actorDevice',
              'actor_device', 'deviceLabel', 'device_label'];
            for (var dk = 0; dk < deviceKeys.length; dk++) {
              var dv = notification[deviceKeys[dk]];
              if (typeof dv === 'string' && dv) {
                notificationActor = dv;
                break;
              }
            }
          }
          pushMarker('app_notification', notificationLabel, notificationMs,
            'app notification', 'message center', notificationActor);
        }
      }
    } catch (err) {
      // Degrade to the well-formed shape built above.
    }

    return result;
  };

  // -----------------------------------------------------------------
  // buildRuntimeChartSnapshotNotes: pure helper returning usable-only
  // latest-snapshot notes for the current equipment, fan, heat pump,
  // emergency heat and power management trait-context entries. Entries are
  // emitted only when available === true && stale !== true; unavailable or
  // stale entries are omitted, never fabricated and never turned into a
  // historical time series. Never throws and never mutates its input.
  // -----------------------------------------------------------------
  utils.buildRuntimeChartSnapshotNotes = function (traitContext) {
    var notes = [];
    var context = (traitContext && typeof traitContext === 'object' && !Array.isArray(traitContext))
      ? traitContext : {};
    var ps = (context.presenceStatus && typeof context.presenceStatus === 'object' &&
      !Array.isArray(context.presenceStatus)) ? context.presenceStatus : {};

    function entryIsUsable(entry) {
      return !!entry && typeof entry === 'object' && !Array.isArray(entry) &&
        entry.available === true && entry.stale !== true;
    }

    function firstUsable(candidates) {
      for (var i = 0; i < candidates.length; i++) {
        if (entryIsUsable(candidates[i])) return candidates[i];
      }
      return null;
    }

    function valueText(value) {
      if (value === undefined || value === null) return null;
      if (typeof value === 'boolean' || typeof value === 'number') return String(value);
      if (typeof value === 'string') return value.trim() ? value : null;
      if (typeof value === 'object') {
        try {
          var json = JSON.stringify(value);
          if (!json || json === '{}' || json === '[]' || json === 'null') return null;
          return json;
        } catch (err) {
          return null;
        }
      }
      return null;
    }

    var reserved = {
      available: true, stale: true, timestampMs: true, timestampIso: true,
      source: true, provenance: true, actor: true, actorLabel: true,
      traitKey: true, inRange: true, payload: true, label: true
    };

    function summarizeEntry(entry, preferredKeys) {
      var parts = [];
      var seen = Object.create(null);
      var payload = (entry.payload && typeof entry.payload === 'object' &&
        !Array.isArray(entry.payload)) ? entry.payload : null;

      function add(key) {
        if (seen[key]) return;
        var val = entry[key];
        if (val === undefined && payload) val = payload[key];
        var text = valueText(val);
        if (text === null) return;
        seen[key] = true;
        parts.push(key + ': ' + text);
      }

      for (var i = 0; i < preferredKeys.length; i++) add(preferredKeys[i]);
      if (parts.length === 0) {
        var keys = Object.keys(entry);
        for (var k = 0; k < keys.length; k++) {
          if (reserved[keys[k]]) continue;
          var v = entry[keys[k]];
          if (v && typeof v === 'object') continue;
          add(keys[k]);
        }
      }
      if (parts.length === 0 && payload) {
        var pkeys = Object.keys(payload);
        for (var p = 0; p < pkeys.length; p++) {
          if (reserved[pkeys[p]]) continue;
          var pv = payload[pkeys[p]];
          if (pv && typeof pv === 'object') continue;
          var pt = valueText(pv);
          if (pt === null) continue;
          parts.push(pkeys[p] + ': ' + pt);
        }
      }
      return parts.join(', ');
    }

    function pushNote(key, label, entry, preferredKeys) {
      if (!entryIsUsable(entry)) return;
      var summary = summarizeEntry(entry, preferredKeys);
      var text = label + ' (latest snapshot)' + (summary ? ': ' + summary : '');
      notes.push({
        key: key,
        label: label,
        text: text,
        source: 'latest snapshot',
        provenance: 'latest snapshot'
      });
    }

    try {
      pushNote('equipment', 'Equipment', firstUsable([
        context.equipmentSettings, context.equipment, ps.equipmentSettings, ps.equipment
      ]), ['equipmentType', 'equipment_type', 'type', 'capabilities', 'components',
        'features', 'status', 'state']);

      pushNote('fan', 'Fan', firstUsable([
        context.fan, context.fanControl, context.fanControlSettings,
        ps.fan, ps.fanControl, ps.fanControlSettings
      ]), ['state', 'status', 'mode', 'fanMode', 'fan_mode', 'speed', 'timer',
        'timerStatus', 'enabled', 'statusLabel']);

      pushNote('heatPump', 'Heat pump', firstUsable([
        context.heatPump, context.heatPumpControl, context.heatPumpControlSettings,
        ps.heatPump, ps.heatPumpControl, ps.heatPumpControlSettings
      ]), ['state', 'status', 'mode', 'heatPumpState', 'heat_pump_state',
        'enabled', 'statusLabel']);

      pushNote('emergencyHeat', 'Emergency heat', firstUsable([
        context.emergencyHeatSettings, context.emergencyHeat,
        ps.emergencyHeatSettings, ps.emergencyHeat
      ]), ['enabled', 'state', 'status', 'statusLabel']);

      pushNote('powerManagement', 'Power management', firstUsable([
        context.powerManagementSettings, context.powerManagement,
        ps.powerManagementSettings, ps.powerManagement
      ]), ['peakDemandEnabled', 'peak_demand_enabled', 'enabled', 'peakDemand',
        'peak_demand', 'demandResponse', 'state', 'status', 'statusLabel']);
    } catch (err) {
      return notes;
    }

    return notes;
  };

  if (typeof globalThis !== 'undefined') {
    globalThis.PresenceUtils = utils;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = utils;
  }
})();
