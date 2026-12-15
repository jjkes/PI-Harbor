import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const fixture = String.raw`
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { ChatSurface } from "./src/components/ChatSurface";
import { ComposerStatus } from "./src/features/chat/composer/ComposerStatus";
import { useAppStore } from "./src/stores/app-store";
import { api } from "./src/lib/api";
import { safeSessionSummary } from "./src/lib/remote-session-safety";
import { IPC } from "@pi-harbor/shared";
import { catalogs } from "@pi-harbor/i18n";

window.probe = async mode => {
  await i18n.use(initReactI18next).init({ lng: 'en', resources: { en: { translation: catalogs.en } } });
  const container = document.getElementById('root');
  const view = createRoot(container);
  const check = (ok, reason) => { if (!ok) throw new Error(reason); };
  const until = async (ready, reason) => {
    for (let i = 0; i < 90; i++) {
      if (ready()) return;
      await new Promise(requestAnimationFrame);
    }
    throw new Error(reason);
  };
  const has = text => container.textContent.includes(text);
  const button = text => [...container.querySelectorAll('button')].find(node => node.textContent.trim() === text);
  const click = text => {
    const node = button(text);
    check(node && !node.disabled, 'Missing or disabled: ' + text);
    flushSync(() => node.click());
  };
  const input = () => container.querySelector('textarea');
  const enter = value => {
    const node = input();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(node, value);
    flushSync(() => node.dispatchEvent(new Event('input', { bubbles: true })));
  };
  const set = patch => flushSync(() => useAppStore.setState(patch));
  const state = useAppStore.getState;
  const host = { hostKey: 'relay-controller', label: 'Host', transport: 'relay', connected: true };
  const id = 'remote:relay-controller:one';
  const all = { canPrompt: true, canQueue: true, canStop: true, canResumeQueue: true, canRefresh: true };
  const session = capabilities => safeSessionSummary({ id, source: 'remote', title: 'Desktop', remoteHostKey: host.hostKey,
    mode: 'agent', capabilities, messageCount: 0 });
  const writes = [];
  const ipc = IPC.invoke;
  let status = { sessionId: id, isRunning: false };
  let held = false;
  let queued = [];
  const queueListeners = new Set();
  const emit = payload => { for (const listener of [...queueListeners]) listener(payload); };
  const notify = (patch = {}) => emit({ reason: 'remote.queue.changed', hostKey: host.hostKey, sessionId: id, ...patch });
  let queueReads = 0;
  let fail = true;
  let entries = ['unresolved', 'legacy'].map((review, index) => ({ sessionId: 'one', review,
    id: 'turn-' + index, content: 'Full text ' + index, createdAt: '2026-01-01T00:00:00Z' }));
  window.piDesktop = { platform: 'linux', on(channel, listener) {
    if (channel === IPC.event.agentQueueChanged) queueListeners.add(listener);
    return () => queueListeners.delete(listener);
  }, async invoke(channel, input) {
    const ok = data => ({ ok: true, data });
    if (channel === ipc.remoteHostList) return ok({ hosts: [host] });
    if (channel === ipc.agentGetStatus) {
      check(input === id, 'Wrong status target');
      return ok({ status });
    }
    if (channel === ipc.agentQueueList) queueReads++;
    if (channel === ipc.agentQueueList) return ok(input.sessionId === id ? { entries: queued, queueHeld: held } : { entries });
    writes.push([channel, input]);
    if (fail) {
      fail = false;
      return { ok: false, error: { message: 'Private diagnostic', code: 'UNAVAILABLE' } };
    }
    if (channel === ipc.agentPrompt) return ok({ accepted: true, turnId: 'run' });
    if (channel === ipc.agentStop) return ok({ requested: true });
    if (channel === ipc.agentQueuePush) {
      const row = { id: 'queue-' + queued.length, sessionId: id, content: '', position: queued.length + 1 };
      queued = [...queued, row];
      return ok(row);
    }
    if (channel === ipc.agentQueueResume) { held = false; return ok({ released: true, queued: 1 }); }
    if (channel === ipc.agentQueueDismissReviewed) {
      entries = entries.filter(entry => entry.id !== input.turnId);
      return ok({ ok: true });
    }
    throw new Error('Unexpected IPC: ' + channel);
  } };
  const decisionListeners = new Set();
  const bridge = window.piDesktop;
  const base = { turnId: 'turn', expiresAt: new Date(Date.now() + 120000).toISOString() };
  const tool = { ...base, id: 'tool', kind: 'tool', summary: 'Patch this?', allowedDecisions: ['allow-once', 'deny'] };
  const ask = { ...base, id: 'ask', questions: [
    { id: 'q1', question: 'Which?', options: ['One', 'Two'], multiSelect: true },
    { id: 'q2', question: 'Skipped?', options: [], multiSelect: false },
    { id: 'q3', question: 'Notes?', options: [], multiSelect: false },
    { id: 'q4', question: 'Pick one?', options: ['Left', 'Right'], multiSelect: false },
  ] };
  let decisions = { sessionId: id, canApprove: false, canAnswer: false, approvals: [tool], inputs: [ask] };
  let decisionReads = 0;
  let delayed;
  window.piDesktop = { ...bridge, on(channel, listener) {
    if (channel !== IPC.event.relayDecisionsChanged) return bridge.on(channel, listener);
    decisionListeners.add(listener);
    return () => decisionListeners.delete(listener);
  }, async invoke(channel, req) {
    if (channel === ipc.relayPendingDecisions) {
      check(req.sessionId === id, 'Read decisions from another session');
      decisionReads++;
      if (delayed) await delayed;
      return { ok: true, data: mode === 'decisions' ? structuredClone(decisions) : { sessionId: id, approvals: [], inputs: [] } };
    }
    if (channel === ipc.relayRespondApproval || channel === ipc.relayRespondInput) {
      writes.push([channel, req]);
      if (fail) return { ok: false, error: { message: 'Private diagnostic', code: 'UNAVAILABLE' } };
      if (channel === ipc.relayRespondApproval) decisions.approvals = [];
      else decisions.inputs = [];
      return { ok: true, data: { ok: true } };
    }
    return bridge.invoke(channel, req);
  } };
  if (mode === 'decisions') {
    const notifyDecisions = (patch = {}) => {
      for (const listener of [...decisionListeners]) listener({ sessionId: id, hostKey: host.hostKey, ...patch });
    };
    const viewer = session({ canRefresh: true });
    set({ page: 'chat', sessions: [viewer], activeSessionId: id });
    flushSync(() => view.render(<ChatSurface />));
    await until(() => has('Patch this?') && has('Which?') && has('Respond on the Host'), 'Missing viewer card');
    check(!button('Allow once') && !button('Submit answers') && !container.querySelector('input'), 'Viewer writable');
    const before = decisionReads;
    notifyDecisions({ hostKey: 'relay-other' });
    notifyDecisions({ sessionId: id + 'bad' });
    await new Promise(requestAnimationFrame);
    check(decisionReads === before, 'Wrong target invalidation');
    decisions = { ...decisions, canApprove: true };
    notifyDecisions();
    await until(() => button('Allow once'), 'Missing approval');
    check(button('Deny') && !has('Allow for session') && !button('Submit answers'), 'Extra permissions');
    click('Allow once');
    await until(() => container.querySelector('[role=alert]'), 'Missing decision failure');
    check(writes.length === 1 && !has('Private diagnostic'), 'Replayed decision or leaked diagnostic');
    fail = false;
    decisions = { ...decisions, canAnswer: true };
    notifyDecisions();
    await until(() => button('Submit answers') && !button('Deny')?.disabled, 'Missing refreshed permissions');
    click('Deny');
    await until(() => !has('Patch this?') && button('One') && !button('One').disabled, 'Approval not cleared');
    check(writes.length === 2 && writes.every(([channel, req]) => channel === ipc.relayRespondApproval && req.sessionId === id &&
      req.turnId === 'turn' && req.approvalId === 'tool' && Object.keys(req).length === 4) &&
      writes[0][1].decision === 'allow-once' && writes[1][1].decision === 'deny', 'Wrong approval contract');
    click('One');
    click('Two');
    const select = container.querySelector('select');
    check(select && container.querySelectorAll('input').length === 2, 'Unexpected custom option or missing select');
    select.value = 'Right';
    flushSync(() => select.dispatchEvent(new Event('change', { bubbles: true })));
    const text = [...container.querySelectorAll('input:not([type=checkbox])')].at(-1);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(text, 'custom');
    flushSync(() => text.dispatchEvent(new Event('input', { bubbles: true })));
    const submit = button('Submit answers');
    flushSync(() => { submit.click(); submit.click(); });
    await until(() => !has('Which?'), 'Question not cleared');
    const [channel, req] = writes.at(-1);
    check(writes.length === 3 && channel === ipc.relayRespondInput && req.sessionId === id && req.turnId === 'turn' && req.inputId === 'ask' &&
      JSON.stringify(req.answers) === JSON.stringify([['One','Two'], null, ['custom'], ['Right']]), 'Wrong positional answers or duplicate');
    decisions = { ...decisions, approvals: [{ ...tool, kind: 'plan', allowedDecisions: ['reject'] }] };
    notifyDecisions();
    await until(() => button('Reject') && has('Approve on the Host'), 'No contract decision');
    check(!button('Approve'), 'Offered an unsupported permission mode');
    const approval = { sessionId: id, approvalId: 'tool', turnId: 'turn', decision: 'deny' };
    for (const patch of [{ sessionId: 'local' }, { sessionId: 'remote:ssh:one' }, { decision: 'allow-session' },
      { decision: 'approve' }, { permissionMode: 'auto' }]) {
      const code = await api.relayRespondApproval({ ...approval, ...patch }).then(() => null, error => error.code);
      check(code === 'CAPABILITY_UNAVAILABLE', 'Unexpected decision IPC allowed');
    }
    flushSync(() => view.render(<ChatSurface visible={false} />));
    check(!button('Reject') && !decisionListeners.size, 'Hidden chat still listens');
    flushSync(() => view.render(<ChatSurface />));
    await until(() => button('Reject'), 'No decisions after returning to chat');
    let release;
    delayed = new Promise(done => { release = done; });
    const reads = decisionReads;
    notifyDecisions();
    await until(() => decisionReads > reads, 'Missing refresh');
    set({ sessions: [{ ...viewer, readOnlyReason: 'REMOTE_HOST_DISCONNECTED' }] });
    release();
    await new Promise(requestAnimationFrame);
    check(!has('Patch this?') && !button('Approve') && !decisionListeners.size && writes.length === 3, 'Disconnected snapshot reused');
  } else if (mode === 'relay') {
    set({ page: 'chat', sessions: [session(all)], activeSessionId: id });
    flushSync(() => view.render(<ChatSurface />));
    await until(input, 'Connected controller cannot send');
    check(!button('Resume queue'), 'Resume offered without a hold');
    check(!button('Stop generating') && !container.querySelector('[contenteditable=true],input[type=file]'), 'Extra controls');
    const offLocal = api.onAgentQueueChanged(event => {
      if ('entries' in event) state().applyQueueChanged(event);
    });
    check(queueListeners.size === 2, 'Expected local and remote queue listeners');
    emit({ sessionId: 'one', entries });
    check(state().queuedPrompts.one?.length === 2, 'Local snapshot not applied');
    const before = queueReads;
    queued = [{ id: 'from-phone', sessionId: id }];
    held = true;
    flushSync(() => {
      emit(null);
      emit({ sessionId: 'one', entries: null });
      emit({ sessionId: 'one', entries: [null] });
      notify({ sessionId: 'one', entries: [] });
      notify({ entries: [] });
      notify({ hostKey: 'relay-other' });
      notify({ sessionId: id + '-other' });
      notify({ reason: 'remote.session.changed' });
    });
    await new Promise(requestAnimationFrame);
    check(queueReads === before, 'Foreign invalidation refreshed this session');
    notify();
    await until(() => has('Queued messages: 1') && button('Resume queue'), 'Peer queue change not visible');
    check(state().queuedPrompts.one?.length === 2, 'Invalidation or malformed payload changed the local queue');
    emit({ sessionId: 'one', entries: [] });
    check(!state().queuedPrompts.one, 'Local snapshot no longer reaches the shell');
    offLocal();
    queued = [];
    held = false;
    notify();
    await until(() => button('Send') && !button('Resume queue'), 'Peer resume not visible');
    check(!writes.length, 'Queue refresh must not write');
    for (const text of ['  ', '/compact', '  !ls']) {
      enter(text);
      check(button('Send').disabled, 'Command or blank text permitted');
    }
    enter('hello');
    click('Send');
    await until(() => container.querySelector('[role=alert]'), 'Missing send error');
    check(input().value === 'hello' && !has('Private diagnostic'), 'Failed draft lost or error leaked');
    click('Send');
    await until(() => !input().value, 'Draft not cleared');
    const blocked = [
      () => api.prompt({ sessionId: id, content: '/compact', idempotencyKey: 'command' }),
      () => api.queuePrompt({ sessionId: id, content: 'text', idempotencyKey: 'files', attachments: [{ path: 'local' }] }),
      () => api.stop(id),
      () => api.abort(id),
      () => api.dismissReviewed(id, 'turn-0', 'unresolved'),
      () => api.dismissReviewed('remote:ssh:one', 'turn-0', 'legacy'),
    ];
    for (const action of blocked) {
      const code = await action().then(() => null, error => error.code);
      check(code === 'CAPABILITY_UNAVAILABLE', 'Unexpected remote IPC allowed');
    }
    const key = writes[0][1].idempotencyKey;
    check(key && writes.length === 2 && writes.every(([channel, req]) => channel === ipc.agentPrompt &&
      req.sessionId === id && req.content === 'hello' && req.idempotencyKey === key && Object.keys(req).length === 3), 'Wrong retry identity');
    status = { sessionId: id, isRunning: true, currentTurnId: 'run' };
    set({ isRunning: true, runningSessions: { [id]: true }, agentStatuses: { [id]: status } });
    await until(() => button('Queue message'), 'Missing queue action');
    enter('hello');
    click('Queue message');
    await until(() => !input().value, 'Queue not accepted');
    const [queue, request] = writes.at(-1);
    check(queue === ipc.agentQueuePush && request.sessionId === id && request.content === 'hello' &&
      request.idempotencyKey && request.idempotencyKey !== key && Object.keys(request).length === 3, 'Wrong queue admission');
    await until(() => has('Queued messages: 1'), 'Queue snapshot count missing');
    held = true;
    notify();
    await until(() => button('Resume queue') && has('Queue paused'), 'Hold not refreshed');
    click('Stop generating');
    await until(() => writes.at(-1)[0] === ipc.agentStop && !button('Resume queue')?.disabled, 'Stop not requested');
    check(writes.at(-1)[1].sessionId === id && writes.at(-1)[1].turnId === 'run', 'Wrong stop target');
    click('Resume queue');
    await until(() => !button('Resume queue'), 'Queue still held');
    check(writes.length === 5 && writes.at(-1)[0] === ipc.agentQueueResume && writes.at(-1)[1].sessionId === id, 'Unexpected queue write');
    status = { ...status, currentTurnId: 'new-run' };
    click('Stop generating');
    await until(() => !button('Stop generating'), 'Stale stop button retained');
    check(writes.length === 5, 'Stopped the replacement turn');
    status = { sessionId: id, isRunning: false };
    set({ sessions: [session({ ...all, canResumeQueue: false })], isRunning: false, runningSessions: {}, agentStatuses: {} });
    await until(() => button('Queue message') && has('Queued messages: 1'), 'Idle queue hidden without resume permission');
    check(!button('Resume queue') && !button('Send'), 'Idle backlog bypassed');
    queued = [];
    held = true;
    notify();
    await until(() => has('Queued messages: 0') && has('Queue paused'), 'Empty held queue treated as idle');
    check(!button('Resume queue') && !button('Send') && writes.length === 5, 'Unexpected release or replay');
    enter('while held');
    click('Queue message');
    await until(() => has('Queued messages: 1'), 'Held message not enqueued');
    check(writes.length === 6 && writes.at(-1)[0] === ipc.agentQueuePush, 'Held input sent immediately');
    set({ sessions: [session(all)] });
    await until(() => button('Resume queue'), 'Explicit resume missing');
    held = false;
    click('Resume queue');
    await until(() => !button('Resume queue'), 'Stale resume retained');
    check(writes.length === 6, 'Resumed an already released queue');
    queued = [];
    enter('stale');
    click('Queue message');
    await until(() => button('Send'), 'Admission mode not refreshed');
    check(input().value === 'stale' && writes.length === 6, 'Stale queue click sent a prompt');
    status = { sessionId: id, isRunning: false, pendingToolConfirmations: 1, currentTurnId: 'permission-turn' };
    notify();
    await until(() => button('Queue message') && button('Stop generating'), 'Waiting turn not controllable');
    click('Stop generating');
    await until(() => writes.length === 7, 'Waiting turn not stopped');
    check(writes.at(-1)[0] === ipc.agentStop && writes.at(-1)[1].turnId === 'permission-turn', 'Wrong waiting turn');
    status = { sessionId: id, isRunning: false };
    host.connected = false;
    window.dispatchEvent(new Event('focus'));
    await until(() => !input(), 'Disconnected host still allowed input');
    host.connected = true;
    window.dispatchEvent(new Event('focus'));
    await until(input, 'Reconnect did not recheck status');
    set({ sessions: [session({ canPrompt: true, canRefresh: true })] });
    check(!button('Stop generating') && !button('Queue message'), 'Inferred authority from prompt');
    check(!queueListeners.size, 'Queue subscription survived lost capability');
    set({ sessions: [session({ canStop: true, canRefresh: true })], agentStatuses: { [id]: { sessionId: id, isRunning: true } } });
    check(!input() && !button('Stop generating'), 'Stop without exact turn');
    set({ sessions: [{ ...session(all), readOnlyReason: 'REMOTE_HOST_DISCONNECTED' }] });
    check(!input() && !button('Stop generating'), 'Disconnected controller writable');
    const nested = 'remote:relay-controller:remote:other:one';
    set({ sessions: [{ ...session(all), id: nested }], activeSessionId: nested });
    check(!input() && !button('Stop generating'), 'Nested remote writable');
    set({ sessions: [session(all)], activeSessionId: id });
    await until(() => queueListeners.size === 1, 'Missing remounted queue subscription');
  } else {
    set({ page: 'chat', sessions: [{ id: 'one' }], activeSessionId: 'one' });
    await state().refreshQueuedPrompts('one');
    function Queue() {
      const rows = useAppStore(s => s.queuedPrompts.one);
      return <ComposerStatus {...state()} queuedPrompts={rows ?? []} t={i18n.t.bind(i18n)} droppedDirectories={[]} />;
    }
    flushSync(() => view.render(<Queue />));
    check(has('Delivery unknown') && has('Missing authorization'), 'Review reasons missing');
    check(!container.querySelector('.composer-queued-prompt-action') && !button('Send now'), 'Ordinary actions exposed');
    await state().removeQueuedPrompt('turn-0');
    await state().moveQueuedPrompt('turn-0', 'down');
    await state().sendQueuedNow('turn-0');
    state().editQueuedPrompt('turn-0');
    click('Review');
    check(!writes.length && has('Full text 0') && has('cannot undo') && has('without resending'), 'No review before removal');
    click('Remove this message');
    await until(() => container.querySelector('[role=alert]'), 'No review failure');
    check(has('Full text 0') && !has('Private diagnostic'), 'Lost failed row or leaked diagnostics');
    click('Remove this message');
    await until(() => !has('Full text 0'), 'Reviewed row not removed');
    check(has('Full text 1') && writes.length === 2 && writes.every(([channel, req]) =>
      channel === ipc.agentQueueDismissReviewed && req.sessionId === 'one' && req.turnId === 'turn-0' && req.kind === 'unresolved'), 'Wrong removal');
    set({ activeSessionId: 'remote:ssh:one', sessions: [{ id: 'remote:ssh:one', source: 'remote' }] });
    check(!button('Review'), 'Local recovery on remote');
  }
  view.unmount();
  check(!queueListeners.size, 'Queue subscription leaked after unmount');
  return mode;
};`;

