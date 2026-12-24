'use strict';

// Presentation only. Retrieval, source authorization, retention and budget
// accounting belong to the owning API. Never assemble evidence from a receipt.
const fields = (value, names) => Object.fromEntries(names
  .filter(name => value?.[name] !== undefined).map(name => [name, value[name]]));
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const ref = (value, limit = 128) => typeof value === 'string' && value.length > 0
  && value.length <= limit && !/[\s\p{Cc}]/u.test(value);
const list = value => Array.isArray(value) ? value : [];
const usable = policy => policy?.answerAllowed === true || policy?.caveatRequired === true;

function denied(value) {
  const acl = value?.policy;
  const policy = value?.graymatterPolicy;
  return (acl?.rbacDecision !== undefined && acl.rbacDecision !== 'ALLOW')
    || (acl?.tenantScopeVerified !== undefined && acl.tenantScopeVerified !== true)
    || value?.answerPolicy === 'DENY' || value?.retrievalStatus === 'ACCESS_DENIED'
    || value?.retrievalStatus === 'POLICY_REDACTED' || value?.redacted === true
    || policy?.disposition === 'do_not_answer_from_memory' || policy?.answerPolicy === 'DENY'
    || (policy?.answerAllowed === false && policy?.caveatRequired !== true);
}

function gatedMetadata(receipt, wrapper) {
  // Only release diagnostics from an explicitly authorized, non-conflict read.
  // Never include candidates, source titles, free text, or a withheld page.
  if (denied(receipt) || denied(wrapper) || receipt.policy?.rbacDecision !== 'ALLOW'
      || receipt.policy?.tenantScopeVerified !== true || receipt.retrievalStatus === 'CONFLICTING_CONTEXT') return {};
  return {
    quality: fields(receipt.quality, ['overallScore', 'resultCount']),
    coverage: fields(receipt.coverage, ['coverageStatus', 'missingEntities']),
    provenance: fields(receipt.provenance, ['sourceCount', 'oldestSourceAt', 'newestSourceAt']),
    evaluator: fields(receipt.evaluator, ['enabled', 'sufficient', 'confidence'])
  };
}

function receiptSummary(receipt) {
  const result = fields(receipt, ['receiptId', 'retrievalStatus', 'answerPolicy', 'recommendedAction',
    'freshness', 'confidence', 'resultCount']);
  if (receipt.quality) result.quality = fields(receipt.quality, ['overallScore', 'resultCount', 'freshnessScore']);
  if (receipt.coverage) result.coverage = typeof receipt.coverage === 'string' ? receipt.coverage
    : fields(receipt.coverage, ['coverageStatus', 'requestedEntities', 'matchedEntities', 'missingEntities']);
  if (receipt.provenance) result.provenance = fields(receipt.provenance, ['sourceCount', 'oldestSourceAt', 'newestSourceAt']);
  if (receipt.evaluator) result.evaluator = fields(receipt.evaluator, ['enabled', 'confidence', 'sufficient', 'missing']);
  if (receipt.policy) result.policy = fields(receipt.policy,
    ['rbacDecision', 'tenantScopeVerified', 'secureFieldRedactions', 'restrictedRecordsExcluded']);
  return result;
}

function withheld(policy, reason) {
  return {
    contextWithheld: true,
    graymatterPolicy: {
      ...policy, answerAllowed: false, caveatRequired: false, disposition: 'do_not_answer_from_memory',
      requiredActions: [...new Set([...list(policy?.requiredActions), reason])],
      warning: 'Context unavailable. Do not answer from this page. Recheck the authorized receipt and retry.'
    }
  };
}

function invalidPage(value, receipt) {
  const page = value.contextPage;
  const nested = page?.retrievalReceipt;
  return denied(value) || denied(page) || denied(nested)
    || (value.receipt && value.retrievalReceipt)
    || (value.answerPolicy && value.answerPolicy !== receipt?.answerPolicy)
    || (value.retrievalStatus && value.retrievalStatus !== receipt?.retrievalStatus)
    || (nested?.receiptId && nested.receiptId !== receipt?.receiptId)
    || (nested?.answerPolicy && nested.answerPolicy !== receipt?.answerPolicy)
    || (nested?.retrievalStatus && nested.retrievalStatus !== receipt?.retrievalStatus)
    || (nested?.recommendedAction && nested.recommendedAction !== receipt?.recommendedAction)
    || (value.retrievalReceiptRef && receipt?.receiptId && value.retrievalReceiptRef !== receipt.receiptId)
    || (value.contextPageRef && page?.pageRef && value.contextPageRef !== page.pageRef)
    || (page?.status && !/^(compiled|hydrated|recompressed|forked|pinned)$/i.test(page.status))
    || (page?.expiresAt && !(Date.parse(page.expiresAt) > Date.now()));
}

