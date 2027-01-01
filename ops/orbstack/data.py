"""DATA-v1: reviewed local operator only. Without --review, attest without starting PostgreSQL."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import time
import uuid

from run import HERE, IMAGE, STAGE, approved, archive, attest, check_context, docker


ROLES = {'rollback': ['migrator'], 'inspect': ['verifier'], 'fresh': ['migrator'],
         'reapply': ['migrator'], 'exercise': ['fixture', 'service', 'consumer'],
         'verify': ['verifier'], 'cleanup': ['cleanup'], 'cleaned': ['verifier']}
# Pin both DATA01 observations independently of child output. Only these two
# stages may supply access data; the verifier reopens committed state.
ACCESS = {
    'exercise': {
        'overlap': dict(sessions=2, committed=1, rejected=1),
        'future': dict(sessions=2, committed=1, rejected=1),
        'adjacent': dict(sessions=2, committed=2, rejected=0),
        'authorized': dict(queries=2, releases=1),
        'denied': dict(mixed=1, crossWorkspace=1, future=1, expiry=1, afterCommit=1,
                       afterRollback=1, queries=0, releases=0),
        'revoked': {'sessions': 2, 'beforeQueries': 1, 'afterQueries': 0, 'delivery': 1,
                    'history': 1, 'citation': 1, 'total': 1, 'suggestion': 1, 'export': 1,
                    'receipt': 1, 'replay': 1, 'nextPage': 1, 'releases': 0, 'effects': 0},
        'regranted': dict(sessions=2, beforeQueries=1, afterQueries=0, delivery=1, releases=0, effects=0),
    },
    'verify': dict(workspaces=2, customers=4, memberships=14, reviewerPairs=2, assignments=6, revisions=8,
                   overlaps=0, foreignKeysRejected=2),
}
# DATA02 verifies durable deltas for the new assignment, not the DATA01 totals.
DELIVERY = {
    'exercise': {
        'matching': dict(sessions=2, committed=1, replayed=1),
        'changed': dict(sessions=2, committed=1, conflicts=1),
        'different': dict(sessions=2, committed=1, stale=1),
        'audit': dict(rolledBack=1, effects=0, retryCommitted=1),
        'revoked': dict(denied=1, effects=0),
        'replay': dict(originalReceipt=1, originalRevision=1, effects=0),
        'command': dict(committed=1, killed=1, reaped=1, acknowledged=0, retried=1, extraEffects=0),
        'consumer': dict(committed=1, killed=1, reaped=1, acknowledged=0, retried=1, extraEffects=0),
        'recovery': dict(gapRepaired=1, missingPaused=1, leaseFenced=1, uncertainSettled=1,
                         absentRetried=1, unknownPaused=1, regrantSuppressed=1),
    },
    'verify': dict(assignments=1, revisions=4, operations=4, receipts=4, audits=4, outbox=4,
                   intents=8, settled=8, recipientReceipts=8, postureCursor=4, draftCursor=4,
                   applied=5, suppressed=3, markers=5, sinkReceipts=2, mismatches=0),
}
# DATA03: each reader must match both workload references. The separate reopen
# checks the stored references and deltas for one conflicting import, not totals.
RECORDS = {
    'exercise': {
        'readers': dict(sessions=2, operators=2, datedSources=2, transferDates=2,
                        engineeringRollback=2, procurementFallbackUnverified=2, nextProof=2,
                        unresolvedDisagreement=2, originalDecision=2, originalRule=2,
                        currentDecision=2, changedOwner=2, borrowedCredit=0),
        'recovery': dict(deliveryComplete=2, hoursExhausted=2, open=2, approvalsStalled=2,
                         accountableOwner=2, manualFallback=2, reconciliation=2, restoration=2),
        'benefit': dict(twoDaysToOne=2, twentyMinutesUnchanged=2, laborSavings=0,
                        marginClaims=0, causalClaims=0),
        'imports': dict(sessions=2, duplicate=1, reconciliationRequired=1, changedDuplicateKeyRejected=1,
                        conflictReplayed=1, repeatedConflictEffects=0, immediateWithholding=1,
                        withheldAfterResolution=1, withheldBeforeFreshReview=1, crossScopeDenied=1,
                        crossScopeDisclosures=0),
        'coverage': dict(omittedPage=1, partial=1, dependentUnknown=1, hiddenCounts=0),
        'revoked': dict(bufferedPage=1, denied=1, furtherQueries=0, releases=0, citations=0, totals=0),
    },
    'verify': dict(frozenOwners=1, originalRule=1, datedHandoff=1, openRecoveryReferences=1,
                   deliveryModes=3, footprints=4, productKinds=4, reportedSpelling=1, unknownVersion=1,
                   verbatimAnswer=1, unanswered=1, measuredZero=1, missingBaseline=1, incomparableWindows=1,
                   incomparableUnits=1, incomparablePopulations=1, opposingPassages=1, localKeysIsolated=1,
                   originalPreserved=1, conflicts=1, generationAdvances=1, conflictReceipts=1,
                   conflictAudits=1, conflictEvents=1, duplicateEffects=0, brokenReferences=0, crossScopeRows=0),
}
# DATA04 separates journey exercises from the independently reopened winner,
# exact grant attribution and absence of effects from denied or stale attempts.
ASSESSMENT = {
    'exercise': {
        'journey': dict(legacyNoStage=1, positives=7, negatives=7, removalCodes=32,
                        missingFeedback=1, sameFunction=1, sameUnit=1, missingCreation=1,
                        demonstratedEntry=1, separateTracks=1, accountStages=0, unsupportedPromotions=0),
        'projection': dict(dimensions=7, unknownZero=1, absentZero=1, reviewedExemptions=2,
                           orderedGaps=1, separateTarget=1, partialWithheld=1),
        'denied': dict(sourceDigest=1, rulesDigest=1, mixedScope=1, mixedRubric=1, missingFinding=1,
                       missingDimension=1, missingGrant=1, splitGrants=1, submitter=1, revokedExemption=1,
                       invalidExemption=1, unresolvedPass=1, hiddenProof=1),
        'heads': dict(sessions=2, issued=1, stale=1),
        'invalidated': dict(refreshes=0, expired=1, disputed=1, withdrawn=1, team=1, workload=1,
                            architecture=1, risk=1, linkedPrerequisite=1, conflict=1, afterResolution=1,
                            afterAdmission=1, draftsFlagged=1, narrowerRetained=1),
        'history': dict(originalDecision=1, originalRules=1, accessDenied=1, removedDetails=0),
    },
    'verify': dict(pinnedSource=1, pinnedRules=1, orderedCodes=32, frozenMembers=1, frozenPeriod=1,
                   approvedHeads=1, issuedRevisions=1, receipts=1, audits=1, issuedEvents=1, dimensions=7,
                   independentIssuers=1, allGrantsMatched=1, unknownAttributed=1, exemptionAttributed=1,
                   passageDispositions=1, linkedRevisions=1, historicalChanges=0, crossScopeRows=0,
                   deniedRows=0, staleRows=0),
}
# DATA05: independently require the observed races and the post-intake deltas.
# Totals cannot substitute for a missing recipient-loss or replay scenario.
REVIEW = {
    'exercise': {
        'callers': dict(adapters=2, before=2, after=2, dates=2, revisions=2, citations=2, uncertainty=2,
                        operator=2, nextProof=2, firstReadWithheld=2, briefLeaks=0),
        'intake': dict(pending=1, admittedPending=1, completeBasis=1, snapshot=1, recoveryOpen=1,
                       monitorOpen=1, prematureChanges=0, codeOnlyGrant=1, reproposed=1, disputed=1),
        'races': dict(intakeEdit=1, intakeDependency=1, twoEdits=1, editReview=1, twoReviews=1,
                      reviewerRevoked=1, revokeFirst=1, applyFirst=1),
        'denied': dict(selfReview=1, missingIntake=1, staleTip=1, staleHead=1, staleGrant=1,
                       scopeChanged=1, evidenceChanged=1, expired=1, withdrawn=1, omittedPassage=1,
                       duplicatePassage=1, blankExplanation=1, invalidDisposition=1, unresolved=1,
                       sensitiveErrors=0),
        'retry': dict(auditRollback=1, auditRetry=1, commandKilled=1, consumersKilled=2, reaped=3,
                      reorderedReplay=1, originalDecision=1, originalReceipt=1, changedVerdict=1,
                      changedDisposition=1, changedExplanation=1),
        'conflict': dict(blocked=1, draftInvalidated=1, afterResolutionBlocked=1,
                         afterAdmissionBlocked=1, replacementReviewed=1, restored=1),
        'delivery': dict(duplicate=1, reversed=1, gapRepaired=1, missingPaused=1, unknownPaused=1,
                         withdrawalReplay=1, regrantReplay=1),
        'access': dict(boundaries=7, heldDenied=7, queueLeaks=0, receiptLeaks=0, staleReleases=0,
                       protectedFetchesAfterLoss=0),
    },
    'verify': {
        'intake': dict(exactSuccessor=1, replaySuccessors=0, staleSuccessors=0, partialAdmissions=0,
                       inheritedApprovals=0, reproposalSources=0, disputeRecorded=1, disputePasses=0,
                       globalWithdrawals=0),
        'delta': dict(heads=1, findings=1, recoveryPassed=1, decisions=1, operations=1, receipts=1,
                      successAudits=1, acceptedEvents=1, monitorOpen=1, promotions=0, engineering=0,
                      unrelated=0, changedScores=0, changedOtherGrants=0, priorHeadEdits=0),
        'basis': dict(exactDecision=1, exactReceipt=1, exactGrant=1, closedTip=1, multipleLocators=1,
                      supportAffirmed=1, oppositionResolved=1, revisionMismatches=0, generationMismatches=0,
                      locatorMismatches=0, dispositionMismatches=0, explanationMismatches=0),
        'conflict': dict(allResolved=1, replacementAdmitted=1, freshDecision=1, originalReused=0),
        'failures': dict(failedAuditRows=0, deniedRows=0, staleRows=0, losingRaceRows=0,
                         orphanRows=0, crossScopeRows=0),
        'eligible': dict(decisions=1, events=1, applied=2, suppressed=0, effects=2, replayDelta=0),
        'beforeEither': dict(decisions=1, events=1, applied=0, suppressed=2, effects=0, replayDelta=0),
        'between': dict(decisions=1, events=1, applied=1, suppressed=1, effects=1, replayDelta=0),
        'recipients': dict(bindingMismatches=0, cursorMismatches=0, suppressedEffects=0,
                           duplicateEffects=0, unrelatedChanges=0, regrantEffects=0),
    },
}
# Exit codes alone cannot establish a cause (some overlap Docker and signal exits).
# Never use these diagnostic labels as authority to retry or as proof of cleanup.
REVIEW_STAGES = {
    150: 'delivery-fixtures', 151: 'delivery-session', 152: 'report-basis', 153: 'report-submit',
    154: 'report-decision', 155: 'report-replay', 156: 'report-self-review', 157: 'report-race',
    158: 'report-read', 159: 'report-write', 160: 'report-shape', 161: 'report-denied',
    162: 'delivery-query-name', 163: 'delivery-constraint', 164: 'delivery-permission',
    165: 'delivery-value', 166: 'delivery-routine', 167: 'delivery-query-ambiguity',
    120: 'setup', 121: 'intake', 122: 'races', 123: 'denial', 124: 'audit',
    125: 'command-crash', 126: 'recipient-crash', 127: 'replay', 128: 'posture',
    129: 'loss-before', 130: 'loss-between', 131: 'dispute', 132: 'reproposal',
    133: 'conflict', 134: 'replacement', 135: 'access', 136: 'verification',
    137: 'cleanup-check', 138: 'withdrawal', 139: 'expiry', 140: 'scope-change', 141: 'delivery-posture',
    114: 'view-before', 115: 'view-after', 116: 'view-maturity',
}
HEX = re.compile('[a-f0-9]{64}')


def require(ok, why):
    if not ok:
        raise ValueError(why)


def sha(value):
    return hashlib.sha256(value).hexdigest()


def now():
    return time.time_ns() // 1_000_000


def record(path, value):
    # Never overwrite a failed attempt or allow a consumed authorization to be reused.
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o400)
    with os.fdopen(fd, 'w') as f:
        json.dump(value, f, separators=(',', ':'))
        f.flush()
        os.fsync(f.fileno())
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def image_id():
    socket = docker('context', 'inspect', 'orbstack', '--format', '{{.Endpoints.docker.Host}}')
    require(socket == 'unix://' + str(Path.home() / '.orbstack/run/docker.sock'), 'unexpected socket')
    check_context(socket, docker('info', '--format', '{{.OperatingSystem}}'))
    # Docker container.Image refers to the platform configuration, NOT the registry index.
    config, system, arch = docker('image', 'inspect', '--format',
                                  '{{.Id}} {{.Os}} {{.Architecture}}', IMAGE).split()
    require(system == 'linux' and arch == 'arm64' and re.fullmatch('sha256:[a-f0-9]{64}', config),
            'unexpected execution platform')
    return config


def preflight(package, tools, registry, journal=None):
    config = image_id()
    blob = archive(package, tools)
    bootstrap = (HERE / 'bootstrap.sh').read_bytes()
    proof = attest(blob, bootstrap, journal)
    require(set(proof) == {'image', 'archive', 'supervisor', 'input', 'storage'}
            and proof['image'] == IMAGE and all(HEX.fullmatch(proof[k]) for k in proof if k != 'image'),
            'unexpected staging report')
    integration = package / 'tests/integration'
    research = integration / 'migrations/005-research.sql'
    if research.is_file():
        proof['research_sql'] = sha(research.read_bytes())
        followups = integration / 'migrations/006-research-followups.sql'
        if followups.is_file():
            # Bind both migrations without expanding the bounded journal.
            proof['research_sql'] = sha(bytes.fromhex(proof['research_sql']) +
                                        hashlib.sha256(followups.read_bytes()).digest())
            delivery = integration / 'migrations/007-delivery.sql'
            if delivery.is_file():
                proof['delivery_sql'] = sha(delivery.read_bytes())
    proof.update(version='DATA-v1', config=config, registry=sha(bytes(registry)),
                 operator=sha(Path(__file__).read_bytes()), bootstrap=sha(bootstrap),
                 launcher=sha((integration / 'data-run.ts').read_bytes()),
                 expectations=sha((integration / 'data-proof.ts').read_bytes()),
                 fixtures=sha((integration / 'data-fixtures.ts').read_bytes()),
                 sql=sha((integration / 'migrations/002-customer.sql').read_bytes()),
                 runtime_sql=sha((integration / 'migrations/003-runtime.sql').read_bytes()),
                 knowledge_sql=sha((integration / 'migrations/004-knowledge.sql').read_bytes()),
                 fixture='customer-v1', cases=['foundation', 'DATA01', 'DATA02', 'DATA03', 'DATA04', 'DATA05'],
                 operations=ROLES)
    return proof, blob, bootstrap


def consume(path, proof, out, forbidden):
    # The operator authenticates reviewer identity independently before accepting
    # this private channel. Neither a JSON label nor a file mode proves provenance.
    require(path.absolute().parent == out.parent, 'approval outside reviewed registry')
    verdict = approved(path, proof, forbidden)
    require(set(verdict) == {'approved', 'reviewer', 'review', 'nonce', 'expires'}, 'unexpected approval')
    nonce, expires = verdict['nonce'], verdict['expires']
    require(isinstance(nonce, str) and str(uuid.UUID(nonce, version=4)) == nonce, 'invalid nonce')
    require(type(expires) is int and now() < expires <= now() + 3600000, 'expired approval')
    record(out.parent / ('used-' + nonce + '.json'), {'result': out.name, 'expires': expires})
    record(out / 'review.json', verdict)
    return expires


def supervise(package, tools, out, review=None, view=None):
    roots = [HERE.parents[1], package, tools]
    require(all(p.is_absolute() and p.resolve() == p for p in [package, tools, out])
            and not any(out.is_relative_to(p) for p in roots), 'external canonical paths required')
    st = out.parent.stat()
    require(st.st_uid == os.getuid() and st.st_mode & 0o777 == 0o700, 'private registry required')
    out.mkdir(mode=0o700)
    proof, blob, bootstrap = preflight(package, tools, out.parent, out)
    record(out / 'preflight.json', proof)
    if review is None:
        return
    # Serialize operator invocations, not the independent database sessions under test.
    lock = os.open(out.parent / 'data.lock', os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        expires = consume(review, proof, out, [*roots, out])
        rehearse(out, proof, blob, bootstrap, expires, (package, *view) if view else None)
    finally:
        os.close(lock)


# A root-held lease spans the complete invocation, including credential teardown.
# No child inherits it, the role directory is not writable by uid 1001, and Node
# receives no inherited PG, npm, runtime or platform environment defaults.
QUIET = r'''set -eu
umask 077
exec 9>/private/lease
flock -n 9
check_uids() {
  test "$#" = 5 && test "$1" = Uid: || exit 1
  shift
  for uid do case "$uid" in 1001|*[!0-9]*) exit 1 ;; esac; done
}
test -r /proc/1/status
for status in /proc/[0-9]*/status; do
  ids=$(grep '^Uid:' "$status") || {
    test ! -d "${status%/*}" || exit 1
    continue
  }
  check_uids $ids
done
for path in /private/grant /private/active; do
  test ! -e "$path" && test ! -L "$path" || exit 1
done
'''
LAUNCH = QUIET + r'''cd /app
mkdir -m 0710 /private/active
chgrp 1001 /private/active
finish() {
  rm -f /private/grant
  for role in "$@"; do rm -f /private/active/"$role"; done
  rmdir /private/active
}
trap 'finish "$@"' EXIT
cat >/private/grant
chmod 0400 /private/grant
for role in "$@"; do
  install -o 1001 -g 1001 -m 0400 /private/credentials/"$role" /private/active/"$role"
done
setpriv --reuid=1001 --regid=1001 --clear-groups --no-new-privs env -i \
  /usr/local/bin/node tests/integration/data-run.ts 9>&- </private/grant
'''
JOURNAL_FILE = r'''set -eu
f=/private/journal/$1
test -f "$f" && test ! -L "$f" && test "$(stat -c %u:%a:%h "$f")" = 1001:400:1 || exit 1
'''
PLANS = JOURNAL_FILE + r'''test "$(stat -c %s "$f")" -le 1024
head -c 1024 "$f"
'''
JOURNAL = JOURNAL_FILE + r'''if test "$1" = empty; then
  test "$(stat -c %s "$f")" -le 256
else
  test "$(stat -c %s "$f")" = 64
fi
head -c 256 "$f"
'''
ORACLE = QUIET + r'''cd /app
setpriv --reuid=1001 --regid=1001 --clear-groups --no-new-privs env -i \
  /usr/local/bin/node --input-type=module -e '
import fs from "node:fs";
import {validateDataProof} from "./tests/integration/data-proof.ts";
const {expected, records} = JSON.parse(fs.readFileSync(0, "utf8"));
validateDataProof(expected, records);
console.log(JSON.stringify({verified: true}));' 9>&-
'''


# Only supervisor-owned names can enter failed-run evidence, never returned values or extra keys.
def differing_fields(expected, observed, path=''):
    if isinstance(expected, dict) and isinstance(observed, dict):
        if observed.keys() - expected.keys():
            yield path or 'shape'
        for key, value in expected.items():
            yield from differing_fields(value, observed.get(key), f'{path}.{key}' if path else key)
    elif type(expected) is not type(observed) or expected != observed:
        yield path or 'shape'


def observation_json(raw, limit):
    require(len(raw.encode('utf-8')) <= limit, 'oversized observation')
    def unique(pairs):
        obj = dict(pairs)
        require(len(obj) == len(pairs), 'duplicate field')
        return obj
    def integer(token):
        # Python int would hide -0 from the Node oracle's strict comparison.
        require(token != '-0', 'invalid counter')
        return int(token)
    return json.loads(raw, object_pairs_hook=unique, parse_int=integer)


def knowledge_report(raw, grant, proof):
    """Bind the database upgrade evidence to this exact migration grant."""
    target = grant['target']
    alias = target['alias']
    require(alias in ('a', 'b', 'rollback') and grant['roles'] == ['migrator'] and
            grant['operation'] == ('rollback' if alias == 'rollback' else 'fresh'),
            'wrong knowledge operation')
    seen = observation_json(raw, 1024)
    ranking = seen.get('ranking') if type(seen) is dict else None
    require(type(ranking) is dict and set(ranking) == {'queries','rows','coldUs','medianUs','p95Us'}
            and all(type(v) is int and 0 < v < 30000000 for v in ranking.values())
            and ranking['queries'] == 100 and ranking['rows'] == 512
            and ranking['medianUs'] <= ranking['p95Us'], 'invalid ranking observations')
    expected = dict(ranking=ranking, version='knowledge-v1', alias=alias, nonce=grant['nonce'],
                    migration=proof['knowledge_sql'], target=sha(target['container'].encode()),
                    input=proof['input'], role='migrator', priorReader='passed',
                    transition={'a': 'atomic', 'b': 'upgrade', 'rollback': 'reverted'}[alias],
                    duplicate='denied', ambiguousParent='denied', mixedCustomer='denied',
                    invalidPublication='denied', duplicateHead='denied')
    if 'research_sql' in proof:
        expected['research'] = dict(migration=proof['research_sql'], prior=proof['knowledge_sql'],
                                    priorReader='passed', transition=expected['transition'],
                                    extraGrant='denied', foreignScope='denied',
                                    duplicateCharge='denied',
                                    concurrentClaim='single' if alias != 'rollback' else 'reverted')
    if 'delivery_sql' in proof:
        require('research_sql' in proof, 'missing delivery predecessor')
        expected['delivery'] = proof['delivery_sql']
    return exact(raw, expected)


def runtime_report(raw, grant, proof):
    """Match the companion against the supervisor's own pins and role grant."""
    target = grant['target']
    expected = dict(version='run-v1', alias=target['alias'], nonce=grant['nonce'],
                    migration=proof['runtime_sql'], target=sha(target['container'].encode()),
                    input=proof['input'])
    if target['alias'] == 'rollback':
        return exact(raw, dict(expected, priorReader='passed', runtimeSchema=False, priorRevision=1))
    seen = observation_json(raw, 1024)
    require(type(seen) is dict, 'invalid runtime observations')
    sessions = seen.get('sessions')
    require(type(sessions) is list and len(sessions) == 2 and
            all(type(pid) is int and 0 < pid < 2**31 for pid in sessions)
            and sessions[0] != sessions[1], 'invalid session pair')
    claims = seen.get('claims')
    require(type(claims) is list and len(claims) == 2 and type(claims[0]) is dict,
            'invalid continuation count')
    winner = 0 if claims[0].get('result') == 'resumed' else 1
    ordered = [dict(session=pid, expected=1, generation=2 if i == winner else None,
                    result='resumed' if i == winner else 'stale') for i, pid in enumerate(sessions)]
    return exact(raw, dict(expected, sessions=sessions, claims=ordered, active=1,
                           conflictingIntent='conflict', duplicate='replay', otherOwner='unavailable',
                           otherWorkspace='unavailable', expired='unavailable', fixtureWrite='denied',
                           directTableWrite='denied'))


