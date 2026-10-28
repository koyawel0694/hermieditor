"""Lossless Smart-Cut Video Slicer.

Fast frame-accurate video slicing leveraging keyframe alignment:
- Aligned cuts use lossless stream copying (-c copy).
- GOP-straddling cuts re-encode only boundary GOP slices and stream-copy the interior body.
"""

import argparse
import json
import os
import subprocess
import sys
import tempfile
from typing import List, Optional


def get_keyframes(video_path: str) -> List[float]:
    """Retrieve a sorted list of keyframe presentation timestamps (PTS in seconds).

    Args:
        video_path: Path to the video file.

    Returns:
        Sorted list of keyframe timestamps in seconds.

    Raises:
        FileNotFoundError: If video_path does not exist.
        RuntimeError: If ffprobe command fails.
    """
    if not os.path.exists(video_path):
        raise FileNotFoundError(f"Video file not found: {video_path}")

    cmd = [
        "ffprobe",
        "-v", "error",
        "-select_streams", "v:0",
        "-show_frames",
        "-show_entries", "frame=pkt_pts_time,pts_time,pict_type,key_frame",
        "-of", "json",
        video_path,
    ]

    res = subprocess.run(cmd, capture_output=True, text=True)
    if res.returncode != 0:
        raise RuntimeError(f"ffprobe failed ({res.returncode}): {res.stderr}")

    try:
        data = json.loads(res.stdout)
    except Exception as e:
        raise RuntimeError(f"Failed to parse ffprobe JSON output: {e}")

    keyframes = []
    for frame in data.get("frames", []):
        pict_type = frame.get("pict_type")
        key_frame = frame.get("key_frame")
        if pict_type == "I" or key_frame == 1:
            pts = frame.get("pkt_pts_time") or frame.get("pts_time")
            if pts is not None:
                try:
                    keyframes.append(float(pts))
                except (ValueError, TypeError):
                    continue

    return sorted(list(set(keyframes)))


