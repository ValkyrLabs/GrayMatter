'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { Readable, PassThrough } = require('node:stream');
const { EventEmitter, once } = require('node:events');
const { createGrayMatterMcpServer, startStdioServer } = require('../index');

const resource = 'https://resource.example.test';
const issuer = 'https://issuer.example.test';
const apiBase = resource + '/v1';
const principal = { sub: 'user', tenantId: 'tenant', organizationId: 'org' };
const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
const expired = () => json({ code: 'SESSION_EXPIRED' }, 401);
function signer(kid) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid };
  return {
    jwk,
    issue(extra = {}) {
      const payload = {
        ...principal,
        iss: issuer,
        aud: [resource, resource + '/graymatter/mcp'],
        exp: Math.floor(Date.now() / 1000) + 900,
        scope: 'memory:read',
        ...extra,
      };
      const message = encode({ alg: 'RS256', kid }) + '.' + encode(payload);
      return (
        message + '.' + crypto.sign('RSA-SHA256', Buffer.from(message), privateKey).toString('base64url')
      );
    },
  };
}
const a = signer('first'),
  b = signer('rotated');
const rpc = (name, args) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name, arguments: args },
});
const read = rpc('memory_read', { id: 'example' });
const search = rpc('memory_search', { query: 'routing', limit: 5 });
function client(options) {
  const handle = createGrayMatterMcpServer({
    apiBase,
    apiShellProvider: null,
    keychainReader: () => '',
    schemaRefreshProvider: () => false,
    ...options,
  }).listeners('request')[0];
  return async (message, token) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(message))]), {
      method: 'POST',
      url: options.publicApp ? '/graymatter/mcp' : '/mcp',
      headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
    });
    const res = new EventEmitter();
    res.writeHead = (status, headers) => {
      res.status = status;
      res.headers = headers;
    };
    res.end = (raw) => {
      res.body = JSON.parse(raw);
      res.emit('finish');
    };
    await handle(req, res);
    if (token) assert.ok(!JSON.stringify(res.body).includes(token), 'credential echoed');
    return res;
  };
}
function hosted(keys) {
  const calls = { metadata: 0, keys: 0, api: 0, native: 0 };
  const call = client({
    publicApp: true,
    deploymentMode: 'hosted-multi-tenant',
    publicResource: resource,
    oauthIssuer: issuer,
    loginProvider: () => {
      calls.native++;
    },
    keychainReader: () => {
      calls.native++;
    },
    fetch: async (url, init) => {
      if (url === issuer + '/.well-known/oauth-authorization-server') {
        calls.metadata++;
        assert.equal(init.headers.authorization, undefined);
        return json({ jwks_uri: issuer + '/jwks' });
      }
      if (url === issuer + '/jwks') {
        calls.keys++;
        assert.equal(init.headers.authorization, undefined);
        return keys();
      }
      assert.equal(url, apiBase + '/MemoryEntry/query');
      calls.api++;
      return json([]);
    },
  });
  return { calls, call };
}
test('hosted signing key rotation recovers in the same session and coalesces cache misses', async () => {
  let active = a;
  const { call, calls } = hosted(() => json({ keys: [active.jwk] }));
  assert.equal((await call(search, a.issue())).status, 200);
  active = b;
  const replies = await Promise.all(Array.from({ length: 5 }, () => call(search, b.issue())));
  assert.deepEqual(
    replies.map((r) => r.status),
    Array(5).fill(200)
  );
  for (let i = 0; i < 3; i++) assert.equal((await call(search, a.issue())).status, 401);
  assert.deepEqual(calls, { metadata: 2, keys: 2, api: 6, native: 0 });
});
test('hosted verification outages stay unavailable, fail closed and recover without reconnect', async () => {
  for (const fault of [
    () => json({}, 503),
    () => {
      throw Error('private network error');
    },
    () => json({ keys: [] }),
    () => new Response('unparseable'),
  ]) {
    let offline = true;
    const { call, calls } = hosted(() => (offline ? fault() : json({ keys: [a.jwk] })));
    const r = await call(search, a.issue());
    assert.equal(r.status, 503);
    assert.equal(r.headers['www-authenticate'], undefined);
    assert.equal(r.body.error.retryable, true);
    assert.equal(r.body.error.code, 'UPSTREAM_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(r.body), /private network error/);
    assert.equal(calls.api, 0);
    offline = false;
    assert.equal((await call(search, a.issue())).status, 200);
    assert.equal(calls.native, 0);
  }
});
test('expired or invalid caller stays 401, insufficient permission stays forbidden and the host can supply a renewed token', async () => {
  const { call, calls } = hosted(() => json({ keys: [a.jwk] }));
  for (const claims of [{ exp: 1 }, { iss: resource }, { aud: issuer }, { tenantId: '' }]) {
    const r = await call(search, a.issue(claims));
    assert.equal(r.status, 401);
    assert.match(r.headers['www-authenticate'], /invalid_token/);
  }
  const denied = await call(search, a.issue({ scope: 'context:read' }));
  assert.equal(denied.body.result.structuredContent.error.code, 'FORBIDDEN');
  assert.equal(calls.api, 0);
  assert.equal((await call(search, a.issue())).body.result.structuredContent.ok, true);
  assert.equal(calls.native, 0);
});
test('native simultaneous expiry uses one provider and retains the accepted session for the next read', async () => {
  const old = a.issue({ exp: 1 }),
    fresh = b.issue();
  let logins = 0,
    stale = 0;
  const call = client({
    token: old,
    loginProvider: async () => {
      logins++;
      await new Promise((resolve) => setTimeout(resolve, 8));
      return fresh;
    },
    fetch: async (_, init) => {
      if (init.headers.authorization === 'Bearer ' + old) {
        stale++;
        return expired();
      }
      assert.ok(init.headers.authorization === 'Bearer ' + fresh);
      return json({ id: 'example' });
    },
  });
  for (const reply of await Promise.all([call(read), call(read), call(read)]))
    assert.equal(reply.body.result.isError, undefined);
  assert.equal((await call(read)).body.result.content[0].text, '{"id":"example"}');
  assert.deepEqual({ logins, stale }, { logins: 1, stale: 3 });
});
test('native retries never cross the account, organization, tenant, issuer or API binding', async () => {
  for (const delta of [
    { sub: 'other' },
    { tenantId: 'other' },
    { organizationId: 'other' },
    { iss: 'https://other.invalid' },
    { scope: 'memory:write' },
    null,
  ]) {
    let sends = 0;
    const call = client({
      token: a.issue({ exp: 1 }),
      loginProvider: async (ctx) => {
        if (!delta) ctx.apiBase = 'https://other.invalid';
        return b.issue(delta || {});
      },
      fetch: async () => {
        sends++;
        return expired();
      },
    });
    const result = (await call(read)).body.result.structuredContent;
    assert.equal(result.reason, 'missing_auth');
    assert.equal(sends, 1);
  }
});
test('generic unauthorized, revoked grants, Lite and caller credentials never trigger process login', async () => {
  for (const [code, opts, bearer] of [
    ['UNAUTHORIZED', {}],
    ['invalid_grant', {}],
    ['SESSION_EXPIRED', { lightPassword: 'fixture', lightUsername: 'lite' }],
    ['SESSION_EXPIRED', {}, 'request-credential'],
    ['TOKEN_REVOKED', {}],
  ]) {
    let logins = 0,
      requests = 0;
    const call = client({
      token: opts.lightPassword ? '' : a.issue(),
      ...opts,
      loginProvider: () => {
        logins++;
        return b.issue();
      },
      fetch: async () => {
        requests++;
        return json({ code, message: 'Unauthorized' }, 401);
      },
    });
    assert.equal((await call(read, bearer)).body.result.structuredContent.reason, 'missing_auth');
    assert.deepEqual({ logins, requests }, { logins: 0, requests: 1 });
  }
});
test('a native write is never replayed automatically after an upstream expiry response', async () => {
  let sends = 0,
    logins = 0;
  const call = client({
    token: a.issue(),
    loginProvider: () => {
      logins++;
      return b.issue();
    },
    fetch: async () => {
      sends++;
      return expired();
    },
  });
  const r = await call(rpc('memory_write', { type: 'decision', text: 'fixture only' }));
  assert.equal(r.body.result.structuredContent.reason, 'missing_auth');
  assert.deepEqual({ sends, logins }, { sends: 1, logins: 0 });
  assert.equal(r.body.result.structuredContent.retryable, false);
  assert.match(r.body.result.structuredContent.retryGuidance, /Verify the exact/);
});
test('stdio observes externally renewed same-account credentials and a restart rereads the same store', async () => {
  let stored = a.issue({ exp: 1 }),
    reads = 0,
    logins = 0,
    sends = 0;
  const fresh = b.issue();
  const open = () => {
    const input = new PassThrough(),
      output = new PassThrough();
    startStdioServer({
      apiBase,
      input,
      output,
      keychainReader: () => {
        reads++;
        return stored;
      },
      loginProvider: () => {
        logins++;
        return '';
      },
      fetch: async (_, init) => {
        sends++;
        if (init.headers.authorization === 'Bearer ' + fresh) return json({ id: 'example' });
        stored = fresh;
        return expired();
      },
    });
    return {
      input,
      async get() {
        const response = once(output, 'data');
        input.write(JSON.stringify(read) + '\n');
        return JSON.parse((await response)[0]).result;
      },
    };
  };
  const one = open();
  for (const call of [one, one, open()]) assert.equal((await call.get()).content[0].text, '{"id":"example"}');
  one.input.end();
  assert.deepEqual({ reads, sends, logins }, { reads: 3, sends: 4, logins: 0 });
});
test('vault recovery accepts the native API principal UUID only with identical grants', async () => {
  const id = 'fe8d5c48-5147-4366-93ea-000000000011';
  // AuthController.login and JwtToken.generateToken issue no tenant or issuer
  // on these native sessions. The API still verifies every credential.
  const native = {
    sub: id,
    principalId: id,
    roles: ['USER'],
    authorities: ['READ'],
    scopes: ['read'],
    tenantId: undefined,
    organizationId: undefined,
    iss: undefined,
    aud: undefined,
    scope: undefined,
  };
  for (const delta of [
    {},
    { principalId: 'other' },
    { sub: 'other' },
    { roles: ['other'] },
    { authorities: ['other'] },
    { scopes: ['other'] },
    { tenantId: 'other' },
    { aud: resource },
  ]) {
    const current = a.issue({ ...native, exp: 1 });
    const renewed = b.issue({ ...native, ...delta });
    let stored = current,
      calls = 0;
    const invoke = client({
      keychainReader: () => stored,
      loginProvider: () => assert.fail('interactive login'),
      fetch: async (_, init) => {
        calls++;
        if (init.headers.authorization === 'Bearer ' + current) {
          stored = renewed;
          return expired();
        }
        assert.ok(init.headers.authorization === 'Bearer ' + renewed);
        return json({ id: 'example' });
      },
    });
    const response = await invoke(read);
    if (Object.keys(delta).length) {
      assert.equal(response.body.result.structuredContent.reason, 'missing_auth');
      assert.equal(calls, 1);
    } else {
      assert.equal(response.body.result.content[0].text, '{"id":"example"}');
      assert.equal(calls, 2);
    }
  }
});

test('a new stdio operation after manual reconnect requires the same bound identity', async () => {
  const input = new PassThrough(),
    output = new PassThrough();
  const current = a.issue({ exp: 1 }),
    next = b.issue(),
    other = b.issue({ sub: 'unrelated' });
  let vault = current,
    requests = 0,
    prompts = 0;
  startStdioServer({
    apiBase,
    input,
    output,
    keychainReader: () => vault,
    loginProvider: () => {
      prompts++;
      return '';
    },
    fetch: async (_, init) => {
      requests++;
      if (init.headers.authorization === 'Bearer ' + current)
        return json(
          { code: 'UNAUTHORIZED', message: 'private diagnostic', traceId: 'private diagnostic' },
          401
        );
      assert.ok(init.headers.authorization === 'Bearer ' + next);
      return json({ id: 'example' });
    },
  });
  async function readOne() {
    const result = once(output, 'data');
    input.write(JSON.stringify(read) + '\n');
    const body = String((await result)[0]);
    assert.doesNotMatch(body, /private diagnostic/);
    return JSON.parse(body).result;
  }
  assert.equal((await readOne()).structuredContent.reason, 'missing_auth');
  vault = other;
  assert.equal((await readOne()).structuredContent.reason, 'missing_auth');
  assert.equal(requests, 1);
  vault = next;
  assert.equal((await readOne()).content[0].text, '{"id":"example"}');
  assert.deepEqual({ requests, prompts }, { requests: 2, prompts: 0 });
  input.end();
});

test('native startup treats a forbidden grant as a denial, not an expired password', async (t) => {
  const { authState } = await import('../../scripts/gm-mcp-launcher.mjs');
  t.mock.method(global, 'fetch', async () => json({}, 403));
  assert.equal(await authState('fixture', apiBase), 'forbidden');
});

test('startup checks the authenticated principal and preserves sessions on malformed responses', async (t) => {
  const { authState } = await import('../../scripts/gm-mcp-launcher.mjs');
  let result;
  t.mock.method(global, 'fetch', async () => result);
  const check = () => authState('fixture', apiBase, { username: 'user' });
  result = json({ authenticated: false, username: 'anonymousUser' });
  assert.equal(await check(), 'invalid');
  result = json({ authenticated: true, username: 'elsewhere' });
  assert.equal(await check(), 'forbidden');
  result = new Response('<html>Unavailable</html>');
  assert.equal(await check(), 'unavailable');
  result = json({ authenticated: true, username: 'USER' });
  assert.equal(await check(), 'valid');
});
