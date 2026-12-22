import unittest
from tempfile import TemporaryDirectory
from pathlib import Path
import json
from run import approved
from run import check_context, target, envelope


class Supervisor(unittest.TestCase):
    def test_context(self):
        check_context('unix:///Users/test/.orbstack/run/docker.sock', 'OrbStack')
        for url, os_name in [('tcp://remote', 'OrbStack'), ('unix:///var/run/docker.sock', 'Linux')]:
            with self.assertRaises(ValueError):
                check_context(url, os_name)

    def test_authority(self):
        with self.assertRaises(ValueError):
            target('a', 'not-a-container')
        pair = {k.upper(): target(k, k * 64) for k in 'ab'}
        def grant(name, completed):
            return envelope(name, pair, completed, 'f' * 64, 'e' * 64)['grant']
        for name in ['fresh-b', 'recovery-a', 'read-a', 'unknown']:
            with self.assertRaises(ValueError):
                grant(name, [])
        self.assertEqual(grant('cleanup-b', [])['operations'], ['cleanup'])
        self.assertNotIn('extension', grant('fresh-a', [])['operations'])
        self.assertEqual(grant('fresh-b', ['fresh-a'])['isolatedHost'], pair['B']['host'])
        pair['B'] = target('b', 'a' * 64)
        with self.assertRaises(ValueError):
            grant('fresh-a', [])

    def test_review(self):
        with TemporaryDirectory() as private:
            root = Path(private).resolve()
            file = root / 'review.json'
            review = {'storage': 'test'}
            file.write_text(json.dumps(review))
            file.chmod(0o400)
            with self.assertRaises(ValueError):
                approved(file, review, [])
            file.unlink()
            file.write_text(json.dumps(dict(reviewer='independent', approved=True, review=review)))
            file.chmod(0o400)
            approved(file, review, [])
            for contents, forbidden in [({}, []), (review, [root])]:
                with self.assertRaises(ValueError):
                    approved(file, contents, forbidden)
            link = root / 'link'
            link.symlink_to(file)
            with self.assertRaises(ValueError):
                approved(link, review, [])
