'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Readable } = require('node:stream');
const { EventEmitter } = require('node:events');
const { createGrayMatterMcpServer } = require('../index.js');
const model = require('../lib/model-context.cjs');
const { fixture, pressure, rules, task, options } = require('./fixtures/model-context.cjs');

function client(upstream, hosted = true) {
  const server = createGrayMatterMcpServer(options(upstream, hosted));
  const handle = server.listeners('request')[0];
  return async (name, args) => {
    const raw = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const req = Object.assign(Readable.from([Buffer.from(raw)]), {
      method: 'POST', url: hosted ? '/graymatter/mcp' : '/',
      headers: { authorization: 'Bearer test', 'content-type': 'application/json' }
    });
    const res = new EventEmitter();
    res.writeHead = status => { res.statusCode = status; };
    res.end = body => { res.body = body; res.emit('finish'); };
    await handle(req, res);
    assert.equal(res.statusCode, 200);
    const { result, error } = JSON.parse(res.body);
    if (error) throw Error(error.message);
    const text = result.content[0].text;
    if (!hosted) return JSON.parse(text);
    assert.equal(result.structuredContent.ok, true, text.slice(0, 200));
    assert.ok(Buffer.byteLength(text) <= 16384);
    assert.deepEqual(JSON.parse(text.slice(text.indexOf('\n') + 1)), result.structuredContent);
    return result.structuredContent.data;
  };
}

test('compiled context carries one whole copy of each retained rule and keeps the receipt independently readable', async () => {
  const original = fixture();
  const { retrievalReceipt: receipt, contextPage: page } = original;
  page.application = { privateContents: 'forbidden' };
  page.hydrationPointers[0].summary = 'forbidden';
  page.hydrationPointers[1].status = 'stale';
  page.hydrationPointers[2].targetId = 'forbidden';
  original.selectedItems = [{ summary: 'forbidden' }];
  const requests = [];
  const call = client((path, body) => {
    requests.push({path, body});
    return path.endsWith('/compile') ? original : { receipt };
  });
  const compiled = await call('context_compile', { task, includeRatings: false });
  assert.deepEqual(requests[0].body, { taskIntent: task, includeRatings: false, includeProcedures: true, tokenBudget: 4000 });
  assert.equal(requests.length, 1);
  assert.equal(compiled.contextPage.pageRef, page.pageRef);
  assert.equal(compiled.contextPage.compactSummary, page.compactSummary);
  assert.deepEqual(compiled.contextPage.items.map(i => i.sourceId), receipt.items.map(i => i.memoryId));
  assert.deepEqual(compiled.contextPage.hydrationPointers.map(p => p.targetId), [page.items[0].sourceId]);
  assert.doesNotMatch(JSON.stringify(compiled), /forbidden|retrievalReceiptItem|selectionReason|sourceTitle/);
  for (const text of rules) assert.equal(JSON.stringify(compiled).split(text).length, 2);
  const read = await call('retrieval_receipt_get', { receiptId: compiled.retrievalReceipt.receiptId });
  assert.ok(requests[1].path.endsWith('/' + receipt.receiptId));
  assert.deepEqual(read.receipt.items, receipt.items);
  for (const key of ['quality', 'coverage', 'provenance', 'evaluator', 'policy']) {
    assert.deepEqual(compiled.retrievalReceipt[key], read.receipt[key]);
  }
  assert.deepEqual(compiled.graymatterPolicy, read.receipt.graymatterPolicy);
  assert.equal(compiled.contextPage.confidence, null);
});

test('whole summary can exceed 4000 characters and preserves a final negation and the closing fence', async () => {
  const original = fixture([rules[0], 'The rollout ' + '🏁'.repeat(2000) + ' has NOT been approved.']);
  const result = await client(() => original)('context_compile', { task, tokenBudget: 8000 });
  assert.equal(result.contextPage.compactSummary, original.contextPage.compactSummary);
  assert.equal(result.contextPage.omittedItemRefs, undefined);
  assert.equal(result.contextPage.items, undefined);
  assert.equal(result.contextPage.hydrationPolicy, 'acl_recheck_required');
  assert.deepEqual(result.contextPage.hydrationPointers.map(p => p.targetId), original.contextPage.items.map(i => i.sourceId));
  const blocked = await client(() => original)('context_compile', { task, tokenBudget: 1600 });
  assert.equal(blocked.contextWithheld, true);
  assert.equal(blocked.graymatterPolicy.caveatRequired, false);
  assert.deepEqual(blocked.retrievalReceipt.coverage.missingEntities, ['approval']);
});

