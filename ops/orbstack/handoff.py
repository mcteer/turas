"""Operator-only, one-shot BASE05 rehearsal on retained A. No database provisioning."""
import argparse
from contextlib import contextmanager, suppress
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import time
import uuid
from request import private_directory, read_record
from run import HERE, IMAGE, approved, archive, attest, certificate, check_context, digest, docker, save, target


ROLES = {'local-operator': 1001, 'local-helper': 1002, 'local-reader': 1003}
ACTIONS = {'handoff-a': ['seed', 'worker'], 'read-a': ['read'], 'cleanup-handoff-a': ['cleanup']}


def require(ok, why):
    if not ok:
        raise ValueError(why)


def validate_pair(pair, proof, storage):
    manifest = {'version': 1, 'digest': storage}
    require(proof['manifest'] == manifest and len(proof['cleanup']) == 2, 'storage drift')
    require(pair['A']['id'] != pair['B']['id'], 'alias collision')
    for key in 'ab':
        dest = pair[key.upper()]
        start = proof[key]
        ends = [p for p in proof['cleanup'] if p['case'] == 'cleanup-' + key]
        require(len(ends) == 1 and start['case'] == 'fresh-' + key, 'missing proof')
        end = ends[0]
        require(end['verified'] is True and end['controls'] is True and end['remaining'] == 0
                and end['start'] == start['id'], 'cleanup pending')
        for item in [start, end] + ([proof['recovery']] if key == 'a' else []):
            require(item['mode'] == 'real' and item['input'] == proof['a']['input']
                    and item['run'] == dest['id'] and item['manifest'] == manifest
                    and item['target'] == digest(['orbstack', dest['branch'], dest['database']]),
                    'wrong storage evidence')
    require(proof['recovery']['case'] == 'recovery-a' and proof['recovery']['receiptCount'] == 1,
            'missing recovery')


def binding(name, actor, pair, run, source, manifest, channel=None, file=None):
    require(name in ACTIONS and actor in ROLES and (name == 'read-a') == (actor != 'local-operator'),
            'wrong role')
    require(re.fullmatch('[a-f0-9]{32}', run) and all(run != t['id'] for t in pair.values()),
            'invalid handoff identity')
    verified = ['BASE03', 'BASE04', 'cleanup-a', 'cleanup-b'] + ['prior-' + t['id'] for t in pair.values()]
    if name == 'read-a':
        require(channel and file and re.fullmatch('[a-f0-9]{32}', channel), 'missing channel')
        verified += ['handoff-a', 'channel-' + channel, 'file-' + file]
    request = dict(name=name, actor=actor, run=run, target=pair['A'])
    grant = dict(name=name, actor=actor, run=run, version=1, revision=1, id=str(uuid.uuid4()),
                 uid=ROLES[actor], aliases=pair, operations=ACTIONS[name], verified=verified,
                 expires=int(time.time() * 1000) + 180000, isolatedHost=pair['A']['host'],
                 input=source, manifest=manifest, start='start-' + run, assignmentRevision=1)
    return dict(request=request, grant=grant, credentialRoot='/private/active')


def check_result(text, envelope, name):
    records = [json.loads(line) for line in text.splitlines() if line.startswith('{')]
    require(len(records) == (1 if name == 'read-control' else 2), 'missing report')
    proof = records[0]
    grant = envelope['grant']
    a = grant['aliases']['A']
    require(proof['case'] == name and proof['mode'] == 'real' and proof['grant'] == digest(grant)
            and proof['target'] == digest(['orbstack', a['branch'], a['database']])
            and all(proof[k] == grant[k] for k in ['input', 'manifest', 'run', 'start']), 'wrong proof')
    if len(records) == 2:
        require(records[1]['command'] == name and records[1]['work'] == 'BASE05'
                and records[1]['status'] == 'pass', 'command did not pass')
    return proof


