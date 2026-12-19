# Pi fixes itself — the 24-second edit

This staged repair uses a local test server. The patch exists only in the demo workspace. Astra ran in Pi 1.10.0 with pi-persistent v1.2.1 and worked on a copy of v1.2.0. The copy included two [HTTP 413 regression cases](../../test/rpc-integration.test.ts) from v1.2.1, the server fixture and a diagnostic that reports observed requests and goal state.

The recorded command was `/goal --verify 'bash verify.sh' Fix HTTP 413 recovery in pi-persistent`. The demo’s `verify.sh` ran the two cases. Both failed initially. Astra changed only `src/harness/loop.ts`. The same tests then passed:

- Waves enabled: the local RPC session makes one handoff (W1 → W2) and blocks on the second 413. Two requests total.
- Waves disabled: the session blocks on the first 413 and stays in W1.

Astra’s editing session stayed in W1 and completed its goal. The result covers these two cases. A new live run can produce a different edit.

## Rebuild offline

The build uses the checked-in terminal cells and local tools. It runs offline without Pi or an account. Reference setup: Linux x86-64 (Ubuntu 24.04), Python 3.12, Pillow 13.0.0, `ffmpeg` and `ffprobe` 6.1.1 with libx264 (core 164), `fonts-dejavu-core` and `fonts-dejavu-extra` 2.37, `fonts-inter` 4.0. The renderer expects the distro's DejaVu Sans and Mono TTFs and Inter Display SemiBold OTF under `/usr/share/fonts`. These tools stay outside the npm package.

From the repository root, prepare a separate environment once (or use an existing one with this Pillow wheel):

```sh
uv venv .scratch/demo --python 3.12
uv pip install --python .scratch/demo/bin/python Pillow==13.0.0
```

Then, with no network needed:

```sh
.scratch/demo/bin/python -B scripts/demo/test_demo.py
.scratch/demo/bin/python -B scripts/demo/render.py --check
# To replace the three files in docs/assets instead of comparing:
.scratch/demo/bin/python -B scripts/demo/render.py
```

Run one export at a time. `--check` rebuilds in `.scratch`, decodes and validates the outputs, then compares them byte for byte with the checked-in files. Use matching tool and font builds for that comparison. The default mode replaces files only after all three candidates validate. A changed capture, missing input, failed encoder, broken loop or format mismatch is an error.

## Source and edit

The private recording was replayed at 96 columns × 28 rows using xterm.js, applying the recorded output chunks in order. `screens.json` contains only selected terminal cells. `states` maps output-event numbers to 28 row indices. Each row holds `[column, style index, text]` runs; styles encode foreground/background RGB and bold, italic, underline or reverse flags. Empty regions include omitted paths, usage details and unrelated output. The raw terminal stream and session stay private. `film.py` pins the reviewed selection by SHA-256.

The cold open and the detailed 413 branch use Pi's expanded history from the same recording (events 1296 and 1399). The edit cuts back to the actual prompt, skips waits and magnifies the native diff and results. The local diagnostic at event 1212 is distinct from the outer `Goal complete` and `Last check · PASS` at event 1280. Bottom captions and the install command are editorial, outside the recorded text. The poster uses crops of the Pi logo and RPC output. The silent MP4 renders the camera moves at 60 fps; the looping GIF samples fewer intermediate positions on the same timeline.
