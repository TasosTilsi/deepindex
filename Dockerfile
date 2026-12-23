# syntax=docker/dockerfile:1

# Optional container packaging. The local CLI stays the default install path; this image
# exists so the dashboard/HTTP API and the MCP server can run without a host Node toolchain.

# ---- build: dependencies, TypeScript build, dashboard bundle ----
FROM node:22-bookworm-slim AS build
ENV PNPM_HOME=/pnpm
ENV PATH=${PNPM_HOME}:${PATH}
RUN corepack enable && corepack prepare pnpm@10.15.0 --activate
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY dashboard/package.json dashboard/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build && pnpm --dir dashboard build && CI=1 pnpm prune --prod

# ---- runtime: production deps only, non-root ----
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    DEEPINDEX_MODEL_CACHE_DIR=/models
WORKDIR /app
# The build stage already installed and pruned to production, including the
# better-sqlite3 native binding, so the runtime never re-resolves or compiles.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist ./dist
COPY --from=build /app/dashboard/dist ./dashboard/dist
COPY --from=build /app/.tree-sitter ./.tree-sitter
COPY --from=build /app/README.md /app/CHANGELOG.md /app/LICENSE ./
# git is a runtime dependency: history indexing and git sync shell out to it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/* \
 # A bind-mounted repository keeps the host's uid; git otherwise refuses it as
 # "dubious ownership" inside the container. The mount is a deliberate user choice.
 && git config --system --add safe.directory '*'
RUN mkdir -p /data /models /repo && chown -R node:node /app /data /models
USER node
EXPOSE 7352
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:7352/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
ENTRYPOINT ["node", "dist/cli.js"]
CMD ["--help"]
