#!/usr/bin/env python3
"""
tools/auto_director.py - Intelligent Resource Mapper for HermiEditor.

Fully utilizes workspace assets:
- Sound catalog (my-sounds/catalog.json) indexed by category with motivated SFX placement.
- Ken Burns motion presets (zoom_in, zoom_out, pan_left, pan_right).
- Safe-zone crop calculation for 9:16 vertical and 16:9 landscape.
- Color grading presets (editorial, cinematic, warm_drama, vibrant_social, vintage, noir).
- Command-line interface for inbox processing.
"""

import argparse
import json
import os
import re
import string
import subprocess
import sys
from typing import Any, Dict, List, Optional, Tuple, Union

# ---------------------------------------------------------------------------
# Path & Catalog Helpers
# ---------------------------------------------------------------------------

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
DEFAULT_CATALOG_PATH = os.path.join(REPO_ROOT, "my-sounds", "catalog.json")

def _find_catalog_path(catalog_path: str = "my-sounds/catalog.json") -> str:
    """Resolve sound catalog path against cwd and repository root."""
    if os.path.exists(catalog_path):
        return os.path.abspath(catalog_path)
    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
    candidate = os.path.join(repo_root, catalog_path)
    if os.path.exists(candidate):
        return os.path.abspath(candidate)
    raise FileNotFoundError(f"Sound catalog not found: {catalog_path}")


SEMANTIC_KEYWORDS = {
    "riser": [
        "riser", "tension", "suspense-tension", "trailer_suspense", "swell"
    ],
    "impact": [
        "impact", "boom", "hit", "drop", "thud", "strike", "slam", "slap",
        "punch", "clang", "explosion", "braam", "bass-drop", "deep_impact"
    ],
    "swoosh": [
        "whoosh", "swoosh", "swish", "whip", "slice", "cut", "fast_whoosh",
        "blade_swish", "transition"
    ],
    "ui": [
        "click", "typing", "pop", "bubble", "ping", "notification", "glitch",
        "buzzer", "cash", "cha-ching", "pay", "camera", "shutter", "snap",
        "mouse", "keyboard"
    ],
    "ambient": [
        "wind", "cricket", "rumble", "pulse", "loop", "heartbeat", "chimes",
        "doorbell", "knocking", "bell", "gong", "shatter", "paper", "crumple",
        "turn"
    ],
    "ding": [
        "ding", "chime", "bell", "gong", "achievement", "apple-pay", "correct"
    ],
    "drama": [
        "violin", "braam", "gasp", "sad", "reveal", "climax", "flashback",
        "harp", "memory", "emotional", "orchestral", "brass", "mystery",
        "clock_gong", "dramatic"
    ]
}


def load_sound_catalog(catalog_path: str = "my-sounds/catalog.json") -> Dict[str, List[Dict[str, Any]]]:
    """
    Loads and indexes sounds by category (e.g. riser, impact, swoosh, ui, ambient, ding, drama).
    Returns a dictionary mapping category name to a list of sound metadata dictionaries.
    """
    resolved_catalog_path = _find_catalog_path(catalog_path)
    catalog_dir = os.path.dirname(resolved_catalog_path)

    with open(resolved_catalog_path, "r", encoding="utf-8") as f:
        raw_items = json.load(f)

    indexed: Dict[str, List[Dict[str, Any]]] = {
        cat: [] for cat in SEMANTIC_KEYWORDS
    }
    # Add swoosh/whoosh alias
    indexed["whoosh"] = []

    for item in raw_items:
        filename = item.get("filename", "")
        fn_lower = filename.lower()
        rel_path = item.get("rel_path", "")

        # Resolve local accessible path
        candidate_path = os.path.join(catalog_dir, rel_path) if rel_path else ""
        if not os.path.exists(candidate_path):
            if os.path.exists(item.get("abs_path", "")):
                candidate_path = item["abs_path"]
            else:
                candidate_path = os.path.join(catalog_dir, filename)

        sound_entry = {
            "filename": filename,
            "rel_path": rel_path,
            "path": candidate_path,
            "abs_path": candidate_path,
            "duration": float(item.get("duration", 0.0)),
            "size_kb": float(item.get("size_kb", 0.0)),
            "sample_rate": int(item.get("sample_rate", 44100)),
            "channels": int(item.get("channels", 2)),
            "raw_category": item.get("category", ""),
            "matched_categories": []
        }

        # Check semantic keywords
        matched = False
        for cat, kws in SEMANTIC_KEYWORDS.items():
            if any(kw in fn_lower for kw in kws):
                indexed[cat].append(sound_entry)
                sound_entry["matched_categories"].append(cat)
                matched = True

        # Keep original folder category indexed as well
        raw_cat = item.get("category", "")
        if raw_cat:
            if raw_cat not in indexed:
                indexed[raw_cat] = []
            indexed[raw_cat].append(sound_entry)

    # Sync whoosh with swoosh
    indexed["whoosh"] = indexed["swoosh"]

    return indexed


