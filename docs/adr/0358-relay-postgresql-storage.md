# ADR 0358: The account relay stores its data in PostgreSQL

- Status: Accepted
- Date: 2026-12-16
- Scope: `apps/relay-server` only (`docs/superpowers/specs/2026-12-01-account-relay-remote-sharing-design.zh-CN.md`, detailed design §2)

## Context

The account relay was built on an embedded SQLite file (`node:sqlite`), chosen
for a single-host self-hosted deployment. Operators now run the relay against a
shared PostgreSQL database, and the existing data does not need to be preserved.
SQLite's synchronous single-writer driver also does not fit that deployment.

## Decision

The relay stores every table in PostgreSQL, reached through `RELAY_DATABASE_URL`
(`pg` pool). This is a replacement, not a second backend:

- `src/db/sqlite.ts` is removed; `src/db/postgres.ts` owns the pool, `Queryable`
  and transactions. Only `src/db/` imports the driver, as before.
- Transactions take one PostgreSQL advisory lock so the single-writer
  serialization the repositories assumed is preserved.
- Migrations are plain PostgreSQL DDL; a database newer than the code is refused.
  SQLite's pre-migration `VACUUM INTO` copy is gone; database backups belong to
  the operator (`pg_dump` / `pg_basebackup`).
- The auxiliary `backup` admin command and online-backup page action are removed.
- `src/db/sqlite.ts` semantics that SQLite supplied implicitly move into the
  schema or queries: `BIGINT` timestamps, `BYTEA` vault bodies, `EXCLUDED` in
  upserts, `body_json::jsonb` for ledger JSON lookups.
- The schema is unchanged in meaning: tables, keys, checks and indexes keep their
  names and constraints. Existing SQLite data is not migrated.

This ADR only changes the relay's own database; the baseline rule that the
Desktop/pi-host `host-core` owns its SQLite database is untouched.

## Consequences

- The relay image no longer carries a database file or `/data` database volume;
  `/data` still holds `admin.sock`.
- Deployments must provide PostgreSQL and set `RELAY_DATABASE_URL`; the compose
  service layout is unchanged (the value comes from `relay.env`).
- Relay tests need a PostgreSQL database (`RELAY_TEST_DATABASE_URL`, default
  `postgres://127.0.0.1:5432/relay_test`), and isolate themselves with one schema
  per test context.
- Admin operation of the database (backups, restores) is external tooling.
