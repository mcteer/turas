"""Read both deployed project rules with operator credentials outside PR CI."""
import json
import subprocess

PROJECT = 'prj_QA7qjF0H4M9rwVb4sPJlgsK7IQc0'
EDGE = 'rule_turas_sign_in_rate_limit_jDWe66'
SHARED = 'rule_turas_shared_password_check_NBd9yl'


def verify(rule_id, rule):
    conditions, key = {
        EDGE: ([dict(type='path', op='eq', value='/session'),
                dict(type='method', op='eq', value='POST')], 'ip'),
        SHARED: ([dict(type='rate_limit_api_id', op='eq', value='turas-password')],
                 'header:x-vercel-rate-limit-key'),
    }[rule_id]
    limit = dict(action='rate_limit', algo='fixed_window', keys=[key], limit=10, window=60)
    # The API can omit unset fields or return them as null.
    action = dict(actionDuration=None, redirect=None)
    action.update(rule['action']['mitigate'])
    if not (rule['id'] == rule_id and rule['valid'] is True and rule['active'] is True
            and rule['conditionGroup'] == [dict(conditions=conditions)]
            and set(rule['action']) == {'mitigate'}
            and action == dict(action='rate_limit', actionDuration=None, rateLimit=limit, redirect=None)):
        raise ValueError('Production sign-in firewall policy mismatch')


if __name__ == '__main__':
    for identifier in (EDGE, SHARED):
        verify(identifier, json.loads(subprocess.check_output(
            ['vercel', 'firewall', 'rules', 'inspect', identifier, '--project', PROJECT, '--json'],
            timeout=20)))
    print('Turas POST /session and shared password limits verified')
