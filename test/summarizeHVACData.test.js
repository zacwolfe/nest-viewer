const test = require('node:test');
const assert = require('node:assert/strict');

const { summarizeHVACData, getBreakdownGranularityForSpanDays } = require('../ai/summarizers/summarizeHVACData');

test('summarizeHVACData returns compact metrics', () => {
    const records = [
        { timestamp: '2026-01-01T00:00:00Z', indoor_temp: 24, cooling_time: 600, heating_time: 0 },
        { timestamp: '2026-01-01T00:15:00Z', indoor_temp: 23, cooling_time: 600, heating_time: 0 },
        { timestamp: '2026-01-01T00:30:00Z', indoor_temp: 22, cooling_time: 0, heating_time: 0 },
        { timestamp: '2026-01-01T00:45:00Z', indoor_temp: 22.5, cooling_time: 0, heating_time: 900 },
        { timestamp: '2026-01-01T01:00:00Z', indoor_temp: 23.5, cooling_time: 0, heating_time: 900 }
    ];

    const result = summarizeHVACData(records, 30);
    assert.equal(result.analysisPeriodDays, 30);
    assert.equal(result.dataPoints, 5);
    assert.equal(result.avgCoolingCycleMinutes, 20);
    assert.equal(result.avgHeatingCycleMinutes, 30);
    assert.ok(result.coolingCyclesPerDay > 0);
    assert.ok(result.heatingCyclesPerDay > 0);
});

test('summarizeHVACData handles empty input', () => {
    const result = summarizeHVACData([], 30);
    assert.equal(result.dataPoints, 0);
    assert.equal(result.avgCoolingCycleMinutes, null);
    assert.equal(result.maxIndoorTemp, null);
});

test('summarizeHVACData labels the temperature unit from options', () => {
    const records = [
        { timestamp: '2026-07-01T00:00:00Z', indoor_temp: 70, outdoor_temp: 90, cooling_time: 600, heating_time: 0 }
    ];
    assert.equal(summarizeHVACData(records, 30, { temperatureUnit: 'Fahrenheit (°F)' }).temperatureUnit, 'Fahrenheit (°F)');
    assert.equal(summarizeHVACData([], 30, { temperatureUnit: 'Celsius (°C)' }).temperatureUnit, 'Celsius (°C)');
    assert.equal(summarizeHVACData(records, 30).temperatureUnit, 'source-native (unconverted)');
});

test('summarizeHVACData retains outdoor, humidity and setpoint context', () => {
    const records = [
        { timestamp: '2026-07-01T00:00:00Z', indoor_temp: 25, outdoor_temp: 33, indoor_humidity: 50, outdoor_humidity: 70, cooling_time: 600, heating_time: 0, cooling_target: 22 },
        { timestamp: '2026-07-01T00:15:00Z', indoor_temp: 24, outdoor_temp: 34, indoor_humidity: 52, outdoor_humidity: 72, cooling_time: 600, heating_time: 0, cooling_target: 22 }
    ];

    const result = summarizeHVACData(records, 30);
    assert.equal(result.avgOutdoorTemp, 33.5);
    assert.equal(result.maxOutdoorTemp, 34);
    assert.equal(result.avgIndoorHumidity, 51);
    assert.equal(result.avgOutdoorHumidity, 71);
    assert.equal(result.avgCoolingTarget, 22);
    assert.equal(result.avgIndoorMinusCoolingTarget, 2.5);
});

test('summarizeHVACData ignores null/missing outdoor temps instead of counting them as 0', () => {
    // Nest exports frequently include null outdoor_temp readings. These must
    // not be coerced to 0° (which would drag the average down and pin the
    // minimum to 0°), otherwise the AI sees impossibly cold outdoor data.
    const records = [
        { timestamp: '2026-07-01T00:00:00Z', indoor_temp: 25, outdoor_temp: null, indoor_humidity: null, outdoor_humidity: null, cooling_time: 600, heating_time: 0 },
        { timestamp: '2026-07-01T00:15:00Z', indoor_temp: 24, outdoor_temp: 88, indoor_humidity: 50, outdoor_humidity: 60, cooling_time: 600, heating_time: 0 },
        { timestamp: '2026-07-01T00:30:00Z', indoor_temp: 24, outdoor_temp: null, indoor_humidity: null, outdoor_humidity: null, cooling_time: 0, heating_time: 0 },
        { timestamp: '2026-07-01T00:45:00Z', indoor_temp: 24, outdoor_temp: 92, indoor_humidity: 52, outdoor_humidity: 64, cooling_time: 0, heating_time: 0 }
    ];

    const result = summarizeHVACData(records, 30);
    assert.equal(result.minOutdoorTemp, 88);
    assert.equal(result.maxOutdoorTemp, 92);
    assert.equal(result.avgOutdoorTemp, 90);
    assert.equal(result.avgOutdoorHumidity, 62);
    assert.equal(result.avgIndoorHumidity, 51);
});

