/**
 * One-time bootstrap for the protected managed host (feature 003, design
 * checkpoint step 3): the Ed25519 signing key and the public `ci/managed`
 * ref that lets the task side resolve an authorized scope.
 *
 * The private half never leaves the owner-custody store; the public half's
 * raw 32 bytes become the 64-hex ref name `refs/heads/ci/managed/<hex>` the
 * managed contracts require. The ref is created at the candidate head and
 * pinned in the store: a later head may move only through a new ref.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ensureSigningKey, type HostStore } from './store.ts';

const run = promisify(execFile);
const OPTIONS = { maxBuffer: 4 * 1024 * 1024 } as const;

export type BootstrapResult = { ref: string; head: string; created: boolean; pushed: boolean };

export async function bootstrapManagedRef(deps: {
  store: HostStore;
  repository: string;
  remote?: string;
  head: string;
  now(): number;
  /** Public write; without it the remote state is only observed. */
  push?: boolean;
}): Promise<BootstrapResult> {
  const remote = deps.remote ?? 'origin';
  if (!/^[0-9a-f]{40}$/.test(deps.head)) throw Error('bootstrap head invalid');
  const key = ensureSigningKey(deps.store.root);
  const jwk = key.export({ format: 'jwk' }) as { kty?: string; x?: string };
  if (jwk.kty !== 'OKP' || typeof jwk.x !== 'string') throw Error('bootstrap signing key export invalid');
  const raw = Buffer.from(jwk.x, 'base64url');
  if (raw.length !== 32) throw Error('bootstrap signing key length invalid');
  const ref = `refs/heads/ci/managed/${raw.toString('hex')}`;

  const existing = deps.store.findRef(ref);
  if (existing && existing.head !== deps.head)
    throw Error(`bootstrap ref pinned to a different head: ${existing.head} != ${deps.head}`);

  await run('git', ['-C', deps.repository, 'cat-file', '-e', `${deps.head}^{commit}`], OPTIONS);

  let pushed = false;
  if (!existing && deps.push) {
    await run('git', ['-C', deps.repository, 'push', remote, `${deps.head}:${ref}`], OPTIONS);
    pushed = true;
  }
  const { stdout } = await run('git', ['-C', deps.repository, 'ls-remote', remote, ref], OPTIONS);
  const live = stdout
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([sha]) => sha === deps.head);
  if (live.length !== 1)
    throw Error(
      deps.push
        ? `bootstrap push not confirmed at ${deps.head}`
        : `bootstrap ref absent or moved remotely (${live.length} entries)`,
    );

  if (!existing) deps.store.addRef({ ref, head: deps.head, writer: 14141920, createdAt: deps.now() });
  return { ref, head: deps.head, created: !existing, pushed };
}