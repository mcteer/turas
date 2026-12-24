"""One private offline job. The parent alone authorizes and meters each request."""
import json
import os
import sys


LIMIT = 2 * 1024 * 1024
# SDK progress redirects stdout. Retain the pipe independently of those redirects.
pipe = sys.stdout.buffer


def read():
    data = sys.stdin.buffer.readline(LIMIT + 1)
    if len(data) > LIMIT or not data.endswith(b'\n'):
        raise ValueError
    return json.loads(data.decode('utf-8'))


def send(kind, payload):
    data = json.dumps({kind: payload}, ensure_ascii=False, allow_nan=False,
                      separators=(',', ':')).encode() + b'\n'
    if len(data) > LIMIT:
        raise ValueError
    pipe.write(data)
    pipe.flush()


def exchange(request):
    send('request', request)
    return read()


def audit(event, _):
    if event.startswith(('socket.', 'subprocess.', 'os.exec', 'os.spawn')) or event in {
            'os.system', 'os.putenv', 'os.unsetenv', 'os.fork'}:
        raise PermissionError


def main():
    if os.environ or sys.version_info[:3] != (3, 12, 14) or not (
            sys.flags.isolated and sys.flags.no_site and sys.flags.dont_write_bytecode):
        raise ValueError
    # Refuse to consume a job outside the deny-by-default parent sandbox.
    for path in ('..', '/Users'):
        try:
            os.listdir(path)
        except PermissionError:
            continue
        raise PermissionError
    sys.addaudithook(audit)
    sys.path.extend([os.getcwd(), sys.argv[1]])
    from compare import calibrate, compare

    job = read()
    kind = job['kind']
    if kind == 'calibrate' and set(job) == {'kind', 'route', 'cases', 'seed'}:
        return calibrate(job['route'], job['cases'], exchange, seed=job['seed'])
    if kind == 'control' and set(job) == {'kind', 'plan'}:
        return compare(job['plan'], exchange, control_only=True)
    if kind == 'compare' and set(job) in ({'kind', 'plan'}, {'kind', 'plan', 'control'}):
        return compare(job['plan'], exchange, control=job.get('control'), require_control=True)
    raise ValueError


if __name__ == '__main__':
    try:
        send('result', main())
    except Exception:
        # Never emit Python exceptions, prompts, paths or private responses.
        sys.exit(1)
