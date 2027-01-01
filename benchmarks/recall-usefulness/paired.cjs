'use strict';

// No provider, credentials or memory writes. Both implementations receive the
// same authorized rows. The harness grades the returned text and citation.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const { getEncoding } = require('../store-context-probe/node_modules/js-tiktoken');
const enc = getEncoding('o200k_base');
const [baseline, candidate, replay] = process.argv.slice(2);
if (!baseline || !candidate)
  throw Error('Pass two mcp-server directories and an optional private evidence file');
const revision = '306ef66ce58586b2f5cba09d31c132804bc96473';
const docs = {
  schema: 'docs/schema-regeneration.md',
  clients: 'docs/mcp-clients.md',
  hosted: 'docs/agent-discovery.md',
  server: 'mcp-server/README.md',
  setup: 'README.md',
};
const sources = Object.fromEntries(
  Object.entries(docs).map(([key, path]) => [
    key,
    execFileSync('git', ['show', revision + ':' + path], { encoding: 'utf8', cwd: __dirname }).split('\n'),
  ])
);
const sha = (text) => createHash('sha256').update(text).digest('hex');
const corpus = [];
function cite(doc, first, last = first) {
  const id = docs[doc] + '#L' + first + '-L' + last;
  const text = sources[doc]
    .slice(first - 1, last)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  assert.ok(text);
  corpus.push({
    id,
    text,
    type: 'decision',
    tags: ['invariant'],
    sourceChannel: 'codex:workspace:GrayMatter',
  });
  return id;
}
// Real source passages with fixture-only metadata. No claims inferred from a
// file name, tag, arbitrary candidate, or partial excerpt.
const tasks = [
  [
    'core',
    'Where does the reusable GrayMatter domain belong in our schema?',
    cite('schema', 27, 28),
    'openapi/bundles/00-graymatter-core.yaml',
  ],
  [
    'overlay',
    'How do I generate a build with a custom application-domain extension?',
    cite('schema', 46, 53),
    './vaix generate --extension',
  ],
  [
    'duplicates',
    'What happens if two extensions have duplicate schema names or paths?',
    cite('schema', 55, 57),
    'duplicates fail with both owning files named',
  ],
  [
    'ownership',
    'Which generated audit properties can I author for persistent objects?',
    cite('schema', 63, 68),
    'Do not author generated',
  ],
  [
    'patches',
    'Where are the versioned template compatibility patches and when should they be removed?',
    cite('schema', 34, 36),
    'corresponding upstream fix',
  ],
  [
    'bootstrap',
    'Can I edit the legacy Docker bootstrap snapshot to change the domain?',
    cite('schema', 38, 42),
    'must not receive domain edits',
  ],
  [
    'handwritten',
    'Will generation erase the handwritten local Basic authentication adapters?',
    cite('schema', 85, 90),
    'extensions survive',
  ],
  [
    'initialization',
    'What status is expected for initialization notifications and OPTIONS preflight?',
    cite('server', 91),
    'HTTP 202 with an empty body',
  ],
  [
    'anonymous',
    'What body limit applies to anonymous hosted discovery requests?',
    cite('server', 93, 98),
    '64 KiB',
  ],
  [
    'record-tools',
    'How is the opt-in catalog enabled for hosted record tools in a test server?',
    cite('server', 123, 126),
    'enableHostedApiContent',
  ],
  [
    'reconnect',
    'An expired session interrupts the agent. How should I reconnect?',
    cite('clients', 92, 94),
    'same client with the same account',
  ],
  [
    'uncertain',
    'Should a native agent retry an uncertain write immediately?',
    cite('clients', 89, 91),
    'Inspect an uncertain write',
  ],
  [
    'separate',
    'Does sign-in to a native profile authorize automatic saving in ChatGPT?',
    cite('setup', 60, 63),
    'do not themselves authorize automatic saving',
  ],
  ['forget', 'Which confirmation arguments does memory_forget require?', cite('hosted', 34), 'confirm: true'],
  ['governance', 'What type and tag should represent a standing rule?', cite('hosted', 41, 43), 'invariant'],
  [
    'procedures',
    'Does a procedure search prove a workflow ran?',
    cite('hosted', 318, 320),
    'not proof that it ran',
  ],
  [
    'compile',
    'How should the agent pass the original task when it runs context_compile?',
    cite('hosted', 322, 328),
    'original permitted task unchanged',
  ],
  [
    'limits',
    'What is the tokenBudget default and range for context_compile?',
    cite('hosted', 37),
    '256–16,000 (4,000)',
  ],
];
for (const [doc, start, end] of [
  ['schema', 3, 5],
  ['schema', 31, 32],
  ['schema', 72, 78],
  ['schema', 82, 83],
  ['clients', 85, 88],
  ['clients', 95, 97],
  ['server', 88, 89],
  ['server', 108, 113],
  ['hosted', 30, 30],
  ['hosted', 32, 33],
  ['hosted', 35, 36],
  ['hosted', 38, 39],
  ['hosted', 24, 26],
  ['setup', 32, 37],
])
  cite(doc, start, end);
