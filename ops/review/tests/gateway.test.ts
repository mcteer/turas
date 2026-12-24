import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type GatewayRequest, GatewayResponseError, gateway } from '../gateway.ts';
import { judgeRoutes } from '../records.ts';

const key = 'only-a-synthetic-fixture';
const generation = 'gen_01JAV7N53RW9MQV1PGWYGC2QFZ';
const signal = new AbortController().signal;
const model = {
  kind: 'model',
  model: 'openai/gpt-5.4',
  provider: 'openai',
  system: 'Public  wording.',
  user: 'Synthetic case.',
  maxOutputTokens: 300,
  signal,
} as const;
const answer = {
  criterion: 'grounding',
  verdict: 'pass',
  evidence: ['ref-1'],
  justification: 'The cited evidence supports the claims.',
};
const judge = {
  ...model,
  ...judgeRoutes[0],
  kind: 'judge',
  criterion: 'grounding',
  evidence: ['ref-1', 'ref-2'],
} as const;
function metadata({ model: slug, provider }: Pick<GatewayRequest, 'model' | 'provider'>) {
  return {
    generationId: generation,
    enabledZeroDataRetention: true,
    routing: {
      originalModelId: slug,
      resolvedProvider: provider,
      canonicalSlug: slug,
      finalProvider: provider,
      modelAttemptCount: 1,
      totalProviderAttemptCount: 1,
      modelAttempts: [
        {
          canonicalSlug: slug,
          success: true,
          providerAttemptCount: 1,
          providerAttempts: [{ provider, credentialType: 'system', success: true }],
        },
      ],
    },
  };
}
function result(
  text: string,
  overrides: Record<string, unknown> = {},
  route: Pick<GatewayRequest, 'model' | 'provider'> = model,
) {
  return Response.json({
    content: [{ type: 'text', text }],
    finishReason: { unified: 'stop', raw: 'stop' },
    usage: {
      inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 4, text: 4, reasoning: 0 },
    },
    providerMetadata: { gateway: metadata(route) },
    warnings: [],
    ...overrides,
  });
}
const receipt = { model: model.model, provider: model.provider, generation };
function meter(overrides: Record<string, unknown> = {}) {
  return Response.json({
    data: {
      id: generation,
      model: model.model,
      provider_name: model.provider,
      total_cost: 0.0000217,
      usage: 0.0000217,
      upstream_inference_cost: 0,
      created_at: '2026-12-23T00:00:00Z',
      is_byok: false,
      streamed: false,
      finish_reason: 'stop',
      latency: 15,
      generation_time: 58,
      native_tokens_prompt: 10,
      native_tokens_completion: 4,
      native_tokens_reasoning: 0,
      native_tokens_cached: 0,
      native_tokens_cache_creation: 0,
      billable_web_search_calls: 0,
      ...overrides,
    },
  });
}
function fixture(response: () => Response | Promise<Response>) {
  const requests: Request[] = [];
  const client = gateway({
    apiKey: key,
    fetch: async (input, init) => {
      requests.push(new Request(input, init));
      return response();
    },
  });
  return { client, requests };
}
function authenticated(request: Request) {
  assert.equal(request.headers.get('authorization'), `Bearer ${key}`);
  assert.equal(request.redirect, 'error');
  assert.equal(request.cache, 'no-store');
  assert.equal(request.credentials, 'omit');
  assert.equal(request.headers.get('x-vercel-oidc-token'), null);
}

test('the pinned SDK sends the exact model and reflection prompts once, not tools, fallbacks or context', async () => {
  for (const kind of ['model', 'reflect'] as const) {
    const { client, requests } = fixture(() => result('  wording exactly.'));
    assert.deepEqual(await client.generate({ ...model, kind }), {
      ...receipt,
      value: '  wording exactly.',
    });
    assert.equal(requests.length, 1);
    const [req] = requests;
    authenticated(req);
    assert.equal(req.method, 'POST');
    assert.equal(req.url, 'https://ai-gateway.vercel.sh/v4/ai/language-model');
    assert.equal(req.headers.get('ai-language-model-id'), model.model);
    assert.equal(req.headers.get('ai-language-model-streaming'), 'false');
    const body = await req.json();
    assert.equal(body.maxOutputTokens, 300);
    assert.deepEqual(body.prompt, [
      { role: 'system', content: model.system },
      { role: 'user', content: [{ type: 'text', text: model.user }] },
    ]);
    assert.deepEqual(body.providerOptions, {
      gateway: {
        only: ['openai'],
        zeroDataRetention: true,
        sessionAffinity: false,
        caching: 'auto',
      },
      openai: { store: false },
    });
    assert.equal(body.tools, undefined);
    assert.deepEqual(body.toolChoice, { type: 'none' });
  }
});

