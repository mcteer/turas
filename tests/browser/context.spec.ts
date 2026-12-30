import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import type { Browser } from 'playwright-core';
import { inspectKnowledgeTurn } from './knowledge-turn.spec.ts';

export async function contextReview(browser: Browser) {
  let stage = 'cm-launch';
  const key = readFileSync('/tmp/view-management', 'utf8');
  unlinkSync('/tmp/view-management');
  assert.match(key, /^[a-f0-9]{32}$/);
  const origin = 'http://127.0.0.1:3003';
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 390, height: 844 },
    timezoneId: 'UTC',
    locale: 'en-US',
  });
  try {
    let blocked = false;
    await context.route('**/*', async (route) => {
      if (new URL(route.request().url()).origin !== origin) {
        blocked = true;
        return route.abort();
      }
      await route.continue({ headers: { ...route.request().headers(), 'x-view-ticket': key } });
    });
    await context.routeWebSocket('**/*', async (s) => {
      blocked = true;
      await s.close();
    });
    const page = await context.newPage();
    page.on('pageerror', () => {
      blocked = true;
    });
    page.setDefaultTimeout(7500);
    stage = 'cm-session';
    await page.goto(origin);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const press = async (name: string) => {
      await button(name).focus();
      await page.keyboard.press('Enter');
    };
    stage = 'cm-navigation';
    await press('Open Menu');
    await press('Context Management, 2 submissions pending review');
    await page.getByRole('heading', { name: 'Context Management' }).waitFor();
    assert.equal(await page.locator('main.shell').getAttribute('data-drawer'), 'closed');
    assert.equal(await page.locator('#cmPendingCount').textContent(), '2');
    stage = 'cm-layout';
    await page.locator('.cmDetail').waitFor();
    await page.locator('.cmBy').getByText('Synthetic user', { exact: true }).waitFor();
    for (const [width, height] of [
      [390, 844],
      [1440, 900],
    ]) {
      await page.setViewportSize({ width, height });
      await page.locator('.cmCrumb strong').waitFor();
      const boxes = await page
        .locator('#contextAdmin, .cmWrap, .cmList, .cmDetail')
        .evaluateAll((elements) =>
          elements.map((el) => ({
            width: el.clientWidth,
            overflow: el.scrollWidth - el.clientWidth,
          })),
        );
      assert.equal(boxes.length, 4);
      assert.ok(boxes.every((box) => box.width >= 320 && box.overflow === 0));
    }
    await press('Filters');
    await page
      .getByRole('combobox', { name: 'Customer Or Shared', exact: true })
      .selectOption('shared');
    await page.getByText('No Results', { exact: true }).waitFor();
    assert.equal(await page.locator('#cmPendingCount').textContent(), '2');
    await press('Clear');
    await press('Filters');
    stage = 'cm-dialog';
    await press('Return For Revision');
    await page.keyboard.press('Escape');
    await page.locator('button:focus', { hasText: 'Return For Revision' }).waitFor();
    stage = 'cm-approve';
    await press('Approve Context');
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('button', { name: 'Approve Context' }).press('Enter');
    stage = 'cm-refresh';
    await button('Context Management, 1 submission pending review').waitFor();
    await press('Return For Revision');
    await dialog.getByRole('button', { name: 'Return For Revision' }).press('Enter');
    assert.ok(await dialog.isVisible());
    stage = 'cm-return';
    await dialog.getByRole('textbox').fill('Clarify scope');
    await dialog.getByRole('button', { name: 'Return For Revision' }).press('Enter');
    await page.getByText('Review Complete', { exact: true }).waitFor();
    assert.equal(await page.locator('#cmPendingCount').count(), 0);
    stage = 'cm-search';
    await press('Search Context');
    const idle = page.getByText('Find Customer Or Shared Context', { exact: true });
    await idle.waitFor();
    await press('Filters');
    await page.getByLabel('Updated From', { exact: true }).fill('2026-03-02');
    await page.getByLabel('Updated Through', { exact: true }).fill('2026-03-01');
    await page.getByText('Check Date Range', { exact: true }).waitFor();
    await press('Clear');
    await idle.waitFor();
    await press('Filters');
    await page.getByRole('searchbox', { name: 'Search Reviewed Notes' }).fill('Procurement');
    await page.keyboard.press('Enter');
    stage = 'cm-history';
    await press('Record History');
    await dialog.getByText('approve', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    stage = 'cm-retrieval';
    await inspectKnowledgeTurn(
      browser,
      async () => {
        stage = 'cm-remove';
        await press('Remove Context');
        await dialog.getByRole('textbox').fill('Superseded');
        await dialog.getByRole('button', { name: 'Remove Context' }).press('Enter');
        await page.getByText('No Results', { exact: true }).waitFor();
      },
      (value) => {
        stage = value;
      },
    );
    assert.equal(
      await page.evaluate(async () => {
        const response = await fetch('/view', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ version: 3, action: 'finish' }),
        });
        return response.status;
      }),
      200,
    );
    assert.equal(blocked, false);
  } catch (error) {
    writeFileSync('/tmp/context-failure', stage, { flag: 'wx' });
    throw error;
  } finally {
    await context.close();
  }
}
