/**
 * The public Ed25519 routing ref is itself the PR head. Bootstrap may only
 * create that one ref. Advancing a registered lane, binding a revision and
 * granting a run remain separate protected operator decisions.
 */
import { execFile } from 'node:child_process';
import type { KeyObject } from 'node:crypto';
import { promisify } from 'node:util';
import { ensureSigningKey, type HostStore } from './store.ts';

const run = promisify(execFile);
const OPTIONS = { maxBuffer: 4 * 1024 * 1024 } as const;
const MANAGED = /^refs\/heads\/ci\/managed\/[0-9a-f]{64}$/;
const SHA = /^[0-9a-f]{40}$/;

export type BootstrapResult = { ref: string; head: string; created: boolean; pushed: boolean };
export type ManagedPull = { number: number; branch: string; head: string; base: string };
type Route = {
  ref: string;
  head: string;
  /** Independently approved main revision; required for an existing PR. */
  base?: string;
  /** null only for first-push preflight, never a substitute for an existing PR. */
  pr: number | null;
  /** Complete authenticated open PR snapshot for the target repository. */
  pulls: readonly ManagedPull[];
};

/** Routing only: no reservation, admission, rebind or publication authority. */
export function planManagedDispatch({
  ref,
  head,
  base,
  pr,
  remoteHead,
  pulls,
}: Route & { remoteHead: string | null }) {
  if (
    typeof ref !== 'string' ||
    !MANAGED.test(ref) ||
    typeof head !== 'string' ||
    !SHA.test(head) ||
    (remoteHead !== null && (typeof remoteHead !== 'string' || !SHA.test(remoteHead)))
  )
    throw Error('managed route invalid');
  if (pr !== null && (!Number.isSafeInteger(pr) || pr < 1)) throw Error('managed PR invalid');
  if (pr !== null && (typeof base !== 'string' || !SHA.test(base)))
    throw Error('managed PR base invalid');
  if (!Array.isArray(pulls)) throw Error('authenticated open PR snapshot required');
  const branch = ref.slice('refs/heads/'.length);
  const seen = new Set<number>();
  for (const pull of pulls) {
    if (
      !Number.isSafeInteger(pull.number) ||
      pull.number < 1 ||
      seen.has(pull.number) ||
      typeof pull.branch !== 'string' ||
      !pull.branch ||
      typeof pull.head !== 'string' ||
      typeof pull.base !== 'string' ||
      !SHA.test(pull.base) ||
      !SHA.test(pull.head)
    )
      throw Error('managed PR snapshot invalid');
    seen.add(pull.number);
    if (pull.number === pr) {
      if (pull.branch !== branch || pull.head !== remoteHead || pull.base !== base)
        throw Error('managed PR binding mismatch');
    } else if (pull.branch === branch || pull.head === head || pull.head === remoteHead) {
      throw Error('managed branch or head conflicts with another PR');
    }
  }
  if (pr !== null && !seen.has(pr)) throw Error('managed PR binding missing');
  if (pr === null && remoteHead !== null && remoteHead !== head)
    throw Error('preflight cannot move an existing managed ref');
  const action = remoteHead === null ? 'create' : remoteHead === head ? 'reuse' : 'advance';
  return { ref, head, branch, pr, action } as const;
}

