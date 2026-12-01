# ADR 0353: The agent browser is a builtin capability, not a plugin tool

- Status: Accepted for implementation (P1–P3 and part of P4 complete)
- Date: 2026-12-01
- Deciders: PI-Desktop maintainers
- Related: ADR 0019, ADR 0048, ADR 0057, ADR 0150, ADR 0170, ADR 0211, ADR 0213, ADR 0352
- Design: [`docs/superpowers/specs/2026-11-30-browser-control-design.md`](../superpowers/specs/2026-11-30-browser-control-design.md)

## Context

The work-panel browser already had a working agent surface: a host-owned
`WebContentsView`, a deny-by-default CDP allowlist, accessibility snapshots with
stable `eN` uids, trusted input at an element's visible centre, screenshots, and a
console ring buffer. The agent could reach it, but only through a tool that the
bundled `pi.browser` plugin registered.

That placement produced four problems:

1. A tool registered by a plugin does not pass host-core's permission gate, so a
   page action ran with no permission decision at all.
2. Every new action required plugin JavaScript plus a new `pi.browser.*` method,
   and the plugin could not consult host-core for policy.
3. Disabling a UI plugin disabled the agent's ability to drive a page.
4. Storage was a single global partition (`persist:work-browser`), so cookies and
   logins leaked across projects — the opposite of what a coding agent needs.

Cursor's Browser establishes the target behaviour: a small tool set over a durable
page (navigate, click, type, scroll, screenshot, console, network), console and
network output written to files the agent greps instead of summarizing, per-
workspace storage, and an honest origin allowlist whose bypass paths are
documented rather than hidden.

## Decision

1. **Promote the tool to builtin.** `Browser` keeps its model-facing name and its
   existing action names; the action vocabulary becomes a superset. The bundled
   plugin keeps the chrome, the tab strip, and the picker UI and stops registering
   an agent tool. `pi.browser.*` remains the public plugin API over the same host.
2. **Route it through the host gate.** The sidecar treats `Browser` like
   `GenerateImages`: host-core authorizes first, main executes second. Host-core
   maps it to medium risk, raises the declaration to high for `evaluate` and `cdp`,
   and admits it in Plan/Goal only when the runtime forwards the read-only action
   it is about to run.
3. **One controller.** `BrowserHost` and `BrowserCdp` serve the builtin tool, the
   plugin API, and `Computer`'s browser surface. No second CDP stack.
4. **Logs go to files.** Console and network output is appended to
   `browser/console.log` and `browser/network.jsonl` under the session scratch
   directory, with sequence cursors, previews, one-generation rotation, and
   200-line pages. Tool results carry the path, the total, and the preview; the
   model uses its existing `Read`/`Grep` tools for the rest.
5. **Storage follows the project.** A project session gets
   `persist:browser-<project hash>`; a session without a project gets an
   `ephemeral:` partition that dies with the app run. The legacy global partition
   stays on disk, unused and clearable.
6. **Mutation needs an admitted origin.** Page-mutating actions (click, fill,
   type, press_key, select_option, set_checked, evaluate, cdp, scroll, hover,
   styles) are judged per action against the page's *current* origin: loopback is
   admitted by default, user-added rules extend that set, and a URL with no usable
   origin is refused. Read-only actions are never gated. Downloads are denied.
7. **Tabs are capabilities.** Tab ids are returned only to the session that owns
   them, and `select`/`close` verify ownership before touching the page.

## Consequences

- Every browser action now has a permission decision, an owner, and a place to add
  audit; the plugin boundary stops being a security boundary.
- The agent can inspect any page but can only act on origins the user admitted,
  which is stricter than Cursor's default and deliberately so: our consent path
  (cards and approval modes) is not built yet, so the safe default is the policy.
- Per-project partitions are a user-visible behaviour change: existing global
  cookies do not migrate. `CHANGES.md` and the unsaved Settings row say so.
- The log pipeline trades disk for tokens. Rotation bounds the disk, previews bound
  the tokens, and cursors make incremental reads cheap.
- `network-proxy.ts` used to name `persist:work-browser` directly. New partitions
  are covered by the existing `session-created` hook; the legacy name stays for the
  old data.
- The `Network` domain is enabled only when a sink is installed, never captures
  response bodies, and drops in-flight requests on detach so a torn connection
  cannot be reported as a completed request.

## Alternatives considered

- **Keep the plugin tool and add methods.** Rejected: it cannot gate, audit, or
  survive a disabled UI plugin.
- **Expose raw CDP to the model.** Rejected: the allowlist is the security
  boundary, and a general escape hatch would defeat the action classes.
- **Inline the logs in tool results.** Rejected: a page can emit thousands of
  lines, which is the most expensive thing the browser tool can do.
- **One global partition with a per-project key prefix.** Rejected: storage is
  partitioned by Chromium session, not by key, and a prefix cannot isolate cookies.
