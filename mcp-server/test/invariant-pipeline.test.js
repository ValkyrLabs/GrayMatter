'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { createInterface } = require('node:readline');
const { scanMemoryEntries } = require('../lib/memory-scan.cjs');
const { startStdioServer } = require('../index.js');

const pageNo = (path) => Number(new URL(path, 'https://fixture.invalid').searchParams.get('page'));
const full = (page) =>
  Array.from({ length: 100 }, (_, i) => ({ id: String(page * 100 + i), type: 'decision' }));
const tick = () => new Promise((resolve) => setImmediate(resolve));
function latch() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test('decision pages reuse free slots while a low page is slow, without unbounded lookahead', async () => {
  const slow = latch(),
    calls = [];
  let active = 0,
    peak = 0;
  const result = scanMemoryEntries(
    async (path) => {
      const n = pageNo(path);
      calls.push(n);
      peak = Math.max(peak, ++active);
      if (!n) await slow.promise;
      active--;
      return n < 10 ? full(n) : [];
    },
    { type: 'decision' },
  );
  await tick();
  const started = calls.length;
  slow.release();
  const { entries, coverage } = await result;
  assert.ok(started > 4 && started <= 8, 'bounded overlap before page zero completed');
  assert.ok(peak <= 4);
  assert.equal(calls.length, new Set(calls).size);
  assert.equal(coverage.requestedPages, calls.length);
  assert.equal(coverage.pages, 11);
  assert.equal(coverage.complete, true);
  assert.deepEqual(
    entries.map((e) => e.id),
    Array.from({ length: 1000 }, (_, i) => String(i)),
  );
});

test('a slow window boundary cannot launch another group of metered reads', async () => {
  for (const end of [3, 7, 11]) {
    const slow = latch(),
      calls = [];
    const result = scanMemoryEntries(
      async (path) => {
        const page = pageNo(path);
        calls.push(page);
        if (page === end) await slow.promise;
        return page < end ? full(page) : [];
      },
      { type: 'decision' },
    );
    await tick();
    const pending = [...calls];
    slow.release();
    const { coverage, entries } = await result;
    assert.ok(pending.includes(end));
    assert.ok(pending.every((page) => page <= end));
    assert.equal(coverage.complete, true);
    assert.equal(coverage.requestedPages, end + 1);
    assert.equal(entries.length, end * 100);
  }
});

test('every tail position keeps the original page budget and the complete ordered prefix', async () => {
  for (const concurrency of [1, 2, 3, 4]) {
    for (let end = 0; end <= 13; end++) {
      const calls = new Set();
      const result = await scanMemoryEntries(
        async (path) => {
          const page = pageNo(path);
          calls.add(page);
          if (page % concurrency !== concurrency - 1) await tick();
          return page < end ? full(page) : [];
        },
        { type: 'decision', concurrency },
      );
      assert.equal(result.coverage.complete, true);
      assert.equal(result.coverage.requestedPages, calls.size);
      assert.ok(calls.size <= Math.ceil((end + 1) / concurrency) * concurrency);
      assert.deepEqual(
        result.entries.map((r) => r.id),
        Array.from({ length: end * 100 }, (_, i) => String(i)),
      );
    }
  }
});

test('a delayed denial on a speculative page wins over the preceding empty page', async () => {
  const slow = latch();
  let finished = false;
  const result = scanMemoryEntries(
    async (path) => {
      const n = pageNo(path);
      if (n === 3) {
        await slow.promise;
        throw Object.assign(new Error('denied'), { status: 403 });
      }
      return n === 1 ? [] : full(n);
    },
    { type: 'decision' },
  ).finally(() => {
    finished = true;
  });
  await tick();
  assert.equal(finished, false);
  slow.release();
  await assert.rejects(result, { status: 403 });
});

test('a concurrent denial takes precedence over a first-page failure', async () => {
  for (const status of [401, 403]) {
    const result = scanMemoryEntries(
      async (path) => {
        const page = pageNo(path);
        if (page === 0) throw Object.assign(new Error('unavailable'), { status: 503 });
        if (page === 3) {
          await tick();
          throw Object.assign(new Error('denied'), { status });
        }
        return full(page);
      },
      { type: 'decision' },
    );
    await assert.rejects(result, { status });
  }
});

