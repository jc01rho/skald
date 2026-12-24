import hashlib
import re
from pathlib import Path

ROOT = Path(__file__).parents[2]


def test_image_is_pinned_and_runtime_argv_is_exact():
    dockerfile = (ROOT / "Dockerfile").read_text()
    lock = (ROOT / "versions.lock").read_text()

    assert re.search(r'^ENTRYPOINT \["hermes"\]$', dockerfile, re.MULTILINE)
    assert re.search(r'^CMD \["gateway", "run"\]$', dockerfile, re.MULTILINE)
    assert "--platform" not in dockerfile
    assert "sh -c" not in dockerfile
    revision = re.search(r"^HERMES_REVISION=([0-9a-f]{40})$", lock, re.MULTILINE)
    assert revision is not None
    assert f"ARG HERMES_REVISION={revision.group(1)}" in dockerfile
    assert "3d1aefa0ab293b77d9ba68e2c7efe6d8b12136a4" not in dockerfile
    assert "git" in dockerfile
    assert "bash" in dockerfile
    assert "BUN_VERSION=1.3.14" in dockerfile
    python_base = "python:3.14.8-slim-trixie@sha256:a2b82f3c48559aa0a8446d9af49826b6e2b2016f4cd2afabfe6013ec53729170"
    assert f"ARG PYTHON_BASE={python_base}" in dockerfile
    assert f"PYTHON_BASE={python_base}" in lock
    assert "slim-bookworm" not in dockerfile
    assert "BUN_VERSION=1.3.14" in lock
    assert "SPARROW_FUNCTION_SPEC_" not in lock



def test_downstream_patch_is_pinned_and_upstream_dependencies_are_frozen():
    dockerfile = (ROOT / "Dockerfile").read_text()
    versions = dict(
        line.split("=", 1)
        for line in (ROOT / "versions.lock").read_text().splitlines()
        if line and not line.startswith("#")
    )
    patch_path = ROOT / versions["HERMES_DOWNSTREAM_PATCH"]

    assert patch_path.is_file()
    assert hashlib.sha256(patch_path.read_bytes()).hexdigest() == versions["HERMES_DOWNSTREAM_PATCH_SHA256"]
    assert f"ARG HERMES_DOWNSTREAM_PATCH={versions['HERMES_DOWNSTREAM_PATCH']}" in dockerfile
    assert f"ARG HERMES_DOWNSTREAM_PATCH_SHA256={versions['HERMES_DOWNSTREAM_PATCH_SHA256']}" in dockerfile
    assert "git -C \"${HERMES_HOME}/hermes-agent\" apply --check /tmp/hermes-downstream.patch" in dockerfile
    assert dockerfile.index("apply --check") < dockerfile.index("uv sync --frozen --no-dev")
    assert "UV_PYTHON=/usr/local/bin/python uv sync --frozen --no-dev --extra mcp --extra messaging" in dockerfile
    assert "uv sync --frozen --no-dev" in dockerfile
    assert "uv lock" not in dockerfile
    assert "HERMES_DISABLE_LAZY_INSTALLS=1" in dockerfile
    overlay = versions["HERMES_SECURITY_OVERLAY"].split()
    assert overlay and all(re.fullmatch(r"[a-z0-9-]+==[0-9]+(\.[0-9]+)+", pin) for pin in overlay)
    assert f'ARG HERMES_SECURITY_OVERLAY="{versions["HERMES_SECURITY_OVERLAY"]}"' in dockerfile
    install = "uv pip install --python .venv/bin/python --only-binary=:all: ${HERMES_SECURITY_OVERLAY}"
    assert dockerfile.count("uv pip install") == 1 and install in dockerfile
    assert dockerfile.index("uv sync --frozen") < dockerfile.index(install) < dockerfile.index("uv pip check")
    assert dockerfile.index("rm -rf /root/.cache/uv") < dockerfile.index("python -m pip uninstall --yes --no-cache-dir pip")
    assert "apt-get upgrade --yes --no-install-recommends" in dockerfile
    assert "uv pip check --python .venv/bin/python" in dockerfile
    assert "rm -rf /root/.cache/uv" in dockerfile

    role_check = "PYTHONPATH=. .venv/bin/python /tmp/check_discord_role_mention.py"
    assert (ROOT / "tools" / "check_discord_role_mention.py").is_file()
    assert "COPY tools/check_discord_role_mention.py /tmp/check_discord_role_mention.py" in dockerfile
    assert dockerfile.index("uv pip check") < dockerfile.index(role_check) < dockerfile.index("rm -rf /root/.cache/uv")

    patch = patch_path.read_text()
    assert "diff --git a/agent/onboarding.py b/agent/onboarding.py" in patch
    assert "diff --git a/plugins/platforms/discord/adapter.py b/plugins/platforms/discord/adapter.py" in patch
    pyproject_hunk = patch.split("diff --git a/pyproject.toml b/pyproject.toml", 1)[1].split("diff --git", 1)[0]
    changed = [line for line in pyproject_hunk.splitlines() if line[:1] in ("+", "-") and not line.startswith(("+++", "---"))]
    added = [line for line in changed if line.startswith("+")]
    assert len(changed) == 2 * len(added) and len(added) == 6
    pins = {
        match.group(1).lower(): match.group(2)
        for match in (re.search(r'"([A-Za-z0-9_.-]+)(?:\[[a-z]+\])?==([0-9.]+)', line) for line in added)
    }
    assert set(pins) == {"certifi", "mcp", "pillow", "pyjwt"}
    assert all(f"{name}=={version}" in overlay for name, version in pins.items())
    assert f"`browser-harness` requires `pillow==12.3.0`, but `{pins['pillow']}` is installed" in dockerfile
    assert "diff --git a/uv.lock b/uv.lock" not in patch


