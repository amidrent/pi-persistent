"""A single, time-addressable illustration. All geometry is in 1080p pixels."""

from functools import lru_cache
from math import cos, pi, sin
from pathlib import Path

from PIL import Image, ImageColor, ImageDraw, ImageFilter, ImageFont

HERE = Path(__file__).resolve().parent
SANS = Path('/usr/share/fonts/opentype/inter/InterDisplay-SemiBold.otf')
MONO = Path('/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf')
SIZE = (1920, 1080)
SECONDS = 29
MOVES = ((3.6, 4.4), (8.6, 9.4), (13.6, 14.4), (18.6, 19.4), (23.6, 24.4), (28.1, 28.9))
HOLDS = tuple(zip([0] + [b for _, b in MOVES[:-1]], [a for a, _ in MOVES]))
NAVY, PAPER, MUTED = '#090d19', '#f7faff', '#b5c4dc'
MINT, CORAL, BLUE = '#61f4c4', '#ff927e', '#98baff'
INK, EDGE = '#101827', '#354762'
INSTALL = 'pi install npm:pi-persistent'
HEADS = (
    ('Agent: “Done.” ', 'Still broken.', CORAL),
    ('Tell Pi ', 'how to check its work.', MINT),
    ('Test failed. ', 'Pi keeps working.', CORAL),
    ('Fresh context. ', 'Same goal.', BLUE),
    ('Header restored. ', 'Tests pass.', MINT),
    ('Use /goal ', 'across providers.', MINT),
)
# Zoom, optical center x/y, spotlight row (in local panel coordinates).
CAMERA = ((1, 960, 646, 229), (1.11, 960, 655, 274), (1.04, 917, 640, 231),
          (.96, 981, 644, 250), (1.08, 984, 645, 174), (1, 960, 642, 386))
PANEL = (1520, 508)


@lru_cache(None)
def font(size, mono=False):
    return ImageFont.truetype(str(MONO if mono else SANS), size)


def label(draw, x, y, text, size, color=PAPER, mono=False, anchor='lm'):
    face = font(size, mono)
    draw.text((x, y), text, color, font=face, anchor=anchor)
    return x + draw.textlength(text, font=face)


def mix(a, b, t):
    return a + (b - a) * t


def ease(t):
    t = min(1, max(0, t))
    return t * t * (3 - 2 * t)


def state(t):
    """Return outgoing beat and linear phase within the move to its successor."""
    for i, (start, end) in enumerate(MOVES):
        if t < end:
            return i, max(0, (t - start) / (end - start))
    return 0, 0


def camera(i, u):
    return tuple(mix(a, b, ease(u)) for a, b in zip(CAMERA[i], CAMERA[(i + 1) % len(CAMERA)]))


def tint(a, b, t):
    return tuple(round(mix(x, y, t)) for x, y in zip(ImageColor.getrgb(a), ImageColor.getrgb(b)))


def tick(d, x, y, color, fail=False):
    d.ellipse((x - 25, y - 25, x + 25, y + 25), color)
    if fail:
        for sign in (-1, 1):
            d.line((x - 10, y - sign * 10, x + 10, y + sign * 10), INK, 6)
    else:
        d.line((x - 13, y, x - 4, y + 9, x + 14, y - 10), INK, 6, joint='curve')


def arrow(d, x, y, w, color):
    d.line((x, y, x + w, y), color, 5)
    d.line((x + w - 19, y - 18, x + w, y, x + w - 19, y + 18), color, 5)


@lru_cache(None)
def background():
    # Static lighting and contour lines keep the camera anchored in the loop.
    im = Image.new('RGB', SIZE, NAVY)
    for box, color in [((360, 485, 1560, 965), '#183a50'), ((1200, -400, 2190, 260), '#182441')]:
        mask = Image.new('L', SIZE)
        ImageDraw.Draw(mask).ellipse(box, 255)
        im.paste(color, (0, 0, *SIZE), mask.filter(ImageFilter.GaussianBlur(235)))
    d = ImageDraw.Draw(im)
    for n in range(24):
        path = [(x, 760 + n * 11 + 135 * sin(x / 280 + n / 21) - .13 * x) for x in range(-5, 1931, 4)]
        d.line(path, tint('#15243b', '#23505a', n / 24), 2)
    # A continuous thread, drawn as a tilted lemniscate.
    d.line([(164 + 48 * cos(t / 50), 100 + 23 * sin(2 * t / 50) - 9 * cos(t / 50))
            for t in range(316)], MINT, 10, joint='curve')
    label(d, 238, 99, 'pi-persistent', 55)
    return im


