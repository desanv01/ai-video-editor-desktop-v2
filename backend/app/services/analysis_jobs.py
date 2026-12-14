"""Own one native analysis task per video and persist its observable lifecycle."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime, timezone
import logging
from time import monotonic
from typing import Any, Coroutine, TypeVar

from desktop_native.jobs import ACTIVE_JOB_STATUSES, DurableJobStore
from services.job_adapter import analysis_failure
from services import progress

logger = logging.getLogger(__name__)
_Result = TypeVar("_Result")


def analysis_error(error: object) -> str:
    """Return a user-facing message without copying provider details or paths."""
    return analysis_failure(error).message


def snapshot_analysis_progress(video_id: str) -> dict[str, Any]:
    current = progress.get_progress(video_id)
    failures = {
        step: {**failure, "error": analysis_error(failure.get("error"))}
        for step, failure in current.get("steps_failed", {}).items()
    }
    return {
        **current,
        "error": analysis_error(current["error"]) if current.get("error") else None,
        "steps_failed": failures,
        "steps_timing": {
            step: failures.get(step, timing) for step, timing in current.get("steps_timing", {}).items()
        },
    }


async def _owned_call(operation: Coroutine[Any, Any, _Result]) -> _Result:
    """Finish an in-flight lifecycle write and publish ownership after client disconnect."""
    task = asyncio.create_task(operation)
    cancelled = False
    while not task.done():
        try:
            await asyncio.shield(task)
        except asyncio.CancelledError:
            cancelled = True
    result = task.result()
    if cancelled:
        raise asyncio.CancelledError
    return result


@dataclass
class _Attempt:
    supervisor: asyncio.Task | None = None
    worker: asyncio.Task | None = None
    stop_state: str | None = None

    def stop(self, state: str) -> None:
        if self.stop_state is None:
            self.stop_state = state
            if self.worker is not None and not self.worker.done():
                self.worker.cancel()


class NativeAnalysisJobs:
    def __init__(self, store: DurableJobStore, owner: str):
        self._store = store
        self._owner = owner
        self._active: dict[str, _Attempt] = {}
        self._lock = asyncio.Lock()
        self._closed = False

    async def _latest(self, video_id: str) -> dict | None:
        job = await asyncio.to_thread(self._store.latest_analysis, video_id)
        if (job and job["status"] in ACTIVE_JOB_STATUSES
                and job["owner"] == self._owner and video_id not in self._active):
            await asyncio.to_thread(self._store.finish_analysis, job["job_id"], self._owner, "interrupted")
            job = await asyncio.to_thread(self._store.latest_analysis, video_id)
        return job

    async def latest(self, video_id: str) -> dict | None:
        async with self._lock:
            return await self._latest(video_id)

    async def start(self, video_id: str, *, resume: bool) -> tuple[str, dict | None]:
        async def enqueue():
            async with self._lock:
                if self._closed:
                    return "unavailable", None
                await self._latest(video_id)
                disposition, job = await asyncio.to_thread(
                    self._store.queue_analysis, video_id, self._owner, resume=resume,
                )
                if disposition == "processing":
                    progress.cleanup_progress(video_id)
                    attempt = _Attempt()
                    self._active[video_id] = attempt
                    attempt.supervisor = asyncio.create_task(self._supervise(video_id, job, attempt, resume=resume))
                return disposition, job

        return await _owned_call(enqueue())

    async def cancel(self, video_id: str) -> dict | None:
        async def request():
            async with self._lock:
                attempt = self._active.get(video_id)
                if self._closed or attempt is None:
                    return None
                job = await asyncio.to_thread(self._store.request_analysis_cancel, video_id, self._owner)
                if job is not None:
                    attempt.stop("cancelled")
                return job

        return await _owned_call(request())

    async def shutdown(self) -> None:
        async with self._lock:
            self._closed = True
            attempts = list(self._active.values())
            for attempt in attempts:
                attempt.stop("interrupted")
        await asyncio.gather(*(attempt.supervisor for attempt in attempts))

    async def _run(self, video_id: str, job: dict, *, resume: bool) -> dict:
        from agents.orchestrator import run_processing_pipeline
        from db.database import async_session
        from rag.vector_store import rag_service
        from services.app_settings import load_and_apply_persisted_ai_settings

        progress.bind_analysis(video_id)

        async def checkpoint(step: str, data: dict | None = None) -> None:
            await _owned_call(asyncio.to_thread(
                self._store.update_analysis,
                job["job_id"], self._owner,
                progress=snapshot_analysis_progress(video_id), checkpoint=(step, data),
            ))

        async with async_session() as db:
            await load_and_apply_persisted_ai_settings(db)
            await db.commit()
            try:
                await asyncio.wait_for(rag_service.ensure_collection(), timeout=60)
            except Exception as exc:
                # Retrieval is optional. Speech and manual review remain usable
                # if the index is offline. The embedding step reports the skip.
                logger.warning("Search collection unavailable (%s)", type(exc).__name__)
            result = await run_processing_pipeline(
                video_id, db,
                checkpoints=job["result"]["checkpoints"] if resume else None,
                save_checkpoint=checkpoint,
            )
            await db.commit()
            return result

    async def _heartbeat(self, video_id: str, job_id: str, finished: asyncio.Event) -> None:
        while not finished.is_set():
            try:
                await asyncio.wait_for(finished.wait(), timeout=2.0)
            except asyncio.TimeoutError:
                try:
                    await asyncio.to_thread(
                        self._store.update_analysis, job_id, self._owner,
                        progress=snapshot_analysis_progress(video_id),
                    )
                except Exception as exc:
                    logger.warning("Analysis heartbeat for %s could not persist (%s)", job_id, type(exc).__name__)

    async def _supervise(self, video_id: str, job: dict, attempt: _Attempt, *, resume: bool) -> None:
        job_id = job["job_id"]
        error = None
        state = "failed"
        finished = asyncio.Event()
        heartbeat = None
        processing_timing = None
        try:
            if not attempt.stop_state:
                await asyncio.to_thread(self._store.update_analysis, job_id, self._owner, running=True)
            if not attempt.stop_state:
                heartbeat = asyncio.create_task(self._heartbeat(video_id, job_id, finished))
                started_at = datetime.now(timezone.utc)
                started = monotonic()
                attempt.worker = asyncio.create_task(self._run(video_id, job, resume=resume))
                result = await attempt.worker
                if result.get("status") == "awaiting_review":
                    state = "completed"
                    if not result.get("review_required"):
                        processing_timing = {
                            "started_at": started_at.isoformat(),
                            "ended_at": datetime.now(timezone.utc).isoformat(),
                            "total_seconds": monotonic() - started,
                        }
                else:
                    error = analysis_error(result.get("error"))
        except asyncio.CancelledError:
            state = "interrupted"
        except Exception as exc:
            error = analysis_error(exc)
            logger.warning("Analysis attempt %s failed (%s)", job_id, type(exc).__name__)
        finally:
            finished.set()
            try:
                if heartbeat is not None:
                    await heartbeat
                await asyncio.to_thread(
                    self._store.finish_analysis, job_id, self._owner, attempt.stop_state or state,
                    progress=snapshot_analysis_progress(video_id), error=error,
                    processing_timing=processing_timing,
                )
            except Exception as exc:
                logger.error("Analysis attempt %s could not persist its terminal state (%s)", job_id, type(exc).__name__)
            finally:
                if self._active.get(video_id) is attempt:
                    self._active.pop(video_id)
                    progress.cleanup_progress(video_id)
