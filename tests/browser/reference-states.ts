import assert from 'node:assert/strict';
import type { Page } from '@playwright/test';

/** One explicit entry contract per roadmap row, independent of the sources being tested. */
export const screens = {
  'artifact-creator': ['artifacts', 'Artifact Creator', 'filename'],
  'context-management': ['contextAdmin', 'Context Management', 'hash'],
  'current-engagements': ['portfolio', 'Current Engagements', 'hash'],
  'customer-profile-details': [
    'profileScreen',
    'Customer Health How health is calculated',
    'filename',
  ],
  'customer-profiles': ['accounts', 'Customer Profiles', 'filename'],
  'delivery-engagement-plan-v1': ['planner', 'Engagement Outline', 'filename'],
  'engagement-details': ['portfolio', 'Engagement Objectives', 'hash'],
  'engagement-planner': ['planner', 'Engagement Planner', 'filename'],
  financials: ['financials', 'Financials', 'hash'],
  home: ['turi', 'Turi', 'hash'],
  'product-feedback-details': ['feedbackPage', 'Delivery Outcome', 'filename'],
  'product-feedback': ['feedbackPage', 'Product Feedback', 'filename'],
  'staff-profile-details': ['staff', 'Vercel Product Expertise', 'hash'],
  'staff-profiles': ['staff', null, 'hash'],
  'user-access': ['userAccess', 'User Access', 'hash'],
} as const;
export type Screen = keyof typeof screens;
export const desktop = { width: 1440, height: 900 };
export const mobile = { width: 390, height: 844 };
export const schemes = ['dark', 'light'] as const;
export const themes = ['dark', 'light', 'system'] as const;

/** Scan the live screen at desktop and drawer sizes; do not treat container sizes as viewport sizes. */
export async function breakpoints(page: Page) {
  return page.evaluate(() => {
    const sizes = {
      width: new Set<number>(),
      height: new Set<number>(),
      container: new Set<number>(),
    };
    const combined: { width: number; height: number }[] = [];
    for (const sheet of document.styleSheets)
      for (const rule of sheet.cssRules) {
        if (
          !(rule instanceof CSSMediaRule || rule instanceof CSSContainerRule) ||
          rule.conditionText.includes('print')
        )
          continue;
        const applies = [...rule.cssRules].some(
          (child) =>
            child instanceof CSSStyleRule &&
            [...document.querySelectorAll(child.selectorText)].some(
              (node) => node.getClientRects().length,
            ),
        );
        if (!applies) continue;
        const dimensions: { width: number[]; height: number[] } = { width: [], height: [] };
        for (const match of rule.conditionText.matchAll(/(max|min)-(width|height):\s*(\d+)px/g)) {
          const edge = Number(match[3]);
          const axis = match[2] === 'height' ? 'height' : 'width';
          for (const n of [edge, edge + (match[1] === 'max' ? 1 : -1)]) {
            sizes[rule instanceof CSSContainerRule ? 'container' : axis].add(n);
            dimensions[axis].push(n);
          }
        }
        for (const width of dimensions.width)
          for (const height of dimensions.height) combined.push({ width, height });
      }
    return {
      width: [...sizes.width],
      height: [...sizes.height],
      container: [...sizes.container],
      combined,
    };
  });
}

// The nested financial plot, unlike main panels, grows fractionally in two-column layouts.
export const plotEdges = [
  [402, 273],
  [536, 407],
  [1181, 407],
  [1546, 595],
] as const;
// Container rules may switch on both sides of the drawer/rail transition.
function panelWidths(width: number, sidebar: number) {
  return [width <= 840 ? width : 0, width + sidebar > 840 ? width + sidebar : 0].filter(Boolean);
}

