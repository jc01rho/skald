"""Tests for DevcenterCollector.sync_post and sync_all."""

from typing import Any
from unittest.mock import AsyncMock, call, patch

import pytest

from skald_worker.circuit_breaker import CircuitBreakerError
from skald_worker.clients.devcenter import DevcenterClient
from skald_worker.clients.skald import SkaldClient
from skald_worker.collectors.devcenter_collector import CIRCUIT_MAX_WAITS, DevcenterCollector

WEB_BASE_URL = "https://devcenter.example.test"
PROJECT_ID = 90
OTHER_PROJECT_ID = 91
STORY_ID = 895
POST_ID = 39

GET_POST_ARGUMENTS = ("source", "project_id", "story_id", "post_id")
UPSERT_ARGUMENTS = ("title", "content", "reference_id", "source", "metadata", "tags")

PROJECT = {
    "id": PROJECT_ID,
    "name": "Enterprise 2999.1 Release",
    "type": "PRODUCT",
    "product": {"id": 1, "code": "ENTERPRISE", "name": "Enterprise"},
}

OTHER_PROJECT = {**PROJECT, "id": OTHER_PROJECT_ID, "name": "Enterprise 3000.1 Release"}

STORY_ITEM = {
    "id": POST_ID,
    "source": "STORY",
    "type": "QUESTION",
    "title": "Example question",
    "writer": {"userId": "u1", "sn": "S0001", "name": "Kim Example", "email": "kim@example.test"},
    "techGroups": [{"code": "DESIGN", "name": "Design"}],
    "commentCount": 2,
    "createdTime": "2999-01-02T03:04:05.123456",
    "updatedTime": "2999-01-02T03:10:00",
    "storyId": STORY_ID,
    "storyName": "Example story",
    "issueKey": "EXAMPLE-1",
    "resolved": False,
}

PROJECT_ITEM = {
    "id": POST_ID,
    "source": "PROJECT",
    "type": "OPINION",
    "title": "Project level opinion",
    "writer": {"userId": "u2", "sn": "S0002", "name": "Lee Example"},
    "techGroups": [],
    "commentCount": 0,
    "createdTime": "2999-01-03T00:00:00",
    "updatedTime": "2999-01-03T00:00:00",
    "resolved": True,
}

STORY_POST = {
    "id": POST_ID,
    "storyId": STORY_ID,
    "storyName": "Example story",
    "issueKey": "EXAMPLE-1",
    "projectId": PROJECT_ID,
    "projectName": "Enterprise 2999.1 Release",
    "type": "QUESTION",
    "title": "Example question",
    "contents": "## Background\nBody with [@Lee Example](mention:u2).",
    "writer": {"userId": "u1", "sn": "S0001", "name": "Kim Example", "email": "kim@example.test"},
    "techGroups": [{"order": 1, "code": "DESIGN", "name": "Design"}],
    "createdTime": "2999-01-02T03:04:05.123456",
    "updatedTime": "2999-01-02T03:10:00",
    "resolved": False,
}

PROJECT_POST = {
    "id": POST_ID,
    "projectId": PROJECT_ID,
    "projectName": "Enterprise 2999.1 Release",
    "type": "OPINION",
    "title": "Project level opinion",
    "contents": "Project level body.",
    "writer": {"userId": "u2", "sn": "S0002", "name": "Lee Example"},
    "techGroups": [],
    "createdTime": "2999-01-03T00:00:00",
    "updatedTime": "2999-01-03T00:00:00",
    "resolved": True,
}

POST_BY_SOURCE = {"STORY": STORY_POST, "PROJECT": PROJECT_POST}

COMMENTS = [
    {
        "id": 1,
        "contents": "First comment",
        "writer": {"userId": "u2", "sn": "S0002", "name": "Lee Example"},
        "createdTime": "2999-01-02T04:00:00",
        "updatedTime": "2999-01-02T04:00:00",
    },
    {
        "id": 2,
        "contents": "Edited [@Kim Example](mention:u1)",
        "writer": {"userId": "u1", "name": "Kim Example"},
        "createdTime": "2999-01-02T05:00:00",
        "updatedTime": "2999-01-02T05:30:00",
    },
]

SYNC_POST_CASES = [
    pytest.param(STORY_ITEM, STORY_ID, "devcenter:board:STORY:895:39", id="story"),
    pytest.param(PROJECT_ITEM, None, "devcenter:board:PROJECT:90:39", id="project"),
]


def _arguments(mock: AsyncMock, names: tuple[str, ...]) -> dict[str, Any]:
    """Merge the positional and keyword arguments of the single awaited call."""
    args, kwargs = mock.await_args
    merged = dict(zip(names, args, strict=False))
    merged.update(kwargs)
    return merged


def _item(post_id: int) -> dict[str, Any]:
    return {**STORY_ITEM, "id": post_id, "title": f"Example post {post_id}"}


def _detail(post_id: int, source: str) -> dict[str, Any]:
    detail = {
        **STORY_POST,
        "id": post_id,
        "title": f"Example post {post_id}",
        "contents": f"Body of post {post_id}",
    }
    if source.upper() == "PROJECT":
        for key in ("storyId", "storyName", "issueKey"):
            detail.pop(key, None)
    return detail


