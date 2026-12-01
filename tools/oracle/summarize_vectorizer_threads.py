"""Makes a small summary of gen_vectorizer_threads.py and check_vectorizer_stages.py for Git.

It writes DATA/results/summary.json. A checked copy is tests/fixtures/vectorizer-threads/summary.json. The
full records stay below build/. Unconfirmed runs are listed, not left out.

Usage: ORACLE_DATA=threads run.sh python summarize_vectorizer_threads.py
"""
from __future__ import annotations

import json

import gen_vectorizer as base
import gen_vectorizer_large as large
from gen_vectorizer_threads import OUT, THREADS
from oracle_common import sha256_file


def read(name: str) -> list[dict]:
    return [json.loads(line) for line in (OUT / name).read_text(encoding="utf-8").splitlines()]


def main() -> None:
    runs, stages = read("runs.jsonl"), read("stages.jsonl")
    groups = {}
    for group in ("core", "files", "large"):
        of_group = [r for r in runs if r["group"] == group]
        settings = {}
        for threads in THREADS:
            some = [r for r in of_group if r["threads"] == threads]
            timed = [r for r in some if r["mode"] == "time"]
            cpu = [r["other_cpu_s"] for r in timed]
            settings[str(threads or "default")] = {
                "runs": len(some), "same_as_old_reference": sum(r["same_as_reference"] for r in some),
                "confirmed": sum(r["confirmed"] for r in some),
                "confirmed_with_a_conversion": sum(r["confirmed"] and "svg_sha256" in r["result"] for r in some),
                "threads_reported": sorted({r["threads_reported"] for r in some}),
                "os_threads_before_and_after": sorted({(r["os_threads_before"], r["os_threads_after"]) for r in timed}),
                "other_cpu_s_min_max": [min(cpu), max(cpu)],
            }
        names = list(dict.fromkeys(r["name"] for r in of_group))
        outputs = {n: {r["result"].get("svg_sha256") or f"{r['result']['error']}: {r['result']['message']}"
                       for r in of_group if r["name"] == n} for n in names}
        every = {"core": [c["name"] for c in base.cases()], "large": [c["name"] for c in large.cases()]}.get(group, names)
        groups[group] = {
            "settings": settings, "cases": names, "cases_not_run": [n for n in every if n not in names],
            "cases_with_more_than_one_output": [n for n in names if len(outputs[n]) > 1],
            "not_confirmed": [f"{r['name']} threads={r['threads'] or 'default'} {r['mode']} {r['run']}"
                              for r in of_group if not r["confirmed"]],
        }
    wheel_runs = [(s["name"], k, v) for s in stages for k, v in s["steps"].items() if k != "ours-1"]
    summary = {
        "old_references": "core, files and large: the wheel's default thread count, with no record of the real "
                          "number of threads. api.json: does not run the wheel.",
        "runs_sha256": sha256_file(OUT / "runs.jsonl"), "stages_sha256": sha256_file(OUT / "stages.jsonl"),
        "groups": groups,
        "stages": {
            "cases": [s["name"] for s in stages],
            "runs_with_the_wheel_opencv": len(wheel_runs),
            "final_svg_same_as_the_wheel": sum(v["same_as_wheel_svg"] is True for _, _, v in wheel_runs),
            "steps_that_change_with_the_thread_count": {
                s["name"]: changed for s in stages if (changed := {
                    k: v for k, v in s["differences_from_one_thread"].items() if k != "ours-1" and v != "none"})},
            "our_native_build_with_one_thread": {
                s["name"]: {"svg_same": s["ours_svg_same_as_one_thread"],
                            "different_steps": s["differences_from_one_thread"]["ours-1"]} for s in stages},
        },
    }
    (OUT / "summary.json").write_text(json.dumps(summary, indent=1) + "\n", encoding="utf-8")
    print("RESULT", {g: (len(v["cases"]), len(v["cases_not_run"]), len(v["not_confirmed"]),
                         v["cases_with_more_than_one_output"]) for g, v in groups.items()})


if __name__ == "__main__":
    main()
