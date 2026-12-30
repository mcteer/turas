"""Offline denial checks for the independent preflight reviewer."""

import json
from pathlib import Path
import shutil
import subprocess
from tempfile import TemporaryDirectory
import unittest

from approve import exact_input, private_record, source
from approve_handoff import clean_check


class IndependentPreflight(unittest.TestCase):
    def test_ci_inputs_are_part_of_the_reviewed_package(self):
        for name in ('scripts/baseline/ci-bootstrap.sh',
                     'scripts/baseline/ci-dependencies.sh',
                     'scripts/baseline/deepsec-info.md'):
            self.assertTrue(source(name), name)

    def test_only_reviewed_app_styles_are_exported(self):
        for name in ('src/app/shell.css', 'src/app/profile.css'):
            self.assertTrue(source(name), name)
        for name in ('src/app/global.css', 'src/view/shell.css', 'tests/profile.css'):
            self.assertFalse(source(name), name)

    def test_handoff_clean_check_rejects_missing_or_skipped_stage(self):
        with TemporaryDirectory() as root:
            path = Path(root) / 'check.txt'
            stages = ['lint', 'typecheck', 'test', 'security', 'build', 'smoke']
            def transcript(skipped=0, missing=None):
                records = []
                for name in stages:
                    if name != missing:
                        record = {'name': name, 'code': 0, 'elapsed': 1}
                        if name == 'test':
                            record.update(tests=302, failures=0, skipped=skipped)
                        records.append('check: ' + json.dumps(record, separators=(',', ':')))
                return '\n> turas@0.0.0 check\n> node scripts/baseline/check.ts\n' + '\n'.join(records) + '\ncheck: pass\n'
            path.write_text(transcript())
            path.chmod(0o600)
            self.assertEqual(len(clean_check(path)), 64)
            for changed in (transcript(skipped=1), transcript(missing='security')):
                path.write_text(changed)
                with self.assertRaises(ValueError):
                    clean_check(path)

    def test_exact_revision_rejects_changed_and_extra_source(self):
        with TemporaryDirectory() as root:
            repo, package = Path(root) / 'repo', Path(root) / 'package'
            repo.mkdir()
            package.mkdir()
            files = [
                'package.json', 'package-lock.json', 'next.config.ts', 'biome.json',
                'tsconfig.json', 'turbo.json', 'src/main.ts', 'scripts/check.ts',
                'tests/check.ts', 'tests/integration/migrations/001-baseline.sql',
                'tests/integration/migrations/002-customer.sql',
                'tests/integration/migrations/003-runtime.sql',
                'tests/integration/migrations/004-knowledge.sql',
            ]
            for name in files:
                source = repo / name
                source.parent.mkdir(parents=True, exist_ok=True)
                source.write_text(name)
            def git(*args):
                return subprocess.run(['git', *args], cwd=repo, check=True,
                                      capture_output=True).stdout.decode().strip()
            git('init', '-q')
            git('add', '.')
            git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
                'commit', '-qm', 'fixture')
            revision = git('rev-parse', 'HEAD')
            for name in files:
                target = package / name
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(repo / name, target)
            self.assertEqual(len(exact_input(repo, revision, package)), 64)
            changed = package / 'src/main.ts'
            changed.write_text('one byte changed')
            with self.assertRaisesRegex(ValueError, 'differs'):
                exact_input(repo, revision, package)
            changed.write_text('src/main.ts')
            extra = package / 'tests/extra.ts'
            extra.write_text('extra')
            with self.assertRaisesRegex(ValueError, 'inventory drift'):
                exact_input(repo, revision, package)

    def test_private_preflight_requires_read_only_regular_record(self):
        with TemporaryDirectory() as root:
            directory = Path(root).resolve()
            directory.chmod(0o700)
            path = directory / 'preflight.json'
            path.write_text(json.dumps({'input': 'fixture'}))
            path.chmod(0o400)
            self.assertEqual(private_record(path)['input'], 'fixture')
            path.chmod(0o600)
            with self.assertRaisesRegex(ValueError, 'invalid private record'):
                private_record(path)
            path.chmod(0o400)
            link = directory / 'link.json'
            link.symlink_to(path)
            with self.assertRaisesRegex(ValueError, 'linked private record'):
                private_record(link)


if __name__ == '__main__':
    unittest.main()
