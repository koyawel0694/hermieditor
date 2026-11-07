#!/usr/bin/env python3
"""
smooth_ken_burns.py — Subpixel Anti-Jitter Ken Burns Animation Engine for HermiEditor

Eliminates FFmpeg zoompan integer-pixel snapping / stair-stepping judder.
Computes floating-point subpixel coordinates with cubic / quintic easing
and renders via Pillow bicubic extent transformation piped directly into FFmpeg.
"""

import math
import subprocess
import os
import sys
import argparse
import json
from PIL import Image

FFMPEG_BIN = "/home/john/.hermes/tools/ffmpeg-9.0.1-linux-x64/bin/ffmpeg"
if not os.path.exists(FFMPEG_BIN):
    FFMPEG_BIN = "ffmpeg"

def ease_in_out_cubic(p):
    """Smooth S-curve: zero velocity at start and end."""
    return 3 * p**2 - 2 * p**3

def ease_in_out_quintic(p):
    """Ultra-smooth higher-order ease."""
    return 6 * p**5 - 15 * p**4 + 10 * p**3

def ease_out_cubic(p):
    return 1 - (1 - p)**3

def render_scene(
    img_path,
    out_path,
    num_frames=120,
    motion="zoom_in",
    width=1920,
    height=1080,
    fps=24,
    scale_factor=1.16,
    fade_out_frames=0,
    crf=18,
    preset="fast"
):
    if not os.path.exists(img_path):
        raise FileNotFoundError(f"Image not found: {img_path}")

    img = Image.open(img_path).convert("RGB")
    
    # Pre-scale image to high-resolution working canvas (1.5x output) to ensure pristine detail
    canvas_w = int(width * 1.5)
    canvas_h = int(height * 1.5)
    img_scaled = img.resize((canvas_w, canvas_h), Image.Resampling.LANCZOS)
    
    ffmpeg_cmd = [
        FFMPEG_BIN, "-y",
        "-f", "rawvideo",
        "-pix_fmt", "rgb24",
        "-s", f"{width}x{height}",
        "-r", str(fps),
        "-i", "-",
        "-c:v", "libx264",
        "-preset", preset,
        "-crf", str(crf),
        "-pix_fmt", "yuv420p",
        out_path
    ]
    proc = subprocess.Popen(ffmpeg_cmd, stdin=subprocess.PIPE, stderr=subprocess.DEVNULL)

    for i in range(num_frames):
        p = i / max(1, num_frames - 1)
        ease = ease_in_out_cubic(p)
        
        # Calculate floating-point subpixel viewport
        if motion == "zoom_in":
            scale = 1.0 + (scale_factor - 1.0) * ease
            w = canvas_w / scale
            h = canvas_h / scale
            x0 = (canvas_w - w) / 2.0
            y0 = (canvas_h - h) / 2.0
            
        elif motion == "zoom_out":
            scale = scale_factor - (scale_factor - 1.0) * ease
            w = canvas_w / scale
            h = canvas_h / scale
            x0 = (canvas_w - w) / 2.0
            y0 = (canvas_h - h) / 2.0
            
        elif motion == "pan_right":
            scale = scale_factor
            w = canvas_w / scale
            h = canvas_h / scale
            x0 = (canvas_w - w) * ease
            y0 = (canvas_h - h) / 2.0
            
        elif motion == "pan_left":
            scale = scale_factor
            w = canvas_w / scale
            h = canvas_h / scale
            x0 = (canvas_w - w) * (1.0 - ease)
            y0 = (canvas_h - h) / 2.0
            
        elif motion == "tilt_up":
            scale = scale_factor
            w = canvas_w / scale
            h = canvas_h / scale
            x0 = (canvas_w - w) / 2.0
            y0 = (canvas_h - h) * (1.0 - ease)
            
        elif motion == "tilt_down":
            scale = scale_factor
            w = canvas_w / scale
            h = canvas_h / scale
            x0 = (canvas_w - w) / 2.0
            y0 = (canvas_h - h) * ease
            
        elif motion == "zoom_in_hold":
            split = 0.70
            if p <= split:
                local_p = p / split
                local_ease = ease_in_out_cubic(local_p)
                scale = 1.0 + (scale_factor - 1.0) * local_ease
            else:
                scale = scale_factor
            w = canvas_w / scale
            h = canvas_h / scale
            x0 = (canvas_w - w) / 2.0
            y0 = (canvas_h - h) / 2.0
            
        elif motion == "snap_zoom":
            # Quick snap in first 16 frames, then hold
            snap_f = min(16, num_frames)
            if i <= snap_f:
                local_ease = ease_out_cubic(i / snap_f)
                scale = 1.0 + (scale_factor - 1.0) * local_ease
            else:
                scale = scale_factor
            w = canvas_w / scale
            h = canvas_h / scale
            x0 = (canvas_w - w) / 2.0
            y0 = (canvas_h - h) / 2.0
            
        elif motion == "shake_zoom":
            # Gunshot camera shake in frames 0..10 decaying to zero, then gentle push
            shake_f = 10
            if i <= shake_f:
                decay = (1.0 - i / shake_f)
                sx = math.sin(i * 3.14159 * 2.5) * 22.0 * decay
                sy = math.cos(i * 3.14159 * 2.5) * 16.0 * decay
            else:
                sx, sy = 0.0, 0.0
            scale = 1.05 + (scale_factor - 1.05) * ease
            w = canvas_w / scale
            h = canvas_h / scale
            x0 = (canvas_w - w) / 2.0 + sx
            y0 = (canvas_h - h) / 2.0 + sy
            
        elif motion == "tilt_up_down":
            # Tilt up first half, tilt down second half
            if p <= 0.5:
                sub_ease = ease_in_out_cubic(p * 2.0)
                y_norm = 1.0 - sub_ease
            else:
                sub_ease = ease_in_out_cubic((p - 0.5) * 2.0)
                y_norm = sub_ease
            scale = scale_factor
            w = canvas_w / scale
            h = canvas_h / scale
            x0 = (canvas_w - w) / 2.0
            y0 = (canvas_h - h) * y_norm
            
        elif motion == "pan_zoom":
            scale = 1.08 + (scale_factor - 1.08) * ease
            w = canvas_w / scale
            h = canvas_h / scale
            x0 = (canvas_w - w) * ease
            y0 = (canvas_h - h) / 2.0
            
        else: # Default organic drift
            scale = 1.0 + 0.08 * ease
            w = canvas_w / scale
            h = canvas_h / scale
            x0 = (canvas_w - w) / 2.0
            y0 = (canvas_h - h) / 2.0

        # Subpixel floating-point extent transformation
        frame = img_scaled.transform(
            (width, height),
            Image.Transform.EXTENT,
            (x0, y0, x0 + w, y0 + h),
            resample=Image.Resampling.BICUBIC
        )

        # Optional tail fade-out to black
        if fade_out_frames > 0 and i >= (num_frames - fade_out_frames):
            fade_p = (i - (num_frames - fade_out_frames)) / float(fade_out_frames)
            alpha = max(0.0, min(1.0, 1.0 - fade_p))
            # Darken towards black
            frame = frame.point(lambda val: int(val * alpha))

        proc.stdin.write(frame.tobytes())

    proc.stdin.close()
    proc.wait()
    return out_path

