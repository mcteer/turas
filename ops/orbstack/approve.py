"""Independent, offline BASE04 preflight check for a clean Git export.

Run this from an operator-owned copy outside the candidate package. The
candidate is read as data; none of its scripts execute in this process.
"""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tarfile

from run import IMAGE, archive


NODE_SHA256 = 'b8f5804352b9aa4f85b08680b5f0f9d98b3fa1f8962ba6666b81bc9d4e1bc04d'
REQUIRED = {'package.json', 'package-lock.json', 'next.config.ts', 'biome.json',
            'tsconfig.json'}
CONFIG = REQUIRED | {'turbo.json'}
MIGRATIONS = {'tests/integration/migrations/001-baseline.sql',
              'tests/integration/migrations/002-customer.sql',
              'tests/integration/migrations/003-runtime.sql',
              'tests/integration/migrations/004-knowledge.sql'}
RESEARCH = {'tests/integration/migrations/005-research.sql',
            'tests/integration/research-postgres.ts'}
DELIVERY = {'tests/integration/migrations/007-delivery.sql',
            'tests/integration/delivery-postgres.ts'}
FOLLOWUPS = {'tests/integration/migrations/006-research-followups.sql',
             'tests/integration/followups-postgres.ts'}
CI_INPUTS = {'scripts/baseline/ci-bootstrap.sh',
             'scripts/baseline/ci-dependencies.sh',
             'scripts/baseline/deepsec-info.md'}


def sha(value):
    return hashlib.sha256(value).hexdigest()


def source(path):
    parts = path.split('/')
    if (not all(re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]*', p) for p in parts) or
            any(p.endswith('.') or re.search(r'\.(pem|key|p12|pfx)$', p, re.I) or
                re.match(r'(credentials?|secrets?|tokens?|id_rsa|id_ed25519)(\.|$)', p, re.I)
                for p in parts) or path.lower().startswith('src/agent/')):
        return False
    if path in CONFIG | MIGRATIONS | RESEARCH | FOLLOWUPS | DELIVERY | CI_INPUTS | {'src/app/shell.css', 'src/app/profile.css'}:
        return True
    if parts[0] == 'agent':
        return len(parts) > 1 and path.endswith(('.md', '.ts'))
    return len(parts) > 1 and parts[0] in ('src', 'scripts', 'tests') and path.endswith(('.ts', '.tsx'))


def git(*args, cwd):
    return subprocess.run(['git', *args], cwd=cwd, capture_output=True, check=True).stdout


def checked_file(path):
    st = path.lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
        raise ValueError('nonregular package input')
    return path.read_bytes()


def exact_input(repo, revision, package):
    if not re.fullmatch('[0-9a-f]{40}', revision) or git('rev-parse', 'HEAD', cwd=repo).decode().strip() != revision:
        raise ValueError('revision is not checked-out HEAD')
    entries = []
    for raw in git('ls-tree', '-r', '-z', revision, cwd=repo).split(b'\0'):
        if not raw:
            continue
        header, path_bytes = raw.split(b'\t', 1)
        path = path_bytes.decode('ascii')
        if not source(path):
            continue
        if not header.startswith((b'100644 blob ', b'100755 blob ')):
            raise ValueError('nonregular Git input')
        content = git('show', revision + ':' + path, cwd=repo)
        if checked_file(package / path) != content:
            raise ValueError('package differs from exact Git revision')
        entries.append((path, sha(content)))
    names = {name for name, _ in entries}
    if names & DELIVERY and not (FOLLOWUPS | DELIVERY) <= names:
        raise ValueError('incomplete delivery rehearsal')
    if names & FOLLOWUPS and not (RESEARCH | FOLLOWUPS) <= names:
        raise ValueError('incomplete follow-up rehearsal')
    if len(RESEARCH.intersection(name for name, _ in entries)) == 1:
        raise ValueError('incomplete research rehearsal')
    if not REQUIRED <= {name for name, _ in entries} or not MIGRATIONS <= {name for name, _ in entries}:
        raise ValueError('missing required source')
    # The clean export may contain installed dependencies and generated output,
    # but no extra application source files or alternate layouts.
    present = set()
    for root in ('src', 'scripts', 'tests', 'agent'):
        directory = package / root
        if directory.exists():
            if directory.is_symlink():
                raise ValueError('linked source directory')
            for path in directory.rglob('*'):
                if path.is_symlink():
                    raise ValueError('linked source input')
                if path.is_file():
                    present.add(path.relative_to(package).as_posix())
    if present != {name for name, _ in entries if '/' in name}:
        raise ValueError('source inventory drift')
    allowed = CONFIG | {'src', 'scripts', 'tests', 'agent', 'node_modules', '.next', '.turbo',
                        'next-env.d.ts'}
    if {p.name for p in package.iterdir()} - allowed:
        raise ValueError('unexpected package root')
    return sha(json.dumps(sorted(entries), separators=(',', ':')).encode())


