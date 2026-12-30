import assert from 'node:assert/strict';
import type { Browser } from 'playwright-core';

export async function inspectKnowledgeTurn(browser: Browser, withdraw: () => Promise<void>) {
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
      await log.getByText(answer).waitFor();
    };
    const query = 'Find approved Alder context for Procurement';
    for (const [i, route] of ['/', '/customer-profiles', '/'].entries()) {
      await page.goto(origin + route);
      if (route !== '/') await page.getByRole('button', { name: 'Open Turi' }).click();
      else if (i === 2) await page.getByRole('button', { name: 'Staffing' }).click();
      assert.equal(await page.getByRole('button', { name: /Context Management/ }).count(), 0);
      await ask(query, /Verify the approver before the Procurement rehearsal/);
      assert.doesNotMatch(await log.innerText(), /Check the rollback procedure/);
    }
    await withdraw();
    await ask(query, /No current approved context/);
    assert.doesNotMatch(await log.innerText(), /Verify the approver/);
    await ask(
      'Submit Alder context: Check the owner before the next drill.',
      /Submitted for review/,
    );
    assert.equal(violation, false);
  } finally {
    await context.close();
  }
}
