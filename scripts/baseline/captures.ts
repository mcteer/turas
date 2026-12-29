import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { type Approval, approve, hash, type Pair } from './corrections.ts';
import { fingerprint } from './evidence.ts';

export type Capture = {
  version: 1;
  source: Pair;
  state: string;
  role: 'original' | 'corrected';
  platform: string;
  browser: string;
  viewport: { width: number; height: number };
  containers: Record<string, number>;
  dpr: 1;
  font: string;
  theme: string;
  scheme: string;
  fixture: string;
  locale: string;
  timezone: string;
  actions: string[];
  image: string;
  masks: never[];
};
export type Difference = { pixels: number; bounds: number[]; image: string };
export function stable(frames: Buffer[]) {
  const last = frames.at(-1);
  assert.ok(last?.length && frames.at(-2)?.equals(last), 'unstable frames');
  return last;
}
export function compare(original: Capture, corrected: Capture, diff: Difference) {
  assert.equal(original.version, 1);
  assert.equal(original.role, 'original');
  assert.equal(corrected.role, 'corrected');
  assert.ok(
    [
      original.image,
      corrected.image,
      original.source.original,
      original.source.corrected,
      original.fixture,
      diff.image,
    ].every(fingerprint),
  );
  assert.ok(
    original.state &&
      original.font &&
      original.platform &&
      original.browser &&
      original.actions.length &&
      ['dark', 'light', 'system'].includes(original.theme) &&
      ['dark', 'light'].includes(original.scheme) &&
      original.containers &&
      Object.values(original.containers).every((value) => Number.isFinite(value) && value > 0) &&
      !original.masks.length,
  );
  assert.deepEqual({ ...original, role: 'corrected', image: corrected.image }, corrected);
  assert.ok(
    Number.isSafeInteger(diff.pixels) &&
      diff.pixels >= 0 &&
      diff.pixels <= original.viewport.width * original.viewport.height,
  );
  assert.equal(diff.bounds.length, diff.pixels ? 4 : 0);
  return { original, corrected, diff };
}
export type Comparison = ReturnType<typeof compare>;
export function reviewed(
  records: Comparison[],
  review?: Approval & { reason: string; verdict: string },
) {
  assert.ok(
    records.length && new Set(records.map((r) => r.original.state)).size === records.length,
  );
  assert.ok(review?.verdict === 'approved' && review.reason?.trim());
  approve(records, review);
}

/** Retain identical images once per private run. No external paths or snapshot updates. */
export function images(directory: string) {
  const saved = new Set<string>();
  return (image: Buffer) => {
    const digest = hash(image);
    if (!saved.has(digest)) {
      writeFileSync(join(directory, `${digest}.png`), image, { flag: 'wx', mode: 0o600 });
      saved.add(digest);
    }
    return digest;
  };
}

export async function frame(page: Page) {
  const frames: Buffer[] = [];
  for (let i = 0; i < 5; i++) {
    const image = await page.screenshot({ animations: 'disabled', caret: 'hide', timeout: 5000 });
    const previous = frames.at(-1);
    frames.push(image);
    if (previous?.equals(image)) break;
  }
  return stable(frames);
}

/** Use an isolated, empty WebKit page for PNG decoding. Compare every RGBA byte, including edges. */
export async function pixels(
  blank: Page,
  a: Buffer,
  b: Buffer,
  save: ReturnType<typeof images>,
): Promise<Difference> {
  const result = await blank.evaluate(
    async (pair) => {
      const [first, second] = await Promise.all(
        pair.map(async (png) => {
          const image = new Image();
          image.src = `data:image/png;base64,${png}`;
          await image.decode();
          const canvas = document.createElement('canvas');
          canvas.width = image.width;
          canvas.height = image.height;
          const context = canvas.getContext('2d');
          if (!context) throw Error('canvas unavailable');
          context.drawImage(image, 0, 0);
          return context.getImageData(0, 0, image.width, image.height);
        }),
      );
      const { width, height } = first;
      if (width !== second.width || height !== second.height) throw Error('dimensions');
      const left = new Uint32Array(first.data.buffer);
      const right = new Uint32Array(second.data.buffer);
      let pixels = 0,
        x0 = width,
        y0 = height,
        x1 = 0,
        y1 = 0;
      for (let i = 0; i < left.length; i++) {
        if (left[i] === right[i]) {
          left[i] = 0;
          continue;
        }
        const x = i % width,
          y = Math.floor(i / width);
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x);
        y0 = Math.min(y0, y);
        y1 = Math.max(y1, y);
        pixels++;
        left[i] = 0xff0000ff;
      }
      const output = document.createElement('canvas');
      output.width = width;
      output.height = height;
      const outputContext = output.getContext('2d');
      if (!outputContext) throw Error('canvas unavailable');
      outputContext.putImageData(first, 0, 0);
      return {
        pixels,
        bounds: pixels ? [x0, y0, x1, y1] : [],
        image: output.toDataURL().split(',')[1],
      };
    },
    [a.toString('base64'), b.toString('base64')],
  );
  return { ...result, image: save(Buffer.from(result.image, 'base64')) };
}

/** Validate each run's provenance separately. Only the host label may differ
 * between runs. The original records remain intact for independent review. */
export function verifyReplay(
  approved: Comparison[],
  actual: Comparison[],
  reviewedHost: string,
  currentHost: string,
) {
  function outputs(records: Comparison[], host: string) {
    assert.ok(typeof host === 'string' && host.trim() && records.length);
    return records.map(({ original, corrected, ...rest }) => {
      assert.equal(original.platform, host);
      assert.equal(corrected.platform, host);
      return {
        ...rest,
        original: { ...original, platform: undefined },
        corrected: { ...corrected, platform: undefined },
      };
    });
  }
  assert.deepEqual(outputs(actual, currentHost), outputs(approved, reviewedHost));
}
