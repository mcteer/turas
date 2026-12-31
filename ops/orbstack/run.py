"""Trusted BASE04 operator. Run only from a separately reviewed copy, never in CI."""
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
import time
import uuid

IMAGE = 'pgvector/pgvector@sha256:48b9f223ddc9879c5b0d0e07b005ba62f9d3065e2c06c02743b6115e49ef9311'
HERE = Path(__file__).resolve().parent
ROLES = ['worker', 'reader', 'migrator']
FRESH = ['migrate', 'seed', 'worker', 'read', 'revoke']
OPS = {'fresh-a': FRESH, 'fresh-b': FRESH, 'recovery-a': FRESH[1:] + ['reset'],
       'cleanup-a': ['cleanup'], 'cleanup-b': ['cleanup']}


def check_context(url, system):
    if not re.fullmatch(r'unix:///Users/[^/]+/\.orbstack/run/docker\.sock', url) or system != 'OrbStack':
        raise ValueError('local OrbStack required')


def target(alias, cid):
    if alias not in ('a', 'b') or not re.fullmatch('[0-9a-f]{64}', cid):
        raise ValueError('invalid container identity')
    prefix = cid[:32]
    return dict(id=prefix, project='orbstack', branch=cid, endpoint=prefix,
                host=f'turas-{prefix}.invalid', database='turas_' + alias,
                roles={role: 'turas_' + role for role in ROLES}, kind='dedicated-test',
                pooled=False, tls='verify-full', root='/private/files-' + alias,
                journal='/private/journal-' + alias)


def envelope(name, pair, completed, source, digest):
    if (name not in OPS or name in completed or pair['A']['id'] == pair['B']['id'] or
            (name == 'fresh-b' and 'fresh-a' not in completed) or
            (name == 'recovery-a' and not {'fresh-a', 'fresh-b'} <= set(completed))):
        raise ValueError('invalid case, identity or prerequisites')
    dest = pair[name[-1].upper()]
    request = dict(run=dest['id'], actor='local-operator', name=name, target=dest)
    grant = dict(version=1, id=str(uuid.uuid4()), revision=1, uid=1001,
                 expires=int(time.time() * 1000) + 180000, actor=request['actor'],
                 run=request['run'], name=name, operations=OPS[name], aliases=pair,
                 verified=list(completed), isolatedHost=dest['host'], input=source,
                 manifest=dict(version=1, digest=digest), start='start-' + dest['id'],
                 assignmentRevision=1)
    if name == 'recovery-a':
        grant['nextAssignmentRevision'] = 2
    return dict(request=request, grant=grant, credentialRoot='/private/active')


def docker(*args, data=b'', timeout=60):
    result = subprocess.run(['docker', '--context', 'orbstack', *args], input=data,
                            capture_output=True, timeout=timeout)
    if result.returncode:
        # Only report fixed stages and exit codes, never snippets of server or CLI output.
        raise RuntimeError(f'{args[0]} refused or failed ({result.returncode})')
    return result.stdout.decode().strip()


