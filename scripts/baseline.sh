#!/usr/bin/env bash
# Repeatable baseline for the paths a Skald user hits most: worker startup and test
# suite, backend type check, frontend production build and bundle size, repo weight.
# Usage: scripts/baseline.sh [runs]   (default 3; reports min-of-N milliseconds)
set -euo pipefail

cd "$(dirname "$0")/.."
RUNS="${1:-3}"
export PATH="$HOME/.local/node/bin:$PATH"

now_ms() { date +%s%3N; }

min_of() {
    local label="$1" cmd="$2" best=""
    for _ in $(seq 1 "$RUNS"); do
        local start end elapsed code
        start=$(now_ms)
        code=0
        timeout "${PER_RUN_TIMEOUT:-240}" bash -c "$cmd" >/dev/null 2>&1 || code=$?
        end=$(now_ms)
        if [ "$code" -eq 124 ]; then
            echo "$label=timeout"
            return
        fi
        if [ "$code" -ne 0 ]; then
            echo "$label=failed($code)"
            return
        fi
        elapsed=$((end - start))
        if [ -z "$best" ] || [ "$elapsed" -lt "$best" ]; then best=$elapsed; fi
    done
    echo "$label=$best"
}

echo "host=$(hostname)"
echo "commit=$(git rev-parse --short HEAD)"
echo "runs=$RUNS"
min_of worker_import_ms "cd worker && uv run --frozen python -c 'import skald_worker.main'"
min_of worker_tests_ms "cd worker && uv run --frozen pytest -q"
min_of backend_typecheck_ms "cd backend && npx tsc --noEmit"
min_of frontend_build_ms "node node_modules/typescript/bin/tsc -b && ./node_modules/.bin/vite build"
echo "frontend_dist_bytes=$( (du -sb frontend/dist 2>/dev/null || true) | cut -f1)"
echo "tracked_files=$(git ls-files | wc -l | tr -d ' ')"
echo "node_compile_cache_bytes=$(git ls-tree -r -l HEAD node-compile-cache 2>/dev/null | awk '{s+=$4} END {print s+0}')"
echo "repo_worktree_bytes=$(git ls-files -z | du -cb --files0-from=- 2>/dev/null | tail -1 | cut -f1)"
