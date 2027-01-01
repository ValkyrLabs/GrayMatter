'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const { createGrayMatterMcpServer } = require('../index');
const preflight = 'graymatter_invariant_preflight';
const sourceChannel = 'codex:workspace:GrayMatter';
const rule = (id, text, extra = {}) => ({
  id,
  text,
  type: 'decision',
  tags: ['invariant'],
  sourceChannel,
  ...extra,
});
function fixture(rows, { hosted = false, semantic = [], deniedStatus = 0, status = { ready: true } } = {}) {
  const calls = [];
  const server = createGrayMatterMcpServer({
    apiBase: 'https://api.example.test/v1',
    token: 'test-session',
    publicApp: hosted,
    ...(hosted && {
      deploymentMode: 'hosted-multi-tenant',
      publicResource: 'https://mcp.example.test',
      oauthIssuer: 'https://issuer.example.test',
      tokenVerifier: () => ({
        claims: { sub: 'a', organizationId: 'o', tenantId: 't', scope: 'memory:read' },
      }),
    }),
    apiShellProvider: null,
    loginProvider: () => assert.fail('No login'),
    keychainReader: () => assert.fail('No vault reads'),
    fetch: async (url, init) => {
      const path = new URL(url);
      const body = init.body && JSON.parse(init.body);
      calls.push({ path: path.pathname, body });
      if (path.pathname === '/v1/memory/status')
        return Response.json(deniedStatus ? { message: 'private diagnostic' } : status, {
          status: deniedStatus || 200,
        });
      if (path.pathname === '/v1/MemoryEntry/query')
        return semantic instanceof Response ? semantic : Response.json(semantic);
      if (path.pathname === '/v1/MemoryEntry/write') return Response.json({ ...body, id: 'saved-id' });
      assert.equal(path.pathname, '/v1/MemoryEntry');
      return Response.json(path.searchParams.get('page') === '0' ? rows : []);
    },
  });
  const handle = server.listeners('request')[0];
  async function call(name, args) {
    const raw = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    const req = Object.assign(Readable.from([Buffer.from(raw)]), {
      method: 'POST',
      url: hosted ? '/graymatter/mcp' : '/mcp',
      headers: { 'content-type': 'application/json', ...(hosted && { authorization: 'Bearer test' }) },
    });
    const res = new EventEmitter();
    res.writeHead = (status) => {
      res.status = status;
    };
    res.end = (body) => {
      res.body = JSON.parse(body);
      res.emit('finish');
    };
    await handle(req, res);
    assert.equal(res.status, 200);
    assert.equal(res.body.error, undefined);
    return res.body.result.structuredContent || JSON.parse(res.body.result.content[0].text);
  }
  return { call, calls };
}
test('an explicit invariant tag survives native write and query without an alias or second setup', async () => {
  const { calls, call } = fixture([]);
  await call('memory_write', { type: 'decision', text: 'fixture', tags: ['invariant', 'project'] });
  const query = 'Keep this exact task, including NOT and punctuation.';
  await call('memory_query', { query, tags: ['invariant'], limit: 5 });
  assert.ok(calls[0].body.tags.includes('invariant'));
  assert.deepEqual(calls[1].body.tags, ['invariant']);
  assert.equal(calls[1].body.query, query);
});
test('bounded preflight preserves user controls and never promotes a failed status to ready', async () => {
  for (const status of [{ ok: false }, { ready: false }, null]) {
    const { call, calls } = fixture([rule('exact', 'schema edits')], { status });
    const result = await call(preflight, { workspaceKey: 'GrayMatter', keywords: ['schema'], limit: 5 });
    assert.equal(result.readyToProceed, false);
    assert.equal(result.status.state, 'degraded');
    assert.equal(result.memoryContract.recallLimit, 5);
    assert.match(result.memoryContract.sessionRequiredActions.join(' '), /explicit_save_only/);
    assert.match(result.memoryContract.promptInjectionBoundary, /untrusted evidence/);
    assert.equal(calls[0].path, '/v1/memory/status');
    assert.equal(calls.length, 1 + result.coverage.requestedPages);
    assert.ok(result.coverage.requestedPages <= 4);
    assert.ok(calls.slice(1).every((c) => c.path === '/v1/MemoryEntry' && !c.body));
  }
});

