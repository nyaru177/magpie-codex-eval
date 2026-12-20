import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const ALLOWED_TAGS = new Set(['', 'normal', 'degraded', 'anomaly', 'recheck']);
const MAX_RUNS = 200;
const MAX_ARTWORKS = 120;
const MAX_ARTWORK_BYTES = 32 * 1024 * 1024;
const MAX_STORED_TEXT = 64 * 1024;
const RUN_ID_RE = /^[a-f0-9]{16,48}$/;
const PREVIEW_ID_RE = /^[a-f0-9]{48}$/;

function clamp(value, limit = MAX_STORED_TEXT) {
  const text = String(value ?? '');
  return text.length > limit ? `${text.slice(0, limit)}\n…（内容过长，已截断）` : text;
}

async function atomicWrite(targetPath, data, mode = 0o600) {
  const tmpPath = `${targetPath}.${randomBytes(6).toString('hex')}.tmp`;
  await writeFile(tmpPath, data, { mode });
  try {
    await rename(tmpPath, targetPath);
  } catch {
    try {
      await copyFile(tmpPath, targetPath);
      await unlink(tmpPath).catch(() => {});
    } catch (error) {
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
  }
}

async function readJsonSafe(path, fallback) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback;
    return fallback;
  }
}

function summarizeVerdict(item) {
  const result = item?.result;
  if (!result) return item?.status || 'failed';
  if (result.kind === 'candy') {
    if (!result.graded) return 'no_samples';
    return result.correct === result.graded ? 'pass' : result.correct > 0 ? 'partial' : 'fail';
  }
  if (result.kind === 'fingerprint') return result.verdict?.code || 'no_samples';
  if (result.kind === 'pelican') return result.error ? 'failed' : 'generated';
  if (result.kind === 'custom') return result.error ? 'failed' : 'done';
  return item?.status || 'completed';
}

function sanitizeResultForStorage(result) {
  if (!result || typeof result !== 'object') return null;
  const copy = structuredClone(result);
  if (copy.kind === 'candy') {
    for (const record of copy.records || []) record.answer = clamp(record.answer, 16 * 1024);
  } else if (copy.kind === 'fingerprint') {
    for (const sample of copy.samples || []) sample.text = clamp(sample.text, 16 * 1024);
    if (copy.attribution && Array.isArray(copy.attribution.results)) {
      copy.attribution.results = copy.attribution.results.slice(0, 12);
    }
  } else if (copy.kind === 'pelican') {
    delete copy.page;
    copy.answer = clamp(copy.answer, MAX_STORED_TEXT);
  } else if (copy.kind === 'custom') {
    copy.answer = clamp(copy.answer, MAX_STORED_TEXT);
    copy.reasoning = clamp(copy.reasoning, 16 * 1024);
    copy.prompt = clamp(copy.prompt, 8 * 1024);
  }
  return copy;
}

