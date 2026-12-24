# Skald Worker

Data collection worker for Skald. It syncs Jira issues, technical documents, Notion wiki pages, and devcenter board posts, exposes search/chat helper APIs, and runs background schedulers for ingestion.

## Features

- **Jira issue sync** via scheduled polling and manual `/sync`
- **Technical docs sync** via scheduled daily sync and manual `/sync`
- **Notion wiki sync** via scheduled daily sync and manual `/sync`
- **Devcenter board sync** via scheduled daily sync and manual `/sync`
- **Search proxy** to the main Skald API
- **Similar issues lookup** based on Jira issue content
- **RAG chat proxy** to the main Skald API

## Quick Start

### Local Development

1. Copy environment file:

    ```bash
    cp .env.example .env
    ```

2. Edit `.env` with your credentials and base URLs.

3. Install dependencies:

    ```bash
    uv sync --extra dev
    ```

4. Run the server on port `8080`:

    ```bash
    uv run python -m skald_worker.main
    ```

### Docker

```bash
docker build -t skald-worker .
docker run -p 8080:8080 --env-file .env skald-worker
```

### Kubernetes

See [k8s/README.md](k8s/README.md) for worker-only manifests and [../k8s/README.md](../k8s/README.md) for the root deployment flow.

## Runtime Behavior

- Jira sync runs every `JIRA_POLL_INTERVAL_MINUTES` when `JIRA_ENABLED=true` and `JIRA_SERVER` is set.
- Docs sync runs daily at `DOCS_SYNC_CRON_HOUR:DOCS_SYNC_CRON_MINUTE` and fetches documents updated within the last `DOCS_SYNC_DAYS` days when `DOCS_ENABLED=true` and `SPMS_BASE_URL` is set. It collects functions, tech guides, information definitions, troubleshooting guides, and screens, in that order.
- Function and information memos carry the SPMS change history: per-version comments, issue comments (without their authors), and linked Jira issues; functions also list their input definitions. The versions are available as `change_versions` and `latest_change_version` in the memo metadata, while `source_version` stays the raw CMS version field.
- The authoritative docs sync retires functions and information definitions whose SPMS status is `deprecated`, `unused`, or `archived`, after the same two-run absence check as deleted ones. Drafts are kept.
- Notion sync runs daily at `NOTION_SYNC_CRON_HOUR:NOTION_SYNC_CRON_MINUTE` when `NOTION_ENABLED=true`, `NOTION_TOKEN`, and `NOTION_ROOT_PAGE_ID` are all set.
- Devcenter sync runs daily at `DEVCENTER_SYNC_CRON_HOUR:DEVCENTER_SYNC_CRON_MINUTE` when `DEVCENTER_ENABLED=true`, `DEVCENTER_BASE_URL`, `DEVCENTER_WEB_URL` (used to build the post links), and `DEVCENTER_ACCESS_KEY` are all set. It collects the product-project board posts of the projects whose product code is in `DEVCENTER_PRODUCT_CODES` (default `ENTERPRISE`), including their comments and authors. Each memo carries devcenter's answer status (resolved, answer completed, pending, or no answer target) in the header line and in the `answer_status` metadata.
- The service listens on `HOST` / `PORT` and defaults to `0.0.0.0:8080`.

## API Endpoints

All endpoints are served from the worker process on port `8080`.

| Endpoint          | Method | Description                                                                             |
| ----------------- | ------ | --------------------------------------------------------------------------------------- |
| `/health`         | GET    | Health check with collector/scheduler/sync state                                        |
| `/metrics`        | GET    | Prometheus metrics                                                                      |
| `/search`         | POST   | Search via Skald backend                                                                |
| `/similar-issues` | POST   | Find similar Jira issues                                                                |
| `/chat`           | POST   | Chat via Skald backend                                                                  |
| `/sync`           | POST   | Manual sync trigger for `jira`, `docs`, `notion`, `release`, `userdata`, or `devcenter` |

### Example: Search

```bash
curl -X POST http://localhost:8080/search \
  -H "Content-Type: application/json" \
  -d '{"query": "database connection error", "limit": 5}'
```

### Example: Find Similar Issues

```bash
curl -X POST http://localhost:8080/similar-issues \
  -H "Content-Type: application/json" \
  -d '{"issue_key": "PROJ-123", "limit": 5}'
```

### Example: Chat

```bash
curl -X POST http://localhost:8080/chat \
  -H "Content-Type: application/json" \
  -d '{"message": "How do I fix database connection issues?"}'
```

### Example: Manual Sync