# Only this supervisor has Docker access. Container-side commands, roles and paths are fixed.
# Each invocation holds the operation lock until all unprivileged processes have exited.
PREAMBLE = '''set -eu
umask 077
unset PG_MAJOR PG_VERSION PGDATA
cd /private/package-"$1"/app
exec 9>/private/lease
flock -n 9
quiet() {
  for f in /proc/[0-9]*/status; do
    if grep -Eq '^Uid:[[:space:]]*100[123][[:space:]]' "$f"; then exit 1; fi
  done
}
quiet
mkdir /private/active
install -o 1001 -g 1001 -m 0400 /private/credentials/worker /private/active/worker
chown 1001:1001 /private/active
as_user() {
  user=$1; shift
  setpriv --reuid="$user" --regid="$user" --clear-groups --no-new-privs "$@" 9>&-
}
cli() {
  as_user "$1" node /usr/local/bin/npm --offline --ignore-scripts --no-audit --no-fund --cache=/tmp/npm-"$1" run test:storage -- --case "$2"
}
'''
OPERATOR = PREAMBLE + '''
trap 'rm -f /private/grant; quiet; rm -rf /private/active' EXIT
cat > /private/grant
chmod 0400 /private/grant
cli 1001 "$2" < /private/grant
'''

# Read operations cannot revoke. Only the independently admitted operator can perform
# this fixed test transition, using the ordinary worker session, lock and intent journal.
REVOKE = '''
import {readFileSync,fstatSync} from 'node:fs';
import {authenticate} from './tests/integration/admission.ts';
import {assertFrozen} from './scripts/baseline/storage-manifest.ts';
import {open,transaction} from './tests/integration/postgres.ts';
import {record,verifyRun} from './tests/integration/cleanup.ts';
const run=authenticate('handoff-a',assertFrozen,true);
if(run.actor!=='local-operator'||!run.verified.includes('revoke-delayed')) throw Error();
const fd=fstatSync(4), permission=JSON.parse(readFileSync(4));
if(!fd.isFile()||fd.uid!==0||(fd.mode&0o777)!==0o400||fd.nlink!==1||
   permission.operation!=='revoke-delayed-partner-W1-1'||permission.grant!==run.grant) throw Error();
verifyRun(run);
const client=await open(run,'worker');
try {
  await transaction(client,run,'worker',async()=>{
    run.check();
    const result=await client.query(`UPDATE baseline.assignments SET active=false
      WHERE run_id=$1 AND actor='delayed-partner' AND workspace='W1' AND revision=1 AND active`,[run.run]);
    if(result.rowCount!==1) throw Error();
    record(run,'revoking-1-delayed-partner',1);
  });
  record(run,'revoked-1-delayed-partner',true);
} finally { await client.end(); }
'''

# Grants are read from stdin, not arguments. The helper alone inherits the selected
# descriptors. Root locks the directory before the contributor can connect.
READ = PREAMBLE + r'''
finish() {
  rm -f /private/helper /private/reader /private/operator /private/permission
  for pid in ${consumer:-} ${helper:-}; do kill "$pid" 2>/dev/null || :; wait "$pid" 2>/dev/null || :; done
  quiet
  rm -f /private/revoked /private/pins /private/role /private/channel/reader.sock
  rmdir /private/channel
  rm -rf /private/active
}
trap finish EXIT
for name in helper reader operator pins permission; do
  IFS= read -r data
  printf %s "$data" > /private/"$name"
  chmod 0400 /private/"$name"
done
mkdir /private/channel
chgrp 1003 /private/channel
chmod 0730 /private/channel
install -o 1002 -g 1003 -m 0400 /private/credentials/reader /private/role
file=/private/files-"$1"/"$2"
test -f "$file" && test ! -L "$file" && test "$(stat -c %u:%a:%h "$file")" = 1001:400:1
test "$(sha256sum "$file" | cut -c1-64)" = "$3"
# The reader process gets neither a mounted credential nor the raw sample.
as_user 1003 sh -ec 'test ! -r "$1" && test ! -r /private/role && test ! -x /private/active && test ! -x /private/credentials && test ! -r /proc/self/fd/4' denial "$file"
echo direct-access-denied
setpriv --reuid=1002 --regid=1003 --clear-groups --no-new-privs node tests/integration/handoff-reader.ts \
  </private/helper 3</private/role 4<"$file" 5</private/pins 9>&- >/private/helper-log &
helper=$!
await_signal() {
  count=0
  until grep -qx "$1" /private/helper-log; do
    kill -0 "$helper"
    count=$((count+1)); test "$count" -lt 350; sleep .1
  done
}
await_signal READY
chmod 0710 /private/channel
cli 1003 read-a </private/reader >/private/reader-log &
consumer=$!
await_signal READY_REVOKE
as_user 1001 node --input-type=module -e "$4" </private/operator 3</private/active/worker 4</private/permission
printf %s "$1" >/private/marker
chmod 0444 /private/marker
mv /private/marker /private/revoked
wait "$consumer"; consumer=''
wait "$helper"; helper=''
cat /private/helper-log
echo END_HELPER
cat /private/reader-log
rm -f /private/helper-log /private/reader-log
'''