test('each authorized judge returns one closed answer before the separate generation read', async () => {
  for (const route of judgeRoutes) {
    const { client, requests } = fixture(() => result(JSON.stringify(answer), {}, route));
    assert.deepEqual(await client.generate({ ...judge, ...route }), {
      ...route,
      generation,
      value: answer,
    });
    assert.equal(requests.length, 1);
    const body = await requests[0].json();
    assert.deepEqual(body.providerOptions.gateway, {
      only: [route.provider],
      zeroDataRetention: true,
      sessionAffinity: false,
      caching: 'auto',
    });
    assert.equal(body.tools, undefined);
    assert.deepEqual(body.toolChoice, { type: 'none' });
    assert.equal(body.responseFormat.type, 'json');
    assert.equal(body.responseFormat.schema.additionalProperties, false);
    assert.deepEqual(body.responseFormat.schema.required.sort(), [
      'criterion',
      'evidence',
      'justification',
      'verdict',
    ]);
  }
});

test('unauthorized routes, extra inputs, invalid budgets and prior cancellation make no requests', async () => {
  const { client, requests } = fixture(() => result('ok'));
  for (const bad of [
    { ...judge, ...judgeRoutes[1], provider: 'anthropic' },
    { ...judge, model: 'openai/gpt-5.4' },
    { ...model, provider: 'openai,other' },
    { ...model, model: 'openai/auto' },
    { ...model, maxOutputTokens: 0 },
    { ...model, tools: [] },
    { ...model, signal: AbortSignal.abort() },
    { ...judge, evidence: [] },
  ]) {
    await assert.rejects(client.generate(bad as GatewayRequest));
  }
  await assert.rejects(client.usage({ ...receipt, generation: 'x&other=1', signal }));
  assert.equal(requests.length, 0);
});

test('ambiguous verdicts, extra fields, reasoning in the answer, and out-of-scope evidence are denied', async () => {
  for (const patch of [
    { criterion: 'other' },
    { verdict: 'yes' },
    { evidence: [] },
    { evidence: ['ref-1', 'ref-1'] },
    { evidence: ['elsewhere'] },
    { justification: ' ' },
    { justification: 'Private reasoning: synthetic marker.' },
    { justification: 'The cited evidence contradicts or does not support the claims.' },
    { justification: 'é'.repeat(1025) },
    { reasoning: 'private-marker' },
  ]) {
    const { client, requests } = fixture(() =>
      result(JSON.stringify({ ...answer, ...patch }), {}, judge),
    );
    await assert.rejects(client.generate(judge), {
      message: 'Gateway unavailable',
      received: true,
    });
    assert.equal(requests.length, 1);
  }
});

test('a returned but unusable response cannot be classified as evidence of absence', async () => {
  const valid = JSON.stringify(answer);
  for (const respond of [
    () => result('private-marker', {}, judge),
    () => result(`{"verdict":"fail",${valid.slice(1)}`, {}, judge),
    () => result(valid + valid, {}, judge),
    () => result(valid, { finishReason: { unified: 'length' } }, judge),
    () => result(valid, { unused: 'x'.repeat(300000) }, judge),
    () => new Response('private-marker', { headers: { 'content-type': 'application/json' } }),
  ]) {
    const { client, requests } = fixture(respond);
    await assert.rejects(
      client.generate(judge),
      (e: unknown) =>
        e instanceof GatewayResponseError &&
        e.received === true &&
        e.message === 'Gateway unavailable' &&
        e.cause === undefined &&
        !JSON.stringify(e).includes('private-marker'),
    );
    assert.equal(requests.length, 1);
  }
  const { client } = fixture(() => {
    throw Error('lost');
  });
  await assert.rejects(
    client.generate(judge),
    (e: Error) => !('received' in e) && !('absent' in e),
  );
});

