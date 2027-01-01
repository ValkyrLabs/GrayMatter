'use strict';
// Exercise both unmodified .mcp.json launchers against synthetic loopback data.
// No live endpoint, stored credentials, ledger, model, or database.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const { readFileSync, mkdtempSync, rmSync } = require('node:fs');
const { resolve, join } = require('node:path');
const { tmpdir } = require('node:os');

const roots = process.argv.slice(2).map(p => resolve(p));
assert.equal(roots.length, 2, 'Pass baseline and candidate plugin roots');
const hash = value => createHash('sha256').update(value).digest('hex');
const channel = 'Team:Blue/QA +5';
const id = i => '00000000-0000-4000-8000-' + String(i).padStart(12, '0');
const record = (i, fields = {}) => ({
  id: id(i), type: 'decision', sourceChannel: channel, sourceMessageId: 'turn-' + i,
  sourceUrl: 'https://fixture.invalid/' + i, principal: { id: 'synthetic' },
  text: 'Policy ' + i, tags: ['security'], createdDate: '2026-12-30T00:00:00Z', ...fields,
});
const expected = Array.from({ length: 858 }, (_, i) => record(i + 1, [
  { tags: [' Planning, RBAC '] },
  { tags: ['\tSeCurity\n'] },
  { sourceChannel: 'codex:workspace:GrayMatter', text: 'Rule: global ' + i, tags: [] },
  { sourceChannel: 'elsewhere', text: 'Widget INVariAnt ' + i, tags: [] },
  { sourceChannel: 'elsewhere', tags: ['WiDgEt', 'testing'] },
  { text: 'Rule: repeated evidence', tags: [] },
][i % 6]));
expected[857] = record(858, { text: 'Rule: ' + 'full text '.repeat(800) + 'protected launcher integrity' });
const negative = [
  record(859, { sourceChannel: channel.toLowerCase() }),
  record(860, { tags: ['planning,ordinary'] }),
  record(861, { tags: ['security, STATUS:archived'] }),
  record(862, { tags: ['status:superseded'] }),
  record(863, { allowed: false }),
  record(864, { principal: { id: 'foreign' } }),
  record(865, { trashed: true }),
  record(866, { type: 'context' }),
];
const data = [...expected, ...negative, ...Array.from({ length: 2196 }, (_, i) =>
  record(867 + i, { tags: ['ordinary'], text: 'Ordinary note ' + i + 'z'.repeat(512) }))];
const owned = data.filter(r => r.principal.id === 'synthetic' && !r.trashed && r.type === 'decision');
const sql = owned.filter(r => /^Rule:|invariant/i.test(r.text)
  || r.tags.some(tag => /,|^(security|testing|rbac)$/i.test(tag.trim())));
const response = r => ({ ...r, tags: [...new Set(r.tags.flatMap(t => t.split(',')).map(t => t.trim().toLowerCase()))] });
const allowed = r => r.allowed !== false;
const visible = r => allowed(r) && ![859,860,861,862].some(n => id(n) === r.id);
const list = owned.filter(allowed).map(response);
assert.equal(list.length, 3058);
assert.equal(sql.filter(visible).length, 858);
const request = (limit) => ({ name: 'graymatter_invariant_preflight',
  arguments: { workspaceKey: 'Widget', sourceChannel: channel, query: 'protected launcher integrity', limit } });
