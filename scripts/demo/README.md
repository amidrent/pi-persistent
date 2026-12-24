# How Pi checks a CSV repair

The [29-second README animation](../../docs/assets/pi-persistent.mp4) illustrates `/goal --verify "npm test" Fix CSV export`. It is not a recording, benchmark or replica of Pi's terminal. The rows, test output and context gauge are illustrative. The build does not run Pi or contact a provider.

A failed check at a natural stop gives the next turn evidence to act on. It does **not** trigger a new wave by itself. As context fills up, the [handoff](../../src/harness/prompts.ts) carries the objective, check and failure into fresh context in the same session. The agent changes the file and passes the check. See the [goal rules](../../README.md#goals) for budgets, no-progress stops and what qualifies as a change.

The end card shows alternative provider/model choices for `/goal`, not an automatic switch. The goal loop works independently of [renewable reasoning on compatible Astra routes](../../README.md#persistent-reasoning). The [cross-model pilot](../../docs/BENCHMARK.md) includes a DeepSeek Flash run with `/goal`.

## Rebuild offline

Reference build: Linux x86-64, Python 3.12.3, Pillow 12.3.0 (FreeType 2.14.3), `fonts-inter` 4.0 and `fonts-dejavu-core` 2.37 under `/usr/share/fonts`, `ffmpeg` and `ffprobe` N-125907-ga7e72069f1-20260802 with libx264 core 165. Matching binaries and fonts matter for byte comparison. These are demo tools only; the npm package does not depend on them.

From the repository root, prepare a local environment once:

```sh
uv venv .scratch/demo --python 3.12
uv pip install --python .scratch/demo/bin/python Pillow==12.3.0
```

With the tools installed, no network or account is needed. Run one export at a time:

```sh
# Validate the checked-in media and inspect decoded frames.
.scratch/demo/bin/python -B scripts/demo/test_demo.py
# Rebuild in .scratch and compare all three files without overwriting them.
.scratch/demo/bin/python -B scripts/demo/render.py --check
# After an intentional edit, regenerate docs/assets/pi-persistent.{mp4,gif,png}.
.scratch/demo/bin/python -B scripts/demo/render.py
```

`film.py` defines the artwork, reading holds and six eased moves. `render.py` renders 1,740 frames at 60 fps, samples every third frame during motion for the looping GIF and coalesces stationary frames. It validates all three files before installing any of them. The [PNG](../../docs/assets/pi-persistent.png) also works without playback.

## Inspect the edit

View the [GIF](../../docs/assets/pi-persistent.gif) and MP4 at 720 px wide. Compare the missing row at 2 s with the repaired row at 21 s. Check the command (6 s), failed stop check (11 s), wave handoff (16 s), provider choices and installation command (26 s). Watch the moves around 4, 9, 14, 19 and 24 s and the return at 28.1–28.9 s for jumps or palette flicker. To inspect the handoff in the encoded video:

```sh
ffprobe -v error -show_streams docs/assets/pi-persistent.mp4
ffmpeg -v error -ss 16 -i docs/assets/pi-persistent.mp4 -frames:v 1 -vf scale=720:405 .scratch/handoff.png
```
