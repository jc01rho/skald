"""Collectors package."""

from skald_worker.collectors.devcenter_collector import DevcenterCollector, get_devcenter_collector
from skald_worker.collectors.docs_collector import DocsCollector, get_docs_collector
from skald_worker.collectors.jira_collector import JiraCollector, get_jira_collector
from skald_worker.collectors.notion_collector import NotionCollector, get_notion_collector
from skald_worker.collectors.release_collector import ReleaseCollector, get_release_collector
from skald_worker.collectors.userdata_collector import UserdataCollector, get_userdata_collector

__all__ = [
    "JiraCollector",
    "get_jira_collector",
    "DocsCollector",
    "get_docs_collector",
    "NotionCollector",
    "get_notion_collector",
    "ReleaseCollector",
    "get_release_collector",
    "UserdataCollector",
    "get_userdata_collector",
    "DevcenterCollector",
    "get_devcenter_collector",
]
