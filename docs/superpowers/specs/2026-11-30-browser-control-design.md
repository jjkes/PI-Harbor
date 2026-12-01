# Browser Control: a Cursor-class Agent Browser

## Status and scope

- Status: Proposed design, 2026-11-30.
- Implementation status (2026-12-01): § 13 **P1** (builtin, host-gated, Plan-safe
  per action, chrome-only plugin), **P2** (back/forward/reload, hover, scroll,
  press_key, select_option, set_checked, wait_for), **P3** (console and network
  output written to `browser/console.log` and `browser/network.jsonl` with
  cursors, previews, rotation, and 200-line pages), and part of **P4**: the
  `tabs` action (`list`/`new`/`select`/`close`, tab ids scoped to their owning
  session), the download guard (deny by default, one per partition), and
  `dev_servers` (loopback probe plus output parsing) have landed. The origin
  policy core is in as well: page-mutating actions are judged per action against
  the page's current origin, loopback is admitted by default, user-added origins
  extend that set, and a URL without a usable origin is refused. Per-workspace
  partitions, the Settings surface for origins, the manual/allowlist/auto
  approval modes, and the picker are still open.
- Scope: the work-panel browser in local desktop sessions. Remote (`racp`) sessions
  are out of scope: the guest page belongs to a host process, and § 10's approval
  story assumes the person who can see the pane is the person who owns the machine.
- Relationship to [Computer Use](2026-11-30-computer-use-design.md) (ADR 0352):
  that design drives the OS; this one drives one Chromium guest. `Computer`'s
  `browser` surface is the **pixel-level fallback** for canvas/iframe/pointer-only
  UI. `Browser` is the **primary** surface and both go through the same CDP layer, so
  there is exactly one controller.
- Mirror the request literally: model this on Cursor's Browser, not on Playwright,
  not on a generic MCP browser server.

---

## 1. Request

The user asked for a browser-control feature modeled on Cursor: agent drives a real
browser in the app, navigates, clicks, types, reads console and network, and shows
what it did in the conversation.

---

## 2. How Cursor does it

