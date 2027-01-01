'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');
const { existsSync } = require('node:fs');
const { createGrayMatterMcpServer, publicTools } = require('../index');
const apiContent = require('../lib/api-content.cjs');
const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)); });
const close = server => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); };
const identity = { sub: 'ordinary-fixture-user', organizationId: 'fixture-org', tenantId: 'fixture-tenant' };
const jwt = marker => 'eyJhbGciOiJub25lIn0.' + Buffer.from(JSON.stringify({ ...identity, marker })).toString('base64url') + '.fixture';
const spec = { openapi: '3.0.1', paths: {
  '/Workflow': { get: {}, post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Workflow' } } } } } },
  '/Workflow/{id}': { get: {}, patch: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Workflow' } } } } }, put: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Workflow' } } } } } },
  '/content/custom': { get: {} }, '/denied': { get: {} }, '/redirect': { get: {} }, '/large': { get: {} },
  '/workflow/run': { post: { requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/Workflow' } } } } } }
}, components: { schemas: { Workflow: { type: 'object', 'x-thorapi-table-name': 'workflow' } } } };

async function fixture(t, { refresh = false, changedIdentity = false, changedBase = false, hostedPreview = true } = {}) {
  const events = []; let record; let logins = 0;
  const token = jwt(refresh ? 'expired' : 'current'); const renewed = changedIdentity
    ? 'eyJhbGciOiJub25lIn0.' + Buffer.from(JSON.stringify({ ...identity, sub: 'different-user' })).toString('base64url') + '.fixture' : jwt('renewed');
  const api = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined;
    events.push({ method: req.method, path: req.url, auth: req.headers.authorization, body });
    res.setHeader('content-type', 'application/json');
    if (!req.headers.authorization || refresh && req.headers.authorization === 'Bearer ' + token) { res.writeHead(401); return res.end(JSON.stringify({ code: 'SESSION_EXPIRED' })); }
    if (req.headers.authorization !== 'Bearer ' + token && req.headers.authorization !== 'Bearer ' + renewed) { res.writeHead(403); return res.end('{}'); }
    if (req.url === '/v1/api-docs') return res.end(JSON.stringify(spec));
    if (req.url === '/v1/denied') { res.writeHead(403); return res.end(JSON.stringify({ message: 'denied fixture details' })); }
    if (req.url === '/v1/redirect') { res.writeHead(302, { location: 'https://foreign.invalid/private' }); return res.end(); }
    if (req.url === '/v1/large') { res.writeHead(200, { 'content-length': 1048577 }); return res.end('too large'); }
    if (req.url === '/v1/content/custom') return res.end(JSON.stringify({ title: 'Authorized synthetic content', note: '🙂'.repeat(1600), access_token: token, body: 'echo ' + token }));
    if (req.url === '/v1/Workflow/forbidden' || body?.name === 'Forbidden') { res.writeHead(403); return res.end('{}'); }
    if (body?.name === 'Lost response') return res.destroy();
    if (req.url === '/v1/Workflow' && req.method === 'POST') { record = { ...body, id: 'fixture-draft-1' }; res.writeHead(201); return res.end(JSON.stringify(record)); }
    if (req.url === '/v1/Workflow/fixture-draft-1' && ['PATCH', 'PUT'].includes(req.method)) { record = { ...record, ...body }; return res.end(JSON.stringify(record)); }
    if (req.url === '/v1/Workflow/fixture-draft-1' && req.method === 'GET' && record) return res.end(JSON.stringify(record));
    res.writeHead(404); res.end('{}');
  });
  const apiBase = await listen(api) + '/v1'; t.after(() => close(api));
  const options = { apiBase, token, keychainReader: () => { throw new Error('No vault reads in isolated fixture'); },
    schemaRefreshProvider: () => { throw new Error('No discovery fallback'); }, apiShellProvider: () => { throw new Error('No shell fallback'); },
    loginProvider: context => { logins++; if (changedBase) context.apiBase = 'https://foreign.invalid/v1'; return renewed; } };
  const server = createGrayMatterMcpServer({ ...options, publicApp: true, deploymentMode: 'hosted-multi-tenant',
    enableHostedApiContent: hostedPreview,
    publicResource: 'https://connected.example.test', oauthIssuer: 'https://identity.example.test',
    tokenVerifier: () => ({ claims: { ...identity, scope: '' } }) });
  const hosted = await listen(server); t.after(() => close(server));
  const publicCall = async (name, args, credential = token) => {
    const response = await fetch(hosted + '/graymatter/mcp', { method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: 'Bearer ' + credential } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    return { status: response.status, body: await response.json() };
  };
  return { events, apiBase, token, options, publicCall, hosted, logins: () => logins, record: () => record };
}

