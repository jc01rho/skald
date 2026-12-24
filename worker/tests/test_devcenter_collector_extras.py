from unittest.mock import AsyncMock, patch

import pytest

from skald_worker.clients.devcenter import DevcenterClient
from skald_worker.clients.skald import SkaldClient
from skald_worker.collectors.devcenter_collector import DevcenterCollector

WEB_BASE_URL = "https://devcenter.example.test"
PROJECT = {
    "id": 88,
    "name": "Enterprise 2608.1 Release",
    "type": "PRODUCT",
    "product": {"id": 1, "code": "ENTERPRISE", "name": "Enterprise"},
}
STORY = {
    "id": 820,
    "name": "이슈 검출 규칙 설명 및 예시 수정 시 보고서에도 반영",
    "status": "COMPLETED",
    "project": {"id": 88, "name": "Enterprise 2608.1 Release"},
    "issues": [{"key": "SPARROW-11006", "name": "요구사항"}],
    "createdTime": "2026-06-15T11:39:46.337104",
    "updatedTime": "2026-07-06T01:28:05.125439",
}
COMMENTS = [
    {
        "id": 467,
        "type": "NOTICE",
        "contents": "기획 검토 의견입니다.",
        "writer": {"name": "윤종원"},
        "createdTime": "2026-07-14T22:16:06.172262",
        "updatedTime": "2026-07-14T22:16:17.16611",
    }
]
TASK = {
    "id": 3564,
    "name": "기획 검토 및 개발 설계",
    "status": "COMPLETED",
    "note": "SPARROW-11006",
    "goals": [{"type": "BASIC", "note": "요구사항 대응을 위한 기획 검토"}],
    "project": {"id": 88, "name": "Enterprise 2608.1 Release"},
    "story": {"id": 820, "name": STORY["name"], "issues": [{"key": "SPARROW-11006"}]},
    "techGroup": {"code": "SERVER", "name": "서버"},
    "assignee": {"name": "강희수"},
    "createdTime": "2026-07-14T11:13:00.550992",
    "updatedTime": "2026-08-07T15:06:27.464607",
}
REPORTS = [
    {
        "id": 11309,
        "title": "개발 설계 및 문서 작성",
        "note": "- 주요 로직 흐름 도식화",
        "reporter": {"name": "강희수"},
        "createdTime": "2026-07-23T19:22:12.052401",
        "updatedTime": "2026-07-23T19:25:41.656182",
    }
]


def _client(*, comments=COMMENTS, reports=REPORTS, stories=None, tasks=None) -> AsyncMock:
    client = AsyncMock(spec=DevcenterClient)
    client.list_projects.return_value = [PROJECT]
    client.list_board_items.return_value = []
    client.list_stories.return_value = [STORY] if stories is None else stories
    client.list_project_tasks.return_value = [TASK] if tasks is None else tasks
    client.list_story_comments.return_value = comments
    client.list_task_reports.return_value = reports
    return client


@pytest.fixture
def skald_client():
    client = AsyncMock(spec=SkaldClient)
    client.upsert_memo.return_value = {"uuid": "memo-1"}
    with patch("skald_worker.collectors.devcenter_collector.get_skald_client", return_value=client):
        yield client


def _collector(client: AsyncMock) -> DevcenterCollector:
    return DevcenterCollector(
        client=client,
        web_base_url=WEB_BASE_URL,
        product_codes=["ENTERPRISE"],
        request_delay=0.0,
    )


async def test_sync_all_collects_story_comments_and_task_reports(skald_client):
    result = await _collector(_client()).sync_all()

    assert result == {"total": 2, "processed": 2, "failed": 0}
    calls = skald_client.upsert_memo.await_args_list
    assert [c.kwargs["reference_id"] for c in calls] == [
        "devcenter:story:820:comments",
        "devcenter:task:3564:reports",
    ]
    story_memo, task_memo = calls[0].kwargs, calls[1].kwargs
    assert story_memo["title"] == "[스토리 댓글] 이슈 검출 규칙 설명 및 예시 수정 시 보고서에도 반영"
    assert story_memo["metadata"]["doc_type"] == "story-comments"
    assert story_memo["metadata"]["source_url"] == f"{WEB_BASE_URL}/stories/820/details"
    assert story_memo["metadata"]["issue_key"] == "SPARROW-11006"
    assert story_memo["metadata"]["comment_count"] == 1
    assert "기획 검토 의견입니다." in story_memo["content"]
    assert story_memo["source"] == "devcenter"
    assert task_memo["title"] == "[태스크 보고서] 기획 검토 및 개발 설계"
    assert task_memo["metadata"]["doc_type"] == "task-reports"
    assert task_memo["metadata"]["source_url"] == f"{WEB_BASE_URL}/tasks/3564"
    assert task_memo["metadata"]["report_count"] == 1
    assert task_memo["metadata"]["assignee"] == "강희수"
    assert "개발 설계 및 문서 작성" in task_memo["content"]
    assert "주요 로직 흐름 도식화" in task_memo["content"]
    assert "devcenter-task-reports" in task_memo["tags"]


async def test_sync_all_skips_empty_story_comments_and_task_reports(skald_client):
    client = _client(comments=[], reports=[])

    result = await _collector(client).sync_all()

    assert result == {"total": 0, "processed": 0, "failed": 0}
    skald_client.upsert_memo.assert_not_awaited()


async def test_sync_all_counts_story_comment_listing_failure(skald_client):
    client = _client()
    client.list_story_comments.side_effect = RuntimeError("comments down")

    result = await _collector(client).sync_all()

    assert result == {"total": 2, "processed": 1, "failed": 1}
    assert skald_client.upsert_memo.await_args.kwargs["reference_id"] == "devcenter:task:3564:reports"
