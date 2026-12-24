# SPDX-License-Identifier: AGPL-3.0-only
"""Checks the result of check_env.py and installs it as <environment>/oracle-env.json.

    install_env_json.py ROOT TOOLCHAIN RESULT ENVIRONMENT

setup.sh runs this with the build tools' Python, outside the sandbox. It only reads and writes
files: it imports no package of the oracle environment and does not start its Python.

The result comes from inside the sandbox, so nothing in it is trusted: it must have the expected
format, match pylock.toml, and list the real hashes of the native libraries. An existing
oracle-env.json is copied to build/oracle/env-json/ first and must have the same content.
If it does not, nothing is replaced and a person has to look at the difference.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import stat
import sys
import tomllib
from pathlib import Path

NAME = "oracle-env.json"
MAX_BYTES = 4 * 2**20
PYTHON = "3.12.16"
GEOS = "3.14.1"
KEYS = {"python", "platform", "machine", "macos", "packages", "geos", "opencv_build", "thread_env",
        "installed_artifacts", "native_library_sha256"}
SHA = re.compile(r"[0-9a-f]{64}")


class Refused(Exception):
    pass


def require(ok: object, message: str) -> None:
    if not ok:
        raise Refused(message)


def open_directory(path: Path) -> int:
    """Opens a directory one part at a time. A symbolic link anywhere in the path is refused."""
    require(path.is_absolute() and ".." not in path.parts, f"not a plain absolute path: {path}")
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    for part in path.parts[1:]:
        try:
            following = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        except OSError as e:
            raise Refused(f"{part} in {path} is a link or not a directory ({e.strerror})") from e
        finally:
            os.close(fd)
        fd = following
    return fd


def read_at(directory: int, name: str, label: str) -> bytes | None:
    """Reads a regular file without following links. Returns None if it does not exist."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except FileNotFoundError:
        return None
    except OSError as e:
        raise Refused(f"{label} is a link or cannot be read ({e.strerror})") from e
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(file.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, f"{label} is not a normal file")
        require(info.st_size <= MAX_BYTES, f"{label} is too large")
        return file.read(MAX_BYTES + 1)


def parse(data: bytes, label: str) -> dict:
    def unique(pairs: list) -> dict:
        result = dict(pairs)
        require(len(result) == len(pairs), f"{label} repeats a key")
        return result
    try:
        value = json.loads(data.decode("utf-8"), object_pairs_hook=unique)
    except ValueError as e:
        raise Refused(f"{label} is not valid JSON: {e}") from e
    require(isinstance(value, dict) and set(value) == KEYS, f"{label} does not have the expected keys")
    return value


def strings(value: object, optional: bool = False) -> bool:
    return isinstance(value, dict) and all(
        isinstance(k, str) and (isinstance(v, str) or (optional and v is None)) for k, v in value.items())


