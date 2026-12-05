import asyncio

import pytest

from rag_eval_ml.api.lane import Lane, LaneBusyError


def test_rejects_when_the_wait_queue_is_full():
    async def scenario():
        lane = Lane(concurrency=1, max_waiting=1, max_wait_s=5)
        release = asyncio.Event()

        async def hold():
            async with lane.slot():
                await release.wait()

        holder = asyncio.create_task(hold())
        await asyncio.sleep(0)
        waiter = asyncio.create_task(hold())
        await asyncio.sleep(0)
        assert lane.waiting == 1
        with pytest.raises(LaneBusyError):
            async with lane.slot():
                pass
        release.set()
        await asyncio.gather(holder, waiter)

    asyncio.run(scenario())


def test_rejects_after_the_max_wait():
    async def scenario():
        lane = Lane(concurrency=1, max_waiting=4, max_wait_s=0.01)
        release = asyncio.Event()

        async def hold():
            async with lane.slot():
                await release.wait()

        holder = asyncio.create_task(hold())
        await asyncio.sleep(0)
        with pytest.raises(LaneBusyError):
            async with lane.slot():
                pass
        assert lane.waiting == 0
        release.set()
        await holder

    asyncio.run(scenario())


def test_slot_is_released_after_an_exception():
    async def scenario():
        lane = Lane(concurrency=1, max_waiting=0, max_wait_s=0.01)
        with pytest.raises(RuntimeError):
            async with lane.slot():
                raise RuntimeError("boom")
        async with lane.slot():
            pass

    asyncio.run(scenario())
