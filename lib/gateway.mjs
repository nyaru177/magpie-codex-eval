import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const USER_AGENT = 'magpie-codex-eval/0.3.0';
export const REQUEST_MODES = ['responses', 'chat'];
const DELTA_THROTTLE_MS = 90;

export function accountHeader(account) {
  const value = typeof account === 'string' ? account : account?.pin || account?.id || '';
  return /^[\x20-\x7e]*$/.test(value) ? value : encodeURIComponent(value);
}

function decodeHeaderValue(value) {
  if (!value || /^[\x00-\x7f]*$/.test(value)) return value || undefined;
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code > 0xff) return value;
    bytes[i] = code;
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return value; }
}

export function localGateway(value) {
  let text = String(value || '').trim();
  if (!text) return 'http://127.0.0.1:3425';
  if (!/^https?:\/\//i.test(text)) text = `http://${text}`;
  const url = new URL(text);
  if (['0.0.0.0', '[::]'].includes(url.hostname)) url.hostname = '127.0.0.1';
  if (!['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('只允许连接本机 Magpie Gateway，不会把调用密钥发送到远程地址。');
  }
  return url.origin;
}

export function defaultConfigDir(env = process.env) {
  return env.MAGPIE_CONFIG_DIR || (env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, 'magpie') : join(homedir(), '.config', 'magpie'));
}

async function jsonFile(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error('无法读取 Magpie 配置文件，请检查配置目录权限与格式。');
  }
}

function statusError(message, status) {
  return Object.assign(new Error(message), { status });
}

function safeMessage(value, key) {
  const raw = typeof value === 'string' ? value : value?.error?.message || value?.message || '';
  return String(raw).replaceAll(key || '\u0000', '[redacted]').slice(0, 400);
}

function retryable(status) {
  return status === 408 || status === 429 || status >= 500;
}

export function normalizeUsage(value) {
  if (!value || typeof value !== 'object') return { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 };
  return {
    inputTokens: Number(value.input_tokens ?? value.prompt_tokens ?? 0) || 0,
    outputTokens: Number(value.output_tokens ?? value.completion_tokens ?? 0) || 0,
    reasoningTokens: Number(value.output_tokens_details?.reasoning_tokens ?? value.completion_tokens_details?.reasoning_tokens ?? value.reasoning_tokens ?? 0) || 0,
  };
}

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((part) => typeof part === 'string' ? part : part?.text || part?.content || '').join('');
}

function responseTextFromOutput(output) {
  if (!Array.isArray(output)) return '';
  let text = '';
  for (const item of output) {
    if (item?.type !== 'message') continue;
    if (typeof item.content === 'string') { text += item.content; continue; }
    if (!Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (part?.type === 'output_text' || part?.type === 'text') text += part.text || '';
    }
  }
  return text;
}

function parseResponsesPayload(payload, key) {
  if (payload?.error) {
    const error = new Error(`Magpie 模型错误：${safeMessage(payload, key) || '未知错误'}`);
    error.retryable = false;
    throw error;
  }
  if (payload?.status && payload.status !== 'completed') {
    const error = new Error(`模型回应未完成（${payload.status}）${payload.error ? `：${safeMessage(payload.error, key)}` : ''}`);
    error.retryable = true;
    throw error;
  }
  return { text: responseTextFromOutput(payload?.output), usage: normalizeUsage(payload?.usage) };
}

function parseChatPayload(payload, key) {
  if (payload?.error) {
    const error = new Error(`Magpie 模型错误：${safeMessage(payload, key) || '未知错误'}`);
    error.retryable = false;
    throw error;
  }
  const choice = payload?.choices?.[0];
  return {
    text: textFromContent(choice?.message?.content ?? choice?.delta?.content ?? ''),
    reasoning: textFromContent(choice?.message?.reasoning_content ?? choice?.message?.reasoning ?? ''),
    usage: normalizeUsage(payload?.usage),
  };
}

