"""Tests for the devcenter comment renderer."""

import pytest

from skald_worker.utils.devcenter_markdown import EMPTY_COMMENT, UNKNOWN_WRITER, render_comment

CREATED = "2999-01-02T04:00:00"
UPDATED_LATER = "2999-01-02T05:30:00"


def make_comment(**overrides):
    comment = {
        "id": 1,
        "contents": "First comment",
        "writer": {"userId": "u2", "sn": "S0002", "name": "Lee Example"},
        "createdTime": CREATED,
        "updatedTime": CREATED,
        "managable": False,
    }
    comment.update(overrides)
    return comment


def heading_of(rendered):
    return rendered.split("\n", 1)[0]


def test_heading_shows_index_writer_and_formatted_created_time():
    rendered = render_comment(3, make_comment())

    assert heading_of(rendered) == "### 3. Lee Example · 2999-01-02 04:00:00"


@pytest.mark.parametrize("index", [1, 2, 12])
def test_heading_uses_the_given_index_verbatim(index):
    assert heading_of(render_comment(index, make_comment())).startswith(f"### {index}. Lee Example · ")


def test_created_time_with_microseconds_is_formatted():
    rendered = render_comment(1, make_comment(createdTime="2999-01-02T04:00:00.123456", updatedTime=None))

    assert "2999-01-02 04:00:00" in heading_of(rendered)
    assert ".123456" not in rendered


def test_edited_suffix_appears_when_updated_differs_from_created():
    rendered = render_comment(1, make_comment(updatedTime=UPDATED_LATER))

    assert heading_of(rendered) == "### 1. Lee Example · 2999-01-02 04:00:00 (수정 2999-01-02 05:30:00)"


@pytest.mark.parametrize(
    "overrides",
    [
        {},
        {"updatedTime": CREATED},
        {"updatedTime": None},
        {"updatedTime": ""},
        {"updatedTime": "   "},
    ],
    ids=["same-value", "same-formatted", "missing", "empty", "blank"],
)
def test_edited_suffix_absent_without_a_differing_update(overrides):
    rendered = render_comment(1, make_comment(**overrides))

    assert "(수정" not in rendered
    assert heading_of(rendered) == "### 1. Lee Example · 2999-01-02 04:00:00"


@pytest.mark.parametrize(
    "overrides",
    [
        {"writer": None},
        {"writer": {}},
        {"writer": {"userId": "u9"}},
        {"writer": {"name": None}},
        {"writer": {"name": "   "}},
        {"writer": {"name": "\t\n"}},
    ],
    ids=["no-writer", "empty-writer", "writer-without-name", "null-name", "blank-name", "whitespace-name"],
)
def test_unknown_writer_fallback(overrides):
    rendered = render_comment(1, make_comment(**overrides))

    assert heading_of(rendered) == f"### 1. {UNKNOWN_WRITER} · 2999-01-02 04:00:00"


def test_missing_writer_key_uses_the_unknown_writer_fallback():
    comment = make_comment()
    del comment["writer"]

    assert UNKNOWN_WRITER in heading_of(render_comment(1, comment))


def test_writer_name_is_stripped():
    rendered = render_comment(1, make_comment(writer={"name": "  Kim Example  "}))

    assert heading_of(rendered) == "### 1. Kim Example · 2999-01-02 04:00:00"


@pytest.mark.parametrize("contents", [None, "", "   ", "\n\t "], ids=["none", "empty", "spaces", "whitespace"])
def test_blank_contents_fall_back_to_the_empty_comment_placeholder(contents):
    rendered = render_comment(1, make_comment(contents=contents))

    assert rendered.endswith(EMPTY_COMMENT)
    assert f"\n\n{EMPTY_COMMENT}" in rendered


def test_missing_contents_key_falls_back_to_the_empty_comment_placeholder():
    comment = make_comment()
    del comment["contents"]

    rendered = render_comment(1, comment)

    assert rendered.split("\n")[1:] == ["", EMPTY_COMMENT]


def test_mentions_in_contents_are_normalized():
    rendered = render_comment(1, make_comment(contents="Thanks [@Kim Example](mention:u1) for the review"))

    assert rendered.endswith("Thanks @Kim Example for the review")
    assert "mention:" not in rendered


def test_ordinary_links_in_contents_are_preserved():
    body = "See [doc](https://example.test/doc)"
    rendered = render_comment(1, make_comment(contents=body))

    assert rendered == f"### 1. Lee Example · 2999-01-02 04:00:00\n\n{body}"


def test_contents_are_stripped():
    rendered = render_comment(1, make_comment(contents="\n  padded body  \n"))

    assert rendered.endswith("\n\npadded body")


def test_result_has_no_trailing_newline():
    rendered = render_comment(1, make_comment(contents="Body text"))

    assert not rendered.endswith("\n")
    assert rendered.split("\n")[-1] == "Body text"


def test_contents_follow_the_heading_after_exactly_one_blank_line():
    lines = render_comment(1, make_comment(contents="Body text")).split("\n")

    assert lines[0] == "### 1. Lee Example · 2999-01-02 04:00:00"
    assert lines[1] == ""
    assert lines[2] == "Body text"
    assert len(lines) == 3


def test_rendering_is_deterministic():
    comment = make_comment(updatedTime=UPDATED_LATER)

    assert render_comment(2, comment) == render_comment(2, comment)


def test_rendering_does_not_mutate_the_comment():
    comment = make_comment(contents="Body [@Kim Example](mention:u1)")
    snapshot = dict(comment)

    render_comment(1, comment)

    assert comment == snapshot
