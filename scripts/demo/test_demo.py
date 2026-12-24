"""Offline storyboard invariants and checks against the shipped files."""

import unittest
from unittest.mock import patch

from PIL import Image, ImageDraw

import film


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


if __name__ == '__main__':
    unittest.main(verbosity=2)
