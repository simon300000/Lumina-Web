# SPDX-License-Identifier: AGPL-3.0-only
"""Runs inside a sandbox for test_font_rules.sh, with mock directories only. No font library is
used and no text is drawn.

walk BASE    follows fontdb 0.24.0's load_system_fonts() and load_fonts_dir_impl() on the mock
             directories and logs every access attempt. Blocked directories are skipped
             without a warning, as in fontdb.
access BASE  opens, looks up and lists mock files directly, through links and by other names.
home         does the same in this run's own HOME, to test the rules that run.sh really uses.
"""
import json
import os
import stat
import sys

EXTENSIONS = (".ttf", ".ttc", ".TTF", ".TTC", ".otf", ".otc", ".OTF", ".OTC")
log: list[dict] = []


def attempt(operation: str, path: str, call):
    try:
        value = call()
        log.append({"op": operation, "path": path, "result": "ok"})
        return value
    except OSError as e:
        log.append({"op": operation, "path": path, "result": f"{type(e).__name__} errno={e.errno}"})
        return None


def read(path: str) -> bytes:
    with open(path, "rb") as f:
        return f.read()


def load_fonts_dir(directory: str, seen: set, loaded: list) -> None:
    entries = attempt("read_dir", directory, lambda: sorted(os.scandir(directory), key=lambda e: e.name))
    for entry in entries or []:
        path = entry.path
        if entry.is_symlink():
            info = attempt("metadata", path, lambda: os.stat(path))
            path = info and attempt("canonicalize", path, lambda: os.path.realpath(path, strict=True))
            if not path or path in seen:
                continue
            seen.add(path)
            is_dir, is_file = stat.S_ISDIR(info.st_mode), stat.S_ISREG(info.st_mode)
        else:
            if seen and path in seen:
                continue
            is_dir, is_file = entry.is_dir(follow_symlinks=False), entry.is_file(follow_symlinks=False)
        if is_file and path.endswith(EXTENSIONS):
            if attempt("open", path, lambda: read(path)) is not None:
                loaded.append(path)
        elif is_dir:
            load_fonts_dir(path, seen, loaded)


def walk(base: str) -> list:
    loaded: list[str] = []
    seen: set = set()
    load_fonts_dir(f"{base}/Library/Fonts", seen, loaded)
    load_fonts_dir(f"{base}/System/Library/Fonts", seen, loaded)
    assets = f"{base}/System/Library/AssetsV2"
    for entry in attempt("read_dir", assets, lambda: list(os.scandir(assets))) or []:
        if entry.name.startswith("com_apple_MobileAsset_Font"):
            load_fonts_dir(entry.path, seen, loaded)
    load_fonts_dir(f"{base}/Network/Library/Fonts", seen, loaded)
    load_fonts_dir(f"{base}/home/Library/Fonts", seen, loaded)
    return loaded


def tries(path: str, directory: str) -> dict:
    return {
        "open": attempt("open", path, lambda: read(path)) is not None,
        "stat": attempt("stat", path, lambda: os.stat(path)) is not None,
        "list": attempt("list", directory, lambda: os.listdir(directory)) is not None,
    }


def access(base: str) -> dict:
    result = {}
    for name in ("Library/Fonts", "System/Library/Fonts", "System/Library/AssetsV2/com_apple_MobileAsset_Font7",
                 "Network/Library/Fonts", "home/Library/Fonts"):
        for prefix in ("", "/System/Volumes/Data"):
            result[f"{prefix}:{name}"] = tries(f"{prefix}{base}/{name}/secret.ttf", f"{prefix}{base}/{name}")
    result["link to a file"] = tries(f"{base}/other/link-file.ttf", f"{base}/Library/Fonts")
    result["link to a directory"] = tries(f"{base}/other/link-dir/secret.ttf", f"{base}/other/link-dir")
    result["path with .."] = tries(f"{base}/other/../Library/Fonts/secret.ttf", f"{base}/other/../Library/Fonts")
    result["control"] = tries(f"{base}/other/control.ttf", f"{base}/other")
    return result


def home() -> dict:
    fonts = os.environ["HOME"] + "/Library/Fonts"
    return {"blocked": tries(f"{fonts}/secret.ttf", fonts),
            "control": tries(os.environ["HOME"] + "/control.ttf", os.environ["HOME"])}


if __name__ == "__main__":
    mode = sys.argv[1]
    result = home() if mode == "home" else {"walk": walk, "access": access}[mode](sys.argv[2])
    print(json.dumps({"result": result, "log": log}))