def application_files(package):
    # Match sourceEntries(installed=true) on the original package: projecting a
    # hand-picked subset first would hide alternate layouts from the staged check.
    configs = ('package.json', 'package-lock.json', 'biome.json', 'next.config.ts',
               'turbo.json', 'tsconfig.json')
    roots = ('src', 'scripts', 'tests')
    outputs = {'node_modules', '.next', '.turbo', 'next-env.d.ts'}
    migrations = {'tests/integration/migrations/001-baseline.sql',
                  'tests/integration/migrations/002-customer.sql',
                  'tests/integration/migrations/003-runtime.sql',
                  'tests/integration/migrations/004-knowledge.sql'}
    research_sql = 'tests/integration/migrations/005-research.sql'
    delivery_sql = 'tests/integration/migrations/007-delivery.sql'
    delivery_trial = 'tests/integration/delivery-postgres.ts'
    followups_sql = 'tests/integration/migrations/006-research-followups.sql'
    followups_trial = 'tests/integration/followups-postgres.ts'
    research_trial = 'tests/integration/research-postgres.ts'
    styles = {'src/app/shell.css', 'src/app/profile.css'}
    ci_inputs = {'scripts/baseline/ci-bootstrap.sh',
                 'scripts/baseline/ci-dependencies.sh',
                 'scripts/baseline/deepsec-info.md'}
    reserved = {'design-references', 'private', 'specs', 'docs', 'dist', 'build', 'coverage',
                'node_modules', 'test-results', 'playwright-report', 'input.sha256'}

    def children(directory):
        if not stat.S_ISDIR(directory.lstat().st_mode):
            raise ValueError('expected source directory')
        names = sorted(item.name for item in directory.iterdir())
        if not names or len({name.lower() for name in names}) != len(names):
            raise ValueError('empty or aliased source directory')
        return names

    def walk(directory):
        for name in children(directory):
            path = directory / name
            relative = path.relative_to(package).as_posix()
            if (not re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]*', name) or
                    name.lower().endswith(('.', '.pem', '.key', '.p12', '.pfx')) or
                    name.lower() in reserved or
                    re.match(r'(credentials?|secrets?|tokens?|id_rsa|id_ed25519)(\.|$)', name, re.I) or
                    relative.lower() == 'src/agent'):
                raise ValueError('unapproved source path')
            if stat.S_ISDIR(path.lstat().st_mode):
                yield from walk(path)
                continue
            extensions = ('.md', '.ts') if relative.startswith('agent/') else ('.ts', '.tsx')
            if not relative.endswith(extensions) and relative not in migrations | ci_inputs | styles | {research_sql, followups_sql, delivery_sql}:
                raise ValueError('unexpected source')
            yield relative

    names = set(children(package))
    required = set(configs + roots)
    if not required <= names or names - required - outputs - {'agent'}:
        raise ValueError('unexpected application layout')
    for name in names & outputs:
        entry = (package / name).lstat()
        if name == 'next-env.d.ts':
            if not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1:
                raise ValueError('unexpected generated file')
        elif not stat.S_ISDIR(entry.st_mode):
            raise ValueError('unexpected generated directory')
    files = list(configs)
    for root in (*roots, 'agent'):
        if root in names:
            files.extend(walk(package / root))
    if (delivery_sql in files) != (delivery_trial in files) or (delivery_sql in files and followups_sql not in files):
        raise ValueError('incomplete delivery rehearsal')
    if (followups_sql in files) != (followups_trial in files) or (followups_sql in files and research_sql not in files):
        raise ValueError('incomplete follow-up rehearsal')
    if (research_sql in files) != (research_trial in files):
        raise ValueError('incomplete research rehearsal')
    if not (migrations | ci_inputs).issubset(files):
        raise ValueError('missing migration or CI input')
    return files


def archive(package, tools):
    # No Docker build context, host mounts, application secrets or native Mac binaries.
    sources = application_files(package)
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w') as tar:
        def add(path, dest, tree=False):
            if path.is_symlink() or path.resolve() != path.absolute() or path.name.startswith('.env'):
                raise ValueError('unsafe staging input')
            if tree and path.is_dir():
                for item in sorted(path.iterdir()):
                    add(item, dest + '/' + item.name, tree=True)
                return
            if not path.is_file() or path.stat().st_nlink != 1:
                raise ValueError('unexpected staging input')
            info = tarfile.TarInfo(dest)
            info.mode = 0o755 if dest == 'usr/local/bin/node' else 0o644
            content = path.read_bytes()
            info.size = len(content)
            tar.addfile(info, io.BytesIO(content))
        add(tools / 'bin/node', 'usr/local/bin/node')
        add(tools / 'lib/node_modules/npm', 'usr/local/lib/node_modules/npm', tree=True)
        for name in sources:
            add(package / name, 'app/' + name)
        lock = json.loads((package / 'package-lock.json').read_bytes())['packages']
        todo, seen = ['pg', 'typescript', 'gpt-tokenizer'], set()
        while todo:
            name = todo.pop()
            if name in seen:
                continue
            if not re.fullmatch('[a-z0-9-]+', name):
                raise ValueError('unexpected storage dependency')
            seen.add(name)
            dep = 'node_modules/' + name
            add(package / dep, 'app/' + dep, tree=True)
            todo.extend(lock[dep].get('dependencies', {}))
    return buf.getvalue()