test('reject missing ZDR, route substitution, BYOK and repeated model or provider attempts before retention', async () => {
  const good = metadata(model),
    routing = good.routing,
    attempt = routing.modelAttempts[0],
    provider = attempt.providerAttempts[0];
  const reroute = (patch: Partial<typeof routing>) => ({ routing: { ...routing, ...patch } });
  const remap = (patch: Partial<typeof attempt>) =>
    reroute({ modelAttempts: [{ ...attempt, ...patch }] });
  for (const patch of [
    { enabledZeroDataRetention: false },
    { enabledZeroDataRetention: undefined },
    { routing: undefined },
    reroute({ originalModelId: 'auto' }),
    reroute({ canonicalSlug: 'other' }),
    reroute({ finalProvider: 'OpenAI' }),
    reroute({ resolvedProvider: 'azure' }),
    reroute({ modelAttemptCount: 2 }),
    reroute({ totalProviderAttemptCount: 2 }),
    reroute({ modelAttempts: [attempt, attempt] }),
    remap({ success: false }),
    remap({ canonicalSlug: 'other' }),
    remap({ providerAttemptCount: 2 }),
    remap({ providerAttempts: [provider, provider] }),
    remap({ providerAttempts: [{ ...provider, success: false }] }),
    remap({ providerAttempts: [{ ...provider, provider: 'azure' }] }),
    remap({ providerAttempts: [{ ...provider, credentialType: 'byok' }] }),
  ]) {
    const { client, requests } = fixture(() =>
      result('ok', { providerMetadata: { gateway: { ...good, ...patch } } }),
    );
    await assert.rejects(client.generate(model), {
      message: 'Gateway unavailable',
      received: true,
    });
    assert.equal(requests.length, 1);
  }
});

test('the SDK generation reader matches the exact receipt and returns bounded integer USD micros, ms and tokens', async () => {
  const { client, requests } = fixture(() => meter());
  assert.deepEqual(await client.usage({ ...receipt, signal }), {
    ...receipt,
    cost: 22,
    tokens: 14,
    ms: 58,
  });
  assert.equal(requests.length, 1);
  const [req] = requests;
  authenticated(req);
  assert.equal(req.method, 'GET');
  assert.equal(req.url, `https://ai-gateway.vercel.sh/v1/generation?id=${generation}`);
  assert.equal(req.body, null);
  for (const route of judgeRoutes) {
    const { client } = fixture(() =>
      meter({
        model: route.model,
        provider_name: route.provider,
        total_cost: 0.00123,
        usage: 0.00123,
        market_cost: 0.0011,
        surcharge_cost: 0.00013,
        gateway_cost: 0.00123,
      }),
    );
    assert.deepEqual(await client.usage({ ...route, generation, signal }), {
      ...route,
      generation,
      cost: 1230,
      tokens: 14,
      ms: 58,
    });
  }
  const detailed = fixture(() =>
    meter({ native_tokens_reasoning: 2, native_tokens_cached: 4, native_tokens_cache_creation: 1 }),
  );
  assert.equal((await detailed.client.usage({ ...receipt, signal })).tokens, 14);
  const zero = fixture(() => meter({ total_cost: 0, usage: 0 }));
  assert.equal((await zero.client.usage({ ...receipt, signal })).cost, 0);
});

test('unreconciled, mismatched and malformed usage is never an inferred zero-cost success', async () => {
  for (const patch of [
    { id: 'gen_other' },
    { model: 'other' },
    { provider_name: 'other' },
    { provider_name: 'OpenAI' },
    { gateway_cost: 0 },
    { gateway_cost: 0.01 },
    { market_cost: -0.0001 },
    { surcharge_cost: -1 },
    { surcharge_cost: 0.001 },
    { latency: -1 },
    { created_at: 'yesterday' },
    { upstream_inference_cost: 0.0001 },
    { native_tokens_prompt: 0, native_tokens_completion: 0 },
    { streamed: true },
    { is_byok: true },
    { finish_reason: 'error' },
    { billable_web_search_calls: 1 },
    { native_tokens_prompt: -1 },
    { native_tokens_completion: 1.1 },
    { native_tokens_reasoning: -1 },
    { native_tokens_cached: -1 },
    { native_tokens_cache_creation: -1 },
    { generation_time: -1 },
    { total_cost: -1 },
    { total_cost: 1e30, usage: 1e30 },
    { usage: 0 },
    { total_cost: undefined },
  ]) {
    const { client, requests } = fixture(() => meter(patch));
    await assert.rejects(client.usage({ ...receipt, signal }), /Gateway unavailable/);
    assert.equal(requests.length, 1);
  }
});

