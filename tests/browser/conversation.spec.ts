import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

export async function converse(page: Page, accepted: boolean, step: (id: string) => void) {
  const open = page.getByRole('button', { name: 'Open Turi' });
  await open.click();
  const editor = page.getByRole('textbox', { name: 'Message Turi' });
  async function ask(input: string, output: RegExp) {
    await editor.fill(input);
    await editor.press('Enter');
    await page.getByRole('log').getByText(output).waitFor();
  }
  await ask(
    'What changed for Alder Procurement, who runs it and what proof is missing?',
    /2 → 1 days/,
  );
  const log = page.getByRole('log');
  assert.match(await log.innerText(), /20 → 20 minutes/);
  assert.equal((await log.innerText()).includes('S2.recovery'), !accepted);
  step('follow');
  await page.reload();
  await open.click();
  await ask('What proof is still missing?', /S2.monitor/);
  step('subject');
  await ask('What about Alder Engineering?', /Rollback/);
  assert.doesNotMatch(await log.innerText(), /Procurement/);
  await ask('What is a rollback?', /previous working version/);
  assert.doesNotMatch(await log.innerText(), /S2\.|Alder/);
  await ask('What proof is still missing?', /Which customer and workload/);
}
