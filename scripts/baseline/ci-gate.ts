import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { aggregate, runCheck } from './check.ts';
import { type Exit, report } from './command.ts';
import { sourceEntries } from './prepare.ts';
import { reviews } from './reviews.ts';

export function ciDecision(offline: Exit, review: Exit): Exit {
  if (offline === 1 || review === 1) return 1;
  return offline === 0 && review === 0 ? 0 : 2;
}

function readOnly(fd: number, maximum: number) {
  const stat = fstatSync(fd);
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o400 || stat.nlink !== 1 || stat.size > maximum)
    throw Error('private review required');
  return JSON.parse(readFileSync(fd, 'utf8'));
}

// The protected runner, not the checkout, authenticates the reviewer and runs
// its pinned gate. A local copy cannot issue a hosted status. Never wait on stdin.
function independentReview() {
  try {
    const approval = readOnly(0, 4096);
    const dir = lstatSync('../evidence');
    if (!dir.isDirectory() || ![0o500, 0o700].includes(dir.mode & 0o777))
      throw Error('private evidence required');
    const fd = openSync(
      '../evidence/reviews.json',
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const bundle = readOnly(fd, 8 * 1024 * 1024);
      return () => reviews(bundle, approval, Date.now(), sourceEntries('.', true));
    } finally {
      closeSync(fd);
    }
  } catch {
    return (): Exit => 2;
  }
}

if (import.meta.main) {
  const verify = independentReview();
  let offline: Exit = 2,
    review: Exit = 2;
  try {
    const before = verify();
    offline = aggregate((await runCheck(process.cwd())).steps);
    // A verdict that expired while tests ran must not authorize success.
    review = ciDecision(before, verify());
  } catch {
    /* Unknown inputs remain blocked, independently of the local checks. */
  }
  console.log(`ci:gate: offline=${offline} independent-review=${review}`);
  report(
    'BASE04',
    'ci:gate',
    ciDecision(offline, review),
    'runner: verify all six checks, DeepSec and applicable prompt approvals',
  );
}