// These selectors only become active after interaction. Values are the lower of
// the two adjacent CSS pixels, measured against the viewport or main panel.
type Edges = { width?: number[]; height?: number[]; panel?: number[] };
const activeEdges: Partial<Record<Screen, Record<string, Edges>>> = {
  'artifact-creator': { preview: { width: [510, 520, 660, 700, 800, 840, 1060] } },
  'context-management': { search: { panel: [335, 590, 860] } },
  'current-engagements': { engagement: { height: [850], panel: [370, 500, 535, 760, 860, 1000] } },
  'customer-profile-details': { milestones: { width: [520, 550] } },
  'customer-profiles': { selected: { height: [850], panel: [370, 500, 760] } },
  'delivery-engagement-plan-v1': { internal: { width: [700], panel: [370, 550, 620, 760, 1000] } },
  'engagement-details': { activity: { width: [400, 525], height: [760, 830] } },
  'engagement-planner': { products: { panel: [550] } },
  financials: {
    period: { width: plotEdges.filter(([, edge]) => edge === 407).map(([lower]) => lower) },
    filters: { panel: [558] },
  },
  home: { history: { width: [600] } },
  'product-feedback-details': { report: { width: [500] } },
  'product-feedback': { bug: { width: [500] } },
  'staff-profile-details': { hours: { width: [480] } },
  'user-access': { 'access-preview': { width: [480] } },
};
export function interactionBreakpoints(screen: Screen, id: string) {
  const edges = activeEdges[screen]?.[id];
  if (!edges) return [];
  const both = (lower: number) => [lower, lower + 1];
  const widths = new Set([
    ...(edges.width ?? []).flatMap(both),
    ...(edges.panel ?? []).flatMap(both).flatMap((width) => panelWidths(width, 268)),
  ]);
  return [
    ...[...widths].sort((a, b) => a - b).map((width) => ({ ...desktop, width })),
    ...(edges.height ?? []).flatMap(both).map((height) => ({ ...desktop, height })),
  ];
}
export function responsive(
  screen: Screen,
  sizes: Awaited<ReturnType<typeof breakpoints>>[],
  sidebar: number,
) {
  const result = new Map<string, typeof desktop>();
  function add(width: number, height = desktop.height) {
    assert.ok(width >= 250 && width <= 3000 && height >= 250 && height <= 2000);
    result.set(`${width}x${height}`, { width, height });
  }
  for (const set of sizes) {
    for (const width of set.width) add(width);
    for (const height of set.height) add(desktop.width, height);
    for (const { width, height } of set.combined) add(width, height);
    for (const width of set.container)
      for (const viewport of panelWidths(width, sidebar)) add(viewport);
  }
  // The only nested size query: @media(max-height:790px) > @container(min-width:761px).
  if (screen === 'context-management')
    for (const width of [760, 761])
      for (const viewport of panelWidths(width, sidebar))
        for (const height of [790, 791]) add(viewport, height);
  if (screen === 'financials')
    for (const [lower] of plotEdges) {
      add(lower);
      add(lower + 1);
    }
  assert.ok(result.has('840x900') && result.has('841x900') && result.size <= 130);
  return [...result.values()].sort((a, b) => a.height - b.height || a.width - b.width);
}

export async function entry(page: Page, screen: Screen, label: string) {
  const [id, heading] = screens[screen];
  const main = page.locator(`#${id}`);
  await main
    .getByRole('heading', { name: heading ?? label, exact: true })
    .first()
    .waitFor();
  assert.ok(await main.isVisible());
  if (screen === 'delivery-engagement-plan-v1') {
    assert.ok(await main.getByRole('button', { name: 'Customer Review', exact: true }).isVisible());
    assert.ok(await main.locator('[data-ep="jump:9"]').isVisible());
  }
  return main;
}

