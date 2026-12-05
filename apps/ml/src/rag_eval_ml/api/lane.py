"""Bounded work lane (system-design 3.3, "lane M").

At most `concurrency` jobs run; at most `max_waiting` wait, each for at most
`max_wait_s`. Anything beyond that is rejected immediately with LaneBusyError, which the
HTTP layer turns into 503 + Retry-After. Keeps memory and latency bounded and leaves
/health responsive.
"""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager


class LaneBusyError(Exception):
    pass


class Lane:
    def __init__(self, concurrency: int, max_waiting: int, max_wait_s: float):
        self._sem = asyncio.Semaphore(concurrency)
        self._max_waiting = max_waiting
        self._max_wait_s = max_wait_s
        self._waiting = 0

    @property
    def waiting(self) -> int:
        return self._waiting

    @asynccontextmanager
    async def slot(self) -> AsyncIterator[None]:
        if self._sem.locked():
            if self._waiting >= self._max_waiting:
                raise LaneBusyError("queue full")
        self._waiting += 1
        try:
            await asyncio.wait_for(self._sem.acquire(), timeout=self._max_wait_s)
        except TimeoutError as exc:
            raise LaneBusyError("wait timeout") from exc
        finally:
            self._waiting -= 1
        try:
            yield
        finally:
            self._sem.release()
