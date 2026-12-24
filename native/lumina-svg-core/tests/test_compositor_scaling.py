"""Compositor correctness at both sample sizes, independent of host speed."""

from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys

import lumina_svg_core
import pytest


SPEC = importlib.util.spec_from_file_location(
    "benchmark_compositor",
    Path(__file__).resolve().parents[1] / "tools" / "benchmark_compositor.py",
)
assert SPEC is not None and SPEC.loader is not None
COMPOSITOR = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(COMPOSITOR)
FIXTURES = Path(__file__).resolve().parent / "fixtures"


@pytest.mark.parametrize("count", [600, 2400])
def test_disconnected_paints_preserve_all_components(count: int) -> None:
    COMPOSITOR.check_disconnected(count)


@pytest.mark.parametrize("count", [200, 800])
def test_fully_overlapping_paints_preserve_final_half_planes(count: int) -> None:
    COMPOSITOR.check_overlapping(count)


@pytest.mark.parametrize("count", [150, 600])
def test_distributed_paints_preserve_each_visible_component(count: int) -> None:
    COMPOSITOR.check_distributed(count)


@pytest.mark.parametrize("count", [600, 2400])
def test_exact_duplicate_paints_keep_last_owner_and_color(count: int) -> None:
    COMPOSITOR.check_duplicates(count)


@pytest.mark.parametrize("nested", [False, True])
def test_nested_viewport_preserves_the_curve(nested: bool) -> None:
    COMPOSITOR.check_nested_viewport(nested)


def _clipped_curve_fixture(mode: str) -> str:
    path = "M-4 2" + "c1 .02 3 .02 4 0" * 27 + "v.25H-4Z"
    if mode == "clip-path":
        return (
            "<svg><defs><clipPath id='c'><rect width='100' height='20'/>"
            "</clipPath></defs>"
            f"<path clip-path='url(#c)' d='{path}'/></svg>"
        )

    mirrored = mode == "mirror"
    group = "<g transform='translate(115 0) scale(-1 1)'>" if mirrored else "<g>"
    x = 3 if mirrored else 12
    return (
        "<svg viewBox='0 0 100 24' overflow='visible'>"
        f"{group}<svg x='{x}' y='3' width='100' height='20' "
        f"viewBox='0 0 100 20'><path d='{path}'/></svg></g></svg>"
    )


def _measure_clipped_svg(
    svg: str, *, workers: int = 1, allow_strokes: bool = False,
    rss_limit_mib: int = 192,
) -> dict:
    # Use a fresh process for peak RSS. Stop a regressed worker before it can
    # complete a pathological subdivision.
    program = """
import json
import os
import sys
import threading
import time
import lumina_svg_core as core

rss_limit = int(sys.argv[1]) * 1024**2
if sys.platform in {"darwin", "linux"}:
    import resource

    def peak_rss():
        if sys.platform == "linux":
            try:
                with open("/proc/self/status", encoding="utf-8") as status:
                    for line in status:
                        if line.startswith("VmHWM:"):
                            return int(line.split()[1]) * 1024
            except OSError:
                pass
        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        return rss if sys.platform == "darwin" else rss * 1024

    def watch_rss():
        while True:
            time.sleep(0.01)
            rss = peak_rss()
            if rss > rss_limit:
                print(f"native replay crossed the RSS limit ({rss} bytes)", file=sys.stderr, flush=True)
                os._exit(1)

    threading.Thread(target=watch_rss, daemon=True).start()

svg = sys.stdin.read()
start = time.perf_counter()
result = core.analyze_svg_svg(svg, 100.0, 0.02, allow_strokes=sys.argv[2] == "1")
report = {
    "seconds": time.perf_counter() - start,
    "status": result.status,
    "reason": result.reason_code,
    "bbox": result.bbox,
    "components": result.raw.component_count,
    "fragments": result.unprintable_fragments.reason_codes,
}
if sys.platform in {"darwin", "linux"}:
    report["peak_rss_bytes"] = peak_rss()
print(json.dumps(report))
"""
    measured = subprocess.run(
        [sys.executable, "-B", "-c", program, str(rss_limit_mib), str(int(allow_strokes))],
        input=svg, text=True, capture_output=True, timeout=10,
        env={**os.environ, "LUMINA_SVG_REPLAY_THREADS": str(workers)},
    )
    assert measured.returncode == 0, measured.stderr
    result = json.loads(measured.stdout)
    if sys.platform in {"darwin", "linux"}:
        assert result["peak_rss_bytes"] < rss_limit_mib * 1024**2, result
    return result


@pytest.mark.parametrize(
    ("mode", "bbox"),
    [
        ("nested", (0.0, 0.0, 112.0, 24.0)),
        ("mirror", (0.0, 0.0, 112.0, 24.0)),
        ("clip-path", (0.0, 2.0, 100.0, 0.25)),
    ],
)
def test_curve_sizing_preserves_clipped_extent_with_bounded_memory(
    mode: str, bbox: tuple[float, ...],
) -> None:
    result = _measure_clipped_svg(_clipped_curve_fixture(mode))
    assert result["status"] == "supported", result["reason"]
    assert result["bbox"] == pytest.approx(bbox, abs=1e-5)
    assert result["components"] == 1


