# Pi 1.10.0 adoption

PI-Harbor Desktop embeds [Pi 1.10.0](https://github.com/earendil-works/pi/releases/tag/v1.10.0)
in place of 1.5.0. The standalone `pi` CLI is a separate installation. No
migration is needed for Desktop's SQLite history or native Pi v3 JSONL files.

## Dependency and patch boundary

Agent Runtime pins `pi-agent-core`, `pi-ai` and `pi-coding-agent`. Desktop
pins `pi-ai` and `pi-mcp`. These and the transitive `pi-codemode`, `pi-schema`,
`pi-telemetry` and `pi-tui` packages use the same exact release. Keep Runtime's
`undici` aligned with `pi-coding-agent` at 8.12.4 to avoid shipping two copies.
The regenerated pnpm lock also records the existing `apps/pi-host` dependency
on the workspace `relay-client` package.

- `pi-agent-core` forwards hosted search updates and local request errors.
  When a batch is cancelled, Pi records results for calls that did not start.
- `pi-ai` preserves hosted search streaming, citations, replay and validation,
  model-aware estimation, local error classification, Fast mode, reasoning
  replay and Anthropic OAuth error handling. Use upstream's thread preparation,
  strict tool conversion and output margin calculation. The upstream DeepSeek
  catalog now supports in-place prompt updates on Flash and a merged leading
  prompt on V4 Pro. The patch no longer replaces the catalog.
- `pi-coding-agent` keeps model-aware compaction, hosted search serialization
  and text fallback for unprocessable tool images. Native sessions still use
  the SDK's identity and respect the legacy attribution opt-out. Install
  telemetry is not restored. The default for `cacheWarming` remains `streaming`;
  explicit global `idle`, `streaming` and `off` choices take precedence without
  a settings rewrite.

## Desktop adapters

OpenRouter models declaring `openrouter-images` use `/images`; models declaring
`openrouter-chat-images` and legacy untyped OpenRouter bindings use
`/chat/completions`. OAuth still requires an authorized image operation. No
billable retry or cross-adapter fallback is added. The Qwen China individual
plan ID maps to the existing China preset without rewriting saved endpoints.
Custom Responses gateways retain `session_id` and `x-session-affinity` alongside
Pi's `session-id`. Explicit legacy header values win.

Desktop keeps its own permission checks, retry budgets, model selection,
trusted-extension compatibility surface and Host-owned persistence. See the
[dependency boundary](../spec/02-architecture/06-pi-runtime-dependency-boundary.md).

## Validation and rollback

Use `pnpm install --frozen-lockfile`, `pnpm check:pi-dependencies`,
`pnpm check:pi-patches` and `node --test scripts/pi-patch-hash.test.mjs`.
Run the Runtime tests, Desktop version and bundle tests, and the offline
[E2E-PI-1100 scenario](../spec/06-delivery/04-e2e-test-plan.md#e2e-pi-1100-kernel-upgrade).
The working tree on `39600af2170a173816e9b93541bbbb11fd8c74d4` was exercised
on macOS arm64 with Node 26.10.0 and pnpm 12.8.1. Offline hosted search (10),
fixed tool declarations (4) and trusted extensions (57) passed with isolated
fixtures. No live provider was required.

Roll back the manifests, workspace mappings, lockfile, three package patches,
version checks and adapter changes together. Do not mix release groups or
modify user settings or session files during rollback.
