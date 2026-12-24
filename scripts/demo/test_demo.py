"""Offline storyboard invariants and checks against the shipped files."""

import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image, ImageChops, ImageDraw, ImageStat

import film
import render


class Timeline(unittest.TestCase):
    def test_static_reading_time_and_loop(self):
        self.assertEqual(film.SECONDS, 29)
        self.assertEqual(len(film.HOLDS), 6)
        for i, (start, end) in enumerate(film.HOLDS):
            self.assertGreaterEqual(end - start, 3)
            for tick in range(round(start * 60), round(end * 60)):
                self.assertIs(film.frame(tick / 60), film.hold(i))
        self.assertIs(film.frame(29 - 1/60), film.frame(0))
        self.assertEqual(film.poster().size, (1600, 900))

    def test_eased_camera_and_bounds(self):
        for i, (a, b) in enumerate(film.MOVES):
            self.assertAlmostEqual(b - a, .8)
            for k in range(49):
                zoom, x, y, focus = film.camera(i, k / 48)
                self.assertGreater(x - 760 * zoom, 80)
                self.assertLess(x + 760 * zoom, 1840)
                self.assertGreater(y - 254 * zoom, 332)
                self.assertLess(y + 254 * zoom, 960)
                self.assertTrue(66 < focus < 508 - 66)
            for end in (0, 1):
                rest = film.CAMERA[(i + end) % 6]
                near = film.camera(i, .001 if not end else .999)
                for value, expected in zip(near, rest):
                    self.assertAlmostEqual(value, expected, delta=.001)

    def test_story_and_type_safety(self):
        expected = [('export.csv', 'Missing header'), ('/goal', '--verify "npm test"'),
                    ('FAIL', 'Next turn'), ('Wave 1', 'Wave 2', 'Last check:', 'Missing header'),
                    ('item,qty', 'PASS', 'Goal complete'), ('OpenAI', 'OpenCode Go', 'DeepSeek Flash', film.INSTALL)]
        draw = ImageDraw.Draw(Image.new('L', film.PANEL))
        for i, required in enumerate(expected):
            with patch.object(film, 'label', wraps=film.label) as spy:
                film.content.__wrapped__(i)
                if i == 4:
                    film.complete.__wrapped__()
            words = ''
            for args, kwargs in spy.call_args_list:
                _, x, y, text, size, *style = args
                words += text
                font = film.font(size, len(style) > 1 and style[1])
                anchor = style[2] if len(style) > 2 else kwargs.get('anchor', 'lm')
                l, t, r, b = draw.textbbox((x, y), text, font=font, anchor=anchor)
                self.assertTrue(42 <= l < r <= 1478 and 15 <= t < b <= 493, text)
                self.assertGreaterEqual(size * film.CAMERA[i][0] * 720 / 1920, 16)
            for word in required:
                self.assertIn(word, words)
        self.assertGreater(film.complete().getbbox()[0], 800)


class Delivery(unittest.TestCase):
    def test_timeline_sampling(self):
        times = render.timeline_ms()
        self.assertEqual((times[0], times[-1]), (0, 29000))
        for a, b in film.MOVES:
            self.assertTrue(set(range(round(a*1000) + 50, round(b*1000) + 1, 50)) <= set(times))
        self.assertTrue(all(t % 50 == 0 for t in times))

    def test_missing_font(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(film, 'SANS', Path(tmp) / 'missing.otf'):
            with self.assertRaises(OSError):
                film.font.__wrapped__(108)

    def test_encoder_failure_preserves_assets(self):
        with (tempfile.TemporaryDirectory() as tmp, patch.object(render, 'ASSETS', Path(tmp)),
              patch.object(render, 'animation'), patch.object(render, 'video', side_effect=OSError)):
            for name in (render.GIF, render.MP4, render.PNG):
                (Path(tmp) / name).write_bytes(b'original')
            with self.assertRaises(OSError):
                render.build(False)
            for name in (render.GIF, render.MP4, render.PNG):
                self.assertEqual((Path(tmp) / name).read_bytes(), b'original')

    def test_reject_bad_timing(self):
        # Keep total runtime intact: sliding just one boundary must fail too.
        with tempfile.TemporaryDirectory() as tmp:
            for name in (render.PNG, render.MP4):
                (Path(tmp) / name).symlink_to(render.ASSETS / name)
            data = (render.ASSETS / render.GIF).read_bytes()
            # The first two graphic control extensions store delays in centiseconds.
            headers = re.finditer(rb'\x21\xf9\x04.(..).\x00', data, re.S)
            first, second = (next(headers).start(1) for _ in range(2))
            broken = bytearray(data)
            broken[first] += 1
            broken[second] -= 1
            (Path(tmp) / render.GIF).write_bytes(broken)
            with self.assertRaisesRegex(ValueError, 'GIF duration'):
                render.validate(Path(tmp))

    def test_decoded_holds(self):
        render.validate(render.ASSETS)
        with Image.open(render.ASSETS / render.PNG) as poster:
            self.assertEqual(poster.tobytes(), film.poster().tobytes())
        with Image.open(render.ASSETS / render.GIF) as gif:
            for i, (start, end) in enumerate(film.HOLDS):
                t = (start + end) / 2
                raw = subprocess.check_output([
                    'ffmpeg', '-v', 'error', '-ss', str(t), '-i', render.ASSETS / render.MP4,
                    '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])
                mp4 = render.thumbnail(Image.frombytes('RGB', film.SIZE, raw))
                gif.seek(render.timeline_ms().index(round(start * 1000)))
                expected = render.thumbnail(film.frame(t))
                zoom, _, cy, focus = film.CAMERA[i]
                y = round((cy + (focus - 254) * zoom) / 2)
                for shot in (mp4, gif.convert('RGB')):
                    diff = ImageChops.difference(expected, shot)
                    for rect in [(50, 80, 910, 162), (120, y-32, 840, y+32), (120, 350, 840, 430)]:
                        self.assertLess(max(ImageStat.Stat(diff.crop(rect)).mean), 7, (i, rect))


if __name__ == '__main__':
    unittest.main(verbosity=2)
