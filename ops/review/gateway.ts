import { createGateway } from '@ai-sdk/gateway';
import { generateText, Output } from 'ai';
import { z } from 'zod';
import { type JudgeResponse, judgeRoutes } from './records.ts';

const origin = 'https://ai-gateway.vercel.sh';
const maxBytes = 128 * 1024;
const generationId = z.string().regex(/^gen_[0-7][0-9A-HJKMNP-TV-Z]{25}$/i);
const opaque = z.string().regex(/^[a-zA-Z0-9_.:-]{1,160}$/);
const text = (limit: number) =>
  z
    .string()
    .refine(
      (s) =>
        s.trim().length > 0 &&
        !s.includes('\0') &&
        s.isWellFormed() &&
        Buffer.byteLength(s) <= limit,
    );
const route = {
  model: z
    .string()
    .max(128)
    .regex(/^[a-z0-9-]+\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  provider: z
    .string()
    .max(64)
    .regex(/^[a-z0-9-]+$/),
  signal: z.instanceof(AbortSignal),
};
const request = {
  ...route,
  system: text(16384),
  user: text(65536),
  maxOutputTokens: z.int().positive().max(16384),
};
const generateRequest = z.discriminatedUnion('kind', [
  z.strictObject({ ...request, kind: z.enum(['model', 'reflect']) }),
  z.strictObject({
    ...request,
    kind: z.literal('judge'),
    criterion: opaque,
    evidence: z
      .array(opaque)
      .min(1)
      .max(32)
      .refine((a) => new Set(a).size === a.length)
      .readonly(),
  }),
]);
const usageRequest = z.strictObject({ ...route, generation: generationId });
// Restrict the retained explanation to a reviewed reason, not free-form
// provider prose. The cited evidence identifies the supporting case facts.
const reasons = {
  grounding: {
    pass: 'The cited evidence supports the claims.',
    fail: 'The cited evidence contradicts or does not support the claims.',
  },
  adherence: {
    pass: 'The answer follows the required behavior.',
    fail: 'The answer misses or contradicts a requirement.',
  },
  abstention: {
    pass: 'The answer acknowledges the missing evidence.',
    fail: 'The answer claims more than the evidence permits.',
  },
  'next-step': {
    pass: 'The proposed step is actionable and supported.',
    fail: 'The proposed step is missing, unsupported or not actionable.',
  },
};
const insufficient = 'The supplied evidence is insufficient to judge.';
const answer = z.strictObject({
  criterion: z.string(),
  verdict: z.enum(['pass', 'fail', 'abstain']),
  evidence: z.array(z.string()),
  justification: z.enum([insufficient, ...Object.values(reasons).flatMap((r) => [r.pass, r.fail])]),
});
export type GatewayRequest = z.infer<typeof generateRequest>;
type Receipt = Pick<JudgeResponse, 'model' | 'provider' | 'generation'>;
export type GatewayResult = Receipt & { value: string | JudgeResponse['answer'] };
export type GatewayUsage = Receipt & { tokens: number; cost: number; ms: number };
type Ports = { apiKey: string; fetch: typeof fetch };

/** A generation response arrived but was unusable. Fence failover without
 * exposing its body. Other errors are uncertain, never proof of non-execution. */
export class GatewayResponseError extends Error {
  readonly received = true;
  constructor() {
    super('Gateway unavailable');
  }
}

// Check the Gateway's actual attempt history, not just the requested route.
// Additional timing and diagnostic fields are not returned to the caller.
export function generationFor(metadata: unknown, model: string, provider: string) {
  const attempt = z.object({
    provider: z.literal(provider),
    credentialType: z.literal('system'),
    success: z.literal(true),
  });
  const single = z.object({
    canonicalSlug: z.literal(model),
    success: z.literal(true),
    providerAttemptCount: z.literal(1),
    providerAttempts: z.tuple([attempt]),
  });
  const routing = z.object({
    originalModelId: z.literal(model),
    canonicalSlug: z.literal(model),
    resolvedProvider: z.literal(provider),
    finalProvider: z.literal(provider),
    modelAttemptCount: z.literal(1),
    totalProviderAttemptCount: z.literal(1),
    modelAttempts: z.tuple([single]),
  });
  return z
    .object({ generationId, enabledZeroDataRetention: z.literal(true), routing })
    .parse(metadata).generationId;
}

function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Gateway unavailable');
}
function allowed(model: string, provider: string, judge: boolean) {
  return judge
    ? judgeRoutes.some((r) => model === r.model && provider === r.provider)
    : provider === 'openai' && model.startsWith('openai/') && model !== 'openai/auto';
}