test('summarizeHVACData normalizes cyclesPerDay by actual data span, not nominal window', () => {
    // 1 cooling cycle within 1 hour of data, analysed over a 30-day window.
    const records = [
        { timestamp: '2026-07-01T00:00:00Z', indoor_temp: 25, outdoor_temp: 30, cooling_time: 600, heating_time: 0 },
        { timestamp: '2026-07-01T00:15:00Z', indoor_temp: 24, outdoor_temp: 30, cooling_time: 600, heating_time: 0 },
        { timestamp: '2026-07-01T00:30:00Z', indoor_temp: 23, outdoor_temp: 30, cooling_time: 0, heating_time: 0 }
    ];

    const result = summarizeHVACData(records, 30);
    assert.equal(result.coolingCycleCount, 1);
    // Span is floored at 1 hour to avoid absurd extrapolation from tiny datasets.
    assert.ok(result.coolingCyclesPerDay > 1);
    assert.equal(result.actualDataSpanDays, round2(1 / 24));
});

test('summarizeHVACData flags counterproductive cooling intervals', () => {
    const records = [
        { timestamp: '2026-07-01T00:00:00Z', indoor_temp: 24, cooling_time: 600, heating_time: 0 },
        { timestamp: '2026-07-01T00:15:00Z', indoor_temp: 25, cooling_time: 600, heating_time: 0 }
    ];

    const result = summarizeHVACData(records, 30);
    assert.equal(result.coolingIntervalsTempRose, 1);
});

test('summarizeHVACData exposes a period breakdown to preserve trends', () => {
    const records = [
        // Early period: anomalously high runtime in mild weather (problem period)
        { timestamp: '2026-06-01T00:00:00Z', indoor_temp: 26, outdoor_temp: 21, cooling_time: 900, heating_time: 0, cooling_target: 22 },
        { timestamp: '2026-06-01T00:15:00Z', indoor_temp: 26, outdoor_temp: 21, cooling_time: 900, heating_time: 0, cooling_target: 22 },
        { timestamp: '2026-06-01T00:30:00Z', indoor_temp: 25.5, outdoor_temp: 21, cooling_time: 900, heating_time: 0, cooling_target: 22 },
        // Later period: normal short runtime even in hotter weather (resolved)
        { timestamp: '2026-06-10T00:00:00Z', indoor_temp: 22.5, outdoor_temp: 30, cooling_time: 300, heating_time: 0, cooling_target: 22 },
        { timestamp: '2026-06-10T00:15:00Z', indoor_temp: 22, outdoor_temp: 30, cooling_time: 0, heating_time: 0, cooling_target: 22 }
    ];

    const result = summarizeHVACData(records, 30);
    // A ~9-day span is short, so daily granularity is used.
    assert.equal(result.breakdownGranularity, 'daily');
    assert.equal(result.periodBreakdown.length, 2);

    const [first, second] = result.periodBreakdown;
    assert.ok(first.coolingRuntimeHours > second.coolingRuntimeHours);
    assert.ok(first.avgOutdoorTemp < second.avgOutdoorTemp);
    // The problem period ran far more despite cooler weather; the trend must be visible.
    assert.ok(first.avgIndoorMinusCoolingTarget > second.avgIndoorMinusCoolingTarget);
    assert.ok(first.dayStart < second.dayStart);
});

