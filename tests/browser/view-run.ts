import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'playwright-core';
import { contextReview } from './context.spec.ts';

let management: Promise<void> | undefined;
type Suite = { id: string; run(page: Page): Promise<void> };

/** Each approved scenario runs in a fresh browser context with service workers blocked. */
export async function exercise(suites: readonly Suite[], required: readonly string[]) {
  assert.ok(required.length > 0);
  assert.equal(new Set(required).size, required.length);
  assert.deepEqual(
    suites.map((s) => s.id),
    required,
  );
  const { webkit } = await import('playwright-core');
  const browser = await webkit.launch({ headless: true, timeout: 15000 });
  const results = [];
  try {
    assert.equal(browser.version(), '27.2');
    for (const suite of suites) {
      const context = await browser.newContext({
        serviceWorkers: 'block',
        viewport: { width: 1440, height: 900 },
        locale: 'en-US',
        timezoneId: 'UTC',
        colorScheme: 'dark',
      });
      try {
        let blocked = false;
        await context.route('**/*', async (route) => {
          const url = new URL(route.request().url());
          if (url.origin === 'http://127.0.0.1:3000') return route.continue();
          blocked = true;
          await route.abort();
        });
        await context.routeWebSocket('**/*', async (socket) => {
          blocked = true;
          await socket.close();
        });
        context.on('page', (tab) => {
          tab.on('pageerror', () => {
            blocked = true;
          });
        });
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        if (suite.id === 'review') {
          const completion = contextReview(browser);
          management = completion;
          await Promise.all([completion, suite.run(page)]);
          results.push({ id: 'knowledge', version: 1, status: 'passed' });
          results.push({ id: 'research', version: 1, status: 'passed' });
        } else await suite.run(page);
        assert.equal(blocked, false);
      } finally {
        await context.close();
      }
      results.push({ id: suite.id, version: 1, status: 'passed' });
    }
  } finally {
    await browser.close();
  }
  return results;
}

if (import.meta.main) {
  if (process.argv.length === 3) {
    assert.equal(process.argv[2], 'review');
    const { profiles } = await import('./profiles.spec.ts');
    function step(id: string) {
      writeFileSync('/tmp/view-step', id);
    }
    async function review() {
      assert.ok(management);
      await management;
      step('review');
      writeFileSync('/tmp/view-ready', 'before', { flag: 'wx' });
      const deadline = Date.now() + 30000;
      while (!existsSync('/tmp/view-continue')) {
        assert.ok(Date.now() < deadline);
        await delay(50);
      }
    }
    const result = await exercise(
      [{ id: 'review', run: (page) => profiles(page, review, step) }],
      ['review'],
    );
    writeFileSync('/tmp/view-result', JSON.stringify(result), { flag: 'wx' });
    process.exit(0);
  }
  assert.equal(process.argv.length, 2);
  const setup: Suite = {
    id: 'startup',
    async run(page) {
      const response = await page.goto('http://127.0.0.1:3000/');
      assert.equal(response?.status(), 200);
      assert.equal(await page.title(), 'Turas');
      assert.deepEqual(
        await page.evaluate(async () => {
          const reply = await fetch('/view', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ version: 1, action: 'directory' }),
          });
          return [reply.status, reply.headers.get('cache-control'), await reply.json()];
        }),
        [200, 'no-store', { status: 'complete', items: [] }],
      );
      assert.equal(await page.getByRole('main').count(), 1);
    },
  };
  const shell: Suite = {
    id: 'navigation',
    async run(page) {
      await page.goto('http://127.0.0.1:3000/');
      const group = page.locator('#sections .sideGroup').last();
      assert.equal(await group.locator('h2').textContent(), 'Administration');
      assert.deepEqual(await group.getByRole('button').allTextContents(), ['Staffing']);
      const staffing = group.getByRole('button', { name: 'Staffing' });
      await staffing.focus();
      await page.keyboard.press('Enter');
      await group.locator('[aria-current=page]').waitFor();
      await page.locator('#chatAccount').click();
      await page.getByRole('dialog', { name: 'Account' }).waitFor();
      await page.keyboard.press('Escape');
      await page.locator('#chatAccount:focus').waitFor();
      await page.getByRole('button', { name: 'Chat options' }).click();
      await page.getByRole('button', { name: 'Archive', exact: true }).click();
      assert.equal(await page.locator('#historyItems button').count(), 0);
      await page.getByRole('button', { name: 'Archived', exact: true }).click();
      await page.getByRole('button', { name: 'Rollback basics' }).waitFor();
      await page.getByLabel('Search Chats').fill('absent');
      assert.equal(await page.locator('#historyItems button').count(), 0);
      await page.setViewportSize({ width: 390, height: 844 });
      const menu = page.getByRole('button', { name: 'Open Menu' });
      await menu.click();
      await staffing.waitFor();
      await page.keyboard.press('Escape');
      await staffing.waitFor({ state: 'hidden' });
      await page.locator('header button:focus').waitFor();
    },
  };
  const { inspectProgress } = await import('./run-progress.spec.ts');
  console.log(
    JSON.stringify(
      await exercise(
        [setup, shell, { id: 'progress', run: inspectProgress }],
        ['startup', 'navigation', 'progress'],
      ),
    ),
  );
}
