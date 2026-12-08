'use strict';

// Runs the JSON printed in the docs through the real public MCP adapter.
// Upstream state and principals are synthetic; no installed profile is used.
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');
const { createGrayMatterMcpServer, publicTools, tools } = require('../mcp-server/index.js');

const root = resolve(__dirname, '..');
const tick = String.fromCharCode(96);
function examplesIn(path) {
  const text = readFileSync(resolve(root, path), 'utf8');
  const fence = tick.repeat(3);
  const pattern = new RegExp('<!-- example:(\\w+) -->\\n' + fence + 'json\\n([\\s\\S]*?)\\n' + fence, 'g');
  return Object.fromEntries([...text.matchAll(pattern)].map(match => [match[1], JSON.parse(match[2])]));
}
const examples = examplesIn('docs/agent-discovery.md');
const id = examples.read.params.arguments.id;
const clone = value => structuredClone(value);
const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), { status });

function checkSchema(value, schema, label) {
  if (schema.const !== undefined) assert.deepEqual(value, schema.const, label);
  if (schema.enum) assert.ok(schema.enum.includes(value), label + ': enum');
  if (schema.type === 'object') {
    assert.ok(value && typeof value === 'object' && !Array.isArray(value), label);
    for (const key of schema.required || []) assert.ok(Object.hasOwn(value, key), label + '.' + key);
    if (schema.minProperties !== undefined) assert.ok(Object.keys(value).length >= schema.minProperties, label);
    for (const [key, item] of Object.entries(value)) {
      if (schema.additionalProperties === false) assert.ok(Object.hasOwn(schema.properties || {}, key), label + ': extra ' + key);
      if (schema.properties?.[key]) checkSchema(item, schema.properties[key], label + '.' + key);
    }
  } else if (schema.type === 'string') {
    assert.equal(typeof value, 'string', label);
    if (schema.minLength !== undefined) assert.ok(value.length >= schema.minLength, label);
    if (schema.maxLength !== undefined) assert.ok(value.length <= schema.maxLength, label);
    if (schema.format === 'uuid') assert.match(value, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    if (schema.pattern) assert.match(value, new RegExp(schema.pattern), label);
  } else if (schema.type === 'integer' || schema.type === 'number') {
    assert.equal(typeof value, 'number', label);
    if (schema.type === 'integer') assert.ok(Number.isInteger(value), label);
    if (schema.minimum !== undefined) assert.ok(value >= schema.minimum, label);
    if (schema.maximum !== undefined) assert.ok(value <= schema.maximum, label);
  } else if (schema.type === 'boolean') {
    assert.equal(typeof value, 'boolean', label);
  } else if (schema.type === 'array') {
    assert.ok(Array.isArray(value), label);
    if (schema.maxItems !== undefined) assert.ok(value.length <= schema.maxItems, label);
    for (const item of value) checkSchema(item, schema.items, label + '[]');
  }
}

async function fixture(t, { deleteMode = 'complete', scopes = 'memory:read memory:write context:read' } = {}) {
  const records = new Map();
  const upstreamCalls = [];
  const server = createGrayMatterMcpServer({
    publicApp: true,
    deploymentMode: 'hosted-multi-tenant',
    apiBase: 'https://upstream.docs.invalid/v1',
    publicResource: 'https://graymatter.docs.invalid',
    oauthIssuer: 'https://issuer.docs.invalid',
    allowedOrigins: ['https://chatgpt.com'],
    tokenVerifier(token) {
      assert.equal(token, 'synthetic-docs-only');
      return { claims: {
        sub: 'synthetic-docs-user', iss: 'https://issuer.docs.invalid',
        aud: 'https://graymatter.docs.invalid', exp: Math.floor(Date.now() / 1000) + 3600,
        userId: 'synthetic-docs-user', organizationId: 'synthetic-docs-org',
        tenantId: 'synthetic-docs-tenant', roles: ['ROLE_GRAYMATTER_USER'], scope: scopes,
      } };
    },
    publicDenialSink() {},
    fetch: async (url, options) => {
      const target = new URL(url);
      assert.equal(target.origin, 'https://upstream.docs.invalid');
      const path = target.pathname;
      upstreamCalls.push({ method: options.method, path });
      const body = options.body ? JSON.parse(options.body) : {};
      if (path === '/v1/MemoryEntry/query') return jsonResponse([...records.values()]);
      if (path === '/v1/MemoryEntry/write') {
        const record = { ...body, id };
        records.set(id, record);
        return jsonResponse(record);
      }
      assert.equal(path, '/v1/MemoryEntry/' + id);
      if (!records.has(id)) return jsonResponse({ message: 'Record unavailable' }, 404);
      if (options.method === 'GET') return jsonResponse(records.get(id));
      if (options.method === 'PATCH') {
        const record = { ...records.get(id), ...body, id };
        records.set(id, record);
        return jsonResponse(record);
      }
      assert.equal(options.method, 'DELETE');
      if (deleteMode === 'queued') return jsonResponse({ id, status: 'queued' }, 202);
      records.delete(id);
      return new Response(null, { status: 204 });
    },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const url = 'http://127.0.0.1:' + server.address().port + '/graymatter/mcp';
  async function rpc(message, authenticated = true) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(authenticated ? { authorization: 'Bearer synthetic-docs-only' } : {}) },
      body: JSON.stringify(message),
    });
    assert.equal(response.status, 200);
    return (await response.json()).result;
  }
  return { rpc, call: key => rpc(clone(examples[key])), records, upstreamCalls };
}

