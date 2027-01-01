'use strict';

// One pagination contract for the shell helpers and MCP. The API owns tenant/ACL
// selection; this scanner never accepts an owner or tenant override.
function entriesOf(thor_payload) {
  if (Array.isArray(thor_payload)) return thor_payload;
  for (const thor_key of ['content', 'items', 'data', 'results', 'records', 'memoryEntries', 'entries']) {
    if (Array.isArray(thor_payload?.[thor_key])) return thor_payload[thor_key];
  }
  throw new Error('MemoryEntry returned an unrecognized list response');
}

async function scanMemoryEntries(thor_fetch, thor_options = {}) {
  const thor_pageSize = 100;
  const thor_maxPages = thor_options.maxPages ?? 100;
  const thor_maxMs = thor_options.maxMs ?? 60000;
  const thor_concurrency = thor_options.concurrency ?? 4;
  const thor_type = thor_options.type;
  if (thor_type !== undefined && !['configuration', 'preference', 'decision', 'todo', 'context', 'artifact'].includes(thor_type)) {
    throw new Error('Invalid MemoryEntry type filter');
  }
  const thor_filter = thor_type ? `&example=${encodeURIComponent(JSON.stringify({ type: thor_type }))}` : '';
  if (!Number.isInteger(thor_maxPages) || thor_maxPages < 1 || thor_maxPages > 1000
      || !Number.isFinite(thor_maxMs) || thor_maxMs < 1 || thor_maxMs > 300000
      || !Number.isInteger(thor_concurrency) || thor_concurrency < 1 || thor_concurrency > 4) {
    throw new Error('Invalid MemoryEntry scan budget');
  }
  const thor_started = Date.now();
  const thor_entries = new Map();
  const thor_coverage = {
    complete: false, pages: 0, scanned: 0, duplicates: 0, pageSize: thor_pageSize,
    maxPages: thor_maxPages, requestedPages: 0, concurrency: thor_concurrency,
    reason: 'page_budget', consistency: 'best_effort_paginated_read',
    ...(thor_type ? { requestedType: thor_type, serverFilterHonored: true } : {})
  };
  const deadline = thor_started + thor_maxMs;
  for await (const result of orderedPages(thor_fetch, thor_filter, thor_coverage, deadline)) {
    if (result.phase) {
      thor_coverage.reason = 'page_failed';
      thor_coverage.failure = pageFailure(result.error, result.page, result.phase);
      break;
    }
    const {payload: thor_payload, batch: thor_batch} = result;
    thor_coverage.pages += 1;
    if (thor_batch.length === 0) {
      thor_coverage.complete = true;
      thor_coverage.reason = 'end_of_list';
      break;
    }
    let thor_added = 0;
    for (const thor_entry of thor_batch) {
      // Older servers ignore example. Preserve their full scan and expose the
      // overfetch; callers still apply their existing invariant predicate.
      if (thor_type && thor_entry?.type !== thor_type) thor_coverage.serverFilterHonored = false;
      if (!thor_entry || typeof thor_entry.id !== 'string' || !thor_entry.id) {
        thor_coverage.reason = 'invalid_entry';
        return { entries: [...thor_entries.values()], coverage: { ...thor_coverage, scanned: thor_entries.size, durationMs: Date.now() - thor_started } };
      }
      if (thor_entries.has(thor_entry.id)) {
        thor_coverage.duplicates += 1;
        const prior = thor_entries.get(thor_entry.id);
        if (!isActiveMemory(prior)) continue;
        if (isActiveMemory(thor_entry) && Date.parse(prior.lastModifiedDate || prior.createdDate)
            > Date.parse(thor_entry.lastModifiedDate || thor_entry.createdDate)) continue;
      } else thor_added += 1;
      thor_entries.set(thor_entry.id, thor_entry);
    }
    if (thor_added === 0) {
      thor_coverage.reason = 'pagination_not_advancing';
      break;
    }
    // Do not infer completion from a short page: servers can cap size below 100.
    if (thor_payload?.last === true || thor_payload?.hasNext === false) {
      thor_coverage.complete = true;
      thor_coverage.reason = 'end_of_list';
      break;
    }
  }
  thor_coverage.scanned = thor_entries.size;
  thor_coverage.durationMs = Date.now() - thor_started;
  return { entries: [...thor_entries.values()], coverage: thor_coverage };
}

