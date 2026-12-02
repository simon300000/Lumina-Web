# SPDX-License-Identifier: AGPL-3.0-only
"""References for api/preview_cache_artifacts.py, api/preview_cache_memory.py, api/replacement_history.py,
api/preview_resources.py and the parts of api/colorchecker_artifacts.py that it uses.

Each case is a list of operations. This script runs them on the original SessionStore, FileRegistry and real
temporary files, and records the result of every step and the state after it. web/test/converter_state.test.ts
runs the same operations and compares. All inputs are written below; nothing is read from user data.

Operation arguments are values in a small language (see `build`). Results and states are described in a form that
both languages can produce (see `Describer`):
- Arrays: dtype, shape and the base64 of their C-order bytes. Arrays, dicts, lists and sets that occur again
  in the same description are written as {"ref": path of the first occurrence}, so shared objects must stay
  shared and copies must stay copies. Tuples are not tracked (Python shares immutable tuples on deepcopy;
  JavaScript has no tuples); a path does not depend on which objects are tracked.
- Random values (32-digit hex revisions, UUIDs), file paths and times are replaced by tokens in the order in which
  they first appear in a case, so equal values must stay equal and new values must be new.
- Dict keys are written in JavaScript's order: keys that are array indices ("0", "12") first, in numeric order.
  JavaScript objects cannot keep Python's order for such keys.
- The state is: every session of the case (store.get), its registered temporary files, every file in the artifact
  directory with the SHA-256 of its bytes, every FileRegistry entry, and log lines of these modules.
Where Python iterates a set (the field names of hydrate(fields=None)), the result is sorted by key. Lists sorted
by random file names (`artifact_paths`) are compared in the order of their descriptions.

Clock: time.time() returns a new value on each call, so times never repeat.
Stubs: ColorChecker decoding and JPEG encoding are not part of this module (calibration module). The resource
cases replace core.colorchecker_adapter.decode_colorchecker_file, image_io.image_to_uint8_display and
image_io.encode_jpeg_bytes with the stubs in `colorchecker_stub` below. These cases therefore test only the
registration, ownership, cleanup and error handling of preview_resources.py, not decoding or encoding.
"""
from __future__ import annotations

import base64
import errno
import hashlib
import io
import json
import logging
import os
import re
import shutil
import tempfile
import time
from pathlib import Path

import numpy as np
from fastapi import HTTPException
from PIL import Image

from oracle_common import DATA, FIXTURES, write_manifest

import api.file_registry as file_registry_module
import api.preview_cache_artifacts as pca
import api.preview_cache_memory as pcm
import api.preview_resources as pr
import api.replacement_history as rh
import core.colorchecker.image_io as image_io
import core.colorchecker_adapter as adapter
from api.colorchecker_artifacts import COLORCHECKER_FULL_PENDING_PURPOSE, COLORCHECKER_FULL_PURPOSE, COLORCHECKER_SOURCE_PURPOSE
from api.file_registry import FileRegistry
from api.session_store import SessionStore

OUT = FIXTURES / "converter-state"
WORK = DATA / "converter-state"


# ---------------------------------------------------------------- clock


class Clock:
    now = 1_700_000_000.0


def fake_time() -> float:
    Clock.now += 0.001
    return Clock.now


time.time = fake_time

# ---------------------------------------------------------------- input values


def A(dtype, shape, values=None, *, start=None, fill=None):
    if values is not None:
        spec = {"values": [str(v) if dtype in ("int64", "uint64") else v for v in values]}
    elif fill is not None:
        spec = {"fill": fill}
    else:
        spec = {"start": start or 0}
    return {"array": [dtype, list(shape), spec]}


def V(name, *at):
    return {"$": name, "at": list(at)} if at else {"$": name}


def D(*pairs, **kw):
    return {"dict": [[k, v] for k, v in pairs] + [[k, v] for k, v in kw.items()]}


def L(*items):
    return {"list": list(items)}


def T(*items):
    return {"tuple": list(items)}


def S(*items):
    return {"set": list(items)}


def M(*pairs):
    return {"map": [[k, v] for k, v in pairs]}


def B(data: bytes):
    return {"bytes": base64.b64encode(data).decode()}


def build(value, env):
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if not isinstance(value, dict):
        raise TypeError(f"untagged value {value!r}")
    if "$" in value:
        target = env[value["$"]]
        for key in value.get("at", []):
            target = target[key]
        return target
    (tag, body), = value.items()
    if tag == "list":
        return [build(v, env) for v in body]
    if tag == "tuple":
        return tuple(build(v, env) for v in body)
    if tag in ("dict", "map"):
        return {build(k, env): build(v, env) for k, v in body}
    if tag == "set":
        return {build(v, env) for v in body}
    if tag == "bytes":
        return base64.b64decode(body)
    if tag == "array":
        dtype, shape, spec = body
        count = int(np.prod(shape))
        if "values" in spec:
            values = [int(v) if dtype in ("int64", "uint64") else v for v in spec["values"]]
            return np.array(values, dtype=dtype).reshape(shape)
        if "fill" in spec:
            return np.full(shape, spec["fill"], dtype=dtype)
        return (np.arange(count, dtype=np.int64) + spec["start"]).astype(dtype).reshape(shape)
    raise TypeError(f"unknown tag {tag}")


# ---------------------------------------------------------------- description

UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
HEX = re.compile(r"[0-9a-f]{32}")
TIME_KEYS = {"created_at", "started_at", "updated_at", "glb_started_at"}


def js_key_order(keys):
    def is_index(key):
        return isinstance(key, str) and re.fullmatch(r"0|[1-9][0-9]*", key) is not None and int(key) < 2**32 - 1
    return sorted((k for k in keys if is_index(k)), key=int) + [k for k in keys if not is_index(k)]


class Tokens:
    def __init__(self, root: Path):
        self.root = str(root)
        self.files: dict[str, int] = {}
        self.ids: dict[str, int] = {}
        self.times: dict[float, int] = {}

    def file(self, path: str) -> str:
        return f"<file:{self.files.setdefault(path, len(self.files))}>"

    def ident(self, value: str) -> str:
        return f"<id:{self.ids.setdefault(value, len(self.ids))}>"

    def time(self, value: float) -> str:
        return f"<time:{self.times.setdefault(value, len(self.times))}>"

    def text(self, text: str) -> str:
        text = re.sub(re.escape(self.root) + r"/[^'\s\"]+", lambda m: self.file(m.group(0)), text)
        text = UUID.sub(lambda m: self.ident(m.group(0)), text)
        if HEX.fullmatch(text):
            return self.ident(text)
        return text


class Describer:
    """`at` is the path of a value from the root of its description (root name, then keys and indices).
    An object seen again is written as {"ref": path of its first occurrence}."""

    def __init__(self, tokens: Tokens):
        self.tokens = tokens
        self.seen: dict[int, list] = {}
        self.keep: list[object] = []  # keep described objects alive, so that ids are not reused

    def track(self, value, at):
        key = id(value)
        if key in self.seen:
            return {"ref": self.seen[key]}
        self.seen[key] = list(at)
        self.keep.append(value)
        return None

    def __call__(self, value, key=None, *, at):
        if value is None or isinstance(value, bool):
            return value
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            if key in TIME_KEYS and isinstance(value, float):
                return self.tokens.time(value)
            return value
        if isinstance(value, pca._PreviewCacheTransaction):
            return self(value._cache, at=at)  # the working cache (`transaction.cache` in TypeScript)
        if isinstance(value, np.generic):
            return self(value.item(), key, at=at)
        if isinstance(value, str):
            return self.tokens.text(value)
        if isinstance(value, bytes):
            return {"bytes": base64.b64encode(value).decode()}
        if isinstance(value, np.ndarray):
            ref = self.track(value, at)
            if ref:
                return ref
            array = np.ascontiguousarray(value)
            return {"a": [str(array.dtype), list(array.shape), base64.b64encode(array.tobytes()).decode()]}
        if isinstance(value, tuple):
            return {"l": [self(v, at=(*at, i)) for i, v in enumerate(value)]}
        if isinstance(value, list):
            ref = self.track(value, at)
            if ref:
                return ref
            items = [self(v, at=(*at, i)) for i, v in enumerate(value)]
            if key == "artifact_paths":
                # Sorted by the random file names, which differ between Python and the browser.
                items.sort(key=lambda d: json.dumps(d, sort_keys=True))
            return {"l": items}
        if isinstance(value, (set, frozenset)):
            ref = self.track(value, at)
            if ref:
                return ref
            items = [self(v, at=(*at, i)) for i, v in enumerate(value)]
            return {"s": sorted(items, key=lambda d: json.dumps(d, sort_keys=True))}
        if isinstance(value, dict):
            ref = self.track(value, at)
            if ref:
                return ref
            if all(isinstance(k, str) for k in value):
                return {"d": [[k, self(value[k], k, at=(*at, k))] for k in js_key_order(list(value))]}
            return {"m": [[self(k, at=(*at, i, 0)), self(v, at=(*at, i, 1))] for i, (k, v) in enumerate(value.items())]}
        raise TypeError(f"cannot describe {type(value).__name__}")


def describe_error(exc: BaseException, d: Describer):
    if isinstance(exc, HTTPException):
        return {"http": [exc.status_code, d(exc.detail, at=("http",))]}
    out = {"error": [type(exc).__name__, d.tokens.text(str(exc))]}
    if isinstance(exc, pca.PreviewCacheStorageError):
        out["fields"] = d({
            "detail": exc.detail, "error_type": exc.error_type, "field": exc.field,
            "requested_bytes": exc.requested_bytes, "free_bytes": exc.free_bytes,
        }, at=("fields",))
    return out


