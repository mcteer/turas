"""Run only with an independent, one-use DATA admission and a reviewed VIEW build."""
import argparse
from pathlib import Path
import os
from data import supervise
from view import fingerprint, require

if __name__ == '__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ['package', 'tools', 'out', 'review', 'linux']:
        parser.add_argument(name, type=Path)
    parser.add_argument('approved')
    args = parser.parse_args()
    require(fingerprint(args.linux) == args.approved)
    supervise(args.package, args.tools, args.out, args.review, (args.linux, args.approved))