for (const [name, , id, fact] of tasks)
  assert.ok(corpus.find((row) => row.id === id).text.includes(fact), name);
const duplicates = corpus.slice(0, 3).map((e) => ({ ...e, id: e.id + '-copy' }));
const retired = corpus
  .slice(5, 9)
  .map((e) => ({ ...e, id: e.id + '-old', tags: ['invariant', 'status:archived'], status: 'expired' }));
const rows = [...retired, ...duplicates, ...corpus];
const missing = [
  ['absent-kernel', 'What is the kqueue semaphore threshold?'],
  ['absent-codec', 'Which AV1 quantizer should I use?'],
  ['absent-driver', 'Where is the Vulkan swapchain?'],
];
// New tasks kept separate from the development set. The underlying passages
// (including distractors) are identical across the two implementations.
const validationRows = rows.slice();
const held = [
  [
    'protocol',
    'Where should I send diagnostics when starting MCP over stdio?',
    cite('clients', 78, 82),
    'diagnostics go to stderr',
  ],
  [
    'registration',
    'Should I register a second MCP server if the VS Code extension is installed?',
    cite('clients', 53, 56),
    "Don't register a second copy",
  ],
  [
    'current',
    'What protects a Lite revision when somebody else changed the snapshot?',
    cite('hosted', 305, 309),
    'expected revision',
  ],
  [
    'drift',
    'What stops deleted generated classes surviving a rebuild?',
    cite('schema', 99, 103),
    'Maven clean',
  ],
  [
    'verification',
    'Which acceptance test compares hashes and rejects a conflicting extension?',
    cite('schema', 105, 114),
    'tests/schema_regeneration_test.sh',
  ],
  [
    'filter',
    'How can a caller change the tenant with a source label?',
    'docs/agent-discovery.md#L24-L26',
    'never send owner',
  ],
  [
    'scope',
    'What OAuth scope and offset apply to memory_search?',
    'docs/agent-discovery.md#L30-L30',
    'memory:read',
  ],
  ['unrelated', 'Which OpenGL framebuffer format should I pick?'],
];
validationRows.push(...corpus.slice(rows.length - duplicates.length - retired.length));
for (const [key, , id, fact] of held)
  if (id) assert.ok(validationRows.find((e) => e.id === id).text.includes(fact), key);
// Final check written after freezing the ranker. Report failures as measured.
const priorSize = corpus.length;
const fresh = [
  [
    'diagnose',
    'Can a FORBIDDEN response tell me which permission failed?',
    cite('hosted', 49, 53),
    'does not identify the cause',
  ],
  [
    'response',
    'Is HTTP 200 proof that the public tools/call succeeded?',
    cite('hosted', 57, 60),
    'result.isError: true',
  ],
  [
    'receipt',
    'Does a retrieval receipt give approval to take an action?',
    cite('hosted', 330, 333),
    'not approval for an action',
  ],
  [
    'bounds',
    'How many automatic memory_search calls should hosted ChatGPT make?',
    cite('hosted', 335, 340),
    'limit at most 5 each',
  ],
  [
    'runtime',
    'What minimum version of Node is needed for a native profile?',
    cite('clients', 63, 65),
    'Node 20 or later',
  ],
  [
    'upgrade',
    'How do I test a receipt policy change with a populated database?',
    cite('schema', 119, 124),
    'tests/lite_receipt_upgrade_test.py',
  ],
  [
    'history',
    'Can an old v2 receipt hydrate after the H2 upgrade?',
    cite('schema', 126, 131),
    'cannot hydrate or fork',
  ],
  [
    'forget-failed',
    'Should we count a NOT_FOUND deletion as success after a second read?',
    cite('server', 137, 139),
    'NOT_FOUND',
  ],
  ['absent-metal', 'Which Metal shader precision is mandatory?'],
  ['absent-backup', 'How often is the database backup retained?'],
];
const freshRows = [...validationRows, ...corpus.slice(priorSize)];
for (const [name, , id, fact] of fresh)
  if (id) assert.ok(freshRows.find((row) => row.id === id).text.includes(fact), name);
