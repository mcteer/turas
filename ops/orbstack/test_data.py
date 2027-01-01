"""Offline DATA-v1 supervisor contracts. Never invoke an operator, Docker or PostgreSQL."""
import hashlib
import io
import json
import subprocess
import unittest
import uuid
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from time import time
from unittest.mock import patch

from run import IMAGE, STAGE


# The execution platform and package are doubles, not acceptance evidence. Keep a
# stopped foreign container and volume visible even after all owned work is gone.
FOREIGN = 'f' * 64
MARKER = 'synthetic-private-child-output'
SOURCE = '1' * 64
STORAGE = '2' * 64
# An image manifest digest and a platform-specific configuration ID are different.
CONFIG_ID = 'sha256:' + 'e' * 64


class Engine:
    def __init__(self):
        self.socket = 'unix://' + str(Path.home() / '.orbstack/run/docker.sock')
        self.system = 'OrbStack'
        self.containers = {}
        self.volumes = {'foreign-volume'}
        self.created, self.starts, self.removed, self.grants = [], [], [], []
        self.fault = None
        self.bootstraps, self.oracle, self.quiet_checks = [], [], []
        # Synthetic stdout for the A01 races and the independent database reopen.
        self.access = {
            'exercise': {
                'overlap': {'sessions': 2, 'committed': 1, 'rejected': 1},
                'future': {'sessions': 2, 'committed': 1, 'rejected': 1},
                'adjacent': {'sessions': 2, 'committed': 2, 'rejected': 0},
                'authorized': {'queries': 2, 'releases': 1},
                'denied': {'mixed': 1, 'crossWorkspace': 1, 'future': 1, 'expiry': 1,
                           'afterCommit': 1, 'afterRollback': 1, 'queries': 0, 'releases': 0},
                'revoked': {'sessions': 2, 'beforeQueries': 1, 'afterQueries': 0, 'delivery': 1,
                            'history': 1, 'citation': 1, 'total': 1, 'suggestion': 1, 'export': 1,
                            'receipt': 1, 'replay': 1, 'nextPage': 1, 'releases': 0, 'effects': 0},
                'regranted': {'sessions': 2, 'beforeQueries': 1, 'afterQueries': 0, 'delivery': 1,
                              'releases': 0, 'effects': 0},
            },
            'verify': {'workspaces': 2, 'customers': 4, 'memberships': 14, 'reviewerPairs': 2, 'assignments': 6,
                       'revisions': 8, 'overlaps': 0, 'foreignKeysRejected': 2},
        }
        # Separate process observations and durable deltas for the new assignment only.
        self.delivery = {
            'exercise': {
                'matching': {'sessions': 2, 'committed': 1, 'replayed': 1},
                'changed': {'sessions': 2, 'committed': 1, 'conflicts': 1},
                'different': {'sessions': 2, 'committed': 1, 'stale': 1},
                'audit': {'rolledBack': 1, 'effects': 0, 'retryCommitted': 1},
                'revoked': {'denied': 1, 'effects': 0},
                'replay': {'originalReceipt': 1, 'originalRevision': 1, 'effects': 0},
                'command': {'committed': 1, 'killed': 1, 'reaped': 1, 'acknowledged': 0,
                            'retried': 1, 'extraEffects': 0},
                'consumer': {'committed': 1, 'killed': 1, 'reaped': 1, 'acknowledged': 0,
                             'retried': 1, 'extraEffects': 0},
                'recovery': {'gapRepaired': 1, 'missingPaused': 1, 'leaseFenced': 1,
                             'uncertainSettled': 1, 'absentRetried': 1, 'unknownPaused': 1,
                             'regrantSuppressed': 1},
            },
            'verify': {'assignments': 1, 'revisions': 4, 'operations': 4, 'receipts': 4,
                       'audits': 4, 'outbox': 4, 'intents': 8, 'settled': 8,
                       'recipientReceipts': 8, 'postureCursor': 4, 'draftCursor': 4,
                       'applied': 5, 'suppressed': 3, 'markers': 5, 'sinkReceipts': 2, 'mismatches': 0},
        }
        self.records = {
            'exercise': {
                'readers': {'sessions': 2, 'operators': 2, 'datedSources': 2, 'transferDates': 2,
                            'engineeringRollback': 2, 'procurementFallbackUnverified': 2, 'nextProof': 2,
                            'unresolvedDisagreement': 2, 'originalDecision': 2, 'originalRule': 2,
                            'currentDecision': 2, 'changedOwner': 2, 'borrowedCredit': 0},
                'recovery': {'deliveryComplete': 2, 'hoursExhausted': 2, 'open': 2, 'approvalsStalled': 2,
                             'accountableOwner': 2, 'manualFallback': 2, 'reconciliation': 2, 'restoration': 2},
                'benefit': {'twoDaysToOne': 2, 'twentyMinutesUnchanged': 2, 'laborSavings': 0,
                            'marginClaims': 0, 'causalClaims': 0},
                'imports': {'sessions': 2, 'duplicate': 1, 'reconciliationRequired': 1,
                            'changedDuplicateKeyRejected': 1, 'conflictReplayed': 1, 'repeatedConflictEffects': 0,
                            'immediateWithholding': 1, 'withheldAfterResolution': 1, 'withheldBeforeFreshReview': 1,
                            'crossScopeDenied': 1, 'crossScopeDisclosures': 0},
                'coverage': {'omittedPage': 1, 'partial': 1, 'dependentUnknown': 1, 'hiddenCounts': 0},
                'revoked': {'bufferedPage': 1, 'denied': 1, 'furtherQueries': 0, 'releases': 0,
                            'citations': 0, 'totals': 0},
            },
            'verify': {'frozenOwners': 1, 'originalRule': 1, 'datedHandoff': 1, 'openRecoveryReferences': 1,
                       'deliveryModes': 3, 'footprints': 4, 'productKinds': 4, 'reportedSpelling': 1,
                       'unknownVersion': 1, 'verbatimAnswer': 1, 'unanswered': 1, 'measuredZero': 1,
                       'missingBaseline': 1, 'incomparableWindows': 1, 'incomparableUnits': 1,
                       'incomparablePopulations': 1, 'opposingPassages': 1, 'localKeysIsolated': 1,
                       'originalPreserved': 1, 'conflicts': 1, 'generationAdvances': 1, 'conflictReceipts': 1,
                       'conflictAudits': 1, 'conflictEvents': 1, 'duplicateEffects': 0, 'brokenReferences': 0,
                       'crossScopeRows': 0},
        }
        self.assessment = {
            'exercise': {
                'journey': {'legacyNoStage': 1, 'positives': 7, 'negatives': 7, 'removalCodes': 32,
                            'missingFeedback': 1, 'sameFunction': 1, 'sameUnit': 1, 'missingCreation': 1,
                            'demonstratedEntry': 1, 'separateTracks': 1, 'accountStages': 0,
                            'unsupportedPromotions': 0},
                'projection': {'dimensions': 7, 'unknownZero': 1, 'absentZero': 1, 'reviewedExemptions': 2,
                               'orderedGaps': 1, 'separateTarget': 1, 'partialWithheld': 1},
                'denied': {'sourceDigest': 1, 'rulesDigest': 1, 'mixedScope': 1, 'mixedRubric': 1,
                           'missingFinding': 1, 'missingDimension': 1, 'missingGrant': 1, 'splitGrants': 1,
                           'submitter': 1, 'revokedExemption': 1, 'invalidExemption': 1,
                           'unresolvedPass': 1, 'hiddenProof': 1},
                'heads': {'sessions': 2, 'issued': 1, 'stale': 1},
                'invalidated': {'refreshes': 0, 'expired': 1, 'disputed': 1, 'withdrawn': 1, 'team': 1,
                                'workload': 1, 'architecture': 1, 'risk': 1, 'linkedPrerequisite': 1,
                                'conflict': 1, 'afterResolution': 1, 'afterAdmission': 1,
                                'draftsFlagged': 1, 'narrowerRetained': 1},
                'history': {'originalDecision': 1, 'originalRules': 1, 'accessDenied': 1, 'removedDetails': 0},
            },
            'verify': {'pinnedSource': 1, 'pinnedRules': 1, 'orderedCodes': 32, 'frozenMembers': 1,
                       'frozenPeriod': 1, 'approvedHeads': 1, 'issuedRevisions': 1, 'receipts': 1,
                       'audits': 1, 'issuedEvents': 1, 'dimensions': 7, 'independentIssuers': 1,
                       'allGrantsMatched': 1, 'unknownAttributed': 1, 'exemptionAttributed': 1,
                       'passageDispositions': 1, 'linkedRevisions': 1, 'historicalChanges': 0,
                       'crossScopeRows': 0, 'deniedRows': 0, 'staleRows': 0},
        }
        # Fixed fixture, independent of the supervisor's expected report. The two
        # sessions observe different things: interleavings vs durable deltas.
        self.review = {
            'exercise': {
                'callers': dict(adapters=2, before=2, after=2, dates=2, revisions=2, citations=2,
                                uncertainty=2, operator=2, nextProof=2, firstReadWithheld=2, briefLeaks=0),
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
                              supportAffirmed=1, oppositionResolved=1, revisionMismatches=0,
                              generationMismatches=0, locatorMismatches=0, dispositionMismatches=0,
                              explanationMismatches=0),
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
        self.launch_timeouts = []
        self.job_journals = []

    def __call__(self, command, *args, data=None, timeout=None):
        if command == 'context':
            return self.socket
        if command == 'info':
            return self.system
        if command == 'image' and args[0] == 'inspect' and args[-1] == IMAGE:
            return CONFIG_ID + ' linux arm64'
        if command == 'create':
            if IMAGE not in args or args[args.index('--network') + 1] != 'none':
                raise AssertionError('unapproved image or network')
            if any(arg in ('-p', '-P', '--publish', '--privileged', '--mount', '-v') for arg in args):
                raise AssertionError('unexpected host access')
            cid = 'abc'[len(self.created)] * 64
            self.created.append(cid)
            key, label = args[args.index('--label') + 1].split('=', 1)
            volume = str(len(self.created)) * 64
            self.volumes.add(volume)
            self.containers[cid] = dict(
                Id=cid, Image=CONFIG_ID, Path='sleep', Args=['infinity'],
                Config=dict(Image=IMAGE, Labels={key: label}),
                State=dict(Status='created', StartedAt='never', FinishedAt='never'),
                HostConfig=dict(Privileged=False, NetworkMode='none', PortBindings={},
                                SecurityOpt=['no-new-privileges'], RestartPolicy={'Name': 'no'}),
                Mounts=[dict(Type='volume', Name=volume, Destination='/var/lib/postgresql')])
            if self.fault == 'ambiguous-create':
                raise TimeoutError(MARKER)
            return cid
        if command == 'inspect':
            info = self.containers[args[-1]]
            if self.fault == 'wrong-image':
                info['Image'] = 'sha256:' + '0' * 64
            if self.fault == 'wrong-target':
                info['Id'] = FOREIGN
            if self.fault == 'foreign-owner':
                info['Config']['Labels'] = {'turas.data': 'unrelated'}
            return json.dumps([info])
        if command == 'start':
            cid, = args
            self.starts.append(cid)
            self.containers[cid]['State'].update(Status='running', StartedAt='first-start')
            # The side effect happened, but its acknowledgement never arrived.
            if self.fault == 'ambiguous-start':
                raise TimeoutError(MARKER)
            return cid
        if command == 'exec':
            cid, = [a for a in args if a in self.containers]
            grants = [g for g in self.grants if g['target']['container'] == cid]
            if STAGE in args:
                if self.fault == 'staging':
                    raise InterruptedError(MARKER)
                if self.fault == 'restart':
                    self.containers[cid]['State']['StartedAt'] = 'second-start'
                if self.fault == 'remount':
                    self.containers[cid]['Mounts'][0]['Name'] = 'foreign-volume'
                return json.dumps(dict(input=SOURCE, storage=STORAGE))
            if 'DATA-v1' in args:
                self.bootstraps.append((cid, timeout))
                return ''
            if 'x509' in args:
                leaf = 'd' if self.fault == 'shared-tls' else cid[0]
                return 'sha256 Fingerprint=' + ':'.join([leaf.upper() * 2] * 32)
            if 'quiescent' in args:
                self.quiet_checks.append(args[args.index('-c') + 1])
                if self.fault in ('live-child', 'unreadable-status') and grants and grants[-1]['operation'] == 'exercise':
                    raise RuntimeError(MARKER)
                return 'quiet'
            if 'knowledge-v1' in args:
                grant = grants[-1]
                alias = grant['target']['alias']
                return json.dumps(dict(version='knowledge-v1', alias=alias, nonce=grant['nonce'],
                    migration=hashlib.sha256(b'-- knowledge fixture').hexdigest(),
                    target=hashlib.sha256(cid.encode()).hexdigest(), input=grant['input'],
                    role='migrator', priorReader='passed', duplicate='denied',
                    transition={'a':'atomic','b':'upgrade','rollback':'reverted'}[alias],
                    ambiguousParent='denied', mixedCustomer='denied', invalidPublication='denied',
                    duplicateHead='denied', ranking=dict(queries=100,rows=512,coldUs=3,medianUs=1,p95Us=2)))
            if 'run-v1' in args:
                grant = grants[-1]
                target = grant['target']
                report = dict(version='run-v1', alias=target['alias'], nonce=grant['nonce'],
                              migration=hashlib.sha256(b'-- runtime fixture').hexdigest(),
                              target=hashlib.sha256(cid.encode()).hexdigest(), input=grant['input'])
                if target['alias'] == 'rollback':
                    report.update(priorReader='passed', runtimeSchema=False, priorRevision=1)
                else:
                    report.update(sessions=[81, 82], claims=[
                        dict(session=81, expected=1, generation=2, result='resumed'),
                        dict(session=82, expected=1, generation=None, result='stale')],
                        active=1, conflictingIntent='conflict', duplicate='replay',
                        otherOwner='unavailable', otherWorkspace='unavailable', expired='unavailable',
                        fixtureWrite='denied', directTableWrite='denied')
                if self.fault == 'wrong-runtime':
                    report['migration'] = '0' * 64
                return json.dumps(report)
            if 'plans' in args:
                grant = grants[-1]
                if grant['operation'] != 'verify' or args[-1] != grant['nonce'] + '-plans':
                    raise AssertionError('plan evidence outside verify')
                if self.fault == 'missing-plans':
                    raise RuntimeError(MARKER)
                digest = hashlib.sha256(json.dumps(grant, separators=(',', ':')).encode()).hexdigest()
                report = dict(nonce=grant['nonce'], grant=digest, plans=[[i, 900 + i, 8, 0, 1, 0] for i in range(8)])
                if self.fault == 'changed-plans':
                    report['grant'] = '0' * 64
                if self.fault == 'raw-plans':
                    report['detail'] = MARKER
                return json.dumps(report)
            if 'journal' in args:
                nonce = grants[-1]['nonce']
                if args[-1] != nonce:
                    if not args[-1].startswith(nonce + '-') or grants[-1]['operation'] != 'exercise':
                        raise AssertionError('job journal outside admitted exercise')
                    job = args[-1][len(nonce) + 1:]
                    self.job_journals.append((cid, job))
                    if self.fault == 'missing-job' and job == 'review-posture':
                        raise RuntimeError(MARKER)
                    if self.fault == 'changed-job' and job == 'review-draft':
                        return '0' * 64
                if self.fault == 'altered-journal' and grants[-1]['operation'] == 'exercise':
                    return '0' * 64
                return hashlib.sha256(json.dumps(grants[-1], separators=(',', ':')).encode()).hexdigest()
            if 'initial' in args:
                grant = grants[-1]
                return json.dumps(dict(run=grant['run'], sql=grant['sql'], empty=self.fault != 'not-empty'))
            if data and data.startswith(b'{'):
                descriptor = json.loads(data)
                if 'records' in descriptor:
                    self.oracle.append((args, descriptor))
                    return json.dumps({'verified': self.fault != 'oracle'})
                if descriptor['target']['container'] != cid:
                    raise AssertionError('descriptor sent to wrong container')
                self.grants.append(descriptor)
                op = descriptor['operation']
                self.launch_timeouts.append((op, timeout))
                if op == 'exercise' and self.fault == 'exercise-timeout':
                    raise subprocess.TimeoutExpired('mock launch', timeout, output=MARKER.encode())
                if op == 'exercise' and isinstance(self.fault, int):
                    raise RuntimeError(f'exec refused or failed ({self.fault})')
                if self.fault == 'assessment-deadline' and op == 'exercise':
                    raise RuntimeError('exec refused or failed (80)')
                if self.fault == op:
                    raise RuntimeError(MARKER)
                if self.fault in ('actor-swap', 'role-swap') and op == 'exercise':
                    # A successful reply from a different effective grant must be rejected.
                    other = dict(descriptor, uid=1002) if self.fault == 'actor-swap' else dict(
                        descriptor, roles=['migrator'])
                    data = json.dumps(other, separators=(',', ':')).encode()
                history = int(op not in ('rollback', 'inspect'))
                remaining = int(op in ('exercise', 'verify'))
                result = dict(grant=hashlib.sha256(data).hexdigest(), operation=op,
                              history=history, control=history, remaining=remaining,
                              files=remaining, verified=True)
                if op in self.access:
                    result['access'] = self.access[op]
                if op in self.delivery:
                    result['delivery'] = self.delivery[op]
                if op in self.records:
                    result['records'] = self.records[op]
                if op in self.assessment:
                    result['assessment'] = self.assessment[op]
                if op in self.review:
                    result['review'] = self.review[op]
                if op == 'cleaned' and self.fault == 'residual-file':
                    result['files'] = 1
                if op == 'cleaned' and self.fault == 'raw-output':
                    result['detail'] = MARKER
                return json.dumps(result)
            return ''
        if command == 'stop':
            self.containers[args[-1]]['State'].update(Status='exited', FinishedAt='stopped')
            return args[-1]
        if command == 'rm':
            cid = args[-1]
            if cid not in self.containers or any(not opt.startswith('-') for opt in args[:-1]):
                raise AssertionError('only one exact owned container may be retired')
            self.removed.append(cid)
            info = self.containers.pop(cid)
            if self.fault != 'residual-volume' and any('v' in flag for flag in args[:-1]):
                self.volumes.remove(info['Mounts'][0]['Name'])
            return cid
        if command == 'ps':
            if not any(a.startswith('-') and ('a' in a or a == '--all') for a in args):
                raise AssertionError('must also verify stopped containers')
            if any(a.startswith('label=') for a in args):
                return '\n'.join(cid for cid, info in self.containers.items()
                                 if 'label=turas.data=' + info['Config']['Labels']['turas.data'] in args)
            return '\n'.join(cid for cid in [FOREIGN, *self.containers]
                             if not any(a.startswith('id=') for a in args) or 'id=' + cid in args)
        if command == 'volume' and args[0] == 'ls':
            return '\n'.join(sorted(self.volumes))
        raise AssertionError('unexpected operator action: ' + command)


class DataSupervisor(unittest.TestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        # Block even accidental use of an unpatched run.py subprocess primitive.
        self.process = stack.enter_context(patch.object(
            subprocess, 'Popen', side_effect=AssertionError('offline test launched a process')))
        import data
        self.data = data
        self.root = Path(stack.enter_context(TemporaryDirectory())).resolve()
        self.package, self.tools = self.root / 'app', self.root / 'tools'
        self.tools.mkdir()
        integration = self.package / 'tests/integration'
        (integration / 'migrations').mkdir(parents=True)
        (integration / 'migrations/002-customer.sql').write_bytes(b'-- offline fixture')
        (integration / 'migrations/003-runtime.sql').write_bytes(b'-- runtime fixture')
        (integration / 'migrations/004-knowledge.sql').write_bytes(b'-- knowledge fixture')
        for module in ('run', 'proof', 'fixtures'):
            (integration / ('data-' + module + '.ts')).write_bytes(b'// offline fixture')
        self.engine = Engine()
        self.grants = self.engine.grants
        self.output = io.StringIO()
        stack.enter_context(redirect_stdout(self.output))
        stack.enter_context(redirect_stderr(self.output))
        stack.enter_context(patch.object(data, 'docker', self.engine))
        stack.enter_context(patch.object(data, 'archive', return_value=b'clean staged bytes'))
        self.attestation = dict(input=SOURCE, storage=STORAGE, image=IMAGE,
                                archive='3' * 64, supervisor='4' * 64)
        stack.enter_context(patch.object(data, 'attest', side_effect=lambda *_: self.attestation.copy()))
        self.addCleanup(self.check_output)

    def check_output(self):
        self.process.assert_not_called()
        self.assertNotIn(MARKER, self.output.getvalue())
        for path in self.root.rglob('*'):
            if path.is_file():
                self.assertNotIn(MARKER.encode(), path.read_bytes())
        self.assertIn('foreign-volume', self.engine.volumes)
        self.assertNotIn(FOREIGN, self.engine.removed)

    def test_browser_observes_only_fresh_pair_with_admitted_package(self):
        from contextlib import nullcontext
        view = (self.root / 'linux', 'a'*64)
        with patch('view.observe', side_effect=lambda *args: nullcontext()) as observe:
            self.data.supervise(self.package, self.tools, self.root / 'joined', self.approval(), view)
        self.assertCountEqual([(call.args[0].alias, *call.args[1:]) for call in observe.call_args_list],
                         [(key, self.package, *view) for key in ('a', 'b')])

    def test_joined_targets_overlap_and_both_retire_on_failure(self):
        from contextlib import contextmanager
        from threading import Barrier
        barrier = Barrier(2, timeout=2)
        reached = []
        @contextmanager
        def observe(instance, *_):
            barrier.wait()
            reached.append(instance.alias)
            if instance.alias == 'a':
                raise ValueError(MARKER)
            yield

        out = self.root / 'overlap'
        with patch('view.observe', observe), self.assertRaises(RuntimeError):
            self.data.supervise(self.package, self.tools, out, self.approval(),
                                (self.root / 'linux', 'a'*64))
        self.assertCountEqual(reached, ['a', 'b'])
        for alias in ('rollback', 'a', 'b'):
            self.assertTrue(json.loads((out / (alias + '.retired.json')).read_bytes())['retired'])
        self.assertFalse((out / 'result.json').exists())
        self.assertFalse((out / 'oracle.json').exists())

    def invoke(self, review=None):
        out = self.root / str(uuid.uuid4())
        self.data.supervise(self.package, self.tools, out, review)
        return out

    def approval(self, **changes):
        preflight = json.loads((self.invoke() / 'preflight.json').read_bytes())
        verdict = dict(approved=True, review=preflight, reviewer='independent',
                       nonce=str(uuid.uuid4()), expires=int(time() * 1000) + 300000)
        verdict.update(changes)
        path = self.root / (str(uuid.uuid4()) + '.json')
        path.write_text(json.dumps(verdict))
        path.chmod(0o400)
        return path

    def refused(self, review=None):
        with self.assertRaises((RuntimeError, ValueError, FileExistsError)) as failure:
            self.invoke(review)
        self.assertNotIn(MARKER, str(failure.exception))
        self.assertFalse(list(self.root.glob('*/result.json')))

    def test_knowledge_upgrade_receipt_cannot_move_between_targets(self):
        import data
        grant = dict(target=dict(alias='b', container='container'), nonce=str(uuid.uuid4()),
                     roles=['migrator'], operation='fresh')
        proof = dict(knowledge_sql='2' * 64, input='3' * 64)
        row = dict(version='knowledge-v1', alias='b', nonce=grant['nonce'],
                   migration='2' * 64, target=hashlib.sha256(b'container').hexdigest(),
                   input='3' * 64, role='migrator', priorReader='passed', transition='upgrade',
                   duplicate='denied', ambiguousParent='denied', mixedCustomer='denied',
                   invalidPublication='denied', duplicateHead='denied', ranking=dict(queries=100,rows=512,coldUs=3,medianUs=1,p95Us=2))
        self.assertEqual(data.knowledge_report(json.dumps(row), grant, proof), row)
        upgraded = dict(proof, research_sql='4' * 64)
        checks = dict(migration='4' * 64, prior='2' * 64, priorReader='passed',
                      transition='upgrade', extraGrant='denied', foreignScope='denied',
                      duplicateCharge='denied', concurrentClaim='single')
        report = dict(row, research=checks)
        with self.assertRaises(ValueError):
            data.knowledge_report(json.dumps(row), grant, upgraded)
        self.assertEqual(data.knowledge_report(json.dumps(report), grant, upgraded), report)
        rollback = dict(grant, target=dict(alias='rollback', container='container'), operation='rollback')
        reverted = dict(report, alias='rollback', transition='reverted',
                        research=dict(checks, transition='reverted', concurrentClaim='reverted'))
        self.assertEqual(data.knowledge_report(json.dumps(reverted), rollback, upgraded), reverted)
        with self.assertRaises(ValueError):
            data.knowledge_report(json.dumps(dict(reverted, research=checks)), rollback, upgraded)
        delivery = dict(upgraded, delivery_sql='5' * 64)
        for record, identity in ((report, grant), (reverted, rollback)):
            complete = dict(record, delivery=delivery['delivery_sql'])
            def encode(row):
                return json.dumps(row, separators=(',', ':'))
            self.assertEqual(data.knowledge_report(encode(complete), identity, delivery), complete)
            for bad in (record, dict(complete, delivery='6' * 64), dict(complete, extra=True)):
                with self.assertRaises(ValueError):
                    data.knowledge_report(encode(bad), identity, delivery)
            with self.assertRaises(ValueError):
                data.knowledge_report(encode(complete), identity, upgraded)
        for key in checks:
            with self.assertRaises(ValueError):
                data.knowledge_report(json.dumps(dict(row, research={**checks, key: 'drift'})), grant, upgraded)
        with self.assertRaises(ValueError):
            data.knowledge_report(json.dumps(report), grant, proof)
        with self.assertRaises(ValueError):
            data.knowledge_report(json.dumps(report), {**grant, 'target': dict(alias='a', container='other')}, upgraded)
        for key in row:
            with self.assertRaises(ValueError):
                data.knowledge_report(json.dumps({**row, key: 'drift'}), grant, proof)
        with self.assertRaises(ValueError):
            data.knowledge_report(json.dumps(row), {**grant, 'roles': ['service']}, proof)

    def test_knowledge_proof_required_and_bound(self):
        import data_review
        approval = self.approval()
        proof = json.loads(approval.read_bytes())['review']
        out = self.invoke(approval)
        report = out / 'b-fresh.knowledge.json'
        self.assertTrue(report.is_file())
        original = json.loads(report.read_bytes())
        for field in ('target', 'input', 'migration', 'nonce', 'role'):
            report.chmod(0o600)
            report.write_text(json.dumps({**original, field: 'drift'}))
            report.chmod(0o400)
            with self.assertRaises((ValueError, RuntimeError)):
                data_review.reconcile(out, proof)
        report.unlink()
        with self.assertRaises(FileNotFoundError):
            data_review.reconcile(out, proof)


    def test_runtime_proof_required_and_bound(self):
        import data_review
        approval = self.approval()
        proof = json.loads(approval.read_bytes())['review']
        out = self.invoke(approval)
        report = out / 'b-exercise.runtime.json'
        self.assertTrue(report.is_file())
        report.unlink()
        with self.assertRaises(FileNotFoundError):
            data_review.reconcile(out, proof)

    def test_wrong_runtime_pin_blocks_rehearsal(self):
        approval = self.approval()
        self.engine.fault = 'wrong-runtime'
        with self.assertRaisesRegex(RuntimeError, 'DATA incomplete'):
            self.invoke(approval)

    def test_data_review_refuses_base_grant_and_reconciles_retirement(self):
        import data_review
        pre = self.invoke()
        proof = json.loads((pre / 'preflight.json').read_bytes())
        with self.assertRaises(ValueError):
            data_review.validate_shape(self.attestation)
        data_review.validate_shape(proof)
        out = self.invoke(self.approval())
        data_review.reconcile(out, proof)
        (out / 'a.retired.json').unlink()
        with self.assertRaises(FileNotFoundError):
            data_review.reconcile(out, proof)

    def test_data_review_rejects_missing_quiescence_and_reordered_records(self):
        import data_review
        approval = self.approval()
        proof = json.loads(approval.read_bytes())['review']
        out = self.invoke(approval)
        (out / 'b-verify.json').rename(out / 'saved.json')
        (out / 'b-verify.json').write_bytes((out / 'a-verify.json').read_bytes())
        (out / 'b-verify.json').chmod(0o400)
        with self.assertRaises(ValueError):
            data_review.reconcile(out, proof)
        (out / 'saved.json').replace(out / 'b-verify.json')
        (out / 'a-exercise.quiescent.json').unlink()
        with self.assertRaises(FileNotFoundError):
            data_review.reconcile(out, proof)

    def test_preflight_binds_reviewed_inputs_without_provisioning(self):
        proof = json.loads((self.invoke() / 'preflight.json').read_bytes())
        self.assertEqual(proof['image'], IMAGE)
        self.assertEqual(proof['storage'], STORAGE)
        self.assertEqual(proof['input'], SOURCE)
        self.assertEqual(proof['cases'], ['foundation', 'DATA01', 'DATA02', 'DATA03', 'DATA04', 'DATA05'])
        self.assertEqual(proof['fixture'], 'customer-v1')
        self.assertEqual(proof['fixtures'], hashlib.sha256(b'// offline fixture').hexdigest())
        for key in ('sql', 'runtime_sql', 'knowledge_sql', 'archive', 'supervisor', 'launcher', 'expectations'):
            self.assertRegex(proof[key], r'^[0-9a-f]{64}$')
        self.assertEqual(self.engine.created, [])
        self.assertEqual(self.grants, [])

    def test_changed_fixture_invalidates_review_even_if_mock_manifest_is_unchanged(self):
        approval = self.approval()
        (self.package / 'tests/integration/data-fixtures.ts').write_bytes(b'// changed fixtures')
        self.refused(approval)
        self.assertEqual(self.engine.created, [])

    def test_wrong_engine_or_image_cannot_provision(self):
        socket = self.engine.socket
        for self.engine.socket, self.engine.system in [('tcp://remote', 'OrbStack'), (socket, 'other')]:
            self.refused()
        self.engine.system = 'OrbStack'
        self.attestation['image'] = 'unreviewed'
        self.refused()
        self.assertEqual(self.engine.created, [])

    def test_expired_unapproved_or_drifted_candidate_never_starts(self):
        for changes in (dict(expires=0), dict(approved=False), dict(reviewer=''), dict(nonce='')):
            self.refused(self.approval(**changes))
        for key in ('storage', 'input', 'archive', 'supervisor'):
            with self.subTest(key=key):
                approval = self.approval()
                with patch.dict(self.attestation, {key: '0' * 64}):
                    self.refused(approval)
        self.assertEqual(self.engine.created, [])
        self.assertEqual(self.engine.starts, [])

    def test_single_use_approval_is_bound_to_the_registry_not_the_result_path(self):
        approval = self.approval()
        proof = json.loads(approval.read_bytes())['review']
        for name in ('first', 'replay'):
            out = self.root / name
            out.mkdir()
            if name == 'first':
                self.data.consume(approval, proof, out, [self.package, self.tools, out])
            else:
                with self.assertRaises(FileExistsError):
                    self.data.consume(approval, proof, out, [self.package, self.tools, out])
        self.assertEqual(self.engine.created, [])

    def test_bad_ownership_identity_or_image_denies_start_and_retirement(self):
        for fault in ('wrong-target', 'wrong-image', 'foreign-owner'):
            with self.subTest(fault=fault):
                self.engine.fault = fault
                self.refused(self.approval())
                self.assertEqual(self.engine.starts, [])
                self.assertEqual(self.engine.removed, [])

    def test_interrupted_staging_consumes_nonce_across_output_directories(self):
        review = self.approval()
        self.engine.fault = 'staging'
        self.refused(review)
        self.assertEqual(len(self.engine.starts), 1)
        self.assertEqual(self.grants, [])
        self.assertEqual(self.engine.removed, self.engine.created)
        self.refused(review)
        self.assertEqual(len(self.engine.starts), 1)

    def test_lost_create_reply_reconciles_unique_label_without_start(self):
        self.engine.fault = 'ambiguous-create'
        self.refused(self.approval())
        self.assertEqual(len(self.engine.created), 1)
        self.assertEqual(self.engine.starts, [])
        self.assertEqual(self.engine.removed, self.engine.created)
        self.assertEqual(self.engine.volumes, {'foreign-volume'})

    def test_ambiguous_start_reconciles_exact_creation_without_retry(self):
        self.engine.fault = 'ambiguous-start'
        self.refused(self.approval())
        self.assertEqual(len(self.engine.starts), 1)
        self.assertEqual(self.engine.removed, self.engine.starts)
        self.assertEqual(self.grants, [])
        self.assertEqual(self.engine.volumes, {'foreign-volume'})

    def test_restart_or_changed_mount_invalidates_the_original_target(self):
        for fault in ('restart', 'remount'):
            with self.subTest(fault=fault):
                self.engine.fault = fault
                self.refused(self.approval())
                self.assertEqual(self.grants, [])
                self.assertEqual(self.engine.removed, [])

    def test_unverified_pre_ddl_journal_or_live_child_blocks_positive_proof(self):
        for fault in ('not-empty', 'live-child'):
            with self.subTest(fault=fault):
                self.engine.fault = fault
                out = self.root / fault
                out.mkdir()
                proof, blob, bootstrap = self.data.preflight(self.package, self.tools, self.root)
                candidate = dict(run=str(uuid.uuid4()), input=SOURCE, storage=STORAGE, sql=proof['sql'])
                target = self.data.Instance('a', out, proof, candidate, int(time() * 1000) + 300000)
                target.provision(blob, bootstrap, [])
                stage = 'fresh' if fault == 'not-empty' else 'exercise'
                with self.assertRaises((ValueError, RuntimeError)):
                    target.call(stage)
                self.assertFalse((out / ('a-' + stage + '.json')).exists())
                self.assertEqual((out / ('a-' + stage + '.quiescent.json')).exists(), fault != 'live-child')

    def test_bootstrap_must_still_have_full_timeout_after_staging(self):
        clock = int(time() * 1000)
        proof, blob, bootstrap = self.data.preflight(self.package, self.tools, self.root)
        candidate = dict(run=str(uuid.uuid4()), input=SOURCE, storage=STORAGE, sql=proof['sql'])
        target = self.data.Instance('a', self.root, proof, candidate, clock + 60001)

        def transport(*args, **kwargs):
            nonlocal clock
            if STAGE in args:
                clock += 1
            return self.engine(*args, **kwargs)

        with patch.object(self.data, 'docker', transport), patch.object(self.data, 'now', lambda: clock):
            with self.assertRaises(ValueError):
                target.provision(blob, bootstrap, [])
        self.assertEqual(len(self.engine.starts), 1)
        self.assertEqual(self.engine.bootstraps, [])

    def test_unreadable_proc_status_cannot_authorize_cleanup(self):
        self.check_pending_cleanup('unreadable-status')
        self.assertEqual(self.grants[-1]['operation'], 'exercise')
        self.assertFalse(self.engine.oracle)
        script = self.engine.quiet_checks[-1]
        # Offline contract only: a failed status read may be ignored only after PID exit.
        self.assertIn('test ! -d "${status%/*}" || exit 1', script)
        self.assertNotIn('grep -Eq', script)

    def test_changed_nonce_journal_prevents_cleanup_and_retirement(self):
        self.check_pending_cleanup('altered-journal')
        self.assertEqual(self.grants[-1]['operation'], 'exercise')
        self.assertFalse(self.engine.oracle)

    def test_negative_oracle_never_yields_a_pass(self):
        self.engine.fault = 'oracle'
        self.refused(self.approval())
        self.assertEqual(len(self.engine.oracle), 1)
        self.assertEqual(self.engine.removed, self.engine.created)

    def test_isolated_rollback_and_two_targets_use_fourteen_distinct_stage_grants(self):
        approval = self.approval()
        out = self.invoke(approval)
        roles = dict(rollback=['migrator'], inspect=['verifier'], fresh=['migrator'],
                     reapply=['migrator'], exercise=['fixture', 'service', 'consumer'],
                     verify=['verifier'], cleanup=['cleanup'], cleaned=['verifier'])
        sequence = [('rollback', 'rollback'), ('rollback', 'inspect')]
        for alias in ('a', 'b'):
            sequence.extend((alias, op) for op in ('fresh', 'reapply', 'exercise', 'verify',
                                                   'cleanup', 'cleaned'))
        self.assertEqual([(g['target']['alias'], g['operation']) for g in self.grants], sequence)
        self.assertEqual(len({g['run'] for g in self.grants}), 1)
        self.assertEqual(len({g['nonce'] for g in self.grants}), 14)
        for grant in self.grants:
            self.assertEqual(grant['version'], 'DATA-v1')
            self.assertEqual(grant['uid'], 1001)
            self.assertEqual(grant['roles'], roles[grant['operation']])
            self.assertEqual(grant['fixture'], 'customer-v1')
            self.assertEqual(grant['cases'], ['foundation', 'DATA01', 'DATA02', 'DATA03', 'DATA04', 'DATA05'])
            self.assertEqual(set(grant), {'version', 'run', 'nonce', 'uid', 'expires', 'input', 'storage',
                                          'sql', 'fixture', 'cases', 'operation', 'roles', 'target'})
            self.assertEqual(uuid.UUID(grant['nonce']).version, 4)
            self.assertEqual(uuid.UUID(grant['run']).version, 4)
            self.assertLessEqual(grant['expires'], json.loads(approval.read_bytes())['expires'])
            target = grant['target']
            self.assertEqual(target['database'], 'turas_' + target['alias'])
            self.assertEqual(target['host'], 'turas-' + target['container'][:32] + '.invalid')
            self.assertEqual(target['tls'], target['container'])  # synthetic leaf above
        self.assertEqual(len(self.engine.created), 3)
        self.assertCountEqual(self.engine.removed, self.engine.created)
        self.assertEqual(self.engine.volumes, {'foreign-volume'})
        self.assertTrue((out / 'result.json').is_file())
        self.assertEqual(self.engine.bootstraps, [(cid, 60) for cid in self.engine.created])
        self.assertEqual(len(list(out.glob('*.empty.json'))), 3)
        self.assertEqual(len(list(out.glob('*.retired.json'))), 3)
        for grant in self.grants:
            stage = grant['target']['alias'] + '-' + grant['operation']
            self.assertEqual(json.loads((out / (stage + '.quiescent.json')).read_bytes()),
                             dict(run=grant['run'], nonce=grant['nonce'], operation=grant['operation'],
                                  container=grant['target']['container'], processes=0, active=False, grant=False))
        (args, oracle), = self.engine.oracle
        self.assertIn('validateDataProof', ' '.join(args))
        self.assertIn('./tests/integration/data-proof.ts', ' '.join(args))
        self.assertEqual([json.loads(x['descriptor']) for x in oracle['records']], self.grants)
        self.assertEqual([t['alias'] for t in oracle['expected']['targets']], ['rollback', 'a', 'b'])
        self.assertEqual(self.engine.launch_timeouts,
                         [(op, 150 if op == 'exercise' else 60) for _, op in sequence])
        for item in oracle['records']:
            result = item['result']
            if result['operation'] in ('exercise', 'verify'):
                self.assertEqual(result['access'], self.engine.access[result['operation']])
                self.assertEqual(result['delivery'], self.engine.delivery[result['operation']])
                self.assertEqual(result['records'], self.engine.records[result['operation']])
                self.assertEqual(result['assessment'], self.engine.assessment[result['operation']])
                self.assertEqual(result['review'], self.engine.review[result['operation']])
            else:
                self.assertNotIn('review', result)
                self.assertNotIn('access', result)
                self.assertNotIn('delivery', result)
                self.assertNotIn('records', result)
                self.assertNotIn('assessment', result)

    def test_plan_sidecars_bind_verifier_without_changing_oracle(self):
        out = self.invoke(self.approval())
        self.assertEqual(len(list(out.glob('*.plans.json'))), 2)
        for alias in ('a', 'b'):
            observation = json.loads((out / (alias + '-verify.json')).read_bytes())
            self.assertNotIn('plans', observation['result'])
            sidecar = out / (alias + '-verify.plans.json')
            self.assertEqual(sidecar.stat().st_mode & 0o777, 0o400)
            self.assertLessEqual(sidecar.stat().st_size, 1024)
            self.assertEqual(json.loads(sidecar.read_bytes()), dict(
                nonce=json.loads(observation['descriptor'])['nonce'], grant=observation['result']['grant'],
                plans=[[i, 900 + i, 8, 0, 1, 0] for i in range(8)]))

    def test_missing_plan_sidecar_still_allows_verified_cleanup(self):
        self.engine.fault = 'missing-plans'
        self.check_failed_verify()
        self.assertEqual(self.engine.removed, self.engine.created)

    def test_changed_plan_grant_blocks_acceptance(self):
        self.engine.fault = 'changed-plans'
        self.check_failed_verify()
        self.assertFalse(list(self.root.glob('*/*.plans.json')))

    def test_private_plan_detail_is_never_exported(self):
        self.engine.fault = 'raw-plans'
        self.check_failed_verify()
        self.assertFalse(list(self.root.glob('*/*.plans.json')))

    def test_portfolio_requires_bound_fixed_size_timing_pairs(self):
        nonce = str(uuid.uuid4())
        good = dict(nonce=nonce, grant=SOURCE, micros=[[1, 7999999], [2, 3]])
        validate = lambda report: self.data.portfolio_report(json.dumps(report), nonce, SOURCE)
        self.assertEqual(validate(good), good)
        for change in (dict(nonce=str(uuid.uuid4())), dict(grant='0' * 64), dict(detail='private'),
                       dict(micros=[]), dict(micros=[[1, 2], [3]]), dict(micros=[[1, 2]] * 3)):
            with self.assertRaises(ValueError):
                validate(dict(good, **change))
        for value in (False, 1.0, -1, 0, 8000000, 'private'):
            with self.assertRaises(ValueError):
                validate(dict(good, micros=[[1, value], [2, 3]]))

    def test_plan_measurements_are_exact_bounded_integer_tuples(self):
        nonce = str(uuid.uuid4())
        row = [16, 4999999, 2**53 - 1, 0, 1, 0]
        good = dict(nonce=nonce, grant=SOURCE, plans=[row] * 8)
        validate = lambda raw: self.data.plan_report(raw, nonce, SOURCE)
        text = json.dumps(good)
        self.assertEqual(validate(text.ljust(1024)), good)
        for raw in (text.ljust(1025), text.replace(' 0,', ' -0,', 1),
                    '{"grant":"unbound",' + text[1:], json.dumps(dict(good, nonce=str(uuid.uuid4())))):
            with self.assertRaises(ValueError):
                validate(raw)
        for plans in ([row] * 7, [row] * 9, [row[:-1]] * 8, [row + [0]] * 8, [None] * 8):
            with self.assertRaises(ValueError):
                validate(json.dumps(dict(good, plans=plans)))
        for index, value in [(0, 17), (1, 5000000), (2, 2**53), (3, False), (4, 1.0), (5, -1)]:
            bad = row.copy()
            bad[index] = value
            with self.assertRaises(ValueError):
                validate(json.dumps(dict(good, plans=[row] * 7 + [bad])))

    def test_job_journals_bind_all_seven_crashes_per_exercise(self):
        out = self.invoke(self.approval())
        jobs = ['command', 'consumer', 'review', 'review-posture', 'review-draft', 'run-start', 'run-resume']
        observed = []
        for alias in ('a', 'b'):
            raw = json.loads((out / (alias + '-exercise.json')).read_bytes())['descriptor']
            grant = json.loads(raw)
            observed.extend((grant['target']['container'], job) for job in jobs)
            evidence = out / (alias + '-exercise.jobs.json')
            self.assertEqual(evidence.stat().st_mode & 0o777, 0o400)
            self.assertEqual(json.loads(evidence.read_bytes()),
                             dict(nonce=grant['nonce'], jobs=dict.fromkeys(jobs, hashlib.sha256(raw.encode()).hexdigest())))
        self.assertCountEqual(self.engine.job_journals, observed)
        self.assertEqual(len(list(out.glob('*.jobs.json'))), 2)

    def test_missing_job_journal_requires_cleanup_without_acceptance(self):
        self.check_failed_exercise('missing-job')
        self.assertFalse(list(self.root.glob('*/a-exercise.jobs.json')))
        self.assertEqual(self.engine.removed, self.engine.created)

    def test_changed_job_journal_never_exports_a_partial_set(self):
        self.check_failed_exercise('changed-job')
        self.assertFalse(list(self.root.glob('*/a-exercise.jobs.json')))
        self.assertFalse(list(self.root.glob('*/a-exercise.json')))

    def test_previous_case_set_cannot_authorize_review(self):
        proof = json.loads((self.invoke() / 'preflight.json').read_bytes())
        proof['cases'] = ['foundation', 'DATA01', 'DATA02', 'DATA03', 'DATA04']
        self.refused(self.approval(review=proof))
        self.assertEqual(self.engine.created, [])

    def test_report_byte_cap_is_selected_by_the_expected_operation(self):
        for operation, limit in [('exercise', 6144), ('verify', 4096), ('cleaned', 4096)]:
            with self.subTest(operation=operation):
                expected = dict(operation=operation, label='é')
                raw = json.dumps(expected, ensure_ascii=False)
                at_limit = raw + ' ' * (limit - len(raw.encode()))
                self.assertEqual(self.data.exact(at_limit, expected), expected)
                with self.assertRaisesRegex(ValueError, 'oversized observation'):
                    self.data.exact(at_limit + ' ', expected)
        with self.assertRaisesRegex(ValueError, 'oversized observation'):
            self.data.exact('{"operation":"exercise"}' + ' ' * 4096, {'operation': 'verify'})

    def test_review_requires_both_consumer_kills(self):
        self.engine.review['exercise']['retry']['consumersKilled'] = 1
        self.check_failed_exercise(None)
        diagnostic, = self.root.glob('*/a-exercise.diagnostic.json')
        self.assertEqual(json.loads(diagnostic.read_bytes()),
                         {'stage': 'oracle', 'fields': ['review.retry.consumersKilled']})

    def test_review_missing_exercise_cannot_pass_as_assessment(self):
        del self.engine.review['exercise']
        self.check_failed_exercise(None)

    def test_review_missing_independent_reopen(self):
        del self.engine.review['verify']
        self.check_failed_verify()

    def test_review_reopen_cannot_substitute_exercise(self):
        self.engine.review['verify'] = self.engine.review['exercise']
        self.check_failed_verify()

    def test_review_rejects_stale_approval_even_after_retry(self):
        self.engine.review['verify']['intake']['inheritedApprovals'] = 1
        self.check_failed_verify()

    def test_review_cannot_swap_recipient_outcomes_even_with_matching_totals(self):
        review = self.engine.review['verify']
        review['beforeEither'], review['between'] = review['between'], review['beforeEither']
        self.check_failed_verify()

    def test_review_zero_suppressed_effects_must_be_numeric(self):
        self.engine.review['verify']['recipients']['suppressedEffects'] = False
        self.check_failed_verify()

    def test_review_rejects_sensitive_diagnostics(self):
        self.engine.review['verify']['basis'][MARKER] = MARKER
        self.check_failed_verify()
        diagnostic, = self.root.glob('*/a-verify.diagnostic.json')
        self.assertEqual(json.loads(diagnostic.read_bytes()), {'stage': 'oracle', 'fields': ['review.basis']})

    def test_review_cannot_be_reported_outside_measured_operations(self):
        self.engine.review['cleaned'] = self.engine.review['verify']
        self.check_pending_cleanup(None)

    def test_exercise_timeout_after_admission_quiesces_before_separate_cleanup(self):
        self.check_failed_exercise('exercise-timeout')
        self.assertEqual(self.engine.removed, self.engine.created)
        self.assertFalse(list(self.root.glob('*/a-exercise.json')))

    def test_exercise_timeout_never_outlives_review(self):
        clock = int(time() * 1000)
        with patch.object(self.data, 'now', return_value=clock):
            self.invoke(self.approval(expires=clock + 95000))
        self.assertEqual([t for op, t in self.engine.launch_timeouts if op == 'exercise'], [95, 95])

    def test_long_exercises_do_not_extend_earlier_grants(self):
        clock = int(time() * 1000)

        def transport(*args, **kwargs):
            nonlocal clock
            response = self.engine(*args, **kwargs)
            if self.data.LAUNCH in args and self.grants[-1]['operation'] == 'exercise':
                clock += 150000
            return response

        with patch.object(self.data, 'now', lambda: clock), patch.object(self.data, 'docker', transport):
            self.refused(self.approval(expires=clock + 600000))
        self.assertEqual(self.grants[0]['expires'], clock)
        self.assertEqual(len(self.grants), 14)
        self.assertEqual(self.engine.removed, self.engine.created)

    def test_review_stage_is_diagnostic_only(self):
        self.check_failed_exercise(126)
        diagnostic, = self.root.glob('*/a-exercise.diagnostic.json')
        self.assertEqual(json.loads(diagnostic.read_bytes()), {'stage': 'recipient-crash'})
        self.assertFalse(list(self.root.glob('*/a-exercise.json')))

    def test_delivery_diagnostic_never_accepts_an_incomplete_exercise(self):
        self.check_failed_exercise(155)
        diagnostic, = self.root.glob('*/a-exercise.diagnostic.json')
        self.assertEqual(json.loads(diagnostic.read_bytes()), {'stage': 'report-replay'})
        self.assertFalse(list(self.root.glob('*/a-exercise.json')))

    def test_unknown_review_exit_is_not_a_stage(self):
        self.check_failed_exercise(142)
        self.assertFalse(list(self.root.glob('*/a-exercise.diagnostic.json')))

    def test_previous_case_set_cannot_authorize_assessment(self):
        proof = json.loads((self.invoke() / 'preflight.json').read_bytes())
        proof['cases'] = ['foundation', 'DATA01', 'DATA02', 'DATA03']
        self.refused(self.approval(review=proof))
        self.assertEqual(self.engine.created, [])

    def test_missing_assessment_cannot_fall_back_to_records(self):
        del self.engine.assessment['exercise']
        self.check_failed_exercise(None)

    def test_assessment_requires_all_removal_codes(self):
        self.engine.assessment['exercise']['journey']['removalCodes'] = 31
        self.check_failed_exercise(None)

    def test_assessment_requires_actual_exemption_revocation_denial(self):
        self.engine.assessment['exercise']['denied']['revokedExemption'] = True
        self.check_failed_exercise(None)

    def test_assessment_invalidation_cannot_wait_for_refresh(self):
        self.engine.assessment['exercise']['invalidated']['refreshes'] = 1
        self.check_failed_exercise(None)

    def test_assessment_rejects_unexpected_history_details(self):
        self.engine.assessment['exercise']['history']['detail'] = MARKER
        self.check_failed_exercise(None)

    def test_assessment_requires_independent_verification(self):
        del self.engine.assessment['verify']
        self.check_failed_verify()

    def test_assessment_verifier_cannot_substitute_exercise(self):
        self.engine.assessment['verify'] = self.engine.assessment['exercise']
        self.check_failed_verify()

    def test_assessment_verifier_requires_exemption_attribution(self):
        del self.engine.assessment['verify']['exemptionAttributed']
        self.check_failed_verify()

    def test_assessment_verifier_rejects_effects_after_denial(self):
        self.engine.assessment['verify']['deniedRows'] = 1
        self.check_failed_verify()

    def test_cleaned_cannot_supply_assessment_evidence(self):
        self.engine.assessment['cleaned'] = self.engine.assessment['verify']
        self.check_pending_cleanup(None)
        self.assertEqual(self.grants[-1]['operation'], 'cleaned')

    def test_missing_records_cannot_fall_back_to_delivery(self):
        del self.engine.records['exercise']
        self.check_failed_exercise(None)

    def test_records_require_both_readers_to_verify_original_decision(self):
        self.engine.records['exercise']['readers']['originalDecision'] = 1
        self.check_failed_exercise(None)

    def test_delivery_completion_cannot_close_recovery(self):
        self.engine.records['exercise']['recovery']['open'] = 0
        self.check_failed_exercise(None)

    def test_elapsed_time_improvement_does_not_prove_labor_savings(self):
        self.engine.records['exercise']['benefit']['laborSavings'] = 1
        self.check_failed_exercise(None)

    def test_replayed_import_must_not_repeat_conflict_effects(self):
        self.engine.records['exercise']['imports']['repeatedConflictEffects'] = 1
        self.check_failed_exercise(None)

    def test_partial_coverage_is_a_count_not_a_boolean(self):
        self.engine.records['exercise']['coverage']['partial'] = True
        self.check_failed_exercise(None)

    def test_revoked_page_cannot_release_citations(self):
        self.engine.records['exercise']['revoked']['citations'] = 1
        self.check_failed_exercise(None)

    def test_unexpected_nested_record_details_are_not_retained(self):
        self.engine.records['exercise']['readers']['detail'] = MARKER
        self.check_failed_exercise(None)

    def test_records_verifier_cannot_substitute_reader_observations(self):
        self.engine.records['verify'] = self.engine.records['exercise']
        self.check_failed_verify()

    def test_records_verifier_requires_every_reference_probe(self):
        del self.engine.records['verify']['openRecoveryReferences']
        self.check_failed_verify()

    def test_records_verifier_rejects_duplicate_generation_advance(self):
        self.engine.records['verify']['generationAdvances'] = 2
        self.check_failed_verify()

    def test_records_verifier_requires_numeric_zero_cross_scope_rows(self):
        self.engine.records['verify']['crossScopeRows'] = False
        self.check_failed_verify()

    def test_records_verifier_rejects_unexpected_details(self):
        self.engine.records['verify']['detail'] = MARKER
        self.check_failed_verify()

    def test_cleaned_cannot_supply_records_evidence(self):
        self.engine.records['cleaned'] = self.engine.records['verify']
        self.check_pending_cleanup(None)
        self.assertEqual(self.grants[-1]['operation'], 'cleaned')

    def test_missing_exercise_delivery_cannot_fall_back_to_access(self):
        del self.engine.delivery['exercise']
        self.check_failed_exercise(None)

    def test_delivery_kill_requires_independent_command_reap(self):
        self.engine.delivery['exercise']['command']['reaped'] = 0
        self.check_failed_exercise(None)

    def test_delivery_acknowledgement_must_be_numeric(self):
        self.engine.delivery['exercise']['consumer']['acknowledged'] = False
        self.check_failed_exercise(None)

    def test_extra_delivery_recovery_detail_is_not_retained(self):
        self.engine.delivery['exercise']['recovery']['detail'] = MARKER
        self.check_failed_exercise(None)

    def test_missing_verifier_delivery_is_rejected(self):
        del self.engine.delivery['verify']
        self.check_failed_verify()

    def test_verifier_delivery_cannot_substitute_exercise_observations(self):
        self.engine.delivery['verify'] = self.engine.delivery['exercise']
        self.check_failed_verify()

    def test_verifier_delivery_assignment_delta_must_be_numeric(self):
        self.engine.delivery['verify']['assignments'] = True
        self.check_failed_verify()

    def test_verifier_delivery_rejects_missing_recipient_receipt(self):
        self.engine.delivery['verify']['recipientReceipts'] = 7
        self.check_failed_verify()

    def test_swapped_delivery_positions_cannot_pass_with_equal_totals(self):
        self.engine.delivery['verify']['mismatches'] = 2
        self.check_failed_verify()

    def test_extra_verifier_delivery_detail_is_not_retained(self):
        self.engine.delivery['verify']['detail'] = MARKER
        self.check_failed_verify()

    def test_cleanup_cannot_claim_delivery_observations(self):
        self.engine.delivery['cleanup'] = self.engine.delivery['verify']
        self.check_pending_cleanup(None)
        self.assertEqual(self.grants[-1]['operation'], 'cleanup')

    def test_missing_exercise_access_cannot_fall_back_to_foundation(self):
        del self.engine.access['exercise']
        self.check_failed_exercise(None)

    def test_boolean_one_is_not_an_observed_denial(self):
        self.engine.access['exercise']['denied']['mixed'] = True
        self.check_failed_exercise(None)

    def test_revocation_query_after_loss_of_authority_fails(self):
        self.engine.access['exercise']['revoked']['afterQueries'] = 1
        self.check_failed_exercise(None)

    def test_extra_nested_exercise_detail_is_not_retained(self):
        self.engine.access['exercise']['regranted']['detail'] = MARKER
        self.check_failed_exercise(None)

    def check_failed_verify(self):
        self.refused(self.approval())
        self.assertEqual([g['operation'] for g in self.grants[-3:]], ['verify', 'cleanup', 'cleaned'])
        self.assertFalse(self.engine.oracle)
        self.assertFalse(list(self.root.glob('*/a-verify.json')))

    def test_verifier_must_report_integer_zero_overlaps(self):
        self.engine.access['verify']['overlaps'] = False
        self.check_failed_verify()

    def test_negative_zero_cannot_be_normalized_before_strict_node_comparison(self):
        with self.assertRaises(ValueError):
            self.data.exact('{"access":{"overlaps":-0}}', {'access': {'overlaps': 0}})

    def test_extra_verifier_detail_is_not_retained(self):
        self.engine.access['verify']['detail'] = MARKER
        self.check_failed_verify()

    def check_failed_exercise(self, fault):
        self.engine.fault = fault
        self.refused(self.approval())
        self.assertEqual([g['operation'] for g in self.grants if g['target']['alias'] == 'a'],
                         ['fresh', 'reapply', 'exercise', 'cleanup', 'cleaned'])
        self.assertNotIn('b', [g['target']['alias'] for g in self.grants])
        self.assertEqual(self.grants[-2]['roles'], ['cleanup'])
        self.assertEqual(self.grants[-1]['roles'], ['verifier'])
        files = list(self.root.glob('*/a-exercise.quiescent.json'))
        self.assertEqual(len(files), 1)
        self.assertEqual(json.loads(files[0].read_bytes())['processes'], 0)

    def test_interrupted_exercise_still_gets_separate_cleanup_and_verification(self):
        self.check_failed_exercise('exercise')

    def test_assessment_timeout_is_diagnostic_only(self):
        self.check_failed_exercise('assessment-deadline')
        diagnostic, = self.root.glob('*/a-exercise.diagnostic.json')
        self.assertEqual(json.loads(diagnostic.read_bytes()), {'stage': 'connection-deadline'})
        self.assertFalse(list(self.root.glob('*/a-exercise.json')))

    def test_untrusted_metric_is_never_copied_into_diagnostics(self):
        self.engine.assessment['exercise']['journey']['positives'] = MARKER
        self.check_failed_exercise(None)
        diagnostic, = self.root.glob('*/a-exercise.diagnostic.json')
        self.assertEqual(json.loads(diagnostic.read_bytes()), {'stage': 'oracle', 'fields': ['assessment.journey.positives']})

    def test_different_actor_reply_is_not_authority(self):
        self.check_failed_exercise('actor-swap')

    def test_different_role_reply_is_not_authority(self):
        self.check_failed_exercise('role-swap')

    def test_shared_tls_leaf_never_admitted_as_second_target(self):
        self.engine.fault = 'shared-tls'
        self.refused(self.approval())
        self.assertNotIn('b', [g['target']['alias'] for g in self.grants])

    def check_pending_cleanup(self, fault):
        self.engine.fault = fault
        self.refused(self.approval())
        target = self.grants[-1]['target']
        self.assertEqual(target['alias'], 'a')
        cid = target['container']
        self.assertNotIn(cid, self.engine.removed)
        self.assertEqual(self.engine.containers[cid]['State']['Status'], 'exited')

    def test_cleanup_failure_preserves_the_stopped_target(self):
        self.check_pending_cleanup('cleanup')

    def test_remaining_file_prevents_success_and_retirement(self):
        self.check_pending_cleanup('residual-file')

    def test_unexpected_child_output_is_rejected_and_not_recorded(self):
        self.check_pending_cleanup('raw-output')

    def test_container_removal_is_not_proof_of_volume_retirement(self):
        self.engine.fault = 'residual-volume'
        self.refused(self.approval())
        self.assertTrue(self.engine.removed)
        self.assertGreater(len(self.engine.volumes), 1)


class KnowledgeInventory(unittest.TestCase):
    def test_exact_knowledge_journals(self):
        from data_review import knowledge_inventory
        with TemporaryDirectory() as root:
            out = Path(root)
            for name in ('rollback-rollback', 'a-fresh', 'b-fresh'):
                with self.assertRaises(ValueError):
                    knowledge_inventory(out)
                (out / (name + '.knowledge.json')).touch()
            knowledge_inventory(out)
            (out / 'b-fresh.knowledge.json.old').touch()
            with self.assertRaises(ValueError):
                knowledge_inventory(out)
