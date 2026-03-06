FROM public.ecr.aws/docker/library/node:22-slim@sha256:dd9d21971ec4395903fa6143c2b9267d048ae01ca6d3ea96f16cb30df6187d94

RUN apt-get update && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd -g 1001 mcp && useradd -u 1001 -g mcp -m mcp

WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev
COPY server.js ./
COPY tools/ ./tools/

USER mcp
EXPOSE 8002
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s --retries=3 \
  CMD curl -sf http://localhost:${PORT:-8002}/health || exit 1

CMD ["node", "server.js"]
