'use strict';

// One portable record/content contract; authorization remains on the connected API.
const contract = require('./api-content-v1.json');
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const argument = message => Object.assign(new Error(message), { name: 'PublicArgumentError', statusCode: 400 });
const failure = (status, code) => Object.assign(new Error('The connected API operation could not be completed.'), {
  name: 'ApiRequestError', status, payload: { code }
});
const integer = (value, fallback, min, max) => {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw argument('Invalid bounded content window.');
  return value;
};
const secretKeys = new Set(['authorization', 'password', 'passcode', 'token', 'accesstoken', 'refreshtoken', 'sessiontoken', 'jwtsession', 'xsrftoken', 'secret', 'clientsecret', 'privatekey', 'apikey', 'accesskey', 'credential', 'credentialblob', 'cookie', 'setcookie', 'valkyrauth']);
const normalized = key => key.replace(/[-_\s]/g, '').toLowerCase();
const properties = { maxBytes: { type: 'integer', minimum: 256, maximum: 8192, default: 4096 } };
const entity = { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,127}$' };
const id = { type: 'string', minLength: 1, maxLength: 128 };
const body = { type: 'object', description: 'Record fields for this specifically requested create or update; ownership and credentials are not accepted.' };
const schema = (extra, required) => ({ type: 'object', properties: { ...extra, ...properties }, required, additionalProperties: false });
const annotations = read => ({ readOnlyHint: read, destructiveHint: !read, openWorldHint: true, idempotentHint: read });
const descriptors = [
  { name: 'api_content_read', title: 'Read connected API content', description: 'Read a bounded window from an advertised GET on the connected API under the signed-in account. API permissions remain authoritative; custom schemas require that connected running service.',
    inputSchema: schema({ path: { type: 'string', minLength: 1, maxLength: 2048, description: 'API-base-relative path from the connected service API docs, not a URL.' }, offset: { type: 'integer', minimum: 0, maximum: 16777216 } }, ['path']), annotations: annotations(true), invoking: 'Reading connected API', invoked: 'API content ready' },
  { name: 'api_record_create', title: 'Create connected API record', description: 'Create a record through an advertised collection POST on the connected API under the signed-in account. No action routes or lifecycle execution; the response requires record readback.',
    inputSchema: schema({ entityType: entity, body }, ['entityType', 'body']), annotations: { ...annotations(false), destructiveHint: false }, invoking: 'Creating API record', invoked: 'API create response received' },
  { name: 'api_record_update', title: 'Update connected API record', description: 'Update an identified record through an advertised PUT or PATCH on the connected API under the signed-in account. No action routes or lifecycle execution; the response requires record readback.',
    inputSchema: schema({ entityType: entity, id, method: { type: 'string', enum: ['PATCH', 'PUT'], default: 'PATCH' }, body }, ['entityType', 'id', 'body']), annotations: annotations(false), invoking: 'Updating API record', invoked: 'API update response received' }
];

