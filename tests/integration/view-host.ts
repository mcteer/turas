import { once } from 'node:events';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseRun } from '../../src/server/run-session.ts';
import { allowedViewResult, parseRequest } from '../../src/server/view-contract.ts';
import type { ViewRequest, ViewResult } from '../../src/view/contracts.ts';
import type { KnowledgeTurn } from './knowledge-turn.ts';
import type { Reply, RunReader } from './run-progress.ts';

type Read = (
  request: ViewRequest,
  release: (result: ViewResult) => void,
  signal: AbortSignal,
) => Promise<void>;

/** One origin per controlled browser session. Only use in a network-isolated test run. */
export async function withViewHost<T>(
  read: Read,
  exercise: (origin: string) => Promise<T>,
  page?: RequestListener,
  port: 0 | 3000 | { ticket: string; ephemeral?: boolean } = 0,
  start?: RunReader,
  knowledge?: KnowledgeTurn,
) {
  const host = '127.0.0.1';
  let authority = '';
  const server = createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const deny = (status: number) => {
      if (!res.writableEnded) res.writeHead(status).end();
    };
    if (typeof port === 'object' && (!port.ticket || req.headers['x-view-ticket'] !== port.ticket))
      return deny(403);
    if (req.headers.host !== authority) return deny(403);
    if (req.url !== '/view') {
      if (page && req.method === 'GET') return page(req, res);
      return deny(404);
    }
    if (
      req.method !== 'POST' ||
      req.headers.origin !== `http://${authority}` ||
      req.headers['content-type'] !== 'application/json'
    )
      return deny(403);
    const cancel = new AbortController();
    const timeout = setTimeout(() => {
      cancel.abort();
      deny(504);
    }, 10000);
    res.once('close', () => cancel.abort());
    try {
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 65536) return deny(413);
        parts.push(part);
      }
      const raw = JSON.parse(
        new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)),
      );
      const request = parseRequest(raw);
      const run = start && !request ? parseRun(raw) : null;
      if (cancel.signal.aborted) return deny(400);
      const send = (result: Reply | NonNullable<Awaited<ReturnType<KnowledgeTurn>>>) => {
        if (cancel.signal.aborted || res.writableEnded) return;
        const body = JSON.stringify(result);
        if (request && !allowedViewResult(request, JSON.parse(body))) return deny(500);
        res
          .writeHead(200, {
            'Content-Type': 'application/json',
            'X-Content-Type-Options': 'nosniff',
          })
          .end(body);
      };
      if (request) await read(request, send, cancel.signal);
      else if (start && run) {
        const result =
          knowledge && run.action === 'start' ? await knowledge(run, cancel.signal) : null;
        if (result) send(result);
        else await start(run, send, cancel.signal);
      } else if (knowledge) {
        const result = await knowledge(raw, cancel.signal);
        if (!result) return deny(400);
        send(result);
      } else return deny(400);
      if (!res.writableEnded) deny(503);
    } catch {
      deny(400);
    } finally {
      clearTimeout(timeout);
    }
  });
  server.listen(typeof port === 'object' ? (port.ephemeral ? 0 : 3003) : port, host);
  await once(server, 'listening');
  authority = `${host}:${(server.address() as AddressInfo).port}`;
  try {
    return await exercise(`http://${authority}`);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}
