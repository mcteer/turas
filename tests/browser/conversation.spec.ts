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
  const current = await log.innerText();
  assert.match(current, /20 → 20 minutes/);
  assert.doesNotMatch(
    current,
    /saved (?:hours|minutes)|labou?r savings|promoted|S2\.monitor · passed/i,
  );
  assert.match(current, /S2\.monitor/);
  assert.equal((await log.innerText()).includes('S2.recovery'), !accepted);
  step('follow');
  await page.reload();
  await open.click();
  await ask('What proof is still missing?', /S2.monitor/);
  step('subject');
  await ask('What about Alder Engineering?', /Rollback/);
  assert.doesNotMatch(await log.innerText(), /Procurement|2 → 1 days|20 → 20 minutes/);
  await ask('What is a rollback?', /previous working version/);
  assert.doesNotMatch(await log.innerText(), /S2\.|Alder/);
  await ask('What proof is still missing?', /Which customer and workload/);
}

export async function homeConversation(page: Page) {
  await page.goto('http://127.0.0.1:3000/');
  const editor = page.getByRole('textbox', { name: 'Message Turi' });
  const log = page.getByRole('log');
  const reset = page.getByRole('button', { name: 'New Chat', exact: true });
  const ask = async () => {
    await editor.fill('What about Alder Procurement?');
    await editor.press('Enter');
  };
  await ask();
  await log.getByText(/2 → 1 days/).waitFor();
  await reset.click();
  assert.equal(await log.innerText(), '');
  await page.getByRole('button', { name: 'Workload brief', exact: true }).click();
  await log.getByText(/S2.monitor/).waitFor();
  await reset.click();
  // Hold a late reply until after reset. It must not restore a subject or an answer.
  const gate = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  await page.route(
    '**/view',
    async (route) => {
      const response = await route.fetch();
      pending.resolve();
      await gate.promise;
      try {
        await route.fulfill({ response });
      } finally {
        done.resolve();
      }
    },
    { times: 1 },
  );
  await ask();
  await pending.promise;
  await reset.click();
  gate.resolve();
  await done.promise;
  await editor.fill('What proof is still missing?');
  await editor.press('Enter');
  await log.getByText(/Which customer and workload/).waitFor();
  assert.doesNotMatch(await log.innerText(), /Alder|S2\./);
}
