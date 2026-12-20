import http from 'node:http';
import { readFileSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from './lib/server.mjs';

const fixture = JSON.parse(readFileSync(new URL('./test/fixtures/analyze.json', import.meta.url), 'utf8'));
const fingerprintText = fixture[0].outputs[0].text;

const pelicanSvg = (accent, label) => `<!doctype html><html><head><style>
body{margin:0;height:100vh;display:grid;place-items:center;background:#f8fafc;font-family:system-ui,sans-serif}
.scene{width:100%;height:100%;display:grid;place-items:center;position:relative}
svg{width:88%;height:88%;max-width:340px}
.wheel{transform-origin:center;animation:bob 1.4s ease-in-out infinite alternate}
@keyframes bob{from{transform:translateY(0)}to{transform:translateY(-4px)}}
.tag{position:absolute;bottom:8px;right:10px;font:600 11px/1 system-ui;color:#475569;opacity:.8}
</style></head><body><div class="scene"><svg viewBox="0 0 300 190" role="img" aria-label="Demo pelican"><rect x="18" y="152" width="264" height="5" rx="2.5" fill="#cbd5e1"/><g class="wheel"><circle cx="106" cy="138" r="34" fill="none" stroke="${accent}" stroke-width="6"/><circle cx="206" cy="138" r="34" fill="none" stroke="${accent}" stroke-width="6"/><path d="M106 138 L160 84 L206 138 L142 138 Z" fill="none" stroke="${accent}" stroke-width="5.5" stroke-linejoin="round"/></g><ellipse cx="148" cy="80" rx="42" ry="26" fill="#ffffff" stroke="#0f172a" stroke-width="4.5"/><path d="M184 78 L244 89 L184 99 Z" fill="#f59e0b" stroke="#0f172a" stroke-width="4.5" stroke-linejoin="round"/><circle cx="169" cy="74" r="4" fill="#0f172a"/><path d="M126 78 Q146 54 172 64" fill="none" stroke="#0f172a" stroke-width="4.5" stroke-linecap="round"/></svg><span class="tag">${label}</span></div></body></html>`;

const A6API_MODELS = [
  'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-5.5', 'gpt-4o-mini',
  'claude-opus-4-8', 'claude-sonnet-5', 'gemini-2.5-pro', 'gemini-2.5-flash',
  'deepseek-v4-pro', 'deepseek-v4.1-flash-1017', 'deepseek-v3.2',
  'grok-4.6', 'grok-4.3', 'kimi-k3', 'kimi-k2.7-code',
  'glm-5.4', 'glm-5', 'qwen3.8-27b', 'qwen3.6-27b',
];
const GOOGLE_MODELS = ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-3.7-flash', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-helium'];

