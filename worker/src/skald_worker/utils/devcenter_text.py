"""Text helpers shared by the devcenter board rendering and mapping code."""

import re
from datetime import datetime
from typing import Any

_MENTION_PATTERN = re.compile(r"\[(@[^\]]*)\]\(mention:[^)]*\)")


def format_timestamp(value: Any) -> str:
    """Render an ISO timestamp as ``YYYY-MM-DD HH:MM:SS`` without timezone conversion.

    Blank input gives ``""`` and text that does not parse comes back stripped.
    """
    if value is None:
        return ""
    text = str(value).strip()
    if not text:
        return ""
    try:
        return datetime.fromisoformat(text).strftime("%Y-%m-%d %H:%M:%S")
    except ValueError:
        return text


def normalize_mentions(text: Any) -> str:
    """Turn ``[@name](mention:id)`` links into plain ``@name``; other links stay as they are."""
    if text is None:
        return ""
    return _MENTION_PATTERN.sub(lambda match: match.group(1), str(text))
