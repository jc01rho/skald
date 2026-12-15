"""Registration coverage for the devcenter job inside start_scheduler."""

import pytest
from apscheduler.triggers.cron import CronTrigger

from skald_worker import scheduler


@pytest.fixture
async def isolated_scheduler():
    """Start every test from a clean global scheduler and always stop it."""
    scheduler._scheduler = None
    try:
        yield scheduler
    finally:
        scheduler.stop_scheduler()
        scheduler._scheduler = None


def configure_scheduler(
    monkeypatch,
    *,
    devcenter_enabled: bool = True,
    devcenter_base_url: str = "https://devcenter.example.test/api/backend",
    devcenter_web_url: str = "https://devcenter.example.test/",
    devcenter_access_key: str = "test-key",
    hour: int = 2,
    minute: int = 0,
) -> None:
    """Disable every other collector and set only the devcenter settings under test."""
    monkeypatch.setattr(scheduler.settings, "jira_enabled", False)
    monkeypatch.setattr(scheduler.settings, "jira_server", "")
    monkeypatch.setattr(scheduler.settings, "docs_enabled", False)
    monkeypatch.setattr(scheduler.settings, "spms_base_url", "")
    monkeypatch.setattr(scheduler.settings, "release_enabled", False)
    monkeypatch.setattr(scheduler.settings, "userdata_enabled", False)
    monkeypatch.setattr(scheduler.settings, "notion_enabled", False)
    monkeypatch.setattr(scheduler.settings, "notion_token", "")
    monkeypatch.setattr(scheduler.settings, "notion_root_page_id", "")
    monkeypatch.setattr(scheduler.settings, "devcenter_enabled", devcenter_enabled)
    monkeypatch.setattr(scheduler.settings, "devcenter_base_url", devcenter_base_url)
    monkeypatch.setattr(scheduler.settings, "devcenter_web_url", devcenter_web_url)
    monkeypatch.setattr(scheduler.settings, "devcenter_access_key", devcenter_access_key)
    monkeypatch.setattr(scheduler.settings, "devcenter_sync_cron_hour", hour)
    monkeypatch.setattr(scheduler.settings, "devcenter_sync_cron_minute", minute)


def cron_fields(trigger: CronTrigger) -> dict[str, str]:
    return {field.name: str(field) for field in trigger.fields}


def job_ids() -> set[str]:
    return {job.id for job in scheduler._scheduler.get_jobs()}


@pytest.mark.parametrize(("hour", "minute"), [(2, 0), (5, 30), (23, 45)])
async def test_devcenter_job_uses_configured_cron(isolated_scheduler, monkeypatch, hour, minute):
    # Given a fully configured devcenter collector and no other collector enabled.
    configure_scheduler(monkeypatch, hour=hour, minute=minute)

    # When the scheduler starts.
    started = scheduler.start_scheduler()

    # Then the devcenter job is registered with the configured hour and minute.
    job = started.get_job("devcenter_sync")
    assert job is not None
    assert job.id == "devcenter_sync"
    assert job.name == "Devcenter Board Sync"
    assert job.func is scheduler.devcenter_sync_job
    assert isinstance(job.trigger, CronTrigger)
    fields = cron_fields(job.trigger)
    assert fields["hour"] == str(hour)
    assert fields["minute"] == str(minute)
    assert fields["day"] == "*"
    assert fields["month"] == "*"
    assert job_ids() == {"devcenter_sync"}


@pytest.mark.parametrize(
    "incomplete",
    [
        {"devcenter_enabled": False},
        {"devcenter_base_url": ""},
        {"devcenter_web_url": ""},
        {"devcenter_access_key": ""},
        {"devcenter_base_url": "   "},
        {"devcenter_web_url": "   "},
        {"devcenter_access_key": "   "},
    ],
    ids=[
        "disabled",
        "missing_base_url",
        "missing_web_url",
        "missing_access_key",
        "blank_base_url",
        "blank_web_url",
        "blank_access_key",
    ],
)
async def test_missing_devcenter_condition_registers_no_job(isolated_scheduler, monkeypatch, incomplete):
    # Given a devcenter configuration that lacks one of the four required settings.
    configure_scheduler(monkeypatch, **incomplete)

    # When the scheduler starts.
    started = scheduler.start_scheduler()

    # Then no devcenter job exists while the scheduler itself runs.
    assert started.running
    assert started.get_job("devcenter_sync") is None
    assert job_ids() == set()


async def test_devcenter_job_does_not_disturb_other_enabled_jobs(isolated_scheduler, monkeypatch):
    # Given devcenter plus the other collectors enabled on their own schedules.
    configure_scheduler(monkeypatch, hour=3, minute=15)
    monkeypatch.setattr(scheduler.settings, "jira_enabled", True)
    monkeypatch.setattr(scheduler.settings, "jira_server", "https://jira.example.test")
    monkeypatch.setattr(scheduler.settings, "docs_enabled", True)
    monkeypatch.setattr(scheduler.settings, "spms_base_url", "https://spms.example.test")
    monkeypatch.setattr(scheduler.settings, "release_enabled", True)
    monkeypatch.setattr(scheduler.settings, "userdata_enabled", True)
    monkeypatch.setattr(scheduler.settings, "docs_sync_cron_hour", 7)
    monkeypatch.setattr(scheduler.settings, "docs_sync_cron_minute", 5)

    # When the scheduler starts.
    started = scheduler.start_scheduler()

    # Then every enabled job is registered and the neighbors keep their own cron settings.
    assert job_ids() == {
        "jira_sync",
        "docs_sync",
        "docs_reconciliation",
        "release_sync",
        "userdata_sync",
        "devcenter_sync",
    }
    assert cron_fields(started.get_job("devcenter_sync").trigger)["hour"] == "3"
    assert cron_fields(started.get_job("docs_sync").trigger)["hour"] == "7"
    assert cron_fields(started.get_job("release_sync").trigger)["minute"] == "5"
    assert cron_fields(started.get_job("userdata_sync").trigger)["minute"] == "5"
