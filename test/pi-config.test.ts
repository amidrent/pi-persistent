import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import {
  isOwnedVirtual, resolveAutoWaveThresholdTokens, resolveCompactionSettings, resolveCustomFooterEnabled,
  resolveEffectiveThresholds, resolvePersistentModelPatterns, resolveVirtualModelLimits, stripJsonComments,
} from "../src/state/pi-config.ts";

const id = "gpt-6.3-astra";
const physical = { api: "openai-responses", provider: "openai", id, contextWindow: 1_000_000 } as const;
const virtual = { ...physical, api: "pi-virtual", id: `${id}-persistent` } as const;
const auto = { wavesDisabled: false, waveContextPct: "auto" } as const;

test("persistent model patterns read only trimmed nonempty NUL-free strings from the settings array", () => {
  for (const settings of [undefined, null, [], {}, { piPersistent: true }, { persistentModels: ["m"] },
    { piPersistent: { persistentModels: "m" } }, { piPersistent: { persistentModels: { m: true } } }]) {
    assert.deepEqual(resolvePersistentModelPatterns(settings), []);
  }
  const patterns = [" Foo/ID ", 42, null, false, {}, [], "", "\t ", "bad\0name", "prefix-*\n"];
  const settings = { piPersistent: { persistentModels: patterns, customFooter: false } };
  assert.deepEqual(resolvePersistentModelPatterns(settings), ["Foo/ID", "prefix-*"]);
  assert.equal(resolveCustomFooterEnabled(settings), false);
  assert.equal(patterns[0], " Foo/ID ");
});

test("virtual reserve divergence is explicit for both owned Astra aliases only", () => {
  for (const provider of ["openai", "openai-codex"]) {
    const model = { ...virtual, provider };
    const physicalKey = `${provider}/${id}`;
    const virtualKey = `${physicalKey}-persistent`;
    const modelOverrides: Record<string, unknown> = {};
    const settings = { compaction: { reserveTokens: 400000, modelOverrides } };
    const resolve = () => resolveEffectiveThresholds(settings, model, undefined, auto);
    assert.ok(isOwnedVirtual(model));
    assert.equal(resolve().overrideMismatch, null);
    for (const reserveTokens of [-1, "0", 1.1, null, 2 ** 53]) {
      modelOverrides[physicalKey] = { reserveTokens };
      assert.equal(resolve().overrideMismatch, null);
    }
    modelOverrides[physicalKey] = { reserveTokens: 0 };
    assert.deepEqual(resolve().overrideMismatch, {
      physicalKey, virtualKey, physicalReserveTokens: 0, virtualReserveTokens: 400000,
    });
    assert.equal(resolve().waveThresholdTokens, 510000);
    for (const other of [{ ...model, api: physical.api }, { ...model, id: "other-persistent" },
      { ...model, provider: "other" }, { ...physical, provider }]) {
      assert.equal(isOwnedVirtual(other), false);
      assert.equal(resolveEffectiveThresholds(settings, other).overrideMismatch, null);
    }
    modelOverrides[virtualKey] = { reserveTokens: 0 };
    assert.equal(resolve().overrideMismatch, null);
    assert.equal(resolve().waveThresholdTokens, 850000);
  }
});

test("fixed thresholds match the live floating point predicate at its first true integer", () => {
  for (const [pct, window, expected] of [[29, 1e6, 290001], [58, 1e6, 580001], [75, 101, 76],
    [1, 1, 1], [100, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER], [75, 1e18, null], [29, 2.5, null]] as const) {
    const t = resolveEffectiveThresholds({}, { ...physical, contextWindow: window }, undefined, { ...auto, waveContextPct: pct });
    assert.equal(t.waveMode, "fixed");
    assert.equal(t.wavePct, pct);
    assert.equal(t.waveThresholdTokens, expected);
    if (expected !== null) {
      assert.ok(expected / window * 100 >= pct);
      assert.ok((expected - 1) / window * 100 < pct);
    }
  }
  const manual = resolveEffectiveThresholds({}, physical, undefined, { ...auto, wavesDisabled: true });
  assert.deepEqual([manual.waveMode, manual.waveThresholdTokens], ["manual", null]);
});

