import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Browser } from '@playwright/test';
import {
  breakpoints,
  desktop,
  entry,
  interactions,
  mobile,
  plotEdges,
  responsive,
  type Screen,
  schemes,
  screens,
  themes,
} from '../../tests/browser/reference-states.ts';
import {
  type Calibration,
  fixed,
  fonts,
  isolated,
  locale,
  platform,
  start,
  timezone,
} from '../../tests/browser/references.config.ts';
import {
  appearance,
  controls,
  observed,
  shell,
  staffing,
} from '../../tests/browser/references.spec.ts';
import {
  type Capture,
  type Comparison,
  compare,
  frame,
  images,
  pixels,
  reviewed,
  verifyReplay,
} from './captures.ts';
import { report } from './command.ts';
import { decision, hash, inputs, overlay, privateDirectory, root, vault } from './corrections.ts';
import { serve } from './reference-server.ts';

const saveJSON = (path: string, data: unknown) =>
  writeFileSync(path, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
type Sources = ReturnType<typeof inputs>;
type Trial = 'appearance' | 'responsive' | 'interaction' | 'navigation';
const trials: Trial[] = ['navigation', 'interaction', 'appearance', 'responsive'];

/** Run the reviewed original test, not an application implementation or a re-created outline. */
function layouts(sources: Sources) {
  const pdf = sources.records.find((r) => r.kind === 'print');
  assert.ok(pdf);
  const scripts = sources.records.filter((r) => r.kind === 'assembler');
  assert.deepEqual(scripts.map((r) => r.path).sort(), [
    'design-references/checks/assemble-engagement-plan.mjs',
    'design-references/checks/test-engagement-plan.mjs',
  ]);
  const result = spawnSync(
    process.execPath,
    ['design-references/checks/test-engagement-plan.mjs'],
    { cwd: root, timeout: 10000, encoding: 'utf8', maxBuffer: 8192 },
  );
  const pass =
    result.status === 0 &&
    !result.error &&
    result.stdout.trim() ===
      'PASS: both layouts, order, phase identity, restricted fields, risk coverage and approval controls';
  report('BASE03', 'pdf', 0);
  report('BASE03', 'layouts', pass ? 0 : 1, 'maintainer: review original layout checks');
  return {
    pdf: pdf.sha256,
    scripts: scripts.map((s) => s.sha256),
    internal: pass,
    customer: pass,
    negativeControls: pass,
  };
}

class BlockedDependency extends Error {}

async function scenario(
  browser: Browser,
  origin: string,
  screen: Screen,
  trial: Trial,
  role: Capture['role'],
  source: Capture['source'],
  cal: Calibration,
  fixture: string,
  save: ReturnType<typeof images>,
) {
  const label = role === 'original' ? 'Staff Profiles' : 'Staffing';
  const context = await isolated(browser, origin, 'dark', desktop);
  const { page, blocked, warnings } = context;
  const frames: Capture[] = [];
  const actions: string[] = ['load'];
  let navigation: Awaited<ReturnType<typeof staffing>> | undefined;
  const step = async (id: string) => {
    // A pointer left on the drawer toggle can hover unrelated controls after resize.
    if (id !== 'hover') await page.mouse.move(-1, -1);
    actions.push(id);
    const viewport = page.viewportSize();
    assert.ok(viewport);
    const font = await fonts(page, cal.font);
    const image = save(await frame(page));
    frames.push({
      version: 1,
      source,
      state: `${screen}/${trial}/${id}`,
      role,
      platform,
      browser: cal.browser,
      viewport,
      dpr: 1,
      font,
      ...(await observed(page)),
      fixture,
      locale,
      timezone,
      actions: [...actions],
      image,
      masks: [],
    });
  };
  try {
    const response = await page.goto(`${origin}/${screen}.html`, { timeout: 10000 });
    assert.equal(response?.status(), 200);
    await entry(page, screen, label);
    if (trial === 'navigation') {
      await step('initial');
      navigation = await staffing(page, label, screens[screen][2], step);
    } else if (trial === 'interaction') await interactions(page, screen, step);
    else if (trial === 'appearance') {
      for (const scheme of schemes) {
        await page.emulateMedia({ colorScheme: scheme });
        for (const theme of themes) {
          await appearance(page, theme, scheme);
          await step(`${scheme}-${theme}`);
        }
      }
    } else {
      const wide = await breakpoints(page);
      const sidebar = await page
        .locator('#sections')
        .evaluate(() =>
          Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--rail')),
        );
      assert.equal(sidebar, 268);
      await page.setViewportSize(mobile);
      const points = responsive(screen, [wide, await breakpoints(page)], sidebar);
      await step('mobile');
      await page.locator('.mobileOpen').first().click();
      await shell(page, label);
      await step('drawer');
      await page.locator('.mobileClose').first().click();
      assert.ok(
        await page
          .locator('.mobileOpen')
          .first()
          .evaluate((n) => n === document.activeElement),
      );
      actions.push('close-drawer-focus-restored');
      await page.locator('.mobileOpen').first().click();
      for (const width of [840, 841]) {
        await page.setViewportSize({ ...mobile, width });
        await page
          .locator(width === 840 ? '[data-drawer="open"]' : '[data-drawer="closed"]')
          .waitFor();
        await step(`drawer-${width}x${mobile.height}`);
      }
      for (const point of points) {
        await page.setViewportSize(point);
        await step(`${point.width}x${point.height}`);
        const containers = frames.at(-1)?.containers;
        assert.ok(containers);
        const panel = containers[screens[screen][0]];
        if (panel !== undefined)
          assert.equal(panel, point.width - (point.width > 840 ? sidebar : 0));
        if (screen === 'financials' && point.height === desktop.height)
          for (const [lower, edge] of plotEdges) {
            if (point.width === lower) assert.ok(containers.fnPlot <= edge);
            if (point.width === lower + 1) assert.ok(containers.fnPlot > edge);
          }
      }
    }
    assert.ok(frames.length);
    assert.equal(blocked.length, 0);
    return { frames, navigation, warnings: [...new Set(warnings)] };
  } catch (error) {
    if (blocked.length)
      throw new BlockedDependency(`blocked:${role}:${[...new Set(blocked)].sort().join(',')}`, {
        cause: error,
      });
    throw error;
  } finally {
    await context.close();
  }
}

async function matrix(sources: Sources, cal: Calibration, directory: string, browser: Browser) {
  const original = await serve(sources.original);
  const records: Comparison[] = [];
  const findings: { screen: Screen; trial: Trial; role?: Capture['role']; detail: string }[] = [];
  const paths = [];
  const save = images(directory);
  const fixture = hash(JSON.stringify([fixed, sources.proposal]));
  try {
    const corrected = await serve(sources.corrected);
    try {
      const control = await isolated(browser, original.origin, 'dark', mobile);
      try {
        await controls(control.page, control.blocked);
      } finally {
        await control.close();
      }
      const blank = await browser.newPage({ serviceWorkers: 'block' });
      try {
        for (const screen of Object.keys(screens) as Screen[]) {
          const source = sources.proposal.pairs.find((r) => r.id === `html-${screen}`);
          assert.ok(source);
          for (const trial of trials) {
            try {
              const a = await scenario(
                browser,
                original.origin,
                screen,
                trial,
                'original',
                source,
                cal,
                fixture,
                save,
              );
              const b = await scenario(
                browser,
                corrected.origin,
                screen,
                trial,
                'corrected',
                source,
                cal,
                fixture,
                save,
              );
              if (a.navigation) {
                assert.deepEqual(a.navigation, b.navigation);
                paths.push({ screen, ...a.navigation });
              }
              assert.equal(a.frames.length, b.frames.length);
              for (const detail of a.warnings)
                findings.push({ screen, trial, role: 'original', detail });
              for (const detail of b.warnings)
                findings.push({ screen, trial, role: 'corrected', detail });
              assert.deepEqual(a.warnings, b.warnings);
              for (const [i, left] of a.frames.entries()) {
                const right = b.frames[i];
                const load = (c: Capture) => readFileSync(join(directory, `${c.image}.png`));
                const diff = await pixels(blank, load(left), load(right), save);
                records.push(compare(left, right, diff));
              }
            } catch (error) {
              const detail =
                error instanceof BlockedDependency
                  ? error.message
                  : error instanceof Error && error.message === 'unstable frames'
                    ? 'unstable'
                    : error instanceof Error && error.name === 'TimeoutError'
                      ? 'timeout'
                      : 'assertion';
              findings.push({ screen, trial, detail });
            }
          }
          console.log(
            `${screen}: ${records.filter((r) => r.original.source.id === source.id).length} pairs; ${
              findings
                .filter((f) => f.screen === screen)
                .map((f) => `${f.trial}:${f.detail}`)
                .join(',') || 'compared'
            }`,
          );
        }
      } finally {
        await blank.close();
      }
    } finally {
      await corrected.close();
    }
  } finally {
    await original.close();
  }
  saveJSON(join(directory, 'comparisons.json'), records);
  saveJSON(join(directory, 'paths.json'), paths);
  saveJSON(join(directory, 'findings.json'), findings);
  console.log(
    `Compared ${records.length} pairs; ${records.filter((r) => r.diff.pixels).length} differences; ${paths.length} return paths; ${paths.filter((p) => p.focus !== 'tile').length} focus findings`,
  );
  assert.equal(paths.length, 15);
  assert.ok(findings.every((f) => f.detail === 'resize-observer'));
  return { records, paths, findings };
}

/** Only independent read-only review can authorize an exact prior capture set. */
function verifyImages(
  previous: string,
  reviewedHost: string,
  current: Awaited<ReturnType<typeof matrix>>,
) {
  const approval = decision(previous);
  assert.match(approval.run, /^[0-9a-f-]{36}$/);
  const directory = join(vault, approval.run);
  privateDirectory(directory);
  const records: Comparison[] = JSON.parse(
    readFileSync(join(directory, 'comparisons.json'), 'utf8'),
  );
  reviewed(records, approval);
  verifyReplay(records, current.records, reviewedHost, platform);
  for (const name of ['paths', 'findings'] as const) {
    const text = readFileSync(join(directory, `${name}.json`), 'utf8');
    assert.equal(hash(text), approval[name]);
    assert.deepEqual(JSON.parse(text), current[name]);
  }
  for (const digest of new Set(
    records.flatMap((r) => [r.original.image, r.corrected.image, r.diff.image]),
  ))
    assert.equal(hash(readFileSync(join(directory, `${digest}.png`))), digest);
}

if (import.meta.main) {
  let executing = false;
  try {
    assert.equal(process.argv.length, 2);
    assert.equal(process.version, 'v24.24.0');
    const sources = inputs();
    assert.deepEqual(
      [...sources.original.keys()].sort(),
      Object.keys(screens)
        .map((s) => `${s}.html`)
        .sort(),
    );
    const directory = join(vault, randomUUID());
    mkdirSync(directory, { mode: 0o700 });
    const result = layouts(sources);
    saveJSON(join(directory, 'layouts.json'), result);
    const review = overlay(sources);
    const calibration = decision(join(vault, 'platform.json'));
    assert.equal(calibration.author, review.author);
    const browser = await start(calibration);
    executing = true;
    try {
      const current = await matrix(sources, calibration, directory, browser);
      assert.deepEqual(inputs().proposal, sources.proposal);
      assert.ok(result.internal && result.customer && result.negativeControls);
      const previous = join(vault, 'baseline.json');
      executing = existsSync(previous);
      verifyImages(previous, calibration.platform, current);
      report('BASE03', 'references', 0);
    } finally {
      await browser.close();
    }
  } catch {
    report(
      'BASE03',
      'references',
      executing ? 1 : 2,
      executing
        ? 'maintainer: inspect failed states, source drift and differences'
        : 'independent reviewer: verify sources, calibration, captures and exact baseline',
    );
  }
}
