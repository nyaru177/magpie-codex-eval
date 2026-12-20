import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { accountHeader, createGateway, extractQuotaSummary, parseResponseBody, parseSSE } from '../lib/gateway.mjs';

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('accountHeader encodes non-ASCII pins and keeps ASCII pins unchanged', () => {
  assert.equal(accountHeader({ pin: 'codex/seat-a' }), 'codex/seat-a');
  assert.equal(accountHeader({ pin: 'codex/北冥' }), 'codex%2F%E5%8C%97%E5%86%A5');
  assert.equal(accountHeader('key-1'), 'key-1');
});

test('SSE and JSON parsers handle Responses, reasoning, and Chat Completions', () => {
  const responses = parseSSE([
    'data: {"type":"response.reasoning_summary_text.delta","delta":"thinking"}',
    'data: {"type":"response.output_text.delta","delta":"21"}',
    'data: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":5,"output_tokens":2,"output_tokens_details":{"reasoning_tokens":1}}}}',
  ].join('\n'), 'responses');
  assert.equal(responses.text, '21');
  assert.equal(responses.reasoning, 'thinking');
  assert.deepEqual(responses.usage, { inputTokens: 5, outputTokens: 2, reasoningTokens: 1 });
  const chat = parseSSE([
    'data: {"choices":[{"delta":{"reasoning_content":"step"}}]}',
    'data: {"choices":[{"delta":{"content":"hel"}}]}',
    'data: {"choices":[{"delta":{"content":"lo"}}],"usage":{"prompt_tokens":4,"completion_tokens":2}}',
    'data: [DONE]',
  ].join('\n'), 'chat');
  assert.equal(chat.text, 'hello');
  assert.equal(chat.reasoning, 'step');
  assert.deepEqual(chat.usage, { inputTokens: 4, outputTokens: 2, reasoningTokens: 0 });
  const json = parseResponseBody(JSON.stringify({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '21' }] }] }), 'responses', 'application/json');
  assert.equal(json.text, '21');
  assert.throws(() => parseSSE('data: {"type":"error","message":"boom"}', 'responses'), /boom/);
});

test('extractQuotaSummary maps 5h and 7d windows cleanly', () => {
  const summary = extractQuotaSummary({
    windows: [
      { name: '5 hours', used: 38, remaining: 62, resetsAt: '2026-12-20T18:00:00Z' },
      { name: '7 days', used: 15, remaining: 85, resetsAt: '2026-12-27T12:00:00Z' },
    ],
    until: '2027-01-05T00:00:00Z',
  });
  assert.equal(summary.w5h.used, 38);
  assert.equal(summary.w5h.remaining, 62);
  assert.equal(summary.w7d.remaining, 85);
});

test('gateway streams SSE deltas incrementally, lists quotas, and fetches route trace', async () => {
  const seen = [];
  const server = await listen(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/v1/magpie/accounts') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [
        { provider: 'codex', providerName: 'Codex', id: 'u1', pin: 'codex/u1', kind: 'account', label: 'Seat A', user: 'u1', on: true, models: ['gpt-6.1-sol', 'gpt-6.2-sol'] },
        { provider: 'codex', id: 'k1', pin: 'codex/k1', kind: 'key', label: 'Key B', on: false, models: ['gpt-6.1-sol'] },
      ] }));
      return;
    }
    if (url.pathname === '/v1/magpie/quotas') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [
        { provider: 'codex', pin: 'codex/u1', windows: [{ name: '5 hours', used: 40, remaining: 60 }] },
      ] }));
      return;
    }
    if (url.pathname === '/v1/magpie/route') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ route: { pinned: 'codex/u1', model: 'codex/gpt-6.1-sol', provider: 'codex', served: true, status: 200, tries: [{ who: 'u1', id: 'u1', status: 200 }] } }));
      return;
    }
    if (url.pathname === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'codex/gpt-6.1-sol', display_name: 'GPT 6.1', reasoning_levels: ['low', 'high'] }] }));
      return;
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    seen.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'x-magpie-provider': 'codex', 'x-magpie-model': 'gpt-6.1-sol' });
    res.write('data: {"type":"response.reasoning_summary_text.delta","delta":"思考中"}\n\n');
    await new Promise((r) => setTimeout(r, 30));
    res.write('data: {"type":"response.output_text.delta","delta":"答案是 "}\n\n');
    await new Promise((r) => setTimeout(r, 30));
    res.end('data: {"type":"response.output_text.delta","delta":"21"}\n\ndata: {"type":"response.completed","response":{"status":"completed","output":[],"usage":{"input_tokens":12,"output_tokens":4,"output_tokens_details":{"reasoning_tokens":3}}}}\n\n');
  });
  try {
    const gateway = createGateway({ gatewayUrl: server.url, apiKey: 'fixture-key', requestMode: 'responses' });
    const accounts = await gateway.listAccounts();
    assert.equal(accounts.length, 2);
    assert.deepEqual(accounts[0].models, ['codex/gpt-6.1-sol', 'codex/gpt-6.2-sol']);
    const quotas = await gateway.listQuotas();
    assert.equal(quotas[0].pin, 'codex/u1');
    assert.equal(quotas[0].w5h.remaining, 60);
    const deltas = [];
    const result = await gateway.generate({
      account: accounts[0], model: 'codex/gpt-6.1-sol', prompt: '测试', effort: 'low', instructions: '直接回答',
      onDelta: (info) => deltas.push(info),
    });
    assert.equal(result.text, '答案是 21');
    assert.equal(result.reasoning, '思考中');
    assert.ok(result.ttftMs >= 0);
    assert.ok(result.session);
    assert.ok(deltas.some((d) => d.phase === 'reasoning'));
    assert.ok(deltas.some((d) => d.phase === 'output'));
    assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 4, reasoningTokens: 3 });
    assert.equal(seen[0].headers['x-magpie-account'], 'codex/u1');
    const routeTrace = await gateway.getRoute(result.session);
    assert.equal(routeTrace.pinned, 'codex/u1');
    assert.equal(routeTrace.triesCount, 1);
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
});

test('gateway supports Chat Completions and classifies retryable errors', async () => {
  let request;
  let mode = 'ok';
  const server = await listen(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    request = { url: req.url, body: JSON.parse(raw) };
    if (mode === 'unauthorized') { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":{"message":"bad fixture-key"}}'); return; }
    if (mode === 'failed') { res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"error":{"message":"busy"}}'); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\ndata: [DONE]\n\n');
  });
  try {
    const gateway = createGateway({ gatewayUrl: server.url, apiKey: 'fixture-key', requestMode: 'chat' });
    const result = await gateway.generate({ account: { pin: 'codex/seat-a' }, model: 'codex/gpt-6.1-sol', prompt: 'hi', instructions: 'sys' });
    assert.equal(result.text, 'OK');
    assert.equal(request.url, '/v1/chat/completions');
    assert.deepEqual(request.body, { model: 'codex/gpt-6.1-sol', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }], stream: true });
    mode = 'unauthorized';
    await assert.rejects(() => gateway.generate({ account: { pin: 'codex/seat-a' }, model: 'codex/gpt-6.1-sol', prompt: 'hi' }), (error) => error.status === 401 && error.retryable === false && !error.message.includes('fixture-key'));
    mode = 'failed';
    await assert.rejects(() => gateway.generate({ account: { pin: 'codex/seat-a' }, model: 'codex/gpt-6.1-sol', prompt: 'hi' }), (error) => error.status === 503 && error.retryable === true);
  } finally {
    await new Promise((resolve) => server.server.close(resolve));
  }
});
