FROM node:24-alpine

WORKDIR /app

# Install build tools for native addons (better-sqlite3)
RUN apk add --no-cache python3 make g++
RUN corepack enable

# Install dependencies
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile --ignore-scripts && pnpm rebuild better-sqlite3

# Copy source, scripts, and plugin code
COPY tsconfig.json ./
COPY src/ ./src/
COPY scripts/ ./scripts/
COPY plugins/ ./plugins/

# Build bundled plugins (installs plugin-local deps, runs tsup)
RUN pnpm build:plugins

# Typecheck at build time (catches errors before deploy)
RUN pnpm exec tsc --noEmit

# Bundle src/ into dist/index.js so the runtime needs neither tsx nor the
# esbuild service it keeps alive for on-the-fly transforms. npm dependencies
# stay external and load from node_modules.
RUN pnpm build

# Config examples for first-run reference
COPY config/bot.example.json ./config/bot.example.json
COPY config/plugins.example.json ./config/plugins.example.json
COPY config/bot.env.example ./config/bot.env.example

# Run the bundle with plain node instead of `pnpm start`, which keeps pnpm,
# the `tsx` CLI wrapper, and tsx's esbuild service alive next to the bot. The
# bot installs its own SIGTERM/SIGINT handlers, so `docker stop` stays graceful
# with node as PID 1. The two V8 flags shrink the steady-state heap at no
# measurable CPU cost. Multi-bot compose files override this to add
# `--config=<path>`; keep their flags in step.
#
# dist/index.js.map ships alongside the bundle: add `--enable-source-maps` for
# src/*.ts stack traces. It costs ~12MB once the first stack trace is
# formatted, so it is off by default.
CMD ["node", "--env-file-if-exists=config/bot.env", "--optimize-for-size", "--max-semi-space-size=1", "dist/index.js"]
