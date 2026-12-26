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

  if (typeof globalThis !== 'undefined') {
    globalThis.PresenceUtils = utils;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = utils;
  }
})();