const constraint = /\b(?:invariant|must|never|only|cannot|can't|don't|not|no|without|forbid\w*|exclude\w*|require\w*|avoid|except|unless|constraint|prohibit\w*)\b/iu;
function terms(text) {
  return new Set(text.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu));
}
function overlap(subject, text) {
  let matches = 0;
  for (const word of terms(text)) if (subject.has(word)) matches++;
  return matches;
}

// Keep the task intact and give recent conversation a soft share of the
// requested window. Whole constraints and the newest turn outrank that share.
function conversationQuery({query, recentTurns, maxTokens = 4000}) {
  if (!Number.isInteger(maxTokens) || maxTokens < 128 || maxTokens > 16000) throw Error('Invalid maxTokens');
  if (!query.trim() || query.length > 12000 || (recentTurns !== undefined
      && (!Array.isArray(recentTurns) || recentTurns.length > 24))) throw Error('Invalid query or recentTurns');
  const subject = terms(query);
  const turns = [...new Set(list(recentTurns).map(turn => {
    if (typeof turn !== 'string' || turn.length > 4000) throw Error('Use whole turns of at most 4000 characters');
    return turn.trim();
  }).filter(Boolean).reverse())].reverse();
  if (!turns.length) return { query };
  const heading = query + '\n\nRecent conversation turns:\n';
  const candidates = turns.map((text, index) => ({
    text, index, required: index === turns.length - 1 || constraint.test(text),
    score: overlap(subject, text)
  })).sort((a, b) => b.required - a.required || b.score - a.score || b.index - a.index);
  const chosen = [];
  const softLimit = Math.min(50000, heading.length + Math.max(1000, maxTokens * 2));
  let length = heading.length;
  for (const turn of candidates) {
    const next = length + turn.text.length + String(chosen.length + 1).length + 3;
    if (!turn.required && next > softLimit) continue;
    if (next > 50000) throw Error('Required recent turns exceed 50000 characters. Supply a narrower conversation.');
    chosen.push(turn);
    length = next;
  }
  chosen.sort((a, b) => a.index - b.index);
  return { query: heading + chosen.map((turn, i) => (i + 1) + '. ' + turn.text).join('\n'),
    omittedTurns: turns.length - chosen.length };
}

function redacted(item) {
  return denied(item) || denied(item?.retrievalReceiptItem) || item?.retained === false
    || /^redacted$/i.test(item?.attributionStatus) || /^forgotten:/.test(item?.sourceId)
    || /governed_memory_deletion_redaction/i.test(item?.policyDecision);
}

// A pointer is a locator, not an authorization. No implicit source reads.
function pointers(page, items) {
  const seen = new Set();
  const result = [];
  for (const p of list(page.hydrationPointers)) {
    if (!ref(p?.pointerRef) || seen.has(p.pointerRef) || denied(p)
        || p.status !== 'available' || p.policy !== 'acl_recheck_required'
        || !items.some(item => item && p.targetId === item.sourceId
          && (item.sourceType !== 'memory' || p.targetType === 'memory')
          && (!item.sourceHash || !p.sourceHash || item.sourceHash === p.sourceHash))) continue;
    seen.add(p.pointerRef);
    result.push(fields(p, ['pointerRef', 'targetId', 'targetType', 'policy', 'maxHydrationTokens']));
    if (result.length === items.length) break;
  }
  return result;
}

// Keep an explicit identity table when pointers are absent, ambiguous or
// incomplete. Otherwise every source ID already has a locator and the exact
// item reference appears both on its evidence line and in that locator.
function sourceIndex(page, items) {
  const hydrationPointers = pointers(page, items);
  const fullyLinked = hydrationPointers.length === items.length && items.every(i =>
    page.compactSummary.includes('\n[ref=' + i.itemRef + ';source=')
      && hydrationPointers.some(p => p.pointerRef === 'ptr-' + i.itemRef
        && p.targetType === i.sourceType && p.targetId === i.sourceId));
  const result = { hydrationPointers };
  if (!fullyLinked) result.items = items.map(item => fields(item, ['itemRef', 'sourceId', 'sourceType']));
  if (hydrationPointers.length) {
    result.hydrationPolicy = 'acl_recheck_required';
    for (const p of hydrationPointers) delete p.policy;
  }
  return result;
}