# ---------------------------------------------------------------- logs


class Capture(logging.Handler):
    KEYS = ("field", "requested_bytes", "artifact_dir", "free_bytes", "errno", "winerror", "error_type",
            "error_message", "path", "context")

    def __init__(self):
        super().__init__(logging.DEBUG)
        self.records: list[logging.LogRecord] = []

    def emit(self, record):
        self.records.append(record)


capture = Capture()
for name in ("lumina.api.preview_cache_artifacts", "lumina.api.preview_resources", "lumina.api.replacement_history"):
    logger = logging.getLogger(name)
    logger.addHandler(capture)
    logger.setLevel(logging.INFO)
    logger.propagate = False


def take_logs(d: Describer, root: Path):
    out = []
    for i, record in enumerate(capture.records):
        line = {"level": record.levelname, "module": record.name, "message": record.getMessage(),
                "event": getattr(record, "event", None)}
        for key in Capture.KEYS:
            value = getattr(record, key, None)
            if value is None:
                continue
            if key == "artifact_dir":
                value = "<dir>" if value == str(root) else value
            line[key] = d(value, at=("logs", i, key))
        out.append(line)
    capture.records.clear()
    return out


# ---------------------------------------------------------------- failures and stubs


class Failure:
    """Makes the n-th array write of preview_cache_artifacts fail at one stage."""

    at = 0
    stage = ""
    error = ""
    count = 0


def make_error(kind: str) -> OSError:
    return {
        "enospc": lambda: OSError(errno.ENOSPC, "No space left on device"),
        "eio": lambda: OSError(errno.EIO, "Input/output error"),
        "eacces": lambda: OSError(errno.EACCES, "Permission denied"),
        "short": lambda: OSError("16 requested and 3 written"),
        "plain": lambda: OSError("storage backend disconnected"),
    }[kind]()


real_write_field = pca._write_new_array_field
real_mkstemp = tempfile.mkstemp
real_save = np.save
real_replace = os.replace


def failing_write_field(field_name, array, artifact_dir, *, revision=1):
    Failure.count += 1
    if Failure.count != Failure.at:
        return real_write_field(field_name, array, artifact_dir, revision=revision)
    stage, error = Failure.stage, Failure.error
    Failure.at = 0

    def mkstemp(*a, **k):
        if stage == "open":
            raise make_error(error)
        return real_mkstemp(*a, **k)

    def save(handle, arr, **k):
        if stage == "write":
            handle.write(b"partial")
            raise make_error(error)
        return real_save(handle, arr, **k)

    def replace(src, dst):
        if stage == "close":
            raise make_error(error)
        return real_replace(src, dst)

    pca.tempfile.mkstemp, pca.np.save, pca.os.replace = mkstemp, save, replace
    try:
        return real_write_field(field_name, array, artifact_dir, revision=revision)
    finally:
        pca.tempfile.mkstemp, pca.np.save, pca.os.replace = real_mkstemp, real_save, real_replace


pca._write_new_array_field = failing_write_field


def no_disk_usage(path):
    # Browsers cannot report the free space of a volume, so free_bytes is always unknown.
    raise OSError(errno.ENOSYS, "free space is not available")


shutil.disk_usage = no_disk_usage


class Stub:
    decode = "ok"
    shape = (6, 8)
    source_type = "standard"
    encode = "ok"
    calls: list = []


def stub_decode(path, *, file_name="", mime_type="application/octet-stream"):
    Stub.calls.append(["decode", file_name, mime_type, Path(path).read_bytes()])
    if Stub.decode == "calibration":
        raise adapter.ColorCheckerCalibrationError(f"cannot decode {path}: decoder exploded")
    if Stub.decode == "unavailable":
        raise adapter.ColorCheckerUnavailableError("cannot import core")
    if Stub.decode == "oserror":
        raise OSError("disk went away")
    h, w = Stub.shape
    image = (np.arange(h * w * 3, dtype=np.int64) % 251).astype(np.uint8).reshape(h, w, 3)
    return adapter.DecodedColorCheckerImage(image_bgr=image, source_type=Stub.source_type)


def stub_display(image):
    Stub.calls.append(["display", str(image.dtype), list(image.shape)])
    return image


def stub_encode(image, quality=95):
    Stub.calls.append(["encode", int(quality), list(image.shape)])
    if Stub.encode == "fail":
        raise ValueError("Failed to encode JPEG.")
    h, w = image.shape[:2]
    return b"JPG" + bytes([quality, h, w]) + np.ascontiguousarray(image).tobytes()


adapter.decode_colorchecker_file = stub_decode
image_io.image_to_uint8_display = stub_display
image_io.encode_jpeg_bytes = stub_encode


class FailingRegistry(FileRegistry):
    """Fails register_path (fail="path") or the n-th register_bytes (fail="bytes:n")."""

    def __init__(self, fail: str):
        super().__init__()
        self.fail = fail
        self.bytes_calls = 0

    def register_path(self, *args, **kwargs):
        if self.fail == "path":
            raise RuntimeError("registry unavailable")
        return super().register_path(*args, **kwargs)

    def register_bytes(self, *args, **kwargs):
        self.bytes_calls += 1
        if self.fail == f"bytes:{self.bytes_calls}":
            raise RuntimeError("registry unavailable")
        return super().register_bytes(*args, **kwargs)


def npy_bytes(descr: str, shape: tuple, body: bytes) -> bytes:
    """A version 1.0 .npy header written by NumPy, followed by `body`."""
    buffer = io.BytesIO()
    np.lib.format.write_array_header_1_0(buffer, {"descr": descr, "fortran_order": False, "shape": shape})
    return buffer.getvalue() + body


def png(mode: str, w: int, h: int) -> bytes:
    bands = len(mode)
    data = (np.arange(w * h * bands, dtype=np.int64) * 7 % 256).astype(np.uint8)
    image = Image.frombytes(mode, (w, h), data.tobytes())
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


# ---------------------------------------------------------------- runner