def smart_trim(
    src_path: str,
    start_sec: float,
    dur_sec: float,
    out_path: str,
    tolerance: float = 0.05,
) -> str:
    """Trim video with smart-cut logic.

    If start and end align with keyframes, performs a 100% lossless stream copy.
    If cut straddles GOP boundaries, re-encodes only boundary slices and stream-copies the interior body.

    Args:
        src_path: Path to input video file.
        start_sec: Trim start time in seconds.
        dur_sec: Trim duration in seconds.
        out_path: Destination output path.
        tolerance: Keyframe alignment tolerance in seconds (default 0.05s).

    Returns:
        Output file path.

    Raises:
        FileNotFoundError: If src_path does not exist.
        ValueError: If start_sec < 0 or dur_sec <= 0.
    """
    if not os.path.exists(src_path):
        raise FileNotFoundError(f"Source file not found: {src_path}")
    if start_sec < 0:
        raise ValueError(f"start_sec must be non-negative, got {start_sec}")
    if dur_sec <= 0:
        raise ValueError(f"dur_sec must be positive, got {dur_sec}")

    out_dir = os.path.dirname(os.path.abspath(out_path))
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)

    end_sec = start_sec + dur_sec
    kfs = get_keyframes(src_path)

    # Check keyframe alignments
    start_aligned = any(abs(start_sec - k) <= tolerance for k in kfs)
    end_aligned = any(abs(end_sec - k) <= tolerance for k in kfs)

    # Case 1: Perfectly aligned with keyframes -> Direct stream copy
    if (start_aligned and end_aligned) or not kfs:
        cmd = [
            "ffmpeg", "-y",
            "-ss", str(start_sec),
            "-i", src_path,
            "-t", str(dur_sec),
            "-c", "copy",
            "-avoid_negative_ts", "make_zero",
            out_path,
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode != 0:
            raise RuntimeError(f"FFmpeg stream copy failed: {res.stderr}")
        return out_path

    # Interior keyframes strictly between start and end
    interior_kfs = [k for k in kfs if (start_sec + tolerance) < k < (end_sec - tolerance)]

    # Case 2: No interior keyframes (cut is entirely inside one GOP or body length is 0)
    if not interior_kfs:
        cmd = [
            "ffmpeg", "-y",
            "-ss", str(start_sec),
            "-i", src_path,
            "-t", str(dur_sec),
            "-c:v", "libx264",
            "-preset", "fast",
            "-crf", "18",
            "-c:a", "aac",
            "-avoid_negative_ts", "make_zero",
            out_path,
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode != 0:
            raise RuntimeError(f"FFmpeg GOP re-encode failed: {res.stderr}")
        return out_path

    # Case 3: Cut crosses GOP boundaries (Head + Body + Tail)
    first_k = interior_kfs[0]
    last_k = interior_kfs[-1]

    with tempfile.TemporaryDirectory() as temp_dir:
        segments = []

        # Head slice (re-encode from start_sec to first_k)
        if not start_aligned and (first_k - start_sec) > tolerance:
            head_dur = first_k - start_sec
            head_path = os.path.join(temp_dir, "head.mp4")
            cmd_head = [
                "ffmpeg", "-y",
                "-ss", str(start_sec),
                "-i", src_path,
                "-t", str(head_dur),
                "-c:v", "libx264",
                "-preset", "fast",
                "-crf", "18",
                "-c:a", "aac",
                "-avoid_negative_ts", "make_zero",
                head_path,
            ]
            res = subprocess.run(cmd_head, capture_output=True, text=True)
            if res.returncode != 0:
                raise RuntimeError(f"FFmpeg head encode failed: {res.stderr}")
            segments.append(head_path)
            body_start = first_k
        else:
            body_start = start_sec

        # Tail parameters
        if not end_aligned and (end_sec - last_k) > tolerance:
            tail_start = last_k
            tail_dur = end_sec - last_k
            tail_path = os.path.join(temp_dir, "tail.mp4")
            body_end = last_k
        else:
            body_end = end_sec
            tail_path = None

        # Body slice (lossless stream copy)
        body_dur = body_end - body_start
        if body_dur > tolerance:
            body_path = os.path.join(temp_dir, "body.mp4")
            cmd_body = [
                "ffmpeg", "-y",
                "-ss", str(body_start),
                "-i", src_path,
                "-t", str(body_dur),
                "-c", "copy",
                "-avoid_negative_ts", "make_zero",
                body_path,
            ]
            res = subprocess.run(cmd_body, capture_output=True, text=True)
            if res.returncode != 0:
                raise RuntimeError(f"FFmpeg body stream copy failed: {res.stderr}")
            segments.append(body_path)

        # Tail slice (re-encode from last_k to end_sec)
        if tail_path:
            cmd_tail = [
                "ffmpeg", "-y",
                "-ss", str(tail_start),
                "-i", src_path,
                "-t", str(tail_dur),
                "-c:v", "libx264",
                "-preset", "fast",
                "-crf", "18",
                "-c:a", "aac",
                "-avoid_negative_ts", "make_zero",
                tail_path,
            ]
            res = subprocess.run(cmd_tail, capture_output=True, text=True)
            if res.returncode != 0:
                raise RuntimeError(f"FFmpeg tail encode failed: {res.stderr}")
            segments.append(tail_path)

        # If only 1 segment ended up being generated, move/copy it directly
        if len(segments) == 1:
            cmd_single = [
                "ffmpeg", "-y",
                "-i", segments[0],
                "-c", "copy",
                out_path,
            ]
            subprocess.run(cmd_single, check=True, capture_output=True)
            return out_path

        # Losslessly concatenate segments
        concat_txt = os.path.join(temp_dir, "concat.txt")
        with open(concat_txt, "w", encoding="utf-8") as f:
            for seg in segments:
                safe_seg = seg.replace("\\", "/").replace("'", "'\\''")
                f.write(f"file '{safe_seg}'\n")

        cmd_concat = [
            "ffmpeg", "-y",
            "-f", "concat",
            "-safe", "0",
            "-i", concat_txt,
            "-c", "copy",
            out_path,
        ]
        res = subprocess.run(cmd_concat, capture_output=True, text=True)
        if res.returncode != 0:
            raise RuntimeError(f"FFmpeg concat failed: {res.stderr}")

    return out_path


def main():
    parser = argparse.ArgumentParser(description="Lossless Smart-Cut Video Slicer")
    parser.add_argument("input", help="Source video file path")
    parser.add_argument("--start", "-s", type=float, required=True, help="Start time in seconds")
    parser.add_argument("--duration", "-d", "--dur", type=float, required=True, help="Duration in seconds")
    parser.add_argument("--output", "-o", "--out", type=str, required=True, help="Output video file path")
    parser.add_argument("--tolerance", "-t", type=float, default=0.05, help="Keyframe alignment tolerance")

    args = parser.parse_args()
    try:
        res = smart_trim(args.input, args.start, args.duration, args.output, tolerance=args.tolerance)
        print(f"Smart cut saved to: {res}")
    except Exception as e:
        sys.stderr.write(f"Error: {e}\n")
        sys.exit(1)


if __name__ == "__main__":
    main()
