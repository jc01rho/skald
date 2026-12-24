"""Read-only HTTP client for the devcenter backend API."""

import json
from typing import Any

import httpx

from skald_worker.config import settings
from skald_worker.retry import with_retry

DEFAULT_PAGE_SIZE = 100
MAX_PAGES = 200
DEFAULT_MAX_RETRIES = 3
DEFAULT_RETRY_MIN_WAIT = 1.0
DEFAULT_RETRY_MAX_WAIT = 30.0


class DevcenterRoutingError(ValueError):
    """A post detail response does not belong to the post that was requested."""


class DevcenterClient:
    """Read-only devcenter API client; the access key travels only in the Authorization header."""

    def __init__(
        self,
        base_url: str | None = None,
        access_key: str | None = None,
        page_size: int = DEFAULT_PAGE_SIZE,
        max_retries: int = DEFAULT_MAX_RETRIES,
        retry_min_wait: float = DEFAULT_RETRY_MIN_WAIT,
        retry_max_wait: float = DEFAULT_RETRY_MAX_WAIT,
    ):
        self.base_url = (base_url or settings.devcenter_base_url).strip().rstrip("/")
        self.access_key = (access_key or settings.devcenter_access_key).strip()
        # h11 echoes an invalid header value into its error text, which reaches logs and /health.
        if not (self.access_key.isascii() and self.access_key.isprintable()):
            raise ValueError("Devcenter access key contains characters that are not allowed in a header")
        self.page_size = page_size
        self.max_retries = max_retries
        self.retry_min_wait = retry_min_wait
        self.retry_max_wait = retry_max_wait
        self._client: httpx.AsyncClient | None = None

    @property
    def client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            self._client = httpx.AsyncClient(
                base_url=self.base_url,
                headers={
                    "Authorization": f"Bearer {self.access_key}",
                    "Accept": "application/json",
                },
                timeout=httpx.Timeout(60.0, connect=10.0),
            )
        return self._client

    async def close(self) -> None:
        if self._client and not self._client.is_closed:
            await self._client.aclose()

    async def get_json(self, path: str, params: dict[str, Any] | None = None) -> Any:
        async def _do_request() -> httpx.Response:
            response = await self.client.get(path, params=params)
            response.raise_for_status()
            return response

        response = await with_retry(
            _do_request,
            max_attempts=self.max_retries,
            min_wait=self.retry_min_wait,
            max_wait=self.retry_max_wait,
        )
        return response.json()

    async def list_projects(self, project_type: str = "PRODUCT") -> list[dict[str, Any]]:
        params = {"filters": json.dumps({"type": [project_type]}, separators=(",", ":"))}
        return await self._get_all_pages("/projects", params)

    async def list_board_items(self, project_id: int | str) -> list[dict[str, Any]]:
        """Return the PROJECT and STORY posts of a project board.

        Never send ``sort`` or ``order``: the board list answers HTTP 500 when it is sorted.
        """
        return await self._get_all_pages(f"/projects/{project_id}/board/posts")

    async def list_stories(self) -> list[dict[str, Any]]:
        """Return every DevCenter story (callers group them by ``project.id``)."""
        return await self._get_all_pages("/stories")

    async def list_story_comments(self, story_id: int | str) -> list[dict[str, Any]]:
        """Return the general comments of a story (not board posts) in API order."""
        comments = await self.get_json(f"/stories/{story_id}/comments")
        if not isinstance(comments, list):
            raise ValueError(f"Devcenter comments for story {story_id} are not a JSON list")
        return comments

    async def list_project_tasks(self, project_id: int | str) -> list[dict[str, Any]]:
        """Return every task of a project, including its story and work-profile context."""
        return await self._get_all_pages("/tasks", {"projectId": project_id})

    async def list_task_reports(self, task_id: int | str) -> list[dict[str, Any]]:
        """Return the reports attached to a task in API order."""
        reports = await self.get_json(f"/tasks/{task_id}/reports")
        if not isinstance(reports, list):
            raise ValueError(f"Devcenter reports for task {task_id} are not a JSON list")
        return reports

    async def get_post(
        self,
        source: str,
        project_id: int | str,
        story_id: int | str | None,
        post_id: int | str,
    ) -> dict[str, Any]:
        """Return the post detail from the board that owns it.

        Post numbers are allocated per board and a wrong path answers 200 with another post, so the
        returned ids are checked against the request.
        """
        path = self._post_path(source, project_id, story_id, post_id)
        detail = await self.get_json(path)

        returned_id = detail.get("id")
        if str(returned_id) != str(post_id):
            raise DevcenterRoutingError(
                f"Devcenter post detail mismatch: requested post {post_id}, returned post {returned_id}"
            )

        if _normalize_source(source) == "STORY":
            _check_owner(detail, "storyId", story_id, required=True)
        elif detail.get("storyId") is not None:
            raise DevcenterRoutingError(
                f"Devcenter post detail mismatch: requested PROJECT post {post_id}, got a STORY post"
            )
        _check_owner(detail, "projectId", project_id, required=False)
        return detail

    async def list_comments(
        self,
        source: str,
        project_id: int | str,
        story_id: int | str | None,
        post_id: int | str,
    ) -> list[dict[str, Any]]:
        """Return the comments of a post in API order."""
        path = self._post_path(source, project_id, story_id, post_id)
        comments = await self.get_json(f"{path}/comments")
        if not isinstance(comments, list):
            raise ValueError(f"Devcenter comments for post {post_id} are not a JSON list")
        return comments

    async def _get_all_pages(self, path: str, params: dict[str, Any] | None = None) -> list[dict[str, Any]]:
        """Collect the ``list`` items of every page of a devcenter ``Page`` response."""
        items: list[dict[str, Any]] = []
        page = 1
        while page <= MAX_PAGES:
            query = {**(params or {}), "page": page, "size": self.page_size}
            payload = await self.get_json(path, query)
            page_items = payload.get("list") or []
            items.extend(page_items)
            if not page_items:
                break

            total = payload.get("total")
            if isinstance(total, int):
                if len(items) >= total:
                    break
            elif len(page_items) < self.page_size:
                break

            page += 1

        if page > MAX_PAGES:
            raise RuntimeError(f"Devcenter paging for {path} did not finish within {MAX_PAGES} pages")
        return items

    def _post_path(
        self,
        source: str,
        project_id: int | str,
        story_id: int | str | None,
        post_id: int | str,
    ) -> str:
        normalized = _normalize_source(source)
        if normalized == "PROJECT":
            return f"/projects/{project_id}/board/posts/{post_id}"
        if normalized == "STORY":
            if story_id is None or str(story_id).strip() == "":
                raise ValueError(f"STORY post {post_id} has no story id")
            return f"/stories/{story_id}/board/posts/{post_id}"
        raise ValueError(f"Unknown devcenter board source: {source!r}")


def _normalize_source(source: str) -> str:
    return str(source or "").strip().upper()


def _check_owner(detail: dict[str, Any], key: str, expected: Any, *, required: bool) -> None:
    returned = detail.get(key)
    if returned is None and not required:
        return
    if str(returned) != str(expected):
        raise DevcenterRoutingError(
            f"Devcenter post detail mismatch: requested {key} {expected}, returned {key} {returned}"
        )