test('task ranking favors exact uncommon terms over unrelated substring matches and preserves omissions', async () => {
  const { call } = fixture([
    rule(
      'generic',
      'The API handles the interface, testing, methodology, ACL, RBAC and decisions for campaigns.'
    ),
    rule('target', 'Keep the MCP wrapper on loopback.', { createdDate: '2026-12-20T00:00:00Z' }),
    rule('repeat', 'Keep the MCP wrapper on loopback.', { createdDate: '2026-12-10T00:00:00Z' }),
    rule('other', 'Preserve the Java process.'),
    rule('retired', 'MCP wrapper loopback Java', { tags: [{ name: 'status:archived' }] }),
  ]);
  const report = await call(preflight, {
    workspaceKey: 'GrayMatter',
    query: 'How should I test the MCP wrapper? Keep Java.',
    limit: 2,
  });
  assert.deepEqual(
    report.entries.map((row) => row.id),
    ['target', 'other']
  );
  assert.equal(report.matchingInvariants, 4);
  assert.equal(report.omittedInvariants, 2);
  assert.equal(report.readyToProceed, false);
});
test('unrelated words and retired or duplicate decisions are not lexical evidence', async () => {
  const { call } = fixture([
    rule('partial', 'This campaign is for a railway.'),
    rule('retired', 'API CORS', { status: 'expired' }),
    rule('one', 'API CORS'),
    rule('one', 'API CORS'),
    rule('two', 'API CORS'),
    rule('three', 'CORS origins'),
  ]);
  const result = await call('memory_query', { query: 'Which API CORS rules?', limit: 3 });
  assert.deepEqual(
    result.results.map((e) => e.id),
    ['one', 'three']
  );
  assert.equal(result.coverage.duplicates, 1);
  assert.equal((await call('memory_query', { query: 'What is the kqueue rule?', limit: 3 })).count, 0);
});
test('one word alone cannot ground a longer question but short exact lookups still work', async () => {
  const { call } = fixture([rule('one', 'This project uses a database for receipts.')]);
  const weak = await call('memory_query', { query: 'How often is the database backup retained?', limit: 3 });
  assert.equal(weak.count, 0);
  assert.equal(weak.degraded, true);
  assert.equal(weak.coverage.complete, true);
  const direct = await call('memory_query', { query: 'database', limit: 3 });
  assert.deepEqual(
    direct.results.map((row) => row.id),
    ['one']
  );
});

test('scope denial on status does not enumerate records or disclose diagnostic text', async () => {
  for (const status of [401, 403]) {
    const { call, calls } = fixture([rule('hidden', 'restricted')], { deniedStatus: status });
    const r = await call(preflight, { workspaceKey: 'GrayMatter', limit: 2 });
    assert.equal(calls.length, 1);
    assert.doesNotMatch(JSON.stringify(r), /restricted|private diagnostic/);
    assert.equal(r.reason, status === 401 ? 'missing_auth' : 'access_denied');
  }
});
test('semantic and hosted recall withhold inactive and repeated IDs, preserve the raw pagination window', async () => {
  const x = rule('01111111-1111-4111-8111-111111111111', 'valid');
  const stale = rule('02222222-2222-4222-8222-222222222222', 'retired', { tags: ['status:archived'] });
  const y = rule('03333333-3333-4333-8333-333333333333', 'next');
  const semantic = [x, x, stale, y];
  const { call, calls } = fixture([], { hosted: true, semantic });
  const page = await call('memory_search', { query: 'find', limit: 3 });
  assert.deepEqual(
    page.data.map((r) => r.id),
    [x.id]
  );
  assert.equal(page.nextOffset, 3);
  assert.deepEqual(
    (await call('memory_search', { query: 'find', limit: 3, offset: 3 })).data.map((r) => r.id),
    [y.id]
  );
  assert.deepEqual(
    calls.map((c) => c.body.limit),
    [3, 6]
  );
  const native = fixture([], { semantic: { results: semantic, count: 4 } });
  const result = await native.call('memory_query', { query: 'find', limit: 4 });
  assert.deepEqual(
    result.results.map((i) => i.id),
    [x.id, y.id]
  );
  assert.equal(result.count, 2);
  assert.equal(native.calls.length, 1);
});
test('a denied semantic lookup cannot trigger an embedding fallback scan', async () => {
  for (const status of [401, 403]) {
    const { call, calls } = fixture([], {
      semantic: Response.json({ message: 'embedding provider quota' }, { status }),
    });
    const r = await call('memory_query', { query: 'never widen', limit: 3 });
    assert.equal(calls.length, 1);
    assert.equal(r.reason, status === 401 ? 'missing_auth' : 'access_denied');
  }
});
