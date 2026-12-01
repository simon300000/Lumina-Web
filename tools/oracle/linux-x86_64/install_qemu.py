# SPDX-License-Identifier: AGPL-3.0-only
"""Install QEMU into .toolchain/qemu from pinned Homebrew bottles, without running Homebrew.

Every bottle is checked against bottles.json (name -> version, sha256). `--lock` rewrites that file
from formulae.brew.sh. Only used to create second-platform reference data on Apple silicon hosts.
"""
import hashlib, json, os, shutil, subprocess, sys, tarfile, urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
LOCK = HERE / "bottles.json"
TAG = "arm64_golden_gate"
ROOT = Path(os.environ["LUMINA_TOOLCHAIN_DIR"]) / "qemu"
DL = Path(os.environ["LUMINA_TOOLCHAIN_DIR"]) / "dl" / "qemu"


def get(url, headers=None):
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers or {}), timeout=300) as r:
        return r.read()


def lock():
    done, todo = {}, ["qemu"]
    while todo:
        name = todo.pop()
        if name in done:
            continue
        info = json.loads(get(f"https://formulae.brew.sh/api/formula/{name}.json"))
        files = info["bottle"]["stable"]["files"]
        bottle = files.get(TAG) or files["all"]
        done[name] = {"version": info["versions"]["stable"], "license": info["license"],
                      "url": bottle["url"], "sha256": bottle["sha256"]}
        todo += info["dependencies"]
    LOCK.write_text(json.dumps(dict(sorted(done.items())), indent=1) + "\n")


def install():
    if (ROOT / "ok").exists():
        return
    shutil.rmtree(ROOT, ignore_errors=True)
    cellar = ROOT / "Cellar"
    cellar.mkdir(parents=True)
    DL.mkdir(parents=True, exist_ok=True)
    for name, b in json.loads(LOCK.read_text()).items():
        blob = DL / f"{name.replace('@', '_')}-{b['sha256'][:12]}.tar.gz"
        if not blob.exists():
            # ghcr.io serves public Homebrew blobs with this fixed anonymous token.
            blob.write_bytes(get(b["url"], {"Authorization": "Bearer QQ=="}))
        if hashlib.sha256(blob.read_bytes()).hexdigest() != b["sha256"]:
            blob.unlink()
            sys.exit(f"checksum mismatch: {name}")
        with tarfile.open(blob) as tar:
            tar.extractall(cellar, filter="tar")
    (ROOT / "lib").mkdir()
    files = [p for p in cellar.rglob("*") if p.is_file() and not p.is_symlink()]
    machos = [p for p in files if p.suffix in (".dylib", ".so") or p.name == "qemu-system-x86_64" or p.name == "qemu-img"]
    for p in cellar.rglob("*.dylib"):
        link = ROOT / "lib" / p.name
        if p.parent.name == "lib" and not link.exists():
            link.symlink_to(p)
    for p in machos:
        out = subprocess.run(["otool", "-L", p], capture_output=True, text=True)
        args = []
        for line in out.stdout.splitlines()[1:]:
            dep = line.split(" (")[0].strip()
            if dep.startswith("@@HOMEBREW"):
                args += ["-change", dep, str(ROOT / "lib" / Path(dep).name)]
        if args:
            p.chmod(0o755)
            subprocess.run(["install_name_tool", *args, p], check=True, capture_output=True)
            subprocess.run(["codesign", "-f", "-s", "-", p], check=True, capture_output=True)
    (ROOT / "bin").mkdir()
    for tool in ("qemu-system-x86_64", "qemu-img"):
        (ROOT / "bin" / tool).symlink_to(next(cellar.glob(f"qemu/*/bin/{tool}")))
    subprocess.run([ROOT / "bin/qemu-system-x86_64", "--version"], check=True)
    (ROOT / "ok").touch()


if __name__ == "__main__":
    lock() if "--lock" in sys.argv else install()