/** Public lane identity shared by setup and independent review. */
export function signingRef(key: KeyObject) {
  const jwk = key.export({ format: 'jwk' });
  if (jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519' || typeof jwk.x !== 'string')
    throw Error('bootstrap signing key export invalid');
  const raw = Buffer.from(jwk.x, 'base64url');
  if (raw.length !== 32) throw Error('bootstrap signing key length invalid');
  return `refs/heads/ci/managed/${raw.toString('hex')}`;
}

type Host = { store: HostStore; repository: string; remote?: string };

/** Match the launcher's at-most-two, distinct-head routing contract before writing. */
async function readRemote({ repository, remote = 'origin' }: Host, ref: string, head: string) {
  const { stdout } = await run(
    'git',
    ['-C', repository, 'ls-remote', '--refs', '--', remote, 'refs/heads/ci/managed/*'],
    OPTIONS,
  );
  const refs = new Map<string, string>();
  const heads = new Set<string>();
  for (const line of stdout.split('\n')) {
    if (!line) continue;
    const [sha, name, extra] = line.split('\t');
    if (
      extra !== undefined ||
      !SHA.test(sha) ||
      !MANAGED.test(name) ||
      refs.has(name) ||
      heads.has(sha) ||
      (sha === head && name !== ref)
    )
      throw Error('managed remote routing conflict');
    refs.set(name, sha);
    heads.add(sha);
  }
  if (refs.size > 2 || (!refs.has(ref) && refs.size === 2))
    throw Error('managed remote lane limit');
  return refs.get(ref) ?? null;
}

/** Read-only registered-lane check. An advance is advice for the separately
 * authorized publisher, never an instruction to push or update the registry. */
export async function verifyManagedRef(deps: Host & Route) {
  const route = { ...deps, pulls: structuredClone(deps.pulls) };
  const existing = route.store.findRef(route.ref);
  if (!existing || signingRef(route.store.loadKey()) !== route.ref)
    throw Error('unregistered managed signing ref');
  const remoteHead = await readRemote(route, route.ref, route.head);
  if (remoteHead !== existing.head) throw Error('registered managed ref absent or moved remotely');
  return planManagedDispatch({ ...route, remoteHead });
}

export async function bootstrapManagedRef(
  deps: Host & {
    head: string;
    now(): number;
    /** Explicit creation only; a complete PR snapshot must precede any write. */
    push?: boolean;
    pulls?: readonly ManagedPull[];
    pr?: number | null;
    base?: string;
  },
): Promise<BootstrapResult> {
  // Pin the caller's authority and routing evidence before any asynchronous I/O.
  const { store, repository, remote = 'origin', head, push, pr = null, base, now } = deps;
  const host = { store, repository, remote };
  const pulls = structuredClone(deps.pulls);
  if (typeof head !== 'string' || !SHA.test(head)) throw Error('bootstrap head invalid');
  if ((push || pr !== null) && !pulls) throw Error('authenticated open PR snapshot required');
  const ref = signingRef(ensureSigningKey(store.root));
  const existing = store.findRef(ref);
  if (existing && existing.head !== head)
    throw Error(`bootstrap ref pinned to a different head: ${existing.head} != ${head}`);
  if (store.listRefs().some((entry) => entry.ref !== ref && entry.head === head))
    throw Error('head already registered to another managed ref');
  await run('git', ['-C', repository, 'cat-file', '-e', `${head}^{commit}`], OPTIONS);
  const remoteHead = await readRemote(host, ref, head);
  if (!existing && remoteHead !== null) throw Error('unregistered managed remote ref');
  if (existing && remoteHead !== head) throw Error('bootstrap ref absent or moved remotely');
  if (pulls) planManagedDispatch({ ref, head, base, pr, pulls, remoteHead });
  if (existing) return { ref, head, created: false, pushed: false };

  if (push !== true) throw Error('bootstrap ref absent or moved remotely');
  // A named remote can fan a single push out to multiple destinations, or
  // send it somewhere other than the remote we just observed. Reject both.
  const names = await run('git', ['-C', repository, 'remote'], OPTIONS);
  if (names.stdout.split('\n').includes(remote)) {
    const urls = ['-C', repository, 'remote', 'get-url', '--all'];
    const fetchUrl = await run('git', [...urls, '--', remote], OPTIONS);
    const pushUrl = await run('git', [...urls, '--push', '--', remote], OPTIONS);
    if (!/^[^\r\n]+\n$/.test(pushUrl.stdout) || fetchUrl.stdout !== pushUrl.stdout)
      throw Error('managed push needs a single matching destination');
  }

  // Empty expected value is a create-only lease: a racing writer cannot turn
  // this into a fast-forward of an existing lane. Never retry an ambiguous push.
  const pushed = await run(
    'git',
    [
      '-C',
      repository,
      'push',
      '--porcelain',
      '--no-follow-tags',
      '--recurse-submodules=no',
      `--force-with-lease=${ref}:`,
      '--',
      remote,
      `${head}:${ref}`,
    ],
    OPTIONS,
  );
  // A concurrent identical creation can be reported as up to date. Do not
  // adopt that unregistered ref as our own successful creation.
  if (
    !pushed.stdout.split('\n').some((line) => line.startsWith(`*\t${head}:${ref}\t`)) ||
    (await readRemote(host, ref, head)) !== head
  )
    throw Error(`bootstrap push not confirmed at ${head}`);
  store.addRef({ ref, head, writer: 14141920, createdAt: now() });
  return { ref, head, created: true, pushed: true };
}
