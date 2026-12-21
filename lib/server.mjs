import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createGateway, defaultConfigDir, REQUEST_MODES } from './gateway.mjs';
import { fingerprintInfo, refreshFingerprintData } from './fingerprint.mjs';
import { customPresets } from './prompts.mjs';
import { createHistoryStore } from './history.mjs';
import { createRunner } from './runner.mjs';

export const VERSION = '0.3.0';
const MAX_JSON = 64 * 1024;
const UI_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-src 'self' data: blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' http://127.0.0.1:* http://localhost:* http://wails.localhost http://wails.localhost:* https://wails.localhost https://wails.localhost:* wails:";

const resources = new Map([
  ['/', ['../ui/index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['../ui/index.html', 'text/html; charset=utf-8']],
  ['/app.mjs', ['../ui/app.mjs', 'text/javascript; charset=utf-8']],
  ['/i18n.mjs', ['../ui/i18n.mjs', 'text/javascript; charset=utf-8']],
  ['/icons.mjs', ['../ui/icons.mjs', 'text/javascript; charset=utf-8']],
  ['/style.css', ['../ui/style.css', 'text/css; charset=utf-8']],
  ['/icon.svg', ['../page/icon.svg', 'image/svg+xml']],
]);

function statusError(status, message) { return Object.assign(new Error(message), { status }); }

async function requestJSON(req, maxSize = MAX_JSON, timeoutMs = 15_000) {
  if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/json')) {
    throw statusError(415, '请求必须使用 application/json。');
  }
  const chunks = [];
  let size = 0;
  const timer = setTimeout(() => { req.destroy(new Error('Request body timeout')); }, timeoutMs);
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > maxSize) throw statusError(413, '请求内容超过大小上限。');
      chunks.push(chunk);
    }
  } finally {
    clearTimeout(timer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw statusError(400, '请求 JSON 格式不正确。'); }
}

