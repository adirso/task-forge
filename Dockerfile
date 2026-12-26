# check=skip=SecretsUsedInArgOrEnv
# (The two *_FILE variables below are paths, not secrets.)
#
# TaskForge web app and API in one image. Smithy is not included: it needs the agent tools, sign-ins
# and sandboxing of the machine it runs on. See docs/DEPLOYMENT.md.
FROM node:22-bookworm-slim AS manifests
WORKDIR /app
# npm checks the lockfile against every workspace, including the ones this image does not build.
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/mcp/package.json apps/mcp/
COPY apps/smithy/package.json apps/smithy/
COPY apps/delivery-monitor/package.json apps/delivery-monitor/
COPY apps/merge-worker/package.json apps/merge-worker/
COPY apps/one-above-all/package.json apps/one-above-all/
COPY packages/contracts/package.json packages/contracts/

FROM manifests AS build
RUN npm ci --no-audit --no-fund
COPY packages/contracts packages/contracts
COPY apps/api apps/api
COPY apps/web apps/web
RUN npm run build -w @taskforge/contracts && npm run build -w @taskforge/api && npm run build -w @taskforge/web

FROM manifests AS dependencies
RUN npm ci --omit=dev --no-audit --no-fund -w @taskforge/api -w @taskforge/contracts

FROM node:22-bookworm-slim
WORKDIR /app
# Secrets are not set here: the *_FILE paths are filled with random values on first start.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4000 \
    WEB_ROOT=/app/apps/web/dist \
    DATABASE_PATH=/data/taskforge.db \
    ATTACHMENTS_PATH=/data/attachments \
    JWT_SECRET_FILE=/data/secrets/jwt-secret \
    TOKEN_ENCRYPTION_KEY_FILE=/data/secrets/token-encryption-key
COPY --from=dependencies /app/node_modules node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/packages/contracts/package.json packages/contracts/
COPY --from=build /app/packages/contracts/dist packages/contracts/dist
COPY --from=build /app/apps/api/package.json apps/api/
COPY --from=build /app/apps/api/dist apps/api/dist
COPY --from=build /app/apps/web/dist apps/web/dist
RUN install -d -o node -g node -m 700 /data /backups
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "apps/api/dist/container.js"]