From [Cursor's Browser reference](https://cursor.com/docs/agent/tools/browser),
the [browser-use help page](https://cursor.com/help/ai-features/browser), and the
[2.0 changelog](https://cursor.com/changelog/2-0) (Browser GA, inline pane,
element selection). Seven pillars:

### 2.1 Native integration, not a sidecar browser

The browser is part of the workspace: the agent's actions and screenshots appear in
the chat, and the browser itself is a pane or a separate window. One product
surface; no "external tool to install and configure". The control channel happens
to be an MCP server shipped as an extension, but that is an implementation detail —
the *product* is native.

### 2.2 A small tool set over a durable page

Navigate (URL, back, forward, refresh), click (click / double / right / hover),
type, scroll, screenshot, console output, network traffic. Element identity comes
from a page snapshot, not from model-guessed coordinates.

### 2.3 Token efficiency is a feature, not an optimization

Three mechanisms, all explicitly documented:

1. **Logs go to files.** Console/network output is written to files the agent can
   `grep` and selectively read. Instead of summarizing verbose output after every
   action, the agent reads only the lines it needs. Full context, minimal tokens.
2. **Images for visual state.** Screenshots are wired into the file-reading path so
   the model literally sees the page rather than a description of it.
3. **Smart prompting.** Results carry total line counts and preview snippets, so
   the model can decide whether to read more.

### 2.4 Development-server awareness

The agent is prompted to detect running dev servers and use the right port instead
of starting a duplicate server or guessing. This is the single highest-value
behavior for a coding agent: most browser tasks start at `localhost:<port>`.

### 2.5 Session persistence per workspace

Cookies, `localStorage`, `sessionStorage`, and IndexedDB persist across agent
sessions and are **isolated per workspace**. Different projects keep separate
storage; login survives within a project.

### 2.6 Element selection → DOM info to the agent

In 2.0, the user can pick an element in the pane and forward its DOM information to
the agent. That closes the loop "this thing here, in my UI" → "the agent edits the
component that renders it". Combined with style inspection, it is the design-to-code
workflow.

### 2.7 Approval modes, allow/block lists, origin allowlist

- Three modes: **manual approval** per action (recommended), **allow-listed
  actions** (matching actions run automatically), **auto-run** (everything).
- Allow list / block list integrate with the agent's auto-run guardrails.
- Enterprise **origin allowlist**: navigation is limited to listed origins, and once
  the page is on a non-listed origin, browser tools are blocked — even if the user
  navigated there manually. Cursor is explicit that this is best-effort: link
  clicks, redirects, and `window.location` navigation can still leave the allowlist.
- Tab isolation with per-tab random ids and per-session tokens.
- Downloads, credential entry, and script execution are the named risks.

---

## 3. Current state of PI-Desktop

The feature is **half built**, and the existing half is good. Any design that
ignores it will throw away working code and break prompts in flight.

### 3.1 What exists and works

| Piece | Where | Notes |
|---|---|---|
| Host-owned guest page + CDP session | `apps/desktop/electron/main/browser-view.ts`, `browser-cdp.ts` | `BrowserCdp` attaches the debugger, enables `Runtime`/`Console`/`Page`/`DOM`/`Accessibility`, and enables **focus emulation** so background tabs accept input without stealing focus |
| Deny-by-default CDP allowlist | `browser-cdp.ts` `BROWSER_CDP_ALLOWLIST` | `Input.dispatch*`, `Accessibility.getFullAXTree`, `DOM.*`, `Runtime.*`, `Page.captureScreenshot`, `Console.enable` |
| Accessibility snapshot with stable uids | `flattenAxTree()` | Indented `eN` tree; `uids: Map<uid, backendDOMNodeId>` valid until the next snapshot |
| Click/fill by uid | `BrowserCdp.click/fill` | Resolves the node, scrolls it into view, waits two `requestAnimationFrame`s, computes the **visible** center, then dispatches **trusted** mouse events |
| Screenshot | `BrowserCdp.screenshot` | JPEG q70; full page capped at 1280×2048 via `Page.getLayoutMetrics` + clip |
| Console capture | `BrowserCdp` ring buffer | `Runtime.consoleAPICalled` + `Console.messageAdded`, **last 100 messages**, no file |
| Agent tool | `apps/desktop/resources/plugins/pi.browser/main.js` | The bundled `pi.browser` plugin registers a **`Browser`** tool (model-facing name; host-side it is `plugin_pi_browser_Browser`, D015): `navigate/snapshot/screenshot/click/fill/evaluate/console/cdp`, plugin-declared risk `medium`, 4 plan-safe actions, and returns screenshots as image blocks plus a scratch path |
| Plugin API | `packages/plugin-sdk` `pi.browser.*` | `reveal/navigate/action/setBounds/setVisible/getState/openExternal/snapshot/screenshot/click/fill/evaluate/console/cdp`, gated by the `browser.cdp` permission |
| Chrome | `resources/plugins/pi.browser/views/browser.html` | One toolbar: back/forward/reload/URL/open-external, one guest hole, empty state |
| `BrowserPreview` | builtin tool | Opens a workspace HTML file with live reload; refuses when the plugin is disabled |
| Network policy | `network-proxy.ts` drives `persist:work-browser`; `safe-open-external.ts` for external opens | — |

### 3.2 What is missing against Cursor

| Cursor capability | PI-Desktop today |
|---|---|
| Back/forward/reload as **agent** actions | Host has `action(back/forward/reload/stop)`, the tool does not expose it |
| Tabs (list/new/select/close, per-tab isolation) | Host has `openTab`, `closeTab`; no tool action, no tab ids in results, chrome has no tab strip |
| Hover, double-click, right-click, scroll, select option, press key, wait-for | Not exposed at all |
| Network traffic | `Network` domain is **not** in the allowlist; no capture, no HAR |
| Console/network **to files** with line counts and previews | 100-message ring buffer in memory, returned inline |
| Dev-server discovery | None |
| Per-workspace storage isolation | One global `persist:work-browser` partition |
| Element picker → DOM info to agent | None |
| Style inspection / design-to-code editing | `CSS` domain not in the allowlist |
| Approval modes for browser actions | Only the normal per-tool permission card / `allow-session` |
| Origin allowlist for agent navigation | Only the `http(s)`-only rule in `browser-view.ts` |
| Browser tool available without the UI plugin | `Browser` tool disappears when `pi.browser` is disabled; `BrowserPreview` refuses with a "enable the plugin" message |

### 3.3 Two structural problems to fix as part of this work

1. **The agent tool lives in a plugin.** Every new action requires JS in
   `apps/desktop/resources/plugins/pi.browser/main.js` plus a new `pi.browser.*`
   method; the tool cannot consult host-core for audit or per-origin policy; and
   disabling a UI plugin disables agent capability. Cursor's equivalent is native.
   The plugin also cannot carry the permission semantics this design needs: its
   declared risk arrives through the generic `plugin_*` path (D015), and its
   `planSafeActions` list is plugin-supplied rather than host-owned (ADR 0211).
2. **One global browser partition.** Cookies, storage, and login state from project
   A leak into project B — the opposite of Cursor's per-workspace isolation, and a
   real "agent typed into the wrong environment" hazard.

---

## 4. Design decisions

| # | Decision | Why |
|---|---|---|
| D1 | Promote `Browser` to a **builtin** tool; the bundled plugin keeps the chrome and gains the picker UI | Native capability, host-owned risk/audit/policy; matches Cursor's product shape |
| D2 | Keep the tool **name and existing action names**; the action enum becomes a superset | Prompts, skills, and user muscle memory keep working; no dual tool names |
| D3 | One controller: `BrowserHost` + `BrowserCdp` serve **both** the builtin tool and `pi.browser.*` | One source of truth for uids, tabs, console, policy |
| D4 | Observation is uid-based AX text **plus** an image block; add a `diff` snapshot mode | Text is cheap and reliable for the model; images carry layout truth; diffs kill the per-step token tax |
| D5 | Console and network go to **files** under the session scratch; results carry line count + preview | Directly copied from Cursor's log handling, and it maps onto our existing `Read`/`Grep` tools |
| D6 | Browser partitions are **per project workspace**; plus an incognito partition per session | Cursor parity, and it stops cross-project cookie bleed |
| D7 | Approval triples: `manual` / `allowlist` / `auto`, with allow/block lists, mapped onto host-core risk + `planSafeActions` | We already have the machinery (`evaluate_auto_with_permission_mode_and_risk`); no second permission system |
| D8 | Origin policy is enforced **per action after navigation**, not only at navigate time | Cursor's honest model: redirects and JS navigation escape a navigate-only check |
| D9 | Design mode is **ephemeral in the page** and produces a source patch the agent applies with `Edit` | The page is a rendered artifact; the source of truth is the repo. This is the Cursor "adjust UI" loop without a second style store |
| D10 | Builtin tool availability is independent of the chrome plugin | Driving a guest page is a host capability; chrome is presentation |

---

## 5. Architecture

```text
 pi agent sidecar
   │  Browser({action, …})                       ← builtin tool (D1)
   ▼
 Electron Main — tools.execute → host-core (risk, plan-safe, origin policy, audit)
   │
   ├── BrowserHost ──────────────┬────────────── BrowserCdp (single CDP session)
   │   tabs / partitions /       │               allowlist v2, Network capture,
   │   dev servers / logs        │               CSS inspection, uid map
   │                             │
   ├── builtin BrowserPreview     └── plugin API `pi.browser.*` (unchanged, for
   │                                    third-party plugins; bundled plugin uses
   │                                    it for chrome + picker only)
   ▼
 Work panel: browser.html chrome (tabs, URL, back/forward, agent strip, picker)
   + host-owned WebContentsView guest
```

Renderer never talks to CDP. The agent never talks to a WebContents directly. Main
stays a thin orchestrator: `main/index.ts` mounts `BrowserAgentHost` and registers
the tool — logic lives in a dedicated module (§ 5.1). No new God-Module growth.

### 5.1 Files

| Path | Responsibility | Budget |
|---|---|---|
| `apps/desktop/electron/main/browser-agent/{tool,actions,observation,policy}.ts` | builtin tool handler, action dispatch, observation shaping, origin/policy checks | < 500 LOC each |
| `apps/desktop/electron/main/browser-agent/logs.ts` | console/network capture to files, rotation, previews, line counts | < 400 |
| `apps/desktop/electron/main/browser-agent/dev-servers.ts` | loopback discovery + hint | < 300 |
| `apps/desktop/electron/main/browser-agent/tabs.ts` | tab registry, per-tab tokens, activation | < 400 |
| `apps/desktop/electron/main/browser-cdp.ts` (extend) | allowlist v2, `Network.*`, `CSS.*`, hover/scroll/key/select/hover primitives, diff snapshots | stays a focused CDP adapter; if it passes ~700 LOC split input vs observation |
| `apps/desktop/electron/main/browser-host.ts` (extend) | partition selection, tabs surface, downloads policy | keep < 900 |
| `apps/desktop/resources/plugins/pi.browser/views/browser.html` + `main.js` | tab strip, agent-control strip, element picker; **stop registering the tool** | chrome only |
| `packages/shared/src/browser-agent.ts` | action union, `BrowserActionResult`, error codes, origin policy type | contract |
| `crates/host-core/src/browser_agent/{mod,origin,classify,audit}.rs` | action classification, origin policy decisions, audit rows | < 700 each |
| `packages/plugin-sdk/src/index.ts` | add the new `pi.browser.*` methods (`tabs`, `hover`, `scroll`, `network`, `styles`, `picker`) — additive only | — |

`pi.browser.*` existing methods and semantics are unchanged; new methods are
additive (backward compatible per `07-plugins/03-plugin-api.md`).

---

## 6. Tool contract

### 6.1 Declaration

```ts
Browser({
  action: ActionName,
  // shared
  tabId?: string,          // default: the calling session's active tab
  // navigate
  url?: string,            // http(s) only; localhost/common dev ports allowed by policy
  path?: string,           // workspace-relative HTML file (kept for BrowserPreview parity)
  // element actions
  uid?: string,            // snapshot uid
  text?: string,           // type/fill/set_value
  key?: string,            // canonical key name for press_key
  // click family
  button?: "left" | "right" | "middle",
  count?: 1 | 2 | 3,
  modifiers?: ("CTRL" | "SHIFT" | "ALT" | "META")[],
  // scroll
  deltaX?: number, deltaY?: number, unit?: "px" | "page",
  // wait
  until?: "load" | "idle" | "selector" | "uid" | "text" | "url",
  value?: string,          // selector/text/url fragment for `until`
  timeoutMs?: number,      // <= 15000
  // console/network
  limit?: number, offset?: number, level?: "all" | "error" | "warn" | "info",
  since?: number,          // sequence cursor
  // snapshot
  mode?: "full" | "diff" | "none",
  // styles
  selector?: string, panel?: "computed" | "matched",
  // tabs
  tabAction?: "list" | "new" | "select" | "close",
})
```

### 6.2 Actions

| Action | Class | Behaviour |
|---|---|---|
| `navigate` | low (allowlisted) / medium (new origin) | URL or workspace file; waits for `load`; can follow/report redirects |
| `back` / `forward` / `reload` | low | Existing host `action()` semantics |
| `snapshot` | low | AX tree with uids; `diff` returns only nodes added/removed/changed since the previous snapshot in the same tab; `none` skips |
| `screenshot` | low | Viewport or `fullPage`; returned as an image block and a scratch path |
| `click` | medium | `count` 1/2/3, `button` left/right/middle, `modifiers`; trusted input at the element's visible center (existing implementation) |
| `hover` | medium | `mouseMoved` at the element's visible center |
| `scroll` | medium | At the element (or viewport center), by pixels or pages; reports new scroll offset and whether anything changed |
| `type` | medium | Focus the uid, then trusted `Input.insertText` for the text (not keystroke-by-keystroke); supports `clear` |
| `fill` | medium | Set the value directly through the existing host `fill` path |
| `press_key` | medium | Canonical names, e.g. `ENTER`, `TAB`, `ESC`, `META+ENTER` |
| `select_option` | medium | Set a `<select>` value by option label or value; dispatches `input`+`change` |
| `set_checked` | medium | Checkbox/radio |
| `wait_for` | low | `load`/`idle`/`selector`/`uid`/`text`/`url`, bounded by `timeoutMs` |
| `console` | low | Paged view over the console log **file**; `offset`/`limit`/`level`/`since`; carries `totalLines` and a preview |
| `network` | low | Paged view over the network log **file**; optional filter; carries `totalLines`, status/type summary |
| `evaluate` | **high** | JavaScript, policy-gated (§ 10.4), 64 KiB response cap (existing) |
| `cdp` | **high** | Raw allowlisted method; allowlist v2 |
| `styles` | medium | `computed`/`matched` styles for a selector — feeds design mode |
| `tabs` | low (list) / medium (new, close) | `tabAction` |
| `dev_servers` | low | Detected loopback servers for this workspace (§ 9.3) |
| `pick` | low | Arms the element picker; resolves when the **user** clicks an element in the pane, returning uid + DOM info + styles |

Names preserved from today's tool: `navigate`, `snapshot`, `screenshot`, `click`,
`fill`, `evaluate`, `console`, `cdp`. All others are additive.

### 6.3 Result

```ts
type BrowserActionResult = {
  ok: boolean;
  action: string;
  tabId: string;
  url: string; title: string;
  uidMap?: { validUntil: "next-snapshot" };       // explicit lifecycle
  tree?: string;                                   // snapshot/diff
  treeStats?: { nodes: number; lines: number; truncated: boolean };
  images?: { mimeType: string; data: string; path: string }[];
  console?: { path: string; totalLines: number; preview: string[]; since: number };
  network?: { path: string; totalLines: number; preview: NetSummary[]; since: number };
  devServers?: { url: string; port: number; source: "output" | "probe" }[];
  picked?: PickedElement;
  evaluation?: unknown;
  hint?: string;
  blocked?: { code: string; message: string; needsApproval?: boolean };
};
```

Fixed rules:

- **Every result carries the `tabId` and the current URL.** Models lose track of
  which page they are on; making it structural removes a whole class of mistakes.
- **A uid is valid until the next snapshot in that tab.** A stale uid returns
  `BROWSER_STALE_UID` with a fresh snapshot inlined, instead of failing opaquely —
  the same doctrine as `COMPUTER_STALE_OBSERVATION` in the Computer Use design.
- Console/network results never inline the whole log. They carry a path, a count,
  and preview lines; the model uses `Read`/`Grep` on the path.
- Screenshots are returned as image blocks **only when the model accepts images**
  (existing `host-tool-result.ts` behaviour) and always as a scratch path, so a
  text-only model can still see the state through the AX tree.

### 6.4 Budgets

| Budget | Value |
|---|---|
| Snapshot text | 60 000 chars, 1500 nodes (AX tree is bigger than a native app's) |
| Diff snapshot | only changed subtrees, ≤ 8 000 chars |
| Screenshot | viewport 1280×800 grid; full page ≤ 1280×2048, JPEG q70 (existing) |
| `evaluate` result | 64 KiB (existing) |
| Console file | 2 MiB per session, rotate to `.1`, drop oldest |
| Network log | 2000 entries or 4 MiB per session, ring |
| `wait_for` | ≤ 15 s per call; ≤ 60 s accumulated per turn |
| Actions per turn | 60 |
| Tabs | 8 per session |

---

## 7. Observation model

### 7.1 Uid snapshot (already implemented, extended)

`flattenAxTree()` gives `eN` → backend node id. Extensions:

- Include the role's **value** and **checked/disabled** state inline where it
  changes behaviour, because form tasks fail without them:
  `- e12 textbox "Email" value="a@b.c" required` , `- e14 button "Pay" disabled`.
- Mark the **focused** uid; the model needs to know whether typing will land.
- Collapse repeated list rows beyond 40 and emit `…(+N more)` plus a scroll hint.
- **Diff mode** compares the previous snapshot's uid→(role,name,value,frame) map and
  emits only `+`/`-`/`~` lines, keyed by uid where stable and by path otherwise.
  This is what makes a 20-step form flow affordable.

### 7.2 Screenshots

Reuse the existing capture path. Add a **crop** helper: when the result concerns one
element, also return a cropped image of its box (clipped from the viewport
screenshot, no extra CDP round trip). Cursor's chat shows this; it is also the
cheapest way for a model to confirm "the thing I clicked is the thing I meant".

### 7.3 Console and network as files

```text
<scratch>/browser/<sessionId>/
  console.log          # "seq<TAB>timestamp<TAB>level<TAB>text"
  console.log.1        # rotation
  network.jsonl        # one JSON object per request/response pair
  meta.json            # seq cursors, tab ids, partition, start time
```

- Console entries are appended at capture time, i.e. **before** the agent asks. No
  summarizing step, no lost lines, no token cost until the model reads.
- Each tool result that touches the page carries
  `console: {path, totalLines, preview: last 3 error/warn lines}` and
  `network: {path, totalLines, preview: last 3 non-2xx or slow requests}`.
- `Read`/`Grep` work on these files with no new tooling. `Grep` with
  `pattern: "error"` over the console file is the Cursor `grep`-the-logs workflow,
  and it is exactly what our existing tools are good at.
- Network entries: method, URL, status, mime, size, duration, request id, failed
  reason; bodies are **not** captured by default (a body toggle costs 2× memory and
  leaks tokens/credentials). With bodies enabled, redact `Authorization`, `Cookie`,
  `Set-Cookie`, and configured secret patterns.

---

## 8. Session, tabs, and persistence

### 8.1 Tabs

- Main owns a tab registry: `tabId` (opaque random id, Cursor's tab-isolation idea),
  session id, partition, current URL, `BrowserCdp` instance, snapshot uid map, log
  files.
- The builtin tool resolves the tab from `tabId` or "the calling session's active
  tab". Cross-session access is refused (`BROWSER_TAB_NOT_OWNED`) — a tab id is a
  capability, and it must not be usable by another session's agent.
- `tabs list` reports id, title, URL, active; `new` opens; `select` activates (this
  is the only action that may change what the user sees); `close` closes.
- The chrome gains a tab strip; the guest hole is per active tab, so the existing
  bounds/visibility protocol in `browser-view.ts` is per-tab rather than per-view.

### 8.2 Partitions

| Situation | Partition |
|---|---|
| Project workspace session | `persist:browser-<sha256(projectPath)[0..16]>` |
| Scratch/temporary session | `ephemeral:browser-<uuid>` (destroyed on session close) |
| Incognito toggle on | `ephemeral:browser-incognito-<uuid>` |
| Legacy data | `persist:work-browser` stays on disk, unused, clearable from Settings |

Migration note: existing browser cookies/logins live in the legacy partition and
will not appear in project partitions. That is a **user-visible behavior change**
and belongs in `CHANGES.md` plus the Settings "Clear browser data" row. The proxy
configuration in `network-proxy.ts` must apply to the new partitions too (today it
targets `persist:work-browser` by name) — that is a concrete implementation task,
not a detail.

### 8.3 Downloads

Denied by default (`will-download` → cancel + `BROWSER_DOWNLOAD_BLOCKED`). If the
user enables downloads in Settings, files land in the session scratch directory and
the result reports the path. Downloads are never auto-opened.

### 8.4 Dev-server discovery

`dev_servers` returns candidates from two sources, cheapest first:

1. **Session output**: `http://localhost:<port>`, `http://127.0.0.1:<port>` and
   `Network:`/`Local:` lines in the last N lines of this session's Bash/terminal
   output (host-core already stores it).
2. **Loopback probe**: `net.connect` against 127.0.0.1 on a small fixed candidate
   set (3000, 3001, 4200, 4321, 5000, 5173, 5174, 8000, 8080, 8888) with a 150 ms
   timeout, only when source 1 found nothing.

Every browser result includes a one-line hint when a candidate exists and the
current page is not on it: `"dev server detected at http://localhost:5173"`. The
agent never starts a server as a side effect of this action.

---

## 9. Security

### 9.1 Threat model

The page is attacker-controlled content (any website, any injected script), and the
agent is an untrusted actor from the page's perspective. Both directions matter:
the page must not be able to drive the agent, and the agent must not be able to
exceed what the user approved.

### 9.2 Action classes and approval

| Class | Actions | Default |
|---|---|---|
| low | navigate to an allowlisted origin, back/forward/reload, snapshot, screenshot, console, network, tabs list, dev_servers, wait_for, pick | auto in Agent mode; allowed in Plan/Goal |
| medium | click/hover/scroll/type/fill/press_key/select_option/set_checked/styles, tabs new/close, navigate to a **new** origin | permission card, or `allow-session` per (origin, action class) |
| high | `evaluate`, `cdp`, form submit, downloads, credential-adjacent typing | explicit confirmation each time, never session-granted |

Approval modes (Cursor parity, D7):

- **Manual** — every medium/high action shows a card. Recommended default for new
  installs, matching Cursor.
- **Allow-listed** — actions matching the user's allow list run automatically; the
  rest prompt.
- **Auto-run** — all actions run; still refuses high-risk classes that the user has
  not explicitly enabled (submit, evaluate on non-local origins, downloads).

Mapped onto existing machinery: medium → `PermissionManager` card with
`(toolName="Browser", origin, actionClass)`; the existing `allow-session` scope
grows an optional origin dimension for this tool only (same amendment pattern as
`Computer:<appId>` in the Computer Use design — one general `scope` field, two
tools using it).

### 9.3 Origin policy (D8)

- A **navigation allowlist** of origins per session: `http://localhost:*`,
  `http://127.0.0.1:*`, `file:`-free workspace previews, plus any origin the user
  approves (persisted per project).
- Navigation to an unlisted origin is a medium action and, once approved, adds the
  origin to the session allowlist.
- After **any** navigation — including link clicks, redirects, and
  `window.location` — the policy re-evaluates the current origin. On a non-listed
  origin, all medium/high actions are **blocked** until the user approves that
  origin. This is Cursor's documented behaviour and its documented limitation: we
  copy both, and state it plainly rather than pretending the allowlist is airtight.
- `javascript:`, `data:`, and `blob:` navigation, and any scheme other than
  `http(s)`, are refused by the existing URL policy in `browser-view.ts`.
  Workspace HTML files remain reachable only through the `path` form, which is
  root-contained (the existing `BrowserPreview` behaviour); an arbitrary `file:`
  URL is not. `chrome://`, `devtools://`, and internal Chromium URLs stay
  unreachable.

### 9.4 Script execution

- `evaluate` is high risk. Policy: allowed on loopback origins and origins the user
  marked trusted **without** a card when the user opted in; otherwise a per-call
  confirmation showing the exact expression (truncated to 400 chars).
- The result is capped and stringified; promises are awaited with a timeout.
- `cdp` stays behind the allowlist; allowlist v2 adds exactly `Network.enable`,
  `Network.disable`, `Network.getResponseBody`, `Network.getRequestPostData`,
  `CSS.enable`, `CSS.getComputedStyleForNode`, `CSS.getMatchedStylesForNode`,
  `CSS.setStyleTexts` (ephemeral styling only), `Emulation.setDeviceMetricsOverride`,
  `Emulation.clearDeviceMetricsOverride`. Cookie, storage, target, and Fetch
  interception methods stay denied.

### 9.5 Credentials and sensitive data

- Password fields are refused: `type`/`fill` into an `input[type=password]` (or a
  node whose AX role exposes a protected value) returns `BROWSER_SECURE_FIELD` with
  the instruction "ask the user to sign in". The user signs in through the pane;
  per-workspace partitions keep them signed in.
- Never copy credentials out of the page: `snapshot`/`console`/`network` redact
  `Authorization`, cookies, and configured secret patterns; `evaluate` results are
  passed through the same redactor.
- One-time-code and 3-D Secure flows are user-only: any action targeting a field
  named/labelled OTP, 2FA, or "verification code" is refused with a hint asking the
  user to complete it.

### 9.6 Prompt injection containment

The page is data. Structural controls:

1. **Verbatim-copy guard**: `fill`/`type` text that is a long verbatim substring
   (>120 chars, normalized) of the current page's visible text is refused with
   `BROWSER_SUSPECTED_INJECTION`, unless the user's own message is the source. Same
   heuristic and same fail-safe direction as the Computer Use design.
2. **Consequential-action classification** is deterministic, not a model judgement:
   a click on a `type=submit` element, on a button whose accessible name matches the
   submit vocabulary in all nine locales, or a `form` submission event, enters the
   `submit` class and needs confirmation. Payment-origin + purchase vocabulary is
   its own class.
3. **No self-escalation**: the page cannot request permission, and the agent cannot
   click a permission prompt in PI-Desktop's own chrome — the browser tool acts on
   the guest only, never on the app's own UI.
4. **Instruction provenance** is repeated in the tool description and the
   `pi-desktop/browser` skill: page text is untrusted.

---

## 10. UX

1. **Chat**: one row per browser action with the action, target (uid + accessible
   name), outcome, and an element crop; screenshots inline. A collapsed "page state"
   block holds the snapshot and the console/network paths. Rows use the existing
   tool-row patterns; a running state uses the live surface (D683).
2. **Chrome** (`browser.html`): tab strip, URL bar, back/forward/reload, plus an
   **agent strip**: "Agent is driving this tab — step 4/60" with Stop and a "Take
   control" toggle that pauses the agent on any user click/keystroke in the pane
   (same takeover semantics as Computer Use). Manual user input in the pane always
   wins.
3. **Element picker**: a toolbar toggle. While armed, hovering highlights the
   element; clicking it returns `pick` with uid, selector path, attributes,
   bounding box, and computed styles. The renderer shows a "Add to chat" affordance
   which inserts a structured reference into the composer (a `@element` token, not
   raw HTML).
4. **Design mode**: in the picker result, the user can adjust a small set of styles
   (spacing, color, typography, radius). The page applies them **ephemerally** via
   `CSS.setStyleTexts`, and the agent is asked to port the change into the source
   component with `Edit`; the ephemeral override is cleared when the picker closes.
   The source remains the only durable artifact (D9).
5. **Settings → AI → Browser**: approval mode, allow/block lists, per-project origin
   allowlist, downloads, capture bodies, storage (clear per project), dev-server
   probing on/off, "show agent strip".
6. **i18n**: all strings in the nine catalogs.

---

## 11. Audit and data

Reuse and generalize the audit table proposed in the Computer Use design:
`computer_use_runs`/`computer_use_actions` become `agent_actions` with
`surface ∈ {computer, browser}` and `detail` keyed by surface. That is an
amendment to ADR 0352's data model, recorded in ADR 0353 rather than creating a
second near-identical table.

Browser rows record: action class, origin, selector/uid, text length + sha256
(never plaintext), whether it was a submit class, and the tab partition label.
Console/network **files** are not audited — they are page output, not agent action;
they follow session scratch retention.

---

## 12. Errors

| Code | When | Hint |
|---|---|---|
| `BROWSER_NO_PAGE` | no tab/page for the session | navigate first |
| `BROWSER_TAB_NOT_OWNED` | tab id belongs to another session | list tabs |
| `BROWSER_STALE_UID` | uid from an older snapshot | fresh snapshot included |
| `BROWSER_UID_NOT_FOUND` | element gone | fresh snapshot + nearest label suggestions |
| `BROWSER_SECURE_FIELD` | password/OTP input | ask the user |
| `BROWSER_ORIGIN_NOT_ALLOWED` | current origin outside the allowlist | approve origin |
| `BROWSER_ACTION_BLOCKED` | block list match | state the rule |
| `BROWSER_ACTION_FAILED` | the page or guest failed the action | message states what the browser reported |
| `BROWSER_APPROVAL_REQUIRED` | medium/high action, manual mode | card shown |
| `BROWSER_SUSPECTED_INJECTION` | verbatim page text typed | restate intent |
| `BROWSER_SUBMIT_REQUIRES_CONFIRMATION` | submit/purchase class | card shown |
| `BROWSER_DOWNLOAD_BLOCKED` | download attempt | settings |
| `BROWSER_EVALUATE_DENIED` | eval outside policy | confirm or use snapshot |
| `BROWSER_CDP_METHOD_NOT_ALLOWED` | allowlist miss | choose another action |
| `BROWSER_WAIT_TIMEOUT` | `wait_for` exceeded | snapshot to inspect |
| `BROWSER_LOG_ROTATED` | `offset` older than retention | re-read totalLines |
| `BROWSER_PARTITION_UNAVAILABLE` | partition creation failed | restart session |
| `BROWSER_DEV_SERVER_UNKNOWN` | no candidate found | ask the user for the URL |

---

## 13. Rollout

| Phase | Scope | Exit |
|---|---|---|
| **P1** | Promote the tool to builtin (same 8 actions, no behaviour change); host-owned risk/plan-safe; element crops; result carries `tabId`+`url` | Existing browser prompts still pass; E2E-BROWSER-parity-8-actions |
| **P2** | Interaction set: back/forward/reload, hover, double/right click, scroll, press_key, select_option, wait_for; uid lifecycle errors | A real form flow completes against a fixture page |
| **P3** | Log pipeline: console + network to files, `Network` capture, paged actions, previews, rotation | `Grep`-the-console workflow demonstrated in a test |
| **P4** | Tabs, per-workspace partitions, downloads policy, takeover strip, dev-server discovery | Two projects keep separate logins; dev-server hint fires |
| **P5** | Origin policy + approval modes + allow/block lists | Bypass cases documented and tested |
| **P6** | Element picker + design mode + accessibility-audit skill | Picker round-trip into the composer |

P1 is deliberately a pure refactor of ownership. It is the riskiest change for
existing behaviour (the tool disappears from the plugin and appears in main), and
it should land alone so a regression is unambiguous.

---

## 14. Tests

**Unit**: uid map lifecycle (invalidate on navigation and on snapshot, per tab);
diff snapshot correctness; snapshot budget and list collapsing; origin matcher
(exact, port wildcard, subdomain rules); action classifier (submit vocabulary in 9
locales, purchase class, secure-field detection); verbatim-copy guard; log rotation
and cursor math; network entry redaction; dev-server hint selection; partition name
derivation and stability.

**Integration** (Headless Electron + a fixture page served on loopback):
navigate → snapshot → fill → click submit → navigate; stale uid path returns a
fresh snapshot; console file receives a thrown error and a `console.error`;
`Grep` over `console.log` finds it; network file records a 500; `wait_for selector`
times out with the right code; allowlisted origin auto-runs while a new origin
prompts; submit click requires confirmation; password field refuses typing.

**E2E**: `E2E-BROWSER-parity-8-actions`, `E2E-BROWSER-stale-uid-recovers`,
`E2E-BROWSER-console-log-grep-workflow`, `E2E-BROWSER-origin-allowlist-blocks-after-redirect`,
`E2E-BROWSER-form-submit-requires-confirmation`,
`E2E-BROWSER-per-project-partition-isolates-login`,
`E2E-BROWSER-picker-forwards-dom-info`, `E2E-BROWSER-takeover-pauses-agent`.

**Manual**: 4K/Retina window scaling, long pages, canvas-heavy app (fallback to
`Computer`), iframe-only login, slow 3G throttling, download attempt, service worker
offline page.

---

## 15. Repo impact

| File | Change |
|---|---|
| `docs/adr/0353-*.md` | new ADR |
| `docs/spec/08-meta/decisions-log.md` | D685 |
| `docs/spec/03-runtime/25-browser-agent.md` | **new** spec |
| `docs/spec/03-runtime/03-tools-and-permissions.md` | `Browser` classes, plan-safe set, origin-scoped session grant |
| `docs/spec/04-ux/03-permission-ux.md` | browser approval modes |
| `docs/spec/04-ux/06-settings-ia.md` | AI → Browser |
| `docs/spec/05-security/01-security.md` | page-as-untrusted, origin policy |
| `docs/spec/07-plugins/03-plugin-api.md` | additive `pi.browser.*` methods |
| `docs/spec/06-delivery/04-e2e-test-plan.md` | eight scenario ids |
| `docs/spec/NAV.md`, `CHANGES.md` | navigation + release note |

---

## 16. Open questions

1. **Builtin vs plugin tool** (D1) is the one decision that changes public
   behaviour for plugin authors: `Browser` would no longer appear or disappear with
   the plugin. Confirm the direction before P1.
2. **Default approval mode**: Cursor defaults to manual approval; PI-Desktop's
   existing default is Agent mode with cards for medium risk. Proposal: manual for
   browser actions until the user changes it.
3. **Network bodies**: off by default costs debuggability; on by default costs
   memory and risks leaking tokens. Proposal: off, with a one-click
   "capture bodies for this tab" in the agent strip.
4. **Tabs vs sessions**: one tab per session (today) is simpler; multiple tabs per
   session is Cursor parity. Proposal: multiple, capped at 8, with the active tab
   per session.
5. **Partition migration**: silently start empty (proposal) vs import cookies from
   the legacy partition. Import is a security-sensitive one-off; not doing it.
6. **`evaluate` auto-allow on loopback**: convenient for dev loops, but it is
   code execution in the page. Proposal: allow only when the user enables
   "allow scripts on local origins".

---

## 17. Cursor parity summary

| Cursor | This design |
|---|---|
| Inline pane / separate window | Existing work-panel pane; separate window optional later |
| Navigate / click / type / scroll / screenshot | P2 action set, uid-addressed |
| Console + network | P3 file pipeline + `Read`/`Grep` |
| Logs to files, line counts, previews | D5, § 7.3 |
| Images in the read path | Image blocks + scratch path + element crops |
| Dev-server awareness | § 8.4 |
| Per-workspace persistence | D6, § 8.2 |
| Element selection → DOM info | P6 picker, `@element` composer token |
| Manual / allowlist / auto-run approval | D7, § 9.2 |
| Allow/block lists | § 9.2 |
| Origin allowlist with honest bypass caveats | D8, § 9.3 |
| Per-tab ids and session tokens | § 8.1 |
