/** Protected grant and ref registration only. No execution or push authority. */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { saveGrant } from './admission.ts';
import { bootstrapManagedRef, planManagedDispatch } from './bootstrap.ts';
import { readManagedPulls } from './routing.ts';
import { ensureStore } from './store.ts';

const run = promisify(execFile);

const USAGE = `usage:
  cli.ts bootstrap --store <dir> --repository <path> --head <40hex> [--pr <number> --base <40hex>] [--remote <name>]
  cli.ts bind --store <dir> --ref <refs/heads/ci/managed/64hex> --head <40hex> --pr <number> --base <40hex>
  cli.ts issue --store <dir> --request <file.json>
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

export async function hostCommand(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const options = flags(rest);
  // Refuse retired commands before touching any store or requesting credentials.
  if (command === 'run' || options.has('push')) return 2;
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
  if (command === 'issue') {
    const request: unknown = JSON.parse(readFileSync(value(options, 'request'), 'utf8'));
    const { approved, challenge } = saveGrant(store, request, now);
    console.log(JSON.stringify({ ok: true, ref: approved.ref, challenge }));
    return 0;
  }
  throw Error(`unknown command: ${command ?? '(none)'}\n${USAGE}`);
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
