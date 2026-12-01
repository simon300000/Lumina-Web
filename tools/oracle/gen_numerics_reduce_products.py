# SPDX-License-Identifier: AGPL-3.0-only
"""References for matrix products, einsum and the mesh volume check, from NumPy 2.5.5 (macOS arm64).

    tools/oracle/run.sh python tools/oracle/gen_numerics_reduce_products.py
    ORACLE_THREADS=6 tools/oracle/run.sh python tools/oracle/gen_numerics_reduce_products.py --check

Writes tests/fixtures/numerics/reduce_products/:
  matmul.npz  "<name>/a", "<name>/b" and "<name>/out" in C order. The name gives the shapes and
              memory layouts that were used for the product, as in upstream.
  cases.json  "matmul": the names
              "einsum": [layout, kind of values, n, result or SHA-256]
              "volume": [kind of values, faces, zero areas, SHA-256 of the norms, block sums, volume,
                         expected volumes: the last one accepted and the first one rejected,
                         above and below the volume]
Einsum and volume inputs are the formulas of gen_numerics_reduce_more.py. Floats in cases.json are
hexadecimal strings. ``--check`` writes nothing: it fails unless the same results are already saved.
"""
from __future__ import annotations

import json
import math
import platform
import sys
from typing import Any

import numpy as np
from gen_numerics_reduce_more import result, value, vectors
from oracle_common import FIXTURES, save_npz, write_manifest

from core.colorchecker import color_metrics
from core.colorchecker.calibration_core import _RGB_TO_XYZ
from core.colorchecker.sampling import LUMINANCE_WEIGHTS

OUT = FIXTURES / "numerics" / "reduce_products"
BLOCK = 65_536
matmul: dict[str, np.ndarray] = {}
names: list[str] = []


def product(name: str, a: np.ndarray, b: np.ndarray) -> None:
    names.append(name)
    out = a @ b
    assert out.dtype == a.dtype == b.dtype
    for key, array in (("a", a), ("b", b), ("out", out)):
        matmul[f"{name}/{key}"] = np.ascontiguousarray(array)


def colors(n: int) -> np.ndarray:
    """Linear colours: black, white, greys, the primaries and others in 0 to 1."""
    fixed = [[0, 0, 0], [1, 1, 1], [0.5, 0.5, 0.5], [0.18, 0.18, 0.18], [1, 0, 0], [0, 1, 0], [0, 0, 1],
             [1e-6, 1e-6, 1e-6], [1, 1, 0]]
    return np.vstack([np.array(fixed, dtype=np.float64), value(3 * (n - len(fixed)), 11).reshape(-1, 3)])


