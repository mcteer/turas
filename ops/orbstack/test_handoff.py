import copy
import unittest
from handoff import binding, validate_pair
from run import target, digest


class Handoff(unittest.TestCase):
    def setUp(self):
        self.pair = {letter.upper(): target(letter, letter * 64) for letter in 'ab'}
        self.manifest = {'version': 1, 'digest': 'f' * 64}
        self.proofs = dict(manifest=self.manifest, cleanup=[])
        for k, t in self.pair.items():
            label = k.lower()
            common = dict(run=t['id'], target=digest([t['project'], t['branch'], t['database']]),
                          manifest=self.manifest, mode='real', input='1' * 64)
            self.proofs[label] = dict(common, case='fresh-' + label, id='start-' + label)
            self.proofs['cleanup'].append(dict(common, case='cleanup-' + label, start='start-' + label,
                                               verified=True, controls=True, remaining=0))
        self.proofs['recovery'] = dict(self.proofs['a'], case='recovery-a', receiptCount=1)

    def test_cleanup_before_handoff(self):
        validate_pair(self.pair, self.proofs, self.manifest['digest'])
        for field, value in [('controls', False), ('remaining', 1), ('start', 'start-b'),
                             ('case', 'cleanup-b'), ('target', 'wrong'), ('mode', 'simulated')]:
            bad = copy.deepcopy(self.proofs)
            bad['cleanup'][0][field] = value
            with self.assertRaises(ValueError):
                validate_pair(self.pair, bad, self.manifest['digest'])
        with self.assertRaises(ValueError):
            validate_pair(self.pair, self.proofs, '0' * 64)

    def test_reader_has_no_operator_authority(self):
        def issue(name, actor, run='c' * 32):
            return binding(name, actor, self.pair, run, 'e' * 64, self.manifest,
                           'd' * 32, '12345678-1234-4123-8123-123456789012')['grant']
        for name, actor in [('handoff-a', 'local-reader'), ('read-a', 'local-operator'),
                            ('cleanup-handoff-a', 'local-helper'), ('fresh-a', 'local-operator')]:
            with self.assertRaises(ValueError):
                issue(name, actor)
        with self.assertRaises(ValueError):
            issue('read-a', 'local-reader', 'a' * 32)
        reader = issue('read-a', 'local-reader')
        self.assertEqual(reader['operations'], ['read'])
        self.assertEqual(reader['uid'], 1003)
        self.assertNotEqual(reader['id'], issue('read-a', 'local-helper')['id'])

    def test_request_rejects_expired_and_stale_delivery(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from request import request
        with TemporaryDirectory() as name:
            out = Path(name)
            (out / 'ready').write_text('0')
            (out / 'delivered.json').write_text('["processed:5:ALDER","unavailable","unavailable"]')
            with self.assertRaises(ValueError):
                request(out)
            self.assertFalse((out / 'request').exists())

    def test_revoke_approval_consumed_once(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from time import time
        from handoff import consume
        with TemporaryDirectory() as name:
            prior = Path(name)
            verdict = dict(operation='revoke-delayed-partner-W1-1', nonce='e' * 32, expires=time() + 300)
            consume(prior, verdict)
            with self.assertRaises(FileExistsError):
                consume(prior, verdict)
            with self.assertRaises(ValueError):
                consume(prior, dict(operation='revoke-delayed-partner-W1-1', nonce='b' * 32, expires=time() - 1))

    def test_new_lifecycle_or_changed_volume_invalidates_approval(self):
        from handoff import lifecycle, IMAGE
        # Regression: docker inspect's .Image is the image ID, NOT the registry manifest
        # digest. A genuinely safe retained instance must still pass the gate.
        state = dict(Id='a' * 64, Image='sha256:' + 'b' * 64, Path='sleep', Args=['infinity'],
                     Config=dict(Image=IMAGE, Labels={'turas.baseline':'owner'}),
                     HostConfig=dict(Privileged=False, NetworkMode='none', PortBindings={},
                                     SecurityOpt=['no-new-privileges'], RestartPolicy={'Name':'no'}),
                     State=dict(Status='exited', StartedAt='one', FinishedAt='two'),
                     Mounts=[dict(Type='volume', Name='isolated', Destination='/var/lib/postgresql')])
        def fingerprint():
            return lifecycle(state, 'a' * 64, 'turas.baseline=owner')
        first = fingerprint()
        state['State']['StartedAt'] = 'other'
        self.assertNotEqual(first, fingerprint())
        state['State']['StartedAt'] = 'one'
        state['Mounts'][0]['Name'] = 'replacement'
        self.assertNotEqual(first, fingerprint())
        state['HostConfig']['Privileged'] = True
        with self.assertRaises(ValueError):
            fingerprint()

    def test_request_receipt_deadline_is_generous_and_injectable(self):
        # Regression (DeepSec): a fixed 120s receipt deadline was shorter than the
        # operator's worst-case post-request work (pg_ctl 30s+20s waits + exercise() +
        # docker), so a *successful* handoff was reported 'unavailable'. The default must
        # comfortably exceed that work; the deadline is injectable and honored.
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from request import request, RECEIPT_TIMEOUT_SECONDS
        self.assertGreaterEqual(RECEIPT_TIMEOUT_SECONDS, 600)
        with TemporaryDirectory() as name:
            out = Path(name)
            (out / 'ready').write_text('9999999999')  # valid (unexpired) approval window
            with self.assertRaises(RuntimeError):
                request(out, timeout_seconds=0)  # zero budget surfaces 'unavailable'
            self.assertTrue((out / 'request').exists())

    def test_private_output_dir_rejects_writable_parent(self):
        # Regression (DeepSec, MEDIUM): the two-person-control receipts live in the output
        # evidence dir; its parent must not be group/world-writable (else the dir could be
        # swapped out from under us) and the dir itself is created owner-only.
        import os
        from pathlib import Path
        from tempfile import TemporaryDirectory
        from handoff import private_output_dir
        with TemporaryDirectory() as name:
            parent = Path(name)
            os.chmod(parent, 0o700)
            out = parent / 'evidence'
            private_output_dir(out)
            self.assertEqual(out.stat().st_mode & 0o077, 0)  # owner-only
            os.chmod(parent, 0o775)  # group-writable parent
            with self.assertRaises(ValueError):
                private_output_dir(parent / 'evidence2')
            os.chmod(parent, 0o700)  # restore so cleanup can recurse
