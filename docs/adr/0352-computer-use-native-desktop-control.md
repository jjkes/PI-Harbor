# ADR 0352: Native desktop control as a host capability (`Computer`)

- Status: Accepted for implementation (P0 and the macOS backend complete; Windows and Linux open)
- Date: 2026-12-01
- Deciders: PI-Desktop maintainers
- Related: ADR 0001, ADR 0010, ADR 0012, ADR 0052, ADR 0053, ADR 0057, ADR 0211
- Design: [`docs/superpowers/specs/2026-11-30-computer-use-design.md`](../superpowers/specs/2026-11-30-computer-use-design.md)

## Context

The desktop had no way to act on the machine it runs on. Everything the agent could
do went through files, a shell, or one embedded Chromium guest. A class of task —
driving an app that only has a GUI, filling a form in a native window, reading an
error dialog — had no path at all, and the product's own positioning ("an agent
desktop") implied one.

OpenAI's Computer-Using Agent establishes the shape of the feature: a closed
action grammar over pixels (`click`, `type`, `keypress`, `scroll`, `drag`,
`wait`, `screenshot`), a loop that returns a fresh screenshot after every action,
bounded image history, and a safety layer that asks before consequential effects
and lets the human take the machine back. It also establishes what we cannot
copy: the model itself is an RL-trained GUI policy. Our runtime serves arbitrary
providers, so the design has to make ordinary vision models competent instead.

Three constraints decide the architecture:

1. `AGENTS.md` freezes the process model and makes host-core the owner of
   persistence and authoritative host/native state; Electron main is a thin
   orchestrator.
2. Screen capture, accessibility walks, and synthetic input block. Host-core is
   the single database writer and must not stall behind a hung application.
3. Only a small helper needs Screen Recording and Accessibility grants on macOS;
   the grants should not be attached to the whole app or the host.

## Decision

1. **A separate native helper process**, `pi-harbor-computer-use`, owns capture,
   accessibility, and synthetic input. It speaks line-delimited JSON over stdio,
   holds no database and no network, and is supervised by Electron main like the
   existing sidecars. `crates/computer-use` holds the protocol, the coordinate
   mapper, the snapshot bounds, the action policy, and the backend trait; a
   platform backend is added behind that trait later.
2. **One builtin tool, `Computer`**, with a closed action vocabulary. It is
   high risk, Agent-mode only, and authorized by host-core before main executes
   it — the `GenerateImages` bridge pattern. Plan and Goal deny it outright; there
   is no per-action carve-out because every action can change the machine.
3. **Provider-neutral by construction.** We do not use a vendor's hosted
   `computer` tool: action vocabularies, version identifiers, and availability
   differ per provider, and the permission boundary would move into provider
   servers. A translation adapter can be added later without a second policy
   implementation.
4. **Grounding is accessibility-first.** The observation is a bounded
   accessibility tree with stable `eN` ids plus a screenshot; `press_element` and
   `set_value` address elements by id. Pixel coordinates remain for surfaces with
   no usable tree. This is a deliberate divergence from CUA, which sees only
   pixels, and it is what makes the feature usable with non-frontier models.
5. **The coordinate contract is explicit.** The model acts in a declared grid;
   the helper maps to physical points (not backing pixels), subtracts the display
   origin, rejects out-of-grid coordinates instead of clamping them, and rejects
   an action whose snapshot is stale.
6. **The controller must never impersonate the desktop.** A build without a
   platform backend reports `COMPUTER_DISABLED`. The deterministic fixture desk
   only runs when `PI_DESKTOP_COMPUTER_USE_FIXTURE=1` is set, so no packaged build
   can present a fake desktop as the user's desktop.

## Consequences

- The feature has a real process boundary from its first day: a helper crash is a
  retryable tool error, not a host restart, and the TCC grants attach to a small
  binary.
- Adding a platform backend does not change the tool contract, the permission
  model, or the audit shape; it implements the `Backend` trait.
- Until a backend exists, `Computer` is declared but refuses every call. The tool
  costs one declaration in Agent mode and nothing in Plan/Goal.
- One controller per machine is a hard invariant: two agents synthesizing input at
  once is unrecoverable. `ComputerController` serializes calls and `cu.perform` is
  the only writer.
- The safety layer is split: host-core decides *whether* the tool may run at all,
  and the Rust controller decides *what* an action may touch (sensitive apps,
  secure fields, confirmation classes). Putting the second half in TypeScript
  would duplicate it per surface.

## Alternatives considered

- **A native Node addon inside Electron main.** Rejected: capture and AX walks
  block the main process, and a crash in the addon takes the app with it.
- **Driving the embedded browser through `Computer` only.** Rejected: the browser
  guest has a first-class CDP surface (ADR 0353), which is strictly better for
  web pages; `Computer`'s browser surface is a fallback for canvas-only UI.
- **Using the vendor-hosted `computer` tool.** Rejected per Decision 3.
- **Pixel-only observation.** Rejected: without a trained policy, a text tree is
  both cheaper and far more reliable than coordinates for our models.
