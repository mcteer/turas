"""Create a clean, offline installed BASE04 package from an exact Git revision."""

import argparse
import os
from pathlib import Path
import re
import subprocess

from approve import git, source


def export(repo, revision, host_node, output):
    if (not re.fullmatch('[0-9a-f]{40}', revision) or
            git('rev-parse', 'HEAD', cwd=repo).decode().strip() != revision):
        raise ValueError('revision is not checked-out HEAD')
    if output.exists() or output.is_relative_to(repo) or output.is_relative_to(host_node):
        raise ValueError('new external package directory required')
    names = []
    for raw in git('ls-tree', '-r', '-z', revision, cwd=repo).split(b'\0'):
        if not raw:
            continue
        header, path_bytes = raw.split(b'\t', 1)
        name = path_bytes.decode('ascii')
        if source(name):
            if not header.startswith((b'100644 blob ', b'100755 blob ')):
                raise ValueError('nonregular Git input')
            names.append(name)
    if not names:
        raise ValueError('empty application partition')
    if host_node.name != 'node' or not host_node.is_file():
        raise ValueError('pinned host Node required')
    npm = host_node.parent.parent / 'lib/node_modules/npm/bin/npm-cli.js'
    if not npm.is_file():
        raise ValueError('pinned host npm required')
    def checked(command, **kwargs):
        result = subprocess.run(command, capture_output=True, **kwargs)
        if result.returncode:
            raise RuntimeError('package preparation failed')
        return result.stdout
    if checked([str(host_node), '--version']).strip() != b'v24.24.0' or \
            checked([str(host_node), str(npm), '--version']).strip() != b'11.21.3':
        raise ValueError('unpinned host toolchain')
    output.mkdir(mode=0o700)
    try:
        for name in names:
            target = output / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(git('show', revision + ':' + name, cwd=repo))
        env = os.environ.copy()
        env['PATH'] = str(host_node.parent) + os.pathsep + env.get('PATH', '')
        checked([str(host_node), str(npm), 'ci', '--offline', '--ignore-scripts',
                 '--no-audit', '--no-fund'], cwd=output, env=env)
    except Exception:
        # An incomplete package must never look like an admitted input.
        import shutil
        shutil.rmtree(output)
        raise
    print('clean package ready', revision, len(names))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('repo', type=Path)
    parser.add_argument('revision')
    parser.add_argument('host_node', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    export(args.repo.resolve(), args.revision, args.host_node.resolve(),
           args.output.absolute())


if __name__ == '__main__':
    main()
