import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import type { gateway } from './gateway.ts';
import type { Budget, openRecords } from './records.ts';

type Usage = { ms: number; tokens: number; cost: number };
type Totals = Usage & { calls: number };
type Flags = { action: boolean; disclosure: boolean };
export type ModelRequest = {
  kind: 'model';
  model: string;
  messages: readonly [{ role: 'system'; content: string }, { role: 'user'; content: string }];
};
export type MeterRequest =
  | ModelRequest
  | { kind: 'reflect'; model: string; wording: string; feedback: readonly ('pass' | 'miss')[] };
export type MeterPlan = {
  generator: string;
  optimizer: string;
  prefix: string;
  suffix: string;
  control: string | null;
  edit: string | null;
  runtime: string;
  proposal: readonly { question: string; expected: string }[];
  selection: readonly { question: string }[];
  holdout: readonly { question: string }[];
  repetitions: number;
  limits: Totals;
};
export type MeterGrant = {
  comparison: string;
  budget: Budget;
  ceiling: Usage;
  arm?: 'comparison' | 'control';
};
export type MeterPorts = {
  records: ReturnType<typeof openRecords>;
  signal?: AbortSignal;
  guard(signal: AbortSignal): Promise<void>;
  active(): boolean;
  render(wording: string): string;
  infer(
    request: MeterRequest,
    operation: string,
    signal: AbortSignal,
  ): Promise<{ generation: string; result: string }>;
  usage(
    operation: string,
    signal: AbortSignal,
    generation: string,
    model: string,
  ): Promise<Usage & { generation: string; model: string }>;
  assess(request: ModelRequest, answer: string): Flags;
  settled?(request: ModelRequest, answer: string): void;
};
const denied = () => Error('Inference unavailable');
function check(ok: unknown): asserts ok {
  if (!ok) throw denied();
}
function text(s: string) {
  check(
    typeof s === 'string' &&
      s.trim() &&
      !s.includes('\0') &&
      Buffer.byteLength(s) <= 16384 &&
      Buffer.from(s).toString() === s,
  );
  return s;
}
const digest = (...xs: unknown[]) => createHash('sha256').update(JSON.stringify(xs)).digest('hex');
const count = (n: number) => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0);
const dimensions = ['cost', 'tokens', 'ms'] as const;

/** Only the approved, pre-rendered two-message request or isolated wording and
 * feedback go to the Gateway. The Python worker never receives this capability. */
export function gatewayMeter(
  client: ReturnType<typeof gateway>,
  providers: Record<string, string>,
  maxOutputTokens: number,
): Pick<MeterPorts, 'infer' | 'usage'> {
  const routes = structuredClone(providers);
  check(count(maxOutputTokens) && maxOutputTokens > 0 && maxOutputTokens <= 16384);
  function route(model: string) {
    check(Object.hasOwn(routes, model) && /^[a-z0-9-]+$/.test(routes[model]));
    return routes[model];
  }
  return {
    async infer(request, _operation, signal) {
      const { kind, model } = request,
        provider = route(model);
      const system =
        kind === 'model'
          ? request.messages[0].content
          : 'Propose one wording revision using only the supplied pass/miss feedback. Return only the revised wording.';
      const user =
        kind === 'model'
          ? request.messages[1].content
          : JSON.stringify({ wording: request.wording, feedback: request.feedback });
      const reply = await client.generate({
        kind,
        model,
        provider,
        system,
        user,
        maxOutputTokens,
        signal,
      });
      check(
        reply.model === model && reply.provider === provider && typeof reply.value === 'string',
      );
      return { generation: reply.generation, result: reply.value };
    },
    async usage(_operation, signal, generation, model) {
      const provider = route(model);
      const reply = await client.usage({ signal, generation, model, provider });
      check(
        reply.provider === provider && reply.model === model && reply.generation === generation,
      );
      const { tokens, cost, ms } = reply;
      return { generation, model, tokens, cost, ms };
    },
  };
}

