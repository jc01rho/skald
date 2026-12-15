"""Tests for the search metadata contract in clients/skald.py."""

import pytest

from skald_worker.clients.skald import (
    SEARCH_METADATA_EXEMPT_SOURCES,
    SEARCH_METADATA_KEYS,
    missing_search_metadata,
)

COMPLETE_METADATA = {
    "source_url": "https://devcenter.example.test/projects/90/board/posts/39",
    "product_id": "ENTERPRISE",
}


def without(*keys: str) -> dict:
    """Return the complete devcenter metadata with the given keys removed."""
    return {key: value for key, value in COMPLETE_METADATA.items() if key not in keys}


# non-exempt sources


def test_complete_metadata_returns_nothing_missing():
    assert missing_search_metadata("devcenter", COMPLETE_METADATA) == []


def test_no_metadata_reports_both_keys_in_contract_order():
    assert missing_search_metadata("devcenter", None) == list(SEARCH_METADATA_KEYS)


@pytest.mark.parametrize("key", SEARCH_METADATA_KEYS)
def test_each_key_missing_alone(key):
    assert missing_search_metadata("devcenter", without(key)) == [key]


@pytest.mark.parametrize("key", SEARCH_METADATA_KEYS)
@pytest.mark.parametrize("blank_value", [None, "", "   "])
def test_none_and_blank_values_count_as_missing(key, blank_value):
    metadata = {**COMPLETE_METADATA, key: blank_value}

    assert missing_search_metadata("devcenter", metadata) == [key]


def test_non_string_value_counts_as_present():
    metadata = {**COMPLETE_METADATA, "product_id": 0}

    assert missing_search_metadata("devcenter", metadata) == []


def test_source_none_is_not_exempt():
    assert missing_search_metadata(None, COMPLETE_METADATA) == []
    assert missing_search_metadata(None, {}) == list(SEARCH_METADATA_KEYS)


# exempt sources


@pytest.mark.parametrize("source", sorted(SEARCH_METADATA_EXEMPT_SOURCES))
def test_exempt_source_is_never_checked(source):
    assert missing_search_metadata(source, {}) == []
    assert missing_search_metadata(source, None) == []
