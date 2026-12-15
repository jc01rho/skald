"""Scheduler boundary coverage for the devcenter board sync job."""

from unittest.mock import AsyncMock, MagicMock

import pytest

from skald_worker import scheduler


@pytest.fixture
def job_harness(monkeypatch):
    """Patch the collector and the scheduler metrics with fresh, isolated mocks."""
    collector = AsyncMock()
    monkeypatch.setattr(scheduler, "get_devcenter_collector", lambda: collector)
    monkeypatch.setattr(scheduler, "_last_runs", {})
    items = MagicMock()
    jobs = MagicMock()
    duration = MagicMock()
    durable_failure = MagicMock()
    monkeypatch.setattr(scheduler, "sync_items_processed_total", items)
    monkeypatch.setattr(scheduler, "sync_jobs_total", jobs)
    monkeypatch.setattr(scheduler, "sync_job_duration_seconds", duration)
    monkeypatch.setattr(scheduler, "_record_durable_failure", durable_failure)
    return collector, items, jobs, duration, durable_failure


@pytest.mark.parametrize(("processed", "failed"), [(0, 0), (12, 0)])
async def test_devcenter_job_reports_clean_result(job_harness, processed, failed):
    # Given a collector that reports a clean devcenter result.
    collector, items, jobs, duration, durable_failure = job_harness
    collector.sync_all.return_value = {"total": processed, "processed": processed, "failed": failed}

    # When the scheduled entry point runs.
    await scheduler.devcenter_sync_job()

    # Then the counts are booked and the success marker advances.
    items.labels.assert_any_call(source="devcenter", status="success")
    items.labels.assert_any_call(source="devcenter", status="failed")
    assert [call.args[0] for call in items.labels.return_value.inc.call_args_list] == [processed, failed]
    assert "devcenter" in scheduler._last_runs
    jobs.labels.assert_called_once_with(source="devcenter", status="success")
    duration.labels.assert_called_once_with(source="devcenter")
    durable_failure.assert_not_called()


async def test_devcenter_job_raises_on_partial_failure(job_harness):
    # Given a collector whose result contains failed items.
    collector, items, jobs, duration, durable_failure = job_harness
    collector.sync_all.return_value = {"total": 5, "processed": 3, "failed": 2}

    # When the scheduled entry point runs.
    with pytest.raises(RuntimeError) as exc_info:
        await scheduler.devcenter_sync_job()

    # Then the failure is recorded and the success marker never advances.
    items.labels.assert_any_call(source="devcenter", status="failed")
    assert [call.args[0] for call in items.labels.return_value.inc.call_args_list] == [3, 2]
    assert "devcenter" not in scheduler._last_runs
    jobs.labels.assert_called_once_with(source="devcenter", status="error")
    duration.labels.assert_not_called()
    durable_failure.assert_called_once_with("devcenter", exc_info.value)


async def test_devcenter_job_propagates_collector_error(job_harness):
    # Given a collector that blows up before producing a result.
    collector, _, jobs, duration, durable_failure = job_harness
    boom = RuntimeError("devcenter api unavailable")
    collector.sync_all.side_effect = boom

    # When the scheduled entry point runs.
    with pytest.raises(RuntimeError) as exc_info:
        await scheduler.devcenter_sync_job()

    # Then the same error reaches the caller and both failure records are written.
    assert exc_info.value is boom
    assert "devcenter" not in scheduler._last_runs
    jobs.labels.assert_called_once_with(source="devcenter", status="error")
    duration.labels.assert_not_called()
    durable_failure.assert_called_once_with("devcenter", boom)