// A page GET can debit a read. Start the next group only when the last
// position in this one returned data, even if earlier slots have freed up.
// A short page can indicate a server-side cap, so drain before continuing.
async function* orderedPages(fetchPage, filter, coverage, deadline) {
  const { concurrency, maxPages, pageSize } = coverage;
  const pipeline = coverage.requestedType === 'decision';
  const active = new Map(), ready = new Map();
  const pending = [];
  let cursor = 0, stopBefore = maxPages, drain = false, denial;
  let previousFull = false, probeTail = false;

  async function read(page) {
    let phase = 'page_request';
    try {
      const payload = await fetchPage(
        `MemoryEntry?page=${page}&size=${pageSize}&sort=id,asc${filter}`);
      phase = 'page_response';
      const batch = entriesOf(payload);
      if (!batch.length || payload.last === true || payload.hasNext === false) {
        stopBefore = Math.min(stopBefore, page);
      }
      if (batch.length && batch.length < pageSize) drain = true;
      return { page, payload, batch };
    } catch (error) {
      stopBefore = Math.min(stopBefore, page);
      if ([401, 403].includes(error?.status)) denial = error;
      return { page, error, phase };
    }
  }

  try {
    while (cursor < maxPages) {
      if (!active.size) drain = false;
      if (!denial && !drain && (pipeline || !active.size)
          && (pending.length ? pending[0] : coverage.requestedPages) < stopBefore) {
        if (Date.now() >= deadline) {
          stopBefore = 0;
          coverage.reason = 'time_budget';
        } else {
          // A full page followed by a short one often signals the tail.
          // Verify it with a single read. Repeated short pages can instead
          // mean the service caps page size, so resume the normal window.
          const width = probeTail ? 1 : concurrency;
          while (active.size < width && !denial) {
            if (!pending.length) {
              const first = coverage.requestedPages;
              if (first >= stopBefore || active.has(first - 1)) break;
              const end = Math.min(maxPages, first + concurrency);
              for (let page = first; page < end; page++) pending.push(page);
              // Prioritize the boundary that gates the next group. An
              // empty boundary still requires every earlier page.
              if (pipeline && first && !probeTail && pending.length > 1) {
                pending.unshift(pending.pop());
              }
            }
            if (pending[0] >= stopBefore || pending[0] >= cursor + 2 * concurrency) break;
            const page = pending.shift();
            coverage.requestedPages++;
            active.set(page, read(page));
          }
        }
      }
      if (!active.size) break;
      const result = await Promise.race(active.values());
      active.delete(result.page);
      ready.set(result.page, result);
      while (ready.has(cursor)) {
        const next = ready.get(cursor);
        ready.delete(cursor++);
        // Throw here so a later denial in finally overrides a first-page
        // transport error. A throw in the consumer would mask that denial.
        if (next.phase && next.page === 0) throw next.error;
        probeTail = pipeline && previousFull && next.batch?.length < pageSize;
        previousFull = next.batch?.length === pageSize;
        yield next;
      }
    }
  } finally {
    // An ACL denial on any issued request overrides even an earlier end
    // marker, malformed response or partial result. Never leave reads running.
    await Promise.all(active.values());
    if (denial) throw denial;
  }
}

function pageFailure(error, page, phase) {
  const code = error?.payload?.code;
  const category = phase === 'page_response' ? 'invalid_page'
    : code === 'GRAYMATTER_EXECUTION_DEADLINE_EXHAUSTED' ? 'execution_deadline'
      : code === 'GRAYMATTER_REQUEST_TIMEOUT' ? 'request_timeout'
        : Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
          ? 'http_error' : 'transport_error';
  const failure = { page, phase, category };
  if (Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599) {
    failure.status = error.status;
  }
  // Never return upstream messages, bodies, endpoints, credentials, or traces.
  if (category === 'execution_deadline') {
    failure.executionLimits = {};
    for (const key of ['configuredTimeoutMs', 'remainingMs']) {
      const value = error?.payload?.executionLimits?.[key];
      if (Number.isFinite(value) && value >= 0) failure.executionLimits[key] = value;
    }
  }
  if (category === 'request_timeout' && Number.isFinite(error?.payload?.timeoutMs)
      && error.payload.timeoutMs > 0) failure.timeoutMs = error.payload.timeoutMs;
  return failure;
}