@lru_cache(None)
def title(i):
    im = Image.new('RGBA', (1760, 168))
    d = ImageDraw.Draw(im)
    main, accent, color = HEADS[i]
    x = label(d, 32, 77, main, 108)
    end = label(d, x, 77, accent, 108, color)
    if end > 1728:
        raise ValueError('Headline exceeds the title safe area')
    return im


@lru_cache(None)
def shell():
    im = Image.new('RGBA', PANEL)
    d = ImageDraw.Draw(im)
    d.rounded_rectangle((1, 1, 1518, 506), 38, INK, EDGE, 3)
    return im


@lru_cache(None)
def content(i):
    im = Image.new('RGBA', PANEL)
    d = ImageDraw.Draw(im)
    if i != 5:
        for x in (1348, 1390, 1432):
            d.ellipse((x - 10, 68, x + 10, 88), '#50637b')
    if i in (0, 4):
        fixed = i == 4
        y = CAMERA[i][3]
        label(d, 76, 66, 'Wave 2   /   export.csv' if fixed else 'export.csv', 49, MUTED, True)
        label(d, 80, y, '+' if fixed else '×', 57, MINT if fixed else CORAL, True)
        label(d, 210, y, 'item,qty' if fixed else '– – – – – – – –', 62, MINT if fixed else CORAL, True)
        if not fixed:
            label(d, 1434, y, 'Missing header', 57, CORAL, anchor='rm')
        for row, data in enumerate(('apples,3', 'pears,2')):
            label(d, 210, y + 103 + row * (64 if fixed else 87), data, 51, MUTED, True)
        if fixed:
            label(d, 1434, y, 'Header added', 54, MINT, anchor='rm')
            tick(d, 100, 437, MINT)
            label(d, 158, 436, 'npm test   PASS', 52, MINT, True)
    elif i == 1:
        label(d, 76, 76, 'Pi   /   New goal', 50, MUTED)
        label(d, 75, 275, '›', 83, MINT)
        x = label(d, 142, 275, '/goal ', 54, PAPER, True)
        x = label(d, x, 275, '--verify "npm test"', 54, MINT, True)
        label(d, x, 275, ' Fix CSV export', 54, PAPER, True)
        label(d, 142, 411, 'Pi runs the check before it stops.', 52, MUTED)
    elif i == 2:
        label(d, 76, 76, 'Wave 1   /   Stop check', 50, MUTED)
        tick(d, 102, 231, CORAL, True)
        label(d, 167, 231, 'npm test   FAIL', 55, CORAL, True)
        label(d, 1434, 231, 'Missing header', 57, PAPER, anchor='rm')
        arrow(d, 80, 392, 65, MINT)
        label(d, 184, 389, 'Next turn: fix the missing header', 59)
    elif i == 3:
        label(d, 76, 76, 'Wave 1   /   Context filling up', 50, MUTED)
        for n in range(13):
            x = 832 + n * 30
            d.rounded_rectangle((x, 60, x + 20, 96), 4, BLUE if n < 11 else EDGE)
        label(d, 77, 250, 'Wave 1', 70, MUTED)
        arrow(d, 350, 250, 116, BLUE)
        label(d, 765, 249, 'Fix CSV export', 62, PAPER, anchor='mm')
        arrow(d, 1065, 250, 116, BLUE)
        label(d, 1440, 250, 'Wave 2', 70, BLUE, anchor='rm')
        label(d, 760, 403, 'Last check:  npm test  /  Missing header', 51, MUTED, True, 'mm')
    else:
        for row, (provider, model) in enumerate([('OpenAI', 'Astra'), ('OpenCode Go', 'DeepSeek Flash')]):
            y = 91 + row * 109
            label(d, 85, y, provider, 56, MUTED)
            label(d, 1434, y, model, 59, PAPER, anchor='rm')
            d.line((550, y, 895, y), EDGE, 3)
        label(d, 760, 386, '$ ' + INSTALL, 65, MINT, True, 'mm')
    return im


