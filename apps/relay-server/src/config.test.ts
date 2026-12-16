import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRelayConfig, RelayConfigError } from "./config.js";

const DATABASE_URL = "postgres://relay:secret@db.internal:5432/relay";
const BASE = { RELAY_PUBLIC_URL: "https://relay.example.com", RELAY_DATABASE_URL: DATABASE_URL };

/** Every issue check runs with a valid database URL unless the test overrides it. */
function issuesOf(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    loadRelayConfig({ RELAY_DATABASE_URL: DATABASE_URL, ...env });
  } catch (error) {
    if (error instanceof RelayConfigError) return error.issues;
    throw error;
  }
  throw new Error("expected the configuration to be refused");
}

describe("loadRelayConfig", () => {
  it("applies the documented defaults", () => {
    expect(loadRelayConfig(BASE)).toEqual({
      publicOrigin: "https://relay.example.com",
      dataDir: resolve("/data"),
      databaseUrl: DATABASE_URL,
      listen: { host: "127.0.0.1", port: 8787 },
      trustProxy: false,
      openSignup: false,
      auditRetentionDays: 30,
      vaultMaxObjectBytes: 1048576,
      vaultMaxAccountBytes: 67108864,
      dev: false,
      logLevel: "info",
      adminUsername: "admin",
      adminSecret: null,
      adminPath: "/admin",
    });
  });

  it("refuses to start without RELAY_PUBLIC_URL", () => {
    expect(issuesOf({})).toEqual(["RELAY_PUBLIC_URL is required"]);
    expect(issuesOf({ RELAY_PUBLIC_URL: "" })).toEqual(["RELAY_PUBLIC_URL is required"]);
    expect(() => loadRelayConfig({})).toThrow(/invalid relay configuration\n {2}- RELAY_PUBLIC_URL is required/);
  });

  it("refuses a non-loopback listen address unless RELAY_DEV=1", () => {
    for (const listen of ["0.0.0.0:8787", "192.168.1.10:8787", "[::]:8787", "relay.internal:8787"]) {
      expect(issuesOf({ ...BASE, RELAY_LISTEN: listen })).toEqual([
        "RELAY_LISTEN must be a loopback address unless RELAY_DEV=1",
      ]);
      expect(loadRelayConfig({ ...BASE, RELAY_LISTEN: listen, RELAY_DEV: "1" }).dev).toBe(true);
    }
  });

  it("accepts loopback listen addresses", () => {
    expect(loadRelayConfig({ ...BASE, RELAY_LISTEN: "127.0.0.1:9000" }).listen).toEqual({ host: "127.0.0.1", port: 9000 });
    expect(loadRelayConfig({ ...BASE, RELAY_LISTEN: "localhost:9000" }).listen).toEqual({ host: "localhost", port: 9000 });
    expect(loadRelayConfig({ ...BASE, RELAY_LISTEN: "[::1]:9000" }).listen).toEqual({ host: "::1", port: 9000 });
  });

  it("refuses a malformed listen address", () => {
    for (const listen of ["127.0.0.1", "127.0.0.1:0", "127.0.0.1:65536", "::1:8787", "127.0.0.1:80a"]) {
      expect(issuesOf({ ...BASE, RELAY_LISTEN: listen })).toEqual([
        "RELAY_LISTEN must be host:port with a port from 1 to 65535 (an IPv6 host in brackets)",
      ]);
    }
  });

  it("refuses http:// for a public host unless RELAY_DEV=1", () => {
    expect(issuesOf({ RELAY_PUBLIC_URL: "http://relay.example.com" })).toEqual([
      "RELAY_PUBLIC_URL must use https:// unless its host is a loopback address or RELAY_DEV=1",
    ]);
    expect(
      loadRelayConfig({ ...BASE, RELAY_PUBLIC_URL: "http://relay.example.com", RELAY_DEV: "1" }).publicOrigin,
    ).toBe("http://relay.example.com");
    for (const url of ["http://localhost:8787", "http://127.0.0.1:8787", "http://[::1]:8787"]) {
      expect(loadRelayConfig({ ...BASE, RELAY_PUBLIC_URL: url }).publicOrigin).toBe(url);
    }
    expect(issuesOf({ RELAY_PUBLIC_URL: "ftp://relay.example.com" })).toEqual(["RELAY_PUBLIC_URL must use https://"]);
  });

  it("keeps only the normalized origin of RELAY_PUBLIC_URL", () => {
    expect(loadRelayConfig({ ...BASE, RELAY_PUBLIC_URL: "https://Relay.Example.COM:443" }).publicOrigin).toBe(
      "https://relay.example.com",
    );
    expect(loadRelayConfig({ ...BASE, RELAY_PUBLIC_URL: "https://relay.example.com:8443/" }).publicOrigin).toBe(
      "https://relay.example.com:8443",
    );
  });

  it("refuses a public URL with a path, query, fragment or credentials without repeating it", () => {
    for (const url of ["https://relay.example.com/v1", "https://relay.example.com/?a=1", "https://relay.example.com/#a"]) {
      expect(issuesOf({ RELAY_PUBLIC_URL: url })).toEqual([
        "RELAY_PUBLIC_URL must be an origin without a path, query or fragment",
      ]);
    }
    const issues = issuesOf({ RELAY_PUBLIC_URL: "https://admin:s3cret@relay.example.com" });
    expect(issues).toEqual(["RELAY_PUBLIC_URL must not contain credentials"]);
    expect(issues.join("\n")).not.toContain("s3cret");
    expect(issuesOf({ RELAY_PUBLIC_URL: "relay.example.com" })).toEqual(["RELAY_PUBLIC_URL must be an absolute URL"]);
  });

  it("accepts flags only as 0 or 1", () => {
    expect(loadRelayConfig({ ...BASE, RELAY_TRUST_PROXY: "1", RELAY_OPEN_SIGNUP: "1" })).toMatchObject({
      trustProxy: true,
      openSignup: true,
    });
    expect(issuesOf({ ...BASE, RELAY_TRUST_PROXY: "true", RELAY_OPEN_SIGNUP: "yes" })).toEqual([
      "RELAY_TRUST_PROXY must be 0 or 1",
      "RELAY_OPEN_SIGNUP must be 0 or 1",
    ]);
  });

  it("treats an empty variable as unset", () => {
    expect(loadRelayConfig({ ...BASE, RELAY_LISTEN: "", RELAY_LOG_LEVEL: "", RELAY_DEV: "" })).toMatchObject({
      listen: { host: "127.0.0.1", port: 8787 },
      logLevel: "info",
      dev: false,
    });
  });

  it("resolves a relative data directory", () => {
    expect(loadRelayConfig({ ...BASE, RELAY_DATA_DIR: "relay-data" }).dataDir).toBe(resolve("relay-data"));
  });

  it("checks the numeric ranges", () => {
    const retention = "RELAY_AUDIT_RETENTION_DAYS must be an integer from 1 to 365";
    expect(issuesOf({ ...BASE, RELAY_AUDIT_RETENTION_DAYS: "0" })).toEqual([retention]);
    expect(issuesOf({ ...BASE, RELAY_AUDIT_RETENTION_DAYS: "366" })).toEqual([retention]);
    expect(issuesOf({ ...BASE, RELAY_AUDIT_RETENTION_DAYS: "-1" })).toEqual([
      "RELAY_AUDIT_RETENTION_DAYS must be a decimal integer",
    ]);
    const objectBytes = "RELAY_VAULT_MAX_OBJECT_BYTES must be an integer from 1024 to 16777216";
    expect(issuesOf({ ...BASE, RELAY_VAULT_MAX_OBJECT_BYTES: "1023" })).toEqual([objectBytes]);
    expect(issuesOf({ ...BASE, RELAY_VAULT_MAX_OBJECT_BYTES: "16777217" })).toEqual([objectBytes]);
    expect(
      loadRelayConfig({ ...BASE, RELAY_VAULT_MAX_OBJECT_BYTES: "1024", RELAY_VAULT_MAX_ACCOUNT_BYTES: "1024" }),
    ).toMatchObject({ vaultMaxObjectBytes: 1024, vaultMaxAccountBytes: 1024 });
    expect(issuesOf({ ...BASE, RELAY_VAULT_MAX_OBJECT_BYTES: "2048", RELAY_VAULT_MAX_ACCOUNT_BYTES: "1024" })).toEqual([
      "RELAY_VAULT_MAX_ACCOUNT_BYTES must not be smaller than RELAY_VAULT_MAX_OBJECT_BYTES",
    ]);
  });

  it("validates the administrator account", () => {
    expect(
      loadRelayConfig({ ...BASE, RELAY_ADMIN_USERNAME: "operator@example.com", RELAY_ADMIN_SECRET: "a-safe-password-1234" }),
    ).toMatchObject({ adminUsername: "operator@example.com", adminSecret: "a-safe-password-1234" });
    expect(issuesOf({ ...BASE, RELAY_ADMIN_USERNAME: "bad user" })).toEqual([
      "RELAY_ADMIN_USERNAME must be 1 to 64 characters from [A-Za-z0-9._@-]",
    ]);
    expect(loadRelayConfig({ ...BASE, RELAY_ADMIN_SECRET: "" }).adminSecret).toBeNull();
    expect(issuesOf({ ...BASE, RELAY_ADMIN_SECRET: "too-short" })).toEqual([
      "RELAY_ADMIN_SECRET must be at least 16 characters",
    ]);
    expect(issuesOf({ ...BASE, RELAY_ADMIN_PATH: "/v1/admin" })).toEqual([
      "RELAY_ADMIN_PATH must not start with /v1",
    ]);
  });
  it("checks the log level", () => {
    expect(loadRelayConfig({ ...BASE, RELAY_LOG_LEVEL: "debug" }).logLevel).toBe("debug");
    expect(issuesOf({ ...BASE, RELAY_LOG_LEVEL: "verbose" })).toEqual([
      "RELAY_LOG_LEVEL must be one of fatal, error, warn, info, debug, trace, silent",
    ]);
  });

  it("requires and validates RELAY_DATABASE_URL without repeating its value", () => {
    expect(issuesOf({ ...BASE, RELAY_DATABASE_URL: "" })).toEqual(["RELAY_DATABASE_URL is required"]);
    expect(issuesOf({ ...BASE, RELAY_DATABASE_URL: "mysql://relay:secret@db.internal/relay" })).toEqual([
      "RELAY_DATABASE_URL must use postgres:// or postgresql://",
    ]);
    expect(issuesOf({ ...BASE, RELAY_DATABASE_URL: "not a url" })).toEqual([
      "RELAY_DATABASE_URL must be an absolute postgres:// or postgresql:// URL",
    ]);
    expect(issuesOf({ ...BASE, RELAY_DATABASE_URL: "postgres://db.internal" })).toEqual([
      "RELAY_DATABASE_URL must name a database",
    ]);
    const issues = issuesOf({ ...BASE, RELAY_DATABASE_URL: "mysql://relay:topsecret@db.internal/relay" });
    expect(issues.join("\\n")).not.toContain("topsecret");
    expect(loadRelayConfig({ ...BASE, RELAY_DATABASE_URL: "postgresql://relay@localhost/relay" }).databaseUrl).toBe(
      "postgresql://relay@localhost/relay",
    );
  });

  it("reports every problem at once", () => {
    expect(issuesOf({ RELAY_DEV: "2", RELAY_LISTEN: "0.0.0.0:8787" })).toEqual([
      "RELAY_DEV must be 0 or 1",
      "RELAY_PUBLIC_URL is required",
      "RELAY_LISTEN must be a loopback address unless RELAY_DEV=1",
    ]);
  });
});
