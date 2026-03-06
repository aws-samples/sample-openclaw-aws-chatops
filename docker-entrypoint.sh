#!/bin/bash
set -euo pipefail

OPENCLAW_DIR="${HOME}/.openclaw"
CONFIG_FILE="${OPENCLAW_DIR}/openclaw.json"
AGENTS_DIR="${OPENCLAW_DIR}/agents"

echo "[entrypoint] OpenClaw container starting..."
echo "[entrypoint] HOME=${HOME} OPENCLAW_DIR=${OPENCLAW_DIR}"

# ─── mcporter config setup ────────────────────────────────────────────────────
# mcporter reads config from $CWD/config/mcporter.json (Lesson #34).
# The gateway runs from /opt/openclaw (owned by root, not writable).
# Solution: write mcporter.json to the volume, then symlink /opt/openclaw/config
# so mcporter finds it when the gateway spawns mcporter as a subprocess.
MCPORTER_CONF_DIR="${OPENCLAW_DIR}/config"
mkdir -p "${MCPORTER_CONF_DIR}"

# Symlink /opt/openclaw/config -> volume config dir (mcporter reads from cwd/config/)
if [ ! -L "/opt/openclaw/config" ]; then
  ln -sf "${MCPORTER_CONF_DIR}" /opt/openclaw/config 2>/dev/null || true
  echo "[entrypoint] Symlinked /opt/openclaw/config -> ${MCPORTER_CONF_DIR}"
fi

# ─── First-run: generate config from environment variables ───────────────────
if [ ! -f "${CONFIG_FILE}" ]; then
  echo "[entrypoint] First run detected. Generating config from env vars..."
  mkdir -p "${OPENCLAW_DIR}"

  # Generate gateway token if not provided via env var
  if [ -z "${OPENCLAW_GATEWAY_TOKEN:-}" ]; then
    OPENCLAW_GATEWAY_TOKEN=$(node -e "console.log(require('crypto').randomBytes(24).toString('hex'))")
    export OPENCLAW_GATEWAY_TOKEN
    echo "[entrypoint] Generated gateway token: ${OPENCLAW_GATEWAY_TOKEN}"
    echo "[entrypoint] Save this token — you'll need it to authenticate."
  fi

  # Build JSON config using node (always available, no python dependency)
  node -e "
const fs = require('fs');
const env = process.env;

const config = {
  gateway: {
    mode: 'local',
    port: 18789,
    bind: env.OPENCLAW_BIND || 'loopback',
    controlUi: {
      enabled: true,
      allowInsecureAuth: env.OPENCLAW_INSECURE_AUTH !== 'false',
      dangerouslyDisableDeviceAuth: env.OPENCLAW_DISABLE_DEVICE_AUTH !== 'false',
      ...(env.OPENCLAW_BIND === 'lan' ? { dangerouslyAllowHostHeaderOriginFallback: true } : {})
    },
    auth: {
      mode: 'token',
      token: env.OPENCLAW_GATEWAY_TOKEN
    },
    ...(env.OPENCLAW_TRUSTED_PROXIES ? { trustedProxies: env.OPENCLAW_TRUSTED_PROXIES.split(',') } : {})
  },
  models: {
    providers: {
      'amazon-bedrock': {
        baseUrl: 'https://bedrock-runtime.' + (env.AWS_REGION || 'us-east-1') + '.amazonaws.com',
        api: 'bedrock-converse-stream',
        auth: 'aws-sdk',
        models: [{
          id: env.OPENCLAW_MODEL || 'global.anthropic.claude-sonnet-4-6',
          name: 'Claude Sonnet 4.6 (Bedrock)',
          reasoning: true,
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200000,
          maxTokens: 8192
        }]
      }
    }
  },
  agents: {
    defaults: {
      model: {
        primary: 'amazon-bedrock/' + (env.OPENCLAW_MODEL || 'global.anthropic.claude-sonnet-4-6')
      },
      workspace: '/home/openclaw/.openclaw/workspace',
      subagents: {
        maxSpawnDepth: 2,
        model: 'amazon-bedrock/' + (env.OPENCLAW_MODEL || 'global.anthropic.claude-sonnet-4-6'),
        runTimeoutSeconds: 300,
        maxConcurrent: 4,
        maxChildrenPerAgent: 3
      }
    }
  }
};

fs.writeFileSync('${CONFIG_FILE}', JSON.stringify(config, null, 2));
console.log('[entrypoint] Config written to ${CONFIG_FILE}');
"
fi

# ─── Always sync gateway token from env var into existing config ─────────────
# The first-run block above only generates the config once. On subsequent
# container starts the config already exists on the EFS volume, so the token
# in the file may be stale (from an earlier deployment). If the env var
# OPENCLAW_GATEWAY_TOKEN is set, patch it into the existing config so the
# gateway always uses the token from SSM Parameter Store.
if [ -f "${CONFIG_FILE}" ] && [ -n "${OPENCLAW_GATEWAY_TOKEN:-}" ]; then
  node -e "
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync('${CONFIG_FILE}', 'utf8'));
const envToken = process.env.OPENCLAW_GATEWAY_TOKEN;
const currentToken = cfg.gateway && cfg.gateway.auth && cfg.gateway.auth.token;
if (currentToken !== envToken) {
  cfg.gateway = cfg.gateway || {};
  cfg.gateway.auth = cfg.gateway.auth || { mode: 'token' };
  cfg.gateway.auth.token = envToken;
  fs.writeFileSync('${CONFIG_FILE}', JSON.stringify(cfg, null, 2));
  console.log('[entrypoint] Synced gateway token from env var into config (was stale)');
} else {
  console.log('[entrypoint] Gateway token already matches env var');
}
"
fi

