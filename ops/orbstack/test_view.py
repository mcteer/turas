"""Contract tests for the disposable VIEW supervisor."""
import unittest
from view import admit, check_results, verify_target


class AdmissionTests(unittest.TestCase):
    def setUp(self):
        self.target = dict(owner='5'*32, network='none', ports={}, mounts=[],
                           id='a'*64, running=True)

    def test_exact_run_only(self):
        verify_target(self.target, '5'*32, 'a'*64)
        for key, value in [('owner', '4'*32), ('id','b'*64), ('running',False),
                           ('network','bridge'), ('ports',{'3000/tcp':[{}]}),
                           ('mounts',[{'Type':'bind'}])]:
            with self.subTest(key=key), self.assertRaises(ValueError):
                verify_target(dict(self.target, **{key:value}), '5'*32, 'a'*64)

    def test_fresh_inputs(self):
        used=set()
        admit('5'*32,'a'*64,'a'*64,100,101,used)
        for key, digest, expiry in [('5'*32,'a'*64,101), ('6'*32,'b'*64,101),
                                    ('7'*32,'a'*64,100), ('production','a'*64,101)]:
            with self.assertRaises(ValueError):
                admit(key,digest,'a'*64,100,expiry,used)

    def test_suite_identity(self):
        success={'id':'shell','status':'passed','version':1}
        check_results(['shell'],[success])
        for rows in [[],[success,success],[dict(success,status='skipped')],
                     [dict(success,id='other')],[dict(success,version=2)]]:
            with self.assertRaises(ValueError):
                check_results(['shell'],rows)

    def test_retirement_on_interruption(self):
        import json
        from view import isolated_browser
        calls = []

        def command(*args):
            calls.append(args)
            return {'context':'unix:///Users/test/.orbstack/run/docker.sock',
                    'info':'OrbStack', 'create':'a'*64,
                    'inspect':json.dumps([{'Id':'a'*64, 'Config':{'Labels':{'turas.view':'5'*32}},
                                           'HostConfig':{'NetworkMode':'none'},'Mounts':[],
                                           'NetworkSettings':{'Ports':{}},'State':{'Running':True}}])
                    }.get(args[0],'')

        with self.assertRaises(InterruptedError), isolated_browser('5'*32,command):
            raise InterruptedError()
        self.assertEqual(calls[-2],('rm','a'*64))
        self.assertIn('id='+'a'*64,calls[-1])


class JoinedEvidence(unittest.TestCase):
    def test_incomplete_mixed_and_sensitive_records_are_refused(self):
        from view_join import phases
        run, owner, digest = '4'*32, '1'*32, '2'*64
        from hashlib import sha256
        target = dict(alias='a',container='8'*64)
        binding = dict(owner=owner, alias='a',target=sha256(target['container'].encode()).hexdigest())
        records = dict(intent=dict(**binding, run=run, package=digest),
                       retired=dict(owner=owner, run=run, retired=True))
        for phase in ('before', 'after'):
            records[phase] = dict(**binding, run=run, phase=phase, version=1, simulated=True,
                                  seconds=2.3, passed=True, suites=[])
        suites = [dict(id=name, version=1, status='passed') for name in ('knowledge','research','review')]
        records['after']['suites'] = suites
        for bad in [suites[::2], suites[1:], suites + suites[:1], suites[::-1],
                    *[[suites[0], dict(suites[1], **fields), suites[2]] for fields in
                      [dict(status='skipped'),dict(status='failed'),dict(version=True),dict(version=2)]]]:
            with self.assertRaises(ValueError):
                phases({**records,'after':dict(records['after'], suites=bad)}, run, digest, set(), target)
        for wrong in [dict(target, alias='b'),dict(target,container='7'*64)]:
            with self.assertRaises(ValueError):
                phases(records,run,digest,set(),wrong)
        owners = set()
        self.assertEqual(phases(records, run, digest, owners, target), [2.3, 2.3])
        with self.assertRaises(ValueError):
            phases(records, run, digest, owners, target)
        for field in records:
            with self.assertRaises(ValueError):
                phases({k:v for k,v in records.items() if k != field}, run, digest, set(), target)
        for field, change in [('intent', dict(package='3'*64)), ('retired', dict(retired=False)),
                              ('before', dict(run='5'*32)), ('after', dict(phase='before')),
                              ('before', dict(alias='b')), ('after',dict(target='7'*64)), ('before', dict(simulated=False)), ('after', dict(version=True)),
                              ('after', dict(seconds=float('nan'))), ('before', dict(text='private'))]:
            with self.subTest(field=field, change=change), self.assertRaises(ValueError):
                phases({**records, field:dict(records[field], **change)}, run, digest, set(), target)


class MarkerTests(unittest.TestCase):
    def test_partial_marker_is_invisible_and_replay_cannot_replace(self):
        import subprocess
        import tempfile
        import time
        from pathlib import Path
        from view import PUBLISH_MARKER
        with tempfile.TemporaryDirectory(dir='.') as folder:
            target = Path(folder) / 'view-before'
            command = ['sh', '-ec', PUBLISH_MARKER, 'mark', str(target)]
            with subprocess.Popen(command, stdin=subprocess.PIPE) as writer:
                try:
                    writer.stdin.write(b'a')
                    writer.stdin.flush()
                    end = time.monotonic() + 2
                    while not list(Path(folder).iterdir()) and time.monotonic() < end:
                        time.sleep(.01)
                    self.assertTrue(list(Path(folder).iterdir()))
                    self.assertFalse(target.exists())
                finally:
                    writer.communicate(b'b' * 35, timeout=3)
                self.assertEqual(writer.returncode, 0)
            self.assertEqual(target.stat().st_mode & 0o777, 0o444)
            self.assertEqual(target.stat().st_nlink, 1)
            self.assertNotEqual(subprocess.run(command, input=b'x' * 36).returncode, 0)
            self.assertEqual(target.read_bytes(), b'a' + b'b' * 35)
            self.assertEqual(list(Path(folder).iterdir()), [target])
