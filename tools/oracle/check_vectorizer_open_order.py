"""Shows which Pillow plugins the original vectorizer worker uses to open its files.

_transcode_for_native_loader() opens files by path, and only files that start like TIFF, WebP or JPEG. This runs
in real children of the original worker pool, one new child for each task, as on macOS. Like api_server.py,
this main module only imports the standard library at the top: each child imports it again. It does not
cover Windows and Linux, where a child runs up to 20 tasks and later tasks can find more plugins.

It writes DATA/open-order.json (below build/) and never overwrites it. A checked copy is
tests/fixtures/vectorizer-open/open-order.json.

Usage: ORACLE_DATA=<new name> run.sh python check_vectorizer_open_order.py
"""
from __future__ import annotations

import sys


def opened_with_pillow(path: str, w) -> bool:
    """The condition before Image.open() in _transcode_for_native_loader() of upstream e31d78c8."""
    with open(path, "rb") as f:
        head = f.read(12)
    return (head[:4] == b"RIFF" and head[8:12] == b"WEBP") or head[:4] in w._TIFF_SIGNATURES or head[:2] == b"\xff\xd8"


def report(paths: list[str]) -> dict:
    from PIL import Image

    start = {"plugins": list(Image.ID), "pillow_heif": "pillow_heif" in sys.modules}
    from api.workers import vectorizer_workers as w

    out = {"start": start, "with_worker_module": {"plugins": list(Image.ID), "pillow_heif": "pillow_heif" in sys.modules},
           "files": []}
    for path in paths:
        if not opened_with_pillow(path, w):
            out["files"].append("not opened")
            continue
        with Image.open(path) as img:
            out["files"].append(f"{type(img).__name__} {img.format}")
    out["after"] = list(Image.ID)
    return out


def main() -> None:
    import asyncio
    import base64
    import io
    import json

    import PIL
    from PIL import Image

    from api.worker_pool import WorkerPoolManager
    from oracle_common import DATA

    def data(kind: str) -> bytes:
        buffer = io.BytesIO()
        Image.new("RGB", (5, 4), (200, 30, 90)).save(buffer, kind, **({"lossless": True} if kind == "WEBP" else {}))
        return buffer.getvalue()

    folder = DATA / "open-order"
    folder.mkdir(exist_ok=True)
    result: dict = {"pillow": PIL.__version__, "inputs": {}, "files": {}}
    out = DATA / "open-order.json"
    assert not out.exists(), f"{out} already exists"

    async def run() -> None:
        pool = WorkerPoolManager(max_workers=1)
        pool.start()
        try:
            for kind in ("TIFF", "WEBP", "JPEG", "PNG"):
                content = data(kind)
                result["inputs"][kind] = base64.b64encode(content).decode()
                for suffix in (".tif", ".tiff", ".webp", ".png", ".jpg", ".jpeg", ".jfif", ".bmp", ".gif", ".tmp"):
                    path = folder / f"{kind.lower()}{suffix}"
                    path.write_bytes(content)
                    r = await pool.submit(report, [str(path)])
                    result["files"][path.name] = {
                        "content": kind, "opened_by": r["files"][0], "plugins_at_start": r["start"],
                        "plugins_with_worker_module": r["with_worker_module"], "plugins_after": r["after"]}
                    print("RESULT", path.name, r["files"], flush=True)
        finally:
            pool.shutdown()

    asyncio.run(run())
    out.write_text(json.dumps(result, separators=(",", ":")) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