# Root only stages immutable bytes. All JS (including npm and manifest discovery) runs as uid 1001.
STAGE = '''set -eu
tar -xf - -C /
ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
cd /app
exec setpriv --reuid=1001 --regid=1001 --clear-groups --no-new-privs node --input-type=module -e '
import {storageManifest} from "./scripts/baseline/storage-manifest.ts";
import {sourceEntries} from "./scripts/baseline/prepare.ts";
import {digest} from "./scripts/baseline/evidence.ts";
console.log(JSON.stringify({input:digest(sourceEntries(".",true)),storage:storageManifest().digest}))'
'''

# Each invocation has a new descriptor and only the role material it needs. Never let
# a writable directory from the previous invocation become the staging destination.
LAUNCH = '''set -eu
cd /app
unset PG_MAJOR PG_VERSION PGDATA
umask 077
exec 9>/private/lease
flock -n 9
quiet() {
  for f in /proc/[0-9]*/status; do
    if grep -q '^Uid:[[:space:]]*1001[[:space:]]' "$f"; then exit 1; fi
  done
}
quiet
mkdir /private/active
trap 'rm -f /private/grant; quiet; rm -rf /private/active' EXIT
cat > /private/grant
chmod 0400 /private/grant
case "$1" in
  fresh-?) roles='worker reader migrator';;
  recovery-a) roles='worker reader';;
  cleanup-?) roles=worker;;
  *) exit 2;;
esac
for role in $roles; do
  install -o 1001 -g 1001 -m 0400 /private/credentials/"$role" /private/active/"$role"
done
chown 1001:1001 /private/active
setpriv --reuid=1001 --regid=1001 --clear-groups --no-new-privs node /usr/local/bin/npm --offline --ignore-scripts --no-audit --no-fund --cache=/tmp/npm run test:storage -- --case "$1" 9>&- < /private/grant
'''


def save(path, record):
    with path.open('x') as f:
        json.dump(record, f)
    path.chmod(0o400)


def approved(path, review, forbidden):
    # Authenticity comes from the operator-controlled review channel, not JSON fields.
    path = path.absolute()
    if path.resolve() != path or any(path.is_relative_to(p.resolve()) for p in forbidden):
        raise ValueError('external reviewer record required')
    parent = path.parent.stat()
    if parent.st_uid != os.getuid() or parent.st_mode & 0o077:
        raise ValueError('require private review directory')
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        st = os.fstat(f.fileno())
        if (not stat.S_ISREG(st.st_mode) or stat.S_IMODE(st.st_mode) != 0o400 or
                st.st_uid != os.getuid() or st.st_nlink != 1 or st.st_size > 4096):
            raise ValueError('invalid reviewer record')
        verdict = json.load(f)
    if (verdict.get('approved') is not True or verdict.get('review') != review or
            not re.fullmatch('[a-zA-Z0-9_-]{1,64}', verdict.get('reviewer', ''))):
        raise ValueError('missing independent review or operator, image, tools or package drift')
    return verdict


def private_parent(path):
    # Mirror approved(): the parent of the evidence directory must be operator-owned
    # with no group/other bits, so `out` cannot be renamed or swapped out from under us.
    parent = path.parent.stat()
    if parent.st_uid != os.getuid() or parent.st_mode & 0o077:
        raise ValueError('require private evidence directory')


def certificate(cid):
    return docker('exec', cid, 'openssl', 'x509', '-in', '/etc/turas/server.crt',
                  '-noout', '-fingerprint', '-sha256')


def digest(value):
    return hashlib.sha256(json.dumps(value, separators=(',', ':')).encode()).hexdigest()