test("compact status preserves the raw strict boundary, invalid settings and unknown usage", () => {
  for (const [reserveTokens, status, threshold] of [[0, "ready", 1e6], [1e6, "ready", 0], [1e6 + 1, "always", -1]] as const) {
    const t = resolveEffectiveThresholds({ compaction: { reserveTokens } }, physical, { tokens: 0 }, auto);
    assert.deepEqual([t.tokensUsed, t.compactStatus, t.compactThresholdTokens], [0, status, threshold]);
  }
  const key = `openai/${id}`;
  const bad = [-1, null, 1.5, 2 ** 53, NaN, "2"];
  const invalid = [null, [], false, ...bad.flatMap(v => [{ reserveTokens: v }, { keepRecentTokens: v }])];
  for (const entry of invalid) {
    const compactions = [{ modelOverrides: { [key]: entry } }];
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      compactions.push({ ...entry, modelOverrides: { [key]: { reserveTokens: 0 } } });
    }
    for (const compaction of compactions) {
      const t = resolveEffectiveThresholds({ compaction: { ...compaction, enabled: false } }, physical);
      assert.deepEqual([t.compactStatus, t.compactThresholdTokens], ["invalid", null]);
    }
  }
  const off = resolveEffectiveThresholds({ compaction: { enabled: false } });
  assert.deepEqual([off.compactStatus, off.compactThresholdTokens], ["off", null]);
  for (const n of [NaN, -1, Infinity]) {
    const t = resolveEffectiveThresholds({}, { ...physical, contextWindow: n }, { contextWindow: n, tokens: n });
    assert.deepEqual([t.tokensUsed, t.effectiveContextWindow, t.compactStatus, t.compactThresholdTokens], [null, null, "unknown", null]);
  }
});

test("window provenance separates confirmed switches from catalog-only and observed virtual routes", () => {
  const usage = { contextWindow: 128000, tokens: 100 };
  for (const model of [physical, { ...virtual, contextWindow: 272000 }]) {
    const t = resolveEffectiveThresholds({}, model, usage, auto, { resolvedPhysicalWindow: 1e6 });
    assert.deepEqual([t.windowSource, t.windowDiverged, t.usageContextWindow, t.effectiveContextWindow], ["confirmed", true, 128000, 1e6]);
  }
  const router = { ...virtual, id: "router" };
  const read = (contextWindow: number, hasObservedRoute = false) => resolveEffectiveThresholds(
    { compaction: { reserveTokens: 0 } }, router, { contextWindow }, auto, { resolvedPhysicalWindow: 42, hasObservedRoute });
  assert.equal(read(1e6).windowSource, "catalog-virtual");
  assert.equal(read(1e6, true).windowSource, "observed-virtual");
  assert.equal(read(0, true).windowSource, "catalog-virtual");
  const routed = read(128000);
  assert.deepEqual([routed.windowSource, routed.waveThresholdTokens, routed.compactThresholdTokens], ["observed-virtual", 108800, 128000]);
});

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

test("custom Astra definitions replace earlier ones with implicit or explicit chat type; modelOverrides apply last", t => {
  const { configure, load } = profile(t);
  for (const fields of [{}, { type: "chat" }]) {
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
  writeFileSync(path.join(dir, "models.json"), JSON.stringify({ providers: { openai: { models: [{ id, type: "chat" }] } } }));
  for (const agentDir of ["~/agent profile", pathToFileURL(dir).href]) {
    assert.deepEqual(resolveVirtualModelLimits("openai", id, { agentDir }), custom);
  }
});

test("custom footer opt-out disables only an explicit false setting", () => {
  for (const settings of [undefined, null, true, "settings", [], {}, { piPersistent: true }, { piPersistent: null },
    { piPersistent: [] }, { piPersistent: {} }, { piPersistent: { customFooter: true } },
    { piPersistent: { customFooter: 0 } }, { piPersistent: { customFooter: "false" } },
    { piPersistent: { customFooter: null } }]) {
    assert.equal(resolveCustomFooterEnabled(settings), true, JSON.stringify(settings));
  }
  assert.equal(resolveCustomFooterEnabled({ piPersistent: { customFooter: false } }), false);
  assert.equal(resolveCustomFooterEnabled({ piPersistent: { customFooter: false, other: 1 }, compaction: {} }), false);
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