const trials = 24, warmups = 2;
const cases = [[], []];
const dir = mkdtempSync(join(tmpdir(), 'gm-scoped-'));
let stats, mode, arm;
const api = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  assert.equal(req.method, 'GET');
  assert.equal(req.headers.authorization, 'Bearer synthetic-only');
  res.setHeader('content-type', 'application/json');
  const send = body => {
    const bytes = JSON.stringify(body);
    stats.bytes += Buffer.byteLength(bytes);
    res.end(bytes);
  };
  if (url.pathname === '/v1/memory/status') {
    stats.status++;
    return send({ canRead: true });
  }
  const n = Number(url.searchParams.get('page'));
  assert.equal(url.searchParams.get('size'), '100');
  stats.pages.push(n);
  stats.peak = Math.max(stats.peak, ++stats.active);
  const finish = body => { stats.active--; send(body); };
  if (!arm || mode === 'older') {
    assert.equal(url.pathname, '/v1/MemoryEntry');
    assert.equal(url.searchParams.get('sort'), 'id,asc');
    assert.deepEqual(JSON.parse(url.searchParams.get('example')), { type: 'decision' });
    return setImmediate(() => finish(list.slice(n * 100, n * 100 + 100)));
  }
  assert.equal(url.pathname, '/v1/MemoryEntry/invariants');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    workspace: 'Widget', sourceChannel: channel, page: String(n), size: '100',
  });
  if (mode === 'denied' && n === 1) {
    res.statusCode = 403;
    return finish({ message: 'hidden' });
  }
  if (mode === 'unsupported') {
    res.statusCode = 404;
    return finish({ message: 'hidden' });
  }
  const offset = (n - Number(mode === 'empty')) * 100;
  // The ACL test prepends one fully redacted window. Compute continuation
  // from the pre-ACL candidate stream, then return the visible subset.
  const content = offset < 0 ? [] : sql.slice(offset, offset + 100).filter(visible).map(response);
  return setImmediate(() => finish({
    content, page: n, size: 100, nextPage: offset + 100 < sql.length ? n + 1 : null,
  }));
});

async function session(index, kind, fn) {
  arm = index;
  mode = kind;
  const cwd = roots[index];
  const config = JSON.parse(readFileSync(join(cwd, '.mcp.json'))).mcpServers.graymatter;
  assert.deepEqual(config, { command: 'node', args: ['scripts/gm-mcp-launcher.mjs', '--stdio'] });
  const started = performance.now();
  const child = spawn(process.execPath, config.args, {
    cwd, env: {
      HOME: dir, PATH: dir, TMPDIR: dir, GRAYMATTER_PROFILES_FILE: join(dir, 'profiles.json'),
      VALKYR_AUTH_TOKEN: 'synthetic-only', VALKYR_API_BASE: 'http://127.0.0.1:' + api.address().port + '/v1',
      GRAYMATTER_INVARIANT_READER: kind === 'older' || !index ? 'auto' : 'scoped',
    }, stdio: ['pipe','pipe','inherit'],
  });
  let seq = 0;
  const pending = new Map();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const reply = JSON.parse(line);
    pending.get(reply.id)(reply.result);
    pending.delete(reply.id);
  });
  const timer = setTimeout(() => child.kill(), 20000);
  child.on('exit', () => { for (const resolve of pending.values()) resolve(undefined); });
  function call(method, params) {
    return new Promise(resolve => {
      pending.set(++seq, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc:'2.0', id:seq, method, params }) + '\n');
    });
  }
  try {
    const init = await call('initialize', { protocolVersion:'2025-06-18', capabilities:{}, clientInfo:{ name:'fixture', version:'1' } });
    assert.ok(init.serverInfo);
    child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const initMs = performance.now() - started;
    await fn(async (limit, count = 1) => {
      stats = { pages: [], bytes: 0, active: 0, peak: 0, status: 0 };
      const before = performance.now();
      const replies = await Promise.all(Array.from({ length:count }, () => call('tools/call', request(limit))));
      const wall = performance.now() - before;
      assert.equal(stats.active, 0);
      assert.equal(stats.status, 1);
      assert.equal(stats.pages.length, new Set(stats.pages).size);
      const scoped = index && kind !== 'older';
      if (scoped) {
        assert.equal(stats.peak, 1);
        assert.deepEqual(stats.pages, Array.from({ length:stats.pages.length }, (_, i) => i));
      }
      if (kind === 'denied') {
        assert.equal(replies[0]._meta.openai.debug.status, 403);
        assert.equal(replies[0].structuredContent.entries, undefined);
        assert.doesNotMatch(JSON.stringify(replies), /hidden|turn-1/);
        assert.equal(stats.pages.length, 2);
        return;
      }
      const values = replies.map(r => JSON.parse(r.content[0].text));
      const result = values[0];
      if (kind === 'unsupported') {
        assert.equal(result.coverage.complete, false);
        assert.equal(result.readyToProceed, false);
        assert.equal(result.matchingInvariants, null);
        assert.equal(stats.pages.length, 1);
        return;
      }
      for (const v of values) {
        assert.equal(v.coverage.complete, true);
        assert.equal(v.coverage.duplicates, 0);
        assert.equal(v.coverage.requestedPages, stats.pages.length);
        assert.equal(v.matchingInvariants, 858);
        assert.equal(v.omittedInvariants, Math.max(0,858-limit));
        assert.equal(v.readyToProceed, limit >= 858);
        assert.equal(v.entries[0].id, id(858));
        assert.deepEqual(v.entries, result.entries);
      }
      assert.equal(stats.pages.length, scoped ? (kind === 'empty' ? 10 : 9) : 32);
      return { initMs, wall, entries:result.entries, pages:stats.pages.length, bytes:stats.bytes };
    });
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    if (child.exitCode === null) await once(child,'exit');
  }
}

