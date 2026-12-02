# @pi-harbor/relay-server

pi-relay, the account relay. It routes end-to-end encrypted traffic between a
user's devices and stores encrypted vault objects. It never runs an agent and
never decrypts anything.

Design: [summary design](../../docs/superpowers/specs/2026-12-01-account-relay-remote-sharing-design.zh-CN.md)
and [detailed design §2](../../docs/superpowers/specs/2026-12-01-account-relay-remote-sharing-detailed-design.zh-CN.md).

## Status

Implemented: configuration validation, the SQLite data layer and migrations, the
HTTP API (`/v1/auth/*`, `/v1/devices`, `/v1/ledger`, `/v1/pairings`, `/v1/health`),
the device long connection with presence and routes, the pairing mailbox, the
admin pages under `RELAY_ADMIN_PATH`, graceful shutdown on `SIGINT`/`SIGTERM`, and
the deployment files (detailed design §2.11, tasks RS-01 to RS-08 and RS-10 to
RS-12).

Not implemented yet: the vault object store (RS-09). Nothing serves `/v1/vaults`
until it lands.

## Deployment

The image is built from the repository root, because `pnpm deploy` needs the
workspace:

```sh
docker build -f apps/relay-server/Dockerfile -t pi-relay:local .
# A single container for a local check: RELAY_DEV=1 is what allows the listener
# to leave the loopback address the image defaults to.
docker run --rm -p 127.0.0.1:8787:8787 \
  -e RELAY_PUBLIC_URL=http://127.0.0.1:8787 \
  -e RELAY_LISTEN=0.0.0.0:8787 \
  -e RELAY_DEV=1 \
  -v pi-relay-data:/data \
  pi-relay:local
```

`--build-arg NODE_IMAGE=<mirror>/library/node:22-bookworm-slim` points the build at
a registry mirror; the default is Docker Hub.

Behind Caddy, which terminates TLS and forwards the WebSocket upgrade:

```sh
cd apps/relay-server/deploy
cp relay.env.example relay.env   # set RELAY_PUBLIC_URL and RELAY_PUBLIC_HOST
docker compose up -d --build
```

Caddy shares the relay's network namespace (`network_mode: service:relay`), so the
relay keeps listening on `127.0.0.1:8787` and only Caddy is reachable from
outside; 80 and 443 are published on the relay container. `deploy/relay.env` is
ignored by git.

On a private network (Tailscale, WireGuard) Caddy is optional: run the relay with
`RELAY_TRUST_PROXY=1` and a TLS-terminating proxy in front, or `RELAY_DEV=1` and
plain HTTP inside the tunnel.

The image runs as the `node` user, keeps the database on the `/data` volume, and
carries a `HEALTHCHECK` that calls `/v1/health` with Node itself (the slim image
has no curl). On `SIGTERM` the relay stops accepting connections, closes the
device link, then closes the database.


## Operator CLI

`pi-relay-admin <command>` (detailed design §2.10) runs one administrative
command. With the relay running, the command goes over the owner-only Unix
socket at `$RELAY_DATA_DIR/admin.sock`, so the running process updates its trust
cache, long connections and routes in the same step. With no relay running, the
CLI opens `$RELAY_DATA_DIR/relay.sqlite` itself inside `BEGIN EXCLUSIVE`, so it
must run as the user that owns the data directory.

```sh
RELAY_DATA_DIR=/data node apps/relay-server/dist/bin/admin.js --help
```

Commands: `create-account <email>`, `issue-setup-code <email>`,
`disable-account <email>`, `delete-account <email>`, `reset-trust <email>`,
`block-device <deviceId>`, `backup`. A freshly issued code is printed to stdout
exactly once; the database holds only its digest, so an operator must hand it to
the user immediately. `backup` keeps the newest seven copies under
`$RELAY_DATA_DIR/backups/`.
## Configuration

Environment variables are validated once at start (`src/config.ts`); the
variables are listed in detailed design §2.2. `RELAY_PUBLIC_URL` is required.

## Storage

The database is `$RELAY_DATA_DIR/relay.sqlite`, opened with Node's built-in
`node:sqlite`. Only `src/db/` imports the driver. Pending migrations run in one
transaction at start. Before migrating an existing database the relay writes a
`VACUUM INTO` backup to `$RELAY_DATA_DIR/backups/`. A database written by a
newer relay is refused.

Node 22 prints an `ExperimentalWarning` for `node:sqlite` at start.

## Development

```sh
pnpm --filter @pi-harbor/relay-server typecheck
pnpm --filter @pi-harbor/relay-server test
pnpm --filter @pi-harbor/relay-server build
RELAY_PUBLIC_URL=https://relay.example.com RELAY_DEV=1 \
  node apps/relay-server/dist/bin/serve.js
```