def test_workflow_runs_all_offline_pytest_and_pins_actions():
    workflow = (ROOT.parent / ".github" / "workflows" / "build-hermes-gateway.yml").read_text()

    assert "python -m pip install --disable-pip-version-check pytest==8.3.5 PyYAML==6.0.2" in workflow
    assert "python -m pytest hermes-runtime/tests/offline k8s/tests -v" in workflow
    assert workflow.count("- 'k8s/tests/**'") == 2
    assert re.search(
        r"- name: Run offline runtime and deployment tests\n\s+run: python -m pytest hermes-runtime/tests/offline k8s/tests -v",
        workflow,
    )
    assert "pull_request:" in workflow
    assert "push:" in workflow
    assert "HERMES_GITLAB_DEPLOY_KEY" not in workflow
    assert "webfactory/ssh-agent" not in workflow
    assert "ssh-keyscan" not in workflow
    assert "docker build --pull --file hermes-runtime/Dockerfile" in workflow
    assert "--ssh" not in workflow
    assert "= '[\"hermes\"]'" in workflow
    assert "= '[\"gateway\",\"run\"]'" in workflow
    assert ":latest" not in workflow
    assert re.search(r"severity:\s*HIGH,CRITICAL", workflow)
    assert re.search(r"exit-code:\s*['\"]?1['\"]?", workflow)
    assert "exit-code: '0'" not in workflow
    assert "severity: CRITICAL" not in workflow

    action_uses = re.findall(r"^\s*uses:\s*([^\s#]+)", workflow, re.MULTILINE)
    assert action_uses == [
        "actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683",
        "aquasecurity/trivy-action@c07df6fec6fa692e6fd1200d50aaa1fdd66f03c8",
        "docker/login-action@74a5d142397b4f367a81961eba4e8cd7edddf772",
        "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
    ]
    assert all(re.fullmatch(r"[^@\s]+@[0-9a-f]{40}", action) for action in action_uses)

    for image_step in (
        "Build immutable commit image",
        "Verify image command",
        "Scan image vulnerabilities and secrets",
    ):
        assert re.search(
            rf"- name: {re.escape(image_step)}\n\s+if: github\.event_name != 'pull_request'",
            workflow,
        )