def make_matmul() -> None:
    rgb = colors(30)
    to_xyz, to_rgb = color_metrics.RGB_TO_XYZ_D65, color_metrics.XYZ_D65_TO_RGB
    bradford, inverse = color_metrics._BRADFORD, color_metrics._BRADFORD_INV
    product("f8 (30,3)C@(3,3)F rgb to xyz", rgb, to_xyz.T)
    product("f8 (30,3)C@(3,3)F xyz to rgb", rgb @ to_xyz.T, to_rgb.T)
    product("f8 (29,3)C@(3,3)F rgb to xyz", rgb[:29], to_xyz.T)
    product("f8 (3,)@(3,3)F rgb to xyz", rgb[20], to_xyz.T)
    product("f8 (3,3)C@(3,) bradford", bradford, np.array([0.96422, 1.0, 0.82521]))
    diagonal = np.diag(bradford @ np.array([0.95047, 1.0, 1.08883]) / (bradford @ np.array([0.96422, 1.0, 0.82521])))
    product("f8 (3,3)C@(3,3)C bradford 1", inverse, diagonal)
    product("f8 (3,3)C@(3,3)C bradford 2", inverse @ diagonal, bradford)

    # Colour models. The columns add up to 1, so that white becomes 1 or a value next to it.
    for k in (3, 4, 6, 13):
        coefficients = value(3 * k, 1000 + k).reshape(k, 3) - 0.3
        coefficients[-1] = 0.0
        coefficients[-1] = 1.0 - coefficients.sum(axis=0)
        features = np.hstack([rgb, np.sqrt(rgb[:, [0, 1, 2, 0, 1, 2, 0, 1, 2, 0]] * rgb[:, [1, 2, 0, 0, 1, 2, 2, 0, 1, 1]])])
        product(f"f8 (30,{k})C@({k},3)C model", features[:, :k].copy(), coefficients)
        product(f"f4 (30,{k})C@({k},3)C model", features[:, :k].astype(np.float32), coefficients.astype(np.float32))
    padded = np.hstack([rgb, rgb[:, :1]])
    product("f8 (30,3) of (30,4)@(3,) luminance", padded[:, :3], LUMINANCE_WEIGHTS)
    product("f8 (30,3)C@(3,) luminance", rgb, np.array([0.2126, 0.7152, 0.0722], dtype=np.float64))
    product("f8 (24,3)C@(3,2)C grid", np.hstack([np.ones((24, 1)), np.indices((4, 6)).reshape(2, -1).T]),
            np.array([[120.25, 88.5], [63.7, 1.2], [-0.9, 64.1]]))

    single = rgb.astype(np.float32)
    ccm = np.array([[1.6, -0.2, 0.05], [-0.5, 1.4, -0.45], [-0.1, -0.2, 1.4]], dtype=np.float32)
    product("f4 (2,15,3)C@(3,3)C image", single.reshape(2, 15, 3), ccm)
    product("f4 (30,3)C@(3,3)F rgb to xyz", single, _RGB_TO_XYZ.T)
    product("f4 (3,3)C@(3,) rgb to xyz", _RGB_TO_XYZ, single[20])
    product("f4 (3,)@(3,3)C image", single[21], ccm)
    cosine, sine = np.cos(0.3), np.sin(0.3)
    half = np.array([[-60, -40], [60, -40], [60, 40], [-60, 40]], dtype=np.float32)
    rotation = np.array([[cosine, -sine], [sine, cosine]], dtype=np.float32)
    product("f4 (4,2)C@(2,2)F box", half, rotation.T)
    product("f4 (2,2)C@(2,) box", rotation, half[1])

    # Millimetres, SVG units and rotations.
    points = vectors(20, "plain", 400)
    angled = np.array([[cosine, sine], [-sine, cosine]])
    product("f8 (20,2)C@(2,2)C outline", points[:, :2].copy(), angled)
    turn = np.array([[0.8, -0.6, 0.0], [0.48, 0.64, -0.6], [0.36, 0.48, 0.8]])
    product("f8 (20,3)C@(3,3)C vertices", points, turn)
    product("f8 (5,4,3)C@(3,3)F vertices", points.reshape(5, 4, 3), turn.T)
    product("f8 (20,3)C@(3,)C plane", points, turn[2])
    product("f8 (3,3)C@(3,) plane", points[:3], turn[2])
    moves = [np.eye(4) for _ in range(3)]
    moves[0][:3, 3], moves[1][:3, :3], moves[2][:3, 3] = points[0], turn, -points[0]
    product("f8 (4,4)C@(4,4)C assembly 1", moves[0], moves[1])
    product("f8 (4,4)C@(4,4)C assembly 2", moves[0] @ moves[1], moves[2])
    svg = np.array([[1.25, 0.1, 30.5], [-0.2, 0.75, -12.25], [0.0, 0.0, 1.0]])
    shift = np.array([[1.0, 0.0, -7.3], [0.0, 1.0, 4.4], [0.0, 0.0, 1.0]])
    homogeneous = np.column_stack((points[:, :2], np.ones(20)))
    product("f8 (3,3)C@(3,3)C svg", svg, shift)
    product("f8 (3,3)C@(3,) svg", svg, homogeneous[3])
    product("f8 (3,3)C@(3,20)F svg", svg, homogeneous.T)


