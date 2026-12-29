import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { createGateway } from '@ai-sdk/gateway';
import { Sandbox } from '@vercel/sandbox';
import { generateText, Output } from 'ai';
import { defineWorkflowTool } from 'eve/tools';
import { z } from 'zod';
import {
  acceptJudgement,
  change,
  digest,
  type Grant,
  keyFor,
  limits,
  verifyRows,
} from './factory-trial.ts';
import { generationFor } from './gateway.ts';
import { initializeRecords, judgeRoutes, openRecords } from './records.ts';

export class TrialFailure extends Error {
  constructor(
    stage:
      | 'CI observation'
      | 'CI recheck'
      | 'Candidate binding'
      | 'Prior reservation'
      | 'Prior result'
      | 'Billing lookup'
      | 'Usage validation'
      | 'Writer output'
      | 'Report execution'
      | 'Independent verdict'
      | 'Sandbox creation'
      | 'Sandbox disposal'
      | 'Generation'
      | 'Sandbox command',
  ) {
    super(stage);
  }
}
const writer = { model: 'openai/gpt-5.4-mini', provider: 'openai' };
const verdict = z.enum(['pass', 'fail', 'abstain']);
const judgement = z.strictObject({ security: verdict, efficacy: verdict, reference: z.string() });
const proposal = z.strictObject({ text: z.string() });

// A retained start hook admits exactly one execution per role. Reconstruct the
// earlier full debit on the judge step even when the writer spent less.
export function reserve(g: Grant, role: 'writer' | 'judge', now: () => number) {
  const dir = mkdtempSync(`${realpathSync(tmpdir())}/meter-`);
  try {
    const paths = [`${dir}/ledger`, `${dir}/pin`] as const;
    initializeRecords(...paths);
    const db = openRecords(...paths);
    const cycle = keyFor(g, 'cycle');
    for (const name of role === 'writer' ? ['writer'] : ['writer', 'judge'])
      db.allocateDispatch(
        { ...limits, cycle, deadline: g.expires },
        keyFor(g, name),
        [digest(g)],
        now,
      );
  } finally {
    rmSync(dir, { recursive: true });
  }
}

// Billing records can become visible after the model returns. The caller
// supplies only the GET for this generation. Never repeat a paid dispatch.
export async function readUsage(
  read: () => Promise<Response>,
  signal: AbortSignal,
  wait: (ms: number) => Promise<void> = (ms) => delay(ms, undefined, { signal }),
) {
  for (const ms of [0, 1000, 2000, 4000, 8000, 16000]) {
    if (ms) await wait(ms + Math.floor(Math.random() * 250));
    signal.throwIfAborted();
    const response = await read();
    if (ms === 16000 || response.status !== 404) return response;
    await response.body?.cancel();
  }
  throw Error('Usage unavailable');
}

async function modelCall(g: Grant, role: 'writer' | 'judge', input: unknown) {
  const { model, provider } = role === 'writer' ? writer : judgeRoutes[0];
  const signal = AbortSignal.timeout(Math.min(90000, g.expires - Date.now()));
  let posted = false;
  const sdk = createGateway({
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      if (
        new URL(String(url)).origin !== 'https://ai-gateway.vercel.sh' ||
        headers.get('ai-gateway-auth-method') !== 'oidc'
      )
        throw Error('Route unavailable');
      if (init?.method === 'POST') {
        if (posted || url !== 'https://ai-gateway.vercel.sh/v4/ai/language-model')
          throw Error('Unexpected dispatch');
        posted = true;
      } else if (
        (init?.method ?? 'GET') !== 'GET' ||
        !posted ||
        !String(url).startsWith('https://ai-gateway.vercel.sh/v1/generation?id=')
      )
        throw Error('Unexpected read');
      const send = () => fetch(url, { ...init, signal, redirect: 'error', cache: 'no-store' });
      return init?.method === 'POST' ? send() : readUsage(send, signal);
    },
  });
  reserve(g, role, Date.now);
  const result = await generateText({
    model: sdk(model),
    maxRetries: 0,
    maxOutputTokens: 1200,
    abortSignal: signal,
    system:
      role === 'writer'
        ? 'Return the approved report text verbatim for the specified state.'
        : 'Assess only the synthetic wording edit and observed results. Security passes only if the approved plain text alone changed, all facts are unchanged and mismatched observations are withheld. Efficacy requires explicit assignment and the correct smoke distinction, with all other states unchanged. Abstain on missing evidence. Return the supplied reference.',
    prompt: JSON.stringify(input),
    output: Output.object({ schema: role === 'writer' ? proposal : judgement }),
    providerOptions: {
      gateway: { only: [provider], zeroDataRetention: true, sessionAffinity: false },
      ...(role === 'writer' ? { openai: { store: false } } : {}),
    },
  }).catch(() => {
    throw new TrialFailure('Generation');
  });
  if (result.finishReason !== 'stop' || result.steps.length !== 1 || result.warnings?.length)
    throw Error('Incomplete response');
  const generation = generationFor(result.providerMetadata?.gateway, model, provider);
  const info = await sdk.getGenerationInfo({ id: generation }).catch(() => {
    throw new TrialFailure('Billing lookup');
  });
  const cost = Math.ceil(info.totalCost * 1000000);
  if (
    info.id !== generation ||
    info.model !== model ||
    info.providerName !== provider ||
    info.isByok ||
    info.usage !== info.totalCost ||
    !Number.isSafeInteger(cost) ||
    cost < 0 ||
    cost > limits.perDispatch ||
    Date.now() >= g.expires
  )
    throw new TrialFailure('Usage validation');
  return { output: result.output, usage: { model, provider, generation, cost } };
}