def _board_client(
    projects: list[dict[str, Any]],
    items_by_project: dict[int, list[dict[str, Any]]],
    *,
    failing_projects: tuple[int, ...] = (),
    failing_posts: tuple[int, ...] = (),
) -> AsyncMock:
    """Return a fake devcenter client serving the given product projects and their boards."""
    client = AsyncMock(spec=DevcenterClient)
    client.list_projects.return_value = projects

    def list_board_items(project_id):
        if int(project_id) in failing_projects:
            raise RuntimeError("board listing failed")
        return items_by_project.get(int(project_id), [])

    def get_post(source, project_id, story_id, post_id):
        if int(post_id) in failing_posts:
            raise RuntimeError(f"post {post_id} is unavailable")
        return _detail(int(post_id), source)

    client.list_board_items.side_effect = list_board_items
    client.get_post.side_effect = get_post
    client.list_comments.side_effect = lambda source, project_id, story_id, post_id: COMMENTS
    client.list_stories.return_value = []
    client.list_project_tasks.return_value = []
    return client


@pytest.fixture
def skald_client():
    client = AsyncMock(spec=SkaldClient)
    client.upsert_memo.return_value = {"uuid": "memo-1"}
    with patch("skald_worker.collectors.devcenter_collector.get_skald_client", return_value=client):
        yield client


@pytest.fixture
def sleep_mock():
    with patch("skald_worker.collectors.devcenter_collector.asyncio.sleep", new_callable=AsyncMock) as mock_sleep:
        yield mock_sleep


@pytest.fixture
def make_collector():
    def _make(
        client: AsyncMock,
        request_delay: float = 0.0,
        product_codes: list[str] | None = None,
    ) -> DevcenterCollector:
        return DevcenterCollector(
            client=client,
            web_base_url=WEB_BASE_URL,
            product_codes=["ENTERPRISE"] if product_codes is None else product_codes,
            request_delay=request_delay,
        )

    return _make


class TestSyncPost:
    @pytest.mark.parametrize(("item", "expected_story_id", "expected_reference_id"), SYNC_POST_CASES)
    async def test_fetches_detail_and_comments_by_board_identity(
        self, skald_client, make_collector, item, expected_story_id, expected_reference_id
    ):
        client = AsyncMock(spec=DevcenterClient)
        client.get_post.return_value = POST_BY_SOURCE[item["source"]]
        client.list_comments.return_value = COMMENTS

        await make_collector(client).sync_post(PROJECT, item)

        expected = {
            "source": item["source"],
            "project_id": PROJECT_ID,
            "story_id": expected_story_id,
            "post_id": POST_ID,
        }
        assert client.get_post.await_count == 1
        assert client.list_comments.await_count == 1
        assert _arguments(client.get_post, GET_POST_ARGUMENTS) == expected
        assert _arguments(client.list_comments, GET_POST_ARGUMENTS) == expected
        assert _arguments(skald_client.upsert_memo, UPSERT_ARGUMENTS)["reference_id"] == expected_reference_id

    async def test_upserts_one_memo_and_returns_the_result(self, skald_client, make_collector):
        client = AsyncMock(spec=DevcenterClient)
        client.get_post.return_value = STORY_POST
        client.list_comments.return_value = COMMENTS

        result = await make_collector(client).sync_post(PROJECT, STORY_ITEM)

        assert result == {"uuid": "memo-1"}
        assert skald_client.upsert_memo.await_count == 1
        arguments = _arguments(skald_client.upsert_memo, UPSERT_ARGUMENTS)
        assert arguments["source"] == "devcenter"
        assert arguments["reference_id"] == "devcenter:board:STORY:895:39"
        assert arguments["title"] == "[QUESTION] Example question"
        assert "Body with @Lee Example." in arguments["content"]
        assert "## 댓글 2개" in arguments["content"]
        assert arguments["metadata"]["product_id"] == "sparrow"
        assert arguments["metadata"]["comment_count"] == len(COMMENTS)
        assert arguments["metadata"]["source_url"] == (
            f"{WEB_BASE_URL}/projects/{PROJECT_ID}/board?postId={POST_ID}&source=STORY&storyId={STORY_ID}"
        )
        assert "devcenter" in arguments["tags"]


