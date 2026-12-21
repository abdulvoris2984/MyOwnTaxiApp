# Multi-stage production Dockerfile для API и dispatch-worker (Фаза 15)
FROM node:24-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/dispatch-worker/package.json apps/dispatch-worker/
COPY packages/contracts/package.json packages/contracts/
COPY packages/geo/package.json packages/geo/
COPY packages/matching/package.json packages/matching/
COPY packages/sim-core/package.json packages/sim-core/
COPY packages/tsconfig/package.json packages/tsconfig/
RUN npm ci --omit=dev

FROM node:24-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV APP_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY apps/api ./apps/api
COPY apps/dispatch-worker ./apps/dispatch-worker
COPY packages ./packages

# Запуск строго не от root (безопасность контейнера)
USER node
EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/health/live || exit 1

CMD ["node", "--enable-source-maps", "--import", "tsx", "apps/api/src/server.ts"]
