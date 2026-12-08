#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import process from 'node:process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { CLOUD_API_BASE, CONNECTION_CHOICES, connectionEnvironment, normalizeApiBase, resolveConnection, saveConnection } from './gm-connection.mjs';

const thor_scriptDir = path.dirname(fileURLToPath(import.meta.url));
const thor_loginPath = process.env.GRAYMATTER_LOGIN_PATH || '/auth/login';
const thor_signupUrl = process.env.VALKYR_HUMAN_SIGNUP_URL || 'https://valkyrlabs.com/graymatter/cloud/signup?source=graymatter&intent=signup';
const thor_recoveryUrl = process.env.VALKYR_HUMAN_RECOVERY_URL || 'https://valkyrlabs.com/forgot-password?source=graymatter';
const thor_platform = process.env.GRAYMATTER_TEST_PLATFORM || process.platform;
const thor_windowsHelper = path.join(thor_scriptDir, 'gm-windows-credential.ps1');
const thor_macosHelper = path.join(thor_scriptDir, 'gm-macos-signin.js');

function thor_run(thor_command, thor_args, thor_options = {}) {
  return spawnSync(thor_command, thor_args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: Number(process.env.GRAYMATTER_AUTH_HELPER_TIMEOUT_MS || 120000),
    ...thor_options
  });
}

function thor_powershellArgs(thor_action, thor_extra = []) {
  return ['-NoLogo', '-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-File', thor_windowsHelper, '-Action', thor_action, ...thor_extra];
}

function thor_windowsHelperCall(thor_action, thor_extra = [], thor_input = '') {
  const thor_shell = process.env.GRAYMATTER_POWERSHELL || 'powershell.exe';
  const thor_result = thor_run(thor_shell, thor_powershellArgs(thor_action, thor_extra), {
    input: thor_input,
    // SW_HIDE on a GUI helper can suppress its first window. Vault operations
    // stay hidden; an explicitly requested sign-in window must be visible.
    windowsHide: thor_action !== 'Prompt',
    stdio: ['pipe', 'pipe', 'pipe']
  });
  if (thor_result.status !== 0) {
    if (thor_action === 'Prompt' && thor_result.status === 4) throw new Error('GrayMatter sign-in was cancelled.');
    const thor_message = (thor_result.stderr || '').trim();
    throw new Error(thor_message || `Windows credential helper failed (${thor_action}).`);
  }
  return (thor_result.stdout || '').trim();
}

function thor_credentialTarget(thor_candidateService, thor_account) {
  return `GrayMatter:${thor_candidateService}:${thor_account}`;
}

