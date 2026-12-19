"""Offline export; --check rebuilds and compares without touching the assets."""

import argparse
import json
import subprocess
import tempfile
from pathlib import Path

from PIL import Image, ImageSequence

import film

ROOT = film.HERE.parents[1]
ASSETS = ROOT / "docs/assets"
GIF, MP4, PNG = (f"pi-persistent.{ext}" for ext in ("gif", "mp4", "png"))
FPS, SECONDS = 60, 24


def thumbnail(im):
    return im.resize((960, 540), Image.Resampling.LANCZOS)


def animation(out):
    # Sample the same edit sparsely. Keep every native change and hold; spend
    # fewer frames on camera travel than the video. All times below are seconds.
    times = {t for t, _ in film.CUTS} | {23.8, 23.95}
    for start, end, *_ in film.CAMERA + film.NOTES:
        times.update([start, end])
    for a, b in zip(film.CAMERA, film.CAMERA[1:]):
        if b[0] > a[1]:
            times.add(round((a[1] + b[0]) / 2, 2))
    times = sorted(times)
    sheet = Image.new("RGB", (960, 540 * 6))
    for row, t in enumerate((1, 5, 8.5, 10.7, 17, 22)):
        sheet.paste(thumbnail(film.frame(t)), (0, 540 * row))
    palette = sheet.quantize(72)
    # Retain even low-frequency native colors (logo, spinner, diff and cursor).
    native = sorted({color for style in film.TAKE["styles"] for color in style.split("/")[:2] if color})
    palette.putpalette(bytes(palette.getpalette()) + bytes.fromhex("".join(native)))
    gif = [thumbnail(film.frame(t)).quantize(palette=palette, dither=Image.Dither.NONE) for t in times[:-1]]
    durations = [round((b - a) * 1000) for a, b in zip(times, times[1:])]
    gif[0].save(out / GIF, save_all=True, append_images=gif[1:], loop=0, duration=durations, optimize=True)


def video(out):
    cmd = ["ffmpeg", "-v", "error", "-xerror", "-f", "rawvideo", "-pixel_format", "rgb24",
           "-video_size", "1920x1080", "-framerate", str(FPS), "-i", "pipe:0", "-an",
           "-vf", "scale=out_color_matrix=bt709", "-colorspace", "bt709", "-color_primaries", "bt709",
           "-color_trc", "bt709", "-pix_fmt", "yuv420p", "-c:v", "libx264", "-threads", "4",
           "-preset", "fast", "-crf", "21", "-movflags", "+faststart", "-fflags", "+bitexact", out / MP4]
    with subprocess.Popen(cmd, stdin=subprocess.PIPE) as proc:
        for i in range(FPS * SECONDS):
            im = film.frame(i / FPS)
            proc.stdin.write(im.tobytes())
    if proc.returncode:
        raise subprocess.CalledProcessError(proc.returncode, cmd)


def validate(out):
    for name, limit in ((GIF, 2_500_000), (MP4, 9_999_999), (PNG, 999_999)):
        size = (out / name).stat().st_size
        if not 0 < size <= limit:
            raise ValueError(f"Empty or oversized asset: {name} ({size:,} bytes)")
    with Image.open(out / PNG) as poster:
        if poster.format != "PNG" or poster.size != (1600, 900):
            raise ValueError("Expected the 1600×900 poster")
        poster.load()
    with Image.open(out / GIF) as gif:
        if gif.format != "GIF" or gif.size != (960, 540) or gif.info.get("loop") != 0:
            raise ValueError("Expected a looping 960×540 GIF")
        first = gif.convert("RGB").tobytes()
        duration = sum(frame.info["duration"] for frame in ImageSequence.Iterator(gif))
        if duration != SECONDS * 1000 or gif.n_frames < 2 or first != gif.convert("RGB").tobytes():
            raise ValueError("Wrong GIF duration or loop seam")
    video = (out / MP4).read_bytes()
    if video.index(b"moov") > video.index(b"mdat"):
        raise ValueError("Missing MP4 faststart")
    info = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-of", "json", "-show_streams", "-show_entries", "frame=pts_time", out / MP4]))
    stream, = info["streams"]  # exactly one (silent video)
    frames = info["frames"]
    if (stream["codec_name"] != "h264" or stream["pix_fmt"] != "yuv420p" or
            (stream["width"], stream["height"]) != (1920, 1080) or stream["avg_frame_rate"] != f"{FPS}/1" or
            float(stream["duration"]) != SECONDS or len(frames) != FPS * SECONDS or
            any(abs(float(f["pts_time"]) - i / FPS) > 1e-6 for i, f in enumerate(frames))):
        raise ValueError("Expected silent 24s 1080p60 H.264 yuv420p")
    subprocess.run(["ffmpeg", "-v", "error", "-xerror", "-i", out / MP4, "-f", "null", "-"], check=True)


def build(check):
    scratch = ROOT / ".scratch"
    scratch.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=scratch) as tmp:
        out = Path(tmp)
        animation(out)
        film.poster().save(out / PNG)
        video(out)
        validate(out)
        if not check:
            ASSETS.mkdir(parents=True, exist_ok=True)
        for name in (GIF, MP4, PNG):
            candidate, dest = out / name, ASSETS / name
            if check:
                if candidate.read_bytes() != dest.read_bytes():
                    raise ValueError(f"Rebuild differs from {name}")
            else:
                candidate.replace(dest)
            print(f"{name}: {dest.stat().st_size:,} bytes")
    print("Verified" if check else "Rendered", "all three assets")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    build(parser.parse_args().check)
