import assert from 'node:assert/strict';
import type { Page } from '@playwright/test';

export async function shell(page: Page, label: string) {
  const groups = page.locator('#sections .sideGroup');
  assert.deepEqual(await groups.locator('h2').allTextContents(), ['Delivery', 'Administration']);
  const links = groups.last().getByRole('button');
  assert.deepEqual(await groups.first().getByRole('button').allTextContents(), [
    'Artifact Creator',
    'Current Engagements',
    'Customer Profiles',
    'Engagement Planning',
    'Financials',
    'Product Feedback',
  ]);
  assert.equal(await links.count(), 3);
  for (const [i, name] of [
    /^Context Management(?:, \d+ submissions pending review)?$/,
    label,
    'User Access',
  ].entries())
    assert.equal(
      await links
        .nth(i)
        .and(page.getByRole('button', { name, exact: true }))
        .count(),
      1,
    );
  const link = groups.last().getByRole('button', { name: label, exact: true });
  assert.equal(await link.getAttribute('data-chat'), 'section:users');
  return link;
}

/** Exercise the rendered controls. A route change alone is not a keyboard return. */
export async function staffing(
  page: Page,
  label: string,
  route: 'hash' | 'filename',
  step: (id: string) => Promise<void>,
) {
  const link = await shell(page, label);
  const before = new URL(page.url());
  await link.hover();
  assert.ok(await link.evaluate((node) => node.matches(':hover')));
  await step('hover');
  await link.click();
  const main = page.getByRole('main', { name: label, exact: true });
  await main.getByRole('heading', { level: 1, name: label, exact: true }).waitFor();
  const at = new URL(page.url());
  assert.equal(at.origin, before.origin);
  assert.equal(at.pathname, route === 'hash' ? before.pathname : '/staff-profiles.html');
  if (route === 'hash') assert.equal(at.hash, '#staff-profiles');
  assert.equal(await page.title(), `${label} · Turas`);
  assert.equal(await link.getAttribute('aria-current'), 'page');
  const breadcrumb = page.locator('.spCrumb');
  const legacy =
    label === 'Staff Profiles' &&
    ['/context-management.html', '/staff-profile-details.html', '/user-access.html'].includes(
      at.pathname,
    );
  assert.equal(
    (await breadcrumb.textContent())?.replaceAll(/\s/g, ''),
    `${legacy ? 'Delivery' : 'Administration'}/${label.replaceAll(' ', '')}`,
  );
  assert.equal(
    await breadcrumb.getByRole('link', { name: label }).getAttribute('href'),
    '#staff-profiles',
  );
  await step('list');
  const tile = main.locator('a.spTile').first();
  const href = await tile.getAttribute('href');
  assert.ok(href?.startsWith('#staff-profiles/'));
  const person = await tile.locator('h2').innerText();
  await tile.focus();
  await page.keyboard.press('Enter');
  const back = main.getByRole('link', { name: label, exact: true });
  await back.waitFor();
  assert.equal(await back.getAttribute('href'), '#staff-profiles');
  assert.equal(new URL(page.url()).hash, href);
  assert.equal(await page.title(), `${person} · ${label} · Turas`);
  assert.equal(await link.getAttribute('aria-current'), 'page');
  await step('detail');
  await back.focus();
  await page.keyboard.press('Enter');
  await tile.waitFor();
  assert.equal(new URL(page.url()).hash, '#staff-profiles');
  assert.equal(await page.title(), `${label} · Turas`);
  assert.equal(await link.getAttribute('aria-current'), 'page');
  assert.ok(await main.getByRole('heading', { level: 1, name: label, exact: true }).isVisible());
  await step('return');
  return {
    route,
    focus: await tile.evaluate((node) =>
      node === document.activeElement ? 'tile' : (document.activeElement?.tagName ?? 'none'),
    ),
  };
}

/** Read the rendered selection; entry defaults vary, and navigation can load a different document. */
export async function observed(page: Page) {
  const { theme, scheme, effective, containers } = await page.evaluate(() => {
    const containers: Record<string, number> = {};
    for (const node of document.querySelectorAll('[role="main"], #profileScreen, .fnPlot')) {
      const style = getComputedStyle(node);
      if (node.getClientRects().length && style.containerType === 'inline-size')
        containers[node.id || 'fnPlot'] = Number.parseFloat(style.width);
    }
    return {
      theme: document.querySelector<HTMLInputElement>('input[name="appearance"]:checked')?.value,
      scheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
      effective: document.documentElement.dataset.theme,
      containers,
    };
  });
  assert.ok(theme && ['dark', 'light', 'system'].includes(theme));
  assert.equal(effective, theme === 'system' ? scheme : theme);
  return { theme, scheme, containers };
}

export async function appearance(page: Page, theme: string, scheme: string) {
  const choice = page.locator(`input[name="appearance"][value="${theme}"]`);
  await choice.locator('..').click();
  assert.ok(await choice.isChecked());
  assert.equal(
    await page.locator('html').getAttribute('data-theme'),
    theme === 'system' ? scheme : theme,
  );
}

/** Negative control never serves a real reference or makes an external request. */
export async function controls(page: Page, blocked: string[]) {
  await page.setContent(
    '<div id="sections"><section class="sideGroup"><h2>Delivery</h2><button>Artifact Creator</button><button>Current Engagements</button><button>Customer Profiles</button><button>Engagement Planning</button><button>Financials</button><button>Product Feedback</button></section><section class="sideGroup"><h2>Administration</h2><button>Context Management</button><button data-chat="section:users">Staff Profiles</button><button>User Access</button></section></div>',
  );
  await shell(page, 'Staff Profiles');
  await assert.rejects(shell(page, 'Staffing'));
  await page.setContent('<main><h1>Customer document</h1></main>');
  await assert.rejects(shell(page, 'Staffing'));
  assert.equal(
    await page.locator('aside, #sections').count(),
    0,
    'standalone fixture must not gain a sidebar',
  );
  await page.evaluate(async () => {
    await fetch('https://unapproved.invalid/').catch(() => {});
  });
  assert.deepEqual(blocked, ['external']);
  await page.setContent('<input type="radio" name="appearance" value="light" checked>');
  await page.locator('html').evaluate((el) => {
    el.dataset.theme = 'light';
  });
  assert.deepEqual(await observed(page), { theme: 'light', scheme: 'dark', containers: {} });
  await page.locator('html').evaluate((el) => {
    el.dataset.theme = 'dark';
  });
  await assert.rejects(observed(page));
  await page.goto(
    `data:text/html,${encodeURIComponent(`<meta http-equiv="Content-Security-Policy" content="img-src 'none'">`)}`,
  );
  await page.evaluate(() => {
    document.addEventListener(
      'securitypolicyviolation',
      () => {
        document.title = 'blocked';
      },
      { once: true },
    );
    new Image().src = 'data:image/png;base64,AA==';
  });
  await page.waitForFunction(() => document.title === 'blocked');
  assert.deepEqual(blocked, ['external', 'policy']);
}