# ---------------------------------------------------------------------------
# Narrative Trigger Definitions & Sound Matcher
# ---------------------------------------------------------------------------

TRIGGER_RULES = {
    # Drama / Impact
    "suddenly": {"category": "impact", "gain_db": -16.0, "preferred": ["sudden-suspense-hit.mp3", "cinematic-sub-boom.mp3"]},
    "danger": {"category": "impact", "gain_db": -16.0, "preferred": ["suspense-tension-riser.mp3", "cinematic-braam.mp3"]},
    "shock": {"category": "drama", "gain_db": -16.0, "preferred": ["shocked-gasp.mp3", "sudden-suspense-hit.mp3"]},
    "threat": {"category": "impact", "gain_db": -16.0, "preferred": ["cinematic_deep_impact.mp3"]},
    "crisis": {"category": "drama", "gain_db": -16.0, "preferred": ["heartbeat-stress.mp3"]},

    # Secret / Reveal
    "secret": {"category": "drama", "gain_db": -17.0, "preferred": ["achievement_chime_reveal.mp3", "dream-harp-flashback.mp3"]},
    "reveal": {"category": "drama", "gain_db": -17.0, "preferred": ["achievement_chime_reveal.mp3", "among-us-reveal.mp3"]},
    "mystery": {"category": "ambient", "gain_db": -18.0, "preferred": ["heartbeat_mystery_pulse.mp3"]},
    "truth": {"category": "drama", "gain_db": -17.0, "preferred": ["dramatic_bell_toll.mp3"]},
    "discovered": {"category": "ding", "gain_db": -17.0, "preferred": ["achievement_chime_reveal.mp3"]},

    # Money / Numbers
    "million": {"category": "ui", "gain_db": -18.0, "preferred": ["cash-register-cha-ching.mp3", "apple-pay-chime.mp3"]},
    "billion": {"category": "ui", "gain_db": -18.0, "preferred": ["cash-register-cha-ching.mp3"]},
    "money": {"category": "ui", "gain_db": -18.0, "preferred": ["cash-register-cha-ching.mp3"]},
    "dollars": {"category": "ui", "gain_db": -18.0, "preferred": ["cash-register-drawer.mp3"]},
    "cash": {"category": "ui", "gain_db": -18.0, "preferred": ["cash-register-cha-ching.mp3"]},
    "wealth": {"category": "ui", "gain_db": -18.0, "preferred": ["apple-pay-chime.mp3"]},

    # Success / Breakthrough
    "success": {"category": "ding", "gain_db": -16.0, "preferred": ["ding-correct-gameshow.mp3", "achievement_chime_reveal.mp3"]},
    "win": {"category": "ding", "gain_db": -16.0, "preferred": ["ding-correct-gameshow.mp3"]},
    "won": {"category": "ding", "gain_db": -16.0, "preferred": ["ding-correct-gameshow.mp3"]},
    "achieve": {"category": "ding", "gain_db": -16.0, "preferred": ["achievement_chime_reveal.mp3"]},
    "breakthrough": {"category": "ding", "gain_db": -16.0, "preferred": ["ding-bell-chime.mp3"]},

    # Progression / Action
    "now": {"category": "ui", "gain_db": -20.0, "preferred": ["pop-clean.mp3", "whoosh-transition-fast.mp3"]},
    "first": {"category": "ui", "gain_db": -20.0, "preferred": ["bubble-pop.mp3", "pop-clean.mp3"]},
    "finally": {"category": "ding", "gain_db": -18.0, "preferred": ["ding-bell-subtle.mp3"]},
    "next": {"category": "swoosh", "gain_db": -20.0, "preferred": ["whoosh-transition-fast.mp3"]},
    "step": {"category": "ui", "gain_db": -21.0, "preferred": ["mouse-click-clean.mp3", "pop-clean.mp3"]}
}