test('UTF-8 pressure retains constraints and newest relevant evidence before distractors, marking every omission', async () => {
  const original = pressure();
  const data = await client(() => original)('context_compile', { task });
  const page = data.contextPage;
  assert.ok(page.compactSummary.includes(rules[0]));
  assert.ok(page.compactSummary.includes(original.contextPage.items[3].summary));
  assert.ok(page.compactSummary.includes('warnings=[preserve provenance]'));
  assert.ok(page.omittedItemRefs.length);
  for (const item of original.contextPage.items) {
    assert.equal(page.compactSummary.includes(item.summary), !page.omittedItemRefs.includes(item.itemRef));
  }
  assert.equal(data.graymatterPolicy.answerAllowed, false);
  assert.equal(data.graymatterPolicy.caveatRequired, true);
  assert.deepEqual(data.retrievalReceipt.coverage.missingEntities, ['approval']);
});

test('a tighter evidence budget keeps the newest topic match and complete invariant while exposing omitted refs', async () => {
  const original = pressure();
  const call = client(() => original);
  const page = (await call('context_compile', { task, tokenBudget: 3000 })).contextPage;
  assert.ok(page.compactSummary.includes(rules[0]));
  assert.ok(page.compactSummary.includes('Latest IntegrationAccount'));
  assert.ok(!page.compactSummary.includes('Earlier IntegrationAccount'));
  assert.ok(!page.compactSummary.includes('Calendar details'));
  assert.equal(page.omittedItemRefs.length, 3);
  assert.deepEqual(page.hydrationPointers.map(p => p.targetId), original.contextPage.items.map(i => i.sourceId));
});

test('failed, expired, unbound, redacted and unrepresentable pages cannot fall back to candidate previews', async () => {
  for (const change of [
    p => { p.status = 'failed'; }, p => { p.expiresAt = '2000-01-01'; },
    p => { p.retrievalReceipt = { receiptId: 'different' }; }, p => { p.items[1].retained = false; },
    p => { p.retrievalReceipt.policy.tenantScopeVerified = null; },
    p => { p.compactSummary = p.compactSummary.replace('ALLOW_ANSWER', 'DENY'); },
    p => { p.compactSummary = p.compactSummary.replace('</authorized-context>', 'extra source\n</authorized-context>'); },
    p => { p.items[1].sourceId = 'different'; }, p => { p.items[0].summary = 'unrelated'; },
    p => { p.items[0].retrievalReceiptItem.redacted = true; }, p => { p.items[0].attributionStatus = 'redacted'; },
    p => { p.compactSummary = 'must preserve ' + '本'.repeat(6000); },
    p => { p.retrievalReceipt.coverage.missingEntities = Array(26).fill('critical'); }
  ]) {
    const original = fixture();
    change(original.contextPage);
    const result = await client(() => original)('context_compile', { task });
    assert.equal(result.contextPage, undefined);
    assert.equal(result.graymatterPolicy.answerAllowed, false);
    assert.equal(result.graymatterPolicy.caveatRequired, false);
    assert.equal(result.graymatterPolicy.receiptId, original.retrievalReceipt.receiptId);
    assert.doesNotMatch(JSON.stringify(result), /release owner|Selected fixture|本/);
  }
});

test('negative retrieval and contradictory ACL decisions withhold all source bodies on compile and readback', async () => {
  for (const patch of [
    { retrievalStatus: 'LOW_CONFIDENCE', answerPolicy: 'REQUIRE_RETRY', recommendedAction: 'RETRY' },
    { answerPolicy: 'DO_NOT_ANSWER_CONFIDENTLY' }, { retrievalStatus: 'STALE_CONTEXT' },
    { answerPolicy: 'DENY' }, { policy: { rbacDecision: 'DENY', tenantScopeVerified: true } },
    { policy: { rbacDecision: 'ALLOW', tenantScopeVerified: false } },
    { graymatterPolicy: { answerAllowed: false, caveatRequired: false } }
  ]) {
    const source = fixture();
    const receipt = Object.assign(source.retrievalReceipt, patch);
    const call = client(path => path.endsWith('/compile') ? source : { receipt });
    const result = await call('context_compile', { task });
    const read = await call('retrieval_receipt_get', { receiptId: receipt.receiptId });
    for (const data of [result, read]) {
      assert.equal(data.graymatterPolicy.answerAllowed, false);
      assert.equal(data.graymatterPolicy.caveatRequired, false);
      assert.equal(data.graymatterPolicy.receiptId, receipt.receiptId);
      assert.ok(data.graymatterPolicy.warning);
      assert.doesNotMatch(JSON.stringify(data), /ctxitem-|memoryId|Selected fixture|release owner|contextPage/);
    }
    if (patch.retrievalStatus === 'LOW_CONFIDENCE') {
      assert.deepEqual(result.retrievalReceipt.coverage.missingEntities, ['approval']);
      assert.equal(result.retrievalReceipt.evaluator.enabled, false);
    }
  }
});

