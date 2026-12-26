/**
 * Shared fixtures for the protected host tests (feature 003).
 *
 * Everything here is offline: stores live in private temporary directories,
 * transports record and fail closed, and provider responses are constructed
 * locally. The request builder mirrors the canonical CiApproval shape the
 * managed contracts validate (see tests/ci-fixture.ts in the repository).
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { StatusPorts } from '../../managed-status.ts';
import type { ManagedRequest } from '../../managed.ts';
import { ensureStore, type HostStore } from '../store.ts';
import type { SandboxTransport } from '../transport.ts';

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

/** A transport that fails closed on every call and records attempts. */
export function throwingTransport(): SandboxTransport & { calls: string[] } {
  const calls: string[] = [];
  const unexpected = (method: string) => async () => {
    calls.push(method);
    throw Error(`unexpected transport call: ${method}`);
  };
  return {
    calls,
    user: unexpected('user'),
    create: unexpected('create'),
    upload: unexpected('upload'),
    command: unexpected('command'),
    listCommands: unexpected('listCommands'),
    deny: unexpected('deny'),
    observe: unexpected('observe'),
    stop: unexpected('stop'),
    remove: unexpected('remove'),
  } as SandboxTransport & { calls: string[] };
}

/** Offline status ports satisfying checkScope for one candidate head. */
export function fakeStatus(head: string): StatusPorts {
  return {
    key: generateKeyPairSync('ed25519').privateKey,
    scope: async (_ref: string, _signal: AbortSignal) => ({
      repositoryId: 1504831682,
      ref: _ref,
      head,
      writer: 14141920,
      exclusive: true,
    }),
    authorize: async () => {
      throw Error('unexpected authorize');
    },
    read: async () => [],
    post: async () => {
      throw Error('unexpected post');
    },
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

export const notFoundFetch = (async () => response(404, {})) as unknown as typeof fetch;