class Run:
    def __init__(self, root: Path):
        self.root = root
        self.store = SessionStore()
        self.registry = FailingRegistry("")
        self.env: dict = {}
        self.sids: list[str] = []
        self.environ: dict[str, str | None] = {}

    def apply_environ(self):
        for name, value in self.environ.items():
            if value is None:
                os.environ.pop(name, None)
            else:
                os.environ[name] = value

    def op(self, step):
        e = self.env
        b = lambda key: build(step[key], e)  # noqa: E731
        o = step["op"]
        st = self.store
        if o == "session":
            sid = st.create(step["sid"])
            self.sids.append(sid)
            return sid
        if o == "let":
            return b("value")
        if o == "show":
            return b("value")
        if o == "put":
            st.put(step["sid"], step["key"], b("value"))
            return None
        if o == "set":  # session_data[key] = value; store.put(...)
            session = b("session")
            value = b("value")
            session[step["key"]] = value
            st.put(step["sid"], step["key"], value)
            return None
        if o == "mutate":
            target = b("target")
            target[build(step["key"], e)] = b("value")
            return None
        if o == "fill":
            b("target")[...] = step["value"]
            return None
        if o == "get":
            return st.get(step["sid"])
        if o == "snapshot":
            return st.get_snapshot(step["sid"])
        if o == "close":
            return st.close(step["sid"])
        if o == "fail":
            Failure.at, Failure.stage, Failure.error, Failure.count = step["at"], step["stage"], step["error"], 0
            return None
        if o == "write_file":
            Path(b("path")).write_bytes(b("data"))
            return None
        if o == "remove_file":
            os.remove(b("path"))
            return None
        if o == "environ":
            self.environ[step["name"]] = step["value"]
            return None
        self.apply_environ()
        try:
            return self.module_op(o, step, b, st)
        finally:
            for name in self.environ:
                os.environ.pop(name, None)

    def module_op(self, o, step, b, st):
        sid = step.get("sid")
        # preview_cache_artifacts
        if o == "externalize":
            return pca.externalize_preview_cache(sid, st, b("cache"))
        if o == "externalize_files":
            return pca.externalize_preview_cache_to_artifacts(b("cache"))
        if o == "save_fields":
            return pca.save_preview_cache_fields(sid, st, b("ref"), b("fields"))
        if o == "persist":
            return pca.persist_preview_cache(sid, st, b("cache"))
        if o == "merge":
            return pca.merge_preview_cache_metadata(b("ref"), b("metadata"))
        if o == "refresh":
            return pca.refresh_preview_cache_revision(b("cache"))
        if o == "hydrate":
            fields = step["fields"]
            result = pca.hydrate_preview_cache(b("ref"), fields=fields, mmap_mode=step.get("mmap"))
            return {k: result[k] for k in sorted(result)} if fields is None else result
        if o == "hydrate_worker":
            result = pca.hydrate_preview_cache_for_worker(b("cache"), mmap=step["mmap"])
            return {k: result[k] for k in sorted(result)} if result is not build(step["cache"], self.env) else result
        if o == "metadata":
            return pca.get_preview_cache_metadata(b("cache"))
        if o == "field_path":
            return pca.get_preview_cache_field_path(b("ref"), step["field"])
        if o == "is_ref":
            return pca.is_preview_cache_artifact_ref(b("value"))
        if o == "tx":
            context = pca.preview_cache_transaction(sid, st, b("session"), fields=step["fields"])
            return context.__enter__()
        if o == "tx_set":
            b("tx")[step["key"]] = b("value")
            return None
        if o == "tx_del":
            del b("tx")[step["key"]]
            return None
        if o == "tx_view":
            tx = b("tx")
            return {"items": dict(tx), "len": len(tx), "published": tx.published}
        if o == "commit":
            tx = b("tx")
            metadata = step.get("metadata")
            result = tx.commit(step["dirty"], metadata_fields=metadata)
            return result
        if o == "estimate":
            return pca.estimate_preview_cache_bytes(
                step["width"], step["height"], step["layers"], include_original=step["include_original"],
                matrix_itemsize=step.get("itemsize"))
        if o == "max_bytes":
            return pca.get_preview_cache_max_bytes()
        if o == "profile_info":
            return pcm.should_log_preview_cache_memory_profile_at_info()
        if o == "profile":
            return pcm.build_preview_cache_memory_profile(
                b("cache"), session_id=step["session_id"], modeling_mode=step["mode"],
                cache_data_bytes=step["cache_bytes"], process_rss_bytes=step["rss"])
        # replacement_history
        if o == "snap":
            fields = step.get("fields")
            return rh.snapshot_replacement_state(
                b("session"), label=step["label"], session_fields=None if fields is None else tuple(fields),
                kind=step.get("kind", "content"), include_preview_cache=step.get("include_cache", True))
        if o == "snap_sel":
            return rh.snapshot_selection_state(b("session"), label=step["label"])
        if o == "push":
            return rh.push_replacement_checkpoint(sid, st, b("session"), b("checkpoint"),
                                                  clear_redo=step.get("clear_redo", True))
        if o == "restore":
            return rh.restore_from_history(sid, st, b("session"), action=step["action"])
        if o == "restore_cp":
            return rh.restore_replacement_checkpoint(sid, st, b("session"), b("checkpoint"),
                                                     preserve_selection=step.get("preserve", False))
        if o == "collect":
            return rh.collect_checkpoint_artifact_paths(b("session"))
        if o == "counts":
            value = b("session")
            return [list(rh.history_counts(value)), rh.can_undo(value), rh.can_redo(value)]
        if o == "clear_history":
            return rh.clear_replacement_history(sid, st)
        # preview_resources
        if o == "context":
            return pr.validate_preview_context(step["value"])
        if o == "stub":
            Stub.decode = step.get("decode", "ok")
            Stub.shape = tuple(step.get("shape", (6, 8)))
            Stub.source_type = step.get("source_type", "standard")
            Stub.encode = step.get("encode", "ok")
            return None
        if o == "calls":
            calls, Stub.calls = Stub.calls, []
            return calls
        if o == "registry":
            self.registry.fail = step.get("fail") or ""
            self.registry.bytes_calls = 0
            return None
        if o == "upload":
            from fastapi import UploadFile
            from starlette.datastructures import Headers
            upload = UploadFile(filename=step["name"], file=io.BytesIO(b("data")),
                                headers=Headers({"content-type": step["type"]}) if step["type"] else None)
            import asyncio
            result = asyncio.run(pr.register_preview_resource_upload(self.registry, upload, context=step["context"]))
            return result.__dict__
        if o == "artifact_preview":
            return pr.register_preview_for_artifact(
                self.registry, context=step["context"], resource_id=b("resource_id")).__dict__
        if o == "file":  # write a file and register it
            fd, path = tempfile.mkstemp(suffix=step.get("suffix", ".png"), dir=self.root)
            os.close(fd)
            Path(path).write_bytes(b("data"))
            return self.registry.register_path(
                step["owner"], path, step["filename"], ttl_seconds=step.get("ttl"),
                is_public=step["public"], purpose=step.get("purpose"))
        if o == "preview_bytes":
            kwargs = {}
            if "ttl" in step:
                kwargs["ttl_seconds"] = step["ttl"]
            return pr.register_preview_bytes(self.registry, b("data"), step["filename"],
                                             owner_file_id=b("owner"), preview_role=step.get("role"), **kwargs)
        if o == "validate_public":
            return pr.validate_public_preview_file(self.registry, b("preview_id"), owner_file_id=b("owner"),
                                                   preview_role=step.get("role"))
        if o == "snapshot_public":
            result = pr.snapshot_public_preview_file(self.registry, b("preview_id"), owner_file_id=b("owner"),
                                                     preview_role=step.get("role"))
            return None if result is None else result.__dict__
        if o == "cleanup_owner":
            return pr.cleanup_previews_for_owner(self.registry, b("owner"))
        if o == "filename_hint":
            from fastapi import UploadFile
            from starlette.datastructures import Headers
            upload = UploadFile(filename=step["name"], file=io.BytesIO(b""),
                                headers=Headers({"content-type": step["type"]}) if step["type"] else None)
            return pr.colorchecker_source_registry_filename(upload, step["source_path"], step["source_type"])
        if o == "resolve":
            result = self.registry.resolve(b("id"))
            return None if result is None else list(result)
        if o == "advance":
            Clock.now += step["seconds"]
            return None
        raise ValueError(f"unknown op {o}")

    def state(self, d: Describer):
        sessions = [[sid, d(self.store.get(sid), at=("sessions", sid))] for sid in self.sids]
        temp = [[sid, [d.tokens.text(p) for p in self.store.get_temp_file_paths(sid)]] for sid in self.sids]
        files = {}
        for path in sorted(self.root.iterdir()):
            files[str(path)] = hashlib.sha256(path.read_bytes()).hexdigest()
        known = [p for p in files if p in d.tokens.files]
        for p in sorted((p for p in files if p not in d.tokens.files), key=lambda p: files[p]):
            d.tokens.file(p)
        listing = sorted(([d.tokens.file(p), files[p]] for p in files), key=lambda item: int(item[0][6:-1]))
        del known
        entries = sorted(self.registry._registry.items(), key=lambda item: item[1]["created_at"])
        registry = [
            [d.tokens.text(file_id), d({
                "path": entry["path"], "filename": entry["filename"], "session_id": entry["session_id"],
                "ttl_seconds": entry["ttl_seconds"], "lifecycle": entry["lifecycle"],
                "is_public": entry["is_public"], "purpose": entry["purpose"],
                "expires": entry["expires_at"] is not None,
            }, at=("registry", i))]
            for i, (file_id, entry) in enumerate(entries)
        ]
        return {"sessions": sessions, "temp": temp, "files": listing, "registry": registry}


def run_case(name: str, steps: list[dict], *, sorted_out: bool = False) -> dict:
    root = WORK / name
    if root.exists():
        shutil.rmtree(root)
    root.mkdir(parents=True)
    for module in (pca, file_registry_module, pr):
        module.TEMP_DIR = str(root)
    run = Run(root)
    tokens = Tokens(root)
    capture.records.clear()
    Stub.decode, Stub.shape, Stub.source_type, Stub.encode, Stub.calls = "ok", (6, 8), "standard", "ok", []
    Failure.at = Failure.count = 0
    recorded = []
    previous = None
    for step in steps:
        d = Describer(tokens)
        try:
            value = run.op(step)
            out = {"ok": d(value, at=("out",))}
        except Exception as exc:  # noqa: BLE001
            out = describe_error(exc, d)
        if "as" in step and "ok" in out:
            run.env[step["as"]] = value
        state = run.state(d)
        # A state equal to the previous one is written as "same" to keep the file small.
        recorded.append({**step, "out": out, "state": "same" if state == previous else state,
                         "logs": take_logs(d, root)})
        previous = state
    return {"name": name, "steps": recorded}


# ---------------------------------------------------------------- cases

cases: list[dict] = []


def case(name, *steps):
    cases.append(run_case(name, list(steps)))


def base_cache(**extra):
    return D(
        ("matched_rgb", A("uint8", (2, 2, 3))),
        ("material_matrix", A("int16", (2, 2, 2), fill=1)),
        ("mask_solid", A("bool", (2, 2), fill=True)),
        ("target_w", 2), ("target_h", 2),
        ("color_palette", L(D(hex="#ffffff"))),
        ("slot_names", L("white", "black")),
        ("color_conf", D(slots=L("white", "black"), preview=D(white=L(255, 255, 255, 255)))),
        *extra.items(),
    )


def ref_setup(sid="s", cache=None):
    """Create a session with an externalized cache stored in it, and `live` = store.get(sid)."""
    return [
        {"op": "session", "sid": sid},
        {"op": "externalize", "sid": sid, "cache": cache or base_cache(), "as": "ref"},
        {"op": "put", "sid": sid, "key": "preview_cache", "value": V("ref")},
        {"op": "get", "sid": sid, "as": "live"},
    ]


