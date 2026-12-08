import { expect } from '@playwright/test';

export const signupPath = '/graymatter/cloud/signup';

export async function connectForm(page) {
  await expect(page.getByRole('heading', { name: 'Connect GrayMatter', exact: true })).toBeVisible();
  const signIn = page.getByRole('button', { name: 'Sign in to Valkyr Cloud' });
  const form = page.locator('form').filter({ has: signIn });
  await expect(form.getByLabel('Username or email')).toBeEditable();
  const password = form.getByLabel('Password', { exact: true });
  await expect(password).toBeEditable();
  await expect(password).toHaveAttribute('type', 'password');
  await expect(signIn).toBeEnabled();
  return form;
}

export async function signupForm(page) {
  await expect(page.getByRole('heading', { name: 'Create a free Valkyr Cloud account' })).toBeVisible();
  const submit = page.getByRole('button', { name: 'Register Account' });
  await expect(submit).toBeVisible();
  const form = page.locator('form').filter({ has: submit });
  for (const name of ['firstName', 'lastName', 'username', 'email', 'password']) {
    await expect(form.locator(`input[name="${name}"]`)).toBeEditable();
  }
  await expect(form.locator('input[name="password"]')).toHaveAttribute('type', 'password');
  await expect(form.getByRole('checkbox', { name: /read and agree/i })).toBeVisible();
  return { form, submit };
}
