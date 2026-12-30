import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import piPersistent from "../extensions/pi-persistent/index.ts";
import { parseGoal, parsePersist } from "../src/state/parse.ts";
import {
  resolveCompactionSettings,
  resolveCustomFooterEnabled,
  resolvePersistentModelPatterns,
} from "../src/state/pi-config.ts";
import { SessionState } from "../src/state/store.ts";

// Resolve package root without git so tests pass inside git-free mutant sandboxes.
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = existsSync(path.join(here, "..", "package.json"))
  ? path.resolve(here, "..")
  : path.resolve(here, "..", "..");

function readRepoFile(relPath: string): string {
  return readFileSync(path.join(repoRoot, relPath), "utf8");
}

function stripFencedBlocks(markdown: string): string {
  return markdown.replace(/^```[\s\S]*?^```[ \t]*$/gm, "");
}

function extractFencedBlocks(markdown: string): Array<{ lang: string; body: string }> {
  const blocks: Array<{ lang: string; body: string }> = [];
  const regex = /^```([^\n]*)\n([\s\S]*?)^```[ \t]*$/gm;
  for (const match of markdown.matchAll(regex)) {
    blocks.push({ lang: match[1].trim().toLowerCase(), body: match[2] });
  }
  return blocks;
}

function githubSlug(heading: string): string {
  return heading
    .trim()
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s/g, "-");
}

function headingAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const counts = new Map<string, number>();
  for (const line of stripFencedBlocks(markdown).split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
    if (!match) continue;
    const base = githubSlug(match[1]);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return anchors;
}

function parseTableRows(markdown: string, headerPattern: RegExp, afterHeading?: RegExp): string[][] {
  const lines = stripFencedBlocks(markdown).split(/\r?\n/);
  let start = 0;
  if (afterHeading) {
    start = lines.findIndex(line => afterHeading.test(line));
    if (start < 0) return [];
  }
  for (let i = start; i < lines.length - 2; i++) {
    if (!headerPattern.test(lines[i]) || !/^\|\s*---/.test(lines[i + 1])) continue;
    const rows: string[][] = [];
    for (let j = i + 2; j < lines.length && lines[j].startsWith("|"); j++) {
      const cells = lines[j]
        .slice(1, -1)
        .split(/(?<!\\)\|/)
        .map(cell => cell.replace(/\\\|/g, "|").trim());
      rows.push(cells);
    }
    return rows;
  }
  return [];
}

function captureRegistrations() {
  const flags: string[] = [];
  const commands: string[] = [];
  const shortcuts: string[] = [];
  const tools: string[] = [];
  const virtualModels: string[] = [];

  const mockPi = {
    registerFlag(name: string) { flags.push(name); },
    registerCommand(name: string) { commands.push(name); },
    registerShortcut(key: string) { shortcuts.push(key); },
    registerTool(def: { name: string }) { tools.push(def.name); },
    registerVirtualModel(def: { provider: string; id: string }) {
      virtualModels.push(`${def.provider}/${def.id}`);
    },
    registerMessageRenderer() {},
    on() {},
  } as unknown as ExtensionAPI;

  piPersistent(mockPi);
  return { flags, commands, shortcuts, tools, virtualModels };
}

function extractParserSurface() {
  const source = readRepoFile("src/state/parse.ts");
  const optionsMatch = /const options = new Map<string, Option>\(\[([\s\S]*?)\n\]\);/.exec(source);
  assert.ok(optionsMatch, "Expected options Map in src/state/parse.ts");
  const createFlags = [...optionsMatch[1].matchAll(/^\s*\["([a-z-]+)"/gm)].map(m => m[1]);
  assert.ok(createFlags.length > 0);
  if (/name === "max-turns"/.test(source)) createFlags.push("max-turns");

  const resumeMatch = /const resumeFlags = new Set\(\[([^\]]+)\]\);/.exec(source);
  assert.ok(resumeMatch, "Expected resumeFlags Set in src/state/parse.ts");
  const resumeFlags = [...resumeMatch[1].matchAll(/"([a-z-]+)"/g)].map(m => m[1]);

  const subcommandsMatch = /const subcommands = new Set\(\[([^\]]+)\]\);/.exec(source);
  assert.ok(subcommandsMatch, "Expected subcommands Set in src/state/parse.ts");
  const subcommands = [...subcommandsMatch[1].matchAll(/"([a-z-]+)"/g)].map(m => m[1]);

  return { createFlags, resumeFlags, subcommands };
}