# ---- externalize, hydrate and helpers
case(
    "externalize_hydrate",
    *ref_setup(),
    {"op": "hydrate", "ref": V("ref"), "fields": ["matched_rgb"]},
    {"op": "hydrate", "ref": V("ref"), "fields": ["mask_solid", "missing", "matched_rgb"]},
    {"op": "hydrate", "ref": V("ref"), "fields": None},
    {"op": "hydrate", "ref": V("ref"), "fields": [], "as": "meta"},
    {"op": "mutate", "target": V("meta", "color_conf", "slots"), "key": 0, "value": "red"},
    {"op": "show", "value": V("live")},
    {"op": "hydrate", "ref": V("ref"), "fields": ["material_matrix"], "mmap": "r"},
    {"op": "hydrate_worker", "cache": V("ref"), "mmap": True},
    {"op": "hydrate_worker", "cache": V("ref"), "mmap": False},
    {"op": "metadata", "cache": V("ref"), "as": "meta2"},
    {"op": "show", "value": L(V("meta2"), V("ref"))},
    {"op": "field_path", "ref": V("ref"), "field": "matched_rgb"},
    {"op": "field_path", "ref": V("ref"), "field": "missing"},
    {"op": "field_path", "ref": D(schema="other"), "field": "matched_rgb"},
    {"op": "field_path", "ref": D(schema="preview_cache_artifact_v1", fields=D(x=L(1))), "field": "x"},
    {"op": "field_path", "ref": D(schema="preview_cache_artifact_v1", fields=D(x=D(path=""))), "field": "x"},
    {"op": "is_ref", "value": V("ref")},
    {"op": "is_ref", "value": D(schema="preview_cache_artifact_v2")},
    {"op": "is_ref", "value": L("schema")},
    {"op": "is_ref", "value": None},
    {"op": "is_ref", "value": "preview_cache_artifact_v1"},
    {"op": "hydrate", "ref": D(schema="x"), "fields": None},
    {"op": "hydrate", "ref": D(("schema", "preview_cache_artifact_v1"), ("fields", D(a=None, b=D(shape=L(1))))),
     "fields": ["a"]},
    {"op": "hydrate", "ref": D(("schema", "preview_cache_artifact_v1"), ("fields", D(a=None, b=D(shape=L(1))))),
     "fields": ["b"]},
    {"op": "let", "value": D(cache=D(a=1)), "as": "plain"},
    {"op": "hydrate_worker", "cache": V("plain", "cache"), "mmap": True},
    {"op": "metadata", "cache": V("plain", "cache")},
    {"op": "show", "value": V("plain")},
    {"op": "close", "sid": "s"},
)

case(
    "externalize_shared_arrays",
    {"op": "session", "sid": "s"},
    {"op": "let", "value": A("uint8", (2, 2, 3)), "as": "rgb"},
    {"op": "let", "value": A("int32", (2, 2, 2), [-1, 0, 1, 2, 3, 4, 5, 7]), "as": "mm"},
    {"op": "externalize", "sid": "s", "cache": D(
        matched_rgb=V("rgb"), original_matched_rgb=V("rgb"), height_identity_rgb=V("rgb"),
        material_matrix=V("mm"), original_material_matrix=V("mm"), quantized_image=V("mm"),
        mask_solid=A("bool", (2, 2), fill=True), preview_cache_revision="old", target_w=2)},
    {"op": "let", "value": A("uint8", (2, 2, 3), fill=42), "as": "cur"},
    {"op": "externalize", "sid": "s", "cache": D(
        matched_rgb=V("cur"), original_matched_rgb=V("rgb"), height_identity_rgb=V("rgb"),
        material_matrix=A("int16", (2, 2, 2), fill=2), original_material_matrix=A("int16", (2, 2, 2), fill=1),
        preview_rgba=A("uint8", (2, 2, 4), fill=0)), "as": "ref2"},
    {"op": "put", "sid": "s", "key": "preview_cache", "value": V("ref2")},
    {"op": "get", "sid": "s", "as": "live"},
    {"op": "tx", "sid": "s", "session": V("live"), "fields": ["matched_rgb"], "as": "tx"},
    {"op": "tx_set", "tx": V("tx"), "key": "matched_rgb", "value": A("uint8", (2, 2, 3), fill=21)},
    {"op": "commit", "tx": V("tx"), "dirty": ["matched_rgb"]},
    {"op": "externalize_files", "cache": D(a=A("float32", (0,)), b=A("int64", (3,), [-(2**63), 0, 2**63 - 1]),
                                           c=A("uint64", (2,), [0, 2**64 - 1]), d=A("float64", (2,), [0.5, -1.25]))},
    {"op": "externalize_files", "cache": D()},
    {"op": "externalize_files", "cache": D(x=1, y=L(1, 2))},
)

COMPACT = [
    ("int32", [-1, 0, 1, 7], {}), ("int32", [-128, 127], {}), ("int32", [-129], {}), ("int32", [128], {}),
    ("int32", [32767], {}), ("int32", [-32768], {}), ("int32", [32768], {}), ("int32", [-32769], {}),
    ("int32", [2147483647], {}), ("int64", [2147483648], {}), ("int64", [-2147483649], {}),
    ("int64", [-(2**63), 2**63 - 1], {}), ("int8", [3], {}), ("uint8", [200], {}), ("uint8", [5], {}),
    ("uint16", [65535], {}), ("uint32", [4294967295], {}), ("uint64", [2**63 - 1], {}), ("uint64", [2**64 - 1], {}),
    ("float32", [1.5], {}), ("bool", [True, False], {}), ("int32", [], {}), ("uint64", [], {}),
    ("int8", [1, 2], {"material_dynamic_layer_info": D(enabled=True)}),
    ("uint32", [4294967295, 7], {"material_dynamic_layer_info": D(enabled=True)}),
    ("int64", [2**40 + 3], {"material_dynamic_layer_info": D(enabled="yes")}),
    ("uint64", [2**63 + 5], {"material_dynamic_layer_info": D(enabled=1)}),
    ("int16", [1, 2], {"material_dynamic_layer_info": D(enabled=0)}),
    ("int16", [1, 2], {"material_dynamic_layer_info": D(enabled="")}),
    ("int16", [1, 2], {"material_dynamic_layer_info": L(D(enabled=True))}),
    ("int16", [1, 2], {"material_dynamic_layer_info": D()}),
    ("float32", [1.5], {"material_dynamic_layer_info": D(enabled=True)}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": 200}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": "300"}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": 128}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": 129}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": 0,
                       "selected_materials": L("a", "b", "c")}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": "abc"}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": -5}),
    ("int32", [0, 1], {"material_source": "material_archive"}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_materials": L()}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_materials": T("a",)}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_materials": "abc"}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": 40000}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": 2**40}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": True}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": 1.5}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": 2.5e10}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": " 7 "}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": L(1)}),
    ("int32", [0, 1], {"material_source": "material_archive", "selected_material_count": None,
                       "selected_materials": L("a", "b")}),
    ("int32", [-200, 1], {"material_source": "material_archive", "selected_material_count": 2}),
    ("int32", [], {"material_source": "material_archive", "selected_material_count": 2}),
    ("int32", [0, 1], {"material_source": "lut", "selected_material_count": 2**40}),
]
case(
    "compaction",
    *[
        {"op": "externalize_files", "cache": D(
            ("material_matrix", A(dtype, (len(values),), values)),
            ("original_material_matrix", A(dtype, (len(values),), values)),
            ("quantized_image", A(dtype, (len(values),), values)),
            *metadata.items())}
        for dtype, values, metadata in COMPACT
    ],
)
case(
    "compaction_errors",
    {"op": "save_fields", "sid": "s", "ref": D(schema="preview_cache_artifact_v1", manifest_revision="2",
                                                fields=D(), metadata=D(material_source="material_archive")),
     "fields": D(material_matrix=A("int32", (2,), [0, 1]))},
)

for stage in ("open", "write", "close"):
    for error in ("enospc", "eio", "eacces", "plain"):
        case(
            f"write_failure_{stage}_{error}",
            {"op": "fail", "at": 2, "stage": stage, "error": error},
            {"op": "externalize_files", "cache": D(mask_solid=A("bool", (2, 2), fill=True),
                                                   preview_rgba=A("uint8", (2, 2, 4)), other=A("uint8", (3,)))},
        )
WAITING_SHORT_WRITE = []
for stage in ("write", "close"):
    WAITING_SHORT_WRITE.append(f"write_failure_{stage}_short")
    case(
        f"write_failure_{stage}_short",
        {"op": "fail", "at": 1, "stage": stage, "error": "short"},
        {"op": "externalize_files", "cache": D(preview_rgba=A("uint8", (2, 2, 4)))},
    )

case(
    "save_fields",
    *ref_setup(),
    {"op": "save_fields", "sid": "s", "ref": V("ref"), "fields": D(matched_rgb=A("uint8", (2, 2, 3), fill=7)),
     "as": "r2"},
    {"op": "save_fields", "sid": "s", "ref": V("r2"), "fields": D(
        matched_rgb=A("uint8", (2, 2, 3), fill=8), new_field=A("int32", (1,), [5]),
        material_matrix=A("int64", (2, 2, 2), fill=3))},
    {"op": "save_fields", "sid": "s", "ref": V("r2"), "fields": D()},
    {"op": "fail", "at": 2, "stage": "write", "error": "enospc"},
    {"op": "save_fields", "sid": "s", "ref": V("ref"), "fields": D(
        matched_rgb=A("uint8", (2, 2, 3), fill=77), mask_solid=A("bool", (2, 2), fill=False))},
    {"op": "save_fields", "sid": "s", "ref": V("ref"), "fields": D(matched_rgb=A("uint8", (1,)), mask_solid="x")},
    {"op": "save_fields", "sid": "s", "ref": D(schema="no"), "fields": D()},
    {"op": "save_fields", "sid": "s", "ref": D(("schema", "preview_cache_artifact_v1"), ("metadata", D()),
                                                ("fields", D(a=D(revision="4")))),
     "fields": D(a=A("uint8", (1,)))},
    {"op": "save_fields", "sid": "s", "ref": D(("schema", "preview_cache_artifact_v1"), ("metadata", D()),
                                                ("fields", D(a=D()))),
     "fields": D(a=A("uint8", (1,)))},
    {"op": "save_fields", "sid": "s", "ref": D(("schema", "preview_cache_artifact_v1"), ("metadata", D()),
                                                ("fields", D(a=D(revision=None)))),
     "fields": D(a=A("uint8", (1,)))},
    {"op": "save_fields", "sid": "missing", "ref": V("ref"), "fields": D(mask_solid=A("bool", (1,), fill=True))},
    {"op": "close", "sid": "s"},
)

