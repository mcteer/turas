/** Offline private stores, historical requests and synthetic provider responses. */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ManagedRequest } from '../../managed.ts';
import { ensureStore, type HostStore } from '../store.ts';

export const FIXED_NOW = 1_800_000_000_000;

export function makeStore(t: TestContext): HostStore {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'host-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return ensureStore(root);
}

export type RequestOverrides = {
  head?: string;
  projection?: string;
  controls?: string;
  repository?: string;
  issued?: number;
  expires?: number;
  requestedAt?: number;
};

export function buildRequest(overrides: RequestOverrides = {}): ManagedRequest {
  const head = overrides.head ?? 'a'.repeat(40);
  return {
    approved: {
      candidate: {
        repository: overrides.repository ?? 'mcteer/turas',
        pr: 9,
        head,
        base: 'b'.repeat(40),
        tree: 'c'.repeat(40),
        inventory: 'd'.repeat(64),
        projection: overrides.projection ?? 'e'.repeat(64),
        policy: 'f'.repeat(64),
        generation: 1,
      },
      controls: overrides.controls ?? '1'.repeat(64),
      qualification: '2'.repeat(64),
      invocationId: 'inv_test',
      attempt: 1,
      teamId: 'team_test',
      ref: `refs/heads/ci/managed/${'7'.repeat(64)}`,
      issued: overrides.issued ?? FIXED_NOW - 10_000,
      expires: overrides.expires ?? FIXED_NOW + 60_000,
      tools: { node: '24.24.0', npm: '11.21.3' },
      suites: { 'tests/unit/settings.test.ts': 2 },
    },
    operation: 'b'.repeat(64),
    plan: {
      reference: 'qualification-1',
      projectId: 'prj_test',
      image: 'image-1',
      allow: ['registry.npmjs.org'],
      timeout: 300_000,
      writer: 'mcteer',
    },
    challenge: 'c'.repeat(64),
    requestedAt: overrides.requestedAt ?? FIXED_NOW - 5_000,
  };
}

/** Minimal fetch Response shape for the authenticated provider port. */
export function response(status: number, body: unknown): Response {
  const bytes = Buffer.from(JSON.stringify(body));
  return {
    ok: status >= 200 && status < 300,
    status,
    body: (async function* () {
      yield bytes;
    })(),
  } as unknown as Response;
}
