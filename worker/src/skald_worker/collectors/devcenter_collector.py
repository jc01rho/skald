"""Devcenter product-project board post collector."""

import asyncio
from typing import Any

import structlog

from skald_worker.circuit_breaker import CircuitBreakerError
from skald_worker.clients.devcenter import DevcenterClient
from skald_worker.clients.skald import get_skald_client
from skald_worker.config import settings
from skald_worker.utils.devcenter_mapping import (
    DEVCENTER_SOURCE,
    build_memo_title,
    build_metadata,
    build_reference_id,
    build_source_url,
    build_tags,
    product_id_for_code,
)
from skald_worker.utils.devcenter_markdown import render_post_markdown

logger = structlog.get_logger(__name__)

CIRCUIT_MAX_WAITS = 5


class DevcenterCollector:
    """Collect product-project board posts and their comments into Skald memos."""

    def __init__(
        self,
        client: DevcenterClient | None = None,
        web_base_url: str | None = None,
        product_codes: list[str] | None = None,
        request_delay: float | None = None,
    ):
        """Arguments left as ``None`` come from the ``devcenter_*`` settings."""
        self.client = client if client is not None else DevcenterClient()
        self.web_base_url = web_base_url if web_base_url is not None else settings.devcenter_web_url
        if product_codes is None:
            product_codes = [
                part.strip().upper() for part in settings.devcenter_product_codes.split(",") if part.strip()
            ]
        self.product_codes = product_codes
        self.request_delay = request_delay if request_delay is not None else settings.devcenter_sync_delay_seconds

    async def close(self) -> None:
        """Close the underlying devcenter client."""
        await self.client.close()

    async def collect_projects(self) -> list[dict[str, Any]]:
        """Return the product projects whose ``product.code`` is one of ``product_codes``."""
        wanted = {code.strip().upper() for code in self.product_codes}
        projects = await self.client.list_projects()
        collected: list[dict[str, Any]] = []
        for project in projects:
            product = project.get("product")
            if not isinstance(product, dict):
                continue
            code = product.get("code")
            if not isinstance(code, str):
                continue
            if code.strip().upper() in wanted:
                collected.append(project)
        return collected

    def build_memo(
        self,
        project: dict[str, Any],
        item: dict[str, Any],
        post: dict[str, Any],
        comments: list[dict[str, Any]],
    ) -> tuple[str, str, str, dict[str, Any], list[str]]:
        """Return ``(title, content, reference_id, metadata, tags)`` for one board post.

        A STORY post is keyed by its story id and a PROJECT post by its project id, because post
        numbers are allocated per board and repeat across boards.
        """
        source = str(item["source"]).strip().upper()
        story_id = item.get("storyId")
        if source == "STORY":
            if story_id is None or not str(story_id).strip():
                raise ValueError("STORY post is missing storyId")
            parent_id = story_id
        else:
            parent_id = project["id"]

        product_code = project["product"]["code"]
        post_id = post["id"]
        source_url = build_source_url(self.web_base_url, source, project["id"], post_id, story_id)
        title = build_memo_title(post.get("type"), post.get("title"))
        # The header lines fall back to the list item and project like the metadata does.
        rendered_post = {
            "projectId": project.get("id"),
            "projectName": project.get("name"),
            "storyId": item.get("storyId"),
            "storyName": item.get("storyName"),
            "issueKey": item.get("issueKey"),
            "resolved": item.get("resolved"),
            "requiredTechGroupCount": item.get("requiredTechGroupCount"),
            "answeredTechGroupCount": item.get("answeredTechGroupCount"),
            **{key: value for key, value in post.items() if value is not None},
        }
        content = render_post_markdown(source, rendered_post, comments, source_url)
        metadata = build_metadata(
            source=source,
            product_code=product_code,
            project=project,
            item=item,
            post=post,
            comment_count=len(comments),
            source_url=source_url,
        )
        tags = build_tags(product_code=product_code, project=project, item=item, post=post)
        reference_id = build_reference_id(source, parent_id, post_id)
        return title, content, reference_id, metadata, tags

    async def sync_post(self, project: dict[str, Any], item: dict[str, Any]) -> dict[str, Any]:
        """Fetch one post with its comments and upsert it as a ``devcenter`` memo.

        An open Skald circuit is waited out and only the upsert is retried, so one backend hiccup does
        not fail every remaining post (the release collector learned this from a 429 cascade). A circuit
        that is still open after ``CIRCUIT_MAX_WAITS`` waits propagates.
        """
        source = item["source"]
        project_id = project["id"]
        story_id = item.get("storyId")
        post_id = item["id"]
        post = await self.client.get_post(
            source=source,
            project_id=project_id,
            story_id=story_id,
            post_id=post_id,
        )
        comments = await self.client.list_comments(
            source=source,
            project_id=project_id,
            story_id=story_id,
            post_id=post_id,
        )
        title, content, reference_id, metadata, tags = self.build_memo(project, item, post, comments)
        waits = 0
        while True:
            try:
                return await get_skald_client().upsert_memo(
                    title=title,
                    content=content,
                    reference_id=reference_id,
                    source=DEVCENTER_SOURCE,
                    metadata=metadata,
                    tags=tags,
                )
            except CircuitBreakerError as exc:
                if waits == CIRCUIT_MAX_WAITS:
                    raise
                waits += 1
                logger.warning(
                    "Skald circuit open; waiting before retrying devcenter post",
                    project_id=project_id,
                    post_id=post_id,
                    wait_seconds=exc.recovery_time,
                )
                await asyncio.sleep(exc.recovery_time)

    async def sync_all(self) -> dict[str, int]:
        """Sync every post of the collected projects and return ``{"total", "processed", "failed"}``.

        Product codes without a Skald product_id fail the run before any request. A failing board
        listing or post is counted and skipped. An open Skald circuit is waited out, and the run stops
        when it stays open, as does a failing project listing. The pause between posts keeps the Skald
        API under its rate limit.
        """
        if not self.product_codes:
            raise ValueError("No devcenter product code is configured")
        unmapped = [code for code in self.product_codes if product_id_for_code(code) is None]
        if unmapped:
            raise ValueError(f"No Skald product_id is mapped for devcenter product codes {unmapped}")

        logger.info("Starting devcenter sync", product_codes=self.product_codes)
        projects = await self.collect_projects()

        attempted = 0
        processed = 0
        failed_listings = 0
        failed_posts = 0

        for project in projects:
            try:
                items = await self.client.list_board_items(project["id"])
            except Exception as exc:
                logger.error(
                    "Failed to list devcenter board posts",
                    project_id=project.get("id"),
                    error=str(exc),
                )
                failed_listings += 1
                continue

            for item in items:
                attempted += 1
                try:
                    await self.sync_post(project, item)
                    processed += 1
                except CircuitBreakerError:
                    raise
                except Exception as exc:
                    logger.error(
                        "Failed to sync devcenter post",
                        project_id=project.get("id"),
                        post_id=item.get("id"),
                        error=str(exc),
                    )
                    failed_posts += 1
                if self.request_delay > 0:
                    await asyncio.sleep(self.request_delay)

        total = attempted + failed_listings
        failed = failed_listings + failed_posts
        logger.info("Devcenter sync completed", total=total, processed=processed, failed=failed)
        return {"total": total, "processed": processed, "failed": failed}


_devcenter_collector: DevcenterCollector | None = None


def get_devcenter_collector() -> DevcenterCollector:
    """Return the process-wide collector, creating it on first use."""
    global _devcenter_collector
    if _devcenter_collector is None:
        _devcenter_collector = DevcenterCollector()
    return _devcenter_collector