def _select_sound_from_catalog(
    catalog: Dict[str, List[Dict[str, Any]]],
    category: str,
    preferred: Optional[List[str]] = None
) -> Optional[Dict[str, Any]]:
    """Finds a matching sound from catalog, trying preferred names first."""
    sounds = catalog.get(category, [])
    if not sounds:
        # Fallback to any sound in catalog
        for sound_list in catalog.values():
            if sound_list:
                return sound_list[0]
        return None

    if preferred:
        for pref in preferred:
            for s in sounds:
                if s["filename"] == pref or pref in s["filename"]:
                    return s

    return sounds[0]


def match_sfx_for_transcript(
    transcript_words: Union[List[Any], Dict[str, Any]],
    scene_boundaries: Optional[List[Any]] = None,
    catalog: Optional[Dict[str, List[Dict[str, Any]]]] = None,
    catalog_path: str = "my-sounds/catalog.json"
) -> List[Dict[str, Any]]:
    """
    Automatically finds narrative trigger words (e.g. now, suddenly, first, million,
    success, danger, secret, reveal) or scene cuts, and places appropriate motivated
    SFX from the catalog at exact millisecond timestamps with safe gains (-14dB to -22dB).
    """
    if catalog is None:
        try:
            catalog = load_sound_catalog(catalog_path)
        except Exception:
            catalog = {}

    matches: List[Dict[str, Any]] = []

    # Normalize transcript_words
    word_items = []
    if isinstance(transcript_words, dict):
        if "words" in transcript_words and isinstance(transcript_words["words"], list):
            word_items = transcript_words["words"]
        elif "segments" in transcript_words and isinstance(transcript_words["segments"], list):
            for seg in transcript_words["segments"]:
                word_items.extend(seg.get("words", []))
    elif isinstance(transcript_words, list):
        word_items = transcript_words

    for idx, item in enumerate(word_items):
        if isinstance(item, dict):
            raw_text = item.get("text") or item.get("word") or ""
            start = item.get("start")
            if start is None:
                start = item.get("timestamp", item.get("time", idx * 1.5))
        elif isinstance(item, str):
            raw_text = item
            start = idx * 1.5
        elif isinstance(item, (tuple, list)) and len(item) >= 2:
            raw_text = str(item[0])
            start = float(item[1])
        else:
            continue

        clean_word = raw_text.lower().strip(string.punctuation + " \t\r\n")
        if clean_word in TRIGGER_RULES:
            rule = TRIGGER_RULES[clean_word]
            cat = rule["category"]
            safe_gain = max(-22.0, min(-14.0, float(rule["gain_db"])))
            sound = _select_sound_from_catalog(catalog, cat, rule.get("preferred"))

            ts_sec = round(float(start), 3)
            ts_ms = int(round(ts_sec * 1000))

            match_entry = {
                "name": sound["filename"] if sound else f"{clean_word}_sfx.mp3",
                "path": sound["path"] if sound else "",
                "timestamp": ts_sec,
                "timestamp_ms": ts_ms,
                "gain_db": safe_gain,
                "trigger": f"word:{clean_word}",
                "category": cat,
                "duration": sound.get("duration", 1.0) if sound else 1.0
            }
            matches.append(match_entry)

    # Process scene boundaries (cuts)
    if scene_boundaries:
        for boundary in scene_boundaries:
            if isinstance(boundary, (int, float)):
                ts_sec = float(boundary)
            elif isinstance(boundary, dict):
                ts_sec = float(boundary.get("start", boundary.get("ss", 0.0)))
            else:
                continue

            # Scene cuts motivate whoosh/swoosh transitions (except at start 0.0s)
            if ts_sec > 0.0:
                ts_sec = round(ts_sec, 3)
                ts_ms = int(round(ts_sec * 1000))
                swoosh_sound = _select_sound_from_catalog(
                    catalog,
                    "swoosh",
                    ["whoosh-transition-fast.mp3", "whoosh_fast_transition.mp3"]
                )
                matches.append({
                    "name": swoosh_sound["filename"] if swoosh_sound else "whoosh-transition-fast.mp3",
                    "path": swoosh_sound["path"] if swoosh_sound else "",
                    "timestamp": ts_sec,
                    "timestamp_ms": ts_ms,
                    "gain_db": -19.0,  # Safe gain within -14dB to -22dB
                    "trigger": "scene_cut",
                    "category": "swoosh",
                    "duration": swoosh_sound.get("duration", 1.0) if swoosh_sound else 1.0
                })

    # Sort matches by timestamp
    matches.sort(key=lambda x: x["timestamp"])
    return matches


