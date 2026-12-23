"""Tests for devcenter board post Markdown rendering."""

import pytest

from skald_worker.utils.devcenter_markdown import render_post_markdown

WORKED_EXAMPLE = """\
# [QUESTION] Example question

> 출처: devcenter STORY 게시판
> 프로젝트: Enterprise 2999.1 Release(90)
> 스토리: Example story(895)
> 이슈키: EXAMPLE-1
> 게시글: 39
> 작성자: Kim Example
> 작성: 2999-01-02 03:04:05 / 최종수정: 2999-01-02 03:10:00
> 상태: 미답변 (0/1) / 댓글 2 / 담당 그룹: Design

## 본문

## Background
Body with @Lee Example and a [link](https://example.test/a).

## 댓글 2개

### 1. Lee Example · 2999-01-02 04:00:00

First comment

---

### 2. Kim Example · 2999-01-02 05:00:00 (수정 2999-01-02 05:30:00)

Edited @Kim Example
"""


@pytest.fixture
def story_detail():
    """Factory for the STORY detail payload of the spec."""

    def _make(**overrides):
        post = {
            "id": 39,
            "storyId": 895,
            "storyName": "Example story",
            "issueKey": "EXAMPLE-1",
            "projectId": 90,
            "projectName": "Enterprise 2999.1 Release",
            "type": "QUESTION",
            "title": "Example question",
            "contents": "## Background\nBody with [@Lee Example](mention:u2) and a [link](https://example.test/a).",
            "writer": {"userId": "u1", "sn": "S0001", "name": "Kim Example", "email": "kim@example.test"},
            "techGroups": [{"order": 1, "code": "DESIGN", "name": "Design"}],
            "techGroupAssignees": [],
            "requiredTechGroupCount": 1,
            "answeredTechGroupCount": 0,
            "createdTime": "2999-01-02T03:04:05.123456",
            "updatedTime": "2999-01-02T03:10:00",
            "resolved": False,
            "resolvable": True,
            "managable": False,
        }
        post.update(overrides)
        return post

    return _make


