"""Shows what the original app does when the caller of a worker task goes away.

Uses the real WorkerPoolManager and AsyncJobMiddleware. ``task`` writes one file when it starts and
one when it ends, so the files show whether the calculation continued:

* pool.submit cancelled while the task runs, and while it is still waiting for the only worker
* DELETE /api/jobs/<id>, which the frontend sends when the user cancels a request with a job ID
"""
from __future__ import annotations

import asyncio
import sys
import time
from pathlib import Path

from oracle_common import DATA

MARKS = DATA / "cancel"


def task(name: str, seconds: float) -> str:
    (MARKS / f"{name}-started").write_text("")
    time.sleep(seconds)
    (MARKS / f"{name}-finished").write_text("")
    return name


def state(name: str) -> str:
    return f"started={(MARKS / f'{name}-started').exists()} finished={(MARKS / f'{name}-finished').exists()}"


async def until(path: Path, seconds: float = 30) -> None:
    end = time.monotonic() + seconds
    while not path.exists() and time.monotonic() < end:
        await asyncio.sleep(0.05)
    assert path.exists(), path


async def main() -> None:
    import httpx
    from fastapi import FastAPI
    from api.async_jobs import AsyncJobMiddleware
    from api.worker_pool import WorkerPoolManager

    MARKS.mkdir(parents=True, exist_ok=True)
    for old in MARKS.iterdir():
        old.unlink()
    pool = WorkerPoolManager(max_workers=1)
    pool.start()
    try:
        running = asyncio.create_task(pool.submit(task, "running", 2.0))
        await until(MARKS / "running-started")
        waiting = asyncio.create_task(pool.submit(task, "waiting", 0.1))
        await asyncio.sleep(0.3)
        for job in (waiting, running):
            job.cancel()
        print("submit:", [type(r).__name__ for r in await asyncio.gather(waiting, running, return_exceptions=True)])
        await pool.submit(task, "next", 0.1)
        print("cancelled while running:", state("running"))
        print("cancelled while waiting:", state("waiting"))

        app = FastAPI()
        cleaned: list[str] = []

        @app.post("/run")
        async def run() -> dict:
            try:
                return {"name": await pool.submit(task, "job", 2.0)}
            finally:
                cleaned.append("route finally")

        wrapped = AsyncJobMiddleware(app, inline_wait=0.2)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=wrapped), base_url="http://t") as client:
            pending = await client.post("/run", headers={"X-Lumina-Async": "1"})
            job_id = pending.headers["X-Lumina-Job"]
            await until(MARKS / "job-started")
            cancelled = await client.delete(f"/api/jobs/{job_id}")
            await asyncio.sleep(0.3)
            print("job:", pending.status_code, cancelled.status_code, cancelled.json(), cleaned,
                  "right after DELETE:", state("job"))
            await pool.submit(task, "last", 0.1)
            print("job after DELETE, once the worker is free:", state("job"))
            print("GET after DELETE:", (await client.get(f"/api/jobs/{job_id}")).status_code)
    finally:
        pool.shutdown(wait=True)


if __name__ == "__main__":
    asyncio.run(main())
    sys.exit(0)
