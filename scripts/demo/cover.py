"""Light the actual terminal grid, leaving the active model and goal in focus."""

from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageOps

SIZE = (1600, 900)
MARK = Path(__file__).with_name('wordmark.png')


def pool(canvas, color, center, radii, strength):
    x, y = center
    w, h = radii
    mask = Image.radial_gradient('L').point(lambda v: round(strength * (1 - v / 255) ** 2))
    canvas.paste(color, (x - w, y - h, x + w, y + h), mask.resize((w * 2, h * 2)))


def terminal(source):
    # Knock out the three native row fills so the lighting shows through.
    # Preserve the grid: no rearranged strings or retyped status indicators.
    layer = Image.new('RGB', SIZE)
    pitch = source.height // 16
    gains = [.78] * 5 + [.09] * 5 + [1.46, .78, .82, .91, 1, .94]
    for y, gain in enumerate(gains):
        line = source.crop((0, y * pitch, source.width, (y + 1) * pitch))
        fill = '#254131' if y < 5 else '#34383a' if 6 <= y <= 8 else '#101316'
        ink = ImageChops.subtract(line, Image.new('RGB', line.size, fill))
        ink = ink.resize((1450, 40), Image.Resampling.LANCZOS)
        if y < 10:
            ink = ink.filter(ImageFilter.GaussianBlur(.85 if y < 5 else 2))
        layer.paste(ink.point(lambda v: min(255, v * gain)), (75, 82 + y * 48))
    spot = Image.new('L', SIZE)
    ImageDraw.Draw(spot).rectangle((956, 752, 1540, 795), 255)
    return Image.composite(layer.point(lambda v: min(255, v * 1.94)), layer,
                           spot.filter(ImageFilter.GaussianBlur(6)))


def artwork(source):
    image = Image.new('RGB', SIZE, '#090e17')
    pool(image, '#467ada', (1210, 392), (1250, 895), 56)
    pool(image, '#3d9ccd', (1260, 776), (680, 237), 24)
    pool(image, '#fc4b2b', (301, 416), (590, 414), 55)
    pool(image, '#ff942a', (342, 419), (290, 200), 58)
    image = ImageChops.add(image, terminal(source))

    # An optically centered, hand-kerned raster mask, not bundled font files.
    mask = Image.new('L', SIZE)
    with Image.open(MARK) as title:
        mask.paste(title, (220, 323))
    for radius, dy, opacity in [(31, 19, .76), (5, 6, .68)]:
        shadow = ImageChops.offset(mask.filter(ImageFilter.GaussianBlur(radius)), 0, dy)
        image.paste('#030510', (0, 0, *SIZE), shadow.point(lambda v: v * opacity))
    ramp = Image.linear_gradient('L')
    letters = ImageOps.colorize(ramp, '#fffdf8', '#bdcce0', '#fff9ee', midpoint=127).resize((1160, 230))
    # Extend both ends of the ramp instead of wrapping at the italic tips.
    slant = ImageOps.expand(ramp, (0, 64, 0, 100), (0,))
    slant.paste(255, (0, 320, 256, 420))
    slant = slant.transform((300, 230), Image.Transform.AFFINE, (0, 0, 0, .37, 1.09, 15),
                            Image.Resampling.BICUBIC)
    letters.paste(ImageOps.colorize(slant, '#fff5ad', '#ff497b', '#ff9350'), (0, 0))
    image.paste(letters, (220, 323), mask.crop((220, 323, 1380, 553)))
    return image