@contextmanager
def cleanup_after(action):
    # A secondary cleanup failure must not replace the initiating failure.
    try:
        yield
    except BaseException as primary:
        try:
            action()
        except BaseException as secondary:
            raise primary from secondary
        raise
    else:
        action()


def exercise(pair, review, out, pin, package_id, expires):
    cid = pair['A']['branch']
    run = package_id
    manifest = {'version': 1, 'digest': review['storage']}
    pair['A'].update(root='/private/files-' + run, journal='/private/journal-' + run)
    docker('exec', cid, 'install', '-d', '-m', '0700', '-o', '1001', '-g', '1001',
           pair['A']['root'], pair['A']['journal'])

    def grant(name, actor='local-operator', **kwargs):
        envelope = binding(name, actor, pair, run, review['input'], manifest, **kwargs)
        if name != 'cleanup-handoff-a':
            require(time.time() < expires, 'operator authority expired')
            grant = envelope['grant']
            grant['expires'] = min(grant['expires'], int(expires * 1000))
        return envelope

    def invoke(script, grants, *args):
        require(certificate(cid) == pin, 'certificate drift')
        data = ''.join(json.dumps(g) + '\n' for g in grants).encode()
        started = time.monotonic()
        text = docker('exec', '-i', cid, 'sh', '-c', script, 'operator', run, *args,
                      data=data, timeout=130)
        timing = dict(timestamp=datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00','Z'),
                      elapsed=round((time.monotonic()-started)*1000))
        for stage in (['read-a','read-control'] if script == READ else [args[0]]):
            save(out / (stage + '.timing.json'), timing)
        return text

    def operator(name):
        envelope = grant(name)
        text = invoke(OPERATOR, [envelope], name)
        proof = check_result(text, envelope, name)
        if name == 'cleanup-handoff-a':
            require(proof['verified'] is True and proof['controls'] is True and proof['remaining'] == 0,
                    'cleanup pending')
        save(out / (name + '.json'), proof)
        print(name, 'passed', flush=True)
        return proof

    with cleanup_after(lambda: operator('cleanup-handoff-a')):
        setup = operator('handoff-a')
        file = setup['file']
        require(re.fullmatch('[a-f0-9-]{36}', file['fileId']) and
                file['digest'] == hashlib.sha256(b'ALDER').hexdigest(), 'incorrect sample')
        channel = uuid.uuid4().hex
        helper, reader = [grant('read-a', actor, channel=channel, file=file['fileId'])
                          for actor in ('local-helper', 'local-reader')]
        revoke = grant('handoff-a')
        revoke['grant']['verified'].append('revoke-delayed')
        pins = dict(file=file, control=setup['control'])
        permission = dict(operation='revoke-delayed-partner-W1-1', grant=digest(revoke['grant']))
        text = invoke(READ, [helper, reader, revoke, pins, permission], file['fileId'], file['digest'], REVOKE)
        helper_text, reader_text = text.split('END_HELPER\n')
        require('direct-access-denied' in helper_text.splitlines(), 'missing denial')
        control = check_result(helper_text, helper, 'read-control')
        read = check_result(reader_text, reader, 'read-a')
        result = [read[k] for k in ('result', 'control', 'delayed')]
        require(result == ['processed:5:ALDER', 'unavailable', 'unavailable'], 'unexpected read')
        save(out / 'read-control.json', control)
        save(out / 'read-a.json', read)
        save(out / 'denials.json', dict(direct=True, delayed=True, revocation=digest(revoke['grant'])))
        print('read-a, direct denial, cross-scope denial and delayed revocation passed', flush=True)
        return result


def load(root, name):
    # The aggregate pair proof contains five individual storage proofs.
    return json.loads(read_record(root / (name + '.json'), limit=64 * 1024))


