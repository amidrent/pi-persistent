"""Edit of two interactive Pi recordings. All positions inside the lens are terminal cells."""

import json
from functools import cache, lru_cache
from hashlib import sha256
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
MASTER = '61d8b8aa1af45b409d878d0c5220213544a070ea1572ed6b3ca108bd416f6b9c'
SANS = Path('/usr/share/fonts/opentype/inter/InterDisplay-SemiBold.otf')
SIZE = (1920, 1080)
SECONDS = 30
BG, FG = '#101316', '#e5e8ea'
CELL, PITCH = 36, 66
WIDTH, HEIGHT = 1840, 842


def capture(raw):
    if sha256(raw).hexdigest() != MASTER:
        raise ValueError('Unreviewed terminal capture')
    return json.loads(raw)


TAKE = capture((HERE / 'take.json').read_bytes())


@cache
def mono(flags):
    name = 'DejaVuSans' if flags == 'dots' else 'DejaVuSansMono'
    weight = ('Bold' if 'b' in flags else '') + ('Oblique' if 'i' in flags else '')
    path = Path('/usr/share/fonts/truetype/dejavu') / (name + ('-' + weight if weight else '') + '.ttf')
    return ImageFont.truetype(str(path), 49 if flags == 'dots' else 60, layout_engine=ImageFont.Layout.BASIC)


