"""Paging tests for the devcenter HTTP client."""

import re

import httpx
import pytest

from skald_worker.clients import devcenter
from skald_worker.clients.devcenter import DevcenterClient

BASE_URL = "https://devcenter.example.test/api/backend"
PROJECTS_URL = f"{BASE_URL}/projects"
BOARD_URL = f"{BASE_URL}/projects/90/board/posts"
ACCESS_KEY = "test-key"
PRODUCT_FILTERS = '{"type":["PRODUCT"]}'


@pytest.fixture
async def make_client():
    """Build clients against the synthetic base URL and close them after the test."""
    created: list[DevcenterClient] = []

    def _make(page_size: int = 100) -> DevcenterClient:
        client = DevcenterClient(base_url=BASE_URL, access_key=ACCESS_KEY, page_size=page_size, max_retries=1)
        created.append(client)
        return client

    yield _make
    for client in created:
        await client.close()


def _envelope(items: list[dict], total=None) -> dict:
    """Page envelope as the backend returns it; ``total=None`` omits the key entirely."""
    envelope = {"list": items, "paging": {}, "size": len(items)}
    if total is not None:
        envelope["total"] = total
    return envelope


def _project(project_id: int) -> dict:
    return {"id": project_id, "name": f"Example project {project_id}", "type": "PRODUCT"}


def _serve_pages(httpx_mock, url: str, pages: list[dict]) -> None:
    """Answer ``page=N`` on ``url`` with ``pages[N - 1]``; any page past the list fails the test."""

    def _callback(request: httpx.Request) -> httpx.Response:
        page = int(request.url.params["page"])
        assert 1 <= page <= len(pages), f"unexpected page {page} requested"
        return httpx.Response(200, json=pages[page - 1])

    httpx_mock.add_callback(_callback, url=re.compile(rf"^{re.escape(url)}\?"), is_reusable=True)


def _calls(httpx_mock) -> list[tuple[str, str, dict]]:
    return [(request.method, request.url.path, dict(request.url.params)) for request in httpx_mock.get_requests()]


def _pages(httpx_mock) -> list[str]:
    return [request.url.params["page"] for request in httpx_mock.get_requests()]


async def test_list_projects_merges_two_pages(make_client, httpx_mock):
    _serve_pages(
        httpx_mock,
        PROJECTS_URL,
        [
            _envelope([_project(90), _project(91)], total=3),
            _envelope([_project(92)], total=3),
        ],
    )

    projects = await make_client(page_size=2).list_projects()

    assert [project["id"] for project in projects] == [90, 91, 92]
    assert _calls(httpx_mock) == [
        ("GET", "/api/backend/projects", {"page": "1", "size": "2", "filters": PRODUCT_FILTERS}),
        ("GET", "/api/backend/projects", {"page": "2", "size": "2", "filters": PRODUCT_FILTERS}),
    ]


@pytest.mark.parametrize(
    ("project_type", "expected_filters"),
    [("PRODUCT", '{"type":["PRODUCT"]}'), ("RESEARCH", '{"type":["RESEARCH"]}')],
)
async def test_list_projects_sends_compact_type_filter(make_client, httpx_mock, project_type, expected_filters):
    _serve_pages(httpx_mock, PROJECTS_URL, [_envelope([_project(90)], total=1)])

    await make_client().list_projects(project_type=project_type)

    assert _calls(httpx_mock) == [
        ("GET", "/api/backend/projects", {"page": "1", "size": "100", "filters": expected_filters})
    ]


async def test_paging_stops_on_empty_page_even_when_total_promises_more(make_client, httpx_mock):
    _serve_pages(
        httpx_mock,
        PROJECTS_URL,
        [
            _envelope([_project(90), _project(91)], total=5),
            _envelope([], total=5),
            _envelope([_project(92)], total=5),
        ],
    )

    projects = await make_client(page_size=2).list_projects()

    assert [project["id"] for project in projects] == [90, 91]
    assert _pages(httpx_mock) == ["1", "2"]


@pytest.mark.parametrize("missing_total", [True, False])
async def test_paging_without_int_total_stops_on_short_page(make_client, httpx_mock, missing_total):
    total = None if missing_total else "unknown"
    _serve_pages(
        httpx_mock,
        PROJECTS_URL,
        [
            _envelope([_project(90), _project(91)], total=total),
            _envelope([_project(92)], total=total),
            _envelope([_project(93), _project(94)], total=total),
        ],
    )

    projects = await make_client(page_size=2).list_projects()

    assert [project["id"] for project in projects] == [90, 91, 92]
    assert _pages(httpx_mock) == ["1", "2"]


async def test_paging_never_requests_more_than_max_pages(make_client, httpx_mock, monkeypatch):
    monkeypatch.setattr(devcenter, "MAX_PAGES", 3)

    def _full_page(request: httpx.Request) -> httpx.Response:
        page = int(request.url.params["page"])
        items = [{"id": page * 10 + 1, "source": "PROJECT"}, {"id": page * 10 + 2, "source": "PROJECT"}]
        return httpx.Response(200, json=_envelope(items, total=10_000))

    httpx_mock.add_callback(_full_page, url=re.compile(rf"^{re.escape(BOARD_URL)}\?"), is_reusable=True)

    with pytest.raises(RuntimeError, match=re.escape("/projects/90/board/posts did not finish within 3 pages")):
        await make_client(page_size=2).list_board_items(90)

    assert _pages(httpx_mock) == ["1", "2", "3"]


async def test_list_board_items_returns_project_and_story_posts_in_api_order(make_client, httpx_mock):
    story_post = {
        "id": 39,
        "source": "STORY",
        "type": "QUESTION",
        "title": "Example question",
        "writer": {"userId": "u1", "sn": "S0001", "name": "Kim Example"},
        "storyId": 895,
        "storyName": "Example story",
        "issueKey": "EXAMPLE-1",
        "resolved": False,
    }
    project_post = {
        "id": 39,
        "source": "PROJECT",
        "type": "OPINION",
        "title": "Project level opinion",
        "writer": {"userId": "u2", "sn": "S0002", "name": "Lee Example"},
        "resolved": True,
    }
    _serve_pages(httpx_mock, BOARD_URL, [_envelope([story_post, project_post], total=2)])

    items = await make_client().list_board_items(90)

    assert [item["source"] for item in items] == ["STORY", "PROJECT"]
    assert items[0]["storyId"] == 895
    assert "storyId" not in items[1]
    request = httpx_mock.get_requests()[0]
    assert (request.method, request.url.path) == ("GET", "/api/backend/projects/90/board/posts")
    assert set(request.url.params.keys()) == {"page", "size"}


async def test_every_request_carries_bearer_authorization(make_client, httpx_mock):
    _serve_pages(httpx_mock, PROJECTS_URL, [_envelope([_project(90)], total=1)])
    _serve_pages(httpx_mock, BOARD_URL, [_envelope([{"id": 39, "source": "PROJECT"}], total=1)])

    client = make_client()
    await client.list_projects()
    await client.list_board_items(90)

    assert [request.headers["authorization"] for request in httpx_mock.get_requests()] == [
        f"Bearer {ACCESS_KEY}",
        f"Bearer {ACCESS_KEY}",
    ]
