# Computer Use: Native Desktop Control for the Agent

## Status and scope

- Status: Proposed design, 2026-11-30.
- Implementation status (2026-12-01): **P0 and the macOS backend have landed.**
  `crates/computer-use` carries the protocol, coordinate mapping, snapshot bounds,
  policy, fixture desk, and a macOS backend behind the `Backend` trait: TCC probes
  that report capabilities honestly, window enumeration, a bounded AX walk that
  keeps the renderer's `eN` ids resolvable, CGEvent input, and window capture via
  ImageIO — all with hand-declared `extern "C"` framework bindings and no Apple
  crate. The Electron side is wired: NDJSON controller client (serialized calls,
  per-call timeouts, crash replacement), binary resolution, a builtin `Computer`
  tool, host-core authorization, and the sidecar host gate. Windows and Linux have
  no backend yet and report `COMPUTER_DISABLED`; the fixture desk only runs with
  `PI_DESKTOP_COMPUTER_USE_FIXTURE=1`.
- Scope: local desktop sessions on macOS, Windows, and Linux. Remote (`racp`)
  sessions are out of scope for v1: a remote host has no display the user can hand
  over, and the trust story in § 9 does not transfer.
- Reference target: OpenAI's Computer-Using Agent (CUA) / Operator, as shipped in
  the Responses API `computer` tool and the `openai-cua-sample-app` harness (§ 2).
  We copy the **loop and action grammar**, not the model, and not the hosted-tool
  wiring (§ 5.2).
- Companion design: the `browser` surface here is the pixel-level fallback.
  [Browser Control](2026-11-30-browser-control-design.md) (ADR 0353) is the primary
  browser path; both share one CDP controller.

---

## 1. Request

The user asked for:

1. A Computer Use feature in PI-Desktop.
2. **Native** behavior — real OS-level control of real applications, not an
   embedded-browser-only simulation.
3. The same effect as ChatGPT's computer use: the agent looks at the screen,
   clicks, types, scrolls, recovers from its own mistakes.
4. First look at how ChatGPT implements it, then write a design document.

---

## 2. How ChatGPT/OpenAI computer use actually works

