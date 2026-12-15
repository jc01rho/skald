"""Tests for DevcenterCollector construction, collect_projects and close."""

from unittest.mock import AsyncMock, patch

import pytest

from skald_worker.clients.devcenter import DevcenterClient
from skald_worker.collectors.devcenter_collector import DevcenterCollector

MISSING = object()


@pytest.fixture
def devcenter_settings():
    with patch("skald_worker.collectors.devcenter_collector.settings") as mock_settings:
        mock_settings.devcenter_web_url = "https://devcenter.example.test"
        mock_settings.devcenter_product_codes = "ENTERPRISE"
        mock_settings.devcenter_sync_delay_seconds = 0.2
        yield mock_settings


@pytest.fixture
def client():
    return AsyncMock(spec=DevcenterClient)


@pytest.fixture
def client_class():
    with patch("skald_worker.collectors.devcenter_collector.DevcenterClient") as mock_class:
        mock_class.return_value = AsyncMock(spec=DevcenterClient)
        yield mock_class


def _project(project_id: int, product):
    project = {"id": project_id, "name": f"Example Project {project_id}", "type": "PRODUCT"}
    if product is not MISSING:
        project["product"] = product
    return project


class TestDevcenterCollectorInit:
    def test_defaults_come_from_settings(self, devcenter_settings, client_class):
        collector = DevcenterCollector()

        assert collector.client is client_class.return_value
        assert collector.web_base_url == "https://devcenter.example.test"
        assert collector.product_codes == ["ENTERPRISE"]
        assert collector.request_delay == 0.2

    @pytest.mark.parametrize(
        ("configured", "expected"),
        [
            ("ENTERPRISE", ["ENTERPRISE"]),
            (" enterprise, SECUREHUB ,,", ["ENTERPRISE", "SECUREHUB"]),
            ("  securehub ,\tenterprise  ", ["SECUREHUB", "ENTERPRISE"]),
            ("", []),
            ("  ,  ,  ", []),
        ],
    )
    def test_product_codes_setting_is_split_stripped_and_upper_cased(
        self, devcenter_settings, client, configured, expected
    ):
        devcenter_settings.devcenter_product_codes = configured

        collector = DevcenterCollector(client=client)

        assert collector.product_codes == expected

    def test_explicit_arguments_win(self, devcenter_settings, client):
        collector = DevcenterCollector(
            client=client,
            web_base_url="https://other.example.test",
            product_codes=["SECUREHUB"],
            request_delay=1.5,
        )

        assert collector.client is client
        assert collector.web_base_url == "https://other.example.test"
        assert collector.product_codes == ["SECUREHUB"]
        assert collector.request_delay == 1.5

    def test_explicit_empty_product_codes_and_zero_delay_win(self, devcenter_settings, client):
        collector = DevcenterCollector(client=client, product_codes=[], request_delay=0.0)

        assert collector.product_codes == []
        assert collector.request_delay == 0.0
        assert collector.web_base_url == "https://devcenter.example.test"


class TestCollectProjects:
    async def test_keeps_project_with_matching_product_code(self, devcenter_settings, client):
        project = _project(90, {"id": 1, "code": "ENTERPRISE", "name": "Enterprise"})
        client.list_projects.return_value = [project]
        collector = DevcenterCollector(client=client)

        projects = await collector.collect_projects()

        assert projects == [project]

    @pytest.mark.parametrize("code", ["enterprise", "Enterprise", "ENTERPRISE"])
    async def test_product_code_comparison_is_case_insensitive(self, devcenter_settings, client, code):
        client.list_projects.return_value = [_project(90, {"code": code})]
        collector = DevcenterCollector(client=client, product_codes=["ENTERPRISE"])

        projects = await collector.collect_projects()

        assert [project["id"] for project in projects] == [90]

    async def test_skips_project_of_unconfigured_product(self, devcenter_settings, client):
        client.list_projects.return_value = [
            _project(90, {"code": "ENTERPRISE"}),
            _project(91, {"code": "SECUREHUB"}),
        ]
        collector = DevcenterCollector(client=client, product_codes=["ENTERPRISE"])

        projects = await collector.collect_projects()

        assert [project["id"] for project in projects] == [90]

    @pytest.mark.parametrize(
        "product",
        [
            pytest.param(MISSING, id="missing"),
            pytest.param(None, id="none"),
            pytest.param("ENTERPRISE", id="bare-string"),
            pytest.param({"name": "Enterprise"}, id="dict-without-code"),
        ],
    )
    async def test_skips_project_without_usable_product_shape(self, devcenter_settings, client, product):
        client.list_projects.return_value = [_project(90, product)]
        collector = DevcenterCollector(client=client, product_codes=["ENTERPRISE"])

        projects = await collector.collect_projects()

        assert projects == []

    async def test_calls_list_projects_once(self, devcenter_settings, client):
        client.list_projects.return_value = []
        collector = DevcenterCollector(client=client, product_codes=["ENTERPRISE"])

        await collector.collect_projects()

        assert client.list_projects.await_count == 1


class TestClose:
    async def test_close_awaits_client_close(self, devcenter_settings, client):
        collector = DevcenterCollector(client=client)

        await collector.close()

        client.close.assert_awaited_once_with()

    async def test_default_client_is_closed(self, devcenter_settings, client_class):
        collector = DevcenterCollector()

        await collector.close()

        client_class.return_value.close.assert_awaited_once_with()
