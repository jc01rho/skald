"""Tests for devcenter board metadata and tag mapping."""

import pytest

from skald_worker.utils.devcenter_mapping import build_metadata, build_tags

SOURCE_URL = "https://devcenter.example.test/x"


def _metadata(
    *,
    source: str = "story",
    product_code: str = " enterprise ",
    project: dict | None = None,
    item: dict | None = None,
    post: dict | None = None,
    comment_count: int = 2,
) -> dict:
    return build_metadata(
        source=source,
        product_code=product_code,
        project={"id": 90, "name": "Enterprise 2999.1 Release"} if project is None else project,
        item={"storyId": 895, "storyName": "Example story", "issueKey": "EXAMPLE-1"} if item is None else item,
        post={
            "id": 39,
            "type": "question",
            "writer": {"name": " Kim Example "},
            "resolved": False,
            "createdTime": "2999-01-02T03:04:05.123456",
            "updatedTime": "2999-01-02T03:10:00",
        }
        if post is None
        else post,
        comment_count=comment_count,
        source_url=SOURCE_URL,
    )


def test_build_metadata_story_post_returns_full_metadata():
    assert _metadata() == {
        "doc_type": "board-post",
        "source_url": SOURCE_URL,
        "product_id": "sparrow",
        "product_code": "ENTERPRISE",
        "board_source": "STORY",
        "project_id": 90,
        "project_name": "Enterprise 2999.1 Release",
        "post_id": 39,
        "post_type": "QUESTION",
        "resolved": False,
        "answer_status": "NONE",
        "comment_count": 2,
        "author": "Kim Example",
        "created_time": "2999-01-02 03:04:05",
        "updated_time": "2999-01-02 03:10:00",
        "story_id": 895,
        "story_name": "Example story",
        "issue_key": "EXAMPLE-1",
    }


def test_build_metadata_project_post_has_no_story_keys():
    metadata = _metadata(
        source="PROJECT",
        item={"storyId": 895, "storyName": "Example story", "issueKey": "EXAMPLE-1"},
        post={
            "id": 39,
            "type": "opinion",
            "resolved": True,
            "storyId": 895,
            "storyName": "Example story",
            "issueKey": "EXAMPLE-1",
        },
    )

    assert metadata["board_source"] == "PROJECT"
    assert "story_id" not in metadata
    assert "story_name" not in metadata
    assert "issue_key" not in metadata
    assert metadata["post_type"] == "OPINION"
    assert metadata["resolved"] is True


@pytest.mark.parametrize(
    ("project_name", "expected"),
    [
        (None, ""),
        ("  Enterprise 2999.1 Release  ", "Enterprise 2999.1 Release"),
    ],
)
def test_build_metadata_project_name_is_stripped_text(project_name, expected):
    metadata = _metadata(project={"id": 90, "name": project_name})

    assert metadata["project_name"] == expected


@pytest.mark.parametrize(
    ("payload_key", "metadata_key", "post_value", "expected"),
    [
        ("storyId", "story_id", 999, 999),
        ("storyName", "story_name", "Post story", "Post story"),
        ("issueKey", "issue_key", "POST-1", "POST-1"),
    ],
)
def test_build_metadata_story_fields_from_post_win_over_item(payload_key, metadata_key, post_value, expected):
    post = {"id": 39, "type": "question", payload_key: post_value}

    metadata = _metadata(item={"storyId": 895, "storyName": "Item story", "issueKey": "ITEM-1"}, post=post)

    assert metadata[metadata_key] == expected


@pytest.mark.parametrize(
    ("post_extra", "item", "absent_key"),
    [
        ({"storyName": "   "}, {"storyId": 895}, "story_name"),
        ({"issueKey": ""}, {"storyId": 895}, "issue_key"),
        ({"storyName": None}, {"storyId": 895, "storyName": "\t"}, "story_name"),
        ({}, {"storyId": 895, "issueKey": "   "}, "issue_key"),
    ],
)
def test_build_metadata_omits_blank_story_fields(post_extra, item, absent_key):
    post = {"id": 39, "type": "question", "createdTime": "2999-01-02T03:04:05", **post_extra}

    metadata = _metadata(item=item, post=post)

    assert absent_key not in metadata
    assert metadata["story_id"] == 895


def test_build_metadata_missing_writer_gives_empty_author():
    metadata = _metadata(post={"id": 39, "type": "question"})

    assert metadata["author"] == ""


def test_build_metadata_missing_type_gives_default_post_type():
    metadata = _metadata(post={"id": 39, "writer": {"name": "Lee Example"}})

    assert metadata["post_type"] == "OTHER"


def test_build_metadata_unknown_product_code_raises():
    with pytest.raises(ValueError, match="UNKNOWN"):
        _metadata(product_code="UNKNOWN")


