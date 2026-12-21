import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { CANDY_MAX_RUNS, runCandy, runCustom, runFingerprint, runPelican } from './core.mjs';
import { pelicanVariants } from './prompts.mjs';
import { ALLOWED_TAGS, inferTag, summarizeVerdict } from './history.mjs';

const MAX_MEMORY_RUNS = 30;
const MAX_CONCURRENCY = 6;
const MAX_STAGGER_MS = 15_000;
const MAX_CUSTOM_PROMPT = 8_000;
const MAX_TEXT_PREVIEW = 8_000;

const emptyUsage = () => ({ inputTokens: 0, outputTokens: 0, reasoningTokens: 0 });

function statusError(status, message) {
  return Object.assign(new Error(message), { status });
}

function addUsage(total, next) {
  total.inputTokens += next?.inputTokens || 0;
  total.outputTokens += next?.outputTokens || 0;
  total.reasoningTokens += next?.reasoningTokens || 0;
  return total;
}

function clampText(value, limit = MAX_TEXT_PREVIEW) {
  const text = String(value ?? '');
  return text.length > limit ? `${text.slice(0, limit)}\n…（内容过长，已截断）` : text;
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason || new DOMException('Aborted', 'AbortError')); return; }
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const abort = () => { clearTimeout(timer); cleanup(); reject(signal.reason || new DOMException('Aborted', 'AbortError')); };
    const cleanup = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

function cleanResult(result) {
  if (!result) return null;
  const copy = structuredClone(result);
  if (copy.kind === 'candy') {
    for (const record of copy.records || []) record.answer = clampText(record.answer);
  }
  if (copy.kind === 'fingerprint') {
    for (const sample of copy.samples || []) sample.text = clampText(sample.text);
    if (copy.attribution) {
      copy.attribution.results = (copy.attribution.results || []).slice(0, 8);
    }
  }
  if (copy.kind === 'pelican') {
    delete copy.page;
  }
  if (copy.kind === 'custom') {
    copy.answer = clampText(copy.answer, 24_000);
    copy.reasoning = clampText(copy.reasoning, 8_000);
  }
  return copy;
}

function isPassedItem(item) {
  const r = item?.result;
  if (!r || item.status !== 'completed') return false;
  if (r.kind === 'candy') return r.graded > 0 && r.correct === r.graded;
  if (r.kind === 'fingerprint') return r.verdict?.code === 'match';
  if (r.kind === 'pelican') return !r.error;
  if (r.kind === 'custom') return !r.error;
  return false;
}

function isWarnedItem(item) {
  const r = item?.result;
  if (!r || item.status !== 'completed') return false;
  if (r.kind === 'candy') return r.graded > 0 && r.correct < r.graded;
  if (r.kind === 'fingerprint') return ['differs', 'partial', 'not_model'].includes(r.verdict?.code);
  return false;
}

function computeCounts(items) {
  const counts = { total: items.length, queued: 0, running: 0, completed: 0, failed: 0, canceled: 0, skipped: 0, passed: 0, warned: 0 };
  for (const item of items) {
    if (item.status in counts) counts[item.status]++;
    if (isPassedItem(item)) counts.passed++;
    else if (isWarnedItem(item)) counts.warned++;
  }
  return counts;
}

function computeTotalUsage(items) {
  const total = emptyUsage();
  for (const item of items) {
    const r = item.result;
    if (!r) continue;
    if (r.usage) addUsage(total, r.usage);
    else if (Array.isArray(r.records)) {
      for (const rec of r.records) addUsage(total, rec.usage);
    }
  }
  return total;
}

function computeRunStatus(items, runCanceled) {
  const counts = computeCounts(items);
  if (counts.queued > 0 || counts.running > 0) return 'running';
  if (runCanceled && counts.completed === 0) return 'canceled';
  if (counts.completed === 0 && (counts.failed > 0 || counts.skipped === counts.total)) return 'failed';
  if (counts.failed > 0 || counts.canceled > 0) return 'partial';
  return 'completed';
}