test('an early terminal page or a failure fences refills while the prefix drains', async () => {
  for (const failure of [false, true]) {
    const slow = latch(),
      calls = [];
    const result = scanMemoryEntries(
      async (path) => {
        const n = pageNo(path);
        calls.push(n);
        if (n === 1) {
          if (failure) throw Object.assign(new Error('private details'), { status: 503 });
          return { content: full(n), last: true };
        }
        await slow.promise;
        return full(n);
      },
      { type: 'decision' },
    );
    await tick();
    slow.release();
    const { coverage, entries } = await result;
    assert.deepEqual(calls, [0, 1, 2, 3]);
    assert.equal(coverage.complete, !failure);
    assert.equal(coverage.reason, failure ? 'page_failed' : 'end_of_list');
    assert.equal(entries.length, failure ? 100 : 200);
    assert.doesNotMatch(JSON.stringify(coverage), /private details/);
  }
});

test('server-capped pages, global limits and a later tombstone preserve ordered evidence', async () => {
  const { entries, coverage } = await scanMemoryEntries(
    async (path) => {
      const n = pageNo(path);
      if (n === 0) await tick();
      if (n === 4)
        return [
          { id: 'tail', type: 'decision' },
          { id: '0', type: 'decision', trashed: true },
        ];
      return full(n).slice(0, 10);
    },
    { type: 'decision', maxPages: 5 },
  );
  assert.equal(coverage.reason, 'page_budget');
  assert.equal(coverage.complete, false);
  assert.equal(coverage.requestedPages, 5);
  assert.equal(coverage.duplicates, 1);
  assert.equal(entries[0].trashed, true);
  assert.equal(entries.length, 41);
});

test('a short tail after full pages probes one more page without assuming completion', async () => {
  for (const more of [false, true]) {
    const calls = [];
    const result = await scanMemoryEntries(
      async (path) => {
        const page = pageNo(path);
        calls.push(page);
        if (page === 3) return full(page).slice(0, 2);
        if (page < 3 || (more && page === 4)) return full(page);
        return [];
      },
      { type: 'decision' },
    );
    assert.equal(result.coverage.complete, true);
    assert.equal(result.entries.length, more ? 402 : 302);
    if (!more) assert.deepEqual(calls, [0, 1, 2, 3, 4]);
  }
});

function client(fetch, token = 'fixture-token') {
  const input = new PassThrough(),
    output = new PassThrough();
  const pending = new Map();
  createInterface({ input: output }).on('line', (line) => {
    const reply = JSON.parse(line);
    pending.get(reply.id)(reply);
    pending.delete(reply.id);
  });
  startStdioServer({
    input,
    output,
    fetch,
    token,
    profileMode: 'single',
    apiBase: 'https://fixture.invalid/v1',
  });
  return {
    close: () => {
      input.end();
      output.end();
    },
    call: (id, query = 'engine') =>
      new Promise((resolve) => {
        pending.set(id, resolve);
        input.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id,
            method: 'tools/call',
            params: {
              name: 'graymatter_invariant_preflight',
              arguments: { workspaceKey: 'GrayMatter', query, limit: 1 },
            },
          }) + '\n',
        );
      }),
  };
}
const reply = (data) => new Response(JSON.stringify(data));
const content = (msg) => JSON.parse(msg.result.content[0].text);

test('simultaneous native lookups share only pending work and independently rank their tasks', async (t) => {
  const status = latch(),
    calls = [];
  const native = client(async (url) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith('/memory/status')) {
      await status.promise;
      return reply({ ready: true });
    }
    const page = pageNo(url);
    calls.push(page);
    return reply(
      page === 0
        ? ['engine', 'clock'].map((word) => ({
            id: word,
            text: word,
            type: 'decision',
            sourceChannel: 'codex:workspace:GrayMatter',
            tags: ['invariant'],
          }))
        : [],
    );
  });
  t.after(native.close);
  const a = native.call(1),
    b = native.call(2, 'clock');
  await tick();
  status.release();
  const [left, right] = (await Promise.all([a, b])).map(content);
  assert.equal(left.entries[0].id, 'engine');
  assert.equal(right.entries[0].id, 'clock');
  assert.equal(left.readyToProceed, false);
  assert.equal(right.omittedInvariants, 1);
  assert.deepEqual(calls, [0, 1, 2, 3]);
  await native.call(3);
  assert.deepEqual(calls, [0, 1, 2, 3, 0, 1, 2, 3]);
});

