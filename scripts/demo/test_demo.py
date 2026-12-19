"""Fast offline checks on the reviewed input, the cut and the committed media."""

import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image, ImageChops, ImageSequence, ImageStat

import film
import render


def line(state, y):
    cells = [" "] * 96
    for x, _, text in film.TAKE["rows"][film.TAKE["states"][str(state)][y]]:
        cells[x:x + len(text)] = text
    return "".join(cells).strip()


class Demo(unittest.TestCase):
    def test_reviewed_capture(self):
        raw = (film.HERE / "screens.json").read_bytes()
        for corrupt in (raw[:-1], raw.replace(b"2 requests", b"3 requests")):
            with self.assertRaises(ValueError):
                film.capture(corrupt)
        self.assertIn("not ok 1 - RPC HTTP 413", line(1296, 12))
        self.assertIn("/goal --verify 'bash verify.sh'", line(159, 23))
        self.assertIn("this.lastStatus === 413", line(1399, 18))
        self.assertIn("await this.rotate(at)", line(910, 4))
        self.assertEqual(line(1212, 11), "# Local RPC | W1 → W2 | 2 requests | blocked")
        self.assertEqual(line(1212, 14), "# pass 2")
        self.assertIn("Goal complete", line(1280, 16))
        self.assertEqual(line(1280, 18), "Last check · PASS")

    def test_rpc_hold(self):
        # Keep the full diagnostic in focus, away from the feathered right edge.
        for tick in range(16 * 60, 18 * 60):
            t = tick / 60
            self.assertEqual(next(n for at, n in reversed(film.CUTS) if at <= t), 1212)
            left, _, width, (lo, hi, _) = film.camera(t)
            self.assertTrue(lo <= 11 and hi >= 12)
            self.assertTrue(left < 1 and left + width * .94 >= 45)
        self.assertEqual(film.frame(0).tobytes(), film.frame(23.95).tobytes())

    def test_media(self):
        render.validate(render.ASSETS)
        # Compare both decoded RPC shots to the lossless terminal master, not
        # just to one another. The crop spans the two local diagnostic rows.
        expected = render.thumbnail(film.frame(17))
        data = subprocess.check_output(["ffmpeg", "-v", "error", "-ss", "17", "-i", render.ASSETS / render.MP4,
                                        "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])
        video = render.thumbnail(Image.frombytes("RGB", (1920, 1080), data))
        with Image.open(render.ASSETS / render.GIF) as gif:
            elapsed = 0
            for frame in ImageSequence.Iterator(gif):
                elapsed += frame.info["duration"]
                if elapsed > 17000:
                    break
            for shot in (video, gif.convert("RGB")):
                diff = ImageChops.difference(expected, shot).crop((40, 187, 890, 256))
                self.assertLess(max(ImageStat.Stat(diff).mean), 6)

    def test_poster_has_clear_margins_around_the_two_rpc_rows(self):
        with Image.open(render.ASSETS / render.PNG) as poster:
            for top in (213, 355):
                margin = poster.crop((72, top, 1528, top + 28))
                self.assertEqual(len(margin.getcolors()), 1)

    def test_encoder_failure_never_installs_partial_output(self):
        with (tempfile.TemporaryDirectory() as folder,
              patch.object(render, "ASSETS", Path(folder)), patch.object(render, "animation"),
              patch.object(render, "video", side_effect=subprocess.CalledProcessError(1, "ffmpeg"))):
            with self.assertRaises(subprocess.CalledProcessError):
                render.build(False)
            self.assertEqual(list(Path(folder).iterdir()), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
