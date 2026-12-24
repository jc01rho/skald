import re

from skald_worker.clients.devcenter import DevcenterClient

BASE_URL = "https://devcenter.example.test/api/backend"
ACCESS_KEY = "test-key"


def _client() -> DevcenterClient:
    return DevcenterClient(base_url=BASE_URL, access_key=ACCESS_KEY, page_size=100, max_retries=1)


async def test_list_stories_and_story_comments_paths(httpx_mock):
    httpx_mock.add_response(
        url=re.compile(rf"^{re.escape(BASE_URL)}/stories\?page=1&size=100$"),
        json={"list": [{"id": 820, "project": {"id": 88}}], "total": 1},
    )
    httpx_mock.add_response(
        url=f"{BASE_URL}/stories/820/comments",
        json=[{"id": 467, "contents": "기획 검토 의견"}],
    )
    client = _client()
    try:
        stories = await client.list_stories()
        comments = await client.list_story_comments(820)
    finally:
        await client.close()

    assert stories[0]["id"] == 820
    assert comments[0]["id"] == 467


async def test_list_project_tasks_and_task_reports_paths(httpx_mock):
    httpx_mock.add_response(
        url=re.compile(rf"^{re.escape(BASE_URL)}/tasks\?.*projectId=88.*$"),
        json={"list": [{"id": 3564}], "total": 1},
    )
    httpx_mock.add_response(
        url=f"{BASE_URL}/tasks/3564/reports",
        json=[{"id": 11309, "title": "개발 설계 및 문서 작성"}],
    )
    client = _client()
    try:
        tasks = await client.list_project_tasks(88)
        reports = await client.list_task_reports(3564)
    finally:
        await client.close()

    assert tasks[0]["id"] == 3564
    assert reports[0]["id"] == 11309