test('pending authorization and denials never cross native transports or survive a completed call', async (t) => {
  const hold = latch();
  let n = 0,
    pages = 0;
  const one = client(async (url) => {
    if (url.endsWith('/memory/status')) {
      n++;
      await hold.promise;
      return new Response('{}', { status: 403 });
    }
    pages++;
    return reply([]);
  });
  const two = client(
    async (url) => reply(url.endsWith('/memory/status') ? { ready: true } : []),
    'other-token',
  );
  t.after(one.close);
  t.after(two.close);
  const first = one.call(1),
    second = one.call(2);
  const other = await two.call(1);
  assert.equal(content(other).readyToProceed, true);
  hold.release();
  for (const msg of await Promise.all([first, second])) {
    assert.equal(msg.result.structuredContent.ok, false);
    assert.equal(msg.result.structuredContent.retryable, false);
    assert.equal(msg.result._meta.openai.debug.status, 403);
    assert.equal(msg.result.structuredContent.entries, undefined);
  }
  const count = n;
  await one.call(3);
  assert.equal(n, count + 1);
  assert.equal(pages, 0);
});

test('the stock stdio launcher shares concurrent preflights without a named profile', { timeout: 15000 }, async (t) => {
  const { spawn } = require('node:child_process');
  const fs = require('node:fs');
  const http = require('node:http');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gm-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let statuses = 0;
  const pages = [];
  const api = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET' || req.headers.authorization !== 'Bearer fixture-only') {
      res.writeHead(403);
      return res.end('{}');
    }
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/v1/memory/status') {
      statuses++;
      return setTimeout(() => res.end('{"ready":true}'), 25);
    }
    if (url.pathname !== '/v1/MemoryEntry') {
      res.writeHead(404);
      return res.end('{}');
    }
    const page = pageNo(req.url);
    pages.push(page);
    res.end(JSON.stringify(page ? [] : [{
      id: 'rule', type: 'decision', tags: ['invariant'], sourceChannel: 'codex:workspace:GrayMatter',
      text: 'Keep the queue ordered.',
    }]));
  });
  await new Promise((resolve, reject) => api.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => {
    api.closeAllConnections();
    api.close();
  });
  const cwd = path.resolve(__dirname, '../..');
  const { command, args } = JSON.parse(fs.readFileSync(path.join(cwd, '.mcp.json'))).mcpServers.graymatter;
  assert.equal(command, 'node');
  const child = spawn(process.execPath, args, {
    cwd,
    env: {
      HOME: dir, TMPDIR: dir, PATH: dir,
      GRAYMATTER_PROFILES_FILE: path.join(dir, 'profiles.json'),
      VALKYR_API_BASE: 'http://127.0.0.1:' + api.address().port + '/v1',
      VALKYR_AUTH_TOKEN: 'fixture-only',
    },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  t.after(() => {
    child.stdin.end();
    if (child.exitCode === null) child.kill();
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const request = (id) => JSON.stringify({
    jsonrpc: '2.0', id, method: 'tools/call',
    params: { name: 'graymatter_invariant_preflight', arguments: { workspaceKey: 'GrayMatter' } },
  }) + '\n';
  child.stdin.write(request(1) + request(2));
  const replies = new Set();
  for (let i = 0; i < 2; i++) {
    const line = await lines.next();
    assert.equal(line.done, false);
    const message = JSON.parse(line.value);
    replies.add(message.id);
    assert.equal(content(message).entries[0].id, 'rule');
  }
  assert.deepEqual(replies, new Set([1, 2]));
  assert.equal(statuses, 1);
  assert.deepEqual(pages.sort(), [0, 1, 2, 3]);
});

test('a new caller cannot join an older scan after it started reading records', async (t) => {
  const inFlight = latch(),
    finish = latch();
  let authorized = true,
    statuses = 0,
    pages = 0;
  const native = client(async (url) => {
    if (url.endsWith('/memory/status')) {
      statuses++;
      return authorized ? reply({ ready: true }) : new Response('{}', { status: 403 });
    }
    pages++;
    inFlight.release();
    await finish.promise;
    return reply([]);
  });
  t.after(native.close);
  const first = native.call(1);
  await inFlight.promise;
  authorized = false;
  const later = native.call(2);
  await tick();
  finish.release();
  const [one, two] = await Promise.all([first, later]);
  assert.equal(content(one).readyToProceed, true);
  assert.equal(two.result._meta.openai.debug.status, 403);
  assert.equal(two.result.structuredContent.entries, undefined);
  assert.equal(statuses, 2);
  assert.equal(pages, 4);
});