# ─── Always sync trustedProxies from env var into existing config ────────────
if [ -f "${CONFIG_FILE}" ] && [ -n "${OPENCLAW_TRUSTED_PROXIES:-}" ]; then
  node -e "
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync('${CONFIG_FILE}', 'utf8'));
cfg.gateway = cfg.gateway || {};
cfg.gateway.trustedProxies = process.env.OPENCLAW_TRUSTED_PROXIES.split(',');
fs.writeFileSync('${CONFIG_FILE}', JSON.stringify(cfg, null, 2));
console.log('[entrypoint] Synced trustedProxies from env var into config');
"
fi

# ─── Always sync agent config files from image ───────────────────────────────
# agents.conf and prompts are code-controlled, always overwrite (Lesson #48)
if [ -d /opt/openclaw/default-agents ]; then
  mkdir -p "${AGENTS_DIR}"
  cp -r /opt/openclaw/default-agents/* "${AGENTS_DIR}/" 2>/dev/null || true
  echo "[entrypoint] Synced agent config files"
fi

# ─── Always sync workspace files from image ──────────────────────────────────
WORKSPACE_DIR="${OPENCLAW_DIR}/workspace"
if [ -d /opt/openclaw/default-workspace ]; then
  mkdir -p "${WORKSPACE_DIR}"
  # Always overwrite code-controlled files
  for file in SOUL.md AGENTS.md TOOLS.md IDENTITY.md; do
    if [ -f "/opt/openclaw/default-workspace/${file}" ]; then
      cp "/opt/openclaw/default-workspace/${file}" "${WORKSPACE_DIR}/${file}"
    fi
  done
  echo "[entrypoint] Synced code-controlled workspace files"
  # Copy user-modifiable files only if missing
  for file in USER.md; do
    if [ -f "/opt/openclaw/default-workspace/${file}" ] && [ ! -f "${WORKSPACE_DIR}/${file}" ]; then
      cp "/opt/openclaw/default-workspace/${file}" "${WORKSPACE_DIR}/${file}"
      echo "[entrypoint] Deployed default ${file} (first run)"
    fi
  done
fi

# ─── Always sync subagent + workspace config into openclaw.json ──────────────
if [ -f "${CONFIG_FILE}" ]; then
  node -e "
const fs = require('fs');
const cfg = JSON.parse(fs.readFileSync('${CONFIG_FILE}', 'utf8'));
cfg.agents = cfg.agents || {};
cfg.agents.defaults = cfg.agents.defaults || {};
cfg.agents.defaults.workspace = '${WORKSPACE_DIR}';
cfg.agents.defaults.model = cfg.agents.defaults.model || {};
cfg.agents.defaults.model.primary = 'amazon-bedrock/' + (process.env.OPENCLAW_MODEL || 'global.anthropic.claude-sonnet-4-6');
cfg.agents.defaults.subagents = {
  maxSpawnDepth: 2,
  model: 'amazon-bedrock/' + (process.env.OPENCLAW_MODEL || 'global.anthropic.claude-sonnet-4-6'),
  runTimeoutSeconds: 300,
  maxConcurrent: 4,
  maxChildrenPerAgent: 3
};
fs.writeFileSync('${CONFIG_FILE}', JSON.stringify(cfg, null, 2));
console.log('[entrypoint] Synced subagent + workspace config into openclaw.json');
"
fi

# ─── Register MCP servers with mcporter (if configured via env) ──────────────
# MCPORTER_SERVERS is a semicolon-separated list: "name=url;name2=url2"
# Example: MCPORTER_SERVERS="chatops=http://test-mcp:8000/mcp;knowledge=http://knowledge:8000/mcp"
if [ -n "${MCPORTER_SERVERS:-}" ]; then
  MCPORTER_JSON="${MCPORTER_CONF_DIR}/mcporter.json"
  node -e "
const fs = require('fs');
const servers = process.env.MCPORTER_SERVERS.split(';').filter(Boolean);
const config = { mcpServers: {}, imports: [] };
for (const entry of servers) {
  const [name, url] = entry.split('=', 2);
  if (name && url) {
    config.mcpServers[name] = { baseUrl: url, transport: 'http' };
    console.log('[entrypoint] Registered mcporter server: ' + name + ' -> ' + url);
  }
}
fs.writeFileSync('${MCPORTER_JSON}', JSON.stringify(config, null, 2));
console.log('[entrypoint] mcporter config written to ${MCPORTER_JSON}');
"
fi

# ─── Start the gateway ───────────────────────────────────────────────────────
echo "[entrypoint] Launching: node /opt/openclaw/engine/openclaw.mjs $*"
exec node /opt/openclaw/engine/openclaw.mjs "$@"