const inactive = new Set(['superseded', 'retracted', 'archived', 'obsolete', 'expired', 'deleted', 'trashed']);

function isActiveMemory(entry) {
  if (!entry || entry.trashed === true || entry.supersededByRef
      || inactive.has(String(entry.status || '').trim().toLowerCase())) return false;
  const tags = Array.isArray(entry.tags) ? entry.tags : [];
  return !tags.some(tag => inactive.has(String(tag?.name || tag).trim().toLowerCase().replace(/^status:/, '')));
}

// Preserve the server order and pagination positions. A lifecycle tombstone
// takes precedence over another version of that ID in the same window.
function activeWindow(entries, offset = 0, limit = entries.length) {
  const removed = new Set(entries.filter(row => row?.id && !isActiveMemory(row)).map(row => row.id));
  const seen = new Set();
  return entries.slice(0, offset + limit).filter((entry, index) => {
    if (!isActiveMemory(entry) || removed.has(entry.id) || seen.has(entry.id)) return false;
    if (entry.id) seen.add(entry.id);
    return index >= offset;
  });
}

const glue = new Set('a an and are as at be before by can do does for from how i in is it my of on or over should the their them they this to under use using via we what when where which with would'.split(' '));
function words(value) {
  const tokens = String(value).normalize('NFKC').replace(/(\p{Ll})(\p{Lu})(?=\p{Ll})/gu, '$1 $2')
    .toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  // English singular/plural variants. Leave acronyms, numbers and non-Latin
  // identifiers alone, and never rewrite the actual task sent to the API.
  return tokens.map(word => /^[a-z]{4,}[^sui]s$/.test(word) ? word.slice(0, -1) : word);
}

// Score only within the eligible scope. Rare whole terms distinguish an
// actual project identifier from common vocabulary and substring collisions.
function rankMemoryEntries(entries, query, preflight = false) {
  const terms = new Set(words(query).filter(word => !glue.has(word)));
  const frequency = new Map();
  const rows = entries.map(entry => {
    const tags = (Array.isArray(entry.tags) ? entry.tags : []).map(tag => String(tag?.name || tag)).sort();
    const body = [entry.title, entry.text, entry.content, entry.summary, entry.description].filter(Boolean);
    const hits = new Set(words([...body, ...tags].join(' ')).filter(term => terms.has(term)));
    for (const term of hits) frequency.set(term, (frequency.get(term) || 0) + 1);
    return { entry, hits, length: body.join(' ').length, key: body.length ? JSON.stringify([entry.sourceChannel, entry.source, entry.type, tags, body]) : entry.id };
  });
  for (const row of rows) {
    let score = 0;
    for (const hit of row.hits) score += 1 + Math.log((rows.length + 1) / (frequency.get(hit) + 1));
    row.score = Math.round(score * 100);
  }
  const date = e => Date.parse(e.lastModifiedDate || e.updatedAt || e.createdDate) || 0;
  rows.sort((a, b) => b.score - a.score || date(b.entry) - date(a.entry)
    || a.length - b.length || String(a.entry.id).localeCompare(String(b.entry.id)));
  const seen = new Set(), unique = [], repeated = [];
  // A single shared word in a longer question yields unrelated citations.
  // Preserve short lookups and every applicable preflight decision.
  const minimumHits = terms.size >= 4 ? 2 : 1;
  for (const {entry, hits, score, key} of rows) {
    if (!preflight && hits.size < minimumHits) continue;
    const result = preflight ? { ...entry, preflightScore: score } : entry;
    (seen.has(key) ? repeated : unique).push(result);
    seen.add(key);
  }
  // Preflight counts every distinct eligible ID, even when the text is
  // identical. A bounded preview cannot turn omitted decisions into clearance.
  return preflight ? unique.concat(repeated) : unique;
}

// Choose once per preflight. Hosts without the scoped contract keep their
// existing list route. A failed request never triggers another paid scan.
function useInvariantPages(connection, mode = process.env.GRAYMATTER_INVARIANT_READER || 'auto') {
  if (!['auto', 'scoped', 'legacy'].includes(mode)) throw new Error('Invalid GRAYMATTER_INVARIANT_READER mode');
  if (connection.profileMode === 'blend' || connection.lightPassword || connection.lightMode) return false;
  return mode === 'scoped' || (mode === 'auto' && connection.apiBase === 'https://api-0.valkyrlabs.com/v1');
}