test('documented public arguments match actual HTTP discovery; README examples stay identical', async t => {
  const f = await fixture(t);
  const discovered = await f.rpc({ jsonrpc: '2.0', id: 100, method: 'tools/list' }, false);
  assert.deepEqual(discovered.tools, publicTools);
  assert.equal(discovered.tools.length, 10);
  const catalog = new Map(discovered.tools.map(tool => [tool.name, tool]));
  for (const key of ['find', 'read', 'save', 'revise', 'forget']) {
    const call = examples[key];
    assert.equal(call.jsonrpc, '2.0');
    assert.equal(call.method, 'tools/call');
    checkSchema(call.params.arguments, catalog.get(call.params.name).inputSchema, key);
  }
  for (const path of ['README.md', 'plugins/graymatter/README.md', 'plugins/graymatter/docs/agent-discovery.md']) {
    const copy = examplesIn(path);
    for (const [key, value] of Object.entries(copy)) assert.deepEqual(value, examples[key], path + ': ' + key);
  }
  assert.equal(f.upstreamCalls.length, 0, 'static discovery does not retrieve memory');
});

test('documented save, read, find, revise and confirmed Forget complete before NOT_FOUND readback', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('save')).structuredContent.data.id, id);
  const read = await f.call('read');
  assert.equal(read.structuredContent.data.text, examples.save.params.arguments.content);
  assert.equal((await f.call('find')).structuredContent.data[0].id, id);
  assert.equal((await f.call('revise')).structuredContent.ok, true);
  assert.equal((await f.call('read')).structuredContent.data.text, examples.revise.params.arguments.content);
  assert.deepEqual((await f.call('forget')).structuredContent, examples.forgotten);
  const after = await f.call('read');
  assert.equal(after.isError, true);
  assert.deepEqual(after.structuredContent, examples.notFound);
  assert.equal(f.upstreamCalls.filter(c => c.method === 'DELETE').length, 1);
});

test('NOT_FOUND from Forget itself is an error even when a later read is also NOT_FOUND', async t => {
  const f = await fixture(t);
  const forgotten = await f.call('forget');
  assert.equal(forgotten.isError, true);
  assert.deepEqual(forgotten.structuredContent, examples.notFound);
  assert.equal(forgotten.structuredContent.data?.forgotten, undefined);
  assert.deepEqual((await f.call('read')).structuredContent, examples.notFound);
  assert.equal(f.upstreamCalls.filter(c => c.method === 'DELETE').length, 1);
});

test('a successful empty search and a denied Forget have distinct outcomes', async t => {
  const f = await fixture(t, { scopes: 'memory:read context:read' });
  assert.deepEqual((await f.call('find')).structuredContent, { ok: true, data: [] });
  const denied = await f.call('forget');
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.error.code, 'FORBIDDEN');
  assert.equal(denied.structuredContent.ok, false);
  assert.equal(f.upstreamCalls.filter(c => c.method === 'DELETE').length, 0);
});

test('an accepted/queued Forget remains unverified and is never automatically repeated', async t => {
  const f = await fixture(t, { deleteMode: 'queued' });
  await f.call('save');
  const result = await f.call('forget');
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.ok, false);
  assert.equal(result.structuredContent.error.retryable, false);
  assert.match(result.content[0].text, /may have completed/i);
  assert.equal((await f.call('read')).structuredContent.data.id, id);
  assert.equal(f.upstreamCalls.filter(c => c.method === 'DELETE').length, 1);
});

test('native Forget and Lite revision contracts are documented as distinct from hosted arguments', () => {
  const native = tools.find(tool => tool.name === 'graymatter_forget');
  checkSchema(examples.nativeForget, native.inputSchema, 'nativeForget');
  assert.equal(examples.nativeForget.id, undefined);
  const schema = readFileSync(resolve(root, 'openapi/bundles/00-graymatter-core.yaml'), 'utf8');
  const local = schema.split('    LiteMemoryForgetRequest:')[1].split('    LiteDiscoveryFilters:')[0];
  assert.match(local, /required: \[expectedSourceHash, confirmed\]/);
  assert.match(local, /additionalProperties: false/);
  const mcp = JSON.parse(readFileSync(resolve(root, '.mcp.json'), 'utf8'));
  assert.deepEqual(mcp.mcpServers.graymatter.args, ['scripts/gm-mcp-launcher.mjs', '--stdio']);
  assert.equal(existsSync(resolve(root, 'scripts/gm-forget')), false);
});
