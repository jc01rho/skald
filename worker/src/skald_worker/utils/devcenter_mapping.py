"""Identity, metadata and tag mapping for devcenter board memos."""

from typing import Any

from skald_worker.utils.devcenter_text import format_timestamp

DEVCENTER_SOURCE = "devcenter"
DOC_TYPE_BOARD_POST = "board-post"
DOC_TYPE_STORY_COMMENTS = "story-comments"
DOC_TYPE_TASK_REPORTS = "task-reports"
BOARD_SOURCES = ("PROJECT", "STORY")
DEFAULT_POST_TYPE = "OTHER"
EMPTY_TITLE = "(제목 없음)"
PRODUCT_ID_BY_CODE: dict[str, str] = {"ENTERPRISE": "sparrow"}
ANSWER_STATUS_RESOLVED = "RESOLVED"
ANSWER_STATUS_COMPLETED = "COMPLETED"
ANSWER_STATUS_PENDING = "PENDING"
ANSWER_STATUS_NONE = "NONE"


def product_id_for_code(product_code: str | None) -> str | None:
    """Return the Skald ``product_id`` of a devcenter product code, or ``None`` when it is not mapped."""
    if product_code is None:
        return None
    return PRODUCT_ID_BY_CODE.get(str(product_code).strip().upper())


def _required_id(value: int | str | None, name: str) -> str:
    if value is None:
        raise ValueError(f"{name} is required")
    text = str(value).strip()
    if not text:
        raise ValueError(f"{name} is required")
    return text


def _required_value(value: Any, name: str) -> Any:
    if value is None:
        raise ValueError(f"{name} is required")
    if isinstance(value, str) and not value.strip():
        raise ValueError(f"{name} is required")
    return value


def _board_source(source: str | None) -> str:
    candidate = (source or "").strip().upper()
    if candidate not in BOARD_SOURCES:
        raise ValueError(f"Unsupported board source: {source!r}")
    return candidate


def _text(value: Any) -> str:
    return "" if value is None else str(value).strip()


def _post_type(post: dict[str, Any]) -> str:
    return _text(post.get("type")).upper() or DEFAULT_POST_TYPE


def _author(post: dict[str, Any]) -> str:
    writer = post.get("writer") or {}
    return _text(writer.get("name")) if isinstance(writer, dict) else ""


def _merged_value(post: dict[str, Any], item: dict[str, Any], key: str) -> Any:
    """Prefer the detail value and fall back to the list item only when the detail lacks the key."""
    value = post.get(key) if post.get(key) is not None else item.get(key)
    return value.strip() if isinstance(value, str) else value


