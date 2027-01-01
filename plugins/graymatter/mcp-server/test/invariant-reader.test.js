'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { PassThrough } = require('node:stream');
const { createInterface } = require('node:readline');
const { startStdioServer } = require('../index.js');
const { scanInvariantPages, useInvariantPages } = require('../lib/memory-scan.cjs');

const scope = { workspace: 'Widget', sourceChannel: 'team:Case/+ &x' };
const row = (id, extra = {}) => ({
  id, type: 'decision', text: 'Rule: Keep access controls', tags: ['security'],
  sourceChannel: scope.sourceChannel, sourceMessageId: 'turn-' + id,
  principal: { id: 'fixture' }, createdDate: '2026-12-30T00:00:00Z', ...extra,
});
const page = (index, content, nextPage = null) => ({ content, page: index, size: 100, nextPage });
const tick = () => new Promise(resolve => setImmediate(resolve));

function client(t, handler, opts = {}) {
  const input = new PassThrough(), output = new PassThrough(), pending = new Map(), requests = [];
  let id = 0, active = 0, peak = 0;
  const reject = () => assert.fail('Unexpected credential access, schema refresh or login');
  startStdioServer({
    input, output, token: 'fixture', profileMode: 'single', keychainReader: reject,
    loginProvider: reject, schemaRefreshProvider: reject, ...opts,
    fetch: async (url, init) => {
      const u = new URL(url);
      requests.push({ path: u.pathname, params: Object.fromEntries(u.searchParams), init });
      peak = Math.max(++active, peak);
      try {
        await tick();
        const v = await handler(u, init);
        return v instanceof Response ? v : Response.json(v);
      } finally { active--; }
    },
  });
  createInterface({ input: output }).on('line', line => {
    const msg = JSON.parse(line);
    pending.get(msg.id)(msg.result ?? { rpcError: msg.error });
    pending.delete(msg.id);
  });
  t.after(() => { input.end(); output.end(); });
  return {
    requests, peak: () => peak,
    call: (args = {}) => new Promise(resolve => {
      pending.set(++id, resolve);
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call',
        params: { name: 'graymatter_invariant_preflight',
          arguments: { workspaceKey: 'codex:workspace:Widget', sourceChannel: scope.sourceChannel, ...args } }
      }) + '\n');
    }),
  };
}
const content = result => JSON.parse(result.content[0].text);
const status = url => url.pathname === '/v1/memory/status';
const denied = code => Response.json({ message: 'private diagnostic' }, { status: code });

test('API-0 uses one authenticated scoped scan, follows an empty ACL page and preserves attribution', async t => {
  const rule = row('b', { text: 'Rule: Protect ' + 'full text '.repeat(600) + 'encryption', sourceUrl: 'https://example.test/b' });
  const c = client(t, u => status(u) ? { canRead: true } : [
    page(0, [], 1), page(1, [row('a')], 2), page(2, [rule]),
  ][+u.searchParams.get('page')]);
  const value = content(await c.call({ query: 'encryption', limit: 1 }));
  assert.equal(c.peak(), 1);
  assert.equal(c.requests.length, 4);
  for (const [i, r] of c.requests.slice(1).entries()) {
    assert.equal(r.path, '/v1/MemoryEntry/invariants');
    assert.equal(r.init.method, 'GET');
    assert.equal(r.init.headers.authorization, 'Bearer fixture');
    assert.equal(r.init.headers.accept, 'application/json');
    assert.equal(r.init.redirect, 'error');
    assert.deepEqual(r.params, { ...scope, page: String(i), size: '100' });
  }
  assert.deepEqual(value.entries, [{ ...rule, preflightScore: 141 }]);
  assert.equal(value.coverage.complete, true);
  assert.equal(value.coverage.reader, 'invariants');
  assert.equal(value.coverage.pages, 3);
  assert.equal(value.matchingInvariants, 2);
  assert.equal(value.omittedInvariants, 1);
  assert.equal(value.readyToProceed, false);
});

test('scope, channel case and private transports partition simultaneous work, query and limit do not', async t => {
  const handle = u => status(u) ? { ready: true } : page(0, [
    row('a', { sourceChannel: u.searchParams.get('sourceChannel'), text: 'Rule: Clock' }),
    row('b', { sourceChannel: u.searchParams.get('sourceChannel'), text: 'Rule: Engine' }),
  ]);
  const a = client(t, handle);
  const b = client(t, handle, { token: 'other-credential' });
  const values = (await Promise.all([
    a.call({ query: 'clock', limit: 1 }), a.call({ sourceChannel: scope.sourceChannel.toLowerCase() }),
    a.call({ workspaceKey: 'Different' }), a.call({ query: 'engine' }), b.call(),
  ])).map(content);
  assert.equal(a.requests.length, 6);
  assert.equal(b.requests.length, 2);
  assert.equal(values[0].entries[0].id, 'a');
  assert.equal(values[3].entries[0].id, 'b');
  assert.equal(values[0].omittedInvariants, 1);
  assert.equal(values[3].readyToProceed, true);
  assert.equal(values[1].entries[0].sourceChannel, scope.sourceChannel.toLowerCase());
  assert.equal(values[2].workspace, 'Different');
  await a.call();
  assert.equal(a.requests.length, 8);
});