function createSSEState(mode, key = '', onEventDelta = null) {
  let text = '';
  let reasoning = '';
  let completed = false;
  let finalPayload = null;
  let usage = normalizeUsage();
  const items = [];

  function processLine(rawLine) {
    if (completed) return;
    const line = rawLine.trim();
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let event;
    try { event = JSON.parse(data); }
    catch { return; }
    if (event?.type === 'error' || event?.error) {
      const error = new Error(`Magpie 串流错误：${safeMessage(event, key) || '未知错误'}`);
      error.retryable = true;
      throw error;
    }
    if (mode === 'responses') {
      switch (event?.type) {
        case 'response.output_text.delta':
          if (typeof event.delta === 'string' && event.delta) {
            text += event.delta;
            onEventDelta?.('output', event.delta, text, reasoning);
          }
          break;
        case 'response.reasoning_summary_text.delta':
        case 'response.reasoning_text.delta':
        case 'response.reasoning.delta':
          if (typeof event.delta === 'string' && event.delta) {
            reasoning += event.delta;
            onEventDelta?.('reasoning', event.delta, text, reasoning);
          }
          break;
        case 'response.output_item.done':
          if (event.item?.type === 'message') items.push(event.item);
          break;
        case 'response.completed':
        case 'response.incomplete':
        case 'response.failed':
          finalPayload = event.response;
          completed = true;
          break;
        default:
          break;
      }
    } else {
      const deltaObj = event?.choices?.[0]?.delta;
      const rDelta = deltaObj?.reasoning_content ?? deltaObj?.reasoning;
      if (typeof rDelta === 'string' && rDelta) {
        reasoning += rDelta;
        onEventDelta?.('reasoning', rDelta, text, reasoning);
      } else if (Array.isArray(rDelta)) {
        const piece = textFromContent(rDelta);
        if (piece) {
          reasoning += piece;
          onEventDelta?.('reasoning', piece, text, reasoning);
        }
      }
      const delta = deltaObj?.content;
      if (typeof delta === 'string' && delta) {
        text += delta;
        onEventDelta?.('output', delta, text, reasoning);
      } else if (Array.isArray(delta)) {
        const piece = textFromContent(delta);
        if (piece) {
          text += piece;
          onEventDelta?.('output', piece, text, reasoning);
        }
      }
      if (event?.usage) usage = normalizeUsage(event.usage);
    }
  }

  function finish() {
    if (mode === 'responses') {
      if (!completed) {
        const error = new Error('模型回应串流在完成前中断');
        error.retryable = true;
        throw error;
      }
      const parsed = parseResponsesPayload(finalPayload, key);
      const finalText = parsed.text || responseTextFromOutput(items) || text;
      return { text: finalText, reasoning, usage: parsed.usage };
    }
    return { text, reasoning, usage };
  }

  return { processLine, finish, isCompleted: () => completed, getText: () => text, getReasoning: () => reasoning };
}

export function parseSSE(body, mode, key = '') {
  const parser = createSSEState(mode, key);
  for (const rawLine of body.split(/\r?\n/)) {
    parser.processLine(rawLine);
    if (parser.isCompleted()) break;
  }
  return parser.finish();
}

export function parseResponseBody(body, mode, contentType = '', key = '') {
  const trimmed = body.trim();
  if (!trimmed) {
    const error = new Error('模型未返回任何内容');
    error.retryable = true;
    throw error;
  }
  if (trimmed.startsWith('{') || contentType.toLowerCase().includes('application/json')) {
    let payload;
    try { payload = JSON.parse(trimmed); }
    catch {
      const error = new Error('无法解析 Magpie 回应 JSON');
      error.retryable = true;
      throw error;
    }
    return mode === 'responses' ? parseResponsesPayload(payload, key) : parseChatPayload(payload, key);
  }
  return parseSSE(body, mode, key);
}

function normalizeWindow(window) {
  if (!window || typeof window !== 'object') return null;
  const used = Number(window.used);
  const remaining = Number(window.remaining);
  return {
    name: String(window.name || ''),
    used: Number.isFinite(used) ? used : null,
    remaining: Number.isFinite(remaining) ? remaining : null,
    resetsAt: window.resetsAt || null,
  };
}

