import { spawnSync } from 'node:child_process';
import { observation } from './evidence.ts';
import type { Work } from './ledger.ts';
// Next augments ProcessEnv with a required NODE_ENV for application code.
// A clean subprocess deliberately receives no application environment at all.
export function emptyEnvironment() {
  return {} as NodeJS.ProcessEnv;
}
export type Exit = 0 | 1 | 2;
export function outcome(r: {
  code: number | null;
  tests?: number;
  skipped?: number;
  timeout?: boolean;
  expectedDenial?: boolean;
  effects?: number;
}): Exit {
  if (r.timeout || r.tests === 0 || r.skipped) return 1;
  if (r.expectedDenial) return r.code === 2 && r.effects === 0 ? 0 : 1;
  return r.code === 0 ? 0 : r.code === 2 ? 2 : 1;
}
// Never relay subprocess logs or arguments: even tool failures can contain private paths and values.
export function run(binary: string, args: string[], timeout = 120000, cwd = process.cwd()) {
  const result = spawnSync(binary, args, { cwd, timeout, killSignal: 'SIGKILL', stdio: 'ignore' });
  return {
    code:
      result.error && 'code' in result.error && result.error.code === 'ENOENT'
        ? 2
        : outcome({ code: result.status }),
    native: result.status,
  };
}
export function report(work: Work, step: string, code: Exit, remedy = 'review the failed check') {
  const o = observation(work, step, code === 0 ? 'pass' : code === 1 ? 'fail' : 'blocked');
  console.log(`${step}: ${o.status}${code ? `; ${remedy}` : ''}`);
  console.log(JSON.stringify(o));
  process.exitCode = code;
}
