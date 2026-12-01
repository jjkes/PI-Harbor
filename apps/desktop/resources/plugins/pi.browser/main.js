/**
 * Browser — bundled first-party plugin (ADR 0170, ADR 0353).
 *
 * The view is chrome only. The guest page, the debugger, and the agent-facing
 * `Browser` tool are host-owned: the tool itself is builtin as of ADR 0353 D1 so
 * that every call passes the host-core permission gate and is audited. This
 * plugin therefore registers no agent tool; it contributes the toolbar, the
 * tab strip, and the element picker over the public `pi.browser.*` API, which is
 * still gated by `browser.cdp`.
 */

export async function onLoad() {
  // Chrome-only plugin: no agent capability is registered here anymore.
}

export async function onUnload() {
  // Nothing to release. Any in-flight host-side page is owned by BrowserHost,
  // which closes it with the session.
}
