"""Tests for the devcenter identity helpers: product id, reference id, source url and memo title."""

import pytest

from skald_worker.utils.devcenter_mapping import (
    build_memo_title,
    build_reference_id,
    build_source_url,
    product_id_for_code,
)

WEB_BASE_URL = "https://devcenter.example.test/"


@pytest.mark.parametrize(
    ("product_code", "expected"),
    [
        (" enterprise ", "sparrow"),
        ("Enterprise", "sparrow"),
        ("ENTERPRISE", "sparrow"),
        ("SECUREHUB", None),
        (None, None),
        ("  ", None),
    ],
)
def test_product_id_for_code_maps_known_codes_and_ignores_case_and_padding(product_code, expected):
    assert product_id_for_code(product_code) == expected


@pytest.mark.parametrize(
    ("source", "parent_id", "post_id", "expected"),
    [
        ("story", 895, 39, "devcenter:board:STORY:895:39"),
        ("STORY", "895", "39", "devcenter:board:STORY:895:39"),
        ("PROJECT", 90, 39, "devcenter:board:PROJECT:90:39"),
        (" project ", 90, 39, "devcenter:board:PROJECT:90:39"),
    ],
)
def test_build_reference_id_formats_board_source_parent_and_post(source, parent_id, post_id, expected):
    assert build_reference_id(source, parent_id, post_id) == expected


def test_build_reference_id_keeps_the_same_post_number_apart_on_both_boards():
    project_post = build_reference_id("PROJECT", 90, 39)
    story_post = build_reference_id("STORY", 895, 39)

    assert project_post == "devcenter:board:PROJECT:90:39"
    assert story_post == "devcenter:board:STORY:895:39"
    assert project_post != story_post


@pytest.mark.parametrize(
    ("source", "parent_id", "post_id"),
    [
        ("OTHER", 90, 39),
        ("PROJECT", None, 39),
        ("PROJECT", 90, "  "),
    ],
)
def test_build_reference_id_rejects_unknown_source_and_missing_ids(source, parent_id, post_id):
    with pytest.raises(ValueError):
        build_reference_id(source, parent_id, post_id)


def test_build_source_url_project_post():
    assert build_source_url(WEB_BASE_URL, "PROJECT", 90, 39) == (
        "https://devcenter.example.test/projects/90/board?postId=39&source=PROJECT"
    )


def test_build_source_url_story_post_carries_story_id():
    assert build_source_url(WEB_BASE_URL, "STORY", 90, 39, story_id=895) == (
        "https://devcenter.example.test/projects/90/board?postId=39&source=STORY&storyId=895"
    )


@pytest.mark.parametrize("web_base_url", ["", "   "])
def test_build_source_url_is_empty_without_a_web_base_url(web_base_url):
    assert build_source_url(web_base_url, "PROJECT", 90, 39) == ""


def test_build_source_url_story_post_without_story_id_raises():
    with pytest.raises(ValueError):
        build_source_url(WEB_BASE_URL, "STORY", 90, 39)


def test_build_source_url_unknown_source_raises():
    with pytest.raises(ValueError):
        build_source_url(WEB_BASE_URL, "OTHER", 90, 39)


@pytest.mark.parametrize(
    ("post_type", "title", "expected"),
    [
        (" question ", " Example question ", "[QUESTION] Example question"),
        (None, "  ", "[OTHER] (제목 없음)"),
        ("", "Example question", "[OTHER] Example question"),
    ],
)
def test_build_memo_title_prefixes_the_upper_cased_type_and_falls_back_to_placeholders(post_type, title, expected):
    assert build_memo_title(post_type, title) == expected
