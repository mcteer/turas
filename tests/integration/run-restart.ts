import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bindWorker } from '../../src/server/run-workflow.ts';

// Run only from a disposable, offline installation after the standalone build.
// The journal contains synthetic identifiers and never carries authority.
const bundle = resolve('.well-known/workflow/v1');
const script = fileURLToPath(import.meta.url);
if (process.argv.length === 2) {
  const root = mkdtempSync(join(tmpdir(), 'restart-'));
  try {
    const child = () =>
      spawnSync(process.execPath, [script, 'worker'], {
        timeout: 30000,
        env: {
          NODE_ENV: 'test',
          HOME: root,
          TMPDIR: root,
          WORKFLOW_TARGET_WORLD: 'local',
          WORKFLOW_LOCAL_DATA_DIR: join(root, 'journal'),
          WORKFLOW_LOCAL_RECOVER_ACTIVE_RUNS: 'true',
          WORKFLOW_TELEMETRY_DISABLED: '1',
        },
      });
    const first = child();
    assert.equal(first.signal, 'SIGKILL');
    const second = child();
    assert.equal(second.status, 0);
    assert.equal(readFileSync(join(root, 'events'), 'utf8'), 'prepare dispatch sent ');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
} else {
  assert.equal(process.argv[2], 'worker');
  process.env.WORKFLOW_TARGET_WORLD = 'local';
  const handle = join(tmpdir(), 'handle');
  const events = join(tmpdir(), 'events');
  function record(event: string) {
    writeFileSync(events, `${event} `, { flag: 'a', flush: true, mode: 0o600 });
  }
  bindWorker(async (_ref, phase) => {
    record(phase);
    if (phase === 'prepare') return 'ready';
    if (phase === 'dispatch') {
      record('sent');
      process.kill(process.pid, 'SIGKILL');
    }
    return 'blocked';
  });
  const host = createServer({ requestTimeout: 5000 }, async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== '/.well-known/workflow/v1/flow') {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const part of req) {
        size += part.length;
        if (size > 65536) throw Error('oversize');
        chunks.push(part);
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers))
        if (typeof value === 'string') headers.set(name, value);
      const response: Response = await flow.POST(
        new Request(origin + req.url, { method: 'POST', headers, body: Buffer.concat(chunks) }),
      );
      res
        .writeHead(response.status, Object.fromEntries(response.headers))
        .end(Buffer.from(await response.arrayBuffer()));
    } catch {
      res.writeHead(500).end();
    }
  });
  host.listen(0, '127.0.0.1');
  await once(host, 'listening');
  const address = host.address();
  assert(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  process.env.WORKFLOW_LOCAL_BASE_URL = origin;
  const flow = await import(pathToFileURL(join(bundle, 'flow.mjs')).href);
  const { start, getRun } = await import('workflow/api');
  const manifest = JSON.parse(readFileSync(join(bundle, 'manifest.json'), 'utf8'));
  const { getWorld } = await import('workflow/runtime');
  if (existsSync(handle)) await (await getWorld()).start?.();
  const run = existsSync(handle)
    ? getRun(readFileSync(handle, 'utf8'))
    : await start(manifest.workflows['src/server/run-workflow.ts'].runTurn, [
        { turn: randomUUID(), generation: 1 },
      ]);
  if (!existsSync(handle))
    writeFileSync(handle, run.runId, { flush: true, flag: 'wx', mode: 0o600 });
  assert.equal(await run.returnValue, 'interrupted');
  host.close();
  process.exit(0);
}
