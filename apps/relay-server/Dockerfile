# syntax=docker/dockerfile:1
# Build context: the repository root.
#   docker build -f apps/relay-server/Dockerfile -t pi-relay:local .
#
# The image holds only what the relay needs at runtime: `pnpm deploy` exports the
# package and its workspace dependencies into a single tree, so the runtime stage
# carries no pnpm store, no dev dependencies and no source.

# The base image is overridable so a deployment can point at a registry mirror:
#   docker build --build-arg NODE_IMAGE=<mirror>/library/node:22-bookworm-slim ...
# It must stay on the Node major the repository requires (package.json engines).
ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build

# `CI=1` keeps pnpm non-interactive; the prompt switch would otherwise wait for a
# TTY that the build does not have.
ENV CI=1 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /repo
RUN corepack enable
COPY . .
# Only the relay's dependency tree is installed: the desktop app's postinstall and
# the docs site's toolchain have no business in this image.
RUN pnpm install --frozen-lockfile --filter "@pi-harbor/relay-server..." --ignore-scripts
RUN pnpm --filter "@pi-harbor/relay-server..." build
RUN pnpm --filter @pi-harbor/relay-server deploy --prod /out

FROM ${NODE_IMAGE} AS runtime

# The relay listens on the loopback address on purpose (§2.11): Caddy shares this
# network namespace and terminates TLS in front of it.
ENV NODE_ENV=production \
    RELAY_DATA_DIR=/data \
    RELAY_LISTEN=127.0.0.1:8787
WORKDIR /app
COPY --from=build /out ./
RUN mkdir -p /data && chown -R node:node /app /data
USER node
VOLUME ["/data"]
EXPOSE 8787

# The slim image has no curl, so the probe is the Node runtime that is already
# here. It follows RELAY_LISTEN so a deployment that moves the port still probes
# the right one.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "const l=process.env.RELAY_LISTEN||'127.0.0.1:8787';const p=l.slice(l.lastIndexOf(':')+1);fetch('http://127.0.0.1:'+p+'/v1/health').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/bin/serve.js"]
