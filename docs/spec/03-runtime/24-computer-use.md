# 24. Computer Use

> Decision: [ADR 0352](../../adr/0352-computer-use-native-desktop-control.md)
> Design: [computer-use design](../../superpowers/specs/2026-11-30-computer-use-design.md)
> Status: P0 implemented (contract, policy, fixture, Electron controller client,
> tool) and the **macOS backend** implemented: TCC probes, window enumeration, a
> bounded accessibility walk, CGEvent input, and window capture. Windows and Linux
> have no backend yet; those builds report `COMPUTER_DISABLED`.

## 1. Tool

`Computer` is a builtin, Agent-mode-only, high-risk tool. Plan and Goal deny it
before a permission card (`03-tools-and-permissions.md`).

```text
Computer({ actions[1..4], surface?, displayIndex?, windowId?, observation? })
```

Closed action vocabulary: `screenshot`, `move`, `click`, `drag`, `scroll`, `type`,
`keypress`, `wait`, `press_element`, `set_value`, `focus_element`, `select_row`,
`list_windows`, `focus_window`, `launch_app`. There is no shell, AppleScript, or
arbitrary-invocation escape hatch. A batch is executed in order and answered with
one observation.

Argument validation happens in main before the controller is touched: an empty
batch, more than four actions, an unknown `type`, or a cancelled turn is rejected
with `COMPUTER_ACTION_BLOCKED`.

## 2. Process model

```text
pi sidecar → main → host-core tools.execute (authorization, high risk)
                        ↓
                  ComputerController (NDJSON, serialized)
                        ↓
                  pi-harbor-computer-use   ← one process per app run
                        ↓
                  platform backend (not implemented)
```

- `crates/computer-use` owns the protocol (version 1), the coordinate mapper, the
  accessibility snapshot bounds, the action policy, and the `Backend` trait.
- The helper holds no database and no network. It is spawned by main and
  supervised like the other sidecars; a crash or a timed-out call replaces it and
  fails the in-flight call with `COMPUTER_CONTROLLER_UNAVAILABLE`.
- Calls are serialized: only one request is on the wire at a time, because only one
  set of synthetic events can be in flight.
- Binary resolution, in order: `<resources>/computer-use/pi-harbor-computer-use`,
  `target/release`, `target/debug` (development). A missing binary is not an
  error at startup; the tool reports `COMPUTER_DISABLED`.
- macOS: `PI_HARBOR_COMPUTER_USE_BACKEND=fixture` forces the fixture desk;
  otherwise the macOS backend runs. No Apple crate is used — the frameworks are
  declared by hand (`extern "C"`), and every unsafe call is wrapped in a safe
  type.

## 3. Observation and coordinates

The model acts in a declared grid (`spaceId`, `gridWidth`, `gridHeight`, `scale`,
`displayCount`). The helper maps grid coordinates to physical points, subtracts
the display origin, and rejects out-of-grid coordinates instead of clamping them.
A snapshot id that no longer matches the current observation fails with
`COMPUTER_STALE_OBSERVATION`.

The accessibility tree is bounded at the source: 1200 nodes, depth 12, 24 000
characters, list containers collapsed past 40 rows, layout-only nodes dropped,
secure fields rendered without a value. Element ids (`eN`) are valid only for the
observation that produced them.

## 4. Policy ownership

- **host-core** decides whether the tool may run at all: mode, risk, permission
  card, session grant.
- **The Rust controller** decides what an individual action may touch: sensitive
  applications, secure fields, confirmation classes (submit, purchase, delete,
  install, auth, external send), and the verbatim-page-copy injection heuristic.
  Keeping this in one place means the Electron surface cannot drift from the
  native one.

## 5. macOS grants

| Probe | Effect when false |
|---|---|
| `AXIsProcessTrusted()` | `accessibility` and `syntheticInput` are false; observe, perform, and input actions return `COMPUTER_PERMISSION_DENIED` with the pane to open |
| `CGPreflightScreenCaptureAccess()` | `capture`/`perWindowCapture` are false; observations carry no image and `screenshot` fails per action |
| `IsSecureEventInputEnabled()` | `type`/`keypress` return `COMPUTER_SECURE_INPUT_MODE` |
| no window-server session | `COMPUTER_SURFACE_UNSUPPORTED` |

TCC attributes the grant to the **responsible application**, not to the bare
helper binary: when PI-Desktop spawns the helper, the grant belongs to PI-Desktop
(and, for an unsigned ad-hoc helper, always does). A helper signed with a real
identity can be listed on its own. The screen-capture grant is only picked up by
a fresh process; the accessibility probe re-runs on every observation.

## 6. Capability gating

| Situation | Result |
|---|---|
| No helper in the build | `COMPUTER_DISABLED` |
| Helper reports `platform: "fixture"` and the build did not opt in | `COMPUTER_DISABLED` |
| `PI_DESKTOP_COMPUTER_USE_FIXTURE=1` and the fixture helper is present | the deterministic fixture desk runs (tests and E2E only) |

No packaged build can present a fake desktop as the user's desktop.

## 7. Audit

Every batch that reaches the controller leaves one record through host-core's
`audit.append` (kind `agent.computer`): surface, `perform`, outcome, error code,
and the number of actions in the batch. Coordinates, typed text, and element ids
stay out of the payload. The write is best effort.

## 8. Errors

`COMPUTER_DISABLED`, `COMPUTER_PERMISSION_DENIED`, `COMPUTER_APP_NOT_GRANTED`,
`COMPUTER_SENSITIVE_APP`, `COMPUTER_TARGET_ELEVATED`, `COMPUTER_SURFACE_UNSUPPORTED`,
`COMPUTER_STALE_OBSERVATION`, `COMPUTER_COORDINATE_OUT_OF_RANGE`,
`COMPUTER_ELEMENT_NOT_FOUND`, `COMPUTER_SECURE_FIELD`, `COMPUTER_SUSPECTED_INJECTION`,
`COMPUTER_CONFIRMATION_REQUIRED`, `COMPUTER_HANDOFF`, `COMPUTER_STEP_BUDGET_EXCEEDED`,
`COMPUTER_CONTROLLER_UNAVAILABLE`, `COMPUTER_SESSION_LOCKED`,
`COMPUTER_SECURE_INPUT_MODE`, plus `COMPUTER_ACTION_BLOCKED` for argument
validation in main. Every error carries a human sentence and, where the controller
knows one, a hint the model can act on.