test('late usage is unavailable, not a zero or permission to repeat generation', async () => {
  for (const respond of [
    () => Response.json({ error: 'private-marker' }, { status: 404 }),
    () => Response.json({ error: 'private-marker' }, { status: 503 }),
    () => meter({ extra: 'x'.repeat(135000) }),
  ]) {
    const { client, requests } = fixture(respond);
    await assert.rejects(client.usage({ ...receipt, signal }), { message: 'Gateway unavailable' });
    assert.deepEqual(
      requests.map((r) => r.method),
      ['GET'],
    );
  }
});

test('no retries or leaked bodies on transport errors, redirects, partial, tool or oversized replies', async () => {
  for (const respond of [
    () => {
      throw Error('private-marker');
    },
    () => new Response('private-marker', { status: 503 }),
    () => Response.redirect('https://example.invalid'),
    () => result(''),
    () => result('é'.repeat(9000)),
    () => result('ok', { providerMetadata: {} }),
    () => result('ok', { finishReason: { unified: 'length' } }),
    () =>
      result('ok', {
        content: [
          { type: 'text', text: 'a' },
          { type: 'text', text: 'b' },
        ],
      }),
    () => result('ok', { content: [{ type: 'tool-call', toolName: 'private-marker' }] }),
    () => result('ok', { warnings: [{ type: 'other', message: 'private-marker' }] }),
    () => result('ok', { unused: 'x'.repeat(300000) }),
  ]) {
    const { client, requests } = fixture(respond);
    await assert.rejects(client.generate(model), { message: 'Gateway unavailable' });
    assert.equal(requests.length, 1);
  }
});

test('cancellation bounds a stalled response body and a transport ignoring abort for either call', async () => {
  for (const usage of [true, false])
    for (const blocked of [true, false]) {
      const controller = new AbortController();
      const signal = controller.signal;
      const { client, requests } = fixture(() => {
        setImmediate(() => controller.abort());
        return blocked
          ? new Promise<Response>(() => {})
          : new Response(
              new ReadableStream({
                start(c) {
                  c.enqueue(new Uint8Array([123]));
                },
              }),
              { headers: { 'content-type': 'application/json' } },
            );
      });
      await assert.rejects(
        usage ? client.usage({ ...receipt, signal }) : client.generate({ ...model, signal }),
        /Gateway unavailable/,
      );
      assert.equal(requests.length, 1);
      assert.ok(requests[0].signal.aborted);
    }
});

test('protected judge adapter and pinned SDK retain only the matching structured answer and generation usage', async () => {
  const { gatewayJudge } = await import('../evaluation.ts');
  for (const route of judgeRoutes) {
    let count = 0;
    const { client, requests } = fixture(() =>
      count++ === 0
        ? result(JSON.stringify(answer), {}, route)
        : meter({ model: route.model, provider_name: route.provider }),
    );
    const adapter = gatewayJudge(client, 300);
    const operation = 'a'.repeat(64);
    const response = await adapter.send(
      {
        ...route,
        operation,
        criterion: 'grounding',
        evidence: { 'ref-1': 'Exercise planned.' },
        answers: ['Planned.', 'Completed.'],
        index: 0,
      },
      signal,
    );
    assert.deepEqual(response, { ...route, generation, answer });
    const body = await requests[0].json();
    assert(!JSON.stringify(body.prompt).includes(operation));
    assert.deepEqual(await adapter.usage(response.generation, route, signal), {
      generation,
      ...route,
      cost: 22,
      tokens: 14,
      ms: 58,
    });
    assert.equal(await adapter.absent(operation, signal), null);
    assert.deepEqual(
      requests.map((r) => r.method),
      ['POST', 'GET'],
    );
  }
});
