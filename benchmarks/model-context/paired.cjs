'use strict';

// No model, live service, or credential. Replay the same authorized wire
// inputs against two real MCP servers on ephemeral loopback ports.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { fixture, pressure, rules, task, options } = require('../../mcp-server/test/fixtures/model-context.cjs');
const { getEncoding } = require('../store-context-probe/node_modules/js-tiktoken');
const tokenizer = getEncoding('o200k_base');
const [base, candidate, ...captures] = process.argv.slice(2);
if (!base || !candidate) throw Error('Pass baseline and candidate mcp-server directories, then optional protected captures');
const warmup = 6;
const repeats = 40;

function size(s) {
  return { chars: s.length, bytes: Buffer.byteLength(s), tokens: tokenizer.encode(s, [], []).length };
}
function present(value, text) {
  if (typeof value === 'string') return value.includes(text);
  return !!value && typeof value === 'object' && Object.values(value).some(v => present(v, text));
}
function measure(run, sample, times) {
  const result = run.result;
  const text = result.content[0].text;
  const envelope = JSON.parse(text.slice(text.indexOf('\n') + 1));
  const sources = sample.body.contextPage.items;
  const retained = obj => ({
    wholeEvidence: sources.filter(i => present(obj, i.summary)).length,
    exactIDs: sources.filter(i => present(obj, i.sourceId)).length,
    rules: sources.filter(i => sample.rules?.includes(i.summary) && present(obj, i.summary)).length,
    warnings: present(obj, sample.body.contextPage.compactSummary.split('\n')[2]),
    coverageGap: present(obj, sample.body.retrievalReceipt.coverage.missingEntities[0])
  });
  times.sort((a, b) => a - b);
  const percentile = p => Number(times[Math.ceil(times.length * p) - 1].toFixed(3));
  return {
    ...(result.structuredContent ? { structured: size(JSON.stringify(result.structuredContent)) } : {}),
    text: size(text), result: size(JSON.stringify(result)), rpcBytes: run.rpcBytes,
    ...(result.structuredContent ? { structuredRetention: retained(result.structuredContent) } : {}),
    textRetention: retained(envelope),
    previewTruncated: envelope.textPreviewTruncated === true,
    p50ms: percentile(.5), p95ms: percentile(.95)
  };
}

function workloads() {
  const cases = captures.map((file, index) => {
    const original = JSON.parse(readFileSync(file));
    const body = original.structuredContent.data;
    const budget = [4000, 2000][index];
    assert.ok(budget && body.contextPage && body.retrievalReceipt);
    return { name: 'hosted-' + budget, original, body,
      args: { task: body.contextPage.taskIntent, retrievalReceiptRef: body.retrievalReceipt.receiptId, tokenBudget: budget } };
  });
  if (cases.length === 2) {
    const rows = s => s.body.contextPage.items.map(i => [i.sourceId, i.summary]);
    assert.ok(JSON.stringify(rows(cases[0])) === JSON.stringify(rows(cases[1])), 'Hosted snapshots differ');
  }
  const low = fixture();
  Object.assign(low.retrievalReceipt, { retrievalStatus: 'LOW_CONFIDENCE', answerPolicy: 'REQUIRE_RETRY',
    recommendedAction: 'RETRY' });
  const denied = fixture();
  denied.retrievalReceipt.policy.rbacDecision = 'DENY'; // Deliberately contradictory positive answer policy.
  const limited = fixture();
  Object.assign(limited.retrievalReceipt, { retrievalStatus: 'PARTIAL_COVERAGE', answerPolicy: 'ALLOW_WITH_CAVEAT',
    recommendedAction: 'ANSWER_WITH_CAVEAT' });
  limited.contextPage.compactSummary = limited.contextPage.compactSummary.replace('=OK;', '=PARTIAL_COVERAGE;')
    .replace('=ALLOW_ANSWER;', '=ALLOW_WITH_CAVEAT;').replace('=ANSWER;', '=ANSWER_WITH_CAVEAT;');
  return [
    ...cases, { name: 'rules', body: fixture(), rules: rules.slice(0, 2) },
    { name: 'caveat', body: limited, rules: rules.slice(0, 2) },
    { name: 'pressure', body: pressure(), rules: [rules[0]], args: { task, tokenBudget: 4000 } },
    { name: 'low-confidence', body: low, blocked: true },
    { name: 'contradictory-acl', body: denied, blocked: true },
    { name: 'native', body: fixture(), native: true, rules: rules.slice(0, 2) }
  ];
}

async function start(dir, native, current) {
  const { createGrayMatterMcpServer } = require(path.resolve(dir, 'index.js'));
  const server = createGrayMatterMcpServer(options((route, request) => {
    const sample = current.sample;
    if (route.endsWith('/prompt')) {
      return { contextPageRef: sample.body.contextPage.pageRef, retrievalReceiptRef: sample.body.retrievalReceipt.receiptId,
        prompt: sample.body.contextPage.compactSummary, truncated: false };
    }
    if (route.includes('/graymatter-retrieval-receipts/')) return { receipt: sample.body.retrievalReceipt };
    if (route.endsWith('/compile') && request.taskIntent === sample.body.contextPage.taskIntent) return sample.body;
    if (route.endsWith('/recall') && request.query === task) return sample.body;
    throw Error('Unexpected fixture route or changed task');
  }, !native));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + (native ? '/' : '/graymatter/mcp');
  const call = async (name, args) => {
    const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } };
    const start = performance.now();
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
      body: JSON.stringify(request), redirect: 'error' });
    const wire = await res.text();
    const ms = performance.now() - start;
    const result = JSON.parse(wire).result;
    assert.ok(res.ok && result && !result.isError && (native || result.structuredContent.ok), 'MCP replay failed');
    return { result, ms, rpcBytes: Buffer.byteLength(wire) };
  };
  return { call, close: () => server.close() };
}

