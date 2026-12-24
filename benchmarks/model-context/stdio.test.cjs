'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve, join } = require('node:path');
const { createInterface } = require('node:readline');
const { fixture, task, rules } = require('../../mcp-server/test/fixtures/model-context.cjs');

test('Codex stdio launcher returns one bound prompt and stops on a withheld recall', { timeout: 15000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'gm-stdio-context-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = process.env.GM_REPLAY_ROOT || resolve(__dirname, '../..');
  const body = fixture();
  const calls = [];
  const api = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const request = JSON.parse(Buffer.concat(chunks).toString());
    calls.push([req.url, request]);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url.endsWith('/prompt')
      ? { contextPageRef: body.contextPage.pageRef, retrievalReceiptRef: body.retrievalReceipt.receiptId,
        prompt: body.contextPage.compactSummary, truncated: false }
      : body));
  });
  api.listen(0, '127.0.0.1');
  await once(api, 'listening');
  t.after(() => api.close());
  const child = spawn(process.execPath, [resolve(root, 'scripts/gm-mcp-launcher.mjs'), '--stdio'], {
    cwd: home, stdio: ['pipe', 'pipe', 'ignore'], env: {
      HOME: home, USERPROFILE: home, PATH: process.env.PATH, GRAYMATTER_STATE_DIR: home,
      GRAYMATTER_PROFILES_FILE: join(home, 'profiles.json'), VALKYR_AUTH_TOKEN: 'synthetic',
      VALKYR_API_BASE: 'http://127.0.0.1:' + api.address().port + '/v1'
    }
  });
  const lines = createInterface({ input: child.stdout });
  t.after(() => { lines.close(); child.stdin.end(); });
  const responses = lines[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const line = await responses.next();
    assert.equal(line.done, false);
    const reply = JSON.parse(line.value);
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined);
    return reply.result;
  }
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const catalog = await rpc('tools/list', {});
  assert.ok(catalog.tools.some(t => t.name === 'get_context'));
  const params = { name: 'get_context', arguments: { query: task, recentTurns: [rules[0], 'duplicate', 'duplicate', 'newest'] } };
  const result = JSON.parse((await rpc('tools/call', params)).content[0].text);
  assert.deepEqual(calls.map(c => c[0]), ['/v1/graymatter/omega/recall', '/v1/graymatter_ops/context_page/prompt']);
  assert.equal(calls[0][1].query, calls[1][1].task);
  assert.equal(calls[0][1].query.split('duplicate').length, 2);
  assert.equal(result.promptProjection.prompt, body.contextPage.compactSummary);
  assert.doesNotMatch(JSON.stringify(result.recall), /release owner|Selected fixture/);
  body.retrievalReceipt.answerPolicy = 'DO_NOT_ANSWER_CONFIDENTLY';
  const blocked = JSON.parse((await rpc('tools/call', params)).content[0].text);
  assert.equal(blocked.recall.contextWithheld, true);
  assert.equal(blocked.promptProjection, undefined);
  assert.equal(calls.length, 3);
});