function verifyRoute(account, routeInfo) {
  if (!routeInfo || !routeInfo.pinned) return { check: 'unverified', detail: routeInfo || null };
  const expected = [account.pin, account.id, account.user].filter(Boolean).map((v) => String(v).toLowerCase());
  const pinnedLower = String(routeInfo.pinned).toLowerCase();
  const pinnedOk = expected.includes(pinnedLower);
  const tries = Array.isArray(routeInfo.tries) ? routeInfo.tries : [];
  const otherTried = tries.some((t) => {
    const who = String(t.who || '').toLowerCase();
    const id = String(t.id || '').toLowerCase();
    return (who && !expected.includes(who)) || (id && !expected.includes(id));
  });
  const otherServed = otherTried && tries.some((t) => !t.fail && t.status >= 200 && t.status < 300 && (() => {
    const who = String(t.who || '').toLowerCase();
    const id = String(t.id || '').toLowerCase();
    return (who && !expected.includes(who)) || (id && !expected.includes(id));
  })());
  if (otherServed) return { check: 'violation', detail: routeInfo };
  if (pinnedOk && !otherTried) return { check: 'verified', detail: routeInfo };
  if (pinnedOk) return { check: 'partial', detail: routeInfo };
  return { check: 'violation', detail: routeInfo };
}

function quotaSnapshotFrom(quotaMap, pin) {
  const q = quotaMap.get(pin);
  if (!q) return null;
  return {
    w5hUsed: q.w5h?.used ?? null,
    w5hRemaining: q.w5h?.remaining ?? null,
    w5hResetsAt: q.w5h?.resetsAt || null,
    w7dUsed: q.w7d?.used ?? null,
    w7dRemaining: q.w7d?.remaining ?? null,
    w7dResetsAt: q.w7d?.resetsAt || null,
  };
}

function publicItem(item) {
  return {
    itemId: item.itemId,
    account: item.account,
    status: item.status,
    canceled: item.canceled,
    error: item.error,
    startedAt: item.startedAt,
    endedAt: item.endedAt,
    durationMs: item.durationMs,
    ttftMs: item.ttftMs,
    session: item.session,
    routeCheck: item.routeCheck,
    routeDetail: item.routeDetail,
    quotaBefore: item.quotaBefore,
    quotaAfter: item.quotaAfter,
    quotaDelta5h: item.quotaDelta5h,
    progress: item.progress,
    live: item.live,
    records: item.records || [],
    samples: item.samples || [],
    result: item.result ? cleanResult(item.result) : null,
    previewId: item.previewId || null,
    hasScript: Boolean(item.hasScript),
    tag: item.tag || '',
    tagManual: Boolean(item.tagManual),
    note: item.note || '',
  };
}

function publicRun(run) {
  const items = run.items.map(publicItem);
  const counts = computeCounts(run.items);
  const doneCount = counts.completed + counts.failed + counts.canceled + counts.skipped;
  const totalUsage = computeTotalUsage(run.items);
  const base = {
    id: run.id,
    running: run.running,
    canceled: run.canceled,
    status: run.status,
    test: run.test,
    model: run.model,
    effort: run.effort,
    requestMode: run.requestMode,
    runs: run.runs,
    variant: run.variant,
    customPrompt: run.customPrompt,
    concurrency: run.concurrency,
    staggerMs: run.staggerMs,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    durationMs: run.durationMs,
    progress: { completed: doneCount, total: items.length },
    counts,
    totalUsage,
    savedToHistory: Boolean(run.savedToHistory),
    items,
  };
  // Mirror single-account fields for backwards compatibility with older callers.
  if (items.length === 1) {
    const only = items[0];
    base.account = only.account;
    base.error = only.error;
    base.result = only.result;
    base.previewId = only.previewId;
    base.records = only.records;
    base.samples = only.samples;
    base.live = only.live;
    base.progress = only.progress || base.progress;
  }
  return base;
}