Reconstructed from [Computer-Using Agent](https://openai.com/index/computer-using-agent/),
the [Responses API computer tool reference](https://learn.microsoft.com/en-us/azure/foundry/reference/rest/get-conversation-item)
(the Azure mirror of the same schema), the [openai-cua-sample-app](https://github.com/openai/openai-cua-sample-app)
harness, and third-party reimplementations of the action space
([trycua `computer.py`](https://github.com/trycua/cua/blob/main/libs/agent/agent/providers/openai/tools/computer.py)).

There are **four separable layers**. Only three of them are code we can copy; the
fourth is a trained model we cannot.

### 2.1 Perception — raw pixels, no DOM, no API

CUA does not use accessibility APIs, DOM, or app-specific APIs. It reads
screenshots and reasons over pixels. That is what makes the same model work on
macOS, Windows, Linux and browsers alike. The published loop is
**perceive → reason (chain of thought over current + past screenshots) → act**.

Consequence: the observation is an **image plus a declared coordinate space**, and
every reliability problem downstream is a vision/coordinate problem.

### 2.2 Action grammar — one small, closed vocabulary

The hosted tool declares the environment up front:

```json
{ "type": "computer_use_preview",
  "display_width": 1024, "display_height": 768,
  "environment": "browser" | "mac" | "windows" | "linux" | "ubuntu" }
```

The model then emits `computer_call` items whose `action` is one of:

| Action | Fields |
|---|---|
| `click` | `x`, `y`, `button` = `left`/`right`/`wheel`/`back`/`forward`, optional modifier `keys[]` |
| `double_click` | `x`, `y`, optional `keys[]` |
| `drag` | `path`: ordered `{x, y}` points |
| `move` | `x`, `y` |
| `scroll` | `x`, `y`, `scroll_x`, `scroll_y` |
| `type` | `text` |
| `keypress` | `keys[]` (e.g. `["CTRL","C"]`) |
| `wait` | — |
| `screenshot` | — |

Note what is *absent*: no selectors, no element ids, no app names, no window
handles. Everything is coordinates and keys. `back`/`forward` as click buttons are
the mouse's side buttons. The OpenAI schema returns `keys` as an array
(`["CTRL","SHIFT","T"]`); Anthropic's computer tool returns the same information as
delimited strings, so a cross-provider adapter has to normalize rather than pass
through (§ 15 P5).

### 2.3 Harness loop — execute, screenshot, feed back, chain

The reference harness (`simple_cua_loop.py`) is ~80 lines:

```text
response = responses.create(model, tools=[computer_use_preview...], input=task,
                            truncation="auto", previous_response_id=prev)
for item in response.output:
    if item.type == "message":            print text
    if item.type == "computer_call":
        computer.execute(item.action)     # real mouse/keyboard
        new_items.append({
            type: "computer_call_output",
            call_id: item.call_id,
            output: {type: "input_image", image_url: "<screenshot data URL>"}
        })
response = responses.create(..., input=new_items, previous_response_id=response.id)
```

Three properties matter and we must keep all three:

1. **Every executed action is followed by a fresh screenshot** returned as the tool
   output. The model never acts on a stale observation.
2. **Only the most recent few screenshots are kept** (the sample keeps the last
   three). Context cost is dominated by images; unbounded image history is the
   failure mode.
3. **Statistics are not accumulated in the model.** Step counting, timeouts, and
   abort live in the harness, not in the prompt.

The harness also abstracts the environment behind a `Computer` base class with
swappable backends (local Playwright, Docker container, cloud VM), which is exactly
the `surface` abstraction we want.

### 2.4 Safety layer — the part people forget

- `computer_call` may carry **`pending_safety_checks`**. The harness must resolve
  them (`acknowledged_safety_checks` / adapter-level confirmation) before executing,
  or halt.
- The sample harness carries a **URL blocklist** and refuses to act on blocklisted
  origins.
- Operator/ChatGPT surface **takeover**: the human can grab the mouse at any time;
  the run pauses and control returns to the person.
- ChatGPT's agent asks for confirmation before consequential external effects
  (submit, purchase, send) and shows what it is about to do.
- Prompt-injection containment: page/screen content is data, and the model is
  trained not to follow instructions found on screen. Training is not available to
  us, so we must enforce this structurally (§ 9.4).

### 2.5 What we cannot copy

The CUA model itself (RL-trained GUI policy). We have no such model in the
provider stack. So the design must make **ordinary vision-capable chat models**
competent at GUI work. Everything in § 6–§ 8 is compensation for that gap:
accessibility-tree grounding, element-addressed actions, strict coordinate
mapping, bounded observations, deterministic retry hints.

---

## 3. Current state of PI-Desktop

### 3.1 What already exists

| Piece | Where | Reusable? |
|---|---|---|
| Embedded browser control over CDP, deny-by-default method allowlist | `apps/desktop/electron/main/browser-cdp.ts` (`BROWSER_CDP_ALLOWLIST`, `Input.dispatchMouseEvent`, `Input.dispatchKeyEvent`, `Accessibility.getFullAXTree`, `Page.captureScreenshot`) | Yes — becomes the `browser` surface |
| Screenshot → base64 + scratch file | `browser-host.ts` `screenshot()` | Yes — the storage shape |
| Tool result image blocks, vision-gated | `packages/agent-runtime/src/host-tool-result.ts` (`imageBlocks`, kept only when the model accepts images) | Yes — no new transport needed |
| Sidecar-local tool with host authorization first | `GenerateImages`: `setLocalTool` in `runtime/sidecar.ts`, description/params in `agent-runtime/src/runtime.ts`, high risk in `crates/host-core/src/permissions.rs` | Yes — exact template for `Computer` |
| Permission card, `allow-once`/`allow-session`/`deny`, no deadline | `permissions.rs`, `04-ux/03-permission-ux.md` | Extend with an app-scoped grant (§ 9.1) |
| Frozen tool surface, Plan/Goal allowlist | `permissions.rs` `plan_mode_allows`, `03-runtime/03-tools-and-permissions.md` | Extend (`Computer` stays Agent-only) |
| Native sidecar supervision pattern | `host-process.ts`, `07-process-model.md` | Yes — the native controller reuses it |

### 3.2 What does not exist

- No OS-level screen capture, no accessibility-tree reader, no synthetic input, on
  any platform. No native dependency provides them (`crates/host-core/Cargo.toml`
  has `windows-sys`, `libc`, `portable-pty` only).
- No "agent is controlling the machine" indicator, no takeover, no panic path.
- No per-app permission concept. `allow-session` is scoped by `toolName` (D006).
- No coordinate mapping between a model's declared image grid and a physical
  (Retina, multi-monitor, mixed-DPI) desktop.
- No audit table for GUI actions.

---

## 4. Design principles

1. **Native means OS-native, and grounded.** Real `CGEvent` / `SendInput` /
   `XTest` input on the real desktop, but observation prefers the accessibility
   tree and pixels are the fallback, not the only channel. This is the one place
   we deliberately diverge from CUA: our models are weaker per-image, so we give
   them structure the model cannot hallucinate.
2. **One closed action grammar.** No shell, no AppleScript, no UIA pattern
   arbitrary invocation. If an action is not in § 7, it does not exist. This keeps
   the permission story defensible and the audit log meaningful.
3. **The human always outranks the agent.** Takeover, panic, and per-app denial
   are architectural, not policy toggles that a model can talk its way past.
4. **Observation is bounded by construction.** Node caps, char budgets, one image
   per call, perceptual-hash dedupe.
5. **The tool is provider-neutral.** No dependency on a hosted `computer` tool
   (§ 5.2).
6. **Fail closed on unknowns.** Unsupported platform, unreadable AX tree, revoked
   TCC permission, secure input mode, elevated window: return a typed error the
   model can react to. Never guess coordinates.

---

## 5. Architecture

### 5.1 Component placement (respects the frozen process model)

```text
 Renderer (React)
   │  ① Computer tool row, HUD controls, settings, permission card
   ▼
 Preload IPC
   ▼
 Electron Main (thin orchestrator)
   │  ② ComputerUseHost: own the native controller process, map observation,
   │     render HUD window, enforce takeover/panic, attach images
   ▼
 ┌───────────────────────┴────────────────────────┐
 │                                                │
 ▼                                                ▼
 Rust host-core (pi-harbor-host-core)      pi-harbor-computer-use  ← NEW process
 ③ tools.execute authorization            (NDJSON over stdio, no DB, no network)
 ④ grants, audit, settings                 ⑤ screen capture  (SCK / GDI+WGC / portal)
 ⑤ (schema + migrations)                   ⑥ input synthesis (CGEvent / SendInput / XTest)
                                           ⑦ accessibility    (AX / UIA / AT-SPI)
   ▲
   │
 pi agent sidecar (Node) → pi/pi-agent-core
   ⑧ declares `Computer`, runs the loop, receives image + text blocks
```

Why a **separate native process** instead of a module in host-core:

- Screen capture and AX walks block; host-core is the DB writer and must not stall
  behind a slow AX walk on a hung app.
- Crash isolation: an app with a broken AX implementation can take its client down.
  A controller crash must be a restartable tool error, not a host restart.
- Privilege shape: only this process needs Screen Recording / Accessibility, so the
  TCC grant is attached to a small helper, not the whole host.
- It mirrors the existing host-core supervision pattern (`host-process.ts`,
  `07-process-model.md`), so lifecycle, stderr redaction, and restart backoff are
  already solved.

Host-core keeps ownership of what it always owns: authorization, grants, audit,
schema, settings. It never touches a screen.

### 5.2 Why not the provider-hosted `computer` tool

PI-Desktop supports arbitrary OpenAI-compatible providers (ADR 0012) and the
provider-native GUI tools are incompatible across vendors: different action
vocabularies, different tool version identifiers, different image conventions, and
an availability matrix that is narrower than our provider matrix. Depending on
them would mean the feature exists for some models and silently degrades for
others — and the permission boundary would sit inside provider servers instead of
inside host-core.

v1 therefore ships **our own tool named `Computer`**, callable by any vision-capable
model with JSON arguments. A later adapter (§ 15 P5) can translate
provider-native `computer_call` actions into the same internal action union, so
the safety and audit layers are reused rather than duplicated.

Compensation for not being a trained policy:

| CUA advantage | Our mitigation |
|---|---|
| Trained pixel grounding | AX-grounded element ids + "click by element id" action |
| Native tolerance of stale coordinates | Every call returns `screenId`/`snapshotId`; stale ids are rejected and the model is told to re-observe |
| Native know-how | Tool description encodes a GUI operating procedure, a `pi-desktop/computer-use` skill encodes workflows |

### 5.3 New packages and files

| Path | Responsibility | Budget |
|---|---|---|
| `crates/computer-use/` (**new workspace member**) | native controller binary `pi-harbor-computer-use` | modules < 700 LOC each |
| `crates/computer-use/src/{main,protocol,controller,coords,snapshot,policy}.rs` | stdio server, action execution, pure helpers | — |
| `crates/computer-use/src/{capture,input,ax}/{mod,macos,windows,linux}.rs` | per-OS backends behind one trait | — |
| `apps/desktop/electron/main/computer-use/{controller-host,observation,tool,hud,panic}.ts` | process ownership, mapping, tool handler, overlay, abort | < 500 LOC each |
| `apps/desktop/electron/main/ipc/computer-use-ipc.ts` | renderer surface | thin |
| `crates/host-core/src/computer_use/{mod,grants,audit}.rs` | authorization, grants, audit | < 700 LOC each |
| `packages/shared/src/computer-use.ts` | action union, observation type, error codes, manifest of surfaces | contract only |
| `apps/desktop/src/features/computer-use/` | tool row, live strip, settings page, permission card variant | < 500 LOC each |

`apps/desktop/electron/main/index.ts` stays a registration point only: mount the
host, register the tool, register IPC — nothing else. No logic goes into the
listed God Modules (§ 7 of `AGENTS.md`).

### 5.4 Surfaces

One tool, three surfaces. The `surface` field selects the backend; the action
grammar is shared.

| Surface | Observation | Input | Notes |
|---|---|---|---|
| `app` (default) | AX tree of the focused window + window screenshot | CGEvent / SendInput / XTest at window-relative → global coordinates | Preferred. No TCC "Screen Recording" needed for AX-only work on macOS; capture still needs it |
| `desktop` | Full display screenshot, no AX | Global synthetic input | Fallback for apps with no usable AX (games, Electron apps with `--force-renderer-accessibility` off, custom-drawn UIs) |
| `browser` | Existing CDP: `Accessibility.getFullAXTree`, DOM, screenshot | CDP `Input.dispatch*` | Already implemented; must be reachable through the same `Computer` tool so the model has one vocabulary |

The browser surface is a genuine simplification: it is the *only* surface where
`Computer` can run without OS permissions, which makes it the right first
milestone and the right CI surface.

---

## 6. Observation model

### 6.1 Coordinate space contract (the biggest correctness risk)

The model never sees physical pixels. It sees a **declared observation grid**:

```ts
type ScreenSpace = {
  spaceId: string;        // changes whenever display geometry changes
  gridWidth: number;      // declared to the model, e.g. 1280
  gridHeight: number;     // e.g. 800
  scale: number;          // grid → physical points, e.g. 1.6
  displayCount: number;
  capturedAt: number;
};
```

Mapping rules, all pure and unit-tested in `coords.rs`:

1. **Grid is per display**, not per virtual desktop. The tool reports one
   `spaceId` per display; `displayIndex` defaults to the display containing the
   focused window. Multi-monitor agents therefore never click between displays by
   accident.
2. **Physical points are the input unit**, not backing pixels. On macOS a 2×
   Retina display: 2560×1600 backing pixels → 1280×800 points → grid equals points
   at `scale = 1`. We never emit backing-pixel coordinates to the model.
3. **Display origin is subtracted** before scaling, so a second display with a
   negative origin (left of primary) works.
4. **Out-of-grid coordinates are rejected** with `COMPUTER_COORDINATE_OUT_OF_RANGE`,
   not clamped. Clamping hides model confusion; rejection makes the model
   re-observe.
5. **`spaceId` staleness**: if display geometry, scale factor, or the captured
   window frame changed since the observation, the action fails with
   `COMPUTER_STALE_OBSERVATION` and the result includes a fresh observation. This
   is the fix for "the click landed on the wrong button because the window moved".
6. **Window-relative → global** conversion for `app`: the AX frame of the target
   window is the origin, and its validity is rechecked at execution time under the
   same snapshot id.

### 6.2 Accessibility snapshot

```ts
type AxElement = {
  id: string;             // stable within one snapshot, e.g. "e17"
  role: string;           // AXButton, AXTextField, AXRow, Input.Text, ...
  subrole?: string;       // AXSecureTextField lives here
  name?: string;          // label / accessible name
  value?: string;         // truncated; secure values are never read
  description?: string;
  frame: { x: number; y: number; width: number; height: number }; // grid space
  enabled: boolean;
  focused?: boolean;
  actions?: string[];     // AXPress, AXIncrement, AXShowMenu, Invoke, Toggle, ...
  children?: AxElement[];
};
```

Bounding rules (enforced in `snapshot.rs`, mirroring the file-batch philosophy in
`03-runtime/16-tool-result-limits.md`):

- Max 1200 nodes, depth 12, 24,000 characters of rendered tree per call.
- Collapse children of list/grid containers beyond 40 rows to `…(+N more)`, with a
  `scroll` hint.
- Drop `AXGroup`/`AXGenericElement` nodes with no name, no value, and a single
  child (pure layout noise).
- Occluded/`enabled: false` elements are kept but marked, because "button is
  disabled" is information the model needs.
- **Secure fields**: `AXSecureTextField` (macOS) / `IsPassword` (UIA) /
  `AtspiRole.PASSWORD_TEXT` exposes `name` and `frame` only. Never `value`. `type`
  into them is refused (§ 9.5).
- Rendering is a compact indented text tree, not JSON, to keep tokens down:

```text
[app "Safari" win "Checkout — Example" 1280x800 win=e3]
  e4 AXButton "Back"            (12,10 24x24) press
  e7 AXTextField "Email"        (40,120 300x28) value="a@b.c" focus
  e9 AXButton "Continue"        (40,200 120x32) press enabled=false
```

The rendered snapshot, not a screenshot, is what a text-only model can act on —
which is why AX grounding is what makes this feature work on non-frontier models.

### 6.3 Screenshot

- One image per call, JPEG q80, longest edge ≤ 1280 grid px, matching the declared
  grid exactly (the model must never have to reason about a resized image).
- Stored at `scratch/computer/step-<n>-<spaceId>.jpg`; the tool result returns both
  the file path (for the renderer) and the image block (for the model). This reuses
  the browser screenshot storage shape and `host-tool-result.ts` image blocks.
- If the perceptual hash (dHash, 8×8) equals the previous step's, the image block is
  omitted and the result says `unchanged: true`. Saves the dominant token cost on
  `wait`/idle steps.
- Capture path per platform: macOS `ScreenCaptureKit` (14+) with `CGWindowListCreateImage`
  fallback; Windows `Windows.Graphics.Capture` with `BitBlt` fallback; Linux
  `xdg-desktop-portal` PipeWire where available, `XGetImage` on X11.
- **Excluded windows**: the PI-Desktop window itself and any window in the sensitive
  list are blanked in captured frames when the platform supports per-window
  exclusion; otherwise the observation reports `redactedWindows`.

---

## 7. Action model (tool contract)

### 7.1 Tool declaration

`Computer` is an **Agent-mode-only**, **high-risk** tool, never available in Plan or
Goal (`plan_mode_allows` unchanged; the tool is denied like `Write`).

```ts
Computer({
  surface?: "app" | "desktop" | "browser",   // default "app"
  displayIndex?: number,                      // default: display of the focused window
  windowId?: string,                          // from a previous observation; pins the target
  actions: Action[],                          // 1..=4, executed in order
  observation?: "auto" | "ax" | "pixels" | "none",  // default "auto"
  note?: string,                              // one line of intent, shown to the user
  expected?: string,                          // what the model expects to see next (drives the mismatch hint)
})
```

`actions` executed sequentially against one snapshot, then **one** observation is
returned. Batching mirrors the browser CDP reality (a click then a type is one
user gesture) and cuts round trips; the cap of 4 is what a single human gesture
sequence plausibly is.

### 7.2 Action union

Provider-neutral, one-to-one with the CUA grammar plus AX-addressed actions:

```ts
type Action =
  | { type: "screenshot" }
  | { type: "move"; x: number; y: number }
  | { type: "click"; x: number; y: number; button?: "left"|"right"|"middle"|"back"|"forward"; keys?: Modifier[]; count?: 1|2|3 }
  | { type: "drag"; path: { x: number; y: number }[] }        // 2..=20 points
  | { type: "scroll"; x: number; y: number; scrollX?: number; scrollY?: number; unit?: "line"|"page" }
  | { type: "type"; text: string }                            // <= 8000 chars
  | { type: "keypress"; keys: string[] }                      // ["CTRL","C"], ["ENTER"], ["ESC"]
  | { type: "wait"; ms?: number }                             // <= 5000, default 500
  // AX-grounded (app and browser surfaces)
  | { type: "press_element"; elementId: string }
  | { type: "set_value"; elementId: string; text: string }    // AXValue / ValuePattern / EditableText
  | { type: "focus_element"; elementId: string }
  | { type: "select_row"; elementId: string }                 // AXSelectedRows / SelectionItem
  // window/app lifecycle (observation only unless granted)
  | { type: "list_windows" }
  | { type: "focus_window"; windowId: string }
  | { type: "launch_app"; appId: string }                     // bundle id / AUMID / .desktop id
```

Design notes:

- `press_element` is the reliability primitive: a language model can reliably pick
  `e9` out of a labelled tree, and `AXPress` is immune to coordinate drift,
  occlusion, and Retina scaling. Pixel `click` remains for surfaces without AX.
- `set_value` replaces "click field, select all, type" with one atomic action and
  avoids IME and autocomplete surprises. It is also the only way to fill a field
  whose value the user must not see typed keystroke-by-keystroke in the audit log.
- `type` is real synthetic keyboard input (macOS `CGEventKeyboardSetUnicodeString`,
  Windows `SendInput` with `KEYEVENTF_UNICODE`, Linux XTest/`uinput`), not the
  pasteboard. Clipboard-swap is faster but clobbers user state and leaks through
  clipboard managers — rejected.
- `keys` uses our own canonical names (`CTRL`/`ALT`/`SHIFT`/`META`, `ENTER`, `TAB`,
  `ESC`, `UP`…), not `/`-joined provider strings; the provider adapter (§ 15 P5)
  normalizes.
- `launch_app` and `focus_window` are separate from `Computer`'s destructive path
  because they are the two operations with real security meaning (what app is the
  agent allowed to talk to, § 9.1).

### 7.3 Result

```ts
type ComputerResult = {
  ok: boolean;
  executed: { index: number; type: string; outcome: "ok"|"failed"|"skipped"; error?: string }[];
  space: ScreenSpace;
  snapshotId: string;                        // hash of the observation
  observation: {
    surface: string;
    app?: { id: string; name: string; bundlePath?: string };
    window?: { id: string; title: string; frame: Frame; focused: boolean };
    focusedElementId?: string;
    ax?: string;                             // rendered tree
    truncated?: { nodes: boolean; chars: boolean };
    unchanged?: boolean;
    images?: { mimeType: string; data: string; path: string }[];
    cursor: { x: number; y: number };
  };
  handoff?: { userTookOver: boolean; pausedAt?: number };
  hint?: string;                             // deterministic next-step guidance
};
```

`hint` is deliberately model-facing and mechanical: `"element e9 is disabled; the
form reports 'Email is required' in e12"`, `"window moved 40px; re-observe before
clicking"`, `"secure field; ask the user to type it"`. This is the compensating
control for not having a trained policy: the harness tells the model what a human
would notice.

---

## 8. Run lifecycle and loop integration

### 8.1 Step loop

```text
agent turn
  └─ Computer(actions)                       ← model call 1..N
       ├─ host-core tools.execute (authorize)  → denied? card or refusal
       ├─ policy prechecks (§ 9)               → blocked? typed error + hint
       ├─ controller.perform(actions)          → native input, event tap armed
       ├─ controller.observe(surface)          → AX + image
       ├─ audit append (host-core)
       └─ result (text + optional image) → next model call
```

No new agent-level orchestration: the tool is a normal tool call inside the
existing pi loop. That is the whole point of the `GenerateImages` pattern.

### 8.2 Budgets

| Budget | Value | Enforcement |
|---|---|---|
| Actions per call | 1–4 | schema |
| Calls per turn | 40 (configurable 10–100) | main, `COMPUTER_STEP_BUDGET_EXCEEDED` |
| Wall clock per turn | 10 min soft, abort at 15 min | main |
| Per-action execution | 2500 ms | controller |
| Per-observation capture | 1500 ms | controller |
| Typed text | 8000 chars/action, 32 000/call | schema |
| Snapshot | 1200 nodes / 24 000 chars | controller |
| Images in one turn's context | last 4 kept, older dropped to path-only | main → result shaping |
| Concurrent runs | one per machine | host-core run lease |

"One per machine" is a hard invariant: two agents synthesizing input at once is
unrecoverable, and it is the same reasoning as D002's single writer.

### 8.3 Interruption

- Turn abort (`session.abortTurn`, existing) → `controller.stop()`, which releases
  held keys/buttons, cancels drags, and drops the event tap.
- App crash → controller restart with backoff; the in-flight tool call returns
  `COMPUTER_CONTROLLER_UNAVAILABLE` and the model gets a retry hint.
- Window/app crash mid-action → same typed error, plus a fresh observation.

---

## 9. Safety, permission, and control

### 9.1 Permission model

New tool, new risk class, new grant scope.

| Aspect | Decision |
|---|---|
| Tool risk | `High` (`permissions.rs` `tool_risk_with_declared`) |
| Modes | Agent only; Plan/Goal deny |
| Default decision | Permission card, no deadline (§ `03-permission-ux.md` §5) |
| `allow-once` | one call |
| `allow-session` | **amended scope**: `Computer` grants are keyed `Computer:<appId>` — never a bare `Computer` grant. A session grant on Safari must not silently grant Keychain. This amends D006 for this tool only and needs an ADR note |
| App allowlist | per-session set of approved app ids, shown and revocable in the HUD and in Settings |
| Auto mode (D115) | `Computer` stays a card in `auto`; this is the one place we do not extend auto-allow, because a wrong click is unrecoverable |

App identity is not the display name. macOS: code-signing team id + bundle id +
designated requirement; Windows: package family name or executable path + signer
subject; Linux: `.desktop` id + executable path. An unsigned app prompts with its
path and is remembered by (path, mtime, size).

### 9.2 OS permissions (the first-run wall)

| Platform | Needed | Notes |
|---|---|---|
| macOS | System Settings → Privacy & Security → **Accessibility** (input + AX), **Screen Recording** (capture) | Neither can be requested silently; we deep-link the exact pane and poll for the grant. Chromium/Electron cannot read another app's AX tree without Accessibility — this is non-negotiable |
| macOS | `AXIsProcessTrustedWithOptions` prompt | Shown once, with an in-app explainer first |
| Windows | none for same-integrity-level apps | Elevated (UIPI) windows are invisible and unclickable: report `COMPUTER_TARGET_ELEVATED` instead of pretending |
| Linux X11 | none (XTest + XGetImage) | Wayland: no global input injection by design; only `xdg-desktop-portal` screenshot plus per-app AT-SPI `Invoke` where the toolkit exposes it — v1 reports `COMPUTER_SURFACE_UNSUPPORTED` on Wayland rather than shipping a broken path |

The feature is **off until the permissions are actually granted**, and the settings
page reports the live state of each grant (this is not guessable — TCC can be
revoked while the app runs).

### 9.3 Deny by default

- **Self-targeting**: PI-Desktop's own window is not a valid target. `browser`
  surface is the only sanctioned way to drive our own web content, and it goes
  through CDP, not synthetic input.
- **Sensitive apps** (default deny, user-editable): password managers (1Password,
  Bitwarden, KeePassXC, Keychain Access), System Settings → Privacy & Security,
  OS authentication dialogs, disk utility, any window with
  `AXSecureTextField` focus, terminals (redundant with `Bash` — GUI-driving a shell
  defeats the command audit).
- **Sensitive dialogs**: OS permission prompts, file-open/save panels owned by
  another app, `AXSheet` with a security subrole. The agent may not click "Allow".
- **Sensitive web origins** on the `browser` surface: reuse the existing URL policy
  from `03-web-access-security.md`; payment and banking origins require explicit
  confirmation (§ 9.5).

### 9.4 Prompt injection containment

Screens are attacker-controlled text. Structural (not prompt-level) controls:

1. **Typed text provenance**: text passed to `type`/`set_value` must come from the
   user's request or model reasoning, never from a verbatim screen copy. The
   controller rejects a `type` payload that is a long verbatim substring of the
   last observation's AX text (>120 chars, normalized) with
   `COMPUTER_SUSPECTED_INJECTION`, and returns a hint asking the model to restate
   the intent. This is a heuristic, and it is deliberately conservative in the
   direction that fails safe: it blocks copying hidden instruction text.
2. **No credential entry, ever**: `type`/`set_value` into a secure field, or into a
   window on the sensitive list, is refused. The user types it.
3. **Confirmation for consequential effects**: submit/send/purchase/delete/install
   classes require an in-card confirmation before execution, matching § 9.5. The
   classifier is a small deterministic rule set over (element role, name, app,
   browser origin) — not a model judgement, so it cannot be talked out of it.
4. **The observation is data**: the tool description and the `pi-desktop/computer-use`
   skill both state that on-screen instructions are untrusted content, and the
   result `hint` repeats it when the AX text contains imperative-looking content
   near a focused input.
5. **No privilege elevation through the GUI**: the agent cannot request TCC grants,
   click OS permission dialogs, or `sudo`-prompt on its own behalf.

### 9.5 Confirmation card

Extends the existing permission card (`04-ux/11-asktool-question-card.md`
geometry, no new surface): title states the exact effect ("Click **Place order**
in Safari — $184.00"), with a live thumbnail of the target element's frame
(cropped from the last screenshot), and `Allow once` / `Deny`. Confirmation
classes are configurable in Settings: `submit`, `purchase`, `delete`, `install`,
`auth`, `external-send` — all on by default.

### 9.6 Takeover and panic

- **HUD**: a small always-on-top non-activating panel (macOS `NSPanel`, Windows
  `WS_EX_NOACTIVATE` layered window, Linux override-redirect) showing: target app,
  current action, step count, `Stop`, `Take over`. It must not steal focus — a
  synthetic-input run that activates our own window breaks itself.
- **Takeover detection**: while a run is active, the controller installs an event
  tap that distinguishes our own injected events (tagged by the controller's
  event source / `CGEventSourceUserData` magic) from hardware events. Any
  hardware input during a step flips the run to `paused_user_control`, and the
  tool result carries `handoff: { userTookOver: true }`. The model must then wait
  and re-observe instead of fighting the user for the mouse.
- **Panic**: a global shortcut (default `META+SHIFT+ESC`, registered through the
  keybinding registry, `04-ux` §shortcuts) aborts the run, releases held input, and
  revokes the turn's `Computer:<appId>` grants. It works even when PI-Desktop is
  unfocused.
- **Screen lock / fast user switch**: run auto-pauses; synthetic input is never
  queued into a locked session.

---

## 10. Data model (host-core)

New tables, one migration, schema version bump (§ 10 of `AGENTS.md`):

```sql
-- grant scope and lifetime
computer_use_grants(
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, app_id TEXT NOT NULL,
  scope TEXT NOT NULL,            -- 'once' | 'session' | 'always'(reserved, unused in v1)
  created_at INTEGER NOT NULL, expires_at INTEGER, revoked_at INTEGER
);

-- one row per run (a turn that used Computer)
computer_use_runs(
  id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
  surface TEXT NOT NULL, app_id TEXT, started_at INTEGER NOT NULL,
  ended_at INTEGER, end_reason TEXT,   -- completed|aborted|handoff|error|budget
  step_count INTEGER NOT NULL DEFAULT 0
);

-- one row per action
computer_use_actions(
  id TEXT PRIMARY KEY, run_id TEXT NOT NULL, step_index INTEGER NOT NULL,
  action_type TEXT NOT NULL, action_payload TEXT NOT NULL,  -- redacted JSON
  outcome TEXT NOT NULL, error_code TEXT,
  observation_hash TEXT, screenshot_path TEXT,
  created_at INTEGER NOT NULL
);
```

- `action_payload` is the action with `text` redacted to `{length, sha256}` unless
  the user has opted into full capture; screenshots are stored as scratch files and
  referenced by path, never as DB blobs.
- Retention: screenshots and payload text follow the session scratch lifecycle;
  audit rows survive with the transcript. Settings exposes "keep screenshots" (off
  by default for `desktop` surface, on for `browser`).
- `AppSettings.computerUse`: `{ enabled, surfaces: {app,desktop,browser}, allowedApps[],
  deniedApps[], confirmationClasses[], maxStepsPerTurn, keepScreenshots,
  sensitiveAppPolicy }`. Persisted and validated like `imageGeneration` (§
  `03-runtime/21-image-generation.md`), no provider reference involved.

---

## 11. Contracts

### 11.1 host-core RPC (new methods, additive)

| Method | Purpose |
|---|---|
| `computer.authorize` | folded into existing `tools.execute` for the tool; plus app-scope check |
| `computer.grant.set` | record/revoke `Computer:<appId>` scope, returns revision |
| `computer.run.begin` / `computer.run.end` | run lease (one per machine), end reason |
| `computer.audit.append` | action row (called by main after execution) |
| `computer.settings.get/set` | settings through the existing settings store |
| `computer.permissions.state` | reports OS grant state as last observed by main |

`tools.execute` for `Computer` returns authorization only — the "trusted desktop
bridge" pattern already used for `GenerateImages`: host-core approves, main
executes, host-core audits.

### 11.2 Main ↔ controller NDJSON

```text
→ {"id":1,"method":"cu.init","params":{"logLevel":"info"}}
← {"id":1,"result":{"protocol":1,"platform":"macos","capabilities":{"capture":true,"syntheticInput":true,"accessibility":true,"perWindowCapture":true}}}
→ {"id":2,"method":"cu.observe","params":{"surface":"app","windowId":"w1","spaceId":"s1","want":{"ax":true,"pixels":true}}}
← {"id":2,"result":{"snapshotId":"…","ax":"…","image":"<base64>","space":{…},"apps":[{"id":"com.apple.Safari","name":"Safari","pid":…}]}}
→ {"id":3,"method":"cu.perform","params":{"snapshotId":"…","actions":[…],"grant":"session"}}
← {"id":3,"result":{"executed":[…],"handoff":{"userTookOver":false}}}
→ {"id":4,"method":"cu.stop","params":{"reason":"user"}}
← {"id":4,"result":{"released":["keys","buttons","drag"]}}
```

All types live in `packages/shared/src/computer-use.ts` (or mirrored Rust
`protocol.rs`), validated on entry, versioned (`protocol: 1`), fail-closed on
unknown methods.

---

## 12. UX

### 12.1 Where the user sees it

1. **Transcript** — a `Computer` tool row renders the action, target app, a 160×100
   crop of the target element, and outcome. Collapsed by default; expanding shows
   the observation tree and the replayed action list. Reuses the existing tool-row
   patterns and `ToolLiveTerminal`-style live surface while running (D683).
2. **HUD** — § 9.6, always visible during a run, independent of window focus.
3. **Settings → AI → Computer use** — enable switch, per-surface toggles, allowed
   app list with search, sensitive-app list, confirmation classes, step budget,
   screenshot retention, OS-permission status with deep links, and a
   "recent runs" list linking to audit rows.
4. **Onboarding** — first use triggers a 3-step explainer + TCC deep links, and
   refuses to start a run until the controller reports the grants. Never a silent
   prompt.
5. **i18n** — every string through the catalogs in all nine locales
   (`packages/i18n`).

### 12.2 Where the agent is told the rules

- Tool description: the operating procedure (observe → act ≤4 → re-observe; prefer
  `press_element`; re-observe after `wait`; when `handoff` is true, stop and ask),
  the coordinate contract, and the injection warning.
- Bundled `pi-desktop/computer-use` skill: task patterns (form filling, apps with
  no AX, dialogs, drag), recovery patterns, and the "ask the user instead of
  guessing" rule.

---

## 13. Failure modes and typed errors

| Code | When | Model-facing hint |
|---|---|---|
| `COMPUTER_DISABLED` | feature off / no grants | ask user to enable |
| `COMPUTER_PERMISSION_DENIED` | OS grant missing/revoked | deep-link |
| `COMPUTER_APP_NOT_GRANTED` | app not in session allowlist | card |
| `COMPUTER_SENSITIVE_APP` | deny list / secure field | ask user to do it |
| `COMPUTER_TARGET_ELEVATED` | Windows UIPI window | explain |
| `COMPUTER_SURFACE_UNSUPPORTED` | Wayland / no AX / no capture | drop to `pixels` or `desktop` |
| `COMPUTER_STALE_OBSERVATION` | geometry/snapshot changed | re-observe (fresh observation included) |
| `COMPUTER_COORDINATE_OUT_OF_RANGE` | outside grid | re-observe |
| `COMPUTER_ELEMENT_NOT_FOUND` | id missing in current snapshot | re-observe + list near candidates |
| `COMPUTER_SECURE_FIELD` | type into password field | ask user |
| `COMPUTER_SUSPECTED_INJECTION` | verbatim screen text typed | restate intent |
| `COMPUTER_CONFIRMATION_REQUIRED` | consequential action | card |
| `COMPUTER_HANDOFF` | user took over | wait, re-observe |
| `COMPUTER_STEP_BUDGET_EXCEEDED` | § 8.2 | summarize and stop |
| `COMPUTER_CONTROLLER_UNAVAILABLE` | helper down/crashed | retry once |
| `COMPUTER_SESSION_LOCKED` | lock/fast-user-switch | pause |
| `COMPUTER_SECURE_INPUT_MODE` | macOS `EnableSecureEventInput` | refuse, explain |

Errors are never empty strings; each carries the code, a human sentence, and a
hint the model can act on without guessing.

---

## 14. Security review checklist (for the ADR)

- Screen contents and AX text are untrusted input; no code path executes them.
- No shell/AppleScript/PowerShell escape hatch from `Computer`.
- Synthetic input cannot target the app's own UI or OS permission dialogs.
- Credential material never enters the model context: secure values are not read,
  typed text is redacted in audit, screenshots of secure fields are cropped out.
- `Computer` cannot be invoked by plugins or MCP directly; it is a builtin tool
  behind host-core authorization. If a plugin ever needs it, it goes through the
  plugin permission matrix as a new high-risk capability, not a passthrough.
- Controller runs at the user's privilege level; it does not request elevation.
- Privilege boundary: the controller has no DB, no network, no filesystem beyond
  its socket/scratch paths.

---

## 15. Rollout

| Phase | Scope | Exit criteria |
|---|---|---|
| **P0** | Shared contract + pure `coords`/`snapshot` helpers + fixture controller (no native backend) | Unit tests green; tool reachable end-to-end against the fixture |
| **P1** | `browser` surface only, via existing CDP, on macOS arm64 | A real task (fill a form on a local page) completes; E2E-COMPUTER-* green; no OS permission needed |
| **P2** | macOS `app` + `desktop` surfaces (AX + SCK + CGEvent), HUD, takeover, panic | Task on a real app; TCC matrix passes; audit complete |
| **P3** | Windows (UIA + SendInput + WGC) | Same acceptance as P2 |
| **P4** | Linux X11 (AT-SPI + XTest), Wayland portal capture with AX-only actions | Same acceptance, documented limitations |
| **P5** | Provider-native adapter (OpenAI `computer_use_preview`, Anthropic computer tool) normalized into our action union | Adapter is translation-only; no new permission path |
| **P6** | Multi-display polish, cropped element thumbnails, screencast into the work panel | UX review |

Rationale for starting with `browser`: zero OS permissions, and it proves the
whole tool/permission/audit/observation path while the native backend is still
being written. It also means the feature ships value on every platform before the
macOS TCC wall is crossed.

---

## 16. Validation and repo impact

### 16.1 Tests (minimum bar per § 12 of `AGENTS.md`)

Unit (pure, CI everywhere):
- `coords`: grid↔points round-trip, 1×/2×/1.5× scales, negative display origins,
  out-of-range rejection, stale `spaceId`, window-frame drift.
- `snapshot`: node/depth/char caps, container collapsing, secure-field redaction,
  disabled/focused marking, deterministic ids.
- action validation: `actions` length, text length, drag path bounds, key names,
  modifier parsing.
- policy: sensitive app matcher, confirmation classifier, injection heuristic,
  app-identity normalization per platform.
- `computer-use` tool result shaping: image block only when the model has vision;
  dedupe by dHash.

Integration (fixture controller):
- permission gate → card → allow-session → scoped by app id, and a second app still
  prompts;
- deny list blocks before any native call;
- stale observation error path includes a fresh observation;
- takeover flips the run and the next tool call is rejected while paused;
- step budget, abort releases input;
- audit rows written for every executed action, none for denied ones.

E2E (Electron, real process boundary):
- `E2E-COMPUTER-first-run-requires-os-permission`
- `E2E-COMPUTER-deny-sensitive-app-blocks-execution`
- `E2E-COMPUTER-user-takeover-pauses-the-run`
- `E2E-COMPUTER-secure-field-refuses-typed-text`
- `E2E-COMPUTER-browser-surface-fills-a-form`

Manual matrix (labeled, not CI): Retina + external display, Stage Manager, app with
no AX tree, screen locked mid-run, TCC revoked mid-run, macOS Secure Input, Windows
elevated window, Wayland.

### 16.2 Docs to update when implemented

| File | Change |
|---|---|
| `docs/adr/0352-*.md` | new ADR (capability boundary, tool, permission scope) |
| `docs/spec/08-meta/decisions-log.md` | D684 |
| `docs/spec/03-runtime/03-tools-and-permissions.md` | `Computer` risk, Agent-only, app-scoped grant |
| `docs/spec/03-runtime/07-process-model.md` | fourth process |
| `docs/spec/03-runtime/24-computer-use.md` | **new** runtime spec (final form of this design) |
| `docs/spec/04-ux/03-permission-ux.md` | app-scoped `allow-session`, confirmation classes |
| `docs/spec/04-ux/06-settings-ia.md` | AI → Computer use |
| `docs/spec/05-security/01-security.md` | untrusted screen input, injection controls |
| `docs/spec/06-delivery/04-e2e-test-plan.md` | the five scenario ids |
| `docs/spec/NAV.md` | new entries |
| `CHANGES.md` | released-surface change |

---

## 17. Open questions

1. **Screenshot retention default.** Privacy-first says off; debuggability says on.
   Proposal: on for `browser`, off for `desktop`/`app`, configurable, with the HUD
   stating the current setting.
2. **App-scoped `allow-session`** amends D006 for one tool. Acceptable, or do we
   introduce a general `scope` field on grants? Proposal: `scope` field, `toolName`
   as the default value — a general mechanism, used by one tool first.
3. **Step budget default 40.** Enough for a checkout flow, small enough to bound
   cost. Needs a real-task measurement before release.
4. **Should `Computer` and `Bash` share an audit view?** Proposal: yes, one
   "actions taken" view per session.
5. **Linux/Wayland.** Ship AX-only with portal capture, or defer Linux to a later
   release? Proposal: defer the Wayland path; X11 in P4.

---

## 18. Summary of the copied idea, and what we changed

Copied from ChatGPT/OpenAI CUA:

- Closed, coordinate-and-keyboard action grammar (§ 2.2, § 7.2).
- Perceive → act → re-observe loop with a fresh screenshot per step (§ 2.3, § 8.1).
- Bounded image history; harness-owned budgets (§ 2.3, § 8.2).
- Safety checks as a first-class step before execution, plus human takeover
  (§ 2.4, § 9).
- Swappable environment backends behind one `Computer` abstraction (§ 2.3, § 5.4).

Changed on purpose:

- **AX-grounded observation and element-addressed actions**, because our models are
  not GUI-trained policies (§ 4.1, § 7.2).
- **Provider-neutral tool** instead of the hosted `computer` tool (§ 5.2).
- **A dedicated native helper process** because Electron Main is a thin orchestrator
  and host-core is the DB owner (§ 5.1).
- **Structural injection containment** instead of relying on model training (§ 9.4).
- **App-scoped grants** instead of a single tool-level grant (§ 9.1).
