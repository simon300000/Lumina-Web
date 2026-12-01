# SPDX-License-Identifier: AGPL-3.0-only
"""Runs svg_core_reference.py in a throwaway Linux x86_64 virtual machine (80-bit long double).

    python tools/oracle/linux-x86_64/run.py CASES.json.gz OUT.json.gz [BASE.json.gz]

With BASE (the reference of another platform), OUT only stores the cases whose result differs.

QEMU emulates the CPU in software, so this also works on Apple silicon. The guest has no
network device and no shared folders: inputs and outputs are tar archives on raw disks, and
changes to its system disk are discarded. Files are kept in .toolchain/vm.
"""
import gzip
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
TOOLS = Path(os.environ["LUMINA_TOOLCHAIN_DIR"])
VM = TOOLS / "vm"
IMAGE = "debian-13-genericcloud-amd64-20261130-2678.qcow2"
IMAGE_URL = f"https://cloud.debian.org/images/cloud/trixie/20261130-2678/{IMAGE}"
IMAGE_SHA512 = ("f5bb8e84eb2b99de53f38b2cfaad68364bdcebace3007235c367678f03b628d1"
                "8b09fc20ee214c25c85a6f3e6eb4cdb68fce9978337e8939ca1f35d76ecf8407")
PYTHON = "cpython-3.12.16-linux-x86_64-gnu"
OUT_SIZE = 1 << 30

USER_DATA = """#cloud-config
bootcmd:
  - [sh, -c, "mkdir -p /work && cd /work && tar xf /dev/disk/by-id/virtio-input && sh run.sh > log.txt 2>&1; tar cf /dev/disk/by-id/virtio-output out log.txt; sync; poweroff -f"]
"""
RUN_SH = """set -x
uname -a; ldd --version | head -1; grep -m1 'model name' /proc/cpuinfo
mkdir -p out
PYTHONPATH=/work/site ./python/bin/python3.12 -s svg_core_reference.py out result.json.gz=cases.json.gz
"""


def prepare():
    VM.mkdir(parents=True, exist_ok=True)
    image = VM / IMAGE
    if not image.exists():
        partial = image.with_suffix(".part")
        with urllib.request.urlopen(IMAGE_URL, timeout=300) as r, partial.open("wb") as f:
            shutil.copyfileobj(r, f, 1 << 20)
        partial.rename(image)
    with image.open("rb") as f:
        if hashlib.file_digest(f, "sha512").hexdigest() != IMAGE_SHA512:
            image.unlink()
            sys.exit("Debian image checksum mismatch")
    if not (VM / "site/ok").exists():
        shutil.rmtree(VM / "site", ignore_errors=True)
        # uv checks the Python archive against its built-in hash and the wheels against ours.
        subprocess.run(["uv", "python", "install", PYTHON, "--no-bin", "--install-dir", VM / "python"],
                       check=True)
        subprocess.run(["uv", "pip", "install", "--target", VM / "site", "--only-binary", ":all:",
                        "--python-platform", "x86_64-manylinux_2_28", "--python-version", "3.12",
                        "--require-hashes", "-r", HERE / "requirements.txt"], check=True)
        (VM / "site/ok").touch()
    return image


def main():
    cases, target = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    image = prepare()
    with tempfile.TemporaryDirectory(dir=VM) as name:
        tmp = Path(name)
        with tarfile.open(tmp / "input.tar", "w") as tar:
            tar.add(next((VM / "python").glob(f"{PYTHON}*")).resolve(), "python")
            tar.add(VM / "site", "site")
            tar.add(HERE.parent / "svg_core_reference.py", "svg_core_reference.py")
            tar.add(cases, "cases.json.gz")
            info = tarfile.TarInfo("run.sh")
            info.size = len(RUN_SH)
            tar.addfile(info, io.BytesIO(RUN_SH.encode()))
        with (tmp / "output.raw").open("wb") as f:
            f.truncate(OUT_SIZE)
        seed = tmp / "seed"
        seed.mkdir()
        (seed / "meta-data").write_text("instance-id: lumina\n")
        (seed / "user-data").write_text(USER_DATA)
        subprocess.run(["hdiutil", "makehybrid", "-quiet", "-iso", "-joliet", "-default-volume-name",
                        "cidata", "-o", tmp / "seed.iso", seed], check=True)
        # A normal desktop CPU with FMA/AVX2, as used by glibc to choose its math functions.
        subprocess.run([
            TOOLS / "qemu/bin/qemu-system-x86_64", "-machine", "q35", "-accel", "tcg,thread=multi",
            "-cpu", "Haswell-noTSX", "-smp", "2", "-m", "6G", "-nic", "none", "-nographic",
            "-no-reboot", "-monitor", "none", "-serial", f"file:{VM}/console.log",
            "-drive", f"file={image},if=none,id=sys,format=qcow2,snapshot=on",
            "-device", "virtio-blk-pci,drive=sys,bootindex=0",
            "-drive", f"file={tmp}/seed.iso,if=none,id=seed,format=raw,readonly=on",
            "-device", "virtio-blk-pci,drive=seed",
            "-drive", f"file={tmp}/input.tar,if=none,id=in,format=raw,readonly=on",
            "-device", "virtio-blk-pci,drive=in,serial=input",
            "-drive", f"file={tmp}/output.raw,if=none,id=out,format=raw",
            "-device", "virtio-blk-pci,drive=out,serial=output",
        ], check=True, env={"PATH": "/usr/bin:/bin", "TMPDIR": str(tmp)}, timeout=6 * 3600)
        with tarfile.open(tmp / "output.raw") as tar:
            print(tar.extractfile("log.txt").read().decode())
            target.parent.mkdir(parents=True, exist_ok=True)
            data = tar.extractfile("out/result.json.gz").read()
    if len(sys.argv) > 3:
        result = json.loads(gzip.decompress(data))
        base = json.loads(gzip.decompress(Path(sys.argv[3]).read_bytes()))
        for kind in ("analyze", "regions", "holes"):
            if result[kind].keys() != base[kind].keys():
                sys.exit("BASE was created from different cases")
            result[kind] = {k: v for k, v in result[kind].items() if v != base[kind][k]}
        text = json.dumps(result, separators=(",", ":"), allow_nan=False)
        data = gzip.compress(text.encode(), 9, mtime=0)
    target.write_bytes(data)


main()