function summary(arr) {
  const numbers = arr.slice().sort((a,b) => a-b);
  const p = x => +numbers[Math.ceil(numbers.length*x)-1].toFixed(2);
  return { n:arr.length, p50:p(.5), p95:p(.95) };
}
async function run() {
  api.listen(0,'127.0.0.1');
  await once(api, 'listening');
  let original;
  for (const [index, kind] of [[0,'normal'],[1,'normal'],[1,'empty'],[1,'older']]) {
    await session(index, kind, async measure => {
      const { entries } = await measure(1000);
      assert.deepEqual(entries.map(r => r.id).sort(), expected.map(r => r.id).sort());
      original ??= entries;
      assert.deepEqual(entries, original);
    });
  }
  for (const kind of ['denied','unsupported']) await session(1,kind, m => m(5));
  await session(1,'normal', async measure => {
    const pair = await measure(5, 2);
    assert.deepEqual(pair.entries, original.slice(0,5));
  });
  for (let i = -warmups; i < trials; i++) {
    for (const index of i % 2 ? [1,0] : [0,1]) {
      await session(index,'normal', async measure => {
        const cold = await measure(5), warm = await measure(5);
        assert.deepEqual(cold.entries, original.slice(0,5));
        assert.deepEqual(warm.entries, cold.entries);
        if (i >= 0) cases[index].push({ cold:cold.initMs + cold.wall, first:cold.wall,
          warm:warm.wall, pages:cold.pages, bytes:cold.bytes });
      });
    }
  }
  console.log(JSON.stringify({
    node:process.version, warmups, trials, allIds:original.length, omittedAtFive:853,
    rankedEvidenceSHA256:hash(JSON.stringify(original)), emptyFirstPages:10, simultaneousPages:9,
    deniedAfterFirst:true, unsupportedNoRetry:true, olderHostParity:true,
    arms:cases.map((a,i) => ({
      index:hash(readFileSync(join(roots[i],'mcp-server/index.js'))),
      scanner:hash(readFileSync(join(roots[i],'mcp-server/lib/memory-scan.cjs'))),
      coldTotalMs:summary(a.map(r => r.cold)), firstCallMs:summary(a.map(r => r.first)),
      repeatCallMs:summary(a.map(r => r.warm)), pageGETs:a[0].pages, statusGETs:1, responseBodyBytes:a[0].bytes,
    })),
  },null,2));
}
run().catch(e => { console.error(e.name, e.message.slice(0,250), e.stack?.split('\n').filter(x=>x.includes('paired.cjs')).slice(0,3)); process.exitCode=1; })
  .finally(() => { api.closeAllConnections(); api.close(); rmSync(dir,{recursive:true,force:true}); });