def execute(name, pair, completed, review, out):
    binding = envelope(name, pair, completed, review['input'], review['storage'])
    dest = binding['request']['target']
    cid = dest['branch']
    pin = json.loads((out / (name[-1] + '.tls.json')).read_bytes())['fingerprint']
    if certificate(cid) != pin:
        raise ValueError('changed certificate')
    save(out / (name + '.grant.json'), dict(digest=digest(binding['grant']), fingerprint=pin))
    # A leaked process means an unresolved attempt: never race it with cleanup.
    text = docker('exec', '-i', cid, 'sh', '-c', LAUNCH, 'operator', name,
                  data=json.dumps(binding).encode(), timeout=200)
    records = [json.loads(line) for line in text.splitlines() if line.startswith('{')]
    if len(records) != 2 or records[0].get('case') != name or records[1].get('status') != 'pass':
        raise ValueError('invalid operation report')
    proof = records[0]
    if proof['manifest'] != binding['grant']['manifest'] or proof['input'] != review['input']:
        raise ValueError('proof drift')
    identity = [dest['project'], cid, dest['database']]
    if (proof['run'] != dest['id'] or proof['grant'] != digest(binding['grant']) or
            proof['target'] != digest(identity) or proof['mode'] != 'real' or
            records[1]['command'] != name or records[1]['work'] != 'BASE04'):
        raise ValueError('case binding mismatch')
    if name.startswith('cleanup-'):
        # Keep the pre-DDL journal and a content inventory, not credentials or sample files.
        path = dest['journal'] + '/' + dest['id'] + '-empty.json'
        raw = docker('exec', '-u', '1001:1001', cid, 'head', '-c', '8192', path)
        initial = json.loads(raw)
        if initial['value']['empty'] is not True or initial['target'] != proof['target']:
            raise ValueError('missing pre-DDL observation')
        save(out / (name + '.initial.json'), initial)
        hashes = docker('exec', '-u', '1001:1001', '-w', dest['journal'], cid,
                        'sh', '-ec', 'sha256sum -- *.json')
        if not all(re.fullmatch(r'[0-9a-f]{64}  [a-z0-9-]+\.json', x) for x in hashes.splitlines()):
            raise ValueError('invalid journal paths')
        save(out / (name + '.journal.json'), hashes.splitlines())
    save(out / (name + '.json'), records)
    completed[name] = proof
    print(name, 'passed', flush=True)


def attest(blob, bootstrap, journal=None):
    # The staging image declares an anonymous volume even when PostgreSQL never starts.
    # A lost CLI acknowledgement is not proof that Docker discarded either resource.
    owner = str(uuid.uuid4())
    label = 'turas.preflight=' + owner
    if journal:
        save(journal / 'stage-intent.json', {'owner': owner})

    def owned(cid):
        if not re.fullmatch('[0-9a-f]{64}', cid):
            raise ValueError('unconfirmed preflight creation')
        info, = json.loads(docker('inspect', cid))
        mount, = info['Mounts']
        if (info['Id'] != cid or info['Config']['Labels'].get('turas.preflight') != owner or
                info['Config']['Image'] != IMAGE or info['HostConfig']['NetworkMode'] != 'none' or
                mount['Type'] != 'volume' or mount['Destination'] != '/var/lib/postgresql' or
                not re.fullmatch('[0-9a-f]{64}', mount['Name'])):
            raise ValueError('preflight ownership uncertain')
        return mount['Name']

    cid = volume = None
    try:
        cid = docker('create', '--pull=never', '--platform=linux/arm64', '--network', 'none',
                     '--label', label, '--security-opt', 'no-new-privileges', '-i', '--entrypoint',
                     'sh', IMAGE, '-c', STAGE)
        volume = owned(cid)
        if journal:
            save(journal / 'stage-created.json', dict(container=cid, volume=volume))
        result = docker('start', '-ai', cid, data=blob)
    finally:
        if not cid:
            cid = docker('ps', '-aq', '--no-trunc', '--filter', 'label=' + label)
        observed = owned(cid)
        if volume is not None and observed != volume:
            raise ValueError('preflight volume changed')
        docker('rm', '-fv', cid)
        if (docker('ps', '-aq', '--no-trunc', '--filter', 'id=' + cid) or
                observed in docker('volume', 'ls', '-q').splitlines()):
            raise ValueError('preflight retirement not confirmed')
        if journal:
            save(journal / 'stage-retired.json', dict(container=cid, volume=observed))
    return dict(json.loads(result), image=IMAGE, archive=hashlib.sha256(blob).hexdigest(),
                supervisor=hashlib.sha256(Path(__file__).read_bytes() + bootstrap).hexdigest())


