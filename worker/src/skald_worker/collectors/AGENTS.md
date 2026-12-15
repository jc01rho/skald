# WORKER COLLECTORS

**Generated:** 2026-04-29
**Domain:** Source Ingestion Connectors (Score 13)

## OVERVIEW

Collectors normalize external systems into backend memo/source payloads. Keep source-specific auth, pagination, and retry behavior local to each collector.

## WHERE TO LOOK

| Source | Location | Notes |
| --- | --- | --- |
| Jira | `jira_collector.py` | issue/project ingestion |
| Docs/web | docs collector files | website/document collection |
| Notion | Notion collector files + `../utils/notion_blocks.py` | SDK retries, block rendering |
| Release/user data | release/userdata collector files | release memo surfaces and user content |
| Devcenter board | `devcenter_collector.py`, `../clients/devcenter.py`, `../utils/devcenter_*.py` | product-project board posts with comments; memo source `devcenter` |
| Base/shared | base collector files | common payload contracts |

## CONVENTIONS

- Collector env toggles are modeled in `config.py`; `worker/.env.example` sets `JIRA_ENABLED=false`.
- Notion collector uses internal `tenacity.AsyncRetrying` because shared retry helpers are `httpx`-centric.
- Release memos should include metadata `product_id='sparrow'`, `version`, `release_date`, and a `## 릴리즈 노트` section.
- Source payloads should preserve stable identifiers for idempotent backend updates.

### New source checklist

- A source is only a new `source` string passed to `upsert_memo`; the backend column is a free string, so no migration is needed.
- Write the memos into the Skald project that the MCP and the chat API search; neither filters on `source`.
- The Discord bot in production (Hermes) reads memos through MCP `search_specs` candidates, which carry memo text but not metadata, so provenance and the source link belong in the memo text (devcenter renders `> 출처:` and `> 원문:` lines).
- Set `metadata.source_url` (the chat API reference link) and `metadata.product_id` (the legacy Discord bot adds a `product_id` equality filter when a question names a product; devcenter `ENTERPRISE` maps to `sparrow`). `SkaldClient.upsert_memo` warns `Memo is missing search metadata` when a source outside `SEARCH_METADATA_EXEMPT_SOURCES` lacks them.
- The content hash covers content only, so a metadata-only change does not update an existing memo.
- Add the config toggle, `.env.example` entry, `worker/k8s` configmap entry and tests.
- After the first ingest check per-source counts and metadata coverage in the database and one MCP `search_specs` title query.

## ANTI-PATTERNS

- Do not copy production secrets into `.env.example` or tracked k8s templates.
- Do not assume Notion response block payloads are fully populated; render nullable fields defensively.
- Do not add a collector without corresponding settings and deployment config review.
- Do not bypass backend memo APIs with direct DB writes from the worker.
