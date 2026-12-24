/**
 * Operator entry for the protected managed host (feature 003).
 *
 * Thin subcommands over the host modules; all policy lives in the contracts
 * and the driver. `bootstrap` creates the signing key and the public
 * `ci/managed` ref, `issue` persists one validated grant from a JSON request
 * file, and `run` executes the reserved native attempt and prints the result
 * as JSON (exit 0 published, 2 blocked, 3 uncertain).
 */
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { saveGrant } from './admission.ts';
import { bootstrapManagedRef } from './bootstrap.ts';
import { runHostDriver } from './driver.ts';
import { ensureStore } from './store.ts';

const run = promisify(execFile);

const USAGE = `usage:
  cli.ts bootstrap --store <dir> --repository <path> --head <40hex> [--push] [--remote <name>]
  cli.ts bind --store <dir> --ref <refs/heads/ci/managed/64hex> --head <40hex>
  cli.ts issue --store <dir> --request <file.json>
  cli.ts run --store <dir> --repository <path> --cwd <path>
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

const fingerprint = (s: unknown) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

/** Structural validation only; runManagedTask re-validates identity deeply. */
function validateRequest(request: unknown): void {
  if (typeof request !== 'object' || request === null) throw Error('request invalid');
  const { approved, plan, challenge, requestedAt, operation } = request as Record<string, unknown>;
  if (!fingerprint(challenge) || !fingerprint(operation))
    throw Error('request fingerprints invalid');
  if (!Number.isSafeInteger(requestedAt)) throw Error('request requestedAt invalid');
  const approval = approved as Record<string, unknown> | undefined;
  const candidate = approval?.candidate as Record<string, unknown> | undefined;
  if (!approval || !candidate) throw Error('request approval invalid');
  if (!/^refs\/heads\/ci\/managed\/[0-9a-f]{64}$/.test(String(approval.ref)))
    throw Error('approval ref invalid');
  if (candidate.repository !== 'mcteer/turas') throw Error('approval repository invalid');
  if (!/^[0-9a-f]{40}$/.test(String(candidate.head))) throw Error('approval head invalid');
  for (const name of ['issued', 'expires', 'attempt']) {
    if (!Number.isSafeInteger(approval[name])) throw Error(`approval ${name} invalid`);
  }
  for (const name of ['qualification', 'controls', 'invocationId', 'teamId']) {
    if (typeof approval[name] !== 'string' || !approval[name])
      throw Error(`approval ${name} invalid`);
  }
  const managedPlan = plan as Record<string, unknown> | undefined;
  if (!managedPlan) throw Error('plan invalid');
  for (const name of ['reference', 'projectId', 'image', 'writer']) {
    if (typeof managedPlan[name] !== 'string' || !managedPlan[name])
      throw Error(`plan ${name} invalid`);
  }
  if (!Array.isArray(managedPlan.allow) || !managedPlan.allow.every((d) => typeof d === 'string'))
    throw Error('plan allow invalid');
  if (!Number.isSafeInteger(managedPlan.timeout)) throw Error('plan timeout invalid');
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  const options = flags(rest);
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
      push: options.get('push') === true,
      now,
    });
    console.log(JSON.stringify(out));
    return 0;
  }
  if (command === 'bind') {
    // Move the managed lane to a new candidate head after an authorized push.
    store.rebindRef(value(options, 'ref'), value(options, 'head'));
    console.log(
      JSON.stringify({ ok: true, ref: value(options, 'ref'), head: value(options, 'head') }),
    );
    return 0;
  }
  if (command === 'issue') {
    const request: unknown = JSON.parse(readFileSync(value(options, 'request'), 'utf8'));
    validateRequest(request);
    saveGrant(store, request as Parameters<typeof saveGrant>[1], now);
    const { approved, challenge } = request as { approved: { ref: string }; challenge: string };
    console.log(JSON.stringify({ ok: true, ref: approved.ref, challenge }));
    return 0;
  }
  if (command === 'run') {
    const { stdout } = await run('gh', ['auth', 'token'], { maxBuffer: 64 * 1024 });
    const token = stdout.trim();
    if (!token) throw Error('github token unavailable');
    const result = await runHostDriver({
      store,
      repository: value(options, 'repository'),
      cwd: value(options, 'cwd'),
      githubToken: async () => token,
    });
    console.log(JSON.stringify(result));
    return result.state === 'published' ? 0 : result.state === 'blocked' ? 2 : 3;
  }
  throw Error(`unknown command: ${command ?? '(none)'}\n${USAGE}`);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
