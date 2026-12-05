#!/usr/bin/env python3
"""
HermiEditor Benchmark Utility:
Measures head-to-head performance between the legacy 5-pass sequential pipeline
and the new fast single-pass GPU-accelerated pipeline.
"""

import os
import sys
import time
import subprocess
import tempfile
import shutil

# Ensure access to workspace
root_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, root_dir)

from templates.render_pipeline import render_project as render_legacy
from templates.fast_render_pipeline import render_project_fast

def create_synthetic_project(work_dir, num_scenes=3, scene_dur=3.0):
    """Generates synthetic media assets for reliable, repeatable benchmarking."""
    scenes = []
    print(f"[BENCHMARK-SETUP] Generating {num_scenes} synthetic scenes ({scene_dur}s each)...")
    
    colors = ["#1a1d24", "#0f3854", "#2e1a47", "#1d472b"]
    for i in range(num_scenes):
        c = colors[i % len(colors)]
        clip_path = os.path.join(work_dir, f"raw_scene_{i+1}.mp4")
        subprocess.run([
            "ffmpeg", "-y", "-f", "lavfi",
            "-i", f"color=c={c}:s=1080x1920:d={scene_dur}:r=30",
            "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
            clip_path
        ], check=True, capture_output=True)
        
        scenes.append({
            "src": clip_path,
            "ss": 0.0,
            "dur": scene_dur,
            "zoom": "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30"
        })

    # Master audio track
    total_dur = num_scenes * scene_dur
    audio_path = os.path.join(work_dir, "master_audio.wav")
    subprocess.run([
        "ffmpeg", "-y", "-f", "lavfi",
        "-i", f"sine=frequency=440:duration={total_dur}",
        "-c:a", "pcm_s16le", audio_path
    ], check=True, capture_output=True)

    # Subtitle file (.ass)
    ass_path = os.path.join(work_dir, "subtitles.ass")
    with open(ass_path, "w", encoding="utf-8") as f:
        f.write(f"""[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Liberation Sans,52,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,1,0,0,0,100,100,0,0,1,2,0,2,30,30,280,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.50,0:00:03.00,Default,,0,0,0,,High-speed rendering benchmark
Dialogue: 0,0:00:03.50,0:00:06.00,Default,,0,0,0,,Testing GPU single-pass execution
Dialogue: 0,0:00:06.50,0:00:09.00,Default,,0,0,0,,Maximum throughput verified
""")

    return scenes, audio_path, ass_path, total_dur


def run_benchmark():
    with tempfile.TemporaryDirectory() as td:
        scenes, master_audio, ass_path, target_dur = create_synthetic_project(td, num_scenes=3, scene_dur=3.0)
        
        legacy_outbox = os.path.join(td, "legacy_outbox")
        fast_outbox = os.path.join(td, "fast_outbox")
        
        print("\n=======================================================")
        print(" 1. BENCHMARKING LEGACY PIPELINE (5-pass CPU sequential)")
        print("=======================================================")
        t0 = time.time()
        render_legacy(
            scenes=scenes,
            master_audio=master_audio,
            ass_captions=ass_path,
            target_dur=target_dur,
            outbox_dir=legacy_outbox,
            slug="bench_legacy"
        )
        t_legacy = time.time() - t0
        print(f"\n>>> [LEGACY TIME]: {t_legacy:.2f} seconds")

        print("\n=======================================================")
        print(" 2. BENCHMARKING FAST PIPELINE (Parallel + GPU Single-Pass)")
        print("=======================================================")
        t0 = time.time()
        res_fast = render_project_fast(
            scenes=scenes,
            master_audio=master_audio,
            ass_captions=ass_path,
            target_dur=target_dur,
            outbox_dir=fast_outbox,
            slug="bench_fast"
        )
        t_fast = time.time() - t0
        print(f"\n>>> [FAST TIME]:   {t_fast:.2f} seconds")

        speedup = t_legacy / max(t_fast, 0.001)

        print("\n=======================================================")
        print("              BENCHMARK RESULTS CARD                  ")
        print("=======================================================")
        print(f" Total Video Rendered: {target_dur:.1f}s (1080x1920 Vertical)")
        print(f" Legacy Pipeline:      {t_legacy:.2f}s")
        print(f" Fast Pipeline:        {t_fast:.2f}s")
        print(f" Speedup Factor:       {speedup:.1f}x FASTER ({((t_legacy - t_fast) / t_legacy) * 100:.1f}% time saved)")
        print("=======================================================\n")
        
        return speedup >= 2.0


if __name__ == "__main__":
    success = run_benchmark()
    sys.exit(0 if success else 1)