def lifecycle(info, cid, label):
    # A restart or a different backing volume requires a fresh external review.
    host, config, state = info['HostConfig'], info['Config'], info['State']
    # config['Image'] is the digest-pinned creation reference; docker's top-level .Image
    # is the image ID (≠ the registry manifest digest), so the reference is the image check.
    require(info['Id'] == cid and config['Image'] == IMAGE
            and 'turas.baseline=' + config['Labels']['turas.baseline'] == label
            and info['Path'] == 'sleep' and info['Args'] == ['infinity'] and not config.get('Healthcheck')
            and state['Status'] == 'exited' and not host['Privileged'] and not host.get('CapAdd')
            and host['SecurityOpt'] == ['no-new-privileges'] and host['NetworkMode'] == 'none'
            and not host['PortBindings'] and host['RestartPolicy']['Name'] == 'no', 'unsafe retained instance')
    volume, = info['Mounts']
    require(volume['Type'] == 'volume' and volume['Destination'] == '/var/lib/postgresql', 'wrong mount')
    return digest([cid, volume['Name'], state['StartedAt'], state['FinishedAt']])


def consume(prior, verdict):
    require(verdict.get('operation') == 'revoke-delayed-partner-W1-1', 'missing narrow authority')
    nonce = verdict.get('nonce', '')
    expires = verdict.get('expires', 0)
    require(re.fullmatch('[a-f0-9]{32}', nonce) and time.time() < expires <= time.time()+3600,
            'missing or expired one-use authority')
    save(prior / ('used-' + nonce + '.json'), dict(approval=digest(verdict)))
    return expires