def match_sfx(
    transcript: Union[List[Any], Dict[str, Any], str],
    scene_boundaries: Optional[List[Any]] = None,
    catalog: Optional[Dict[str, List[Dict[str, Any]]]] = None,
    catalog_path: str = "my-sounds/catalog.json",
    style: str = "explainer",
    dry_run: bool = False,
    max_sfx: int = 5,
) -> List[Dict[str, Any]]:
    """
    Motivated SFX matching conforming to HermiEditor rules.
    Rule 16: Mini-drama mode enforces STRICTLY NO SFX.
    """
    if style == "mini-drama":
        return []

    # Parse if string
    transcript_words = transcript
    if isinstance(transcript, str):
        if os.path.exists(transcript):
            try:
                with open(transcript, "r", encoding="utf-8") as f:
                    transcript_words = json.load(f)
            except Exception:
                transcript_words = []
        else:
            transcript_words = []

    matches = match_sfx_for_transcript(
        transcript_words=transcript_words,
        scene_boundaries=scene_boundaries,
        catalog=catalog,
        catalog_path=catalog_path
    )

    if not matches and dry_run:
        cat_file = "pop-clean.mp3"
        try:
            resolved_cat = _find_catalog_path(catalog_path)
            cat_dir = os.path.dirname(resolved_cat)
            sound_p = os.path.join(cat_dir, "explainer", cat_file)
        except Exception:
            sound_p = os.path.join(REPO_ROOT, "my-sounds", "explainer", cat_file)

        matches = [{
            "name": cat_file,
            "path": sound_p,
            "timestamp": 1.0,
            "timestamp_ms": 1000,
            "gain_db": -16.0,
            "trigger": "fallback_cue",
            "category": "ui",
            "duration": 0.5
        }]

    return matches[:max_sfx] if max_sfx else matches


# ---------------------------------------------------------------------------
# Visual Beat Plan & Motion Presets
# ---------------------------------------------------------------------------

ZOOM_STYLES = ["zoom_in", "zoom_out", "pan_left", "pan_right"]

SAFE_ZONES = {
    "9:16": {
        "format": "9:16",
        "width": 1080,
        "height": 1920,
        "top": 160,
        "bottom": 280,
        "left": 60,
        "right": 120,
        "margin_v": 280,
        "safe_width": 900,
        "safe_height": 1480,
        "crop_filter": "scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920"
    },
    "16:9": {
        "format": "16:9",
        "width": 1920,
        "height": 1080,
        "top": 108,
        "bottom": 108,
        "left": 192,
        "right": 192,
        "margin_v": 54,
        "safe_width": 1536,
        "safe_height": 864,
        "crop_filter": "scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080"
    }
}

