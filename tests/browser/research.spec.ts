import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

/** Share the contributor session across the reviewer's withdrawal. */
export async function inspectExpansion(page: Page, withdraw: () => Promise<void>) {
  const editor = page.getByRole('textbox', { name: 'Message Turi' });
  const log = page.getByRole('log');
  const ask = async (text: string, answer: RegExp) => {
    await editor.fill(text);
    await editor.press('Enter');
    await log.getByText(text, { exact: true }).waitFor();
    await log.getByText(answer).waitFor();
    return log.innerText();
  };
  const query = 'Evaluate Alder Procurement expansion.';
  const trial = await log.innerText();
  assert.match(trial, /Rin receives 10 cases over 30 days/);
  assert.match(trial, /Target 1 day from 2 days/);
  assert.match(trial, /Reviewer time stays at 20 minutes/);
  assert.match(trial, /No labor savings or maturity gain verified/);
  assert.match(trial, /duplicate approval or missing reconciliation/);
  const paused = await ask(
    'Recheck Alder Procurement after interruption.',
    /Risk check incomplete/,
  );
  assert.doesNotMatch(paused, /Rin|Trial only|Verify the approver/);
  await withdraw();
  const removed = await ask(
    'Research Alder’s relationship with Vercel.',
    /Current support required/,
  );
  assert.doesNotMatch(removed, /Ledger|Campaigns|Rin/);
  const absent = await ask(query, /Current support required/);
  assert.doesNotMatch(absent, /Rin|Trial only|Verify the approver/);
}

export async function inspectBroad(page: Page) {
  const editor = page.getByRole('textbox', { name: 'Message Turi' });
  await editor.fill('Research Alder’s relationship with Vercel.');
  await editor.press('Enter');
  const response = await page
    .getByRole('log')
    .getByText(/Ledger.*production.*Rin.*Alder.*91.*108/)
    .innerText();
  assert.match(response, /Campaigns.*demo/);
  assert.doesNotMatch(response, /Campaigns.*production/);
}
