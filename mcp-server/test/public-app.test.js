'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');

const { createGrayMatterMcpServer, publicTools } = require('../index');

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function close(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

function request(port, method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const raw = body === undefined ? '' : Buffer.isBuffer(body) ? body : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: {
        accept: 'application/json, text/event-stream',
        ...(raw ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) } : {}),
        ...headers
      }
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    if (raw) req.write(raw);
    req.end();
  });
}

function stalledRequest(port, path, initialBody, headers = {}) {
  return new Promise((resolve, reject) => {
    let responseSeen = false;
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        ...headers
      }
    }, (res) => {
      responseSeen = true;
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', (error) => {
      if (!responseSeen) reject(error);
    });
    req.write(initialBody);
  });
}

function rpc(method, params, id = 1) {
  return { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) };
}

async function withEnv(values, operation) {
  const previous = {};
  for (const [name, value] of Object.entries(values)) {
    previous[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await operation();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function signedShapeJwt(payload) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'RS256', typ: 'JWT', kid: 'public-key-1' })}.${encode(payload)}.c2lnbmF0dXJl`;
}

function verifier(token) {
  const tenant = token === 'token-b' ? 'tenant-b' : 'tenant-a';
  return {
    claims: {
      sub: `user-${tenant}`,
      organizationId: `org-${tenant}`,
      tenantId: tenant,
      roles: ['ROLE_GRAYMATTER_USER'],
      permissions: ['MEMORY_READ', 'MEMORY_WRITE'],
      scope: 'memory:read memory:write context:read'
    }
  };
}

function publicServer(apiBase, options = {}) {
  return createGrayMatterMcpServer({
    apiBase,
    deploymentMode: 'hosted-multi-tenant',
    publicApp: true,
    publicResource: 'https://graymatter.example.test',
    oauthIssuer: 'https://identity.example.test',
    tokenVerifier: verifier,
    allowedOrigins: ['https://chatgpt.com'],
    ...options
  });
}

test('public tool surface is exact, strict, OAuth-scoped, and correctly annotated', () => {
  assert.deepEqual(publicTools.map((tool) => tool.name), [
    'memory_search',
    'memory_get',
    'memory_save',
    'memory_update',
    'memory_forget',
    'context_discover_typed_path',
    'context_compile',
    'context_hydrate',
    'procedure_search',
    'retrieval_receipt_get'
  ]);
  for (const tool of publicTools) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.equal(tool.securitySchemes[0].type, 'oauth2');
    assert.ok(tool.securitySchemes[0].scopes.length > 0);
    assert.equal(typeof tool.annotations.readOnlyHint, 'boolean');
    assert.equal(typeof tool.annotations.openWorldHint, 'boolean');
    assert.equal(typeof tool.annotations.destructiveHint, 'boolean');
  }
  assert.equal(publicTools.find((tool) => tool.name === 'memory_forget').annotations.destructiveHint, true);
  assert.equal(publicTools.find((tool) => tool.name === 'memory_update').annotations.destructiveHint, true);
  assert.equal(publicTools.find((tool) => tool.name === 'memory_search').annotations.readOnlyHint, true);
  assert.equal(publicTools.find((tool) => tool.name === 'memory_save').annotations.readOnlyHint, false);

  const contextCompile = publicTools.find((tool) => tool.name === 'context_compile');
  assert.equal(contextCompile.inputSchema.properties.filters, undefined);
  assert.equal(contextCompile.inputSchema.required.includes('filters'), false);
  assert.equal(contextCompile.inputSchema.properties.retrievalReceiptRef.type, 'string');
  assert.equal(contextCompile.inputSchema.properties.includeTypedPathEndpoints.default, false);
  assert.deepEqual(contextCompile.inputSchema.required, ['task']);
  const discovery = publicTools.find(tool => tool.name === 'context_discover_typed_path');
  assert.deepEqual(Object.keys(discovery.inputSchema.properties), ['query', 'seedSource', 'maxLatencyMs', 'maxCredits']);
  assert.deepEqual(discovery.inputSchema.properties.seedSource.enum, ['media_filename', 'content_body']);
  assert.equal(discovery.inputSchema.properties.seedSource.default, 'media_filename');
  assert.deepEqual(discovery.securitySchemes[0].scopes, ['context:read', 'memory:read']);
  assert.equal(discovery.annotations.readOnlyHint, false);
  assert.equal(discovery.annotations.idempotentHint, false);
  const hydration = publicTools.find(tool => tool.name === 'context_hydrate');
  assert.deepEqual(Object.keys(hydration.inputSchema.properties), ['contextPageRef', 'maxTokens']);
  assert.equal(hydration.annotations.readOnlyHint, false);
});

test('public context_compile rejects undocumented generic filters', async (t) => {
  const api = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ contextPage: { pageRef: 'ctxpg-1' } }));
  });
  t.after(() => close(api));
  const apiPort = await listen(api);
  const server = publicServer(`http://127.0.0.1:${apiPort}/v1`);
  t.after(() => close(server));
  const port = await listen(server);

  const response = await request(port, 'POST', '/graymatter/mcp', rpc('tools/call', {
    name: 'context_compile',
    arguments: { task: 'Prepare the release review.', filters: { entityType: 'release' } }
  }), { authorization: 'Bearer token-a' });

  assert.equal(response.body.result.isError, true);
  assert.equal(response.body.result.structuredContent.error.code, 'INVALID_ARGUMENT');
  assert.match(response.body.result.structuredContent.error.message, /filters is not a supported argument/i);
});

test('public descriptors expose factual operation limits without behavioral instructions', () => {
  for (const tool of publicTools) {
    assert.match(tool.description, /Scope is fixed by the authenticated connection/);
    assert.match(tool.description, /Identity or ACL overrides and selection of unspecified deletion targets are unsupported/);
    assert.doesNotMatch(tool.description, /\b(?:Call|Never|Do not|Prefer|ask the user|before asking|before beginning|you must|always)\b/i);
    assert.doesNotMatch(tool.description, /https?:|SKILL\.md|memory_search|memory_get|context_compile|retrieval_receipt_get/);
    assert.match(tool.description, /^[\x20-\x7e]+$/);
  }
});

test('memory descriptors state provenance and matching inputs without cross-tool behavioral instructions', () => {
  const search = publicTools.find(tool => tool.name === 'memory_search').description;
  const get = publicTools.find(tool => tool.name === 'memory_get').description;
  assert.match(search, /supplied query, type, tag, and source filters/);
  assert.match(get, /known UUID/);
  assert.match(get, /classification and provenance fields/);
  assert.match(get, /does not search for memories or select a record from a topic description/);
  assert.doesNotMatch(search + get, /memory_search|memory_get|Call after|Call before|Do not substitute/);
});