export function readCredential(thor_candidateService, thor_account = 'default') {
  try {
    if (thor_platform === 'darwin') {
      const thor_result = thor_run('security', ['find-generic-password', '-a', thor_account, '-s', thor_candidateService, '-w'], {
        stdio: ['ignore', 'pipe', 'ignore']
      });
      return thor_result.status === 0 ? (thor_result.stdout || '').trim() : '';
    }
    if (thor_platform === 'win32') {
      return thor_windowsHelperCall('Read', ['-Target', thor_credentialTarget(thor_candidateService, thor_account)]);
    }
    const thor_result = thor_run('secret-tool', ['lookup', 'service', thor_candidateService, 'account', thor_account], {
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return thor_result.status === 0 ? (thor_result.stdout || '').trim() : '';
  } catch {
    return '';
  }
}

function writeCredential(thor_candidateService, thor_account, thor_value) {
  if (!thor_value) return;
  if (thor_platform === 'darwin') {
    const thor_result = thor_run('security', ['add-generic-password', '-U', '-a', thor_account, '-s', thor_candidateService, '-w', thor_value], {
      stdio: ['ignore', 'ignore', 'pipe']
    });
    if (thor_result.status !== 0) throw new Error('Unable to save the GrayMatter session in macOS Keychain.');
    return;
  }
  if (thor_platform === 'win32') {
    thor_windowsHelperCall('Write', ['-Target', thor_credentialTarget(thor_candidateService, thor_account), '-UserName', thor_account], thor_value);
    return;
  }
  const thor_result = thor_run('secret-tool', ['store', '--label=GrayMatter session', 'service', thor_candidateService, 'account', thor_account], {
    input: thor_value,
    stdio: ['pipe', 'ignore', 'pipe']
  });
  if (thor_result.status !== 0) throw new Error('No supported credential vault is available. Install secret-tool or use VALKYR_AUTH_TOKEN for this session.');
}

function deleteCredential(thor_candidateService, thor_account) {
  try {
    if (thor_platform === 'darwin') {
      thor_run('security', ['delete-generic-password', '-a', thor_account, '-s', thor_candidateService], { stdio: 'ignore' });
    } else if (thor_platform === 'win32') {
      thor_windowsHelperCall('Delete', ['-Target', thor_credentialTarget(thor_candidateService, thor_account)]);
    } else {
      thor_run('secret-tool', ['clear', 'service', thor_candidateService, 'account', thor_account], { stdio: 'ignore' });
    }
  } catch {
    // Legacy password cleanup is best effort; a failed cleanup must not erase the new session.
  }
}

export function readStoredToken(thor_connection = resolveConnection()) {
  if (thor_connection.kind === 'local' || thor_connection.blended) return '';
  const thor_envToken = process.env.VALKYR_AUTH_TOKEN || process.env.VALKYR_JWT_SESSION || process.env.VALKYR_AUTH || '';
  if (thor_envToken && !thor_connection.profileName
    && normalizeApiBase(process.env.VALKYR_API_BASE || CLOUD_API_BASE) === thor_connection.apiBase) return thor_envToken.trim();
  const thor_service = thor_connection.keychainService;
  const thor_username = thor_connection.username || readCredential(`${thor_service}_USERNAME`, 'default');
  const thor_legacy = thor_connection.apiBase === CLOUD_API_BASE && !thor_connection.profileName;
  for (const thor_account of [...new Set([thor_username, 'default'].filter(Boolean))]) {
    if (thor_connection.profileName && thor_account === 'default') continue;
    for (const thor_candidateService of thor_legacy ? [...new Set([thor_service, 'VALKYR_AUTH', 'openclaw-valkyrai-admin-jwtSession'])] : [thor_service]) {
      const thor_token = readCredential(thor_candidateService, thor_account);
      if (thor_token) return thor_token;
    }
  }
  return '';
}

function promptMac(thor_defaultUsername = '', thor_errorMessage = '', thor_connection = resolveConnection()) {
  const thor_result = thor_run('osascript', ['-l', 'JavaScript', thor_macosHelper], {
    env: {
      ...process.env,
      GRAYMATTER_SIGNUP_URL: thor_signupUrl,
      GRAYMATTER_RECOVERY_URL: thor_recoveryUrl,
      GRAYMATTER_DEFAULT_USERNAME: thor_defaultUsername,
      GRAYMATTER_AUTH_ERROR: thor_errorMessage,
      GRAYMATTER_CONNECTION_CHOICES: JSON.stringify(CONNECTION_CHOICES),
      GRAYMATTER_DEFAULT_API_BASE: thor_connection.apiBase,
      GRAYMATTER_DEFAULT_CONNECTION_KIND: thor_connection.kind
    },
    stdio: ['ignore', 'pipe', 'ignore']
  });
  if (thor_result.status !== 0) throw new Error('GrayMatter sign-in was cancelled.');
  try {
    return JSON.parse((thor_result.stdout || '').trim());
  } catch {
    throw new Error('The macOS sign-in dialog returned an invalid response.');
  }
}

function promptWindows(thor_defaultUsername = '', thor_errorMessage = '', thor_connection = resolveConnection()) {
  const thor_output = thor_windowsHelperCall('Prompt', [
    '-SignupUrl', thor_signupUrl,
    '-RecoveryUrl', thor_recoveryUrl,
    '-DefaultUsername', thor_defaultUsername,
    '-ErrorMessage', thor_errorMessage,
    '-DefaultApiBase', thor_connection.apiBase,
    '-DefaultConnectionKind', thor_connection.kind
  ]);
  try {
    return JSON.parse(thor_output);
  } catch {
    throw new Error('The Windows sign-in dialog returned an invalid response.');
  }
}

async function promptTerminal(thor_defaultUsername = '', thor_errorMessage = '', thor_connection = resolveConnection()) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) {
    throw new Error(`Interactive sign-in is unavailable. Create an account at ${thor_signupUrl}, or recover access at ${thor_recoveryUrl}, then rerun GrayMatter from a desktop session.`);
  }
  if (thor_errorMessage) process.stderr.write(`${thor_errorMessage}\n`);
  process.stderr.write('Connect to GrayMatter Cloud, local GrayMatter Lite, or your self-hosted ValkyrAI instance.\n');
  const thor_picker = readline.createInterface({ input: process.stdin, output: process.stderr });
  const thor_question = (message) => new Promise((resolve) => thor_picker.question(message, resolve));
  process.stderr.write(CONNECTION_CHOICES.map((choice, index) => `${index + 1}. ${choice.label}`).join('\n') + '\n');
  const thor_selection = (await thor_question('Connection [Enter to keep current]: ')).trim();
  const thor_choice = thor_selection ? CONNECTION_CHOICES[Number(thor_selection) - 1] : thor_connection;
  if (!thor_choice) { thor_picker.close(); throw new Error('Choose a connection from 1 to 4.'); }
  const thor_apiBase = (await thor_question(`Server URL [${thor_choice.apiBase || thor_connection.apiBase}]: `)).trim() || thor_choice.apiBase || thor_connection.apiBase;
  const thor_kind = thor_selection === '4'
    ? ((await thor_question('Instance type: 1 ValkyrAI, 2 GrayMatter Lite [1]: ')).trim() === '2' ? 'local' : 'hosted')
    : thor_choice.kind;
  thor_picker.close();
  process.stderr.write(normalizeApiBase(thor_apiBase) === CLOUD_API_BASE ? `New account: ${thor_signupUrl}\n` : 'Use an account created on this instance. Cloud signup is optional.\n');
  return new Promise((thor_resolve, thor_reject) => {
    const thor_interface = readline.createInterface({ input: process.stdin, output: process.stderr });
    thor_interface.question(`GrayMatter username${thor_defaultUsername ? ` [${thor_defaultUsername}]` : ''}: `, (thor_usernameInput) => {
      thor_interface.close();
      const thor_username = thor_usernameInput.trim() || thor_defaultUsername;
      if (!thor_username.trim()) return thor_reject(new Error('A GrayMatter username is required.'));
      process.stderr.write('GrayMatter password: ');
      process.stdin.setRawMode?.(true);
      process.stdin.resume();
      process.stdin.setEncoding('utf8');
      let thor_password = '';
      const thor_onData = (thor_key) => {
        if (thor_key === '\r' || thor_key === '\n') {
          process.stdin.off('data', thor_onData);
          process.stdin.setRawMode?.(false);
          process.stderr.write('\n');
          thor_resolve({ username: thor_username.trim(), password: thor_password, apiBase: thor_apiBase, kind: thor_kind });
        } else if (thor_key === '\u0003') {
          process.stdin.setRawMode?.(false);
          thor_reject(new Error('GrayMatter sign-in was cancelled.'));
        } else if (thor_key === '\u007f') {
          thor_password = thor_password.slice(0, -1);
        } else {
          thor_password += thor_key;
        }
      };
      process.stdin.on('data', thor_onData);
    });
  });
}

