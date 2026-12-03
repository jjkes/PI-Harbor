# 25. Browser Agent

> Decision: [ADR 0353](../../adr/0353-builtin-agent-browser-control.md)
> Design: [browser-control design](../../superpowers/specs/2026-11-30-browser-control-design.md)
> Status: builtin tool, interaction actions, log pipeline, tabs, partitions,
> downloads, dev-server discovery, and the origin-policy core are implemented.
> Origin settings, approval modes, and the element picker are open.

## 1. Tool and authorization

`Browser` is a builtin tool served by Electron main and authorized by host-core
before execution — the same bridge as `GenerateImages` (`agent-sidecar.ts`
`hostGated`). It is medium risk; `evaluate` and `cdp` declare high. Plan and Goal
admit it only when the runtime forwards the read-only action being called
(`BROWSER_PLAN_SAFE_ACTIONS` in `packages/shared/src/browser-agent.ts`); an empty
or missing list is a deny.

The model-facing name and the original eight action names are preserved. The
bundled `pi.browser` plugin contributes chrome only and registers no tool;
`pi.browser.*` remains the public plugin API over the same host.

## 2. Actions

| Action | State | Notes |
|---|---|---|
| `navigate` | implemented | http(s) URL or workspace-relative HTML path |
| `back` / `forward` / `reload` | implemented | history entries only; navigation by URL stays a host decision |
| `snapshot` | implemented | `eN` uids, valid until the next snapshot |
| `screenshot` | implemented | viewport or full page; image block plus scratch path |
| `click` / `fill` | implemented | by uid, trusted input at the visible centre |
| `type` | implemented | focuses the uid (optional; otherwise the current focus) and inserts the text with `Input.insertText` |
| `hover` | implemented | `mouseMoved` at the element centre |
| `scroll` | implemented | wheel at a uid or the viewport centre; reports the resulting offset |
| `press_key` | implemented | canonical chord tokens (`"CTRL+ENTER"` or `["CTRL","C"]`) |
| `select_option` / `set_checked` | implemented | report the resulting control state |
| `wait_for` | implemented | `load`, `selector`, `text`, `url`; bounded at 15 s |
| `console` | implemented | pages the console log file |
| `network` | implemented | pages the network log file |
| `dev_servers` | implemented | loopback probe plus session-output parsing |
| `tabs` | implemented | `list`, `new`, `select`, `close`; ids scoped to the owning session |
| `evaluate` | implemented | allowlisted `Runtime.evaluate`, 64 KiB result cap |
| `cdp` | implemented | deny-by-default CDP allowlist v2 |
| `styles` | implemented | computed property map, plus matched-rule selectors on request |
| `pick` | implemented | arms an in-page overlay; the user's click resolves with selector, role, name, text, box, and computed styles; timeout or Escape returns `null` |

## 3. Observation

Snapshots are the accessibility tree flattened to `eN` handles mapped to backend
node ids. Uids are invalidated by the next snapshot in the same tab; a stale uid
returns `BROWSER_STALE_UID` with a fresh snapshot. Screenshots are JPEG and
bounded (viewport 1280x800, full page 1280x2048) and are returned as image blocks
only for vision models, always with a scratch path.

## 4. Logs

```text
<session scratch>/browser/console.log     # seq \t timestamp \t level \t text
<session scratch>/browser/console.log.1   # one rotated generation
<session scratch>/browser/network.jsonl   # one request/response pair per line
```

- Console messages are appended when captured, escaped so one message stays on one
  line, and numbered with a sequence that resumes from the retained line count.
- Network entries are folded from `Network.*` events into method, URL, status,
  mime, size, duration, failure class. Bodies are never requested.
- `Network.enable` is issued only when a sink is installed; detaching drops
  in-flight requests.
- A page returns a path, a total line count, a preview (errors/warnings first for
  console; failures and slow requests first for network), and a cursor. Detailed
  reading is the model's `Read`/`Grep` job.

## 5. Tabs, storage, downloads

- Tab ids are capabilities: `listTabs` returns them only to the owning session and
  `select`/`close` verify ownership.
- Partitions: `persist:browser-<sha256(projectPath)[0..16]>` for a project session;
  `ephemeral:browser-<uuid>` for a session without a project. The legacy
  `persist:work-browser` partition is left on disk, unused.
- Downloads are denied (`will-download` cancelled) once per session partition.

## 6. Origin policy

Page-mutating actions are judged per action against the page's current origin, not
only at navigate time, because link clicks, redirects, and `window.location` all
move the page:

- default rules: `http://localhost:*`, `http://127.0.0.1:*`;
- session rules from Settings extend the defaults;
- `about:blank`, an empty URL, and workspace `file:` pages have no remote origin
  and are allowed;
- any other URL that yields no usable origin (userinfo tricks, `data:`, malformed
  input) is refused;
- read-only actions are never gated.

A refused action returns `BROWSER_ORIGIN_NOT_ALLOWED` with the current origin and
the reason.

## 7. Audit

Every attempt that reaches the page leaves one record through host-core's
existing `audit.append` (kind `agent.browser`): surface, action, outcome, error
code, and the origin that was targeted. Typed text, coordinates, and screenshots
are never part of the payload, so the audit log cannot become a copy of what the
user was doing. Argument validation failures never reach the page and write
nothing. The write is best effort: a failed audit must not fail the action.

## 8. Errors

`BROWSER_NO_PAGE`, `BROWSER_TAB_NOT_OWNED`, `BROWSER_STALE_UID`,
`BROWSER_UID_NOT_FOUND`, `BROWSER_SECURE_FIELD`, `BROWSER_ORIGIN_NOT_ALLOWED`,
`BROWSER_ACTION_BLOCKED`, `BROWSER_ACTION_FAILED`, `BROWSER_APPROVAL_REQUIRED`,
`BROWSER_SUSPECTED_INJECTION`, `BROWSER_SUBMIT_REQUIRES_CONFIRMATION`,
`BROWSER_DOWNLOAD_BLOCKED`, `BROWSER_EVALUATE_DENIED`,
`BROWSER_CDP_METHOD_NOT_ALLOWED`, `BROWSER_WAIT_TIMEOUT`, `BROWSER_LOG_ROTATED`,
`BROWSER_PARTITION_UNAVAILABLE`, `BROWSER_DEV_SERVER_UNKNOWN`
(`BROWSER_ERROR_CODES` in `packages/shared/src/browser-agent.ts`).

## 9. Approval modes

`AppSettings.browserApproval` selects how page-mutating actions are admitted:

| Value | Behaviour |
|---|---|
| absent / `auto` | today's behaviour: the origin policy decides, no extra cards |
| `manual` | every mutating action (anything the shared contract classes above `low`) is marked `requiresConfirmation`, so host-core keeps the permission card even under Auto; a session grant on `Browser` is the standing answer |
| `allowlist` | reserved: reads as `auto` until per-origin session grants exist |

The mode is resolved by main at launch and rides the sidecar params; the runtime
attaches it per call, and host-core decides. A stale runtime that omits the flag
falls back to `auto`, which never widens what the origin policy already allows.

## 10. Open items

The Settings surface for the approval mode above and for origins, request-body
capture, and the Composer `@element` token that would let a picked element be
referenced in the next prompt. Page-side picking itself ships; a chrome toolbar
toggle is presentation only.
