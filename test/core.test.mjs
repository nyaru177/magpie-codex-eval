import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runCandy, runCustom, runFingerprint, runPelican, fingerprintVerdict } from '../lib/core.mjs';
import { candyPrompt, detectScripts, extractCode, hasStandalone21, pelicanPage } from '../lib/prompts.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/analyze.json', import.meta.url), 'utf8'));
const account = { pin: 'codex/seat-a', label: 'Seat A', provider: 'codex', on: true, models: ['codex/gpt-6.1-sol'] };
const model = 'codex/gpt-6.1-sol';
const usage = { inputTokens: 10, outputTokens: 3, reasoningTokens: 1 };
const route = { provider: 'codex', model: 'codex/gpt-6.1-sol' };

function mockGateway(handler) {
  return {
    calls: [],
    async generate(input) {
      this.calls.push(input);
      return handler(input, this.calls.length);
    },
  };
}

test('standalone 21 grading and prompt helpers', () => {
  assert.equal(hasStandalone21('答案是 21。'), true);
  assert.equal(hasStandalone21('121'), false);
  assert.equal(hasStandalone21('210'), false);
  assert.equal(hasStandalone21('答案是21個'), true);
  assert.ok(candyPrompt.includes('五角星形'));
  assert.equal(extractCode('前言\n```html\n<div>hi</div>\n```\n结尾', 'html'), '<div>hi</div>');
  assert.equal(extractCode('<svg></svg>', 'svg'), '<svg></svg>');
  assert.equal(pelicanPage('<svg></svg>', 'all-in-one').html.includes('width: 100%'), true);
  assert.equal(pelicanPage('没有代码', 'original').error.includes('HTML'), true);
  assert.equal(detectScripts('<script>alert(1)</script>'), true);
  assert.equal(detectScripts('<svg><circle/></svg>'), false);
});

test('candy runs pin every request to the chosen account and sum usage', async () => {
  const gateway = mockGateway(async (input) => {
    assert.equal(input.account.pin, account.pin);
    assert.equal(input.model, model);
    assert.equal(input.prompt, candyPrompt);
    return { text: '答案是 21', usage, route, session: 's1', ttftMs: 50 };
  });
  const result = await runCandy({ gateway, account, model, runs: 2 });
  assert.equal(gateway.calls.length, 2);
  assert.equal(result.correct, 2);
  assert.equal(result.graded, 2);
  assert.equal(result.accuracy, 1);
  assert.equal(result.planned, 2);
  assert.equal(result.usage.inputTokens, 20);
  assert.equal(result.records[0].route.provider, 'codex');
});

test('candy records wrong answers and non-retryable failures without switching accounts', async () => {
  const gateway = mockGateway(async (input) => {
    if (input.model === 'codex/broken') {
      const error = new Error('HTTP 401');
      error.retryable = false;
      throw error;
    }
    return { text: '121', usage, route };
  });
  const wrong = await runCandy({ gateway, account, model, runs: 1 });
  assert.equal(wrong.wrong, 1);
  assert.equal(wrong.accuracy, 0);
  const failed = await runCandy({ gateway, account, model: 'codex/broken', runs: 1 });
  assert.equal(failed.failed, 1);
  assert.equal(failed.graded, 0);
  assert.equal(failed.records[0].error, 'HTTP 401');
});

test('pelican detects scripts and returns sandbox-ready HTML or SVG', async () => {
  const gateway = mockGateway(async () => ({ text: '```html\n<!doctype html><h1>pelican</h1><script>x=1</script>\n```', usage, route }));
  const result = await runPelican({ gateway, account, model, variant: 'original' });
  assert.equal(result.kind, 'pelican');
  assert.equal(result.error, undefined);
  assert.equal(result.hasScript, true);
  assert.match(result.page, /<h1>pelican<\/h1>/);
});

test('runCustom emits live streaming deltas and returns answer metadata', async () => {
  const events = [];
  const gateway = mockGateway(async (input) => {
    input.onDelta?.({ phase: 'output', textLength: 6, reasoningLength: 0, textPreview: 'Ciallo', ttftMs: 42 });
    return { text: 'Ciallo～', reasoning: 'greet', usage, route, session: 'custom-s1', ttftMs: 42 };
  });
  const result = await runCustom({
    gateway, account, model, prompt: 'Ciallo',
    onChange: (patch) => events.push(patch),
  });
  assert.equal(result.kind, 'custom');
  assert.equal(result.answer, 'Ciallo～');
  assert.equal(result.ttftMs, 42);
  assert.ok(events.some((e) => e.live?.streamPreview === 'Ciallo'));
});

test('fingerprint runs three pinned samples and attributes with the ported detector', async () => {
  const text = fixture[0].outputs[0].text;
  const gateway = mockGateway(async (input) => {
    assert.equal(input.account.pin, account.pin);
    assert.equal(input.model, model);
    return { text, usage, route };
  });
  const result = await runFingerprint({ gateway, account, model });
  assert.equal(gateway.calls.length, 3);
  assert.equal(result.samples.length, 3);
  assert.equal(result.samples.every((sample) => sample.valid), true);
  assert.equal(result.attribution.used_outputs, 3);
  assert.equal(result.attribution.results.length, 84);
  assert.equal(result.bank.model_count, 84);
  assert.equal(result.usage.inputTokens, 30);
});

test('fingerprint verdict aliases and partial decisions', () => {
  assert.deepEqual(fingerprintVerdict('gpt-6.1-sol', { prediction: 'gpt-6-astra' }), { code: 'match', match: true });
  assert.deepEqual(fingerprintVerdict('deepseek-flash', { prediction: 'deepseek-v4.1-flash-1017' }), { code: 'match', match: true });
  assert.deepEqual(fingerprintVerdict('deepseek-flash', { prediction: 'deepseek-v4.1-flash-1214' }), { code: 'match', match: true });
  assert.deepEqual(fingerprintVerdict('deepseek-v4.1-flash-1017', { prediction: 'deepseek-v4.1-flash-1214' }), { code: 'differs', match: false });
  assert.deepEqual(fingerprintVerdict('gpt-6.2-sol', { prediction: 'gpt-6-astra' }), { code: 'differs', match: false });
  assert.deepEqual(fingerprintVerdict('gpt-6.2-sol', { prediction: 'gpt-6-astra', decision: 'partial' }), { code: 'partial', match: false });
  assert.deepEqual(fingerprintVerdict('gpt-6.2-sol', { decision: 'not_model' }), { code: 'not_model', match: false });
  assert.deepEqual(fingerprintVerdict('gpt-6.2-sol', null), { code: 'no_samples', match: false });
});