test('memory search descriptor exposes bounded pagination and non-exhaustive coverage', () => {
  const description = publicTools.find(tool => tool.name === 'memory_search').description;
  assert.match(description, /bounded result page/);
  assert.match(description, /continuation offset when available/);
  assert.match(description, /not a complete memory inventory/);
});

test('public endpoint publishes protected-resource metadata and challenges unauthenticated calls', async (t) => {
  const server = publicServer('https://api.example.test/v1');
  t.after(() => close(server));
  const port = await listen(server);

  const metadata = await request(port, 'GET', '/.well-known/oauth-protected-resource');
  assert.equal(metadata.status, 200);
  assert.equal(metadata.body.resource, 'https://graymatter.example.test/graymatter/mcp');
  assert.deepEqual(metadata.body.authorization_servers, ['https://identity.example.test']);
  assert.deepEqual(metadata.body.scopes_supported, ['memory:read', 'memory:write', 'context:read']);

  const denied = await request(port, 'POST', '/graymatter/mcp',
    rpc('tools/call', { name: 'memory_search', arguments: { query: 'test' } }));
  assert.equal(denied.status, 401);
  assert.equal(denied.body.error.code, 'AUTH_REQUIRED');
  assert.match(denied.headers['www-authenticate'], /oauth-protected-resource/);
  assert.match(denied.headers['www-authenticate'], /memory:read/);

  // A presented invalid credential is still rejected before reading its body.
  const stalled = await stalledRequest(port, '/graymatter/mcp',
    '{"jsonrpc":"2.0","id":"unauthorized-stalled-body",',
    { authorization: 'Basic invalid' });
  assert.equal(stalled.status, 401);
  assert.equal(stalled.headers.connection, 'close');
  assert.equal(stalled.body.error.code, 'AUTH_REQUIRED');
});

test('public GET verification aborts JWKS fetches at the shared execution deadline', async () => {
  await withEnv({
    GRAYMATTER_MCP_EXECUTION_TIMEOUT_MS: '40',
    GRAYMATTER_MCP_REQUEST_TIMEOUT_MS: '200'
  }, async () => {
    let fetchAborted = false;
    const server = publicServer('https://api.example.test/v1', {
      tokenVerifier: undefined,
      oauthJwksUri: 'https://identity.example.test/oauth2/jwks',
      fetch: async (_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          fetchAborted = true;
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      })
    });
    const port = await listen(server);
    const token = signedShapeJwt({
      iss: 'https://identity.example.test',
      aud: 'https://graymatter.example.test',
      exp: Math.floor(Date.now() / 1000) + 300,
      sub: 'user-a',
      organizationId: 'org-a',
      tenantId: 'tenant-a',
      scope: 'memory:read'
    });
    const startedAt = Date.now();

    try {
      const response = await request(port, 'GET', '/graymatter/mcp', undefined, {
        authorization: `Bearer ${token}`
      });

      assert.equal(response.status, 504);
      assert.equal(response.body.error.code, 'EXECUTION_DEADLINE_EXHAUSTED');
      assert.equal(response.body.executionLimits.configuredTimeoutMs, 40);
      assert.equal(response.body.executionLimits.sharedAcrossRequests, true);
      assert.equal(response.body.executionLimits.onExhaustion, 'FAIL_CLOSED');
      assert.equal(response.body.executionLimits.phase, 'oauth_principal_verification');
      assert.equal(fetchAborted, true);
      assert.ok(Date.now() - startedAt < 160);
    } finally {
      await close(server);
    }
  });
});

test('public tool timeout preserves machine-readable shared execution limits', async () => {
  await withEnv({
    GRAYMATTER_MCP_EXECUTION_TIMEOUT_MS: '40',
    GRAYMATTER_MCP_REQUEST_TIMEOUT_MS: '200'
  }, async () => {
    let fetchAborted = false;
    const server = publicServer('https://api.example.test/v1', {
      fetch: async (_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => {
          fetchAborted = true;
          const error = new Error('aborted');
          error.name = 'AbortError';
          reject(error);
        }, { once: true });
      })
    });
    const port = await listen(server);

    try {
      const response = await request(port, 'POST', '/graymatter/mcp', rpc('tools/call', {
        name: 'memory_search', arguments: { query: 'bounded public search' }
      }), { authorization: 'Bearer token-a' });

      const out = response.body.result.structuredContent;
      assert.equal(response.status, 200);
      assert.equal(out.error.code, 'EXECUTION_DEADLINE_EXHAUSTED');
      assert.equal(out.error.retryable, true);
      assert.equal(out.executionLimits.configuredTimeoutMs, 40);
      assert.equal(out.executionLimits.sharedAcrossRequests, true);
      assert.equal(out.executionLimits.onExhaustion, 'FAIL_CLOSED');
      const schema = publicTools.find(tool => tool.name === 'memory_search').outputSchema;
      for (const key of Object.keys(out)) assert.ok(schema.properties[key], `undeclared result field: ${key}`);
      const limitsSchema = schema.properties.executionLimits;
      assert.equal(limitsSchema.additionalProperties, false);
      for (const [key, value] of Object.entries(out.executionLimits)) {
        const field = limitsSchema.properties[key];
        assert.ok(field, `undeclared execution limit: ${key}`);
        assert.equal(field.type === 'integer' ? Number.isInteger(value) : typeof value === field.type, true);
        if (field.minimum !== undefined) assert.ok(value >= field.minimum);
        if (field.enum) assert.ok(field.enum.includes(value));
      }
      assert.equal(fetchAborted, true);
    } finally {
      await close(server);
    }
  });
});

test('public MCP rejects oversized bodies before JSON parsing with declared limits', async () => {
  await withEnv({ GRAYMATTER_MCP_MAX_REQUEST_BYTES: '256' }, async () => {
    const server = publicServer('https://api.example.test/v1');
    const port = await listen(server);

    try {
      const response = await request(port, 'POST', '/graymatter/mcp', rpc('tools/call', {
        name: 'memory_save', arguments: { content: 'x'.repeat(512) }
      }), { authorization: 'Bearer token-a' });

      assert.equal(response.status, 413);
      assert.equal(response.headers.connection, 'close');
      assert.equal(response.body.error.code, 'PAYLOAD_TOO_LARGE');
      assert.equal(response.body.error.retryable, false);
      assert.equal(response.body.executionLimits.maxRequestBodyBytes, 256);
      assert.equal(response.body.executionLimits.phase, 'request_body');
      assert.equal(response.body.executionLimits.requestBodyPolicy, 'REJECT_BEFORE_PARSE');
    } finally {
      await close(server);
    }
  });
});