case(
    "persist_and_merge",
    *ref_setup(),
    {"op": "persist", "sid": "s", "cache": V("ref"), "as": "p1"},
    {"op": "hydrate", "ref": V("p1"), "fields": None, "as": "h"},
    {"op": "mutate", "target": V("h"), "key": "glb_url", "value": "/api/files/current"},
    {"op": "mutate", "target": V("h"), "key": "matched_rgb", "value": A("uint8", (2, 2, 3), fill=9)},
    {"op": "persist", "sid": "s", "cache": V("h")},
    {"op": "persist", "sid": "s", "cache": D(glb_error="x", color_palette=L())},
    {"op": "let", "value": A("uint8", (1,), fill=3), "as": "shared"},
    {"op": "persist", "sid": "s", "cache": D(a=V("shared"), b=V("shared"))},
    {"op": "session", "sid": "plain"},
    {"op": "let", "value": base_cache(), "as": "pc"},
    {"op": "put", "sid": "plain", "key": "preview_cache", "value": V("pc")},
    {"op": "persist", "sid": "plain", "cache": V("pc"), "as": "p2"},
    {"op": "show", "value": L(V("pc"), V("p2"))},
    {"op": "persist", "sid": "new", "cache": D(a=1)},
    {"op": "merge", "ref": V("ref"), "metadata": D(nested=D(x=L(1)), color_palette=None), "as": "m"},
    {"op": "mutate", "target": V("m", "metadata", "nested", "x"), "key": 0, "value": 9},
    {"op": "show", "value": L(V("ref"), V("m"))},
    {"op": "merge", "ref": D(schema="x"), "metadata": D()},
    {"op": "refresh", "cache": V("ref")},
    {"op": "refresh", "cache": D(a=L(1), preview_cache_revision="r"), "as": "r1"},
    {"op": "let", "value": D(a=L(1)), "as": "src"},
    {"op": "refresh", "cache": V("src"), "as": "r2"},
    {"op": "show", "value": L(V("src"), V("r2"))},
    {"op": "merge", "ref": D(("schema", "preview_cache_artifact_v1"), ("manifest_revision", 4.0)), "metadata": D(a=1)},
    {"op": "merge", "ref": D(("schema", "preview_cache_artifact_v1"), ("manifest_revision", "x")), "metadata": D()},
    {"op": "merge", "ref": D(("schema", "preview_cache_artifact_v1"), ("fields", D(a=D(path="p")))),
     "metadata": D(("__proto__", D(polluted=True)), ("10", "ten"), ("2", "two"), ("constructor", 1))},
    # A GLB claim (merge + put) lands before persist publishes. The TypeScript test also runs it while persist
    # is writing its file.
    {"op": "hydrate", "ref": V("live", "preview_cache"), "fields": ["mask_solid"], "as": "h2"},
    {"op": "mutate", "target": V("h2"), "key": "mask_solid", "value": A("bool", (2, 2), fill=False)},
    {"op": "let", "value": V("live", "preview_cache"), "as": "before_claim"},
    {"op": "merge", "ref": V("before_claim"), "metadata": D(glb_job_token="job-9"), "as": "claimed"},
    {"op": "put", "sid": "s", "key": "preview_cache", "value": V("claimed")},
    {"op": "persist", "sid": "s", "cache": V("h2")},
    {"op": "close", "sid": "s"},
    {"op": "externalize", "sid": "s", "cache": D(a=A("uint8", (2,)))},
    {"op": "persist", "sid": "s", "cache": D(a=1)},
)

case(
    "hydrate_errors",
    *ref_setup(),
    {"op": "write_file", "path": V("ref", "fields", "matched_rgb", "path"), "data": B(b"not an npy file")},
    {"op": "hydrate", "ref": V("ref"), "fields": ["matched_rgb"]},
    {"op": "hydrate", "ref": V("ref"), "fields": ["matched_rgb"], "mmap": "r"},
    {"op": "write_file", "path": V("ref", "fields", "matched_rgb", "path"), "data": B(b"")},
    {"op": "hydrate", "ref": V("ref"), "fields": ["matched_rgb"]},
    {"op": "write_file", "path": V("ref", "fields", "matched_rgb", "path"),
     "data": B(npy_bytes("|O", (1,), b""))},
    {"op": "hydrate", "ref": V("ref"), "fields": ["matched_rgb"]},
    {"op": "hydrate", "ref": V("ref"), "fields": ["matched_rgb"], "mmap": "r"},
    {"op": "write_file", "path": V("ref", "fields", "material_matrix", "path"),
     "data": B(npy_bytes("<i2", (2, 2, 2), b"\x01\x00" * 3))},
    {"op": "hydrate", "ref": V("ref"), "fields": ["material_matrix"]},
    {"op": "hydrate", "ref": V("ref"), "fields": ["material_matrix"], "mmap": "r"},
    {"op": "remove_file", "path": V("ref", "fields", "mask_solid", "path")},
    {"op": "hydrate", "ref": V("ref"), "fields": ["mask_solid"]},
    {"op": "hydrate", "ref": V("ref"), "fields": ["mask_solid"], "mmap": "r"},
    {"op": "externalize", "sid": "s", "cache": D(empty=A("uint8", (0, 3)), scalar=A("float64", (), [2.5])), "as": "e"},
    {"op": "hydrate", "ref": V("e"), "fields": ["empty", "scalar"]},
    {"op": "hydrate", "ref": V("e"), "fields": ["empty", "scalar"], "mmap": "r"},
    {"op": "hydrate", "ref": D(("schema", "preview_cache_artifact_v1"), ("fields", D(x=D(shape=L())))),
     "fields": ["x"]},
    {"op": "close", "sid": "s"},
)

case(
    "transaction_artifact",
    *ref_setup(),
    {"op": "tx", "sid": "s", "session": V("live"), "fields": ["matched_rgb"], "as": "tx"},
    {"op": "tx_view", "tx": V("tx")},
    {"op": "tx_set", "tx": V("tx"), "key": "matched_rgb", "value": A("uint8", (2, 2, 3), fill=11)},
    {"op": "commit", "tx": V("tx"), "dirty": ["matched_rgb"]},
    {"op": "tx_view", "tx": V("tx")},
    {"op": "tx_set", "tx": V("tx"), "key": "matched_rgb", "value": A("uint8", (2, 2, 3), fill=12)},
    {"op": "commit", "tx": V("tx"), "dirty": ["matched_rgb"]},
    {"op": "commit", "tx": V("tx"), "dirty": []},
    {"op": "commit", "tx": V("tx"), "dirty": [], "metadata": ["color_palette", "matched_rgb", "missing"]},
    {"op": "tx_set", "tx": V("tx"), "key": "color_palette", "value": L(D(hex="#171717"))},
    {"op": "tx_set", "tx": V("tx"), "key": "new_meta", "value": D(a=1)},
    {"op": "commit", "tx": V("tx"), "dirty": [], "metadata": ["color_palette", "new_meta"]},
    {"op": "tx_set", "tx": V("tx"), "key": "brand_new", "value": A("int32", (2,), [1, 2])},
    {"op": "commit", "tx": V("tx"), "dirty": ["brand_new"]},
    {"op": "tx_del", "tx": V("tx"), "key": "matched_rgb"},
    {"op": "commit", "tx": V("tx"), "dirty": ["matched_rgb"]},
    {"op": "tx_set", "tx": V("tx"), "key": "target_w", "value": 3},
    {"op": "commit", "tx": V("tx"), "dirty": ["target_w"]},
    {"op": "tx_view", "tx": V("tx")},
    {"op": "close", "sid": "s"},
)

case(
    "transaction_concurrent_metadata",
    *ref_setup(),
    {"op": "tx", "sid": "s", "session": V("live"), "fields": ["matched_rgb"], "as": "tx"},
    {"op": "get", "sid": "s", "as": "now"},
    {"op": "merge", "ref": V("now", "preview_cache"), "metadata": D(glb_url="/api/files/glb", glb_job_token="job-1"),
     "as": "merged"},
    {"op": "put", "sid": "s", "key": "preview_cache", "value": V("merged")},
    {"op": "tx_set", "tx": V("tx"), "key": "matched_rgb", "value": A("uint8", (2, 2, 3), fill=23)},
    {"op": "tx_set", "tx": V("tx"), "key": "color_palette", "value": L(D(hex="#171717"))},
    {"op": "commit", "tx": V("tx"), "dirty": ["matched_rgb"], "metadata": ["color_palette"]},
    {"op": "close", "sid": "s"},
)

