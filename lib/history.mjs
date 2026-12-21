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

export function summarizeVerdict(item) {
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

export function inferTag({ test, status, verdictCode } = {}) {
  if (status === 'canceled' || status === 'skipped') return '';
  if (status === 'failed') return 'anomaly';
  if (test === 'fingerprint') {
    if (verdictCode === 'match') return 'normal';
    if (verdictCode === 'differs') return 'degraded';
    if (verdictCode === 'partial') return 'recheck';
    if (verdictCode === 'not_model' || verdictCode === 'no_samples') return 'anomaly';
    return '';
  }
  if (test === 'candy') {
    if (verdictCode === 'pass') return 'normal';
    if (verdictCode === 'partial' || verdictCode === 'fail') return 'degraded';
    if (verdictCode === 'no_samples') return 'anomaly';
    return '';
  }
  return '';
}

export function effectiveTag(test, entry) {
  const stored = String(entry?.tag || '');
  if (stored && ALLOWED_TAGS.has(stored)) return stored;
  if (entry?.tagManual) return '';
  const verdictCode = entry?.verdictCode || summarizeVerdict(entry);
  return inferTag({ test, status: entry?.status, verdictCode });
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
    tagManual: Boolean(item.tagManual),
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
      provider: item.account?.provider || '',
      providerName: item.account?.providerName || '',
      status: item.status,
      verdictCode: summarizeVerdict(item),
      tag: item.tag || '',
      tagManual: Boolean(item.tagManual),
      quotaDelta5h: item.quotaDelta5h ?? null,
    })),
  };
}

const PREF_TESTS = new Set(['pelican', 'candy', 'fingerprint', 'custom']);
const PREF_VARIANTS = new Set(['original', 'all-in-one']);
const PREF_EFFORTS = new Set(['', 'minimal', 'low', 'medium', 'high', 'xhigh']);
const PREF_STAGGERS = new Set(['0', '2000', '5000', '15000']);
const PREF_MODES = new Set(['responses', 'chat']);

function sanitizePrefs(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  if (Array.isArray(raw.selectedPins)) {
    out.selectedPins = [...new Set(
      raw.selectedPins
        .filter((v) => typeof v === 'string' && v.trim())
        .map((v) => v.trim().slice(0, 200)),
    )].slice(0, 200);
  }
  if (typeof raw.providerFilter === 'string' && raw.providerFilter.trim()) {
    out.providerFilter = raw.providerFilter.trim().slice(0, 80);
  }
  if (typeof raw.model === 'string') {
    const m = raw.model.trim().slice(0, 200);
    if (m) out.model = m;
  }
  if (typeof raw.test === 'string' && PREF_TESTS.has(raw.test)) out.test = raw.test;
  if (typeof raw.variant === 'string' && PREF_VARIANTS.has(raw.variant)) out.variant = raw.variant;
  if (raw.runs !== undefined && raw.runs !== '') {
    const n = Math.floor(Number(raw.runs));
    if (Number.isFinite(n)) out.runs = String(Math.min(10, Math.max(1, n)));
  }
  if (typeof raw.effort === 'string' && PREF_EFFORTS.has(raw.effort)) out.effort = raw.effort;
  if (raw.concurrency !== undefined && raw.concurrency !== '') {
    const n = Math.floor(Number(raw.concurrency));
    if (Number.isFinite(n)) out.concurrency = String(Math.min(6, Math.max(1, n)));
  }
  if (raw.stagger !== undefined && raw.stagger !== null) {
    const s = String(raw.stagger);
    if (PREF_STAGGERS.has(s)) out.stagger = s;
  }
  if (typeof raw.requestMode === 'string' && PREF_MODES.has(raw.requestMode)) out.requestMode = raw.requestMode;
  if (typeof raw.customPrompt === 'string') out.customPrompt = raw.customPrompt.slice(0, 8000);
  return out;
}

