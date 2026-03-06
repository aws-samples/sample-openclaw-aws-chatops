FROM public.ecr.aws/docker/library/node:22-slim@sha256:dd9d21971ec4395903fa6143c2b9267d048ae01ca6d3ea96f16cb30df6187d94

RUN apt-get update && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

# uid:gid 1000 rename pattern (Lesson #1): node:22-slim ships 'node' user at uid 1000.
# Rename to 'mcp' rather than creating a new user — EFS access point enforces uid:gid 1000.
RUN if getent group 1000 >/dev/null; then groupmod -n mcp node; else groupadd -g 1000 mcp; fi \
    && if getent passwd 1000 >/dev/null; then usermod -l mcp -d /home/mcp -m node; else useradd -u 1000 -g mcp -m mcp; fi

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY server.js ./
COPY tools/ ./tools/
COPY crawler.js ./
COPY lib/ ./lib/

USER mcp
EXPOSE 8003
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 \
  CMD curl -sf http://localhost:${PORT:-8003}/health || exit 1

CMD ["node", "server.js"]
