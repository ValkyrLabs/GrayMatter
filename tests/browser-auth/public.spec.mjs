import { expect, test } from '@playwright/test';
import { connectForm, signupForm, signupPath } from './forms.mjs';

const login = new URL('https://api-0.valkyrlabs.com/login');
const website = new URL('https://valkyrlabs.com');
const origins = new Set([login.origin, website.origin]);

for (const [size, viewport] of [
  ['desktop', { width: 1280, height: 900 }],
  ['narrow', { width: 390, height: 844 }],
]) {
  test(`normal GrayMatter sign-in opens the Cloud signup form (${size}, read-only)`, async ({ context, page }) => {
    // Enforce a read-only browser at the production boundary. No credentials,
    // registration, OAuth POSTs, analytics POSTs, or uploaded auth artifacts.
    await context.route('**/*', route => {
      const request = route.request();
      const origin = new URL(request.url()).origin;
      return origins.has(origin) && ['GET', 'HEAD', 'OPTIONS'].includes(request.method())
        ? route.continue() : route.abort();
    });
    await page.setViewportSize(viewport);
    const response = await page.goto(login.href, { waitUntil: 'domcontentloaded' });
    expect(response?.status(), 'public sign-in page HTTP status').toBe(200);
    expect(new URL(page.url()).origin).toBe(login.origin);
    await connectForm(page);

    const create = page.getByRole('link', { name: /create a free valkyr cloud account/i });
    const href = new URL(await create.getAttribute('href'), page.url());
    expect(href.origin).toBe(website.origin);
    expect(href.pathname).toBe(signupPath);
    const [signup] = await Promise.all([page.waitForEvent('popup'), create.click()]);
    await signup.setViewportSize(viewport);
    await expect(signup).toHaveURL(url => url.origin === website.origin && url.pathname === signupPath);
    const { submit } = await signupForm(signup);
    await expect(signup.getByText(/no payment method required/i)).toBeVisible();
    await submit.scrollIntoViewIfNeeded();
    await expect(submit).toBeInViewport();
  });
}
