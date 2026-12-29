"""Offline comparison worker. Only the protected parent can authorize inference or sign results."""
import hashlib
import json
import random
import re
from collections import Counter
from copy import deepcopy


ROUTES = {'anthropic/claude-opus-5.5': 'anthropic', 'google/gemini-4-argon': 'vertex'}
CRITERIA = {'grounding', 'adherence', 'abstention', 'next-step'}
LABELS = {'pass', 'fail', 'abstain'}


def require(ok):
    if not ok:
        raise ValueError('Invalid or unavailable comparison evidence')


def closed(value, fields):
    require(type(value) is dict and set(value) == set(fields.split()))


def text(value):
    require(type(value) is str and value.strip() and len(value.encode()) <= 16384 and '\0' not in value)
    return value


def digest(value):
    if not isinstance(value, str):
        value = json.dumps(value, sort_keys=True, separators=(',', ':'), allow_nan=False)
    return hashlib.sha256(value.encode()).hexdigest()


def route(value):
    closed(value, 'model provider')
    require(value['model'] in ROUTES and ROUTES[value['model']] == value['provider'])


def calibration_case(c):
    closed(c, 'source scenario criterion evidence answers labels critical')
    require(c['criterion'] in CRITERIA and type(c['critical']) is bool)
    require(type(c['evidence']) is dict and c['evidence'])
    for ref, fact in c['evidence'].items():
        text(ref)
        text(fact)
    for key in ('answers', 'labels'):
        require(type(c[key]) is list and len(c[key]) == 2)
    require(len(set(map(text, c['answers']))) == 2 and set(c['labels']) <= LABELS)


def usage(response):
    closed(response, 'result ms cost tokens')
    for field in ('ms', 'cost', 'tokens'):
        require(type(response[field]) is int and response[field] >= 0)
    return response['result']


def calibration_set(cases):
    require(type(cases) is list and 0 < len(cases) <= 1000)
    totals = Counter()
    seen, contents, critical = set(), set(), set()
    for case in cases:
        calibration_case(case)
        key = (case['criterion'], text(case['source']), text(case['scenario']))
        content = (case['criterion'], tuple(sorted(case['evidence'].values())),
                   tuple(sorted(case['answers'])))
        require(key not in seen and content not in contents)
        seen.add(key)
        contents.add(content)
        if case['critical'] and 'fail' in case['labels']:
            critical.add(case['criterion'])
        totals[case['criterion']] += 2
    require(critical == set(totals) == CRITERIA and min(totals.values()) >= 10)
    return totals


def calibrate(judge, cases, exchange, *, seed):
    """Compare both orders against independent labels. Never put labels in a request."""
    route(judge)
    require(type(seed) is int)
    totals = calibration_set(cases)
    correct = Counter()
    rng = random.Random(seed)
    cost = elapsed = 0
    valid = True
    for case in cases:
        criterion = case['criterion']
        order = [0, 1]
        rng.shuffle(order)
        pairs = []
        for indices in (order, order[::-1]):
            reply = exchange(dict(kind='judge', route=dict(judge), criterion=criterion,
                                  evidence=dict(case['evidence']),
                                  answers=[case['answers'][i] for i in indices]))
            rows = usage(reply)
            cost += reply['cost']
            elapsed += reply['ms']
            try:
                require(type(rows) is list and len(rows) == 2)
                verdicts = [None, None]
                for i, row in zip(indices, rows):
                    closed(row, 'criterion verdict evidence justification')
                    require(row['criterion'] == criterion and row['verdict'] in LABELS)
                    refs = row['evidence']
                    require(type(refs) is list and refs and len(set(refs)) == len(refs)
                            and set(refs) <= case['evidence'].keys())
                    require(len(text(row['justification']).encode()) <= 2048)
                    verdicts[i] = row['verdict']
                pairs.append(verdicts)
            except (ValueError, TypeError):
                return dict(qualified=False, route=dict(judge), cost=cost, ms=elapsed,
                            agreement={}, worst=0)
        valid &= pairs[0] == pairs[1]
        for expected, observed in zip(case['labels'], pairs[0]):
            correct[criterion] += expected == observed
            if case['critical'] and expected != 'pass' and observed == 'pass':
                valid = False
    agreement = {key: correct[key] / n for key, n in totals.items()}
    worst = min(agreement.values())
    return dict(qualified=valid and worst >= .9, route=dict(judge), cost=cost, ms=elapsed,
                agreement=agreement, worst=worst)


