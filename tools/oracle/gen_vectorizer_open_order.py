"""Which Pillow plugins the original vectorizer worker tries for a file opened by path, and in what order.

_transcode_for_native_loader() opens the upload by its path, and only files that start like TIFF, WebP or JPEG.

Rules for the comparison (PIL/Image.py, Pillow 13.0.0: open(), _import_plugin_for_extension, preinit, init):
1. A new process has no plugins and no pillow_heif, also after importing the worker module.
2. open() first imports the plugin for the extension. If there is none, it runs preinit(). It tries all
   plugins that are registered then.
3. If none opens the file, it runs preinit(), tries only the new plugins, then init(), and tries only
   the new ones. Each step keeps the order of registration.
4. A plugin with accept() is opened only if accept() returns true. A plugin without accept() is always
   opened. SyntaxError, IndexError, TypeError and struct.error mean: try the next plugin.
5. Files that do not start like TIFF, WebP or JPEG are not opened.
The Web version uses a new process state for each task, as the original on macOS. Elsewhere a child runs up to
20 tasks by default, and later tasks can start with more plugins. That was not checked and is
not implemented. HEIF is never registered here.

Not independent of the results: rule 1 to 3 and 5 were checked with check_vectorizer_open_order.py (009c3730, and its
data in 523a7709) before this text was written. The order of the calls of accept() and of opening
files had not been recorded or seen. The files and extensions were the same 30 as before.
Upstream e31d78c8 also opens JPEG files, so there are 10 more now. PNG files are copied without Pillow.

This runs in real children of the original worker pool, one new child for each file. In the child, register_open()
is wrapped to note the calls. The wrappers return the results and errors unchanged. Like api_server.py, this
main module only imports the standard library at the top, because each child imports it again.

It writes DATA/plugin-order.json (below build/) and never overwrites it. A checked copy is
tests/fixtures/vectorizer-open/plugin-order.json.

Usage: ORACLE_DATA=<new name> run.sh python gen_vectorizer_open_order.py
"""
from __future__ import annotations

import sys

SUFFIXES = (".tif", ".tiff", ".webp", ".png", ".jpg", ".jpeg", ".jfif", ".bmp", ".gif", ".tmp")


def opened_with_pillow(path: str, w) -> bool:
    """The condition before Image.open() in _transcode_for_native_loader() of upstream e31d78c8."""
    with open(path, "rb") as f:
        head = f.read(12)
    return (head[:4] == b"RIFF" and head[8:12] == b"WEBP") or head[:4] in w._TIFF_SIGNATURES or head[:2] == b"\xff\xd8"


def report(path: str) -> dict:
    from PIL import Image

    def state() -> dict:
        return {"plugins": list(Image.ID), "pillow_heif": "pillow_heif" in sys.modules}

    calls: list[list] = []
    register = Image.register_open

    def noted_register(name, factory, accept=None):
        def noted_accept(prefix):
            result = accept(prefix)
            calls.append([name, "accept", result if isinstance(result, str) else bool(result)])
            return result

        def noted_factory(fp, filename):
            try:
                image = factory(fp, filename)
            except BaseException as exc:
                calls.append([name, "open", type(exc).__name__])
                raise
            calls.append([name, "open", image.format])
            return image

        register(name, noted_factory, accept and noted_accept)

    out = {"at_start": state()}
    Image.register_open = noted_register
    from api.workers import vectorizer_workers as w

    out["with_worker_module"] = state()
    if opened_with_pillow(path, w):
        with Image.open(path) as img:
            out["opened_by"] = img.format
    else:
        out["opened_by"] = None
    out["calls"], out["after"] = calls, state()
    out["without_accept"] = [name for name in Image.ID if Image.OPEN[name][1] is None]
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

    out = DATA / "plugin-order.json"
    assert not out.exists(), f"{out} already exists"
    folder = DATA / "files"
    folder.mkdir()
    result: dict = {"pillow": PIL.__version__, "inputs": {}, "files": {}}

    async def run() -> None:
        pool = WorkerPoolManager(max_workers=1)
        pool.start()
        try:
            for kind in ("TIFF", "WEBP", "JPEG", "PNG"):
                buffer = io.BytesIO()
                options = {"lossless": True} if kind == "WEBP" else {}
                Image.new("RGB", (5, 4), (200, 30, 90)).save(buffer, kind, **options)
                result["inputs"][kind] = base64.b64encode(buffer.getvalue()).decode()
                for suffix in SUFFIXES:
                    path = folder / f"{kind.lower()}{suffix}"
                    path.write_bytes(buffer.getvalue())
                    r = await pool.submit(report, str(path))
                    result["files"][path.name] = {"content": kind, "extension": suffix, **r}
                    print("RESULT", path.name, r["opened_by"], len(r["calls"]), "calls", flush=True)
        finally:
            pool.shutdown()

    asyncio.run(run())
    out.write_text(json.dumps(result, separators=(",", ":")) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
