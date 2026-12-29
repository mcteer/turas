import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ManagedPull } from './bootstrap.ts';

const run = promisify(execFile);
const local = (repo: { id: number; full_name: string } | null) =>
  repo?.id === 1504831682 && repo.full_name === 'mcteer/turas';

/** Keep foreign heads for collision detection, never as managed branch bindings.
 * Reject a multi-page view: PRs can move between pages during collection. */
export function managedPulls(pages: unknown): (ManagedPull & { draft: boolean })[] {
  assert.ok(
    Array.isArray(pages) && pages.length === 1 && Array.isArray(pages[0]) && pages[0].length <= 100,
  );
  const seen = new Set<number>();
  return pages[0].map(({ number, head, base, state, draft }) => {
    assert.ok(typeof draft === 'boolean');
    assert.ok(state === 'open' && Number.isSafeInteger(number) && number > 0 && !seen.has(number));
    seen.add(number);
    assert.ok(typeof base.sha === 'string' && /^[a-f0-9]{40}$/.test(base.sha));
    assert.ok(local(base.repo) && typeof base.ref === 'string' && base.ref);
    assert.ok(
      typeof head.sha === 'string' &&
        /^[a-f0-9]{40}$/.test(head.sha) &&
        typeof head.ref === 'string' &&
        head.ref,
    );
    const branch = local(head.repo) && base.ref === 'main' ? head.ref : `ineligible:${number}`;
    return { number, branch, head: head.sha, base: base.sha, draft };
  });
}

/** Use the existing authenticated GitHub CLI, never candidate-controlled URLs. */
export async function readManagedPulls(signal: AbortSignal) {
  try {
    const { stdout } = await run(
      'gh',
      [
        'api',
        '--hostname',
        'github.com',
        '--paginate',
        '--slurp',
        'repos/mcteer/turas/pulls?state=open&per_page=100',
      ],
      { signal, timeout: 15000, maxBuffer: 4 * 1024 * 1024 },
    );
    signal.throwIfAborted();
    return managedPulls(JSON.parse(stdout));
  } catch {
    throw Error('Managed PR snapshot unavailable');
  }
}
