"""Private VIEW qualification. No network, persistent mounts or caller-selected targets."""
import re
from contextlib import contextmanager
from run import check_context, docker

BROWSER = 'mcr.microsoft.com/playwright@sha256:6e4815b5ff11cda4a541946976a4d75be8ad3aa034198628327e1e251067d79e'


# The reader checks the UUID, link count and mode on first sight. Publish
# a complete file in the same root-owned directory, never over a prior run.
PUBLISH_MARKER = '''
set -C
umask 077
test ! -e "$1" && test ! -L "$1" || exit 1
tmp="$1.pending"
cat >"$tmp"
trap 'rm -f "$tmp"' EXIT
test "$(wc -c <"$tmp")" -eq 36
chmod 0444 "$tmp"
mv -n "$tmp" "$1"
test ! -e "$tmp"
'''


def require(valid):
    if not valid:
        raise ValueError('VIEW admission refused')


def admit(owner, actual, approved, now, expires, used):
    require(re.fullmatch('[a-f0-9]{32}', owner) and owner not in used
            and re.fullmatch('[a-f0-9]{64}', actual) and actual == approved
            and now < expires)
    used.add(owner)


def verify_target(target, owner, cid):
    require(re.fullmatch('[a-f0-9]{32}', owner) and re.fullmatch('[a-f0-9]{64}', cid)
            and target == dict(owner=owner, id=cid, network='none', ports={},
                               mounts=[], running=True))


def check_results(required, observed):
    require(required and len(set(required)) == len(required)
            and observed == [dict(id=name, version=1, status='passed') for name in required]
            and all(type(row['version']) is int for row in observed))


@contextmanager
def isolated_browser(owner, command=docker):
    """Remove only the exact container created here, including on an interrupted check."""
    import json
    require(re.fullmatch('[a-f0-9]{32}', owner))
    check_context(command('context', 'inspect', 'orbstack', '--format', '{{.Endpoints.docker.Host}}'),
                  command('info', '--format', '{{.OperatingSystem}}'))
    label = 'turas.view=' + owner
    require(not command('ps', '-aq', '--filter', 'label=' + label))
    cid = command('create', '--pull=never', '--platform=linux/amd64', '--network=none',
                  '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
                  '--user=pwuser', '--label', label, '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m',
                  '--pids-limit=256', '--memory=2g', '--entrypoint=sleep', BROWSER, 'infinity')
    require(re.fullmatch('[a-f0-9]{64}', cid))
    try:
        command('start', cid)
        info = json.loads(command('inspect', cid))[0]
        verify_target(dict(owner=info['Config']['Labels']['turas.view'], id=info['Id'],
                           network=info['HostConfig']['NetworkMode'],
                           ports=info['NetworkSettings']['Ports'], mounts=info['Mounts'],
                           running=info['State']['Running']), owner, cid)
        yield cid
    finally:
        command('stop', '--time', '3', cid)
        command('rm', cid)
        require(not command('ps', '-aq', '--filter', 'id=' + cid))


@contextmanager
def sidecar(browser, owner, image):
    """Use only the existing browser's isolated loopback. No host paths or host ports."""
    import json
    from run import IMAGE
    require(image in (NODE, IMAGE) and re.fullmatch('[a-f0-9]{64}', browser))
    parent, = json.loads(docker('inspect', browser))
    verify_target(dict(owner=parent['Config']['Labels']['turas.view'], id=parent['Id'],
                       network=parent['HostConfig']['NetworkMode'], ports=parent['NetworkSettings']['Ports'],
                       mounts=parent['Mounts'], running=parent['State']['Running']), owner, browser)
    network = 'container:' + browser
    cid = docker('create', '--pull=never', '--network=' + network, '--security-opt=no-new-privileges',
                 '--label', 'turas.view=' + owner, '--pids-limit=384', '--entrypoint=sleep',
                 image, 'infinity')
    require(re.fullmatch('[a-f0-9]{64}', cid))
    volumes = []
    try:
        info = json.loads(docker('inspect', cid))[0]
        require(info['Id'] == cid and info['Config']['Labels']['turas.view'] == owner)
        require(info['HostConfig']['NetworkMode'] == network and not info['HostConfig']['PortBindings'])
        require(all(m['Type'] == 'volume' for m in info['Mounts']))
        volumes = [m['Name'] for m in info['Mounts']]
        docker('start', cid)
        yield cid
    finally:
        docker('stop', '-t', '3', cid)
        docker('rm', '-v', cid)
        require(not docker('ps', '-aq', '--filter', 'id=' + cid))
        require(not set(volumes).intersection(docker('volume', 'ls', '-q').splitlines()))