@pytest.fixture
def comments():
    """Factory for the comment list of the spec."""

    def _make():
        return [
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

    return _make


def meta_line(text, label):
    """Return the value of the '> {label}: ' header line, or None when absent."""
    prefix = f"> {label}: "
    for line in text.splitlines():
        if line.startswith(prefix):
            return line[len(prefix) :]
    return None


def without(post, *keys):
    return {key: value for key, value in post.items() if key not in keys}


def test_worked_example_renders_exact_text(story_detail, comments):
    assert render_post_markdown("STORY", story_detail(), comments()) == WORKED_EXAMPLE


def test_source_url_line_follows_source_line_and_case_is_normalized(story_detail, comments):
    url = "https://devcenter.example.test/projects/90/board?postId=39&source=STORY&storyId=895"

    lines = render_post_markdown("story", story_detail(type="question"), comments(), f"  {url} ").splitlines()

    assert lines[0] == "# [QUESTION] Example question"
    assert lines[2:5] == [
        "> 출처: devcenter STORY 게시판",
        f"> 원문: {url}",
        "> 프로젝트: Enterprise 2999.1 Release(90)",
    ]
    assert "> 스토리: Example story(895)" in lines


@pytest.mark.parametrize("source_url", ["", "   "])
def test_blank_source_url_omits_link_line(story_detail, source_url):
    assert meta_line(render_post_markdown("STORY", story_detail(), [], source_url), "원문") is None


@pytest.mark.parametrize("keep_story_fields", [False, True])
def test_project_source_has_no_story_line(story_detail, keep_story_fields):
    post = story_detail()
    if not keep_story_fields:
        post = without(post, "storyId", "storyName", "issueKey")

    text = render_post_markdown("PROJECT", post, [])

    assert meta_line(text, "출처") == "devcenter PROJECT 게시판"
    assert not any(line.startswith("> 스토리:") for line in text.splitlines())


@pytest.mark.parametrize("issue_key", [None, "", "   ", "\t\n"])
def test_missing_or_blank_issue_key_omits_line(story_detail, issue_key):
    post = story_detail(issueKey=issue_key)

    text = render_post_markdown("STORY", post, [])

    assert not any(line.startswith("> 이슈키:") for line in text.splitlines())
    assert meta_line(text, "스토리") == "Example story(895)"


def test_empty_comments_omit_comment_section(story_detail):
    text = render_post_markdown("STORY", story_detail(), [])

    assert "## 댓글" not in text
    assert "---" not in text.splitlines()
    assert meta_line(text, "상태") == "미답변 (0/1) / 댓글 0 / 담당 그룹: Design"


@pytest.mark.parametrize(
    ("overrides", "expected"),
    [
        ({"resolved": True}, "해결됨"),
        ({"resolved": True, "answeredTechGroupCount": 1}, "해결됨"),
        ({"resolved": True, "requiredTechGroupCount": 1, "answeredTechGroupCount": 0}, "해결됨"),
        ({"resolved": False, "answeredTechGroupCount": 1}, "답변 완료 (1/1)"),
        ({"resolved": False, "requiredTechGroupCount": 2, "answeredTechGroupCount": 1}, "미답변 (1/2)"),
        ({"resolved": False, "requiredTechGroupCount": 2, "answeredTechGroupCount": 0}, "미답변 (0/2)"),
        ({"resolved": False, "requiredTechGroupCount": 0, "answeredTechGroupCount": 0}, "답변 대상 없음"),
    ],
)
def test_status_line_reflects_answer_status(story_detail, comments, overrides, expected):
    text = render_post_markdown("STORY", story_detail(**overrides), comments())

    assert meta_line(text, "상태").startswith(f"{expected} /")


def test_status_line_without_answer_required_groups_says_no_answer_target(story_detail):
    post = without(story_detail(), "requiredTechGroupCount", "answeredTechGroupCount")

    text = render_post_markdown("STORY", post, [])

    assert meta_line(text, "상태").startswith("답변 대상 없음 /")


def test_status_line_without_answer_progress_fields_says_no_answer_target(story_detail):
    post = without(story_detail(), "requiredTechGroupCount", "answeredTechGroupCount")
    post["resolved"] = True

    text = render_post_markdown("STORY", post, [])

    assert meta_line(text, "상태").startswith("해결됨 /")


@pytest.mark.parametrize(
    ("tech_groups", "expected"),
    [
        ([{"name": "Design"}, {"name": "Backend"}, {"name": "Quality"}], "Design, Backend, Quality"),
        ([{"name": "Design"}], "Design"),
        ([], "없음"),
        ([{"name": "Design"}, {"name": "  "}, {"name": None}], "Design"),
    ],
)
def test_tech_groups_joined_with_comma(story_detail, tech_groups, expected):
    text = render_post_markdown("STORY", story_detail(techGroups=tech_groups), [])

    assert meta_line(text, "상태").endswith(f"/ 담당 그룹: {expected}")


@pytest.mark.parametrize("updated_time", ["", "   ", None])
def test_blank_updated_time_repeats_created_time(story_detail, updated_time):
    text = render_post_markdown("STORY", story_detail(updatedTime=updated_time), [])

    assert meta_line(text, "작성") == "2999-01-02 03:04:05 / 최종수정: 2999-01-02 03:04:05"


@pytest.mark.parametrize(
    "overrides",
    [
        {"type": None, "title": None, "contents": None, "writer": None},
        {"type": "  ", "title": "  ", "contents": "  ", "writer": {"userId": "u1", "name": "  "}},
    ],
)
def test_blank_type_title_contents_and_writer_fallbacks(story_detail, overrides):
    text = render_post_markdown("STORY", story_detail(**overrides), [])

    assert text.splitlines()[0] == "# [OTHER] (제목 없음)"
    assert "(본문 없음)" in text
    assert meta_line(text, "작성자") == "알 수 없음"


def test_missing_type_title_contents_and_writer_fallbacks(story_detail):
    post = without(story_detail(), "type", "title", "contents", "writer")

    text = render_post_markdown("STORY", post, [])

    assert text.splitlines()[0] == "# [OTHER] (제목 없음)"
    assert "(본문 없음)" in text
    assert meta_line(text, "작성자") == "알 수 없음"


def test_comment_order_is_preserved_and_blocks_separated_by_rule(story_detail, comments):
    ordered = comments()
    reordered = [ordered[1], ordered[0], {**ordered[0], "id": 3, "contents": "Third comment"}]
    reordered[2]["createdTime"] = "2999-01-02T03:00:00"
    reordered[2]["updatedTime"] = "2999-01-02T03:00:00"

    text = render_post_markdown("STORY", story_detail(), reordered)

    assert meta_line(text, "상태").startswith("미답변 (0/1) / 댓글 3 /")
    assert "## 댓글 3개" in text
    blocks = text.split("\n\n---\n\n")
    assert len(blocks) == 3
    assert "### 1. Kim Example" in blocks[0]
    assert "### 2. Lee Example" in blocks[1]
    assert "### 3. Lee Example" in blocks[2]
    assert [line for line in text.splitlines() if line == "---"] == ["---", "---"]


def test_rendering_is_deterministic_and_ends_with_single_newline(story_detail, comments):
    first = render_post_markdown("STORY", story_detail(), comments())
    second = render_post_markdown("STORY", story_detail(), comments())

    assert first == second
    assert first.endswith("Edited @Kim Example\n")
    assert not first.endswith("\n\n")