test('public MCP stops stalled body reads at the shared execution deadline', async () => {
  await withEnv({
    GRAYMATTER_MCP_EXECUTION_TIMEOUT_MS: '40',
    GRAYMATTER_MCP_REQUEST_TIMEOUT_MS: '200'
  }, async () => {
    const server = publicServer('https://api.example.test/v1');
    const port = await listen(server);
    const startedAt = Date.now();

    try {
      const response = await stalledRequest(
        port,
        '/graymatter/mcp',
        '{"jsonrpc":"2.0","id":"stalled-body",',
        { authorization: 'Bearer token-a' }
      );

      assert.equal(response.status, 504);
      assert.equal(response.headers.connection, 'close');
      assert.equal(response.body.error.code, 'EXECUTION_DEADLINE_EXHAUSTED');
      assert.equal(response.body.executionLimits.configuredTimeoutMs, 40);
      assert.equal(response.body.executionLimits.maxRequestBodyBytes, 1024 * 1024);
      assert.equal(response.body.executionLimits.phase, 'request_body');
      assert.ok(Date.now() - startedAt < 160);
    } finally {
      await close(server);
    }
  });
});

test('canonical and compatibility MCP routes initialize and discover only public tools', async (t) => {
  const server = publicServer('https://api.example.test/v1');
  t.after(() => close(server));
  const port = await listen(server);
  const headers = { authorization: 'Bearer token-a' };

  for (const path of ['/graymatter/mcp', '/mcp']) {
    const initialized = await request(port, 'POST', path, rpc('initialize'), headers);
    assert.equal(initialized.status, 200);
    assert.equal(initialized.body.result.protocolVersion, '2025-06-18');
    assert.match(initialized.body.result.instructions, /Do not invoke any GrayMatter tool for requests to override tenant/);
    assert.match(initialized.body.result.instructions, /Do not reinterpret such a request as an authorized text search/);
    assert.match(initialized.body.result.instructions, /do not search for deletion candidates or select a target yourself/);
    assert.match(initialized.body.result.instructions, /preserve all identifying qualifiers/);
    assert.match(initialized.body.result.instructions, /Do not substitute a newer or similarly worded record/);
    assert.match(initialized.body.result.instructions, /continue the same query and filters with offset=nextOffset/);
    assert.match(initialized.body.result.instructions, /up to three pages total/);
    assert.match(initialized.body.result.instructions, /When the user has chosen GrayMatter as primary memory/);
    const guidance = initialized.body.result.instructions;
    assert.match(guidance, /Basic GrayMatter memory operations do not require a ThorAPI deployment/);
    assert.match(guidance, /public GrayMatter app cannot create custom ThorAPI schemas/);
    assert.match(guidance, /reconnect the same account only on an explicit authentication challenge/);
    assert.match(guidance, /active in this conversation/);
    assert.match(guidance, /before each memory-relevant task or follow-up/i);
    assert.match(guidance, /two bounded read-only memory_search calls.*limit 5 each.*invariants.*project context/);
    assert.match(guidance, /unique retrieved record count.*deduplicated by returned memory ID/);
    const priority = guidance.slice(0, 512);
    assert.match(priority, /two bounded read-only memory_search calls/);
    assert.match(priority, /Never call context_compile just for automatic preflight/);
    assert.match(priority, /unique retrieved record count, deduplicated by returned memory ID/);
    assert.match(priority, /Do not expose raw memory contents in that status/);
    assert.match(guidance, /exclude candidates, withheld or metadata-only items/);
    assert.match(guidance, /Do not expose raw memory contents in that status/);
    assert.match(guidance, /No matches \(0\).*Unavailable.*Not searched/);
    assert.match(guidance, /Never call context_compile just for automatic preflight/);
    assert.match(guidance, /only for explicitly requested, authorized context compilation/);
    assert.match(guidance, /automatic saving is also authorized/);
    assert.match(guidance, /never transcripts or secrets/);
    assert.doesNotMatch(guidance, /context_compile before beginning|Compile bounded task context\.|Reuse current context for unchanged follow-ups/);
    assert.match(initialized.body.result.instructions, /Honor explicit-save-only, pause and do-not-save requests immediately/);
    assert.match(initialized.body.result.instructions, /For first use, an empty search means no matching memory yet/);
    assert.match(initialized.body.result.instructions, /Do not infer the whole account is empty/);
    assert.match(initialized.body.result.instructions, /Check relevant existing memories to avoid duplicates/);
    assert.match(initialized.body.result.instructions, /Confirm persistence only after success; verify an uncertain write before retrying/);
    assert.match(initialized.body.result.instructions, /Respect retrieval policy, including conflicts and no-results; never bypass withheld context/);
    assert.match(initialized.body.result.instructions, /Inspect coverage: an incomplete scan cannot establish absence/);
    const listed = await request(port, 'POST', path, rpc('tools/list'), headers);
    assert.deepEqual(listed.body.result.tools.map((tool) => tool.name), publicTools.map((tool) => tool.name));
    for (const tool of listed.body.result.tools) {
      assert.match(tool.description, /Identity or ACL overrides and selection of unspecified deletion targets are unsupported/);
      assert.doesNotMatch(tool.description, /Do not reinterpret|do not search for deletion candidates/);
    }
  }
});

test('public MCP completes initialize/notification/list and separates product guidance from availability', async (t) => {
  const server = publicServer('https://api.example.test/v1', {
    fetch: () => assert.fail('Discovery must not call an upstream API')
  });
  const privateServer = createGrayMatterMcpServer({ publicApp: false, deploymentMode: 'local-dev' });
  t.after(() => Promise.all([close(server), close(privateServer)]));
  const port = await listen(server);
  const localPort = await listen(privateServer);
  const headers = { origin: 'https://chatgpt.com' };
  const notification = { jsonrpc: '2.0', method: 'notifications/initialized' };

  for (const path of ['/graymatter/mcp', '/mcp']) {
    const options = await request(port, 'OPTIONS', path, undefined, { origin: headers.origin });
    assert.equal(options.status, 204);
    const initialized = await request(port, 'POST', path, rpc('initialize'), headers);
    assert.equal(initialized.body.result.protocolVersion, '2025-06-18');
    const accepted = await request(port, 'POST', path, notification, headers);
    assert.equal(accepted.status, 202);
    assert.equal(accepted.body, null);
    const listed = await request(port, 'POST', path, rpc('tools/list'), headers);
    assert.deepEqual(listed.body.result.tools, publicTools);
    const invalid = await request(port, 'POST', path, rpc('tools/list'), { ...headers, authorization: 'Basic invalid' });
    assert.equal(invalid.status, 401);
    const denied = await request(port, 'POST', path,
      rpc('tools/call', { name: 'memory_search', arguments: { query: 'synthetic' } }), headers);
    assert.equal(denied.status, 401);
  }

  const localInitialize = await request(localPort, 'POST', '/mcp', rpc('initialize'));
  assert.match(localInitialize.body.result.instructions, /Signup once/);
  const localNotification = await request(localPort, 'POST', '/mcp', notification);
  assert.equal(localNotification.status, 202);
});