def portfolio_report(raw, nonce, digest):
    # Two synthetic accounts, each measured without and with restricted
    # rows. No identifiers, payloads, plans or free-form metadata.
    report = observation_json(raw, 512)
    require(type(report) is dict and set(report) == {'nonce', 'grant', 'micros'}
            and report['nonce'] == nonce and report['grant'] == digest, 'unbound portfolio')
    rows = report['micros']
    require(type(rows) is list and len(rows) == 2 and all(
        type(row) is list and len(row) == 2 and all(
            type(n) is int and 0 < n < 8000000 for n in row) for row in rows),
        'invalid portfolio timings')
    return report


def plan_report(raw, nonce, digest):
    # Measurements vary by run; never export a plan, query text or arbitrary keys.
    report = observation_json(raw, 1024)
    require(type(report) is dict and set(report) == {'nonce', 'grant', 'plans'}
            and report['nonce'] == nonce and report['grant'] == digest, 'unbound plans')
    rows = report['plans']
    require(type(rows) is list and len(rows) == 8, 'wrong plan count')
    for row in rows:
        require(type(row) is list and len(row) == 6
                and all(type(n) is int and 0 <= n < 2**53 for n in row)
                and row[0] <= 16 and row[1] < 5000000, 'invalid plan measurements')
    return report