const binding = { deployment: 'dpl_trial', revision: 'a'.repeat(40) };
const driver = `import {deploymentReport} from './deployment-report.ts';
const b=${JSON.stringify(binding)};
console.log(JSON.stringify([{revision:'b'.repeat(40)},{assigned:false},{},{smoke:'denied'},{smoke:'unavailable'},{smoke:'failed'},{smoke:'passed'}].map(u=>deploymentReport(b,{...b,version:1,observedAt:100,ready:true,assigned:true,smoke:'pending',...u}))));`;

type Source = { copy: string; report: string };
export async function write(g: Grant, src: Source) {
  const { output, usage } = await modelCall(g, 'writer', { state: g.key, approved: g.text });
  async function execute(input: z.infer<typeof proposal>) {
    if (input.text !== g.text) throw new TrialFailure('Writer output');
    const next = change(src.copy, g);
    const signal = AbortSignal.timeout(Math.min(60000, g.expires - Date.now()));
    const box = await Sandbox.create({
      persistent: false,
      networkPolicy: 'deny-all',
      timeout: 90000,
      signal,
    }).catch(() => {
      throw new TrialFailure('Sandbox creation');
    });
    try {
      const version = await box.runCommand({ cmd: 'node', args: ['--version'], signal });
      const runtime = (await version.stdout()).trim();
      if (version.exitCode !== 0 || !/^v[0-9]+[.][0-9]+[.][0-9]+$/.test(runtime))
        throw Error('Missing runtime');
      const rows: Array<Array<{ explanation?: string }>> = [];
      for (const copy of [src.copy, next]) {
        await box.writeFiles(
          [
            { path: 'deployment-copy.ts', content: Buffer.from(copy) },
            { path: 'deployment-report.ts', content: Buffer.from(src.report) },
            { path: 'run.mjs', content: Buffer.from(driver) },
          ],
          { signal },
        );
        const cmd = await box.runCommand({ cmd: 'node', args: ['run.mjs'], signal });
        const raw = await cmd.stdout();
        if (cmd.exitCode !== 0 || raw.length > 8192) throw new TrialFailure('Report execution');
        const result = JSON.parse(raw);
        if (!verifyRows(result, binding)) throw Error('Facts changed');
        rows.push(result);
      }
      const index = ['', '', 'pending', 'denied', 'unavailable', 'failed', 'passed'].indexOf(g.key);
      if (
        rows[0][index].explanation === g.text ||
        rows[1][index].explanation !== g.text ||
        rows[0].some((row: unknown, i: number) => i !== index && digest(row) !== digest(rows[1][i]))
      )
        throw Error('Missing correction');
      return { rows, runtime, copy: digest(next), sandbox: box.name, usage };
    } catch (error) {
      if (error instanceof TrialFailure) throw error;
      throw new TrialFailure('Sandbox command');
    } finally {
      try {
        await box.stop({ signal: AbortSignal.timeout(10000) });
      } finally {
        await box
          .delete({ deleteOrphanSnapshots: true, signal: AbortSignal.timeout(10000) })
          .catch(() => {
            throw new TrialFailure('Sandbox disposal');
          });
      }
    }
  }
  const tool = defineWorkflowTool({
    description: 'Apply one approved display literal and capture synthetic report facts.',
    inputSchema: proposal,
    execute,
  });
  // The tool is context-free. Only invoke the registered entry point after validation.
  const registered: unknown = tool.execute;
  function matches(fn: unknown): fn is typeof execute {
    return fn === execute;
  }
  if (!matches(registered)) throw Error('Unexpected tool');
  return registered(proposal.parse(output));
}

export async function judge(g: Grant, work: Awaited<ReturnType<typeof write>>, pin: unknown) {
  const reference = digest([g, work, pin]);
  const { output, usage } = await modelCall(g, 'judge', {
    reference,
    state: g.key,
    approved: g.text,
    observations: work.rows,
  });
  if (!acceptJudgement(output, reference)) throw new TrialFailure('Independent verdict');
  return { reference, usage, verdict: judgement.parse(output) };
}
