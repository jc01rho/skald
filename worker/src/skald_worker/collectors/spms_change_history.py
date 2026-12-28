"""Normalize and render the change history and structured fields carried by SPMS details."""

import re
from typing import Any

NUMERIC_VERSION_PATTERN = re.compile(r"\d+(?:\.\d+)*")


def version_sort_key(version: str) -> tuple[int, ...]:
    """Return a numeric ordering key; non-version labels such as "FIX-0207" sort below every version."""
    stripped = version.strip()
    if not NUMERIC_VERSION_PATTERN.fullmatch(stripped):
        return ()
    return tuple(int(part) for part in stripped.split("."))


def normalize_version_comments(item: dict[str, Any]) -> list[dict[str, str]]:
    """Return {"version", "contents"} entries, newest version first and in source order within a version."""
    entries: list[dict[str, str]] = []
    for comment in item.get("comments") or []:
        contents = (comment.get("contents") or "").strip()
        if not contents:
            continue
        entries.append({"version": (comment.get("version") or "").strip(), "contents": contents})
    return sorted(entries, key=lambda entry: version_sort_key(entry["version"]), reverse=True)


def list_change_versions(item: dict[str, Any]) -> list[str]:
    """Return the distinct numeric versions named by the version comments, newest first."""
    versions: list[str] = []
    for entry in normalize_version_comments(item):
        version = entry["version"]
        if version_sort_key(version) and version not in versions:
            versions.append(version)
    return versions


def latest_change_version(item: dict[str, Any]) -> str | None:
    """Return the newest numeric version among the version comments and the item's own version."""
    candidates = list_change_versions(item)
    own_version = (item.get("version") or "").strip()
    if version_sort_key(own_version):
        candidates = [*candidates, own_version]
    if not candidates:
        return None
    return max(candidates, key=version_sort_key)


def normalize_issue_comments(item: dict[str, Any]) -> list[dict[str, str]]:
    """Return {"issue_id", "comment", "timestamp"} entries, newest first, without the comment author."""
    entries: list[dict[str, str]] = []
    for comment in item.get("issueComments") or []:
        contents = (comment.get("comment") or "").strip()
        if not contents:
            continue
        entries.append(
            {
                "issue_id": str(comment.get("issueId") or ""),
                "comment": contents,
                "timestamp": comment.get("timestamp") or "",
            }
        )
    return sorted(entries, key=lambda entry: entry["timestamp"], reverse=True)


def normalize_linked_issues(item: dict[str, Any]) -> list[str]:
    """Return the distinct Jira keys linked through any of the SPMS issue fields."""
    keys: set[str] = set()
    for entry in item.get("jiras") or []:
        keys.add(str((entry.get("jira_id") or {}).get("issueId") or ""))
    for entry in item.get("jira_issues") or []:
        keys.add(str(entry.get("id") or ""))
    for key in item.get("jira") or []:
        keys.add(str(key or ""))
    for comment in item.get("issueComments") or []:
        keys.add(str(comment.get("issueId") or ""))
    keys = {key.strip() for key in keys if key and key.strip()}
    return sorted(keys, key=_linked_issue_sort_key)


def _linked_issue_sort_key(key: str) -> tuple[str, int]:
    prefix, _, number = key.rpartition("-")
    return prefix, int(number) if number.isdigit() else 0


def normalize_input_information(item: dict[str, Any]) -> list[dict[str, Any]]:
    """Return {"information_spms_id", "title", "properties"} entries for resolvable input definitions."""
    entries: list[dict[str, Any]] = []
    for entry in item.get("input_list") or []:
        information = entry.get("Information_Definition_id")
        if not information:
            continue
        entries.append(
            {
                "information_spms_id": str(information.get("id")),
                "title": information.get("Name") or "",
                "properties": list(information.get("properties") or []),
            }
        )
    return entries


VALUE_RULE_LABELS = {"unique": "중복 불가", "required": "필수"}


def render_value_rules(item: dict[str, Any]) -> list[str]:
    """Render the "값의 범위" and "정보 속성" sections of an information definition, each only when it has content."""
    rules: list[str] = []
    for rule in item.get("range") or []:
        value = (rule.get("range") or "").strip()
        message = (rule.get("message") or "").strip()
        label = VALUE_RULE_LABELS.get(rule.get("type") or "", "")
        text = value or ("" if label else message)
        if label and text and not text.startswith(label):
            text = f"{label}: {text}"
        text = text or label
        if not text:
            continue
        rules.extend(_render_list_item("- ", text))
        if message and message != text:
            rules.extend(_render_list_item("  - ", f"오류 메시지: {message}"))
    lines = ["\n## 값의 범위\n", *rules] if rules else []

    attributes = [
        ("속성", ", ".join(item.get("properties") or [])),
        ("기본 값", item.get("default_value")),
        ("기본 정렬", item.get("default_order")),
        ("NULL 정렬", item.get("null_order")),
    ]
    rendered = [
        line
        for name, value in attributes
        if value not in (None, "")
        for line in _render_list_item("- ", f"{name}: {value}")
    ]
    if rendered:
        lines.extend(["\n## 정보 속성\n", *rendered])
    return lines


def render_version_comments(item: dict[str, Any]) -> list[str]:
    """Render the "버전 별 의견" section, or nothing when the item has no version comments."""
    entries = normalize_version_comments(item)
    if not entries:
        return []
    lines = ["\n## 버전 별 의견\n"]
    current_version: str | None = None
    for entry in entries:
        version = entry["version"]
        if version != current_version:
            lines.append(f"### {version or '버전 미지정'}")
            current_version = version
        lines.extend(_render_list_item("- ", entry["contents"]))
    return lines


def _render_list_item(prefix: str, text: str) -> list[str]:
    first, *rest = text.split("\n")
    return [f"{prefix}{first}", *(f"    {line}" if line else "" for line in rest)]


def render_issue_comments(item: dict[str, Any]) -> list[str]:
    """Render the "변경 이력" section, or nothing when the item has no issue comments."""
    entries = normalize_issue_comments(item)
    if not entries:
        return []
    lines = ["\n## 변경 이력\n"]
    for entry in entries:
        date = entry["timestamp"][:10]
        lines.extend(_render_list_item("- ", f"{date} #{entry['issue_id']}: {entry['comment']}"))
    return lines


def render_linked_issues(item: dict[str, Any]) -> list[str]:
    """Render the "연관 이슈" section, or nothing when the item links no issue."""
    keys = normalize_linked_issues(item)
    if not keys:
        return []
    return ["\n## 연관 이슈\n", f"- {', '.join(keys)}"]


def render_input_information(item: dict[str, Any]) -> list[str]:
    """Render the "입력 정보" section, or nothing when the item has no input definitions."""
    entries = normalize_input_information(item)
    if not entries:
        return []
    lines = ["\n## 입력 정보\n"]
    for entry in entries:
        lines.append(f"- [{entry['title']}](/information/{entry['information_spms_id']})")
        if entry["properties"]:
            lines.append(f"  - 속성: {', '.join(entry['properties'])}")
    return lines
