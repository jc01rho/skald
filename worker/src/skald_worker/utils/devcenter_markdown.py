"""Markdown rendering for devcenter board posts and comments."""

from typing import Any

from skald_worker.utils.devcenter_mapping import (
    ANSWER_STATUS_COMPLETED,
    ANSWER_STATUS_NONE,
    ANSWER_STATUS_PENDING,
    ANSWER_STATUS_RESOLVED,
    answer_group_counts,
    answer_status,
    story_issue_keys,
)
from skald_worker.utils.devcenter_text import format_timestamp, normalize_mentions

UNKNOWN_WRITER = "알 수 없음"
EMPTY_COMMENT = "(내용 없음)"
EMPTY_BODY = "(본문 없음)"
EMPTY_TITLE = "(제목 없음)"
DEFAULT_POST_TYPE = "OTHER"
NO_GROUPS = "없음"
ANSWER_STATUS_LABELS = {
    ANSWER_STATUS_RESOLVED: "해결됨",
    ANSWER_STATUS_COMPLETED: "답변 완료",
    ANSWER_STATUS_PENDING: "미답변",
    ANSWER_STATUS_NONE: "답변 대상 없음",
}


def status_text(post: dict[str, Any]) -> str:
    """Render the header status like the devcenter board badge, with the answer progress counts."""
    status = answer_status(post)
    label = ANSWER_STATUS_LABELS[status]
    if status not in (ANSWER_STATUS_COMPLETED, ANSWER_STATUS_PENDING):
        return label
    required, answered = answer_group_counts(post)
    return f"{label} ({answered or 0}/{required})"


def render_comment(index: int, comment: dict[str, Any]) -> str:
    """Render ``### {index}. {writer} · {created}`` and the text; ``(수정 ...)`` marks a later edit."""
    writer = comment.get("writer") or {}
    writer_name = str(writer.get("name") or "").strip() or UNKNOWN_WRITER
    created = format_timestamp(comment.get("createdTime"))
    updated = format_timestamp(comment.get("updatedTime"))
    edited = f" (수정 {updated})" if updated and updated != created else ""
    contents = normalize_mentions(comment.get("contents")).strip() or EMPTY_COMMENT
    return f"### {index}. {writer_name} · {created}{edited}\n\n{contents}"


def render_post_markdown(
    source: str,
    post: dict[str, Any],
    comments: list[dict[str, Any]],
    source_url: str = "",
) -> str:
    """Render the memo body for one board post with its comments in API order.

    The 출처 and 원문 lines keep the provenance and the link inside the text, because MCP search
    candidates show memo text but not memo metadata. Layout::

        # [{TYPE}] {title}

        > 출처: devcenter {SOURCE} 게시판
        > 원문: {source_url}
        > 프로젝트: {projectName}({projectId})
        > 스토리: {storyName}({storyId})
        > 이슈키: {issueKey}
        > 게시글: {id}
        > 작성자: {writer name}
        > 작성: {created} / 최종수정: {updated}
        > 상태: {status_text} / 댓글 {len(comments)} / 담당 그룹: {group names joined by ", "}

        ## 본문

        {contents}

        ## 댓글 {len(comments)}개

        {render_comment(1, ...)}

        ---

        {render_comment(2, ...)}

    ``status_text`` is one of ``해결됨``, ``답변 완료 (n/m)``, ``미답변 (n/m)`` or ``답변 대상 없음``.
    The 원문, 프로젝트, 스토리 and 이슈키 lines are left out when their value is missing, the 스토리 line also
    for a PROJECT post, and the 댓글 section for a post without comments. The output must stay
    deterministic: the memo content hash decides whether an existing memo is updated.
    """
    source = source.strip().upper()
    post_type = str(post.get("type") or "").strip().upper() or DEFAULT_POST_TYPE
    title = str(post.get("title") or "").strip() or EMPTY_TITLE
    writer = post.get("writer") or {}
    writer_name = str(writer.get("name") or "").strip() or UNKNOWN_WRITER
    created = format_timestamp(post.get("createdTime"))
    updated = format_timestamp(post.get("updatedTime")) or created
    groups: list[str] = []
    for group in post.get("techGroups") or []:
        name = str((group or {}).get("name") or "").strip()
        if name:
            groups.append(name)
    groups_text = ", ".join(groups) or NO_GROUPS
    status = status_text(post)
    contents = normalize_mentions(post.get("contents")).strip() or EMPTY_BODY

    header = [f"> 출처: devcenter {source} 게시판"]
    if source_url.strip():
        header.append(f"> 원문: {source_url.strip()}")
    for label, name, ident in (
        ("프로젝트", post.get("projectName"), post.get("projectId")),
        ("스토리", post.get("storyName"), post.get("storyId")),
    ):
        if label == "스토리" and source != "STORY":
            continue
        name_text = str(name or "").strip()
        id_text = "" if ident is None else str(ident).strip()
        rendered = f"{name_text}({id_text})" if name_text and id_text else name_text or id_text
        if rendered:
            header.append(f"> {label}: {rendered}")
    issue_key = str(post.get("issueKey") or "").strip()
    if issue_key:
        header.append(f"> 이슈키: {issue_key}")
    header.append(f"> 게시글: {post.get('id')}")
    header.append(f"> 작성자: {writer_name}")
    header.append(f"> 작성: {created} / 최종수정: {updated}")
    header.append(f"> 상태: {status} / 댓글 {len(comments)} / 담당 그룹: {groups_text}")

    blocks = [
        f"# [{post_type}] {title}",
        "\n".join(header),
        f"## 본문\n\n{contents}",
    ]
    if comments:
        rendered_comments = "\n\n---\n\n".join(render_comment(index, item) for index, item in enumerate(comments, 1))
        blocks.append(f"## 댓글 {len(comments)}개\n\n{rendered_comments}")
    return "\n\n".join(blocks) + "\n"