def private_record_bytes(path, limit):
    if path.is_symlink() or path.resolve() != path.absolute():
        raise ValueError('linked private record')
    parent = path.parent.stat()
    if parent.st_uid != os.getuid() or parent.st_mode & 0o077:
        raise ValueError('private directory required')
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        st = os.fstat(f.fileno())
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or
                stat.S_IMODE(st.st_mode) != 0o400 or st.st_nlink != 1 or st.st_size > limit):
            raise ValueError('invalid private record')
        raw = f.read(limit + 1)
        if len(raw) != st.st_size:
            raise ValueError('changed private record')
        return raw


def private_record(path, limit=4096):
    return json.loads(private_record_bytes(path, limit))


def verify_archive(repo, revision, package, tools, actual):
    """Check the shared staged inputs without granting either protocol."""
    expected = exact_input(repo, revision, package)
    if sha(checked_file(tools / 'bin/node')) != NODE_SHA256:
        raise ValueError('unverified Linux Node binary')
    npm = json.loads(checked_file(tools / 'lib/node_modules/npm/package.json'))
    if (npm.get('name'), npm.get('version')) != ('npm', '11.21.3'):
        raise ValueError('unverified npm version')
    runner = Path(__file__).resolve().with_name('run.py')
    bootstrap = runner.with_name('bootstrap.sh')
    required = {'input', 'storage', 'image', 'archive', 'supervisor'}
    if set(actual) != required or not re.fullmatch('[0-9a-f]{64}', actual['storage']):
        raise ValueError('invalid preflight schema')
    staged = archive(package, tools)
    with tarfile.open(fileobj=io.BytesIO(staged)) as tar:
        seen = set()
        for member in tar:
            if not member.name.startswith('app/') or member.name.startswith('app/node_modules/'):
                continue
            name = member.name[4:]
            if name in seen or not source(name) or not member.isfile() or \
                    tar.extractfile(member).read() != checked_file(package / name):
                raise ValueError('staged application differs from Git package')
            seen.add(name)
    expected_paths = {name for name in CONFIG if (package / name).exists()}
    for root in ('src', 'scripts', 'tests', 'agent'):
        directory = package / root
        if directory.exists():
            expected_paths.update(path.relative_to(package).as_posix()
                                  for path in directory.rglob('*') if path.is_file())
    if seen != expected_paths:
        raise ValueError('staged application inventory drift')
    checks = {'input': expected, 'image': IMAGE,
              'archive': sha(staged),
              'supervisor': sha(checked_file(runner) + checked_file(bootstrap))}
    if any(actual[key] != value for key, value in checks.items()):
        raise ValueError('preflight differs from independently checked inputs')


def verify(repo, revision, package, tools, preflight):
    actual = private_record(preflight)
    verify_archive(repo, revision, package, tools, actual)
    return {'reviewer': 'automated_base04', 'approved': True, 'review': actual,
            'revision': revision, 'method': 'git-and-offline-archive-v1'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('repo', type=Path)
    parser.add_argument('revision')
    parser.add_argument('package', type=Path)
    parser.add_argument('tools', type=Path)
    parser.add_argument('preflight', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    paths = [args.repo, args.package, args.tools, args.preflight, args.output]
    paths = [path.absolute() for path in paths]
    if (len({str(path) for path in paths}) != len(paths) or
            any(paths[-1].is_relative_to(p) for p in paths[:3]) or
            paths[-1].parent.stat().st_uid != os.getuid() or
            paths[-1].parent.stat().st_mode & 0o077):
        raise ValueError('output must be in an external private directory')
    result = verify(paths[0], args.revision, paths[1], paths[2], paths[3])
    with paths[-1].open('x') as f:
        json.dump(result, f)
    paths[-1].chmod(0o400)
    print('independent preflight accepted', args.revision)


if __name__ == '__main__':
    main()
