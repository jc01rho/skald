"""Tests for DevcenterClient post detail and comment fetching."""

import pytest

from skald_worker.clients.devcenter import DevcenterClient, DevcenterRoutingError

BASE_URL = "https://devcenter.example.test/api/backend"
PROJECT_URL = f"{BASE_URL}/projects/90/board/posts/39"
STORY_URL = f"{BASE_URL}/stories/895/board/posts/39"
PROJECT_COMMENTS_URL = f"{PROJECT_URL}/comments"
STORY_COMMENTS_URL = f"{STORY_URL}/comments"

COMMENTS = [
    {
        "id": 1,
        "contents": "First comment",
        "writer": {"userId": "u2", "sn": "S0002", "name": "Lee Example"},
        "createdTime": "2999-01-02T04:00:00",
        "updatedTime": "2999-01-02T04:00:00",
        "managable": False,
    },
    {
        "id": 2,
        "contents": "Edited [@Kim Example](mention:u1)",
        "writer": {"userId": "u1", "name": "Kim Example"},
        "createdTime": "2999-01-02T05:00:00",
        "updatedTime": "2999-01-02T05:30:00",
        "managable": False,
    },
]


@pytest.fixture
async def client():
    """A client pointed at a synthetic base URL with retries reduced to one attempt."""
    devcenter = DevcenterClient(
        base_url=BASE_URL,
        access_key="test-key",
        max_retries=1,
        retry_min_wait=0.0,
        retry_max_wait=0.0,
    )
    try:
        yield devcenter
    finally:
        await devcenter.close()


def project_detail(**overrides):
    detail = {
        "id": 39,
        "projectId": 90,
        "projectName": "Enterprise 2999.1 Release",
        "type": "OPINION",
        "title": "Project level opinion",
        "contents": "Body with [@Lee Example](mention:u2) and a [link](https://example.test/a).",
        "writer": {"userId": "u2", "sn": "S0002", "name": "Lee Example"},
        "techGroups": [],
        "createdTime": "2999-01-03T00:00:00",
        "updatedTime": "2999-01-03T00:00:00",
        "resolved": True,
    }
    detail.update(overrides)
    return detail


def story_detail(**overrides):
    detail = {
        "id": 39,
        "storyId": 895,
        "storyName": "Example story",
        "issueKey": "EXAMPLE-1",
        "projectId": 90,
        "projectName": "Enterprise 2999.1 Release",
        "type": "QUESTION",
        "title": "Example question",
        "contents": "## Background\nBody with [@Lee Example](mention:u2).",
        "writer": {"userId": "u1", "sn": "S0001", "name": "Kim Example"},
        "techGroups": [{"order": 1, "code": "DESIGN", "name": "Design"}],
        "createdTime": "2999-01-02T03:04:05.123456",
        "updatedTime": "2999-01-02T03:10:00",
        "resolved": False,
    }
    detail.update(overrides)
    return detail


def without(payload, *keys):
    return {key: value for key, value in payload.items() if key not in keys}


async def test_get_post_project_source_requests_project_board(client, httpx_mock):
    httpx_mock.add_response(method="GET", url=PROJECT_URL, json=project_detail())

    detail = await client.get_post("PROJECT", 90, None, 39)

    assert detail == project_detail()
    assert [str(request.url) for request in httpx_mock.get_requests()] == [PROJECT_URL]


async def test_get_post_story_source_requests_story_board(client, httpx_mock):
    httpx_mock.add_response(method="GET", url=STORY_URL, json=story_detail())

    detail = await client.get_post("STORY", 90, 895, 39)

    assert detail == story_detail()
    assert [str(request.url) for request in httpx_mock.get_requests()] == [STORY_URL]
    assert httpx_mock.get_requests(url=PROJECT_URL) == []


@pytest.mark.parametrize("source", ["PROJECT", "project", "Project", "pRoJeCt"])
async def test_get_post_project_source_is_case_insensitive(client, httpx_mock, source):
    httpx_mock.add_response(method="GET", url=PROJECT_URL, json=project_detail())

    assert await client.get_post(source, 90, None, 39) == project_detail()
    assert httpx_mock.get_requests(url=STORY_URL) == []


@pytest.mark.parametrize("source", ["STORY", "story", "Story", "sToRy"])
async def test_get_post_story_source_is_case_insensitive(client, httpx_mock, source):
    httpx_mock.add_response(method="GET", url=STORY_URL, json=story_detail())

    assert await client.get_post(source, 90, 895, 39) == story_detail()
    assert httpx_mock.get_requests(url=PROJECT_URL) == []


@pytest.mark.parametrize(
    ("project_id", "story_id", "post_id", "detail"),
    [
        (90, None, 39, project_detail()),
        ("90", None, "39", project_detail(id=39, projectId=90)),
        (90, None, 39, project_detail(id="39", projectId="90")),
    ],
)
async def test_get_post_compares_ids_as_strings(client, httpx_mock, project_id, story_id, post_id, detail):
    httpx_mock.add_response(method="GET", url=PROJECT_URL, json=detail)

    assert await client.get_post("PROJECT", project_id, story_id, post_id) == detail


