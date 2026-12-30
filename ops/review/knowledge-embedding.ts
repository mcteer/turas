import { setTimeout as delay } from 'node:timers/promises';
import { createGateway } from '@ai-sdk/gateway';
import { embed, embedMany } from 'ai';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { bounded, gateway, generationFor } from './gateway.ts';

const model = 'openai/text-embedding-3-small';
const endpoint = 'https://ai-gateway.vercel.sh/v4/ai';
const providerOptions = {
  gateway: { only: ['azure'], zeroDataRetention: true, sessionAffinity: false },
};
type Approved = { digest: string; kind: 'query' | 'passage' };
type Ports = {
  apiKey: string;
  fetch: typeof fetch;
  approved: readonly Approved[];
  stage?: (record: Pending) => Promise<void>;
  reserve: (item: Approved) => Promise<boolean>;
  received: (item: Approved, generation: string) => Promise<void>;
};
export type Pending = {
  item: Approved;
  generation: string;
  vector: number[];
  tokens: number;
  date: string;
  model: string;
  provider: string;
};
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Embedding unavailable');
}

/** Protected synthetic run only. The operator independently pins payloads.
 * A reservation covers exactly one call, even on timeout or a malformed reply. */
export function embeddingRoute(ports: Ports) {
  const approved = new Set(ports.approved.map((x) => x.kind + ':' + x.digest));
  return async (kind: Approved['kind'], text: string, input: AbortSignal) => {
    const item = { kind, digest: createHash('sha256').update(text).digest('hex') };
    const key = kind + ':' + item.digest;
    check(
      (kind === 'query' || kind === 'passage') &&
        text.isWellFormed() &&
        text.trim() &&
        Buffer.byteLength(text) <= 512 &&
        !text.includes('\0') &&
        !input.aborted &&
        ports.apiKey &&
        approved.delete(key),
    );
    const signal = AbortSignal.any([input, AbortSignal.timeout(kind === 'query' ? 2000 : 10000)]);
    check((await ports.reserve(item)) && !signal.aborted);
    let sent = false;
    const sdk = createGateway({
      apiKey: ports.apiKey,
      baseURL: endpoint,
      fetch: async (url, init) => {
        check(
          !sent &&
            !signal.aborted &&
            url === endpoint + '/embedding-model' &&
            init?.method === 'POST' &&
            typeof init.body === 'string',
        );
        sent = true;
        const headers = new Headers(init.headers);
        check(
          headers.get('authorization') === 'Bearer ' + ports.apiKey &&
            headers.get('ai-model-id') === model &&
            headers.get('ai-embedding-model-specification-version') === '4' &&
            headers.get('ai-gateway-auth-method') === 'api-key',
        );
        check(
          isDeepStrictEqual(JSON.parse(init.body), {
            values: [text],
            dimensions: 1536,
            providerOptions,
          }),
        );
        const safe = new Headers();
        for (const name of [
          'authorization',
          'content-type',
          'ai-gateway-auth-method',
          'ai-gateway-protocol-version',
          'ai-model-id',
          'ai-embedding-model-specification-version',
        ]) {
          const value = headers.get(name);
          if (value) safe.set(name, value);
        }
        const response = await ports.fetch(url, {
          method: 'POST',
          body: init.body,
          headers: safe,
          signal,
          redirect: 'error',
          cache: 'no-store',
          credentials: 'omit',
        });
        return bounded(response, signal);
      },
    });
    const options = {
      model: sdk.embeddingModel(model),
      dimensions: 1536,
      providerOptions,
      maxRetries: 0,
      abortSignal: signal,
    };
    const request = async () => {
      if (kind === 'query') {
        const r = await embed({ ...options, value: text });
        return {
          vectors: [r.embedding],
          metadata: r.providerMetadata?.gateway,
          tokens: r.usage.tokens,
        };
      }
      const r = await embedMany({ ...options, values: [text], maxParallelCalls: 1 });
      return {
        vectors: r.embeddings,
        metadata: r.providerMetadata?.gateway,
        tokens: r.usage.tokens,
      };
    };
    const { promise, reject } = Promise.withResolvers<never>();
    const stop = () => reject(Error('Embedding deadline'));
    signal.addEventListener('abort', stop, { once: true });
    try {
      const { vectors, metadata, tokens } = await Promise.race([request(), promise]);
      const generation = generationFor(metadata, model, 'azure');
      await Promise.race([ports.received(item, generation), promise]);
      const vector = vectors[0];
      const norm = Math.fround(vector.reduce((sum, n) => sum + Math.fround(n) ** 2, 0));
      check(
        sent &&
          !signal.aborted &&
          vectors.length === 1 &&
          vector.length === 1536 &&
          vector.every((n) => Number.isFinite(Math.fround(n))) &&
          norm > 0 &&
          Number.isFinite(norm),
      );
      check(Number.isSafeInteger(tokens) && tokens > 0);
      if (ports.stage) {
        // Offline evaluation quarantines results until the operator independently
        // reconciles usage. Never expose a staged vector to a caller.
        await Promise.race([
          ports.stage({
            item,
            generation,
            vector,
            tokens,
            date: new Date().toISOString(),
            model,
            provider: 'azure',
          }),
          promise,
        ]);
        check(!signal.aborted);
        throw new ReceiptPending();
      }
      // The generation ledger can lag a successful embedding. Only poll the
      // identical read endpoint on 404 within the original request deadline.
      const usage = await gateway({
        apiKey: ports.apiKey,
        fetch: async (url, init) => {
          check(
            url === 'https://ai-gateway.vercel.sh/v1/generation?id=' + generation &&
              (init?.method ?? 'GET') === 'GET',
          );
          for (const ms of [0, 150, 300, 600, 1200, 2400]) {
            if (ms) await delay(ms, undefined, { signal });
            signal.throwIfAborted();
            const response = await ports.fetch(url, init);
            if (response.status !== 404) return response;
            await response.body?.cancel();
          }
          throw Error('usage pending');
        },
      }).usage({
        model,
        provider: 'azure',
        generation,
        signal,
      });
      check(!signal.aborted && usage.tokens === tokens);
      return { vector, usage };
    } catch (error) {
      if (error instanceof ReceiptPending) throw error;
      throw Error('Embedding unavailable');
    } finally {
      signal.removeEventListener('abort', stop);
    }
  };
}

