# GrayMatter browser authentication tests

`npm ci && npx playwright install chromium && npm test` checks the public **Connect GrayMatter** sign-in screen, opens its actual **Create a free Valkyr Cloud account** link, and checks the signup form in desktop and narrow Chromium viewports. GitHub Actions runs this on Linux. It uses no account and blocks non-read requests. A pass does not claim an account was created.

`npm run test:isolated` submits the real form with a fresh synthetic account, discards the signup session, signs into the actual Connect dialog, completes OAuth consent, and reads authenticated GrayMatter data. It requires the real website and API on **disposable loopback** origins, with no production credentials, integrations or mail delivery configured. It generates an address under `example.test`. Start a fresh isolated database for each job; no persistent account fixture, global cleanup, or reviewer account is needed. This does not test the logout button, verification-email delivery, or a third-party sign-in provider.

Run the isolated test after the owning application's CI has started and checked its disposable web/API stack. The two origins must be explicit `http://127.0.0.1:PORT` URLs. Build or configure the frontend for the test API (for example `VITE_basePath=http://127.0.0.1:8080/v1`); a production-pinned build cannot send test signup data to production. The browser and token exchange are restricted to the supplied loopback origins.

```yaml
- name: Test real GrayMatter signup and sign-in
  uses: ValkyrLabs/GrayMatter/tests/browser-auth@<tested-commit-sha>
  with:
    web-origin: http://127.0.0.1:5173
    api-origin: http://127.0.0.1:8080
```

Locally, use the same origins as `GRAYMATTER_SIGNUP_TEST_WEB_ORIGIN` and `GRAYMATTER_SIGNUP_TEST_API_ORIGIN`. The test intentionally fails when either origin is missing or non-loopback. Screenshots, browser storage state, traces, and videos are not published.
