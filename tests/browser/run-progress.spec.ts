import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';

/** Run on a dedicated isolated page with the delayed controlled child.
 * Reattachment must recover the same ask, even after losing its first reply. */
export async function inspectProgress(page: Page) {
  const requests: { action: string; turn?: string }[] = [];
  page.context().on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/view') {
      const { action, turn } = request.postDataJSON();
      requests.push({ action, turn });
    }
  });
  await page.goto('http://127.0.0.1:3000/');
  await page.locator('dialog[data-ready="true"]').waitFor({ state: 'attached' });
  const editor = page.getByRole('textbox', { name: 'Message Turi' });
  const first = Promise.withResolvers<boolean>();
  await page.route(
    '**/view',
    async (route) => {
      const response = await route.fetch();
      first.resolve(response.ok() && (await response.json()).phase === 'active');
      await route.abort();
    },
    { times: 1 },
  );
  await editor.fill('Check the controlled work order.');
  const [observed] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.request().postDataJSON().action === 'status',
      { timeout: 5000 },
    ),
    editor.press('Enter'),
  ]);
  assert.equal((await observed.json()).phase, 'active');
  assert.ok(await first.promise);
  const cancel = page.getByRole('button', { name: 'Cancel turn', exact: true });
  await cancel.waitFor();
  const started = Date.now();
  await page.reload();
  await cancel.waitFor();
  const second = await page.context().newPage();
  try {
    await second.goto(page.url());
    const peer = second.getByRole('button', { name: 'Cancel turn', exact: true });
    await peer.waitFor();
    await page.waitForFunction(
      () =>
        document
          .querySelector('aside[aria-label="Turn progress"] output')
          ?.textContent?.includes('Still working'),
      undefined,
      { timeout: 15000 },
    );
    assert.ok(Date.now() - started >= 10000);
    const cancelled = (tab: Page, action: string) =>
      tab.waitForResponse(async (response) => {
        const request = response.request();
        if (
          request.method() !== 'POST' ||
          new URL(response.url()).pathname !== '/view' ||
          request.postDataJSON().action !== action ||
          !response.ok()
        )
          return false;
        const body = await response.json();
        return (
          body.status === 'progress' &&
          body.phase === 'cancelled' &&
          body.active === false &&
          body.generation === 1 &&
          body.turn === requests.find((r) => r.action === 'start')?.turn
        );
      });
    await Promise.all([
      cancelled(second, 'cancel'),
      cancelled(page, 'status'),
      peer.press('Enter'),
    ]);
    await cancel.waitFor({ state: 'hidden' });
    await peer.waitFor({ state: 'hidden' });
    assert.equal(requests.filter((r) => r.action === 'start').length, 1);
    const statuses = requests.filter((r) => r.action === 'status');
    assert.ok(
      statuses.length >= 2 &&
        statuses.every((r) => r.turn === requests.find((x) => x.action === 'start')?.turn),
    );
    await page.getByRole('button', { name: 'New Chat', exact: true }).press('Enter');
    assert.equal(new URL(page.url()).hash, '');
    assert.equal(await page.getByRole('log').innerText(), '');
  } finally {
    await second.close();
  }
}
