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
        state = dict(Id='a' * 64, Image=IMAGE.split('@')[1], Path='sleep', Args=['infinity'],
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