const samples = 24,
  warmup = 3,
  limit = 3;
function endpoint(root, entries) {
  let expectedQuery;
  const app = require(resolve(root, 'index.js')).createGrayMatterMcpServer({
    apiBase: 'https://offline.invalid/v1',
    token: 'isolated-fixture',
    profileMode: 'single',
    schemaRefreshProvider: () => assert.fail('schema refresh'),
    keychainReader: () => assert.fail('credential access'),
    loginProvider: () => assert.fail('login'),
    apiShellProvider: null,
    fetch: async (url, init) => {
      const path = new URL(url);
      assert.equal(path.origin, 'https://offline.invalid');
      if (path.pathname === '/v1/memory/status') return Response.json({ ready: true });
      if (path.pathname === '/v1/MemoryEntry/query') {
        assert.equal(init.method, 'POST');
        assert.equal(JSON.parse(init.body).limit, limit);
        assert.equal(JSON.parse(init.body).query, expectedQuery);
        return Response.json([]); // isolate the lexical fallback from embedding quality
      }
      assert.equal(init.method, 'GET');
      if (path.pathname === '/v1/MemoryEntry/invariants') {
        assert.equal(path.searchParams.get('workspace'), 'GrayMatter');
        assert.equal(path.searchParams.get('sourceChannel'), 'codex:workspace:GrayMatter');
        assert.equal(path.searchParams.get('page'), '0');
        assert.equal(path.searchParams.get('size'), '100');
        // The scoped API excludes inactive rows before returning the page.
        const content = entries.filter((e) => e.status !== 'expired');
        assert.ok(content.length <= 100);
        return Response.json({ content, page: 0, size: 100, nextPage: null });
      }
      assert.equal(path.pathname, '/v1/MemoryEntry');
      return Response.json(path.searchParams.get('page') === '0' ? entries : []);
    },
  });
  const handle = app.listeners('request')[0];
  return async (query, preflight) => {
    expectedQuery = query;
    const name = preflight ? 'graymatter_invariant_preflight' : 'memory_query';
    const args = { query, limit, ...(preflight ? { workspaceKey: 'GrayMatter' } : {}) };
    const raw = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    const req = Object.assign(Readable.from([Buffer.from(raw)]), {
      method: 'POST',
      url: '/mcp',
      headers: { 'content-type': 'application/json' },
    });
    const res = new EventEmitter();
    res.writeHead = (status) => {
      res.status = status;
    };
    res.end = (body) => {
      res.raw = body;
      res.emit('finish');
    };
    const start = performance.now();
    await handle(req, res);
    const elapsed = performance.now() - start;
    assert.equal(res.status, 200);
    const wire = JSON.parse(res.raw).result.content[0].text;
    const result = JSON.parse(wire);
    assert.equal(result.coverage.complete, true);
    if (preflight) {
      if (root === candidate && process.env.GRAYMATTER_INVARIANT_READER === 'scoped')
        assert.equal(result.coverage.reader, 'invariants');
      assert.equal(result.readyToProceed, false);
      assert.equal(result.matchingInvariants, result.entries.length + result.omittedInvariants);
    }
    return { wire, list: preflight ? result.entries : result.results, elapsed };
  };
}
function grade(list, [name, , id, fact], references) {
  const evidence = (row) =>
    !!row &&
    row.id === id &&
    row.text === references.get(id) &&
    row.text.includes(fact) &&
    row.status !== 'expired' &&
    !row.tags?.includes('status:archived');
  return {
    name,
    positive: !!id,
    hit: !!id && list.some(evidence),
    success: id ? evidence(list[0]) : list.length === 0,
    cited: list.length > 0,
    grounded: !!id && evidence(list[0]),
    stale: list.filter((row) => row.status === 'expired' || row.tags?.includes('status:archived')).length,
    duplicates: list.length - new Set(list.map((row) => row.text)).size,
  };
}
function summarize(stats) {
  const positive = stats.filter((s) => s.positive),
    negatives = stats.length - positive.length;
  const count = (field) => stats.reduce((sum, s) => sum + Number(s[field]), 0);
  return {
    tasks: stats.length,
    positive: positive.length,
    negatives,
    recallAt3: count('hit'),
    supportedFirst: count('grounded'),
    cited: count('cited'),
    taskSuccess: count('success'),
    correctAbstentions: stats.filter((s) => !s.positive && s.success).length,
    stale: count('stale'),
    duplicates: count('duplicates'),
    failures: stats.filter((s) => !s.success).map((s) => s.name),
  };
}
function percentile(times, p) {
  const ordered = times.slice().sort((a, b) => a - b);
  return +ordered[Math.ceil(p * ordered.length) - 1].toFixed(3);
}
async function compare(entries, cases, preflight) {
  const refs = new Map(entries.map((e) => [e.id, e.text]));
  const run = [baseline, candidate].map((root) => endpoint(root, entries));
  const capture = [[], []],
    times = [[], []];
  for (let i = -warmup; i < samples; i++)
    for (const [n, task] of cases.entries()) {
      for (const arm of (i + n) % 2 ? [0, 1] : [1, 0]) {
        const { wire, list, elapsed } = await run[arm](task[1], preflight);
        if (i < 0) continue;
        times[arm].push(elapsed);
        if (i === 0)
          capture[arm].push({
            ...grade(list, task, refs),
            bytes: Buffer.byteLength(wire),
            tokens: enc.encode(wire, [], []).length,
            fingerprint: sha(JSON.stringify(list)),
          });
        else assert.equal(sha(JSON.stringify(list)), capture[arm][n].fingerprint);
      }
    }
  const arms = capture.map((stats, i) => ({
    ...summarize(stats),
    p50ms: percentile(times[i], 0.5),
    p95ms: percentile(times[i], 0.95),
    medianTokens: percentile(
      stats.map((s) => s.tokens),
      0.5
    ),
    medianBytes: percentile(
      stats.map((s) => s.bytes),
      0.5
    ),
  }));
  return {
    withoutEvidence: summarize(cases.map((t) => grade([], t, refs))),
    before: arms[0],
    after: arms[1],
  };
}
async function main() {
  // The scorer itself must reject stale, wrong-ID and incomplete citations.
  const refs = new Map(corpus.map((e) => [e.id, e.text]));
  const correct = corpus[0];
  assert.ok(grade([correct], tasks[0], refs).success);
  for (const wrong of [
    { ...correct, status: 'expired' },
    { ...correct, id: 'unrelated' },
    { ...correct, text: correct.text.slice(0, -1) },
  ])
    assert.equal(grade([wrong], tasks[0], refs).success, false);
  const identity = (root) =>
    Object.fromEntries(
      ['index.js', 'lib/memory-scan.cjs'].map((file) => [file, sha(readFileSync(resolve(root, file)))])
    );
  const report = {
    revision,
    node: process.version,
    encoding: 'o200k_base',
    tokenizer: require('../store-context-probe/node_modules/js-tiktoken/package.json').version,
    runtime: { before: identity(baseline), after: identity(candidate) },
    limit,
    warmup,
    samples,
    corpusHash: sha(JSON.stringify(rows)),
    validationHash: sha(JSON.stringify(validationRows)),
    freshHash: sha(JSON.stringify(freshRows)),
    preflight: await compare(rows, tasks, true),
    lexical: await compare(rows, [...tasks, ...missing], false),
  };
  report.validation = await compare(validationRows, held, false);
  report.fresh = await compare(freshRows, fresh, false);
  if (replay) {
    // An optional protected file holds only previously authorized evidence.
    // Never emit bodies, identifiers, task text, customer details or secrets.
    const privateRows = JSON.parse(readFileSync(replay, 'utf8'));
    const cases = privateRows.map(({ id, query, text }, i) => ['capture-' + (i + 1), query, id, text]);
    report.historical = await compare(
      privateRows.map(({ id, text }) => ({ id, text })),
      cases,
      false
    );
  }
  console.log(JSON.stringify(report, null, 2));
}
main().catch((e) => {
  console.error(
    replay ? 'Benchmark failed. Retry without the private replay to diagnose.' : e.message.slice(0, 180)
  );
  process.exitCode = 1;
});
