"""Durable single-machine jobs/status/events backed by the native SQLite DB."""

from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


ACTIVE_JOB_STATUSES = frozenset({"queued", "running", "cancel_requested"})
TERMINAL_JOB_STATUSES = frozenset({"completed", "failed", "cancelled", "interrupted"})
ANALYSIS_KIND = "analysis"
ANALYSIS_VIDEO_STATUSES = frozenset({"PROCESSING", "TRANSCRIBING", "ANALYZING", "PLANNING"})
ANALYSIS_TERMINAL_ERRORS = {
    "interrupted": "Processing was interrupted. Your video and course materials are safe. Resume or retry processing.",
    "cancelled": "Processing was cancelled. Your video and course materials are safe.",
    "failed": "Processing could not finish. Review the failed stage and retry processing.",
}
_ANALYSIS_SELECT = (
    "SELECT j.*, a.video_id, a.project_id, a.attempt, a.owner "
    "FROM desktop_analysis_attempts a JOIN desktop_jobs j ON a.job_id = j.job_id "
)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _json(value: Any) -> str:
    return json.dumps(value if value is not None else {}, sort_keys=True, separators=(",", ":"))


class DurableJobStore:
    """A small SQLite queue suitable for one native engine process.

    Each operation opens its own connection, uses a bounded busy timeout and
    commits state and event records in one transaction.  This lets API calls,
    background workers and a restart recovery pass safely share the database.
    """

    def __init__(self, database_path: str | Path):
        self.database_path = Path(database_path).resolve(strict=False)
        self.database_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._ensure_schema()

    def _connect(self) -> sqlite3.Connection:
        connection = sqlite3.connect(self.database_path, timeout=30, isolation_level=None)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("PRAGMA synchronous=FULL")
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute("PRAGMA busy_timeout=30000")
        return connection

    @contextmanager
    def _session(self):  # type: ignore[no-untyped-def]
        connection = self._connect()
        try:
            yield connection
        finally:
            connection.close()

    def _ensure_schema(self) -> None:
        with self._session() as connection:
            connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS desktop_jobs (
                    job_id TEXT PRIMARY KEY,
                    kind TEXT NOT NULL,
                    status TEXT NOT NULL,
                    payload_json TEXT NOT NULL DEFAULT '{}',
                    result_json TEXT,
                    error TEXT,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS desktop_job_events (
                    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
                    job_id TEXT NOT NULL REFERENCES desktop_jobs(job_id) ON DELETE CASCADE,
                    event_type TEXT NOT NULL,
                    payload_json TEXT NOT NULL DEFAULT '{}',
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS ix_desktop_job_events_job_id
                    ON desktop_job_events(job_id, event_id);
                CREATE TABLE IF NOT EXISTS desktop_analysis_attempts (
                    job_id TEXT PRIMARY KEY REFERENCES desktop_jobs(job_id) ON DELETE CASCADE,
                    video_id TEXT NOT NULL,
                    project_id TEXT,
                    attempt INTEGER NOT NULL,
                    owner TEXT,
                    UNIQUE(video_id, attempt)
                );
                """
            )

    @staticmethod
    def _row(row: sqlite3.Row | None) -> dict[str, Any] | None:
        if row is None:
            return None
        result = dict(row)
        for key in ("payload_json", "result_json"):
            raw = result.get(key)
            result[key.removesuffix("_json")] = json.loads(raw) if raw else None
            del result[key]
        return result

    def create_job(
        self,
        kind: str,
        payload: dict[str, Any] | None = None,
        *,
        job_id: str | None = None,
    ) -> dict[str, Any]:
        job_id = job_id or str(uuid.uuid4())
        now = _now()
        with self._lock, self._session() as connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                "INSERT INTO desktop_jobs "
                "(job_id, kind, status, payload_json, created_at, updated_at) "
                "VALUES (?, ?, 'queued', ?, ?, ?)",
                (job_id, kind, _json(payload), now, now),
            )
            connection.execute(
                "INSERT INTO desktop_job_events (job_id, event_type, payload_json, created_at) "
                "VALUES (?, 'created', ?, ?)",
                (job_id, _json(payload), now),
            )
            connection.commit()
        return self.get_job(job_id)  # type: ignore[return-value]

    def update_job(
        self,
        job_id: str,
        status: str,
        *,
        result: dict[str, Any] | None = None,
        error: str | None = None,
        event_type: str = "status",
        event_payload: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        now = _now()
        with self._lock, self._session() as connection:
            connection.execute("BEGIN IMMEDIATE")
            exists = connection.execute(
                "SELECT 1 FROM desktop_jobs WHERE job_id = ? "
                "AND job_id NOT IN (SELECT job_id FROM desktop_analysis_attempts)", (job_id,)
            ).fetchone()
            if exists is None:
                connection.rollback()
                raise KeyError(f"Unknown native job: {job_id}")
            connection.execute(
                "UPDATE desktop_jobs SET status = ?, result_json = ?, error = ?, updated_at = ? "
                "WHERE job_id = ?",
                (status, _json(result) if result is not None else None, error, now, job_id),
            )
            payload = dict(event_payload or {})
            payload.setdefault("status", status)
            if error:
                payload.setdefault("error", error)
            connection.execute(
                "INSERT INTO desktop_job_events (job_id, event_type, payload_json, created_at) "
                "VALUES (?, ?, ?, ?)",
                (job_id, event_type, _json(payload), now),
            )
            connection.commit()
        return self.get_job(job_id)  # type: ignore[return-value]

    def append_event(
        self, job_id: str, event_type: str, payload: dict[str, Any] | None = None
    ) -> dict[str, Any]:
        now = _now()
        with self._lock, self._session() as connection:
            connection.execute("BEGIN IMMEDIATE")
            if connection.execute(
                "SELECT 1 FROM desktop_jobs WHERE job_id = ? "
                "AND job_id NOT IN (SELECT job_id FROM desktop_analysis_attempts)", (job_id,)
            ).fetchone() is None:
                connection.rollback()
                raise KeyError(f"Unknown native job: {job_id}")
            cursor = connection.execute(
                "INSERT INTO desktop_job_events (job_id, event_type, payload_json, created_at) "
                "VALUES (?, ?, ?, ?)",
                (job_id, event_type, _json(payload), now),
            )
            connection.commit()
            event_id = cursor.lastrowid
        return {
            "eventId": event_id,
            "jobId": job_id,
            "eventType": event_type,
            "payload": payload or {},
            "createdAt": now,
        }

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._session() as connection:
            return self._row(
                connection.execute(
                    "SELECT * FROM desktop_jobs WHERE job_id = ?", (job_id,)
                ).fetchone()
            )

    def list_jobs(self, *, status: str | None = None, limit: int = 100) -> list[dict[str, Any]]:
        limit = max(1, min(int(limit), 500))
        with self._session() as connection:
            if status:
                rows = connection.execute(
                    "SELECT * FROM desktop_jobs WHERE status = ? "
                    "ORDER BY updated_at DESC LIMIT ?",
                    (status, limit),
                ).fetchall()
            else:
                rows = connection.execute(
                    "SELECT * FROM desktop_jobs ORDER BY updated_at DESC LIMIT ?", (limit,)
                ).fetchall()
        return [self._row(row) for row in rows if row is not None]  # type: ignore[list-item]

    def list_events(self, job_id: str, *, after_event_id: int = 0) -> list[dict[str, Any]]:
        with self._session() as connection:
            rows = connection.execute(
                "SELECT event_id, job_id, event_type, payload_json, created_at "
                "FROM desktop_job_events WHERE job_id = ? AND event_id > ? ORDER BY event_id",
                (job_id, after_event_id),
            ).fetchall()
        return [
            {
                "eventId": row["event_id"],
                "jobId": row["job_id"],
                "eventType": row["event_type"],
                "payload": json.loads(row["payload_json"] or "{}"),
                "createdAt": row["created_at"],
            }
            for row in rows
        ]

    def recover_inflight(self) -> int:
        """Mark jobs interrupted by process termination and append events."""
        now = _now()
        with self._lock, self._session() as connection:
            connection.execute("BEGIN IMMEDIATE")
            analysis_count = self._recover_analysis(connection)
            rows = connection.execute(
                "SELECT job_id FROM desktop_jobs WHERE status IN ('queued', 'running', 'cancel_requested') "
                "AND job_id NOT IN (SELECT job_id FROM desktop_analysis_attempts)"
            ).fetchall()
            for row in rows:
                job_id = row["job_id"]
                connection.execute(
                    "UPDATE desktop_jobs SET status = 'interrupted', error = ?, updated_at = ? "
                    "WHERE job_id = ?",
                    ("Native engine stopped before the job reached a terminal state.", now, job_id),
                )
                connection.execute(
                    "INSERT INTO desktop_job_events (job_id, event_type, payload_json, created_at) "
                    "VALUES (?, 'recovered', ?, ?)",
                    (job_id, _json({"status": "interrupted"}), now),
                )
            connection.commit()
        return analysis_count + len(rows)

    @staticmethod
    def _event(connection, job_id: str, event_type: str, payload: dict, now: str) -> None:
        connection.execute(
            "INSERT INTO desktop_job_events (job_id, event_type, payload_json, created_at) "
            "VALUES (?, ?, ?, ?)",
            (job_id, event_type, _json(payload), now),
        )

    @staticmethod
    def _analysis_row(connection, video_id: str) -> sqlite3.Row | None:
        return connection.execute(
            _ANALYSIS_SELECT + "WHERE a.video_id = ? ORDER BY a.attempt DESC LIMIT 1", (video_id,)
        ).fetchone()

    def latest_analysis(self, video_id: str) -> dict[str, Any] | None:
        with self._session() as connection:
            return self._row(self._analysis_row(connection, video_id))

    def _insert_analysis(
        self, connection, video: sqlite3.Row, previous: sqlite3.Row | None,
        *, owner: str | None, resume: bool,
    ) -> str:
        job_id = str(uuid.uuid4())
        now = _now()
        state = "queued" if owner else "interrupted"
        attempt = previous["attempt"] + 1 if previous else 1
        checkpoints = json.loads(previous["result_json"] or "{}").get("checkpoints", {}) if previous and resume else {}
        payload = {"video_id": video["id"], "project_id": video["project_id"], "attempt": attempt}
        result = {"checkpoints": checkpoints}
        if previous and resume:
            result["resumed_from_attempt_id"] = previous["job_id"]
        if not owner:
            result["completed_at"] = now
            result["progress"] = {"current_step": video["status"].lower()}
        connection.execute(
            "INSERT INTO desktop_jobs "
            "(job_id, kind, status, payload_json, result_json, error, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (job_id, ANALYSIS_KIND, state, _json(payload), _json(result), ANALYSIS_TERMINAL_ERRORS.get(state), now, now),
        )
        connection.execute(
            "INSERT INTO desktop_analysis_attempts (job_id, video_id, project_id, attempt, owner) VALUES (?, ?, ?, ?, ?)",
            (job_id, video["id"], video["project_id"], attempt, owner),
        )
        self._event(connection, job_id, "created" if owner else "recovered", {**payload, "status": state}, now)
        return job_id

    @staticmethod
    def _set_analysis_video(connection, video_id: str, status: str, error: str | None) -> None:
        connection.execute(
            "UPDATE videos SET status = ?, error_message = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            (status, error, video_id),
        )

    def queue_analysis(self, video_id: str, owner: str, *, resume: bool) -> tuple[str, dict | None]:
        """Check the live attempt and enqueue a replacement in the same write transaction."""
        with self._lock, self._session() as connection:
            connection.execute("BEGIN IMMEDIATE")
            video = connection.execute(
                "SELECT id, project_id, UPPER(status) AS status FROM videos WHERE id = ?", (video_id,)
            ).fetchone()
            if video is None:
                return "missing", None
            previous = self._analysis_row(connection, video_id)
            if previous and previous["status"] in ACTIVE_JOB_STATUSES:
                return "already_running", self._row(previous)
            if video["status"] in {"RENDERING", "AWAITING_REVIEW", "COMPLETED"}:
                return video["status"].lower(), self._row(previous)
            self._insert_analysis(connection, video, previous, owner=owner, resume=resume)
            self._set_analysis_video(connection, video_id, "PROCESSING", None)
            result = self._row(self._analysis_row(connection, video_id))
            connection.commit()
        return "processing", result

    def request_analysis_cancel(self, video_id: str, owner: str) -> dict | None:
        now = _now()
        with self._lock, self._session() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = self._analysis_row(connection, video_id)
            if row is None or row["owner"] != owner or row["status"] not in ACTIVE_JOB_STATUSES:
                return None
            if row["status"] != "cancel_requested":
                connection.execute(
                    "UPDATE desktop_jobs SET status = 'cancel_requested', updated_at = ? WHERE job_id = ?",
                    (now, row["job_id"]),
                )
                self._event(connection, row["job_id"], "cancel_requested", {"status": "cancel_requested"}, now)
            result = self._row(self._analysis_row(connection, video_id))
            connection.commit()
        return result

    def update_analysis(
        self, job_id: str, owner: str, *, progress: dict | None = None,
        checkpoint: tuple[str, dict | None] | None = None,
        running: bool = False,
    ) -> None:
        now = _now()
        with self._lock, self._session() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(_ANALYSIS_SELECT + "WHERE a.job_id = ? AND a.owner = ?", (job_id, owner)).fetchone()
            if row is None or row["status"] not in ACTIVE_JOB_STATUSES:
                return
            state = row["status"]
            result = json.loads(row["result_json"] or "{}")
            if running and state == "queued":
                state = "running"
                result["started_at"] = now
                self._event(connection, job_id, "started", {"status": state}, now)
            if progress is not None:
                result["progress"] = progress
            result["last_heartbeat_at"] = now
            if checkpoint is not None:
                step, data = checkpoint
                result["checkpoints"][step] = data or {}
                self._event(connection, job_id, "checkpoint", {"stage": step}, now)
            connection.execute(
                "UPDATE desktop_jobs SET status = ?, result_json = ?, updated_at = ? WHERE job_id = ?",
                (state, _json(result), now, job_id),
            )
            connection.commit()

    def _end_analysis(self, connection, row: sqlite3.Row, state: str, *, progress: dict | None = None,
                      error: str | None = None, processing_timing: dict | None = None) -> None:
        now = _now()
        job_id = row["job_id"]
        result = json.loads(row["result_json"] or "{}")
        if progress is not None:
            result["progress"] = progress
        result["completed_at"] = now
        if state == "completed":
            plan = connection.execute(
                "SELECT plan_json FROM edit_plans WHERE video_id = ?", (row["video_id"],)
            ).fetchone()
            if plan is None:
                state = "failed"
            elif processing_timing is not None:
                payload = json.loads(plan["plan_json"] or "null")
                if isinstance(payload, dict):
                    metadata = payload.get("metadata")
                    payload["metadata"] = {
                        **(metadata if isinstance(metadata, dict) else {}),
                        "processing_timing": processing_timing,
                    }
                    connection.execute(
                        "UPDATE edit_plans SET plan_json = ? WHERE video_id = ?",
                        (_json(payload), row["video_id"]),
                    )
        failure = (error if state == "failed" else None) or ANALYSIS_TERMINAL_ERRORS.get(state)
        connection.execute(
            "UPDATE desktop_jobs SET status = ?, result_json = ?, error = ?, updated_at = ? WHERE job_id = ?",
            (state, _json(result), failure, now, job_id),
        )
        self._set_analysis_video(
            connection, row["video_id"], "AWAITING_REVIEW" if state == "completed" else "FAILED", failure,
        )
        self._event(connection, job_id, state, {"status": state}, now)

    def finish_analysis(self, job_id: str, owner: str, state: str, *, progress: dict | None = None,
                        error: str | None = None, processing_timing: dict | None = None) -> None:
        with self._lock, self._session() as connection:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute(_ANALYSIS_SELECT + "WHERE a.job_id = ? AND a.owner = ?", (job_id, owner)).fetchone()
            if row is None or row["status"] not in ACTIVE_JOB_STATUSES:
                return
            if row["status"] == "cancel_requested" and state != "interrupted":
                state = "cancelled"
            self._end_analysis(connection, row, state, progress=progress, error=error,
                               processing_timing=processing_timing)
            connection.commit()

    def _recover_analysis(self, connection) -> int:
        """Run before serving the native API, when no prior engine tasks can own work."""
        if not connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'videos'"
        ).fetchone():
            return 0
        inflight = connection.execute(
            _ANALYSIS_SELECT + "WHERE j.status IN ('queued', 'running', 'cancel_requested')"
        ).fetchall()
        for row in inflight:
            self._end_analysis(connection, row, "interrupted")
        stages = sorted(ANALYSIS_VIDEO_STATUSES)
        orphaned = connection.execute(
            "SELECT id, project_id, UPPER(status) AS status FROM videos WHERE UPPER(status) IN (?, ?, ?, ?)",
            stages,
        ).fetchall()
        for video in orphaned:
            previous = self._analysis_row(connection, video["id"])
            self._insert_analysis(connection, video, previous, owner=None, resume=True)
            self._set_analysis_video(connection, video["id"], "FAILED", ANALYSIS_TERMINAL_ERRORS["interrupted"])
        return len(inflight) + len(orphaned)