async function scanInvariantPages(fetchPage, { workspace, sourceChannel, maxPages = 100, maxMs = 60000, statusReady = true }) {
  const size = 100;
  if (typeof workspace !== 'string' || !workspace.trim() || typeof sourceChannel !== 'string' || !sourceChannel.trim()
      || !Number.isInteger(maxPages) || maxPages < 1 || maxPages > 1000
      || !Number.isFinite(maxMs) || maxMs < 1 || maxMs > 300000) {
    throw new Error('Invalid invariant scope or scan budget');
  }
  const start = Date.now();
  const coverage = {
    reader: 'invariants', complete: false, pages: 0, requestedPages: 0, scanned: 0, duplicates: 0,
    pageSize: size, maxPages, concurrency: 1, requestedType: 'decision', reason: 'page_budget',
    consistency: 'best_effort_paginated_read',
  };
  const entries = new Map();
  let page = 0;
  if (!statusReady) coverage.reason = 'status_unavailable';
  while (statusReady && coverage.requestedPages < maxPages) {
    if (Date.now() - start >= maxMs) {
      coverage.reason = 'time_budget';
      break;
    }
    const params = new URLSearchParams({ workspace, sourceChannel, page: String(page), size: String(size) });
    let phase = 'page_request';
    try {
      coverage.requestedPages++;
      const result = await fetchPage('MemoryEntry/invariants?' + params);
      phase = 'page_response';
      if (!result || result.page !== page || result.size !== size
          || !Array.isArray(result.content) || result.content.length > size) {
        throw new Error('Invalid invariant page');
      }
      const next = result.nextPage;
      if (next != null && (!Number.isSafeInteger(next) || next <= page || (next + 1) * size > 2147483647)) {
        throw new Error('Invalid invariant continuation');
      }
      for (const entry of result.content) {
        if (typeof entry?.id !== 'string' || !entry.id.trim() || entry.id !== entry.id.trim()
            || entry.type !== 'decision' || typeof entry.text !== 'string'
            || (entry.sourceChannel != null && typeof entry.sourceChannel !== 'string')
            || (entry.tags != null && (!Array.isArray(entry.tags) || !entry.tags.every(tag => typeof tag === 'string')))) {
          throw new Error('Invalid invariant record');
        }
        if (!matchesInvariant(entry, sourceChannel, workspace.toLowerCase())) {
          throw new Error('Unexpected invariant scope or lifecycle');
        }
        if (entries.has(entry.id)) {
          coverage.duplicates++;
          throw new Error('Duplicate invariant record');
        }
        entries.set(entry.id, entry);
      }
      coverage.pages++;
      coverage.scanned = entries.size;
      // ACL and lifecycle filtering can empty a nonterminal window.
      if (next == null) {
        coverage.complete = true;
        coverage.reason = 'end_of_list';
        break;
      }
      page = next;
    } catch (error) {
      if ([401, 402, 403].includes(error?.status)) throw error;
      coverage.reason = [404, 405].includes(error?.status) ? 'reader_unavailable' : 'page_failed';
      coverage.failure = pageFailure(error, page, phase);
      break;
    }
  }
  coverage.durationMs = Date.now() - start;
  // Discard a broken prefix. The remaining pages could change lifecycle or ranking.
  return { entries: coverage.complete ? [...entries.values()] : [], coverage };
}

// Normalize legacy tags for eligibility, leaving evidence and ranking inputs intact.
function matchesInvariant(entry, sourceChannel, workspaceLower) {
  return isActiveMemory({ ...entry, tags: tagNames(entry) })
    && sourceMatchesInvariantScope(entry, sourceChannel, workspaceLower)
    && isBindingInvariantEntry(entry);
}

function filterInvariantEntries({ entries, coverage }, { sourceChannel, workspace, taskTerms }) {
  const workspaceLower = workspace.toLowerCase();
  // The scoped reader already verified every row before accepting each page.
  const eligible = coverage.reader === 'invariants' ? entries
    : entries.filter(entry => matchesInvariant(entry, sourceChannel, workspaceLower));
  return rankMemoryEntries(eligible, taskTerms.join(' '), true);
}