def exact(raw, expected, diagnostic=None):
    # Only the full exercise report outgrows 4 KiB. Use the trusted expectation,
    # not a child-supplied operation or field, to select the byte budget.
    limit = 6144 if expected.get('operation') == 'exercise' else 4096
    observed = observation_json(raw, limit)
    if json.dumps(observed, sort_keys=True) != json.dumps(expected, sort_keys=True):
        if diagnostic:
            record(diagnostic, dict(stage='oracle', fields=list(differing_fields(expected, observed))))
        raise ValueError('unverified observation')
    return observed


class Instance:
    """One immutable Docker identity; never select a target by name or port."""
    def __init__(self, alias, out, proof, candidate, expires):
        self.alias, self.out, self.proof = alias, out, proof
        self.candidate, self.expires = candidate, expires
        self.owner = candidate['run'] + '-' + alias
        self.cid = self.volume = self.started = self.target = None
        self.creating = self.pending = False
        self.quiet = True

    def check_time(self):
        require(now() < self.expires, 'authorization expired')

    def inspect(self, *allowed):
        info, = json.loads(docker('inspect', self.cid))
        config, host, state = info['Config'], info['HostConfig'], info['State']
        require(info['Id'] == self.cid and info['Image'] == self.proof['config']
                and config['Image'] == IMAGE and config['Labels'].get('turas.data') == self.owner
                and info['Path'] == 'sleep' and info['Args'] == ['infinity'] and not config.get('Healthcheck')
                and host['NetworkMode'] == 'none' and not host['PortBindings'] and not host.get('PublishAllPorts')
                and not host['Privileged'] and not host.get('Binds') and not host.get('CapAdd')
                and host['SecurityOpt'] == ['no-new-privileges'] and host['RestartPolicy']['Name'] == 'no'
                and state['Status'] in allowed and info.get('RestartCount', 0) == 0,
                'target isolation or owner changed')
        mount, = info['Mounts']
        volume = mount['Name']
        require(mount['Type'] == 'volume' and mount['Destination'] == '/var/lib/postgresql'
                and HEX.fullmatch(volume) and self.volume in (None, volume), 'volume changed')
        self.volume = volume
        if state['Status'] != 'created':
            require(state['StartedAt'] and self.started in (None, state['StartedAt']), 'lifecycle changed')
            self.started = state['StartedAt']
        return state['Status']

    def pin(self):
        text = docker('exec', self.cid, 'openssl', 'x509', '-in', '/etc/turas/server.crt',
                      '-noout', '-fingerprint', '-sha256')
        match = re.fullmatch(r'sha256 Fingerprint=((?:[0-9a-f]{2}:){31}[0-9a-f]{2})', text, re.I)
        require(match, 'missing pinned leaf')
        return match[1].replace(':', '').lower()

    def live(self):
        self.inspect('running')
        if self.target:
            require(self.target['tls'] == self.pin(), 'TLS drift')
        self.check_time()

    def provision(self, blob, bootstrap, previous):
        require(image_id() == self.proof['config'], 'image drift')
        self.check_time()
        record(self.out / (self.alias + '.intent.json'), {'owner': self.owner})
        self.creating = True
        cid = docker('create', '--pull=never', '--platform=linux/arm64', '--network', 'none',
                     '--label', 'turas.data=' + self.owner, '--security-opt', 'no-new-privileges',
                     '--pids-limit', '128', '--entrypoint', 'sleep', IMAGE, 'infinity')
        require(HEX.fullmatch(cid), 'invalid creation acknowledgement')
        self.cid = cid
        self.inspect('created')
        record(self.out / (self.alias + '.created.json'),
               dict(container=cid, owner=self.owner, volume=self.volume))
        self.check_time()
        docker('start', cid)
        self.live()
        record(self.out / (self.alias + '.started.json'), {'started': self.started})
        staged = docker('exec', '-i', cid, 'sh', '-c', STAGE, data=blob)
        exact(staged, {k: self.proof[k] for k in ('input', 'storage')})
        self.live()
        require(now() + 60000 < self.expires, 'insufficient approval time for bootstrap')
        docker('exec', '-i', cid, 'sh', '-s', '--', self.alias, cid[:32], 'DATA-v1', data=bootstrap, timeout=60)
        self.live()
        host = 'turas-' + cid[:32] + '.invalid'
        docker('exec', cid, 'sh', '-ec',
               'echo "127.0.0.1 $1" >> /etc/hosts; mkdir -m 0700 /private/files /private/journal; '
               'chown 1001:1001 /private/files /private/journal', 'setup', host)
        target = dict(alias=self.alias, container=cid, host=host, database='turas_' + self.alias, tls=self.pin())
        require(all(target[k] != other[k] for other in previous for k in ('container', 'host', 'tls')),
                'aliased DATA target')
        self.target = target
        record(self.out / (self.alias + '.target.json'), target)

    def quiesce(self):
        self.inspect('running')
        quiet = docker('exec', self.cid, 'sh', '-c', QUIET + 'echo quiet', 'quiescent')
        require(quiet == 'quiet', 'quiescence unconfirmed')

    def journal(self, name):
        tag = 'initial' if name == 'empty' else 'journal'
        return docker('exec', '-u', '1001:1001', self.cid, 'sh', '-c', JOURNAL, tag, name)

    def call(self, operation):
        require(self.quiet, 'prior invocation unresolved')
        self.live()
        name = self.alias + '-' + operation
        nonce = str(uuid.uuid4())
        grant = dict(self.candidate, version='DATA-v1', nonce=nonce, uid=1001,
                     expires=min(self.expires, now() + 300000), target=self.target,
                     fixture=self.proof['fixture'], cases=self.proof['cases'],
                     operation=operation, roles=ROLES[operation])
        raw = json.dumps(grant, separators=(',', ':')).encode()
        record(self.out / (name + '.intent.json'), {'grant': sha(raw), 'nonce': nonce})
        # Bound the entire multi-session exercise, not individual attempts. Neither
        # the grant nor the worker/transaction deadlines get extended by this budget.
        timeout = min(180 if operation == 'exercise' else 60, (grant['expires'] - now()) / 1000)
        require(timeout > 0, 'stage expired')
        if operation in ('fresh', 'rollback'):
            self.pending = True
        diagnostic = self.out / (name + '.diagnostic.json')
        self.quiet = False
        try:
            text = docker('exec', '-i', self.cid, 'sh', '-c', LAUNCH, 'data', *grant['roles'],
                          data=raw, timeout=timeout)
        except RuntimeError as error:
            stages = {**REVIEW_STAGES, **{30 + n: f'marker-{n}' for n in range(1, 23)},
                      80: 'connection-deadline', 81: 'qualification', 82: 'conflict',
                      83: 'invalidation', 84: 'settlement', 85: 'markers', 86: 'verification',
                      **{90 + n: f'control-{n}' for n in range(1, 23)}}
            for code, stage in stages.items():
                if str(error) == f'exec refused or failed ({code})':
                    record(diagnostic, dict(stage=stage))
                    break
            raise
        finally:
            # Separate root observation even after a lost acknowledgement. Journal
            # identity permits recovery, not a claim that a transaction committed.
            self.quiesce()
            record(self.out / (name + '.quiescent.json'), dict(run=grant['run'], nonce=nonce,
                   container=self.cid, operation=operation, processes=0, active=False, grant=False))
            require(self.journal(nonce) == sha(raw), 'unconfirmed admission')
            if operation in ('rollback', 'fresh', 'inspect', 'cleaned'):
                initial = dict(run=grant['run'], sql=grant['sql'], empty=True)
                exact(self.journal('empty'), initial)
                if operation in ('rollback', 'fresh'):
                    record(self.out / (self.alias + '.empty.json'), initial)
            self.quiet = True
        self.live()
        if operation in ('fresh', 'rollback'):
            companion = docker('exec', '-u', '1001:1001', self.cid, 'sh', '-c', PLANS,
                               'knowledge-v1', nonce + '-knowledge')
            record(self.out / (name + '.knowledge.json'), knowledge_report(companion, grant, self.proof))
        if operation in ('exercise', 'rollback'):
            companion = docker('exec', '-u', '1001:1001', self.cid, 'sh', '-c', PLANS,
                               'run-v1', nonce + '-runtime')
            record(self.out / (name + '.runtime.json'), runtime_report(companion, grant, self.proof))
        if operation == 'exercise':
            # Each killed child independently journals the inherited descriptor.
            # Check only after confirmed parent admission and quiescence, so missing
            # crash evidence fails acceptance without preventing authorized cleanup.
            jobs = {}
            for job in ('command', 'consumer', 'review', 'review-posture', 'review-draft',
                        'run-start', 'run-resume'):
                require(now() < grant['expires'], 'stage expired')
                jobs[job] = self.journal(nonce + '-' + job)
                require(jobs[job] == sha(raw), 'unconfirmed crash job')
            self.live()
            require(now() < grant['expires'], 'stage expired')
            record(self.out / (name + '.jobs.json'), dict(nonce=nonce, jobs=jobs))
            if 'delivery_sql' in self.proof:
                samples = docker('exec', '-u', '1001:1001', self.cid, 'sh', '-c', PLANS,
                                 'portfolio', nonce + '-portfolio')
                timings = portfolio_report(samples, nonce, sha(raw))
                self.live()
                require(now() < grant['expires'], 'stage expired')
                record(self.out / (name + '.portfolio.json'), timings)
        elif operation == 'verify':
            require(now() < grant['expires'], 'stage expired')
            raw_plans = docker('exec', '-u', '1001:1001', self.cid, 'sh', '-c', PLANS, 'plans', nonce + '-plans')
            plans = plan_report(raw_plans, nonce, sha(raw))
            self.live()
            require(now() < grant['expires'], 'stage expired')
            record(self.out / (name + '.plans.json'), plans)
        require(now() < grant['expires'], 'stage expired')
        history = int(self.alias != 'rollback')
        measured = operation in ('exercise', 'verify')
        result = dict(operation=operation, grant=sha(raw), history=history, control=history,
                      remaining=int(measured), verified=True, files=int(measured))
        if measured:
            result.update(access=ACCESS[operation], delivery=DELIVERY[operation], records=RECORDS[operation],
                          assessment=ASSESSMENT[operation], review=REVIEW[operation])
        observation = dict(descriptor=raw.decode(), result=exact(text, result, diagnostic))
        record(self.out / (name + '.json'), observation)
        return observation

    def run(self, records):
        negative = self.alias == 'rollback'
        try:
            for operation in (['rollback'] if negative else ['fresh', 'reapply', 'exercise', 'verify']):
                records.append(self.call(operation))
        finally:
            # Even a lost exercise reply can mean a committed row. Never replay it.
            # A separate verifier must confirm cleanup (or the forced rollback).
            if self.pending and self.quiet:
                if not negative:
                    records.append(self.call('cleanup'))
                records.append(self.call('inspect' if negative else 'cleaned'))
                self.pending = False

    def oracle(self, expected, records):
        # The only way a record enters this list is after a separate root check
        # and a matching one-use journal. Never ingest operator-supplied evidence.
        require(len(records) == 14 and not self.pending and self.quiet, 'incomplete observations')
        self.live()
        data = json.dumps(dict(expected=expected, records=records), separators=(',', ':')).encode()
        self.quiet = False
        try:
            text = docker('exec', '-i', self.cid, 'sh', '-c', ORACLE, data=data, timeout=60)
        finally:
            self.quiesce()
            self.quiet = True
        self.live()
        exact(text, {'verified': True})
        record(self.out / 'oracle.json', dict(verified=True, evidence=sha(data)))

    def retire(self):
        if not self.creating:
            return
        if self.cid is None:
            # A lost create acknowledgement is not permission to create again.
            cid = docker('ps', '-aq', '--no-trunc', '--filter', 'label=turas.data=' + self.owner)
            require(HEX.fullmatch(cid), 'ambiguous creation')
            self.cid = cid
            self.inspect('created')
            record(self.out / (self.alias + '.reconciled.json'),
                   dict(container=cid, owner=self.owner, volume=self.volume))
        state = self.inspect('created', 'running', 'exited')
        if state == 'running':
            docker('stop', '-t', '2', self.cid)
            self.inspect('exited')
        evidence = dict(container=self.cid, volume=self.volume, owner=self.owner)
        if self.pending or not self.quiet:
            record(self.out / (self.alias + '.stopped.json'), dict(evidence, pending=True))
            raise RuntimeError('pending cleanup')
        docker('rm', '-v', self.cid)
        require(not docker('ps', '-aq', '--no-trunc', '--filter', 'id=' + self.cid)
                and self.volume not in docker('volume', 'ls', '-q').splitlines(), 'retirement unconfirmed')
        record(self.out / (self.alias + '.retired.json'), dict(evidence, retired=True))


