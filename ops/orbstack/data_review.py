"""Independent DATA-v1 checks. Run only from a trusted copy outside the application."""
import argparse
import json
from pathlib import Path
import uuid

import data
from approve import checked_file, git, private_record, private_record_bytes, sha, verify_archive


CASES = ['foundation', 'DATA01', 'DATA02', 'DATA03', 'DATA04', 'DATA05']
ROLES = {'rollback': ['migrator'], 'inspect': ['verifier'], 'fresh': ['migrator'],
         'reapply': ['migrator'], 'exercise': ['fixture', 'service', 'consumer'],
         'verify': ['verifier'], 'cleanup': ['cleanup'], 'cleaned': ['verifier']}
BASE = ('input', 'image', 'archive', 'supervisor', 'storage')


def check(condition):
    if not condition:
        raise ValueError('DATA review mismatch')


def validate_shape(proof):
    check(proof.get('version') == 'DATA-v1' and proof.get('fixture') == 'customer-v1'
          and proof.get('cases') == CASES and proof.get('operations') == ROLES)


def admit(repo, revision, package, tools, preflight, output):
    """Reproduce Linux staging independently before issuing one short-lived grant."""
    proof = private_record(preflight)
    validate_shape(proof)
    check(preflight.parent.parent == output.parent and output.parent.resolve() == output.parent)
    for name in ('data.py', 'run.py', 'bootstrap.sh'):
        path = Path(__file__).with_name(name)
        check(checked_file(path) == git('show', revision + ':ops/orbstack/' + name, cwd=repo))
    verify_archive(repo, revision, package, tools, {key: proof[key] for key in BASE})
    audit = output.with_suffix('.staging')
    audit.mkdir(mode=0o700)
    independent, _, _ = data.preflight(package, tools, output.parent, audit)
    check(independent == proof)
    data.record(output, dict(approved=True, reviewer='automated_data', review=proof,
                             nonce=str(uuid.uuid4()), expires=data.now() + 900000))


def knowledge_inventory(out):
    expected = {'rollback-rollback.knowledge.json', 'a-fresh.knowledge.json',
                'b-fresh.knowledge.json'}
    check({p.name for p in out.iterdir() if '.knowledge' in p.name} == expected)


def reconcile(out, proof):
    """Compare the ordered journal against the independently completed DATA oracle."""
    validate_shape(proof)
    def read(name):
        return private_record(out / (name + '.json'), 131072)

    check(not (out / 'failure.json').exists() and read('preflight') == proof)
    review = read('review')
    check(review['approved'] is True and review['review'] == proof)
    result = read('result')
    check(result['verified'] is True and result['retired'] is True and result['operations'] == 14)
    expected = result['expected']
    check(len(expected['targets']) == 3)
    check(all(expected[k] == proof[k] for k in ('input', 'storage', 'sql')))
    records, nonces, containers, volumes = [], set(), set(), set()
    for alias, target in zip(('rollback', 'a', 'b'), expected['targets']):
        check(target == read(alias + '.target') and target['alias'] == alias)
        created = read(alias + '.created')
        check(created['container'] == target['container'] and
              created['owner'] == expected['run'] + '-' + alias and
              read(alias + '.retired') == dict(created, retired=True))
        containers.add(created['container'])
        volumes.add(created['volume'])
        stages = ('rollback', 'inspect') if alias == 'rollback' else (
            'fresh', 'reapply', 'exercise', 'verify', 'cleanup', 'cleaned')
        for op in stages:
            name = alias + '-' + op
            observation = read(name)
            raw = observation['descriptor']
            grant = json.loads(raw)
            nonce = grant['nonce']
            check(grant['version'] == 'DATA-v1' and grant['cases'] == CASES and
                  grant['fixture'] == 'customer-v1' and grant['operation'] == op and
                  grant['target'] == target and
                  grant['run'] == expected['run'] and grant['roles'] == ROLES[op] and
                  grant['expires'] <= review['expires'])
            check(read(name + '.intent') == dict(nonce=nonce, grant=sha(raw.encode())))
            check(read(name + '.quiescent') == dict(run=expected['run'], nonce=nonce,
                  container=target['container'], operation=op, processes=0, active=False, grant=False))
            if op in ('fresh', 'rollback'):
                data.knowledge_report(json.dumps(read(name + '.knowledge'), separators=(',', ':')), grant, proof)
            if op in ('exercise', 'rollback'):
                data.runtime_report(json.dumps(read(name + '.runtime')), grant, proof)
            if op == 'exercise':
                jobs = ('command', 'consumer', 'review', 'review-posture', 'review-draft',
                        'run-start', 'run-resume')
                check(read(name + '.jobs') == dict(nonce=nonce, jobs=dict.fromkeys(jobs, sha(raw.encode()))))
                if 'delivery_sql' in proof:
                    timings = private_record_bytes(out / (name + '.portfolio.json'), 512)
                    data.portfolio_report(timings.decode('utf-8'), nonce, sha(raw.encode()))
            nonces.add(nonce)
            records.append(observation)
    knowledge_inventory(out)
    check(len(nonces) == 14 and len(containers) == len(volumes) == 3)
    payload = json.dumps(dict(expected=expected, records=records), separators=(',', ':')).encode()
    check(read('oracle') == dict(verified=True, evidence=sha(payload)))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    approve = commands.add_parser('admit')
    for field in ('repo', 'revision', 'package', 'tools', 'preflight', 'output'):
        approve.add_argument(field, type=str if field == 'revision' else Path)
    verify = commands.add_parser('reconcile')
    verify.add_argument('out', type=Path)
    verify.add_argument('preflight', type=Path)
    args = parser.parse_args()
    if args.command == 'admit':
        admit(args.repo, args.revision, args.package, args.tools, args.preflight, args.output)
    else:
        reconcile(args.out, private_record(args.preflight))
    print('DATA-v1', args.command, 'passed')
