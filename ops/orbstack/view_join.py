"""Run only with an independent, one-use DATA admission and a reviewed VIEW build."""
import argparse
from hashlib import sha256
from pathlib import Path
import os
import re
from data_review import reconcile, private_record
from run import save
from data import supervise
from view import fingerprint, require, check_results


def phases(records, run, digest, owners, target):
    require(set(records) == {'intent', 'before', 'after', 'retired'})
    owner = records['intent']['owner']
    require(re.fullmatch('[a-f0-9]{32}', owner) and owner not in owners)
    binding = dict(owner=owner, alias=target['alias'], target=sha256(target['container'].encode()).hexdigest())
    require(records['intent'] == dict(**binding, run=run, package=digest))
    require(records['retired'] == dict(owner=owner, run=run, retired=True)
            and records['retired']['retired'] is True)
    seconds = []
    for phase in ('before', 'after'):
        row = records[phase]
        duration = row['seconds']
        require(type(duration) in (float, int) and 0 < duration <= 30)
        require(type(row['version']) is int and row['passed'] is True and row['simulated'] is True
                and row == dict(**binding, run=run, phase=phase, version=1, simulated=True,
                                seconds=duration, passed=True, suites=row.get('suites')))
        if phase == 'after':
            check_results(['knowledge', 'research', 'review'], row['suites'])
        else:
            require(row['suites'] == [])
        seconds.append(duration)
    owners.add(owner)
    return seconds


def report(out, proof, digest):
    """Only join browser journals after the independent DATA oracle and retirement."""
    reconcile(out, proof)
    run = private_record(out / 'result.json')['expected']['run']
    owners, times, reviews = set(), [], []
    for alias in ('a', 'b'):
        root = out / ('view-' + alias)
        require({p.name for p in root.iterdir()} ==
                {'intent.json', 'before.json', 'after.json', 'retired.json'})
        records = {p.stem: private_record(p) for p in root.iterdir()}
        target = private_record(out / (alias + '.target.json'))
        require(target['alias'] == alias)
        times.append(phases(records, run, digest, owners, target))
        review = private_record(out / (alias + '-verify.json'), 131072)['result']['review']
        reviews.append(review)
    require(reviews[0] == reviews[1])
    delta = reviews[0]['delta']
    effects = [reviews[0][key]['effects'] for key in ('eligible', 'beforeEither', 'between')]
    require(effects == [2, 0, 1] and delta['engineering'] == 0 and
            all(delta[k] == 1 for k in ('findings', 'receipts', 'decisions', 'successAudits',
                                         'acceptedEvents', 'monitorOpen', 'recoveryPassed')))
    save(out / 'view.json', dict(run=run, version=1, simulated=True, package=digest,
         input=proof['input'], seconds=times, modelCalls=0, modelCost=0,
         findings=delta['findings'], decisions=delta['decisions'], effects=effects))


if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ['package', 'tools', 'out', 'review', 'linux']:
        parser.add_argument(name, type=Path)
    parser.add_argument('approved')
    args = parser.parse_args()
    require(fingerprint(args.linux) == args.approved)
    supervise(args.package, args.tools, args.out, args.review, (args.linux, args.approved))
    report(args.out, private_record(args.out / 'preflight.json'), args.approved)
