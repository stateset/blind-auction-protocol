# StateSet Blind Auction — Production Dockerfile
# Multi-stage build: Rust (STARK binary) + Node (API + Frontend)

# Stage 1: Build STARK prover
FROM rust:1.85-bookworm AS stark-builder
WORKDIR /build
COPY ../stateset-stark ./stateset-stark
WORKDIR /build/stateset-stark
RUN cargo build --release -p ves-stark-cli 2>/dev/null && \
    cp target/release/ves-stark /usr/local/bin/ves-stark

# Stage 2: Build frontend
FROM node:22-bookworm-slim AS frontend-builder
WORKDIR /app
COPY blind-auction-app/package*.json ./
RUN npm ci
COPY blind-auction-app/ .
RUN npm run build

# Stage 3: Production runtime
FROM node:22-bookworm-slim AS runtime

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Copy STARK binary
COPY --from=stark-builder /usr/local/bin/ves-stark /usr/local/bin/ves-stark

# Copy built frontend
COPY --from=frontend-builder /app/dist ./dist

# Copy server files
COPY blind-auction-app/package*.json ./
COPY blind-auction-app/src/api/ ./src/api/
COPY blind-auction-app/src/lib/ ./src/lib/
COPY blind-auction-app/openapi.json ./
RUN npm ci --production

# Environment
ENV NODE_ENV=production
ENV PORT=3000
ENV STARK_CLI=/usr/local/bin/ves-stark
ENV SEQUENCER_URL=http://sequencer:8080
ENV API_KEY=ss_dev_admin_key_local

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=5s \
    CMD curl -sf http://localhost:3000/api/health || exit 1

CMD ["node", "server.js"]
