"""Independently admit one BASE05 handoff after exact BASE04 and two clean checks."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import time
import uuid

from approve import exact_input, private_record, sha, verify
from run import IMAGE


def digest(value):
    return sha(json.dumps(value, separators=(',', ':')).encode())


def clean_check(path):
    # The two operator-held logs come from distinct clean installed exports.
    # Each must report execution of every configured check, not a cache hit.
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        st = os.fstat(f.fileno())
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or
                st.st_mode & 0o077 or st.st_nlink != 1 or st.st_size > 16_384):
            raise ValueError('private check transcript required')
        raw = f.read()
    if len(raw) > 16_384 or not raw.startswith(b'\n> turas@0.0.0 check\n'):
        raise ValueError('invalid clean check transcript')
    lines = raw.decode('utf8').splitlines()
    stages = {}
    order = []
    for line in lines:
        if line.startswith('check: {'):
            record = json.loads(line[len('check: '):])
            name = record.get('name')
            if name in stages or name not in ('lint', 'typecheck', 'test', 'security', 'build', 'smoke'):
                raise ValueError('unexpected check stage')
            if record.get('code') != 0 or not isinstance(record.get('elapsed'), int):
                raise ValueError('failed check stage')
            stages[name] = record
            order.append(name)
    if (order != ['lint', 'typecheck', 'test', 'security', 'build', 'smoke'] or
            lines.count('check: pass') != 1 or stages['test'].get('tests', 0) < 300 or
            stages['test'].get('failures') != 0 or stages['test'].get('skipped') != 0):
        raise ValueError('incomplete clean check')
    return sha(raw)


def inspect_target(cid, label):
    result = subprocess.run(['docker', '--context', 'orbstack', 'inspect', cid],
                            capture_output=True, check=True)
    info, = json.loads(result.stdout)
    host, config, state = info['HostConfig'], info['Config'], info['State']
    if (info['Id'] != cid or config['Image'] != IMAGE or
            config['Labels'].get('turas.baseline') != label.split('=', 1)[1] or
            state['Status'] != 'exited' or host['NetworkMode'] != 'none' or
            host['Privileged'] or host.get('CapAdd') or host['PortBindings'] or
            host['SecurityOpt'] != ['no-new-privileges'] or
            info['Path'] != 'sleep' or info['Args'] != ['infinity'] or
            len(info['Mounts']) != 1 or info['Mounts'][0]['Type'] != 'volume' or
            info['Mounts'][0]['Destination'] != '/var/lib/postgresql'):
        raise ValueError('retained instance changed')
    return digest([cid, info['Mounts'][0]['Name'], state['StartedAt'], state['FinishedAt']])


def admit(repo, revision, package, second_package, tools, prior, handoff, checks):
    base = private_record(prior / 'preflight.json')
    verify(repo, revision, package, tools, prior / 'preflight.json')
    if second_package == package or exact_input(repo, revision, second_package) != base['input']:
        raise ValueError('second clean export differs')
    first = private_record(prior / 'review.json')
    if first.get('approved') is not True or first.get('review') != base or first.get('revision') != revision:
        raise ValueError('BASE04 review missing')
    proof = private_record(prior / 'pair.json', 65_536)
    a = private_record(prior / 'a.json')
    b = private_record(prior / 'b.json')
    if a['target']['id'] == b['target']['id'] or proof['manifest'] != {'version': 1, 'digest': base['storage']}:
        raise ValueError('storage pair mismatch')
    for alias, target in [('a', a['target']), ('b', b['target'])]:
        fresh = proof[alias]
        cleanup, = [item for item in proof['cleanup'] if item.get('case') == 'cleanup-' + alias]
        if (fresh.get('case') != 'fresh-' + alias or fresh.get('run') != target['id'] or
                fresh.get('input') != base['input'] or fresh.get('mode') != 'real' or
                cleanup.get('remaining') != 0 or cleanup.get('verified') is not True or
                cleanup.get('controls') is not True or cleanup.get('start') != fresh.get('id')):
            raise ValueError('incomplete storage rehearsal')
    if (proof['recovery'].get('case') != 'recovery-a' or proof['recovery'].get('receiptCount') != 1 or
            proof['recovery'].get('run') != a['target']['id'] or
            private_record(prior / 'oracle.json') != {'result': 'pass', 'review': base} or
            private_record(prior / 'A.stopped.json') != {'container': a['target']['branch'],
                                                        'stopped': True, 'pending': False} or
            private_record(prior / 'B.retired.json') != {'container': b['target']['branch'],
                                                        'retired': True}):
        raise ValueError('incomplete pair or retirement proof')
    second = private_record(handoff / 'preflight.json')
    if ({key: second.get(key) for key in base} != base or
            second.get('pair') != digest(proof) or
            second.get('registry') != digest(str(prior)) or
            second.get('label') != a['label'] or second.get('label') != b['label'] or
            second.get('certificate') != private_record(prior / 'a.tls.json')['fingerprint'] or
            second.get('handoff') != sha((Path(__file__).with_name('handoff.py').read_bytes() +
                                         Path(__file__).with_name('request.py').read_bytes())) or
            second.get('lifecycle') != inspect_target(a['target']['branch'], a['label'])):
        raise ValueError('handoff preflight drift')
    if len(checks) != 2 or checks[0] == checks[1]:
        raise ValueError('two clean exports required')
    check_digests = [clean_check(path) for path in checks]
    if check_digests[0] == check_digests[1]:
        raise ValueError('duplicate check transcript')
    return {'reviewer': 'automated_base05', 'approved': True, 'review': second,
            'revision': revision, 'checks': check_digests,
            'operation': 'revoke-delayed-partner-W1-1', 'nonce': uuid.uuid4().hex,
            'expires': time.time() + 3600}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('repo', 'package', 'second_package', 'tools', 'prior', 'handoff', 'check_a', 'check_b', 'output'):
        parser.add_argument(name, type=Path)
    parser.add_argument('--revision', required=True)
    args = parser.parse_args()
    os.umask(0o077)
    paths = [getattr(args, key).absolute() for key in
             ('repo', 'package', 'second_package', 'tools', 'prior', 'handoff', 'check_a', 'check_b', 'output')]
    if (any(path.resolve() != path for path in paths) or
            any(paths[-1].is_relative_to(path) for path in paths[:6]) or
            paths[-1].parent.stat().st_uid != os.getuid() or
            paths[-1].parent.stat().st_mode & 0o077):
        raise ValueError('external private output required')
    for path in paths[6:8]:
        st = path.lstat()
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise ValueError('private check transcript required')
    verdict = admit(paths[0], args.revision, paths[1], paths[2], paths[3], paths[4], paths[5], paths[6:8])
    with paths[-1].open('x') as f:
        json.dump(verdict, f)
    paths[-1].chmod(0o400)
    print('independent handoff admitted', args.revision)


if __name__ == '__main__':
    main()