// Only split the compiler's exact evidence format. Validate the entire block,
// not a substring that a stored memory could supply as an extra "source".
function evidenceBlock(summary, items) {
  const open = '<authorized-context evidence="untrusted">\n';
  const close = '</authorized-context>\n';
  const head = summary.indexOf(open) + open.length;
  if (head < open.length || !summary.endsWith(close)) return null;
  const lines = summary.slice(head, -close.length).split('\n');
  if (lines.pop() !== '' || lines.length !== items.length) return null;
  for (const [index, item] of items.entries()) {
    const line = lines[index];
    const prefix = '[ref=' + item.itemRef.replaceAll(']', '%5D') + ';source=';
    const hash = line.slice(prefix.length, prefix.length + 64);
    if (!/^[a-f0-9]{64}$/i.test(hash) || (item.sourceHash && hash !== item.sourceHash)
        || typeof item.summary !== 'string' || !item.summary
        || line !== prefix + hash + '] ' + item.summary) return null;
  }
  return { header: summary.slice(0, head), lines, close };
}

// Never cut an evidence line or regenerate the compiler's policy/warnings.
function fitEvidence(result, items, task, fits, {header, lines, close}) {
  const page = result.contextPage;
  const subject = terms(task);
  const ranked = [];
  for (const [index, item] of items.entries()) {
    const source = item.retrievalReceiptItem;
    ranked.push({ index, required: constraint.test(item.summary) || /invariant|constraint|rule/i.test(item.semanticRole),
      score: overlap(subject, item.summary),
      freshness: Date.parse(source?.updatedAt) || source?.freshnessScore || 0,
      relevance: item.relevanceScore || 0 });
  }
  ranked.sort((a, b) => b.required - a.required || b.score - a.score
    || b.freshness - a.freshness || b.relevance - a.relevance || a.index - b.index);
  const selected = new Set();
  const update = () => {
    page.compactSummary = header + lines.filter((_, i) => selected.has(i)).join('\n') + '\n' + close;
    page.omittedItemRefs = items.filter((_, i) => !selected.has(i)).map(i => i.itemRef);
  };
  result.graymatterPolicy = { ...result.graymatterPolicy, answerAllowed: false, caveatRequired: true,
    disposition: 'answer_with_caveat',
    requiredActions: [...result.graymatterPolicy.requiredActions, 'inspect_omitted_evidence_before_complete_answer'],
    warning: 'Some evidence was omitted for size. Cite included sources only and state the coverage gap.' };
  for (const row of ranked) {
    selected.add(row.index);
    update();
    if (fits()) continue;
    if (row.required) return false;
    selected.delete(row.index);
  }
  update();
  return selected.size > 0 && fits();
}

// The server budgets four code units per token. Give multibyte text extra
// room without shipping a provider vocabulary in the portable MCP server.
// For example, a BMP ideograph consumes 3 UTF-8 bytes plus 4 units of margin,
// an ASCII character 1. This is a sizing heuristic, never a billing measure.
function evidenceUnits(summary) {
  const utf8 = Buffer.byteLength(summary);
  return utf8 + 2 * (utf8 - summary.length);
}

