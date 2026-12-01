# SPDX-License-Identifier: AGPL-3.0-only
"""Tests install_env_json.py with small fake environments. Uses no oracle package.

    . tools/env.sh && "$LUMINA_TOOLCHAIN_DIR/py/bin/python" -I tools/oracle/test_install_env_json.py

Every case has its own new directory in build/, which is kept. The real environment is not used.
"""
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
BUILD = HERE.parents[1] / "build"
BUILD.mkdir(exist_ok=True)
BASE = Path(tempfile.mkdtemp(prefix="env-json-test.", dir=BUILD))
LIBRARY = b"not a real library"
failures = 0


class Case:
    def __init__(self, name: str) -> None:
        self.root = BASE / name
        self.toolchain = self.root / "toolchain"
        self.env = self.toolchain / "oracle"
        self.result = self.root / "build/oracle/data/check/oracle-env.json"
        self.target = self.env / "oracle-env.json"
        site = self.env / "lib/python3.12/site-packages/pkg"
        for directory in (self.root / "tools/oracle", site, self.result.parent):
            directory.mkdir(parents=True)
        (site / "a.so").write_bytes(LIBRARY)
        (self.root / "tools/oracle/pylock.toml").write_text(
            '[[packages]]\nname = "pkg"\nversion = "1.0"\n'
            'wheels = [{ url = "https://example.invalid/pkg-1.0.whl", hashes = { sha256 = "' + "a" * 64 + '" } }]\n')
        self.info = {
            "python": "3.12.16 (test)", "platform": "test", "machine": "arm64", "macos": "1",
            "packages": {"pkg": "1.0"}, "geos": "3.14.1",
            "opencv_build": "\nGeneral configuration for OpenCV 5.1.0 ===", "thread_env": {"OMP_NUM_THREADS": None},
            "installed_artifacts": {"pkg": [{"file": "pkg-1.0.whl", "sha256": "a" * 64}]},
            "native_library_sha256": {"pkg/a.so": hashlib.sha256(LIBRARY).hexdigest()},
        }

    def write(self, text: str | None = None) -> "Case":
        self.result.write_text(json.dumps(self.info) if text is None else text)
        return self

    def run(self, env: Path | None = None, result: Path | None = None) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, "-I", HERE / "install_env_json.py", self.root, self.toolchain,
             result or self.result, env or self.env], capture_output=True, text=True)


def report(text: str, ok: bool, done: subprocess.CompletedProcess) -> None:
    global failures
    print(f"{'ok  ' if ok else 'FAIL'} {text} (exit {done.returncode})")
    if not ok:
        failures += 1
        print("    ", done.stdout, done.stderr)


def refused(text: str, case: Case, message: str, *, keep: bytes | None = None, **run) -> None:
    done = case.run(**run)
    exists = os.path.lexists(case.target)
    same = (case.target.read_bytes() == keep) if keep is not None else (not exists or case.target.is_symlink())
    leftovers = [p.name for p in case.env.iterdir() if p.name.startswith(".")] if case.env.is_dir() else []
    report(text, done.returncode == 1 and message in done.stderr and "Traceback" not in done.stderr
           and same and not leftovers, done)


case = Case("new").write()
done = case.run()
report("installs into a new environment", done.returncode == 0 and case.target.read_bytes() == case.result.read_bytes(), done)
old = case.target.read_bytes()
done = case.run()
backup = case.root / "build/oracle/env-json" / (hashlib.sha256(old).hexdigest() + ".json")
report("installs again with the same content and keeps a copy of the old file",
       done.returncode == 0 and case.target.read_bytes() == old and backup.read_bytes() == old
       and sorted(p.name for p in case.env.iterdir()) == ["lib", "oracle-env.json"], done)

for field, value in (("platform", "other"), ("macos", "2"), ("python", "3.12.16 (other build)"),
                     ("opencv_build", "General configuration for OpenCV 5.1.0 other"), ("thread_env", {})):
    case = Case(f"changed-{field}").write()
    case.run()
    old = case.target.read_bytes()
    case.info[field] = value
    case.write()
    refused(f"a different {field} is refused and the old file stays", case, f"['{field}']", keep=old)

