"""Route-level coverage for the devcenter branch of POST /sync."""

import json
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from skald_worker.api.routes import router
from skald_worker.sync_state import SyncStateManager

WORKER_API_KEY = "test-worker-key"
DEVCENTER_BASE_URL = "https://devcenter.example.test/api/backend"
DEVCENTER_WEB_URL = "https://devcenter.example.test"


def apply_devcenter_settings(monkeypatch, *, enabled: bool, base_url: str, web_url: str, access_key: str) -> None:
    """Point the routes module at one devcenter configuration."""
    monkeypatch.setattr("skald_worker.api.routes.settings.devcenter_enabled", enabled)
    monkeypatch.setattr("skald_worker.api.routes.settings.devcenter_base_url", base_url)
    monkeypatch.setattr("skald_worker.api.routes.settings.devcenter_web_url", web_url)
    monkeypatch.setattr("skald_worker.api.routes.settings.devcenter_access_key", access_key)


@pytest.fixture
def app(monkeypatch) -> FastAPI:
    """Real router with an injected worker credential."""
    monkeypatch.setattr("skald_worker.middleware.auth.settings.worker_api_key", WORKER_API_KEY)
    application = FastAPI()
    application.include_router(router)
    return application


@pytest.fixture
def sync_state(tmp_path: Path, monkeypatch) -> tuple[SyncStateManager, Path]:
    """Real sync-state manager writing to an isolated file, plus that file's path."""
    state_path = tmp_path / "sync-state.json"
    manager = SyncStateManager(state_file=str(state_path))
    monkeypatch.setattr("skald_worker.api.routes.get_sync_state_manager", lambda: manager)
    return manager, state_path


@pytest.fixture
def client(app: FastAPI) -> TestClient:
    return TestClient(app, headers={"X-API-Key": WORKER_API_KEY})


@pytest.fixture
def mock_collector(monkeypatch) -> AsyncMock:
    collector = AsyncMock()
    monkeypatch.setattr("skald_worker.api.routes.get_devcenter_collector", lambda: collector)
    return collector


@pytest.fixture
def metrics(monkeypatch) -> tuple[MagicMock, MagicMock, MagicMock]:
    jobs = MagicMock()
    items = MagicMock()
    duration = MagicMock()
    monkeypatch.setattr("skald_worker.api.routes.sync_jobs_total", jobs)
    monkeypatch.setattr("skald_worker.api.routes.sync_items_processed_total", items)
    monkeypatch.setattr("skald_worker.api.routes.sync_job_duration_seconds", duration)
    return jobs, items, duration


@pytest.fixture
def configured(monkeypatch) -> None:
    """Devcenter configured the way an operator would."""
    apply_devcenter_settings(
        monkeypatch,
        enabled=True,
        base_url=DEVCENTER_BASE_URL,
        web_url=DEVCENTER_WEB_URL,
        access_key="test-key",
    )


def devcenter_state(state_path: Path) -> dict:
    """Return persisted devcenter state, empty when nothing was written."""
    if not state_path.exists():
        return {}
    return json.loads(state_path.read_text()).get("sources", {}).get("devcenter", {})


def test_sync_devcenter_completed(sync_state, client, mock_collector, metrics, configured):
    # Given a configured collector that processed every post.
    _, state_path = sync_state
    jobs, items, duration = metrics
    mock_collector.sync_all.return_value = {"total": 3, "processed": 3, "failed": 0}

    # When a manual incremental sync is requested.
    response = client.post("/sync", json={"source": "devcenter"})

    # Then the response reports a clean devcenter run.
    assert response.status_code == 200
    data = response.json()
    assert data["source"] == "devcenter"
    assert data["mode"] == "incremental"
    assert data["status"] == "completed"
    assert (data["processed"], data["failed"]) == (3, 0)
    assert "devcenter" in data["message"] and "3" in data["message"]
    mock_collector.sync_all.assert_awaited_once_with()
    assert [call.args[0] for call in items.labels.return_value.inc.call_args_list] == [3, 0]
    jobs.labels.assert_called_once_with(source="devcenter", status="success")
    duration.labels.assert_called_once_with(source="devcenter")

    # And the start and the success are durable.
    state = devcenter_state(state_path)
    assert state.get("last_sync_time") is not None
    assert state.get("last_successful_sync") is not None
    assert state.get("items_processed") == 3
    assert state.get("items_failed") == 0
    assert state.get("last_error") is None


