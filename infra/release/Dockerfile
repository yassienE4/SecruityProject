# Release images for the synthetic demo environment (#27).
#   api  - API and worker, production dependencies only
#   web  - Next.js server
#   tools - migrations and the demo seed; run once, never left running
FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS base
RUN apt-get update -q && apt-get upgrade -yq \
 && apt-get install -yq --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV NEXT_TELEMETRY_DISABLED=1 CI=1
WORKDIR /app

FROM base AS tools
# pnpm replaces npm, whose bundled packages are never used here.
# Its bundled cross-spawn 7.0.6 carries CVE-2026-137199 (fixed in 7.1.0); every
# pnpm 10 release still bundles it, so replace it with the fixed release, which
# has the same dependency ranges.
# Its bundled tar 7.5.22 carries CVE-2026-140234..140252 (fixed only in 8.x);
# pnpm 10.34.9 still bundles it. Only the bundled node-gyp loads it, to fetch
# Node headers for a native build, which this image never does at runtime.
# tar 8.0.5 keeps the same API, ships CommonJS and has no dependencies.
RUN npm install -g pnpm@10.34.7 \
 && cd /tmp && npm pack cross-spawn@7.1.2 --silent && tar xzf cross-spawn-7.1.2.tgz \
 && cp -r package/. /usr/local/lib/node_modules/pnpm/dist/node_modules/cross-spawn/ \
 && node -e "if (require('/usr/local/lib/node_modules/pnpm/dist/node_modules/cross-spawn/package.json').version !== '7.1.2') process.exit(1)" \
 && rm -rf /tmp/package \
 && npm pack tar@8.0.5 --silent && tar xzf tar-8.0.5.tgz \
 && rm -rf /usr/local/lib/node_modules/pnpm/dist/node_modules/tar \
 && cp -r package /usr/local/lib/node_modules/pnpm/dist/node_modules/tar \
 && node -e "const t=require('/usr/local/lib/node_modules/pnpm/dist/node_modules/tar'); if (require('/usr/local/lib/node_modules/pnpm/dist/node_modules/tar/package.json').version !== '8.0.5' || typeof t.x !== 'function') process.exit(1)" \
 && rm -rf /tmp/package /tmp/cross-spawn-7.1.2.tgz /tmp/tar-8.0.5.tgz /root/.npm /usr/local/lib/node_modules/npm
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile
COPY apps apps
# Prisma's config validates the release contract; these values are shapes only.
RUN APP_MODE=synthetic-release NODE_ENV=production API_PORT=3001 \
    APP_ORIGIN=https://build.invalid TRUSTED_PROXY_ADDRESSES=127.0.0.1 \
    AEGIS_EDGE_TOKEN=0000000000000000000000000000000000000000000000000000000000000000 \
    AEGIS_DATA_ROOT=/build AEGIS_KEYRING_FILE=/build \
    pnpm db:generate
RUN NODE_ENV=production pnpm -r build
RUN pnpm deploy --legacy --filter @aegis/api --prod /out/api \
 && pnpm deploy --legacy --filter @aegis/web --prod /out/web
USER 10001:10001
ENV HOME=/tmp NODE_ENV=production

# Runtime images carry no package manager.
FROM base AS runtime
RUN rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn*

FROM runtime AS api
COPY --from=tools /out/api/node_modules /app/apps/api/node_modules
COPY --from=tools /out/api/package.json /app/apps/api/package.json
COPY --from=tools /app/apps/api/dist /app/apps/api/dist
COPY --from=tools /app/apps/api/data /app/apps/api/data
WORKDIR /app/apps/api
USER 10001:10001
ENV NODE_ENV=production
CMD ["node", "dist/main.js"]

FROM runtime AS web
COPY --from=tools /out/web/node_modules /app/apps/web/node_modules
COPY --from=tools /app/apps/web/package.json /app/apps/web/next.config.ts /app/apps/web/
COPY --from=tools /app/apps/web/.next /app/apps/web/.next
WORKDIR /app/apps/web
USER 10001:10001
ENV NODE_ENV=production
CMD ["node", "node_modules/next/dist/bin/next", "start", "--hostname", "0.0.0.0", "--port", "3100"]
