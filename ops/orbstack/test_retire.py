"""The retirement command must refuse a different Docker target."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from retire import retire
from run import IMAGE


class ExactRetirement(unittest.TestCase):
    def test_different_label_cannot_be_removed(self):
        with TemporaryDirectory() as root:
            prior = Path(root).resolve()
            prior.chmod(0o700)
            cid, volume, label = 'a' * 64, 'b' * 64, 'turas.baseline=' + 'c' * 36
            records = {
                'a': {'target': {'branch': cid}, 'label': label},
                'baseline-intent': {'label': label},
                'A.stopped': {'container': cid, 'stopped': True, 'pending': False},
                'oracle': {'result': 'pass'},
                'cleanup-a': [{'case': 'cleanup-a'}, {'status': 'pass'}],
            }
            for name, value in records.items():
                path = prior / (name + '.json')
                path.write_text(json.dumps(value))
                path.chmod(0o400)
            info = {'Id': cid, 'Config': {'Labels': {'turas.baseline': 'wrong'},
                                         'Image': IMAGE},
                    'HostConfig': {'NetworkMode': 'none'}, 'State': {'Status': 'exited'},
                    'Mounts': [{'Type': 'volume', 'Name': volume,
                                'Destination': '/var/lib/postgresql'}]}
            calls = []
            def docker(*args):
                calls.append(args)
                if args[0] == 'inspect':
                    return json.dumps([info])
                if args[0] == 'rm':
                    return cid
                return ''
            with patch('retire.docker', docker):
                with self.assertRaisesRegex(ValueError, 'target changed'):
                    retire(prior)
                self.assertFalse(any(args[0] == 'rm' for args in calls))
                info['Config']['Labels']['turas.baseline'] = label.split('=', 1)[1]
                retire(prior)
            self.assertTrue((prior / 'A.retired.json').exists())


if __name__ == '__main__':
    unittest.main()
