"""Tests for the devcenter client surface: construction, the lazy httpx client and get_json."""

from collections.abc import Callable, Iterator
from unittest.mock import MagicMock, patch

import httpx
import pytest

from skald_worker.clients.devcenter import DevcenterClient

BASE_URL = "https://devcenter.example.test/api/backend"
ACCESS_KEY = "test-access-key-0123456789"


@pytest.fixture
def devcenter_settings() -> Iterator[MagicMock]:
    settings = MagicMock()
    settings.devcenter_base_url = BASE_URL
    settings.devcenter_access_key = ACCESS_KEY
    with patch("skald_worker.clients.devcenter.settings", settings):
        yield settings


@pytest.fixture
async def make_client(devcenter_settings: MagicMock) -> Iterator[Callable[..., DevcenterClient]]:
    clients: list[DevcenterClient] = []

    def factory(**kwargs: object) -> DevcenterClient:
        client = DevcenterClient(**kwargs)
        clients.append(client)
        return client

    yield factory
    for client in clients:
        await client.close()


async def test_defaults_come_from_settings(devcenter_settings, make_client):
    http_client = make_client().client

    assert str(http_client.base_url).rstrip("/") == BASE_URL
    assert http_client.headers["Authorization"] == f"Bearer {ACCESS_KEY}"


async def test_explicit_arguments_win_over_settings(devcenter_settings, make_client):
    http_client = make_client(base_url="https://other.example.test/api/backend", access_key="explicit-test-key").client

    assert str(http_client.base_url).rstrip("/") == "https://other.example.test/api/backend"
    assert http_client.headers["Authorization"] == "Bearer explicit-test-key"


async def test_trailing_slashes_of_the_base_url_are_removed(devcenter_settings, make_client):
    http_client = make_client(base_url=BASE_URL + "///").client

    # httpx appends exactly one trailing slash to whatever base URL the client was built with.
    assert str(http_client.base_url) == BASE_URL + "/"


@pytest.mark.parametrize(
    "raw_base_url",
    [
        " https://devcenter.example.test/api/backend/ \n",
        "\thttps://devcenter.example.test/api/backend/\t",
    ],
)
async def test_base_url_whitespace_is_stripped_before_the_request(
    devcenter_settings, make_client, httpx_mock, raw_base_url
):
    httpx_mock.add_response(json={"list": []})
    client = make_client(base_url=raw_base_url, access_key="test-key")

    await client.get_json("/projects")

    assert client.base_url == BASE_URL
    assert str(httpx_mock.get_request().url) == BASE_URL + "/projects"


@pytest.mark.parametrize("raw_access_key", ["test-key\n", "  test-key  "])
async def test_access_key_whitespace_is_stripped_from_the_authorization_header(
    devcenter_settings, make_client, httpx_mock, raw_access_key
):
    httpx_mock.add_response(json={"list": []})
    client = make_client(access_key=raw_access_key)

    await client.get_json("/projects")

    assert client.access_key == "test-key"
    assert httpx_mock.get_request().headers["Authorization"] == "Bearer test-key"


@pytest.mark.parametrize(
    "raw_access_key", ["secret\nkey", "secret\rkey", "secret\x00key", "secret\x7fkey", "secretékey"]
)
def test_access_key_that_is_not_a_valid_header_value_is_rejected_without_echoing_it(devcenter_settings, raw_access_key):
    with pytest.raises(ValueError) as excinfo:
        DevcenterClient(base_url=BASE_URL, access_key=raw_access_key)

    message = str(excinfo.value)
    assert "secret" not in message
    assert "Bearer" not in message


async def test_lazy_client_carries_headers_and_base_url(devcenter_settings, make_client):
    client = make_client()

    http_client = client.client

    assert isinstance(http_client, httpx.AsyncClient)
    assert http_client.headers["Authorization"] == f"Bearer {ACCESS_KEY}"
    assert http_client.headers["Accept"] == "application/json"
    assert str(http_client.base_url).rstrip("/") == BASE_URL
    assert client.client is http_client
    assert http_client.is_closed is False


async def test_close_on_never_used_client_does_not_fail(devcenter_settings):
    client = DevcenterClient()

    await client.close()
    await client.close()


async def test_client_is_rebuilt_after_close(devcenter_settings, make_client):
    client = make_client()
    first = client.client
    assert first.is_closed is False

    await client.close()

    assert first.is_closed is True
    second = client.client
    assert second is not first
    assert second.is_closed is False
    assert second.headers["Authorization"] == f"Bearer {ACCESS_KEY}"


async def test_get_json_returns_parsed_json_and_sends_the_query_params(devcenter_settings, make_client, httpx_mock):
    payload = {"list": [{"id": 90, "name": "Enterprise 2999.1 Release"}], "paging": {"page": 1}, "total": 1}
    httpx_mock.add_response(json=payload)
    client = make_client()

    result = await client.get_json("/projects", params={"page": 1, "size": 100})

    assert result == payload
    request = httpx_mock.get_request()
    assert request.method == "GET"
    assert request.url.host == "devcenter.example.test"
    assert request.url.path == "/api/backend/projects"
    assert dict(request.url.params) == {"page": "1", "size": "100"}


async def test_http_500_raises_a_status_error_that_carries_no_request_headers(
    devcenter_settings, make_client, httpx_mock
):
    httpx_mock.add_response(status_code=500, is_reusable=True)
    client = make_client(max_retries=2, retry_min_wait=0.0, retry_max_wait=0.0)

    with pytest.raises(httpx.HTTPStatusError) as excinfo:
        await client.get_json("/projects")

    assert excinfo.value.response.status_code == 500
    assert len(httpx_mock.get_requests()) == 2
    assert ACCESS_KEY not in str(excinfo.value)
    assert ACCESS_KEY not in repr(excinfo.value)
