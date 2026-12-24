# README promo: show the real Pi terminal

Revision 4: replace the README video section with one standalone PNG. Keep the recordings outside the README. Same 30 s cap, legible spotlight moves, both execution paths and multiple providers. No drawn replacement UI or invented model/terminal output.

## Acceptance contract

- Use interactive Pi on the laptop, not print mode, simulated replies or a hand-written transcript. Capture the installed terminal UI and this checkout's extension in two clean copies of one small CSV project. Show the actual command entry, edits, stop check, continuation, handoff and completion. Keep private recordings and credentials out of Git. Display only approved terminal cells with their recorded positions and styles. No caption strip or editorial text in either moving format. On the PNG only, center “Pi persistent” with an italic Pi over the live Astra screen. Keep Working, the model, persistent mode and goal status legible.
- Run 1: DeepSeek Flash on OpenCode Go. Show the broken test, `/goal --verify`, first edit, failed verification and `Goal continuation` in W1. Follow through to the repair and PASS without a second user prompt.
- Run 2: explicitly a separate run on OpenAI Astra. Show `--wave-turns 3`, W2 and the previous check, then `/goal status` with the wave count and PASS. Verify the handoff in the private session. No implied automatic model switch, context exhaustion, or claim that every provider supports renewable reasoning.
- Reveal how the exercise was staged: test fixture, model instructions, scope of tests, time cuts and forced short wave. Give readers commands, constraints and the distinction between a live capture and a repeatable offline edit. Keep the recording links in `scripts/demo/README.md` only.
- Film the terminal, not title slides. Use readable contrast, feathered dimming, eased pans/zooms and ≥3 s of stable reading time on each primary result. Keep natural typing, spinner and diff changes; cut idle waits. Verify at 720 px README width. MP4 silent 1080p60 H.264 yuv420p faststart ≤10 MB. GIF 960×540, same duration, infinite seamless loop, 50 ms motion steps, target ≤2.5 MB; favor actual text quality over compression if needed (hard cap 5 MB). PNG 1600×900 ≤1 MB from a captured moment.

## Tickets and evidence

1. Curate and pin the two PTY captures, render native cells and camera from one timeline. Test the real command, diff, failure, wave number, status and loop against captured rows. Reject altered or missing captures.
   - allowedPaths: `scripts/demo/take.json`, `scripts/demo/cover.py`, `scripts/demo/wordmark.png`, `scripts/demo/film.py`, `scripts/demo/test_demo.py`, `scripts/demo/render.py`
   - verifyCmd: `.scratch/demo/bin/python -B scripts/demo/test_demo.py Timeline`
2. Render and replace the three validated files; update the adjacent README text and rebuild guide. Verify decoded holds, exact GIF timing, poster, stale URLs and missing inputs. Rebuild byte-for-byte without Pi, models or network.
   - allowedPaths: `README.md`, `scripts/demo/README.md`, `docs/assets/pi-persistent.gif`, `docs/assets/pi-persistent.mp4`, `docs/assets/pi-persistent.png`
   - verifyCmd: `.scratch/demo/bin/python -B scripts/demo/render.py && .scratch/demo/bin/python -B scripts/demo/test_demo.py && .scratch/demo/bin/python -B scripts/demo/render.py --check && npm test`

Check clean SHA, precise scope and CI privacy scan. Require fresh blind Gemini 4 Neon review of actual extracted MP4/GIF holds, motion, PNG and ffprobe timestamps on this candidate, including whether a Pi user could repeat the command and identify what the plugin did. Refresh AGY Gemini weekly quota before launching; pause until morning below 15% or if unknown. No stale approval. Manual Board approval only before any push. Roll back to the pre-promo base `6e52cea` by reverting the promo as a unit, not to the rejected illustration.