export async function startServer({
  port = 3492, gateway, gatewayOptions = {}, signal,
  fingerprintOptions = {}, historyDir,
  gatewayFactory = (options) => createGateway(options),
} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error('插件端口必须是 0–65535 的整数。');
  const token = randomBytes(32).toString('hex');
  const tokenBuffer = Buffer.from(token);
  const defaultMode = REQUEST_MODES.includes(gatewayOptions.requestMode) ? gatewayOptions.requestMode : 'responses';
  const gatewayFor = (mode) => gateway || gatewayFactory({ ...gatewayOptions, requestMode: mode });
  const fingerprint = {
    info: typeof fingerprintOptions.info === 'function' ? fingerprintOptions.info : fingerprintInfo,
    refresh: typeof fingerprintOptions.refresh === 'function' ? fingerprintOptions.refresh : refreshFingerprintData,
  };
  const resolvedHistoryDir = historyDir || join(gatewayOptions.configDir || defaultConfigDir(), 'codex-eval-data');
  const history = createHistoryStore({ dataDir: resolvedHistoryDir });
  const previews = new Map();
  const runner = createRunner({ gatewayFor, history, previews, defaultMode });

  let closing = false;
  let actualPort = port;
  const sockets = new Set();
  const sseClients = new Set();

  const cors = (req) => req.headers.origin ? {
    'access-control-allow-origin': req.headers.origin,
    'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'access-control-allow-headers': 'content-type, x-codex-eval-token',
    vary: 'Origin',
  } : {};
  const baseHeaders = () => ({
    'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', connection: 'close',
  });
  function reply(req, res, status, value, allowCors = true) {
    res.writeHead(status, { ...baseHeaders(), ...(allowCors ? cors(req) : {}), 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(value));
  }

  function broadcastSSE(event, data) {
    if (sseClients.size === 0) return;
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of sseClients) {
      try { client.write(frame); } catch { sseClients.delete(client); }
    }
  }
  const offEvents = runner.onEvent(({ event, data }) => broadcastSSE(event, data));

  const server = http.createServer(async (req, res) => {
    const ownHosts = [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`, `[::1]:${actualPort}`];
    if (!ownHosts.includes(String(req.headers.host || '').toLowerCase())) {
      return reply(req, res, 403, { error: '插件只允许本机 Magpie 页面访问。' }, false);
    }
    const ownOrigin = `http://${req.headers.host}`;
    if (req.headers.origin && !['null', ownOrigin].includes(req.headers.origin)) {
      return reply(req, res, 403, { error: '请求来源不被允许。' }, false);
    }
    if (closing) return reply(req, res, 503, { error: '插件服务正在关闭。' });
    try {
      const url = new URL(req.url, ownOrigin);
      const path = url.pathname;
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...baseHeaders(), ...cors(req) });
        return res.end();
      }
      if (path === '/api/health' && req.method === 'GET') {
        return reply(req, res, 200, { ok: true, plugin: 'magpie-codex-eval', version: VERSION });
      }
      if (path.startsWith('/api/')) {
        const suppliedToken = req.headers['x-codex-eval-token'] || (path === '/api/events' ? url.searchParams.get('token') : '');
        const supplied = Buffer.from(String(suppliedToken || ''));
        if (supplied.length !== tokenBuffer.length || !timingSafeEqual(supplied, tokenBuffer)) {
          return reply(req, res, 403, { error: '插件页面凭证已失效，请重新打开 Codex 评测页面。' });
        }

        if (req.method === 'GET' && path === '/api/events') {
          res.writeHead(200, {
            'cache-control': 'no-cache, no-transform',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
            'content-type': 'text/event-stream; charset=utf-8',
            connection: 'keep-alive',
            ...cors(req),
          });
          res.flushHeaders?.();
          sseClients.add(res);
          res.write(`event: snapshot\ndata: ${JSON.stringify({ runs: runner.listRuns() })}\n\n`);
          const pingTimer = setInterval(() => {
            try { res.write(': ping\n\n'); } catch { clearInterval(pingTimer); sseClients.delete(res); }
          }, 15_000);
          const cleanup = () => { clearInterval(pingTimer); sseClients.delete(res); };
          req.on('close', cleanup);
          res.on('close', cleanup);
          return;
        }

        if (req.method === 'GET' && path === '/api/catalog') {
          const gw = gatewayFor(defaultMode);
          const [accounts, models, quotas, prefs] = await Promise.all([
            gw.listAccounts(),
            gw.listModels().catch(() => []),
            typeof gw.listQuotas === 'function' ? gw.listQuotas().catch(() => []) : Promise.resolve([]),
            history.loadPrefs().catch(() => ({})),
          ]);
          const quotaByPin = new Map((quotas || []).filter((q) => q?.pin).map((q) => [q.pin, q]));
          const enriched = accounts.map((acct) => ({ ...acct, quota: quotaByPin.get(acct.pin) || null }));
          return reply(req, res, 200, {
            accounts: enriched,
            models,
            quotas,
            prefs,
            requestMode: defaultMode,
            requestModes: REQUEST_MODES,
            version: VERSION,
            fingerprint: fingerprint.info(),
            customPresets,
          });
        }

        if (req.method === 'GET' && path === '/api/prefs') {
          return reply(req, res, 200, await history.loadPrefs());
        }
        if ((req.method === 'PUT' || req.method === 'POST') && path === '/api/prefs') {
          const body = await requestJSON(req);
          return reply(req, res, 200, await history.savePrefs(body));
        }

        if (req.method === 'GET' && path === '/api/fingerprint') return reply(req, res, 200, fingerprint.info());
        if (req.method === 'POST' && path === '/api/fingerprint/refresh') {
          const result = await fingerprint.refresh();
          return reply(req, res, 200, { updated: Boolean(result.updated), fingerprint: fingerprint.info() });
        }

        if (req.method === 'GET' && path === '/api/state') return reply(req, res, 200, runner.getLatestRun());
        if (req.method === 'GET' && path === '/api/runs') return reply(req, res, 200, { runs: runner.listRuns() });

        if (req.method === 'POST' && path === '/api/run') {
          const body = await requestJSON(req);
          const started = await runner.startRun(body);
          return reply(req, res, 202, started);
        }
        if (req.method === 'POST' && path === '/api/cancel') {
          return reply(req, res, 202, runner.cancelRun());
        }

        const runMatch = path.match(/^\/api\/runs\/([a-f0-9]{16,48})$/);
        if (req.method === 'GET' && runMatch) {
          const found = await runner.getRun(runMatch[1]);
          if (!found) throw statusError(404, '找不到该测试批次。');
          return reply(req, res, 200, found);
        }
        if (req.method === 'DELETE' && runMatch) {
          await runner.deleteRun(runMatch[1]);
          return reply(req, res, 200, { ok: true });
        }
        const runCancelMatch = path.match(/^\/api\/runs\/([a-f0-9]{16,48})\/cancel$/);
        if (req.method === 'POST' && runCancelMatch) {
          return reply(req, res, 202, runner.cancelRun(runCancelMatch[1]));
        }
        const retryMatch = path.match(/^\/api\/runs\/([a-f0-9]{16,48})\/retry-failed$/);
        if (req.method === 'POST' && retryMatch) {
          return reply(req, res, 202, await runner.retryFailed(retryMatch[1]));
        }
        const itemCancelMatch = path.match(/^\/api\/runs\/([a-f0-9]{16,48})\/items\/([a-f0-9]{12,32})\/cancel$/);
        if (req.method === 'POST' && itemCancelMatch) {
          return reply(req, res, 202, runner.cancelItem(itemCancelMatch[1], itemCancelMatch[2]));
        }

        if (req.method === 'GET' && path === '/api/history') {
          const listed = await history.listRuns({
            test: url.searchParams.get('test') || '',
            account: url.searchParams.get('account') || '',
            tag: url.searchParams.get('tag') || '',
            q: url.searchParams.get('q') || '',
            limit: url.searchParams.get('limit') || 50,
            offset: url.searchParams.get('offset') || 0,
          });
          return reply(req, res, 200, listed);
        }
        if (req.method === 'GET' && path === '/api/stats') {
          const stats = await history.computeStats({
            days: url.searchParams.get('days') || '',
            test: url.searchParams.get('test') || '',
            model: url.searchParams.get('model') || '',
            provider: url.searchParams.get('provider') || '',
          });
          return reply(req, res, 200, stats);
        }
        if (req.method === 'DELETE' && path === '/api/history') {
          await runner.clearFinishedRuns();
          return reply(req, res, 200, { ok: true });
        }
        const histMatch = path.match(/^\/api\/history\/([a-f0-9]{16,48})$/);
        if (histMatch && req.method === 'GET') {
          const found = await history.getRun(histMatch[1]);
          if (!found) throw statusError(404, '找不到该历史记录。');
          return reply(req, res, 200, found);
        }
        if (histMatch && req.method === 'DELETE') {
          await runner.deleteRun(histMatch[1]);
          return reply(req, res, 200, { ok: true });
        }
        const tagMatch = path.match(/^\/api\/history\/([a-f0-9]{16,48})\/items\/([a-f0-9]{12,32})(?:\/tag)?$/);
        if (tagMatch && (req.method === 'PATCH' || req.method === 'POST')) {
          const body = await requestJSON(req);
          const updated = await runner.updateTag(tagMatch[1], tagMatch[2], { tag: body.tag ?? '', note: body.note });
          return reply(req, res, 200, { item: updated });
        }

        const preview = path.match(/^\/api\/preview\/([a-f0-9]{48})$/);
        if (req.method === 'GET' && preview) {
          let artwork = previews.get(preview[1]);
          if (!artwork) artwork = await history.loadArtwork(preview[1]);
          if (!artwork) throw statusError(404, '预览已过期或不存在，请重新执行画鹈鹕。');
          return reply(req, res, 200, artwork);
        }
        return reply(req, res, 404, { error: '不存在的插件接口。' });
      }
      const resource = resources.get(path);
      if (req.method !== 'GET' || !resource) return reply(req, res, 404, { error: '页面不存在。' }, false);
      let body = await readFile(new URL(resource[0], import.meta.url));
      const html = resource[1].startsWith('text/html');
      if (html) body = Buffer.from(body.toString('utf8').replaceAll('__CODEX_EVAL_TOKEN__', token));
      res.writeHead(200, {
        ...baseHeaders(), ...(!html ? cors(req) : {}), 'content-type': resource[1],
        ...(html ? { 'content-security-policy': UI_CSP } : {}),
      });
      res.end(body);
    } catch (error) {
      if (!res.headersSent) reply(req, res, error.status || 500, { error: error.status ? error.message : `插件服务发生错误：${String(error?.message || error).slice(0, 300)}` });
      else res.end();
    }
  });

  // Allow long-lived SSE streams without Node's default 5-min request timeout cutting them off.
  server.requestTimeout = 0;
  server.headersTimeout = 15_000;
  server.maxConnections = 96;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    const onError = (error) => { server.removeListener('listening', onListening); reject(error); };
    const onListening = () => { server.removeListener('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
  actualPort = server.address().port;
  let closed = false;
  const close = () => {
    if (closed) return Promise.resolve();
    closed = true;
    closing = true;
    offEvents();
    runner.abortAll();
    for (const client of sseClients) {
      try { client.end(); } catch { /* ignore */ }
    }
    sseClients.clear();
    for (const socket of sockets) socket.destroy();
    return new Promise((resolve) => server.close(() => resolve()));
  };
  const stop = () => { void close(); };
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  return { port: actualPort, url: `http://127.0.0.1:${actualPort}/`, server, close, history };
}
