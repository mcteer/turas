import { type Exit, report } from '../../scripts/baseline/command.ts';
import { assertNpmLauncher } from '../../scripts/baseline/prepare.ts';
import { authenticate } from './admission.ts';
import { operations, type ProtectedCase, type Run } from './run.ts';

/** Local callers may select a fixed case, never a module, target or grant. */
export async function dispatch(args: string[]): Promise<Exit> {
  if (args.length !== 2 || args[0] !== '--case') return 2;
  const name = args[1];
  if (name === 'denials') {
    const { denials } = await import('../contract/offline.ts');
    await denials();
    return 0;
  }
  if (!Object.hasOwn(operations, name)) return 2;
  let run: Run;
  try {
    assertNpmLauncher();
    const { assertFrozen } = await import('../../scripts/baseline/storage-manifest.ts');
    run = authenticate(name as ProtectedCase, assertFrozen);
  } catch {
    return 2;
  }
  if (name === 'handoff-a' || name === 'read-a' || name === 'cleanup-handoff-a') {
    const module = await import('./handoff.ts' as string).catch(() => null);
    if (typeof module?.handoff !== 'function') return 2;
    return (await module.handoff(run)) === 0 ? 0 : 1;
  }
  const { storage } = await import('./storage.ts');
  const result = await storage(run);
  run.check();
  console.log(JSON.stringify(result));
  return 0;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const code = await dispatch(args).catch(() => 1 as const);
  const command = args[1] === 'denials' || Object.hasOwn(operations, args[1]) ? args[1] : 'storage';
  const handoff = command === 'read-a' || command.includes('handoff');
  report(
    handoff ? 'BASE05' : 'BASE04',
    command,
    code,
    code === 2
      ? 'owner: supply the approved storageGrant and isolated runner for a supported case'
      : 'stop and reconcile the run before retrying',
  );
}
