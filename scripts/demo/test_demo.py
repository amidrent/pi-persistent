"""Check the native Pi evidence as well as the three decoded deliverables."""

from bisect import bisect_right
from pathlib import Path
import re
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image, ImageChops, ImageStat

import cover
import film
import render


def text(index):
    cells = [' '] * film.TAKE['cols']
    for x, _, chars in film.TAKE['rows'][index]:
        cells[x:x + len(chars)] = chars
    return ''.join(cells).rstrip()


# Expected evidence must appear in actual terminal rows throughout the hold,
# not in an editorial subtitle, outside the viewport, or under the dimmer.
EVIDENCE = [
    ('intro', {5: 'FAIL: CSV header', 12: '/goal --verify "npm test" Add CSV headers'}),
    ('intro', {0: 'edit export.js', 4: '+2   return "item,qty', 8: 'Added the item,qty header'}),
    ('intro', {6: 'Goal continuation  W1', 8: 'Command 1 failed.', 10: 'Working', 15: 'Goal active · W1'}),
    ('intro', {4: 'Added CSV field quoting', 6: 'Goal complete  W1', 8: 'PASS'}),
    ('astra', {12: '/goal --verify "npm test" --wave-turns 3 Add CSV headers', 15: 'gpt-6.3-astra • persistent'}),
    ('astra', {6: 'Goal wave rotated  W2', 7: 'Add CSV headers', 8: 'Ran "npm test".', 15: 'Goal active · W2'}),
    ('astra', {0: 'Goal complete  W2', 5: 'Wave 2/10', 6: 'Last check · PASS'}),
]


class Timeline(unittest.TestCase):
    def test_capture_integrity(self):
        raw = (film.HERE / 'take.json').read_bytes()
        for altered in (b'', raw[:-1], raw.replace(b'PASS', b'FAIL')):
            with self.assertRaises(ValueError):
                film.capture(altered)
        self.assertIn('deepseek-v4.1-flash', text(film.rows('intro', 8)[15]))
        self.assertIn('FAIL: quote items with commas', text(film.rows('astra', 231)[1]))
        self.assertIn('/goal status', text(film.rows('astra', 373)[11]))
        self.assertIn('pi install npm:pi-persistent', (render.ROOT / 'README.md').read_text().splitlines())

    def test_evidence_and_dwell(self):
        self.assertEqual(len(film.HOLDS), len(EVIDENCE))
        for (start, end), (run, proof) in zip(film.HOLDS, EVIDENCE):
            self.assertGreaterEqual(end - start, 3)
            for tick in range(round(start * 60), round(end * 60)):
                t = tick / 60
                i, u = film.state(t)
                source, _, (columns, center), bands = film.SHOTS[i]
                self.assertEqual((source, u), (run, 0))
                indices = film.rows(run, film.event_at(i, t))
                for y, phrase in proof.items():
                    line = text(indices[y])
                    self.assertIn(phrase, line)
                    self.assertLess(line.index(phrase) + len(phrase), columns)
                    self.assertTrue(any(a <= y < b for a, b in bands))
                    distance = abs(y + .5 - center) * film.PITCH * film.WIDTH / (columns * film.CELL)
                    self.assertLess(distance, film.HEIGHT / 2 - 30)

    def test_same_take_event_order_and_loop(self):
        self.assertEqual(len(film.MOVES), len(film.SHOTS))
        previous = {}
        for run, events, *_ in film.SHOTS:
            for _, event in events:
                timestamp, rows = film.TAKE[run]['events'][str(event)]
                self.assertGreater(timestamp, previous.get(run, -1))
                self.assertEqual(len(rows), 16)
                previous[run] = timestamp
        self.assertIs(film.frame(30 - 1/60), film.frame(0))


class Delivery(unittest.TestCase):
    def test_timeline_sampling(self):
        times = render.timeline_ms()
        self.assertEqual((times[0], times[-1]), (0, 30000))
        for a, b in film.MOVES:
            self.assertTrue(set(range(round(a*1000) + 50, round(b*1000) + 1, 50)) <= set(times))
        self.assertTrue(all(t % 50 == 0 for t in times))

    def test_live_cover(self):
        rows = film.rows('astra', 189)
        for y, phrase in [(7, 'edit export.js'), (10, 'Working'),
                          (14, 'gpt-6.3-astra • persistent'), (15, 'Goal active · W1')]:
            self.assertIn(phrase, text(rows[y]))
        with tempfile.TemporaryDirectory() as tmp, patch.object(cover, 'MARK', Path(tmp) / 'missing.png'):
            with self.assertRaises(FileNotFoundError):
                film.poster()

    def test_no_caption_strip(self):
        for start, _ in film.HOLDS:
            bottom = film.frame(start).crop((0, 1053, 1920, 1080))
            self.assertEqual(len(bottom.getcolors()), 1)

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
            for (start, end), (_, proof) in zip(film.HOLDS, EVIDENCE):
                t = (start + end) / 2
                raw = subprocess.check_output([
                    'ffmpeg', '-v', 'error', '-ss', str(t), '-i', render.ASSETS / render.MP4,
                    '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])
                mp4 = render.thumbnail(Image.frombytes('RGB', film.SIZE, raw))
                gif.seek(bisect_right(render.timeline_ms(), t * 1000) - 1)
                expected = render.thumbnail(film.frame(t))
                i, _ = film.state(t)
                columns, center = film.SHOTS[i][2]
                step = film.PITCH * film.WIDTH / (columns * film.CELL * 2)
                for shot in (mp4, gif.convert('RGB')):
                    diff = ImageChops.difference(expected, shot)
                    for line in proof:
                        y = round(270 + (line + .5 - center) * step)
                        error = ImageStat.Stat(diff.crop((28, y-10, 780, y+10))).mean
                        self.assertLess(max(error), 8, (i, line))


if __name__ == '__main__':
    unittest.main(verbosity=2)
