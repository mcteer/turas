import { createGateway } from '@ai-sdk/gateway';
import { z } from 'zod';

const model = 'openai/text-embedding-3-small';
const attempt = z.object({
  provider: z.literal('azure'),
  credentialType: z.literal('system'),
  success: z.literal(true),
});
const receipt = z.object({
  generationId: z.string().regex(/^gen_[0-7][0-9A-HJKMNP-TV-Z]{25}$/i),
  enabledZeroDataRetention: z.literal(true),
  routing: z.object({
    originalModelId: z.literal(model),
    canonicalSlug: z.literal(model),
    resolvedProvider: z.literal('azure'),
    finalProvider: z.literal('azure'),
    modelAttemptCount: z.literal(1),
    totalProviderAttemptCount: z.literal(1),
    modelAttempts: z.tuple([
      z.object({
        canonicalSlug: z.literal(model),
        success: z.literal(true),
        providerAttemptCount: z.literal(1),
        providerAttempts: z.tuple([attempt]),
      }),
    ]),
  }),
});

// Direct SDK calls have no automatic retry. Keep user text and request headers out.
export async function embedPublic(values: string[], signal: AbortSignal) {
  if (
    !values.length ||
    values.length > 32 ||
    values.some((v) => !v || v.length > 1024) ||
    values.join('').length > 12000
  )
    throw Error('invalid batch');
  let sent = false;
  const sdk = createGateway({
    fetch: async (url, init) => {
      if (
        sent ||
        url !== 'https://ai-gateway.vercel.sh/v4/ai/embedding-model' ||
        init?.method !== 'POST'
      )
        throw Error('blocked');
      sent = true;
      const headers = new Headers(init.headers);
      for (const key of [...headers.keys()])
        if (
          ![
            'authorization',
            'content-type',
            'ai-gateway-auth-method',
            'ai-gateway-protocol-version',
            'ai-model-id',
            'ai-embedding-model-specification-version',
          ].includes(key)
        )
          headers.delete(key);
      return fetch(url, { ...init, headers, cache: 'no-store', redirect: 'error', signal });
    },
  });
  const result = await sdk.embeddingModel(model).doEmbed({
    values,
    dimensions: 1536,
    abortSignal: signal,
    providerOptions: {
      gateway: { only: ['azure'], zeroDataRetention: true, sessionAffinity: false },
    },
  });
  const generation = receipt.parse(result.providerMetadata?.gateway).generationId;
  const tokens = result.usage?.tokens;
  if (
    !tokens ||
    !Number.isSafeInteger(tokens) ||
    tokens < 1 ||
    tokens > 50000 ||
    result.embeddings.length !== values.length ||
    result.embeddings.some(
      (v) =>
        v.length !== 1536 ||
        !v.every((n) => Number.isFinite(n) && Math.abs(n) <= 1) ||
        !v.some((n) => Math.fround(n) !== 0),
    )
  )
    throw Error('invalid embedding');
  return { generation, tokens, vectors: result.embeddings.map((v) => JSON.stringify(v)) };
}