const ACCOUNTS = [
  { provider: 'codex', providerName: 'ChatGPT', id: 'seat-a', pin: 'codex/seat-a', kind: 'account', label: 'alpha.ops@icloud.com', user: 'alpha.ops@icloud.com', plan: 'plus', on: true, models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra'] },
  { provider: 'codex', providerName: 'ChatGPT', id: 'seat-b', pin: 'codex/seat-b', kind: 'account', label: 'beta.team@gmail.com', user: 'beta.team@gmail.com', plan: 'team', on: true, models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra'] },
  { provider: 'codex', providerName: 'ChatGPT', id: 'seat-c', pin: 'codex/seat-c', kind: 'account', label: 'gamma.dev@icloud.com', user: 'gamma.dev@icloud.com', plan: 'plus', on: true, models: ['gpt-6.3-astra', 'gpt-6.2-sol'] },
  { provider: 'codex', providerName: 'ChatGPT', id: 'seat-d', pin: 'codex/seat-d', kind: 'account', label: 'delta.spent@icloud.com', user: 'delta.spent@icloud.com', plan: 'plus', on: true, models: ['gpt-6.3-astra', 'gpt-6.2-sol'] },
  { provider: 'codex', providerName: 'ChatGPT', id: 'seat-e', pin: 'codex/seat-e', kind: 'account', label: 'epsilon.off@gmail.com', user: 'epsilon.off@gmail.com', plan: 'pro', on: false, models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra'] },
  { provider: 'a6api', providerName: 'a6api', id: 'k-a6', pin: 'a6api/k-a6', kind: 'key', label: 'sk-e…tS2z', user: '', plan: '', on: true, models: A6API_MODELS },
  { provider: 'google', providerName: 'Google Gemini', id: 'k-gg', pin: 'google/k-gg', kind: 'key', label: 'AQ.A…cLLg', user: '', plan: '', on: false, models: GOOGLE_MODELS },
];

const QUOTA_USED = new Map([
  ['codex/seat-a', 37],
  ['codex/seat-b', 18],
  ['codex/seat-c', 76],
  ['codex/seat-d', 100],
  ['codex/seat-e', 5],
]);

const ROUTES = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const colors = ['#2563eb', '#059669', '#d97706', '#dc2626', '#7c3aed'];
let callCount = 0;

function sendJson(res, value) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

async function streamResponsesSSE(req, res, { model, answer, reasoning, delayMs = 260, usage }) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'x-magpie-provider': 'codex',
    'x-magpie-model': model.split('/')[1] || model,
  });
  let aborted = false;
  req.on('close', () => { aborted = true; });
  if (reasoning) {
    for (const chunk of reasoning.match(/.{1,18}/gs) || []) {
      if (aborted) return;
      res.write(`data: ${JSON.stringify({ type: 'response.reasoning_summary_text.delta', delta: chunk })}\n\n`);
      await sleep(delayMs);
    }
  }
  const size = Math.max(12, Math.ceil(answer.length / 8));
  for (let i = 0; i < answer.length; i += size) {
    if (aborted) return;
    res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: answer.slice(i, i + size) })}\n\n`);
    await sleep(delayMs);
  }
  if (aborted) return;
  res.end(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [], usage } })}\n\n`);
}

