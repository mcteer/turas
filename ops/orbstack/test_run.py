import unittest
from tempfile import TemporaryDirectory
from pathlib import Path
import json
from run import approved, archive
from run import check_context, target, envelope


class Supervisor(unittest.TestCase):
    def test_archive_rejects_unreviewed_migrations(self):
        with TemporaryDirectory() as private:
            root = Path(private).resolve()
            for directory in ('bin', 'lib/node_modules/npm', 'src', 'scripts',
                              'tests/integration/migrations', 'node_modules/pg', 'node_modules/typescript'):
                (root / directory).mkdir(parents=True)
            for name in ('bin/node', 'package.json', 'biome.json', 'next.config.ts',
                         'turbo.json', 'tsconfig.json'):
                (root / name).touch()
            (root / 'package-lock.json').write_text(json.dumps({'packages': {
                'node_modules/pg': {}, 'node_modules/typescript': {}}}))
            migrations = root / 'tests/integration/migrations'
            for name in ('001-baseline.sql', '002-customer.sql'):
                (migrations / name).touch()
            self.assertTrue(archive(root, root))
            for name in ('003-unreviewed.sql', '002-customer-extra.sql'):
                (migrations / name).touch()
                with self.assertRaisesRegex(ValueError, 'unexpected source'):
                    archive(root, root)
                (migrations / name).unlink()

    def test_interrupted_preflight_reconciles_exact_container_and_volume(self):
        from unittest.mock import patch
        from run import IMAGE, attest
        cid, volume = 'a' * 64, 'b' * 64
        for fault in ('create', 'start', 'foreign', 'volume'):
            removed = []
            labels = {}

            def engine(action, *args, **kwargs):
                if action == 'create':
                    key, label = args[args.index('--label') + 1].split('=', 1)
                    labels[key] = label
                    if fault == 'create':
                        raise TimeoutError()
                    return cid
                if action == 'ps':
                    return '' if removed else cid
                if action == 'inspect':
                    return json.dumps([dict(Id=cid, Config=dict(Image=IMAGE,
                        Labels={} if fault == 'foreign' else labels), HostConfig=dict(NetworkMode='none'),
                        Mounts=[dict(Name=volume, Type='volume', Destination='/var/lib/postgresql')])])
                if action == 'start':
                    raise TimeoutError()
                if action == 'rm':
                    self.assertEqual(args, ('-fv', cid))
                    removed.append(cid)
                    return cid
                if action == 'volume':
                    return volume if fault == 'volume' else ''
                self.fail('unexpected preflight command: ' + action)

            with patch('run.docker', side_effect=engine):
                with self.assertRaises(ValueError if fault in ('foreign', 'volume') else TimeoutError):
                    attest(b'fixture', b'bootstrap')
            self.assertEqual(removed, [] if fault == 'foreign' else [cid])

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