/** Screen-specific interactions only; these do not claim that product actions persist. */
export async function interactions(
  page: Page,
  screen: Screen,
  capture: (id: string) => Promise<void>,
) {
  const main = page.locator(`#${screens[screen][0]}`);
  const button = (name: string) => main.getByRole('button', { name, exact: true });
  const dialog = page.getByRole('dialog');
  const step = async (id: string) => {
    await capture(id);
    const points = interactionBreakpoints(screen, id);
    if (!points.length) return;
    const open = await dialog.isVisible();
    for (const point of points) {
      await page.setViewportSize(point);
      await capture(`${id}-${point.width}x${point.height}`);
      assert.equal(await dialog.isVisible(), open);
      if (id === 'products') assert.ok(await main.locator('.epProductMenu').isVisible());
      if (id === 'filters') assert.ok(await main.locator('.fnFilters').isVisible());
    }
    await page.setViewportSize(desktop);
  };
  const overlay = async (selector: string, id: string) => {
    const trigger = main.locator(selector).first();
    await trigger.focus();
    await page.keyboard.press('Enter');
    await dialog.waitFor();
    await step(id);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await step(
      (await trigger.evaluate((el) => el === document.activeElement))
        ? 'focus-restored'
        : 'focus-lost',
    );
  };
  switch (screen) {
    case 'home': {
      await page.locator('#chatAccount').click();
      await dialog.waitFor();
      await step('account');
      await page.keyboard.press('Escape');
      await page.locator('[data-chat="thread:1"]').click();
      await step('history');
      await page.locator('[data-chat="home"]').first().click();
      await step('brand-home');
      await page.locator('#question').fill('Account health');
      await page.keyboard.press('Enter');
      await main.locator('.botSig').waitFor();
      await main.locator('.replyText').waitFor();
      await step('turi-reply');
      await page.locator('[data-chat="new"]').first().click();
      await step('new-chat');
      break;
    }
    case 'customer-profile-details':
      assert.equal(await main.locator('.journey button.stop').count(), 7);
      await main.locator('[data-do="milestones"]').first().click();
      await dialog.locator('.msRow summary').first().click();
      await dialog.locator('.msRow[open] .msEvidence').waitFor();
      await step('milestones');
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'hidden' });
      await overlay('[data-do="stage0-3"]', 'stage');
      await main.locator('[data-do="stage0-6"]').first().click();
      await dialog.waitFor();
      await step('blocked-stage');
      break;
    case 'customer-profiles':
      await main.locator('.ceCaution').first().click();
      await step('watch');
      await main.locator('.cpTile').first().click();
      await page.waitForURL(/#customer\//);
      await step('selected');
      await page.reload();
      await page.waitForURL(/#customer\//);
      await step('reload');
      break;
    case 'current-engagements':
      await main.locator('.ceCaution').first().click();
      await step('at-risk');
      await main.locator('.ceCustomer').first().click();
      await page.waitForURL(/#engagement\//);
      await step('engagement');
      break;
    case 'engagement-details':
      await overlay('#ceAdd', 'note');
      await button('Log Activity').click();
      await dialog.locator('#ceActivityForm').waitFor();
      await step('activity');
      break;
    case 'staff-profiles':
      await main.locator('#spTabs button').nth(1).click();
      await step('classification');
      await main.locator('#spSearch').fill('zzzzzz');
      await main.locator('.ceEmpty').waitFor();
      await step('no-match');
      break;
    case 'staff-profile-details':
      await overlay('[data-sp="hours"]', 'hours');
      break;
    case 'engagement-planner':
      await main.locator('#ep-products').click();
      assert.ok((await main.locator('#ep-options input:checked').count()) > 1);
      await step('products');
      await page.keyboard.press('Escape');
      await button('Add Phase').click();
      await step('phase');
      await button('Generate Outline').click();
      assert.equal(await main.locator('#ep-phase-1-outcome').getAttribute('aria-invalid'), 'true');
      await step('validation');
      await main.locator('#ep-target').selectOption({ index: 1 });
      await step('target');
      break;
    case 'delivery-engagement-plan-v1':
      await main.locator('[data-ep="jump:9"]').click();
      await step('customer-review');
      await button('Internal Outline').click();
      await step('internal');
      break;
    case 'artifact-creator':
      await main.locator('.acFormat').nth(1).click();
      await step('framework');
      await main.locator('.acFormat').nth(2).click();
      await step('agent');
      await main.locator('#ac-output').selectOption({ index: 1 });
      await step('instructions');
      await main.locator('#acGenerate').click();
      await button('Download').waitFor();
      await step('preview');
      break;
    case 'financials':
      await main.getByLabel('Period', { exact: true }).selectOption({ index: 1 });
      await step('period');
      await main.getByLabel('Service', { exact: true }).selectOption({ index: 1 });
      await step('service');
      await button('Filters').click();
      await step('filters');
      break;
    case 'product-feedback':
      await button('Add Feedback').click();
      await dialog.locator('#pfFields0').waitFor();
      await step('bug');
      await dialog.locator('select[name="kind"]').selectOption({ label: 'Feature Request' });
      await dialog.locator('#pfFields1').waitFor();
      await step('feature');
      assert.ok(await dialog.locator('input:invalid').count());
      await dialog.getByRole('button', { name: 'Save Feedback' }).click();
      assert.ok(await dialog.isVisible());
      await step('validation');
      await page.keyboard.press('Escape');
      await main.locator('#pfTabs button').nth(1).click();
      await step('bugs-only');
      break;
    case 'product-feedback-details':
      await overlay('.pfBtn', 'report');
      await button('Log Update').click();
      await dialog.locator('select[name="state"]').selectOption({ label: 'Verified Fix' });
      await step('verification');
      await page.keyboard.press('Escape');
      await button('Update Status').click();
      await dialog.waitFor();
      await step('disposition');
      break;
    case 'context-management':
      await button('Approve Context').click();
      await dialog.waitFor();
      await step('approval-preview');
      await page.keyboard.press('Escape');
      await button('Search Context').click();
      await step('search');
      await main.locator('[data-cm="example:0"]').click();
      await step('evidence');
      await button('Remove Context').click();
      await dialog.waitFor();
      await step('removal-preview');
      break;
    case 'user-access':
      await overlay('.uaManage', 'access-preview');
      await button('Assign Role').click();
      await step('identity');
      await dialog.locator('.uaCandidate').first().click();
      await dialog.locator('.uaLog summary').click();
      await step('assignment-history');
      await page.keyboard.press('Escape');
      await main.locator('.uaManage').filter({ hasText: 'View' }).first().click();
      await dialog.waitFor();
      await step('self-change-denied');
      break;
  }
  if (await dialog.isVisible()) await page.keyboard.press('Escape');
  if (await main.evaluate((n) => n.scrollHeight > n.clientHeight)) {
    await main.evaluate((n) => n.scrollTo({ top: n.scrollHeight, behavior: 'instant' }));
    await step('scroll');
  }
}