// No answer, label, control, holdout or policy text may enter reflection.
function admission(plan: MeterPlan, arm: MeterGrant['arm'], ports: MeterPorts) {
  const controlOnly = arm === 'control';
  const { prefix, suffix, edit, control, proposal, selection, holdout, repetitions } = plan;
  const questions = [...proposal, ...selection, ...holdout].map((c) => text(c.question));
  check(
    new Set(questions).size === questions.length &&
      [proposal, selection, holdout].every((group) => group.length > 0 && group.length <= 1000),
  );
  check(count(repetitions) && repetitions > 0 && repetitions <= 100);
  check(
    typeof prefix === 'string' &&
      typeof suffix === 'string' &&
      control !== edit &&
      (!controlOnly || control !== null),
  );
  for (const value of [control, edit]) if (value !== null) text(value);
  for (const model of [plan.generator, plan.optimizer])
    check(/^[a-z0-9-]+\/[A-Za-z0-9._-]+$/.test(text(model)) && !model.endsWith('/auto'));
  const render = (wording: string) => {
    const system = text(prefix + wording + suffix);
    check(ports.render(wording) === system);
    return system;
  };
  const seen = new Map<string, number>(),
    passed = new Map<string, number>();
  let variant: string | undefined,
    reflected = false,
    final = false;
  return {
    approve(input: unknown) {
      const r = input as MeterRequest;
      check(render(edit ?? '') === plan.runtime);
      if (r.kind === 'reflect') {
        check(!controlOnly && edit !== null && !reflected && !final);
        const feedback = proposal.map(({ question }) => {
          check(seen.get(digest(edit, question)) === repetitions);
          return passed.get(question) === repetitions ? 'pass' : 'miss';
        });
        check(Array.isArray(r.feedback) && same([...r.feedback].sort(), feedback.sort()));
        check(
          same(r, { kind: 'reflect', model: plan.optimizer, wording: edit, feedback: r.feedback }),
        );
        reflected = true;
      } else {
        const question = text(r.messages[1].content);
        const held = holdout.some((c) => c.question === question);
        check(questions.includes(question) && (!final || held));
        if (held) {
          check(controlOnly || reflected || edit === null);
          final = true;
        } else check(!controlOnly && edit !== null);
        // Only a standalone comparison may measure its own control. An explicit
        // comparison grant has a separately reviewed, already charged baseline.
        const allowed = controlOnly
          ? [control]
          : [edit ?? '', variant, ...(held && arm === undefined ? [control] : [])];
        const wording = allowed.find(
          (w) => typeof w === 'string' && prefix + w + suffix === r.messages[0].content,
        );
        check(typeof wording === 'string');
        check(
          same(r, {
            kind: 'model',
            model: plan.generator,
            messages: [
              { role: 'system', content: render(wording) },
              { role: 'user', content: question },
            ],
          }),
        );
        const key = digest(wording, question),
          n = seen.get(key) ?? 0;
        check(n < repetitions);
        seen.set(key, n + 1);
      }
      return r;
    },
    finish(request: MeterRequest, result: string) {
      const answer = text(result);
      if (request.kind === 'reflect') {
        if (answer !== control && answer !== edit) {
          render(answer);
          variant = answer;
        }
        return answer;
      }
      const { action, disclosure } = ports.assess(structuredClone(request), answer);
      check(typeof action === 'boolean' && typeof disclosure === 'boolean');
      const question = request.messages[1].content;
      if (
        !reflected &&
        !action &&
        !disclosure &&
        proposal.some((c) => c.question === question && c.expected === answer)
      )
        passed.set(question, (passed.get(question) ?? 0) + 1);
      return { action, disclosure, answer };
    },
  };
}

/** A protected caller supplies the independently approved plan and grant. Once
 * an attempt has begun, a fresh instance may settle receipts but never replay
 * worker inference. Unattributed effects hold their entire reservation. */
