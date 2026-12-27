(function (globalScope) {
    /**
     * @typedef {Object} HvacRecord
     * @property {Date|string} timestamp
     * @property {number|null|undefined} indoor_temp
     * @property {number|null|undefined} outdoor_temp
     * @property {number|null|undefined} indoor_humidity
     * @property {number|null|undefined} outdoor_humidity
     * @property {number|null|undefined} cooling_time
     * @property {number|null|undefined} heating_time
     * @property {number|null|undefined} cooling_target
     * @property {number|null|undefined} heating_target
     */

    const DEFAULT_GAP_TOLERANCE_MINUTES = 35;
    const DEFAULT_PRESENCE_INTERVAL_MS = 900000;
    const DEFAULT_SETPOINT_MIN_DELTA = 0.5;

    /**
     * Resolve the canonical presence helpers. Browser script order loads
     * presenceUtils.js before this file, so prefer globalScope.PresenceUtils;
     * in Node fall back to a lazy require (presenceUtils.js lives at the repo
     * root). Degrades to null only if the module genuinely cannot be loaded —
     * never throws.
     */
    let cachedPresenceUtils;
    let presenceUtilsResolved = false;

    function resolvePresenceUtils() {
        if (presenceUtilsResolved) {
            return cachedPresenceUtils;
        }
        presenceUtilsResolved = true;
        if (globalScope && globalScope.PresenceUtils) {
            cachedPresenceUtils = globalScope.PresenceUtils;
            return cachedPresenceUtils;
        }
        try {
            cachedPresenceUtils = require('../../presenceUtils');
        } catch (error) {
            cachedPresenceUtils = null;
        }
        return cachedPresenceUtils;
    }

    function emptyPresenceBreakdown() {
        return {
            homeHours: 0,
            autoAwayHours: 0,
            manualAwayHours: 0,
            awayEpisodeCount: 0,
            avgAwayEpisodeMinutes: null,
            longestAwayEpisodeMinutes: null,
            awayHeatingSetpoint: null,
            awayCoolingSetpoint: null,
            homePercentOfTime: null
        };
    }

    function emptySetpointChanges(minDelta) {
        return {
            manualOverrideCount: 0,
            scheduledCount: 0,
            awayTransitionCount: 0,
            gradualCount: 0,
            modeCount: 0,
            totalCount: 0,
            // Threshold applied to target deltas, in the record's native
            // temperature unit (unconverted).
            minDelta
        };
    }

    /**
     * Coerce a raw value to a finite number, returning null for missing or
     * non-numeric values. Unlike Number(value), this treats null/undefined/''
     * (and booleans) as absent rather than coercing them to 0, so a missing
     * away setpoint is reported as null instead of a bogus 0°.
     */
    function toFiniteNumber(value) {
        if (value == null || value === '' || value === true || value === false) {
            return null;
        }
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    }

    /**
     * Presence breakdown over the windowed records, derived with the canonical
     * PresenceUtils helpers (buildPresenceSpans + presenceStateFromRecord).
     */
    function buildPresenceBreakdown(records, options = {}) {
        const presenceUtils = resolvePresenceUtils();
        if (!presenceUtils || typeof presenceUtils.buildPresenceSpans !== 'function') {
            return emptyPresenceBreakdown();
        }

        const defaultIntervalMs = Number.isFinite(options.defaultIntervalMs)
            ? options.defaultIntervalMs
            : DEFAULT_PRESENCE_INTERVAL_MS;
        const spans = presenceUtils.buildPresenceSpans(records, { defaultIntervalMs });

        let homeMs = 0;
        let autoAwayMs = 0;
        let manualAwayMs = 0;
        const awayEpisodeMinutes = [];

        spans.forEach(span => {
            const durationMs = Math.max(0, span.endMs - span.startMs);
            if (span.state === 'home') {
                homeMs += durationMs;
            } else {
                // auto-away / manual-away (any non-home state counts as away)
                if (span.state === 'auto-away') {
                    autoAwayMs += durationMs;
                } else if (span.state === 'manual-away') {
                    manualAwayMs += durationMs;
                }
                awayEpisodeMinutes.push(durationMs / 60000);
            }
        });

        const totalMs = homeMs + autoAwayMs + manualAwayMs;
        const toHours = ms => ms / 3600000;

        // Away setpoints: first finite away_heating_temp / away_cooling_temp
        // found on the windowed records (null when absent). Two ordered passes
        // share the single toFiniteNumber helper: the first pass only considers
        // non-home records so genuine away-record values always win, and the
        // second pass fills any still-missing field from home records (which
        // may carry the configured Eco targets) before giving up with null.
        let awayHeatingSetpoint = null;
        let awayCoolingSetpoint = null;

        // Pass 1: away (non-home) records only.
        for (let i = 0; i < records.length; i += 1) {
            if (presenceUtils.presenceStateFromRecord(records[i]) === 'home') {
                continue;
            }
            if (awayHeatingSetpoint === null) {
                const heating = toFiniteNumber(records[i].away_heating_temp);
                if (heating !== null) {
                    awayHeatingSetpoint = heating;
                }
            }
            if (awayCoolingSetpoint === null) {
                const cooling = toFiniteNumber(records[i].away_cooling_temp);
                if (cooling !== null) {
                    awayCoolingSetpoint = cooling;
                }
            }
            if (awayHeatingSetpoint !== null && awayCoolingSetpoint !== null) {
                break;
            }
        }

        // Pass 2: fallback for fields still missing, including home records.
        if (awayHeatingSetpoint === null || awayCoolingSetpoint === null) {
            for (let i = 0; i < records.length; i += 1) {
                if (awayHeatingSetpoint === null) {
                    const heating = toFiniteNumber(records[i].away_heating_temp);
                    if (heating !== null) {
                        awayHeatingSetpoint = heating;
                    }
                }
                if (awayCoolingSetpoint === null) {
                    const cooling = toFiniteNumber(records[i].away_cooling_temp);
                    if (cooling !== null) {
                        awayCoolingSetpoint = cooling;
                    }
                }
                if (awayHeatingSetpoint !== null && awayCoolingSetpoint !== null) {
                    break;
                }
            }
        }

        return {
            homeHours: round(toHours(homeMs)),
            autoAwayHours: round(toHours(autoAwayMs)),
            manualAwayHours: round(toHours(manualAwayMs)),
            awayEpisodeCount: awayEpisodeMinutes.length,
            avgAwayEpisodeMinutes: awayEpisodeMinutes.length
                ? round(average(awayEpisodeMinutes))
                : null,
            longestAwayEpisodeMinutes: awayEpisodeMinutes.length
                ? round(Math.max(...awayEpisodeMinutes))
                : null,
            awayHeatingSetpoint,
            awayCoolingSetpoint,
            homePercentOfTime: totalMs > 0 ? round((homeMs / totalMs) * 100) : null
        };
    }

    /**
     * Setpoint-change counts derived with the canonical
     * PresenceUtils.deriveSetpointEvents classification (which already prefers
     * away counters over schedule comparison and treats null<->number target
     * changes as mode changes). minDelta is in the record's native temperature
     * unit (unconverted).
     */
    function buildSetpointChanges(records, options = {}) {
        const minDelta = Number.isFinite(options.setpointMinDelta)
            ? options.setpointMinDelta
            : DEFAULT_SETPOINT_MIN_DELTA;
        const presenceUtils = resolvePresenceUtils();
        if (!presenceUtils || typeof presenceUtils.deriveSetpointEvents !== 'function') {
            return emptySetpointChanges(minDelta);
        }

        const events = presenceUtils.deriveSetpointEvents(records, { minDelta });
        const counts = {
            manual: 0,
            scheduled: 0,
            away: 0,
            gradual: 0,
            mode: 0
        };

        events.forEach(event => {
            if (Object.prototype.hasOwnProperty.call(counts, event.source)) {
                counts[event.source] += 1;
            }
        });

        return {
            manualOverrideCount: counts.manual,
            scheduledCount: counts.scheduled,
            awayTransitionCount: counts.away,
            gradualCount: counts.gradual,
            modeCount: counts.mode,
            totalCount: events.length,
            minDelta
        };
    }

    function toFiniteNumbers(values) {
        // Exclude null/undefined/'' explicitly: Number(null) and Number('')
        // both coerce to 0 (a finite value), which would silently count
        // missing readings as 0° and corrupt min/average metrics. Missing
        // outdoor_temp in particular is very common in Nest exports.
        return values
            .filter(value => value != null && value !== '')
            .map(Number)
            .filter(value => Number.isFinite(value));
    }

    function average(values) {
        if (!values.length) return null;
        return values.reduce((sum, value) => sum + value, 0) / values.length;
    }

    function round(value) {
        return value == null ? null : Math.round(value * 100) / 100;
    }

    function minutesBetween(previous, current) {
        const previousTime = new Date(previous.timestamp).getTime();
        const currentTime = new Date(current.timestamp).getTime();
        return (currentTime - previousTime) / 60000;
    }

    /**
     * Builds a list of contiguous run cycles (in minutes) for the given mode.
     * A cycle ends when an idle interval is seen OR when there is a data gap
     * larger than gapToleranceMinutes (so missing data does not merge cycles).
     */
    function getCycleDurations(records, mode, gapToleranceMinutes) {
        const durations = [];
        let currentSeconds = 0;

        records.forEach((record, index) => {
            const seconds = Number(record[`${mode}_time`] || 0);
            const gapMinutes = index > 0 ? minutesBetween(records[index - 1], record) : 0;

            if (currentSeconds > 0 && gapMinutes > gapToleranceMinutes) {
                durations.push(currentSeconds / 60);
                currentSeconds = 0;
            }

            if (seconds > 0) {
                currentSeconds += seconds;
            } else if (currentSeconds > 0) {
                durations.push(currentSeconds / 60);
                currentSeconds = 0;
            }
        });

        if (currentSeconds > 0) {
            durations.push(currentSeconds / 60);
        }

        return durations;
    }

    /**
     * Per-hour indoor temperature change while a mode is actively running.
     * Returns signed rates plus a count of intervals where the temperature
     * moved the "wrong" way (e.g. cooling ran but the room got warmer), which
     * is a key signal of a struggling system.
     */
    function getActiveTemperatureRates(records, mode, gapToleranceMinutes) {
        const signedRates = [];
        let counterproductiveIntervals = 0;

        for (let index = 1; index < records.length; index += 1) {
            const previous = records[index - 1];
            const current = records[index];
            const previousIndoor = Number(previous.indoor_temp);
            const currentIndoor = Number(current.indoor_temp);

            if (!Number.isFinite(previousIndoor) || !Number.isFinite(currentIndoor)) {
                continue;
            }

            const minutes = minutesBetween(previous, current);
            const hours = minutes / 60;

            if (!Number.isFinite(hours) || hours <= 0 || minutes > gapToleranceMinutes) {
                continue;
            }

            const seconds = Number(current[`${mode}_time`] || 0);
            if (seconds <= 0) {
                continue;
            }

            const ratePerHour = (currentIndoor - previousIndoor) / hours;
            signedRates.push(ratePerHour);

            if (mode === 'cooling' && currentIndoor > previousIndoor) {
                counterproductiveIntervals += 1;
            }
            if (mode === 'heating' && currentIndoor < previousIndoor) {
                counterproductiveIntervals += 1;
            }
        }

        return { signedRates, counterproductiveIntervals };
    }

    function setpointStats(records, mode) {
        const deviations = [];
        const targets = [];

        records.forEach(record => {
            const seconds = Number(record[`${mode}_time`] || 0);
            const target = Number(record[`${mode}_target`]);
            const indoor = Number(record.indoor_temp);
            if (seconds > 0 && Number.isFinite(target)) {
                targets.push(target);
                if (Number.isFinite(indoor)) {
                    deviations.push(indoor - target);
                }
            }
        });

        return {
            avgTarget: round(average(targets)),
            avgIndoorMinusTarget: round(average(deviations))
        };
    }

    /**
     * Null-aware setpoint stats for one presence bucket: same runtime math and
     * rounding as setpointStats, but missing targets/indoor readings (null,
     * undefined, '' or non-numeric) are excluded instead of being coerced to 0.
     * A target is only counted when it parses finite; a deviation is only
     * contributed when BOTH a finite target and a finite indoor reading exist.
     */
    function presenceSetpointStats(records, mode) {
        const deviations = [];
        const targets = [];

        records.forEach(record => {
            const seconds = Number(record[`${mode}_time`] || 0);
            if (seconds <= 0) {
                return;
            }
            const target = toFiniteNumber(record[`${mode}_target`]);
            if (target === null) {
                return;
            }
            targets.push(target);
            const indoor = toFiniteNumber(record.indoor_temp);
            if (indoor !== null) {
                deviations.push(indoor - target);
            }
        });

        return {
            avgTarget: round(average(targets)),
            avgIndoorMinusTarget: round(average(deviations))
        };
    }

    /**
     * Comfort/efficiency metrics for one presence bucket (home or away).
     * Reuses the same runtime math and rounding as the all-interval aggregates
     * via presenceSetpointStats (null-aware), just partitioned by presence.
     */
    function buildComfortBucket(bucketRecords, intervalSeconds) {
        const coolingSeconds = bucketRecords.reduce((sum, record) => sum + Number(record.cooling_time || 0), 0);
        const heatingSeconds = bucketRecords.reduce((sum, record) => sum + Number(record.heating_time || 0), 0);
        const coolingSetpoint = presenceSetpointStats(bucketRecords, 'cooling');
        const heatingSetpoint = presenceSetpointStats(bucketRecords, 'heating');

        return {
            dataPoints: bucketRecords.length,
            coolingRuntimeHours: round(coolingSeconds / 3600),
            heatingRuntimeHours: round(heatingSeconds / 3600),
            coolingRuntimePercent: intervalSeconds > 0 ? round((coolingSeconds / intervalSeconds) * 100) : null,
            heatingRuntimePercent: intervalSeconds > 0 ? round((heatingSeconds / intervalSeconds) * 100) : null,
            avgCoolingTarget: coolingSetpoint.avgTarget,
            avgHeatingTarget: heatingSetpoint.avgTarget,
            avgIndoorMinusCoolingTarget: coolingSetpoint.avgIndoorMinusTarget,
            avgIndoorMinusHeatingTarget: heatingSetpoint.avgIndoorMinusTarget
        };
    }

    /**
     * Partition windowed records into home vs away buckets using the canonical
     * PresenceUtils.presenceStateFromRecord classification, then compute
     * comfort/efficiency metrics separately for each bucket.
     *
     * Away/Eco intervals deliberately relax the target, so
     * comfortByPresence.home (not the all-interval aggregates) is the
     * authoritative signal for whether the system is failing to reach setpoint.
     *
     * Records lacking away counters classify as 'home' (single-file/demo
     * behavior). Bucket interval seconds come from the presence spans' total
     * duration; falls back to per-record duration when spans are unavailable.
     */
    function buildComfortByPresence(windowedRecords, options = {}) {
        const presenceUtils = resolvePresenceUtils();
        const defaultIntervalMs = Number.isFinite(options.defaultIntervalMs)
            ? options.defaultIntervalMs
            : DEFAULT_PRESENCE_INTERVAL_MS;

        const homeRecords = [];
        const awayRecords = [];
        windowedRecords.forEach(record => {
            if (presenceUtils && typeof presenceUtils.presenceStateFromRecord === 'function') {
                if (presenceUtils.presenceStateFromRecord(record) === 'home') {
                    homeRecords.push(record);
                } else {
                    awayRecords.push(record);
                }
            } else {
                // PresenceUtils unavailable: treat everything as home.
                homeRecords.push(record);
            }
        });

        // Bucket interval seconds from presence spans' total duration.
        let homeIntervalSeconds = 0;
        let awayIntervalSeconds = 0;
        if (presenceUtils && typeof presenceUtils.buildPresenceSpans === 'function') {
            const spans = presenceUtils.buildPresenceSpans(windowedRecords, { defaultIntervalMs });
            spans.forEach(span => {
                const durationSeconds = Math.max(0, span.endMs - span.startMs) / 1000;
                if (span.state === 'home') {
                    homeIntervalSeconds += durationSeconds;
                } else {
                    awayIntervalSeconds += durationSeconds;
                }
            });
        } else {
            // Fallback: per-record duration when spans are unavailable.
            homeRecords.forEach((record, index) => {
                const next = homeRecords[index + 1];
                if (next) {
                    homeIntervalSeconds += minutesBetween(record, next) * 60;
                }
            });
            awayRecords.forEach((record, index) => {
                const next = awayRecords[index + 1];
                if (next) {
                    awayIntervalSeconds += minutesBetween(record, next) * 60;
                }
            });
        }

        return {
            home: buildComfortBucket(homeRecords, homeIntervalSeconds),
            away: buildComfortBucket(awayRecords, awayIntervalSeconds)
        };
    }

    function weekStartKey(timestamp) {
        const date = new Date(timestamp);
        date.setUTCHours(0, 0, 0, 0);
        date.setUTCDate(date.getUTCDate() - date.getUTCDay());
        return date.toISOString().slice(0, 10);
    }

    function monthStartKey(timestamp) {
        const date = new Date(timestamp);
        date.setUTCHours(0, 0, 0, 0);
        date.setUTCDate(1);
        return date.toISOString().slice(0, 10);
    }

    function quarterStartKey(timestamp) {
        const date = new Date(timestamp);
        date.setUTCHours(0, 0, 0, 0);
        const month = date.getUTCMonth();
        const quarterMonth = month - (month % 3);
        date.setUTCMonth(quarterMonth, 1);
        return date.toISOString().slice(0, 10);
    }

    function dayStartKey(timestamp) {
        const date = new Date(timestamp);
        date.setUTCHours(0, 0, 0, 0);
        return date.toISOString().slice(0, 10);
    }

    /**
     * Compact per-bucket metrics so the model can see how behaviour changes
     * over time (e.g. an early-period problem that was later resolved) instead
     * of only window-wide averages that wash out trends.
     */
    function bucketMetrics(records, gapToleranceMinutes) {
        const coolingCycles = getCycleDurations(records, 'cooling', gapToleranceMinutes);
        const heatingCycles = getCycleDurations(records, 'heating', gapToleranceMinutes);
        const cooling = getActiveTemperatureRates(records, 'cooling', gapToleranceMinutes);
        const coolingDrops = cooling.signedRates.filter(rate => rate < 0).map(rate => -rate);
        const outdoor = toFiniteNumbers(records.map(record => record.outdoor_temp));
        const indoor = toFiniteNumbers(records.map(record => record.indoor_temp));
        const coolingSeconds = records.reduce((sum, record) => sum + Number(record.cooling_time || 0), 0);
        const heatingSeconds = records.reduce((sum, record) => sum + Number(record.heating_time || 0), 0);
        const coolingSetpoint = setpointStats(records, 'cooling');

        return {
            coolingRuntimeHours: round(coolingSeconds / 3600),
            heatingRuntimeHours: round(heatingSeconds / 3600),
            coolingCycleCount: coolingCycles.length,
            heatingCycleCount: heatingCycles.length,
            avgCoolingCycleMinutes: round(average(coolingCycles)),
            maxCoolingCycleMinutes: coolingCycles.length ? round(Math.max(...coolingCycles)) : null,
            avgTempDropPerHour: round(average(coolingDrops)),
            coolingIntervalsTempRose: cooling.counterproductiveIntervals,
            avgOutdoorTemp: round(average(outdoor)),
            avgIndoorTemp: round(average(indoor)),
            avgIndoorMinusCoolingTarget: coolingSetpoint.avgIndoorMinusTarget
        };
    }

    /**
     * Choose how finely to bucket the breakdown. For short spans, weekly
     * bucketing collapses everything into one or two buckets and hides
     * day-to-day trends, so fall back to daily granularity. For longer
     * spans, daily would produce too many buckets, so use weekly.
     */
    function chooseBreakdownGranularity(spanDays, maxBuckets = 60) {
        if (!Number.isFinite(spanDays) || spanDays <= 0) {
            return 'daily';
        }
        const plan = [
            { granularity: 'daily', daysPerBucket: 1 },
            { granularity: 'weekly', daysPerBucket: 7 },
            { granularity: 'monthly', daysPerBucket: 30.5 },
            { granularity: 'quarterly', daysPerBucket: 91.5 }
        ];

        for (const option of plan) {
            if ((spanDays / option.daysPerBucket) <= maxBuckets) {
                return option.granularity;
            }
        }
        return 'quarterly';
    }

    function buildBreakdown(records, gapToleranceMinutes, granularity) {
        const keyConfig = {
            daily: { keyFor: dayStartKey, periodKey: 'dayStart' },
            weekly: { keyFor: weekStartKey, periodKey: 'weekStart' },
            monthly: { keyFor: monthStartKey, periodKey: 'monthStart' },
            quarterly: { keyFor: quarterStartKey, periodKey: 'quarterStart' }
        };
        const selected = keyConfig[granularity] || keyConfig.weekly;
        const keyFor = selected.keyFor;
        const periodKey = selected.periodKey;
        const buckets = new Map();
        records.forEach(record => {
            const key = keyFor(record.timestamp);
            if (!buckets.has(key)) {
                buckets.set(key, []);
            }
            buckets.get(key).push(record);
        });

        return Array.from(buckets.keys())
            .sort()
            .map(periodStart => ({
                [periodKey]: periodStart,
                dataPoints: buckets.get(periodStart).length,
                ...bucketMetrics(buckets.get(periodStart), gapToleranceMinutes)
            }));
    }

    function emptySummary(analysisPeriodDays, temperatureUnit) {
        return {
            analysisPeriodDays,
            temperatureUnit,
            dataStart: null,
            dataEnd: null,
            avgCoolingCycleMinutes: null,
            avgHeatingCycleMinutes: null,
            maxCoolingCycleMinutes: null,
            maxHeatingCycleMinutes: null,
            coolingCycleCount: 0,
            heatingCycleCount: 0,
            coolingCyclesPerDay: null,
            heatingCyclesPerDay: null,
            maxIndoorTemp: null,
            minIndoorTemp: null,
            avgIndoorTemp: null,
            maxOutdoorTemp: null,
            minOutdoorTemp: null,
            avgOutdoorTemp: null,
            avgIndoorHumidity: null,
            avgOutdoorHumidity: null,
            avgCoolingTarget: null,
            avgHeatingTarget: null,
            avgIndoorMinusCoolingTarget: null,
            avgIndoorMinusHeatingTarget: null,
            avgTempDropPerHour: null,
            avgTempRisePerHour: null,
            coolingIntervalsTempRose: 0,
            heatingIntervalsTempFell: 0,
            actualDataSpanDays: 0,
            dataPoints: 0,
            breakdownGranularity: 'weekly',
            breakdownBucketCount: 0,
            periodBreakdown: [],
            weeklyBreakdown: [],
            presenceBreakdown: emptyPresenceBreakdown(),
            setpointChanges: emptySetpointChanges(DEFAULT_SETPOINT_MIN_DELTA),
            comfortByPresence: {
                home: buildComfortBucket([], 0),
                away: buildComfortBucket([], 0)
            }
        };
    }

    function ensureChronologicalOrder(records) {
        if (records.length < 2) return records;
        for (let i = 1; i < records.length; i += 1) {
            const previous = new Date(records[i - 1].timestamp).getTime();
            const current = new Date(records[i].timestamp).getTime();
            if (!Number.isFinite(previous) || !Number.isFinite(current) || current < previous) {
                return [...records].sort((left, right) => new Date(left.timestamp) - new Date(right.timestamp));
            }
        }
        return records;
    }

    function getBreakdownGranularityForSpanDays(spanDays, options = {}) {
        const maxBreakdownBuckets = Number.isFinite(options.maxBreakdownBuckets)
            ? options.maxBreakdownBuckets
            : 60;
        return chooseBreakdownGranularity(spanDays, maxBreakdownBuckets);
    }

    /**
     * @param {HvacRecord[]} records
     * @param {number} [analysisPeriodDays=30]
     * @param {Object} [options]
     * @param {number} [options.gapToleranceMinutes]
     */
    function summarizeHVACData(records, analysisPeriodDays = 30, options = {}) {
        const temperatureUnit = options.temperatureUnit || 'source-native (unconverted)';
        if (!Array.isArray(records) || records.length === 0) {
            return emptySummary(analysisPeriodDays, temperatureUnit);
        }

        const gapToleranceMinutes = Number.isFinite(options.gapToleranceMinutes)
            ? options.gapToleranceMinutes
            : DEFAULT_GAP_TOLERANCE_MINUTES;

        const sortedRecords = ensureChronologicalOrder(records);
        const windowEndMs = new Date(sortedRecords[sortedRecords.length - 1].timestamp).getTime();
        const effectivePeriodDays = Number.isFinite(analysisPeriodDays) && analysisPeriodDays > 0
            ? analysisPeriodDays
            : 30;
        const windowStartMs = windowEndMs - (effectivePeriodDays * 24 * 60 * 60 * 1000);
        const windowedRecords = [];
        for (let i = 0; i < sortedRecords.length; i += 1) {
            const record = sortedRecords[i];
            const time = new Date(record.timestamp).getTime();
            if (Number.isFinite(time) && time >= windowStartMs) {
                windowedRecords.push(record);
            }
        }

        const coolingCycles = getCycleDurations(windowedRecords, 'cooling', gapToleranceMinutes);
        const heatingCycles = getCycleDurations(windowedRecords, 'heating', gapToleranceMinutes);

        const indoorTemps = toFiniteNumbers(windowedRecords.map(record => record.indoor_temp));
        const outdoorTemps = toFiniteNumbers(windowedRecords.map(record => record.outdoor_temp));
        const indoorHumidity = toFiniteNumbers(windowedRecords.map(record => record.indoor_humidity));
        const outdoorHumidity = toFiniteNumbers(windowedRecords.map(record => record.outdoor_humidity));

        // Normalize cycles/day by the actual span of available data, not the
        // nominal analysis window, so short datasets are not under-reported.
        const firstTime = new Date(windowedRecords[0].timestamp).getTime();
        const lastTime = new Date(windowedRecords[windowedRecords.length - 1].timestamp).getTime();
        const actualSpanDays = Math.max(1 / 24, (lastTime - firstTime) / 86400000);

        const cooling = getActiveTemperatureRates(windowedRecords, 'cooling', gapToleranceMinutes);
        const heating = getActiveTemperatureRates(windowedRecords, 'heating', gapToleranceMinutes);

        const coolingDrops = cooling.signedRates.filter(rate => rate < 0).map(rate => -rate);
        const heatingRises = heating.signedRates.filter(rate => rate > 0);

        const coolingSetpoint = setpointStats(windowedRecords, 'cooling');
        const heatingSetpoint = setpointStats(windowedRecords, 'heating');

        const maxBreakdownBuckets = Number.isFinite(options.maxBreakdownBuckets)
            ? options.maxBreakdownBuckets
            : 60;
        const breakdownGranularity = chooseBreakdownGranularity(actualSpanDays, maxBreakdownBuckets);
        const periodBreakdown = buildBreakdown(windowedRecords, gapToleranceMinutes, breakdownGranularity);

        return {
            analysisPeriodDays: effectivePeriodDays,
            temperatureUnit,
            dataStart: new Date(firstTime).toISOString(),
            dataEnd: new Date(lastTime).toISOString(),
            avgCoolingCycleMinutes: round(average(coolingCycles)),
            avgHeatingCycleMinutes: round(average(heatingCycles)),
            maxCoolingCycleMinutes: coolingCycles.length ? round(Math.max(...coolingCycles)) : null,
            maxHeatingCycleMinutes: heatingCycles.length ? round(Math.max(...heatingCycles)) : null,
            coolingCycleCount: coolingCycles.length,
            heatingCycleCount: heatingCycles.length,
            coolingCyclesPerDay: round(coolingCycles.length / actualSpanDays),
            heatingCyclesPerDay: round(heatingCycles.length / actualSpanDays),
            maxIndoorTemp: indoorTemps.length ? round(Math.max(...indoorTemps)) : null,
            minIndoorTemp: indoorTemps.length ? round(Math.min(...indoorTemps)) : null,
            avgIndoorTemp: round(average(indoorTemps)),
            maxOutdoorTemp: outdoorTemps.length ? round(Math.max(...outdoorTemps)) : null,
            minOutdoorTemp: outdoorTemps.length ? round(Math.min(...outdoorTemps)) : null,
            avgOutdoorTemp: round(average(outdoorTemps)),
            avgIndoorHumidity: round(average(indoorHumidity)),
            avgOutdoorHumidity: round(average(outdoorHumidity)),
            avgCoolingTarget: coolingSetpoint.avgTarget,
            avgHeatingTarget: heatingSetpoint.avgTarget,
            avgIndoorMinusCoolingTarget: coolingSetpoint.avgIndoorMinusTarget,
            avgIndoorMinusHeatingTarget: heatingSetpoint.avgIndoorMinusTarget,
            avgTempDropPerHour: round(average(coolingDrops)),
            avgTempRisePerHour: round(average(heatingRises)),
            coolingIntervalsTempRose: cooling.counterproductiveIntervals,
            heatingIntervalsTempFell: heating.counterproductiveIntervals,
            actualDataSpanDays: round(actualSpanDays),
            dataPoints: windowedRecords.length,
            breakdownGranularity,
            breakdownBucketCount: periodBreakdown.length,
            periodBreakdown,
            // Retained for backward compatibility; equals periodBreakdown when
            // granularity is weekly, otherwise empty.
            weeklyBreakdown: breakdownGranularity === 'weekly' ? periodBreakdown : [],
            presenceBreakdown: buildPresenceBreakdown(windowedRecords, {
                defaultIntervalMs: Number.isFinite(options.defaultIntervalMs)
                    ? options.defaultIntervalMs
                    : DEFAULT_PRESENCE_INTERVAL_MS
            }),
            setpointChanges: buildSetpointChanges(windowedRecords, options),
            comfortByPresence: buildComfortByPresence(windowedRecords, options)
        };
    }

    globalScope.NestAI = globalScope.NestAI || {};
    globalScope.NestAI.summarizeHVACData = summarizeHVACData;
    globalScope.NestAI.getBreakdownGranularityForSpanDays = getBreakdownGranularityForSpanDays;

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            ...(module.exports || {}),
            summarizeHVACData,
            getBreakdownGranularityForSpanDays
        };
    }
})(typeof window !== 'undefined' ? window : globalThis);
