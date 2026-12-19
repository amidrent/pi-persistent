"""Offline edit of the 96 × 28 recording. Coordinates are in terminal cells."""

import json
from functools import cache, lru_cache
from hashlib import sha256
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
INSTALL = "pi install npm:pi-persistent"
CELL, PITCH, PAD = 48, 88, 4
BG, FG, MATTE = "#111417", "#e2e4e6", "#262b33"
WIDTH, HEIGHT = 1856, 1008


def capture(raw):
    if sha256(raw).hexdigest() != "c68b5cf0dc52911b561aa6915cbad8b16b1046ecf5ad649e9c533d3b056124b7":
        raise ValueError("Missing or unreviewed terminal cells")
    return json.loads(raw)


TAKE = capture((HERE / "screens.json").read_bytes())
if INSTALL not in (HERE.parents[1] / "README.md").read_text(encoding="utf-8").splitlines():
    raise ValueError("Install command differs from README")


@cache
def mono(size, flags=""):
    face = "DejaVuSans" if "dots" in flags else "DejaVuSansMono"
    weight = ("Bold" if "b" in flags else "") + ("Oblique" if "i" in flags else "")
    filename = face + ("-" + weight if weight else "") + ".ttf"
    return ImageFont.truetype("/usr/share/fonts/truetype/dejavu/" + filename, size,
                              layout_engine=ImageFont.Layout.BASIC)


@cache
def sans(size):
    return ImageFont.truetype("/usr/share/fonts/opentype/inter/InterDisplay-SemiBold.otf", size)


@cache
def row(index):
    line = Image.new("RGB", (96 * CELL, PITCH), BG)
    draw = ImageDraw.Draw(line)
    for col, style, chars in TAKE["rows"][index]:
        fg, bg, flags = TAKE["styles"][style].split("/")
        fg, bg = "#" + fg if fg else FG, "#" + bg if bg else BG
        if "r" in flags:
            fg, bg = bg, fg
        x, end = CELL * col, CELL * (col + len(chars))
        line.paste(bg, (x, 0, end, PITCH))
        for k, char in enumerate(chars):
            face = mono(66, "dots") if "⠀" <= char <= "⣿" else mono(80, flags)
            draw.text((x + k * CELL, 70), char, fg, face, "ls", stroke_width=1)
        if "u" in flags:
            line.paste(fg, (x, 77, end, 81))
    return line


@lru_cache(2)
def screen(state):
    im = Image.new("RGB", ((96 + 2 * PAD) * CELL, (28 + 2 * PAD) * PITCH), BG)
    for y, index in enumerate(TAKE["states"][str(state)]):
        im.paste(row(index), (PAD * CELL, (y + PAD) * PITCH))
    return im


def smooth(x):
    x = min(1, max(0, x))
    return x * x * (3 - 2 * x)


@cache
def corners():
    mask = Image.new("L", (WIDTH, HEIGHT))
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, WIDTH - 1, HEIGHT - 1), 20, fill=255)
    return mask


@lru_cache(2)
def shot(state, left, center, columns, focus, caption):
    rows = HEIGHT / WIDTH * columns * CELL / PITCH
    top = center - rows / 2
    x, y = (left + PAD) * CELL, (top + PAD) * PITCH
    crop = (x, y, x + columns * CELL, y + rows * PITCH)
    view = screen(state).resize((WIDTH, HEIGHT), Image.Resampling.LANCZOS, crop, reducing_gap=2)
    # Shade peripheral rows only; no lines, prompts or cursor are composited.
    if focus:
        lo, hi, amount = focus
        ramp = bytes(round(255 * amount * smooth(max(lo - r, r - hi) / 1.1))
                     for r in (top + py * rows / HEIGHT for py in range(HEIGHT)))
        veil = Image.frombytes("L", (1, HEIGHT), ramp).resize(view.size)
        view.paste(BG, mask=veil, box=(0, 0, WIDTH, HEIGHT))
    if columns < 95:
        fade = Image.linear_gradient("L")
        edge = fade.transpose(Image.Transpose.ROTATE_90).resize((104, HEIGHT))
        view.paste(BG, (WIDTH - 104, 0, WIDTH, HEIGHT), edge)
        if left > 0:
            view.paste(BG, (0, 0, 104, HEIGHT), edge.transpose(Image.Transpose.FLIP_LEFT_RIGHT))
        edge = fade.resize((WIDTH, 70))
        view.paste(BG, (0, HEIGHT - 70, WIDTH, HEIGHT), edge)
        view.paste(BG, (0, 0, WIDTH, 70), edge.transpose(Image.Transpose.FLIP_TOP_BOTTOM))
    out = Image.new("RGB", (1920, 1080), MATTE)
    out.paste(view, (32, 36), corners())
    if caption:
        shade = Image.linear_gradient("L").resize((1920, 162))
        out.paste("#101316", (0, 796, 1920, 958), shade)
        out.paste("#101316", (0, 958, 1920, 1080))
        face = mono(70) if caption == INSTALL else sans(58)
        ImageDraw.Draw(out).text((960, 998), caption, FG, face, "mm")
    return out


