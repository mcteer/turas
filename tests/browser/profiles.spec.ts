import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

import { converse } from './conversation.spec.ts';
import { milestones } from './milestones.spec.ts';
export async function profiles(page: Page, accepted: boolean) {
  await page.goto('http://127.0.0.1:3000/customer-profiles');
  const search = page.getByRole('searchbox', { name: 'Search Customers' });
  await search.fill('absent');
  await page.getByText('No customers match these filters.').waitFor();
  await page.getByRole('button', { name: 'Clear Filters' }).click();
  const tile = page.getByRole('link', { name: /Alder Procurement/ });
  await tile.click();
  assert.doesNotMatch(page.url(), /Alder|Procurement/i);
  for (const name of ['Products', 'Engagements', 'Sentiment', 'Timeline', 'Overview', 'Maturity']) {
    const button = page.getByRole('button', { name, exact: true });
    await button.click();
    await page
      .locator('button[aria-current=page]')
      .getByText(name, { exact: true })
      .or(page.locator('button[aria-current=page]').filter({ hasText: name }))
      .first()
      .waitFor();
  }
  await page.reload();
  await page.getByRole('heading', { name: 'Workload Maturity' }).waitFor();
  await milestones(page, accepted);
  await page.getByLabel('Workload', { exact: true }).selectOption({ label: 'Alder Engineering' });
  await page.getByText(/recovery-closed/).waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /S2.monitor/);
  await converse(page, accepted);
  await page.getByRole('link', { name: 'Customer Profiles', exact: true }).click();
  await tile.waitFor();
  await page.goto('http://127.0.0.1:3000/customer-profile-details?selection=unknown');
  await page.getByText('Customer Profiles unavailable.').waitFor();
  assert.doesNotMatch(await page.locator('body').innerText(), /Alder/);
}