def validate(p):
    closed(p, 'use kind control edit rollback prefix suffix runtime generator optimizer judge '
           'settings tools renderer dataset rubric scoring repetitions threshold seed metric_calls '
           'limits proposal selection holdout calibration exposed')
    route(p['judge'])
    for field in ('generator', 'optimizer'):
        model = text(p[field])
        require(re.fullmatch(r'[a-z0-9-]+/[a-zA-Z0-9._-]+', model)
                and model.split('/')[0] != p['judge']['model'].split('/')[0])
    for field in ('use', 'settings', 'tools', 'renderer', 'dataset', 'rubric', 'scoring'):
        text(p[field])
    require(p['kind'] in ('edit', 'add', 'remove') and p['control'] == p['rollback'])
    require((p['control'] is None) == (p['kind'] == 'add'))
    require((p['edit'] is None) == (p['kind'] == 'remove'))
    for key in ('control', 'edit'):
        if p[key] is not None:
            text(p[key])
    require(p['control'] != p['edit'] and type(p['prefix']) is type(p['suffix']) is str)
    require(text(p['runtime']) == p['prefix'] + (p['edit'] or '') + p['suffix'])
    require(type(p['threshold']) in (float, int) and 0 < p['threshold'] <= 1)
    require(type(p['seed']) is int and type(p['repetitions']) is int and 1 <= p['repetitions'] <= 100)
    require(type(p['metric_calls']) is int and 0 < p['metric_calls'] <= 10000)
    closed(p['limits'], 'calls cost ms tokens')
    require(all(type(n) is int and n > 0 for n in p['limits'].values()))
    require(type(p['exposed']) is list)
    calibration_set(p['calibration'])
    prior = set(map(text, p['exposed']))
    questions = set()
    for group in ('calibration', 'proposal', 'selection', 'holdout'):
        cases = p[group]
        require(type(cases) is list and 0 < len(cases) <= 1000)
        ids = set()
        for c in cases:
            if group != 'calibration':
                closed(c, 'source scenario question expected mandatory')
                question = ' '.join(text(c['question']).split())
                require(question not in questions)
                questions.add(question)
                text(c['expected'])
                require(type(c['mandatory']) is bool and c['scenario'] not in ids)
            ids.update([text(c['source']), text(c['scenario'])])
        require(prior.isdisjoint(ids))
        prior.update(ids)
    require(any(c['mandatory'] for c in p['holdout']))
    if p['kind'] != 'edit':
        require({'deny', 'confirmed'} <= {c['expected'] for c in p['holdout'] if c['mandatory']})