export function createHistoryStore({ dataDir }) {
  const runsDir = join(dataDir, 'runs');
  const artworksDir = join(dataDir, 'artworks');
  const indexPath = join(dataDir, 'index.json');
  const prefsPath = join(dataDir, 'prefs.json');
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
      let rows = (Array.isArray(index) ? index : []).filter(Boolean).map((row) => ({
        ...row,
        accounts: Array.isArray(row.accounts)
          ? row.accounts.map((a) => ({ ...a, tag: effectiveTag(row.test, a) }))
          : [],
      }));
      if (test && test !== 'all') rows = rows.filter((row) => row.test === test);
      if (account) rows = rows.filter((row) => row.accounts.some((a) => a.pin === account || a.user === account || a.label === account));
      if (tag) rows = rows.filter((row) => row.accounts.some((a) => a.tag === tag));
      const needle = String(q || '').trim().toLowerCase();
      if (needle) {
        rows = rows.filter((row) => {
          const hay = [
            row.model, row.test, row.customPrompt,
            ...row.accounts.flatMap((a) => [a.label, a.user, a.pin, a.tag]),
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
      const stored = await readJsonSafe(join(runsDir, `${runId}.json`), null);
      if (!stored) return null;
      return {
        ...stored,
        items: (stored.items || []).map((item) => ({
          ...item,
          tag: effectiveTag(stored.test, item),
        })),
      };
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
        target.tagManual = true;
        if (note !== undefined) target.note = clamp(note, 300);
        await atomicWrite(runPath, JSON.stringify(stored));
        const index = await readJsonSafe(indexPath, []);
        if (Array.isArray(index)) {
          const entry = index.find((row) => row.id === runId);
          if (entry && Array.isArray(entry.accounts)) {
            const acct = entry.accounts.find((a) => a.itemId === itemId);
            if (acct) {
              acct.tag = nextTag;
              acct.tagManual = true;
            }
            await atomicWrite(indexPath, JSON.stringify(index));
          }
        }
        return target;
      });
    },

    async computeStats({ days = '', test = '', model = '', provider = '' } = {}) {
      const index = await readJsonSafe(indexPath, []);
      const summaries = (Array.isArray(index) ? index : []).filter((row) => row?.id && RUN_ID_RE.test(row.id));
      const loaded = await Promise.all(summaries.map(async (summary) => {
        const full = await readJsonSafe(join(runsDir, `${summary.id}.json`), null);
        if (full && Array.isArray(full.items)) return full;
        return {
          ...summary,
          items: (summary.accounts || []).map((a) => ({
            itemId: a.itemId,
            account: {
              pin: a.pin || '',
              label: a.label || a.user || a.pin || '',
              user: a.user || '',
              plan: a.plan || '',
              provider: a.provider || (a.pin?.includes('/') ? a.pin.split('/')[0] : ''),
              providerName: a.providerName || '',
            },
            status: a.status,
            verdictCode: a.verdictCode,
            tag: a.tag || '',
            tagManual: Boolean(a.tagManual),
            quotaDelta5h: a.quotaDelta5h ?? null,
            result: null,
          })),
        };
      }));

      // Collect global filter choices before applying active filters.
      const modelSet = new Set();
      const providerMap = new Map();
      for (const run of loaded) {
        if (run.model) modelSet.add(run.model);
        for (const item of run.items || []) {
          const pId = item.account?.provider || (item.account?.pin?.includes('/') ? item.account.pin.split('/')[0] : '');
          if (pId && !providerMap.has(pId)) {
            providerMap.set(pId, item.account?.providerName || pId);
          }
        }
      }
      const filters = {
        models: [...modelSet].sort((a, b) => a.localeCompare(b)),
        providers: [...providerMap.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
      };

      const daysNum = Number(days);
      const cutoff = Number.isFinite(daysNum) && daysNum > 0 ? Date.now() - daysNum * 86_400_000 : 0;

      const overview = {
        runs: 0,
        items: 0,
        normal: 0,
        degraded: 0,
        anomaly: 0,
        recheck: 0,
        untagged: 0,
        taggedCount: 0,
        degradedRate: null,
        normalRate: null,
        totalTokens: 0,
        totalDurationMs: 0,
        avgDurationMs: 0,
        totalQuotaDelta5h: 0,
        fpTotal: 0,
        fpMatch: 0,
        fpDiffers: 0,
        fpPartial: 0,
        candyCorrect: 0,
        candyGraded: 0,
      };
      const byTest = {};
      const fpModelMap = new Map();
      const accountMap = new Map();
      let timedItems = 0;

      for (const run of loaded) {
        if (cutoff && (run.startedAt || 0) < cutoff) continue;
        if (test && test !== 'all' && run.test !== test) continue;
        if (model && run.model !== model) continue;

        const matchingItems = (run.items || []).filter((item) => {
          if (['queued', 'running', 'canceled', 'skipped'].includes(item.status)) return false;
          if (provider) {
            const pId = item.account?.provider || (item.account?.pin?.includes('/') ? item.account.pin.split('/')[0] : '');
            if (pId !== provider) return false;
          }
          return true;
        });
        if (matchingItems.length === 0) continue;

        overview.runs++;
        const testBucket = byTest[run.test] || (byTest[run.test] = {
          runs: 0, items: 0, normal: 0, degraded: 0, anomaly: 0, recheck: 0, untagged: 0,
        });
        testBucket.runs++;

        for (const item of matchingItems) {
          const tag = effectiveTag(run.test, item);
          const verdictCode = item.verdictCode || summarizeVerdict(item);
          const r = item.result;

          let itemTokens = 0;
          if (r?.usage) itemTokens = (r.usage.inputTokens || 0) + (r.usage.outputTokens || 0);
          else if (Array.isArray(r?.records)) {
            for (const rec of r.records) itemTokens += (rec.usage?.inputTokens || 0) + (rec.usage?.outputTokens || 0);
          }
          const durationMs = Number(item.durationMs) || 0;
          const ttftMs = Number.isFinite(item.ttftMs) ? Number(item.ttftMs) : null;
          const quotaDelta5h = typeof item.quotaDelta5h === 'number' && Number.isFinite(item.quotaDelta5h) ? item.quotaDelta5h : 0;

          overview.items++;
          testBucket.items++;
          if (tag === 'normal' || tag === 'degraded' || tag === 'anomaly' || tag === 'recheck') {
            overview[tag]++;
            testBucket[tag]++;
          } else {
            overview.untagged++;
            testBucket.untagged++;
          }
          overview.totalTokens += itemTokens;
          overview.totalQuotaDelta5h += quotaDelta5h;
          if (durationMs > 0) {
            overview.totalDurationMs += durationMs;
            timedItems++;
          }

          let fpModel = '';
          let fpVerdict = '';
          if (run.test === 'fingerprint' && r?.kind === 'fingerprint') {
            fpVerdict = r.verdict?.code || verdictCode;
            fpModel = r.attribution?.prediction_name || r.attribution?.prediction || '';
            overview.fpTotal++;
            if (fpVerdict === 'match') overview.fpMatch++;
            else if (fpVerdict === 'differs') overview.fpDiffers++;
            else if (fpVerdict === 'partial') overview.fpPartial++;
            if (fpModel) {
              const entry = fpModelMap.get(fpModel) || { model: fpModel, count: 0, matchCount: 0, mismatchCount: 0 };
              entry.count++;
              if (fpVerdict === 'match') entry.matchCount++;
              else if (fpVerdict === 'differs') entry.mismatchCount++;
              fpModelMap.set(fpModel, entry);
            }
          }

          let candyC = 0;
          let candyG = 0;
          if (run.test === 'candy' && r?.kind === 'candy') {
            candyC = Number(r.correct) || 0;
            candyG = Number(r.graded) || 0;
            overview.candyCorrect += candyC;
            overview.candyGraded += candyG;
          }

          const pin = item.account?.pin || item.account?.label || 'unknown';
          let acct = accountMap.get(pin);
          if (!acct) {
            const pId = item.account?.provider || (pin.includes('/') ? pin.split('/')[0] : '');
            acct = {
              pin,
              label: item.account?.label || item.account?.user || pin,
              provider: pId,
              providerName: item.account?.providerName || pId,
              plan: item.account?.plan || '',
              total: 0,
              normal: 0,
              degraded: 0,
              anomaly: 0,
              recheck: 0,
              untagged: 0,
              taggedCount: 0,
              degradedRate: null,
              normalRate: null,
              fpTotal: 0,
              fpMatch: 0,
              fpDiffers: 0,
              fpTopModels: new Map(),
              candyCorrect: 0,
              candyGraded: 0,
              totalTokens: 0,
              durationSum: 0,
              durationCount: 0,
              ttftSum: 0,
              ttftCount: 0,
              totalQuotaDelta5h: 0,
              latestAt: 0,
              latestTag: '',
              latestRunId: '',
              recent: [],
            };
            accountMap.set(pin, acct);
          }
          acct.total++;
          if (tag === 'normal' || tag === 'degraded' || tag === 'anomaly' || tag === 'recheck') acct[tag]++;
          else acct.untagged++;
          acct.totalTokens += itemTokens;
          acct.totalQuotaDelta5h += quotaDelta5h;
          if (durationMs > 0) { acct.durationSum += durationMs; acct.durationCount++; }
          if (ttftMs != null && ttftMs >= 0) { acct.ttftSum += ttftMs; acct.ttftCount++; }
          if (run.test === 'fingerprint' && r?.kind === 'fingerprint') {
            acct.fpTotal++;
            if (fpVerdict === 'match') acct.fpMatch++;
            else if (fpVerdict === 'differs') acct.fpDiffers++;
            if (fpModel) {
              const fm = acct.fpTopModels.get(fpModel) || { model: fpModel, count: 0, mismatch: 0 };
              fm.count++;
              if (fpVerdict === 'differs') fm.mismatch++;
              acct.fpTopModels.set(fpModel, fm);
            }
          }
          if (run.test === 'candy' && r?.kind === 'candy') {
            acct.candyCorrect += candyC;
            acct.candyGraded += candyG;
          }
          const at = item.startedAt || run.startedAt || 0;
          acct.recent.push({
            runId: run.id,
            itemId: item.itemId,
            test: run.test,
            model: run.model,
            tag,
            verdictCode,
            fpModel,
            at,
          });
          if (at >= acct.latestAt) {
            acct.latestAt = at;
            acct.latestTag = tag;
            acct.latestRunId = run.id;
          }
        }
      }

      overview.taggedCount = overview.normal + overview.degraded + overview.anomaly + overview.recheck;
      overview.degradedRate = overview.taggedCount > 0 ? overview.degraded / overview.taggedCount : null;
      overview.normalRate = overview.taggedCount > 0 ? overview.normal / overview.taggedCount : null;
      overview.avgDurationMs = timedItems > 0 ? overview.totalDurationMs / timedItems : 0;
      overview.totalQuotaDelta5h = Math.round(overview.totalQuotaDelta5h * 100) / 100;

      const fingerprintModels = [...fpModelMap.values()].sort((a, b) => b.count - a.count || b.mismatchCount - a.mismatchCount);
      const byAccount = [...accountMap.values()].map((acct) => {
        const taggedCount = acct.normal + acct.degraded + acct.anomaly + acct.recheck;
        const recent = acct.recent.sort((a, b) => b.at - a.at).slice(0, 10);
        const topFpList = [...acct.fpTopModels.values()].sort((a, b) => b.count - a.count);
        const topMismatch = topFpList.find((x) => x.mismatch > 0) || null;
        return {
          pin: acct.pin,
          label: acct.label,
          provider: acct.provider,
          providerName: acct.providerName,
          plan: acct.plan,
          total: acct.total,
          normal: acct.normal,
          degraded: acct.degraded,
          anomaly: acct.anomaly,
          recheck: acct.recheck,
          untagged: acct.untagged,
          taggedCount,
          degradedRate: taggedCount > 0 ? acct.degraded / taggedCount : null,
          normalRate: taggedCount > 0 ? acct.normal / taggedCount : null,
          fpTotal: acct.fpTotal,
          fpMatch: acct.fpMatch,
          fpDiffers: acct.fpDiffers,
          fpTopModel: topFpList[0]?.model || '',
          fpTopMismatch: topMismatch?.model || '',
          candyCorrect: acct.candyCorrect,
          candyGraded: acct.candyGraded,
          totalTokens: acct.totalTokens,
          avgDurationMs: acct.durationCount > 0 ? acct.durationSum / acct.durationCount : 0,
          avgTtftMs: acct.ttftCount > 0 ? acct.ttftSum / acct.ttftCount : null,
          totalQuotaDelta5h: Math.round(acct.totalQuotaDelta5h * 100) / 100,
          latestAt: acct.latestAt,
          latestTag: acct.latestTag,
          latestRunId: acct.latestRunId,
          recent,
        };
      }).sort((a, b) => (b.degradedRate ?? -1) - (a.degradedRate ?? -1) || b.degraded - a.degraded || b.total - a.total);

      return { generatedAt: Date.now(), filters, overview, byTest, fingerprintModels, byAccount };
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

    async loadPrefs() {
      const stored = await readJsonSafe(prefsPath, {});
      return sanitizePrefs(stored);
    },

    savePrefs(input) {
      const patch = sanitizePrefs(input);
      return serialize(async () => {
        await ensureDirs();
        const prev = sanitizePrefs(await readJsonSafe(prefsPath, {}));
        const merged = { ...prev, ...patch };
        await atomicWrite(prefsPath, JSON.stringify({ ...merged, updatedAt: Date.now() }));
        return merged;
      });
    },
  };
}
