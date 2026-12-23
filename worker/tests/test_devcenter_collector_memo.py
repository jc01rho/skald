"""Tests for DevcenterCollector.build_memo."""

from unittest.mock import AsyncMock

import pytest

from skald_worker.clients.devcenter import DevcenterClient
from skald_worker.collectors.devcenter_collector import DevcenterCollector

WEB_BASE_URL = "https://devcenter.example.test"
PROJECT_ID = 90
STORY_ID = 895
POST_ID = 39

PROJECT = {
    "id": PROJECT_ID,
    "name": "Enterprise 2999.1 Release",
    "type": "PRODUCT",
    "status": "IN_PROGRESS",
    "product": {
        "id": 1,
        "order": 1,
        "code": "ENTERPRISE",
        "name": "Enterprise",
        "shortName": "ENT",
        "jiraProjectKey": "EXAMPLE",
        "spmsCode": "enterprise",
    },
}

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
    "requiredTechGroupCount": 1,
    "answeredTechGroupCount": 1,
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
    "contents": "## Background\nBody with [@Lee Example](mention:u2) and a [link](https://example.test/a).",
    "writer": {"userId": "u1", "sn": "S0001", "name": "Kim Example", "email": "kim@example.test"},
    "techGroups": [{"order": 1, "code": "DESIGN", "name": "Design"}],
    "createdTime": "2999-01-02T03:04:05.123456",
    "updatedTime": "2999-01-02T03:10:00",
    "resolved": False,
    "requiredTechGroupCount": 1,
    "answeredTechGroupCount": 1,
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

BOARD_CASES = [
    pytest.param(STORY_ITEM, STORY_POST, id="story"),
    pytest.param(PROJECT_ITEM, PROJECT_POST, id="project"),
]

TITLED_BOARD_CASES = [
    pytest.param(STORY_ITEM, STORY_POST, "[QUESTION] Example question", id="story"),
    pytest.param(PROJECT_ITEM, PROJECT_POST, "[OPINION] Project level opinion", id="project"),
]


@pytest.fixture
def collector():
    return DevcenterCollector(
        client=AsyncMock(spec=DevcenterClient),
        web_base_url=WEB_BASE_URL,
        product_codes=["ENTERPRISE"],
        request_delay=0.0,
    )


DETAIL_HEADER_KEYS = ("projectId", "projectName", "storyId", "storyName", "issueKey")


def memo_for(collector: DevcenterCollector, item: dict, post: dict) -> tuple:
    return collector.build_memo(PROJECT, item, post, COMMENTS)


def story_detail_without_header_fields(**overrides) -> dict:
    detail = {key: value for key, value in STORY_POST.items() if key not in DETAIL_HEADER_KEYS}
    detail.update(overrides)
    return detail


def header_lines(content: str, label: str) -> list[str]:
    return [line for line in content.splitlines() if line.startswith(f"> {label}: ")]


@pytest.mark.parametrize(("item", "post", "expected_title"), TITLED_BOARD_CASES)
def test_build_memo_title_uses_the_upper_cased_post_type(collector, item, post, expected_title):
    title, _, _, _, _ = memo_for(collector, item, post)

    assert title == expected_title
    assert title.startswith(f"[{post['type'].upper()}] ")


@pytest.mark.parametrize(("item", "post"), BOARD_CASES)
def test_build_memo_content_starts_with_the_title_heading_and_holds_the_comments(collector, item, post):
    title, content, _, _, _ = memo_for(collector, item, post)

    assert content.splitlines()[0] == f"# {title}"
    assert "First comment" in content
    assert "@Kim Example" in content
    assert "mention:" not in content


def test_build_memo_without_comments_reports_zero_and_omits_the_comment_section(collector):
    _, content, _, metadata, _ = collector.build_memo(PROJECT, PROJECT_ITEM, PROJECT_POST, [])

    assert metadata["comment_count"] == 0
    assert "## 댓글" not in content


@pytest.mark.parametrize(
    ("item", "post", "expected_reference_id"),
    [
        pytest.param(STORY_ITEM, STORY_POST, "devcenter:board:STORY:895:39", id="story"),
        pytest.param(PROJECT_ITEM, PROJECT_POST, "devcenter:board:PROJECT:90:39", id="project"),
    ],
)
def test_build_memo_reference_id_names_the_board_parent_and_post(collector, item, post, expected_reference_id):
    _, _, reference_id, _, _ = memo_for(collector, item, post)

    assert reference_id == expected_reference_id


def test_build_memo_reference_ids_of_the_two_boards_with_the_same_post_number_differ(collector):
    _, _, story_reference_id, _, _ = memo_for(collector, STORY_ITEM, STORY_POST)
    _, _, project_reference_id, _, _ = memo_for(collector, PROJECT_ITEM, PROJECT_POST)

    assert story_reference_id != project_reference_id


@pytest.mark.parametrize(("item", "post"), BOARD_CASES)
def test_build_memo_metadata_carries_the_search_contract(collector, item, post):
    _, _, _, metadata, _ = memo_for(collector, item, post)

    assert metadata["doc_type"] == "board-post"
    assert metadata["product_id"] == "sparrow"
    assert metadata["product_code"] == "ENTERPRISE"
    assert metadata["source_url"].startswith(WEB_BASE_URL)
    assert "postId=39" in metadata["source_url"]
    assert metadata["post_id"] == POST_ID
    assert metadata["project_id"] == PROJECT_ID
    assert metadata["comment_count"] == len(COMMENTS)


@pytest.mark.parametrize(("item", "post"), BOARD_CASES)
def test_build_memo_tags_name_the_source_and_the_product(collector, item, post):
    _, _, _, _, tags = memo_for(collector, item, post)

    assert "devcenter" in tags
    assert "ENTERPRISE" in tags