@cache
def row(index):
    line = Image.new('RGB', (TAKE['cols'] * CELL, PITCH), BG)
    d = ImageDraw.Draw(line)
    for col, style, chars in TAKE['rows'][index]:
        fg, bg, flags = TAKE['styles'][style].split('/')
        fg, bg = '#' + fg if fg else FG, '#' + bg if bg else BG
        if 'r' in flags:
            fg, bg = bg, fg
        x, end = col * CELL, (col + len(chars)) * CELL
        line.paste(bg, (x, 0, end, PITCH))
        for k, char in enumerate(chars):
            left = x + k * CELL
            if char in '█▀─':
                top, bottom = {'█': (0, PITCH), '▀': (0, PITCH // 2), '─': (31, 34)}[char]
                line.paste(fg, (left, top, left + CELL, bottom))
            elif char != ' ':
                face = mono('dots' if '⠀' <= char <= '⣿' else flags)
                d.text((left, 53), char, fg, face, 'ls', stroke_width=1)
        if 'u' in flags:
            line.paste(fg, (x, 58, end, 61))
    return line


def rows(run, event):
    return TAKE[run]['events'][str(event)][1]


@lru_cache(3)
def screen(run, event):
    im = Image.new('RGB', (TAKE['cols'] * CELL, TAKE['lines'] * PITCH), BG)
    for y, index in enumerate(rows(run, event)):
        im.paste(row(index), (0, y * PITCH))
    return im


# Each beat: source, PTY output changes (seconds, event), camera (columns,
# vertical center), fully lit half-open row ranges, and an outside subtitle.
# No manual reconstruction of commands, spinner glyphs, replies or status text.

def keys(start, step, events):
    return [(round(start + n * step, 2), event) for n, event in enumerate(events)]


SHOTS = [
    ('intro', [(0, 8)] + keys(.4, .05, [9, 10, 11, 12, 14, 15, 16, 17]),
     (69, 8), [(0, 4), (11, 16)], 'Start with a failing test in Pi.'),
    ('intro', [(1.1, 25), (1.65, 26)] + keys(1.7, .05, [57, 60, 62, 65, 69, 73, 75, 79, 82, 86, 89, 93, 97, 102]),
     (54, 10), [(5, 6), (8, 9), (11, 14)], 'Tell Pi what to fix and how to check it.'),
    ('intro', keys(5.6, .1, range(104, 109)),
     (56, 10), [(8, 11)], 'Tell Pi what to fix and how to check it.'),
    ('intro', [(6.15, 207)], (64, 5.4), [(0, 6), (8, 9)], 'The agent added the header. Done?'),
    ('intro', keys(10.05, .2, range(208, 224)),
     (61, 9.3), [(6, 11), (15, 16)], 'Tests fail. Pi keeps going without another prompt.'),
    ('intro', [(13.25, 252)], (68, 6.2), [(4, 8)], 'Pi fixes the comma case. The check passes.'),
    ('intro', [(13.95, 269)], (60, 9.5), [(4, 9), (15, 16)], 'Pi fixes the comma case. The check passes.'),
    ('astra', keys(17.45, .05, [55, 59, 63, 67, 71, 75, 79, 82, 87, 92, 96, 103, 109, 112]),
     (69, 8), [(1, 3), (11, 16)], 'Same task, new run. Start a fresh wave after 3 turns.'),
    ('astra', [(21.25, 114)], (68, 8), [(8, 11), (14, 16)], 'Same task, new run. Start a fresh wave after 3 turns.'),
    ('astra', keys(22.05, .2, range(231, 246)),
     (61, 9.5), [(6, 11), (15, 16)], 'Wave 2 inherits the goal and the failed check.'),
    ('astra', [(25.25, 321)], (66, 6.1), [(2, 8)], 'Wave 2 inherits the goal and the failed check.'),
    ('astra', [(25.85, 373)], (61, 8.2), [(6, 9), (10, 13)], 'pi install npm:pi-persistent'),
    ('astra', [(26.6, 375)], (60, 5.8), [(0, 3), (4, 7)], 'pi install npm:pi-persistent'),
]
# Camera motion windows; the last move returns to the first recorded screen.
MOVES = ((.9, 1.55), (5.45, 5.8), (5.9, 6.5), (9.55, 10.05), (13.1, 13.5),
         (13.7, 14.1), (17.15, 17.95), (21.15, 21.45), (21.5, 22.05),
         (25.1, 25.5), (25.7, 26.05), (26.25, 26.6), (29.65, 29.95))
HOLDS = ((2.35, 5.45), (6.5, 9.55), (10.05, 13.1), (14.1, 17.15),
         (18.1, 21.15), (22.05, 25.1), (26.6, 29.65))


def ease(t):
    t = max(0, min(t, 1))
    return t * t * (3 - 2 * t)


def state(t):
    for i, (a, b) in enumerate(MOVES):
        if t < b:
            return i, ease((t - a) / (b - a))
    return 0, 0


def event_at(i, t):
    events = SHOTS[i][1]
    return next((eid for at, eid in reversed(events) if t >= at), events[0][1])


@lru_cache(16)
def shade(bands, center, columns):
    height = HEIGHT / WIDTH * columns * CELL / PITCH
    def dark(y):
        r = center + (y / HEIGHT - .5) * height
        distance = min(max(a - r, r - b) for a, b in bands)
        peripheral = 157 * ease(distance / 1.12) + 82 * ease(distance / 3.1)
        return round(max(peripheral, 255 * ease(1 - min(y, HEIGHT-y) / 49)))
    mask = Image.frombytes('L', (1, HEIGHT), bytes(map(dark, range(HEIGHT)))).resize((WIDTH, HEIGHT))
    # Soften crops, never wrap truncated text into the next line.
    falloff = min(70, round(70 * max(0, TAKE['cols'] - columns)))
    if falloff:
        edge = Image.linear_gradient('L').transpose(Image.Transpose.ROTATE_90).resize((falloff, HEIGHT))
        mask.paste(255, (WIDTH - falloff, 0, WIDTH, HEIGHT), edge)
    return mask


@lru_cache(4)
def lens(i, event, columns, center):
    run, _, _, bands, _ = SHOTS[i]
    height = HEIGHT / WIDTH * columns * CELL / PITCH
    top = (center - height / 2) * PITCH
    scale = CELL * columns / WIDTH
    im = screen(run, event).transform((WIDTH, HEIGHT), Image.Transform.AFFINE,
        (scale, 0, -CELL * .5, 0, scale, top), Image.Resampling.BICUBIC, fillcolor=BG)
    # A gentle exposure lift keeps the native dim theme readable after downsampling.
    im = im.point(lambda v: min(255, v * 1.25))
    im.paste(BG, (0, 0, WIDTH, HEIGHT), shade(tuple(bands), center, columns))
    return im


@cache
def subtitle(i):
    run, _, _, _, caption = SHOTS[i]
    strip = Image.new('RGB', (1920, 184), '#0c1016')
    d = ImageDraw.Draw(strip)
    face = ImageFont.truetype(str(SANS), 46)
    provider = 'DeepSeek Flash  /  OpenCode Go' if run == 'intro' else 'Astra  /  OpenAI'
    d.text((62, 53), 'pi-persistent', '#ffbc74', face, 'lm')
    d.text((1858, 53), provider, '#b7c2d4', face, 'rm')
    face = mono('').font_variant(size=56) if caption.startswith('pi install') else ImageFont.truetype(str(SANS), 62)
    if d.textlength(caption, font=face) > 1796:
        raise ValueError('Caption overflows the viewport')
    d.text((62, 122), caption, FG, face, 'lm')
    return strip


@lru_cache(3)
def compose(i, j, a, b, u):
    columns, center = (x + (y - x) * u for x, y in zip(SHOTS[i][2], SHOTS[j][2]))
    # Track the same reply across the stop gate and the final status query.
    # The recorded lines move up four and six rows, respectively.
    scroll = {3: 4, 11: 6}.get(i, 0)
    view = lens(i, a, columns, center + scroll * u)
    note = subtitle(i)
    if u:
        incoming = lens(j, b, columns, center - scroll * (1 - u))
        # A feathered reveal avoids superimposing unrelated code or captions.
        edge = (1.16 * u - .08) * HEIGHT
        ramp = bytes(round(255 * ease((edge - y) / (.16 * HEIGHT) + .5)) for y in range(HEIGHT))
        reveal = Image.frombytes('L', (1, HEIGHT), ramp).resize(view.size)
        view = Image.composite(incoming, view, reveal)
        if SHOTS[i][-1] != SHOTS[j][-1]:
            note = subtitle(i if u < .5 else j).copy()
            start = 0 if SHOTS[i][0] != SHOTS[j][0] else 82
            mask = Image.new('L', (1920, 184 - start), round(255 * ease(1 - abs(2 * u - 1))))
            note.paste('#0c1016', (0, start, 1920, 184), mask)
    im = Image.new('RGB', SIZE, BG)
    im.paste(view, (40, 27))
    im.paste('#374451', (0, 893, 1920, 896))
    im.paste(note, (0, 896))
    return im


def frame(t):
    if t >= MOVES[-1][1]:
        t = 0  # return to the empty prompt, before the first keystroke
    i, u = state(t)
    j = (i + 1) % len(SHOTS)
    incoming = event_at(j, t) if u and j else SHOTS[j][1][0][1]
    return compose(i, j, event_at(i, t), incoming, u)


def poster():
    return frame(11).resize((1600, 900), Image.Resampling.LANCZOS)
