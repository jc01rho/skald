"""Tests for devcenter text helpers."""

import pytest

from skald_worker.utils.devcenter_text import format_timestamp, normalize_mentions


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("2999-01-02T03:04:05", "2999-01-02 03:04:05"),
        ("2999-01-02T03:04:05.123456", "2999-01-02 03:04:05"),
        ("2999-01-02T03:04:05+09:00", "2999-01-02 03:04:05"),
        ("2999-01-02T03:04:05.123456+09:00", "2999-01-02 03:04:05"),
        ("2999-01-02", "2999-01-02 00:00:00"),
    ],
)
def test_format_timestamp_iso_values(value, expected):
    assert format_timestamp(value) == expected


@pytest.mark.parametrize("value", [None, "", "   ", "\t\n"])
def test_format_timestamp_missing_value_is_empty(value):
    assert format_timestamp(value) == ""


@pytest.mark.parametrize(("value", "expected"), [("  not-a-timestamp  ", "not-a-timestamp"), (12345, "12345")])
def test_format_timestamp_unparseable_value_is_stripped_text(value, expected):
    assert format_timestamp(value) == expected


def test_normalize_mentions_single_mention():
    assert normalize_mentions("Thanks [@Kim Example](mention:u1)") == "Thanks @Kim Example"


def test_normalize_mentions_several_mentions():
    text = "[@Kim Example](mention:u1) and [@Lee Example](mention:u2) please review"

    assert normalize_mentions(text) == "@Kim Example and @Lee Example please review"


def test_normalize_mentions_name_with_spaces_and_unicode():
    assert normalize_mentions("[@Park Example Name](mention:u3)") == "@Park Example Name"


def test_normalize_mentions_leaves_links_and_images_untouched():
    text = "See [doc](https://example.test/doc) and ![shot](https://example.test/a.png)"

    assert normalize_mentions(text) == text


def test_normalize_mentions_none_is_empty():
    assert normalize_mentions(None) == ""


def test_normalize_mentions_text_without_mentions_unchanged():
    text = "Plain body with no mention links."

    assert normalize_mentions(text) == text


def test_normalize_mentions_multiline_text():
    text = "line one [@Kim Example](mention:u1)\nline two [@Lee Example](mention:u2)"

    assert normalize_mentions(text) == "line one @Kim Example\nline two @Lee Example"