test('summarizeHVACData uses weekly granularity for long spans', () => {
    const records = [];
    // ~12 weeks of data, one reading per day, to force weekly bucketing.
    for (let day = 0; day < 84; day++) {
        const date = new Date('2026-06-01T00:00:00Z');
        date.setUTCDate(date.getUTCDate() + day);
        records.push({
            timestamp: date.toISOString(),
            indoor_temp: 22,
            outdoor_temp: 28,
            cooling_time: 300,
            heating_time: 0,
            cooling_target: 22
        });
    }

    const result = summarizeHVACData(records, 120);
    assert.equal(result.breakdownGranularity, 'weekly');
    assert.ok(result.periodBreakdown.length >= 4);
    assert.ok(result.periodBreakdown.every(bucket => typeof bucket.weekStart === 'string'));
    // Backward-compatible alias is populated for weekly granularity.
    assert.equal(result.weeklyBreakdown.length, result.periodBreakdown.length);
});

test('summarizeHVACData uses monthly/quarterly buckets for very long spans', () => {
    const records = [];
    // About 6 years of daily readings.
    for (let day = 0; day < 365 * 6; day++) {
        const date = new Date('2020-01-01T00:00:00Z');
        date.setUTCDate(date.getUTCDate() + day);
        records.push({
            timestamp: date.toISOString(),
            indoor_temp: 22,
            outdoor_temp: 28,
            cooling_time: 300,
            heating_time: 0,
            cooling_target: 22
        });
    }

    const result = summarizeHVACData(records, 365 * 6);
    assert.ok(['monthly', 'quarterly'].includes(result.breakdownGranularity));
    assert.ok(result.breakdownBucketCount <= 60);
});

test('getBreakdownGranularityForSpanDays adapts to span size', () => {
    assert.equal(getBreakdownGranularityForSpanDays(10), 'daily');
    assert.equal(getBreakdownGranularityForSpanDays(365), 'weekly');
    assert.equal(getBreakdownGranularityForSpanDays(1200), 'monthly');
    assert.equal(getBreakdownGranularityForSpanDays(5000), 'quarterly');
});

test('summarizeHVACData derives presenceBreakdown hours, episodes and away setpoints', () => {
    // 15-minute-spaced records: home -> auto-away (2 records) -> manual-away
    // (2 records) -> home (3 records). Consecutive same-state records merge
    // into one span, so there are exactly 2 distinct away episodes.
    const rec = (minutes, extra) => Object.assign({
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
        indoor_temp: 22,
        cooling_time: 0,
        heating_time: 0
    }, extra);

    const records = [
        rec(0),
        rec(15),
        rec(30, { auto_away_time: 900, away_heating_temp: 18, away_cooling_temp: 26 }),
        rec(45, { auto_away_time: 900, away_heating_temp: 18, away_cooling_temp: 26 }),
        rec(60, { manual_away_time: 900, away_heating_temp: 18, away_cooling_temp: 26 }),
        rec(75, { manual_away_time: 900, away_heating_temp: 18, away_cooling_temp: 26 }),
        rec(90),
        rec(105),
        rec(120)
    ];

    const { presenceBreakdown } = summarizeHVACData(records, 30);

    // Span durations (final span extends by the 15-minute default interval):
    // home 00:00-00:30 (30m) + home 01:30-02:15 (45m) = 1.25h
    // auto-away 00:30-01:00 = 0.5h; manual-away 01:00-01:30 = 0.5h
    assert.equal(presenceBreakdown.autoAwayHours, 0.5);
    assert.equal(presenceBreakdown.manualAwayHours, 0.5);
    assert.equal(presenceBreakdown.homeHours, 1.25);
    assert.ok(presenceBreakdown.autoAwayHours > 0);
    assert.ok(presenceBreakdown.manualAwayHours > 0);
    assert.ok(presenceBreakdown.homeHours > 0);

    // Two distinct non-home spans (auto-away merged, manual-away merged).
    assert.equal(presenceBreakdown.awayEpisodeCount, 2);

    // Both episodes are 30 minutes long.
    assert.equal(presenceBreakdown.avgAwayEpisodeMinutes, 30);
    assert.equal(presenceBreakdown.longestAwayEpisodeMinutes, 30);

    // First away values win for the away setpoints.
    assert.equal(presenceBreakdown.awayHeatingSetpoint, 18);
    assert.equal(presenceBreakdown.awayCoolingSetpoint, 26);

    // 75 home minutes of 135 total minutes -> 55.56%
    assert.equal(presenceBreakdown.homePercentOfTime, round2((75 / 135) * 100));
    assert.ok(presenceBreakdown.homePercentOfTime > 0 && presenceBreakdown.homePercentOfTime < 100);
});