# Cut points reference recorded output events, not instructions to type or run.
TYPING = (52, 57, 62, 68, 74, 80, 86, 90, 95, 99, 104, 109, 113, 117, 121, 126,
          131, 135, 139, 143, 147, 151, 159)
CUTS = [(0, 1296), *((round(2.8 + k * .1, 2), n) for k, n in enumerate(TYPING)),
        (6.1, 180), (6.4, 245), (6.7, 277), (7.0, 321), (7.3, 324),
        (7.8, 445), (8.3, 465), (8.65, 501), (9.05, 800), (9.9, 1399),
        (13.6, 910), (14.05, 940), (14.35, 1030), (14.7, 1110), (15.2, 1212),
        (19.65, 1266), (20.35, 1280)]

# Hold in/out, left column, center row, width, lit rows and peripheral dimming.
# Use a log-space lens move between holds. Hard cuts have no flight time.
WIDE = (-1.5, 14, 99, 0, 28, 0)
CAMERA = [
    (0, .1, -.6, 13.7, 53, 9.8, 16, .33),
    (.65, 2.25, -.6, 13.7, 49, 9.8, 16, .33),
    (2.8, 3.05, *WIDE),
    (3.55, 3.8, -1, 22.8, 49, 21, 25.5, .12),
    (5.0, 5.5, 27, 22.8, 48, 21, 25.5, .12),
    (6.05, 7.5, *WIDE),
    (8.15, 9.9, -1, 17.7, 53, 14, 21, .55),
    (9.9, 9.9, -1, 16, 84, 15, 27, .35),
    (10.45, 11.55, -.5, 18.6, 45, 18, 20, .58),
    (12.25, 13.45, 7, 21.6, 51, 22, 25, .55),
    (14.0, 15.25, *WIDE),
    (15.95, 18.25, -.5, 12.4, 49, 10, 12.1, .37),
    (18.65, 19.25, -.5, 14.7, 34, 14, 16, .5),
    (19.7, 20.35, *WIDE),
    (21.05, 24, -1, 17.4, 41, 15.9, 19, .67),
]
NOTES = [(0, 2.8, "Pi fixes its own HTTP 413 bug"),
         (3.35, 5.75, "Staged repair of v1.2.0  ·  Local RPC  ·  Sped up"),
         (15.75, 18.7, "Retry once. Stop on the second 413."), (21.1, 24, INSTALL)]


def camera(t):
    for start, end, *pose in CAMERA:
        if t < start:
            u = smooth((t - stop) / (start - stop))
            pose = [a * (b / a) ** u if i == 2 else a + (b - a) * u
                    for i, (a, b) in enumerate(zip(previous, pose))]
            break
        if t < end:
            break
        stop, previous = end, pose
    return (*pose[:3], tuple(pose[3:]))


def frame(t):
    state = next(n for at, n in reversed(CUTS) if t >= at)
    note = next((copy for start, end, copy in NOTES if start <= t < end), "")
    out = shot(state, *camera(t), note)
    if t >= 23.75:
        # Dip through the terminal background. Never superimpose two logs.
        source = out if t < 23.85 else frame(0)
        return Image.blend(Image.new("RGB", out.size, BG), source, smooth(abs(t - 23.85) / .1))
    return out


def poster():
    # The logo and diagnostic strip are crops of the recorded Pi screen.
    out = Image.new("RGB", (1600, 900), BG)
    d = ImageDraw.Draw(out)

    def crop(state, x, y, cols, rows, width, height):
        a, b = (PAD + x) * CELL, (PAD + y) * PITCH
        return screen(state).resize((width, height), Image.Resampling.LANCZOS,
                                    (a, b, a + cols * CELL, b + rows * PITCH))

    out.paste(crop(159, 1, 1, 4, 2, 106, 97), (72, 59))
    d.text((216, 135), "pi-persistent", FG, sans(94), "ls")
    d.text((1528, 127), "HTTP 413 recovery", "#bbc3cc", sans(56), "rs")
    strip = crop(1212, 0, 10, 47, 2, 1456, 114)
    out.paste(strip.getpixel((0, 0)), (72, 213, 1528, 383))
    out.paste(strip, (72, 241))
    for x, label, ink in ((88, "W1", FG), (652, "W2", FG), (1198, "Blocked", "#ea9294")):
        d.text((x, 523), label, ink, mono(76, "b"), "ls")
    for x, label, ink in ((218, "413: fresh wave", "#91d0ae"), (784, "413 again", "#ea9294")):
        d.text((x + 187, 478), label, ink, sans(44), "ms")
        d.line((x, 503, x + 360, 503), ink, 5)
        d.polygon([(x + 380, 503), (x + 351, 488), (x + 351, 518)], fill=ink)
    d.line((72, 585, 1528, 585), "#343b42", 2)
    for y, label, scope in ((655, "/goal and fresh context waves", "Any Pi model"),
                            (722, "Persistent reasoning", "Compatible Astra models")):
        d.text((72, y), label, FG, sans(50), "ls")
        d.text((1528, y), scope, "#b9c1cb", sans(47), "rs")
    d.text((800, 840), INSTALL, "#b9a9ee", mono(61), "ms")
    return out