def main():
    parser = argparse.ArgumentParser(description="Subpixel Anti-Jitter Ken Burns Engine")
    parser.add_argument("input", nargs="?", help="Input image file path")
    parser.add_argument("output", nargs="?", help="Output MP4 video path")
    parser.add_argument("--frames", type=int, default=120, help="Number of frames to render")
    parser.add_argument("--fps", type=int, default=24, help="Target framerate (default 24)")
    parser.add_argument("--motion", default="zoom_in", choices=[
        "zoom_in", "zoom_out", "pan_right", "pan_left", "tilt_up", "tilt_down",
        "zoom_in_hold", "snap_zoom", "shake_zoom", "tilt_up_down", "pan_zoom", "drift"
    ], help="Motion recipe")
    parser.add_argument("--scale", type=float, default=1.16, help="Scale multiplier (default 1.16)")
    parser.add_argument("--fade-out", type=int, default=0, help="Number of tail frames to fade to black")
    parser.add_argument("--width", type=int, default=1920, help="Output width")
    parser.add_argument("--height", type=int, default=1080, help="Output height")
    parser.add_argument("--manifest", help="JSON manifest file with multiple shots to batch render")

    args = parser.parse_args()

    if args.manifest:
        with open(args.manifest, "r") as f:
            shots = json.load(f)
        for s in shots:
            print(f"Rendering {s.get('id', 'shot')}: {s['input']} -> {s['output']} ({s.get('frames', 120)} frames)...")
            render_scene(
                img_path=s["input"],
                out_path=s["output"],
                num_frames=s.get("frames", 120),
                motion=s.get("motion", "zoom_in"),
                width=s.get("width", 1920),
                height=s.get("height", 1080),
                fps=s.get("fps", 24),
                scale_factor=s.get("scale", 1.16),
                fade_out_frames=s.get("fade_out", 0)
            )
        print("Manifest batch render complete!")
    elif args.input and args.output:
        render_scene(
            img_path=args.input,
            out_path=args.output,
            num_frames=args.frames,
            motion=args.motion,
            width=args.width,
            height=args.height,
            fps=args.fps,
            scale_factor=args.scale,
            fade_out_frames=args.fade_out
        )
        print(f"Rendered {args.output} successfully.")
    else:
        parser.print_help()

if __name__ == "__main__":
    main()