export function extractQuotaSummary(entry) {
  if (!entry || typeof entry !== 'object') return { w5h: null, w7d: null, windows: [], until: null, lastServedAt: null };
  const windows = Array.isArray(entry.windows) ? entry.windows.map(normalizeWindow).filter(Boolean) : [];
  const w5h = windows.find((w) => /5\s*h|5\s*hour/i.test(w.name)) || null;
  const w7d = windows.find((w) => /7\s*d|7\s*day|week/i.test(w.name)) || null;
  return {
    w5h,
    w7d,
    windows,
    until: entry.until || null,
    lastServedAt: entry.lastServedAt || null,
  };
}

export function createGateway({ configDir, env = process.env, fetcher = fetch, gatewayKeyName, gatewayUrl, apiKey, requestMode = 'responses' } = {}) {
  const dir = configDir || defaultConfigDir(env);
  const mode = REQUEST_MODES.includes(requestMode) ? requestMode : 'responses';
  const selectedGatewayKeyName = gatewayKeyName === undefined || gatewayKeyName === '' ? env.MAGPIE_GATEWAY_KEY_NAME : gatewayKeyName;

  async function connection() {
    if (gatewayUrl) {
      return { base: localGateway(gatewayUrl), headers: { 'content-type': 'application/json', 'user-agent': USER_AGENT, ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) } };
    }
    const settings = await jsonFile(join(dir, 'settings.json'), {});
    const port = Number(settings.port ?? settings.gatewayPort ?? settings.listen);
    const configured = Number.isInteger(port) && port > 0 && port < 65_536 ? `127.0.0.1:${port}` : '';
    const base = localGateway(env.MAGPIE_ADDR || configured || '127.0.0.1:3425');
    let key = env.MAGPIE_API_KEY || env.MAGPIE_GATEWAY_KEY || '';
    if (!key) {
      const keys = await jsonFile(join(dir, 'caller-keys.json'), []);
      const enabled = Array.isArray(keys) ? keys.filter((item) => item && item.disabled !== true && item.enabled !== false) : [];
      if (selectedGatewayKeyName !== undefined && selectedGatewayKeyName !== '') {
        const matches = enabled.filter((item) => item.name === selectedGatewayKeyName);
        if (matches.length !== 1 || typeof matches[0]?.secret !== 'string' || !matches[0].secret) {
          throw statusError('指定的 Magpie 调用密钥名称不存在、未启用或不唯一。', 400);
        }
        key = matches[0].secret;
      } else {
        key = enabled.find((item) => typeof item.secret === 'string' && item.secret)?.secret || '';
      }
    }
    const headers = { 'content-type': 'application/json', accept: 'application/json', 'user-agent': USER_AGENT };
    if (key) headers.authorization = `Bearer ${key}`;
    return { base, headers };
  }

  async function getJSON(path, timeoutMs = 15_000) {
    const { base, headers } = await connection();
    let response;
    try {
      response = await fetcher(`${base}${path}`, { headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      if (error?.name === 'TimeoutError') throw new Error('读取 Magpie 目录超时，请确认 Gateway 正在运行。');
      throw new Error('无法连接本机 Magpie Gateway，请确认 Magpie 正在运行且 Gateway 已启动。');
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      const detail = safeMessage(body, '');
      await response.body?.cancel?.();
      if (response.status === 404 && path.startsWith('/v1/magpie/accounts')) {
        throw statusError('此 Magpie 版本尚未提供逐账号列表 API（/v1/magpie/accounts），请更新 Magpie 后再试。', 404);
      }
      throw statusError(`Magpie 目录读取失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`, response.status);
    }
    try { return await response.json(); }
    catch { throw new Error('Magpie 目录回应不是有效 JSON。'); }
  }

  return {
    requestMode: mode,
    async listAccounts() {
      const payload = await getJSON('/v1/magpie/accounts?models=1');
      const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
      return rows.filter((row) => row && typeof row.provider === 'string').map((row) => {
        const provider = row.provider;
        const pin = typeof row.pin === 'string' && row.pin ? row.pin : row.id ? `${provider}/${row.id}` : '';
        if (!pin) return null;
        const rawModels = Array.isArray(row.models) ? row.models.map((model) => typeof model === 'string' ? model : model?.id).filter(Boolean) : [];
        const models = [...new Set(rawModels.map((model) => model.startsWith(`${provider}/`) ? model : `${provider}/${model}`))];
        return {
          provider,
          providerName: row.providerName || row.provider,
          id: row.id || '',
          pin,
          kind: row.kind || 'account',
          label: row.label || row.user || row.id || row.pin,
          user: row.user || '',
          plan: row.plan || '',
          on: row.on !== false,
          models,
        };
      }).filter(Boolean);
    },
    async listQuotas() {
      try {
        const payload = await getJSON('/v1/magpie/quotas?kept=1', 10_000);
        const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
        return rows.filter((row) => row && typeof row === 'object' && (row.pin || row.provider)).map((row) => {
          const summary = extractQuotaSummary(row);
          return {
            pin: row.pin || '',
            provider: row.provider || '',
            user: row.user || '',
            plan: row.plan || '',
            ...summary,
          };
        });
      } catch {
        return [];
      }
    },
    async getRoute(session) {
      if (!session) return null;
      try {
        const payload = await getJSON(`/v1/magpie/route?session=${encodeURIComponent(session)}`, 4_000);
        const route = payload && typeof payload === 'object' && 'route' in payload ? payload.route : payload;
        if (!route || typeof route !== 'object') return null;
        const tries = Array.isArray(route.tries) ? route.tries : [];
        return {
          pinned: route.pinned || route.pin || null,
          model: route.model || null,
          provider: route.provider || null,
          served: route.served || null,
          status: route.status ?? null,
          triesCount: tries.length,
          tries: tries.slice(0, 8).map((entry) => ({
            who: entry?.who || entry?.account || null,
            id: entry?.id || null,
            model: entry?.model || null,
            status: entry?.status ?? null,
            fail: entry?.fail || null,
          })),
        };
      } catch {
        return null;
      }
    },
    async listModels() {
      const payload = await getJSON('/v1/models');
      return (Array.isArray(payload?.data) ? payload.data : []).map((model) => {
        const id = String(model?.id || '');
        const provider = id.split('/')[0] || '';
        const efforts = (Array.isArray(model?.reasoning_levels) ? model.reasoning_levels : (model?.supported_reasoning_levels || []).map((item) => item?.effort))
          .filter((value) => typeof value === 'string');
        return { id, name: String(model?.display_name || model?.name || id), provider, efforts };
      }).filter((model) => model.id.includes('/') && !model.id.startsWith('group/'));
    },
    async generate({ account, model, prompt, instructions = '', effort = '', signal, onDelta }) {
      const { base, headers } = await connection();
      signal?.throwIfAborted?.();
      const session = randomUUID();
      const startedAt = Date.now();
      const requestHeaders = {
        ...headers,
        accept: 'text/event-stream, application/json',
        'x-magpie-session': session,
        'x-magpie-account': accountHeader(account),
      };
      const responses = mode === 'responses';
      const body = responses
        ? { model, input: prompt, stream: true, store: false, ...(instructions ? { instructions } : {}), ...(effort ? { reasoning: { effort } } : {}) }
        : { model, messages: [...(instructions ? [{ role: 'system', content: instructions }] : []), { role: 'user', content: prompt }], stream: true };
      let response;
      try {
        response = await fetcher(`${base}/v1/${responses ? 'responses' : 'chat/completions'}`, {
          method: 'POST', headers: requestHeaders, body: JSON.stringify(body), signal, redirect: 'error',
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        const failure = new Error('无法连接本机 Magpie Gateway，请确认 Gateway 正在运行。');
        failure.retryable = true;
        throw failure;
      }
      const route = {
        provider: decodeHeaderValue(response.headers.get('x-magpie-provider')),
        model: decodeHeaderValue(response.headers.get('x-magpie-model')),
      };
      const contentType = response.headers.get('content-type') || '';
      const secretKey = headers.authorization?.replace(/^Bearer\s+/i, '') || '';

      if (!response.ok) {
        const raw = await response.text().catch(() => '');
        const detail = safeMessage(raw, secretKey);
        const failure = new Error(`Magpie 返回 HTTP ${response.status}${detail ? `：${detail}` : ''}`);
        failure.status = response.status;
        failure.retryable = retryable(response.status);
        failure.session = session;
        throw failure;
      }

      const isSSE = contentType.toLowerCase().includes('text/event-stream');
      let parsed;
      let ttftMs = null;

      if (isSSE && response.body && typeof response.body.getReader === 'function') {
        let lastPhase = '';
        let lastEmitAt = 0;
        let emitTimer = null;
        let pendingPayload = null;

        const flushDelta = () => {
          if (emitTimer) { clearTimeout(emitTimer); emitTimer = null; }
          if (pendingPayload) {
            const payload = pendingPayload;
            pendingPayload = null;
            lastEmitAt = Date.now();
            onDelta?.(payload);
          }
        };

        const emitDelta = (phase, delta, text, reasoning) => {
          const now = Date.now();
          if (ttftMs === null) ttftMs = now - startedAt;
          const payload = {
            phase,
            textDelta: phase === 'output' ? delta : '',
            reasoningDelta: phase === 'reasoning' ? delta : '',
            textLength: text.length,
            reasoningLength: reasoning.length,
            textPreview: text,
            reasoningPreview: reasoning,
            ttftMs,
            elapsedMs: now - startedAt,
          };
          if (!onDelta) return;
          const immediate = phase !== lastPhase || lastEmitAt === 0 || (now - lastEmitAt) >= DELTA_THROTTLE_MS;
          lastPhase = phase;
          if (immediate) {
            pendingPayload = payload;
            flushDelta();
          } else {
            pendingPayload = payload;
            if (!emitTimer) {
              emitTimer = setTimeout(flushDelta, Math.max(10, DELTA_THROTTLE_MS - (now - lastEmitAt)));
            }
          }
        };

        const parser = createSSEState(mode, secretKey, emitDelta);
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        let sawAny = false;
        try {
          while (true) {
            if (signal?.aborted) {
              await reader.cancel().catch(() => {});
              throw signal.reason || new DOMException('Aborted', 'AbortError');
            }
            const { value, done } = await reader.read();
            if (done) break;
            sawAny = true;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';
            for (const line of lines) {
              parser.processLine(line);
              if (parser.isCompleted()) break;
            }
            if (parser.isCompleted()) {
              await reader.cancel().catch(() => {});
              break;
            }
          }
          buffer += decoder.decode();
          if (buffer && !parser.isCompleted()) {
            for (const line of buffer.split(/\r?\n/)) {
              parser.processLine(line);
              if (parser.isCompleted()) break;
            }
          }
          flushDelta();
        } finally {
          if (emitTimer) clearTimeout(emitTimer);
          reader.releaseLock?.();
        }
        if (!sawAny && !buffer.trim()) {
          const error = new Error('模型未返回任何内容');
          error.retryable = true;
          error.session = session;
          throw error;
        }
        parsed = parser.finish();
      } else {
        const raw = await response.text().catch((error) => { throw error; });
        parsed = parseResponseBody(raw, mode, contentType, secretKey);
        if (parsed.text) ttftMs = Date.now() - startedAt;
      }

      if (!parsed.text.trim()) {
        const failure = new Error('模型未返回文字内容');
        failure.retryable = true;
        failure.session = session;
        throw failure;
      }
      return {
        text: parsed.text,
        reasoning: parsed.reasoning || '',
        usage: parsed.usage,
        route,
        session,
        ttftMs,
      };
    },
  };
}