test('native query preserves the exact task, whole constraints, newest turn, relevance and chronological order', () => {
  const query = 'IntegrationAccount?';
  const recentTurns = [rules[0], 'Account details', 'Account details', 'z'.repeat(4000), 'latest change'];
  const selected = model.conversationQuery({ query, recentTurns, maxTokens: 500 });
  assert.equal(selected.query, query + '\n\nRecent conversation turns:\n1. ' + rules[0] + '\n2. Account details\n3. latest change');
  assert.equal(selected.omittedTurns, 1);
  assert.equal(model.conversationQuery({ query, recentTurns, maxTokens: 4000 }).omittedTurns, 0);
  assert.throws(() => model.conversationQuery({ query, recentTurns: Array.from({length: 20},
    (_, i) => 'must retain ' + i + 'z'.repeat(3900)) }), /narrower/);
});

test('native get_context binds a single prompt to its recall and never asks for a blocked page', async () => {
  const source = fixture();
  const { contextPage: page, retrievalReceipt: receipt } = source;
  const calls = [];
  const prompt = { contextPageRef: page.pageRef, retrievalReceiptRef: receipt.receiptId, prompt: page.compactSummary };
  const call = client((path, body) => {
    calls.push(body);
    return path.endsWith('/prompt') ? prompt : source;
  }, false);
  const args = { query: task, recentTurns: ['first', 'first', 'latest'], asOf: '2026-01-01T00:00:00Z',
    maxTokens: 2000, budgets: { maxResults: 6 } };
  const result = await call('get_context', args);
  assert.equal(calls[0].query, calls[1].task);
  assert.equal(calls[0].asOf, args.asOf);
  assert.deepEqual(calls[0].budgets, args.budgets);
  assert.equal(calls[1].maxTokens, 2000);
  assert.equal(result.promptProjection.prompt, page.compactSummary);
  assert.equal(result.recall.retrievalReceiptRef, receipt.receiptId);
  assert.doesNotMatch(JSON.stringify(result.recall), /release owner|selectionReason/);
  prompt.retrievalReceiptRef = 'wrong-receipt';
  await assert.rejects(call('get_context', args), /No usable prompt/);
  receipt.retrievalStatus = 'LOW_CONFIDENCE';
  const withheld = await call('get_context', args);
  assert.equal(calls.length, 5);
  assert.equal(withheld.recall.contextWithheld, true);
  assert.doesNotMatch(JSON.stringify(withheld), /release owner|Selected fixture/);
});

test('controller hydration includes only requested sources checked in this event, with server budget and ACL enforcement', async () => {
  const source = fixture();
  const page = source.contextPage;
  page.status = 'hydrated';
  for (const item of page.items) item.hydrated = true;
  for (const p of page.hydrationPointers) p.status = 'hydrated';
  const [selected, denied] = page.hydrationPointers.map(p => p.pointerRef);
  const proof = { pointerRefs: [selected, denied], hydratedPointerRefs: [selected], deniedPointerRefs: [denied] };
  const requests = [];
  const call = client((path, body) => {
    requests.push(body);
    return { ...source, traversalEvent: { receiptRef: 'event-1', metadataJson: JSON.stringify(proof) } };
  }, false);
  const args = { contextPageRef: page.pageRef, pointerRefs: [selected, denied, selected], maxTokens: 800 };
  const result = await call('graymatter_context_hydrate', args);
  assert.deepEqual(requests[0], { contextPageRef: page.pageRef, pointerRefs: [selected, denied], maxTokens: 800, maxItems: 2 });
  assert.deepEqual(result.contextPage.hydrationPointers.map(p => p.summary), [rules[0]]);
  assert.deepEqual(result.contextPage.unfulfilledPointerRefs, [denied]);
  assert.doesNotMatch(JSON.stringify(result), /staging job|pending a separate|Selected fixture/);
  proof.stalePointerRefs = [selected];
  assert.equal((await call('graymatter_context_hydrate', args)).contextWithheld, true);
  await assert.rejects(call('graymatter_context_hydrate', { ...args, pointerRefs: [] }), /exact pointer/);
  assert.equal(requests.length, 2);
});
