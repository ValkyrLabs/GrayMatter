'use strict';
// Offline scheduling comparison. The two traces contain only page latencies.
// Real stdio handler, synthetic pages, no disk cache, provider or network.
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { createInterface } = require('node:readline');
const { resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const traces = require('./durations.json');
const roots = process.argv.slice(2);
if (roots.length !== 2) throw Error('Pass prior and candidate mcp-server directories');
const arms = roots.map((path) => require(resolve(path, 'index.js')));
const hash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const runs = 24,
  speedup = 100;
const corpus = Array.from({ length: 3058 }, (_, i) => ({
  id: 'row-' + i,
  type: 'decision',
  sourceChannel: 'codex:workspace:GrayMatter',
  text: i === 3057 ? 'Preserve the launch configuration after the update.' : 'Fixture ' + i,
  tags: i < 857 || i === 3057 ? ['invariant'] : ['note'],
}));
const pages = Array.from({ length: 32 }, (_, i) => JSON.stringify(corpus.slice(i * 100, i * 100 + 100)));

function client(arm) {
  const input = new PassThrough(),
    output = new PassThrough();
  const pending = new Map();
  let next = 0,
    trace,
    stats;
  const reject = () => assert.fail('Unexpected request for external resources');
  arms[arm].startStdioServer({
    input,
    output,
    apiBase: 'https://offline.invalid/v1',
    profileMode: 'single',
    token: 'fixture',
    keychainReader: reject,
    loginProvider: reject,
    schemaRefreshProvider: reject,
    fetch: async (url, init) => {
      const u = new URL(url);
      assert.equal(u.origin, 'https://offline.invalid');
      assert.equal(init.method, 'GET');
      if (u.pathname === '/v1/memory/status') {
        stats.status++;
        await delay(2);
        return Response.json({ ready: true });
      }
      assert.equal(u.pathname, '/v1/MemoryEntry');
      assert.deepEqual(JSON.parse(u.searchParams.get('example')), { type: 'decision' });
      assert.equal(u.searchParams.get('sort'), 'id,asc');
      assert.equal(u.searchParams.get('size'), '100');
      const page = Number(u.searchParams.get('page'));
      stats.pages.push(page);
      stats.peak = Math.max(stats.peak, ++stats.active);
      await delay(Math.max(1, Math.round((trace[page] ?? trace.at(-1)) / speedup)));
      stats.active--;
      return new Response(pages[page] ?? '[]');
    },
  });
  createInterface({ input: output }).on('line', (s) => {
    const msg = JSON.parse(s);
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  });
  function call() {
    return new Promise((resolve) => {
      const id = ++next;
      pending.set(id, resolve);
      input.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: 'graymatter_invariant_preflight',
            arguments: { workspaceKey: 'GrayMatter', query: 'preserve launch configuration', limit: 5 },
          },
        }) + '\n',
      );
    });
  }
  return {
    close() {
      input.end();
      output.end();
    },
    async measure(times, count = 1) {
      trace = times;
      stats = { pages: [], peak: 0, active: 0, status: 0 };
      const start = performance.now();
      const replies = await Promise.all(Array.from({ length: count }, call));
      const elapsed = performance.now() - start;
      assert.equal(stats.active, 0);
      assert.ok(stats.peak <= 4 * (arm ? 1 : count));
      assert.equal(new Set(stats.pages).size, stats.pages.length / (arm ? 1 : count));
      assert.equal(stats.pages.length, 32 * (arm ? 1 : count));
      assert.equal(stats.status, arm ? 1 : count);
      const evidence = replies.map((r) => {
        assert.equal(r.error, undefined);
        const data = JSON.parse(r.result.content[0].text);
        assert.equal(data.entries[0].id, 'row-3057');
        assert.equal(data.coverage.scanned, 3058);
        assert.equal(data.coverage.complete, true);
        assert.equal(data.coverage.pages, 32);
        assert.equal(data.coverage.duplicates, 0);
        assert.equal(data.readyToProceed, false);
        assert.equal(data.failClosed, true);
        assert.equal(data.omittedInvariants, 853);
        return data.entries;
      });
      return { elapsed, requests: stats.pages.length, peak: stats.peak, evidence };
    },
  };
}
function summarize(samples) {
  const values = samples.map((s) => s.elapsed).sort((a, b) => a - b);
  const pct = (p) => +values[Math.ceil(p * values.length) - 1].toFixed(2);
  const requests = samples.map((s) => s.requests);
  return {
    n: values.length,
    p50ms: pct(0.5),
    p95ms: pct(0.95),
    minPages: Math.min(...requests),
    maxPages: Math.max(...requests),
    maxActive: Math.max(...samples.map((s) => s.peak)),
  };
}
async function run() {
  const results = arms.map(() => [[], []]);
  for (let i = 0; i < runs + 2; i++) {
    const pair = [];
    for (const arm of i % 2 ? [1, 0] : [0, 1]) {
      const c = client(arm);
      try {
        pair[arm] = [];
        for (const [j, trace] of traces.entries()) {
          const row = await c.measure(trace.ms);
          if (i >= 2) results[arm][j].push(row);
          pair[arm].push(row.evidence);
        }
      } finally {
        c.close();
      }
    }
    assert.deepEqual(pair[0], pair[1]);
  }
  const overlap = [];
  for (const arm of [0, 1]) {
    const c = client(arm);
    try {
      overlap.push(await c.measure(traces[1].ms, 2));
    } finally {
      c.close();
    }
  }
  assert.deepEqual(overlap[0].evidence, overlap[1].evidence);
  console.log(
    JSON.stringify(
      {
        node: process.version,
        scaleDivisor: speedup,
        warmups: 2,
        runs,
        arms: roots.map((root, i) => ({
          index: hash(resolve(root, 'index.js')),
          scanner: hash(resolve(root, 'lib/memory-scan.cjs')),
          first: summarize(results[i][0]),
          second: summarize(results[i][1]),
          overlap: summarize([overlap[i]]),
        })),
      },
      null,
      2,
    ),
  );
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
