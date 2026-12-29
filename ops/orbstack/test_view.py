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
