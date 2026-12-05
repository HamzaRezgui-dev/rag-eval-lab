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


# --- Added by the M1 test pass ----------------------------------------------------------


def test_runs_up_to_concurrency_jobs_at_once():
    async def scenario():
        lane = Lane(concurrency=2, max_waiting=0, max_wait_s=0.01)
        release = asyncio.Event()
        running = 0
        peak = 0

        async def job():
            nonlocal running, peak
            async with lane.slot():
                running += 1
                peak = max(peak, running)
                await release.wait()
                running -= 1

        tasks = [asyncio.create_task(job()) for _ in range(2)]
        await asyncio.sleep(0)
        assert peak == 2
        # A third job finds both slots busy and no queue room.
        with pytest.raises(LaneBusyError):
            async with lane.slot():
                pass
        release.set()
        await asyncio.gather(*tasks)

    asyncio.run(scenario())


def test_a_cancelled_waiter_frees_its_queue_place_and_leaks_no_slot():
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
        waiter.cancel()  # client disconnected while queued
        with pytest.raises(asyncio.CancelledError):
            await waiter
        assert lane.waiting == 0
        release.set()
        await holder
        # The single slot is free again: this would block (and time out) if leaked.
        async with lane.slot():
            pass

    asyncio.run(scenario())


def test_queued_job_runs_when_the_slot_frees():
    async def scenario():
        lane = Lane(concurrency=1, max_waiting=1, max_wait_s=5)
        order = []
        release = asyncio.Event()

        async def first():
            async with lane.slot():
                order.append("first")
                await release.wait()

        async def second():
            async with lane.slot():
                order.append("second")

        t1 = asyncio.create_task(first())
        await asyncio.sleep(0)
        t2 = asyncio.create_task(second())
        await asyncio.sleep(0)
        assert order == ["first"]
        release.set()
        await asyncio.gather(t1, t2)
        assert order == ["first", "second"]

    asyncio.run(scenario())
