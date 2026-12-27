/** Grant and ref registration and terminal verification. No execution or push authority. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify, isDeepStrictEqual as same } from 'node:util';
import { openRecords } from '../records.ts';
import { admissionFor, saveGrant } from './admission.ts';
import { bootstrapManagedRef, planManagedDispatch } from './bootstrap.ts';
import { CheckFailed } from './operator.ts';
import { joinChecks } from './results.ts';
import { readManagedPulls } from './routing.ts';
import { recordHosted, stageInstalled } from './stage.ts';
import { ensureStore, readPrivate } from './store.ts';
import { readProjectScope } from './vercel-auth.ts';
import { vercelGet, verifyGitPreview } from './vercel-get.ts';

const run = promisify(execFile);

const USAGE = `usage:
  cli.ts bootstrap --store <dir> --repository <path> --head <40hex> [--pr <number> --base <40hex>] [--remote <name>]
  cli.ts bind --store <dir> --ref <refs/heads/ci/managed/64hex> --head <40hex> --pr <number> --base <40hex>
  cli.ts issue --store <dir> --request <file.json>
  cli.ts collect --store <absolute-dir>
  cli.ts verify --store <absolute-dir> --baseline <absolute-dir>
`;

function flags(argv: string[]): Map<string, string | true> {
  const out = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) throw Error(`unexpected argument: ${token}`);
    const name = token.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out.set(name, true);
    else {
      out.set(name, next);
      i += 1;
    }
  }
  return out;
}
function value(options: Map<string, string | true>, name: string): string {
  const found = options.get(name);
  if (typeof found !== 'string') throw Error(`missing --${name}`);
  return found;
}

// Offline tests replace only the clock, working directory and provider transports.
// The executable never accepts a clock, provider, reader or check result on argv.
type VerifyIO = {
  cwd: string;
  now(): number;
  pulls: typeof readManagedPulls;
  send?: Parameters<typeof vercelGet>[1];
};

async function verify(
  command: 'collect' | 'verify',
  args: string[],
  { cwd, now, pulls, send }: VerifyIO,
) {
  const options = flags(args);
  const count = command === 'collect' ? 1 : 2;
  assert.ok(args.length === count * 2 && options.size === count);
  const root = value(options, 'store');
  const baseline = command === 'collect' ? undefined : value(options, 'baseline');
  assert.ok(resolve(root) === root && (baseline === undefined || resolve(baseline) === baseline));
  // Never let ensureStore bootstrap a missing grant or create a baseline.
  const grantPath = join(root, 'grant.json');
  readPrivate(grantPath);
  const store = ensureStore(root);
  const signal = AbortSignal.timeout(90000);
  const grant = await admissionFor(store, now)(signal);
  assert.ok(grant && 'pr' in grant.approved.candidate);
  const approved = { ...grant.approved, candidate: grant.approved.candidate };
  const records = openRecords(store.ledgerPath, store.checkpointPath);
  const scope = readProjectScope(cwd);
  assert.ok(scope.teamId === approved.teamId && scope.projectId === grant.plan.projectId);
  const active = () =>
    !signal.aborted &&
    same(store.loadGrant()?.request, grant) &&
    store.findRef(approved.ref)?.head === approved.candidate.head &&
    same(readProjectScope(cwd), scope);
  assert.ok(active());
  const get = vercelGet(approved, send);
  const source = await joinChecks({
    root,
    records,
    grant,
    signal,
    now,
    active,
    provider: {
      now,
      pulls: (abort) => pulls(AbortSignal.any([signal, abort])),
      get: (path, abort) => get(path, AbortSignal.any([signal, abort])),
      verifyPreview: (deployment, abort) =>
        verifyGitPreview(
          approved,
          scope.projectId,
          deployment,
          AbortSignal.any([signal, abort]),
          send,
        ),
    },
  });
  if (baseline === undefined) {
    const receipt = await recordHosted({ ...source, root });
    console.log(JSON.stringify({ state: 'collected', ...receipt }));
    return 0;
  }
  readPrivate(join(baseline, 'storage-manifest.json'));
  const result = await stageInstalled({ ...source, root: baseline }, signal);
  assert.ok(result && active());
  const { digest, attestation, stagedDigest } = result;
  console.log(JSON.stringify({ state: 'verified', digest, attestation, stagedDigest }));
  return 0;
}

export async function hostCommand(argv: string[], io?: VerifyIO): Promise<number> {
  const [command, ...rest] = argv;
  if (!command) throw Error(USAGE);
  if (command === 'verify' || command === 'collect') {
    try {
      return await verify(
        command,
        rest,
        io ?? { cwd: process.cwd(), now: Date.now, pulls: readManagedPulls },
      );
    } catch (error) {
      return error instanceof CheckFailed ? 1 : 2;
    }
  }
  const options = flags(rest);
  // Refuse retired commands before touching any store or requesting credentials.
  if (!['bootstrap', 'bind', 'issue'].includes(command) || options.has('push')) return 2;
  const pr = options.has('pr') ? Number(value(options, 'pr')) : null;
  if (pr !== null && (!Number.isSafeInteger(pr) || pr < 1)) throw Error('invalid PR');
  const base =
    pr !== null && (command === 'bootstrap' || command === 'bind')
      ? value(options, 'base')
      : undefined;
  if (base !== undefined && !/^[a-f0-9]{40}$/.test(base)) throw Error('invalid PR base');
  const storeRoot = value(options, 'store');
  const store = ensureStore(storeRoot);
  const now = () => Date.now();
  if (command === 'bootstrap') {
    const out = await bootstrapManagedRef({
      store,
      repository: value(options, 'repository'),
      head: value(options, 'head'),
      remote:
        typeof options.get('remote') === 'string' ? (options.get('remote') as string) : 'origin',
      pr,
      base,
      pulls: await readManagedPulls(AbortSignal.timeout(15000)),
      push: false,
      now,
    });
    console.log(JSON.stringify(out));
    return 0;
  }
  if (command === 'bind') {
    // Move the managed lane to a new candidate head after an authorized push.
    const ref = value(options, 'ref'),
      head = value(options, 'head');
    if (!pr || !store.findRef(ref) || !/^refs\/heads\/ci\/managed\/[0-9a-f]{64}$/.test(ref))
      throw Error('registered PR lane required');
    const pulls = await readManagedPulls(AbortSignal.timeout(15000));
    const { stdout } = await run(
      'gh',
      ['api', '--hostname', 'github.com', `repos/mcteer/turas/git/ref/${ref.slice(5)}`],
      { timeout: 15000, maxBuffer: 16384 },
    );
    const live = JSON.parse(stdout);
    if (live.ref !== ref || live.object?.type !== 'commit' || live.object.sha !== head)
      throw Error('managed ref moved');
    planManagedDispatch({ ref, head, base, remoteHead: live.object.sha, pr, pulls });
    store.rebindRef(ref, head);
    console.log(
      JSON.stringify({ ok: true, ref: value(options, 'ref'), head: value(options, 'head') }),
    );
    return 0;
  }
  const request: unknown = JSON.parse(readFileSync(value(options, 'request'), 'utf8'));
  const { approved, challenge } = saveGrant(store, request, now);
  console.log(JSON.stringify({ ok: true, ref: approved.ref, challenge }));
  return 0;
}

if (import.meta.main)
  hostCommand(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => {
      // Never relay Git, transport or credential-broker diagnostics.
      console.error('Managed host operation unavailable');
      process.exit(1);
    },
  );
