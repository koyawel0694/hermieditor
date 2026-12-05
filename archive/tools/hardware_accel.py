#!/usr/bin/env python3
"""
Hardware Encoder Detection & Configuration Module.
Part of HermiEditor High-Speed Rendering Engine.

Detects NVIDIA (NVENC), Intel (QSV), AMD (AMF), or CPU (libx264)
and provides optimized encoding flags across export tiers.
"""

import json
import re
import subprocess
import sys
from typing import Any, Dict, List, Optional

_CACHED_BEST_ENCODER: Optional[Dict[str, Any]] = None

ENCODER_FLAG_PROFILES: Dict[str, Dict[str, List[str]]] = {
    "cpu": {
        "master": ["-c:v", "libx264", "-preset", "medium", "-crf", "17", "-pix_fmt", "yuv420p"],
        "preview": ["-c:v", "libx264", "-preset", "medium", "-crf", "20", "-maxrate", "5000k", "-bufsize", "10000k", "-pix_fmt", "yuv420p"],
        "hq": ["-c:v", "libx264", "-preset", "slow", "-crf", "16", "-maxrate", "12000k", "-bufsize", "24000k", "-pix_fmt", "yuv420p"],
    },
    "nvenc": {
        "master": ["-c:v", "h264_nvenc", "-preset", "p5", "-cq", "19", "-pix_fmt", "yuv420p"],
        "preview": ["-c:v", "h264_nvenc", "-preset", "p3", "-cq", "23", "-b:v", "5000k", "-maxrate", "5000k", "-bufsize", "10000k", "-pix_fmt", "yuv420p"],
        "hq": ["-c:v", "h264_nvenc", "-preset", "p6", "-cq", "17", "-b:v", "12000k", "-maxrate", "12000k", "-bufsize", "24000k", "-pix_fmt", "yuv420p"],
    },
    "qsv": {
        "master": ["-c:v", "h264_qsv", "-preset", "medium", "-global_quality", "20", "-pix_fmt", "nv12"],
        "preview": ["-c:v", "h264_qsv", "-preset", "fast", "-global_quality", "25", "-b:v", "5000k", "-maxrate", "5000k", "-bufsize", "10000k", "-pix_fmt", "nv12"],
        "hq": ["-c:v", "h264_qsv", "-preset", "slow", "-global_quality", "18", "-b:v", "12000k", "-maxrate", "12000k", "-bufsize", "24000k", "-pix_fmt", "nv12"],
    },
    "amf": {
        "master": ["-c:v", "h264_amf", "-quality", "quality", "-rc", "cqp", "-qp_i", "19", "-qp_p", "19", "-pix_fmt", "yuv420p"],
        "preview": ["-c:v", "h264_amf", "-quality", "speed", "-rc", "vbr_latency", "-b:v", "5000k", "-maxrate", "5000k", "-bufsize", "10000k", "-pix_fmt", "yuv420p"],
        "hq": ["-c:v", "h264_amf", "-quality", "high_quality", "-rc", "cqp", "-qp_i", "16", "-qp_p", "16", "-b:v", "12000k", "-maxrate", "12000k", "-bufsize", "24000k", "-pix_fmt", "yuv420p"],
    },
}

SUPPORTED_TIERS = {"master", "preview", "hq"}

# Mapping codec name to encoder type
CODEC_TO_TYPE = {
    "h264_nvenc": "nvenc",
    "nvenc": "nvenc",
    "h264_qsv": "qsv",
    "qsv": "qsv",
    "h264_amf": "amf",
    "amf": "amf",
    "libx264": "cpu",
    "cpu": "cpu",
}


def probe_ffmpeg_capabilities() -> Dict[str, List[str]]:
    """
    Probes ffmpeg for available encoders and hwaccel methods.
    """
    encoders: List[str] = []
    hwaccels: List[str] = []

    try:
        enc_res = subprocess.run(
            ["ffmpeg", "-encoders"],
            capture_output=True,
            text=True,
            check=False,
            timeout=5,
        )
        if enc_res.returncode == 0:
            for line in enc_res.stdout.splitlines():
                line = line.strip()
                match = re.match(r"^[VAFS.]+\s+([a-zA-Z0-9_\-]+)", line)
                if match:
                    encoders.append(match.group(1))
    except (FileNotFoundError, subprocess.SubprocessError):
        encoders = ["libx264"]

    try:
        hw_res = subprocess.run(
            ["ffmpeg", "-hwaccels"],
            capture_output=True,
            text=True,
            check=False,
            timeout=5,
        )
        if hw_res.returncode == 0:
            reading_methods = False
            for line in hw_res.stdout.splitlines():
                line = line.strip()
                if "Hardware acceleration methods:" in line:
                    reading_methods = True
                    continue
                if reading_methods and line:
                    hwaccels.append(line.lower())
    except (FileNotFoundError, subprocess.SubprocessError):
        hwaccels = []

    if not encoders:
        encoders = ["libx264"]

    return {"encoders": encoders, "hwaccels": hwaccels}


