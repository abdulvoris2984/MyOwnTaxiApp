# Multi-stage production Dockerfile для SPA/PWA фронтенда (Фаза 15)
FROM node:24-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/
COPY packages/contracts/package.json packages/contracts/
COPY packages/geo/package.json packages/geo/
COPY packages/matching/package.json packages/matching/
COPY packages/sim-core/package.json packages/sim-core/
COPY packages/tsconfig/package.json packages/tsconfig/
RUN npm ci
COPY apps/web ./apps/web
COPY packages ./packages
RUN npm run build -w @taxi/web

FROM nginx:1.27-alpine AS runtime
COPY infra/docker/nginx.prod.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/apps/web/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD wget -qO- http://127.0.0.1/ || exit 1