case(
    "transaction_conflicts",
    *ref_setup(),
    {"op": "tx", "sid": "s", "session": V("live"), "fields": ["matched_rgb"], "as": "tx"},
    {"op": "tx", "sid": "s", "session": V("live"), "fields": ["mask_solid"], "as": "tx2"},
    {"op": "get", "sid": "s", "as": "now"},
    {"op": "save_fields", "sid": "s", "ref": V("now", "preview_cache"),
     "fields": D(matched_rgb=A("uint8", (2, 2, 3), fill=17)), "as": "concurrent"},
    {"op": "put", "sid": "s", "key": "preview_cache", "value": V("concurrent")},
    {"op": "tx_set", "tx": V("tx"), "key": "matched_rgb", "value": A("uint8", (2, 2, 3), fill=19)},
    {"op": "mutate", "target": V("tx", "color_conf", "slots"), "key": 0, "value": "red"},
    {"op": "commit", "tx": V("tx"), "dirty": ["matched_rgb"], "metadata": ["color_conf"]},
    {"op": "tx_set", "tx": V("tx2"), "key": "matched_rgb", "value": A("uint8", (2, 2, 3), fill=1)},
    {"op": "commit", "tx": V("tx2"), "dirty": ["matched_rgb"]},
    {"op": "tx_set", "tx": V("tx2"), "key": "mask_solid", "value": A("bool", (2, 2), fill=False)},
    {"op": "commit", "tx": V("tx2"), "dirty": ["mask_solid"]},
    {"op": "commit", "tx": V("tx2"), "dirty": ["missing_field"]},
    {"op": "tx", "sid": "s", "session": V("live"), "fields": ["mask_solid"], "as": "tx3"},
    {"op": "let", "value": V("live", "preview_cache"), "as": "start3"},
    {"op": "tx_set", "tx": V("tx3"), "key": "mask_solid", "value": A("bool", (2, 2), fill=True)},
    {"op": "put", "sid": "s", "key": "preview_cache", "value": D(a=1)},
    {"op": "commit", "tx": V("tx3"), "dirty": ["mask_solid"]},
    {"op": "commit", "tx": V("tx3"), "dirty": []},
    {"op": "put", "sid": "s", "key": "preview_cache", "value": V("start3")},
    {"op": "fail", "at": 1, "stage": "write", "error": "enospc"},
    {"op": "commit", "tx": V("tx3"), "dirty": ["mask_solid"]},
    {"op": "close", "sid": "s"},
    {"op": "commit", "tx": V("tx3"), "dirty": ["mask_solid"]},
)

case(
    "transaction_open_errors",
    {"op": "session", "sid": "s"},
    {"op": "get", "sid": "s", "as": "live"},
    {"op": "tx", "sid": "s", "session": V("live"), "fields": ["a"]},
    {"op": "put", "sid": "s", "key": "preview_cache", "value": None},
    {"op": "tx", "sid": "s", "session": V("live"), "fields": ["a"]},
    {"op": "put", "sid": "s", "key": "preview_cache", "value": L(1)},
    {"op": "tx", "sid": "s", "session": V("live"), "fields": ["a"]},
    {"op": "put", "sid": "s", "key": "preview_cache", "value": D(schema="preview_cache_artifact_v1", fields=D(
        a=D(path="nowhere")))},
    {"op": "tx", "sid": "s", "session": V("live"), "fields": ["b"], "as": "tx"},
    {"op": "tx_view", "tx": V("tx")},
)

case(
    "transaction_plain",
    {"op": "session", "sid": "s"},
    {"op": "let", "value": A("uint8", (1, 1, 3)), "as": "rgb"},
    {"op": "let", "value": D(matched_rgb=V("rgb"), original_matched_rgb=V("rgb"),
                             material_dynamic_layer_info=D(colors=L(D(target_srgb=L(1, 2, 3)))), free=S("a", "b"),
                             by_id=M((1, "x"), (2, "y"))), "as": "orig"},
    {"op": "put", "sid": "s", "key": "preview_cache", "value": V("orig")},
    {"op": "get", "sid": "s", "as": "live"},
    {"op": "tx", "sid": "s", "session": V("live"), "fields": ["matched_rgb"], "as": "a"},
    {"op": "tx", "sid": "s", "session": V("live"), "fields": ["matched_rgb"], "as": "b"},
    {"op": "tx_view", "tx": V("a")},
    {"op": "fill", "target": V("a", "matched_rgb"), "value": 10},
    {"op": "mutate", "target": V("a", "material_dynamic_layer_info", "colors", 0), "key": "target_srgb",
     "value": L(4, 5, 6)},
    {"op": "show", "value": V("orig")},
    {"op": "commit", "tx": V("a"), "dirty": ["matched_rgb"], "metadata": ["x"]},
    {"op": "show", "value": L(V("a", "matched_rgb"), V("live", "preview_cache"))},
    {"op": "fill", "target": V("b", "matched_rgb"), "value": 99},
    {"op": "commit", "tx": V("b"), "dirty": ["matched_rgb"]},
    {"op": "commit", "tx": V("a"), "dirty": ["nothing"]},
    {"op": "snapshot", "sid": "s", "as": "snap"},
    {"op": "tx", "sid": "s", "session": V("snap"), "fields": [], "as": "c"},
    {"op": "commit", "tx": V("c"), "dirty": []},
    {"op": "tx_view", "tx": V("c")},
)

case(
    "transaction_snapshot_artifact",
    *ref_setup(),
    {"op": "snapshot", "sid": "s", "as": "snap"},
    {"op": "tx", "sid": "s", "session": V("snap"), "fields": ["mask_solid"], "as": "tx"},
    {"op": "tx_set", "tx": V("tx"), "key": "mask_solid", "value": A("bool", (2, 2), fill=False)},
    {"op": "commit", "tx": V("tx"), "dirty": ["mask_solid"]},
    {"op": "show", "value": V("snap")},
    {"op": "close", "sid": "s"},
)

case(
    "estimates_and_settings",
    *[{"op": "estimate", "width": w, "height": h, "layers": layers, "include_original": original, "itemsize": item}
      for w, h, layers, original, item in [
          (10, 5, 3, True, None), (10, 5, 3, True, 2), (10, 5, 3, False, 1), (0, 0, 0, False, None),
          (-4, 3, -1, True, 0), (2.7, 3.9, 2.5, True, 8), (8000, 8000, 10, True, 4), (8000, 8000, 5, True, 1),
          (10, 5, 3, True, -2), (10, 5, 3, True, "2"), ("4", "5", "6", False, None)]],
    *[step for raw in [None, "", "  ", "abc", "0", "-1", "1073741824", " 12 ", "1_000", "١٢", "12.0", "+7"]
      for step in ({"op": "environ", "name": "LUMINA_PREVIEW_CACHE_MAX_BYTES", "value": raw}, {"op": "max_bytes"})],
    *[step for raw in [None, "", "1", "true", "TRUE ", " yes", "on", "ON", "0", "off", "2"]
      for step in ({"op": "environ", "name": "LUMINA_PREVIEW_CACHE_MEMORY_PROFILE_INFO", "value": raw},
                   {"op": "profile_info"})],
    {"op": "profile", "cache": D(
        matched_rgb=A("uint8", (2, 3, 3)), material_matrix=A("int16", (2, 3, 4), fill=1),
        mask_solid=A("bool", (2, 3), fill=True), color_palette=L(D(name="white")), target_w=3, target_h=2),
     "session_id": "sid-1", "mode": "vector", "cache_bytes": 4096, "rss": 123456},
    {"op": "profile", "cache": None, "session_id": "sid-2", "mode": "raster", "cache_bytes": None, "rss": None},
    {"op": "profile", "cache": D(), "session_id": "sid-3", "mode": None, "cache_bytes": 0, "rss": 0},
    {"op": "profile", "cache": D(*[(f"f{i:02d}", A("uint8", (i % 4,))) for i in range(14)],
                                 big=A("float64", (2, 2)), last=A("int64", (0,))),
     "session_id": "sid-4", "mode": "raster", "cache_bytes": 1, "rss": 2},
)

# ---- replacement history


def selection_fields(mask_fill, revision, generation):
    return [("editor_selection_mask", A("bool", (2, 2), fill=mask_fill)),
            ("editor_selection_revision", revision), ("editor_selection_content_generation", generation)]


case(
    "history_content_artifact",
    *ref_setup(),
    {"op": "set", "sid": "s", "session": V("live"), "key": "replacement_regions", "value": L(D(a=1))},
    {"op": "set", "sid": "s", "session": V("live"), "key": "free_color_set", "value": S("aa", "bb")},
    {"op": "set", "sid": "s", "session": V("live"), "key": "recipe_override_applied_masks",
     "value": D(r1=D(shape=L(2, 2), packed=A("uint8", (1,), [240])))},
    {"op": "set", "sid": "s", "session": V("live"), "key": "selected_region_masks",
     "value": D(("__editor_selection__:1", A("bool", (2, 2), fill=True)), ("keep", A("bool", (1,), fill=True)))},
    {"op": "counts", "session": V("live")},
    {"op": "snap", "session": V("live"), "label": "region_replace", "as": "cp1"},
    {"op": "push", "sid": "s", "session": V("live"), "checkpoint": V("cp1")},
    {"op": "counts", "session": V("live")},
    {"op": "tx", "sid": "s", "session": V("live"), "fields": ["matched_rgb"], "as": "tx"},
    {"op": "tx_set", "tx": V("tx"), "key": "matched_rgb", "value": A("uint8", (2, 2, 3), fill=50)},
    {"op": "commit", "tx": V("tx"), "dirty": ["matched_rgb"]},
    {"op": "set", "sid": "s", "session": V("live"), "key": "replacement_regions", "value": L(D(a=1), D(b=2))},
    *[{"op": "set", "sid": "s", "session": V("live"), "key": k, "value": v} for k, v in selection_fields(True, 4, 2)],
    {"op": "collect", "session": V("live")},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "undo"},
    {"op": "counts", "session": V("live")},
    {"op": "collect", "session": V("live")},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "undo"},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "redo"},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "redo"},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "undo"},
    {"op": "snap", "session": V("live"), "label": "next", "as": "cp2"},
    {"op": "push", "sid": "s", "session": V("live"), "checkpoint": V("cp2"), "clear_redo": False},
    {"op": "counts", "session": V("live")},
    {"op": "push", "sid": "s", "session": V("live"), "checkpoint": V("cp2")},
    {"op": "push", "sid": "s", "session": V("live"), "checkpoint": None},
    {"op": "push", "sid": "s", "session": V("live"), "checkpoint": D()},
    {"op": "clear_history", "sid": "s"},
    {"op": "close", "sid": "s"},
)

