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
    build_story_comments_metadata,
    build_story_comments_reference_id,
    build_story_comments_tags,
    build_story_url,
    build_tags,
    build_task_reports_metadata,
    build_task_reports_reference_id,
    build_task_reports_tags,
    build_task_url,
    product_id_for_code,
)
from skald_worker.utils.devcenter_markdown import (
    render_post_markdown,
    render_story_comments_markdown,
    render_task_reports_markdown,
)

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
        return await self._upsert(
            title=title,
            content=content,
            reference_id=reference_id,
            metadata=metadata,
            tags=tags,
            log_fields={"project_id": project_id, "post_id": post_id},
        )

    def build_story_comments_memo(
        self,
        project: dict[str, Any],
        story: dict[str, Any],
        comments: list[dict[str, Any]],
    ) -> tuple[str, str, str, dict[str, Any], list[str]]:
        """Return ``(title, content, reference_id, metadata, tags)`` for a story's general comments."""
        product_code = project["product"]["code"]
        source_url = build_story_url(self.web_base_url, story["id"])
        title = f"[스토리 댓글] {str(story.get('name') or '').strip() or '(제목 없음)'}"
        content = render_story_comments_markdown(story, comments, source_url)
        metadata = build_story_comments_metadata(
            product_code=product_code,
            project=project,
            story=story,
            comment_count=len(comments),
            source_url=source_url,
        )
        tags = build_story_comments_tags(product_code=product_code, project=project, story=story)
        reference_id = build_story_comments_reference_id(story["id"])
        return title, content, reference_id, metadata, tags

    def build_task_reports_memo(
        self,
        project: dict[str, Any],
        task: dict[str, Any],
        reports: list[dict[str, Any]],
    ) -> tuple[str, str, str, dict[str, Any], list[str]]:
        """Return ``(title, content, reference_id, metadata, tags)`` for a task's reports."""
        product_code = project["product"]["code"]
        source_url = build_task_url(self.web_base_url, task["id"])
        title = f"[태스크 보고서] {str(task.get('name') or '').strip() or '(제목 없음)'}"
        content = render_task_reports_markdown(task, reports, source_url)
        metadata = build_task_reports_metadata(
            product_code=product_code,
            project=project,
            task=task,
            report_count=len(reports),
            source_url=source_url,
        )
        tags = build_task_reports_tags(product_code=product_code, project=project, task=task)
        reference_id = build_task_reports_reference_id(task["id"])
        return title, content, reference_id, metadata, tags

    async def _upsert(
        self,
        *,
        title: str,
        content: str,
        reference_id: str,
        metadata: dict[str, Any],
        tags: list[str],
        log_fields: dict[str, Any],
    ) -> dict[str, Any]:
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
                    "Skald circuit open; waiting before retrying devcenter item",
                    wait_seconds=exc.recovery_time,
                    **log_fields,
                )
                await asyncio.sleep(exc.recovery_time)

    async def sync_story_comments(
        self,
        project: dict[str, Any],
        story: dict[str, Any],
        comments: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """Upsert one story's general comments as a ``devcenter`` memo."""
        title, content, reference_id, metadata, tags = self.build_story_comments_memo(project, story, comments)
        return await self._upsert(
            title=title,
            content=content,
            reference_id=reference_id,
            metadata=metadata,
            tags=tags,
            log_fields={"project_id": project.get("id"), "story_id": story.get("id")},
        )

    async def sync_task_reports(
        self,
        project: dict[str, Any],
        task: dict[str, Any],
        reports: list[dict[str, Any]],
    ) -> dict[str, Any]:
        """Upsert one task's reports as a ``devcenter`` memo."""
        title, content, reference_id, metadata, tags = self.build_task_reports_memo(project, task, reports)
        return await self._upsert(
            title=title,
            content=content,
            reference_id=reference_id,
            metadata=metadata,
            tags=tags,
            log_fields={"project_id": project.get("id"), "task_id": task.get("id")},
        )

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

        stories_by_project: dict[str, list[dict[str, Any]]] = {}
        try:
            for story in await self.client.list_stories():
                parent = story.get("project") or {}
                if parent.get("id") is not None:
                    stories_by_project.setdefault(str(parent["id"]), []).append(story)
        except Exception as exc:
            logger.error("Failed to list devcenter stories", error=str(exc))
            failed_listings += 1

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

            for story in stories_by_project.get(str(project["id"]), []):
                try:
                    story_comments = await self.client.list_story_comments(story["id"])
                except Exception as exc:
                    attempted += 1
                    failed_posts += 1
                    logger.error(
                        "Failed to list devcenter story comments",
                        project_id=project.get("id"),
                        story_id=story.get("id"),
                        error=str(exc),
                    )
                    continue
                if not story_comments:
                    continue
                attempted += 1
                try:
                    await self.sync_story_comments(project, story, story_comments)
                    processed += 1
                except CircuitBreakerError:
                    raise
                except Exception as exc:
                    logger.error(
                        "Failed to sync devcenter story comments",
                        project_id=project.get("id"),
                        story_id=story.get("id"),
                        error=str(exc),
                    )
                    failed_posts += 1
                if self.request_delay > 0:
                    await asyncio.sleep(self.request_delay)

            try:
                tasks = await self.client.list_project_tasks(project["id"])
            except Exception as exc:
                logger.error("Failed to list devcenter tasks", project_id=project.get("id"), error=str(exc))
                failed_listings += 1
                tasks = []

            for task in tasks:
                try:
                    reports = await self.client.list_task_reports(task["id"])
                except Exception as exc:
                    attempted += 1
                    failed_posts += 1
                    logger.error(
                        "Failed to list devcenter task reports",
                        project_id=project.get("id"),
                        task_id=task.get("id"),
                        error=str(exc),
                    )
                    continue
                if not reports:
                    continue
                attempted += 1
                try:
                    await self.sync_task_reports(project, task, reports)
                    processed += 1
                except CircuitBreakerError:
                    raise
                except Exception as exc:
                    logger.error(
                        "Failed to sync devcenter task reports",
                        project_id=project.get("id"),
                        task_id=task.get("id"),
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