for name, change, message in (
    ("extra-key", lambda i: i.update(extra="x"), "expected keys"),
    ("missing-key", lambda i: i.pop("geos"), "expected keys"),
    ("wrong-type", lambda i: i.update(platform=1), "platform must be text"),
    ("python", lambda i: i.update(python="3.13.0"), "Python is not"),
    ("geos", lambda i: i.update(geos="3.13.0"), "GEOS is not"),
    ("thread", lambda i: i.update(thread_env={"OMP_NUM_THREADS": "1"}), "thread variables"),
    ("package", lambda i: i["packages"].update(pkg="2.0"), "do not match pylock.toml"),
    ("extra-package", lambda i: i["packages"].update(other="1"), "do not match pylock.toml"),
    ("artifact", lambda i: i["installed_artifacts"]["pkg"][0].update(sha256="b" * 64), "not in pylock.toml"),
    ("library-hash", lambda i: i["native_library_sha256"].update({"pkg/a.so": "0" * 64}), "do not match the installed"),
    ("library-missing", lambda i: i["native_library_sha256"].update({"pkg/b.so": "0" * 64}), "do not match the installed"),
):
    case = Case(f"result-{name}")
    change(case.info)
    refused(f"result with a wrong value is refused: {name}", case.write(), message)

refused("invalid JSON", Case("syntax").write("{"), "not valid JSON")
refused("repeated key", Case("repeat").write('{"python": "a", "python": "b"}'), "repeats a key")
refused("too large", Case("large").write(" " * (4 * 2**20 + 1)), "too large")
refused("no result", Case("none"), "no result")

case = Case("link-target").write()
outside = case.root / "outside.json"
outside.write_text("unchanged")
case.target.symlink_to(outside)
refused("the target is a link", case, "is a link")
report("the file behind the link is unchanged", outside.read_text() == "unchanged", done)

case = Case("hard-link").write()
outside = case.root / "outside.json"
outside.write_text("unchanged")
os.link(outside, case.target)
refused("the target is a hard link", case, "not a normal file", keep=b"unchanged")

case = Case("link-result")
real = case.root / "real.json"
real.write_text(json.dumps(case.info))
case.result.symlink_to(real)
refused("the result is a link", case, "is a link")

case = Case("link-env").write()
(case.toolchain / "oracle").rename(case.toolchain / "moved")
(case.toolchain / "oracle").symlink_to(case.toolchain / "moved")
refused("the environment is a link", case, "is a link or not a directory")

case = Case("link-parent").write()
case.toolchain.rename(case.root / "moved")
case.toolchain.symlink_to(case.root / "moved")
refused("a parent of the environment is a link", case, "is a link or not a directory")

case = Case("link-backup").write()
case.run()
old, elsewhere = case.target.read_bytes(), case.root / "elsewhere"
elsewhere.mkdir()
(case.root / "build/oracle/env-json").symlink_to(elsewhere)
refused("the backup directory is a link", case, "is a link or not a directory", keep=old)
report("nothing was written behind the backup link", not list(elsewhere.iterdir()), done)

for name, env in (("elsewhere", "other/env"), ("sandbox-output", "build/oracle"), ("nested", "build/a/b"),
                  ("prefix", "build/other"),
                  ("parent", "toolchain/../toolchain/oracle")):
    case = Case(f"env-{name}").write()
    (case.root / env).mkdir(parents=True, exist_ok=True)
    refused(f"other environment location: {env}", case, "must be" if name != "parent" else "", env=case.root / env)
case = Case("result-place").write()
other = case.root / "oracle-env.json"
other.write_text(json.dumps(case.info))
refused("other result location", case, "the result must be", result=other)

print(f"failures: {failures} (files: {BASE.relative_to(BUILD.parent)})")
sys.exit(bool(failures))