async function collectCredentials(thor_options = {}) {
  const thor_connection = thor_options.connection || resolveConnection();
  const thor_storedUsername = thor_connection.kind === 'local' ? '' : readCredential(`${thor_connection.keychainService}_USERNAME`, 'default');
  const thor_username = thor_options.defaultUsername || thor_connection.username || thor_storedUsername;
  const thor_password = process.env.GRAYMATTER_PASSWORD || process.env.VALKYR_PASSWORD || '';
  if (!thor_options.forcePrompt && thor_username && thor_password) return { username: thor_username, password: thor_password };
  if (process.env.GRAYMATTER_TEST_DIALOG_JSON) return JSON.parse(process.env.GRAYMATTER_TEST_DIALOG_JSON);
  if (thor_platform === 'darwin') return promptMac(thor_username, thor_options.errorMessage, thor_connection);
  if (thor_platform === 'win32') return promptWindows(thor_username, thor_options.errorMessage, thor_connection);
  return promptTerminal(thor_username, thor_options.errorMessage, thor_connection);
}

function sessionFromResponse(thor_body, thor_headers) {
  let thor_json = {};
  try { thor_json = thor_body ? JSON.parse(thor_body) : {}; } catch { /* Some deployments return only a cookie. */ }
  const thor_bodyToken = thor_json.VALKYR_AUTH || thor_json?.data?.VALKYR_AUTH || thor_json.token || thor_json.session || thor_json.jwt || thor_json.jwtSession || thor_json?.data?.jwtSession;
  let thor_token = thor_bodyToken ? String(thor_bodyToken) : '';
  const thor_cookieHeader = typeof thor_headers.getSetCookie === 'function'
    ? thor_headers.getSetCookie().join('; ')
    : thor_headers.get('set-cookie') || '';
  const thor_xsrfToken = thor_json.xsrfToken || thor_json?.data?.xsrfToken || thor_cookieHeader.match(/XSRF-TOKEN=([^;,\s]+)/iu)?.[1] || '';
  for (const thor_headerName of ['valkyr_auth', 'authorization', 'set-cookie']) {
    if (thor_token) break;
    const thor_header = thor_headers.get(thor_headerName) || '';
    const thor_match = thor_headerName === 'authorization'
      ? thor_header.match(/^Bearer\s+(.+)$/iu)
      : thor_header.match(/(?:VALKYR_AUTH|jwtSession)=([^;,\s]+)/iu) || [null, thor_headerName === 'valkyr_auth' ? thor_header : ''];
    if (thor_match?.[1]) thor_token = thor_match[1];
  }
  return { token: thor_token, xsrfToken: String(thor_xsrfToken) };
}

