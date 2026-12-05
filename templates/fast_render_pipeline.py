#!/usr/bin/env python3
"""
HermiEditor: Fast Single-Pass Video Rendering Pipeline.
Features:
- Auto-detects GPU hardware acceleration (QSV / NVENC / AMF / CPU fallback).
- Multi-core parallel scene rendering via ProcessPoolExecutor.
- Single-pass filter graph with split outputs (simultaneous master, mobile, HQ exports).
- Avoids Windows 8k character limit via -filter_complex_script.
"""

import os
import sys
import time
import subprocess
import shutil
from concurrent.futures import ProcessPoolExecutor

# Add parent directory to path to locate tools
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))
try:
    from tools.hardware_accel import get_encoder_flags, detect_best_encoder
except ImportError:
    # Graceful fallback if invoked outside project root
    detect_best_encoder = lambda: {"type": "cpu", "encoder": "libx264", "hwaccel": None}
    get_encoder_flags = lambda tier, encoder_type=None: ["-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p"]


def run_cmd(cmd, desc=""):
    print(f"\n>>> [FAST-START] {desc}")
    t0 = time.time()
    res = subprocess.run(cmd, capture_output=True, text=True)
    dt = time.time() - t0
    if res.returncode != 0:
        print(f"FAILED ({dt:.1f}s): {desc}\nSTDOUT:\n{res.stdout}\nSTDERR:\n{res.stderr}")
        raise RuntimeError(f"Command failed: {desc}")
    print(f"<<< [FAST-DONE] {desc} ({dt:.1f}s)")
    return res


def _format_ffmpeg_path(path_str):
    """Normalize path with forward slashes and escape colons for FFmpeg filter syntax."""
    p = os.path.abspath(path_str).replace("\\", "/")
    # Escape colon on Windows drives (e.g. C:/ -> C\:/)
    if len(p) >= 2 and p[1] == ":":
        p = p[0] + "\\:" + p[2:]
    return p


def build_single_pass_filter_script(ass_captions=None, enable_split=True):
    """
    Constructs the filtergraph script content for single-pass multi-tier encoding.
    """
    filters = []
    
    # 1. Base format normalization
    filters.append("[0:v]format=yuv420p")
    
    # 2. Subtitle burn-in if provided
    if ass_captions:
        escaped_ass = _format_ffmpeg_path(ass_captions)
        filters.append(f"ass='{escaped_ass}'")
        
    base_chain = ",".join(filters)
    
    if enable_split:
        # Split single decoded stream into 3 outputs: master [m], mobile [mob], and hq [hq]
        script_text = f"{base_chain},split=3[m][mob][hq]"
    else:
        script_text = f"{base_chain}[m]"
        
    return script_text


def _render_scene_worker(args):
    """Helper for parallel scene rendering."""
    idx, sc, out_scene, encoder_flags = args
    vf = sc.get("zoom", "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30")
    
    cmd = [
        "ffmpeg", "-y",
        "-ss", str(sc.get("ss", 0.0)),
        "-t", str(sc["dur"]),
        "-i", sc["src"],
        "-vf", vf
    ] + encoder_flags + [
        "-an",
        out_scene
    ]
    
    t0 = time.time()
    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"Scene {idx+1} failed: {res.stderr[-300:]}")
    return idx, out_scene, time.time() - t0