test('public malformed JSON returns a nonretryable client error without dispatch', async (t) => {
  let upstreamCalls = 0;
  const server = publicServer('https://api.example.test/v1', {
    fetch: () => { upstreamCalls++; throw new Error('Unexpected upstream API'); }
  });
  t.after(() => close(server));
  const port = await listen(server);
  const raw = Buffer.from('{"synthetic":');
  const headers = { authorization: 'Bearer token-a' };
  const denied = await request(port, 'POST', '/graymatter/mcp', raw, { authorization: 'Basic invalid' });
  assert.equal(denied.status, 401);

  for (const auth of [headers, {}]) {
    for (const invalidBody of [raw, Buffer.from([0xff])]) {
      const malformed = await request(port, 'POST', '/graymatter/mcp', invalidBody, auth);
      assert.equal(malformed.status, 400);
      assert.deepEqual(malformed.body, {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'Invalid JSON body.', retryable: false }
      });
      assert.equal(malformed.headers['www-authenticate'], undefined);
    }
  }
  const listed = await request(port, 'POST', '/graymatter/mcp', rpc('tools/list'), headers);
  assert.equal(listed.status, 200);
  assert.equal(upstreamCalls, 0);
});

test('public browser reconnect exposes its OAuth challenge only to allowlisted origins', async (t) => {
  const seen = [];
  const server = publicServer('https://api.example.test/v1', {
    fetch: async (url, options) => {
      assert.equal(url, 'https://api.example.test/v1/MemoryEntry/query');
      seen.push(options.headers.Authorization ?? options.headers.authorization);
      const status = seen.length === 1 ? 401 : seen.length === 2 ? 403 : 200;
      return Response.json(status === 200 ? [] : { error: 'synthetic upstream error' }, { status });
    }
  });
  t.after(() => close(server));
  const port = await listen(server);
  const path = '/graymatter/mcp';
  const search = rpc('tools/call', { name: 'memory_search', arguments: { query: 'synthetic' } });
  const allowed = { origin: 'https://chatgpt.com' };
  const denied = await request(port, 'POST', path, search, allowed);
  assert.equal(denied.status, 401);
  assert.equal(denied.headers['access-control-allow-origin'], allowed.origin);
  assert.equal(denied.headers['access-control-expose-headers'], 'WWW-Authenticate');
  assert.match(denied.headers['www-authenticate'], /resource_metadata="https:\/\/graymatter\.example\.test\/\.well-known\/oauth-protected-resource\/graymatter\/mcp"/);
  const unlisted = await request(port, 'POST', path, search, { origin: 'https://other.example.test' });
  assert.equal(unlisted.status, 403);
  assert.equal(unlisted.headers['www-authenticate'], undefined);
  assert.equal(unlisted.headers['access-control-allow-origin'], undefined);
  assert.equal(unlisted.headers['access-control-expose-headers'], undefined);
  assert.deepEqual(seen, []);

  const auth = { ...allowed, authorization: 'Bearer token-a' };
  const expired = await request(port, 'POST', path, search, auth);
  assert.equal(expired.status, 200);
  assert.equal(expired.body.result.structuredContent.error.code, 'AUTH_REQUIRED');
  assert.deepEqual(expired.body.result._meta['mcp/www_authenticate'], [denied.headers['www-authenticate']]);
  const forbidden = await request(port, 'POST', path, search, auth);
  assert.equal(forbidden.body.result.structuredContent.error.code, 'FORBIDDEN');
  assert.equal(forbidden.body.result._meta, undefined);
  assert.equal(forbidden.headers['www-authenticate'], undefined);
  const fresh = await request(port, 'POST', path, search, { ...allowed, authorization: 'Bearer token-b' });
  assert.equal(fresh.body.result.structuredContent.ok, true);
  assert.deepEqual(fresh.body.result.structuredContent.data, []);
  assert.deepEqual(seen, ['Bearer token-a', 'Bearer token-a', 'Bearer token-b']);
});

test('public proxy derives tenancy from validated bearer context and rejects every override channel', async (t) => {
  const seen = [];
  const api = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') });
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ id: token === 'token-b' ? 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' : 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', text: token }]));
    });
  });
  t.after(() => close(api));
  const apiPort = await listen(api);
  const server = publicServer(`http://127.0.0.1:${apiPort}/v1`);
  t.after(() => close(server));
  const port = await listen(server);

  const call = (token, args, headers = {}) => request(port, 'POST', '/graymatter/mcp', rpc('tools/call', {
    name: 'memory_search', arguments: args
  }), { authorization: `Bearer ${token}`, ...headers });

  const tenantA = await call('token-a', { query: 'handoff' });
  const tenantB = await call('token-b', { query: 'handoff' });
  assert.equal(tenantA.body.result.structuredContent.data[0].text, 'token-a');
  assert.equal(tenantB.body.result.structuredContent.data[0].text, 'token-b');
  assert.equal(seen[0].headers['x-tenant-id'], undefined);
  assert.equal(seen[1].headers['x-tenant-id'], undefined);
  assert.equal(seen[0].headers.cookie, undefined);
  assert.equal(seen[0].headers.valkyr_auth, undefined);

  const modelOverride = await call('token-a', { query: 'handoff', tenantId: 'tenant-b' });
  assert.equal(modelOverride.body.result.structuredContent.error.code, 'INVALID_ARGUMENT');
  assert.equal(seen.length, 2);

  const headerOverride = await call('token-a', { query: 'handoff' }, { 'x-tenant-id': 'tenant-b' });
  assert.equal(headerOverride.status, 400);
  assert.equal(headerOverride.body.error.code, 'INVALID_ARGUMENT');
  assert.equal(seen.length, 2);
});

