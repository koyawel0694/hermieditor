#!/usr/bin/env python3
"""
HermiEditor Multi-Subagent Swarm Editor Orchestrator.

Orchestrates automated video assembly across three core stages:
  - Step 1 (Audio Track): Voiceover intake, transcription, motivated SFX matching,
    master audio mastering, and karaoke/SRT caption generation.
  - Step 2 (Visual Timeline): Raw clip intake, keyframe-accurate smart cuts,
    and visual beat mapping.
  - Step 3 (Master Render): High-speed multi-tier rendering using detected GPU acceleration.

Supports:
  - `--mode swarm`: Concurrent execution of independent audio & visual pipelines.
  - `--mode single`: Sequential pipeline execution.
  - `--dry-run`: Mock execution for rapid testing and headless validation.
"""

import argparse
import concurrent.futures
import json
import os
import subprocess
import sys
import time
from typing import Any, Dict, List, Optional

# Insert repository root into python path
REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if REPO_ROOT not in sys.path:
    sys.path.insert(0, REPO_ROOT)

# Imports from HermiEditor suite
from tools.auto_director import export_beat_map_csv, generate_visual_beat_plan, match_sfx
from tools.hardware_accel import detect_best_encoder
from tools.smart_cut import smart_trim
from templates.build_audio import build_master_audio
from templates.generate_captions import generate_subtitles
from templates.fast_render_pipeline import render_project_fast