for (const mode of ['relay', 'review', 'decisions']) {
  test(`desktop renderer control: ${mode}`, {
    skip: process.platform === 'linux' && !process.env.DISPLAY ? 'Electron requires a display' : false,
  }, async t => {
    const dir = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), 'relay-renderer-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await build({
      stdin: { contents: fixture, resolveDir: join(root, 'apps/desktop'), loader: 'tsx' },
      outfile: join(dir, 'renderer.js'), bundle: true, platform: 'browser', jsx: 'automatic',
      define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
      alias: { '@pi-harbor/i18n': join(root, 'packages/i18n/src'), '@pi-harbor/shared': join(root, 'packages/shared/src') },
      loader: { '.css': 'empty', '.gif': 'dataurl', '.png': 'dataurl' },
      plugins: [{ name: 'fixture-vite-url', setup(builder) {
        builder.onResolve({ filter: /\?url$/ }, ({ path }) => ({ path, namespace: 'fixture-url' }));
        builder.onLoad({ filter: /.*/, namespace: 'fixture-url' }, () => ({ contents: 'export default "";' }));
      } }],
    });
    await writeFile(join(dir, 'index.html'), `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src 'none'"><div id="root"></div><script src="renderer.js"></script>`);
    await writeFile(join(dir, 'main.cjs'), `
const { app, BrowserWindow } = require('electron');
const path = require('node:path');
app.setPath('userData', path.join(__dirname, 'profile'));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, backgroundThrottling: false } });
  await win.loadFile(path.join(__dirname, 'index.html'));
  console.log('DONE ' + await win.webContents.executeJavaScript("window.probe('${mode}')"));
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(resolveElectronBinary(root).electronBinary, [join(dir, 'main.cjs')], { env, encoding: 'utf8', timeout: 20000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.match(result.stdout, new RegExp(`DONE ${mode}`));
  });
}