```bash
# Sync Jira issues
curl -X POST http://localhost:8080/sync \
  -H "Content-Type: application/json" \
  -d '{"source": "jira", "options": {"max_results": 100}}'

# Sync technical docs
curl -X POST http://localhost:8080/sync \
  -H "Content-Type: application/json" \
  -d '{"source": "docs", "options": {"max_documents": 500}}'

# Sync Notion wiki pages
curl -X POST http://localhost:8080/sync \
  -H "Content-Type: application/json" \
  -d '{"source": "notion"}'

# Sync devcenter board posts
curl -X POST http://localhost:8080/sync \
  -H "Content-Type: application/json" \
  -d '{"source": "devcenter"}'
```

## Configuration Highlights

See `src/skald_worker/config.py` for the full settings model.

| Variable                       | Purpose                                         | Default                                                             |
| ------------------------------ | ----------------------------------------------- | ------------------------------------------------------------------- |
| `SKALD_BASE_URL`               | Base URL for Skald backend API                  | `http://localhost:3000`                                             |
| `SKALD_API_KEY`                | API key used by worker API client               | empty                                                               |
| `SKALD_PROJECT_ID`             | Target project for ingested memos               | empty                                                               |
| `JIRA_SERVER`                  | Jira server URL used for API access             | empty                                                               |
| `JIRA_URL`                     | Jira browser URL used for issue links           | empty                                                               |
| `JIRA_JQL_FILTER`              | Default Jira sync filter                        | `TYPE IN (인시던트, 장애, 제품 요구사항) AND updated >= -1d ORDER BY updated DESC` |
| `JIRA_POLL_INTERVAL_MINUTES`   | Jira sync interval                              | `10`                                                                |
| `SPMS_BASE_URL`                | Technical docs API base URL                     | empty                                                               |
| `DOCS_SYNC_CRON_HOUR`          | Daily docs sync hour                            | `3`                                                                 |
| `DOCS_SYNC_CRON_MINUTE`        | Daily docs sync minute                          | `0`                                                                 |
| `DOCS_SYNC_DAYS`               | Docs lookback window in days                    | `7`                                                                 |
| `NOTION_ENABLED`               | Enable Notion wiki sync                         | `False`                                                             |
| `NOTION_ROOT_PAGE_ID`          | Root Notion page ID to crawl                    | empty                                                               |
| `NOTION_SYNC_CRON_HOUR`        | Daily Notion sync hour                          | `1`                                                                 |
| `NOTION_SYNC_CRON_MINUTE`      | Daily Notion sync minute                        | `0`                                                                 |
| `DEVCENTER_ENABLED`            | Enable devcenter board post sync                | `False`                                                             |
| `DEVCENTER_BASE_URL`           | Devcenter backend API base URL                  | empty                                                               |
| `DEVCENTER_WEB_URL`            | Devcenter web URL for post links (required)     | empty                                                               |
| `DEVCENTER_ACCESS_KEY`         | Devcenter bearer key (keep it secret)           | empty                                                               |
| `DEVCENTER_PRODUCT_CODES`      | Synced codes (only `ENTERPRISE` is mapped)      | `ENTERPRISE`                                                        |
| `DEVCENTER_SYNC_CRON_HOUR`     | Daily devcenter sync hour                       | `2`                                                                 |
| `DEVCENTER_SYNC_CRON_MINUTE`   | Daily devcenter sync minute                     | `0`                                                                 |
| `DEVCENTER_SYNC_DELAY_SECONDS` | Pause between posts (stay under API rate limit) | `0.2`                                                               |
| `WORKER_API_KEY`               | Optional auth key for worker endpoints          | empty                                                               |
| `SYNC_STATE_FILE`              | Durable sync state persistence file             | `/var/lib/skald-worker/sync-state.json`                             |

Only `ENTERPRISE` has a Skald `product_id` mapping. A code in `DEVCENTER_PRODUCT_CODES` without a mapping fails the devcenter run before any request is sent.

The root production Worker deployment mounts `/var/lib/skald-worker` from the `skald-worker-state` PVC, so successful cursors and authoritative reconciliation manifests survive Pod replacement and Deployment rollouts.
## Architecture

```text
worker/
├── src/skald_worker/
│   ├── api/              # FastAPI routes and schemas
│   ├── clients/          # HTTP clients (Skald API)
│   ├── collectors/       # Data collectors (Jira, Docs, Notion, Devcenter)
│   ├── config.py         # Settings from environment
│   ├── scheduler.py      # Background scheduler
│   └── main.py           # Application entry point
├── k8s/                  # Worker-only Kubernetes manifests
├── Dockerfile
└── pyproject.toml
```

## Known Limitations

- Notion sync currently does not handle deleted or archived pages.
- Notion database blocks are not traversed or queried; only page trees are supported.

## License

MIT