@pytest.mark.parametrize(
    ("source", "story_id", "url", "payload"),
    [
        ("PROJECT", None, PROJECT_URL, project_detail(id=40, projectId=90)),
        ("STORY", 895, STORY_URL, story_detail(id=40, storyId=895)),
    ],
)
async def test_get_post_raises_routing_error_when_detail_id_differs(client, httpx_mock, source, story_id, url, payload):
    httpx_mock.add_response(method="GET", url=url, json=payload)

    with pytest.raises(DevcenterRoutingError):
        await client.get_post(source, 90, story_id, 39)

    assert len(httpx_mock.get_requests()) == 1


@pytest.mark.parametrize(
    ("source", "story_id", "url", "payload"),
    [
        ("STORY", 895, STORY_URL, story_detail(storyId=896)),
        ("PROJECT", None, PROJECT_URL, project_detail(projectId=91)),
    ],
)
async def test_get_post_raises_routing_error_when_board_owner_differs(
    client, httpx_mock, source, story_id, url, payload
):
    httpx_mock.add_response(method="GET", url=url, json=payload)

    with pytest.raises(DevcenterRoutingError):
        await client.get_post(source, 90, story_id, 39)


@pytest.mark.parametrize(
    ("detail", "rejected"),
    [
        (project_detail(storyId=895), True),
        (without(project_detail(), "storyId"), False),
        (project_detail(storyId=None), False),
    ],
)
async def test_get_post_project_source_routes_by_absent_story_id(client, httpx_mock, detail, rejected):
    httpx_mock.add_response(method="GET", url=PROJECT_URL, json=detail)

    if rejected:
        with pytest.raises(DevcenterRoutingError):
            await client.get_post("PROJECT", 90, None, 39)
    else:
        assert await client.get_post("PROJECT", 90, None, 39) == detail


async def test_get_post_accepts_project_detail_without_project_id(client, httpx_mock):
    payload = without(project_detail(), "projectId")
    httpx_mock.add_response(method="GET", url=PROJECT_URL, json=payload)

    assert await client.get_post("PROJECT", 90, None, 39) == payload


@pytest.mark.parametrize("payload", [without(story_detail(), "storyId"), story_detail(storyId=None)])
async def test_get_post_rejects_story_detail_without_story_id(client, httpx_mock, payload):
    httpx_mock.add_response(method="GET", url=STORY_URL, json=payload)

    with pytest.raises(DevcenterRoutingError):
        await client.get_post("STORY", 90, 895, 39)

    assert len(httpx_mock.get_requests()) == 1


@pytest.mark.parametrize(
    ("payload", "rejected"),
    [
        (story_detail(projectId=91), True),
        (story_detail(projectId=90), False),
        (without(story_detail(), "projectId"), False),
    ],
)
async def test_get_post_story_detail_project_id_must_match_when_present(client, httpx_mock, payload, rejected):
    httpx_mock.add_response(method="GET", url=STORY_URL, json=payload)

    if rejected:
        with pytest.raises(DevcenterRoutingError):
            await client.get_post("STORY", 90, 895, 39)
    else:
        assert await client.get_post("STORY", 90, 895, 39) == payload


@pytest.mark.parametrize(
    ("source", "story_id"),
    [("STORY", None), ("story", None), ("COMMENT", 895), ("PROJECTS", 895), ("", None)],
)
async def test_get_post_rejects_unroutable_request_before_any_http_call(client, httpx_mock, source, story_id):
    with pytest.raises(ValueError) as excinfo:
        await client.get_post(source, 90, story_id, 39)

    assert not isinstance(excinfo.value, DevcenterRoutingError)
    assert httpx_mock.get_requests() == []


@pytest.mark.parametrize(
    ("source", "story_id", "url"),
    [
        ("PROJECT", None, PROJECT_COMMENTS_URL),
        ("project", None, PROJECT_COMMENTS_URL),
        ("STORY", 895, STORY_COMMENTS_URL),
        ("story", 895, STORY_COMMENTS_URL),
    ],
)
async def test_list_comments_appends_comments_to_the_post_path(client, httpx_mock, source, story_id, url):
    httpx_mock.add_response(method="GET", url=url, json=COMMENTS)

    comments = await client.list_comments(source, 90, story_id, 39)

    assert [comment["id"] for comment in comments] == [1, 2]
    assert [comment["contents"] for comment in comments] == ["First comment", "Edited [@Kim Example](mention:u1)"]
    assert comments == COMMENTS
    assert [str(request.url) for request in httpx_mock.get_requests()] == [url]


@pytest.mark.parametrize("payload", [{"list": COMMENTS}, {"total": 2}, "not-a-list", 7])
async def test_list_comments_rejects_payload_that_is_not_a_list(client, httpx_mock, payload):
    httpx_mock.add_response(method="GET", url=PROJECT_COMMENTS_URL, json=payload)

    with pytest.raises(ValueError) as excinfo:
        await client.list_comments("PROJECT", 90, None, 39)

    assert not isinstance(excinfo.value, DevcenterRoutingError)


@pytest.mark.parametrize(
    ("source", "story_id"),
    [("STORY", None), ("story", None), ("UNKNOWN", 895), ("", None)],
)
async def test_list_comments_rejects_unroutable_request_before_any_http_call(client, httpx_mock, source, story_id):
    with pytest.raises(ValueError) as excinfo:
        await client.list_comments(source, 90, story_id, 39)

    assert not isinstance(excinfo.value, DevcenterRoutingError)
    assert httpx_mock.get_requests() == []
