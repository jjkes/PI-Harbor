import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-harbor/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

/*
 * The checklist's run-gated motion (ADR 0352), rendered through the real
 * container, store and locale; only the background-task registry is stubbed,
 * as in the container's other render tests.
 *
 * The working step spins once while the session's agent turn runs: in the
 * header while the list is closed, in its row while the list is open. Once
 * the turn ends, or in a Plan or Goal turn that cannot write the checklist,
 * nothing moves and the step reads as not running.
 */

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const HOOK = fileURLToPath(new URL("./helpers/background-tasks-hook.stub.ts", import.meta.url));
const SESSION = "session-todo-live";

const todos = [
  { content: "map the dock", status: "completed", priority: "medium" },
  { content: "gate the spinner", status: "in_progress", priority: "high" },
  { content: "write the ADR", status: "pending", priority: "low" },
];

async function withRender(run) {
  const server = await createServer({
    root: ROOT,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [
      {
        // The registry read is the container's data source; stub it only.
        name: "background-tasks-hook-stub",
        enforce: "pre",
        resolveId(source) {
          return source.endsWith("background-tasks/useBackgroundTasks") ? HOOK : null;
        },
      },
    ],
  });
  try {
    const { TaskDock } = await server.ssrLoadModule("/src/components/TaskDock.tsx");
    const { TodoPanel } = await server.ssrLoadModule("/src/components/TodoDock.tsx");
    const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
    const i18n = createInstance();
    // The app interpolates without HTML escaping (src/main.tsx).
    await i18n.init({
      lng: "en",
      resources: { en: { translation: catalogs.en } },
      interpolation: { escapeValue: false },
    });
    const wrap = (element) =>
      renderToStaticMarkup(createElement(I18nextProvider, { i18n }, element));
    // The container renders collapsed until it restores a saved view, so a
    // static render shows the collapsed header; the open list is TodoPanel.
    const dock = ({ running = false, mode = "agent", updatedAt = Date.now() } = {}) => {
      Object.assign(useAppStore.getInitialState(), {
        sessionTodos: { [SESSION]: { sessionId: SESSION, revision: 2, updatedAt, todos } },
        runningSessions: running ? { [SESSION]: true } : {},
        sessions: [{ id: SESSION, mode }],
      });
      return wrap(createElement(TaskDock, { sessionId: SESSION }));
    };
    const panel = (props) =>
      wrap(createElement(TodoPanel, { todos, listId: "todo-live-list", ...props }));
    await run({ dock, panel });
  } finally {
    await server.close();
  }
}

test("a running agent turn spins the working step once, in the collapsed header", async () => {
  await withRender(({ dock }) => {
    const html = dock({ running: true });
    assert.equal((html.match(/class="todo-spinner"/g) ?? []).length, 1, "one spinner at a time");
    assert.match(
      html,
      /<span class="dock-header-symbol" aria-hidden="true"><span class="todo-spinner" aria-hidden="true"><\/span><\/span>/,
    );
    assert.match(html, /class="dock-header-current is-live" title="gate the spinner"/);
    // The list stays mounted behind the closed disclosure, so its row keeps
    // the still bullet instead of a second, invisible spinner.
    assert.match(
      html,
      /todo-dock-row-in_progress is-live" role="listitem"><span class="todo-dock-row-symbol" role="img" aria-label="In progress"[^>]*>•<\/span>/,
    );
    assert.doesNotMatch(html, /todo-dock-shimmer/);
  });
});

test("once the turn ends the step stands still and reads as not running", async () => {
  await withRender(({ dock }) => {
    const html = dock({ running: false });
    assert.doesNotMatch(html, /todo-spinner/);
    assert.match(html, /<span class="dock-header-symbol" aria-hidden="true">◐<\/span>/);
    assert.match(html, /class="dock-header-current" title="gate the spinner"/);
    assert.match(
      html,
      /todo-dock-row-in_progress is-idle" role="listitem"><span class="todo-dock-row-symbol" role="img" aria-label="In progress \(not running\)"[^>]*>•<\/span>/,
    );
  });
});

test("a Plan or Goal turn never spins a step it cannot write", async () => {
  await withRender(({ dock }) => {
    for (const mode of ["plan", "goal"]) {
      const html = dock({ running: true, mode });
      assert.doesNotMatch(html, /todo-spinner/, mode);
      assert.match(html, /aria-label="In progress \(not running\)"/, mode);
    }
  });
});

test("an open list spins only the working row, and only while its turn runs", async () => {
  await withRender(({ panel }) => {
    const live = panel({ interactive: true, live: true });
    assert.equal((live.match(/class="todo-spinner"/g) ?? []).length, 1, "one spinner at a time");
    assert.match(
      live,
      /todo-dock-row-in_progress is-live" role="listitem"><span class="todo-dock-row-symbol" role="img" aria-label="In progress"[^>]*><span class="todo-spinner" aria-hidden="true"><\/span><\/span>/,
    );
    assert.doesNotMatch(panel({ interactive: true, live: false }), /todo-spinner/);
    // A hidden panel never holds a spinner, even while its turn runs.
    const hidden = panel({ interactive: false, live: true });
    assert.match(hidden, /class="dock-panel" role="tabpanel" hidden=""/);
    assert.doesNotMatch(hidden, /todo-spinner/);
  });
});

test("a status change in front of the user marks only that row's entrance", async () => {
  await withRender(({ panel }) => {
    const html = panel({ interactive: true, live: true, entering: new Set([0]) });
    assert.equal((html.match(/is-entering/g) ?? []).length, 1);
    assert.match(html, /class="todo-dock-row todo-dock-row-completed is-entering"/);
  });
});

test("hovering the progress names when the checklist last changed", async () => {
  await withRender(({ dock }) => {
    assert.match(dock(), /class="dock-header-text" title="Updated [^"]*\d{2}:\d{2}:\d{2}"/);
    // A checklist that was never written names no time.
    assert.doesNotMatch(dock({ updatedAt: 0 }), /class="dock-header-text" title=/);
  });
});

test("a list with two steps in progress spins only the first one, as the header does", async () => {
  await withRender(({ panel }) => {
    const html = panel({
      todos: [
        { content: "first working", status: "in_progress", priority: "high" },
        { content: "second working", status: "in_progress", priority: "medium" },
      ],
      interactive: true,
      live: true,
    });
    assert.equal((html.match(/class="todo-spinner"/g) ?? []).length, 1, "one spinner at a time");
    assert.match(
      html,
      /<span class="todo-spinner" aria-hidden="true"><\/span><\/span><span class="todo-dock-row-content" title="first working">/,
    );
    assert.match(html, />•<\/span><span class="todo-dock-row-content" title="second working">/);
  });
});