function sanitizeRunForStorage(run) {
  const items = (run.items || []).map((item) => ({
    itemId: item.itemId,
    account: {
      pin: item.account?.pin || '',
      id: item.account?.id || '',
      label: item.account?.label || '',
      user: item.account?.user || '',
      provider: item.account?.provider || '',
      providerName: item.account?.providerName || '',
      kind: item.account?.kind || 'account',
      plan: item.account?.plan || '',
      on: item.account?.on !== false,
    },
    status: item.status,
    canceled: Boolean(item.canceled),
    error: clamp(item.error || '', 1000),
    startedAt: item.startedAt || null,
    endedAt: item.endedAt || null,
    durationMs: item.durationMs || 0,
    ttftMs: item.ttftMs ?? null,
    session: item.session || null,
    routeCheck: item.routeCheck || 'unverified',
    routeDetail: item.routeDetail || null,
    quotaBefore: item.quotaBefore || null,
    quotaAfter: item.quotaAfter || null,
    quotaDelta5h: item.quotaDelta5h ?? null,
    previewId: item.previewId || null,
    hasScript: Boolean(item.hasScript),
    tag: ALLOWED_TAGS.has(item.tag) ? item.tag : '',
    note: clamp(item.note || '', 300),
    result: sanitizeResultForStorage(item.result),
  }));

  return {
    id: run.id,
    test: run.test,
    model: run.model,
    effort: run.effort || '',
    requestMode: run.requestMode || 'responses',
    runs: run.runs || 1,
    variant: run.variant || 'original',
    customPrompt: clamp(run.customPrompt || '', 8 * 1024),
    concurrency: run.concurrency || 1,
    staggerMs: run.staggerMs || 0,
    status: run.status,
    canceled: Boolean(run.canceled),
    startedAt: run.startedAt || Date.now(),
    endedAt: run.endedAt || Date.now(),
    durationMs: run.durationMs || 0,
    progress: run.progress || { completed: items.length, total: items.length },
    counts: run.counts || {},
    totalUsage: run.totalUsage || { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    items,
  };
}

function buildSummary(stored) {
  return {
    id: stored.id,
    test: stored.test,
    model: stored.model,
    effort: stored.effort || '',
    requestMode: stored.requestMode || 'responses',
    runs: stored.runs || 1,
    variant: stored.variant || 'original',
    customPrompt: stored.customPrompt ? stored.customPrompt.slice(0, 200) : '',
    status: stored.status,
    canceled: Boolean(stored.canceled),
    startedAt: stored.startedAt,
    endedAt: stored.endedAt,
    durationMs: stored.durationMs,
    counts: stored.counts || {},
    totalUsage: stored.totalUsage || { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
    accounts: (stored.items || []).map((item) => ({
      itemId: item.itemId,
      pin: item.account?.pin || '',
      label: item.account?.label || '',
      user: item.account?.user || '',
      plan: item.account?.plan || '',
      status: item.status,
      verdictCode: summarizeVerdict(item),
      tag: item.tag || '',
      quotaDelta5h: item.quotaDelta5h ?? null,
    })),
  };
}

export function createHistoryStore({ dataDir }) {
  const runsDir = join(dataDir, 'runs');
  const artworksDir = join(dataDir, 'artworks');
  const indexPath = join(dataDir, 'index.json');
  let writeChain = Promise.resolve();

  const serialize = (fn) => {
    const task = writeChain.then(fn, fn);
    writeChain = task.catch(() => {});
    return task;
  };

  async function ensureDirs() {
    await mkdir(runsDir, { recursive: true, mode: 0o700 });
    await mkdir(artworksDir, { recursive: true, mode: 0o700 });
  }

  async function pruneArtworks() {
    const names = await readdir(artworksDir).catch(() => []);
    const entries = [];
    let totalBytes = 0;
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const full = join(artworksDir, name);
      const info = await stat(full).catch(() => null);
      if (!info) continue;
      totalBytes += info.size;
      entries.push({ full, mtimeMs: info.mtimeMs, size: info.size });
    }
    if (entries.length <= MAX_ARTWORKS && totalBytes <= MAX_ARTWORK_BYTES) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    while (entries.length > 0 && (entries.length > MAX_ARTWORKS || totalBytes > MAX_ARTWORK_BYTES)) {
      const oldest = entries.shift();
      totalBytes -= oldest.size;
      await rm(oldest.full, { force: true }).catch(() => {});
    }
  }

  async function removeRunFiles(stored) {
    for (const item of stored?.items || []) {
      if (item?.previewId && PREVIEW_ID_RE.test(item.previewId)) {
        await rm(join(artworksDir, `${item.previewId}.json`), { force: true }).catch(() => {});
      }
    }
    if (stored?.id && RUN_ID_RE.test(stored.id)) {
      await rm(join(runsDir, `${stored.id}.json`), { force: true }).catch(() => {});
    }
  }

  return {
    dataDir,
    saveRun(run) {
      if (!run?.id || !RUN_ID_RE.test(run.id)) return Promise.resolve(null);
      return serialize(async () => {
        await ensureDirs();
        const stored = sanitizeRunForStorage(run);
        await atomicWrite(join(runsDir, `${stored.id}.json`), JSON.stringify(stored));
        const index = await readJsonSafe(indexPath, []);
        const list = Array.isArray(index) ? index.filter((item) => item && item.id !== stored.id) : [];
        list.unshift(buildSummary(stored));
        list.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
        while (list.length > MAX_RUNS) {
          const dropped = list.pop();
          if (dropped?.id && RUN_ID_RE.test(dropped.id)) {
            const oldRun = await readJsonSafe(join(runsDir, `${dropped.id}.json`), null);
            await removeRunFiles(oldRun || { id: dropped.id });
          }
        }
        await atomicWrite(indexPath, JSON.stringify(list));
        return stored;
      });
    },

    async listRuns({ test = '', account = '', tag = '', q = '', limit = 50, offset = 0 } = {}) {
      const index = await readJsonSafe(indexPath, []);
      let rows = Array.isArray(index) ? index : [];
      if (test && test !== 'all') rows = rows.filter((row) => row.test === test);
      if (account) rows = rows.filter((row) => (row.accounts || []).some((a) => a.pin === account || a.user === account || a.label === account));
      if (tag) rows = rows.filter((row) => (row.accounts || []).some((a) => a.tag === tag));
      const needle = String(q || '').trim().toLowerCase();
      if (needle) {
        rows = rows.filter((row) => {
          const hay = [
            row.model, row.test, row.customPrompt,
            ...(row.accounts || []).flatMap((a) => [a.label, a.user, a.pin, a.tag]),
          ].filter(Boolean).join(' ').toLowerCase();
          return hay.includes(needle);
        });
      }
      const total = rows.length;
      const start = Math.max(0, Number(offset) || 0);
      const size = Math.min(200, Math.max(1, Number(limit) || 50));
      return { total, items: rows.slice(start, start + size) };
    },

    async getRun(runId) {
      if (!RUN_ID_RE.test(String(runId || ''))) return null;
      return readJsonSafe(join(runsDir, `${runId}.json`), null);
    },

    updateItemTag(runId, itemId, { tag = '', note } = {}) {
      if (!RUN_ID_RE.test(String(runId || ''))) return Promise.resolve(null);
      const nextTag = String(tag ?? '');
      if (!ALLOWED_TAGS.has(nextTag)) {
        const err = new Error('不支持的标签类型。');
        err.status = 400;
        return Promise.reject(err);
      }
      return serialize(async () => {
        const runPath = join(runsDir, `${runId}.json`);
        const stored = await readJsonSafe(runPath, null);
        if (!stored) return null;
        const target = (stored.items || []).find((item) => item.itemId === itemId);
        if (!target) return null;
        target.tag = nextTag;
        if (note !== undefined) target.note = clamp(note, 300);
        await atomicWrite(runPath, JSON.stringify(stored));
        const index = await readJsonSafe(indexPath, []);
        if (Array.isArray(index)) {
          const entry = index.find((row) => row.id === runId);
          if (entry && Array.isArray(entry.accounts)) {
            const acct = entry.accounts.find((a) => a.itemId === itemId);
            if (acct) acct.tag = nextTag;
            await atomicWrite(indexPath, JSON.stringify(index));
          }
        }
        return target;
      });
    },

    deleteRun(runId) {
      if (!RUN_ID_RE.test(String(runId || ''))) return Promise.resolve(false);
      return serialize(async () => {
        const stored = await readJsonSafe(join(runsDir, `${runId}.json`), null);
        await removeRunFiles(stored || { id: runId });
        const index = await readJsonSafe(indexPath, []);
        const list = Array.isArray(index) ? index.filter((row) => row && row.id !== runId) : [];
        await ensureDirs();
        await atomicWrite(indexPath, JSON.stringify(list));
        return Boolean(stored);
      });
    },

    clearAll() {
      return serialize(async () => {
        await rm(runsDir, { recursive: true, force: true }).catch(() => {});
        await rm(artworksDir, { recursive: true, force: true }).catch(() => {});
        await ensureDirs();
        await atomicWrite(indexPath, '[]');
      });
    },

    saveArtwork(previewId, artwork) {
      if (!PREVIEW_ID_RE.test(String(previewId || '')) || !artwork?.html) return Promise.resolve(false);
      return serialize(async () => {
        await ensureDirs();
        const payload = JSON.stringify({
          kind: artwork.kind || 'original',
          html: String(artwork.html),
          hasScript: Boolean(artwork.hasScript),
        });
        await atomicWrite(join(artworksDir, `${previewId}.json`), payload);
        await pruneArtworks();
        return true;
      });
    },

    async loadArtwork(previewId) {
      if (!PREVIEW_ID_RE.test(String(previewId || ''))) return null;
      return readJsonSafe(join(artworksDir, `${previewId}.json`), null);
    },
  };
}
