import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
export async function milestones(page: Page, accepted: boolean) {
  const stage = page.getByRole('button', { name: /Production Confidence/ });
  await stage.click();
  const overlay = page.getByRole('dialog', { name: 'Production Confidence' });
  await overlay.waitFor();
  assert.match(await overlay.innerText(), /S2.monitor/);
  const text = await overlay.innerText();
  assert.equal(/S2.recovery · passed/.test(text), accepted);
  assert.doesNotMatch(text, /S2\.monitor · passed|promoted|labou?r savings/i);
  assert.equal((text.match(/S2\.recovery · passed/g) ?? []).length, Number(accepted));
  await page.keyboard.press('Escape');
  await overlay.waitFor({ state: 'hidden' });
  assert.ok(await stage.evaluate((el) => el.matches(':focus')));
}