async function native(t, apiBase, token, root = path.resolve(__dirname, '../..')) {
  const child = spawn(process.execPath, [path.join(root, 'scripts/gm-mcp-launcher.mjs'), '--stdio'], {
    cwd: root, env: { ...process.env, VALKYR_API_BASE: apiBase, VALKYR_AUTH_TOKEN: token,
      VALKYR_JWT_SESSION: '', GRAYMATTER_PROFILE: '', GRAYMATTER_ACTIVE_PROFILE: '', GRAYMATTER_PROFILES_FILE: path.join(root, 'not-an-existing-api-test-profile.json'),
      GRAYMATTER_PROFILE_MODE: 'legacy', GRAYMATTER_LIGHT_MODE: '', GRAYMATTER_LIGHT_PASSWORD: '', GRAYMATTER_LOCAL_ONLY: '', GRAYMATTER_TENANT_ID: '', VALKYR_TENANT_ID: '' }, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map(); let next = 0; let stderr = '';
  child.stderr.on('data', b => { stderr += b; });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => { let m; try { m = JSON.parse(line); } catch { return; } const p = pending.get(m.id); if (p) { pending.delete(m.id); clearTimeout(p.timeout); p.resolve(m); } });
  t.after(async () => { lines.close(); child.stdin.end(); if (child.exitCode === null) child.kill(); });
  return (method, params) => new Promise((resolve, reject) => { const id = ++next; const timeout = setTimeout(() => reject(new Error('Native fixture timed out: ' + stderr)), 5000);
    pending.set(id, { resolve, timeout }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
}

test('the explicit hosted preview and both native launchers discover the same versioned record tools', async t => {
  const f = await fixture(t);
  const listed = await fetch(f.hosted + '/graymatter/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }).then(r => r.json());
  for (const root of [path.resolve(__dirname, '../..'), path.resolve(__dirname, '../../plugins/graymatter')].filter(root => existsSync(path.join(root, 'scripts/gm-mcp-launcher.mjs')))) {
    const rpc = await native(t, f.apiBase, f.token, root);
    const tools = (await rpc('tools/list', {})).result.tools;
    for (const d of apiContent.descriptors) { assert.deepEqual(tools.find(x => x.name === d.name).inputSchema, d.inputSchema); assert.deepEqual(listed.result.tools.find(x => x.name === d.name).inputSchema, d.inputSchema); }
  }
  assert.equal(f.events.length, 0, 'Discovery must not consult customer APIs or credentials');
});

test('the default public package neither advertises nor executes the staging record tools', async t => {
  const f = await fixture(t, { hostedPreview: false });
  assert.ok(publicTools.every(tool => !apiContent.names.has(tool.name)));
  const listed = await fetch(f.hosted + '/graymatter/mcp', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) }).then(res => res.json());
  assert.deepEqual(listed.result.tools.map(tool => tool.name), publicTools.map(tool => tool.name));
  for (const [name, args] of [
    ['api_content_read', { path: 'content/custom' }],
    ['api_record_create', { entityType: 'Workflow', body: { name: 'Not a public tool' } }],
    ['api_record_update', { entityType: 'Workflow', id: 'fixture-draft-1', method: 'PATCH', body: { name: 'Draft' } }]
  ]) {
    const result = await f.publicCall(name, args);
    assert.equal(result.body.result.structuredContent.error.code, 'TOOL_NOT_FOUND');
  }
  assert.equal(f.events.length, 0);
});

test('a string flag never enables the hosted record preview', async t => {
  const f = await fixture(t, { hostedPreview: 'true' });
  const result = await f.publicCall('api_content_read', { path: 'content/custom' });
  assert.equal(result.body.result.structuredContent.error.code, 'TOOL_NOT_FOUND');
  assert.equal(f.events.length, 0);
});

test('an ordinary account in the hosted preview creates, inspects, explicitly updates and reads back a draft fixture', async t => {
  const f = await fixture(t);
  const call = async (name, args) => { const r = await f.publicCall(name, args); assert.equal(r.status, 200); assert.equal(r.body.result.structuredContent.ok, true, JSON.stringify(r.body)); return r.body.result.structuredContent.data; };
  const created = await call('api_record_create', { entityType: 'Workflow', body: { name: 'Synthetic draft', status: 'DRAFT' } });
  assert.equal(created.recordId, 'fixture-draft-1'); assert.equal(created.outcome, 'response_received_readback_required');
  const read = await call('api_content_read', { path: 'Workflow/fixture-draft-1' }); assert.equal(JSON.parse(read.content).status, 'DRAFT');
  await call('api_record_update', { entityType: 'Workflow', id: created.recordId, method: 'PATCH', body: { name: 'Explicit fixture correction' } });
  const updated = await call('api_content_read', { path: 'Workflow/fixture-draft-1' }); assert.equal(JSON.parse(updated.content).name, 'Explicit fixture correction');
  assert.ok(f.events.every(e => e.auth === 'Bearer ' + f.token));
  assert.equal(f.logins(), 0); assert.ok(f.events.every(e => !/run|activate|publish/.test(e.path)));
});

test('native user entry point reads and corrects the same isolated fixture under the connected identity', async t => {
  const f = await fixture(t); const rpc = await native(t, f.apiBase, f.token);
  const call = async (name, args) => { const r = await rpc('tools/call', { name, arguments: args }); assert.equal(r.result.structuredContent.ok, true, JSON.stringify(r)); return r.result.structuredContent.data; };
  const saved = await call('api_record_create', { entityType: 'Workflow', body: { name: 'Native synthetic draft', status: 'DRAFT' } });
  await call('api_record_update', { entityType: 'Workflow', id: saved.recordId, method: 'PUT', body: { name: 'Native explicit update', status: 'DRAFT' } });
  const read = await call('api_content_read', { path: 'Workflow/' + saved.recordId }); assert.equal(JSON.parse(read.content).name, 'Native explicit update');
  const denied = await rpc('tools/call', { name: 'api_content_read', arguments: { path: 'denied' } });
  assert.equal(denied.result.structuredContent.error.code, 'FORBIDDEN'); assert.equal(f.logins(), 0);
});

test('API denies remain denied and anonymous invocation never reaches the API', async t => {
  const f = await fixture(t); const denied = await f.publicCall('api_content_read', { path: 'denied' });
  assert.equal(denied.body.result.structuredContent.error.code, 'FORBIDDEN'); assert.equal(f.logins(), 0);
  const count = f.events.length; assert.equal((await f.publicCall('api_content_read', { path: 'content/custom' }, '')).status, 401); assert.equal(f.events.length, count);
});

test('content is byte-bounded, Unicode-safe, credential-redacted and explicitly continued', async t => {
  const f = await fixture(t); const first = (await f.publicCall('api_content_read', { path: 'content/custom', maxBytes: 256 })).body.result;
  const data = first.structuredContent.data; assert.equal(Buffer.byteLength(data.content), data.returnedBytes); assert.ok(data.returnedBytes <= 256); assert.ok(data.nextOffset > 0);
  const second = (await f.publicCall('api_content_read', { path: 'content/custom', maxBytes: 256, offset: data.nextOffset })).body.result.structuredContent.data;
  assert.equal(second.offset, data.nextOffset); assert.doesNotMatch(first.content[0].text, /\ufffd/); assert.ok(Buffer.byteLength(JSON.stringify(first)) < 32768);
  const all = (await f.publicCall('api_content_read', { path: 'content/custom', maxBytes: 8192 })).body.result;
  assert.doesNotMatch(JSON.stringify(all), new RegExp(f.token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('transport and operation limits fail before any unadvertised action or foreign request', async t => {
  const f = await fixture(t);
  for (const path of ['https://foreign.invalid/data', '//foreign.invalid/data', '../outside', '%2e%2e/outside', 'content/custom#fragment']) {
    const before = f.events.length; const r = await f.publicCall('api_content_read', { path }); assert.equal(r.body.result.structuredContent.error.code, 'INVALID_ARGUMENT'); assert.equal(f.events.length, before);
  }
  for (const args of [{ entityType: 'workflow/run', body: {} }, { entityType: 'Workflow', body: {}, method: 'DELETE' }, { entityType: 'Workflow', body: { ownerId: 'other' } }, { entityType: 'Workflow', body: { securityCreatedById: 'other' } }, { entityType: 'Workflow', body: { enabled: true } }, { entityType: 'Workflow', body: { status: 'APPROVED' } }]) {
    const r = await f.publicCall('api_record_create', args); assert.equal(r.body.result.structuredContent.error.code, 'INVALID_ARGUMENT');
  }
  const missing = await f.publicCall('api_content_read', { path: 'not-advertised' }); assert.equal(missing.body.result.structuredContent.error.code, 'INVALID_ARGUMENT');
  for (const path of ['redirect', 'large']) { const r = await f.publicCall('api_content_read', { path }); assert.equal(r.body.result.isError, true); }
  assert.ok(f.events.every(e => e.method !== 'DELETE'));
});

test('denied record writes are not refreshed or retried; lost write responses require readback', async t => {
  const f = await fixture(t);
  for (const [name, args] of [
    ['api_record_create', { entityType: 'Workflow', body: { name: 'Forbidden' } }],
    ['api_record_update', { entityType: 'Workflow', id: 'forbidden', body: { name: 'Explicit denied update' } }]
  ]) {
    const before = f.events.length;
    const result = (await f.publicCall(name, args)).body.result;
    assert.equal(result.structuredContent.error.code, 'FORBIDDEN');
    assert.equal(f.events.length - before, 2, 'Exactly one docs read and one denied write');
    assert.equal(f.logins(), 0);
  }
  const before = f.events.length;
  const lost = (await f.publicCall('api_record_create', { entityType: 'Workflow', body: { name: 'Lost response' } })).body.result;
  assert.equal(lost.structuredContent.error.retryable, false);
  assert.match(lost.structuredContent.error.message, /Read back the exact authorized record/);
  assert.equal(f.events.length - before, 2, 'Never replay a possibly committed write');
  const large = (await f.publicCall('api_record_create', { entityType: 'Workflow', body: { name: 'Synthetic large draft', description: 'x'.repeat(2000) }, maxBytes: 256 })).body.result.structuredContent;
  assert.equal(large.data.truncated, true);
  assert.equal(large.data.nextOffset, undefined);
  assert.equal(large.nextOffset, undefined);
});

test('native API capability never defaults to an admin account or fans out blended profiles', async t => {
  for (const options of [{ lightPassword: 'synthetic-not-a-connected-account' }, { profileMode: 'blend', token: jwt('current') }]) {
    const f = await fixture(t);
    const server = createGrayMatterMcpServer({ ...f.options, token: '', lightUsername: '', ...options });
    const base = await listen(server); t.after(() => close(server));
    const response = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'api_content_read', arguments: { path: 'content/custom' } } }) }).then(r => r.json());
    assert.equal(response.result.structuredContent.ok, false);
    assert.equal(f.events.length, 0);
    assert.equal(response.result._meta, undefined);
  }
});

test('same-account native token refresh is bounded and cannot substitute another identity', async t => {
  for (const [changedIdentity, changedBase] of [[false, false], [true, false], [false, true]]) {
    const f = await fixture(t, { refresh: true, changedIdentity, changedBase });
    const server = createGrayMatterMcpServer(f.options); const base = await listen(server); t.after(() => close(server));
    const response = await fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'api_content_read', arguments: { path: 'content/custom' } } }) }).then(r => r.json());
    assert.equal(response.result.structuredContent.ok, !changedIdentity && !changedBase, JSON.stringify(response)); assert.equal(f.logins(), 1);
    if (changedIdentity || changedBase) assert.equal(f.events.length, 1, 'Changed account or host must never receive the retried request');
  }
});

test('hosted expired authentication requests reconnect, never a local identity or scope substitute', async t => {
  const f = await fixture(t, { refresh: true });
  const result = (await f.publicCall('api_content_read', { path: 'content/custom' })).body.result;
  assert.equal(result.structuredContent.error.code, 'AUTH_REQUIRED');
  assert.ok(result._meta['mcp/www_authenticate']);
  assert.equal(f.logins(), 0);
  assert.equal(f.events.length, 1);
});
