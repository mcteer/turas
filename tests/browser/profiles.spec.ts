import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

import { converse, homeConversation } from './conversation.spec.ts';
import { deliveryChanges, engagements } from './engagements.spec.ts';
import { milestones } from './milestones.spec.ts';
export async function profiles(
  page: Page,
  review: () => Promise<void>,
  step: (id: string) => void,
) {
  step('directory');
  await page.goto('http://127.0.0.1:3000/customer-profiles');
  await page.getByRole('heading', { name: 'Customer Profiles', exact: true }).waitFor();
  assert.equal(
    await page.locator('header span').first().textContent(),
    'Delivery / Customer Profiles',
  );
  assert.equal(await page.locator('.sideGroup button svg[aria-hidden=true]').count(), 3);
  await page.getByRole('button', { name: 'Current Engagements', exact: true }).waitFor();
  assert.equal(await page.locator('#chatAccount svg[aria-hidden=true]').count(), 1);
  assert.equal(
    await page
      .getByRole('button', { name: 'Rollback basics' })
      .locator('svg[aria-hidden=true]')
      .count(),
    1,
  );
  assert.equal(await page.locator('.customerSearch svg[aria-hidden=true]').count(), 2);
  const search = page.getByRole('searchbox', { name: 'Search Customers' });
  await page.getByRole('button', { name: 'Watch 0' }).click();
  await page.getByRole('button', { name: 'Clear Filters' }).click();
  await search.fill('absent');
  await page.getByText('No customers match these filters.').waitFor();
  await page.getByRole('button', { name: 'Clear Filters' }).click();
  const tile = page.getByRole('link', { name: /Alder Procurement/ });
  // Read the same assessment concurrently. Both readers must finish before
  // any delivery write, and the UI must resolve to the same selection.
  const assessment = new URL(await tile.evaluate((link) => (link as HTMLAnchorElement).href));
  assessment.searchParams.set('tab', 'Maturity');
  async function checkTabs() {
    await tile.click();
    assert.doesNotMatch(page.url(), /Alder|Procurement/i);
    await page.locator('.overview .journey button').first().waitFor();
    assert.equal(await page.locator('.overview .journey button').count(), 7);
    const brief = page.getByRole('button', { name: 'Account Brief', exact: true });
    await brief.click();
    const dialog = page.getByRole('dialog', { name: /Account Brief/ });
    await dialog.waitFor();
    assert.match(await dialog.innerText(), /Alder Procurement/);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    assert.ok(await brief.evaluate((el) => el.matches(':focus')));
    await page.getByRole('button', { name: 'View assessment' }).click();
    await page
      .locator('nav button[aria-current="page"]:focus')
      .filter({ hasText: 'Maturity' })
      .waitFor();
    assert.equal(page.url(), assessment.href);
    step('tabs');
    for (const name of [
      'Products',
      'Engagements',
      'Sentiment',
      'Timeline',
      'Overview',
      'Maturity',
    ]) {
      const button = page.getByRole('button', { name, exact: true });
      // Exercise keyboard activation as well as pointer navigation.
      await button.press('Enter');
      await page
        .locator('button[aria-current=page]')
        .getByText(name, { exact: true })
        .or(page.locator('button[aria-current=page]').filter({ hasText: name }))
        .first()
        .waitFor();
    }
    await page.reload();
    await page.getByRole('heading', { name: 'Workload Maturity' }).waitFor();
    step('milestone');
    await milestones(page, false);
  }
  const second = await page.context().newPage();
  second.setDefaultTimeout(5000);
  try {
    async function checkSecond() {
      step('second');
      await second.goto(assessment.href);
      await milestones(second, false);
      step('chat');
      await converse(second, false, step);
    }
    const readers = await Promise.allSettled([checkTabs(), checkSecond()]);
    for (const reader of readers) if (reader.status === 'rejected') throw reader.reason;
    await deliveryChanges(second, step);
    await review();
    step('reload');
    const checks = await Promise.allSettled(
      [page, second].map(async (tab) => {
        await tab.reload();
        await milestones(tab, true);
      }),
    );
    for (const check of checks) if (check.status === 'rejected') throw check.reason;
    // Once both tabs have independently reloaded the approved milestone,
    // the profile return journey and fresh Home chat have separate selections.
    const journeys = await Promise.allSettled([
      checkReturn(),
      homeConversation(second).then(() => engagements(second, step)),
    ]);
    for (const journey of journeys) if (journey.status === 'rejected') throw journey.reason;
  } finally {
    await second.close();
  }
  async function checkReturn() {
    step('switch');
    await page
      .getByRole('combobox', { name: 'Workload', exact: true })
      .selectOption({ label: 'Alder Engineering' });
    await page.getByText(/recovery-closed/).waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /S2.monitor/);
    step('chat');
    await converse(page, true, step);
    step('return');
    await page.getByRole('link', { name: 'Customer Profiles', exact: true }).click();
    await tile.waitFor();
    assert.equal(new URL(page.url()).search, '');
    await page
      .getByRole('link', { name: /Alder Engineering/ })
      .and(page.locator(':focus'))
      .waitFor();
    await page.goto('http://127.0.0.1:3000/customer-profile-details?selection=unknown');
    await page.getByText('Customer Profiles unavailable.').waitFor();
    assert.doesNotMatch(await page.locator('body').innerText(), /Alder/);
  }
}