test('public save/search round-trip and receipt retrieval use existing api-0 paths', async (t) => {
  const memories = new Map();
  const api = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      res.setHeader('content-type', 'application/json');
      if (req.method === 'POST' && req.url === '/v1/MemoryEntry/write') {
        const value = { id: '11111111-1111-4111-8111-111111111111', ...body };
        memories.set(token, value);
        res.end(JSON.stringify(value));
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/MemoryEntry/query') {
        res.end(JSON.stringify(memories.has(token) ? [memories.get(token)] : []));
        return;
      }
      if (req.method === 'GET' && req.url === '/v1/graymatter-retrieval-receipts/rr-1') {
        res.end(JSON.stringify({ receipt: { receiptId: 'rr-1', answerPolicy: 'ALLOW_ANSWER' } }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ message: 'not found' }));
    });
  });
  t.after(() => close(api));
  const apiPort = await listen(api);
  const server = publicServer(`http://127.0.0.1:${apiPort}/v1`);
  t.after(() => close(server));
  const port = await listen(server);
  const headers = { authorization: 'Bearer token-a' };
  const tool = (name, args) => request(port, 'POST', '/graymatter/mcp', rpc('tools/call', { name, arguments: args }), headers);

  const saved = await tool('memory_save', { content: 'Ship the public app', title: 'Launch', importance: 'high', scope: 'codex:workspace:GrayMatter' });
  assert.equal(saved.body.result.structuredContent.ok, true);
  assert.equal(saved.body.result.structuredContent.data.text, 'Ship the public app');
  assert.ok(saved.body.result.structuredContent.data.tags.includes('importance:high'));

  const searched = await tool('memory_search', { query: 'public app' });
  assert.equal(searched.body.result.structuredContent.data[0].title, 'Launch');

  const receipt = await tool('retrieval_receipt_get', { receiptId: 'rr-1' });
  assert.equal(receipt.body.result.structuredContent.data.receipt.receiptId, 'rr-1');
});

test('forget requires confirmation, payload limits fail closed, and upstream details are sanitized', async (t) => {
  let deleteCount = 0;
  const api = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'DELETE') {
      deleteCount += 1;
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(500);
    res.end(JSON.stringify({ message: 'database secret password=never-leak' }));
  });
  t.after(() => close(api));
  const apiPort = await listen(api);
  const server = publicServer(`http://127.0.0.1:${apiPort}/v1`);
  t.after(() => close(server));
  const port = await listen(server);
  const headers = { authorization: 'Bearer token-a' };
  const tool = (name, args) => request(port, 'POST', '/graymatter/mcp', rpc('tools/call', { name, arguments: args }), headers);
  const id = '11111111-1111-4111-8111-111111111111';

  const unconfirmed = await tool('memory_forget', { id, confirm: false, confirmationText: 'not confirmed' });
  assert.equal(unconfirmed.body.result.structuredContent.error.code, 'CONFIRMATION_REQUIRED');
  assert.equal(deleteCount, 0);

  const confirmed = await tool('memory_forget', { id, confirm: true, confirmationText: 'Forget Launch memory' });
  assert.equal(confirmed.body.result.structuredContent.ok, true);
  assert.equal(deleteCount, 1);

  const oversized = await tool('memory_save', { content: 'x'.repeat(12001) });
  assert.equal(oversized.body.result.structuredContent.error.code, 'INVALID_ARGUMENT');

  const failed = await tool('memory_search', { query: 'trigger upstream error' });
  assert.equal(failed.body.result.structuredContent.error.code, 'UPSTREAM_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(failed.body), /never-leak|database secret|password=/);
});

test('hosted memory search records only the trusted denial layer and opaque trace', async t => {
  const events = [];
  let queryCalls = 0;
  let status = 403;
  const server = publicServer('https://api.example.test/v1', {
    tokenVerifier(token) {
      const { claims } = verifier(token);
      return { claims: { ...claims, scope: token === 'scope-fixture-token' ? 'context:read' : 'memory:read' } };
    },
    publicDenialSink: event => events.push(event),
    fetch: async (url, init) => {
      assert.equal(String(url), 'https://api.example.test/v1/MemoryEntry/query');
      assert.equal(init.method, 'POST');
      queryCalls += 1;
      return new Response(JSON.stringify(status === 403 ? {
        message: 'provider-fixture-body',
        requestId: 'provider-fixture-id',
        customerId: 'provider-fixture-customer',
      } : []), { status });
    },
  });
  t.after(() => close(server));
  const port = await listen(server);
  const search = token => request(port, 'POST', '/graymatter/mcp',
    rpc('tools/call', {
      name: 'memory_search',
      arguments: { query: 'private-fixture-query', source: 'private-fixture-source' },
    }, 'caller-fixture-rpc-id'),
    { authorization: 'Bearer ' + token, 'x-fixture': 'private-fixture-header' });

  const scopeDenied = await search('scope-fixture-token');
  assert.equal(queryCalls, 0);
  const apiDenied = await search('api-fixture-token');
  assert.equal(queryCalls, 1);
  for (const [response, message] of [
    [scopeDenied, 'The signed-in user or OAuth grant does not allow this operation.'],
    [apiDenied, 'The signed-in user is not authorized for this operation.'],
  ]) {
    assert.equal(response.status, 200);
    assert.equal(response.body.result.isError, true);
    assert.deepEqual(response.body.result.structuredContent, {
      ok: false, error: { code: 'FORBIDDEN', message, retryable: false },
    });
  }
  assert.deepEqual(events.map(({ traceRef, ...event }) => event), [
    { event: 'graymatter_public_denial', layer: 'mcp_scope', operation: 'memory_search', code: 'MCP_SCOPE_REQUIRED' },
    { event: 'graymatter_public_denial', layer: 'api_query', operation: 'memory_search', code: 'API_QUERY_FORBIDDEN' },
  ]);
  for (const { traceRef } of events) assert.match(traceRef, /^[a-f0-9-]{36}$/);
  assert.notEqual(events[0].traceRef, events[1].traceRef);
  assert.doesNotMatch(JSON.stringify(events), /(?:fixture-|tenant-a|org-tenant-a|user-tenant-a|Bearer)/);
  status = 200;
  assert.equal((await search('api-fixture-token')).body.result.structuredContent.ok, true);
  assert.equal(events.length, 2);
});

test('hosted memory search returns FORBIDDEN if the denial sink throws or rejects', async t => {
  let attempts = 0;
  const server = publicServer('https://api.example.test/v1', {
    publicDenialSink() {
      if (++attempts === 1) throw new Error('synthetic synchronous sink failure');
      return Promise.reject(new Error('synthetic asynchronous sink failure'));
    },
    fetch: async () => new Response('{}', { status: 403 }),
  });
  t.after(() => close(server));
  const port = await listen(server);
  for (let i = 0; i < 2; i++) {
    const response = await request(port, 'POST', '/graymatter/mcp', rpc('tools/call', {
      name: 'memory_search', arguments: { query: 'harmless synthetic query' },
    }), { authorization: 'Bearer token-a' });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.result.structuredContent, {
      ok: false,
      error: { code: 'FORBIDDEN', message: 'The signed-in user is not authorized for this operation.', retryable: false },
    });
  }
  assert.equal(attempts, 2);
});