def rehearse(pair, review, out):
    completed, admitted = {}, []
    try:
        for name in ['fresh-a', 'fresh-b', 'recovery-a']:
            if name.startswith('fresh'):
                admitted.append(name[-1])
            execute(name, pair, completed, review, out)
    finally:
        pending = []
        for alias in admitted:
            try:
                execute('cleanup-' + alias, pair, completed, review, out)
            except Exception:
                pending.append(alias)
        if pending:
            raise RuntimeError('cleanup pending: ' + ','.join(pending))
    proof = dict(manifest=completed['fresh-a']['manifest'], a=completed['fresh-a'],
                 b=completed['fresh-b'], recovery=completed['recovery-a'],
                 cleanup=[completed['cleanup-a'], completed['cleanup-b']])
    save(out / 'pair.json', proof)
    oracle = '''set -eu
cd /app
umask 077
cat > /private/pair
chmod 0400 /private/pair
exec setpriv --reuid=1001 --regid=1001 --clear-groups --no-new-privs node tests/integration/storage.test.ts < /private/pair'''
    text = docker('exec', '-i', pair['A']['branch'], 'sh', '-c', oracle,
                  data=json.dumps(proof).encode())
    if 'two real fresh destinations' not in text:
        raise ValueError('missing pair oracle')
    save(out / 'oracle.json', {'result': 'pass', 'review': review})
    print('pair oracle passed', flush=True)


