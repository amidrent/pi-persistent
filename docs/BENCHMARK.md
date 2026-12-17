# Benchmark: Codex CLI Persistent vs Pi Persistent (`GPT-6.3 Astra`)

Side-by-side comparison of **OpenAI Codex CLI Persistent** (`codex v0.178.0`, `-m gpt-6.3-astra -c model_reasoning_effort=persistent --enable goals`) and **Pi Persistent** (`pi-persistent v1.0.0` on `@earendil-works/pi-coding-agent v1.10.0`, `--model openai/gpt-6.3-astra-persistent` + `/goal --verify ... --deliverable ...`) on three identical, self-contained coding and verification tasks executed on the same Linux host with the same model (`GPT-6.3 Astra`).

## Methodology

- **Identical tasks & starting commits:** Each task (`B1`, `B2`, `B3`) is initialized as a fresh Git repository with identical source files and an immutable Node.js `assert/strict` test suite (`test.mjs`) that fails at baseline.
- **Identical objective:** Both harnesses receive the exact same task instruction and verification requirement (`node test.mjs` exits `0`, `test.mjs` unmodified).
- **Exact session-log telemetry:** All timings, request counts, tool calls, and token breakdowns are extracted directly from each harness's persisted `.jsonl` session log (`task_started` → `task_complete` for Codex; `active` → `complete` for Pi).
- **Normalized cost formula:** Both harnesses are evaluated at identical `GPT-6.3 Astra` list rates (`$8.00 / 1M` uncached input, `$0.40 / 1M` cached input, `$40.00 / 1M` output) so cost differences reflect actual token efficiency rather than billing-channel differences.
  - Codex `input_tokens` includes `cached_input_tokens`, so uncached input is computed as `input_tokens - cached_input_tokens`.
  - Pi `usage.input` is already uncached input and `usage.cacheRead` is cached input; normalized cost matches Pi's reported cost to 4 decimal places.

## Task Suite

1. **B1 — Config Parser Bugfix (`parser.mjs`, 8 test groups):** Fix inline `#` comments inside double quotes, escaped quotes/backslashes/`\n`/`\t`, duplicate section merging, CRLF handling, unterminated quote errors, empty key/section validation, and quoted numeric/boolean preservation.
2. **B2 — Token-Bucket Rate Limiter (`limiter.mjs` from `SPEC.md`):** Implement `createRateLimiter` with continuous refill, burst capacity, injected clock, backward-clock resilience, per-key isolation, `peek()` without mutation, `sweep()` TTL eviction, `cost > capacity` handling, and argument validation.
3. **B3 — 3-File DAG Scheduler & Retry Debugger (`graph.mjs`, `retry.mjs`, `runner.mjs`):** Fix cycle detection and unknown-dependency errors in topological sort, off-by-one attempt counts and linear-vs-exponential backoff without trailing sleep on final failure, and dynamic concurrency-capped DAG scheduling (dispatching newly-ready tasks without waiting for slow siblings).

## Results

| Task | Harness | Pass | Wall Time | LLM Requests | Tool Calls | Uncached In | Cached In | Cache Hit % | Output (Reasoning) | Total Tokens | Normalized Cost |
| --- | --- | :---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **B1** | Codex Persistent | PASS | 107.7 s | 10 | 9 | 12,002 | 173,209 | 93.5% | 3,212 (1,334) | 188,423 | $0.2938 |
| **B1** | **Pi Persistent** | **PASS** | **41.7 s** | **5** | 8 | **10,535** | 36,963 | 77.8% | **1,323** (187) | **48,821** | **$0.1520** |
| **B2** | Codex Persistent | PASS | 87.5 s | 7 | 6 | 10,964 | 116,350 | 91.4% | 3,491 (1,629) | 130,805 | $0.2739 |
| **B2** | **Pi Persistent** | **PASS** | **57.8 s** | **5** | 10 | 11,198 | 38,125 | 77.3% | **1,943** (485) | **51,266** | **$0.1826** |
| **B3** | Codex Persistent | PASS | 253.5 s | 18 | 17 | 34,826 | 573,938 | 94.3% | 10,335 (4,320) | 619,099 | $0.9216 |
| **B3** | **Pi Persistent** | **PASS** | **66.9 s** | **7** | 14 | **12,053** | 57,856 | 82.8% | **2,155** (237) | **72,064** | **$0.2058** |
| **Total** | **Codex Persistent** (`v0.178.0`) | **3/3** | **448.7 s** | **35** | **32** | **57,792** | **863,497** | **93.7%** | **17,038 (7,283)** | **938,327** | **$1.4893** |
| **Total** | **Pi Persistent** (`v1.0.0`) | **3/3** | **166.4 s** | **17** | **32** | **33,786** | **132,944** | **79.7%** | **5,421 (909)** | **172,151** | **$0.5404** |

### Headline Summary

- **Correctness:** `3/3` PASS for both harnesses (`0` modified test files).
- **Speed:** Pi Persistent completed all 3 tasks **2.70× faster** (`166.4 s` vs `448.7 s`; up to `3.79×` faster on B3).
- **Cost:** Pi Persistent was **2.76× cheaper** (`$0.5404` vs `$1.4893`, **−63.7%** normalized API cost) and used **5.45× fewer total tokens** (`172.2K` vs `938.3K`) with the same `32` total tool calls.
- **Standalone Multi-Turn Prompt Cache Proof (Interactive Pi TUI):** On consecutive authenticated `GPT-6.3 Astra` turns after toggling `/persist on`, Pi Persistent sustained **97.0% → 98.2% → 99.5%** live prompt cache hits (`cacheRead`: `7,977 → 8,132 → 8,277 → 8,669 → 8,844 → 8,981`) with zero HTTP 400 errors, and outgoing HTTP capture confirmed exact wire framing (`reasoning.effort: "disabled"`, `<persistent_mode>` developer block, zero `clock` or `configuration_update` on OAuth).

## Analysis & Honest Scope Limits

1. **Why Pi Persistent was faster and cheaper on B1–B3:**
   - **Lean base prompt:** Pi's initial request size was ~`7.4K` tokens vs Codex's ~`14.9K` tokens (`~2×` smaller prompt and tool surface per turn).
   - **Fewer planning round-trips:** Both harnesses executed `32` tool calls across B1–B3, but Pi completed the suite in `17` LLM requests vs Codex's `35` requests (`5.4K` vs `17.0K` output tokens).
2. **Why Codex showed higher aggregate cache hit % (`93.7%` vs `79.7%`):**
   - Codex started Turn 1 with a warmer ~`9.8K` shared prefix cache and ran `2×` more turns per task, amortizing uncached Turn 1 tokens over `10–18` turns vs Pi's `5–7` turns. On longer Pi sessions, consecutive-turn cache hit reaches `97%–99.5%`.
3. **What this micro-benchmark does NOT measure:**
   - B1–B3 are single-wave tasks (`40 s–254 s`, `< 20K` active context) and do not exercise multi-hour runs or repeated context compaction. Long-horizon compaction benchmarks comparing both harnesses should be executed once compaction preservation updates are finalized in both Pi and Codex.
