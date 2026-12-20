import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHistoryStore } from '../lib/history.mjs';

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
