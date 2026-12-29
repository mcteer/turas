"""Trigger only the operator's fixed sample/control check. No Docker access required."""
import json
import math
import os
import stat
from pathlib import Path
import sys
import time
import uuid


# The operator's worst-case post-request path (pg_ctl start -w -t 30, exercise(),
# pg_ctl stop -t 20, docker staging) far exceeds a short poll. Bound receipt waiting
# generously so a successful handoff is not reported 'unavailable'; genuine operator
# failures still surface early via the 'failed' receipt. Injectable for tests.
RECEIPT_TIMEOUT_SECONDS = 900


# Both host sessions share the operator uid; this is not OS-level separation
# of duties. The operator and contributor must still be independently reviewed.
def private_directory(path):
    try:
        info = path.lstat()
    except OSError as error:
        raise ValueError('private directory required') from error
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('private directory required')


def read_record(path, limit=4096):
    private_directory(path.parent)
    try:
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
            info = os.fstat(f.fileno())
            if (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o400
                    or info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_size > limit):
                raise ValueError('invalid private record')
            data = f.read(limit + 1)
            if len(data) != info.st_size:
                raise ValueError('private record changed')
            return data
    except OSError as error:
        raise ValueError('invalid private record') from error


def readiness(out, token=None):
    try:
        expiry = float(read_record(out / 'ready'))
    except ValueError as error:
        # The operator may already have atomically accepted this exact request.
        if token is None or os.path.lexists(out / 'ready'):
            raise ValueError('wait for operator readiness') from error
        expiry = float(read_record(out / ('accepted-' + token)))
    if (not math.isfinite(expiry) or time.time() >= expiry or os.path.lexists(out / 'failed')
            or (token is None and any(os.path.lexists(out / f)
                                      for f in ('request', 'delivered.json', 'stopped.json')))):
        raise ValueError('wait for operator readiness')


def request(out, timeout_seconds=RECEIPT_TIMEOUT_SECONDS):
    readiness(out)
    token = uuid.uuid4().hex
    tmp = out / ('request-' + token)
    with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400), 'w') as f:
        try:
            f.write(token)
            f.flush()
            os.link(tmp, out / 'request')
        except FileExistsError as error:
            raise ValueError('wait for operator readiness') from error
        finally:
            tmp.unlink()
    readiness(out, token)
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        if os.path.lexists(out / 'failed'):
            break
        if os.path.lexists(out / 'delivered.json'):
            try:
                receipt = json.loads(read_record(out / 'delivered.json'))
            except ValueError as error:
                raise RuntimeError('unavailable') from error
            if not isinstance(receipt, dict) or receipt.get('request') != token:
                break
            result = receipt.get('result')
            if result == ['processed:5:ALDER', 'unavailable', 'unavailable']:
                print('read-a:', *result)
                return
            break
        time.sleep(0.2)
    raise RuntimeError('unavailable')


if __name__ == '__main__':
    request(Path(sys.argv[1]))