def fade(im, layer, xy, opacity):
    if opacity > 0:
        alpha = layer.getchannel('A')
        if opacity < 1:
            alpha = alpha.point(lambda x: x * opacity)
        im.paste(layer, xy, alpha)


@lru_cache(None)
def complete():
    im = Image.new('RGBA', PANEL)
    label(ImageDraw.Draw(im), 1434, 436, 'Goal complete', 55, MINT, anchor='rm')
    return im


def compose(i, u):
    j = (i + 1) % len(HEADS)
    zoom, cx, cy, y = camera(i, u)
    accent = tint(HEADS[i][2], HEADS[j][2], ease(u))
    im = background().copy()
    d = ImageDraw.Draw(im)
    panel = shell().copy()
    # The aperture travels independently of the type. The subdued wash leaves
    # context readable; the narrow edge and the selected line get full light.
    brush = ImageDraw.Draw(panel)
    top = round(y) - 66
    wash = tuple(round(mix(a, b, .15)) for a, b in zip(ImageColor.getrgb(INK), accent))
    brush.rounded_rectangle((37, top, 1483, top + 132), 18, wash)
    brush.rounded_rectangle((37, top, 45, top + 132), 4, accent)
    for n in range(6):
        x = 1340 + n * 80
        lit = (1 - ease(u)) * (n == i) + ease(u) * (n == j)
        d.rounded_rectangle((x, 95, x + 65, 104), 5, tint(EDGE, HEADS[n][2], lit))
    # Lead the focus pull with the headline so the whole stage never blinks off.
    for n, phase, direction in ((i, u, -1), (j, 1 - u, 1)):
        head = ease(phase / .36) if n == i else ease((phase - .35) / .39)
        fade(im, title(n), (80, 166 + round(direction * head * 46)), 1 - head)
        travel = ease((phase - .26) / .39) if n == i else ease(phase / .43)
        fade(panel, content(n), (round(direction * travel * 42), 0), 1 - travel)
        if n == 4:
            fade(panel, complete(), (0, 0), 1 - ease(phase / .22))
    # Feather the dimmer outside the aperture, revealing the surrounding
    # workspace briefly between focuses. Keep the verdict lit on the last row.
    shade = Image.new('L', PANEL, round(51 * (1 - sin(pi * u) ** 2)))
    light = ImageDraw.Draw(shade)
    light.rectangle((0, top, 1520, top + 132), 0)
    if i == 4 or j == 4:
        light.rectangle((0, 390, 1520, 508), round(51 * ease(u if i == 4 else 1 - u)))
    panel.paste(Image.new('RGBA', PANEL, (0, 0, 0, 255)), mask=shade.filter(ImageFilter.GaussianBlur(14)))
    panel.putalpha(shell().getchannel('A'))
    # Invert the camera in floating point. Never re-rasterize type at rounded
    # font sizes as the lens moves. Crop to the stage for faster offline export.
    box = (80, 332, 1840, 960)
    stage = panel.transform((1760, 628), Image.Transform.AFFINE,
                            (1 / zoom, 0, 760 + (box[0] - cx) / zoom,
                             0, 1 / zoom, 254 + (box[1] - cy) / zoom), Image.Resampling.BICUBIC)
    fade(im, stage, box[:2], 1)
    return im


@lru_cache(None)
def hold(i):
    return compose(i, 0)


def frame(t):
    i, u = state(t)
    return compose(i, u) if u else hold(i)


def poster():
    im = hold(4).copy()
    im.paste(background().crop((80, 166, 1840, 334)), (80, 166))
    d = ImageDraw.Draw(im)
    x = label(d, 112, 243, 'Don’t stop at “Done.” ', 101)
    label(d, x, 243, 'Run the test.', 101, MINT)
    return im.resize((1600, 900), Image.Resampling.LANCZOS)