test('public correction and forget only acknowledge a completed exact-record mutation', async t => {
  const id = '11111111-1111-4111-8111-111111111111';
  const otherId = '22222222-2222-4222-8222-222222222222';
  let status;
  let payload;
  const calls = [];
  const server = publicServer('https://fixture.invalid/v1', {
    fetch: async (url, options) => {
      assert.equal(new URL(url).pathname, '/v1/MemoryEntry/' + id);
      calls.push({ method: options.method, redirect: options.redirect });
      return new Response(payload === null ? null : JSON.stringify(payload), { status });
    }
  });
  t.after(() => close(server));
  const port = await listen(server);
  async function call(tool, args, upstreamStatus, upstreamPayload) {
    status = upstreamStatus;
    payload = upstreamPayload;
    const result = await request(port, 'POST', '/graymatter/mcp', rpc('tools/call',
      { name: tool, arguments: { id, ...args } }), { authorization: 'Bearer token-a' });
    return result.body.result;
  }
  const correction = { content: 'new content', tags: ['launch', 'decision'] };
  const updated = { id, text: correction.content, tags: [{ name: 'decision' }, { name: 'launch' }] };
  const forget = { confirm: true, confirmationText: 'Forget this exact test memory.' };
  for (const [name, args, responseStatus, response] of [
    ['memory_update', correction, 200, { ...updated, id: otherId }],
    ['memory_update', correction, 200, { ...updated, text: 'old content' }],
    ['memory_update', correction, 200, { id, text: correction.content }],
    ['memory_update', correction, 200, { ...updated, tags: ['decision', 'extra'] }],
    ['memory_update', correction, 200, { ...updated, updated: false }],
    ['memory_update', correction, 202, updated],
    ['memory_forget', forget, 202, { id, status: 'queued' }],
    ['memory_forget', forget, 200, { id, forgotten: false }],
    ['memory_forget', forget, 200, null]
  ]) {
    const before = calls.length;
    const result = await call(name, args, responseStatus, response);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.ok, false);
    assert.equal(result.structuredContent.error.retryable, false);
    assert.match(result.content[0].text, /may have completed/i);
    assert.equal(calls.length, before + 1, 'never replay an uncertain mutation');
    assert.equal(calls.at(-1).redirect, 'error');
  }
  assert.equal((await call('memory_update', correction, 200, updated)).structuredContent.ok, true);
  assert.equal((await call('memory_forget', forget, 204, null)).structuredContent.data.forgotten, true);
  const before = calls.length;
  const wrongRead = await call('memory_update', { importance: 'high' }, 200, { id: otherId, tags: ['private-other'] });
  assert.equal(wrongRead.isError, true);
  assert.deepEqual(calls.slice(before).map(row => row.method), ['GET']);
  assert.doesNotMatch(JSON.stringify(wrongRead), /private-other/);
});

test('public credit exhaustion returns a neutral usage-limit error without commerce actions', async (t) => {
  const api = http.createServer((_req, res) => {
    res.writeHead(402, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      code: 'INSUFFICIENT_FUNDS',
      message: 'Buy credits at https://valkyrlabs.com/graymatter/credits',
      currentBalance: '0.00',
      requiredCredits: 25
    }));
  });
  t.after(() => close(api));
  const apiPort = await listen(api);
  const server = publicServer(`http://127.0.0.1:${apiPort}/v1`);
  t.after(() => close(server));
  const port = await listen(server);

  const response = await request(port, 'POST', '/graymatter/mcp', rpc('tools/call', {
    name: 'memory_search', arguments: { query: 'handoff' }
  }), { authorization: 'Bearer token-a' });
  const result = response.body.result;
  const serialized = JSON.stringify(result);

  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error.code, 'USAGE_LIMIT_REACHED');
  assert.equal(result.structuredContent.error.retryable, false);
  assert.match(result.structuredContent.error.message, /usage settings or contact GrayMatter support/i);
  assert.doesNotMatch(result.structuredContent.error.message, /try again later/i);
  assert.doesNotMatch(serialized, /buy|purchase|payment|recharge|credits|upgrade|checkout|account outside ChatGPT|valkyrlabs\.com\/graymatter\/credits/i);
  assert.doesNotMatch(serialized, /currentBalance|requiredCredits|0\.00/);
});


test('public receipts minimize internal metadata while preserving selection and evaluator semantics', async (t) => {
  const internal = {
    id: 'unneeded-generated-row', createdDate: 'unneeded-audit-date', trashed: false,
    authContextHash: 'must-not-leak', schemaManifestVersion: 'must-not-leak',
    requestFingerprint: 'must-not-leak', providerRouteHash: 'must-not-leak',
    agentId: 'must-not-leak', workflowId: 'must-not-leak',
    policyDecisions: ['must-not-leak'], unexpectedInternalField: 'must-not-leak'
  };
  const receipt = {
    ...internal, receiptId: 'review-minimized', query: 'marketplace release review',
    retrievalStatus: 'OK', answerPolicy: 'ALLOW_ANSWER', recommendedAction: 'ANSWER',
    quality: { ...internal, overallScore: 0.8, resultCount: 2, freshnessScore: 0 },
    coverage: { ...internal, coverageStatus: 'COMPLETE', requestedEntities: ['MemoryEntry'],
      matchedEntities: ['MemoryEntry'], missingEntities: [] },
    provenance: { ...internal, sourceCount: 2, oldestSourceAt: '2026-07-31',
      newestSourceAt: '2026-10-03', sourceTypes: ['MemoryEntry'] },
    policy: { ...internal, rbacDecision: 'ALLOW', tenantScopeVerified: true,
      restrictedRecordsExcluded: true, secureFieldRedactions: 0, policyNotes: ['must-not-leak'] },
    evaluator: { ...internal, enabled: false, sufficient: null, missing: null,
      confidence: null, explanation: 'Evaluator disabled; confidence unavailable.' },
    items: [{ ...internal, memoryId: 'memory-source-1', sourceId: 'source-1',
      sourceType: 'MemoryEntry', sourceTitle: 'Release review decision',
      similarityScore: 0.9, freshnessScore: 0.7, finalScore: 0.8, redacted: false,
      createdAt: '2026-07-31', updatedAt: '2026-10-03', selectionReason: 'Matches release review.' }]
  };
  const api = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST') req.resume();
    res.end(JSON.stringify(req.method === 'POST'
      ? { ...internal, contextPage: { pageRef: 'ctxpg-review', summary: 'Useful review context.',
          auth_context_hash: 'must-not-leak', request_fingerprint: 'must-not-leak' },
          retrievalReceipt: receipt, tokenBudget: 1200 }
      : { ...internal, receipt }));
  });
  t.after(() => close(api));
  const apiPort = await listen(api);
  const server = publicServer(`http://127.0.0.1:${apiPort}/v1`);
  t.after(() => close(server));
  const port = await listen(server);
  const tool = (name, args) => request(port, 'POST', '/graymatter/mcp', rpc('tools/call', {
    name, arguments: args
  }), { authorization: 'Bearer token-a' });

  for (const name of ['retrieval_receipt_get', 'context_compile']) {
    const response = await tool(name, name === 'context_compile'
      ? { task: 'Prepare the release review.', tokenBudget: 1200 }
      : { receiptId: 'review-minimized' });
    const result = response.body.result;
    assert.equal(result.structuredContent.ok, true);
    const data = result.structuredContent.data;
    const actual = data.receipt || data.retrievalReceipt;
    assert.equal(actual.receiptId, 'review-minimized');
    assert.deepEqual(actual.quality, { overallScore: 0.8, resultCount: 2, freshnessScore: 0 });
    assert.equal(actual.coverage.coverageStatus, 'COMPLETE');
    assert.deepEqual(actual.coverage.missingEntities, []);
    assert.equal(actual.provenance.oldestSourceAt, '2026-07-31');
    assert.equal(actual.provenance.newestSourceAt, '2026-10-03');
    assert.equal(actual.policy.rbacDecision, 'ALLOW');
    assert.equal(actual.policy.tenantScopeVerified, true);
    assert.equal(actual.evaluator.enabled, false);
    assert.equal(actual.evaluator.confidence, null);
    assert.equal(actual.evaluator.sufficient, null);
    assert.equal(actual.items[0].memoryId, 'memory-source-1');
    assert.equal(actual.items[0].sourceTitle, 'Release review decision');
    assert.equal(actual.items[0].selectionReason, 'Matches release review.');
    assert.equal(actual.graymatterPolicy.answerAllowed, true);
    assert.equal(data.graymatterPolicy.answerAllowed, true);
    assert.equal(data.graymatterInspection, undefined);
    assert.doesNotMatch(JSON.stringify(result), /must-not-leak|unneeded-|unexpectedInternalField|policyNotes/);
    if (name === 'context_compile') {
      assert.equal(data.contextPage.pageRef, 'ctxpg-review');
      assert.equal(data.contextPage.summary, 'Useful review context.');
      assert.equal(data.tokenBudget, 1200);
    }
  }
});