test('summarizeHVACData reports all-zero presence breakdown for legacy all-home records', () => {
    // Legacy exports carry no auto_away_time/manual_away_time/away_* fields at
    // all; every record classifies as 'home' and away metrics stay null/zero.
    const records = [
        { timestamp: '2026-01-01T00:00:00Z', indoor_temp: 22, cooling_time: 0, heating_time: 0 },
        { timestamp: '2026-01-01T00:15:00Z', indoor_temp: 22.5, cooling_time: 0, heating_time: 0 },
        { timestamp: '2026-01-01T00:30:00Z', indoor_temp: 23, cooling_time: 0, heating_time: 0 },
        { timestamp: '2026-01-01T00:45:00Z', indoor_temp: 23.5, cooling_time: 0, heating_time: 0 }
    ];

    const { presenceBreakdown } = summarizeHVACData(records, 30);

    assert.equal(presenceBreakdown.autoAwayHours, 0);
    assert.equal(presenceBreakdown.manualAwayHours, 0);
    assert.equal(presenceBreakdown.awayEpisodeCount, 0);
    assert.equal(presenceBreakdown.avgAwayEpisodeMinutes, null);
    assert.equal(presenceBreakdown.longestAwayEpisodeMinutes, null);
    assert.equal(presenceBreakdown.awayHeatingSetpoint, null);
    assert.equal(presenceBreakdown.awayCoolingSetpoint, null);

    // Single home span 00:00 -> 00:45 + 15-minute default interval = 1 hour.
    assert.ok(presenceBreakdown.homeHours > 0);
    assert.equal(presenceBreakdown.homeHours, 1);
    assert.equal(presenceBreakdown.homePercentOfTime, 100);
});

test('summarizeHVACData reports null away setpoints when away records carry null/empty values', () => {
    // Away records exist (auto_away_time set) but away_heating_temp is null
    // and away_cooling_temp is '' (or omitted). Number(null) and Number('')
    // both coerce to 0, which must NOT be reported as a real setpoint.
    const rec = (minutes, extra) => Object.assign({
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
        indoor_temp: 22,
        cooling_time: 0,
        heating_time: 0
    }, extra);

    const records = [
        rec(0),
        rec(15, { auto_away_time: 900, away_heating_temp: null, away_cooling_temp: '' }),
        rec(30, { auto_away_time: 900 }),
        rec(45, { auto_away_time: 900, away_heating_temp: '', away_cooling_temp: null }),
        rec(60)
    ];

    const { presenceBreakdown } = summarizeHVACData(records, 30);

    // Away time is still detected and counted.
    assert.ok(presenceBreakdown.autoAwayHours > 0);
    assert.ok(presenceBreakdown.awayEpisodeCount > 0);

    // Missing away setpoints stay null rather than collapsing to 0.
    assert.equal(presenceBreakdown.awayHeatingSetpoint, null);
    assert.equal(presenceBreakdown.awayCoolingSetpoint, null);
});

test('summarizeHVACData falls back to a later numeric away setpoint after null ones', () => {
    // The first away record has null/empty setpoints; a later away record
    // carries real numeric values. The numeric values must be picked up
    // rather than poisoned by the earlier null/empty entries.
    const rec = (minutes, extra) => Object.assign({
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
        indoor_temp: 22,
        cooling_time: 0,
        heating_time: 0
    }, extra);

    const records = [
        rec(0),
        rec(15, { auto_away_time: 900, away_heating_temp: null, away_cooling_temp: '' }),
        rec(30, { auto_away_time: 900, away_heating_temp: 15, away_cooling_temp: 27 }),
        rec(45)
    ];

    const { presenceBreakdown } = summarizeHVACData(records, 30);

    assert.ok(presenceBreakdown.autoAwayHours > 0);
    assert.ok(presenceBreakdown.awayEpisodeCount > 0);

    // The numeric values from the later record win over the earlier nulls.
    assert.equal(presenceBreakdown.awayHeatingSetpoint, 15);
    assert.equal(presenceBreakdown.awayCoolingSetpoint, 27);
});

