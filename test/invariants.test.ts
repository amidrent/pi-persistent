import assert from "node:assert/strict";
import test from "node:test";
import { branchBeforeLatestCompaction, collectToolActivity, escapePromptJson } from "../src/harness/invariants.ts";

function call(id: string, name = "read") {
  return { type: "toolCall", id, name, arguments: { path: "private-argument" } };
}
function assistant(id: string, content: unknown[] = [call(id)]) {
  return { type: "message", id, message: { role: "assistant", content } };
}
function result(toolCallId: string, isError = false) {
  return { type: "message", id: "r-" + toolCallId, message: {
    role: "toolResult", toolName: "read", toolCallId, isError, content: [{ type: "text", text: "private-output" }],
  } };
}
function edit(targetId: string, content: unknown) {
  return { type: "context_edit", targetId, replacement: content === null ? null : { content } };
}
const summary = { type: "compaction", summary: "same" };

test("tool activity pairs full IDs in call order, trims labels and never copies arguments or results", () => {
  const long = "a".repeat(64);
  const first = call(long + "1", " \nread\x7f ");
  const success = result(long + "1");
  Object.defineProperty(first, "arguments", { get: () => assert.fail("read tool arguments") });
  Object.defineProperty(success.message, "content", { get: () => assert.fail("read tool output") });
  const entries = collectToolActivity([null, {}, result("orphan"),
    assistant("batch", [first, call(long + "2", "b".repeat(100)), call(" \x00c\t "), call("", "x"),
      call("empty", "\x7f\n"), { type: "text", text: "private-text" }, null]),
    result(long + "2", true), success]);
  assert.deepEqual(entries, [
    { tool: "read", callId: long, status: "ok" }, { tool: "b".repeat(64), callId: long, status: "error" },
    { tool: "read", callId: "c", status: "unresolved" },
  ]);
  assert.doesNotMatch(escapePromptJson(entries), /private|arguments|content/);
});

test("latest context_edit projects each message across both committed and pending edits", () => {
  const branch = [assistant("a"), result("a"), assistant("b"), result("b", true), assistant("c"), assistant("d"),
    edit("a", null), edit("a", [call("a", "bash")]), edit("b", [call("b")]), edit("r-b", null),
    edit("c", "just prose"), edit("d", [{ type: "text", text: "no more call" }])];
  assert.deepEqual(collectToolActivity(branch), [
    { tool: "bash", callId: "a", status: "ok" }, { tool: "read", callId: "b", status: "unresolved" },
  ]);
  const drafts = [edit("a", null), edit("r-b", "edited output"), edit("c", null), edit("c", [call("new")]),
    edit("d", [call("replaced")]), edit("d", null)];
  assert.deepEqual(collectToolActivity(branch, drafts), [
    { tool: "read", callId: "b", status: "error" }, { tool: "read", callId: "new", status: "unresolved" },
  ]);
  assert.deepEqual(collectToolActivity([...branch, ...drafts]), collectToolActivity(branch, drafts));
});

test("only the most recent 2048 active entries contribute; fallback uses compaction positions, not summary text", () => {
  const active = [assistant("active"), result("active")];
  const post = [{ type: "custom", customType: "guard" }, assistant("post")];
  const branch = [assistant("old"), summary, ...active, { ...summary }, ...post];
  assert.equal(branchBeforeLatestCompaction(active), active);
  assert.deepEqual(branchBeforeLatestCompaction([...active, summary, ...post]), active);
  assert.deepEqual(branchBeforeLatestCompaction(branch), active);
  assert.deepEqual(collectToolActivity(branch), [{ tool: "read", callId: "post", status: "unresolved" }]);
  const outside = Object.defineProperty({}, "type", { get: () => assert.fail("past scan cap") });
  assert.deepEqual(collectToolActivity([outside, ...active, ...Array(2046).fill(null)]),
    [{ tool: "read", callId: "active", status: "ok" }]);
});

test("unresolved calls displace older resolved ones, keeping ten in chronological order", () => {
  const mixed = Array.from({ length: 15 }, (_, i) => i === 1 || i === 10
    ? [assistant(String(i))] : [assistant(String(i)), result(String(i))]).flat();
  assert.deepEqual(collectToolActivity(mixed).map(c => c.callId), [1, 6, 7, 8, 9, 10, 11, 12, 13, 14].map(String));
  const pending = Array.from({ length: 12 }, (_, i) => assistant(`p${i}`));
  assert.deepEqual(collectToolActivity([...pending, ...mixed]).map(c => c.callId),
    ["p4", "p5", "p6", "p7", "p8", "p9", "p10", "p11", "1", "10"]);
});

test("the final escaped UTF-8 byte budget evicts oldest resolved first, then oldest unresolved", () => {
  const ids = Array.from({ length: 10 }, (_, i) => i + "<>".repeat(31));
  const calls = ids.map(id => assistant(id, [call(id, "界".repeat(64))]));
  const entries = collectToolActivity([...calls, ...ids.slice(1).map(id => result(id))]);
  assert.deepEqual(entries.map(c => c.callId), [ids[0], ids[9]]);
  const json = escapePromptJson(entries);
  assert.match(json, /\\u003c\\u003e/);
  assert.doesNotMatch(json, /[<>]/);
  assert.ok(Buffer.byteLength(json, "utf8") <= 1536);
  const pending = collectToolActivity(calls);
  assert.deepEqual(pending.map(c => c.callId), ids.slice(-2));
  assert.ok(Buffer.byteLength(escapePromptJson(pending), "utf8") <= 1536);
});