// Null delegates legacy, summary-only responses and existing negative
// diagnostics to the original formatter. Only a governed compiled page can
// supply the model's evidence. Never fall back to candidate previews.
function compiled(response, minimized, task, maxBytes, tokenBudget) {
  const policy = minimized.graymatterPolicy;
  if (!usable(policy)) return null;
  const page = response.contextPage;
  const key = response.retrievalReceipt ? 'retrievalReceipt' : 'receipt';
  // Legacy compilers return the receipt fields and contextSummary together.
  const receipt = response[key] || response;
  const block = reason => withheld(policy, reason);
  if (invalidPage(response, receipt)) return block('verify_current_context_page');
  if (!page || (page.compactSummary == null && !Array.isArray(page.items))) return null;
  const items = list(page.items);
  const summary = page.compactSummary;
  if (!ref(page.pageRef) || !ref(receipt?.receiptId) || !items.length || items.length > 25
      || receipt.policy?.rbacDecision !== 'ALLOW' || receipt.policy?.tenantScopeVerified !== true
      || typeof summary !== 'string' || !summary.trim()
      || (page.taskIntent && page.taskIntent !== task)
      || (summary.startsWith('receiptId=') && !summary.startsWith('receiptId=' + receipt.receiptId
        + '; retrievalStatus=' + policy.retrievalStatus + '; answerPolicy=' + policy.answerPolicy
        + '; recommendedAction=' + policy.recommendedAction + ';'))
      || new Set(items.map(i => i?.itemRef)).size !== items.length
      || items.some(i => redacted(i) || !ref(i?.itemRef, 300) || !ref(i.sourceId, 256)
        || i.retained !== true || !ref(i.sourceType)
        || (i.sourceType === 'memory' && i.retrievalReceiptItem?.memoryId && i.sourceId !== i.retrievalReceiptItem.memoryId)
        || list(receipt.items).some(candidate => candidate?.redacted
          && (candidate.memoryId === i.sourceId || candidate.sourceId === i.sourceId)))) {
    return block('verify_retained_evidence');
  }
  const blockParts = evidenceBlock(summary, items);
  if (!blockParts) return block('verify_compiled_summary');
  const result = {
    graymatterPolicy: policy,
    [key]: fields(receiptSummary(minimized[key] || minimized), ['receiptId', 'quality', 'coverage', 'provenance',
      'policy', 'evaluator', 'confidence', 'freshness', 'resultCount']),
    contextPage: {
      ...fields(page, ['pageRef', 'status', 'tokenEstimate', 'confidence', 'freshness', 'expiresAt']),
      compactSummary: summary,
      ...sourceIndex(page, items)
    }
  };
  const coverage = result[key].coverage;
  // Do not allow the generic array/string preview to silently drop a gap.
  const metadata = [coverage?.missingEntities, coverage?.matchedEntities, coverage?.requestedEntities,
    result[key].evaluator?.missing];
  if (metadata.some(values => list(values).length > 25 || list(values).some(v => typeof v !== 'string' || v.length > 4000))) {
    return block('inspect_full_receipt_coverage');
  }
  // Policy and identifiers are mandatory. Charge them to the transport limit,
  // while the caller's budget applies to the compiled evidence and framing.
  const fits = () => evidenceUnits(result.contextPage.compactSummary) <= tokenBudget * 4 && bytes(result) <= maxBytes;
  if (!fits() && !fitEvidence(result, items, task, fits, blockParts)) {
    const failed = block('narrow_task_to_preserve_whole_evidence');
    if (bytes(result[key]) + bytes(failed) + 40 < maxBytes) failed[key] = result[key];
    return failed;
  }
  return result;
}

function conversationRecall(value, policyFor, omittedTurns) {
  const receipt = value.retrievalReceipt || value.receipt;
  const policy = receipt && policyFor(receipt, value);
  const page = value.contextPage;
  if (invalidPage(value, receipt) || (receipt && !usable(policy))
      || (!receipt && (value.retrievalReceiptRef || page?.retrievalReceipt || page?.items))
      || list(page?.items).some(redacted)) {
    return withheld(policy, 'verify_conversation_context');
  }
  const result = fields(value, ['recipe', 'mode', 'contextPageRef', 'retrievalReceiptRef', 'answerPolicy',
    'planRef', 'trajectoryRef', 'warnings']);
  result.contextPageRef ??= page?.pageRef || page?.id;
  if (receipt) {
    result.retrievalReceiptRef ??= receipt.receiptId;
    result.retrievalReceipt = receiptSummary(receipt);
    result.graymatterPolicy = policy;
  }
  if (page) result.contextPage = {
    ...fields(page, ['pageRef', 'status', 'freshness', 'confidence', 'createdAt', 'expiresAt']),
    items: list(page.items).map(i => fields(i, ['itemRef', 'sourceId', 'sourceType'])),
    hydrationPointers: pointers(page, list(page.items))
  };
  if (omittedTurns) result.omittedTurns = omittedTurns;
  return result;
}

function checkedPrompt(recall, projection) {
  if (denied(projection) || projection?.contextPageRef !== recall.contextPageRef
      || (projection.answerPolicy && projection.answerPolicy !== recall.graymatterPolicy?.answerPolicy)
      || (projection.retrievalStatus && projection.retrievalStatus !== recall.graymatterPolicy?.retrievalStatus)
      || (recall.retrievalReceiptRef && projection.retrievalReceiptRef !== recall.retrievalReceiptRef)
      || typeof projection.prompt !== 'string' || !projection.prompt.trim()) {
    throw Error('No usable prompt bound to this ContextPage and retrieval receipt.');
  }
  return fields(projection, ['contextPageRef', 'retrievalReceiptRef', 'surface', 'compilerVersion',
    'prompt', 'promptHash', 'contextHash', 'lineageHash', 'taskHash', 'tokenEstimate', 'effectiveTokenBudget',
    'framingTokenEstimate', 'contextTokenEstimate', 'truncated', 'successCriteria', 'policyFlags', 'sourceHashes',
    'includedItemRefs', 'omittedItemRefs', 'warnings']);
}

