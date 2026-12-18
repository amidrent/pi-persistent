import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import {
  resolveAutoWaveThresholdTokens, resolveCompactionSettings, resolveVirtualModelLimits, stripJsonComments,
} from "../src/state/pi-config.ts";

const id = "gpt-6.3-astra";
const stock = { contextWindow: 272000, maxTokens: 128000, input: ["text", "image"] };
const custom = { contextWindow: 128000, maxTokens: 16384, input: ["text"] };

function profile(t: TestContext) {
  const agentDir = mkdtempSync(path.join(os.tmpdir(), "models-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  const file = path.join(agentDir, "models.json");
  const load = (provider = "openai") => resolveVirtualModelLimits(provider, id, { agentDir });
  const configure = (openai: unknown) => writeFileSync(file, JSON.stringify({ providers: { openai } }));
  return { file, load, configure };
}

test("Astra uses stock metadata for absent, malformed, non-regular or oversized profiles", t => {
  const { file, load, configure } = profile(t);
  assert.deepEqual(load(), stock);
  for (const content of ["{", "null", "[]", '{"providers":{}}']) {
    writeFileSync(file, content);
    assert.deepEqual(load(), stock);
  }
  for (const fields of [{ contextWindow: 0 }, { maxTokens: -1 }, { contextWindow: "bad" }]) {
    configure({ models: [{ id, ...fields }] });
    assert.deepEqual(load(), stock);
  }
  const json = JSON.stringify({ providers: { openai: { models: [{ id }] } } });
  writeFileSync(file, json.padEnd(1 << 20));
  assert.deepEqual(load(), custom);
  writeFileSync(file, json.padEnd((1 << 20) + 1));
  assert.deepEqual(load(), stock);
  rmSync(file);
  mkdirSync(file);
  assert.deepEqual(load(), stock);
});

test("Pi JSONC preserves strings, strips the BOM, comments and trailing commas, and separates providers", t => {
  const { file, load } = profile(t);
  const name = 'escaped " //,} ,] https://example.invalid';
  const json = `{
    "providers": { // comment with " and brackets ]
      "openai-codex": {"modelOverrides": {"${id}": {"contextWindow": 1000000,},},},
      "openai": {"models": [{"id": "${id}", "name": ${JSON.stringify(name)},},],},
    },
  }`;
  assert.equal(JSON.parse(stripJsonComments(json)).providers.openai.models[0].name, name);
  writeFileSync(file, "\uFEFF" + json);
  assert.deepEqual(load(), custom);
  assert.deepEqual(load("openai-codex"), { ...stock, contextWindow: 1000000 });
});

test("custom Astra definitions replace earlier ones regardless of type; modelOverrides apply last", t => {
  const { configure, load } = profile(t);
  for (const fields of [{}, { type: "text" }]) {
    configure({ models: [{ id, ...fields, contextWindow: 1000000 }] });
    assert.deepEqual(load(), { ...custom, contextWindow: 1000000 });
  }
  const models = [{ id, contextWindow: 1000000, maxTokens: 50000, input: ["image"] }, { id, maxTokens: 30000 },
    { id: "other", contextWindow: 111111 }];
  configure({ models });
  assert.deepEqual(load(), { ...custom, maxTokens: 30000 });
  configure({ models, modelOverrides: { [id]: { contextWindow: 400000, input: ["text", "image"] } } });
  assert.deepEqual(load(), { ...stock, contextWindow: 400000, maxTokens: 30000 });
});

test("a schema violation anywhere rejects the entire profile before applying Astra limits", t => {
  const { file, load } = profile(t);
  const astra = { id, contextWindow: 1000000 };
  const valid = { modelOverrides: { [id]: { maxTokens: 65536 } } };
  const both = { openai: { models: [astra] }, "openai-codex": valid };
  const invalid = [
    { providers: { openai: { models: [astra, {}] } } },
    { providers: { ...both, openai: { models: [astra, { id: "" }] } } },
    { providers: { ...both, openai: { modelOverrides: { [id]: { maxTokens: 65536, contextWindow: -1 } } } } },
    { providers: { ...both, openai: { modelOverrides: { [id]: { maxTokens: 65536, input: ["other"] } } } } },
    { providers: { ...both, other: { models: [{ id: "sibling", cost: { input: 1 } }] } } },
    { providers: { ...both, other: { compat: { supportsMidConvoEffort: "yes" } } } },
    { providers: { ...both, other: { headers: { example: 123 } } } },
    { providers: { ...both, other: { modelOverrides: { sibling: { inputLimits: { maxRequestBytes: 0 } } } } } },
    { providers: both, $schema: 42 },
  ];
  for (const config of invalid) {
    writeFileSync(file, JSON.stringify(config));
    for (const provider of ["openai", "openai-codex"]) assert.deepEqual(load(provider), stock, JSON.stringify(config));
  }
  // A model override may specify just one cost field; a model definition may not.
  writeFileSync(file, JSON.stringify({ providers: { ...both, other: { modelOverrides: { sibling: { cost: { input: 1 } } } } } }));
  assert.deepEqual(load(), { ...custom, contextWindow: 1000000 });
  assert.deepEqual(load("openai-codex"), { ...stock, maxTokens: 65536 });
});

test("agent directories support a bare tilde, home-relative paths and file URLs", t => {
  const { file, configure } = profile(t);
  const previous = process.env.HOME;
  process.env.HOME = path.dirname(file);
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });
  configure({ models: [{ id }] });
  assert.deepEqual(resolveVirtualModelLimits("openai", id, { agentDir: "~" }), custom);
  const dir = path.join(path.dirname(file), "agent profile");
  mkdirSync(dir);
  writeFileSync(path.join(dir, "models.json"), JSON.stringify({ providers: { openai: { models: [{ id, type: "text" }] } } }));
  for (const agentDir of ["~/agent profile", pathToFileURL(dir).href]) {
    assert.deepEqual(resolveVirtualModelLimits("openai", id, { agentDir }), custom);
  }
});