def _group_count(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    try:
        number = int(str(value).strip())
    except ValueError:
        return None
    return number if number >= 0 else None


def answer_group_counts(post: dict[str, Any], item: dict[str, Any] | None = None) -> tuple[int | None, int | None]:
    """Return the answer-required and answered tech group counts, or ``None`` when a post has none."""
    item = item or {}
    required = _group_count(_merged_value(post, item, "requiredTechGroupCount"))
    answered = _group_count(_merged_value(post, item, "answeredTechGroupCount"))
    return required, answered


def answer_status(post: dict[str, Any], item: dict[str, Any] | None = None) -> str:
    """Return devcenter's answer status: RESOLVED, COMPLETED, PENDING or NONE.

    Matches BoardPostAnswerStatus. The author-marked resolved flag is checked first and wins over any
    answer progress; otherwise progress is judged only with at least one answer-required tech group.
    """
    item = item or {}
    if bool(_merged_value(post, item, "resolved")):
        return ANSWER_STATUS_RESOLVED
    required, answered = answer_group_counts(post, item)
    if required is None or required <= 0:
        return ANSWER_STATUS_NONE
    return ANSWER_STATUS_COMPLETED if (answered or 0) >= required else ANSWER_STATUS_PENDING


def build_reference_id(source: str, parent_id: int | str, post_id: int | str) -> str:
    """Return ``devcenter:board:{SOURCE}:{parent_id}:{post_id}``.

    The parent is the project of a PROJECT post and the story of a STORY post, because post numbers
    are allocated per board and repeat across boards.
    """
    board_source = _board_source(source)
    parent = _required_id(parent_id, "parent_id")
    post = _required_id(post_id, "post_id")
    return f"{DEVCENTER_SOURCE}:board:{board_source}:{parent}:{post}"


def build_source_url(
    web_base_url: str,
    source: str,
    project_id: int | str,
    post_id: int | str,
    story_id: int | str | None = None,
) -> str:
    """Return the post link of the devcenter web UI, or ``""`` without a base URL.

    Both board sources open through the project board page, which selects the post from
    ``postId``, ``source`` and, for STORY posts, ``storyId``.
    """
    board_source = _board_source(source)
    project = _required_id(project_id, "project_id")
    post = _required_id(post_id, "post_id")
    query = f"postId={post}&source={board_source}"
    if board_source == "STORY":
        query += f"&storyId={_required_id(story_id, 'story_id')}"
    base = _text(web_base_url).rstrip("/")
    if not base:
        return ""
    return f"{base}/projects/{project}/board?{query}"


def build_memo_title(post_type: str | None, title: str | None) -> str:
    """Return ``[{TYPE}] {title}`` with fallbacks for a missing type or title."""
    return f"[{_text(post_type).upper() or DEFAULT_POST_TYPE}] {_text(title) or EMPTY_TITLE}"


def build_metadata(
    *,
    source: str,
    product_code: str,
    project: dict[str, Any],
    item: dict[str, Any],
    post: dict[str, Any],
    comment_count: int,
    source_url: str,
) -> dict[str, Any]:
    """Return the memo metadata of one board post.

    ``product_id`` is required (search metadata contract of ``SkaldClient.upsert_memo``), so an
    unmapped product code raises ``ValueError``. Story keys are only written for STORY posts.
    """
    board_source = _board_source(source)
    product_id = product_id_for_code(product_code)
    if product_id is None:
        raise ValueError(f"No Skald product_id is mapped for devcenter product code {_text(product_code).upper()!r}")
    metadata: dict[str, Any] = {
        "doc_type": DOC_TYPE_BOARD_POST,
        "source_url": source_url,
        "product_id": product_id,
        "product_code": _text(product_code).upper(),
        "board_source": board_source,
        "project_id": _required_value(project.get("id"), "project_id"),
        "project_name": _text(project.get("name")),
        "post_id": _required_value(post.get("id"), "post_id"),
        "post_type": _post_type(post),
        "resolved": bool(_merged_value(post, item, "resolved")),
        "answer_status": answer_status(post, item),
        "comment_count": comment_count,
        "author": _author(post),
        "created_time": format_timestamp(post.get("createdTime")),
        "updated_time": format_timestamp(post.get("updatedTime")),
    }
    required, answered = answer_group_counts(post, item)
    if required is not None:
        metadata["required_tech_group_count"] = required
    if answered is not None:
        metadata["answered_tech_group_count"] = answered
    if board_source == "STORY":
        for key, payload_key in (("story_id", "storyId"), ("story_name", "storyName"), ("issue_key", "issueKey")):
            value = _merged_value(post, item, payload_key)
            if value is not None and value != "":
                metadata[key] = value
    return metadata


def build_tags(
    *,
    product_code: str,
    project: dict[str, Any],
    item: dict[str, Any],
    post: dict[str, Any],
) -> list[str]:
    """Return the memo tags without blanks or duplicates."""
    issue_key = _merged_value(post, item, "issueKey")
    candidates = [
        DEVCENTER_SOURCE,
        f"{DEVCENTER_SOURCE}-board",
        _text(product_code).upper(),
        _post_type(post),
        _text(project.get("name")),
        _text(issue_key),
    ]
    tags: list[str] = []
    for candidate in candidates:
        if candidate and candidate not in tags:
            tags.append(candidate)
    return tags


def story_issue_keys(story: dict[str, Any] | None) -> list[str]:
    """Return the unique issue keys linked to a story-like payload."""
    keys: list[str] = []
    for issue in (story or {}).get("issues") or []:
        key = _text(issue.get("key")) if isinstance(issue, dict) else ""
        if key and key not in keys:
            keys.append(key)
    return keys


def _dedupe(values: list[str]) -> list[str]:
    out: list[str] = []
    for value in values:
        if value and value not in out:
            out.append(value)
    return out


def _project_label(project: dict[str, Any]) -> str:
    name = _text(project.get("name"))
    ident = project.get("id")
    if name and ident is not None:
        return f"{name}({ident})"
    return name or (str(ident) if ident is not None else "")


def build_story_comments_reference_id(story_id: int | str) -> str:
    return f"{DEVCENTER_SOURCE}:story:{_required_id(story_id, 'story_id')}:comments"


def build_task_reports_reference_id(task_id: int | str) -> str:
    return f"{DEVCENTER_SOURCE}:task:{_required_id(task_id, 'task_id')}:reports"


def build_story_url(web_base_url: str, story_id: int | str) -> str:
    story = _required_id(story_id, "story_id")
    base = _text(web_base_url).rstrip("/")
    return f"{base}/stories/{story}/details" if base else ""


def build_task_url(web_base_url: str, task_id: int | str) -> str:
    task = _required_id(task_id, "task_id")
    base = _text(web_base_url).rstrip("/")
    return f"{base}/tasks/{task}" if base else ""


def _mapped_product_id(product_code: str) -> str:
    product_id = product_id_for_code(product_code)
    if product_id is None:
        raise ValueError(f"No Skald product_id is mapped for devcenter product code {_text(product_code).upper()!r}")
    return product_id


def build_story_comments_metadata(
    *,
    product_code: str,
    project: dict[str, Any],
    story: dict[str, Any],
    comment_count: int,
    source_url: str,
) -> dict[str, Any]:
    """Return the memo metadata of a story's general comments."""
    metadata: dict[str, Any] = {
        "doc_type": DOC_TYPE_STORY_COMMENTS,
        "source_url": source_url,
        "product_id": _mapped_product_id(product_code),
        "product_code": _text(product_code).upper(),
        "project_id": _required_value(project.get("id"), "project_id"),
        "project_name": _text(project.get("name")),
        "story_id": _required_value(story.get("id"), "story_id"),
        "story_name": _text(story.get("name")),
        "story_status": _text(story.get("status")),
        "comment_count": comment_count,
        "created_time": format_timestamp(story.get("createdTime")),
        "updated_time": format_timestamp(story.get("updatedTime")),
    }
    keys = story_issue_keys(story)
    if keys:
        metadata["issue_key"] = keys[0]
        metadata["issue_keys"] = keys
    return metadata


def build_story_comments_tags(*, product_code: str, project: dict[str, Any], story: dict[str, Any]) -> list[str]:
    return _dedupe([
        DEVCENTER_SOURCE,
        f"{DEVCENTER_SOURCE}-story-comments",
        _text(product_code).upper(),
        _text(project.get("name")),
        *story_issue_keys(story),
    ])


def build_task_reports_metadata(
    *,
    product_code: str,
    project: dict[str, Any],
    task: dict[str, Any],
    report_count: int,
    source_url: str,
) -> dict[str, Any]:
    """Return the memo metadata of a task's reports."""
    story = task.get("story") or {}
    metadata: dict[str, Any] = {
        "doc_type": DOC_TYPE_TASK_REPORTS,
        "source_url": source_url,
        "product_id": _mapped_product_id(product_code),
        "product_code": _text(product_code).upper(),
        "project_id": _required_value(project.get("id"), "project_id"),
        "project_name": _text(project.get("name")),
        "task_id": _required_value(task.get("id"), "task_id"),
        "task_name": _text(task.get("name")),
        "task_status": _text(task.get("status")),
        "report_count": report_count,
        "created_time": format_timestamp(task.get("createdTime")),
        "updated_time": format_timestamp(task.get("updatedTime")),
    }
    if story.get("id") is not None:
        metadata["story_id"] = story.get("id")
        metadata["story_name"] = _text(story.get("name"))
    tech_group = task.get("techGroup") or {}
    if _text(tech_group.get("name")):
        metadata["tech_group"] = _text(tech_group.get("name"))
    assignee = task.get("assignee") or {}
    if isinstance(assignee, dict) and _text(assignee.get("name")):
        metadata["assignee"] = _text(assignee.get("name"))
    keys = story_issue_keys(story)
    if keys:
        metadata["issue_key"] = keys[0]
        metadata["issue_keys"] = keys
    return metadata


def build_task_reports_tags(*, product_code: str, project: dict[str, Any], task: dict[str, Any]) -> list[str]:
    return _dedupe([
        DEVCENTER_SOURCE,
        f"{DEVCENTER_SOURCE}-task-reports",
        _text(product_code).upper(),
        _text(project.get("name")),
        *story_issue_keys(task.get("story") or {}),
    ])
