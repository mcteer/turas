import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { embeddingRoute } from '../knowledge-embedding.ts';
const model = { model: 'openai/text-embedding-3-small', provider: 'azure' };
const generation = 'gen_01JAV7N53RW9MQV1PGWYGC2QFZ';
function metadata({ model: slug, provider }: typeof model) {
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
      finish_reason: 'embedded',
      latency: 15,
      generation_time: 58,
      native_tokens_prompt: 14,
      native_tokens_completion: 0,
      native_tokens_reasoning: 0,
      native_tokens_cached: 0,
      native_tokens_cache_creation: 0,
      billable_web_search_calls: 0,
      ...overrides,
    },
  });
}
for (const kind of ['query', 'passage'] as const)
  test(
    'only the frozen ' + kind + ' payload reaches the approved embedding route once',
    async () => {
      const text = 'Synthetic rollback check';
      const digest = createHash('sha256').update(text).digest('hex');
      const signal = new AbortController().signal;
      for (const mode of [
        'ok',
        'denied',
        'fallback',
        'width',
        'usage',
        'lag',
        'empty',
        'overflow',
        'meter',
      ]) {
        const calls: string[] = [];
        const route = embeddingRoute({
          apiKey: 'only-a-synthetic-fixture',
          approved: [{ kind, digest }],
          reserve: async () => mode !== 'denied',
          received: async (item, id) => {
            assert.equal(id, generation);
            assert.equal(item.digest, digest);
          },
          fetch: async (url, init) => {
            calls.push(String(url));
            assert.equal(init?.redirect, 'error');
            if (init?.method === 'POST') {
              assert.deepEqual(JSON.parse(String(init.body)).values, [text]);
              const proof = metadata(model);
              if (mode === 'fallback') proof.routing.totalProviderAttemptCount++;
              return Response.json({
                embeddings: [
                  Array(mode === 'width' ? 1535 : 1536).fill(
                    mode === 'empty' ? 0 : mode === 'overflow' ? 1e30 : 0.25,
                  ),
                ],
                usage: { tokens: mode === 'meter' ? 3 : 14 },
                providerMetadata: { gateway: proof },
                warnings: [],
              });
            }
            if (mode === 'lag' && calls.length === 2) return new Response(null, { status: 404 });
            return meter(mode === 'usage' ? { provider_name: 'other' } : {});
          },
        });
        await assert.rejects(route(kind, text + ' extra', signal));
        assert.equal(calls.length, 0);
        if (mode === 'ok' || mode === 'lag') {
          const result = await route(kind, text, signal);
          assert.equal(result.vector.length, 1536);
          assert.equal(result.usage.cost, 22);
        } else await assert.rejects(route(kind, text, signal));
        assert.equal(
          calls.length,
          mode === 'lag'
            ? 3
            : mode === 'denied'
              ? 0
              : mode === 'ok' || mode === 'usage' || mode === 'meter'
                ? 2
                : 1,
        );
        await assert.rejects(route(kind, text, signal));
      }
    },
  );

test('offline scoring requires an independent exact generation read after staged inference', async () => {
  const { ReceiptPending, reconcileEmbedding } = await import('../knowledge-embedding.ts');
  const text = 'Synthetic result';
  const item = { kind: 'query' as const, digest: createHash('sha256').update(text).digest('hex') };
  const signal = new AbortController().signal;
  const records: import('../knowledge-embedding.ts').Pending[] = [];
  const methods: string[] = [];
  const ports = {
    apiKey: 'only-a-synthetic-fixture',
    fetch: async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      methods.push(init?.method ?? 'GET');
      if (init?.method === 'POST')
        return Response.json({
          embeddings: [Array(1536).fill(0.5)],
          usage: { tokens: 14 },
          providerMetadata: { gateway: metadata(model) },
          warnings: [],
        });
      assert.ok(String(url).endsWith('/v1/generation?id=' + generation));
      return meter();
    },
  };
  const route = embeddingRoute({
    ...ports,
    approved: [item],
    reserve: async () => true,
    received: async () => {},
    stage: async (record) => {
      records.push(record);
    },
  });
  await assert.rejects(route('query', text, signal), ReceiptPending);
  const proof = {
    ...item,
    recordDigest: createHash('sha256').update(JSON.stringify(records[0])).digest('hex'),
    generation,
    started: Date.parse(records[0].date),
  };
  await assert.rejects(
    reconcileEmbedding(ports, { ...records[0], vector: Array(1536).fill(0.7) }, proof, signal),
  );
  assert.equal(records.length, 1);
  await assert.rejects(
    reconcileEmbedding(ports, records[0], { ...proof, kind: 'passage' }, signal),
  );
  await assert.rejects(
    reconcileEmbedding(ports, { ...records[0], vector: Array(1536).fill(1e-32) }, proof, signal),
  );
  assert.deepEqual(methods, ['POST']);
  const usage = await reconcileEmbedding(ports, records[0], proof, signal);
  assert.equal(usage.tokens, 14);
  assert.deepEqual(methods, ['POST', 'GET']);
});