export function createRunner({ gatewayFor, history, previews, defaultMode = 'responses' }) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(50);
  const runs = new Map();
  const runControllers = new Map();
  const itemControllers = new Map();
  let lastRunId = null;
  let lastQuotaFetch = { at: 0, promise: null };

  function emit(event, payload) {
    emitter.emit('event', { event, data: payload });
  }

  function refreshLastRunId() {
    lastRunId = [...runs.values()].sort((a, b) => b.startedAt - a.startedAt)[0]?.id || null;
  }

  function pruneMemoryRuns() {
    if (runs.size <= MAX_MEMORY_RUNS) return;
    const entries = [...runs.values()].filter((r) => !r.running).sort((a, b) => a.startedAt - b.startedAt);
    while (runs.size > MAX_MEMORY_RUNS && entries.length > 0) {
      const oldest = entries.shift();
      runs.delete(oldest.id);
    }
  }

  async function fetchQuotasCoalesced(gateway, force = false) {
    if (typeof gateway.listQuotas !== 'function') return new Map();
    const now = Date.now();
    if (!force && lastQuotaFetch.promise && now - lastQuotaFetch.at < 1500) {
      return lastQuotaFetch.promise;
    }
    const promise = gateway.listQuotas().then((list) => {
      const map = new Map();
      for (const entry of Array.isArray(list) ? list : []) {
        if (entry?.pin) map.set(entry.pin, entry);
      }
      return map;
    }).catch(() => new Map());
    lastQuotaFetch = { at: now, promise };
    return promise;
  }

  async function validateAndBuild(body) {
    if (!body || typeof body !== 'object') throw statusError(400, '测试参数格式不正确。');
    const test = String(body.test || '');
    if (!['candy', 'fingerprint', 'pelican', 'custom'].includes(test)) {
      throw statusError(400, '请选择糖果题、指纹检测、画鹈鹕或自定义测试。');
    }
    const rawPins = Array.isArray(body.accounts) && body.accounts.length > 0
      ? body.accounts
      : body.account ? [body.account] : [];
    const pins = [...new Set(rawPins.map((v) => String(v || '').trim()).filter(Boolean))];
    if (pins.length === 0) throw statusError(400, '请至少选择一个要测试的账号。');
    const model = String(body.model || '').trim();
    if (!model || !model.includes('/')) throw statusError(400, '请选择有效的模型。');
    const customPrompt = test === 'custom' ? String(body.customPrompt || '').trim() : '';
    if (test === 'custom' && !customPrompt) throw statusError(400, '请输入自定义提示词。');
    if (customPrompt.length > MAX_CUSTOM_PROMPT) throw statusError(400, `自定义提示词不能超过 ${MAX_CUSTOM_PROMPT} 字。`);

    const gateway = gatewayFor(defaultMode);
    const catalogAccounts = await gateway.listAccounts();
    const byPin = new Map(catalogAccounts.map((a) => [a.pin, a]));
    const resolved = [];
    for (const pin of pins) {
      const account = byPin.get(pin);
      if (!account) {
        if (pins.length === 1) throw statusError(400, '找不到所选账号，请刷新账号列表。');
        continue;
      }
      resolved.push(account);
    }
    if (resolved.length === 0) throw statusError(400, '所选账号均不存在，请刷新账号列表。');

    const compatible = resolved.filter((a) => (a.models || []).includes(model));
    if (compatible.length === 0) {
      throw statusError(400, pins.length === 1 ? '所选模型不在这个账号的可用模型清单中。' : '所选账号均不支持该模型。');
    }

    const effort = String(body.effort || '').trim();
    if (effort.length > 40 || /[\u0000-\u001f]/.test(effort)) throw statusError(400, '推理强度格式不正确。');
    const requestMode = ['responses', 'chat'].includes(body.requestMode) ? body.requestMode : defaultMode;
    const runsCount = test === 'candy' ? Math.min(CANDY_MAX_RUNS, Math.max(1, Number(body.runs) || 1)) : 1;
    const variant = test === 'pelican' && pelicanVariants[body.variant] ? body.variant : 'original';
    const concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(Number(body.concurrency) || 3)));
    const staggerMs = Math.min(MAX_STAGGER_MS, Math.max(0, Math.floor(Number(body.staggerMs) || 0)));

    return {
      test,
      accounts: resolved,
      model,
      effort: test === 'fingerprint' ? '' : effort,
      runs: runsCount,
      variant,
      customPrompt,
      requestMode,
      concurrency,
      staggerMs,
    };
  }

  async function executeRun(input) {
    const runId = randomBytes(12).toString('hex');
    const runController = new AbortController();
    runControllers.set(runId, runController);

    const quotaGateway = gatewayFor(input.requestMode);
    const quotasBefore = await fetchQuotasCoalesced(quotaGateway, true);

    const items = input.accounts.map((account) => {
      const supported = (account.models || []).includes(input.model);
      const itemId = randomBytes(8).toString('hex');
      const totalSteps = input.test === 'candy' ? input.runs : input.test === 'fingerprint' ? 3 : 1;
      return {
        itemId,
        account: {
          pin: account.pin,
          id: account.id,
          label: account.label,
          user: account.user || '',
          provider: account.provider,
          providerName: account.providerName || account.provider,
          kind: account.kind || 'account',
          plan: account.plan || '',
          on: account.on !== false,
        },
        _fullAccount: account,
        status: supported ? 'queued' : 'skipped',
        canceled: false,
        error: supported ? '' : '该账号不支持所选模型，已跳过。',
        startedAt: null,
        endedAt: supported ? null : Date.now(),
        durationMs: 0,
        ttftMs: null,
        session: null,
        routeCheck: 'unverified',
        routeDetail: null,
        quotaBefore: quotaSnapshotFrom(quotasBefore, account.pin),
        quotaAfter: null,
        quotaDelta5h: null,
        progress: { completed: supported ? 0 : totalSteps, total: totalSteps },
        live: { phase: supported ? 'queued' : 'done', streamPreview: '', reasoningChars: 0, outputChars: 0, ttftMs: null, currentStep: 0, totalSteps, attempt: 1 },
        records: [],
        samples: [],
        result: null,
        previewId: null,
        hasScript: false,
        tag: '',
        note: '',
      };
    });

    const run = {
      id: runId,
      running: true,
      canceled: false,
      status: 'running',
      test: input.test,
      model: input.model,
      effort: input.effort,
      requestMode: input.requestMode,
      runs: input.runs,
      variant: input.variant,
      customPrompt: input.customPrompt,
      concurrency: Math.min(input.concurrency, Math.max(1, items.filter((i) => i.status === 'queued').length)),
      staggerMs: input.staggerMs,
      startedAt: Date.now(),
      endedAt: null,
      durationMs: 0,
      savedToHistory: false,
      items,
    };

    runs.set(runId, run);
    lastRunId = runId;
    pruneMemoryRuns();
    emit('run:created', publicRun(run));

    const runnable = items.filter((item) => item.status === 'queued');
    let nextIdx = 0;

    // Throttle item:update SSE emissions per item so fast streams stay smooth.
    const itemEmitState = new Map();
    function emitItem(item, force = false) {
      const now = Date.now();
      const prev = itemEmitState.get(item.itemId) || { at: 0, timer: null };
      const send = () => {
        if (prev.timer) { clearTimeout(prev.timer); prev.timer = null; }
        prev.at = Date.now();
        itemEmitState.set(item.itemId, prev);
        const counts = computeCounts(run.items);
        const doneCount = counts.completed + counts.failed + counts.canceled + counts.skipped;
        emit('item:update', {
          runId: run.id,
          status: run.status,
          progress: { completed: doneCount, total: run.items.length },
          counts,
          item: publicItem(item),
        });
      };
      if (force || now - prev.at >= 110) {
        send();
      } else if (!prev.timer) {
        prev.timer = setTimeout(send, 110 - (now - prev.at));
        itemEmitState.set(item.itemId, prev);
      }
    }

    async function runOneItem(item, waveIndex) {
      const itemController = new AbortController();
      itemControllers.set(`${run.id}:${item.itemId}`, itemController);
      const onRunAbort = () => itemController.abort(runController.signal.reason || new DOMException('Aborted', 'AbortError'));
      if (runController.signal.aborted) onRunAbort();
      runController.signal.addEventListener('abort', onRunAbort, { once: true });

      const gateway = gatewayFor(input.requestMode);
      const onChange = (patch) => {
        if (itemController.signal.aborted) return;
        if (patch.records) item.records = patch.records;
        if (patch.samples) item.samples = patch.samples;
        if (patch.progress) item.progress = patch.progress;
        if (patch.live) {
          item.live = { ...item.live, ...patch.live };
          if (patch.live.ttftMs != null && item.ttftMs === null) item.ttftMs = patch.live.ttftMs;
        }
        emitItem(item, false);
      };

      try {
        if (input.staggerMs > 0 && waveIndex > 0) {
          await sleep(waveIndex * input.staggerMs, itemController.signal);
        }
        if (itemController.signal.aborted) throw itemController.signal.reason || new DOMException('Aborted', 'AbortError');
        item.status = 'running';
        item.startedAt = Date.now();
        item.live = { ...item.live, phase: 'connecting' };
        emitItem(item, true);

        let result;
        if (input.test === 'candy') {
          result = await runCandy({
            gateway, account: item._fullAccount, model: input.model,
            effort: input.effort, runs: input.runs, signal: itemController.signal, onChange,
          });
          if (Array.isArray(result.records)) item.records = result.records;
        } else if (input.test === 'fingerprint') {
          result = await runFingerprint({
            gateway, account: item._fullAccount, model: input.model,
            signal: itemController.signal, onChange,
          });
          if (Array.isArray(result.samples)) item.samples = result.samples;
        } else if (input.test === 'pelican') {
          result = await runPelican({
            gateway, account: item._fullAccount, model: input.model,
            effort: input.effort, variant: input.variant, signal: itemController.signal, onChange,
          });
          if (result.page) {
            const previewId = randomBytes(24).toString('hex');
            const artwork = { kind: result.variant, html: result.page, hasScript: Boolean(result.hasScript) };
            previews.set(previewId, artwork);
            item.previewId = previewId;
            item.hasScript = Boolean(result.hasScript);
            if (history) await history.saveArtwork(previewId, artwork).catch(() => {});
          }
        } else {
          result = await runCustom({
            gateway, account: item._fullAccount, model: input.model,
            prompt: input.customPrompt, effort: input.effort, signal: itemController.signal, onChange,
          });
        }

        item.result = result;
        item.session = result.session || null;
        item.ttftMs = result.ttftMs ?? item.ttftMs;
        if (itemController.signal.aborted) {
          item.canceled = true;
          item.status = 'canceled';
        } else if (result.kind === 'pelican' && result.error) {
          item.status = 'failed';
          item.error = result.error;
        } else if (result.kind === 'custom' && result.error) {
          item.status = 'failed';
          item.error = result.error;
        } else if (result.kind === 'candy' && result.graded === 0 && result.finished > 0) {
          item.status = 'failed';
          item.error = result.records?.[0]?.error || '未取得有效回答';
        } else if (result.kind === 'fingerprint' && !result.attribution) {
          item.status = 'failed';
          item.error = result.samples?.find((s) => s.error)?.error || '未取得有效指纹样本';
        } else {
          item.status = 'completed';
        }
      } catch (error) {
        if (itemController.signal.aborted) {
          item.canceled = true;
          item.status = 'canceled';
          item.records = (item.records || []).map((rec) => rec.status === 'running' ? { ...rec, status: 'canceled' } : rec);
          item.result = item.result || (input.test === 'candy' ? { kind: 'candy', correct: 0, wrong: 0, failed: 0, graded: 0, planned: input.runs, finished: 0, accuracy: null, records: item.records, durationMs: Date.now() - (item.startedAt || Date.now()) } : null);
        } else {
          item.status = 'failed';
          item.error = String(error?.message || error || '测试失败').slice(0, 500);
          item.session = error?.session || item.session;
        }
      } finally {
        item.endedAt = Date.now();
        item.durationMs = item.startedAt ? item.endedAt - item.startedAt : 0;
        item.live = { ...item.live, phase: item.status };
        runController.signal.removeEventListener('abort', onRunAbort);
        itemControllers.delete(`${run.id}:${item.itemId}`);

        // Best-effort route trace verification and post-run quota diff.
        if (item.session && typeof gateway.getRoute === 'function') {
          const routeInfo = await gateway.getRoute(item.session).catch(() => null);
          const verified = verifyRoute(item.account, routeInfo);
          item.routeCheck = verified.check;
          item.routeDetail = verified.detail;
        }
        if (item.quotaBefore?.w5hUsed != null) {
          const quotasAfter = await fetchQuotasCoalesced(gateway, false);
          item.quotaAfter = quotaSnapshotFrom(quotasAfter, item.account.pin);
          if (item.quotaAfter?.w5hUsed != null) {
            item.quotaDelta5h = Math.round((item.quotaAfter.w5hUsed - item.quotaBefore.w5hUsed) * 100) / 100;
          }
        }
        if (!item.tag && !item.tagManual) {
          const auto = inferTag({ test: run.test, status: item.status, verdictCode: summarizeVerdict(item) });
          if (auto) item.tag = auto;
        }
        emitItem(item, true);
      }
    }

    // Start async worker pool (non-blocking relative to HTTP response).
    void (async () => {
      const workerCount = Math.min(Math.max(1, input.concurrency), runnable.length);
      const workers = Array.from({ length: workerCount }, async (_, workerIndex) => {
        let waveIdx = workerIndex;
        while (nextIdx < runnable.length) {
          const item = runnable[nextIdx++];
          await runOneItem(item, waveIdx);
          waveIdx = 0; // only stagger initial wave
        }
      });
      await Promise.allSettled(workers);

      // Flush any lingering emit timers.
      for (const st of itemEmitState.values()) {
        if (st.timer) clearTimeout(st.timer);
      }
      run.running = false;
      run.endedAt = Date.now();
      run.durationMs = run.endedAt - run.startedAt;
      run.status = computeRunStatus(run.items, run.canceled);
      runControllers.delete(run.id);

      // Force one fresh quota snapshot after the whole run finishes if needed.
      if (run.items.some((i) => i.quotaBefore?.w5hUsed != null && i.quotaAfter?.w5hUsed == null)) {
        const finalQuotas = await fetchQuotasCoalesced(quotaGateway, true);
        for (const item of run.items) {
          if (item.quotaBefore?.w5hUsed != null) {
            const after = quotaSnapshotFrom(finalQuotas, item.account.pin);
            if (after) {
              item.quotaAfter = after;
              if (after.w5hUsed != null) {
                item.quotaDelta5h = Math.round((after.w5hUsed - item.quotaBefore.w5hUsed) * 100) / 100;
              }
            }
          }
        }
      }

      if (history) {
        await history.saveRun(publicRun(run)).then(() => { run.savedToHistory = true; }).catch(() => {});
      }
      emit('run:done', publicRun(run));
    })();

    return publicRun(run);
  }

  return {
    onEvent(listener) {
      emitter.on('event', listener);
      return () => emitter.off('event', listener);
    },
    async startRun(body) {
      const input = await validateAndBuild(body);
      return executeRun(input);
    },
    async retryFailed(runId) {
      let source = runs.get(runId);
      if (!source && history) source = await history.getRun(runId);
      if (!source) throw statusError(404, '找不到该测试批次。');
      const retryPins = (source.items || [])
        .filter((i) => i.status === 'failed' || i.status === 'canceled')
        .map((i) => i.account?.pin)
        .filter(Boolean);
      if (retryPins.length === 0) throw statusError(400, '该批次没有需要重试的失败或已取消账号。');
      return this.startRun({
        accounts: retryPins,
        model: source.model,
        test: source.test,
        runs: source.runs,
        variant: source.variant,
        customPrompt: source.customPrompt,
        effort: source.effort,
        requestMode: source.requestMode,
        concurrency: source.concurrency,
        staggerMs: source.staggerMs,
      });
    },
    listRuns() {
      return [...runs.values()]
        .sort((a, b) => b.startedAt - a.startedAt)
        .map((run) => publicRun(run));
    },
    async getRun(runId) {
      const mem = runs.get(runId);
      if (mem) return publicRun(mem);
      if (history) return history.getRun(runId);
      return null;
    },
    getLatestRun() {
      if (lastRunId && runs.has(lastRunId)) return publicRun(runs.get(lastRunId));
      return {
        id: null, running: false, canceled: false, status: 'idle', test: null,
        account: null, model: null, requestMode: null, startedAt: null, endedAt: null,
        error: '', progress: { completed: 0, total: 0 }, records: [], samples: [],
        result: null, previewId: null, items: [],
      };
    },
    cancelRun(runId) {
      const targetId = runId || [...runs.values()].reverse().find((r) => r.running)?.id;
      if (!targetId) return this.getLatestRun();
      const run = runs.get(targetId);
      if (!run) throw statusError(404, '找不到该测试批次。');
      if (run.running) {
        run.canceled = true;
        runControllers.get(targetId)?.abort(new DOMException('Canceled by user', 'AbortError'));
        for (const item of run.items) {
          if (item.status === 'queued') {
            item.status = 'canceled';
            item.canceled = true;
            item.endedAt = Date.now();
          }
        }
        emit('run:updated', publicRun(run));
      }
      return publicRun(run);
    },
    cancelItem(runId, itemId) {
      const run = runs.get(runId);
      if (!run) throw statusError(404, '找不到该测试批次。');
      const item = run.items.find((i) => i.itemId === itemId);
      if (!item) throw statusError(404, '找不到该账号任务。');
      if (item.status === 'queued' || item.status === 'running') {
        item.canceled = true;
        const ctrl = itemControllers.get(`${runId}:${itemId}`);
        if (ctrl) ctrl.abort(new DOMException('Canceled by user', 'AbortError'));
        else {
          item.status = 'canceled';
          item.endedAt = Date.now();
        }
        emit('run:updated', publicRun(run));
      }
      return publicRun(run);
    },
    async updateTag(runId, itemId, { tag = '', note } = {}) {
      const nextTag = String(tag ?? '');
      if (!ALLOWED_TAGS.has(nextTag)) throw statusError(400, '不支持的标签类型。');
      const memRun = runs.get(runId);
      if (memRun) {
        const memItem = memRun.items.find((i) => i.itemId === itemId);
        if (memItem) {
          memItem.tag = nextTag;
          memItem.tagManual = true;
          if (note !== undefined) memItem.note = String(note || '').slice(0, 300);
          emit('run:updated', publicRun(memRun));
        }
      }
      let stored = null;
      if (history) stored = await history.updateItemTag(runId, itemId, { tag: nextTag, note });
      if (!memRun && !stored) throw statusError(404, '找不到该测试记录。');
      return stored || (memRun?.items.find((i) => i.itemId === itemId) ? publicItem(memRun.items.find((i) => i.itemId === itemId)) : null);
    },
    async deleteRun(runId) {
      const mem = runs.get(runId);
      if (mem?.running) throw statusError(409, '该测试批次正在运行中，请先取消后再删除。');
      let removedMem = false;
      if (mem) {
        for (const item of mem.items || []) {
          if (item?.previewId) previews?.delete(item.previewId);
        }
        runs.delete(runId);
        removedMem = true;
        if (lastRunId === runId) refreshLastRunId();
      }
      let removedHist = false;
      if (history) removedHist = await history.deleteRun(runId);
      if (!removedMem && !removedHist) throw statusError(404, '找不到该测试记录。');
      emit('run:deleted', { runId });
      return { ok: true, id: runId };
    },
    async clearFinishedRuns() {
      for (const [id, run] of [...runs.entries()]) {
        if (run.running) continue;
        for (const item of run.items || []) {
          if (item?.previewId) previews?.delete(item.previewId);
        }
        runs.delete(id);
      }
      refreshLastRunId();
      if (history) await history.clearAll();
      emit('runs:cleared', { keptRunIds: [...runs.keys()] });
      return { ok: true };
    },
    abortAll() {
      for (const ctrl of runControllers.values()) {
        ctrl.abort(new DOMException('Server closing', 'AbortError'));
      }
    },
    fetchQuotasCoalesced,
  };
}
