'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

// Exercise the installed entry point on Unix. Only fake vault executables
// and a disposable loopback API can supply a session in this fixture.
test(
  'packaged stdio waits for same-account reconnect and survives relaunch',
  {
    timeout: 25000,
    skip: process.platform === 'win32',
  },
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gm-packaged-session-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const principal = 'a0000000-0000-4000-8000-000000000001';
    const fixture = (sub, generation) =>
      [
        'fixture',
        Buffer.from(
          JSON.stringify({
            sub,
            principalId: sub,
            roles: ['USER'],
            scopes: ['read'],
            iat: generation,
          })
        ).toString('base64url'),
        'fixture',
      ].join('.');
    const old = fixture(principal, 1),
      renewed = fixture(principal, 2);
    const selected = path.join(dir, 'selected');
    const select = (value) => fs.writeFileSync(selected, value, { mode: 0o600 });
    select(old);
    for (const helper of ['security', 'secret-tool']) {
      fs.writeFileSync(path.join(dir, helper), '#!/bin/sh\ncat "$HOME/selected"\n', { mode: 0o700 });
    }
    const events = [];
    const api = http.createServer((req, res) => {
      const knownRead = req.method === 'GET' && req.url.startsWith('/v1/MemoryEntry');
      const header = req.headers.authorization;
      const accepted = knownRead && header === 'Bearer ' + renewed;
      events.push(accepted ? 'read' : knownRead && header === 'Bearer ' + old ? 'expired' : 'unexpected');
      res.writeHead(accepted ? 200 : 401, { 'content-type': 'application/json' });
      res.end(JSON.stringify(accepted ? { id: 'fixture' } : { code: 'UNAUTHORIZED' }));
    });
    await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      api.closeAllConnections();
      api.close();
    });
    const archive = path.join(dir, 'graymatter.skill');
    const env = {
      PATH: dir + path.delimiter + process.env.PATH,
      HOME: dir,
      TMPDIR: dir,
      VALKYR_API_BASE: 'http://127.0.0.1:' + api.address().port + '/v1',
      GRAYMATTER_USERNAME: 'fixture',
      GRAYMATTER_PROFILES_FILE: path.join(dir, 'profiles.json'),
      GRAYMATTER_PACKAGE_OUT: archive,
    };
    execFileSync('/bin/bash', [path.resolve(__dirname, '../scripts/package-graymatter')], {
      env,
      stdio: 'pipe',
    });
    execFileSync('unzip', ['-q', archive, '-d', dir], { env, stdio: 'pipe' });

    function open() {
      const child = spawn(process.execPath, ['scripts/gm-mcp-launcher.mjs', '--stdio'], {
        cwd: path.join(dir, 'graymatter'),
        env,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      child.stdin.on('error', () => {});
      const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
      let id = 0;
      t.after(() => {
        if (child.exitCode === null) child.kill();
      });
      async function rpc(method, params) {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
        const line = await lines.next();
        assert.equal(line.done, false);
        const message = JSON.parse(line.value);
        assert.equal(message.id, id);
        assert.equal(message.error, undefined);
        return message.result;
      }
      return {
        async ready() {
          const initialized = await rpc('initialize', {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'offline-fixture', version: '1' },
          });
          assert.ok(initialized.capabilities.tools);
          child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
        },
        read: () => rpc('tools/call', { name: 'memory_read', arguments: { id: 'fixture' } }),
        async close() {
          const closed = once(child, 'close');
          child.stdin.end();
          assert.equal((await closed)[0], 0);
        },
      };
    }
    const original = open();
    await original.ready();
    assert.equal(events.length, 0);
    assert.equal((await original.read()).structuredContent.reason, 'missing_auth');
    select(fixture('b0000000-0000-4000-8000-000000000002', 2));
    assert.equal((await original.read()).structuredContent.reason, 'missing_auth');
    assert.deepEqual(events, ['expired']);
    select(renewed);
    assert.equal(JSON.parse((await original.read()).content[0].text).id, 'fixture');
    await original.close();
    const relaunched = open();
    await relaunched.ready();
    assert.equal(JSON.parse((await relaunched.read()).content[0].text).id, 'fixture');
    await relaunched.close();
    assert.deepEqual(events, ['expired', 'read', 'read']);
  }
);