class TestSyncAll:
    async def test_syncs_every_post_of_every_project(self, skald_client, make_collector):
        client = _board_client(
            [PROJECT, OTHER_PROJECT],
            {PROJECT_ID: [_item(11), _item(12)], OTHER_PROJECT_ID: [_item(21)]},
        )

        result = await make_collector(client).sync_all()

        assert result == {"total": 3, "processed": 3, "failed": 0}
        assert skald_client.upsert_memo.await_count == 3
        assert client.list_board_items.await_count == 2

    async def test_counts_a_failed_post_and_still_syncs_the_rest(self, skald_client, make_collector):
        client = _board_client(
            [PROJECT],
            {PROJECT_ID: [_item(11), _item(12), _item(13)]},
            failing_posts=(12,),
        )

        result = await make_collector(client).sync_all()

        assert result == {"total": 3, "processed": 2, "failed": 1}
        reference_ids = [call_.kwargs["reference_id"] for call_ in skald_client.upsert_memo.await_args_list]
        assert reference_ids == ["devcenter:board:STORY:895:11", "devcenter:board:STORY:895:13"]

    async def test_counts_a_failed_board_listing_and_syncs_the_next_project(self, skald_client, make_collector):
        client = _board_client(
            [PROJECT, OTHER_PROJECT],
            {OTHER_PROJECT_ID: [_item(21), _item(22), _item(23)]},
            failing_projects=(PROJECT_ID,),
        )

        result = await make_collector(client).sync_all()

        assert result == {"total": 4, "processed": 3, "failed": 1}
        assert skald_client.upsert_memo.await_count == 3

    async def test_propagates_a_collect_projects_failure(self, skald_client, make_collector):
        client = _board_client([PROJECT], {PROJECT_ID: [_item(11)]})
        collector = make_collector(client)

        with (
            patch.object(collector, "collect_projects", new=AsyncMock(side_effect=RuntimeError("projects down"))),
            pytest.raises(RuntimeError, match="projects down"),
        ):
            await collector.sync_all()

        client.list_board_items.assert_not_awaited()
        skald_client.upsert_memo.assert_not_awaited()

    async def test_sleeps_once_per_attempted_post(self, skald_client, sleep_mock, make_collector):
        client = _board_client(
            [PROJECT],
            {PROJECT_ID: [_item(11), _item(12), _item(13)]},
            failing_posts=(12,),
        )

        result = await make_collector(client, request_delay=0.5).sync_all()

        assert result == {"total": 3, "processed": 2, "failed": 1}
        assert sleep_mock.await_count == 3
        assert sleep_mock.await_args_list == [call(0.5), call(0.5), call(0.5)]

    async def test_zero_delay_never_sleeps(self, skald_client, sleep_mock, make_collector):
        client = _board_client([PROJECT], {PROJECT_ID: [_item(11), _item(12)]})

        result = await make_collector(client, request_delay=0.0).sync_all()

        assert result == {"total": 2, "processed": 2, "failed": 0}
        sleep_mock.assert_not_awaited()

    async def test_rejects_an_empty_product_code_list_before_any_request(self, skald_client, make_collector):
        client = _board_client([PROJECT], {PROJECT_ID: [_item(11)]})

        with pytest.raises(ValueError, match="product code"):
            await make_collector(client, product_codes=[]).sync_all()

        client.list_projects.assert_not_awaited()
        client.list_board_items.assert_not_awaited()
        skald_client.upsert_memo.assert_not_awaited()

    async def test_rejects_an_unmapped_product_code_before_any_request(self, skald_client, make_collector):
        client = _board_client([PROJECT], {PROJECT_ID: [_item(11)]})

        with pytest.raises(ValueError, match="SECUREHUB"):
            await make_collector(client, product_codes=["ENTERPRISE", "SECUREHUB"]).sync_all()

        client.list_projects.assert_not_awaited()
        client.list_board_items.assert_not_awaited()
        skald_client.upsert_memo.assert_not_awaited()

    async def test_waits_out_an_open_circuit_and_retries_the_same_post(self, skald_client, sleep_mock, make_collector):
        client = _board_client([PROJECT], {PROJECT_ID: [_item(11)]})
        skald_client.upsert_memo.side_effect = [CircuitBreakerError("skald-api", 1.5), {"uuid": "memo-1"}]

        result = await make_collector(client, request_delay=0.0).sync_all()

        assert result == {"total": 1, "processed": 1, "failed": 0}
        assert client.get_post.await_count == 1
        assert client.list_comments.await_count == 1
        assert skald_client.upsert_memo.await_count == 2
        assert sleep_mock.await_args_list == [call(1.5)]

    async def test_stops_the_run_when_the_circuit_stays_open(self, skald_client, sleep_mock, make_collector):
        client = _board_client([PROJECT], {PROJECT_ID: [_item(11), _item(12)]})
        blocked_reference = "devcenter:board:STORY:895:11"

        def upsert(**kwargs: Any) -> dict[str, Any]:
            if kwargs["reference_id"] == blocked_reference:
                raise CircuitBreakerError("skald-api", 1.5)
            return {"uuid": "memo-12"}

        skald_client.upsert_memo.side_effect = upsert

        with pytest.raises(CircuitBreakerError):
            await make_collector(client, request_delay=0.0).sync_all()

        assert sleep_mock.await_args_list == [call(1.5)] * CIRCUIT_MAX_WAITS
        assert client.get_post.await_count == 1
        assert client.list_comments.await_count == 1
        assert skald_client.upsert_memo.await_count == CIRCUIT_MAX_WAITS + 1
        reference_ids = [call_.kwargs["reference_id"] for call_ in skald_client.upsert_memo.await_args_list]
        assert reference_ids == [blocked_reference] * (CIRCUIT_MAX_WAITS + 1)
        # The run stops at the blocked post, so the second post is never fetched.
        assert [call_.kwargs["post_id"] for call_ in client.get_post.await_args_list] == [11]
