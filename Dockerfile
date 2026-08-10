# syntax=docker/dockerfile:1

# Multi-stage build for the MediaWiki MCP server.
#
# Stage 1 installs dependencies and compiles TypeScript.
# Stage 2 keeps only the production artifacts and runtime dependencies.

FROM node:24-alpine AS builder

WORKDIR /app

# Copy package manifests and npm configuration first for better layer caching.
COPY package.json package-lock.json .npmrc ./

# Install all dependencies (including devDependencies) needed to build.
RUN npm ci

# Copy source and TypeScript config, then compile.
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ---------------------------------------------------------------------------

FROM node:24-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production

# Copy package manifests and install only production dependencies.
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev && npm cache clean --force

# Copy compiled output from the builder stage.
COPY --from=builder /app/dist ./dist

# Run as the non-root node user for security.
USER node

# Expose the default remote-mode HTTP port.
EXPOSE 3001

# Default: run in stdio mode. Override the command in docker-compose.yml or at
# runtime to add `--remote` for Streamable HTTP mode.
CMD ["node", "dist/index.js"]