test('summarizeHVACData fills away setpoints from home records when away records lack them', () => {
    // Away records set auto_away_time but leave away_heating_temp/away_cooling_temp
    // blank/null/omitted, while a home record carries the configured Eco targets.
    // The fallback pass must report those numeric values instead of null.
    const rec = (minutes, extra) => Object.assign({
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
        indoor_temp: 22,
        cooling_time: 0,
        heating_time: 0
    }, extra);

    const records = [
        rec(0, { away_heating_temp: 16, away_cooling_temp: 25 }),
        rec(15, { auto_away_time: 900, away_heating_temp: null, away_cooling_temp: '' }),
        rec(30, { auto_away_time: 900 }),
        rec(45, { auto_away_time: 900, away_heating_temp: '', away_cooling_temp: null }),
        rec(60, { away_heating_temp: 16, away_cooling_temp: 25 })
    ];

    const { presenceBreakdown } = summarizeHVACData(records, 30);

    // Presence accounting is unaffected by the fallback.
    assert.ok(presenceBreakdown.autoAwayHours > 0);
    assert.ok(presenceBreakdown.awayEpisodeCount > 0);
    assert.ok(presenceBreakdown.homeHours > 0);

    // The home-record Eco targets fill the still-missing away setpoints.
    assert.equal(presenceBreakdown.awayHeatingSetpoint, 16);
    assert.equal(presenceBreakdown.awayCoolingSetpoint, 25);
});

test('summarizeHVACData prefers away-record setpoints over home-record values', () => {
    // Away records carry numeric setpoints that differ from the home-record
    // values; the genuine away-record values must win over the fallback.
    const rec = (minutes, extra) => Object.assign({
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
        indoor_temp: 22,
        cooling_time: 0,
        heating_time: 0
    }, extra);

    const records = [
        rec(0, { away_heating_temp: 16, away_cooling_temp: 25 }),
        rec(15, { auto_away_time: 900, away_heating_temp: 18, away_cooling_temp: 26 }),
        rec(30, { auto_away_time: 900, away_heating_temp: 18, away_cooling_temp: 26 }),
        rec(45)
    ];

    const { presenceBreakdown } = summarizeHVACData(records, 30);

    assert.ok(presenceBreakdown.autoAwayHours > 0);
    assert.ok(presenceBreakdown.awayEpisodeCount > 0);
    assert.ok(presenceBreakdown.homeHours > 0);

    // Away-record values take precedence over the home-record values.
    assert.equal(presenceBreakdown.awayHeatingSetpoint, 18);
    assert.equal(presenceBreakdown.awayCoolingSetpoint, 26);
});

test('summarizeHVACData counts setpoint changes consistently across sources', () => {
    const rec = (minutes, extra) => Object.assign({
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
        indoor_temp: 22,
        cooling_time: 0,
        heating_time: 0
    }, extra);

    // Exercises: a scheduled change (target matches sched_cooling_target on a
    // home record), an away transition (target change while manual_away_time
    // is active), and a null<->number target change classified as 'mode'.
    const records = [
        rec(0, { cooling_target: 22 }),
        rec(15, { cooling_target: 22 }),
        rec(30, { cooling_target: 21, sched_cooling_target: 21 }),
        rec(45, { cooling_target: 20, manual_away_time: 900 }),
        rec(60, { cooling_target: 20, manual_away_time: 900 }),
        rec(75, { cooling_target: null }),
        rec(90, { cooling_target: null })
    ];

    const { setpointChanges } = summarizeHVACData(records, 30);

    // totalCount must equal the sum of the per-source counts.
    assert.equal(
        setpointChanges.totalCount,
        setpointChanges.manualOverrideCount + setpointChanges.scheduledCount +
        setpointChanges.awayTransitionCount + setpointChanges.gradualCount +
        setpointChanges.modeCount
    );

    // The scheduled change, the away transition (target change while
    // manual_away_time is active) and the null<->number mode transitions are
    // robustly triggered by this fixture.
    assert.ok(setpointChanges.scheduledCount > 0);
    assert.ok(setpointChanges.awayTransitionCount > 0);
    assert.ok(setpointChanges.modeCount >= 1);
    assert.ok(setpointChanges.manualOverrideCount + setpointChanges.scheduledCount + setpointChanges.awayTransitionCount > 0);

    // Default threshold is 0.5 in the record's native unit.
    assert.equal(setpointChanges.minDelta, 0.5);

    // A larger threshold reclassifies the 1-degree scheduled change as gradual.
    const stricter = summarizeHVACData(records, 30, { setpointMinDelta: 2 }).setpointChanges;
    assert.equal(stricter.minDelta, 2);
    assert.equal(stricter.totalCount, setpointChanges.totalCount);
    assert.ok(stricter.gradualCount > setpointChanges.gradualCount);
    assert.equal(
        stricter.totalCount,
        stricter.manualOverrideCount + stricter.scheduledCount +
        stricter.awayTransitionCount + stricter.gradualCount + stricter.modeCount
    );
});

