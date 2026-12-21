import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import test from 'node:test';
import { startServer } from '../lib/server.mjs';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/analyze.json', import.meta.url), 'utf8'));
const fingerprintText = fixture[0].outputs[0].text;
const pelicanHtml = '<!doctype html><h1>pelican</h1>';
const pelicanAnswer = '```html\n' + pelicanHtml + '\n```';

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'codex-eval-srv-'));
}

async function mockMagpie({ delayMs = 0, failPins = new Set(), onRequest } = {}) {
  const requests = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const routes = new Map();
  const { server, url } = await listen(async (req, res) => {
    const parsedUrl = new URL(req.url, 'http://127.0.0.1');
    if (parsedUrl.pathname === '/v1/magpie/accounts') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [
        { provider: 'codex', providerName: 'ChatGPT', id: 'u1', pin: 'codex/u1', kind: 'account', label: 'Seat A', user: 'u1', plan: 'plus', on: true, models: ['gpt-6.1-sol', 'pelican-model', 'fp-model'] },
        { provider: 'codex', providerName: 'ChatGPT', id: 'u2', pin: 'codex/u2', kind: 'account', label: 'Seat B', user: 'u2', plan: 'team', on: true, models: ['gpt-6.1-sol', 'pelican-model'] },
        { provider: 'codex', providerName: 'ChatGPT', id: 'u3', pin: 'codex/u3', kind: 'account', label: 'Seat C', user: 'u3', plan: 'plus', on: true, models: ['gpt-6.1-sol', 'pelican-model'] },
        { provider: 'codex', providerName: 'ChatGPT', id: 'k1', pin: 'codex/k1', kind: 'key', label: 'Key B', on: false, models: ['gpt-6.1-sol'] },
      ] }));
      return;
    }
    if (parsedUrl.pathname === '/v1/magpie/quotas') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [
        { provider: 'codex', pin: 'codex/u1', windows: [{ name: '5 hours', used: 20, remaining: 80 }] },
        { provider: 'codex', pin: 'codex/u2', windows: [{ name: '5 hours', used: 50, remaining: 50 }] },
      ] }));
      return;
    }
    if (parsedUrl.pathname === '/v1/magpie/route') {
      const sid = parsedUrl.searchParams.get('session') || '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ route: routes.get(sid) || null, session: sid }));
      return;
    }
    if (parsedUrl.pathname === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [
        { id: 'codex/gpt-6.1-sol', display_name: 'GPT 6.1', reasoning_levels: ['low', 'high'] },
        { id: 'codex/pelican-model', display_name: 'Pelican' },
        { id: 'codex/fp-model', display_name: 'Fingerprint' },
      ] }));
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const pin = req.headers['x-magpie-account'];
    const sid = req.headers['x-magpie-session'];
    routes.set(sid, { pinned: pin, model: body.model, provider: 'codex', served: true, status: 200, tries: [{ who: pin.split('/')[1], id: pin.split('/')[1], status: 200 }] });
    requests.push({ url: req.url, headers: req.headers, body });
    onRequest?.({ pin, body });
    inFlight++;
    if (inFlight > maxInFlight) maxInFlight = inFlight;
    try {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (failPins.has(pin)) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'pinned account forbidden' } }));
        return;
      }
      if (req.url === '/v1/responses') {
        let answer = '答案是 21';
        if (body.model === 'codex/pelican-model') answer = pelicanAnswer;
        if (body.model === 'codex/fp-model') answer = fingerprintText;
        res.writeHead(200, { 'content-type': 'text/event-stream', 'x-magpie-provider': 'codex', 'x-magpie-model': body.model.split('/')[1] });
        res.end(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: answer })}\n\n` +
          `data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 100, output_tokens: 20, output_tokens_details: { reasoning_tokens: 5 } } } })}\n\n`);
        return;
      }
      res.writeHead(404);
      res.end();
    } finally {
      inFlight--;
    }
  });
  return { server, url, requests, getMaxInFlight: () => maxInFlight };
}

async function waitForRun(base, token, runId) {
  for (let i = 0; i < 160; i++) {
    const res = await fetch(`${base}/api/runs/${runId}`, { headers: { 'x-codex-eval-token': token } });
    assert.equal(res.status, 200);
    const run = await res.json();
    if (!run.running) return run;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error('Timed out waiting for run');
}

async function getToken(base) {
  const htmlRes = await fetch(`${base}/`);
  assert.equal(htmlRes.status, 200);
  const csp = htmlRes.headers.get('content-security-policy');
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /frame-ancestors 'self' http:\/\/127\.0\.0\.1:\*/);
  const html = await htmlRes.text();
  const token = html.match(/name="codex-eval-token" content="([a-f0-9]+)"/)?.[1];
  assert.ok(token);
  return token;
}

test('server supports single-account compat, batch concurrency, non-blocking runs, SSE, and history', async () => {
  const dir = makeTempDir();
  const magpie = await mockMagpie({ delayMs: 60, failPins: new Set(['codex/u3']) });
  const plugin = await startServer({ port: 0, historyDir: dir, gatewayOptions: { gatewayUrl: magpie.url, apiKey: 'fixture-key', requestMode: 'responses' } });
  const base = plugin.url.replace(/\/$/, '');
  try {
    const token = await getToken(base);
    const headers = { 'x-codex-eval-token': token, 'content-type': 'application/json' };
    assert.equal((await fetch(`${base}/api/catalog`)).status, 403);

    const catalog = await (await fetch(`${base}/api/catalog`, { headers: { 'x-codex-eval-token': token } })).json();
    assert.equal(catalog.accounts.length, 4);
    assert.equal(catalog.accounts[0].quota.w5h.remaining, 80);
    assert.equal(catalog.fingerprint.model_count, 84);
    assert.ok(Array.isArray(catalog.customPresets));

    // Fire two runs simultaneously (must NOT return 409!).
    const r1 = await (await fetch(`${base}/api/run`, {
      method: 'POST', headers,
      body: JSON.stringify({ accounts: ['codex/u1', 'codex/u2', 'codex/u3'], model: 'codex/gpt-6.1-sol', test: 'candy', runs: 1, concurrency: 2 }),
    })).json();
    const r2 = await (await fetch(`${base}/api/run`, {
      method: 'POST', headers,
      body: JSON.stringify({ account: 'codex/u1', model: 'codex/pelican-model', test: 'pelican', variant: 'original' }),
    })).json();
    assert.ok(r1.id && r2.id && r1.id !== r2.id);

    // Check SSE endpoint returns snapshot promptly.
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${base}/api/events?token=${token}`, { signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(firstChunk, /event: snapshot/);
    sseAbort.abort();

    const [done1, done2] = await Promise.all([waitForRun(base, token, r1.id), waitForRun(base, token, r2.id)]);
    assert.equal(done1.items.length, 3);
    assert.equal(done1.counts.completed, 2);
    assert.equal(done1.counts.failed, 1);
    assert.equal(done1.items[0].routeCheck, 'verified');
    assert.ok(magpie.getMaxInFlight() <= 3);

    assert.equal(done2.result.kind, 'pelican');
    assert.match(done2.previewId, /^[a-f0-9]{48}$/);
    const art = await (await fetch(`${base}/api/preview/${done2.previewId}`, { headers: { 'x-codex-eval-token': token } })).json();
    assert.match(art.html, /<h1>pelican<\/h1>/);

    // History persistence + tagging.
    await new Promise((r) => setTimeout(r, 80));
    const hist = await (await fetch(`${base}/api/history`, { headers: { 'x-codex-eval-token': token } })).json();
    assert.ok(hist.total >= 2);
    const savedBatch = hist.items.find((row) => row.id === done1.id);
    assert.equal(savedBatch.counts.total, 3);
    assert.equal(savedBatch.counts.completed, 2);
    assert.equal(savedBatch.counts.failed, 1);
    assert.ok(savedBatch.totalUsage.inputTokens > 0);
    const targetItem = done1.items[0];
    const tagRes = await fetch(`${base}/api/history/${done1.id}/items/${targetItem.itemId}/tag`, {
      method: 'POST', headers, body: JSON.stringify({ tag: 'normal' }),
    });
    assert.equal(tagRes.status, 200);
    const filtered = await (await fetch(`${base}/api/history?tag=normal`, { headers: { 'x-codex-eval-token': token } })).json();
    assert.equal(filtered.total, 1);

    // Retry failed only targets codex/u3.
    const retried = await (await fetch(`${base}/api/runs/${done1.id}/retry-failed`, { method: 'POST', headers })).json();
    assert.equal(retried.items.length, 1);
    assert.equal(retried.items[0].account.pin, 'codex/u3');
    await waitForRun(base, token, retried.id);
  } finally {
    await plugin.close();
    await new Promise((resolve) => magpie.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('canceling one item aborts only that account request', async () => {
  const dir = makeTempDir();
  const abortedPins = [];
  const gateway = {
    async listAccounts() {
      return [
        { pin: 'codex/a', label: 'A', provider: 'codex', providerName: 'ChatGPT', kind: 'account', on: true, models: ['codex/gpt-6.1-sol'] },
        { pin: 'codex/b', label: 'B', provider: 'codex', providerName: 'ChatGPT', kind: 'account', on: true, models: ['codex/gpt-6.1-sol'] },
      ];
    },
    async listModels() { return [{ id: 'codex/gpt-6.1-sol', name: 'GPT', provider: 'codex', efforts: [] }]; },
    generate({ account, signal }) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve({ text: '答案是 21', usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0 }, route: {}, session: account.pin, ttftMs: 10 }), 220);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          abortedPins.push(account.pin);
          reject(signal.reason || new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      });
    },
  };
  const plugin = await startServer({ port: 0, historyDir: dir, gateway });
  const base = plugin.url.replace(/\/$/, '');
  try {
    const token = await getToken(base);
    const headers = { 'x-codex-eval-token': token, 'content-type': 'application/json' };
    const started = await (await fetch(`${base}/api/run`, {
      method: 'POST', headers,
      body: JSON.stringify({ accounts: ['codex/a', 'codex/b'], model: 'codex/gpt-6.1-sol', test: 'candy', runs: 1, concurrency: 2 }),
    })).json();
    await new Promise((r) => setTimeout(r, 40));
    const itemA = started.items.find((i) => i.account.pin === 'codex/a');
    await fetch(`${base}/api/runs/${started.id}/items/${itemA.itemId}/cancel`, { method: 'POST', headers });
    const done = await waitForRun(base, token, started.id);
    assert.deepEqual(abortedPins, ['codex/a']);
    assert.equal(done.items.find((i) => i.account.pin === 'codex/a').status, 'canceled');
    assert.equal(done.items.find((i) => i.account.pin === 'codex/b').status, 'completed');
  } finally {
    await plugin.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('supports non-codex third-party API key providers pinned by X-Magpie-Account', async () => {
  const dir = makeTempDir();
  const seen = [];
  const gateway = {
    async listAccounts() {
      return [
        { pin: 'codex/u1', id: 'u1', label: 'ChatGPT User', provider: 'codex', providerName: 'ChatGPT', kind: 'account', plan: 'plus', on: true, models: ['codex/gpt-6.3-astra'] },
        { pin: 'a6api/k-third', id: 'k-third', label: 'sk-e…tS2z', provider: 'a6api', providerName: 'a6api', kind: 'key', on: false, models: ['a6api/deepseek-v4-pro'] },
      ];
    },
    async listQuotas() { return []; },
    async listModels() {
      return [
        { id: 'codex/gpt-6.3-astra', name: 'GPT-6.3 Astra', provider: 'codex', efforts: ['low', 'high'] },
        { id: 'a6api/deepseek-v4-pro', name: 'DeepSeek V4 Pro', provider: 'a6api', efforts: [] },
      ];
    },
    async generate({ account, model, prompt }) {
      seen.push({ pin: account.pin, model, prompt });
      return {
        text: '答案是 21',
        reasoning: '',
        usage: { inputTokens: 15, outputTokens: 6, reasoningTokens: 0 },
        route: { provider: account.provider, model: model.split('/')[1] },
        session: 'third-party-session-1',
        ttftMs: 25,
      };
    },
    async getRoute() {
      return { pinned: 'a6api/k-third', provider: 'a6api', model: 'a6api/deepseek-v4-pro', served: true, status: 200, triesCount: 1, tries: [{ who: 'k-third', id: 'k-third', status: 200 }] };
    },
  };
  const plugin = await startServer({ port: 0, historyDir: dir, gateway });
  const base = plugin.url.replace(/\/$/, '');
  try {
    const token = await getToken(base);
    const headers = { 'x-codex-eval-token': token, 'content-type': 'application/json' };
    const started = await (await fetch(`${base}/api/run`, {
      method: 'POST', headers,
      body: JSON.stringify({ accounts: ['a6api/k-third'], model: 'a6api/deepseek-v4-pro', test: 'candy', runs: 1 }),
    })).json();
    const done = await waitForRun(base, token, started.id);
    assert.equal(done.counts.completed, 1);
    assert.equal(done.counts.passed, 1);
    assert.equal(done.items[0].account.pin, 'a6api/k-third');
    assert.equal(done.items[0].account.kind, 'key');
    assert.equal(done.items[0].account.on, false);
    assert.equal(done.items[0].quotaBefore, null);
    assert.equal(done.items[0].routeCheck, 'verified');
    assert.equal(seen[0].pin, 'a6api/k-third');
    assert.equal(seen[0].model, 'a6api/deepseek-v4-pro');

    await new Promise((r) => setTimeout(r, 60));
    const hist = await (await fetch(`${base}/api/history?account=${encodeURIComponent('a6api/k-third')}`, { headers: { 'x-codex-eval-token': token } })).json();
    assert.equal(hist.total, 1);
    assert.equal(hist.items[0].model, 'a6api/deepseek-v4-pro');
  } finally {
    await plugin.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('deleting runs syncs memory, history, previews, and SSE; running batch returns 409', async () => {
  const dir = makeTempDir();
  const magpie = await mockMagpie({ delayMs: 120 });
  const plugin = await startServer({ port: 0, historyDir: dir, gatewayOptions: { gatewayUrl: magpie.url, apiKey: 'fixture-key', requestMode: 'responses' } });
  const base = plugin.url.replace(/\/$/, '');
  const sseAbort = new AbortController();
  let sseText = '';
  let sseReader = null;
  try {
    const token = await getToken(base);
    const headers = { 'x-codex-eval-token': token, 'content-type': 'application/json' };

    const pelicanStart = await (await fetch(`${base}/api/run`, {
      method: 'POST', headers,
      body: JSON.stringify({ account: 'codex/u1', model: 'codex/pelican-model', test: 'pelican', variant: 'original' }),
    })).json();
    const candyStart = await (await fetch(`${base}/api/run`, {
      method: 'POST', headers,
      body: JSON.stringify({ account: 'codex/u1', model: 'codex/gpt-6.1-sol', test: 'candy', runs: 1 }),
    })).json();

    // Deleting a running batch must return 409.
    const runningDel = await fetch(`${base}/api/runs/${pelicanStart.id}`, { method: 'DELETE', headers });
    assert.equal(runningDel.status, 409);

    const [pelicanDone, candyDone] = await Promise.all([
      waitForRun(base, token, pelicanStart.id),
      waitForRun(base, token, candyStart.id),
    ]);
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(pelicanDone.previewId);

    // Subscribe to SSE before deleting.
    const sseRes = await fetch(`${base}/api/events?token=${token}`, { signal: sseAbort.signal });
    assert.equal(sseRes.status, 200);
    sseReader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    const readPump = (async () => {
      try {
        while (true) {
          const { value, done } = await sseReader.read();
          if (done) break;
          sseText += decoder.decode(value, { stream: true });
        }
      } catch { /* aborted */ }
    })();

    // Wait briefly so snapshot is consumed.
    await new Promise((r) => setTimeout(r, 40));

    // DELETE /api/runs/:id removes from memory, history, preview cache, and emits run:deleted.
    const delPelican = await fetch(`${base}/api/runs/${pelicanDone.id}`, { method: 'DELETE', headers });
    assert.equal(delPelican.status, 200);

    const runsAfter1 = await (await fetch(`${base}/api/runs`, { headers })).json();
    assert.equal(runsAfter1.runs.some((r) => r.id === pelicanDone.id), false);
    const histAfter1 = await (await fetch(`${base}/api/history`, { headers })).json();
    assert.equal(histAfter1.items.some((r) => r.id === pelicanDone.id), false);
    const previewRes = await fetch(`${base}/api/preview/${pelicanDone.previewId}`, { headers });
    assert.equal(previewRes.status, 404);

    await new Promise((r) => setTimeout(r, 40));
    assert.match(sseText, new RegExp(`event: run:deleted\\ndata: \\{"runId":"${pelicanDone.id}"\\}`));

    // Deleting again returns 404.
    const delAgain = await fetch(`${base}/api/runs/${pelicanDone.id}`, { method: 'DELETE', headers });
    assert.equal(delAgain.status, 404);

    // DELETE /api/history/:id also removes from /api/runs.
    const delCandy = await fetch(`${base}/api/history/${candyDone.id}`, { method: 'DELETE', headers });
    assert.equal(delCandy.status, 200);
    const runsAfter2 = await (await fetch(`${base}/api/runs`, { headers })).json();
    assert.equal(runsAfter2.runs.some((r) => r.id === candyDone.id), false);

    // DELETE /api/history clears finished runs while keeping running ones.
    const finished = await (await fetch(`${base}/api/run`, {
      method: 'POST', headers,
      body: JSON.stringify({ account: 'codex/u1', model: 'codex/gpt-6.1-sol', test: 'candy', runs: 1 }),
    })).json();
    await waitForRun(base, token, finished.id);
    await new Promise((r) => setTimeout(r, 60));

    const running = await (await fetch(`${base}/api/run`, {
      method: 'POST', headers,
      body: JSON.stringify({ account: 'codex/u2', model: 'codex/gpt-6.1-sol', test: 'candy', runs: 2 }),
    })).json();

    const clearRes = await fetch(`${base}/api/history`, { method: 'DELETE', headers });
    assert.equal(clearRes.status, 200);
    const runsAfterClear = await (await fetch(`${base}/api/runs`, { headers })).json();
    assert.equal(runsAfterClear.runs.some((r) => r.id === finished.id), false);
    assert.equal(runsAfterClear.runs.some((r) => r.id === running.id), true);
    const histAfterClear = await (await fetch(`${base}/api/history`, { headers })).json();
    assert.equal(histAfterClear.total, 0);

    await waitForRun(base, token, running.id);
    sseAbort.abort();
    await readPump;
  } finally {
    sseAbort.abort();
    await plugin.close();
    await new Promise((resolve) => magpie.server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('auto-tags candy and fingerprint outcomes and serves /api/stats', async () => {
  const dir = makeTempDir();
  const gateway = {
    async listAccounts() {
      return [
        { pin: 'codex/good', id: 'good', label: 'good@icloud.com', provider: 'codex', providerName: 'ChatGPT', kind: 'account', plan: 'plus', on: true, models: ['codex/gpt-6.1-sol', 'codex/gpt-6.3-astra'] },
        { pin: 'codex/bad', id: 'bad', label: 'bad@icloud.com', provider: 'codex', providerName: 'ChatGPT', kind: 'account', plan: 'plus', on: true, models: ['codex/gpt-6.1-sol', 'codex/gpt-6.3-astra'] },
      ];
    },
    async listQuotas() { return []; },
    async listModels() {
      return [
        { id: 'codex/gpt-6.1-sol', name: 'GPT-6.1 Sol', provider: 'codex', efforts: [] },
        { id: 'codex/gpt-6.3-astra', name: 'GPT-6.3 Astra', provider: 'codex', efforts: [] },
      ];
    },
    async generate({ account, model }) {
      if (model === 'codex/gpt-6.1-sol') {
        return {
          text: account.pin === 'codex/good' ? '最少需要 21 个。' : '最少需要 19 个。',
          usage: { inputTokens: 20, outputTokens: 10, reasoningTokens: 0 },
          route: {}, session: `s-${account.id}-candy`, ttftMs: 15,
        };
      }
      // For fingerprint, return fixture text for both — target gpt-6.3-astra differs from fixture model.
      return {
        text: fingerprintText,
        usage: { inputTokens: 30, outputTokens: 60, reasoningTokens: 0 },
        route: {}, session: `s-${account.id}-fp`, ttftMs: 25,
      };
    },
  };
  const plugin = await startServer({ port: 0, historyDir: dir, gateway });
  const base = plugin.url.replace(/\/$/, '');
  try {
    const token = await getToken(base);
    const headers = { 'x-codex-eval-token': token, 'content-type': 'application/json' };

    const candyStart = await (await fetch(`${base}/api/run`, {
      method: 'POST', headers,
      body: JSON.stringify({ accounts: ['codex/good', 'codex/bad'], model: 'codex/gpt-6.1-sol', test: 'candy', runs: 1, concurrency: 2 }),
    })).json();
    const candyDone = await waitForRun(base, token, candyStart.id);
    assert.equal(candyDone.items.find((i) => i.account.pin === 'codex/good').tag, 'normal');
    assert.equal(candyDone.items.find((i) => i.account.pin === 'codex/bad').tag, 'degraded');

    const fpStart = await (await fetch(`${base}/api/run`, {
      method: 'POST', headers,
      body: JSON.stringify({ accounts: ['codex/good'], model: 'codex/gpt-6.3-astra', test: 'fingerprint' }),
    })).json();
    const fpDone = await waitForRun(base, token, fpStart.id);
    const fpItem = fpDone.items[0];
    assert.equal(fpItem.result.verdict.code, 'differs');
    assert.equal(fpItem.tag, 'degraded');

    await new Promise((r) => setTimeout(r, 80));
    const stats = await (await fetch(`${base}/api/stats`, { headers })).json();
    assert.equal(stats.overview.runs, 2);
    assert.equal(stats.overview.items, 3);
    assert.equal(stats.overview.normal, 1);
    assert.equal(stats.overview.degraded, 2);
    assert.equal(stats.overview.candyCorrect, 1);
    assert.equal(stats.overview.candyGraded, 2);
    assert.equal(stats.overview.fpTotal, 1);
    assert.equal(stats.overview.fpDiffers, 1);
    assert.ok(stats.byAccount.length === 2);
    assert.equal(stats.byAccount[0].pin, 'codex/bad');
    assert.equal(stats.byAccount[0].degradedRate, 1);
  } finally {
    await plugin.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server persists UI prefs via PUT /api/prefs, GET /api/prefs, and GET /api/catalog', async () => {
  const dir = makeTempDir();
  const gateway = {
    async listAccounts() { return [{ pin: 'codex/u1', id: 'u1', label: 'u1', provider: 'codex', providerName: 'ChatGPT', kind: 'account', plan: 'plus', on: true, models: ['codex/gpt-6.3-astra'] }]; },
    async listQuotas() { return []; },
    async listModels() { return [{ id: 'codex/gpt-6.3-astra', name: 'GPT-6.3 Astra', provider: 'codex', efforts: ['low'] }]; },
    async generate() { throw new Error('unused'); },
  };
  const plugin = await startServer({ port: 0, historyDir: dir, gateway });
  const base = plugin.url.replace(/\/$/, '');
  try {
    const token = await getToken(base);
    const headers = { 'x-codex-eval-token': token, 'content-type': 'application/json' };
    assert.deepEqual(await (await fetch(`${base}/api/prefs`, { headers })).json(), {});

    const putRes = await fetch(`${base}/api/prefs`, {
      method: 'PUT', headers,
      body: JSON.stringify({ model: 'codex/gpt-6.3-astra', effort: 'low', concurrency: '2', selectedPins: ['codex/u1'] }),
    });
    assert.equal(putRes.status, 200);
    const got = await (await fetch(`${base}/api/prefs`, { headers })).json();
    assert.equal(got.model, 'codex/gpt-6.3-astra');
    assert.equal(got.effort, 'low');
    assert.equal(got.concurrency, '2');
    assert.deepEqual(got.selectedPins, ['codex/u1']);

    const cat = await (await fetch(`${base}/api/catalog`, { headers })).json();
    assert.equal(cat.prefs.model, 'codex/gpt-6.3-astra');
    assert.equal(cat.prefs.effort, 'low');
    assert.equal(cat.prefs.concurrency, '2');
  } finally {
    await plugin.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
