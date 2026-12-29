import assert from 'node:assert/strict';
import type { Page } from 'playwright';

export async function assertGeneralHome(page: Page) {
  const main = page.getByRole('main');
  assert.equal(await main.count(), 1);
  assert.equal(await page.title(), 'Turas');
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  assert.equal(await main.getByRole('heading', { name: 'Turi', exact: true }).count(), 1);
  assert.equal(
    await page.locator('#sections button,#historyItems button, #chatAccount').count(),
    0,
  );
  assert.equal((await main.textContent())?.replace(/\s/g, ''), 'TurasNewChatNewChatTuriGeneral');
  assert.equal(
    await main
      .locator(
        'a,iframe,object,embed,[contenteditable],form[action]:not(.logout[action="/session"][method="post"]), [hidden], input:not([name="appearance"],[aria-label="Search Chats"]), [formaction], img, script, style, template, [data-customer]',
      )
      .count(),
    0,
  );
  assert.equal(await main.locator('input[aria-label="Search Chats"]:enabled').count(), 0);
  assert.equal(await main.locator('textarea').count(), 1);
  assert.equal(
    (await page.locator('body').innerText()).replace(/\s/g, ''),
    (await main.innerText()).replace(/\s/g, ''),
  );
  assert.equal(await main.getByRole('button', { name: 'Sign out' }).count(), 1);
  const input = page.getByRole('textbox', { name: 'Message Turi' });
  assert.equal(await input.count(), 1);
  assert.equal(await page.getByRole('button', { name: 'Send Message' }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: 'New Chat', exact: true }).count(), 1);
  const options = main.locator('input[name="appearance"]');
  assert.equal(await options.count(), 3);
  for (const [index, value] of ['light', 'dark', 'system'].entries())
    assert.equal(await options.nth(index).getAttribute('value'), value);
}

export async function interact(page: Page) {
  await assertGeneralHome(page);
  const input = page.getByRole('textbox', { name: 'Message Turi' });
  await page.getByRole('radio', { name: 'Light' }).check();
  await page.locator('html[data-theme=light]').waitFor();
  await input.fill('x'.repeat(2001));
  assert.ok(await page.getByRole('button', { name: 'Send Message' }).isDisabled());
  await input.press('Enter');
  assert.equal(await page.getByRole('log').textContent(), '');
  await input.fill('What is a rollback?');
  await input.press('Enter');
  await page
    .getByRole('log')
    .getByText(/previous working version/)
    .waitFor();
  await page.getByRole('button', { name: 'New Chat', exact: true }).click();
  assert.equal(await page.getByRole('log').textContent(), '');
  await page.locator('textarea:focus').waitFor();
  const initial = page.viewportSize();
  assert.ok(initial);
  await page.setViewportSize({ width: 390, height: 844 });
  const menu = page.getByRole('button', { name: 'Open Menu' });
  await menu.click();
  await page.locator('#sidebar button:focus').waitFor();
  assert.equal(await page.locator('#turi[inert],header[inert]').count(), 2);
  await page.locator('textarea').evaluate((el) => el.focus());
  assert.equal(await page.locator('#sidebar button:focus').count(), 1);
  await page.keyboard.press('Escape');
  await page.locator('header button:focus').waitFor();
  await menu.click();
  await page.locator('#sidebar button:focus').waitFor();
  await page.setViewportSize(initial);
  await page.locator('main[data-drawer=closed]').waitFor();
  await input.waitFor();
  await page.getByRole('radio', { name: 'Dark' }).check();
  await page.locator('html[data-theme=dark]').waitFor();
}