@pytest.mark.parametrize(
    ("post_extra", "expected_status", "expected_required", "expected_answered"),
    [
        ({"resolved": True}, "RESOLVED", None, None),
        ({"resolved": True, "requiredTechGroupCount": 1, "answeredTechGroupCount": 0}, "RESOLVED", 1, 0),
        ({"resolved": False, "requiredTechGroupCount": 1, "answeredTechGroupCount": 1}, "COMPLETED", 1, 1),
        ({"resolved": False, "requiredTechGroupCount": 2, "answeredTechGroupCount": 2}, "COMPLETED", 2, 2),
        ({"resolved": False, "requiredTechGroupCount": 2, "answeredTechGroupCount": 1}, "PENDING", 2, 1),
        ({"resolved": False, "requiredTechGroupCount": 1, "answeredTechGroupCount": 0}, "PENDING", 1, 0),
        ({"resolved": False, "requiredTechGroupCount": 0}, "NONE", 0, None),
        ({"resolved": False}, "NONE", None, None),
    ],
)
def test_build_metadata_answer_status_matches_devcenter(
    post_extra, expected_status, expected_required, expected_answered
):
    metadata = _metadata(post={"id": 39, "type": "question", **post_extra})

    assert metadata["answer_status"] == expected_status
    assert ("required_tech_group_count" in metadata) == (expected_required is not None)
    assert ("answered_tech_group_count" in metadata) == (expected_answered is not None)
    if expected_required is not None:
        assert metadata["required_tech_group_count"] == expected_required
    if expected_answered is not None:
        assert metadata["answered_tech_group_count"] == expected_answered


def test_build_metadata_answer_counts_fall_back_to_item_when_detail_omits_them():
    metadata = _metadata(
        item={"storyId": 895, "requiredTechGroupCount": 2, "answeredTechGroupCount": 2},
        post={"id": 39, "type": "question"},
    )

    assert metadata["answer_status"] == "COMPLETED"
    assert metadata["required_tech_group_count"] == 2
    assert metadata["answered_tech_group_count"] == 2


def test_build_metadata_detail_answer_counts_win_over_item():
    metadata = _metadata(
        item={"storyId": 895, "requiredTechGroupCount": 1, "answeredTechGroupCount": 0},
        post={"id": 39, "type": "question", "requiredTechGroupCount": 1, "answeredTechGroupCount": 1},
    )

    assert metadata["answer_status"] == "COMPLETED"
    assert metadata["answered_tech_group_count"] == 1


@pytest.mark.parametrize("value", [None, -1, "two", True, ""])
def test_build_metadata_invalid_required_count_is_ignored(value):
    metadata = _metadata(post={"id": 39, "type": "question", "requiredTechGroupCount": value})

    assert metadata["answer_status"] == "NONE"
    assert "required_tech_group_count" not in metadata


@pytest.mark.parametrize("product_code", ["unknown", " Unknown "])
def test_build_metadata_unmapped_product_code_variant_raises(product_code):
    with pytest.raises(ValueError):
        _metadata(product_code=product_code)


@pytest.mark.parametrize("product_code", ["enterprise", "ENTERPRISE", " Enterprise "])
def test_build_metadata_enterprise_product_id_is_present(product_code):
    metadata = _metadata(product_code=product_code)

    assert metadata["product_code"] == "ENTERPRISE"
    assert isinstance(metadata["product_id"], str)
    assert metadata["product_id"].strip()


def test_build_tags_full_order():
    tags = build_tags(
        product_code="enterprise",
        project={"name": "Enterprise 2999.1 Release"},
        item={"issueKey": "EXAMPLE-1"},
        post={"type": "question"},
    )

    assert tags == [
        "devcenter",
        "devcenter-board",
        "ENTERPRISE",
        "QUESTION",
        "Enterprise 2999.1 Release",
        "EXAMPLE-1",
    ]


@pytest.mark.parametrize(
    ("project", "item", "post", "expected"),
    [
        (
            {"name": "Enterprise 2999.1 Release"},
            {},
            {"type": "question"},
            ["devcenter", "devcenter-board", "ENTERPRISE", "QUESTION", "Enterprise 2999.1 Release"],
        ),
        (
            {"name": "   "},
            {"issueKey": "EXAMPLE-1"},
            {"type": "opinion"},
            ["devcenter", "devcenter-board", "ENTERPRISE", "OPINION", "EXAMPLE-1"],
        ),
    ],
)
def test_build_tags_drops_missing_issue_key_and_blank_project_name(project, item, post, expected):
    assert build_tags(product_code="enterprise", project=project, item=item, post=post) == expected


@pytest.mark.parametrize(
    ("item", "post", "expected"),
    [
        ({"issueKey": "ITEM-1"}, {"type": "question", "issueKey": "POST-1"}, "POST-1"),
        ({"issueKey": "ITEM-1"}, {"type": "question"}, "ITEM-1"),
    ],
)
def test_build_tags_issue_key_from_post_wins_over_item(item, post, expected):
    tags = build_tags(
        product_code="enterprise",
        project={"name": "Enterprise 2999.1 Release"},
        item=item,
        post=post,
    )

    assert tags[-1] == expected
    assert [tag for tag in tags if tag.endswith("-1")] == [expected]


def test_build_tags_duplicates_keep_first_occurrence():
    tags = build_tags(
        product_code="enterprise",
        project={"name": "EXAMPLE-1"},
        item={"issueKey": "EXAMPLE-1"},
        post={"type": "question", "issueKey": "EXAMPLE-1"},
    )

    assert tags == ["devcenter", "devcenter-board", "ENTERPRISE", "QUESTION", "EXAMPLE-1"]
