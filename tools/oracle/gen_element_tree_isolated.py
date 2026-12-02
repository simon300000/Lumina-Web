# SPDX-License-Identifier: AGPL-3.0-only
"""Isolated reference data for web/src/lib/element_tree.ts: one new Python process per result.

    tools/oracle/run.sh python tools/oracle/gen_element_tree_isolated.py            writes isolated.json.gz
    tools/oracle/run.sh python tools/oracle/gen_element_tree_isolated.py --check    compares, writes nothing
    tools/oracle/run.sh python tools/oracle/gen_element_tree_isolated.py --compare  isolated and original data

web/test/lib/element_tree_isolated.test.ts has the rules. The original files are only read.
"""
from __future__ import annotations

import gzip
import hashlib
import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

ROOT = Path(os.environ["ORACLE_ROOT"])
OUT = ROOT / "tests" / "fixtures" / "element_tree"
CHILD = ROOT / "tools" / "oracle" / "element_tree_isolated_case.py"
LIMIT = 3000
NATIVE_LIMIT = 50_000
SVG = "http://www.w3.org/2000/svg"


def load(name: str):
    return json.loads(gzip.decompress((OUT / name).read_bytes()))


def compact(value):
    data = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(data) <= LIMIT:
        return value
    return {"bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def run(request: dict):
    """The child process inherits the sandbox and the environment."""
    done = subprocess.run([sys.executable, str(CHILD)], input=json.dumps(request), capture_output=True, text=True)
    if done.returncode != 0:
        label = {key: value for key, value in request.items() if key != "input"}
        raise RuntimeError(f"{label}: exit {done.returncode}\n{done.stderr[-2000:]}")
    step, value = json.loads(done.stdout)
    return step, value if isinstance(value, dict) and "error" in value else compact(value)


def has_error(value) -> bool:
    return isinstance(value, dict) and "error" in value


def flow_document(shape: str, depth: int):
    """A clipPath with `depth` nested groups."""
    head, tail = f'<svg xmlns="{SVG}"><clipPath id="clip">', "</clipPath></svg>"
    if shape == "plain":
        return [[head, 1], ["<g>", depth], ["</g>", depth], [tail, 1]]
    if shape == "ids":  # every group is also in the index
        return [[head + "".join(f'<g id="g{i}">' for i in range(depth)), 1], ["</g>", depth], [tail, 1]]
    if shape == "mixed":  # only every second group is in the index
        groups = "".join(f'<g id="g{i}" a="&lt;">t' if i % 2 else "<g>" for i in range(depth))
        return [[head + groups, 1], ["</g>x", depth], [tail, 1]]
    entities = "".join(f"<!ENTITY e{i} '<g>&e{i + 1};</g>'>" for i in range(depth)) + f"<!ENTITY e{depth} 'x'>"
    return [[f"<!DOCTYPE svg [{entities}]>{head}&e0;{tail}", 1]]


def requests():
    """(section, key, request, old result) for every isolated result. Request None has no Python result."""
    for number, case in enumerate(load("documents.json.gz")["cases"]):
        output = case.get("output")
        if output is None or not (case["name"].startswith("nested/") or any(has_error(item) for item in output)):
            continue
        deep = any(count > NATIVE_LIMIT for _text, count in case["input"])
        for item, old in enumerate(output):
            key = {"name": case["name"], "document": number, "item": item}
            copies = item == 2 or (item > 2 and item % 2 == 0)
            request = None if deep and copies else {"kind": "output", "input": case["input"], "item": item}
            yield "outputs", key, request, old
    recursion = load("recursion.json.gz")
    for row in recursion["rows"]:
        opening, leaf, closing = recursion["shapes"][row["shape"]]
        for depth in (row["last_ok"], row["last_ok"] + 1, row["last_ok"] + 2, 20_000):
            if depth == 0:
                continue
            parts = [[opening, depth - 1], [leaf, 1], [closing, depth - 1]]
            if row["shape"] == "namespaces" and depth > 1:
                parts = [[opening, depth - 1], [leaf, 1], [closing, depth - 2], [closing[:-1], 1]]
            key = {"function": row["function"], "shape": row["shape"], "caller": row["caller"], "depth": depth}
            yield "recursion", key, {"kind": "recursion", "input": parts, "function": row["function"],
                                     "caller": row["caller"]}, None if depth == row["last_ok"] else row["error"]
    for flow in ("filter", "surface", "clip", "recover"):
        for shape in ("plain", "ids", "mixed", "entities"):
            for depth in (1, 10, 100, 500, 900, 990, 993, 994, 995, 996):
                parts = flow_document(shape, depth)
                yield "flows", {"flow": flow, "shape": shape, "depth": depth, "input": parts}, {
                    "kind": flow, "input": parts}, None


def generate():
    work = list(requests())
    with ThreadPoolExecutor(6) as pool:
        results = list(pool.map(lambda entry: None if entry[2] is None else run(entry[2]), work))
    outputs, recursion, flows, pairs = [], [], [], []
    for (section, key, _request, old), found in zip(work, results):
        if section == "outputs":
            new = None if found is None else found[1]
            outputs.append({**key, "result": new})
            pairs.append((section, key, old, new, found is not None))
        elif section == "recursion":
            row = {name: key[name] for name in ("function", "shape", "caller")}
            if not recursion or {name: recursion[-1][name] for name in row} != row:
                recursion.append({**row, "results": []})
            recursion[-1]["results"].append([key["depth"], found[1]])
            pairs.append((section, key, old, found[1], True))
        else:
            assert found[0] != "index", key  # outside the scope of the rules
            flows.append({**key, "result": list(found) if key["flow"] in ("clip", "recover") else found[1]})
    return {"outputs": outputs, "recursion": recursion, "flows": flows}, pairs


def main() -> None:
    value, pairs = generate()
    data = json.dumps(value, ensure_ascii=True, separators=(",", ":")).encode("ascii")
    path = OUT / "isolated.json.gz"
    print({name: len(items) for name, items in value.items()}, "results compared with old data:",
          sum(pair[4] for pair in pairs), "without a Python result:", sum(not pair[4] for pair in pairs))
    if "--check" in sys.argv or "--compare" in sys.argv:
        same = path.exists() and gzip.decompress(path.read_bytes()) == data
        print("isolated.json.gz is the same" if same else "isolated.json.gz is different")
        if "--compare" in sys.argv:
            for section, key, old, new, available in pairs:
                if not available:
                    print("NO PYTHON RESULT", section, key)
                elif old != new:
                    print("DIFFERENT", section, key, "\n  old:", str(old)[:200], "\n  new:", str(new)[:200])
            print("differences:", sum(old != new for _s, _k, old, new, available in pairs if available))
        sys.exit(0 if same else 1)
    # manifest.json describes the original files and is not changed.
    path.write_bytes(gzip.compress(data, 9, mtime=0))
    print(f"{path.name}: {len(data)} bytes, {path.stat().st_size} compressed")


if __name__ == "__main__":
    main()