async function compare(sample, clients) {
  const runs = [[], []];
  const samples = [];
  for (let n = 0; n < warmup + repeats; n++) {
    for (const i of n % 2 ? [1, 0] : [0, 1]) {
      const run = sample.native ? await clients[i].call('get_context', { query: task })
        : await clients[i].call('context_compile', sample.args || { task });
      if (n < warmup) continue;
      runs[i].push(run.ms);
      if (samples[i]) assert.ok(JSON.stringify(samples[i].result) === JSON.stringify(run.result), 'Non-deterministic result');
      samples[i] = run;
    }
  }
  const [before, after] = samples.map((run, i) => measure(run, sample, runs[i]));
  const result = samples[1].result;
  const data = sample.native ? JSON.parse(result.content[0].text).recall : result.structuredContent.data;
  const receipt = sample.body.retrievalReceipt;
  assert.equal(data.graymatterPolicy.receiptId, receipt.receiptId);
  assert.equal(data.graymatterPolicy.answerPolicy, receipt.answerPolicy);
  assert.equal(data.graymatterPolicy.retrievalStatus, receipt.retrievalStatus);
  assert.equal(data.graymatterPolicy.recommendedAction, receipt.recommendedAction);
  if (!sample.native) {
    assert.ok(JSON.stringify(result.structuredContent) === result.content[0].text.split('\n').slice(1).join('\n'),
      'Text must be the same complete projection');
  }
  if (sample.blocked) {
    assert.ok(!data.graymatterPolicy.answerAllowed && !data.graymatterPolicy.caveatRequired);
    assert.equal(after.textRetention.wholeEvidence + after.textRetention.exactIDs, 0);
  } else {
    assert.ok(JSON.stringify(data.retrievalReceipt.coverage) === JSON.stringify(receipt.coverage), 'Coverage changed');
    assert.equal(data.retrievalReceipt.provenance.oldestSourceAt, receipt.provenance.oldestSourceAt);
    assert.equal(data.retrievalReceipt.provenance.newestSourceAt, receipt.provenance.newestSourceAt);
    assert.equal(data.retrievalReceipt.evaluator.enabled, receipt.evaluator.enabled);
    assert.equal(data.retrievalReceipt.evaluator.confidence, receipt.evaluator.confidence);
    assert.equal(data.contextPage.pageRef, sample.body.contextPage.pageRef);
    assert.ok(sample.body.contextPage.items.every(i =>
      data.contextPage.hydrationPointers.some(p => p.targetId === i.sourceId && p.pointerRef === 'ptr-' + i.itemRef)),
      'Incomplete hydration references');
    assert.equal(after.textRetention.exactIDs, sample.body.contextPage.items.length);
    assert.equal(after.textRetention.rules, sample.rules?.length || 0);
    assert.ok(after.textRetention.warnings && after.textRetention.coverageGap);
    if (sample.name !== 'pressure') {
      assert.equal(after.textRetention.wholeEvidence, sample.body.contextPage.items.length);
      if (!sample.native) assert.ok(data.contextPage.compactSummary === sample.body.contextPage.compactSummary,
        'Compiler output changed');
    } else {
      assert.ok(data.contextPage.omittedItemRefs.length && data.graymatterPolicy.caveatRequired);
      assert.ok(data.contextPage.compactSummary.includes('Latest IntegrationAccount rollout'));
    }
  }
  let receiptParity;
  if (!sample.native) {
    const reads = [];
    for (const c of clients) reads.push((await c.call('retrieval_receipt_get', { receiptId: receipt.receiptId })).result);
    receiptParity = JSON.stringify(reads[0]) === JSON.stringify(reads[1]);
    if (sample.blocked) {
      const read = reads[1].structuredContent.data;
      assert.equal(read.receipt.receiptId, receipt.receiptId);
      assert.ok(!read.graymatterPolicy.answerAllowed && !read.graymatterPolicy.caveatRequired && !read.receipt.items);
    } else assert.ok(receiptParity, 'Receipt readback changed');
  }
  const captured = sample.original && {
    structuredMatch: JSON.stringify(sample.original.structuredContent) === JSON.stringify(samples[0].result.structuredContent),
    textMatch: sample.original.content[0].text === samples[0].result.content[0].text
  };
  if (captured) assert.ok(captured.structuredMatch && captured.textMatch, 'Baseline did not reproduce the hosted app capture');
  return { name: sample.name, captured, receiptParity, before, after };
}

async function main() {
  const current = {};
  const results = [];
  const hosted = [], native = [];
  try {
    for (const dir of [base, candidate]) {
      hosted.push(await start(dir, false, current));
      native.push(await start(dir, true, current));
    }
    for (const sample of workloads()) {
      current.sample = sample;
      try {
        results.push(await compare(sample, sample.native ? native : hosted));
      } catch (error) {
        throw Error(sample.name + ' replay failed at ' + error.stack.split('\n').find(line => line.includes('at compare')) +
          ' — ' + error.message.slice(0, 140));
      }
    }
  } finally {
    for (const server of [...hosted, ...native]) server.close();
  }
  console.log(JSON.stringify({ runtime: process.version, platform: process.platform, arch: process.arch,
    tokenizer: 'js-tiktoken 1.0.21 o200k_base', warmup, repeats, results }, null, 2));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
