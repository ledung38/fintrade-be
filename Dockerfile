# syntax=docker/dockerfile:1

FROM node:20-bookworm-slim AS base
WORKDIR /usr/src/app

# 1. Install all dependencies (for TypeScript compilation)
FROM base AS deps
COPY package.json package-lock.json* ./
RUN npm ci

# 2. Compile TypeScript -> dist/
FROM base AS builder
COPY --from=deps /usr/src/app/node_modules ./node_modules
COPY . .
RUN npm run build

# 3. Install production-only dependencies
FROM base AS prod-deps
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && npm cache clean --force

# 4. Minimal non-root production runtime
FROM base AS production
ENV NODE_ENV=production
ENV NODE_OPTIONS="--max-old-space-size=768"
ENV PORT=8000

RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates postgresql-client \
  && rm -rf /var/lib/apt/lists/*

COPY --from=prod-deps --chown=node:node /usr/src/app/node_modules ./node_modules
COPY --from=builder --chown=node:node /usr/src/app/dist ./dist
COPY --chown=node:node package.json ./
COPY --chown=node:node quant-worker/strategies_config.json ./quant-worker/strategies_config.json
COPY --chown=node:node quant-worker/bundled_alphas ./quant-worker/bundled_alphas

RUN mkdir -p /usr/src/app/logs && chown -R node:node /usr/src/app/logs

USER node

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS http://127.0.0.1:${PORT}/api/health || exit 1

CMD ["node", "dist/main.js"]