def retire_baseline(out, pair, label):
    # Retire only exact IDs created by this invocation. This is not a row-cleanup proof.
    # A target whose `docker run` acknowledgement was lost is never recorded in `pair`, so
    # also reconcile by exact label — validating label, image and isolation exactly as
    # attest() does — so neither the container nor its anonymous volume is orphaned.
    failures = []
    for alias, dest in pair.items():
        cid = dest['branch']
        try:
            if docker('inspect', '--format', '{{index .Config.Labels "turas.baseline"}}', cid) != label.split('=')[1]:
                raise ValueError('ownership lost')
            key = alias.lower()
            pending = ((out / f'fresh-{key}.grant.json').exists() and
                       not (out / f'cleanup-{key}.json').exists())
            if pending or (alias == 'A' and (out / 'oracle.json').exists()):
                # BASE05 must reuse this initialized target, never an imitation or new migration.
                docker('exec', '-u', 'postgres', cid, 'pg_ctl', '-D', '/var/lib/postgresql/turas',
                       '-m', 'fast', '-w', '-t', '20', 'stop')
                docker('stop', '-t', '2', cid)
                if docker('inspect', '--format', '{{.State.Status}}', cid) != 'exited':
                    raise ValueError('retained A is not stopped')
                save(out / (alias + '.stopped.json'), dict(container=cid, stopped=True, pending=pending))
                print(alias, 'stopped: cleanup pending' if pending else 'stopped for handoff', flush=True)
                continue
            docker('rm', '-fv', cid)
            if docker('ps', '-aq', '--filter', 'id=' + cid):
                raise ValueError('retirement not confirmed')
            save(out / (alias + '.retired.json'), dict(container=cid, retired=True))
            print('retired', alias, flush=True)
        except Exception:
            failures.append(alias)
    known = {dest['branch'] for dest in pair.values()}
    value = label.split('=', 1)[1]
    for cid in docker('ps', '-aq', '--no-trunc', '--filter', 'label=' + label).splitlines():
        if cid in known:
            continue
        info, = json.loads(docker('inspect', cid))
        if (info['Id'] != cid or info['Config']['Labels'].get('turas.baseline') != value or
                info['Config']['Image'] != IMAGE or info['HostConfig']['NetworkMode'] != 'none'):
            raise ValueError('baseline ownership uncertain')
        docker('rm', '-fv', cid)
        if docker('ps', '-aq', '--filter', 'id=' + cid):
            raise ValueError('retirement not confirmed')
    return failures


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('package', type=Path, help='clean installed copy')
    parser.add_argument('tools', type=Path, help='verified Linux arm64 Node distribution')
    parser.add_argument('out', type=Path, help='new private evidence directory')
    parser.add_argument('--review', type=Path, help='independently reviewed preflight JSON')
    args = parser.parse_args()
    os.umask(0o077)
    out = args.out.resolve()
    if any(out.is_relative_to(p.resolve()) for p in (HERE.parents[1], args.package, args.tools)):
        raise ValueError('evidence must be external')
    url = docker('context', 'inspect', 'orbstack', '--format', '{{.Endpoints.docker.Host}}')
    if url != 'unix://' + str(Path.home() / '.orbstack/run/docker.sock'):
        raise ValueError('unexpected Docker socket')
    check_context(url, docker('info', '--format', '{{.OperatingSystem}}'))
    private_parent(out)
    out.mkdir(mode=0o700)
    blob = archive(args.package.resolve(), args.tools.resolve())
    bootstrap = (HERE / 'bootstrap.sh').read_bytes()
    review = attest(blob, bootstrap)
    save(out / 'preflight.json', review)
    if not args.review:
        print('Preflight only. Obtain independent review before provisioning.')
        return
    verdict = approved(args.review, review, [HERE.parents[1], args.package, args.tools, out])
    save(out / 'review.json', verdict)
    pair = {}
    label = 'turas.baseline=' + str(uuid.uuid4())
    # Persist the reconciliation label before any `docker run`, so a container created
    # but never acknowledged is still attributable even if this process is killed.
    save(out / 'baseline-intent.json', dict(label=label))
    try:
        for alias in 'ab':
            cid = docker('run', '--pull=never', '--platform=linux/arm64', '-d', '--network', 'none', '--label', label,
                         '--security-opt', 'no-new-privileges', '--pids-limit', '128',
                         '--entrypoint', 'sleep', IMAGE, 'infinity')
            dest = target(alias, cid)
            pair[alias.upper()] = dest
            save(out / (alias + '.json'), dict(label=label, target=dest))
            check = docker('inspect', '--format', '{{.HostConfig.NetworkMode}} {{.Config.Image}}', cid)
            if check != 'none ' + IMAGE:
                raise ValueError('target isolation mismatch')
            staged = json.loads(docker('exec', '-i', cid, 'sh', '-c', STAGE, data=blob))
            if staged != {key: review[key] for key in ['input', 'storage']}:
                raise ValueError('staging drift')
            docker('exec', '-i', cid, 'sh', '-s', '--', alias, dest['id'], data=bootstrap)
            docker('exec', cid, 'sh', '-ec',
                   'echo "127.0.0.1 $1" >> /etc/hosts; install -d -m 0700 -o 1001 -g 1001 "$2" "$3"',
                   'setup', dest['host'], dest['root'], dest['journal'])
            cert = certificate(cid)
            if alias == 'b' and cert == certificate(pair['A']['branch']):
                raise ValueError('shared certificate')
            save(out / (alias + '.tls.json'), dict(fingerprint=cert))
            print('isolated database', alias, 'ready', flush=True)
        rehearse(pair, review, out)
    finally:
        failures = retire_baseline(out, pair, label)
        if failures:
            raise RuntimeError('operator retirement required: ' + ','.join(failures))


if __name__ == '__main__':
    main()
