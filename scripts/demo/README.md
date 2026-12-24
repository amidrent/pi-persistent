# Two real Pi sessions, one CSV bug

The [30-second edit](../../docs/assets/pi-persistent.mp4) uses the interactive Pi 1.11.0 terminal with this checkout of pi-persistent 1.2.2. These are two separate model runs, not a model switch. Both start from the same small Git fixture. The exercise is staged; the models, tool calls, test exits and extension events are real.

| Time | What to look for in Pi |
| --- | --- |
| 0–5.5 s | `!npm test` fails on the missing header. The user enters `/goal --verify "npm test" Add CSV headers`. |
| 5.5–10 s | DeepSeek Flash adds the header. Its reply describes the edit. Pi checks the result at that stopping point. |
| 10–17 s | `Goal continuation W1`: the next case failed. Without another user prompt, DeepSeek adds field quoting. `Goal complete W1` and `PASS` follow. |
| 17–22 s | New session, original files. Astra runs with persistent reasoning and an explicit `--wave-turns 3` limit. |
| 22–30 s | `Goal wave rotated W2` carries the goal and the failed check. The repair passes. `/goal status` reports `Wave 2/10` and `Last check · PASS`. |

The turn limit makes a real handoff visible on a tiny task. The failure kept the goal open; it did not itself force a rotation. The [handoff](../../src/harness/prompts.ts) in the second run contained `FAIL: quote items with commas`. The goal loop works across providers; the Astra reasoning mode is separate.

## Try the exercise

In a fresh directory, create these three files. Use a new copy for each run. No npm dependencies are needed.

`package.json`:

```json
{"name":"csv-export","version":"1.0.0","type":"module","scripts":{"test":"node test.js"}}
```

`export.js`:

```js
export function csv(item, qty) {
  return item + "," + qty;
}
```

`test.js`:

```js
import { csv } from "./export.js";
function check(ok, name) {
  if (!ok) {console.error("FAIL: "+name);process.exit(1)}
  console.log("PASS: "+name);
}
check(csv("apple",3).startsWith("item,qty\n"),"CSV header");
check(csv("apple",3)==="item,qty\napple,3","simple row");
check(csv("red, ripe",2)==='item,qty\n"red, ripe",2',"quote items with commas");
```

Only these three cases are verified, not general CSV compliance. Initialize Git and commit the fixture. With the [extension installed](../../README.md#install), select a model you have access to. The recording used `--tools read,edit`, low thinking, and this additional instruction via `--append-system-prompt`:

> This is an isolated exercise with three local files. Only work in export.js, the implementation. Do not read or alter test.js or package.json. Work incrementally, one minimal change per iteration. Begin by reading export.js and implementing the requested header. The project test runner is managed by the Pi extension, so after each edit yield a one-line factual description of the change (no claims of passing tests). If a check comes back with more failures, fix what it reports. No extra tools, external paths or dependencies.

First run: `opencode-go/deepseek-v4.1-flash`. Enter `!npm test`, then `/goal --verify "npm test" Add CSV headers`. Second run: `openai/gpt-6.3-astra` with `pi --persistent`. Enter `/goal --verify "npm test" --wave-turns 3 Add CSV headers`. Press **Ctrl+O** after starting each goal to expand tool results and verification details. Use `/goal status` after completion. A new run can take different steps and consume provider quota.

## Source and offline edit

Pi ran in a 68-column × 16-row pseudo-terminal, in fullscreen mode with the dark theme. We replayed the output chunks in order through `@xterm/headless` 5.5.0. [`take.json`](take.json) stores the selected screen states, not the private session or raw terminal stream. Each run maps output indices to `[elapsedMilliseconds, rowIds]`. Rows contain `[column, styleId, characters]` runs, omitting unstyled blank space. Styles are foreground/background RGB and attribute flags. `film.py` checks the input digest before drawing. The terminal text, positions, colors and cursor come from Pi. The edit changes font rasterization, exposure, focus and timing. We cut waits and intermediate output, condensed typing and held key results for reading. There is no caption track or text over the recorded UI.

The static README cover uses event 189 of the Astra take, while Pi is editing `export.js`. `cover.py` lights the terminal behind a centered wordmark. The italic Pi is Libron Bold Italic; persistent is Source Serif Pro Semibold. `wordmark.png` stores only the lettering mask, so neither typeface is needed to reproduce the poster.

Reference build: Linux x86-64, Python 3.12.3, Pillow 12.3.0 (FreeType 2.14.3), `fonts-dejavu-core` and `fonts-dejavu-extra` 2.37 under `/usr/share/fonts`, `ffmpeg` and `ffprobe` N-125907-ga7e72069f1-20260802 with libx264 core 165. Matching tool and font builds matter for byte comparison. These are not package dependencies.

From the repo root, prepare an isolated environment once:

```sh
uv venv .scratch/demo --python 3.12
uv pip install --python .scratch/demo/bin/python Pillow==12.3.0
```

Then run offline, one export at a time. No model account, Pi installation or network is needed to reproduce the edit:

```sh
.scratch/demo/bin/python -B scripts/demo/test_demo.py
.scratch/demo/bin/python -B scripts/demo/render.py --check
# To replace all three assets after an intentional edit:
.scratch/demo/bin/python -B scripts/demo/render.py
```

The renderer validates the candidates before replacing any asset. `--check` rebuilds under `.scratch` and compares the files byte for byte. Check the [GIF](../../docs/assets/pi-persistent.gif), MP4 and [poster](../../docs/assets/pi-persistent.png) at 720 px wide. Inspect the continuation (11 s), handoff (23 s), final status (28 s) and loop seam. For example:

```sh
ffprobe -v error -show_streams docs/assets/pi-persistent.mp4
ffmpeg -v error -ss 23 -i docs/assets/pi-persistent.mp4 -frames:v 1 -vf scale=720:405 .scratch/handoff.png
```