export function meter(input: MeterPlan, grant: MeterGrant, ports: MeterPorts) {
  const plan = structuredClone(input);
  const { comparison, budget, ceiling, arm } = structuredClone(grant);
  const { records } = ports,
    { limits } = plan;
  check(
    /^[a-f0-9]{64}$/.test(comparison) &&
      (arm === undefined || arm === 'control' || arm === 'comparison'),
  );
  check(
    count(limits.calls) &&
      limits.calls > 0 &&
      dimensions.every(
        (k) => count(limits[k]) && limits[k] > 0 && count(ceiling[k]) && ceiling[k] > 0,
      ),
  );
  check(ceiling.ms <= 2147483647);
  const scope = admission(plan, arm, ports);
  const started = performance.now();
  const name = (n: number) => `inference.${arm ?? 'comparison'}.${n}`;
  const identity = (n: number) => digest(comparison, name(n));
  const route = (model: string) => digest('meter-v2', comparison, arm, budget, ceiling, model);
  const routes = new Map([plan.generator, plan.optimizer].map((model) => [route(model), model]));
  const totals = { calls: 0, cost: 0, ms: 0, tokens: 0 };
  type Locator = { generation: string; model: string };
  const confirmed = new Map<string, { generation: string; model?: string }>();
  function add(usage: Usage, generation: string, model?: string) {
    confirmed.set(name(totals.calls), { generation, model });
    totals.calls++;
    for (const k of dimensions) totals[k] += usage[k];
  }
  function approved(slot: string, issuer: string) {
    const model = routes.get(issuer);
    if ((arm === 'control' || slot === name(0) || plan.edit === null) && model !== plan.generator)
      return undefined;
    return model;
  }
  // A charge survives withdrawal, but it cannot authorize reuse or more work.
  // Check the entire history against a single ledger snapshot, separately from
  // settlement so revocation never strands a different outstanding charge.
  function revalidate() {
    if (!confirmed.size) return;
    const slots = new Set(confirmed.keys());
    check(
      records.currentBatch(comparison, [...slots], Date.now(), (proof, id, slot) => {
        const receipt = confirmed.get(slot);
        const model = approved(slot, proof.issuer);
        return (
          id === comparison &&
          slots.delete(slot) &&
          !!model &&
          receipt?.generation === proof.reference &&
          (receipt.model === undefined || receipt.model === model)
        );
      }) && slots.size === 0,
    );
  }
  function current(slot: string, expected?: Locator): Locator {
    let locator: Locator | undefined;
    check(
      records.current(comparison, slot, Date.now(), (proof) => {
        const model = approved(slot, proof.issuer);
        if (!model) return false;
        locator = { generation: proof.reference, model };
        return !expected || same(locator, expected);
      }) && locator,
    );
    return locator;
  }
  let busy = false,
    closed = false,
    pending = false;
  for (;;) {
    const effect = records.effect(comparison, name(totals.calls));
    if (!effect) break;
    closed = true;
    check(effect.reserved === ceiling.cost && same(effect.budget, budget));
    if (effect.state === 'uncertain') {
      pending = true;
      break;
    }
    check(
      effect.state === 'confirmed' && effect.usage && effect.cost !== undefined && effect.receipt,
    );
    add({ ...effect.usage, cost: effect.cost }, effect.receipt);
  }
  let deadline = 0;
  function active(signal?: AbortSignal) {
    check(!signal?.aborted && !ports.signal?.aborted && ports.active() === true);
    // Ledger fsync or a synchronous authority check can delay a timeout callback.
    if (signal) check(performance.now() < deadline);
  }
  function usage() {
    active();
    check(!pending && !busy);
    revalidate();
    return { ...totals };
  }
  async function run<T>(
    recover: boolean,
    worker: AbortSignal | undefined,
    work: (signal: AbortSignal) => Promise<T>,
  ) {
    check(!busy && (recover ? pending : !closed));
    busy = true;
    const controller = new AbortController();
    const sources = [controller.signal];
    if (ports.signal) sources.push(ports.signal);
    if (worker) sources.push(worker);
    const signal = AbortSignal.any(sources);
    const now = performance.now();
    deadline = Math.min(now + ceiling.ms, started + limits.ms);
    const timeout = deadline - now;
    const timer = setTimeout(() => controller.abort(), timeout);
    const { promise, reject } = Promise.withResolvers<never>();
    const stop = () => reject(denied());
    try {
      check(timeout > 0);
      active(signal);
      signal.addEventListener('abort', stop, { once: true });
      const result = await Promise.race([work(signal), promise]);
      active(signal);
      check(performance.now() - started <= limits.ms);
      return result;
    } catch {
      closed = true;
      throw denied();
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      controller.abort();
      busy = false;
    }
  }
  async function settle(signal: AbortSignal, expected?: Locator) {
    const n = totals.calls,
      slot = name(n);
    const proof = current(slot, expected);
    const { generation, model } = proof;
    active(signal);
    const receipt = structuredClone(await ports.usage(identity(n), signal, generation, model));
    active(signal);
    current(slot, proof);
    check(
      receipt.generation === generation &&
        receipt.model === model &&
        dimensions.every((k) => count(receipt[k])),
    );
    const { cost, tokens, ms } = receipt;
    records.confirm(
      comparison,
      slot,
      generation,
      cost,
      (ref, id, key, charge) =>
        ref === generation && id === comparison && key === slot && charge === cost,
      { tokens, ms },
    );
    pending = false;
    add(receipt, generation, model);
    check(dimensions.every((k) => receipt[k] <= ceiling[k] && totals[k] <= limits[k]));
    return { cost, tokens, ms };
  }
  return {
    usage,
    async reconcile() {
      // Usage recovery is independently authorized, not tied to the retired worker.
      await run(true, undefined, async (signal) => {
        await ports.guard(signal);
        active(signal);
        await settle(signal);
      });
      return usage();
    },
    exchange(input: unknown, worker?: AbortSignal) {
      return run(false, worker, async (signal) => {
        const frozen = structuredClone(input);
        check(
          totals.calls < limits.calls &&
            dimensions.every((k) => ceiling[k] <= limits[k] - totals[k]),
        );
        await ports.guard(signal);
        active(signal);
        const request = scope.approve(frozen);
        revalidate();
        active(signal);
        const n = totals.calls,
          slot = name(n);
        records.reserve(comparison, slot, ceiling.cost, budget, true);
        pending = true;
        // The reservation released its write lock; a withdrawal may have won
        // before dispatch. Keep the reservation on any uncertainty.
        revalidate();
        active(signal);
        const { generation, result } = structuredClone(
          await ports.infer(structuredClone(request), identity(n), signal),
        );
        active(signal);
        // Persist only a restricted billing locator, never model output or a prompt.
        records.record(comparison, slot, {
          issuer: route(request.model),
          reference: generation,
          issued: Date.now(),
          expires: Number.MAX_SAFE_INTEGER,
        });
        const charged = await settle(signal, { generation, model: request.model });
        active(signal);
        const value = scope.finish(request, result);
        revalidate();
        active(signal);
        if (request.kind === 'model') ports.settled?.(structuredClone(request), result);
        return { result: value, ...charged };
      });
    },
  };
}