function sourceMatchesInvariantScope(entry, sourceChannel, workspaceLower) {
  const tags = tagNames(entry);
  const searchable = invariantSearchableText(entry);
  return entry.sourceChannel === sourceChannel
    || entry.sourceChannel === 'codex:workspace:GrayMatter'
    || tags.includes(workspaceLower)
    || searchable.includes(workspaceLower);
}

function isBindingInvariantEntry(entry) {
  if (entry.type !== 'decision') {
    return false;
  }
  const tags = tagNames(entry);
  const searchable = invariantSearchableText(entry);
  return [
    'invariant',
    'agent-policy',
    'mandatory-preflight',
    'fail-closed',
    'security',
    'rbac',
    'acl',
    'generated-code',
    'aspectj',
    'vaix',
    'vai',
    'testing',
    'thorapi',
    'valkyrai',
    'valoride',
    'graymatter'
  ].some((tag) => tags.includes(tag))
    || searchable.includes('invariant')
    || /^Rule:/u.test(String(entry.text || entry.content || ''));
}

function invariantSearchableText(entry) {
  return [
    entry.text,
    entry.content,
    entry.title,
    entry.summary,
    entry.description,
    entry.sourceChannel,
    typeof entry.metadata === 'string' ? entry.metadata : undefined,
    tagNames(entry).join(' ')
  ]
    .filter((value) => value !== undefined && value !== null)
    .map((value) => String(value))
    .join(' ')
    .toLowerCase();
}

function tagNames(entry) {
  return (Array.isArray(entry.tags) ? entry.tags : [])
    .map((tag) => {
      if (typeof tag === 'string') return tag;
      if (tag && typeof tag === 'object') return tag.name || tag.id || '';
      return '';
    })
    .flatMap(tag => String(tag).split(','))
    .map(tag => tag.trim().toLowerCase())
    .filter(Boolean);
}

module.exports = {
  scanMemoryEntries, entriesOf, isActiveMemory, activeWindow, rankMemoryEntries,
  useInvariantPages, scanInvariantPages, filterInvariantEntries,
};

if (require.main === module) {
  const { execFile } = require('node:child_process');
  const { promisify } = require('node:util');
  const thor_exec = promisify(execFile);
  const thor_path = require('node:path');
  const native = thor_path.join(__dirname, '..', '..', 'scripts', 'graymatter_api.sh');
  const thor_command = process.env.GRAYMATTER_API_COMMAND || native;
  const scoped = process.argv[2] === '--invariants' && useInvariantPages({
    apiBase: (process.env.VALKYR_API_BASE || (thor_command === native ? 'https://api-0.valkyrlabs.com/v1' : '')).replace(/\/+$/, ''),
    lightMode: process.env.GRAYMATTER_LIGHT_MODE === 'true',
    profileMode: process.env.GRAYMATTER_PROFILE_MODE,
  });
  const scan = scoped ? scanInvariantPages : scanMemoryEntries;
  scan(async thor_endpoint => {
    const thor_result = await thor_exec(thor_command, ['GET', `/${thor_endpoint}`], {
      encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 65000,
      env: { ...process.env, GRAYMATTER_SKIP_SELF_UPDATE: 'true', GRAYMATTER_SKIP_AUTO_REPLAY: 'true' }
    });
    return JSON.parse(thor_result.stdout);
  }, {
    maxPages: Number(process.env.GRAYMATTER_SCAN_MAX_PAGES || 100),
    maxMs: Number(process.env.GRAYMATTER_SCAN_MAX_MS || 60000),
    concurrency: Number(process.env.GRAYMATTER_SCAN_CONCURRENCY || 4),
    type: process.env.GRAYMATTER_SCAN_TYPE || undefined,
    workspace: process.argv[3],
    sourceChannel: process.argv[4],
    statusReady: process.argv[5] === 'ready',
  }).then(thor_result => process.stdout.write(`${JSON.stringify(thor_result)}\n`))
    .catch(() => { process.stderr.write('GrayMatter list scan failed; check authentication and API availability.\n'); process.exitCode = 1; });
}
