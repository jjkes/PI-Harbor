import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const desktop = fileURLToPath(new URL("../", import.meta.url));
const { build } = createRequire(new URL("../../../packages/agent-runtime/package.json", import.meta.url))("esbuild");

test("relay reader opens an existing conversation, hides mutations and drops it on logout", async (t) => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "relay-reader-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const outfile = join(temp, "fixture.mjs");
  await build({
    stdin: { resolveDir: desktop, loader: "tsx", contents: `
      import { useAppStore } from './src/stores/app-store';
      import { ChatSurface } from './src/components/ChatSurface';
      import { renderToStaticMarkup } from 'react-dom/server';
      import i18n from 'i18next';
      import { initReactI18next } from 'react-i18next';
      import { catalogs } from '@pi-harbor/i18n';
      export { useAppStore };
      export { IPC } from '@pi-harbor/shared';
      export { createRemoteHostWorkflow } from './src/lib/remote-host-workflow';
      export { selectRemoteSession } from './src/components/settings/RemoteHostSessions';
      export { subscribeRemoteInteractions } from './src/lib/remote-interactions';
      export { remoteProjectForSession } from './src/lib/remote-project-session';
      export async function render() {
        await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: catalogs.en } } });
        Object.assign(useAppStore.getInitialState(), useAppStore.getState());
        return renderToStaticMarkup(<ChatSurface />);
      }
    ` },
    outfile, bundle: true, platform: "node", format: "esm", jsx: "automatic",
    alias: {
      "@pi-harbor/shared": join(desktop, "../../packages/shared/src/index.ts"),
      "@pi-harbor/i18n": join(desktop, "../../packages/i18n/src/index.ts"),
    },
    loader: { ".css": "empty", ".gif": "dataurl", ".png": "dataurl" },
    plugins: [{ name: "fixture-vite-url", setup(builder) {
      builder.onResolve({ filter: /\?url$/ }, ({ path }) => ({ path, namespace: "fixture-url" }));
      builder.onLoad({ filter: /.*/, namespace: "fixture-url" }, ({ path }) => ({ contents: `export default ${JSON.stringify(path)};` }));
    } }],
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  });
  const fixture = await import(pathToFileURL(outfile).href);
  const { IPC, useAppStore } = fixture;
  const host = { hostKey: "relay-controller", label: "Host", transport: "relay", connected: true };
  const session = { id: "remote:relay-controller:one", source: "remote", title: "Reader session",
    remoteHostKey: host.hostKey, remoteProjectId: "p1", messageCount: 1, mode: "agent",
    capabilities: { canPrompt: false, canStop: false }, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" };
  const message = { id: "m1", role: "assistant", content: "Read the existing conversation" };
  const listeners = new Map();
  const calls = [];
  const pending = Promise.withResolvers();
  const lateDetail = Promise.withResolvers();
  let delayDetail = false;
  let inventory;
  globalThis.window = { matchMedia: () => ({ matches: false }), piDesktop: {
    platform: "linux",
    on(channel, receive) { listeners.set(channel, receive); return () => listeners.delete(channel); },
    async invoke(channel, input) {
      calls.push(channel);
      let data = {};
      if (channel === IPC.invoke.remoteHostSessions) {
        assert.equal(input.hostKey, host.hostKey);
        data = { sessions: [session] };
      } else if (channel === IPC.invoke.sessionGet) {
        assert.equal(input.id, session.id);
        data = { session: { ...session, messages: [message] } };
        if (delayDetail) await lateDetail.promise;
      } else if (channel === IPC.invoke.sessionList) data = inventory ?? await pending.promise;
      else if (channel === IPC.invoke.plansPending) data = { plans: [] };
      return { ok: true, data };
    },
  } };
  t.after(() => { delete globalThis.window; });
  useAppStore.setState({ page: "settings", sessions: [{ id: "local" }], settings: { defaultMode: "agent" } });
  const unsubscribe = fixture.subscribeRemoteInteractions();
  const workflow = fixture.createRemoteHostWorkflow(host, fixture.selectRemoteSession);
  await workflow.start();
  const [reader] = workflow.getSnapshot().sessions;
  assert.equal(fixture.remoteProjectForSession(reader), undefined);
  await workflow.open(reader);
  assert.equal(workflow.getSnapshot().error, null);
  const state = useAppStore.getState();
  assert.equal(state.page, "chat");
  assert.equal(state.activeSessionId, session.id);
  assert.equal(state.messages[0].content, message.content);
  const html = await fixture.render();
  assert.match(html, /Read-only/);
  assert.doesNotMatch(html, /<textarea|contenteditable="true"|aria-label="(Send|Stop)/i);
  assert.equal(await state.sendPrompt("not allowed", undefined, session.id), false);
  assert.ok(!calls.some((channel) => [IPC.invoke.agentPrompt, IPC.invoke.remoteHostCreateSession,
    IPC.invoke.remoteHostSyncProviders, IPC.invoke.remoteHostRegisterProject].includes(channel)));
  const account = listeners.get(IPC.event.accountChanged);
  account({ trust: "trusted", sharing: { enabled: true } });
  assert.equal(useAppStore.getState().activeSessionId, session.id);
  const online = { ...session, id: "remote:relay-online:one", remoteHostKey: "relay-online" };
  const others = [online, { id: "remote:ssh:one" }, { id: "remote:direct:one" }, { id: "local" }];
  inventory = { sessions: [session, ...others] };
  await state.refreshSessions();
  assert.equal(useAppStore.getState().activeSessionId, session.id);
  delayDetail = true;
  const selecting = state.selectSession(session.id);
  inventory = { sessions: others };
  await state.refreshSessions();
  lateDetail.resolve();
  await selecting;
  assert.equal(useAppStore.getState().activeSessionId, undefined);
  assert.deepEqual(useAppStore.getState().messages, []);
  assert.equal(useAppStore.getState().retainedTranscripts[session.id], undefined);
  assert.deepEqual(useAppStore.getState().sessions.map((row) => row.id), others.map((row) => row.id));
  delayDetail = false;
  await workflow.open(reader);
  account({ trust: "trusted", sharing: { enabled: false } });
  assert.equal(useAppStore.getState().activeSessionId, undefined);
  assert.deepEqual(useAppStore.getState().sessions.map((row) => row.id), others.slice(1).map((row) => row.id));
  account({ trust: "trusted", sharing: { enabled: true } });
  await workflow.open(reader);
  inventory = undefined;
  const refresh = state.refreshSessions();
  listeners.get(IPC.event.accountChanged)({ trust: "signedOut" });
  assert.equal(useAppStore.getState().activeSessionId, undefined);
  assert.deepEqual(useAppStore.getState().messages, []);
  assert.equal(useAppStore.getState().retainedTranscripts[session.id], undefined);
  pending.resolve({ sessions: [{ id: "local" }, session] });
  await refresh;
  assert.deepEqual(useAppStore.getState().sessions.map((row) => row.id), ["local"]);
  workflow.dispose();
  unsubscribe();
  assert.equal(listeners.size, 0);
});