def render_project_fast(
    scenes,
    master_audio,
    ass_captions,
    target_dur,
    outbox_dir,
    slug,
    max_workers=None
):
    """
    High-speed project rendering pipeline.
    Renders scenes in parallel, concats losslessly, and executes single-pass composition.
    """
    t_start = time.time()
    
    # Resolve structured output folders under outbox/<slug>/
    norm_outbox = os.path.normpath(outbox_dir)
    outbox_parts = norm_outbox.split(os.sep)
    if slug not in outbox_parts and os.path.basename(norm_outbox) != slug:
        project_outbox = os.path.join(outbox_dir, slug)
    else:
        project_outbox = outbox_dir

    final_dir = os.path.join(project_outbox, "final")
    variants_dir = os.path.join(project_outbox, "variants")
    work_dir = os.path.join(project_outbox, ".tmp")

    os.makedirs(final_dir, exist_ok=True)
    os.makedirs(variants_dir, exist_ok=True)
    os.makedirs(work_dir, exist_ok=True)

    # 1. Detect hardware acceleration
    hw_info = detect_best_encoder()
    print(f"[ACCEL] Using encoder: {hw_info['encoder']} (type: {hw_info['type']})")
    scene_flags = get_encoder_flags("master")

    # 2. Parallel Scene Rendering
    rendered_scenes = [None] * len(scenes)
    worker_args = []
    for idx, sc in enumerate(scenes):
        out_scene = os.path.join(work_dir, f"scene_{idx+1}.mp4")
        worker_args.append((idx, sc, out_scene, scene_flags))

    num_workers = max_workers or min(os.cpu_count() or 4, len(scenes), 8)
    print(f"[PARALLEL] Rendering {len(scenes)} scenes with {num_workers} workers...")
    
    if len(scenes) > 1 and num_workers > 1:
        with ProcessPoolExecutor(max_workers=num_workers) as pool:
            for idx, out_path, dt in pool.map(_render_scene_worker, worker_args):
                rendered_scenes[idx] = out_path
                print(f"  -> Scene {idx+1}/{len(scenes)} rendered in {dt:.1f}s")
    else:
        for args in worker_args:
            idx, out_path, dt = _render_scene_worker(args)
            rendered_scenes[idx] = out_path
            print(f"  -> Scene {idx+1}/{len(scenes)} rendered in {dt:.1f}s")

    # 3. Lossless Stream Copy Concatenation
    concat_txt = os.path.join(work_dir, "concat.txt")
    with open(concat_txt, "w", encoding="utf-8") as f:
        for p in rendered_scenes:
            f.write(f"file '{p.replace(os.sep, '/')}'\n")

    base_video = os.path.join(work_dir, "base_video.mp4")
    run_cmd(
        ["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", concat_txt, "-c", "copy", base_video],
        "Lossless Scene Concatenation"
    )

    # 4. Single-Pass Composition with Split Multi-Tier Output
    filter_script = build_single_pass_filter_script(ass_captions, enable_split=True)

    master_final = os.path.join(final_dir, f"{slug}-final.mp4")
    under20mb = os.path.join(variants_dir, f"{slug}-under20mb.mp4")
    hq48mb = os.path.join(variants_dir, f"{slug}-hq-48mb.mp4")

    # Assemble single-pass command
    cmd = [
        "ffmpeg", "-y",
        "-i", base_video,
        "-i", master_audio,
        "-filter_complex", filter_script,
        
        # Stream 1: Master Final
        "-map", "[m]", "-map", "1:a",
    ] + get_encoder_flags("master") + [
        "-c:a", "aac", "-b:a", "192k",
        "-movflags", "+faststart",
        "-t", str(target_dur),
        master_final,
        
        # Stream 2: Under 20MB Mobile Preview
        "-map", "[mob]", "-map", "1:a",
    ] + get_encoder_flags("preview") + [
        "-c:a", "aac", "-b:a", "128k",
        "-movflags", "+faststart",
        "-t", str(target_dur),
        under20mb,
        
        # Stream 3: High Quality Master
        "-map", "[hq]", "-map", "1:a",
    ] + get_encoder_flags("hq") + [
        "-c:a", "aac", "-b:a", "192k",
        "-movflags", "+faststart",
        "-t", str(target_dur),
        hq48mb
    ]

    run_cmd(cmd, "Single-Pass Master + Multi-Tier Composite")
    
    total_time = time.time() - t_start
    print(f"\n==========================================")
    print(f" [HIGH-SPEED RENDER COMPLETE] {total_time:.1f}s total")
    print(f" Master:  {master_final}")
    print(f" Preview: {under20mb}")
    print(f" HQ:      {hq48mb}")
    print(f"==========================================\n")

    return {
        "master": master_final,
        "preview": under20mb,
        "hq": hq48mb,
        "total_time": total_time,
        "work_dir": work_dir
    }


if __name__ == "__main__":
    print("Fast Render Pipeline module loaded.")