case(
    "history_plain_and_selection",
    {"op": "session", "sid": "s"},
    {"op": "get", "sid": "s", "as": "live"},
    {"op": "let", "value": A("uint8", (2, 2, 3)), "as": "rgb"},
    {"op": "set", "sid": "s", "session": V("live"), "key": "preview_cache", "value": D(
        matched_rgb=V("rgb"), original_matched_rgb=V("rgb"), mask_solid=A("bool", (2, 2), fill=True),
        preview_cache_revision="checkpoint-revision", color_layers=5, nested=D(a=L(1)))},
    {"op": "snap", "session": V("live"), "label": "before", "as": "cp"},
    {"op": "show", "value": L(V("cp"), V("live", "preview_cache"))},
    {"op": "push", "sid": "s", "session": V("live"), "checkpoint": V("cp")},
    {"op": "set", "sid": "s", "session": V("live"), "key": "preview_cache",
     "value": D(matched_rgb=A("uint8", (2, 2, 3), fill=19), preview_cache_revision="current-revision")},
    *[{"op": "set", "sid": "s", "session": V("live"), "key": k, "value": v} for k, v in selection_fields(True, 3, 1)],
    {"op": "snap_sel", "session": V("live"), "label": "selection_point_toggle", "as": "sel"},
    *[{"op": "set", "sid": "s", "session": V("live"), "key": k, "value": v} for k, v in selection_fields(False, 4, 1)],
    {"op": "push", "sid": "s", "session": V("live"), "checkpoint": V("sel")},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "undo"},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "undo"},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "undo"},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "redo"},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "redo"},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "redo"},
    {"op": "counts", "session": V("live")},
    {"op": "counts", "session": None},
    {"op": "counts", "session": D()},
    {"op": "counts", "session": D(replacement_undo_stack=L(1, D(), "x"), replacement_redo_stack="abc")},
)

case(
    "history_restore_rules",
    {"op": "session", "sid": "s"},
    {"op": "get", "sid": "s", "as": "live"},
    {"op": "set", "sid": "s", "session": V("live"), "key": "editor_selection_revision", "value": 7},
    {"op": "set", "sid": "s", "session": V("live"), "key": "selected_region_masks", "value": L(1)},
    {"op": "set", "sid": "s", "session": V("live"), "key": "merge_map",
     "value": D(("__proto__", "x"), ("10", "a"), ("2", "b"), ("z", "c"), ("toString", "d"))},
    {"op": "restore_cp", "sid": "s", "session": V("live"), "checkpoint": D(session_fields=D(
        editor_selection_revision=20, editor_selection_mask=A("bool", (2, 2), fill=True),
        merge_map=D(("__proto__", "y"), ("constructor", "q"), ("10", "a")), recipe_overrides=L(D(region_id="r")),
        gradient_groups=T(L(1), L(2)), free_color_set=S("ab"), merge_extra=1))},
    {"op": "mutate", "target": V("live", "recipe_overrides"), "key": 0, "value": 1},
    {"op": "restore_cp", "sid": "s", "session": V("live"), "checkpoint": D(kind="selection", session_fields=D(
        editor_selection_mask=A("bool", (2, 2), fill=False), editor_selection_revision="abc",
        replacement_regions=L(D(z=1))))},
    {"op": "restore_cp", "sid": "s", "session": V("live"), "checkpoint": D(session_fields=None)},
    {"op": "restore_cp", "sid": "s", "session": V("live"), "checkpoint": D(session_fields=D(
        editor_selection_mask=A("uint8", (2, 2), [0, 2, 0, 0]), editor_selection_revision=-3)), "preserve": True},
    {"op": "restore_cp", "sid": "s", "session": V("live"), "checkpoint": D(session_fields=D(
        editor_selection_mask=A("uint8", (2, 2), [0, 2, 0, 0]), editor_selection_revision=-3))},
    {"op": "restore_cp", "sid": "s", "session": V("live"), "checkpoint": D(
        preview_cache_ref=D(("schema", "preview_cache_artifact_v1"), ("manifest_revision", 2),
                            ("fields", D(a=D(path="x", nbytes=3))), ("metadata", D(k=L(1)))),
        preview_cache_arrays=D(ignored=1))},
    {"op": "restore_cp", "sid": "s", "session": V("live"), "checkpoint": D(
        preview_cache_ref=D(schema="other"), preview_cache_arrays=D(arr=A("int8", (2,), [1, -1]), n=L(1)))},
    {"op": "restore_cp", "sid": "s", "session": V("live"), "checkpoint": D(preview_cache_arrays=L(1))},
    {"op": "restore_cp", "sid": "s", "session": V("live"), "checkpoint": D(
        preview_cache_ref=D(("schema", "preview_cache_artifact_v1"), ("manifest_revision", "bad")))},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "undo"},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "redo"},
    {"op": "set", "sid": "s", "session": V("live"), "key": "replacement_undo_stack", "value": L("x", 3)},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "undo"},
    {"op": "snap", "session": V("live"), "label": 5, "fields": ["merge_map", "absent"], "kind": "selection",
     "include_cache": True},
    {"op": "snap", "session": V("live"), "label": "x", "include_cache": False},
    {"op": "set", "sid": "s", "session": V("live"), "key": "preview_cache", "value": L(1)},
    {"op": "snap", "session": V("live"), "label": "x", "fields": []},
    {"op": "clear_history", "sid": "new"},
)

case(
    "history_limits",
    {"op": "session", "sid": "s"},
    {"op": "get", "sid": "s", "as": "live"},
    {"op": "environ", "name": "LUMINA_REPLACEMENT_HISTORY_MAX_DEPTH", "value": "3"},
    *[step for i in range(5) for step in (
        {"op": "set", "sid": "s", "session": V("live"), "key": "global_replacement_base_matched_rgb",
         "value": A("uint8", (i + 1,), fill=i)},
        {"op": "snap", "session": V("live"), "label": f"step{i}", "as": f"cp{i}"},
        {"op": "push", "sid": "s", "session": V("live"), "checkpoint": V(f"cp{i}")},
    )],
    {"op": "counts", "session": V("live")},
    {"op": "environ", "name": "LUMINA_REPLACEMENT_HISTORY_MAX_DEPTH", "value": "1"},
    {"op": "restore", "sid": "s", "session": V("live"), "action": "undo"},
    {"op": "environ", "name": "LUMINA_REPLACEMENT_HISTORY_MAX_DEPTH", "value": None},
    {"op": "environ", "name": "LUMINA_REPLACEMENT_HISTORY_MAX_BYTES", "value": "6"},
    *[step for i in range(5, 9) for step in (
        {"op": "set", "sid": "s", "session": V("live"), "key": "global_replacement_base_matched_rgb",
         "value": A("uint8", (i - 3,), fill=i)},
        {"op": "snap", "session": V("live"), "label": f"step{i}", "as": f"cp{i}"},
        {"op": "push", "sid": "s", "session": V("live"), "checkpoint": V(f"cp{i}")},
    )],
    {"op": "environ", "name": "LUMINA_REPLACEMENT_HISTORY_MAX_BYTES", "value": "1"},
    {"op": "push", "sid": "s", "session": V("live"), "checkpoint": D(label="big", artifact_nbytes=10)},
    *[step for depth, size in [("0", "-3"), ("x", "1e3"), ("-2", ""), ("2.0", " 9 "), ("21", "abc")]
      for step in (
          {"op": "environ", "name": "LUMINA_REPLACEMENT_HISTORY_MAX_DEPTH", "value": depth},
          {"op": "environ", "name": "LUMINA_REPLACEMENT_HISTORY_MAX_BYTES", "value": size},
          {"op": "push", "sid": "s", "session": V("live"), "checkpoint": D(label=f"{depth}/{size}", artifact_nbytes=4)},
          {"op": "counts", "session": V("live")},
      )],
    {"op": "environ", "name": "LUMINA_REPLACEMENT_HISTORY_MAX_DEPTH", "value": None},
    {"op": "environ", "name": "LUMINA_REPLACEMENT_HISTORY_MAX_BYTES", "value": "10"},
    {"op": "set", "sid": "s", "session": V("live"), "key": "replacement_undo_stack", "value": L()},
    *[{"op": "push", "sid": "s", "session": V("live"), "checkpoint": cp} for cp in [
        D(label="a", artifact_nbytes="abc", session_fields_nbytes=100),
        D(label="b", artifact_nbytes=None, session_fields_nbytes="3"),
        D(label="c", artifact_nbytes=4.9, session_fields_nbytes=L(1)),
        D(label="d", artifact_nbytes=True),
        D(label="e", artifact_nbytes=6),
    ]],
    {"op": "environ", "name": "LUMINA_REPLACEMENT_HISTORY_MAX_BYTES", "value": None},
    {"op": "set", "sid": "s", "session": V("live"), "key": "replacement_undo_stack", "value": L()},
    {"op": "set", "sid": "s", "session": V("live"), "key": "big_fields", "value": D(
        a=A("int64", (3,)), b=L(A("uint8", (5,)), T(A("bool", (2,)), S("x"))), c=S(1, 2), d=M((1, A("int16", (2,)))))},
    {"op": "snap", "session": V("live"), "label": "count", "fields": ["big_fields", "absent"]},
)

