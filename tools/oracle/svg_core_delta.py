# SPDX-License-Identifier: AGPL-3.0-only
"""Reduces a svg_core_reference.py result to the cases that differ from another platform.

    python svg_core_delta.py BASE.json.gz FULL.json.gz OUT.json.gz

Full results stay exact: a case that is missing from OUT is identical, in order, to BASE.
"""
import gzip
import json
import sys
from pathlib import Path


def load(path):
    return json.loads(gzip.decompress(Path(path).read_bytes()))


def main():
    base, result = load(sys.argv[1]), load(sys.argv[2])
    for kind in ("analyze", "regions", "holes"):
        if result[kind].keys() != base[kind].keys():
            sys.exit("the two results were created from different cases")
        result[kind] = {k: v for k, v in result[kind].items() if v != base[kind][k]}
        print(kind, len(result[kind]), "of", len(base[kind]))
    text = json.dumps(result, separators=(",", ":"), allow_nan=False)
    Path(sys.argv[3]).write_bytes(gzip.compress(text.encode(), 9, mtime=0))


main()
