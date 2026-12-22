"""Trigger only the operator's fixed sample/control check. No Docker access required."""
import json
import os
from pathlib import Path
import sys
import time
import uuid


def request(out):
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
    deadline = time.monotonic() + 120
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
