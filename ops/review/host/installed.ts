import { userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { openRecords } from '../records.ts';
import { admissionFor } from './admission.ts';
import { githubCliBrowserStatusPorts } from './browser-status.ts';
import { CheckFailed } from './operator.ts';
import { joinChecks } from './results.ts';
import { readManagedPulls } from './routing.ts';
import { admitInstalledBrowser, stageInstalled } from './stage.ts';
import { ensureStore, readPrivate } from './store.ts';
import { readProjectScope } from './vercel-auth.ts';
import { vercelGet, verifyGitPreview } from './vercel-get.ts';

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Protected host unavailable');
}

/** Pull execution facts directly from the providers. No evidence or reader
 * executable may be supplied through arguments, stdin or project settings. */
export async function installedCommand(argv: string[]) {
  check(argv.length === 1 && ['browser', 'terminal'].includes(argv[0]));
  const writer = argv[0] === 'browser';
  const signal = AbortSignal.timeout(writer ? 240000 : 90000);
  const root = join(userInfo().homedir, '.local/share/turas/managed-host');
  const config = readPrivate(join(root, 'installation.json'));
  const installation = JSON.parse(config);
  const { baseline, store: storeRoot, cwd, role } = installation;
  check(role === (writer ? 'browser-writer' : 'review') && !('evidenceReader' in installation));
  for (const path of [storeRoot, cwd]) check(typeof path === 'string' && isAbsolute(path));
  readPrivate(join(storeRoot, 'grant.json'));
  const store = ensureStore(storeRoot);
  const request = await admissionFor(store, Date.now)(signal);
  check(request && 'pr' in request.approved.candidate);
  const approved = { ...request.approved, candidate: request.approved.candidate };
  const records = openRecords(store.ledgerPath, store.checkpointPath);
  const scope = readProjectScope(cwd);
  check(scope.teamId === approved.teamId && scope.projectId === request.plan.projectId);
  const active = () =>
    !signal.aborted &&
    same(store.loadGrant()?.request, request) &&
    readPrivate(join(root, 'installation.json')) === config &&
    store.findRef(approved.ref)?.head === approved.candidate.head &&
    same(readProjectScope(cwd), scope);
  check(active());
  const source = await joinChecks(
    {
      root: storeRoot,
      records,
      grant: request,
      signal,
      now: Date.now,
      active,
      provider: { now: Date.now, get: vercelGet(approved), pulls: readManagedPulls },
    },
    writer ? 'browser' : 'terminal',
  );
  if (writer) {
    const state = await admitInstalledBrowser(
      source,
      {
        projectId: scope.projectId,
        verify: (deployment) => verifyGitPreview(approved, scope.projectId, deployment, signal),
        status: () => githubCliBrowserStatusPorts(store, records, signal),
      },
      signal,
    );
    return state === 'passed' ? 0 : state === 'failed' ? 1 : 2;
  }
  check(typeof baseline === 'string' && isAbsolute(baseline));
  const result = await stageInstalled({ ...source, root: baseline }, signal);
  check(result);
  const { digest, attestation, stagedDigest } = result;
  console.log(JSON.stringify({ state: 'verified', digest, attestation, stagedDigest }));
  return 0;
}
if (import.meta.main)
  installedCommand(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      if (error instanceof CheckFailed) {
        console.error('CI check failed');
        process.exitCode = 1;
        return;
      }
      console.error('Protected managed host unavailable');
      process.exitCode = 2;
    },
  );