def is_encoder_functional(encoder: str) -> bool:
    """
    Verifies if a specific encoder can initialize and encode a 1-frame dummy stream.
    Protects against hardware encoders compiled in FFmpeg without runtime GPU drivers.
    """
    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=black:s=64x64:d=0.04",
        "-c:v",
        encoder,
        "-f",
        "null",
        "-",
    ]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=3)
        return res.returncode == 0
    except (FileNotFoundError, subprocess.SubprocessError):
        return False


def detect_best_encoder(force_refresh: bool = False, verify_functional: bool = True) -> Dict[str, Any]:
    """
    Detects the best available video encoder in order of priority:
    1. NVIDIA NVENC (h264_nvenc)
    2. Intel QSV (h264_qsv)
    3. AMD AMF (h264_amf)
    4. CPU fallback (libx264)

    Returns:
        dict: {'type': 'nvenc'|'qsv'|'amf'|'cpu', 'encoder': '...', 'hwaccel': '...'|None}
    """
    global _CACHED_BEST_ENCODER
    if _CACHED_BEST_ENCODER is not None and not force_refresh:
        return _CACHED_BEST_ENCODER

    caps = probe_ffmpeg_capabilities()
    available_encoders = caps.get("encoders", [])
    available_hwaccels = caps.get("hwaccels", [])

    candidates = [
        {
            "type": "nvenc",
            "encoder": "h264_nvenc",
            "hwaccel": "cuda" if "cuda" in available_hwaccels else ("d3d11va" if "d3d11va" in available_hwaccels else "cuda"),
        },
        {
            "type": "qsv",
            "encoder": "h264_qsv",
            "hwaccel": "qsv" if "qsv" in available_hwaccels else "qsv",
        },
        {
            "type": "amf",
            "encoder": "h264_amf",
            "hwaccel": "d3d11va" if "d3d11va" in available_hwaccels else ("amf" if "amf" in available_hwaccels else "d3d11va"),
        },
    ]

    selected: Optional[Dict[str, Any]] = None

    for cand in candidates:
        if cand["encoder"] in available_encoders:
            if not verify_functional or is_encoder_functional(cand["encoder"]):
                selected = cand
                break

    if selected is None:
        selected = {
            "type": "cpu",
            "encoder": "libx264",
            "hwaccel": None,
        }

    _CACHED_BEST_ENCODER = selected
    return selected


def get_encoder_flags(target_tier: str = "master", encoder_type: Optional[str] = None) -> List[str]:
    """
    Returns exact FFmpeg flags for a given target tier and encoder type.

    Args:
        target_tier: 'master' | 'preview' | 'hq'
        encoder_type: 'nvenc' | 'qsv' | 'amf' | 'cpu' (or codec name like 'h264_nvenc').
                      If None, auto-detected via detect_best_encoder().

    Returns:
        list of FFmpeg command arguments.
    """
    if target_tier not in SUPPORTED_TIERS:
        raise ValueError(f"Invalid target_tier '{target_tier}'. Must be one of {sorted(list(SUPPORTED_TIERS))}")

    if encoder_type is None:
        detected = detect_best_encoder()
        norm_type = detected["type"]
    else:
        norm_type = CODEC_TO_TYPE.get(encoder_type.lower())
        if not norm_type or norm_type not in ENCODER_FLAG_PROFILES:
            raise ValueError(f"Unsupported encoder_type '{encoder_type}'. Must be one of {sorted(list(ENCODER_FLAG_PROFILES.keys()))}")

    return list(ENCODER_FLAG_PROFILES[norm_type][target_tier])


if __name__ == "__main__":
    best = detect_best_encoder(force_refresh=True)
    caps = probe_ffmpeg_capabilities()
    tiers = {tier: get_encoder_flags(tier, best["type"]) for tier in sorted(SUPPORTED_TIERS)}

    summary = {
        "best_encoder": best,
        "available_encoders": caps.get("encoders", []),
        "available_hwaccels": caps.get("hwaccels", []),
        "tiers": tiers,
    }
    print(json.dumps(summary, indent=2))