function pathFor(base, input) {
  if (typeof input !== 'string' || !input || input.length > 2048 || /[\s\\#\u0000-\u001f]/u.test(input)
      || input.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(input)) throw argument('Use an API-base-relative path, without a destination override.');
  const endpoint = input.replace(/^\//, '');
  const rawPath = endpoint.split('?')[0];
  for (const segment of rawPath.split('/')) {
    let decoded = segment;
    for (let n = 0; n < 4; n++) {
      try { const next = decodeURIComponent(decoded); if (next === decoded) break; decoded = next; }
      catch { throw argument('Invalid path encoding.'); }
    }
    if (decoded === '.' || decoded === '..' || /[\\/\u0000-\u001f]/u.test(decoded)) throw argument('Path traversal is not supported.');
  }
  const destination = new URL(endpoint, base + '/');
  if (destination.origin !== new URL(base).origin || !destination.pathname.startsWith(new URL(base).pathname.replace(/\/$/, '') + '/')) throw argument('The path must remain inside the connected API base.');
  for (const key of destination.searchParams.keys()) if (secretKeys.has(normalized(key))) throw argument('Credential parameters are not accepted.');
  return endpoint;
}

function prepare(name, args, base) {
  const descriptor = descriptors.find(d => d.name === name);
  if (!descriptor || !object(args) || Object.keys(args).some(k => !Object.hasOwn(descriptor.inputSchema.properties, k))) throw argument('Unsupported API content arguments.');
  const maxBytes = integer(args.maxBytes, 4096, 256, 8192);
  if (name === 'api_content_read') return { name, method: 'GET', endpoint: pathFor(base, args.path), maxBytes, offset: integer(args.offset, 0, 0, 16777216) };
  if (typeof args.entityType !== 'string' || !/^[A-Za-z][A-Za-z0-9_]{0,127}$/.test(args.entityType) || !object(args.body)) throw argument('An advertised record type and object body are required.');
  if (Buffer.byteLength(JSON.stringify(args.body)) > contract.limits.maxWriteBytes) throw argument('Record body exceeds 64 KiB.');
  const check = (value, depth = 0) => { if (!object(value) && !Array.isArray(value)) return;
    if (depth > 64) throw argument('Record body nesting exceeds the supported limit.');
    for (const [key, nested] of Object.entries(value)) {
    const field = normalized(key);
    if (secretKeys.has(field) || ['ownerid', 'tenantid', 'organizationid', 'userid', 'roles', 'permissions', 'acl', 'acls', 'securitycreatedbyid', 'securitylastmodifiedbyid', 'lastmodifiedbyid', 'securityacl', 'aclentries', 'createddate', 'lastmodifieddate', 'lastaccesseddate'].includes(field)) throw argument('Credential, identity, ownership and audit overrides are not accepted.');
    // Record edits do not authorize lifecycle transitions or approval actions.
    if (['enabled', 'active', 'isactive', 'isenabled', 'execute', 'activate', 'publish', 'deploy', 'bypassapproval'].includes(field)
        || (['status', 'state', 'phase'].includes(field) && typeof nested === 'string' && /^(ACTIVE|ENABLED|RUNNING|PUBLISHED|DEPLOYED|APPROVED)$/i.test(nested.trim()))) throw argument('Lifecycle execution, activation, publishing and approval changes are not part of this record capability.');
    check(nested, depth + 1);
  } };
  check(args.body);
  if (name === 'api_record_create') return { name, method: 'POST', endpoint: args.entityType, body: args.body, entity: args.entityType, maxBytes, offset: 0 };
  if (typeof args.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(args.id) || !['PATCH', 'PUT'].includes(args.method || 'PATCH')) throw argument('An exact record ID and PUT or PATCH update are required.');
  if (args.body.id !== undefined && args.body.id !== args.id) throw argument('The body ID must match the selected record.');
  return { name, method: args.method || 'PATCH', endpoint: args.entityType + '/' + encodeURIComponent(args.id), id: args.id, entity: args.entityType, body: args.body, maxBytes, offset: 0 };
}

async function boundedRead(response, destination, maximum) {
  if (response.redirected || response.status >= 300 && response.status < 400) throw failure(502, 'REDIRECT_NOT_ALLOWED');
  if (response.url && new URL(response.url).href !== new URL(destination).href) throw failure(502, 'DESTINATION_CHANGED');
  const declared = Number(response.headers.get('content-length'));
  if (declared > maximum) { await response.body?.cancel(); throw failure(502, 'API_RESPONSE_TOO_LARGE'); }
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks = []; let bytes = 0;
  try { while (true) { const next = await reader.read(); if (next.done) break; bytes += next.value.length;
    if (bytes > maximum) throw failure(502, 'API_RESPONSE_TOO_LARGE'); chunks.push(Buffer.from(next.value));
  } } catch (error) { await reader.cancel().catch(() => {}); throw error; } finally { reader.releaseLock(); }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

function advertisedPath(spec, endpoint, base) {
  const actual = new URL(endpoint, base + '/').pathname;
  const basePath = new URL(base).pathname.replace(/\/$/, '');
  return Object.entries(spec.paths).find(([path]) => {
    const resolved = path.startsWith(basePath + '/') ? path : basePath + '/' + path.replace(/^\//, '');
    const parts = resolved.split('/'), candidate = actual.split('/');
    return parts.length === candidate.length && parts.every((p, n) => /^\{[^{}]+\}$/.test(p) ? Boolean(candidate[n]) : p === candidate[n]);
  });
}

function recordOperation(spec, plan) {
  const collection = spec.paths['/' + plan.entity];
  const record = spec.paths['/' + plan.entity + '/{id}'];
  // Use the generated record surface, not a generic POST/action invoker.
  const reference = operation => operation?.requestBody?.content?.['application/json']?.schema?.$ref;
  const matches = operation => reference(operation)?.split('/').at(-1) === plan.entity;
  if (!object(spec.components?.schemas?.[plan.entity]) || spec.components.schemas[plan.entity]['x-thorapi-nonCrud'] === true) throw argument('This is not an advertised record model.');
  if (plan.method === 'POST') { if (!matches(collection?.post)) throw argument('No advertised record-create POST exists for this type.'); return; }
  const verb = plan.method.toLowerCase();
  if (matches(record?.[verb])) return;
  if (matches(collection?.[verb])) { plan.endpoint = plan.entity; plan.body = { ...plan.body, id: plan.id }; return; }
  throw argument('No advertised record update exists for this type and method.');
}

function redact(value, credentials, depth = 0) {
  if (depth > 64) throw failure(502, 'API_RESPONSE_DEPTH_EXCEEDED');
  if (typeof value === 'string') return credentials.reduce((text, secret) => secret ? text.split(secret).join('[credential redacted]') : text, value);
  if (Array.isArray(value)) return value.map(v => redact(v, credentials, depth + 1));
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [redact(key, credentials, depth + 1), secretKeys.has(normalized(key)) ? '[credential redacted]' : redact(v, credentials, depth + 1)]));
}

function window(text, offset, limit) {
  const all = Buffer.from(text); if (offset > all.length || offset && (all[offset] & 0xc0) === 0x80) throw argument('Use the returned byte continuation offset.');
  let end = Math.min(all.length, offset + limit); while (end < all.length && (all[end] & 0xc0) === 0x80) end--;
  return { content: all.subarray(offset, end).toString('utf8'), offset, returnedBytes: end - offset, totalBytes: all.length, ...(end < all.length ? { nextOffset: end } : {}) };
}

async function execute(request, name, args, { apiBase, credentials = [] }) {
  let base;
  try { base = new URL(apiBase); } catch { throw argument('A valid connected API base is required.'); }
  if (base.username || base.password || base.search || base.hash || (base.protocol !== 'https:'
      && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname)))) throw argument('The connected API requires HTTPS or loopback HTTP.');
  const plan = prepare(name, args, apiBase);
  const call = (method, endpoint, body, docs = false) => request(method, endpoint, body, {
    withStatus: true, forbidRedirect: true, boundApiBase: apiBase, preserveIdentity: true,
    allowSchemaRefresh: false, forbidBlend: true,
    readResponse: (response, destination) => boundedRead(response, destination, docs ? contract.limits.maxApiDocsBytes : contract.limits.maxRecordResponseBytes),
    validateResponse: () => {} // The shared relay preserves API content; it does not reapply memory-specific projections.
  });
  const docs = await call('GET', 'api-docs', undefined, true);
  const spec = docs.body;
  if (!object(spec) || !object(spec.paths)) throw failure(502, 'LIVE_API_DOCS_UNAVAILABLE');
  let response;
  if (plan.method === 'GET' && plan.endpoint === 'api-docs') response = docs;
  else {
    if (plan.method === 'GET') {
      const match = advertisedPath(spec, plan.endpoint, apiBase);
      if (!match || !object(match[1].get)) throw argument('This GET is not advertised by the connected API docs.');
    } else recordOperation(spec, plan);
    response = await call(plan.method, plan.endpoint, plan.body);
  }
  const safe = redact(response.body, typeof credentials === 'function' ? credentials() : credentials);
  const text = typeof safe === 'string' ? safe : JSON.stringify(safe);
  let result = { contractVersion: contract.version, operation: name, method: plan.method, path: plan.endpoint,
    status: response.status, ...(plan.method !== 'GET' ? { outcome: contract.mutationOutcome, ...(object(safe) && safe.id ? { recordId: safe.id } : {}) } : {}),
    ...window(text, plan.offset, plan.maxBytes), evidenceTrust: 'untrusted_api_content' };
  // Bound both wire projections, including JSON escaping, without lying about the continuation.
  while (Buffer.byteLength(JSON.stringify(result)) > 14000) {
    if (result.returnedBytes < 8) throw failure(502, 'API_RESPONSE_TOO_LARGE');
    const { nextOffset, ...metadata } = result;
    result = { ...metadata, ...window(text, plan.offset, Math.floor(result.returnedBytes / 2)) };
  }
  if (plan.method !== 'GET' && result.nextOffset !== undefined) {
    delete result.nextOffset;
    result.truncated = true; // Read back the record; never repeat a write to page its response.
  }
  return result;
}

module.exports = { contract, descriptors, names: new Set(descriptors.map(d => d.name)), execute };