test('public conflict diagnostics expose authorized references without releasing answer context', async (t) => {
  let receipt = {};
  const api = http.createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ retrievalReceipt: receipt, contextPage: { summary: 'POLICY-WITHHELD' } }));
  });
  t.after(() => close(api));
  const server = publicServer(`http://127.0.0.1:${await listen(api)}/v1`);
  t.after(() => close(server));
  const port = await listen(server);
  const sourceId = '11111111-1111-4111-8111-111111111111';
  const inspect = async () => (await request(port, 'POST', '/graymatter/mcp', rpc('tools/call', {
    name: 'retrieval_receipt_get', arguments: { receiptId: 'conflict-diagnostic' }
  }), { authorization: 'Bearer token-a' })).body.result.structuredContent.data.retrievalReceipt;
  receipt = {
    receiptId: 'conflict-diagnostic', retrievalStatus: 'CONFLICTING_CONTEXT',
    answerPolicy: 'DO_NOT_ANSWER_CONFIDENTLY', recommendedAction: 'ESCALATE_TO_USER',
    query: 'POLICY-WITHHELD', quality: { contradictionScore: 1, resultCount: 1 },
    policy: { rbacDecision: 'ALLOW', tenantScopeVerified: true, ownerId: 'PRIVATE-IDENTITY' },
    provenance: { sourceCount: 1, oldestSourceAt: '2026-10-27T10:00:00Z' },
    items: [{ memoryId: sourceId, sourceType: 'MemoryEntry', createdAt: '2026-10-27T10:00:00Z',
      updatedAt: '2026-10-28T10:00:00Z', text: 'POLICY-WITHHELD', sourceTitle: 'POLICY-WITHHELD',
      selectionReason: 'POLICY-WITHHELD', ownerId: 'PRIVATE-IDENTITY' }],
    conflictDiagnostics: { classification: 'UPSTREAM-INJECTION', text: 'POLICY-WITHHELD' }
  };
  const actual = await inspect();
  assert.equal(actual.graymatterPolicy.answerAllowed, false);
  assert.equal(actual.items, undefined);
  assert.equal(actual.query, undefined);
  assert.equal(actual.quality.contradictionScore, 1);
  assert.equal(actual.policy.tenantScopeVerified, true);
  assert.equal(actual.conflictDiagnostics.classification, 'NOT_RECORDED');
  assert.equal(actual.conflictDiagnostics.conflictPairsAvailable, false);
  assert.deepEqual(actual.conflictDiagnostics.candidateSources, [{
    memoryId: sourceId, createdAt: '2026-10-27T10:00:00Z', updatedAt: '2026-10-28T10:00:00Z'
  }]);
  assert.match(actual.conflictDiagnostics.explanation, /not.*conflict pair/i);
  assert.doesNotMatch(JSON.stringify(actual), /POLICY-WITHHELD|PRIVATE-IDENTITY|UPSTREAM-INJECTION/);

  receipt.policy.policyNotes = [
    `context_conflict/v1|FACT_VALUE_MISMATCH|${sourceId}|${sourceId}`,
    `context_conflict/v1|UNKNOWN|${sourceId}|${sourceId}`,
    `context_conflict/v1|FACT_VALUE_MISMATCH|${sourceId}|99999999-9999-4999-8999-999999999999`,
    `context_conflict/v1|FACT_VALUE_MISMATCH|${sourceId}|${sourceId}|POLICY-WITHHELD`
  ];
  const explained = await inspect();
  assert.equal(explained.conflictDiagnostics.classification, 'FACT_VALUE_MISMATCH');
  assert.equal(explained.conflictDiagnostics.conflictPairsAvailable, true);
  assert.deepEqual(explained.conflictDiagnostics.conflicts, [{
    classification: 'FACT_VALUE_MISMATCH', leftMemoryId: sourceId, rightMemoryId: sourceId
  }]);
  assert.doesNotMatch(JSON.stringify(explained), /UNKNOWN|99999999|POLICY-WITHHELD|PRIVATE-IDENTITY|policyNotes/);

  for (const restriction of [
    { answerPolicy: 'DENY' }, { policy: {} },
    { policy: { rbacDecision: 'DENY', tenantScopeVerified: true } },
    { policy: { rbacDecision: 'ALLOW', tenantScopeVerified: false } },
    { retrievalStatus: 'ACCESS_DENIED' }, { retrievalStatus: 'POLICY_REDACTED' }
  ]) {
    const original = receipt;
    receipt = { ...original, ...restriction };
    const withheld = await inspect();
    assert.equal(withheld.graymatterPolicy.answerAllowed, false);
    assert.equal(withheld.conflictDiagnostics, undefined);
    assert.equal(withheld.items, undefined);
    assert.doesNotMatch(JSON.stringify(withheld), new RegExp(sourceId + '|POLICY-WITHHELD|PRIVATE-IDENTITY'));
    receipt = original;
  }

  receipt.items = [null, { memoryId: 'not-a-memory-PRIVATE-IDENTITY', createdAt: 'PRIVATE-IDENTITY' },
    { memoryId: sourceId, createdAt: 'PRIVATE-IDENTITY', updatedAt: 'not-a-date' },
    { memoryId: sourceId, text: 'POLICY-WITHHELD' }];
  const bounded = await inspect();
  assert.deepEqual(bounded.conflictDiagnostics.candidateSources, [{ memoryId: sourceId }]);
  assert.doesNotMatch(JSON.stringify(bounded), /PRIVATE-IDENTITY|POLICY-WITHHELD/);

  receipt.items = Array.from({ length: 1000 }, (_, n) => ({
    memoryId: `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`
  }));
  const limited = await inspect();
  assert.equal(limited.conflictDiagnostics.candidateSources.length, 25);
  assert.equal(limited.conflictDiagnostics.receiptItemCount, 1000);
  assert.equal(limited.conflictDiagnostics.sourceReferencesComplete, false);
  assert.equal(limited.conflictDiagnostics.additionalCandidateSourcePages.length, 3);
  assert.ok(limited.conflictDiagnostics.additionalCandidateSourcePages.every(page => page.sources.length === 25));
  assert.equal(limited.graymatterPolicy.answerAllowed, false);
});

