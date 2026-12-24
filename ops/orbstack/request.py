"""Trigger only the operator's fixed sample/control check. No Docker access required."""
import json
import os
from pathlib import Path
import sys
import time
import uuid


# The operator's worst-case post-request path (pg_ctl start -w -t 30, exercise(),
# pg_ctl stop -t 20, docker staging) far exceeds a short poll. Bound receipt waiting
# generously so a successful handoff is not reported 'unavailable'; genuine operator
# failures still surface early via the 'failed' receipt. Injectable for tests.
RECEIPT_TIMEOUT_SECONDS = 900


def request(out, timeout_seconds=RECEIPT_TIMEOUT_SECONDS):
    if (not (out / 'ready').is_file() or time.time() >= float((out / 'ready').read_text())
            or any((out / f).exists() for f in ['failed', 'delivered.json', 'stopped.json'])):
        raise ValueError('wait for operator readiness')
    token = uuid.uuid4().hex
    tmp = out / ('request-' + token)
    tmp.write_text(token)
    try:
        os.link(tmp, out / 'request')
    finally:
        tmp.unlink()
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        if (out / 'failed').exists():
            break
        if (out / 'delivered.json').is_file():
            receipt = json.loads((out / 'delivered.json').read_bytes())
            if receipt['request'] != token:
                break
            result = receipt['result']
            if result == ['processed:5:ALDER', 'unavailable', 'unavailable']:
                print('read-a:', *result)
                return
            break
        time.sleep(0.2)
    raise RuntimeError('unavailable')


if __name__ == '__main__':
    request(Path(sys.argv[1]))
