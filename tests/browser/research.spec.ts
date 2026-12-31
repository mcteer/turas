import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

/** Share the contributor session across the reviewer's withdrawal. */
export async function inspectExpansion(page: Page, withdraw: () => Promise<void>) {
  const editor = page.getByRole('textbox', { name: 'Message Turi' });
  const log = page.getByRole('log');
  const ask = async (text: string, answer: RegExp) => {
    await editor.fill(text);
    await editor.press('Enter');
    await log.getByText(answer).waitFor();
    return log.innerText();
  };
  const query = 'Evaluate Alder Procurement expansion.';
  const trial = await ask(query, /Trial only/);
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
  const absent = await ask(query, /Current support required/);
  assert.doesNotMatch(absent, /Rin|Trial only|Verify the approver/);
}