function hydrationRequest(args) {
  const { pointerRefs, maxTokens, maxItems } = args;
  if (maxTokens !== undefined && (!Number.isInteger(maxTokens) || maxTokens < 256 || maxTokens > 16000)) {
    throw Error('maxTokens must be between 256 and 16000.');
  }
  if (maxItems !== undefined && (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > 25)) {
    throw Error('maxItems must be between 1 and 25.');
  }
  const request = fields(args, ['contextPageRef', 'maxItems', 'maxTokens', 'traceId', 'reason']);
  if (pointerRefs !== undefined) {
    // An empty array means "all" upstream. Never broaden an explicit selection.
    if (!list(pointerRefs).length || pointerRefs.length > 128 || pointerRefs.some(p => !ref(p))) {
      throw Error('Provide one or more exact pointer references.');
    }
    request.pointerRefs = [...new Set(pointerRefs)];
    request.maxItems = Math.min(maxItems ?? 10, request.pointerRefs.length);
  }
  return request;
}

function selectedHydration(value, request, policyFor) {
  const page = value.contextPage;
  const receipt = value.retrievalReceipt || value.receipt;
  const policy = receipt && policyFor(receipt, value);
  if (invalidPage(value, receipt) || (receipt && !usable(policy))) return withheld(policy, 'verify_hydration_policy');
  if (!page) return value.accepted === true ? { accepted: true } : withheld(policy, 'verify_hydration_receipt');
  const event = value.traversalEvent;
  let proof;
  try { proof = JSON.parse(event?.metadataJson); } catch { /* fail closed below */ }
  const checked = list(proof?.pointerRefs);
  const requested = new Set(request.pointerRefs || checked);
  if (!receipt || receipt.policy?.rbacDecision !== 'ALLOW' || receipt.policy?.tenantScopeVerified !== true
      || (request.contextPageRef !== page.pageRef && request.contextPageRef !== page.id)
      || page.status !== 'hydrated'
      || !ref(event?.receiptRef) || !checked.length || checked.length > (request.maxItems ?? 10)
      || checked.some(p => !ref(p) || !requested.has(p))) return withheld(policy, 'verify_hydration_receipt');
  const deniedRefs = new Set([...list(proof.deniedPointerRefs), ...list(proof.missingPointerRefs), ...list(proof.stalePointerRefs)]);
  const selected = list(page.hydrationPointers).filter(p => p?.status === 'hydrated' && !denied(p)
    && checked.includes(p.pointerRef) && !deniedRefs.has(p.pointerRef)
    && list(proof.hydratedPointerRefs).includes(p.pointerRef) && typeof p.summary === 'string' && p.summary.trim()
    && list(page.items).some(item => !redacted(item) && item.hydrated === true && item.sourceId === p.targetId
      && (!item.sourceHash || !p.sourceHash || item.sourceHash === p.sourceHash)));
  if (!selected.length || new Set(selected.map(p => p.pointerRef)).size !== selected.length
      || (page.policy?.startsWith?.('typed_path_endpoints/') && selected.length !== 2)
      || selected.reduce((n, p) => n + evidenceUnits(p.summary), 0) > (request.maxTokens || 4000) * 4) {
    return withheld(policy, 'no_current_authorized_hydration');
  }
  return {
    graymatterPolicy: policy, retrievalReceipt: receiptSummary(receipt),
    traversalEvent: { receiptRef: event.receiptRef },
    contextPage: {
      pageRef: page.pageRef, status: page.status,
      hydrationPointers: selected.map(p => fields(p, ['pointerRef', 'targetId', 'targetType', 'status', 'summary'])),
      unfulfilledPointerRefs: [...requested].filter(id => !selected.some(p => p.pointerRef === id))
    }
  };
}

module.exports = { compiled, conversationQuery, conversationRecall, checkedPrompt, denied,
  gatedMetadata, hydrationRequest, selectedHydration };
