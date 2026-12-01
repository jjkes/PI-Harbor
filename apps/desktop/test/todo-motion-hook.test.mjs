import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

/*
 * `useTodoTransitions` across renders that commit (ADR 0355).
 *
 * A static render is always a first mount, so it cannot show what the hook
 * remembers from one render to the next. This drives the production hook with a
 * one-component stand-in for React's hook slots: refs and memo results persist
 * across renders, and effects run only after a render commits. Only those React
 * primitives are substituted; the hook and the transition rules are real.
 */

function hookSlots() {
  const slots = [];
  let cursor = 0;
  let pending = [];
  const sameDeps = (previous, next) =>
    previous !== undefined &&
    previous.length === next.length &&
    previous.every((dep, index) => Object.is(dep, next[index]));
  return {
    useRef(initial) {
      const index = cursor++;
      slots[index] ??= { current: initial };
      return slots[index];
    },
    useMemo(compute, deps) {
      const index = cursor++;
      if (sameDeps(slots[index]?.deps, deps)) return slots[index].value;
      const value = compute();
      slots[index] = { value, deps };
      return value;
    },
    useEffect(run, deps) {
      pending.push({ index: cursor++, run, deps });
    },
    /** Render once and commit: effects whose dependencies changed run after it. */
    commit(component) {
      cursor = 0;
      pending = [];
      const result = component();
      for (const effect of pending) {
        if (sameDeps(slots[effect.index]?.deps, effect.deps)) continue;
        slots[effect.index] = { deps: effect.deps };
        effect.run();
      }
      return result;
    },
  };
}

async function loadTransitions() {
  const slots = hookSlots();
  globalThis.__todoMotionHooks = slots;
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    plugins: [
      {
        name: "todo-motion-hook-slots",
        enforce: "pre",
        transform(source, id) {
          if (!id.endsWith("/useTodoMotion.ts")) return undefined;
          const substituted = source.replace(
            'import { useEffect, useMemo, useRef } from "react";',
            "const { useEffect, useMemo, useRef } = globalThis.__todoMotionHooks;",
          );
          if (substituted === source) {
            throw new Error("useTodoMotion.ts no longer imports its React hooks as this test expects");
          }
          return substituted;
        },
      },
    ],
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const { useTodoTransitions } = await server.ssrLoadModule("/src/features/chat/todos/useTodoMotion.ts");
  return {
    paint(sessionId, snapshot, listVisible) {
      const marks = slots.commit(() => useTodoTransitions(sessionId, snapshot, listVisible));
      return { rows: [...marks.rows], current: marks.current };
    },
    async close() {
      delete globalThis.__todoMotionHooks;
      await server.close();
    },
  };
}

const todo = (content, status) => ({ content, status, priority: "medium" });

test("a newer revision plays once, and hiding or a session round trip never replays it", async () => {
  const hook = await loadTransitions();
  try {
    const first = { revision: 1, todos: [todo("map the dock", "in_progress"), todo("wire the hook", "pending")] };
    const second = { revision: 2, todos: [todo("map the dock", "completed"), todo("wire the hook", "in_progress")] };

    // The first committed snapshot of a session is its baseline.
    assert.deepEqual(hook.paint("a", first, true), { rows: [], current: false });
    // A newer revision marks the rows it moved and the new current step...
    assert.deepEqual(hook.paint("a", second, true), { rows: [0, 1], current: true });
    // ...and a re-render of the same revision keeps those marks.
    assert.deepEqual(hook.paint("a", second, true), { rows: [0, 1], current: true });
    // Hiding the list drops the row marks, and showing it again replays none.
    // The header line stays mounted, so its kept mark does not replay either.
    assert.deepEqual(hook.paint("a", second, false), { rows: [], current: true });
    assert.deepEqual(hook.paint("a", second, true), { rows: [], current: true });
    // Passing through a session with no checklist and coming back is a
    // baseline: the user already saw these entrances.
    assert.deepEqual(hook.paint("b", undefined, true), { rows: [], current: false });
    assert.deepEqual(hook.paint("a", second, true), { rows: [], current: false });
  } finally {
    await hook.close();
  }
});