test("public registration surface and parser flags are documented in README and docs/REFERENCE.md", () => {
  const readme = readRepoFile("README.md");
  const reference = readRepoFile("docs/REFERENCE.md");
  const { flags, commands, shortcuts, tools, virtualModels } = captureRegistrations();

  assert.ok(flags.length >= 4 && commands.length >= 2 && tools.length >= 3 && virtualModels.length >= 2);

  for (const flag of flags) {
    assert.ok(readme.includes(`--${flag}`), `README.md missing CLI flag --${flag}`);
    assert.ok(reference.includes(`--${flag}`), `docs/REFERENCE.md missing CLI flag --${flag}`);
  }
  for (const cmd of commands) {
    assert.ok(readme.includes(`/${cmd}`), `README.md missing slash command /${cmd}`);
    assert.ok(reference.includes(`/${cmd}`), `docs/REFERENCE.md missing slash command /${cmd}`);
  }
  for (const shortcut of shortcuts) {
    assert.ok(reference.toLowerCase().includes(shortcut.toLowerCase()), `docs/REFERENCE.md missing shortcut ${shortcut}`);
    assert.ok(readme.toLowerCase().includes(shortcut.toLowerCase()), `README.md missing shortcut ${shortcut}`);
  }
  for (const tool of tools) {
    assert.ok(readme.includes(`\`${tool}\``), `README.md missing tool ${tool}`);
    assert.ok(reference.includes(`\`${tool}\``), `docs/REFERENCE.md missing tool ${tool}`);
  }
  for (const vm of virtualModels) {
    assert.ok(readme.includes(vm), `README.md missing virtual model ${vm}`);
    assert.ok(reference.includes(vm), `docs/REFERENCE.md missing virtual model ${vm}`);
  }

  const { createFlags, resumeFlags, subcommands } = extractParserSurface();
  const flagRows = parseTableRows(reference, /^\|\s*Creation flag\s*\|/);
  assert.ok(flagRows.length >= createFlags.length, "Expected full Goal flags table in docs/REFERENCE.md");

  const documentedByFlag = new Map<string, string[]>();
  for (const row of flagRows) {
    const match = /`--([a-z-]+)/.exec(row[0]);
    if (match) documentedByFlag.set(match[1], row);
  }

  for (const flag of createFlags) {
    const row = documentedByFlag.get(flag);
    assert.ok(row, `docs/REFERENCE.md flags table missing --${flag}`);
    const allowedOnResume = row[2] === "Yes";
    assert.equal(
      allowedOnResume,
      resumeFlags.includes(flag),
      `docs/REFERENCE.md resume column mismatch for --${flag}`,
    );
  }

  const persistRows = parseTableRows(reference, /^\|\s*Command\s*\|[\s\S]*Effect\s*\|/, /^###\s+`\/persist` subcommands/);
  const persistText = persistRows.map(r => r[0]).join("\n");
  for (const sub of ["/persist", "/persist on", "/persist off", "/persist status", "/persist deadline", "/persist wire"]) {
    assert.ok(persistText.includes(sub), `docs/REFERENCE.md missing ${sub}`);
  }

  const subcommandRows = parseTableRows(reference, /^\|\s*Command\s*\|[\s\S]*Effect\s*\|/, /^###\s+`\/goal` subcommands/);
  const subcommandText = subcommandRows.map(r => r[0]).join("\n");
  for (const sub of subcommands) {
    assert.ok(subcommandText.includes(`/goal ${sub}`), `docs/REFERENCE.md missing /goal ${sub}`);
    assert.equal(parseGoal(sub === "statusbar" ? "statusbar on" : sub).kind, sub, `Wrong action for /goal ${sub}`);
  }

  const typesSource = readRepoFile("src/types.ts");
  const statusMatch = /export type GoalStatus\s*=\s*([^;]+);/.exec(typesSource);
  assert.ok(statusMatch, "Expected GoalStatus union in src/types.ts");
  const statuses = [...statusMatch[1].matchAll(/"([a-z_]+)"/g)].map(m => m[1]);
  assert.ok(statuses.length >= 6);
  for (const status of statuses) {
    assert.ok(reference.includes(`\`${status}\``), `docs/REFERENCE.md missing GoalStatus \`${status}\``);
  }
});

