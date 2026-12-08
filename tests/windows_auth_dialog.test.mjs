import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const driver = join(root, 'tests/windows_auth_ui_driver.ps1');
const windows = process.platform === 'win32';
const packageRoot = process.env.GRAYMATTER_WINDOWS_SIGNIN_PACKAGE_ROOT
  ? resolve(process.env.GRAYMATTER_WINDOWS_SIGNIN_PACKAGE_ROOT)
  : join(root, 'plugins/graymatter');
const psArgs = file => ['-NoLogo', '-NoProfile', file === driver ? '-Mta' : '-Sta', '-ExecutionPolicy', 'Bypass', '-File', file];
function run(command, args, options = {}) {
  const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...options });
  let stdout = '', stderr = '';
  child.stdout.on('data', value => { stdout += value; });
  child.stderr.on('data', value => { stderr += value; });
  child.stdin.on('error', () => {});
  const done = new Promise((resolveResult, reject) => {
    child.on('error', reject);
    child.on('close', code => resolveResult({ code, stdout, stderr }));
  });
  return { child, done, stderr: () => stderr };
}
function helper(file, args, input = '') {
  const result = spawnSync('powershell.exe', [...psArgs(file), ...args], { input, encoding: 'utf8', windowsHide: true, timeout: 30000 });
  assert.equal(result.status, 0, 'Windows helper must succeed without exposing fixture input');
  return result.stdout.trim();
}
test('Windows dialog source and packaged helper remain identical', () => {
  for (const file of ['gm-auth.mjs', 'gm-windows-credential.ps1']) {
    const normalized = directory => readFileSync(join(directory, 'scripts', file), 'utf8').replaceAll('\r\n', '\n');
    assert.equal(normalized(root), normalized(packageRoot), file);
  }
});
for (const [source, runtime] of [['checkout', root], ['shipping archive', packageRoot]]) {
  const helperFile = join(runtime, 'scripts/gm-windows-credential.ps1');
  test(`${source}: real Windows controls fit at simulated 100/150/200% layout scale`, { skip: !windows, timeout: 120000 }, t => {
    for (const scale of [100, 150, 200]) {
      const result = JSON.parse(helper(helperFile, ['-Action', 'Prompt', '-InspectLayout', '-LayoutScale', String(scale)]));
      t.diagnostic(JSON.stringify(result)); // Bounds and masking only; never field values.
      assert.equal(result.kind, 'in-process-layout');
      assert.equal(result.passwordMasked, true);
      assert.equal(result.simulatedScale, scale);
      assert.equal(result.controls.length, 4);
      for (const control of result.controls) assert.ok(control.enabled && control.withinClient && control.width > 0 && control.height > 0, control.name);
      // This is a layout simulation, not an assertion about the runner's actual display DPI.
    }
  });
  test(`${source}: shipped gm-auth renders, cancels safely, and signs in to loopback`, { skip: !windows, timeout: 180000 }, async t => {
    const desktop = JSON.parse(helper(driver, ['-Mode', 'Desktop']));
    if (desktop.status === 'unavailable') {
      if (process.env.GRAYMATTER_REQUIRE_RENDERED_WINDOWS_SIGNIN === '1') assert.fail(desktop.reason);
      t.skip(desktop.reason); return;
    }
    const directory = mkdtempSync(join(tmpdir(), 'graymatter-windows-ui-'));
    const service = `GRAYMATTER_UI_TEST_${randomUUID()}`;
    const username = 'synthetic-dialog-user';
    const password = `synthetic-${randomUUID()}`;
    const session = `synthetic-session-${randomUUID()}`;
    const targets = [`GrayMatter:${service}:${username}`, `GrayMatter:${service}:default`, `GrayMatter:${service}_USERNAME:default`, `GrayMatter:${service}_PASSWORD:${username}`];
    const requests = [];
    const server = http.createServer((request, response) => {
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => {
        // Never report the captured request body or secret values on failure.
        requests.push(request.method === 'POST' && request.url === '/v1/auth/login' && body === JSON.stringify({ username, password }));
        response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': `VALKYR_AUTH=${session}; Path=/; HttpOnly` });
        response.end('{}');
      });
    });
    await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
    const apiBase = `http://127.0.0.1:${server.address().port}/v1`;
    const environment = { ...process.env };
    for (const key of Object.keys(environment)) if (/^(GRAYMATTER_|VALKYR_)/u.test(key)) delete environment[key];
    Object.assign(environment, { VALKYR_API_BASE: apiBase, VALKYR_KEYCHAIN_SERVICE: service, GRAYMATTER_STATE_DIR: directory, GRAYMATTER_PROFILES_FILE: join(directory, 'profiles.json'), GRAYMATTER_HTTP_RETRIES: '1', GRAYMATTER_MAX_INTERACTIVE_ATTEMPTS: '1', GRAYMATTER_AUTH_HELPER_TIMEOUT_MS: '45000' });
    let auth;
    let automation;
    try {
      for (const mode of ['Cancel', 'SignIn']) {
        auth = run(process.execPath, [join(runtime, 'scripts/gm-auth.mjs'), 'keychain'], { env: environment });
        auth.child.stdin.end();
        automation = run('powershell.exe', [...psArgs(driver), '-Mode', mode, '-AuthProcessId', String(auth.child.pid)]);
        automation.child.stdin.end(JSON.stringify({ username, password }));
        const result = await automation.done;
        if (result.code !== 0) {
          const redact = value => value.replaceAll(password, '[redacted]').replaceAll(session, '[redacted]').slice(-6000);
          t.diagnostic(JSON.stringify({ authExit: auth.child.exitCode, authError: redact(auth.stderr()), automation: result.stdout.trim(), driverError: redact(result.stderr) }));
        }
        assert.equal(result.code, 0, 'Process-scoped Windows dialog acceptance failed');
        const report = JSON.parse(result.stdout.trim());
        assert.equal(report.status, 'passed'); // Desktop becoming unavailable mid-test is not a pass.
        assert.equal(report.controlsVisible && report.passwordMasked && report.rendered && report.processScoped, true);
        assert.ok(report.deviceDpi > 0);
        t.diagnostic(JSON.stringify(report));
        const signedIn = await auth.done;
        assert.equal(signedIn.stdout, '', 'Keychain sign-in must not emit credentials on stdout');
        assert.ok(!signedIn.stderr.includes(password) && !signedIn.stderr.includes(session), 'Credentials must not appear in diagnostics');
        if (mode === 'Cancel') {
          assert.notEqual(signedIn.code, 0);
          assert.equal(requests.length, 0);
          assert.equal(existsSync(join(directory, 'profiles.json')), false);
          for (const target of targets) assert.equal(helper(helperFile, ['-Action', 'Read', '-Target', target]), '', 'Cancel must not persist a credential');
        } else {
          assert.equal(signedIn.code, 0);
          assert.equal(requests.length, 1);
          assert.equal(requests[0], true, 'Only the exact synthetic loopback login should be sent');
          assert.ok(helper(helperFile, ['-Action', 'Read', '-Target', targets[0]]) === session, 'The synthetic session must be stored');
          assert.equal(helper(helperFile, ['-Action', 'Read', '-Target', targets[3]]), '', 'The password must not be stored');
          const profile = JSON.parse(readFileSync(join(directory, 'profiles.json'), 'utf8'));
          assert.ok(Object.values(profile.profiles).some(value => value.apiBase === apiBase && value.username === username), 'Sign-in must persist the same connected instance/account');
          const reconnect = run(process.execPath, [join(runtime, 'scripts/gm-auth.mjs'), 'read-token'], { env: environment });
          reconnect.child.stdin.end();
          const reused = await reconnect.done;
          assert.equal(reused.code, 0);
          assert.ok(reused.stdout.trim() === session, 'A new launcher process must reuse the same bound session');
          assert.equal(requests.length, 1, 'Session reuse must not perform a new login');
        }
      }
    } finally {
      for (const processInfo of [automation, auth]) if (processInfo?.child.exitCode === null) {
        spawnSync('taskkill.exe', ['/PID', String(processInfo.child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      }
      for (const target of targets) helper(helperFile, ['-Action', 'Delete', '-Target', target]);
      await new Promise(resolveClose => server.close(resolveClose));
      rmSync(directory, { recursive: true, force: true });
    }
  });
}