NODE = 'sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202'


VERIFY_COPY = r'''
const fs = require('node:fs');
const hash = () => require('node:crypto').createHash('sha256');
const result = hash();
function visit(dir) {
  for (const leaf of fs.readdirSync(dir || '.').sort()) {
    const path = dir ? dir+'/'+leaf : leaf;
    const stat = fs.lstatSync(path);
    if (stat.isDirectory()) {visit(path); continue;}
    if (!(stat.isFile() || stat.isSymbolicLink())) process.exit(1);
    const link = stat.isSymbolicLink();
    const data = link ? fs.readlinkSync(path) : fs.readFileSync(path);
    result.update((link?'link':'file')+path+'\0').update(hash().update(data).digest());
  }
}
visit('');
console.log(result.digest('hex'));
'''


def fingerprint(package):
    """Review the clean Linux package including installed dependencies before admission."""
    from hashlib import sha256
    from run import application_files
    require(package.is_absolute() and package.resolve() == package)
    sources = application_files(package)
    require(set(p.name for p in package.iterdir()) ==
            {name.split('/')[0] for name in sources} | {'node_modules'})
    digest = sha256()
    for path in sorted(package.rglob('*')):
        name = path.relative_to(package).as_posix()
        if path.is_symlink():
            require(name.startswith('node_modules/') and path.resolve(strict=True).is_relative_to(package / 'node_modules'))
            content = str(path.readlink()).encode()
            require(not path.readlink().is_absolute())
            kind = b'link'
        elif path.is_dir():
            continue
        else:
            require(path.is_file() and path.stat().st_nlink == 1)
            content = path.read_bytes()
            kind = b'file'
        digest.update(kind + name.encode() + b'\0' + sha256(content).digest())
    return digest.hexdigest()


def prepare(package, approved, expires, app, browser):
    import time
    docker('exec', app, 'mkdir', '/app')
    docker('cp', str(package) + '/.', app + ':/app', timeout=140)
    # Verify the received bytes before executing anything from the package.
    require(docker('exec', '-w', '/app', app, 'node', '-e', VERIFY_COPY) == approved)
    docker('exec', app, 'sh', '-ec', 'chown -R node:node /app')
    build = ['-u', 'node', '-w', '/app', app, 'node', 'node_modules/next/dist/bin/next']
    require(fingerprint(package) == approved and time.monotonic() < expires)
    # An offline npm install can silently skip the native Linux compiler.
    # Prove the loader and channel work before starting the browser exercise.
    if (package / 'agent').is_dir():
        docker('exec', '-u', 'node', '-w', '/app', app, 'node', '--test',
               'tests/contract/run-turn.test.ts', timeout=30)
    # Only the test container gets a different composition root. Never modify
    # the reviewed checkout or enable a runtime switch on hosted deployments.
    page = (package / 'src/app/page.tsx').read_text()
    edge = "from '../view/shell'"
    require(page.count(edge) == 1)
    isolated = page.replace(edge, "from '../../tests/browser/view-entry'")
    docker('exec', '-i', '-u', 'node', app, 'sh', '-ec', 'cat > /app/src/app/page.tsx',
           data=isolated.encode())
    docker('exec', *build, 'build', timeout=120)
    import subprocess
    bundle = subprocess.check_output(['tar', '--no-xattrs', '-cf', '-', 'node_modules/playwright-core',
                                      'tests/browser/view-run.ts', 'tests/browser/profiles.spec.ts',
                                      'tests/browser/engagements.spec.ts',
                                      'tests/browser/milestones.spec.ts','tests/browser/conversation.spec.ts',
                                      'tests/browser/run-progress.spec.ts', 'tests/browser/context.spec.ts','tests/browser/knowledge-turn.spec.ts',
                                      'tests/browser/research.spec.ts'], cwd=package, timeout=30)
    require(fingerprint(package) == approved and time.monotonic() < expires)
    docker('exec', '-i', browser, 'tar', '-C', '/tmp', '-xf', '-', data=bundle)


