# pi-persistent

Give Pi a goal, a way to check it, and room to keep working across turns. The extension combines renewable persistent reasoning on compatible Astra models with a session-local goal loop that works with other models too.

```text
/goal --persistent --verify "npm test" --deliverable dist/report.json Fix the report generator and rebuild the sample report
```

Pi runs the checks at a natural stopping point. If they fail, the next turn gets the evidence. In **1.1.1**, passing checks finish a new goal automatically only when Pi can also verify a change to the workspace or a listed deliverable. **Choose checks that cover the whole objective.**

## Install

Use Pi 1.10.0 or later on Node.js 22.19.0 or later. The verifier uses a POSIX shell and process groups. The package uses Pi's own peer packages and has zero runtime dependencies to install separately.

Install from npm (indexed in the [Pi package gallery](https://pi.dev/packages)):

```sh
pi install npm:pi-persistent
```

Or try it for a single session without modifying settings:

```sh
pi -e npm:pi-persistent
```

Or install directly from GitHub or a local checkout:

```sh
pi install git:github.com/amidrent/pi-persistent
pi install ./pi-persistent
```

Launch Pi normally or run `/reload`. Check `/persist status` and `/goal status`. If your `~/.pi/agent/settings.json` sets a custom `enabledModels` allowlist, add `"openai/gpt-6.3-astra-persistent"` (and/or `"openai-codex/gpt-6.3-astra-persistent"`) so `Ctrl+P` model cycling and external pickers include the virtual model. The package exposes `create_goal` while idle. It adds `get_goal` and `update_goal` only during active pursuit. The optional `/skill:goal-writer` helps draft a checkable goal.

### Migrate from pi-goal 0.1.7

1. Run `pi list` and keep the list for comparison. Note the exact source and installation scope of the old package.
2. Run `pi remove npm:pi-goal@0.1.7`, or `pi remove npm:pi-goal` if that is the recorded source. Use the same scope for removal and installation. Leave unrelated packages, including `pi-extensible-workflows` and `@piewf/*`, in place.
3. Install this package. Compare `pi list` with the previous list. Check normal startup and `/reload` for a single `/goal` command and no extension or shortcut diagnostics. In RPC, check `get_commands`.
4. Recreate any unfinished objective explicitly. The two packages have different session state formats.

To roll back a local install, save any objective you need, use `/goal clear` and `/persist off`, then run the following commands from the same parent directory. For a Git install, remove the exact installed source instead.

```sh
pi remove ./pi-persistent
pi install npm:pi-goal@0.1.7
```

Reload Pi and check the package list again.

## Persistent reasoning

Use `/persist on`, press **Alt+Shift+P**, start Pi with `--persistent`, or select `openai/gpt-6.3-astra-persistent` or `openai-codex/gpt-6.3-astra-persistent`. The virtual models appear in the model picker and RPC catalog when the provider is available. Each routes only to its own provider's physical `gpt-6.3-astra`.

Run `pi --list-models astra` to compare the physical and virtual entries. Before the first response, each alias inherits the context window, output limit and input types from its own provider. Stock Astra shows `272K` / `128K`. In `models.json`, a custom `models` entry **replaces** the defaults, so setting only `contextWindow` to `1000000` yields `1M` / `16.4K` and text input. Use `modelOverrides` instead to change only the window and keep `128K` output and image input. The aliases sync with Pi's live registry on session start without switching models.

| Control | Effect |
| --- | --- |
| `/persist` or `/persist on\|off` | Toggle or set mode. Off switches an owned virtual model back to physical Astra. |
| `/persist status` | Show ownership, route, wire settings, deadline and effort history. |
| `/persist deadline 8h` | Set the renewable reasoning deadline. The default is 24 hours, renewed with 12 hours remaining. |
| `/persist wire auto\|disabled\|experimental` | Select encoding on the OpenAI API-key route. Changing this resets the remembered fallback. |
| `--persistent-deadline 8h`, `--persistent-wire auto` | Set CLI defaults for a fresh session. Saved choices take precedence on restore. |
| `--persistent-all-openai` | Opt other Responses models into wire handling. Check provider compatibility first. |

`/goal --persistent` enables reasoning for the goal if it was off. Completing, clearing or replacing that goal releases the setting it owns. Pausing retains it. An explicit `/persist on` or selection of a persistent virtual model takes manual ownership. Later goal changes then leave reasoning on. `/persist off` always unlinks it.

Persistent reasoning by itself does not create an autonomous goal. The renewable deadline is separate from the hard `--wall` limit.

### Wire behavior and evidence

| Route | Behavior |
| --- | --- |
| OpenAI Codex Responses | On compatible models, pin the first request effort and replay positional effort changes, including prior ordinary changes. Persistent effort is encoded as `disabled`. |
| OpenAI Responses with ChatGPT sign-in | Set top-level `reasoning.effort` to `disabled`. Omit effort updates and the hosted clock. |
| OpenAI Responses with an API key | Use positional updates when supported. In auto mode a correlated HTTP 400 rejecting `disabled` permits one replacement request with `reasoning.experimental.persistent.deadline` set to `24h` and one hosted clock. |
| Other models and third-party virtual routers | Leave the outgoing payload alone by default. |

Developer instructions are added at stable positions on the wire. A renewal or deactivation adds a new notice. The leading prompt and saved conversation stay free of these controls. Previously activated windows replay their history until reset. Idle sessions that never enabled the mode pass through unchanged.

The wire value `disabled` is intentional. The 1.0 release recorded HTTP 200 responses and 97.0%–99.5% consecutive-turn prompt cache hits in authenticated Astra sessions. Those measurements are not a guarantee for a different session or release. The 1.1 tests check the exact serialized prefix with Pi's WebSocket comparator, not a hosted provider's cache-hit rate.

## Benchmark (`Codex Persistent` vs `Pi Persistent`)

On a 3-task head-to-head coding & verification benchmark (`GPT-6.3 Astra`, identical repos & immutable test suites), both harnesses achieved **3/3 PASS**:

| Harness | Pass | Total Wall Time | LLM Requests | Tool Calls | Total Tokens | Normalized Cost |
| --- | :---: | ---: | ---: | ---: | ---: | ---: |
| Codex CLI Persistent (`v0.178.0`) | 3/3 | 448.7 s | 35 | 32 | 938,327 | $1.4893 |
| **Pi Persistent (`v1.0.0`)** | **3/3** | **166.4 s** (`2.70×` faster) | **17** | **32** | **172,151** (`5.45×` fewer) | **$0.5404** (`−63.7%`) |

See [docs/BENCHMARK.md](docs/BENCHMARK.md) for per-task breakdowns, cache-hit analysis, and scope limits (single-wave tasks; long-horizon compaction runs remain separate).

## Goals

```text
/goal --tokens 250k --wall 4h --verify "npm test" --verify "npm run build" --deliverable "out/report.json" Finish the report
/goal status
/goal pause
/goal resume --tokens 500k
/goal wave
/goal clear
```

- `/goal` and `/goal status` show the objective, usage, wave and latest verification result. `/goal statusbar [on|off|toggle]` persists the footer preference.
- `/goal pause` stops pursuit. `/goal resume` starts a turn when idle. A budget-limited goal requires raising or clearing the exhausted limit. Use `--tokens 0` on resume, `--wall 0` or `--waves 0` to clear a limit. `--no-waves` also permits resuming after a wave cap.
- `/goal wave` requests a fresh context at the next eligible boundary. The session and thread stay the same. The handoff includes the contract, progress, last check and bounded Git status. A snapshot embedded in the compaction can recover the wave even if the following write is interrupted.
- `/goal clear` removes the current goal. To replace unfinished work directly, use `/goal --replace <objective>`. Only the interactive TUI can prompt for confirmation. RPC, BB and print mode refuse implicit replacement immediately.
- Use quotes around values containing spaces. A standalone `--` ends option processing. Durations accept seconds, `s`, `m`, `h` or `d`. Token counts accept `k` or `m`.

| Creation flags | Defaults and meaning |
| --- | --- |
| `--persistent`, `--no-persistent` | Request linked reasoning or leave manual settings alone. |
| `--verify "command"`, `--deliverable path` | Repeat either. All commands must exit zero and all artifacts must exist and be nonempty. |
| `--verify-timeout 120s` | One deadline for fingerprinting, commands, artifact checks and the final fingerprint, capped by the remaining `--wall` time. An exhausted budget wins over a pass. |
| `--tokens N`, `--wall 2h` | Unlimited by default. Accounting includes tool turns and cache tokens. Pauses and quota waits are excluded from active wall time. |
| `--wave-turns 0` | No turn-count rotation by default. A positive integer rotates after that many assistant turns, not tool calls. `--max-turns` is an alias; use only one spelling. |
| `--wave-context auto` | Rotate near Pi's compaction threshold. Use an integer from `1` to `100`, optionally followed by `%`, for a fixed percentage of the full window. |
| `--waves 10`, `--no-waves` | Start at wave 1. Zero means unlimited waves. Disabling automatic rotation still allows manual rotation. |
| `--no-progress 3` | Block on repeated normalized verification failures, repeated unchanged prose or empty replies. |
| `--quota-waits 3`, `--quota-backoff 60s` | Retry quota errors from an idle timer with increasing delays capped at four times the base. Zero waits disables retries. |
| `--mask-bytes 6144` | Shorten large text tool results during pursuit. Zero disables masking. |

Without mechanical checks, completion requires `update_goal` after a review of the actual results. With checks, Pi captures a baseline before starting pursuit. If nothing changed or the baseline is incomplete, use `update_goal` after confirming the objective is satisfied. The checks still have to pass. Older version 1 snapshots without a baseline retain their original completion rules.

Other provider errors block the goal. A reload pauses active pursuit. Resume, fork and tree navigation recover the latest valid snapshot on the selected branch.

### When a wave rotates

By default, a long sequence of tool calls can stay in the same wave. `auto` rotates when estimated usage reaches 85% of `contextWindow - reserveTokens`, rounded down. For a 1,000,000-token window with 400,000 reserved, that is **510,000 tokens**. Pi's current settings for the selected model take precedence over the global reserve, then the 16,384-token default. A virtual selection does not use an override for the physical model. If automatic compaction is off or the reserve consumes the whole window, the threshold is 75% of the full window. Unknown usage after compaction does not trigger a context-based wave.

Saved goals keep their original triggers, including the 1.0.2 defaults of 15 turns and 75%. Change them on resume with `/goal resume --wave-turns 0 --wave-context auto`. This does not reset turn counts or lift exhausted budgets. To opt into the previous behavior for a new goal, pass `--wave-turns 15 --wave-context 75%`.

After Pi compacts an active goal, a fixed copy of the objective, checks, deliverables, budget usage and latest verification evidence follows the retained conversation. Wave handoffs carry the same evidence. Both can include up to five recent masked-log paths and a short index of up to ten tool calls, prioritizing unresolved ones. The index contains only tool names, call IDs and statuses, never arguments or output. Recheck the files and rerun relevant checks before relying on past results.

### Verification and privacy

`--verify` runs trusted shell commands with your permissions in the workspace. Commands can run more than once. Keep them repeatable and keep secrets out of goals, commands and logs. The extension stops at the first failed command, captures up to 1 MiB of combined output and checks artifacts **after** commands finish. Deliverable paths must be relative and stay inside the workspace, including nested symbolic links.

The SHA-256 fingerprint covers Git state and changed content, or a sorted walk outside Git, plus explicitly listed artifacts even when ignored by Git. Files over 10 MiB, walks over 20,000 entries and other incomplete observations disable reuse of both passes and failures. Name ignored inputs explicitly when they affect a check. External services are outside the fingerprint. Resume a blocked goal to retry after a change outside the workspace.

Masking shortens top-level shell and unstructured text observations. It preserves `bash` and `powershell` structured results and skips `read`, nested tool calls and other structured results. Shortened text keeps up to 20 leading and 35 trailing lines, with UTF-8-safe byte trimming. Full logs are private files under `<os.tmpdir()>/pi-persistent-logs/<sessionId>/` outside the workspace. Very small limits can omit the path from the shortened observation. Recent paths can still appear in goal snapshots and model context. Logs may contain sensitive output and remain until removed or cleaned by the operating system.

### Cancellation and RPC

Use Escape or Ctrl+C in the TUI, or `/goal pause` or `/goal clear` in either interface. Pause and clear abort goal-owned work, including pending starts. A goal created or resumed during unrelated work waits for idle; cancelling it leaves that work running.

Streaming abort pauses the goal. An abort during `update_goal` reaches the verifier through Pi's native signal. Cancellation and timeouts stop the shell verifier's detached process group. Git probes stop the direct Git child; filesystem checks observe deadlines between operations.

Normal autonomous continuations happen before settlement. Quota waits settle immediately and run on a cancellable timer. New input, another run, a session switch or shutdown cancels the wait. BB Stop closes the RPC session. In standalone Pi 1.10.0 RPC, raw `abort` alone does not signal an already running natural-yield verification or idle timer. Send `/goal pause`, `/goal clear` or close stdin for those cases.

## Development

The contract suite targets Pi 1.10.0. From a fresh checkout, install the development dependencies and pinned Pi peers, then run the checks in Bash.

```bash
npm install --no-save --no-package-lock --include=dev \
  typescript@5.9.3 @types/node@22.19.19 \
  @earendil-works/pi-coding-agent@1.10.0 @earendil-works/pi-agent-core@1.10.0 \
  @earendil-works/pi-ai@1.10.0 @earendil-works/pi-tui@1.10.0 typebox@1.3.27
npm run typecheck
npm test
node --test --experimental-test-coverage dist-test/test/{controls,invariants,loop,masking,parse,pbt,pi-config,render,verify,wire}.test.js
npm run check
npm run test:mutants
```

The load check intentionally searches for a nonexistent model. The mutation runner uses a disposable copy, requires a green baseline and accepts a kill only when the expected assertion fails in a compiled test. The CLI and RPC tests use temporary profiles and only loopback HTTP. No hosted model credentials are required. See the [1.1 specification](docs/SPEC_V1_1.md) and [implementation tickets](docs/TICKETS_V1_1.md) for the original seven mutations and acceptance criteria. The 1.1.1 suite adds mutations for structured shell results, wall-limit precedence and zero-edit completion.

MIT licensed. See [LICENSE](LICENSE).
