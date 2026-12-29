"""Retire only a stopped, exact BASE04 A container after cleanup or handoff."""

import argparse
import json
from pathlib import Path
import re

from request import read_record
from run import IMAGE, docker, save


def record(root, name):
    return json.loads(read_record(root / (name + '.json'), limit=65_536))


def retire(prior, handoff=None):
    a = record(prior, 'a')
    cid = a['target']['branch']
    if not re.fullmatch('[0-9a-f]{64}', cid):
        raise ValueError('invalid target identity')
    label = a['label']
    if (record(prior, 'baseline-intent')['label'] != label or
            record(prior, 'A.stopped') != {'container': cid, 'stopped': True, 'pending': False} or
            record(prior, 'oracle')['result'] != 'pass' or
            record(prior, 'cleanup-a')[1]['status'] != 'pass'):
        raise ValueError('incomplete BASE04 cleanup')
    if handoff:
        if (record(handoff, 'stopped') != {'container': cid, 'stopped': True} or
                record(handoff, 'cleanup-handoff-a')['remaining'] != 0 or
                record(handoff, 'delivered')['result'] !=
                ['processed:5:ALDER', 'unavailable', 'unavailable']):
            raise ValueError('incomplete BASE05 handoff')
    info, = json.loads(docker('inspect', cid))
    mount, = info['Mounts']
    if (info['Id'] != cid or info['Config']['Labels'].get('turas.baseline') != label.split('=', 1)[1] or
            info['Config']['Image'] != IMAGE or info['HostConfig']['NetworkMode'] != 'none' or
            info['State']['Status'] != 'exited' or mount['Type'] != 'volume' or
            mount['Destination'] != '/var/lib/postgresql' or
            not re.fullmatch('[0-9a-f]{64}', mount['Name'])):
        raise ValueError('retained target changed')
    docker('rm', '-fv', cid)
    if docker('ps', '-aq', '--no-trunc', '--filter', 'id=' + cid):
        raise ValueError('container retirement not confirmed')
    if mount['Name'] in docker('volume', 'ls', '-q').splitlines():
        raise ValueError('volume retirement not confirmed')
    save(prior / 'A.retired.json', {'container': cid, 'volume': mount['Name'], 'retired': True})
    print('owned target and volume retired')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('prior', type=Path)
    parser.add_argument('--handoff', type=Path)
    args = parser.parse_args()
    prior = args.prior.absolute()
    handoff = args.handoff.absolute() if args.handoff else None
    if prior != prior.resolve() or (handoff and handoff != handoff.resolve()):
        raise ValueError('canonical private paths required')
    retire(prior, handoff)


if __name__ == '__main__':
    main()
