import assert from 'node:assert/strict';
import type { Browser } from 'playwright-core';
import { inspectBroad, inspectExpansion } from './research.spec.ts';

export async function inspectKnowledgeTurn(
  browser: Browser,
  withdraw: () => Promise<void>,
  step: (stage: string) => void,
) {
  const origin = 'http://127.0.0.1:3000';
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1440, height: 900 },
  });
  try {
    let violation = false;
    await context.route('**/*', (route) => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      violation = true;
      return route.abort();
    });
    await context.routeWebSocket('**/*', async (s) => {
      violation = true;
      await s.close();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', () => {
      violation = true;
    });
    const log = page.getByRole('log');
    const ask = async (text: string, answer: RegExp) => {
      const editor = page.getByRole('textbox', { name: 'Message Turi' });
      await editor.fill(text);
      await editor.press('Enter');
      try {
        await log.getByText(answer).waitFor();
      } catch (error) {
        const rendered = await log.textContent({ timeout: 500 }).catch(() => null);
        if (rendered?.includes('No current approved')) step('cm-no-proof');
        else if (rendered?.includes('unavailable')) step('cm-unavailable');
        else if (rendered?.includes('explain technical')) step('cm-blocked');
        throw error;
      }
    };
    const query = 'Find approved Alder context for Procurement';
    const decisions: string[] = [];
    for (const [i, route] of ['/', '/customer-profiles', '/'].entries()) {
      const stage = ['home', 'profile', 'staff'][i];
      step(`cm-${stage}`);
      await page.goto(origin + route);
      await page.locator('dialog[data-ready="true"]').waitFor({ state: 'attached' });
      if (route !== '/') await page.getByRole('button', { name: 'Open Turi' }).click();
      else if (i === 2) await page.getByRole('button', { name: 'Staffing' }).click();
      assert.equal(await page.getByRole('button', { name: /Context Management/ }).count(), 0);
      step(`cm-${stage}-ask`);
      await ask(query, /Verify the approver before the Procurement rehearsal/);
      assert.match(await log.innerText(), /Alder · Reviewed/);
      assert.match(await log.innerText(), /Keyword results only/);
      assert.doesNotMatch(await log.innerText(), /Check the rollback procedure/);
      await inspectBroad(page);
      await ask('Evaluate Alder Procurement expansion.', /Trial only/);
      decisions.push(await log.getByText(/Trial only/).innerText());
    }
    assert.equal(decisions.length, 3);
    assert.equal(new Set(decisions).size, 1);
    await inspectExpansion(page, withdraw);
    step('cm-withdrawn');
    await ask(query, /No current approved context/);
    assert.doesNotMatch(await log.innerText(), /Verify the approver/);
    step('cm-submit');
    await ask(
      'Submit Alder context: Check the owner before the next drill.',
      /Submitted for review/,
    );
    assert.equal(violation, false);
  } finally {
    await context.close();
  }
}
