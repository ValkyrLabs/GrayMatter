import { createHash, randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { connectForm, signupForm, signupPath } from './forms.mjs';

function isolatedOrigin(name) {
  const raw = process.env[name];
  if (!raw) throw new Error(`${name} must point to the disposable loopback test stack.`);
  const url = new URL(raw);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.origin !== raw) {
    throw new Error(`${name} must be an explicit http://127.0.0.1:PORT origin.`);
  }
  return url.origin;
}

const nonce = () => randomBytes(24).toString('base64url');

test('creates a fresh GrayMatter account, signs in from a signed-out browser, and reads memory', async ({ context, page, request }) => {
  const website = isolatedOrigin('GRAYMATTER_SIGNUP_TEST_WEB_ORIGIN');
  const api = isolatedOrigin('GRAYMATTER_SIGNUP_TEST_API_ORIGIN');
  const origins = new Set([website, api]);
  // No live redirects or submissions, even if handed a production-built website.
  await context.route('**/*', route => origins.has(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  const apiRequest = (path, options) => request.fetch(`${api}${path}`, { maxRedirects: 0, ...options });

  // Only the test client callback is served by the harness; no application
  // signup, login, consent, token issuance, or memory response is stubbed.
  const redirect = `${website}/callback`;
  await context.route(`${redirect}?*`, route => route.fulfill({ status: 200, body: 'OAuth callback received' }));

  const username = `gm-ci-${randomBytes(6).toString('hex')}`;
  const password = `GmCi9!${nonce()}`;
  await page.goto(`${website}${signupPath}?source=chatgpt`);
  const { form, submit } = await signupForm(page);
  for (const [field, value] of Object.entries({ firstName: 'GrayMatter', lastName: 'Test', username, email: `${username}@example.test`, password })) {
    await form.locator(`input[name="${field}"]`).fill(value);
  }
  await form.getByRole('checkbox', { name: /read and agree/i }).check();
  const [signupResponse] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.origin === api && url.pathname === '/v1/auth/signup' && response.request().method() === 'POST';
    }, { timeout: 30_000 }),
    submit.click(),
  ]);
  expect(signupResponse.status(), 'unmocked signup must create an account').toBe(201);
  await expect(page.getByRole('heading', { name: 'Success!', exact: true })).toBeVisible();

  // Clear the signup session so the following Connect dialog really verifies
  // the newly created password instead of relying on an existing account.
  await context.clearCookies();
  expect((await apiRequest('/userinfo')).status(), 'an anonymous client has no account session').toBe(401);
  const registered = await apiRequest('/oauth2/register', { method: 'POST', data: {
    client_name: 'GrayMatter isolated browser test', redirect_uris: [redirect],
    grant_types: ['authorization_code'], response_types: ['code'], scope: 'openid profile memory:read',
  } });
  expect(registered.status(), 'local OAuth client registration').toBe(201);
  const { client_id, client_secret } = await registered.json();
  expect(Boolean(client_id && client_secret), 'local OAuth client credentials issued').toBe(true);

  const state = nonce();
  const verifier = `${nonce()}${nonce()}`;
  const authorization = new URLSearchParams({
    client_id, redirect_uri: redirect, response_type: 'code', scope: 'openid profile memory:read', state,
    code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    resource: api,
  });
  await page.goto(`${api}/oauth2/authorize?${authorization}`);
  await expect(page).toHaveURL(url => url.origin === api && url.pathname === '/login');
  const loginForm = await connectForm(page);
  await loginForm.getByLabel('Username or email').fill(username);
  await loginForm.getByLabel('Password', { exact: true }).fill(password);
  await loginForm.getByRole('button', { name: 'Sign in to Valkyr Cloud' }).click();

  const consent = page.locator('form').filter({ has: page.locator('input[name="client_id"]') });
  await expect(consent).toBeVisible();
  for (const scope of ['profile', 'memory:read']) await consent.locator(`input[name="scope"][value="${scope}"]`).check();
  await consent.getByRole('button', { name: /submit consent|authorize|allow|accept/i }).click();
  await expect(page).toHaveURL(url => url.origin === website && url.pathname === '/callback');
  const callback = new URL(page.url()).searchParams;
  expect(Boolean(callback.get('code') && callback.get('state') === state), 'OAuth code and matching state received').toBe(true);

  const token = await apiRequest('/oauth2/token', { method: 'POST', form: {
    client_id, client_secret, grant_type: 'authorization_code', code: callback.get('code'),
    redirect_uri: redirect, code_verifier: verifier, resource: api,
  } });
  expect(token.status(), 'real token exchange').toBe(200);
  const { access_token } = await token.json();
  expect(Boolean(access_token), 'access token issued').toBe(true);
  const headers = { authorization: `Bearer ${access_token}` };
  const user = await apiRequest('/userinfo', { headers });
  expect(user.status(), 'authenticated account read').toBe(200);
  expect((await user.json()).preferred_username === username, 'correct newly signed-up account').toBe(true);
  const memory = await apiRequest('/v1/MemoryEntry/query', { method: 'POST', headers, data: { query: 'signup-smoke', limit: 1 } });
  expect(memory.status(), 'ordinary account can query its GrayMatter memory').toBe(200);
});