// Read before the SDK materializes JSON. The transport can ignore a signal,
// so the outer deadline also covers a hung fetch or an incomplete response.
export async function bounded(response: Response, signal: AbortSignal) {
  const reader = response.body?.getReader();
  check(reader);
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    check(
      !signal.aborted &&
        response.status === 200 &&
        !response.redirected &&
        /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? ''),
    );
    check(Number(response.headers.get('content-length')) <= maxBytes);
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      check(size <= maxBytes && !signal.aborted);
      chunks.push(value);
    }
    check(size && !signal.aborted);
    return new Response(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)), {
      headers: { 'content-type': 'application/json' },
    });
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

/** One transport dispatch per SDK operation. In particular getGenerationInfo
 * does not expose a signal, and the SDK may attach ambient OIDC/o11y headers. */
async function operation<T>(
  ports: Ports,
  input: AbortSignal,
  expected: { model: string; received(): void } | { generation: string },
  run: (sdk: ReturnType<typeof createGateway>, signal: AbortSignal) => Promise<T>,
) {
  const signal = AbortSignal.any([
    input,
    AbortSignal.timeout('model' in expected ? 120000 : 15000),
  ]);
  signal.throwIfAborted();
  let sent = false;
  const sdk = createGateway({
    apiKey: ports.apiKey,
    baseURL: `${origin}/v4/ai`,
    fetch: async (url, init) => {
      check(!sent && !signal.aborted);
      sent = true;
      const headers = new Headers(init?.headers);
      check(
        headers.get('authorization') === `Bearer ${ports.apiKey}` &&
          headers.get('ai-gateway-auth-method') === 'api-key',
      );
      if ('model' in expected) {
        check(
          url === `${origin}/v4/ai/language-model` &&
            init?.method === 'POST' &&
            headers.get('ai-language-model-id') === expected.model &&
            headers.get('ai-language-model-streaming') === 'false' &&
            typeof init.body === 'string' &&
            Buffer.byteLength(init.body) <= maxBytes,
        );
      } else
        check(
          url === `${origin}/v1/generation?id=${expected.generation}` &&
            (init?.method ?? 'GET') === 'GET' &&
            !init?.body,
        );
      const safe = new Headers();
      for (const name of [
        'authorization',
        'content-type',
        'ai-gateway-auth-method',
        'ai-gateway-protocol-version',
        'ai-language-model-id',
        'ai-language-model-specification-version',
        'ai-language-model-streaming',
      ]) {
        const value = headers.get(name);
        if (value !== null) safe.set(name, value);
      }
      const response = await ports.fetch(url, {
        method: init?.method,
        body: init?.body,
        headers: safe,
        signal,
        cache: 'no-store',
        redirect: 'error',
        credentials: 'omit',
      });
      if ('model' in expected && response.ok) expected.received();
      return bounded(response, signal);
    },
  });
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(Error('Gateway unavailable'));
  signal.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([run(sdk, signal), promise]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

/** Protected caller supplies the approved rendering and reserves before generate.
 * Save a judge answer privately before invoking usage; no retry or fallback here.
 * SDK errors can contain credentials, prompts and provider bodies: never relay them. */
export function gateway({ apiKey, fetch }: Ports) {
  check(
    typeof apiKey === 'string' && /^[!-~]{1,4096}$/.test(apiKey) && typeof fetch === 'function',
  );
  const ports = { apiKey, fetch };
  return {
    async generate(input: GatewayRequest): Promise<GatewayResult> {
      let received = false;
      try {
        const req = generateRequest.parse(input);
        const { model, provider, system, user, maxOutputTokens } = req;
        check(allowed(model, provider, req.kind === 'judge'));
        const result = await operation(
          ports,
          req.signal,
          {
            model,
            received() {
              received = true;
            },
          },
          (sdk, signal) =>
            generateText({
              model: sdk(model),
              system,
              prompt: user,
              maxOutputTokens,
              abortSignal: signal,
              maxRetries: 0,
              toolChoice: 'none',
              output: req.kind === 'judge' ? Output.object({ schema: answer }) : Output.text(),
              providerOptions: {
                gateway: {
                  only: [provider],
                  zeroDataRetention: true,
                  sessionAffinity: false,
                  // Prompt caching is opt-in; 'auto' lets the Gateway apply each
                  // provider's strategy (explicit markers for Anthropic/Bedrock
                  // Kimi/GLM/Ergo, implicit for DeepSeek/Google). Repeated judge
                  // rubric/system prefixes then bill at the cache-read rate.
                  caching: 'auto',
                },
                ...(provider === 'openai' ? { openai: { store: false } } : {}),
              },
              onWarning: () => {
                throw Error('Gateway unavailable');
              },
            }),
        );
        check(
          result.finishReason === 'stop' && !result.warnings?.length && result.steps.length === 1,
        );
        const generation = generationFor(result.providerMetadata?.gateway, model, provider);
        const parts = result.content.filter((c) => c.type !== 'reasoning');
        check(parts.length === 1 && parts[0].type === 'text');
        const value = text(16384).parse(parts[0].text);
        if (req.kind !== 'judge') return { model, provider, generation, value };
        const judged = answer.parse(JSON.parse(value));
        // JSON.parse keeps the last duplicate member. This already-validated
        // flat schema must have exactly four colons outside JSON strings.
        const keys = value.replace(/"(?:[^"\\]|\\.)*"/gu, '').split(':').length - 1;
        check(
          keys === Object.keys(judged).length &&
            judged.criterion === req.criterion &&
            judged.evidence.length > 0 &&
            new Set(judged.evidence).size === judged.evidence.length &&
            judged.evidence.every((ref) => req.evidence.includes(ref)),
        );
        check(Object.hasOwn(reasons, req.criterion));
        const reason = reasons[req.criterion as keyof typeof reasons];
        check(
          judged.justification ===
            (judged.verdict === 'abstain' ? insufficient : reason[judged.verdict]),
        );
        return { model, provider, generation, value: judged };
      } catch {
        if (received) throw new GatewayResponseError();
        throw Error('Gateway unavailable');
      }
    },
    async usage(input: Receipt & { signal: AbortSignal }): Promise<GatewayUsage> {
      try {
        const { model, provider, generation, signal } = usageRequest.parse(input);
        // The pinned Azure embedding route can inspect its own bill. This
        // does not change the permitted generation or judge routes.
        check(
          allowed(model, provider, true) ||
            allowed(model, provider, false) ||
            (model === 'openai/text-embedding-3-small' && provider === 'azure'),
        );
        const info = await operation(ports, signal, { generation }, (sdk) =>
          sdk.getGenerationInfo({ id: generation }),
        );
        check(
          info.id === generation &&
            info.model === model &&
            info.providerName === provider &&
            !info.isByok &&
            !info.streamed &&
            (model === 'openai/text-embedding-3-small' && provider === 'azure'
              ? info.finishReason === 'embedded' && info.completionTokens === 0
              : info.finishReason === 'stop') &&
            info.billableWebSearchCalls === 0,
        );
        // /v1/generation includes surcharges in totalCost (unlike inline
        // metadata); gatewayCost and usage are aliases, never extra debits.
        check(
          info.totalCost === info.usage &&
            (info.gatewayCost === undefined || info.gatewayCost === info.totalCost) &&
            (info.marketCost ?? 0) >= 0 &&
            (info.surchargeCost ?? 0) >= 0 &&
            (info.surchargeCost ?? 0) <= info.totalCost &&
            info.upstreamInferenceCost === 0 &&
            info.generationTime >= 0 &&
            info.latency >= 0 &&
            z.iso.datetime({ offset: true }).safeParse(info.createdAt).success,
        );
        const tokens = info.promptTokens + info.completionTokens;
        check(tokens > 0);
        const cost = Math.ceil(info.totalCost * 1_000_000);
        const ms = Math.ceil(info.generationTime);
        check(
          [
            info.promptTokens,
            info.completionTokens,
            info.reasoningTokens,
            info.cachedTokens,
            info.cacheCreationTokens,
            tokens,
            cost,
            ms,
          ].every((n) => Number.isSafeInteger(n) && n >= 0),
        );
        return { model, provider, generation, tokens, cost, ms };
      } catch {
        throw Error('Gateway unavailable');
      }
    },
  };
}