function tokenIsClearlyReadOnly(thor_token) {
  try {
    const thor_payload = JSON.parse(Buffer.from(thor_token.split('.')[1], 'base64url').toString('utf8'));
    const thor_roles = [...(thor_payload.roles || []), ...(thor_payload.roleList || []), ...(thor_payload.authorities || []), ...(thor_payload.authorityList || [])];
    const thor_scopes = thor_payload.scopes || [];
    return thor_roles.every((thor_role) => ['EVERYONE', 'FREE'].includes(thor_role)) && thor_scopes.every((thor_scope) => thor_scope === 'SCOPE_schema.read');
  } catch {
    return false;
  }
}

export async function login(thor_credentials, thor_connection = resolveConnection()) {
  const thor_apiBase = normalizeApiBase(thor_connection.apiBase);
  const thor_basic = thor_connection.kind === 'local';
  const thor_loginUrl = thor_basic ? `${thor_apiBase}/UserPreferences/me` : `${thor_apiBase}/${thor_loginPath.replace(/^\//u, '')}`;
  const thor_attempts = Math.max(1, Number(process.env.GRAYMATTER_HTTP_RETRIES || 4));
  let thor_lastError;
  for (let thor_attempt = 1; thor_attempt <= thor_attempts; thor_attempt += 1) {
    const thor_controller = new AbortController();
    const thor_timeout = setTimeout(() => thor_controller.abort(), Number(process.env.GRAYMATTER_LOGIN_TIMEOUT_MS || 60000));
    try {
      const thor_response = await fetch(thor_loginUrl, {
        method: thor_basic ? 'GET' : 'POST',
        headers: thor_basic
          ? { accept: 'application/json', authorization: `Basic ${Buffer.from(`${thor_credentials.username}:${thor_credentials.password}`).toString('base64')}` }
          : { accept: 'application/json', 'content-type': 'application/json' },
        body: thor_basic ? undefined : JSON.stringify({ username: thor_credentials.username, password: thor_credentials.password }),
        redirect: 'manual',
        signal: thor_controller.signal
      });
      const thor_body = await thor_response.text();
      if (!thor_response.ok) {
        const thor_error = new Error(thor_response.status === 401 ? 'GrayMatter username or password was not accepted.' : `GrayMatter sign-in failed (HTTP ${thor_response.status}).`);
        thor_error.retryable = thor_response.status >= 500 || thor_response.status === 429;
        throw thor_error;
      }
      if (thor_basic) {
        let thor_principal;
        try { thor_principal = JSON.parse(thor_body); } catch { /* Reject a non-API response. */ }
        if (String(thor_principal?.username || '').toLowerCase() !== thor_credentials.username.toLowerCase()) {
          throw new Error('This server did not confirm the GrayMatter Lite account. Check its URL and instance type.');
        }
        return { token: '', xsrfToken: '' };
      }
      const { token: thor_token, xsrfToken: thor_xsrfToken } = sessionFromResponse(thor_body, thor_response.headers);
      if (!thor_token) throw new Error('GrayMatter signed in but the server did not return a usable session.');
      if (process.env.GRAYMATTER_ALLOW_READONLY_TOKEN !== '1' && tokenIsClearlyReadOnly(thor_token)) {
        throw new Error('GrayMatter issued a read-only session. This account needs memory write access.');
      }
      return { token: thor_token, xsrfToken: thor_xsrfToken };
    } catch (thor_error) {
      thor_lastError = thor_error;
      const thor_retryable = thor_error.retryable || thor_error.name === 'AbortError' || thor_error instanceof TypeError;
      if (!thor_retryable || thor_attempt === thor_attempts) throw thor_error;
      await new Promise((thor_resolve) => setTimeout(thor_resolve, Math.min(1000 * thor_attempt, 3000)));
    } finally {
      clearTimeout(thor_timeout);
    }
  }
  throw thor_lastError;
}