def generate_drama_subtitles(transcript_path: str, ass_out_path: str, srt_out_path: str, title: str = "HermiEditor Drama"):
    """
    Generates static, elegant 46pt Liberation Sans Bold subtitles at MarginV=280
    lower-third safe zone + .ass/.srt sidecars adhering to PopUpLedger v3.0 Rule 7.
    """
    with open(transcript_path, "r", encoding="utf-8") as f:
        data = json.load(f)

    shots = data.get("shots")
    if not shots:
        generate_subtitles(transcript_path, ass_out_path, srt_out_path, title)
        return

    def _fmt_ass(seconds: float) -> str:
        h = int(seconds // 3600)
        m = int((seconds % 3600) // 60)
        s = seconds % 60
        return f"{h}:{m:02d}:{s:05.2f}"

    def _fmt_srt(seconds: float) -> str:
        h = int(seconds // 3600)
        m = int((seconds % 3600) // 60)
        s = int(seconds % 60)
        ms = int(round((seconds - int(seconds)) * 1000))
        if ms >= 1000:
            ms = 999
        return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"

    ass_header = f"""[Script Info]
Title: {title}
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Drama,Liberation Sans,46,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,2,2,80,80,280,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
"""
    events = []
    srt_entries = []
    for idx, s in enumerate(shots):
        start = float(s["start"])
        end = float(s["end"])
        text = str(s["text"])
        char_name = s.get("character", "")
        events.append(f"Dialogue: 0,{_fmt_ass(start)},{_fmt_ass(end)},Drama,{char_name},0,0,280,,{text}")
        srt_entries.append(f"{idx+1}\n{_fmt_srt(start)} --> {_fmt_srt(end)}\n{text}\n")

    with open(ass_out_path, "w", encoding="utf-8") as f:
        f.write(ass_header + "\n".join(events) + "\n")

    with open(srt_out_path, "w", encoding="utf-8") as f:
        f.write("\n".join(srt_entries) + "\n")


class SwarmEditor:
    """Multi-subagent swarm editor orchestrator for HermiEditor."""

    def __init__(
        self,
        slug: str = "demo",
        episode: Optional[str] = None,
        inbox_dir: Optional[str] = None,
        outbox_dir: Optional[str] = None,
        mode: str = "swarm",
        dry_run: bool = False,
        vo_path: Optional[str] = None,
        bgm_path: Optional[str] = None,
        target_dur: Optional[float] = None,
        aspect_ratio: str = "9:16",
        style: str = "explainer",
        max_workers: int = 4,
    ):
        self.slug = slug
        self.mode = mode.lower()
        if self.mode not in ("swarm", "single"):
            raise ValueError(f"Invalid mode '{mode}'. Choose 'swarm' or 'single'.")

        self.dry_run = dry_run
        self.aspect_ratio = aspect_ratio
        self.style = style
        self.max_workers = max_workers
        self.target_dur = target_dur

        # Resolve directories
        base_inbox = inbox_dir or os.path.join(REPO_ROOT, "inbox")
        self.episode = (episode.strip() if episode else None) or self._detect_episode(slug, base_inbox)

        # Resolve project inbox
        if self.episode and os.path.isdir(os.path.join(base_inbox, slug, self.episode)):
            self.project_inbox = os.path.join(base_inbox, slug, self.episode)
        elif os.path.isdir(os.path.join(base_inbox, slug)):
            self.project_inbox = os.path.join(base_inbox, slug)
        else:
            self.project_inbox = base_inbox

        # Resolve project-specific outbox directory: outbox/<slug>/ or outbox/<slug>/<episode>/
        self.outbox_dir = outbox_dir or os.path.join(REPO_ROOT, "outbox")
        norm_base = os.path.normpath(self.outbox_dir)
        parts = norm_base.split(os.sep)

        if self.episode:
            if len(parts) >= 2 and parts[-2] == slug and parts[-1] == self.episode:
                self.project_outbox = self.outbox_dir
            elif parts[-1] == slug:
                self.project_outbox = os.path.join(self.outbox_dir, self.episode)
            elif parts[-1] == self.episode:
                self.project_outbox = self.outbox_dir
            else:
                self.project_outbox = os.path.join(self.outbox_dir, slug, self.episode)
        else:
            if parts[-1] == slug:
                self.project_outbox = self.outbox_dir
            else:
                self.project_outbox = os.path.join(self.outbox_dir, slug)

        # Structured subdirectories
        self.final_dir = os.path.join(self.project_outbox, "final")
        self.variants_dir = os.path.join(self.project_outbox, "variants")
        self.sidecars_dir = os.path.join(self.project_outbox, "sidecars")
        self.work_dir = os.path.join(self.project_outbox, ".tmp")

        os.makedirs(self.final_dir, exist_ok=True)
        os.makedirs(self.variants_dir, exist_ok=True)
        os.makedirs(self.sidecars_dir, exist_ok=True)
        os.makedirs(self.work_dir, exist_ok=True)

        self.vo_path = vo_path
        self.bgm_path = bgm_path

    @staticmethod
    def _detect_episode(slug: str, base_inbox: str) -> Optional[str]:
        """Infers episode identifier from slug or inbox directory structure."""
        import re
        m = re.search(r'\b(ep(?:isode)?[-_]?\d+|e\d{1,3})\b', slug, re.IGNORECASE)
        if m and m.group(1).lower() != slug.lower():
            return m.group(1).lower()

        inbox_project = os.path.join(base_inbox, slug)
        if os.path.isdir(inbox_project):
            for entry in os.listdir(inbox_project):
                if os.path.isdir(os.path.join(inbox_project, entry)):
                    if re.match(r'^(?:ep(?:isode)?[-_]?\d+|e\d{1,3})$', entry, re.IGNORECASE):
                        return entry.lower()
        return None

    def _extract_dialogue_from_clips(self, clip_paths: List[str]) -> str:
        """Extracts and concatenates dialogue audio from multiple video clips."""
        out_wav = os.path.join(self.work_dir, f"{self.slug}_extracted_dialogue.wav")
        if self.dry_run:
            with open(out_wav, "wb") as f:
                f.write(b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x44\xac\x00\x00\x88\x58\x01\x00\x02\x00\x10\x00data\x00\x00\x00\x00")
            return out_wav

        os.makedirs(self.work_dir, exist_ok=True)
        part_wavs = []
        for idx, clip in enumerate(clip_paths):
            p_wav = os.path.join(self.work_dir, f"dialogue_part_{idx+1:02d}.wav")
            subprocess.run([
                "ffmpeg", "-y", "-i", clip,
                "-vn", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2",
                p_wav
            ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            if os.path.exists(p_wav):
                part_wavs.append(p_wav)

        if not part_wavs:
            raise RuntimeError(f"Failed to extract audio from video clips in {self.project_inbox}")

        concat_txt = os.path.join(self.work_dir, "dialogue_concat.txt")
        with open(concat_txt, "w", encoding="utf-8") as f:
            for p in part_wavs:
                norm_p = p.replace("\\", "/")
                f.write(f"file '{norm_p}'\n")

        subprocess.run([
            "ffmpeg", "-y", "-f", "concat", "-safe", "0",
            "-i", concat_txt, "-c", "copy",
            out_wav
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        return out_wav

    # =========================================================================
    # Step 1: Audio Track Pipeline
    # =========================================================================
    def process_audio_track(self) -> Dict[str, Any]:
        """
        Step 1: Ingests voiceover, transcribes, matches motivated SFX,
        masters the audio track with BGM ducking, and generates captions.
        """
        print(f"[SWARM-AUDIO] Starting Audio Pipeline for '{self.slug}' (mode: {self.mode})...")
        os.makedirs(self.work_dir, exist_ok=True)
        os.makedirs(self.outbox_dir, exist_ok=True)

        # 1. Locate Voiceover
        vo_file = self.vo_path
        if not vo_file:
            audio_candidates = []
            if os.path.exists(self.project_inbox):
                for f in os.listdir(self.project_inbox):
                    if f.lower().endswith((".wav", ".mp3", ".m4a", ".aac", ".flac")):
                        audio_candidates.append(os.path.join(self.project_inbox, f))

            if audio_candidates:
                # Prefer files named with 'vo' or 'voiceover'
                vo_candidates_priority = [c for c in audio_candidates if "vo" in os.path.basename(c).lower()]
                vo_file = vo_candidates_priority[0] if vo_candidates_priority else audio_candidates[0]

        if not vo_file:
            # Check for video clips with embedded audio
            clip_candidates = []
            if os.path.exists(self.project_inbox):
                for f in sorted(os.listdir(self.project_inbox)):
                    if f.lower().endswith((".mp4", ".mov", ".mkv", ".webm")):
                        clip_candidates.append(os.path.join(self.project_inbox, f))

            if clip_candidates:
                vo_file = self._extract_dialogue_from_clips(clip_candidates)
            elif self.dry_run:
                vo_file = os.path.join(self.work_dir, f"{self.slug}_mock_vo.wav")
                if not os.path.exists(vo_file):
                    with open(vo_file, "wb") as f:
                        f.write(b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x44\xac\x00\x00\x88\x58\x01\x00\x02\x00\x10\x00data\x00\x00\x00\x00")
            else:
                raise FileNotFoundError(f"Neither audio nor video clips found in {self.project_inbox}")

        # 2. Transcription
        transcript_json_path = os.path.join(self.work_dir, f"{self.slug}_transcript.json")
        existing_transcript = os.path.join(self.project_inbox, f"{self.slug}.json")
        if not os.path.exists(existing_transcript):
            existing_transcript = os.path.join(self.project_inbox, "transcript.json")

        transcript_data: Dict[str, Any] = {}
        if os.path.exists(existing_transcript):
            try:
                with open(existing_transcript, "r", encoding="utf-8") as f:
                    transcript_data = json.load(f)
            except Exception:
                pass

        if not transcript_data:
            # Fallback or synthetic transcript in dry-run / absence of API key
            duration = self.target_dur or 12.0
            transcript_data = {
                "text": "WELCOME TO THE AUTOMATED MULTI AGENT VIDEO WORKFLOW POP REVEAL",
                "audio_duration_secs": duration,
                "words": [
                    {"text": "WELCOME", "start": 0.0, "end": 0.8},
                    {"text": "TO", "start": 0.8, "end": 1.1},
                    {"text": "THE", "start": 1.1, "end": 1.4},
                    {"text": "AUTOMATED", "start": 1.4, "end": 2.2},
                    {"text": "MULTI", "start": 2.2, "end": 2.7},
                    {"text": "AGENT", "start": 2.7, "end": 3.3},
                    {"text": "VIDEO", "start": 3.3, "end": 3.9},
                    {"text": "WORKFLOW", "start": 3.9, "end": 4.6},
                    {"text": "POP", "start": 5.0, "end": 5.5},
                    {"text": "REVEAL", "start": 5.5, "end": 6.2},
                ],
            }
            with open(transcript_json_path, "w", encoding="utf-8") as f:
                json.dump(transcript_data, f, indent=2)
        else:
            with open(transcript_json_path, "w", encoding="utf-8") as f:
                json.dump(transcript_data, f, indent=2)

        # 3. Match Motivated SFX via Auto-Director
        sfx_matches = match_sfx(
            transcript=transcript_data,
            style=self.style,
            dry_run=self.dry_run,
        )

        # 4. Master Audio Track
        bgm_file = self.bgm_path
        if not bgm_file:
            if self.style == "mini-drama":
                drama_bgm = os.path.join(REPO_ROOT, "my-sounds", "mini-drama", "sad-violin-solo.mp3")
                if os.path.exists(drama_bgm):
                    bgm_file = drama_bgm
                else:
                    bgm_file = os.path.join(REPO_ROOT, "my-sounds", "mini-drama", "cinematic-boom-trailer.mp3")
            else:
                default_bgm = os.path.join(REPO_ROOT, "my-sounds", "mini-drama", "cinematic-boom-trailer.mp3")
                if os.path.exists(default_bgm):
                    bgm_file = default_bgm
                else:
                    bgm_file = os.path.join(self.work_dir, "mock_bgm.mp3")
                    if self.dry_run and not os.path.exists(bgm_file):
                        with open(bgm_file, "wb") as f:
                            f.write(b"")

        total_audio_dur = float(self.target_dur or transcript_data.get("audio_duration_secs") or 12.0)
        master_audio_path = os.path.join(self.work_dir, f"{self.slug}_master_audio.wav")

        if self.dry_run:
            with open(master_audio_path, "wb") as f:
                f.write(b"RIFF\x24\x00\x00\x00WAVEfmt \x10\x00\x00\x00\x01\x00\x01\x00\x44\xac\x00\x00\x88\x58\x01\x00\x02\x00\x10\x00data\x00\x00\x00\x00")
        else:
            bgm_vol = 0.04 if self.style == "mini-drama" else 0.07
            build_master_audio(
                vo_raw_path=vo_file,
                bgm_raw_path=bgm_file,
                total_dur=total_audio_dur,
                sfx_list=sfx_matches,
                out_path=master_audio_path,
                bgm_vol=bgm_vol,
            )

        # 5. Captions (ASS & SRT)
        ass_out_path = os.path.join(self.sidecars_dir, f"{self.slug}.ass")
        srt_out_path = os.path.join(self.sidecars_dir, f"{self.slug}.srt")
        if self.style == "mini-drama":
            generate_drama_subtitles(
                transcript_path=transcript_json_path,
                ass_out_path=ass_out_path,
                srt_out_path=srt_out_path,
                title=f"{self.slug} Drama Subtitles",
            )
        else:
            generate_subtitles(
                transcript_path=transcript_json_path,
                ass_out_path=ass_out_path,
                srt_out_path=srt_out_path,
                title=f"{self.slug} Subtitles",
            )

        print(f"[SWARM-AUDIO] Complete: {master_audio_path} ({len(sfx_matches)} SFX, {total_audio_dur:.1f}s)")
        return {
            "vo_path": vo_file,
            "bgm_path": bgm_file,
            "master_audio": master_audio_path,
            "transcript_path": transcript_json_path,
            "transcript_data": transcript_data,
            "ass_captions": ass_out_path,
            "srt_captions": srt_out_path,
            "sfx": sfx_matches,
            "total_dur": total_audio_dur,
        }

    # =========================================================================
    # Step 2: Visual Timeline Pipeline
    # =========================================================================
    def process_visual_timeline(self, target_dur: Optional[float] = None) -> Dict[str, Any]:
        """
        Step 2: Inspects raw video clips, trims keyframes via smart_cut,
        and generates a visual beat plan via auto_director.
        """
        print(f"[SWARM-VISUAL] Starting Visual Timeline Pipeline for '{self.slug}' (mode: {self.mode})...")
        os.makedirs(self.work_dir, exist_ok=True)
        os.makedirs(self.outbox_dir, exist_ok=True)

        # 1. Discover Raw Video Clips
        clip_files = []
        if os.path.exists(self.project_inbox):
            for f in sorted(os.listdir(self.project_inbox)):
                if f.lower().endswith((".mp4", ".mov", ".mkv", ".avi", ".webm")):
                    clip_files.append(os.path.join(self.project_inbox, f))

        if not clip_files:
            if self.dry_run:
                # Generate mock clip paths
                for i in range(1, 4):
                    mock_clip = os.path.join(self.work_dir, f"mock_clip_{i:02d}.mp4")
                    if not os.path.exists(mock_clip):
                        with open(mock_clip, "wb") as f:
                            f.write(b"mock_mp4_content")
                    clip_files.append(mock_clip)
            else:
                raise FileNotFoundError(f"No video clips found in {self.project_inbox}")

        # Check for pre-existing auto_director_plan.json or generate from clips
        existing_plan = os.path.join(self.project_inbox, "auto_director_plan.json")
        scenes = None
        if os.path.exists(existing_plan) and not self.dry_run:
            try:
                with open(existing_plan, "r", encoding="utf-8") as f:
                    plan_json = json.load(f)
                    if isinstance(plan_json, dict) and "scenes" in plan_json and len(plan_json["scenes"]) == len(clip_files):
                        scenes = plan_json["scenes"]
            except Exception:
                scenes = None

        if not scenes:
            # 2. Trim Keyframes via Smart-Cut (clean AI flash frames / boundary alignment)
            trimmed_clips = []
            for idx, clip in enumerate(clip_files):
                trimmed_out = os.path.join(self.work_dir, f"trimmed_{idx+1}_{os.path.basename(clip)}")
                if self.dry_run:
                    # Simulate fast smart trim in mock mode
                    if not os.path.exists(trimmed_out):
                        with open(trimmed_out, "wb") as f:
                            f.write(b"trimmed_mock_content")
                    trimmed_clips.append(trimmed_out)
                else:
                    try:
                        # Apply motivated smart cut trimming leading reference flash frames
                        smart_trim(
                            src_path=clip,
                            start_sec=0.1,
                            dur_sec=3.0,
                            out_path=trimmed_out,
                        )
                        trimmed_clips.append(trimmed_out)
                    except Exception:
                        trimmed_clips.append(clip)

            # Probe clip durations
            scene_specs = []
            for clip in trimmed_clips:
                c_dur = 5.0
                if not self.dry_run:
                    try:
                        res = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", clip], capture_output=True, text=True)
                        if res.returncode == 0 and res.stdout.strip():
                            c_dur = round(float(res.stdout.strip()), 3)
                    except Exception:
                        pass
                scene_specs.append({"src": clip, "dur": c_dur, "ss": 0.0})

            # 3. Visual Beat Plan Generation via Auto-Director
            dur = target_dur or self.target_dur or sum(sc.get("dur", 5.0) for sc in scene_specs)
            scenes = generate_visual_beat_plan(
                scenes=scene_specs,
                aspect_ratio=self.aspect_ratio,
                style=self.style,
            )
        else:
            trimmed_clips = clip_files
            dur = target_dur or self.target_dur or sum(sc.get("dur", 5.0) for sc in scenes)

        # Export CSV beat map sidecar
        beat_map_csv = os.path.join(self.sidecars_dir, f"{self.slug}_beat_map.csv")
        export_beat_map_csv(scenes, beat_map_csv)

        print(f"[SWARM-VISUAL] Complete: {len(scenes)} scenes planned ({dur:.1f}s)")
        return {
            "raw_clips": clip_files,
            "trimmed_clips": trimmed_clips,
            "scenes": scenes,
            "beat_map_csv": beat_map_csv,
            "total_visual_dur": dur,
        }

    # =========================================================================
    # Step 3: Master Render Pipeline
    # =========================================================================
    def process_master_render(
        self,
        audio_result: Dict[str, Any],
        visual_result: Dict[str, Any],
    ) -> Dict[str, Any]:
        """
        Step 3: Dispatches fast multi-tier rendering using detected GPU hardware acceleration.
        """
        print(f"[SWARM-RENDER] Starting Master Render Pipeline for '{self.slug}'...")
        hw_info = detect_best_encoder()
        print(f"[SWARM-RENDER] Hardware Encoder Detected: {hw_info['encoder']} (type: {hw_info['type']})")

        scenes = visual_result["scenes"]
        master_audio = audio_result["master_audio"]
        ass_captions = audio_result["ass_captions"]
        render_dur = audio_result.get("total_dur") or visual_result.get("total_visual_dur") or 12.0

        if self.dry_run:
            # High-speed dry run output generation
            master_final = os.path.join(self.final_dir, f"{self.slug}-final.mp4")
            preview_mob = os.path.join(self.variants_dir, f"{self.slug}-under20mb.mp4")
            hq_final = os.path.join(self.variants_dir, f"{self.slug}-hq-48mb.mp4")
            telegram_stream = os.path.join(self.variants_dir, f"{self.slug}-final-45mb.mp4")
            for p in (master_final, preview_mob, hq_final, telegram_stream):
                with open(p, "wb") as f:
                    f.write(b"mock_rendered_video_bytes")

            render_res = {
                "master": master_final,
                "preview": preview_mob,
                "hq": hq_final,
                "telegram": telegram_stream,
                "total_time": 0.05,
                "work_dir": self.work_dir,
            }
        else:
            render_res = render_project_fast(
                scenes=scenes,
                master_audio=master_audio,
                ass_captions=ass_captions,
                target_dur=render_dur,
                outbox_dir=self.project_outbox,
                slug=self.slug,
                max_workers=self.max_workers,
            )
            telegram_stream = os.path.join(self.variants_dir, f"{self.slug}-final-45mb.mp4")
            if os.path.exists(render_res["master"]) and not os.path.exists(telegram_stream):
                try:
                    import shutil
                    shutil.copyfile(render_res["master"], telegram_stream)
                except Exception:
                    pass
            render_res["telegram"] = telegram_stream

        print(f"[SWARM-RENDER] Complete: Master Video -> {render_res['master']}")
        return {
            "slug": self.slug,
            "episode": self.episode,
            "mode": self.mode,
            "dry_run": self.dry_run,
            "status": "success",
            "master": render_res["master"],
            "preview": render_res["preview"],
            "hq": render_res["hq"],
            "telegram": render_res.get("telegram", os.path.join(self.variants_dir, f"{self.slug}-final-45mb.mp4")),
            "captions_ass": ass_captions,
            "captions_srt": audio_result["srt_captions"],
            "beat_map_csv": visual_result.get("beat_map_csv", os.path.join(self.sidecars_dir, f"{self.slug}_beat_map.csv")),
            "work_dir": self.work_dir,
            "scenes_count": len(scenes),
            "sfx_count": len(audio_result["sfx"]),
            "duration": render_dur,
            "gpu_encoder": hw_info["encoder"],
            "gpu_type": hw_info["type"],
            "audio_result": audio_result,
            "visual_result": visual_result,
            "render_result": render_res,
        }

    # =========================================================================
    # Unified Orchestration Runner
    # =========================================================================
    def run(self) -> Dict[str, Any]:
        """
        Executes the editing workflow.
        In 'swarm' mode, Step 1 and Step 2 run in parallel via ThreadPoolExecutor.
        In 'single' mode, Step 1 and Step 2 run sequentially.
        Both synchronize at Step 3 for master rendering.
        """
        t0 = time.time()
        print(f"============================================================")
        print(f" [SWARM-EDITOR] Launching Orchestrator: slug='{self.slug}', mode='{self.mode}'")
        print(f"============================================================")

        if self.mode == "swarm":
            # Parallel multi-agent execution
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as executor:
                audio_future = executor.submit(self.process_audio_track)
                visual_future = executor.submit(self.process_visual_timeline)

                audio_res = audio_future.result()
                visual_res = visual_future.result()
        else:
            # Sequential single-agent execution
            audio_res = self.process_audio_track()
            visual_res = self.process_visual_timeline(target_dur=audio_res.get("total_dur"))

        # Step 3: Synchronized Master Render
        final_receipt = self.process_master_render(audio_res, visual_res)
        final_receipt["elapsed_time"] = round(time.time() - t0, 3)

        print(f"============================================================")
        print(f" [SWARM-EDITOR FINISHED] Elapsed: {final_receipt['elapsed_time']}s")
        print(f" Master:    {final_receipt['master']}")
        print(f" Preview:   {final_receipt['preview']}")
        print(f" HQ:        {final_receipt['hq']}")
        print(f" Telegram:  {final_receipt['telegram']}")
        print(f" Captions:  {final_receipt['captions_ass']}")
        print(f" Beat Map:  {final_receipt['beat_map_csv']}")
        print(f"============================================================\n")
        return final_receipt


def build_arg_parser() -> argparse.ArgumentParser:
    """Constructs command line argument parser for swarm_editor."""
    parser = argparse.ArgumentParser(
        description="HermiEditor Multi-Subagent Swarm Editor Orchestrator",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument("--slug", type=str, default="demo", help="Project slug / folder name in inbox")
    parser.add_argument("--story", type=str, default=None, help="Story slug name")
    parser.add_argument("--episode", type=str, default=None, help="Episode identifier (e.g. ep01)")
    parser.add_argument("--project", type=str, default=None, help="Direct path to project folder (e.g. inbox/story)")
    parser.add_argument("--mode", type=str, choices=["swarm", "single"], default="swarm", help="Execution mode")
    parser.add_argument("--drama", action="store_true", help="Shortcut flag for mini-drama profile (enforces zero SFX, dialogue primacy, cinematic grade)")
    parser.add_argument("--inbox", type=str, default=None, help="Custom inbox root directory")
    parser.add_argument("--outbox", type=str, default=None, help="Custom outbox destination directory")
    parser.add_argument("--vo", type=str, default=None, help="Direct path to voiceover audio file")
    parser.add_argument("--bgm", type=str, default=None, help="Direct path to background music file")
    parser.add_argument("--target-dur", type=float, default=None, help="Target project duration in seconds")
    parser.add_argument("--aspect-ratio", type=str, default="9:16", choices=["9:16", "16:9"], help="Video aspect ratio")
    parser.add_argument("--style", type=str, default="explainer", help="Editing style profile (e.g. explainer, mini-drama)")
    parser.add_argument("--max-workers", type=int, default=4, help="Maximum worker processes for rendering")
    parser.add_argument("--dry-run", action="store_true", help="Execute in mock/dry-run mode without external rendering")
    return parser


def main():
    parser = build_arg_parser()
    args = parser.parse_args()

    slug = args.story or args.slug
    episode = args.episode
    inbox_dir = args.inbox

    if args.project:
        clean_project = os.path.normpath(args.project.strip("\"'"))
        parts = clean_project.split(os.sep)
        import re
        ep_match = re.search(r'^(?:ep(?:isode)?[-_]?\d+|e\d{1,3})$', parts[-1], re.IGNORECASE)
        if ep_match and len(parts) >= 2:
            if not episode:
                episode = parts[-1]
            if not args.story:
                slug = parts[-2]
            inbox_dir = os.sep.join(parts[:-2]) if len(parts) > 2 else os.path.join(REPO_ROOT, "inbox")
        else:
            if not args.story:
                slug = os.path.basename(clean_project)
            inbox_dir = os.path.dirname(clean_project)

    style = "mini-drama" if args.drama else args.style

    editor = SwarmEditor(
        slug=slug,
        episode=episode,
        inbox_dir=inbox_dir,
        outbox_dir=args.outbox,
        mode=args.mode,
        dry_run=args.dry_run,
        vo_path=args.vo,
        bgm_path=args.bgm,
        target_dur=args.target_dur,
        aspect_ratio=args.aspect_ratio,
        style=style,
        max_workers=args.max_workers,
    )
    receipt = editor.run()
    print(json.dumps({k: v for k, v in receipt.items() if not isinstance(v, dict)}, indent=2))


if __name__ == "__main__":
    main()
