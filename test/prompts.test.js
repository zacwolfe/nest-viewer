const test = require('node:test');
const assert = require('node:assert/strict');

const { buildHVACAnalysisPrompt } = require('../ai/prompts/buildHVACAnalysisPrompt');

test('buildHVACAnalysisPrompt enforces markdown sections', () => {
    const prompt = buildHVACAnalysisPrompt({ analysisPeriodDays: 30 });
    assert.match(prompt, /## Observations/);
    assert.match(prompt, /## Possible Issues/);
    assert.match(prompt, /## Recommendations/);
});

test('buildHVACAnalysisPrompt mentions presence/setpoint summary sections', () => {
    const prompt = buildHVACAnalysisPrompt({ analysisPeriodDays: 30 });
    assert.match(prompt, /presenceBreakdown/);
    assert.match(prompt, /setpointChanges/);
    assert.match(prompt, /comfortByPresence/);
});

test('buildHVACAnalysisPrompt points at comfortByPresence.home as the setpoint-reach signal', () => {
    const prompt = buildHVACAnalysisPrompt({ analysisPeriodDays: 30 });
    assert.match(prompt, /comfortByPresence\.home/);
    assert.match(prompt, /all[- ]interval|ALL intervals|mix/i);
});

test('buildHVACAnalysisPrompt frames away/Eco setpoints as deliberate, not a fault', () => {
    const prompt = buildHVACAnalysisPrompt({ analysisPeriodDays: 30 });
    assert.match(prompt, /(away|eco)[\s\S]{0,120}(deliberate|intentional|relax|expected)/i);
    assert.match(prompt, /(must NOT|not)[\s\S]{0,80}(fault|failing)/i);
});

test('buildHVACAnalysisPrompt works with an empty summary', () => {
    const prompt = buildHVACAnalysisPrompt({});
    assert.equal(typeof prompt, 'string');
    assert.match(prompt, /## Observations/);
    assert.match(prompt, /## Possible Issues/);
    assert.match(prompt, /## Recommendations/);
    assert.match(prompt, /presenceBreakdown/);
    assert.match(prompt, /setpointChanges/);
    assert.match(prompt, /comfortByPresence/);
});