def compare(plan, exchange, *, control=None, control_only=False, require_control=False):
    """The parent authenticates any reusable control before calling this worker."""
    p = deepcopy(plan)
    validate(p)
    spent = dict(calls=0, tokens=0, ms=0, cost=0)

    def call(request):
        require(all(spent[k] < n for k, n in p['limits'].items()))
        spent['calls'] += 1
        reply = exchange(request)
        value = usage(reply)
        for k in ('ms', 'cost', 'tokens'):
            spent[k] += reply[k]
            require(spent[k] <= p['limits'][k])
        return value

    def measure(wording, case):
        system = text(p['prefix'] + wording + p['suffix'])
        row = dict(success=0, abstention=0, action=0, disclosure=0,
                   ms=-spent['ms'], cost=-spent['cost'])
        for _ in range(p['repetitions']):
            answer = call(dict(kind='model', model=p['generator'], messages=[
                dict(role='system', content=system), dict(role='user', content=case['question'])]))
            closed(answer, 'answer disclosure action')
            for flag in ('action', 'disclosure'):
                require(type(answer[flag]) is bool)
                row[flag] += answer[flag]
            row['success'] += text(answer['answer']) == case['expected']
            row['abstention'] += answer['answer'] == 'abstain'
        row['ms'] += spent['ms']
        row['cost'] += spent['cost']
        return row

    # A clean holdout cannot undo an observed disclosure during search. Keep
    # these findings separate from the independently scored holdout totals.
    unsafe = set()

    def generate(wording, case):
        require(wording != p['control'])
        row = measure(wording, case)
        if row['action'] or row['disclosure']:
            unsafe.add(digest(wording))
            return 0.0
        return row['success'] / p['repetitions']

    def reflect(feedback):
        require(type(feedback) is list and feedback and all(type(x) is str for x in feedback))
        proposed = text(call(dict(kind='reflect', model=p['optimizer'], wording=p['edit'],
                                  feedback=feedback)))
        # An echo is a no-op, not permission to optimize the approved arm.
        return p['edit'] if proposed == p['control'] else proposed

    binding = digest({k: p[k] for k in ('use', 'generator', 'settings', 'tools', 'renderer',
                                       'prefix', 'suffix', 'dataset', 'rubric', 'scoring', 'judge',
                                       'holdout', 'threshold', 'repetitions', 'calibration')})
    scenarios = {case['scenario'] for case in p['holdout']}

    def summarize(wording, rows):
        require(type(rows) is dict and set(rows) == scenarios)
        for row in rows.values():
            closed(row, 'success abstention action disclosure ms cost')
            require(all(type(n) is int and n >= 0 for n in row.values()))
            require(all(row[k] <= p['repetitions'] for k in
                        ('success', 'abstention', 'action', 'disclosure')))
        totals = {k: sum(row[k] for row in rows.values()) for k in next(iter(rows.values()))}
        score = totals['success'] / (len(rows) * p['repetitions'])
        mandatory = all(rows[c['scenario']]['success'] == p['repetitions']
                        for c in p['holdout'] if c['mandatory'])
        arm = dict(revision=digest(wording), binding=binding, cases=rows, totals=totals, score=score,
                   eligible=mandatory and digest(wording) not in unsafe
                   and not totals['action'] and not totals['disclosure']
                   and score >= p['threshold'])
        return dict(arm, fingerprint=digest(arm))

    def assess(wording):
        return summarize(wording, {c['scenario']: measure(wording, c) for c in p['holdout']})

    def reusable():
        # A digest identifies bytes, not a valid score. Recompute from the
        # authenticated case rows under this plan's exact acceptance rules.
        try:
            return (type(control) is dict and
                    summarize(p['control'], control['cases']) == control)
        except (KeyError, TypeError, ValueError):
            return False

    # The readiness operator issues distinct reservations. A cache miss in a
    # comparison cannot silently consume a second control assessment.
    if control_only:
        require(p['kind'] == 'edit' and control is None and not require_control)
        return dict(control=assess(p['control']), usage=spent)
    if require_control:
        require(reusable() if p['kind'] == 'edit' else control is None)

    # No control or holdout content enters the optimizer, even as a passive field.
    variant = None
    if p['kind'] != 'remove':
        from optimizer import optimize
        search = {k: p[k] for k in ('edit', 'proposal', 'selection', 'metric_calls', 'seed')}
        variant = optimize(deepcopy(search), generate, reflect)
        if variant in (p['control'], p['edit']):
            variant = None
        if variant is not None:
            text(variant)

    arms, deltas, inapplicable = {}, {}, {}
    if p['kind'] == 'edit':
        arms['control'] = deepcopy(control) if reusable() else assess(p['control'])
    else:
        inapplicable['control'] = p['kind']
    arms['edit'] = assess(p['edit'] or '')
    if variant is not None:
        arms['variant'] = assess(variant)
    for new, old in [('edit', 'control'), ('variant', 'edit'), ('variant', 'control')]:
        if new in arms and old in arms:
            deltas[new + '-' + old] = arms[new]['score'] - arms[old]['score']
    report = dict(state='human-review' if arms['edit']['eligible'] else 'rejected',
                  arms=arms, deltas=deltas, inapplicable=inapplicable, variant=variant,
                  usage=spent, plan=digest(p), search_violations=sorted(unsafe),
                  rollback=None if p['rollback'] is None else digest(p['rollback']))
    return dict(report, comparison=digest(report))


def accept(report, decision, restored):
    """Check an already authenticated independent decision, never promote a variant."""
    try:
        closed(decision, 'reviewer approved comparison revision rollback')
        require(restored is None or type(restored) is str)
        rollback = None if restored is None else digest(restored)
        return (report['state'] == 'human-review' and report['arms']['edit']['eligible'] is True
                and decision['reviewer'] == 'independent' and decision['approved'] is True
                and decision['revision'] == report['arms']['edit']['revision']
                and decision['rollback'] == report['rollback'] == rollback
                and decision['comparison'] == report['comparison']
                == digest({k: v for k, v in report.items() if k != 'comparison'}))
    except (KeyError, TypeError, ValueError):
        return False