def test_sync_devcenter_partial_failure_is_502(sync_state, client, mock_collector, metrics, configured):
    # Given a collector whose result contains failed posts.
    _, state_path = sync_state
    jobs, items, _ = metrics
    mock_collector.sync_all.return_value = {"total": 5, "processed": 3, "failed": 2}

    # When a manual incremental sync is requested.
    response = client.post("/sync", json={"source": "devcenter"})

    # Then the route answers 502 instead of a completed sync.
    assert response.status_code == 502
    data = response.json()
    assert data["source"] == "devcenter"
    assert data["status"] == "failed"
    assert (data["processed"], data["failed"]) == (3, 2)
    assert [call.args[0] for call in items.labels.return_value.inc.call_args_list] == [3, 2]
    jobs.labels.assert_called_once_with(source="devcenter", status="error")

    # And the failure is durable while success is not claimed.
    state = devcenter_state(state_path)
    assert state.get("last_successful_sync") is None
    last_error = state.get("last_error")
    assert isinstance(last_error, str) and last_error.strip()


@pytest.mark.parametrize(
    ("enabled", "base_url", "web_url", "access_key"),
    [
        (False, DEVCENTER_BASE_URL, DEVCENTER_WEB_URL, "test-key"),
        (True, "", DEVCENTER_WEB_URL, "test-key"),
        (True, DEVCENTER_BASE_URL, "", "test-key"),
        (True, DEVCENTER_BASE_URL, DEVCENTER_WEB_URL, ""),
    ],
    ids=["disabled", "empty-base-url", "empty-web-url", "empty-access-key"],
)
def test_sync_devcenter_requires_configuration(
    sync_state, client, mock_collector, metrics, monkeypatch, enabled, base_url, web_url, access_key
):
    # Given devcenter settings that are incomplete in one of four ways.
    manager, state_path = sync_state
    jobs, _, _ = metrics
    apply_devcenter_settings(monkeypatch, enabled=enabled, base_url=base_url, web_url=web_url, access_key=access_key)

    # When a manual sync is requested anyway.
    response = client.post("/sync", json={"source": "devcenter"})

    # Then the integration-not-configured error is reported and the collector stays untouched.
    assert response.status_code == 400
    detail = response.json()["detail"]
    assert "Devcenter" in detail
    assert "not configured" in detail
    mock_collector.sync_all.assert_not_called()
    jobs.labels.assert_called_once_with(source="devcenter", status="error")
    assert "devcenter" not in manager.state.sources
    assert devcenter_state(state_path) == {}


def test_sync_devcenter_collector_error_is_generic_failure(sync_state, client, mock_collector, metrics, configured):
    # Given a collector that blows up before producing a result.
    _, state_path = sync_state
    jobs, _, _ = metrics
    mock_collector.sync_all.side_effect = RuntimeError("devcenter api unavailable")

    # When a manual sync is requested.
    response = client.post("/sync", json={"source": "devcenter"})

    # Then the generic sync failure response is returned, not a completed sync.
    assert response.status_code == 500
    detail = response.json()["detail"]
    assert detail.startswith("Sync failed")
    assert "devcenter api unavailable" in detail
    jobs.labels.assert_called_once_with(source="devcenter", status="error")

    # And the error text is recorded against the devcenter source.
    state = devcenter_state(state_path)
    assert state.get("last_error") == "devcenter api unavailable"
    assert state.get("last_successful_sync") is None


@pytest.mark.parametrize(
    ("enabled", "base_url", "web_url", "access_key", "expected"),
    [
        (True, DEVCENTER_BASE_URL, DEVCENTER_WEB_URL, "test-key", True),
        (True, DEVCENTER_BASE_URL, "", "test-key", False),
    ],
    ids=["fully-configured", "empty-web-url"],
)
def test_health_reports_devcenter_configuration(
    sync_state, client, monkeypatch, enabled, base_url, web_url, access_key, expected
):
    # Given devcenter settings whose web URL is present or missing.
    apply_devcenter_settings(monkeypatch, enabled=enabled, base_url=base_url, web_url=web_url, access_key=access_key)

    # When the health endpoint reports which collectors are usable.
    response = client.get("/health")

    # Then the devcenter collector follows the full four-setting contract.
    assert response.status_code == 200
    assert response.json()["collectors"]["devcenter"] is expected
