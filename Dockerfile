# Stage 1: Build Frontend
FROM docker.io/library/node:20-alpine AS frontend-builder
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

# Stage 2: Build Backend & Runtime
FROM docker.io/library/node:20-alpine AS runner
WORKDIR /app

RUN apk add --no-cache python3 make g++ bash curl tar xz

COPY backend/package*.json ./backend/
WORKDIR /app/backend
RUN npm_config_build_from_source=true npm_config_nodedir=/usr/local npm ci --no-audit --no-fund \
    && node -e "new (require('better-sqlite3'))(':memory:').close(); require('node-pty')"

COPY backend/ ./
RUN npm run build

# Copy built frontend into dist folder
COPY --from=frontend-builder /app/frontend/dist /app/frontend/dist

ARG GIT_COMMIT=unknown
ARG BUILD_DATE=unknown

ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV HOST_ROOT=/host_root
ENV GIT_COMMIT=${GIT_COMMIT}
ENV BUILD_DATE=${BUILD_DATE}

EXPOSE 3000

CMD ["node", "dist/server.js"]