@pytest.mark.parametrize("viewbox", [True, False], ids=["viewport", "no-viewport"])
@pytest.mark.parametrize("direction", ["identical", "reversed"])
def test_evenodd_cancelled_curves_stop_clip_sizing(
    viewbox: bool, direction: str,
) -> None:
    svg = (FIXTURES / "clip_evenodd_cancelled.svg").read_text(encoding="utf-8")
    if direction == "reversed":
        svg = svg.replace(
            "Z M0 0C0 100 100 100 100 0Z", "Z M100 0C100 100 0 100 0 0Z",
        )
    if not viewbox:
        svg = svg.replace(' viewBox="0 0 10 10"', "", 1)
    result = _measure_clipped_svg(svg)

    assert result["seconds"] < 0.5, result
    assert result["components"] == 0
    if viewbox:
        assert result["status"] == "supported", result["reason"]
        assert result["bbox"] == [0.0, 0.0, 10.0, 10.0]
        assert result["fragments"] == ["fill_rule_cancelled"]
    else:
        assert result["status"] == "unsupported", result
        assert result["reason"] == "unsupported_clipped_geometry"


def test_uncertain_empty_clip_sizing_has_a_bounded_work_limit() -> None:
    # The clip overlaps the curve's bounding box, above the curve itself.
    # An empty coarse replay is insufficient to rule out a narrow overlap.
    result = _measure_clipped_svg(
        "<svg><defs><clipPath id='c'>"
        "<rect x='40' y='74.9' width='0.1' height='0.05'/>"
        "</clipPath></defs><path d='M0 0C0 100 100 100 100 0Z' "
        "clip-path='url(#c)'/></svg>"
    )

    assert result["status"] == "unsupported", result
    assert result["reason"] == "unsupported_clip_dynamic_range"
    assert result["components"] == 0


@pytest.mark.parametrize("gap", [1e-2, 1e-4, 1e-6])
def test_reverse_winding_curve_cancellation_preserves_the_clipped_slit(gap: float) -> None:
    svg = (FIXTURES / "cancel-plus-narrow-nonzero-1e-06.svg").read_text(encoding="utf-8")
    svg = svg.replace("999.999999000000", f"{1000 - gap:.12f}")
    result = _measure_clipped_svg(svg, rss_limit_mib=96)

    assert result["status"] == "supported", result
    assert result["components"] == 1
    assert result["fragments"] == ["fill_rule_cancelled"]
    assert result["bbox"] == pytest.approx(
        (1000 - gap, 0.0, gap, gap), rel=3e-5, abs=1e-12,
    )


def test_narrow_clip_limits_differently_segmented_curves() -> None:
    svg = (FIXTURES / "cancel-plus-narrow-evenodd-split.svg").read_text(encoding="utf-8")
    result = _measure_clipped_svg(svg, rss_limit_mib=96)

    assert result["status"] == "unsupported", result
    assert result["reason"] == "unsupported_clip_dynamic_range"
    assert result["components"] == 0


def test_physical_clip_bounds_limit_curve_subdivision_after_coarse_sizing() -> None:
    # The small viewport provides the lower width bound on the first grid.
    # The clip extends below it, requiring the physical bounds replay.
    svg = (
        "<svg viewBox='0 0 .000001 .000001' overflow='visible'>"
        "<defs><clipPath id='c'><rect width='.0000005' height='.000002'/>"
        "</clipPath></defs>"
        "<path d='M0 0C0 100 100 100 100 0Z' clip-path='url(#c)'/></svg>"
    )
    result = _measure_clipped_svg(svg, rss_limit_mib=96)

    assert result["status"] == "unsupported", result
    assert result["reason"] == "unsupported_clip_dynamic_range"
    assert result["components"] == 0


@pytest.mark.parametrize(("workers", "stroke"), [(1, False), (2, False), (2, True)])
def test_final_replay_limits_curve_subdivision_when_viewport_fixes_scale(
    workers: int, stroke: bool,
) -> None:
    style = "fill='none' stroke='black' stroke-width='.125'" if stroke else ""
    # Both conservative clipped bounds fit the viewport, so sizing and
    # physical bounds replay are skipped. The final replay still flattens.
    svg = (
        "<svg viewBox='0 0 .000001 .000001' overflow='visible'>"
        "<defs><clipPath id='c'><rect width='.0000005' height='.0000005'/>"
        "</clipPath></defs>"
        f"<path {style} d='M0 0C0 100 100 100 100 0Z' clip-path='url(#c)'/>"
        "<rect width='.00000025' height='.00000025'/></svg>"
    )
    result = _measure_clipped_svg(
        svg, workers=workers, allow_strokes=stroke, rss_limit_mib=96,
    )

    assert result["status"] == "unsupported", result
    assert result["reason"] == "unsupported_clip_dynamic_range"
    assert result["components"] == 0


def test_parallel_replay_shares_curve_work_and_restores_it_on_retry(monkeypatch) -> None:
    root = (
        "<svg viewBox='0 0 .004 .004' overflow='visible'>"
        "<defs><clipPath id='c'><rect width='.0001' height='.0001'/>"
        "</clipPath></defs>"
    )
    path = "<path d='M0 0C0 100 100 100 100 0Z' clip-path='url(#c)'/>"
    within_budget = root + path * 6 + "</svg>"
    above_budget = root + path * 12 + "</svg>"

    # Each curve fits its own budget. Together they must fit one replay budget.
    result = _measure_clipped_svg(within_budget, workers=2, rss_limit_mib=96)
    assert result["status"] == "supported", result
    assert result["components"] == 6
    result = _measure_clipped_svg(above_budget, workers=2, rss_limit_mib=96)
    assert result["status"] == "unsupported", result
    assert result["reason"] == "unsupported_clip_dynamic_range"

    # An ordered replay failure happens after workers have spent the budget.
    monkeypatch.setenv("LUMINA_SVG_TEST_REPLAY_FAIL_AFTER", "2")
    result = _measure_clipped_svg(within_budget, workers=2, rss_limit_mib=96)
    assert result["status"] == "supported", result
    assert result["components"] == 6