test("documented defaults match live SessionState defaults and distinguish statusbar from customFooter", () => {
  const readme = readRepoFile("README.md");
  const reference = readRepoFile("docs/REFERENCE.md");

  const state = new SessionState();
  const snap = state.snapshot();
  const goal = state.create({ objective: "Contract check", config: {} });

  const expectedGoalDefaults = new Map<string, string>([
    ["verify-all", String(goal.verifyAll ?? false)],
    ["verify-timeout", `${goal.verifyTimeoutSec}s`],
    ["tokens", goal.tokenBudget === null ? "Unlimited (`null`)" : String(goal.tokenBudget)],
    ["wall", goal.wallBudgetSec === null ? "Unlimited (`null`)" : `${goal.wallBudgetSec}s`],
    ["waves", String(goal.maxWaves)],
    ["no-waves", String(goal.wavesDisabled)],
    ["wave-turns", String(goal.maxTurnsPerWave)],
    ["wave-context", String(goal.waveContextPct)],
    ["no-progress", String(goal.maxNoProgress)],
    ["quota-waits", String(goal.maxQuotaWaits)],
    ["quota-backoff", `${goal.quotaBackoffSec}s`],
    ["mask-bytes", String(goal.maskBytes)],
  ]);

  const refRows = parseTableRows(reference, /^\|\s*Creation flag\s*\|/);
  const refDefaults = new Map<string, string>();
  for (const row of refRows) {
    const match = /`--([a-z-]+)/.exec(row[0]);
    if (match) refDefaults.set(match[1], row[1].replace(/^`|`$/g, ""));
  }
  for (const [flag, expected] of expectedGoalDefaults) {
    assert.equal(
      refDefaults.get(flag),
      expected,
      `docs/REFERENCE.md default mismatch for --${flag}`,
    );
  }

  const cliRows = parseTableRows(reference, /^\|\s*Flag\s*\|\s*Type\s*\|\s*Default\s*\|/);
  const cliDefaults = new Map<string, string>();
  for (const row of cliRows) {
    const match = /`--([a-z-]+)`/.exec(row[0]);
    if (match) cliDefaults.set(match[1], row[2].replace(/^`|`$/g, ""));
  }
  assert.equal(cliDefaults.get("persistent"), String(snap.persistent.enabled));
  assert.equal(cliDefaults.get("persistent-deadline"), `${snap.persistent.deadlineSec / 3600}h`);
  assert.equal(cliDefaults.get("persistent-wire"), snap.persistent.wireMode);

  const readmeRows = parseTableRows(readme, /^\|\s*Flag\s*\|\s*Default\s*\|/);
  assert.ok(readmeRows.length >= 10, "Expected compact flag table in README.md");
  const readmeWallRow = readmeRows.find(r => r[0].includes("--wall"));
  assert.ok(readmeWallRow, "README.md flag table missing --wall row");
  assert.equal(readmeWallRow[1], "Unlimited", "README.md must document --wall as Unlimited by default");
  assert.doesNotMatch(readmeWallRow[0], /--wall\s+\d+[smhd]/, "README.md must not show an example duration as the --wall default");

  assert.match(readme, /\/goal statusbar[\s\S]{0,120}status line/i);
  assert.match(reference, /statusBarEnabled/);
});

test("executable /goal and /persist examples parse cleanly and create-vs-resume boundaries hold", () => {
  // A misspelled subcommand can be a valid free-form objective. Specify intent
  // independently of the sample text, including the command family and options.
  const expected = {
    "README.md": [
      { action: "goal create", persistent: true, config: { verifyCmds: ["npm test"], deliverables: ["dist/report.json"] } },
      "goal status", "persist status", "goal pause",
      { action: "goal resume", limits: { tokenBudget: 500_000 } },
      "goal clear", "persist on",
      { action: "persist deadline", seconds: 8 * 3600 },
      { action: "persist wire", mode: "auto" },
      "persist status", "persist off",
      { action: "goal create", config: { tokenBudget: 250_000, wallBudgetSec: 4 * 3600,
        verifyCmds: ["npm test", "npm run build"], deliverables: ["out/report.json"] } },
      "goal wave", { action: "goal resume", limits: { wallBudgetSec: null } },
    ],
    "docs/REFERENCE.md": [
      "persist on", "persist status", { action: "persist deadline", seconds: 12 * 3600 },
      ...["auto", "disabled", "experimental"].map(mode => ({ action: "persist wire", mode })),
      "persist off", "goal status",
      ...["on", "off", "toggle"].map(value => ({ action: "goal statusbar", value })),
      { action: "goal create", config: { verifyCmds: ["npm test"], deliverables: ["dist/out.json"] } },
      "goal pause",
      { action: "goal resume", limits: { tokenBudget: null, wallBudgetSec: null, maxWaves: 0,
        wavesDisabled: false, maxTurnsPerWave: 0, waveContextPct: "auto" } },
      { action: "goal resume", limits: { wavesDisabled: true, maxTurnsPerWave: 12 } },
      "goal wave",
      { action: "goal create", replace: true, escalatePersistent: true,
        config: { verifyAll: true, verifyCmds: ["npm test", "npm run build"] } },
      "goal clear",
    ],
    "docs/TROUBLESHOOTING.md": [
      "goal status", "goal pause", { action: "goal resume", limits: { tokenBudget: null, wallBudgetSec: null } },
      "goal wave", "persist status",
    ],
    "skills/goal-writer/SKILL.md": [
      { action: "goal create", config: {
        verifyCmds: ["npm test", "npm run check:report"], deliverables: ["reports/summary.json"],
      } },
    ],
  };

  for (const [docPath, actions] of Object.entries(expected)) {
    const actual = extractFencedBlocks(readRepoFile(docPath))
      .filter(block => ["text", "txt", ""].includes(block.lang))
      .flatMap(block => block.body.split(/\r?\n/))
      .map(line => line.trim())
      .filter(line => line.startsWith("/"))
      .map(line => {
        const match = /^\/(goal|persist)(?:\s+(.*))?$/.exec(line);
        assert.ok(match, `${docPath}: unexpected command ${line}`);
        const [, command, args = ""] = match;
        const parsed = command === "goal" ? parseGoal(args) : parsePersist(args);
        if (parsed.kind === "error") assert.fail(`${docPath}: ${line}: ${parsed.error}`);
        if (parsed.kind === "create") {
          const { objective, ...request } = parsed.request;
          assert.ok(objective.trim(), `${docPath}: missing objective`);
          return { action: "goal create", ...request };
        }
        const { kind, ...options } = parsed;
        const action = `${command} ${kind}`;
        return Object.keys(options).length ? { action, ...options } : action;
      });
    assert.deepEqual(actual, actions, `${docPath}: command actions or options changed`);
  }

  // Documented create-vs-resume boundaries
  assert.equal(parseGoal("--tokens 0 Check").kind, "error");
  assert.deepEqual(parseGoal("resume --tokens 0"), { kind: "resume", limits: { tokenBudget: null } });
  const wallCreate = parseGoal("--wall 0 Check");
  assert.equal(wallCreate.kind, "create");
  if (wallCreate.kind === "create") assert.equal(wallCreate.request.config.wallBudgetSec, null);
  assert.deepEqual(parseGoal("resume --wall 0"), { kind: "resume", limits: { wallBudgetSec: null } });
});

test("stop guidance distinguishes an aborted goal turn from cancelling a passive check", () => {
  for (const file of ["README.md", "docs/REFERENCE.md", "docs/TROUBLESHOOTING.md"]) {
    const prose = stripFencedBlocks(readRepoFile(file));
    assert.match(prose, /`\/goal pause`, then `\/goal status` to confirm `paused`/, file);
  }
  const events = parseTableRows(readRepoFile("docs/TROUBLESHOOTING.md"), /^\| Event \| Effect on active goal \|/);
  const esc = events.find(([key]) => key.includes("**Esc**"));
  assert.ok(esc, "Missing TUI Esc guidance");
  const [, effect, wall] = esc;
  assert.match(effect, /If Pi reports an aborted goal-owned run [^.]*the goal becomes `paused`/);
  assert.match(effect, /After settlement, Esc can cancel passive verification and leave the goal `active`/);
  assert.match(wall, /^Continues while `active`/);
});

test("docs/TROUBLESHOOTING.md documents the BB 0.52.0 provider-pi silent-notify boundary and explicit recovery", () => {
  const troubleshooting = stripFencedBlocks(readRepoFile("docs/TROUBLESHOOTING.md"));
  assert.match(troubleshooting, /BB `0\.52\.0`/);
  assert.match(troubleshooting, /`provider-pi`/);
  assert.match(troubleshooting, /`notify`/);
  assert.match(troubleshooting, /`--tokens`, `--wall`, or `--waves`/);
  assert.match(
    troubleshooting,
    /`\/goal --replace(?:\s+\.\.\.)?`[\s\S]*`\/goal clear`[\s\S]*`\/goal resume`|`\/goal resume`[\s\S]*`\/goal --replace(?:\s+\.\.\.)?`[\s\S]*`\/goal clear`/,
  );
});

test("documented settings.json blocks parse and take live effect via pi-config helpers", () => {
  const docs = ["README.md", "docs/REFERENCE.md", "docs/TROUBLESHOOTING.md"];
  for (const docPath of docs) {
    const seen: string[] = [];
    for (const block of extractFencedBlocks(readRepoFile(docPath))) {
      if (block.lang !== "json") continue;
      const settings = JSON.parse(block.body);
      const section = settings.piPersistent;
      if (section && "persistentModels" in section) {
        assert.deepEqual(resolvePersistentModelPatterns(settings), ["openai/example-model", "lab-series-*"], docPath);
        seen.push("models");
      }
      if (section && "customFooter" in section) {
        assert.equal(section.customFooter, false, `${docPath}: example must opt out`);
        assert.equal(resolveCustomFooterEnabled(settings), false, `${docPath}: footer still enabled`);
        seen.push("footer");
      }
      if ("compaction" in settings) {
        for (const id of ["gpt-6.3-astra", "gpt-6.3-astra-persistent"]) {
          const key = `openai/${id}`;
          // A global fallback with the same value must not mask a missing key.
          assert.equal(settings.compaction.modelOverrides?.[key]?.reserveTokens, 400_000, `${docPath}: ${key}`);
          assert.deepEqual(resolveCompactionSettings(settings, { provider: "openai", id }),
            { enabled: true, reserveTokens: 400_000 }, `${docPath}: ineffective override for ${key}`);
        }
        seen.push("compaction");
      }
    }
    const expected = docPath === "docs/TROUBLESHOOTING.md" ? ["footer"] : ["compaction", "footer", "models"];
    assert.deepEqual(seen.sort(), expected, `${docPath}: missing or duplicated settings example`);
  }
});

test("package metadata and GitHub/npm markdown links resolve cleanly", () => {
  const pkg = JSON.parse(readRepoFile("package.json")) as {
    files: string[];
    engines: { node: string };
    peerDependencies: Record<string, string>;
  };
  const readme = readRepoFile("README.md");

  assert.ok(readme.includes(pkg.engines.node), `README.md must mention Node ${pkg.engines.node}`);
  assert.ok(
    readme.includes(pkg.peerDependencies["@earendil-works/pi-coding-agent"]),
    `README.md must mention Pi ${pkg.peerDependencies["@earendil-works/pi-coding-agent"]}`,
  );
  assert.ok(readme.includes(pkg.peerDependencies.typebox), `README.md must mention typebox ${pkg.peerDependencies.typebox}`);

  const packagedEntries = new Set([...pkg.files, "LICENSE", "README.md", "package.json"]);
  const isPackagedPath = (rel: string): boolean => {
    const clean = rel.replace(/^\.\//, "");
    for (const entry of packagedEntries) {
      if (clean === entry || clean.startsWith(`${entry}/`)) return true;
    }
    return false;
  };

  const docsToCheck = [
    "README.md",
    "docs/REFERENCE.md",
    "docs/TROUBLESHOOTING.md",
    "docs/BENCHMARK.md",
    "scripts/demo/README.md",
  ];
  const anchorCache = new Map<string, Set<string>>();
  const getAnchors = (relPath: string): Set<string> => {
    let set = anchorCache.get(relPath);
    if (!set) {
      set = headingAnchors(readRepoFile(relPath));
      anchorCache.set(relPath, set);
    }
    return set;
  };

  const githubBlobPrefix = "https://github.com/amidrent/pi-persistent/blob/main/";
  const githubRawPrefix = "https://raw.githubusercontent.com/amidrent/pi-persistent/main/";

  for (const docPath of docsToCheck) {
    const body = stripFencedBlocks(readRepoFile(docPath));
    for (const match of body.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = match[1];
      if (target.startsWith("mailto:")) continue;

      if (target.startsWith(githubBlobPrefix) || target.startsWith(githubRawPrefix)) {
        const prefix = target.startsWith(githubBlobPrefix) ? githubBlobPrefix : githubRawPrefix;
        const [rawRel, fragment] = target.slice(prefix.length).split("#");
        const targetAbs = path.join(repoRoot, rawRel);
        assert.ok(existsSync(targetAbs), `${docPath}: GitHub URL target does not exist locally: ${rawRel}`);
        if (fragment && rawRel.endsWith(".md")) {
          assert.ok(
            getAnchors(rawRel).has(fragment),
            `${docPath}: GitHub URL anchor #${fragment} not found in ${rawRel}`,
          );
        }
        continue;
      }

      if (/^https?:\/\//.test(target)) continue;

      if (target.startsWith("#")) {
        const fragment = target.slice(1);
        assert.ok(getAnchors(docPath).has(fragment), `${docPath}: broken internal anchor #${fragment}`);
        continue;
      }

      const [relTarget, fragment] = target.split("#");
      const resolvedAbs = path.resolve(path.dirname(path.join(repoRoot, docPath)), relTarget);
      const resolvedRel = path.relative(repoRoot, resolvedAbs).replace(/\\/g, "/");
      assert.ok(!resolvedRel.startsWith(".."), `${docPath}: relative link escapes repo: ${target}`);
      assert.ok(existsSync(resolvedAbs), `${docPath}: broken relative link: ${target}`);

      if (docPath === "README.md") {
        assert.ok(
          isPackagedPath(resolvedRel),
          `README.md relative link "${target}" points outside npm package.files; use canonical GitHub URL instead`,
        );
      }
      if (fragment && resolvedRel.endsWith(".md")) {
        assert.ok(
          getAnchors(resolvedRel).has(fragment),
          `${docPath}: broken relative anchor ${target} (missing #${fragment} in ${resolvedRel})`,
        );
      }
    }
  }
});

