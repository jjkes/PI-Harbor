import assert from "node:assert/strict";
import test from "node:test";
import {
  NO_TODO_MARKS,
  advanceTodoTransitions,
  changedTodoStatuses,
} from "../src/features/chat/todos/todo-transitions.ts";

/*
 * One-shot entrance marks for the session checklist (ADR 0352).
 *
 * The container renders statically in tests, so every render is a fresh
 * mount; what plays across revisions is therefore pinned here, on the pure
 * transition the container stores during render.
 */

const row = (content, status) => ({ content, status, priority: "medium" });
const snap = (revision, todos) => ({ revision, todos });

test("only a change into completed or in_progress plays an entrance", () => {
  const before = [row("a", "pending"), row("b", "in_progress"), row("c", "pending"), row("d", "pending")];
  const after = [row("a", "in_progress"), row("b", "completed"), row("c", "cancelled"), row("d", "pending")];
  assert.deepEqual([...changedTodoStatuses(before, after)], [0, 1]);
});

test("rows pair by content, so an inserted or removed row shifts nothing", () => {
  const before = [row("a", "completed"), row("b", "in_progress"), row("c", "pending")];
  const inserted = [row("new", "pending"), row("a", "completed"), row("b", "completed"), row("c", "in_progress")];
  assert.deepEqual([...changedTodoStatuses(before, inserted)], [2, 3]);
  const removed = [row("b", "in_progress"), row("c", "in_progress")];
  assert.deepEqual([...changedTodoStatuses(before, removed)], [1]);
});

test("equal rows pair in order of appearance and a rewritten row is new", () => {
  const before = [row("check", "completed"), row("check", "pending"), row("draft", "pending")];
  const after = [row("check", "completed"), row("check", "in_progress"), row("draft v2", "completed")];
  assert.deepEqual([...changedTodoStatuses(before, after)], [1]);
});

test("the first snapshot and a session switch are a baseline", () => {
  const first = advanceTodoTransitions(undefined, "s1", snap(3, [row("a", "in_progress")]), true);
  assert.equal(first.marks, NO_TODO_MARKS);
  assert.equal(first.revision, 3);
  const switched = advanceTodoTransitions(first, "s2", snap(9, [row("a", "completed")]), true);
  assert.equal(switched.sessionId, "s2");
  assert.equal(switched.marks, NO_TODO_MARKS, "switching sessions replays nothing");
});

test("a newer revision marks its changed rows while the list is on screen", () => {
  const base = advanceTodoTransitions(undefined, "s", snap(1, [row("a", "in_progress"), row("b", "pending")]), true);
  const next = advanceTodoTransitions(base, "s", snap(2, [row("a", "completed"), row("b", "in_progress")]), true);
  assert.deepEqual([...next.marks.rows], [0, 1]);
  assert.equal(next.marks.current, true, "the header names a different step");
  // Another render of the same revision keeps the marks and settles at once.
  assert.equal(advanceTodoTransitions(next, "s", snap(2, next.todos), true), next);
});

test("a revision that lands while the list is hidden marks no row but keeps the header", () => {
  const base = advanceTodoTransitions(undefined, "s", snap(1, [row("a", "in_progress"), row("b", "pending")]), false);
  const next = advanceTodoTransitions(base, "s", snap(2, [row("a", "completed"), row("b", "in_progress")]), false);
  assert.equal(next.marks.rows.size, 0);
  assert.equal(next.marks.current, true);
  // Opening the list afterwards replays nothing.
  assert.equal(advanceTodoTransitions(next, "s", snap(2, next.todos), true), next);
});

test("hiding the list drops its row marks, so showing it again plays nothing", () => {
  const base = advanceTodoTransitions(undefined, "s", snap(1, [row("a", "pending")]), true);
  const marked = advanceTodoTransitions(base, "s", snap(2, [row("a", "in_progress")]), true);
  assert.deepEqual([...marked.marks.rows], [0]);
  const hidden = advanceTodoTransitions(marked, "s", snap(2, marked.todos), false);
  assert.equal(hidden.marks.rows.size, 0);
  assert.equal(hidden.marks.current, true, "the header line is still on screen");
  assert.equal(advanceTodoTransitions(hidden, "s", snap(2, marked.todos), false), hidden, "settles");
  assert.equal(advanceTodoTransitions(hidden, "s", snap(2, marked.todos), true).marks.rows.size, 0);
});

test("the header plays only when a newer revision names a different step", () => {
  const base = advanceTodoTransitions(undefined, "s", snap(1, [row("a", "in_progress"), row("b", "pending")]), false);
  const same = advanceTodoTransitions(base, "s", snap(2, [row("a", "in_progress"), row("b", "completed")]), false);
  assert.equal(same.marks.current, false, "the same step keeps its line still");
  const none = advanceTodoTransitions(same, "s", snap(3, [row("a", "completed"), row("b", "completed")]), false);
  assert.equal(none.marks.current, false, "no current step, nothing to enter");
});

test("an older revision resets the baseline instead of replaying", () => {
  const base = advanceTodoTransitions(undefined, "s", snap(5, [row("a", "pending")]), true);
  const older = advanceTodoTransitions(base, "s", snap(4, [row("a", "completed")]), true);
  assert.equal(older.marks, NO_TODO_MARKS);
  assert.equal(older.revision, 4);
  assert.equal(advanceTodoTransitions(older, "s", snap(4, older.todos), true), older);
});