test('summarizeHVACData returns empty presenceBreakdown and setpointChanges shapes', () => {
    const result = summarizeHVACData([], 30);

    assert.deepEqual(result.presenceBreakdown, {
        homeHours: 0,
        autoAwayHours: 0,
        manualAwayHours: 0,
        awayEpisodeCount: 0,
        avgAwayEpisodeMinutes: null,
        longestAwayEpisodeMinutes: null,
        awayHeatingSetpoint: null,
        awayCoolingSetpoint: null,
        homePercentOfTime: null
    });

    assert.deepEqual(result.setpointChanges, {
        manualOverrideCount: 0,
        scheduledCount: 0,
        awayTransitionCount: 0,
        gradualCount: 0,
        modeCount: 0,
        totalCount: 0,
        minDelta: 0.5
    });
});

test('summarizeHVACData splits comfort metrics by presence and excludes away deviations from home', () => {
    // Home records sit near their (strict) cooling target; away records carry
    // auto_away_time and sit far above their relaxed away cooling target. The
    // home bucket must reflect only home deviations, the away bucket only away
    // deviations, while the unchanged all-interval aggregate still mixes both.
    const rec = (minutes, extra) => Object.assign({
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
        indoor_temp: 22,
        cooling_time: 0,
        heating_time: 0
    }, extra);

    const homeRecords = [
        rec(0, { indoor_temp: 22, cooling_target: 22, cooling_time: 600 }),
        rec(15, { indoor_temp: 22.5, cooling_target: 22, cooling_time: 600 }),
        rec(30, { indoor_temp: 23, cooling_target: 22, cooling_time: 600 })
    ];
    const awayRecords = [
        rec(45, { indoor_temp: 27, cooling_target: 26, cooling_time: 300, auto_away_time: 900 }),
        rec(60, { indoor_temp: 27, cooling_target: 26, cooling_time: 300, auto_away_time: 900 })
    ];
    const records = [...homeRecords, ...awayRecords];

    const result = summarizeHVACData(records, 30);
    const { comfortByPresence } = result;

    assert.equal(comfortByPresence.home.dataPoints, homeRecords.length);
    assert.equal(comfortByPresence.away.dataPoints, awayRecords.length);

    // Home-only expectation: ((22-22) + (22.5-22) + (23-22)) / 3 = 1.5/3 = 0.5.
    const homeOnly = 1.5 / 3;
    assert.ok(Math.abs(comfortByPresence.home.avgIndoorMinusCoolingTarget - round2(homeOnly)) < 0.05);
    // Away deviations dominate: ((27-26) + (27-26)) / 2 = 1, clearly larger.
    assert.ok(comfortByPresence.away.avgIndoorMinusCoolingTarget > comfortByPresence.home.avgIndoorMinusCoolingTarget + 0.4);
    assert.ok(Math.abs(comfortByPresence.away.avgIndoorMinusCoolingTarget - 1) < 0.05);

    // The all-interval aggregate is unchanged and reflects BOTH buckets:
    // (0 + 0.5 + 1 + 1 + 1) / 5 = 0.7, not the home-only value.
    assert.ok(Math.abs(result.avgIndoorMinusCoolingTarget - 0.7) < 0.05);
    assert.notEqual(result.avgIndoorMinusCoolingTarget, comfortByPresence.home.avgIndoorMinusCoolingTarget);

    // Away targets are captured separately from home targets.
    assert.ok(Math.abs(comfortByPresence.home.avgCoolingTarget - 22) < 0.05);
    assert.ok(Math.abs(comfortByPresence.away.avgCoolingTarget - 26) < 0.05);
});

