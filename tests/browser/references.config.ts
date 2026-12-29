import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { release } from 'node:os';
import { type Browser, type Page, webkit } from '@playwright/test';
import { type Approval, validateReviewer } from '../../scripts/baseline/corrections.ts';

export const locale = 'en-US';
export const timezone = 'UTC';
export const fixed = '2026-12-21T12:00:00Z';
export const platform = [process.platform, process.arch, release()].join('-');
export type Calibration = Omit<Approval, 'digest'> & {
  platform: string;
  browser: string;
  font: string;
};

export async function start(calibration: Calibration) {
  const require = createRequire(import.meta.url);
  assert.equal(require('@playwright/test/package.json').version, '1.66.1');
  assert.equal(require('playwright/package.json').version, '1.66.1');
  assert.ok(typeof calibration.platform === 'string' && calibration.platform.trim());
  const revision = /\/webkit-(\d+)\//.exec(webkit.executablePath())?.[1];
  assert.equal(
    revision,
    process.platform === 'darwin' && release().startsWith('23.') ? '2251' : '2413',
  );
  validateReviewer(calibration);
  const browser = await webkit.launch({ headless: true, timeout: 15000 });
  if (calibration.browser !== `webkit-${revision}-${browser.version()}`) {
    await browser.close();
    throw Error('browser mismatch');
  }
  return browser;
}

export async function isolated(
  browser: Browser,
  origin: string,
  scheme: 'dark' | 'light',
  viewport: { width: number; height: number },
) {
  const context = await browser.newContext({
    locale,
    timezoneId: timezone,
    serviceWorkers: 'block',
    colorScheme: scheme,
    viewport,
    deviceScaleFactor: 1,
    acceptDownloads: false,
  });
  const blocked: string[] = [];
  try {
    context.setDefaultTimeout(3500);
    // CSP can reject a dependency before Playwright's request handler sees it.
    await context.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', () => console.warn('reference:policy'));
    });
    context.on('console', (message) => {
      if (message.text() === 'reference:policy') blocked.push('policy');
    });
    await context.route('**/*', (route) => {
      const url = new URL(route.request().url());
      if (
        url.origin === origin &&
        route.request().method() === 'GET' &&
        route.request().isNavigationRequest()
      )
        return route.continue();
      blocked.push(url.origin === origin ? 'dependency' : 'external');
      return route.abort();
    });
    await context.routeWebSocket('**/*', (socket) => {
      blocked.push('socket');
      void socket.close();
    });
    const page = await context.newPage();
    const warnings: string[] = [];
    page.on('pageerror', (error) => {
      if (error.message === 'ResizeObserver loop completed with undelivered notifications.')
        warnings.push('resize-observer');
      else blocked.push('script');
    });
    context.on('page', () => blocked.push('popup'));
    await page.clock.setFixedTime(new Date(fixed));
    return { page, blocked, warnings, close: () => context.close() };
  } catch (error) {
    await context.close();
    throw error;
  }
}

export async function fonts(page: Page, expected: string) {
  const actual = await page.evaluate(async () => {
    await document.fonts.ready;
    const family = getComputedStyle(document.body).fontFamily;
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx || !document.fonts.check(`16px ${family}`) || document.fonts.status !== 'loaded')
      throw Error('font unavailable');
    return JSON.stringify(
      [400, 600].map((weight) => {
        ctx.font = `${weight} 16px ${family}`;
        return ctx.measureText('Staffing 0123456789 ÅWim').width;
      }),
    );
  });
  assert.equal(actual, expected, 'reviewed font mismatch');
  return actual;
}
