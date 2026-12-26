import { createHash, createPublicKey } from 'node:crypto';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual as same } from 'node:util';
import { openRecords } from '../records.ts';
import { attemptId } from '../release.ts';
import { admissionFor } from './admission.ts';
import { signingRef } from './bootstrap.ts';
import { receiveDelivery } from './broker-delivery.ts';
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

/** Only the separately installed operator may stage or receive signed review evidence. */
export async function installedCommand(argv: string[]) {
  const commands = ['stage', 'deliver-review', 'deliver-terminal', 'deliver-browser'];
  check(argv.length === 1 && commands.includes(argv[0]));
  const writer = argv[0] === 'deliver-browser';
  const signal = AbortSignal.timeout(writer ? 240000 : 30000);
  const root = join(userInfo().homedir, '.local/share/turas/managed-host');
  const config = readPrivate(join(root, 'installation.json'));
  const { baseline, store: storeRoot, repository, cwd, evidenceReader, role } = JSON.parse(config);
  // The ordinary review installation never loads the lane key or a GitHub writer.
  check(writer ? role === 'browser-writer' : role === undefined || role === 'review');
  // Historical file delivery is explicit, never a fallback after a failed read.
  check(
    typeof evidenceReader === 'string' &&
      (evidenceReader === 'files-v1' || /^[a-f0-9]{64}$/.test(evidenceReader)),
  );
  for (const path of [storeRoot, repository, cwd])
    check(typeof path === 'string' && path.startsWith('/'));
  const store = ensureStore(storeRoot);
  const request = await admissionFor(store, Date.now)(signal);
  check(request);
  const records = openRecords(store.ledgerPath, store.checkpointPath);
  const pem = readPrivate(join(root, 'reviewer.pem'));
  check(pem.startsWith('-----BEGIN PUBLIC KEY-----'));
  const publicKey = createPublicKey(pem);
  const active = () =>
    same(store.loadGrant()?.request, request) &&
    readPrivate(join(root, 'installation.json')) === config &&
    readPrivate(join(root, 'reviewer.pem')) === pem &&
    records.available(request.operation) &&
    records.available(request.plan.reference) &&
    records.available(request.approved.qualification);
  const reviewPath = join(root, 'baseline-reviewer.pem');
  const reviewPem = readPrivate(reviewPath);
  check(reviewPem.startsWith('-----BEGIN PUBLIC KEY-----'));
  const reviewKey = createPublicKey(reviewPem);
  const approved = request.approved;
  // The protected registry pins the browser writer's public key in the ref.
  // Review must not open the writer's private key, even to compare identities.
  check(!reviewKey.equals(publicKey) && signingRef(reviewKey) !== approved.ref);
  const attempt = attemptId(approved);
  const current = () =>
    active() &&
    store.findRef(approved.ref)?.head === approved.candidate.head &&
    readPrivate(reviewPath) === reviewPem &&
    records.available(request.challenge) &&
    records.available(attempt) &&
    (evidenceReader === 'files-v1' ||
      (records.available(evidenceReader) &&
        createHash('sha256')
          .update(readPrivate(join(root, 'evidence-reader.mjs')))
          .digest('hex') === evidenceReader));
  check(current());
  let delivery: { read(): string } | undefined;
  if (argv[0] !== 'stage') {
    check(!process.stdin.isTTY && evidenceReader !== 'files-v1');
    delivery = await receiveDelivery(process.stdin, signal, {
      root,
      grant: request,
      role: 'review',
      active: current,
      now: Date.now,
    });
    if (argv[0] === 'deliver-review') return 0;
  }
  if (writer) {
    check(delivery);
    check('pr' in approved.candidate);
    const pin = { ...approved, candidate: approved.candidate };
    const scope = readProjectScope(cwd);
    check(scope.teamId === pin.teamId && scope.projectId === request.plan.projectId);
    const state = await admitInstalledBrowser(
      {
        approved: pin,
        records,
        publicKey: reviewKey,
        read: delivery.read,
        active: () => current() && same(readProjectScope(cwd), scope),
        provider: { now: Date.now, get: vercelGet(pin), pulls: readManagedPulls },
      },
      {
        projectId: scope.projectId,
        verify: (deployment) => verifyGitPreview(pin, scope.projectId, deployment, signal),
        status: () => githubCliBrowserStatusPorts(store, records, signal),
      },
      signal,
    );
    return state === 'passed' ? 0 : state === 'failed' ? 1 : 2;
  }
  check('pr' in approved.candidate && typeof baseline === 'string' && baseline.startsWith('/'));
  const scope = readProjectScope(cwd);
  check(scope.teamId === approved.teamId && scope.projectId === request.plan.projectId);
  const captured =
    evidenceReader === 'files-v1'
      ? null
      : await captureEvidence({
          root,
          role: 'review',
          reader: evidenceReader,
          grant: request,
          publicKey: reviewKey,
          signal,
          now: Date.now,
          available: (ref) => records.available(ref),
        });
  if (delivery) check(captured && captured.read() === delivery.read());
  const result = await stageInstalled(
    {
      root: baseline,
      records,
      approved: { ...approved, candidate: approved.candidate },
      publicKey: reviewKey,
      active: () =>
        current() &&
        same(readProjectScope(cwd), scope) &&
        (!delivery || delivery.read() === captured?.read()),
      read: captured ? captured.read : () => readPrivate(join(root, `${attempt}.review.json`)),
      provider: { now: Date.now, get: vercelGet(approved), pulls: readManagedPulls },
    },
    signal,
  );
  check(result);
  if (delivery) {
    // Staged is not a successful terminal verdict, even on an identical retry.
    const state = result.verified ? 'verified' : 'staged';
    const { digest, attestation, stagedDigest } = result;
    console.log(JSON.stringify({ state, digest, attestation, stagedDigest }));
    return result.verified ? 0 : 2;
  }
  const label = result.verified ? 'Baseline verified:' : 'Staged for independent review only:';
  console.log(label, result.digest);
  return 0;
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
