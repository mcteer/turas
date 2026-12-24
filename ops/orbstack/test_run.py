import io
import json
import os
from pathlib import Path
import tarfile
from tempfile import TemporaryDirectory
import unittest
from run import approved, archive
from run import check_context, target, envelope


class Archive(unittest.TestCase):
    migrations = ('tests/integration/migrations/001-baseline.sql',
                  'tests/integration/migrations/002-customer.sql')

    def setUp(self):
        private = TemporaryDirectory()
        self.addCleanup(private.cleanup)
        root = Path(private.name).resolve()
        self.package, self.tools = root / 'app', root / 'tools'
        self.files = ('package.json', 'package-lock.json', 'biome.json', 'next.config.ts',
                      'turbo.json', 'tsconfig.json', 'src/app/page.tsx', 'scripts/check.ts',
                      'tests/check.test.ts', *self.migrations)
        for name in self.files:
            self.write(name)
        (self.package / 'package-lock.json').write_text(json.dumps({'packages': {
            'node_modules/pg': {'dependencies': {'pg-types': '*'}},
            'node_modules/pg-types': {}, 'node_modules/typescript': {}}}))
        self.deps = ('node_modules/pg/index.js', 'node_modules/pg-types/index.js',
                     'node_modules/typescript/index.js')
        for name in (*self.deps, 'node_modules/unused/index.js', '.next/out.js',
                     '.turbo/cache', 'next-env.d.ts'):
            self.write(name)
        for name in ('bin/node', 'lib/node_modules/npm/bin/npm-cli.js'):
            path = self.tools / name
            path.parent.mkdir(parents=True)
            path.write_text(name)

    def write(self, name):
        path = self.package / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(name)
        return path

    def test_archive_matches_reviewed_application_with_and_without_agent(self):
        runtime = ('agent/instructions.md', 'agent/skills/Example-v1.2/SKILL.md',
                   'agent/01_shared/tools.ts')
        for extra in ((), runtime):
            for name in extra:
                self.write(name)
            expected = {'app/' + name: (self.package / name).read_bytes()
                        for name in (*self.files, *extra, *self.deps)}
            expected['usr/local/bin/node'] = b'bin/node'
            expected['usr/local/lib/node_modules/npm/bin/npm-cli.js'] = b'lib/node_modules/npm/bin/npm-cli.js'
            blob = archive(self.package, self.tools)
            with tarfile.open(fileobj=io.BytesIO(blob)) as tar:
                self.assertCountEqual(tar.getnames(), expected)
                for member in tar:
                    self.assertTrue(member.isfile())
                    self.assertEqual(tar.extractfile(member).read(), expected[member.name])

    def test_archive_rejects_unreviewed_or_missing_migrations(self):
        for name in ('003-unreviewed.sql', '002-customer-extra.sql'):
            path = self.write('tests/integration/migrations/' + name)
            with self.assertRaisesRegex(ValueError, 'unexpected source'):
                archive(self.package, self.tools)
            path.unlink()
        for name in self.migrations:
            (self.package / name).unlink()
            with self.assertRaises(ValueError):
                archive(self.package, self.tools)
            self.write(name)

    def test_refuse_alternate_layouts_and_private_or_unsafe_segments(self):
        for name in ('Agent/tools.ts', 'agents/skills/example.md', 'src/agent/tool.ts',
                     'src/AgEnT/tool.ts', 'agent/tool.tsx', 'agent/tool.MD', 'agent/secret.ts',
                     'agent/.hidden.ts', 'agent/_name.ts', 'agent/-private/file.md',
                     'agent/with space/file.ts', 'agent/a\\b.ts', 'src/Private/index.ts',
                     'scripts/docs/task.ts', 'tests/Secrets.ts', 'design-references/skill.md',
                     'agent/empty/.env', 'agent/keys.pem/a.ts', 'agent/keys.key/a.ts',
                     'agent/keys.P12/a.ts', 'agent/keys.PfX/a.ts', 'agent/id_rsa.md',
                     'agent/skills/example/SKILL.json') + tuple(
                         'agent/skills/' + part + '/SKILL.md' for part in (
                             'design-references', 'PRIVATE', 'specs', 'docs', 'dist', 'build',
                             'coverage', 'node_modules', 'Credentials', 'secrets', 'tokens',
                             'test-results', 'playwright-report', 'input.sha256', 'id_rsa',
                             'ID_ED25519', 'trailing.')):
            with self.subTest(name=name):
                path = self.write(name)
                with self.assertRaises(ValueError):
                    archive(self.package, self.tools)
                path.unlink()
                for parent in path.parents:
                    if parent == self.package or any(parent.iterdir()):
                        break
                    parent.rmdir()

    def test_refuse_case_aliases_even_on_a_case_insensitive_host(self):
        from unittest.mock import patch
        source = self.write('agent/Example.ts')
        original = Path.iterdir

        def entries(path):
            yield from original(path)
            if path == source.parent:
                yield path / 'example.ts'

        with patch.object(Path, 'iterdir', entries), self.assertRaisesRegex(ValueError, 'alias'):
            archive(self.package, self.tools)

    def test_generated_outputs_must_not_alias_sources(self):
        path = self.package / '.next'
        (path / 'out.js').unlink()
        path.rmdir()
        path.symlink_to(self.package / 'src')
        with self.assertRaises(ValueError):
            archive(self.package, self.tools)

    def test_refuse_empty_or_linked_runtime_inputs(self):
        agent = self.package / 'agent'
        for target in (self.package / 'src', self.package / 'missing'):
            agent.symlink_to(target)
            with self.assertRaises(ValueError):
                archive(self.package, self.tools)
            agent.unlink()
        agent.mkdir()
        with self.assertRaises(ValueError):
            archive(self.package, self.tools)
        original = self.tools / 'other.ts'
        original.write_text('other')
        for link in (os.link, os.symlink):
            link(original, agent / 'example.ts')
            with self.assertRaises(ValueError):
                archive(self.package, self.tools)
            (agent / 'example.ts').unlink()


class Supervisor(unittest.TestCase):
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
