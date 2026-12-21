import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHistoryStore, effectiveTag, inferTag } from '../lib/history.mjs';

test('history store persists runs, filters, tags, artworks, and blocks path traversal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-eval-hist-'));
  try {
    const store = createHistoryStore({ dataDir: dir });
    const runId = 'a'.repeat(24);
    const previewId = 'b'.repeat(48);
    const itemId = 'c'.repeat(16);

    await store.saveArtwork(previewId, { kind: 'original', html: '<h1>hi</h1>', hasScript: false });
    await store.saveRun({
      id: runId,
      test: 'pelican',
      model: 'codex/gpt-6.3-astra',
      status: 'completed',
      startedAt: 1700000000000,
      endedAt: 1700000002000,
      durationMs: 2000,
      counts: { total: 1, completed: 1, failed: 0, passed: 1 },
      totalUsage: { inputTokens: 10, outputTokens: 20, reasoningTokens: 5 },
      items: [{
        itemId,
        account: { pin: 'codex/u1', label: 'u1@example.com', user: 'u1@example.com', plan: 'plus', on: true },
        status: 'completed',
        previewId,
        result: { kind: 'pelican', answer: '```html\n<h1>hi</h1>\n```', page: '<h1>hi</h1>' },
        tag: '',
      }],
    });

    const loaded = await store.getRun(runId);
    assert.equal(loaded.id, runId);
    assert.equal(loaded.items[0].result.page, undefined);
    const art = await store.loadArtwork(previewId);
    assert.equal(art.html, '<h1>hi</h1>');

    // Path traversal rejected safely.
    assert.equal(await store.getRun('../index'), null);
    assert.equal(await store.loadArtwork('../secret'), null);

    await store.updateItemTag(runId, itemId, { tag: 'degraded', note: 'looks weak' });
    const tagged = await store.listRuns({ tag: 'degraded' });
    assert.equal(tagged.total, 1);
    assert.equal((await store.listRuns({ tag: 'normal' })).total, 0);
    await assert.rejects(() => store.updateItemTag(runId, itemId, { tag: 'invalid-tag' }), /标签/);

    await store.deleteRun(runId);
    assert.equal(await store.getRun(runId), null);
    assert.equal(await store.loadArtwork(previewId), null);
    assert.equal((await store.listRuns()).total, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('inferTag maps fingerprint/candy verdicts, respects manual clear, and computeStats aggregates legacy runs', async () => {
  assert.equal(inferTag({ test: 'fingerprint', status: 'completed', verdictCode: 'match' }), 'normal');
  assert.equal(inferTag({ test: 'fingerprint', status: 'completed', verdictCode: 'differs' }), 'degraded');
  assert.equal(inferTag({ test: 'fingerprint', status: 'completed', verdictCode: 'partial' }), 'recheck');
  assert.equal(inferTag({ test: 'fingerprint', status: 'completed', verdictCode: 'not_model' }), 'anomaly');
  assert.equal(inferTag({ test: 'fingerprint', status: 'completed', verdictCode: 'no_samples' }), 'anomaly');
  assert.equal(inferTag({ test: 'candy', status: 'completed', verdictCode: 'pass' }), 'normal');
  assert.equal(inferTag({ test: 'candy', status: 'completed', verdictCode: 'partial' }), 'degraded');
  assert.equal(inferTag({ test: 'candy', status: 'completed', verdictCode: 'fail' }), 'degraded');
  assert.equal(inferTag({ test: 'candy', status: 'completed', verdictCode: 'no_samples' }), 'anomaly');
  assert.equal(inferTag({ test: 'pelican', status: 'failed', verdictCode: 'failed' }), 'anomaly');
  assert.equal(inferTag({ test: 'pelican', status: 'canceled', verdictCode: 'canceled' }), '');
  assert.equal(inferTag({ test: 'pelican', status: 'completed', verdictCode: 'generated' }), '');
  assert.equal(effectiveTag('fingerprint', { status: 'completed', verdictCode: 'differs', tag: '', tagManual: true }), '');
  assert.equal(effectiveTag('fingerprint', { status: 'completed', verdictCode: 'differs', tag: '', tagManual: false }), 'degraded');

  const dir = mkdtempSync(join(tmpdir(), 'codex-eval-stats-'));
  try {
    const store = createHistoryStore({ dataDir: dir });
    const now = Date.now();
    const fpRunId = '1'.repeat(24);
    const candyRunId = '2'.repeat(24);

    // Legacy saved runs with empty tag (must infer retroactively).
    await store.saveRun({
      id: fpRunId,
      test: 'fingerprint',
      model: 'codex/gpt-6.3-astra',
      status: 'completed',
      startedAt: now - 3600_000,
      endedAt: now - 3500_000,
      durationMs: 100_000,
      counts: { total: 3, completed: 3, failed: 0, passed: 1, warned: 2 },
      totalUsage: { inputTokens: 300, outputTokens: 600, reasoningTokens: 30 },
      items: [
        {
          itemId: 'a'.repeat(16),
          account: { pin: 'codex/u1', label: 'u1@icloud.com', provider: 'codex', providerName: 'ChatGPT', plan: 'plus' },
          status: 'completed', durationMs: 30_000, ttftMs: 2500, quotaDelta5h: 0, tag: '',
          result: { kind: 'fingerprint', verdict: { code: 'match', match: true }, attribution: { prediction: 'gpt-6.3-astra', prediction_name: 'gpt-6.3-astra', used_outputs: 3 }, usage: { inputTokens: 100, outputTokens: 200, reasoningTokens: 10 } },
        },
        {
          itemId: 'b'.repeat(16),
          account: { pin: 'codex/u2', label: 'u2@icloud.com', provider: 'codex', providerName: 'ChatGPT', plan: 'plus' },
          status: 'completed', durationMs: 35_000, ttftMs: 4200, quotaDelta5h: 1, tag: '',
          result: { kind: 'fingerprint', verdict: { code: 'differs', match: false }, attribution: { prediction: 'gpt-5.6-luna', prediction_name: 'gpt-5.6-luna', used_outputs: 3 }, usage: { inputTokens: 100, outputTokens: 200, reasoningTokens: 10 } },
        },
        {
          itemId: 'c'.repeat(16),
          account: { pin: 'codex/u3', label: 'u3@icloud.com', provider: 'codex', providerName: 'ChatGPT', plan: 'plus' },
          status: 'completed', durationMs: 40_000, ttftMs: 5000, quotaDelta5h: 0, tag: '',
          result: { kind: 'fingerprint', verdict: { code: 'partial', match: false }, attribution: { prediction: 'gpt-5.6-luna', prediction_name: 'gpt-5.6-luna', used_outputs: 2 }, usage: { inputTokens: 100, outputTokens: 200, reasoningTokens: 10 } },
        },
      ],
    });

    await store.saveRun({
      id: candyRunId,
      test: 'candy',
      model: 'codex/gpt-6.3-astra',
      status: 'completed',
      startedAt: now - 1000_000,
      endedAt: now - 950_000,
      durationMs: 50_000,
      counts: { total: 2, completed: 2, failed: 0, passed: 1, warned: 1 },
      totalUsage: { inputTokens: 200, outputTokens: 100, reasoningTokens: 20 },
      items: [
        {
          itemId: 'd'.repeat(16),
          account: { pin: 'codex/u1', label: 'u1@icloud.com', provider: 'codex', providerName: 'ChatGPT', plan: 'plus' },
          status: 'completed', durationMs: 20_000, ttftMs: 1800, quotaDelta5h: 0, tag: '',
          result: { kind: 'candy', correct: 1, wrong: 0, graded: 1, usage: { inputTokens: 100, outputTokens: 50, reasoningTokens: 10 } },
        },
        {
          itemId: 'e'.repeat(16),
          account: { pin: 'codex/u2', label: 'u2@icloud.com', provider: 'codex', providerName: 'ChatGPT', plan: 'plus' },
          status: 'completed', durationMs: 25_000, ttftMs: 2200, quotaDelta5h: 0, tag: '',
          result: { kind: 'candy', correct: 0, wrong: 1, graded: 1, usage: { inputTokens: 100, outputTokens: 50, reasoningTokens: 10 } },
        },
      ],
    });

    // listRuns filters by inferred tags.
    const degList = await store.listRuns({ tag: 'degraded' });
    assert.equal(degList.total, 2);
    const loadedFp = await store.getRun(fpRunId);
    assert.equal(loadedFp.items[0].tag, 'normal');
    assert.equal(loadedFp.items[1].tag, 'degraded');
    assert.equal(loadedFp.items[2].tag, 'recheck');

    // computeStats aggregates cleanly.
    const stats = await store.computeStats();
    assert.equal(stats.overview.runs, 2);
    assert.equal(stats.overview.items, 5);
    assert.equal(stats.overview.normal, 2);
    assert.equal(stats.overview.degraded, 2);
    assert.equal(stats.overview.recheck, 1);
    assert.equal(stats.overview.fpTotal, 3);
    assert.equal(stats.overview.fpMatch, 1);
    assert.equal(stats.overview.candyCorrect, 1);
    assert.equal(stats.overview.candyGraded, 2);
    assert.equal(stats.fingerprintModels[0].model, 'gpt-5.6-luna');
    assert.equal(stats.fingerprintModels[0].count, 2);
    assert.equal(stats.byAccount[0].pin, 'codex/u2');
    assert.equal(stats.byAccount[0].degraded, 2);
    assert.equal(stats.byAccount[0].degradedRate, 1);

    // Filtering by test=candy narrows overview properly.
    const candyStats = await store.computeStats({ test: 'candy' });
    assert.equal(candyStats.overview.runs, 1);
    assert.equal(candyStats.overview.items, 2);
    assert.equal(candyStats.overview.degraded, 1);

    // Manual clear persists tagManual=true and stays untagged.
    await store.updateItemTag(candyRunId, 'e'.repeat(16), { tag: '' });
    const loadedCandy = await store.getRun(candyRunId);
    assert.equal(loadedCandy.items[1].tag, '');
    assert.equal(loadedCandy.items[1].tagManual, true);
    const afterClear = await store.computeStats({ test: 'candy' });
    assert.equal(afterClear.overview.degraded, 0);
    assert.equal(afterClear.overview.untagged, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prefs store persists sanitized UI preferences across store restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-eval-prefs-'));
  try {
    const store1 = createHistoryStore({ dataDir: dir });
    assert.deepEqual(await store1.loadPrefs(), {});
    const saved = await store1.savePrefs({
      selectedPins: ['codex/u1', 'codex/u1', '  codex/u2  '],
      providerFilter: 'codex',
      model: 'codex/gpt-6.3-astra',
      test: 'candy',
      variant: 'invalid-variant',
      runs: 99,
      effort: 'low',
      concurrency: 0,
      stagger: '15000',
      requestMode: 'chat',
      customPrompt: 'hello',
      secretToken: 'should-be-dropped',
    });
    assert.deepEqual(saved.selectedPins, ['codex/u1', 'codex/u2']);
    assert.equal(saved.providerFilter, 'codex');
    assert.equal(saved.model, 'codex/gpt-6.3-astra');
    assert.equal(saved.test, 'candy');
    assert.equal(saved.variant, undefined);
    assert.equal(saved.runs, '10');
    assert.equal(saved.effort, 'low');
    assert.equal(saved.concurrency, '1');
    assert.equal(saved.stagger, '15000');
    assert.equal(saved.requestMode, 'chat');
    assert.equal(saved.customPrompt, 'hello');
    assert.equal('secretToken' in saved, false);

    // Re-open store from disk.
    const store2 = createHistoryStore({ dataDir: dir });
    const reloaded = await store2.loadPrefs();
    assert.deepEqual(reloaded, saved);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
