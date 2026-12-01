# SPDX-License-Identifier: AGPL-3.0-only
"""Which LAPACK does the SVD of the reference least_squares() use?

    tools/oracle/run.sh python tools/oracle/probe_lapack.py

Uses only public information of the SciPy wheel, and no disassembly:
  build    scipy.show_config(): what SciPy was built with
  link     the module with the SVD code, and which of a few given names its file contains. This is
           evidence of what it was linked to, not of which library was loaded.
Writes tests/fixtures/numerics/lapack.json. "runtime" stays unconfirmed: checking it would
mean listing the system libraries loaded by the process.
"""
from __future__ import annotations

import importlib
import platform
from pathlib import Path

import numpy as np
import scipy
from oracle_common import FIXTURES, save_json

NAMES = ("Accelerate.framework", "libscipy_openblas", "libopenblas", "dgesdd$NEWLAPACK", "dgesdd$NEWLAPACK$ILP64",
         "scipy_dgesdd", "dgesdd_")
decomp = importlib.import_module("scipy.linalg._decomp_svd")
module = importlib.import_module("scipy.linalg._batched_linalg")
assert decomp._batched_linalg is module
content = Path(module.__file__).read_bytes()
config = scipy.show_config(mode="dicts")
dependencies = config["Build Dependencies"]
keep = ("name", "found", "version", "detection method", "openblas configuration")
save_json(FIXTURES / "numerics" / "lapack.json", {
    "versions": {"python": platform.python_version(), "numpy": np.__version__, "scipy": scipy.__version__,
                 "machine": platform.machine()},
    "build": {name: {k: dependencies[name][k] for k in keep if k in dependencies[name]} for name in ("blas", "lapack")},
    "link": {"module": f"scipy/linalg/{Path(module.__file__).name}",
             # A name is found as a complete string: it must end with NUL (frameworks: anywhere)
             "found": [n for n in NAMES if (n.encode() if "." in n or n.startswith("lib") else n.encode() + b"\0") in content]},
    "runtime": "not confirmed",
})
print((FIXTURES / "numerics" / "lapack.json").read_text())