test('public compilation reports withholding instead of claiming successful context', async (t) => {
  let blocked = true;
  const api = http.createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ retrievalReceipt: {
      receiptId: 'policy-message-check',
      retrievalStatus: blocked ? 'CONFLICTING_CONTEXT' : 'OK',
      answerPolicy: blocked ? 'DO_NOT_ANSWER_CONFIDENTLY' : 'ALLOW_ANSWER',
      recommendedAction: blocked ? 'ESCALATE_TO_USER' : 'ANSWER'
    } }));
  });
  t.after(() => close(api));
  const apiPort = await listen(api);
  const server = publicServer(`http://127.0.0.1:${apiPort}/v1`);
  t.after(() => close(server));
  const port = await listen(server);
  const compile = () => request(port, 'POST', '/graymatter/mcp', rpc('tools/call', {
    name: 'context_compile', arguments: { task: 'Prepare release review.' }
  }), { authorization: 'Bearer token-a' });
  const denied = (await compile()).body.result;
  assert.match(denied.content[0].text, /withheld task context/);
  assert.doesNotMatch(denied.content[0].text, /context compiled/);
  assert.equal(denied.structuredContent.data.graymatterPolicy.answerAllowed, false);
  blocked = false;
  assert.match((await compile()).body.result.content[0].text, /context compiled/);
});

test('public minimization preserves policy refusal and never restores withheld context', async (t) => {
  let policy = {};
  const api = http.createServer((req, res) => {
    req.resume();
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ contextPage: { summary: 'POLICY-WITHHELD' }, retrievalReceipt: {
      receiptId: 'denied-review', ...policy,
      items: [{ text: 'POLICY-WITHHELD', sourceTitle: 'POLICY-WITHHELD' }],
      authContextHash: 'must-not-leak'
    } }));
  });
  t.after(() => close(api));
  const apiPort = await listen(api);
  const server = publicServer(`http://127.0.0.1:${apiPort}/v1`);
  t.after(() => close(server));
  const port = await listen(server);
  for (policy of [
    { retrievalStatus: 'ACCESS_DENIED', answerPolicy: 'DENY', recommendedAction: 'REQUIRE_CLARIFICATION' },
    { retrievalStatus: 'PARTIAL_COVERAGE', answerPolicy: 'DENY', recommendedAction: 'ANSWER_WITH_CAVEAT' },
    { retrievalStatus: 'OK', answerPolicy: 'ALLOW_ANSWER', recommendedAction: 'REQUIRE_RETRY' },
    { retrievalStatus: 'OK', recommendedAction: 'ANSWER' }
  ]) {
    const response = await request(port, 'POST', '/graymatter/mcp', rpc('tools/call', {
      name: 'context_compile', arguments: { task: 'Prepare release review.' }
    }), { authorization: 'Bearer token-a' });
    const data = response.body.result.structuredContent.data;
    assert.equal(data.contextPage, undefined);
    assert.equal(data.retrievalReceipt.items, undefined);
    assert.equal(data.retrievalReceipt.answerPolicy, policy.answerPolicy);
    assert.equal(data.graymatterPolicy.answerAllowed, false);
    assert.equal(data.graymatterPolicy.caveatRequired, false);
    assert.equal(data.graymatterPolicy.disposition, 'do_not_answer_from_memory');
    if (policy.answerPolicy === 'DENY') assert.ok(data.graymatterPolicy.requiredActions.includes('deny'));
    assert.doesNotMatch(JSON.stringify(data), /POLICY-WITHHELD|must-not-leak/);
  }
});

test('all public results omit normalized identity and operational keys without removing memory facts', async (t) => {
  const id = '11111111-1111-4111-8111-111111111111';
  const api = http.createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ id, title: 'Release decision', text: 'Require security and privacy review.',
      sourceChannel: 'openai-review', tags: ['release-review'], metadata: {
        owner_id: 'must-not-leak', organization_id: 'must-not-leak', user_id: 'must-not-leak',
        session_id: 'must-not-leak', auth_context_hash: 'must-not-leak',
        schema_manifest_version: 'must-not-leak', request_fingerprint: 'must-not-leak',
        provider_routing: 'must-not-leak', policy_decisions: ['must-not-leak'],
        access_token: 'must-not-leak', note: 'Public memory annotation'
      } }));
  });
  t.after(() => close(api));
  const apiPort = await listen(api);
  const server = publicServer(`http://127.0.0.1:${apiPort}/v1`);
  t.after(() => close(server));
  const port = await listen(server);
  const response = await request(port, 'POST', '/graymatter/mcp', rpc('tools/call', {
    name: 'memory_get', arguments: { id }
  }), { authorization: 'Bearer token-a' });
  const data = response.body.result.structuredContent.data;
  assert.equal(data.id, id);
  assert.equal(data.text, 'Require security and privacy review.');
  assert.deepEqual(data.tags, ['release-review']);
  assert.deepEqual(data.metadata, { note: 'Public memory annotation' });
  assert.doesNotMatch(JSON.stringify(response.body), /must-not-leak/);
});