test("benchmark headline figures in README.md and docs/BENCHMARK.md match the 40-trial table", () => {
  const benchmark = readRepoFile("docs/BENCHMARK.md");
  const readme = readRepoFile("README.md");

  const rows = parseTableRows(benchmark, /^\|\s*Task\s*\|\s*Arm\s*\|\s*Verdict\s*\|/);
  assert.equal(rows.length, 40, "Expected 40 trials in docs/BENCHMARK.md telemetry table");

  // Strip presentation only. Compare whole cells, never a numeric substring.
  const plain = (text: string) => text.replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1").replace(/\s+/g, " ").trim();
  function digits(cell: string, format: RegExp): number {
    assert.match(cell, format);
    return Number(cell.replace(/[^0-9]/g, ""));
  }
  const count = (cell: string) => digits(cell, /^(?:\d+|\d{1,3}(?:,\d{3})+)$/);
  const trials = rows.map(row => {
    assert.equal(row.length, 10);
    const [task, arm, verdict, wall, input, hit, output, price] = row.map(plain);
    assert.match(verdict, /^(?:PASS \(1\.0\)(?:\\\*)?|FAIL \(0\.0\))$/);
    return {
      task, arm, pass: verdict !== "FAIL (0.0)",
      tenths: digits(wall, /^\d+\.\d s$/),
      input: count(input), hitTenths: digits(hit, /^\d{1,2}\.\d%$/),
      output: count(output), mills: digits(price, /^\$\d+\.\d{3}$/),
    };
  });

  const tasks = parseTableRows(benchmark, /^\|\s*Task\s*\|\s*Domain\s*\|/).map(row => plain(row[0])).sort();
  assert.equal(tasks.length, 10);
  assert.equal(new Set(tasks).size, 10);
  function arm(name: string) {
    const matching = trials.filter(t => t.arm === name);
    assert.deepEqual(matching.map(t => t.task).sort(), tasks, `${name}: expected one trial per task`);
    return matching;
  }
  const persistent = arm("Pi Persistent Astra (v1.2.2)");
  const vanilla = arm("Pi Vanilla Astra (high)");
  const codex = arm("Codex Persistent Astra (0.178)");
  const neon = arm("AGY Neon (xhigh)");
  const solved = new Set(vanilla.filter(t => t.pass).map(t => t.task));
  assert.equal(solved.size, 9);

  // Sum tenths of seconds and thousandths of dollars before rounding. In
  // particular, $16.785 must round to $16.79, not a truncated binary float.
  const fmt = (value: number, places: number) => value.toLocaleString("en-US", {
    minimumFractionDigits: places, maximumFractionDigits: places,
  });
  function totals(list: typeof trials) {
    const sum = (field: (t: typeof trials[number]) => number) => list.reduce((n, t) => n + field(t), 0);
    const tenths = sum(t => t.tenths);
    const mills = sum(t => t.mills);
    const input = sum(t => t.input);
    const output = sum(t => t.output);
    const failed = list.filter(t => !t.pass).map(t => t.task);
    const passed = list.length - failed.length;
    const score = `${passed}/${list.length}`;
    return {
      tenths, mills, input, output, score,
      resolved: `${score} (${fmt(100 * passed / list.length, 0)}%)`,
      mean: `${Math.round(tenths / (10 * list.length))} s`,
      wall: `${fmt(tenths / 600, 1)} m`,
      tokens: `${fmt(input / 1e6, 2)} M`,
      cache: `${fmt(sum(t => t.input * t.hitTenths) / (10 * input), 1)}%`,
      generated: `${fmt(output / 1e3, 1)} K`,
      cost: `$${fmt(mills / 1000, 2)}`,
      failed: failed.join(", ") || "—",
    };
  }
  const p = totals(persistent);
  const v = totals(vanilla);
  const c = totals(codex);
  const a = totals(neon);
  const p9 = totals(persistent.filter(t => solved.has(t.task)));
  const v9 = totals(vanilla.filter(t => solved.has(t.task)));
  assert.equal(p.score, "10/10");
  assert.equal(p9.score, "9/9");
  assert.equal(v9.score, "9/9");
  assert.equal(v.failed, "batched-eval-parity");
  for (const trial of persistent) {
    const other = codex.find(t => t.task === trial.task);
    assert.ok(other && trial.mills < other.mills, `Lower cost claim failed for ${trial.task}`);
  }

  // Verify benchmark version label stays pinned to v1.2.2 in headings and summary tables
  assert.match(readme, /^## Benchmark\b.*`v1\.2\.2`/m, "README.md benchmark heading must keep v1.2.2");
  assert.match(benchmark, /^# Benchmark: Terminal-Bench[\s\S]*?`pi-persistent v1\.2\.2`/m, "docs/BENCHMARK.md must keep pi-persistent v1.2.2");

  const arms = [
    ["Pi Persistent (v1.2.2) · gpt-6.3-astra-persistent", persistent[0].arm, p],
    ["Pi Vanilla (v1.10.0) · gpt-6.3-astra (high)", vanilla[0].arm, v],
    ["Antigravity CLI (v1.6.1) · gemini-4-neon (xhigh)", neon[0].arm, a],
    ["Codex CLI (v0.178.0) · gpt-6.3-astra (persistent)", codex[0].arm, c],
  ] as const;
  const summary = parseTableRows(readme, /^\|\s*Harness & Model\s*\|\s*Resolved\s*\|/);
  const headline = parseTableRows(benchmark, /^\|\s*Arm\s*\|\s*Resolved\s*\|/);
  assert.equal(summary.length, arms.length);
  assert.equal(headline.length, arms.length);
  for (const [harness, name, stats] of arms) {
    const metrics = [stats.wall, stats.tokens, stats.cache, stats.generated, stats.cost, stats.failed];
    const row = summary.find(cells => plain(cells[0]) === harness);
    assert.deepEqual(row?.map(plain), [harness, stats.resolved, ...metrics], `README: ${name}`);
    const detail = headline.find(cells => plain(cells[0]) === name);
    assert.deepEqual(detail?.map(plain), [name, stats.resolved, stats.mean, ...metrics], `BENCHMARK: ${name}`);
  }

  // Match the operands and direction inside each claim, not loose numbers
  // elsewhere on the page (especially the pilot and archived benchmarks).
  function reduction(smaller: number, larger: number) {
    assert.ok(smaller < larger);
    return `${fmt(100 * (larger - smaller) / larger, 1)}%`;
  }
  function fields(text: string, pattern: RegExp, ...expected: string[]) {
    const match = pattern.exec(text);
    assert.ok(match, `Missing comparison: ${pattern}`);
    assert.deepEqual(match.slice(1), expected, `Incorrect comparison: ${match[0]}`);
  }
  const pair = (first: string, second: string) => `${first} vs ${second}`;
  const millions = (value: number) => `${fmt(value / 1e6, 2)}M`;
  const ratio = (more: number, less: number) => `${fmt(more / less, 2)}×`;
  function section(markdown: string, heading: RegExp) {
    const body = stripFencedBlocks(markdown).split(heading)[1];
    assert.ok(body, `Missing ${heading}`);
    return body.split(/^## /m)[0];
  }
  const short = section(readme, /^## Benchmark\b/m).split(/^- /m).slice(1).map(plain);
  const long = section(benchmark, /^### Key Takeaways/m).split(/^\d+\. /m).slice(1).map(plain);
  const [shortCodex, shortVanilla] = short;
  const [longCodex, longVanilla, longNeon] = long;
  const costDrop = `−${reduction(p.mills, c.mills)}`;
  const timeDrop = reduction(p.tenths, c.tenths);
  const prices = pair(p.cost, c.cost);
  const times = pair(p.wall, c.wall);

  fields(shortCodex, /\(Pi Persistent vs Codex Persistent on gpt-6\.3-astra\): ([^,]+), list-price equivalent (\S+) \(([^,]+), lower on all 10 tasks\)/,
    pair(p.score, c.score), costDrop, prices);
  fields(shortCodex, /, and (\S+) faster overall \(([^()]+)\)/, timeDrop, times);
  fields(longCodex, /^Pi Persistent vs Codex Persistent \([^()]*\): - Higher resolve rate: ([^.]*)\./,
    pair(p.resolved, c.resolved));
  fields(longCodex, /- Lower cost on every task: ([^()]+) \((\S+) list-price equivalent\)/, prices, costDrop);
  fields(longCodex, /- Faster & zero timeouts: ([^()]+) \((\S+)\),/, times, `−${timeDrop}`);
  fields(shortVanilla, /^Persistent vs Vanilla on Pi \(([^()]+)\):/, pair(p.score, v.score));
  fields(longVanilla, /^Pi Persistent vs Pi Vanilla \(([^()]+)\):/, pair(p.score, v.score));

  for (const text of [shortCodex, longCodex]) {
    fields(text, /(?:, |accompanied by )(\S+) fewer (?:total )?input tokens \(([^()]+)\)/,
      ratio(c.input, p.input), pair(millions(p.input), millions(c.input)));
  }
  function savings(clause: string, first: typeof v, second: typeof p) {
    fields(clause, /^(?:was|ran) (\S+) faster \(([^()]+)\) and (\S+) cheaper(?: at catalog list prices)? \(([^()]+)\)/,
      reduction(first.tenths, second.tenths), pair(first.wall, second.wall),
      reduction(first.mills, second.mills), pair(first.cost, second.cost));
  }
  for (const text of [shortVanilla, longVanilla]) {
    const all = /Across all 10 tasks(?: \(including batched-eval-parity, which Pi Vanilla failed\))?, Pi Vanilla \(high\) /.exec(text);
    const nine = /(?:; across the|\. Restricted to the) 9 tasks Pi Vanilla solved, it /.exec(text);
    assert.ok(all && nine && all.index < nine.index, "Missing Vanilla comparison scopes");
    savings(text.slice(all.index + all[0].length, nine.index), v, p);
    savings(text.slice(nine.index + nine[0].length), v9, p9);
  }
  // One subject governs both token comparisons. Do not match a valid suffix of a different claim.
  const tokenClaims = longVanilla.split(/(?<=\.) /).filter(s => /\b(?:input|output\/reasoning) tokens\b/.test(s));
  assert.equal(tokenClaims.length, 1, "Expected one Persistent vs Vanilla token comparison");
  assert.ok(p.input > v.input && p.output > v.output);
  const clauses = tokenClaims[0].split(" and ");
  assert.equal(clauses.length, 2);
  fields(clauses[0], /^Persistent mode used both more input tokens \(([^,]+), (\S+) across 10 tasks\)$/,
    pair(millions(p.input), millions(v.input)), ratio(p.input, v.input));
  fields(clauses[1], /^more output\/reasoning tokens \(([^,]+), (\S+) across 10 tasks\)\.$/,
    pair(p.generated, v.generated), ratio(p.output, v.output));
  fields(longNeon, /AGY Neon xhigh\): - Scored (\S+ \(\d+%\)) \((\S+) list-price equivalent, ([^()]+)\)/,
    a.resolved, a.cost, a.wall);
  for (const [name, content] of [["README.md", readme], ["docs/BENCHMARK.md", benchmark]] as const) {
    assert.match(content, /\bn\s*=\s*1\b/i, `${name}: missing n=1 sample-size caveat`);
    assert.match(content, /no\s+(?:prompt\/tool\s+)?ablation/i, `${name}: missing no-ablation / non-causality caveat`);
    assert.match(content, /list[- ]price/i, `${name}: missing list-price caveat`);
  }
});
