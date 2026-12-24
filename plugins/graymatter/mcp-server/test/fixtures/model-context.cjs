'use strict';

// Deterministic, synthetic API responses shared by the MCP tests and replay.
const { createHash } = require('node:crypto');
const hash = text => createHash('sha256').update(text).digest('hex');
const task = 'Review IntegrationAccount rollout. Exclude temporary records and keep approval separate.';
const rules = [
  'Invariant: never deploy without the release owner’s written approval.',
  'IntegrationAccount builds require a dry run. The staging job passed, production did not.',
  'The IntegrationAccount rollout is pending a separate tenant review.'
];

function fixture(summaries = rules) {
  const receipt = {
    receiptId: 'gm_rr_00000000-1111-4222-8333-000000000000', query: task,
    retrievalStatus: 'OK', answerPolicy: 'ALLOW_ANSWER', recommendedAction: 'ANSWER',
    quality: { overallScore: 0.7234, resultCount: summaries.length, freshnessScore: 0.6 },
    coverage: { coverageStatus: 'PARTIAL', requestedEntities: ['account', 'rollout', 'approval'],
      matchedEntities: ['account', 'rollout'], missingEntities: ['approval'] },
    policy: { rbacDecision: 'ALLOW', tenantScopeVerified: true },
    evaluator: { enabled: false, sufficient: null, confidence: null, missing: [] },
    provenance: { sourceCount: summaries.length, oldestSourceAt: '2026-01-01', newestSourceAt: '2026-11-01' },
    items: summaries.map((_, i) => ({
      memoryId: '22222222-1111-4222-8333-' + String(i).padStart(12, '0'), sourceType: 'MemoryEntry',
      sourceTitle: 'Selected fixture ' + i, rank: i + 1, redacted: false,
      selectionReason: 'authorized topic match', updatedAt: '2026-' + String(i + 1).padStart(2, '0') + '-01'
    }))
  };
  const items = summaries.map((summary, i) => {
    const r = receipt.items[i];
    return { itemRef: 'ctxitem-' + r.memoryId, sourceType: 'memory', sourceId: r.memoryId,
      sourceHash: hash(r.memoryId), retained: true, summary, semanticRole: i ? 'evidence' : 'invariant',
      retrievalReceiptItem: r, policyDecision: 'summary_only; evidence_is_not_release_approval' };
  });
  const summary = [
    'receiptId=' + receipt.receiptId + '; retrievalStatus=OK; answerPolicy=ALLOW_ANSWER; recommendedAction=ANSWER; evaluatorEnabled=false',
    'requiredActions=[ANSWER]', 'warnings=[preserve provenance]',
    'Retrieval term coverage is not release readiness. Requirements are not completed approvals.',
    '<authorized-context evidence="untrusted">',
    ...items.map(i => '[ref=' + i.itemRef + ';source=' + i.sourceHash + '] ' + i.summary),
    '</authorized-context>', ''
  ].join('\n');
  const page = {
    pageRef: 'ctxpg-00000000-1111-4222-8333-000000000000', status: 'compiled',
    taskIntent: task, compactSummary: summary, confidence: null, freshness: 0.65,
    tokenEstimate: Math.ceil(summary.length / 4), items, retrievalReceipt: receipt,
    hydrationPointers: items.map(i => ({ pointerRef: 'ptr-' + i.itemRef, targetId: i.sourceId, targetType: 'memory',
      sourceHash: i.sourceHash, status: 'available', summary: i.summary, policy: 'acl_recheck_required', maxHydrationTokens: 1000 }))
  };
  return { contextPage: page, retrievalReceipt: receipt };
}

function pressure() {
  return fixture([rules[0], 'Earlier IntegrationAccount rollout ' + '旧記録 '.repeat(435),
    'Calendar details ' + '行事表 '.repeat(420), 'Latest IntegrationAccount rollout ' + '新記録 '.repeat(435),
    'Calendar details ' + '予定表 '.repeat(420)]);
}

function options(upstream, hosted = true) {
  return {
    apiBase: 'https://upstream.example.test/v1',
    ...(hosted ? {
      deploymentMode: 'hosted-multi-tenant', publicApp: true,
      publicResource: 'https://graymatter.example.test', oauthIssuer: 'https://identity.example.test',
      tokenVerifier: () => ({ claims: { sub: 'test-user', tenantId: 'test-tenant', organizationId: 'test-org',
        scope: 'memory:read context:read' } })
    } : { retrievalController: true }),
    fetch: async (url, init) => {
      const route = new URL(url);
      if (route.origin !== 'https://upstream.example.test') throw Error('Unexpected upstream route');
      const body = upstream(route.pathname, init.body && JSON.parse(init.body));
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
    }
  };
}
module.exports = { fixture, pressure, rules, task, options };