export function storeSession(thor_username, thor_token, thor_connection = resolveConnection()) {
  const thor_service = thor_connection.keychainService;
  writeCredential(thor_service, thor_username, thor_token);
  if (!thor_connection.profileName && process.env.GRAYMATTER_KEYCHAIN_UPDATE_DEFAULT !== '0') {
    writeCredential(thor_service, 'default', thor_token);
    writeCredential(`${thor_service}_USERNAME`, 'default', thor_username);
  }
  deleteCredential(`${thor_service}_PASSWORD`, thor_username);
}

async function main() {
  const thor_mode = process.argv[2] || 'keychain';
  if (!['keychain', 'env', 'token', 'read-token'].includes(thor_mode)) throw new Error('Usage: gm-auth.mjs [keychain|env|token|read-token]');
  if (thor_mode === 'read-token') {
    process.stdout.write(readStoredToken());
    return;
  }
  const thor_environmentCredentials = Boolean((process.env.GRAYMATTER_USERNAME || process.env.VALKYR_USERNAME) && (process.env.GRAYMATTER_PASSWORD || process.env.VALKYR_PASSWORD));
  const thor_maxAttempts = Math.max(1, Number(process.env.GRAYMATTER_MAX_INTERACTIVE_ATTEMPTS || 5));
  let thor_connection = resolveConnection();
  const thor_boundConnection = thor_connection;
  if (thor_connection.blended) throw new Error('Select one GrayMatter account profile before signing in.');
  let thor_credentials = await collectCredentials({ connection: thor_connection });
  let thor_session;
  for (let thor_attempt = 1; thor_attempt <= thor_maxAttempts; thor_attempt += 1) {
    if (!thor_credentials.username || !thor_credentials.password) throw new Error('Both a GrayMatter username and password are required.');
    try {
      const thor_apiBase = normalizeApiBase(thor_credentials.apiBase || thor_connection.apiBase);
      const thor_kind = thor_credentials.kind || thor_connection.kind;
      if (!['local', 'hosted'].includes(thor_kind)) throw new Error('Choose a GrayMatter Lite or ValkyrAI instance.');
      if (process.env.GRAYMATTER_KEYCHAIN_UPDATE_DEFAULT === '0'
        && (thor_apiBase !== thor_boundConnection.apiBase || thor_kind !== thor_boundConnection.kind || thor_credentials.username !== thor_boundConnection.username)) {
        throw new Error('Use this profile\'s configured server and username. Run gm-login separately to connect another instance or account.');
      }
      if (thor_apiBase !== thor_connection.apiBase || thor_kind !== thor_connection.kind
        || (thor_connection.profileName && thor_credentials.username !== thor_connection.username)) {
        thor_connection = resolveConnection({ VALKYR_API_BASE: thor_apiBase, GRAYMATTER_LIGHT_MODE: thor_kind === 'local' ? 'true' : 'false', GRAYMATTER_PROFILES_FILE: process.env.GRAYMATTER_PROFILES_FILE, GRAYMATTER_STATE_DIR: process.env.GRAYMATTER_STATE_DIR });
      }
      thor_connection = { ...thor_connection, apiBase: thor_apiBase, kind: thor_kind, username: thor_credentials.username };
      thor_session = await login(thor_credentials, thor_connection);
      break;
    } catch (thor_error) {
      if (thor_environmentCredentials || thor_attempt === thor_maxAttempts) throw thor_error;
      thor_credentials = await collectCredentials({
        forcePrompt: true,
        defaultUsername: thor_credentials.username,
        connection: thor_connection,
        errorMessage: `${thor_error.message} Check your details and try again.`
      });
    }
  }
  const thor_token = thor_session.token;
  if (thor_mode === 'token' && thor_connection.kind === 'local') throw new Error('GrayMatter Lite uses a local account, not a session token. Use gm-login keychain to connect.');
  if (thor_mode !== 'token') {
    if (thor_connection.kind === 'hosted') storeSession(thor_credentials.username, thor_token, thor_connection);
    else thor_connection.password = thor_credentials.password;
    if (process.env.GRAYMATTER_KEYCHAIN_UPDATE_DEFAULT !== '0') saveConnection(thor_connection);
  }
  if (thor_mode === 'env') {
    const thor_quote = (value) => `'${String(value).replace(/'/gu, `'\\''`)}'`;
    const thor_environment = connectionEnvironment(thor_connection);
    process.stdout.write('unset GRAYMATTER_PROFILE GRAYMATTER_ACTIVE_PROFILE GRAYMATTER_PROFILE_MODE GRAYMATTER_PROFILES GRAYMATTER_BLEND_PROFILES GRAYMATTER_PROFILE_RESOLVED GRAYMATTER_LIGHT_MODE GRAYMATTER_LIGHT_USERNAME GRAYMATTER_LIGHT_PASSWORD VALKYR_JWT_SESSION VALKYR_AUTH GRAYMATTER_XSRF_TOKEN\n');
    for (const thor_name of ['VALKYR_API_BASE', 'VALKYR_KEYCHAIN_SERVICE', 'GRAYMATTER_PROFILE_MODE', 'GRAYMATTER_ACTIVE_PROFILE', 'GRAYMATTER_PROFILE', 'GRAYMATTER_USERNAME', 'GRAYMATTER_LIGHT_MODE', 'GRAYMATTER_LIGHT_USERNAME', 'GRAYMATTER_LIGHT_PASSWORD']) {
      if (thor_environment[thor_name]) process.stdout.write(`export ${thor_name}=${thor_quote(thor_environment[thor_name])}\n`);
    }
    process.stdout.write(`export VALKYR_AUTH_TOKEN=${thor_quote(thor_token)}\n`);
    if (thor_session.xsrfToken) process.stdout.write(`export GRAYMATTER_XSRF_TOKEN=${thor_quote(thor_session.xsrfToken)}\n`);
  } else if (thor_mode === 'token') {
    process.stdout.write(`${thor_token}\n`);
  }
  process.stderr.write(thor_connection.kind === 'local'
    ? `Connected to GrayMatter Lite at ${thor_connection.apiBase}. Local account credentials stored in the private profile credential file.\n`
    : thor_mode === 'token'
    ? 'GrayMatter sign-in complete; password was not saved.\n'
    : `GrayMatter sign-in complete. Session stored in ${thor_platform === 'win32' ? 'Windows Credential Manager' : thor_platform === 'darwin' ? 'macOS Keychain' : 'the system credential vault'}; password was not saved.\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((thor_error) => {
    process.stderr.write(`GrayMatter sign-in failed: ${thor_error.message}\n`);
    let thor_isCloud = false;
    try { thor_isCloud = resolveConnection().apiBase === CLOUD_API_BASE; } catch { /* Keep the original routing error. */ }
    if (thor_isCloud) {
      process.stderr.write(`Create a free account: ${thor_signupUrl}\n`);
      process.stderr.write(`Recover access: ${thor_recoveryUrl}\n`);
    } else process.stderr.write('Use the account created on your selected local or self-hosted instance.\n');
    process.exitCode = 4;
  });
}
