import { userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { openRecords } from '../records.ts';
import { admissionFor } from './admission.ts';
import { githubCliBrowserStatusPorts } from './browser-status.ts';
import { captureEvidence } from './capture.ts';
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
  const signal = AbortSignal.timeout(writer ? 240000 : 30000);
  const root = join(userInfo().homedir, '.local/share/turas/managed-host');
  const config = readPrivate(join(root, 'installation.json'));
  const installation = JSON.parse(config);
  const { baseline, store: storeRoot, cwd, role, decisionRoot, reviewerUid } = installation;
  check(role === (writer ? 'browser-writer' : 'review') && !('evidenceReader' in installation));
  for (const path of [storeRoot, cwd, decisionRoot])
    check(typeof path === 'string' && isAbsolute(path));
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
  const captured = captureEvidence({
    root,
    decisionRoot,
    reviewerUid,
    records,
    grant: request,
    signal,
    now: Date.now,
  });
  const source = {
    approved,
    records,
    active,
    read: captured.read,
    request: captured.request,
    provider: { now: Date.now, get: vercelGet(approved), pulls: readManagedPulls },
  };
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
  const { digest, attestation, stagedDigest, verified } = result;
  console.log(
    JSON.stringify({ state: verified ? 'verified' : 'staged', digest, attestation, stagedDigest }),
  );
  return verified ? 0 : 2;
}
if (import.meta.main)
  installedCommand(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      console.error('Protected managed host unavailable');
      process.exitCode = 2;
    },
  );