COLOR_PRESETS = {
    "editorial": {
        "name": "editorial",
        "filter": "eq=contrast=1.06:brightness=0.01:saturation=1.02",
        "description": "Clean editorial high contrast with neutral saturation"
    },
    "cinematic": {
        "name": "cinematic",
        "filter": "curves=m='0/0.04 0.25/0.22 0.75/0.82 1/0.98':r='0/0 0.5/0.48 1/1':b='0/0.05 0.5/0.5 1/0.95',eq=contrast=1.08:saturation=1.05",
        "description": "Filmic S-curve, lifted deep blacks, teal shadows, warm midtones"
    },
    "mini-drama": {
        "name": "cinematic",
        "filter": "curves=m='0/0.04 0.25/0.22 0.75/0.82 1/0.98':r='0/0 0.5/0.48 1/1':b='0/0.05 0.5/0.5 1/0.95',eq=contrast=1.08:saturation=1.05",
        "description": "Filmic S-curve, lifted deep blacks, teal shadows, warm midtones"
    },
    "warm_drama": {
        "name": "warm_drama",
        "filter": "curves=r='0/0 0.5/0.53 1/1':b='0/0 0.5/0.46 1/0.95',eq=contrast=1.05:saturation=1.05",
        "description": "Warm amber highlights, softened contrast, emotional depth"
    },
    "vibrant_social": {
        "name": "vibrant_social",
        "filter": "eq=contrast=1.12:brightness=0.02:saturation=1.20",
        "description": "Vibrant saturation boost for mobile shorts/reels"
    },
    "vintage": {
        "name": "vintage",
        "filter": "curves=vintage,eq=contrast=1.02:saturation=0.90",
        "description": "Muted nostalgic film curves"
    },
    "noir": {
        "name": "noir",
        "filter": "hue=s=0,eq=contrast=1.20",
        "description": "High contrast black and white"
    }
}


def _build_ken_burns_filter(style: str, width: int, height: int) -> str:
    """Generates FFmpeg zoompan filter expression for the specified Ken Burns style."""
    dim = f"{width}x{height}"
    if style == "zoom_in":
        return f"zoompan=z='min(zoom+0.0015,1.15)':d=125:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s={dim}"
    elif style == "zoom_out":
        return f"zoompan=z='if(lte(zoom,1.0),1.15,max(1.001,zoom-0.0015))':d=125:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s={dim}"
    elif style == "pan_left":
        return f"zoompan=z=1.12:x='if(lte(on,1),iw*0.08,max(0,x-1))':y='ih/2-(ih/zoom/2)':d=125:s={dim}"
    elif style == "pan_right":
        return f"zoompan=z=1.12:x='if(lte(on,1),0,min(iw*0.08,x+1))':y='ih/2-(ih/zoom/2)':d=125:s={dim}"
    else:
        return f"scale={dim}"


class BeatPlan(list):
    """
    List of scenes with Ken Burns zoom styles, safe zones, and color grading assigned.
    Also supports dict-like key access for backwards/pipeline compatibility.
    """
    def __init__(self, scenes: List[Dict[str, Any]], format: str = "9:16", style: str = "editorial",
                 safe_zone: Optional[Dict[str, Any]] = None, color_grading: Optional[Dict[str, Any]] = None):
        super().__init__(scenes)
        self.format = format
        self.style = style
        self.safe_zone = safe_zone or {}
        self.color_grading = color_grading or {}

    def __contains__(self, key: Any) -> bool:
        if isinstance(key, str) and (key in ["scenes", "format", "style", "safe_zone", "color_grading"] or hasattr(self, key)):
            return True
        return super().__contains__(key)

    def __getitem__(self, key: Any) -> Any:
        if isinstance(key, str):
            if key == "scenes":
                return list(self)
            return getattr(self, key, None)
        return super().__getitem__(key)

    def get(self, key: str, default: Any = None) -> Any:
        if key == "scenes":
            return list(self)
        return getattr(self, key, default)

    def to_dict(self) -> Dict[str, Any]:
        return {
            "format": self.format,
            "style": self.style,
            "safe_zone": self.safe_zone,
            "color_grading": self.color_grading,
            "scenes": list(self)
        }