def _named(label: str, value: Any) -> str:
    """Render ``name(id)`` when both exist, otherwise whichever is present."""
    obj = value if isinstance(value, dict) else {}
    name = str(obj.get("name") or "").strip()
    ident = obj.get("id")
    if name and ident is not None:
        return f"{name}({ident})"
    return name or (str(ident) if ident is not None else "")


def _person_name(value: Any) -> str:
    if isinstance(value, dict):
        return str(value.get("name") or "").strip()
    return ""


def render_report(index: int, report: dict[str, Any]) -> str:
    """Render one task report like ``render_comment`` with the report title and reporter."""
    reporter = _person_name(report.get("reporter")) or UNKNOWN_WRITER
    created = format_timestamp(report.get("createdTime"))
    updated = format_timestamp(report.get("updatedTime"))
    edited = f" (수정 {updated})" if updated and updated != created else ""
    title = str(report.get("title") or "").strip() or EMPTY_TITLE
    note = normalize_mentions(report.get("note")).strip() or EMPTY_BODY
    return f"### {index}. {title} · {reporter} · {created}{edited}\n\n{note}"


def render_story_comments_markdown(
    story: dict[str, Any],
    comments: list[dict[str, Any]],
    source_url: str = "",
) -> str:
    """Render a story's general comments (separate from its board posts)."""
    name = str(story.get("name") or "").strip() or EMPTY_TITLE
    header = ["> 출처: devcenter 스토리 댓글"]
    if source_url.strip():
        header.append(f"> 원문: {source_url.strip()}")
    project = _named("프로젝트", story.get("project"))
    if project:
        header.append(f"> 프로젝트: {project}")
    header.append(f"> 스토리: {name}({story.get('id')})")
    keys = story_issue_keys(story)
    if keys:
        header.append("> 이슈키: " + ", ".join(keys))
    status = str(story.get("status") or "").strip()
    if status:
        header.append(f"> 상태: {status}")
    manager = _person_name(story.get("manager"))
    if manager:
        header.append(f"> 담당자: {manager}")
    header.append(
        f"> 작성: {format_timestamp(story.get('createdTime'))} / 최종수정: {format_timestamp(story.get('updatedTime'))}"
    )
    rendered = "\n\n---\n\n".join(render_comment(index, item) for index, item in enumerate(comments, 1))
    blocks = [f"# [스토리 댓글] {name}", "\n".join(header), f"## 스토리 댓글 {len(comments)}개\n\n{rendered}"]
    return "\n\n".join(blocks) + "\n"


def render_task_reports_markdown(
    task: dict[str, Any],
    reports: list[dict[str, Any]],
    source_url: str = "",
) -> str:
    """Render a task's review/design reports (and its goals/description) for Skald memos."""
    name = str(task.get("name") or "").strip() or EMPTY_TITLE
    header = ["> 출처: devcenter 태스크 보고서"]
    if source_url.strip():
        header.append(f"> 원문: {source_url.strip()}")
    project = _named("프로젝트", task.get("project"))
    if project:
        header.append(f"> 프로젝트: {project}")
    story = _named("스토리", task.get("story"))
    if story:
        header.append(f"> 스토리: {story}")
    keys = story_issue_keys(task.get("story") or {})
    if keys:
        header.append("> 이슈키: " + ", ".join(keys))
    header.append(f"> 태스크: {name}({task.get('id')})")
    assignee = _person_name(task.get("assignee"))
    if assignee:
        header.append(f"> 담당자: {assignee}")
    status = str(task.get("status") or "").strip()
    if status:
        header.append(f"> 상태: {status}")
    header.append(
        f"> 작성: {format_timestamp(task.get('createdTime'))} / 최종수정: {format_timestamp(task.get('updatedTime'))}"
    )
    blocks = [f"# [태스크 보고서] {name}", "\n".join(header)]
    note = normalize_mentions(task.get("note")).strip()
    if note:
        blocks.append(f"## 태스크 설명\n\n{note}")
    goals = [g for g in (task.get("goals") or []) if isinstance(g, dict) and str(g.get("note") or "").strip()]
    if goals:
        blocks.append("## 목표\n\n" + "\n".join(f"- [{g.get('type') or 'BASIC'}] {g.get('note')}" for g in goals))
    rendered = "\n\n---\n\n".join(render_report(index, item) for index, item in enumerate(reports, 1))
    blocks.append(f"## 보고서 {len(reports)}개\n\n{rendered}")
    return "\n\n".join(blocks) + "\n"