const magpie = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/v1/magpie/accounts') {
    return sendJson(res, { object: 'list', data: ACCOUNTS });
  }
  if (url.pathname === '/v1/magpie/quotas') {
    return sendJson(res, {
      data: ACCOUNTS.filter((a) => a.kind === 'account').map((a) => {
        const used = QUOTA_USED.get(a.pin) ?? 0;
        return {
          provider: a.provider,
          name: a.providerName,
          kind: 'subscription',
          plan: a.plan,
          user: a.user,
          pin: a.pin,
          windows: [
            { name: '5 hours', used, remaining: Math.max(0, 100 - used), resetsAt: new Date(Date.now() + 3 * 3600_000).toISOString() },
            { name: '7 days', used: Math.min(100, Math.round(used * 0.4)), remaining: Math.max(0, 100 - Math.round(used * 0.4)), resetsAt: new Date(Date.now() + 6 * 86400_000).toISOString() },
          ],
        };
      }),
    });
  }
  if (url.pathname === '/v1/magpie/route') {
    const sid = url.searchParams.get('session') || '';
    const route = ROUTES.get(sid) || null;
    return sendJson(res, { route, seq: route ? 1 : 0, session: sid });
  }
  if (url.pathname === '/v1/models') {
    return sendJson(res, { data: [
      { id: 'codex/gpt-6.3-astra', display_name: 'GPT-6.3 Astra', reasoning_levels: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'codex/gpt-6.2-sol', display_name: 'GPT-6.2 Sol', reasoning_levels: ['low', 'medium', 'high'] },
      { id: 'codex/gpt-6.1-terra', display_name: 'GPT-6.1 Terra', reasoning_levels: ['minimal', 'low', 'medium', 'high'] },
    ] });
  }
  if (req.method !== 'POST') { res.writeHead(404); return res.end(); }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw || '{}');
  const pin = String(req.headers['x-magpie-account'] || '');
  const sid = String(req.headers['x-magpie-session'] || '');
  const acctIdx = Math.max(0, ACCOUNTS.findIndex((a) => a.pin === pin));
  const acct = ACCOUNTS[acctIdx] || ACCOUNTS[0];

  if (sid) {
    ROUTES.set(sid, { pinned: pin, model: body.model, provider: 'codex', served: true, status: 200, tries: [{ who: acct.user, id: acct.id, model: body.model, status: 200 }] });
  }

  // Simulate exhausted quota error on seat-d.
  if (pin === 'codex/seat-d') {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'X-Magpie-Account: delta.spent@icloud.com rests until 17:08 (5h quota exhausted); no other account is tried in its place' } }));
    return;
  }

  // Increment 5h usage slightly so delta shows up in cards.
  const prevUsed = QUOTA_USED.get(pin) ?? 0;
  QUOTA_USED.set(pin, Math.min(100, prevUsed + 1));

  const idx = callCount++;
  const prompt = String(body.input || body.messages?.[body.messages.length - 1]?.content || '');
  const model = String(body.model || '');

  if (prompt.includes('鹈鹕') || prompt.includes('SVG')) {
    const html = pelicanSvg(colors[acctIdx % colors.length], acct.plan.toUpperCase());
    const answer = '```html\n' + html + '\n```';
    return streamResponsesSSE(req, res, {
      model, answer,
      reasoning: '规划鹈鹕轮廓、自行车车轮与踩踏板关键帧动画布局…',
      delayMs: 180 + acctIdx * 40,
      usage: { input_tokens: 180, output_tokens: 460 + acctIdx * 35, output_tokens_details: { reasoning_tokens: 84 } },
    });
  }
  if (prompt.includes('糖果')) {
    const picks = ['经过枚举最坏情况，最少取出 21 个糖果。', '最少需要 21 颗糖果才能保证满足条件。', '答案可能是 22 个（演示错答）。', '最少 21 个。'];
    return streamResponsesSSE(req, res, {
      model, answer: picks[acctIdx % picks.length],
      reasoning: '比较圆形与五角星形的两种配对策略，取最坏情况上界…',
      delayMs: 160,
      usage: { input_tokens: 140, output_tokens: 48, output_tokens_details: { reasoning_tokens: 28 } },
    });
  }
  if (prompt.includes('Ciallo')) {
    const replies = ['Ciallo～(∠・ω< )⌒☆ 你好呀！有什么可以帮你的吗？', 'Ciao! Come posso aiutarti oggi?', 'Ciallo～(∠・ω< )⌒☆ 随时待命！', 'Ciallo～(∠・ω< )⌒☆'];
    return streamResponsesSSE(req, res, {
      model, answer: replies[acctIdx % replies.length],
      reasoning: '',
      delayMs: 130,
      usage: { input_tokens: 24, output_tokens: 28, output_tokens_details: { reasoning_tokens: 0 } },
    });
  }
  if (prompt.length > 100 && !prompt.includes('Ciallo')) {
    return streamResponsesSSE(req, res, {
      model, answer: fingerprintText,
      reasoning: '正在生成数字序列样本…',
      delayMs: 80,
      usage: { input_tokens: 210, output_tokens: 520, output_tokens_details: { reasoning_tokens: 12 } },
    });
  }
  return streamResponsesSSE(req, res, {
    model, answer: `[${acct.label}] Demo reply #${idx + 1}: ${prompt}`,
    delayMs: 120,
    usage: { input_tokens: 40, output_tokens: 32, output_tokens_details: { reasoning_tokens: 4 } },
  });
});

await new Promise((resolve) => magpie.listen(0, '127.0.0.1', resolve));
const magpieUrl = `http://127.0.0.1:${magpie.address().port}`;
const port = process.env.CODEX_EVAL_PORT === undefined ? 3492 : Number(process.env.CODEX_EVAL_PORT);
const historyDir = mkdtempSync(join(tmpdir(), 'codex-eval-dev-'));
const plugin = await startServer({ port, historyDir, gatewayOptions: { gatewayUrl: magpieUrl, apiKey: 'demo-key', requestMode: 'responses' } });
console.log(`Codex Eval demo: ${plugin.url}`);
console.log(`Mock Magpie gateway: ${magpieUrl}`);
console.log(`Temp history dir: ${historyDir}`);
const shutdown = async () => {
  await plugin.close();
  await new Promise((resolve) => magpie.close(resolve));
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
