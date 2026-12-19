"""Range-aware file streaming that stops reading when the client leaves."""

import anyio
from fastapi.responses import FileResponse
from starlette.types import Receive, Scope, Send


class _ClientDisconnected(Exception):
    pass


class DisconnectAwareFileResponse(FileResponse):
    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        disconnected = anyio.Event()

        async def watch_disconnect() -> None:
            while (await receive())["type"] != "http.disconnect":
                pass
            disconnected.set()

        async def send_while_connected(message) -> None:
            if disconnected.is_set():
                raise _ClientDisconnected
            try:
                await send(message)
            except OSError as exc:
                raise _ClientDisconnected from exc
            if disconnected.is_set():
                raise _ClientDisconnected

        # Let FileResponse unwind its file context normally when a send stops.
        # Cancelling the file task itself could interrupt async file cleanup.
        async with anyio.create_task_group() as tasks:
            tasks.start_soon(watch_disconnect)
            try:
                await super().__call__(scope, receive, send_while_connected)
            except _ClientDisconnected:
                pass
            finally:
                tasks.cancel_scope.cancel()