def einsum_cases() -> list[list[Any]]:
    cases = []
    for kind in ("plain", "half", "large"):
        for n in (1, 2, 3, 7, 8, 9, 128, 129, 1000, BLOCK, BLOCK + 1):
            a, b = vectors(n, kind, 5), vectors(n, kind, 77_777)
            triangles = np.zeros((n, 3, 3))
            triangles[:, 0] = a
            cases.append(["flat", kind, n, result(np.einsum("ij,ij->i", a, b))])
            cases.append(["triangles", kind, n, result(np.einsum("ij,ij->i", triangles[:, 0], b))])
            if n <= 1000:
                cases.append(["broadcast", kind, n, result(
                    np.einsum("ij,ij->i", np.broadcast_to(a[0], b.shape), b))])
                flat_a, flat_b = a.ravel()[:2 * n].reshape(n, 2), b.ravel()[:2 * n].reshape(n, 2)
                cases.append(["pairs", kind, n, result(np.einsum("ij,ij->i", flat_a, flat_b))])
            if n <= 129:
                diff = a[:, None, :] - a[None, :, :]
                cases.append(["distances", kind, n, result(np.einsum("ijk,ijk->ij", diff, diff))])
    return cases


def accepted(volume: float, expected: float) -> bool:
    """The check at the end of layered_meshing.py."""
    tolerance = max(1e-9, abs(float(expected)) * np.finfo(np.float64).eps * 64.0)
    return bool(np.isclose(volume, float(expected), rtol=0.0, atol=tolerance))


def limits(volume: float, direction: float) -> list[str]:
    good = volume
    step = 1e-9
    while accepted(volume, good + direction * step):
        step *= 2
    bad = good + direction * step
    while math.nextafter(good, bad) != bad:
        middle = (good + bad) / 2
        if middle in (good, bad):
            middle = math.nextafter(good, bad)
        if accepted(volume, middle):
            good = middle
        else:
            bad = middle
    return [good.hex(), bad.hex()]


def volume_cases() -> list[list[Any]]:
    cases = []
    for kind in ("half", "large"):
        for faces in (1, 7, 8, 9, 128, 129, BLOCK, BLOCK + 1):
            vertices = np.stack([vectors(faces, kind, o) for o in (5, 77_777, 123_456)], axis=1)
            # Every 50th face is a line, so its area must be exactly 0.
            vertices[::50, 1] = vertices[::50, 0] + [1.0, 2.0, 3.0]
            vertices[::50, 2] = vertices[::50, 0] + [2.0, 4.0, 6.0]
            norms, terms = [], []
            for start in range(0, faces, BLOCK):
                t = vertices[start:start + BLOCK]
                norms.append(np.linalg.norm(np.cross(t[:, 1] - t[:, 0], t[:, 2] - t[:, 0]), axis=1))
                terms.append(float(np.einsum("ij,ij->i", t[:, 0], np.cross(t[:, 1], t[:, 2])).sum()))
            norm = np.concatenate(norms)
            volume = math.fsum(terms) / 6.0
            cases.append([kind, faces, int(np.count_nonzero(norm == 0.0)), result(norm) if faces > 9 else
                          [float(x).hex() for x in norm], [t.hex() for t in terms], volume.hex(),
                          [limits(volume, 1.0), limits(volume, -1.0)]])
    return cases


def main() -> None:
    make_matmul()
    data = {"numpy": np.__version__, "system": f"macOS {platform.mac_ver()[0]} {platform.machine()}",
            "matmul": names, "einsum": einsum_cases(), "volume": volume_cases()}
    if "--check" in sys.argv:
        assert json.loads((OUT / "cases.json").read_text()) == data
        with np.load(OUT / "matmul.npz") as saved:
            assert sorted(saved.files) == sorted(matmul)
            assert all(saved[key].tobytes() == array.tobytes() for key, array in matmul.items())
        print("identical:", {key: len(data[key]) for key in ("matmul", "einsum", "volume")})
        return
    save_npz(OUT / "matmul.npz", **matmul)
    body = ",\n".join(
        f'"{key}":[\n' + ",\n".join(json.dumps(c, separators=(",", ":")) for c in rows) + "\n]"
        if isinstance(rows, list) else f'"{key}":{json.dumps(rows)}' for key, rows in data.items())
    (OUT / "cases.json").write_text(f"{{{body}}}\n")
    write_manifest(OUT, source="synthetic: formulas and constants, and the colour matrices of upstream",
                   license="AGPL-3.0-only", extra={"numpy": np.__version__, "system": data["system"]})
    print({key: len(data[key]) for key in ("matmul", "einsum", "volume")})


if __name__ == "__main__":
    main()
