# ---- Build stage: install deps (better-sqlite3 needs a native build toolchain) ----
FROM node:20-bookworm-slim AS builder
WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY . .

# ---- Runtime stage: slim image, no build toolchain ----
FROM node:20-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production

# Run as a non-root user
RUN useradd --create-home --shell /bin/bash appuser

COPY --from=builder /app /app
RUN mkdir -p /app/data/uploads && chown -R appuser:appuser /app

USER appuser

EXPOSE 3000

CMD ["node", "server.js"]
