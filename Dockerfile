# ─── Stage 1: Build ──────────────────────────────────────────────────────────
# Install openclaw + mcporter + mcp-remote with all dependencies.
# This stage is discarded — only artifacts are copied to runtime.
FROM public.ecr.aws/docker/library/node:22-slim@sha256:dd9d21971ec4395903fa6143c2b9267d048ae01ca6d3ea96f16cb30df6187d94 AS builder

# Install git + ca-certificates — required by openclaw's npm dependencies
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*

# Force git to use HTTPS instead of SSH for GitHub (no SSH keys in builder)
# Each insteadOf pattern needs a unique key section, so we use different target URLs
RUN git config --system url."https://github.com/".insteadOf "ssh://git@github.com/" \
    && git config --system --add url."https://github.com/".insteadOf "git@github.com:" \
    && git config --system --list

WORKDIR /build

# Install openclaw globally (pulls from npm registry)
RUN git config --get-regexp 'url\.' && npm install -g openclaw@latest \
    && cp -rP /usr/local/lib/node_modules/openclaw /build/engine

# Install mcporter and mcp-remote globally, copy to build dir
RUN npm install -g mcporter mcp-remote \
    && cp -rP /usr/local/lib/node_modules/mcporter /build/mcporter \
    && cp -rP /usr/local/lib/node_modules/mcp-remote /build/mcp-remote

# ─── Stage 2: Runtime ────────────────────────────────────────────────────────
# Minimal image with only what's needed to run.
FROM public.ecr.aws/docker/library/node:22-slim@sha256:dd9d21971ec4395903fa6143c2b9267d048ae01ca6d3ea96f16cb30df6187d94

RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

# Verify curl at build time (Lesson #21)
RUN curl --version && echo "curl: OK"

# Non-root user uid:gid 1000:1000 (Lesson #23, matches EFS access point)
# node:22-slim already has node:node at 1000:1000, so reuse or replace
RUN if getent group 1000 >/dev/null; then groupmod -n openclaw node; else groupadd -g 1000 openclaw; fi \
    && if getent passwd 1000 >/dev/null; then usermod -l openclaw -d /home/openclaw -m node; else useradd -u 1000 -g openclaw -m openclaw; fi

WORKDIR /opt/openclaw

# Copy built artifacts from builder
COPY --from=builder --chown=openclaw:openclaw /build/engine /opt/openclaw/engine
COPY --from=builder --chown=openclaw:openclaw /build/mcporter /usr/local/lib/node_modules/mcporter
COPY --from=builder --chown=openclaw:openclaw /build/mcp-remote /usr/local/lib/node_modules/mcp-remote

# Create symlinks for global CLI access
# mcporter CLI entry point is dist/cli.js (not bin/mcporter.js — monorepo structure)
RUN ln -sf /usr/local/lib/node_modules/mcporter/dist/cli.js /usr/local/bin/mcporter \
    && ln -sf /usr/local/lib/node_modules/mcp-remote/bin/mcp-remote.js /usr/local/bin/mcp-remote

# Copy default agent configs (overridable via EFS volume)
COPY --chown=openclaw:openclaw agents/ /opt/openclaw/default-agents/

# Copy default workspace files (synced to EFS on every start)
COPY --chown=openclaw:openclaw agents/workspace/ /opt/openclaw/default-workspace/

# Copy entrypoint
COPY --chown=openclaw:openclaw docker-entrypoint.sh /opt/openclaw/docker-entrypoint.sh
RUN chmod +x /opt/openclaw/docker-entrypoint.sh

# Create state directory (EFS mounts over this) and mcporter config symlink
RUN mkdir -p /home/openclaw/.openclaw/config && chown -R openclaw:openclaw /home/openclaw/.openclaw
# mcporter reads config from $CWD/config/ — symlink so it finds the volume-backed config
RUN ln -sf /home/openclaw/.openclaw/config /opt/openclaw/config

USER openclaw
ENV HOME=/home/openclaw

EXPOSE 18789

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD curl -sf http://localhost:18789/ || exit 1

ENTRYPOINT ["/opt/openclaw/docker-entrypoint.sh"]
CMD ["gateway", "--allow-unconfigured"]