def generate_visual_beat_plan(
    scenes: Optional[List[Any]] = None,
    format: str = "9:16",
    style: str = "editorial",
    total_dur: Optional[float] = None,
    aspect_ratio: Optional[str] = None,
    clips: Optional[List[Any]] = None,
) -> BeatPlan:
    """
    Assigns Ken Burns zoom styles (zoom_in, zoom_out, pan_left, pan_right),
    safe-zone crops, and color-grading presets to each scene.
    Accepts scenes or clips list.
    """
    input_scenes = scenes if scenes is not None else (clips or [])
    chosen_format = aspect_ratio or format
    fmt_key = "16:9" if chosen_format in ["16:9", "landscape", "horizontal"] else "9:16"
    safe_zone = SAFE_ZONES.get(fmt_key, SAFE_ZONES["9:16"])
    color_preset = COLOR_PRESETS.get(style.lower(), COLOR_PRESETS["editorial"])

    width = safe_zone["width"]
    height = safe_zone["height"]
    base_crop = safe_zone["crop_filter"]
    color_filter = color_preset["filter"]

    enriched_scenes: List[Dict[str, Any]] = []
    num_scenes = max(1, len(input_scenes))
    per_scene_dur = round(total_dur / num_scenes, 2) if total_dur else None

    for idx, sc in enumerate(input_scenes):
        if isinstance(sc, dict):
            scene_dict = dict(sc)
        elif isinstance(sc, str):
            scene_dict = {"src": sc, "dur": 5.0, "ss": 0.0}
        else:
            scene_dict = {"src": str(sc), "dur": 5.0, "ss": 0.0}

        if per_scene_dur is not None:
            scene_dict["dur"] = per_scene_dur
        if "beat_id" not in scene_dict:
            scene_dict["beat_id"] = f"B{idx+1:03d}"

        # Assign Ken Burns style (round-robin alternating)
        zoom_style = scene_dict.get("zoom_style")
        if not zoom_style or zoom_style not in ZOOM_STYLES:
            zoom_style = ZOOM_STYLES[idx % len(ZOOM_STYLES)]

        scene_dict["zoom_style"] = zoom_style
        scene_dict["format"] = fmt_key
        scene_dict["safe_zone"] = safe_zone
        scene_dict["color_grading"] = color_preset

        # Construct complete FFmpeg filter string (scale + crop + motion + color + fps)
        # Rule: For video footage and mini-dramas, skip heavy software zoompan CPU rasterizer
        if style.lower() in ("mini-drama", "drama", "raw") or zoom_style == "none":
            full_vf = f"{base_crop},{color_filter},fps=30"
        else:
            kb_filter = _build_ken_burns_filter(zoom_style, width, height)
            full_vf = f"{base_crop},{kb_filter},{color_filter},fps=30"

        # 'zoom' key is read by render_pipeline.py and fast_render_pipeline.py
        scene_dict["zoom"] = full_vf
        scene_dict["vf"] = full_vf
        scene_dict["crop"] = base_crop

        enriched_scenes.append(scene_dict)

    if total_dur and enriched_scenes:
        # Align last scene duration so sum equals total_dur
        current_sum = sum(s["dur"] for s in enriched_scenes[:-1])
        enriched_scenes[-1]["dur"] = max(0.5, round(total_dur - current_sum, 2))

    return BeatPlan(
        enriched_scenes,
        format=fmt_key,
        style=style,
        safe_zone=safe_zone,
        color_grading=color_preset
    )


def export_beat_map_csv(scenes: List[Dict[str, Any]], out_csv_path: str) -> str:
    """Exports beat plan scenes to CSV sidecar."""
    os.makedirs(os.path.dirname(os.path.abspath(out_csv_path)) or ".", exist_ok=True)
    header = (
        "beat_id,chapter,script_quote_or_cue,time_start,time_end,"
        "timing_confidence,viewer_intent,primary_style_family,visual_asset_type,"
        "visual_description,asset_path_or_source,transition_to_next\n"
    )

    t_cursor = 0.0
    lines = [header]
    for idx, sc in enumerate(scenes):
        dur = sc.get("dur", 3.0)
        t_start = t_cursor
        t_end = t_start + dur
        t_cursor = t_end

        line = (
            f"{sc.get('beat_id', f'B{idx+1:03d}')},"
            f"SCENE_{idx+1},"
            f"\"Beat {idx+1} visual sequence\","
            f"{t_start:.2f},{t_end:.2f},"
            f"calculated,explain,\"MG-01 Minimalist Editorial\",video,"
            f"\"Paced sequence cut\","
            f"\"{sc.get('src', '')}\","
            f"clean_cut\n"
        )
        lines.append(line)

    with open(out_csv_path, "w", encoding="utf-8") as f:
        f.writelines(lines)

    return out_csv_path


# ---------------------------------------------------------------------------
# CLI Mode
# ---------------------------------------------------------------------------