def startup(package, approved, registry):
    import json
    import time
    import uuid
    from run import IMAGE, HERE, save as record
    owner = uuid.uuid4().hex
    require(registry.is_absolute() and registry.resolve() == registry
            and not registry.is_relative_to(package) and registry.stat().st_mode & 0o777 == 0o700)
    expires = time.monotonic() + 300
    admit(owner, fingerprint(package), approved, time.monotonic(), expires,
          {path.name.split('.')[0] for path in registry.glob('*.intent.json')})
    record(registry / (owner + '.intent.json'), dict(owner=owner, package=approved))
    with isolated_browser(owner) as browser, sidecar(browser, owner, IMAGE) as db, sidecar(browser, owner, NODE) as app:
        docker('exec', '-i', db, 'sh', '-s', '--', 'a', db[:32], 'DATA-v1',
               data=(HERE / 'bootstrap.sh').read_bytes())
        version = docker('exec', db, 'runuser', '-u', 'postgres', '--', 'psql', '-XAt',
                         '-d', 'turas_a', '-c', "select extversion from pg_extension where extname='vector'")
        require(version == '0.8.7')
        prepare(package, approved, expires, app, browser)
        docker('exec', '-d', '-u', 'node', '-w', '/app', app, 'sh', '-ec',
               'echo $$ >/tmp/view.pid; exec node tests/browser/view-server.ts')
        result = docker('exec', '-w', '/tmp', browser, 'node', 'tests/browser/view-run.ts')
        docker('exec', '-u', 'node', app, 'sh', '-ec',
               'pid=$(cat /tmp/view.pid); kill -TERM "$pid"; '
               'for i in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || exit 0; sleep .1; done; exit 1')
        check_results(['startup', 'navigation', 'progress'], json.loads(result))
    require(time.monotonic() < expires)
    record(registry / (owner + '.retired.json'), dict(owner=owner, package=approved, startup=True))


if __name__ == '__main__':
    import argparse
    from pathlib import Path
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('package', type=Path)
    parser.add_argument('--approved')
    parser.add_argument('--registry', type=Path)
    args = parser.parse_args()
    if args.approved and args.registry:
        startup(args.package, args.approved, args.registry)
    else:
        require(not args.approved and not args.registry)
        print(fingerprint(args.package))


@contextmanager
def participant(instance, owner, browser):
    """Both sidecars join the live, verified DATA container's isolated loopback."""
    import json
    instance.live()
    network = 'container:' + instance.cid
    image = BROWSER if browser else NODE
    flags = ['--platform=linux/amd64', '--read-only', '--user=pwuser',
             '--tmpfs', '/tmp:rw,nosuid,nodev,size=512m', '--cap-drop=ALL'] if browser else []
    cid = docker('create', '--pull=never', '--network=' + network, '--security-opt=no-new-privileges',
                 '--label', 'turas.view=' + owner, '--pids-limit=384', '--memory=3g', *flags,
                 '--entrypoint=sleep', image, 'infinity')
    require(re.fullmatch('[a-f0-9]{64}', cid))
    try:
        docker('start', cid)
        info, = json.loads(docker('inspect', cid))
        require(info['Id'] == cid and info['Config']['Labels']['turas.view'] == owner
                and info['Config']['Image'] == image and info['HostConfig']['NetworkMode'] == network
                and not info['HostConfig']['PortBindings'] and not info['Mounts']
                and info['State']['Running'])
        instance.live()
        yield cid
    finally:
        docker('stop', '-t', '3', cid)
        docker('rm', cid)
        require(not docker('ps', '-aq', '--filter', 'id=' + cid))


