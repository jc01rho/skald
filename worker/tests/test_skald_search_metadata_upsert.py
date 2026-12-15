"""Tests for the search metadata warning emitted by SkaldClient.upsert_memo."""

import hashlib
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, call, patch

import pytest

from skald_worker.clients.skald import SkaldClient

WARNING = "Memo is missing search metadata"
REFERENCE_ID = "devcenter:board:PROJECT:90:39"
MISSING_BOTH = ["source_url", "product_id"]


@pytest.fixture
def client():
    return SkaldClient(base_url="https://skald.example.test", api_key="test-key", project_id="p1")


@pytest.fixture
def skald(client):
    """Patch the memo lookups and the module logger used by upsert_memo."""
    with (
        patch.object(client, "get_memo", new_callable=AsyncMock) as get_memo,
        patch.object(client, "create_memo", new_callable=AsyncMock) as create_memo,
        patch.object(client, "update_memo", new_callable=AsyncMock) as update_memo,
        patch("skald_worker.clients.skald.logger", new_callable=MagicMock) as logger,
    ):
        get_memo.return_value = None
        create_memo.return_value = {"uuid": "m1"}
        update_memo.return_value = {"uuid": "m1"}
        yield SimpleNamespace(
            client=client,
            get_memo=get_memo,
            create_memo=create_memo,
            update_memo=update_memo,
            logger=logger,
        )


def search_metadata_warnings(logger: MagicMock) -> list:
    """Return the logger.warning calls that report missing search metadata."""
    return [item for item in logger.warning.call_args_list if item.args and item.args[0] == WARNING]


def devcenter_payload(**overrides) -> dict:
    payload = {
        "title": "[OPINION] Example post",
        "content": "## Background\nExample body for the memo.",
        "reference_id": REFERENCE_ID,
        "source": "devcenter",
        "metadata": {"doc_type": "post"},
        "tags": ["devcenter"],
    }
    payload.update(overrides)
    return payload


@pytest.mark.parametrize("metadata", [{"doc_type": "post"}, {}, None])
async def test_missing_both_keys_warns_once_and_still_creates(skald, metadata):
    payload = devcenter_payload(metadata=metadata)

    result = await skald.client.upsert_memo(**payload)

    assert result == {"uuid": "m1"}
    assert search_metadata_warnings(skald.logger) == [
        call(WARNING, source="devcenter", reference_id=REFERENCE_ID, missing=MISSING_BOTH)
    ]
    skald.create_memo.assert_awaited_once_with(**payload)
    skald.update_memo.assert_not_awaited()


@pytest.mark.parametrize(
    ("metadata", "expected_missing"),
    [
        ({"product_id": "ENTERPRISE", "doc_type": "post"}, ["source_url"]),
        ({"source_url": "https://devcenter.example.test/posts/39", "doc_type": "post"}, ["product_id"]),
        ({"source_url": "   ", "product_id": "ENTERPRISE"}, ["source_url"]),
        ({"source_url": "https://devcenter.example.test/posts/39", "product_id": ""}, ["product_id"]),
    ],
)
async def test_single_missing_key_is_reported_alone(skald, metadata, expected_missing):
    await skald.client.upsert_memo(**devcenter_payload(metadata=metadata))

    reported = search_metadata_warnings(skald.logger)
    assert len(reported) == 1
    assert reported[0].kwargs["missing"] == expected_missing


async def test_unchanged_existing_memo_still_warns_once_and_is_returned(skald):
    payload = devcenter_payload()
    # Independent SHA256 of the content: a broken compute_content_hash must not keep this branch in sync.
    content_hash = hashlib.sha256(payload["content"].encode("utf-8")).hexdigest()
    existing = {"uuid": "m1", "contentHash": content_hash, "metadata": {"doc_type": "post"}}
    skald.get_memo.return_value = existing

    result = await skald.client.upsert_memo(**payload)

    assert result is existing
    assert search_metadata_warnings(skald.logger) == [
        call(WARNING, source="devcenter", reference_id=REFERENCE_ID, missing=MISSING_BOTH)
    ]
    skald.update_memo.assert_not_awaited()
    skald.create_memo.assert_not_awaited()


async def test_complete_metadata_does_not_warn(skald):
    metadata = {
        "source_url": "https://devcenter.example.test/posts/39",
        "product_id": "ENTERPRISE",
        "doc_type": "post",
    }
    payload = devcenter_payload(metadata=metadata)

    result = await skald.client.upsert_memo(**payload)

    assert result == {"uuid": "m1"}
    skald.logger.warning.assert_not_called()
    skald.create_memo.assert_awaited_once_with(**payload)


@pytest.mark.parametrize("source", ["jira", "worker", "release", "userdata"])
async def test_exempt_source_with_empty_metadata_does_not_warn(skald, source):
    await skald.client.upsert_memo(**devcenter_payload(source=source, metadata={}))

    skald.logger.warning.assert_not_called()
    skald.create_memo.assert_awaited_once()