test('summarizeHVACData reports per-bucket runtime hours and percentages in comfortByPresence', () => {
    const rec = (minutes, extra) => Object.assign({
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
        indoor_temp: 22,
        cooling_time: 0,
        heating_time: 0
    }, extra);

    const homeRecords = [
        rec(0, { cooling_time: 600, heating_time: 300 }),
        rec(15, { cooling_time: 900, heating_time: 0 }),
        rec(30, { cooling_time: 300, heating_time: 600 })
    ];
    const awayRecords = [
        rec(45, { cooling_time: 1200, heating_time: 0, auto_away_time: 900 }),
        rec(60, { cooling_time: 0, heating_time: 900, auto_away_time: 900 })
    ];

    const { comfortByPresence } = summarizeHVACData([...homeRecords, ...awayRecords], 30);

    // Home: cooling 1800s = 0.5h, heating 900s = 0.25h.
    assert.ok(Math.abs(comfortByPresence.home.coolingRuntimeHours - round2(1800 / 3600)) < 0.05);
    assert.ok(Math.abs(comfortByPresence.home.heatingRuntimeHours - round2(900 / 3600)) < 0.05);
    // Away: cooling 1200s, heating 900s.
    assert.ok(Math.abs(comfortByPresence.away.coolingRuntimeHours - round2(1200 / 3600)) < 0.05);
    assert.ok(Math.abs(comfortByPresence.away.heatingRuntimeHours - round2(900 / 3600)) < 0.05);

    // Percentages are bounded (or null when a bucket has no measurable span).
    [comfortByPresence.home, comfortByPresence.away].forEach(bucket => {
        [bucket.coolingRuntimePercent, bucket.heatingRuntimePercent].forEach(percent => {
            if (percent !== null) {
                assert.ok(percent >= 0 && percent <= 100);
            }
        });
    });
});

test('summarizeHVACData comfortByPresence keeps away bucket empty and null for legacy all-home records', () => {
    const records = [
        { timestamp: '2026-01-01T00:00:00Z', indoor_temp: 22, cooling_time: 600, heating_time: 0, cooling_target: 22 },
        { timestamp: '2026-01-01T00:15:00Z', indoor_temp: 22.5, cooling_time: 600, heating_time: 0, cooling_target: 22 },
        { timestamp: '2026-01-01T00:30:00Z', indoor_temp: 23, cooling_time: 0, heating_time: 300, heating_target: 21 }
    ];

    const { comfortByPresence } = summarizeHVACData(records, 30);

    assert.equal(comfortByPresence.home.dataPoints, records.length);
    assert.equal(comfortByPresence.away.dataPoints, 0);

    // No away records -> no measurable away intervals -> null metrics and 0h runtime.
    assert.equal(comfortByPresence.away.avgCoolingTarget, null);
    assert.equal(comfortByPresence.away.avgHeatingTarget, null);
    assert.equal(comfortByPresence.away.avgIndoorMinusCoolingTarget, null);
    assert.equal(comfortByPresence.away.avgIndoorMinusHeatingTarget, null);
    assert.equal(comfortByPresence.away.coolingRuntimePercent, null);
    assert.equal(comfortByPresence.away.heatingRuntimePercent, null);
    assert.equal(comfortByPresence.away.coolingRuntimeHours, 0);
    assert.equal(comfortByPresence.away.heatingRuntimeHours, 0);

    // Home bucket stays populated with the same math as the all-interval setpoints
    // (only the two cooling_time > 0 records contribute cooling deviations).
    assert.ok(Math.abs(comfortByPresence.home.avgIndoorMinusCoolingTarget - round2((0 + 0.5) / 2)) < 0.05);
    assert.ok(Math.abs(comfortByPresence.home.avgIndoorMinusHeatingTarget - 2) < 0.05);
});