def check(info: dict, root: Path, environment: Path) -> None:
    for key in ("python", "platform", "machine", "macos", "geos", "opencv_build"):
        require(isinstance(info[key], str) and info[key], f"{key} must be text")
    require(info["python"].split()[0] == PYTHON, f"Python is not {PYTHON}")
    require(info["machine"] == "arm64", "the machine is not arm64")
    require(info["geos"] == GEOS, f"GEOS is not {GEOS}")
    require(info["opencv_build"].lstrip().startswith("General configuration for OpenCV 5.1.0"), "wrong OpenCV build")
    require(strings(info["thread_env"], optional=True), "thread_env has the wrong format")
    require(not any(info["thread_env"].values()), "thread variables must not be set for this check")

    lock = tomllib.loads((root / "tools/oracle/pylock.toml").read_text(encoding="utf-8"))
    locked = {p["name"]: p for p in lock["packages"]}
    require(strings(info["packages"]), "packages has the wrong format")
    require(info["packages"] == {n: p["version"] for n, p in locked.items()}, "the packages do not match pylock.toml")
    artifacts = info["installed_artifacts"]
    require(isinstance(artifacts, dict) and set(artifacts) == set(locked), "wrong installed_artifacts")
    for name, entry in artifacts.items():
        package = locked[name]
        files = {f["url"].rsplit("/", 1)[1]: f["hashes"]["sha256"] for f in package.get("wheels") or [package["sdist"]]}
        require(isinstance(entry, list) and len(entry) == 1 and strings(entry[0])
                and set(entry[0]) == {"file", "sha256"} and files.get(entry[0]["file"]) == entry[0]["sha256"],
                f"{name}: the installed file is not in pylock.toml")

    libraries = info["native_library_sha256"]
    require(strings(libraries) and libraries, "native_library_sha256 has the wrong format")
    site = environment / "lib" / "python3.12" / "site-packages"
    os.close(open_directory(site))
    actual = {}
    for folder, _, names in os.walk(site):  # does not follow linked directories
        for name in names:
            path = Path(folder, name)
            if path.suffix in {".so", ".dylib"} and path.is_file():
                actual[path.relative_to(site).as_posix()] = hashlib.sha256(path.read_bytes()).hexdigest()
    require(all(SHA.fullmatch(v) for v in libraries.values()), "a native library hash has the wrong format")
    require(libraries == actual, "the native library hashes do not match the installed files")


def write_new(directory: int, name: str, data: bytes) -> None:
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=directory)
    with os.fdopen(fd, "wb") as file:
        file.write(data)
        file.flush()
        os.fsync(file.fileno())


def install(root: Path, toolchain: Path, source: Path, environment: Path) -> str:
    results, build = root / "build" / "oracle" / "data", root / "build"
    require(source.parent.parent == results and source.name == NAME, f"the result must be {results}/<name>/{NAME}")
    allowed = (environment.parent == toolchain and re.fullmatch(r"oracle-[0-9a-f]{8}", environment.name)) or (
        environment.parent == build and environment.name.startswith("oracle-env-"))
    require(allowed, f"the environment must be {toolchain}/oracle-<revision> or {build}/oracle-env-<name>")
    target = open_directory(environment)  # first, so that a link anywhere is refused before any other step
    folder = open_directory(source.parent)
    data = read_at(folder, NAME, "the result")
    require(data is not None, f"no result: {source}")
    info = parse(data, "the result")
    check(info, root, environment)

    old = read_at(target, NAME, f"the installed {NAME}")
    if old is not None:
        digest = hashlib.sha256(old).hexdigest()
        backups = build / "oracle" / "env-json"
        os.close(open_directory(backups.parent))
        backups.mkdir(exist_ok=True)
        backup_dir = open_directory(backups)
        saved = read_at(backup_dir, f"{digest}.json", "the backup")
        if saved is None:
            write_new(backup_dir, f"{digest}.json", old)
        else:
            require(saved == old, "the existing backup has different content")
        print(f"previous {NAME}: sha256 {digest}, copied to build/oracle/env-json/{digest}.json")
        before = parse(old, f"the installed {NAME}")
        changed = sorted(k for k in KEYS if before[k] != info[k])
        require(not changed, f"the environment differs from the installed {NAME} in {changed}. "
                             "Nothing was replaced; compare both files before going on")

    temporary = f".{NAME}.{os.getpid()}"
    write_new(target, temporary, data)
    require(read_at(target, NAME, NAME) == old, f"{NAME} changed during the check; {temporary} was left in place")
    os.replace(temporary, NAME, src_dir_fd=target, dst_dir_fd=target)
    os.fsync(target)
    return hashlib.sha256(data).hexdigest()


if __name__ == "__main__":
    try:
        digest = install(*(Path(a) for a in sys.argv[1:5]))
    except Refused as e:
        sys.exit(f"{NAME} was not installed: {e}")
    print(f"installed {NAME}: sha256 {digest}")
