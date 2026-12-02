# SPDX-License-Identifier: AGPL-3.0-only
"""Writes licenses/crates.txt: the license of every crate in resvg.wasm. Run it after tools/env.sh.

    python native/wasm/resvg/gen_licenses.py
"""
import json
import subprocess
from pathlib import Path

here = Path(__file__).resolve().parent
cargo = ["cargo", "+1.100.1"]
common = ["--locked", "--manifest-path", str(here / "Cargo.toml")]
target = "wasm32-unknown-unknown"
tree = subprocess.check_output(
    [*cargo, "tree", *common, "--target", target, "-e", "normal", "--prefix", "none", "--format", "{p}"], text=True)
used = {tuple(line.split()[:2]) for line in tree.splitlines() if line.strip()}
meta = json.loads(subprocess.check_output(
    [*cargo, "metadata", *common, "--format-version", "1", "--filter-platform", target]))
out, missing = [], []
for package in sorted(meta["packages"], key=lambda p: (p["name"], p["version"])):
    if (package["name"], "v" + package["version"]) not in used or package["source"] is None:
        continue
    root = Path(package["manifest_path"]).parent
    files = sorted(p for p in root.iterdir()
                   if p.is_file() and p.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE")))
    out.append("=" * 78 + f"\n{package['name']} {package['version']} — {package['license']}\n"
               f"{package['repository'] or ''}\nAuthors: {', '.join(package['authors']) or '-'}\n")
    if not files:
        missing.append(f"{package['name']} {package['version']} ({package['license']})")
    for file in files:
        out.append(f"--- {file.name}\n{file.read_text(errors='replace').rstrip()}\n")
(here / "licenses" / "crates.txt").write_text("\n".join(out))
print(sum(1 for o in out if o.startswith("=")), "crates; without a license file:", missing)