@contextmanager
def observe(instance, package, linux, approved):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    import json
    import time
    import uuid
    from run import application_files, save
    names = sorted(application_files(linux))
    require(names == sorted(application_files(package)) and
            all((package / name).read_bytes() == (linux / name).read_bytes() for name in names))
    owner = uuid.uuid4().hex
    run = instance.candidate['run']
    root = instance.out / ('view-' + instance.alias)
    root.mkdir(mode=0o700)
    from hashlib import sha256
    binding = dict(owner=owner, alias=instance.alias, target=sha256(instance.cid.encode()).hexdigest())
    save(root / 'intent.json', dict(**binding, run=run, package=approved))
    with participant(instance, owner, True) as browser, participant(instance, owner, False) as app:
        prepare(linux, approved, time.monotonic() + 100, app, browser)
        # The isolated agent receives no VIEW credential or database material.
        docker('exec', '-d', '-u', 'node', '-w', '/app', app, 'node',
               'tests/browser/run-worker.ts')
        # Use the disposable run ID only for the isolated presentation fixture.
        docker('exec', '-d', '-u', 'node', '-w', '/app', '-e', 'VIEW_RUN=' + run, app, 'node',
               '--import', './tests/browser/view-access.ts',
               'node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', '3001')
        instance.live()
        def mark(name):
            docker('exec', '-i', instance.cid, 'sh', '-ec',
                   PUBLISH_MARKER, 'mark', '/private/view-' + name,
                   data=run.encode())
        # Keep the second browser identity entirely inside the supervised pair.
        ticket = uuid.uuid4().hex.encode()
        docker('exec', '-i', instance.cid, 'sh', '-ec',
               'set -C; umask 022; cat >/private/view-management; chmod 0444 /private/view-management',
               data=ticket)
        docker('exec', '-i', browser, 'sh', '-ec',
               'set -C; umask 077; cat >/tmp/view-management', data=ticket)
        mark('run')
        stop = Event()

        def exercise_browser():
            end = time.monotonic() + 160
            for phase in ('before', 'after'):
                while not stop.wait(.15) and time.monotonic() < end:
                    if docker('exec', instance.cid, 'sh', '-ec',
                              'if test -f "$1"; then head -c 36 "$1"; fi', 'ready',
                              '/private/journal/view-' + phase) == run:
                        break
                else:
                    raise ValueError('incomplete browser exercise')
                instance.live()
                started = time.monotonic()
                if phase == 'before':
                    docker('exec', '-d', '-w', '/tmp', browser, 'sh', '-ec',
                           'node tests/browser/view-run.ts review && touch view-ok || touch view-failed')
                else:
                    docker('exec', browser, 'touch', '/tmp/view-continue')
                flag = '/tmp/view-ready' if phase == 'before' else '/tmp/view-ok'
                while not stop.wait(.15) and time.monotonic() - started < 28:
                    state = docker('exec', browser, 'sh', '-ec',
                                   'if test -f /tmp/view-failed; then echo failed; '
                                   'elif test -f "$1"; then echo ready; fi', 'watch', flag)
                    if state == 'ready':
                        break
                    if state == 'failed':
                        raise ValueError('browser exercise failed')
                else:
                    raise ValueError('browser deadline')
                if phase == 'after':
                    result = docker('exec', browser, 'head', '-c', '256', '/tmp/view-result')
                    suites = json.loads(result)
                    check_results(['knowledge', 'research', 'review'], suites)
                save(root / (phase + '.json'), dict(**binding, run=run, phase=phase, version=1, simulated=True,
                     seconds=time.monotonic()-started, passed=True,
                     suites=suites if phase == 'after' else []))
                mark(phase)

        def run_browser():
            try:
                exercise_browser()
            except Exception:
                step = docker('exec', browser, 'sh', '-c',
                              'if test -f /tmp/context-failure; then head -c 20 /tmp/context-failure; '
                              'elif test -f /tmp/view-step; then head -c 20 /tmp/view-step; fi')
                known = {'directory', 'tabs', 'milestone', 'second', 'review', 'reload',
                         'switch', 'chat', 'follow', 'subject', 'return', 'home',
                         'del-confirm', 'del-submitted', 'del-self-review',
                         'del-chat', 'del-report', 'del-approve', 'del-contact', 'del-list',
                         'del-detail', 'del-activity', 'del-note', 'del-profile', 'del-return', 'del-denied',
                         'cm-launch', 'cm-session', 'cm-navigation', 'cm-layout', 'cm-dialog', 'cm-approve',
                         'cm-no-proof','cm-unavailable','cm-blocked',
                         'cm-home','cm-profile','cm-staff','cm-home-ask','cm-profile-ask',
                         'cm-staff-ask','cm-withdrawn','cm-submit','cm-retrieval', 'cm-refresh', 'cm-return', 'cm-search', 'cm-history', 'cm-remove'}
                save(root / 'failure.json', dict(simulated=True, run=run,
                     stage=step if step in known else 'startup'))
                raise

        with ThreadPoolExecutor(max_workers=1) as pool:
            result = pool.submit(run_browser)
            try:
                yield
                result.result(timeout=5)
            finally:
                stop.set()
    save(root / 'retired.json', dict(owner=owner, run=run, retired=True))
