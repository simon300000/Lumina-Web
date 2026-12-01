"""Shows which Pillow plugins the original vectorizer worker uses to open its files.

_transcode_for_native_loader() opens files by path, and only files that start like TIFF or WebP. This runs
in real children of the original worker pool, one new child for each task, as on macOS. Like api_server.py,
this main module only imports the standard library at the top: each child imports it again.

Usage: run.sh python check_vectorizer_open_order.py
"""
from __future__ import annotations

import sys


def report(paths: list[str]) -> dict:
    from PIL import Image

    start = {"plugins": list(Image.ID), "pillow_heif": "pillow_heif" in sys.modules}
    from api.workers import vectorizer_workers as w

    out = {"start": start, "with_worker_module": {"plugins": list(Image.ID), "pillow_heif": "pillow_heif" in sys.modules},
           "files": []}
    for path in paths:
        if not w._is_native_unreadable(path):
            out["files"].append("not opened")
            continue
        with Image.open(path) as img:
            out["files"].append(f"{type(img).__name__} {img.format}")
    out["after"] = list(Image.ID)
    return out


def main() -> None:
    import asyncio
    import io

    from PIL import Image

    from api.worker_pool import WorkerPoolManager
    from oracle_common import DATA

    def data(kind: str) -> bytes:
        buffer = io.BytesIO()
        Image.new("RGB", (5, 4), (200, 30, 90)).save(buffer, kind, **({"lossless": True} if kind == "WEBP" else {}))
        return buffer.getvalue()

    folder = DATA / "open-order"
    folder.mkdir(exist_ok=True)

    async def run() -> None:
        pool = WorkerPoolManager(max_workers=1)
        pool.start()
        try:
            for kind in ("TIFF", "WEBP", "PNG"):
                content = data(kind)
                for suffix in (".tif", ".tiff", ".webp", ".png", ".jpg", ".jpeg", ".jfif", ".bmp", ".gif", ".tmp"):
                    path = folder / f"{kind.lower()}{suffix}"
                    path.write_bytes(content)
                    r = await pool.submit(report, [str(path)])
                    print("RESULT", path.name, r["files"], "start", r["start"], "with worker module",
                          r["with_worker_module"], "after", r["after"][:8], len(r["after"]), flush=True)
        finally:
            pool.shutdown()

    asyncio.run(run())


if __name__ == "__main__":
    main()
