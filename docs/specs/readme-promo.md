# README promo: keep the goal, check the work

Base: `6e52cea087758551305c6615296448f34d7c93fb`. Fast profile, manual approval.
Implement with GPT-6.3 Astra in the isolated laptop checkout. Replace the 24 s HTTP 413 edit, not the extension. No runtime, package, benchmark or CI changes.

## Editorial contract

One silent, English, **illustrative animation**, not a live recording or benchmark. The README must say so next to the GIF. Use one small, concrete task throughout: fix a CSV export that drops the header. Let the viewer follow the same missing header from complaint to passing test. No fabricated terminal capture, private logs or model calls in the build.

| Seconds | Single focus | What the viewer sees |
| --- | --- | --- |
| 0–4 | Premature stop | The agent says “Done.” The exported CSV still lacks its header. Show the missing row, not a log. |
| 4–9 | Set the stop condition | Rewind to the task with pi-persistent: `/goal --verify "npm test" Fix CSV export`. Emphasize the check. |
| 9–14 | In-session stop gate | At the next attempted stop, `npm test` fails: “Missing header”. The goal stays active; Pi feeds the failure back into the next turn. |
| 14–19 | Supervisor handoff | As context fills, follow the goal, check and failure from Wave 1 into fresh Wave 2 in the same session. The failed test alone does not trigger rotation. |
| 19–24 | Recover and verify | Wave 2 checks the workspace, restores the header, then reruns the same test. Show the changed CSV and PASS before “Goal complete”. |
| 24–29 | Choice of model | Show `/goal` with two provider/model choices: OpenAI · Astra and OpenCode Go · DeepSeek Flash. Co-display `pi install npm:pi-persistent` on that same end card for the entire hold. |

Windows include transitions. Start on the opening hold. Use 0.8 s moves centered on 4, 9, 14, 19 and 24 s, then return to the opening at 28.1–28.9 s. All content settles by the end of each move (including PASS then completion on entry to the fifth hold).

Show verification and wave recovery as two behaviors of `/goal`, not two wire modes or an automatic model switch. Model choice applies to the goal loop; do not imply every provider supports Astra's renewable reasoning. No claims of unlimited retries, guaranteed completion or unattended restart. Cross-check `src/harness/loop.ts`, `src/harness/prompts.ts`, README Goals and the cross-model pilot in `docs/BENCHMARK.md`.

## Acceptance criteria

- One shared 29 s timeline (hard cap 30 s). Use an original, sparse workspace with one focal region per beat. Dim surrounding context while keeping the active region crisp. Use eased pans and zooms with continuous position and zero velocity at rest. No hard cuts, snapping glyphs, flashing, jitter, frozen motion or abrupt loop reset.
- Hold each essential focus fully legible and stationary for at least 3 s, excluding transitions. Keep related labels together, not a succession of micro-cuts. At 720 px display width essential text is at least 16 px (43 px on the 1920 master), with contrast ≥4.5:1, ≥4% canvas margins, no clipping or overlaps. Use words or symbols as well as color for FAIL/PASS.
- Silent fast-start MP4: 1920×1080 H.264 yuv420p, 60 fps CFR, 1,740 decoded frames, monotone evenly spaced timestamps, ≤9,999,999 bytes. No audio stream.
- Infinite GIF: 960×540, same shots and holds, 29,000 ms total, clean loop seam, stable palette, ≤2,500,000 bytes. Sample motion at least every 50 ms; coalesce static holds, not movement. No stepping or color shimmer. PNG: 1600×900, ≤999,999 bytes, self-contained problem/solution preview legible without playback.
- Keep all three existing asset URLs. Replace stale alt text, duration, caption and poster label. Document the actual offline rebuild environment and how to inspect the animation. No dependency on the old capture or new npm dependencies.

## Atomic tickets (run in order from the pinned spec commit)

Use a local `.scratch/demo` Python environment with Pillow 12.3.0 and the laptop fonts, ffmpeg/libx264 and ffprobe (N-125907-ga7e72069f1-20260802). Record those versions in ticket 3, superseding the old capture setup. Keep review evidence outside tracked files.

1. **Author the shared timeline and poster.** Replace the recording-driven storyboard and camera with deterministic illustration, focus and motion. Retire the superseded screens.json fixture from the build and Git tree (preserved in base history). Test beat ordering, hold times, geometry, loop continuity and fail/pass order independently of committed media.
   - allowedPaths: `scripts/demo/film.py`, `scripts/demo/test_demo.py`, `scripts/demo/screens.json`
   - verifyCmd: `.scratch/demo/bin/python -B scripts/demo/test_demo.py Timeline`
2. **Export and verify the three assets together.** Adapt GIF sampling, validation and decoded-frame tests. Retain offline byte comparison and fail before replacing any asset on render or validation error. Test corrupt timing, a missing required font, encoder failure and actual decoded focus regions, not just source frames.
   - allowedPaths: `scripts/demo/render.py`, `scripts/demo/test_demo.py`, `docs/assets/pi-persistent.mp4`, `docs/assets/pi-persistent.gif`, `docs/assets/pi-persistent.png`
   - verifyCmd: `.scratch/demo/bin/python -B scripts/demo/render.py && .scratch/demo/bin/python -B scripts/demo/test_demo.py && .scratch/demo/bin/python -B scripts/demo/render.py --check`
3. **Publish locally in the README.** Update only the demo block and rebuild guide. Check links against local assets and preview the rendered block at README width, without fetching the old remote GIF.
   - allowedPaths: `README.md`, `scripts/demo/README.md`
   - verifyCmd: `git diff --check 6e52cea087758551305c6615296448f34d7c93fb && .scratch/demo/bin/python -B scripts/demo/test_demo.py && npm test`

## Release gates and rollback

- On the clean committed candidate rerun `npm test`, the demo suite and `render.py --check`. Check exact diff scope, whitespace, privacy and secrets. Save the candidate SHA, tool versions, sizes and decoded timing. Reject stale documentation, broken links, unsafe partial replacement or any visual/format failure.
- Immediately before **each** Gemini review, refresh the AGY Gemini 7-day quota on the reviewing account. If remaining quota is below 15%, do not launch; pause until morning and recheck. Unknown or stale quota is not clearance. No model substitution or self-approval.
- Require independent blind **Gemini 4 Neon** review of the exact committed candidate. Supply the brief, paths and SHA, not author conclusions. The reviewer must inspect actual `ffmpeg` extracts from MP4 and GIF (all holds, transition sequences and loop boundary), PNG and `ffprobe` metadata. Check readability at README width, dwell, cadence and story comprehension including the provider distinction. Record timestamped observations and verdict. Source-only review or metadata alone cannot pass. Fix blockers, rerender and review the new SHA.
- Only after green L1, hygiene, local preview and independent approval may the Board receive `ready_to_promote`. Wait for explicit owner approval there before any GitHub push. No release or tag.
- Rollback: before promotion leave the base untouched. After promotion revert the implementation commits in reverse order as one change, restoring the old assets, scripts and README together; run the restored demo checks and `npm test` before submitting through the same approval gate.
