import copy
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import time
import unittest
from unittest.mock import patch
import handoff
from request import request
from handoff import binding, validate_pair
from run import target, digest, save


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
            save(out / 'ready', 9999999999)  # valid (unexpired) approval window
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


class Protocol(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.out = Path(folder.name)
        self.cid = 'a' * 64
        self.result = ['processed:5:ALDER', 'unavailable', 'unavailable']

    def test_parent_owner_and_privacy(self):
        with patch('os.getuid', return_value=os.getuid() + 1), self.assertRaises(ValueError):
            handoff.private_output_dir(self.out / 'foreign')
        self.out.chmod(0o750)
        with self.assertRaises(ValueError):
            handoff.private_output_dir(self.out / 'shared')

    def test_prior_records(self):
        save(self.out / 'original', {})
        record = self.out / 'pair.json'
        record.symlink_to('original')
        with self.assertRaises(ValueError):
            handoff.load(self.out, 'pair')
        record.unlink()
        save(record, 'x' * 1000000)
        with self.assertRaises(ValueError):
            handoff.load(self.out, 'pair')
        record.unlink()
        save(record, {})
        self.assertEqual(handoff.load(self.out, 'pair'), {})
        os.link(record, self.out / 'alias')
        with self.assertRaises(ValueError):
            handoff.load(self.out, 'pair')

    def test_private_ready_and_directory(self):
        save(self.out / 'original', 9999999999)
        ready = self.out / 'ready'
        ready.symlink_to('original')
        with self.assertRaises(ValueError):
            request(self.out, 0)
        ready.unlink()
        save(ready, 9999999999)
        self.out.chmod(0o755)
        with self.assertRaises(ValueError):
            request(self.out, 0)
        self.assertFalse((self.out / 'request').exists())

    def test_duplicate_before_and_during_link(self):
        save(self.out / 'ready', 9999999999)
        with patch('os.link', side_effect=FileExistsError), self.assertRaises(ValueError):
            request(self.out, 0)
        (self.out / 'request').touch()
        with patch('os.link') as link, self.assertRaises(ValueError):
            request(self.out, 0)
        link.assert_not_called()
        self.assertEqual(list(self.out.glob('request-*')), [])

    def test_readiness_withdrawn_during_publish(self):
        save(self.out / 'ready', 9999999999)
        link = os.link
        def withdraw(src, dst):
            (self.out / 'ready').unlink()
            link(src, dst)
        with patch('os.link', withdraw), self.assertRaises(ValueError):
            request(self.out, 0)

    def test_fast_acceptance_and_private_delivery(self):
        link = os.link
        for symlink in (False, True):
            out = handoff.private_output_dir(self.out / str(symlink))
            save(out / 'ready', 9999999999)
            def finish(src, dst):
                link(src, dst)
                token = dst.read_text()
                (out / 'ready').rename(out / ('accepted-' + token))
                save(out / 'receipt', dict(request=token, result=self.result))
                if symlink:
                    (out / 'delivered.json').symlink_to('receipt')
                else:
                    (out / 'receipt').rename(out / 'delivered.json')
            with patch('os.link', finish), patch('builtins.print') as output:
                if symlink:
                    with self.assertRaises(RuntimeError):
                        request(out, 1)
                    output.assert_not_called()
                else:
                    request(out, 1)
                    output.assert_called_once_with('read-a:', *self.result)

    def operate(self, token=None, fault=None):
        pair = {'A': target('a', self.cid)}
        calls = []
        self.calls = calls
        def docker(*args, **kwargs):
            calls.append(args)
            if fault == 'stop' and args[0] == 'stop':
                raise OSError('stop failed')
            if args == ('inspect', self.cid):
                return '[{}]'
            if args[0] == 'inspect':
                if args[2] == '{{.State.Status}}':
                    return 'running' if fault == 'stop' else 'exited'
                if fault == 'inspect':
                    raise OSError('inspection')
                return 'running none ' + handoff.IMAGE + (' changed' if fault == 'drift' else ' owner')
        def publish(*args, **kwargs):
            if token:
                record = self.out / 'request'
                record.write_text(token)
                record.chmod(0o400)
        with patch('handoff.docker', docker), patch('handoff.lifecycle', return_value='safe'), \
                patch('handoff.certificate', return_value='pin'), patch('builtins.print', publish), \
                patch('handoff.exercise', return_value=self.result,
                      side_effect=RuntimeError('primary') if fault in ('drift', 'inspect') else None):
            handoff.deliver(self.out, time.time() + 300, pair, {'lifecycle': 'safe'},
                            'turas.baseline=owner', 'pin', b'')

    def assert_failed(self):
        self.assertTrue((self.out / 'failed').exists())
        self.assertFalse((self.out / 'ready').exists())
        self.assertFalse((self.out / 'delivered.json').exists())

    def test_wait_timeout(self):
        with patch('time.monotonic', side_effect=[0, 301]), self.assertRaisesRegex(ValueError, 'expired'):
            self.operate()
        self.assert_failed()
        self.assertEqual(self.calls, [])

    def test_invalid_request(self):
        with self.assertRaisesRegex(ValueError, 'invalid'):
            self.operate('invalid')
        self.assert_failed()
        self.assertEqual(self.calls, [])

    def test_delivery_after_verified_stop(self):
        token = 'a' * 32
        self.operate(token)
        self.assertFalse((self.out / 'ready').exists())
        self.assertTrue((self.out / ('accepted-' + token)).exists())
        self.assertFalse((self.out / 'failed').exists())
        self.assertEqual(handoff.load(self.out, 'stopped'), dict(container=self.cid, stopped=True))
        self.assertEqual(handoff.load(self.out, 'delivered'), dict(request=token, result=self.result))

    def test_stop_failure_prevents_delivery(self):
        with self.assertRaisesRegex(OSError, 'stop failed'):
            self.operate('a' * 32, 'stop')
        self.assertFalse((self.out / 'stopped.json').exists())
        self.assert_failed()

    def test_delivery_failure(self):
        rename = Path.rename
        def fail_delivery(path, destination):
            if destination.name == 'delivered.json':
                raise OSError('delivery')
            return rename(path, destination)
        with patch.object(Path, 'rename', fail_delivery), self.assertRaisesRegex(OSError, 'delivery'):
            self.operate('a' * 32)
        self.assert_failed()

    def test_cleanup_preserves_error_and_stops_exact_container(self):
        for fault in ('drift', 'inspect'):
            with self.subTest(fault=fault), TemporaryDirectory() as folder:
                self.out = Path(folder)
                with self.assertRaisesRegex(RuntimeError, 'primary') as caught:
                    self.operate('a' * 32, fault)
                self.assertIsNotNone(caught.exception.__cause__)
                self.assertIn(('stop', '-t', '2', self.cid), self.calls)
                self.assertTrue((self.out / 'stopped.json').exists())
                self.assert_failed()

    def test_exercise_cleanup_preserves_failure(self):
        pair = {k.upper(): target(k, k * 64) for k in 'ab'}
        with patch('handoff.docker', side_effect=[None, RuntimeError('primary'), OSError('cleanup')]), \
                patch('handoff.certificate', return_value='pin'), self.assertRaisesRegex(RuntimeError, 'primary') as caught:
            handoff.exercise(pair, dict(input='input', storage='storage'), self.out, 'pin', 'c' * 32, time.time()+60)
        self.assertIsInstance(caught.exception.__cause__, OSError)
