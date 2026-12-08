'use strict';
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const { createGrayMatterMcpServer, startStdioServer } = require('../index.js');

const fullText = `Rule: Preserve complete invariant text. ${'完整 invariant '.repeat(500)}`;

// Advance the logical clock between scan windows; no live API, credentials,
// sleeps, or 30-second test waits are needed to exercise the real MCP budget.
async function preflightFixture(t, { env = {}, limit = 1000, advanceMs = 30001,
  statusFails = false, failure, transport = 'stdio' } = {}) {
  const variables = {
    GRAYMATTER_MCP_EXECUTION_TIMEOUT_MS: undefined,
    GRAYMATTER_MCP_REQUEST_TIMEOUT_MS: '30000',
    GRAYMATTER_CONTEXT_COMPILE_TIMEOUT_MS: undefined,
    GRAYMATTER_INVARIANT_PREFLIGHT_TIMEOUT_MS: undefined,
    GRAYMATTER_TENANT_ID: undefined,
    VALKYR_TENANT_ID: undefined,
    GRAYMATTER_SCHEMA_REVISION: undefined,
    ...env
  };
  const previous = Object.fromEntries(Object.keys(variables).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(variables)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  let clock = 1000000;
  const mockedClock = t.mock.method(Date, 'now', () => clock);
  const input = new PassThrough();
  const output = new PassThrough();
  const requests = [];
  let timeout;
  let server;
  try {
    const options = {
      input, output, apiBase: 'https://preflight-fixture.invalid/v1',
      profileMode: 'single', token: 'synthetic-fixture-token',
      keychainReader: () => assert.fail('No credential reads'),
      loginProvider: () => assert.fail('No credential refresh'),
      schemaRefreshProvider: () => assert.fail('No schema refresh'),
      apiShellProvider: null,
      fetch: async url => {
        const parsed = new URL(url);
        requests.push(parsed.pathname + parsed.search);
        if (parsed.pathname === '/v1/memory/status') {
          return new Response(JSON.stringify(statusFails ? { error: 'offline' } : { ready: true }),
            { status: statusFails ? 503 : 200 });
        }
        assert.equal(parsed.pathname, '/v1/MemoryEntry');
        assert.equal(parsed.searchParams.get('sort'), 'id,asc');
        assert.deepEqual(JSON.parse(parsed.searchParams.get('example')), { type: 'decision' });
        const page = Number(parsed.searchParams.get('page'));
        if (page >= 4 && failure) throw failure();
        const rows = Array.from({ length: page < 6 ? 100 : 0 }, (_, offset) => {
          const index = page * 100 + offset;
          return { id: `entry-${String(index).padStart(4, '0')}`, type: 'decision',
            sourceChannel: 'codex:workspace:GrayMatter',
            tags: index < 112 ? ['invariant'] : ['note'],
            text: index === 0 ? fullText : `Note ${index}` };
        });
        const response = new Response(JSON.stringify(rows));
        const readText = response.text.bind(response);
        response.text = async () => {
          const text = await readText();
          if (page === 3) clock += advanceMs;
          return text;
        };
        return response;
      }
    };
    const message = { jsonrpc: '2.0', id: 'preflight-fixture', method: 'tools/call',
      params: { name: 'graymatter_invariant_preflight', arguments: {
        workspaceKey: 'GrayMatter', query: 'production health authenticated retrieval Cypress signup login', limit
      } } };
    let rpc;
    if (transport === 'http') {
      server = createGrayMatterMcpServer(options);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(message)
      });
      rpc = await response.json();
    } else {
      startStdioServer(options);
      const reply = new Promise((resolve, reject) => {
        let text = '';
        output.on('data', chunk => {
          text += chunk.toString();
          if (text.includes('\n')) {
            try { resolve(JSON.parse(text.trim())); } catch (error) { reject(error); }
          }
        });
        timeout = setTimeout(() => reject(new Error('Fixture did not finish')), 2000);
      });
      input.write(JSON.stringify(message) + '\n');
      rpc = await reply;
    }
    assert.equal(rpc.error, undefined);
    const payload = JSON.parse(rpc.result.content[0].text);
    t.diagnostic(JSON.stringify({ controlledPreflight: {
      coverage: payload.coverage, matchingInvariants: payload.matchingInvariants,
      omittedInvariants: payload.omittedInvariants, readyToProceed: payload.readyToProceed
    } }));
    return { payload, requests };
  } finally {
    clearTimeout(timeout);
    input.end();
    output.destroy();
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    mockedClock.mock.restore();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('preflight completes a scan beyond the ordinary execution budget without clipping invariant text', async t => {
  const { payload, requests } = await preflightFixture(t);
  assert.equal(payload.coverage.complete, true);
  assert.equal(payload.coverage.scanned, 600);
  assert.equal(payload.matchingInvariants, 112);
  assert.equal(payload.readyToProceed, true);
  assert.equal(payload.failClosed, true);
  assert.equal(payload.entries.find(entry => entry.id === 'entry-0000').text, fullText);
  assert.ok(requests.some(route => route.includes('page=4')));
  assert.equal(new Set(payload.entries.map(entry => entry.id)).size, 112);
});

for (const env of [
  { GRAYMATTER_MCP_EXECUTION_TIMEOUT_MS: '30000' },
  { GRAYMATTER_INVARIANT_PREFLIGHT_TIMEOUT_MS: '30000' },
  { GRAYMATTER_MCP_EXECUTION_TIMEOUT_MS: '90000', GRAYMATTER_INVARIANT_PREFLIGHT_TIMEOUT_MS: '30000' },
  { GRAYMATTER_MCP_EXECUTION_TIMEOUT_MS: '30000', GRAYMATTER_INVARIANT_PREFLIGHT_TIMEOUT_MS: '120000' }
]) {
  test(`preflight honors explicit resource ceilings ${JSON.stringify(env)}`, async t => {
    const { payload, requests } = await preflightFixture(t, { env });
    assert.equal(payload.coverage.complete, false);
    assert.equal(payload.coverage.pages, 4);
    assert.equal(payload.coverage.scanned, 400);
    assert.equal(payload.coverage.reason, 'page_failed');
    assert.equal(payload.coverage.failure.page, 4);
    assert.equal(payload.coverage.failure.category, 'execution_deadline');
    assert.equal(payload.coverage.failure.executionLimits.configuredTimeoutMs, 30000);
    assert.equal(payload.readyToProceed, false);
    assert.equal(payload.failClosed, true);
    assert.equal(requests.some(route => route.includes('page=4')), false);
  });
}

test('complete scan remains closed when the output limit omits binding invariants', async t => {
  const { payload } = await preflightFixture(t, { limit: 10 });
  assert.equal(payload.coverage.complete, true);
  assert.equal(payload.matchingInvariants, 112);
  assert.equal(payload.omittedInvariants, 102);
  assert.equal(payload.readyToProceed, false);
});

test('preflight preserves scan time budgets and failed status checks', async t => {
  const timed = await preflightFixture(t, { advanceMs: 60001 });
  assert.equal(timed.payload.coverage.complete, false);
  assert.equal(timed.payload.coverage.reason, 'time_budget');
  assert.equal(timed.payload.readyToProceed, false);
  const degraded = await preflightFixture(t, { statusFails: true });
  assert.equal(degraded.payload.coverage.complete, true);
  assert.equal(degraded.payload.status.state, 'degraded');
  assert.equal(degraded.payload.readyToProceed, false);
});

test('preflight distinguishes per-request aborts from its total deadline', async t => {
  const { payload } = await preflightFixture(t, {
    advanceMs: 0,
    env: { GRAYMATTER_MCP_REQUEST_TIMEOUT_MS: '1000', GRAYMATTER_INVARIANT_PREFLIGHT_TIMEOUT_MS: '90000' },
    failure: () => Object.assign(new Error('synthetic abort'), { name: 'AbortError' })
  });
  assert.equal(payload.coverage.complete, false);
  assert.equal(payload.coverage.failure.category, 'request_timeout');
  assert.equal(payload.readyToProceed, false);
});

test('HTTP envelope accommodates preflight without inheriting a shorter compile-only budget', async t => {
  const { payload } = await preflightFixture(t, {
    transport: 'http', env: { GRAYMATTER_CONTEXT_COMPILE_TIMEOUT_MS: '30000' }
  });
  assert.equal(payload.coverage.complete, true);
  assert.equal(payload.coverage.scanned, 600);
  assert.equal(payload.readyToProceed, true);
});

test('HTTP preflight retains the explicit enclosing execution ceiling', async t => {
  const { payload } = await preflightFixture(t, { transport: 'http', env: {
    GRAYMATTER_MCP_EXECUTION_TIMEOUT_MS: '30000',
    GRAYMATTER_INVARIANT_PREFLIGHT_TIMEOUT_MS: '120000'
  } });
  assert.equal(payload.coverage.complete, false);
  assert.equal(payload.coverage.scanned, 400);
  assert.equal(payload.coverage.failure.category, 'execution_deadline');
  assert.equal(payload.coverage.failure.executionLimits.configuredTimeoutMs, 30000);
  assert.equal(payload.readyToProceed, false);
});