def _probe_clip_duration(clip_path: str) -> float:
    """Uses ffprobe to obtain duration of video file; falls back to 5.0s."""
    try:
        cmd = [
            "ffprobe", "-v", "error",
            "-show_entries", "format=duration",
            "-of", "json", clip_path
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode == 0:
            data = json.loads(res.stdout)
            dur_str = data.get("format", {}).get("duration")
            if dur_str:
                return float(dur_str)
    except Exception:
        pass
    return 5.0


def run_auto_director_cli(inbox_dir: str, target_format: str = "9:16", style: str = "editorial",
                          catalog_path: str = "my-sounds/catalog.json",
                          output_path: Optional[str] = None) -> Dict[str, Any]:
    """Processes an inbox folder and generates the intelligent director plan."""
    if not os.path.isdir(inbox_dir):
        raise FileNotFoundError(f"Inbox directory does not exist: {inbox_dir}")

    # 1. Discover video clips
    valid_exts = {".mp4", ".mov", ".mkv", ".avi", ".webm"}
    clip_files = sorted([
        f for f in os.listdir(inbox_dir)
        if os.path.splitext(f)[1].lower() in valid_exts
    ])

    scenes: List[Dict[str, Any]] = []
    cum_time = 0.0
    scene_boundaries: List[float] = [0.0]

    for clip in clip_files:
        full_clip_path = os.path.join(inbox_dir, clip)
        dur = _probe_clip_duration(full_clip_path)
        scenes.append({
            "src": full_clip_path,
            "filename": clip,
            "dur": round(dur, 3),
            "ss": 0.0
        })
        cum_time += dur
        scene_boundaries.append(round(cum_time, 3))

    # 2. Discover transcript or words
    transcript_words: List[Dict[str, Any]] = []
    transcript_candidates = ["transcript.json", "words.json", "captions.json"]
    found_transcript = None
    for cand in transcript_candidates:
        cand_path = os.path.join(inbox_dir, cand)
        if os.path.exists(cand_path):
            found_transcript = cand_path
            break

    if found_transcript:
        with open(found_transcript, "r", encoding="utf-8") as f:
            tdata = json.load(f)
            if isinstance(tdata, list):
                transcript_words = tdata
            elif isinstance(tdata, dict):
                transcript_words = tdata.get("words", [])

    # 3. Load catalog and match SFX
    catalog = load_sound_catalog(catalog_path)
    sfx_matches = match_sfx_for_transcript(transcript_words, scene_boundaries, catalog=catalog)

    # 4. Generate Visual Beat Plan
    beat_plan = generate_visual_beat_plan(scenes, format=target_format, style=style)

    manifest = {
        "status": "success",
        "inbox": os.path.abspath(inbox_dir),
        "format": beat_plan.format,
        "style": beat_plan.style,
        "safe_zone": beat_plan.safe_zone,
        "color_grading": beat_plan.color_grading,
        "scenes": list(beat_plan),
        "sfx_matches": sfx_matches,
        "summary": {
            "scene_count": len(beat_plan),
            "sfx_count": len(sfx_matches),
            "total_duration": round(cum_time, 3)
        }
    }

    # 5. Save output if requested or write to inbox
    dest_path = output_path or os.path.join(inbox_dir, "auto_director_plan.json")
    with open(dest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
    manifest["saved_to"] = os.path.abspath(dest_path)

    return manifest


def main():
    parser = argparse.ArgumentParser(description="AutoDirector: Intelligent Resource Mapper for HermiEditor")
    parser.add_argument("--inbox", type=str, required=True, help="Path to inbox project folder (e.g. inbox/story)")
    parser.add_argument("--format", type=str, default="9:16", choices=["9:16", "16:9"], help="Target aspect ratio")
    parser.add_argument("--style", type=str, default="editorial", help="Color grading and visual style")
    parser.add_argument("--catalog", type=str, default="my-sounds/catalog.json", help="Sound catalog path")
    parser.add_argument("--output", type=str, help="Optional destination path for manifest JSON")

    args = parser.parse_args()

    try:
        manifest = run_auto_director_cli(
            inbox_dir=args.inbox,
            target_format=args.format,
            style=args.style,
            catalog_path=args.catalog,
            output_path=args.output
        )
        print(json.dumps(manifest, indent=2))
        sys.exit(0)
    except Exception as e:
        print(json.dumps({"status": "error", "message": str(e)}), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
