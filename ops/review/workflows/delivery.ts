import { getVercelOidcTokenSync } from '@vercel/oidc';
import { getWorkflowMetadata } from 'workflow';
import { getHookByToken, getRun, start } from 'workflow/api';
import { judge, TrialFailure, write } from '../factory-runtime.ts';
import { workflowCi } from '../factory-status.ts';
import { digest, keyFor, operation, type Request } from '../factory-trial.ts';

// The deployment packager binds these constants from the reviewed checkout.
// No source code or deployment parameters are accepted from the caller.
const source: { base: string; expires: number; report: string; copy: string } =
  JSON.parse('__QUALIFIED_SOURCE__');
function checked(input: unknown) {
  const deployment = process.env.VERCEL_DEPLOYMENT_ID;
  if (process.env.VERCEL_ENV !== 'production' || !deployment || !/^dpl_[\w-]+$/.test(deployment))
    throw Error('Unavailable');
  const job = operation(input, source.base, source.expires, Date.now());
  const token = digest([deployment, keyFor(job.grant, job.action)]);
  return { deployment, job, token };
}
async function reserve(input: unknown) {
  'use step';
  const { deployment, job, token } = checked(input);
  const metadata = digest(job);
  try {
    const child = await start(perform, [job], {
      deploymentId: deployment,
      hook: { token, minRetention: '2d', metadata },
    });
    return child.runId;
  } catch {
    const hook = await getHookByToken(token);
    if ((await hook.metadata) !== metadata) throw Error('Conflicting request');
    return hook.runId;
  }
}
reserve.maxRetries = 0;

export async function submit(input: unknown) {
  'use workflow';
  if (!getWorkflowMetadata().features.encryption) throw Error('Private execution required');
  return reserve(input);
}

async function previous<T>(deployment: string, cycle: number, action: string) {
  const key = digest([deployment, digest(['turas-004', cycle, action])]);
  const hook = await getHookByToken(key).catch(() => {
    throw new TrialFailure('Prior reservation');
  });
  const run = getRun<T>(hook.runId);
  if ((await run.status) !== 'completed') throw Error('Incomplete operation');
  return run.returnValue.catch(() => {
    throw new TrialFailure('Prior result');
  });
}
type Receipt = {
  grant: string;
  revision: string;
  feedback: string;
  receipt: string;
  state: string;
  at: number;
};
type Written = { grant: string; work: Awaited<ReturnType<typeof write>> };
type Reviewed = { grant: string; review: Awaited<ReturnType<typeof judge>> };
async function execute(input: Request, id: string) {
  'use step';
  // Never serialize provider exceptions, request bodies or authentication material.
  try {
    return await runOperation(input, id);
  } catch (error) {
    if (error instanceof TrialFailure) throw Error(`${error.message} withheld`);
    throw Error('Delivery operation withheld');
  }
}
async function runOperation(input: Request, id: string) {
  const { deployment, job, token } = checked(input);
  const hook = await getHookByToken(token);
  if (hook.runId !== id || (await hook.metadata) !== digest(job))
    throw Error('Missing reservation');
  const g = job.grant,
    grant = digest(g);
  let copy = source.copy;
  if (g.cycle === 2) {
    const first = await previous<Receipt>(deployment, 1, 'deliver');
    if (first.state !== 'confirmed' || first.revision !== g.base || first.feedback !== g.feedback)
      throw Error('Feedback absent');
    copy = copy.replace('Smoke check pending.', 'Deployment assigned. Smoke check pending.');
  }
  if (job.action === 'write')
    return { grant, work: await write(g, { copy, report: source.report }) };
  if (job.action === 'review') {
    const prior = await previous<Written>(deployment, g.cycle, 'write');
    if (prior.grant !== grant || prior.work.copy !== job.copy)
      throw new TrialFailure('Candidate binding');
    const pin = { base: g.base, head: job.head, pr: job.pr };
    const observe = () =>
      workflowCi(
        pin,
        process.env.VERCEL_ENV,
        'scl_qOm1tE5cfot4EiealhHDIQ',
        AbortSignal.timeout(15000),
        getVercelOidcTokenSync,
      );
    const publication = await observe();
    if (!publication) throw new TrialFailure('CI observation');
    const review = await judge(g, prior.work, { pin, tree: job.tree, publication });
    if (digest(publication) !== digest(await observe())) throw new TrialFailure('CI recheck');
    return { grant, review, publication, pin, tree: job.tree };
  }
  const prior = await previous<Reviewed>(deployment, g.cycle, 'review');
  if (prior.grant !== grant || prior.review.reference !== job.review) throw Error('Review absent');
  const reference = digest([
    token,
    job.deployment,
    job.observation,
    g.operator,
    'engineering',
    grant,
  ]);
  const inbox = await start(receive, [reference], {
    deploymentId: deployment,
    hook: { token: reference, minRetention: '2d', metadata: reference },
  });
  const stored = await getHookByToken(reference);
  if (stored.runId !== inbox.runId || (await stored.metadata) !== reference)
    throw Error('Commit uncertain');
  // Inject acknowledgement loss only after the destination has committed.
  const at = Date.now();
  if (g.cycle === 2)
    return {
      grant,
      state: 'uncertain',
      at,
      escalation: digest(['escalation', reference]),
      reference,
    };
  const receipt = await inbox.returnValue;
  if (receipt !== reference) throw Error('Unconfirmed receipt');
  return {
    grant,
    state: 'confirmed',
    at,
    receipt,
    revision: job.revision,
    feedback: digest([job.observation, receipt]),
  };
}
execute.maxRetries = 0;
export async function perform(job: Request) {
  'use workflow';
  const meta = getWorkflowMetadata();
  if (!meta.features.encryption) throw Error('Private execution required');
  return execute(job, meta.workflowRunId);
}
export async function receive(reference: string) {
  'use workflow';
  if (!getWorkflowMetadata().features.encryption) throw Error('Private execution required');
  return reference;
}
async function lookup(input: unknown) {
  'use step';
  const { deployment, job } = checked(input);
  if (job.action !== 'deliver' || job.grant.cycle !== 2) throw Error('Wrong cycle');
  const held = await previous<{
    grant: string;
    reference: string;
    at: number;
    state: string;
    escalation: string;
  }>(deployment, 2, 'deliver');
  const { reference, at } = held;
  const owner = await getHookByToken(checked(job).token);
  if (
    (await owner.metadata) !== digest(job) ||
    held.grant !== digest(job.grant) ||
    held.state !== 'uncertain' ||
    held.escalation !== digest(['escalation', reference])
  )
    throw Error('Unavailable');
  const record = await getHookByToken(reference);
  const run = getRun(record.runId);
  if (
    (await record.metadata) !== reference ||
    (await run.status) !== 'completed' ||
    (await run.returnValue) !== reference
  )
    throw Error('No matching receipt');
  checked(input);
  return {
    receipt: reference,
    run: record.runId,
    at,
    recovered: Date.now(),
    feedback: digest([job.observation, reference]),
  };
}
export async function recover(input: unknown) {
  'use workflow';
  if (!getWorkflowMetadata().features.encryption) throw Error('Private execution required');
  return lookup(input);
}