case(
    "history_artifact_counting",
    {"op": "session", "sid": "s"},
    {"op": "let", "value": A("uint8", (2, 2, 3)), "as": "rgb"},
    {"op": "externalize", "sid": "s", "cache": D(matched_rgb=V("rgb"), original_matched_rgb=V("rgb"),
                                                 mask_solid=A("bool", (2, 2), fill=True)), "as": "ref"},
    {"op": "put", "sid": "s", "key": "preview_cache", "value": V("ref")},
    {"op": "get", "sid": "s", "as": "live"},
    {"op": "snap", "session": V("live"), "label": "a", "as": "cp"},
    {"op": "push", "sid": "s", "session": V("live"), "checkpoint": V("cp")},
    {"op": "push", "sid": "s", "session": V("live"), "checkpoint": D(
        label="odd", artifact_paths=L("x", 3, "", None), preview_cache_ref=D(
            ("schema", "preview_cache_artifact_v1"), ("fields", D(a=D(path="y", nbytes="bad"), b=L(1), c=D(path=4)))))},
    {"op": "push", "sid": "s", "session": V("live"), "checkpoint": D(label="odd2", artifact_paths=None,
                                                                      preview_cache_ref=None)},
    {"op": "collect", "session": V("live")},
    {"op": "collect", "session": None},
    {"op": "close", "sid": "s"},
)

# ---- preview resources
RAW_EXTENSIONS = sorted(image_io.RAW_EXTENSIONS)
case(
    "resource_context_and_names",
    *[{"op": "context", "value": v} for v in ["colorchecker", " ColorChecker\t", "", None, "other", "COLORCHECKERX"]],
    *[{"op": "filename_hint", "name": n, "type": t, "source_path": "dir/source-file.tmp", "source_type": s}
      for n, t, s in [
          ("chart.png", "image/png", "standard"), ("chart", "image/png", "standard"),
          ("chart", "application/octet-stream", "standard"), ("chart", "", "standard"), ("", "image/jpeg", "standard"),
          ("", "", "standard"), ("", "", "raw"), ("chart.CR2", "", "raw"), ("chart.JPEG", "", "standard"),
          ("photo.cr2", "image/png", "standard"), ("photo.xyz", "image/webp", "standard"),
          ("photo.xyz", "IMAGE/PNG; charset=binary", "standard"), (" chart ", "image/heic-sequence", "standard"),
          ("photo.xyz", "text/plain", "standard"), ("a.b.tiff", "", "standard"), (".hidden", "image/tiff", "standard"),
          ("dir/name.raw", "", "standard"), ("chart.", "image/png", "standard"), ("x.TIF", "image/x-tiff", "standard"),
      ]],
)
case(
    "resource_upload",
    {"op": "upload", "name": "chart.png", "type": "image/png", "data": B(b"chart-bytes"), "context": "colorchecker",
     "as": "up"},
    {"op": "calls"},
    {"op": "stub", "shape": [8, 12], "source_type": "raw"},
    {"op": "upload", "name": "chart", "type": "application/octet-stream", "data": B(b"x"), "context": " ColorChecker "},
    {"op": "upload", "name": "chart", "type": "", "data": B(b""), "context": "colorchecker"},
    {"op": "calls"},
    {"op": "upload", "name": "chart.png", "type": "image/png", "data": B(b"x"), "context": "nope"},
    {"op": "stub", "decode": "calibration"},
    {"op": "upload", "name": "chart.tiff", "type": "image/tiff", "data": B(b"x"), "context": "colorchecker"},
    {"op": "stub", "decode": "unavailable"},
    {"op": "upload", "name": "chart.png", "type": "image/png", "data": B(b"x"), "context": "colorchecker"},
    {"op": "stub", "decode": "oserror"},
    {"op": "upload", "name": "chart.png", "type": "image/png", "data": B(b"x"), "context": "colorchecker"},
    {"op": "stub", "encode": "fail"},
    {"op": "upload", "name": "chart.png", "type": "image/png", "data": B(b"x"), "context": "colorchecker"},
    {"op": "calls"},
    {"op": "stub"},
    {"op": "registry", "fail": "path"},
    {"op": "upload", "name": "chart.png", "type": "image/png", "data": B(b"x"), "context": "colorchecker"},
    {"op": "registry", "fail": "bytes:1"},
    {"op": "upload", "name": "chart.png", "type": "image/png", "data": B(b"x"), "context": "colorchecker"},
    {"op": "calls"},
)
case(
    "resource_artifact_preview",
    {"op": "file", "owner": "cc:1", "filename": "src.png", "data": B(b"source"), "public": False,
     "purpose": COLORCHECKER_SOURCE_PURPOSE, "ttl": 600, "as": "src"},
    {"op": "artifact_preview", "context": "colorchecker", "resource_id": V("src"), "as": "p1"},
    {"op": "calls"},
    {"op": "artifact_preview", "context": "other", "resource_id": V("src")},
    {"op": "artifact_preview", "context": "colorchecker", "resource_id": "unknown"},
    {"op": "artifact_preview", "context": "colorchecker", "resource_id": ""},
    {"op": "stub", "decode": "calibration"},
    {"op": "artifact_preview", "context": "colorchecker", "resource_id": V("src")},
    {"op": "stub", "decode": "unavailable"},
    {"op": "artifact_preview", "context": "colorchecker", "resource_id": V("src")},
    {"op": "stub"},
    {"op": "file", "owner": "cc:2", "filename": "pub.png", "data": B(b"source"), "public": True,
     "purpose": COLORCHECKER_SOURCE_PURPOSE, "as": "pubsrc"},
    {"op": "artifact_preview", "context": "colorchecker", "resource_id": V("pubsrc")},
    *[step for mode, purpose, public, name in [
        ("RGB", COLORCHECKER_FULL_PURPOSE, False, "rgb"), ("RGBA", COLORCHECKER_FULL_PENDING_PURPOSE, False, "rgba"),
        ("L", COLORCHECKER_FULL_PURPOSE, False, "gray"), ("RGB", COLORCHECKER_FULL_PURPOSE, True, "public"),
        ("RGB", "bounded_preview", False, "other"), ("RGB", None, False, "none")]
      for step in (
          {"op": "file", "owner": f"full:{name}", "filename": f"{name}.png", "data": B(png(mode, 3, 2)),
           "public": public, "purpose": purpose, "ttl": 600, "as": name},
          {"op": "artifact_preview", "context": "colorchecker", "resource_id": V(name)},
          {"op": "calls"},
      )],
    {"op": "file", "owner": "full:bad", "filename": "bad.png", "data": B(b"not a png"), "public": False,
     "purpose": COLORCHECKER_FULL_PURPOSE, "ttl": 600, "as": "bad"},
    {"op": "artifact_preview", "context": "colorchecker", "resource_id": V("bad")},
    {"op": "advance", "seconds": 601},
    {"op": "artifact_preview", "context": "colorchecker", "resource_id": V("rgb")},
    {"op": "artifact_preview", "context": "colorchecker", "resource_id": V("src")},
)
case(
    "resource_public_previews",
    {"op": "preview_bytes", "data": B(png("RGB", 5, 4)), "filename": "p.png", "owner": "own", "role": "source",
     "as": "p1"},
    {"op": "preview_bytes", "data": B(b"garbage"), "filename": "g.jpg", "owner": "own", "role": "calibrated",
     "as": "p2"},
    {"op": "preview_bytes", "data": B(png("RGBA", 2, 7)), "filename": "w.png", "owner": "own", "role": None,
     "ttl": 30, "as": "p3"},
    {"op": "preview_bytes", "data": B(b"x"), "filename": "noext", "owner": None, "as": "p4"},
    {"op": "preview_bytes", "data": B(b"x"), "filename": "other.png", "owner": "other", "role": "warp", "as": "p5"},
    {"op": "file", "owner": "own", "filename": "private.png", "data": B(png("RGB", 1, 1)), "public": False,
     "purpose": "bounded_preview", "as": "priv"},
    {"op": "file", "owner": "own", "filename": "public-other.png", "data": B(png("RGB", 1, 1)), "public": True,
     "purpose": "something", "as": "puboth"},
    *[{"op": op, "preview_id": pid, "owner": owner, "role": role}
      for op in ("validate_public", "snapshot_public")
      for pid, owner, role in [
          (V("p1"), "own", "source"), (V("p1"), None, None), (V("p1"), "own", None), (V("p1"), "own", "warp"),
          (V("p1"), "x", "source"), (V("p2"), "own", "calibrated"), (V("p3"), "own", None), (V("p4"), None, None),
          (V("priv"), None, None), (V("puboth"), None, None), ("", None, None), ("missing", None, None)]],
    {"op": "advance", "seconds": 31},
    {"op": "validate_public", "preview_id": V("p3"), "owner": "own", "role": None},
    {"op": "cleanup_owner", "owner": ""},
    {"op": "cleanup_owner", "owner": None},
    {"op": "cleanup_owner", "owner": "own"},
    {"op": "resolve", "id": V("p5")},
    {"op": "cleanup_owner", "owner": "other"},
)

# ---------------------------------------------------------------- write

if WORK.exists():
    shutil.rmtree(WORK)
OUT.mkdir(parents=True, exist_ok=True)
# Without indentation: the file is large, and nobody reads it by eye.
(OUT / "cases.json").write_text(json.dumps({
    "raw_extensions": RAW_EXTENSIONS,
    "waiting_short_write": WAITING_SHORT_WRITE,
    "cases": cases,
}, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n", encoding="utf-8")
write_manifest(OUT, source="tools/oracle/gen_converter_state.py (formulas in the script)", license="AGPL-3.0-only")
print(f"{len(cases)} cases, {sum(len(c['steps']) for c in cases)} steps")
