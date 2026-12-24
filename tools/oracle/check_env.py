# SPDX-License-Identifier: AGPL-3.0-only
"""Verifies the pinned oracle versions and writes what it finds to the new file argv[1].

Runs only in the sandbox (run.sh check-env). install_env_json.py checks and installs the result.
"""
import hashlib
import importlib.metadata as md
import json
import os
import platform
import sys
import tomllib
from pathlib import Path

EXPECTED = {
    "opencv-python": "5.1.0.95", "numpy": "2.5.5", "scipy": "1.18.1", "shapely": "2.2.0",
    "lumina-svg-core": "0.3.6", "neroued-vectorizer": "0.3.0", "neroued-3mf": "0.4.2",
    "fatcat-metadata": "0.1.13", "lumina-kernels": "0.1.1", "svgelements": "1.9.6", "resvg-py": "0.5.0", "manifold3d": "3.5.5",
}
EXPECTED_GEOS = "3.14.1"
# Artifact prefixes that must never appear in this environment.
FORBIDDEN = ("chromaprint",)
THREAD_VARS = (
    "OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "VECLIB_MAXIMUM_THREADS",
    "NUMEXPR_NUM_THREADS", "NUMBA_NUM_THREADS", "NUMBA_THREADING_LAYER", "OPENCV_FOR_THREADS_NUM",
    "KMP_AFFINITY", "OMP_DYNAMIC", "PYTHONHASHSEED",
)


def installed_artifacts() -> dict[str, dict]:
    """Matches each installed distribution to the locked file it came from, by wheel tags."""
    lock = tomllib.loads((Path(__file__).parent / "pylock.toml").read_text())
    result = {}
    for package in lock["packages"]:
        name = package["name"]
        files = package.get("wheels", [])
        if files:
            tags = {
                line.removeprefix("Tag:").strip()
                for line in (md.distribution(name).read_text("WHEEL") or "").splitlines()
                if line.startswith("Tag:")
            }
            files = [
                f for f in files
                if tags & {
                    f"{py}-{abi}-{plat}"
                    for pys, abis, plats in [f["url"].rsplit("/", 1)[1].removesuffix(".whl").rsplit("-", 3)[1:]]
                    for py in pys.split(".") for abi in abis.split(".") for plat in plats.split(".")
                }
            ]
        else:
            files = [package["sdist"]]
        result[name] = [
            {"file": f["url"].rsplit("/", 1)[1], "sha256": f["hashes"]["sha256"]} for f in files
        ]
    return result


def main() -> None:
    import cv2
    import shapely

    errors = []
    versions = {d.metadata["Name"].lower().replace("_", "-"): d.version for d in md.distributions()}
    for name, want in EXPECTED.items():
        if versions.get(name) != want:
            errors.append(f"{name}: {versions.get(name)} != {want}")
    geos = ".".join(map(str, shapely.geos_version))
    if geos != EXPECTED_GEOS:
        errors.append(f"GEOS: {geos} != {EXPECTED_GEOS}")
    errors += [f"forbidden package: {n}" for n in versions if n.startswith(FORBIDDEN)]

    artifacts = installed_artifacts()
    errors += [f"cannot identify installed wheel: {n}" for n, f in artifacts.items() if len(f) != 1]
    unlocked = set(versions) - set(artifacts)
    if unlocked:
        errors.append(f"packages outside the lock: {sorted(unlocked)}")

    native = {}
    site = Path(shapely.__file__).resolve().parents[1]
    for path in sorted(p for p in site.rglob("*") if p.suffix in {".so", ".dylib"} and p.is_file()):
        native[str(path.relative_to(site))] = hashlib.sha256(path.read_bytes()).hexdigest()

    info = {
        "python": sys.version,
        "platform": platform.platform(),
        "machine": platform.machine(),
        "macos": platform.mac_ver()[0],
        "packages": dict(sorted(versions.items())),
        "geos": geos,
        "opencv_build": cv2.getBuildInformation(),
        "thread_env": {k: os.environ.get(k) for k in THREAD_VARS},
        "installed_artifacts": artifacts,
        "native_library_sha256": native,
    }
    if errors:
        raise SystemExit("oracle environment mismatch:\n  " + "\n  ".join(errors))
    with open(sys.argv[1], "x", encoding="utf-8") as out:
        out.write(json.dumps(info, indent=1) + "\n")
    print(f"Python {platform.python_version()} on {platform.platform()}, GEOS {geos}")


if __name__ == "__main__":
    main()