def private_output_dir(out):
    private_directory(out.parent)
    out.mkdir(mode=0o700)
    private_directory(out)
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ['package', 'tools', 'prior', 'out']:
        parser.add_argument(arg, type=Path)
    parser.add_argument('--review', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    url = docker('context', 'inspect', 'orbstack', '--format', '{{.Endpoints.docker.Host}}')
    require(url == 'unix://' + str(Path.home() / '.orbstack/run/docker.sock'), 'unexpected socket')
    check_context(url, docker('info', '--format', '{{.OperatingSystem}}'))
    prior, out = args.prior.absolute(), args.out.absolute()
    require(prior == prior.resolve() and out == out.resolve(), 'canonical paths required')
    excluded = [HERE.parents[1], args.package, args.tools, prior]
    require(not any(out.is_relative_to(p.resolve()) for p in excluded), 'private output required')
    private_output_dir(out)
    blob = archive(args.package.resolve(), args.tools.resolve())
    review = attest(blob, (HERE / 'bootstrap.sh').read_bytes())
    review['handoff'] = hashlib.sha256(Path(__file__).read_bytes() + (HERE / 'request.py').read_bytes()).hexdigest()
    proof = load(prior, 'pair')
    review['pair'] = digest(proof)
    records = [load(prior, alias) for alias in 'ab']
    pair = {k: rec['target'] for k, rec in zip('AB', records)}
    for k, dest in pair.items():
        require(dest == target(k.lower(), dest['branch']), 'invalid retained target')
    validate_pair(pair, proof, review['storage'])
    cid = pair['A']['branch']
    original = load(prior, 'preflight')
    require(load(prior, 'oracle') == {'result': 'pass', 'review': original} and
            original['input'] == proof['a']['input'] and original['supervisor'] == review['supervisor']
            and load(prior, 'A.stopped') == dict(container=cid, stopped=True, pending=False), 'not retained')
    label = records[0]['label']
    pin = load(prior, 'a.tls')['fingerprint']
    review.update(label=label, certificate=pin, registry=digest(str(prior)))
    review['lifecycle'] = lifecycle(json.loads(docker('inspect', cid))[0], cid, label)
    save(out / 'preflight.json', review)
    if not args.review:
        print('Preflight only; independently verify local BASE01–04 and both clean runs before approval.')
        return
    verdict = approved(args.review, review, [*excluded, out])
    save(out / 'review.json', verdict)
    expires = consume(prior, verdict)
    deliver(out, expires, pair, review, label, pin, blob)


def deliver(out, expires, pair, review, label, pin, blob):
    try:
        ready_until = min(time.time() + 300, expires)
        deadline = time.monotonic() + 300
        save(out / 'ready', ready_until)
        print('Waiting for the second contributor request', flush=True)
        request = out / 'request'
        # link() briefly leaves two names until the publisher removes its temp file.
        while not os.path.lexists(request) or request.lstat().st_nlink == 2:
            require(time.monotonic() < deadline and time.time() < ready_until, 'request expired')
            time.sleep(0.2)
        request_id = read_record(request, limit=32).decode('ascii')
        require(re.fullmatch('[a-f0-9]{32}', request_id) and time.monotonic() < deadline
                and time.time() < ready_until, 'invalid or expired request')
        (out / 'ready').rename(out / ('accepted-' + request_id))
        result = run_retained(out, expires, pair, review, label, pin, blob, request_id)
        require(time.time() < expires, 'approval expired before delivery')
        save(out / 'delivery.tmp', dict(request=request_id, result=result))
        (out / 'delivery.tmp').rename(out / 'delivered.json')
    except BaseException:
        with suppress(OSError):
            (out / 'failed').touch(mode=0o600, exist_ok=False)
        with suppress(OSError):
            (out / 'ready').unlink()
        raise


def run_retained(out, expires, pair, review, label, pin, blob, request_id):
    cid = pair['A']['branch']
    # Work only with the stopped, exact retained instance. Preserve it for reconciliation.
    require(lifecycle(json.loads(docker('inspect', cid))[0], cid, label) == review['lifecycle'],
            'target changed')
    require(time.time() < expires, 'approval expired before start')
    started = False
    with cleanup_after(lambda: stop_retained(cid, label, started, out)):
        docker('start', cid)
        require(certificate(cid) == pin, 'replaced certificate')
        # Stage the reviewed app in a separate directory. Never overwrite the original package.
        package_id = uuid.uuid4().hex
        save(out / 'run.json', dict(run=package_id, request=request_id, container=cid))
        root = '/private/package-' + package_id
        docker('exec', '-i', cid, 'sh', '-ec',
               'mkdir -m 0755 "$1"; tar -xf - -C "$1" app; cd "$1/app"; '
               'setpriv --reuid=1001 --regid=1001 --clear-groups --no-new-privs node tests/integration/storage.test.ts </private/pair',
               'stage', root, data=blob)
        docker('exec', cid, 'sh', '-ec', 'grep -Fq "$1" /etc/hosts || echo "127.0.0.1 $1" >> /etc/hosts', 'host', pair['A']['host'])
        docker('exec', '-u', 'postgres', cid, 'pg_ctl', '-D', '/var/lib/postgresql/turas',
               '-l', '/var/lib/postgresql/turas/postgres.log', '-w', '-t', '30', 'start')
        started = True
        require(time.time() < expires, 'approval expired')
        return exercise(pair, review, out, pin, package_id, expires)


def stop_retained(cid, label, started, out):
    # Once start has been attempted, even a lost ACK or inspection error must
    # not skip the exact-id stop. Verify shutdown independently of other errors.
    fmt = '{{.State.Status}} {{.HostConfig.NetworkMode}} {{.Config.Image}} {{index .Config.Labels "turas.baseline"}}'
    errors = []

    def attempt(action):
        try:
            return action()
        except BaseException as error:
            errors.append(error)

    if started:
        attempt(lambda: docker('exec', '-u', 'postgres', cid, 'pg_ctl', '-D', '/var/lib/postgresql/turas',
                               '-m', 'fast', '-w', '-t', '20', 'stop'))
    state = attempt(lambda: docker('inspect', '--format', fmt, cid))
    expected = ' none ' + IMAGE + ' ' + label.split('=', 1)[-1]
    if state not in ('running' + expected, 'exited' + expected):
        errors.append(ValueError('unexpected target state'))
    if state != 'exited' + expected:
        attempt(lambda: docker('stop', '-t', '2', cid))
    status = attempt(lambda: docker('inspect', '--format', '{{.State.Status}}', cid))
    if status == 'exited':
        attempt(lambda: save(out / 'stopped.json', dict(container=cid, stopped=True)))
    else:
        errors.append(ValueError('stop failed'))
    if errors:
        raise errors[0]


if __name__ == '__main__':
    main()
