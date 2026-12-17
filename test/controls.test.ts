import assert from "node:assert/strict";
import test from "node:test";
import { PersistentControls } from "../src/model-layer/controls.ts";
import { SessionState } from "../src/state/store.ts";

test("ephemeral developer messages renew at half-life and deactivate exactly once", () => {
  const controls = new PersistentControls();
  const state = new SessionState();
  const input = [{ role: "developer", content: "system" }, { role: "user", content: "task" }];
  assert.equal(controls.apply(input, state.persistent), input);
  state.setPersistent("manual", 0);
  const first = controls.apply(input, state.persistent, 0);
  assert.equal(first[0], input[0]);
  assert.equal(input.length, 2);
  assert.equal(first.length, 3);
  assert.match(JSON.stringify(first.at(-1)), /<persistent_mode>.*1970-01-02T00:00:00/);
  const halfDay = 43_200_000;
  assert.deepEqual(controls.apply(input, state.persistent, halfDay - 1), first);
  input.push({ role: "user", content: "go on" });
  const next = controls.apply(input, state.persistent, halfDay);
  assert.deepEqual(next.slice(0, 3), first);
  assert.equal(next.length, 5);
  assert.equal(state.persistent.deadlineAt, halfDay * 3);
  state.setPersistent(null);
  const off = controls.apply(input, state.persistent, halfDay + 1);
  assert.deepEqual(off.slice(0, 5), next);
  assert.match(JSON.stringify(off.at(-1)), /is off/);
  assert.deepEqual(controls.apply(input, state.persistent), off);
  assert.doesNotMatch(JSON.stringify(state.draft()), /persistent_mode/);
});

test("stale anchors reset on a changed tail, a shorter window or explicit reset", () => {
  const controls = new PersistentControls();
  const state = new SessionState();
  state.setPersistent("manual", 0);
  controls.apply(["same", "A"], state.persistent, 0);
  state.persistent.deadlineAt = 123_456_789;
  const changed = controls.apply(["same", "B"], state.persistent, 2);
  assert.equal(changed.length, 3);
  assert.equal(controls.apply(["same"], state.persistent, 3).length, 2);
  controls.reset();
  assert.equal(controls.activeWindow, false);
  assert.deepEqual(controls.apply([], state.persistent), []);
});