def rehearse(out, proof, blob, bootstrap, expires, view=None):
    candidate = dict(run=str(uuid.uuid4()), input=proof['input'], storage=proof['storage'], sql=proof['sql'])
    targets, records = [], []
    expected = dict(candidate, targets=targets)

    from contextlib import ExitStack, contextmanager
    from concurrent.futures import ThreadPoolExecutor

    @contextmanager
    def owned(alias):
        instance = Instance(alias, out, proof, candidate, expires)
        try:
            try:
                instance.provision(blob, bootstrap, targets)
                targets.append(instance.target)
                yield instance
            finally:
                instance.retire()
        except (Exception, KeyboardInterrupt):
            failure = dict(owner=instance.owner, container=instance.cid,
                           volume=instance.volume, pending=instance.pending, quiescent=instance.quiet,
                           remedy='Operator: reconcile exact ownership and journals; use reviewed cleanup only.')
            record(out / (alias + '.failure.json'), failure)
            if not (out / 'failure.json').exists():
                record(out / 'failure.json', failure)
            raise RuntimeError('DATA incomplete: operator reconciliation required') from None

    def observe_one(instance):
        from view import observe
        rows = []
        with observe(instance, *view):
            instance.run(rows)
        return rows

    with owned('rollback') as negative:
        negative.run(records)
    if view:
        # Provision in order so the second target checks the first one's TLS,
        # container and host. Keep all grants and browser journals target-local.
        # Join both workers before retirement, including on failure or interrupt.
        with ExitStack() as stack:
            pair = [stack.enter_context(owned(alias)) for alias in ('a', 'b')]
            with ThreadPoolExecutor(max_workers=2) as pool:
                results = [pool.submit(observe_one, instance) for instance in pair]
                for result in results:
                    records.extend(result.result())
            pair[1].oracle(expected, records)
    else:
        with owned('a') as first:
            first.run(records)
        with owned('b') as second:
            second.run(records)
            second.oracle(expected, records)
    require(now() < min(json.loads(r['descriptor'])['expires'] for r in records), 'evidence expired')
    record(out / 'result.json', dict(expected=expected, verified=True, retired=True, operations=len(records)))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('package', 'tools', 'out'):
        parser.add_argument(arg, type=Path)
    parser.add_argument('--review', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        supervise(args.package, args.tools, args.out, args.review)
    except (Exception, KeyboardInterrupt):
        raise SystemExit('DATA refused or incomplete: operator must inspect private evidence before retry') from None
    print('DATA foundation, DATA01, DATA02, DATA03, DATA04 and DATA05 verified and retired' if args.review
          else 'Preflight only; independent approval required')


if __name__ == '__main__':
    main()
