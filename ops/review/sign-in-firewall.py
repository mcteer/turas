"""Read the deployed project rule with operator credentials outside PR CI."""
import json
import subprocess

PROJECT = 'prj_QA7qjF0H4M9rwVb4sPJlgsK7IQc0'
RULE = 'rule_turas_sign_in_rate_limit_jDWe66'


def verify(rule):
    conditions = [dict(type='path', op='eq', value='/session'),
                  dict(type='method', op='eq', value='POST')]
    limit = dict(action='rate_limit', algo='fixed_window', keys=['ip'], limit=10, window=60)
    action = dict(action='rate_limit', actionDuration=None, rateLimit=limit, redirect=None)
    if not (rule['id'] == RULE and rule['valid'] is True and rule['active'] is True
            and rule['conditionGroup'] == [dict(conditions=conditions)]
            and rule['action'] == dict(mitigate=action)):
        raise ValueError('Production sign-in firewall policy mismatch')


if __name__ == '__main__':
    verify(json.loads(subprocess.check_output(
        ['vercel', 'firewall', 'rules', 'inspect', RULE, '--project', PROJECT, '--json'],
        timeout=20)))
    print('Turas POST /session firewall verified')
