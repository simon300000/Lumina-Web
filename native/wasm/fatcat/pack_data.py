#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
"""Pack the complete fatcat runtime data into one reproducible gzip file.

Uncompressed layout: uint32 (little endian) index length, the JSON index
`[[path, size], ...]`, then the original bytes of every file in that order.
The files and paths match `fatcat_metadata_data` in the Python wheel (without
the licenses and the command line program). Prints the SHA-256 of the
uncompressed pack, which is also compiled into the module.
"""

import gzip
import hashlib
import json
from pathlib import Path
import sys

# fatcat-metadata 0.1.11 (08cf530): everything the wheel installs at runtime.
EXPECTED_FILES = 6903
EXPECTED_BYTES = 21_904_286


def main(source: Path, output: Path) -> None:
    translations = source / "translations"
    sources = source / "native-project-sources"
    files = {
        f"translations/{path.relative_to(translations).as_posix()}": path
        for path in translations.rglob("*") if path.is_file()
    }
    files |= {
        f"native_project_sources/{path.relative_to(sources).as_posix()}": path
        for path in sources.rglob("*") if path.is_file()
    }
    contents = [(name, files[name].read_bytes()) for name in sorted(files)]
    total = sum(len(data) for _, data in contents)
    if (len(contents), total) != (EXPECTED_FILES, EXPECTED_BYTES):
        raise SystemExit(f"unexpected fatcat data: {len(contents)} files, {total} bytes")
    index = json.dumps([[name, len(data)] for name, data in contents], separators=(",", ":")).encode()
    pack = len(index).to_bytes(4, "little") + index + b"".join(data for _, data in contents)
    output.write_bytes(gzip.compress(pack, 9, mtime=0))
    print(hashlib.sha256(pack).hexdigest())


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
