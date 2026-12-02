# @pi-harbor/relay-server

pi-relay, the account relay. It routes end-to-end encrypted traffic between a
user's devices and stores encrypted vault objects. It never runs an agent and
never decrypts anything.

Design: [summary design](../../docs/superpowers/specs/2026-12-01-account-relay-remote-sharing-design.zh-CN.md)
and [detailed design §2](../../docs/superpowers/specs/2026-12-01-account-relay-remote-sharing-detailed-design.zh-CN.md).

## Status

Skeleton only (detailed design task RS-01): configuration validation and the
SQLite data layer. The HTTP API, device link, pairing mailbox, vault store,
audit, admin CLI, and deployment files follow in RS-02 to RS-12. There is no
process entry point yet.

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
```