def test_image_layout_and_http_functional_spec_mcp_contract():
    dockerfile = (ROOT / "Dockerfile").read_text()
    manifest = (ROOT.parent / "k8s" / "hermes-gateway-deployment.yaml").read_text()
    config = (ROOT / "config" / "config.yaml.example").read_text()

    assert 'git clone https://github.com/NousResearch/hermes-agent.git "${HERMES_HOME}/hermes-agent"' in dockerfile
    assert "uv sync --frozen --no-dev --extra mcp" in dockerfile
    assert "http.sslVerify=false" not in dockerfile
    assert "rm -rf \"${HERMES_HOME}/hermes-agent/.git\"" not in dockerfile
    assert "command: ['hermes']" in manifest
    assert "args: ['gateway', 'run']" in manifest
    assert manifest.count("image: HERMES_IMAGE") == 1
    assert "sparrow-function-spec" not in manifest
    assert "http.sslVerify=false" not in manifest
    assert "bun install --frozen-lockfile" not in manifest
    assert "chown -R" not in manifest
    assert config.count("sparrow-function-spec:") == 1
    assert "url: https://mcp.skald.sparrow.me.kr/mcp" in config
    assert "enabled: true" in config
    # The functional-spec MCP stays HTTP-only; the only stdio server is the read-only Discord search MCP,
    # which runs with Hermes' own frozen Python and code mounted from the discord-search-mcp ConfigMap.
    functional_spec_block = config.split("sparrow-function-spec:", 1)[1].split("discord-search:", 1)[0]
    assert "command:" not in functional_spec_block
    assert config.count("command:") == 1
    assert "discord-search:\n    command: /var/lib/hermes/hermes-agent/.venv/bin/python" in config
    assert "- /opt/discord-search-mcp/server.py" in config
    assert "SKALD_DISCORD_API_KEY: ${SKALD_DISCORD_API_KEY}" in config
    assert "name: discord-search-mcp" in manifest
    assert "mountPath: /opt/discord-search-mcp" in manifest
    assert "key: SKALD_DISCORD_API_KEY" in manifest
    assert "/opt/sparrow-function-spec" not in config
    assert "platform_toolsets:\n  discord: []" in config
    assert "provider: skald-proxy" in config
    assert "key_env: OPENAI_API_KEY" in config
    assert "${OPENAI_MODEL}" not in config
    assert "${OPENAI_BASE_URL}" not in config
    assert "disabled_toolsets:\n    - kanban" in config
    assert "name: DISCORD_ALLOW_ALL_USERS" in manifest
    assert "key: DISCORD_ALLOW_ALL_USERS" in manifest
    assert "name: DISCORD_ALLOWED_USERS" not in manifest
    assert "name: DISCORD_ALLOWED_CHANNELS" in manifest
    assert "key: DISCORD_ALLOWED_CHANNELS" in manifest
    assert "name: DISCORD_HOME_CHANNEL" in manifest
    assert "key: DISCORD_HOME_CHANNEL" in manifest
    assert "name: DISCORD_HOME_CHANNEL_NAME" in manifest
    assert "key: DISCORD_HOME_CHANNEL_NAME" in manifest
    assert "DISCORD_ALLOW_ALL_USERS" in manifest
    assert "skald.io/hermes-config-revision: 'functional-spec-http-v1-discord-search-v1'" in manifest
    assert 'allowed_channels: "*"' in config
    assert "slash_commands: false" in config
    assert "onboarding:\n  profile_build: off" in config
    assert "mountPath: /var/lib/hermes/SOUL.md" in manifest
    assert "subPath: SOUL.md" in manifest
    assert "key: SOUL.md" in manifest
    configmap = (ROOT.parent / "k8s" / "hermes-gateway-configmap.yaml.example").read_text()
    # Discord users must never see tool names or search queries while Parrot works.
    assert 'tool_progress: "off"' in config
    assert "tool_progress: 'off'" in configmap
    for source in (config, configmap):
        assert "busy_ack_detail: false" in source
        assert "long_running_notifications: generic" in source
        assert "cleanup_progress: true" in source
    assert "https://spms.sparrow.me.kr/enterprise/information/<id>" in configmap
    assert "/information/1337" in configmap
    assert "https://spms.sparrow.me.kr/enterprise/information/1337" in configmap


def test_docker_context_excludes_secret_bearing_local_state():
    ignored = (ROOT / ".dockerignore").read_text().splitlines()
    assert "**/.env" in ignored
    assert "**/.env.*" in ignored
    assert "**/auth.json" in ignored
    assert "**/sessions/" in ignored
    assert ".gjc/" in ignored