test('an explicit continuation can skip pages, only null or absent nextPage ends a scan', async () => {
  const pages = [];
  const r = await scanInvariantPages(async path => {
    const n = +new URL(path, 'https://fixture.invalid').searchParams.get('page');
    pages.push(n);
    return n === 0 ? page(0, [], 7) : { content: [row('a')], size: 100, page: 7 };
  }, scope);
  assert.deepEqual(pages, [0, 7]);
  assert.equal(r.coverage.complete, true);
  assert.equal(r.entries.length, 1);
});

test('bad envelopes, duplicate IDs, size drift and non-advancing continuations cannot look complete', async () => {
  for (const bad of [null, [], {}, { ...page(1, []), size: 50 }, page(2, []),
    ...[0, 1, '2', false, -1, 1.1, 1e20].map(n => page(1, [], n)),
    page(1, [row('a')]), page(1, [row('z'), row('z')]), page(1, [null]), page(1, [row('')]),
    page(1, [row('b', { type: 'context' })]), page(1, [row('b', { text: null })]),
    page(1, [row('b', { sourceChannel: scope.sourceChannel.toLowerCase() })]),
    page(1, [row('b', { tags: [' security, STATUS:archived '] })]),
    page(1, Array.from({ length: 101 }, (_, i) => row('overflow-' + i))),
  ]) {
    let count = 0;
    const result = await scanInvariantPages(async () => ++count === 1 ? page(0, [row('a')], 1) : bad, scope);
    assert.equal(count, 2);
    assert.equal(result.coverage.complete, false);
    assert.equal(result.coverage.failure.phase, 'page_response');
    assert.equal(result.coverage.failure.page, 1);
    assert.deepEqual(result.entries, []);
  }
});

test('denial after a successful page discards prior records, with no alternate request', async t => {
  for (const code of [401, 403]) {
    const c = client(t, u => status(u) ? { ready: true } : u.searchParams.get('page') === '0'
      ? page(0, [row('sensitive-prefix')], 1) : denied(code));
    const result = await c.call();
    assert.equal(result._meta.openai.debug.status, code);
    assert.equal(result.structuredContent.ok, false);
    assert.doesNotMatch(JSON.stringify(result), /sensitive-prefix|private diagnostic/);
    assert.equal(c.requests.length, 3);
  }
});

test('a missing endpoint or failed page never triggers schema refresh or a paid legacy scan', async t => {
  for (const code of [404, 405, 429, 503]) {
    let refreshes = 0;
    const c = client(t, u => status(u) ? { ready: true } : denied(code),
      { schemaRefreshProvider: () => { refreshes++; return true; } });
    const result = content(await c.call());
    assert.equal(result.readyToProceed, false);
    assert.equal(result.coverage.complete, false);
    assert.equal(result.coverage.failure.status, code);
    assert.equal(result.matchingInvariants, null);
    assert.equal(refreshes, 0);
    assert.deepEqual(c.requests.map(r => r.path), ['/v1/memory/status', '/v1/MemoryEntry/invariants']);
    assert.doesNotMatch(JSON.stringify(result), /private diagnostic/);
  }
});

test('status and user scope checks precede all metered reads', async t => {
  for (const response of [{ canRead: false }, { ready: false }, denied(503), null, {}]) {
    const c = client(t, () => response);
    const result = content(await c.call());
    assert.equal(result.readyToProceed, false);
    assert.equal(result.coverage.complete, false);
    assert.equal(c.requests.length, 1);
  }
  const c = client(t, () => assert.fail('unexpected request'));
  for (const args of [{ ownerId: 'other' }, { workspaceKey: 'invalid:' }]) {
    const result = await c.call(args);
    assert.ok(result.isError || result.structuredContent?.ok === false || result.rpcError?.code < 0);
  }
  assert.equal(c.requests.length, 0);
});

test('page and time budgets are visible and stop before the next charge', async () => {
  for (const budget of [{ maxPages: 1 }, { maxMs: 1 }]) {
    const result = await scanInvariantPages(async () => {
      if (budget.maxMs) await new Promise(resolve => setTimeout(resolve, 10));
      return page(0, [], 1);
    }, { ...scope, ...budget });
    assert.equal(result.coverage.complete, false);
    assert.equal(result.coverage.reason, budget.maxMs ? 'time_budget' : 'page_budget');
    assert.equal(result.coverage.requestedPages, 1);
  }
});

test('host selection is fixed before reading, with existing Lite and blend behavior', () => {
  const remote = { apiBase: 'https://older.invalid/v1' };
  assert.equal(useInvariantPages(remote, 'auto'), false);
  assert.equal(useInvariantPages(remote, 'scoped'), true);
  assert.equal(useInvariantPages({ apiBase: 'https://api-0.valkyrlabs.com/v1' }, 'legacy'), false);
  assert.equal(useInvariantPages({ ...remote, lightPassword: 'local' }, 'scoped'), false);
  assert.equal(useInvariantPages({ ...remote, profileMode: 'blend' }, 'scoped'), false);
  assert.throws(() => useInvariantPages(remote, 'typo'));
});