def test_build_memo_story_source_with_surrounding_whitespace_stays_on_the_story_board(collector):
    item = {**STORY_ITEM, "source": " story "}

    _, _, reference_id, metadata, _ = memo_for(collector, item, STORY_POST)

    assert reference_id == "devcenter:board:STORY:895:39"
    assert "storyId=895" in metadata["source_url"]


@pytest.mark.parametrize(("item", "post"), BOARD_CASES)
def test_build_memo_content_carries_the_source_url_on_the_wonmun_line(collector, item, post):
    _, content, _, metadata, _ = memo_for(collector, item, post)

    wonmun_lines = [line for line in content.splitlines() if line.startswith("> 원문: ")]
    assert wonmun_lines == [f"> 원문: {metadata['source_url']}"]


def test_build_memo_story_metadata_adds_story_keys_and_url(collector):
    _, _, _, metadata, _ = memo_for(collector, STORY_ITEM, STORY_POST)

    assert metadata["board_source"] == "STORY"
    assert metadata["story_id"] == STORY_ID
    assert metadata["story_name"] == "Example story"
    assert metadata["issue_key"] == "EXAMPLE-1"
    assert "storyId=895" in metadata["source_url"]


def test_build_memo_project_metadata_omits_story_keys(collector):
    _, _, _, metadata, _ = memo_for(collector, PROJECT_ITEM, PROJECT_POST)

    assert metadata["board_source"] == "PROJECT"
    assert "storyId=" not in metadata["source_url"]
    for key in ("story_id", "story_name", "issue_key"):
        assert key not in metadata


def test_build_memo_story_detail_without_header_fields_falls_back_to_the_project_and_item(collector):
    detail = story_detail_without_header_fields()

    _, content, _, metadata, _ = memo_for(collector, STORY_ITEM, detail)

    assert header_lines(content, "프로젝트") == ["> 프로젝트: Enterprise 2999.1 Release(90)"]
    assert header_lines(content, "스토리") == ["> 스토리: Example story(895)"]
    assert header_lines(content, "이슈키") == ["> 이슈키: EXAMPLE-1"]
    assert metadata["story_id"] == STORY_ID
    assert metadata["story_name"] == "Example story"
    assert metadata["issue_key"] == "EXAMPLE-1"


def test_build_memo_story_detail_values_win_over_the_list_item(collector):
    detail = story_detail_without_header_fields(
        projectName="Detail project",
        storyName="Detail story",
        issueKey="EXAMPLE-2",
    )

    _, content, _, metadata, _ = memo_for(collector, STORY_ITEM, detail)

    assert header_lines(content, "프로젝트") == ["> 프로젝트: Detail project(90)"]
    assert header_lines(content, "스토리") == ["> 스토리: Detail story(895)"]
    assert header_lines(content, "이슈키") == ["> 이슈키: EXAMPLE-2"]
    assert metadata["story_name"] == "Detail story"
    assert metadata["issue_key"] == "EXAMPLE-2"


def test_build_memo_header_and_metadata_reflect_answer_status(collector):
    _, story_content, _, story_metadata, _ = memo_for(collector, STORY_ITEM, STORY_POST)
    _, project_content, _, project_metadata, _ = memo_for(collector, PROJECT_ITEM, PROJECT_POST)

    assert header_lines(story_content, "상태") == ["> 상태: 답변 완료 (1/1) / 댓글 2 / 담당 그룹: Design"]
    assert story_metadata["answer_status"] == "COMPLETED"
    assert story_metadata["required_tech_group_count"] == 1
    assert story_metadata["answered_tech_group_count"] == 1
    assert header_lines(project_content, "상태")[0].startswith("> 상태: 해결됨 / 댓글 2 /")
    assert project_metadata["answer_status"] == "RESOLVED"


def test_build_memo_detail_without_answer_counts_falls_back_to_item(collector):
    detail = {
        key: value
        for key, value in STORY_POST.items()
        if key not in ("requiredTechGroupCount", "answeredTechGroupCount")
    }

    _, content, _, metadata, _ = memo_for(collector, STORY_ITEM, detail)

    assert header_lines(content, "상태")[0].startswith("> 상태: 답변 완료 (1/1) /")
    assert metadata["answer_status"] == "COMPLETED"


@pytest.mark.parametrize(
    ("detail_resolved", "item_resolved", "expected_status", "expected_label"),
    [
        pytest.param(None, True, "RESOLVED", "해결됨", id="item-fallback"),
        pytest.param(False, True, "COMPLETED", "답변 완료 (1/1)", id="detail-wins"),
    ],
)
def test_build_memo_resolved_flag_comes_from_the_detail_then_the_item(
    collector, detail_resolved, item_resolved, expected_status, expected_label
):
    detail = {**STORY_POST, "resolved": detail_resolved}
    item = {**STORY_ITEM, "resolved": item_resolved}

    _, content, _, metadata, _ = memo_for(collector, item, detail)

    assert header_lines(content, "상태")[0].startswith(f"> 상태: {expected_label} /")
    assert metadata["answer_status"] == expected_status
    assert metadata["resolved"] is (expected_status == "RESOLVED")


def test_build_memo_story_item_without_story_id_raises(collector):
    item = {key: value for key, value in STORY_ITEM.items() if key != "storyId"}

    with pytest.raises(ValueError):
        memo_for(collector, item, STORY_POST)


def test_build_memo_unmapped_product_code_raises(collector):
    project = {**PROJECT, "product": {**PROJECT["product"], "code": "SECUREHUB"}}

    with pytest.raises(ValueError):
        collector.build_memo(project, STORY_ITEM, STORY_POST, COMMENTS)
