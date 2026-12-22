import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';

/** Never resolve request URLs against a directory. Each side gets a fresh, read-only origin. */
export async function serve(input: ReadonlyMap<string, string>) {
  const files = new Map(input);
  for (const name of files.keys()) assert.match(name, /^[a-z0-9-]+\.html$/);
  let host = '';
  const server = createServer((req, res) => {
    const body = files.get(req.url?.slice(1) ?? '');
    if (
      !host ||
      req.headers.host !== host ||
      req.method !== 'GET' ||
      !req.url?.startsWith('/') ||
      !body
    ) {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Security-Policy':
          "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      })
      .end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  host = `127.0.0.1:${address.port}`;
  return {
    origin: `http://${host}`,
    close: async () => {
      const done = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await done;
    },
  };
}