test("auto rotation uses 85% of the compactable window or safely falls back to 75%", () => {
  for (const [window, reserveTokens, enabled, expected] of [
    [272000, 16384, true, 217273], [400000, 16384, true, 326073], [1000000, 400000, true, 510000],
    [1000000, 200000, true, 680000], [1000000, 32768, true, 822147], [1000000, 0, false, 750000],
    [200000, 400000, true, 150000], [200000, 200000, true, 150000], [1, 0, true, 1],
  ] as const) {
    assert.equal(resolveAutoWaveThresholdTokens(window, { enabled, reserveTokens }), expected);
  }
});

test("reserve lookup uses only the selected model, then global, then Pi defaults, retaining valid zero", () => {
  const model = { provider: "openai", id: id + "-persistent" };
  const key = `openai/${model.id}`;
  const modelOverrides: Record<string, unknown> = { [`openai/${id}`]: { reserveTokens: 32768 } };
  const settings = { compaction: { modelOverrides, reserveTokens: 400000 } };
  const threshold = () => resolveAutoWaveThresholdTokens(1000000, resolveCompactionSettings(settings, model));
  assert.equal(threshold(), 510000);
  modelOverrides[key] = { reserveTokens: 32768 };
  assert.equal(threshold(), 822147);
  assert.equal(resolveCompactionSettings(settings).reserveTokens, 400000);
  for (const bad of [-1, 0.5, 2 ** 53, NaN, null, "10", false]) {
    modelOverrides[key] = { reserveTokens: bad };
    assert.equal(threshold(), 510000);
    const invalid = { compaction: { enabled: "no", reserveTokens: bad } };
    assert.deepEqual(resolveCompactionSettings(invalid, model), { enabled: true, reserveTokens: 16384 });
  }
  modelOverrides[key] = { reserveTokens: 0 };
  assert.equal(threshold(), 850000);
  assert.deepEqual(resolveCompactionSettings(undefined), { enabled: true, reserveTokens: 16384 });
  assert.deepEqual(resolveCompactionSettings({ compaction: { enabled: false, reserveTokens: 0 } }),
    { enabled: false, reserveTokens: 0 });
});