export class ReceiptPending extends Error {}

/** A separate protected read. Never repeats a model request. */
export async function reconcileEmbedding(
  ports: Pick<Ports, 'apiKey' | 'fetch'>,
  pending: Pending,
  approved: Approved & { recordDigest: string; generation: string; started: number },
  signal: AbortSignal,
) {
  check(
    !signal.aborted &&
      createHash('sha256').update(JSON.stringify(pending)).digest('hex') ===
        approved.recordDigest &&
      pending.generation === approved.generation &&
      Date.parse(pending.date) >= approved.started &&
      Date.parse(pending.date) - approved.started <= (approved.kind === 'query' ? 2000 : 10000) &&
      pending.item.kind === approved.kind &&
      pending.item.digest === approved.digest &&
      pending.model === model &&
      pending.provider === 'azure' &&
      pending.vector.length === 1536 &&
      pending.vector.every((n) => typeof n === 'number' && Number.isFinite(Math.fround(n))) &&
      Date.parse(pending.date) <= Date.now() &&
      Number.isSafeInteger(pending.tokens) &&
      pending.tokens > 0,
  );
  const norm = Math.fround(pending.vector.reduce((sum, n) => sum + Math.fround(n) ** 2, 0));
  check(norm > 0 && Number.isFinite(norm));
  const usage = await gateway(ports).usage({
    model,
    provider: 'azure',
    generation: pending.generation,
    signal,
  });
  check(!signal.aborted && usage.tokens === pending.tokens);
  return usage;
}