test('summarizeHVACData returns empty comfortByPresence shape for empty input', () => {
    const { comfortByPresence } = summarizeHVACData([], 30);

    assert.ok(comfortByPresence && typeof comfortByPresence === 'object');
    ['home', 'away'].forEach(key => {
        const bucket = comfortByPresence[key];
        assert.ok(bucket && typeof bucket === 'object');
        assert.equal(bucket.dataPoints, 0);
        assert.equal(bucket.coolingRuntimeHours, 0);
        assert.equal(bucket.heatingRuntimeHours, 0);
        assert.equal(bucket.coolingRuntimePercent, null);
        assert.equal(bucket.heatingRuntimePercent, null);
        assert.equal(bucket.avgCoolingTarget, null);
        assert.equal(bucket.avgHeatingTarget, null);
        assert.equal(bucket.avgIndoorMinusCoolingTarget, null);
        assert.equal(bucket.avgIndoorMinusHeatingTarget, null);
    });
});

test('summarizeHVACData comfortByPresence ignores null cooling targets instead of counting them as 0', () => {
    const rec = (minutes, extra) => Object.assign({
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
        indoor_temp: 22,
        cooling_time: 0,
        heating_time: 0
    }, extra);

    const records = [
        // Runtime with a missing target and a warm indoor reading: legacy
        // zero-coercion would fabricate a +24 deviation and a 0 target.
        rec(0, { indoor_temp: 24, cooling_target: null, cooling_time: 600 }),
        // Valid target near the indoor reading.
        rec(15, { indoor_temp: 22.5, cooling_target: 22, cooling_time: 600 })
    ];

    const { comfortByPresence } = summarizeHVACData(records, 30);

    // Only the valid target contributes to avgCoolingTarget (never 0 or 12).
    assert.ok(Math.abs(comfortByPresence.home.avgCoolingTarget - 22) < 0.05);
    // Only the record with BOTH a finite target and indoor reading contributes
    // to the deviation: (22.5 - 22) = 0.5, never ~24.
    assert.ok(Math.abs(comfortByPresence.home.avgIndoorMinusCoolingTarget - 0.5) < 0.05);
    assert.ok(comfortByPresence.home.avgIndoorMinusCoolingTarget < 5);

    // The legacy all-interval aggregate is untouched and still parses finite.
    assert.ok(Number.isFinite(comfortByPresence.home.avgCoolingTarget));
    assert.ok(Number.isFinite(comfortByPresence.home.avgIndoorMinusCoolingTarget));
});

test('summarizeHVACData comfortByPresence counts valid targets but skips deviations with null indoor', () => {
    const rec = (minutes, extra) => Object.assign({
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
        indoor_temp: 22,
        cooling_time: 0,
        heating_time: 0
    }, extra);

    const records = [
        // Valid target but missing indoor reading: contributes to avgCoolingTarget
        // only, not to avgIndoorMinusCoolingTarget.
        rec(0, { indoor_temp: null, cooling_target: 21, cooling_time: 600 }),
        rec(15, { indoor_temp: 23, cooling_target: 22, cooling_time: 600 }),
        // Absent indoor reading entirely.
        rec(30, { indoor_temp: undefined, cooling_target: 23, cooling_time: 600 })
    ];

    const { comfortByPresence } = summarizeHVACData(records, 30);

    // All three targets are valid: (21 + 22 + 23) / 3 = 22.
    assert.ok(Math.abs(comfortByPresence.home.avgCoolingTarget - 22) < 0.05);
    // Only the middle record has both values: (23 - 22) = 1.
    assert.ok(Math.abs(comfortByPresence.home.avgIndoorMinusCoolingTarget - 1) < 0.05);
});

test('summarizeHVACData comfortByPresence returns null setpoint stats when no valid targets exist', () => {
    const rec = (minutes, extra) => Object.assign({
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString(),
        indoor_temp: 24,
        cooling_time: 0,
        heating_time: 0
    }, extra);

    const records = [
        rec(0, { cooling_target: null, cooling_time: 600 }),
        rec(15, { cooling_target: '', cooling_time: 600 }),
        rec(30, { cooling_time: 600 })
    ];

    const { comfortByPresence } = summarizeHVACData(records, 30);

    // Runtime is still counted, but with no valid targets the setpoint stats
    // are null rather than fabricated 0-degree values.
    assert.ok(comfortByPresence.home.coolingRuntimeHours > 0);
    assert.equal(comfortByPresence.home.avgCoolingTarget, null);
    assert.equal(comfortByPresence.home.avgIndoorMinusCoolingTarget, null);
});

function round2(value) {
    return Math.round(value * 100) / 100;
}
