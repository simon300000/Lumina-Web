"""Shows the original response when a worker raises MemoryError.

pybind11 turns std::bad_alloc into MemoryError. The vectorizer route only handles ValueError, TypeError,
KeyError, OSError and RuntimeError (cv::Exception becomes RuntimeError). This raises the error in a real
worker process of the complete original app, with and without X-Lumina-Async. The shape of the normal
failure (RuntimeError) is shown for comparison.
"""
from __future__ import annotations


def fail_memory(path: str, params: dict) -> dict:
    raise MemoryError("std::bad_alloc")


def fail_runtime(path: str, params: dict) -> dict:
    raise RuntimeError("OpenCV: Insufficient memory")


def main() -> None:
    from fastapi.testclient import TestClient

    import api.routers.vectorizer as vectorizer
    from api.app import create_app

    with TestClient(create_app(), raise_server_exceptions=False, base_url="http://127.0.0.1") as client:
        for worker in (fail_runtime, fail_memory):
            vectorizer.worker_vectorize = worker
            for headers in ({}, {"X-Lumina-Async": "1"}):
                r = client.post("/api/vectorize", files={"image": ("a.png", b"x", "image/png")}, headers=headers)
                print("RESULT", worker.__name__, headers, r.status_code, r.headers.get("content-type"), r.text[:200])


if __name__ == "__main__":
    main()
