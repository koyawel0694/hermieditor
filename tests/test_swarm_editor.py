#!/usr/bin/env python3
"""
Unit tests for HermiEditor Multi-Subagent Swarm Editor Orchestrator.
Tests tools.swarm_editor and tools.auto_director across single and swarm modes.
"""

import json
import os
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

# Ensure repo root is in python path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from tools.auto_director import (
    DEFAULT_CATALOG_PATH,
    export_beat_map_csv,
    generate_visual_beat_plan,
    match_sfx,
)
from tools.swarm_editor import SwarmEditor, build_arg_parser, main


class TestSwarmEditorInitialization(unittest.TestCase):
    """Tests configuration and initialization of SwarmEditor."""

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_default_initialization(self):
        editor = SwarmEditor(slug="test_slug")
        self.assertEqual(editor.slug, "test_slug")
        self.assertEqual(editor.mode, "swarm")
        self.assertFalse(editor.dry_run)
        self.assertEqual(editor.aspect_ratio, "9:16")
        self.assertEqual(editor.style, "explainer")

    def test_custom_initialization(self):
        inbox = os.path.join(self.temp_dir.name, "custom_inbox")
        outbox = os.path.join(self.temp_dir.name, "custom_outbox")
        os.makedirs(inbox, exist_ok=True)
        os.makedirs(outbox, exist_ok=True)

        editor = SwarmEditor(
            slug="custom_proj",
            inbox_dir=inbox,
            outbox_dir=outbox,
            mode="single",
            dry_run=True,
            target_dur=15.0,
            aspect_ratio="16:9",
            style="mini-drama",
            max_workers=2,
        )
        self.assertEqual(editor.slug, "custom_proj")
        self.assertEqual(editor.mode, "single")
        self.assertTrue(editor.dry_run)
        self.assertEqual(editor.target_dur, 15.0)
        self.assertEqual(editor.aspect_ratio, "16:9")
        self.assertEqual(editor.style, "mini-drama")
        self.assertEqual(editor.max_workers, 2)
        self.assertEqual(editor.outbox_dir, outbox)

    def test_invalid_mode_raises(self):
        with self.assertRaises(ValueError):
            SwarmEditor(mode="unsupported_mode")

    def test_nested_slug_inbox_detection(self):
        inbox_root = os.path.join(self.temp_dir.name, "inbox")
        slug_inbox = os.path.join(inbox_root, "myslug")
        os.makedirs(slug_inbox, exist_ok=True)

        editor = SwarmEditor(slug="myslug", inbox_dir=inbox_root)
        self.assertEqual(editor.project_inbox, slug_inbox)


class TestAutoDirector(unittest.TestCase):
    """Tests automated SFX matching and visual beat plan generation."""

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_match_sfx_with_explainer_keywords(self):
        transcript_data = {
            "words": [
                {"text": "Here", "start": 0.0, "end": 0.4},
                {"text": "is", "start": 0.4, "end": 0.6},
                {"text": "a", "start": 0.6, "end": 0.7},
                {"text": "reveal", "start": 0.8, "end": 1.2},
                {"text": "of", "start": 1.2, "end": 1.4},
                {"text": "the", "start": 1.4, "end": 1.5},
                {"text": "code", "start": 3.0, "end": 3.5},
                {"text": "link", "start": 5.0, "end": 5.4},
            ]
        }
        matches = match_sfx(transcript_data, style="explainer", dry_run=True)
        self.assertGreater(len(matches), 0)
        sound_names = [m["name"] for m in matches]
        self.assertTrue(any("pop" in name or "reveal" in name for name in sound_names))

    def test_match_sfx_mini_drama_strictly_no_sfx(self):
        transcript_data = {
            "words": [
                {"text": "reveal", "start": 1.0, "end": 1.5},
                {"text": "boom", "start": 2.0, "end": 2.5},
            ]
        }
        # Rule 16: Mini-drama mode enforces STRICTLY NO SFX
        matches = match_sfx(transcript_data, style="mini-drama")
        self.assertEqual(matches, [])

    def test_match_sfx_dry_run_fallback_cue(self):
        matches = match_sfx([], style="explainer", dry_run=True)
        self.assertEqual(len(matches), 1)
        self.assertIn("path", matches[0])
        self.assertIn("timestamp", matches[0])
        self.assertIn("gain_db", matches[0])

    def test_generate_visual_beat_plan_9_16(self):
        clips = ["clip_01.mp4", "clip_02.mp4", "clip_03.mp4"]
        scenes = generate_visual_beat_plan(clips, total_dur=9.0, aspect_ratio="9:16")
        self.assertEqual(len(scenes), 3)
        self.assertAlmostEqual(sum(sc["dur"] for sc in scenes), 9.0, places=1)
        for sc in scenes:
            self.assertIn("1080:1920", sc["zoom"])
            self.assertEqual(sc["ss"], 0.0)
            self.assertTrue(sc["beat_id"].startswith("B"))

    def test_generate_visual_beat_plan_16_9(self):
        clips = ["clip_01.mp4", "clip_02.mp4"]
        scenes = generate_visual_beat_plan(clips, total_dur=10.0, aspect_ratio="16:9")
        self.assertEqual(len(scenes), 2)
        for sc in scenes:
            self.assertIn("1920:1080", sc["zoom"])

    def test_export_beat_map_csv(self):
        clips = ["clip_01.mp4", "clip_02.mp4"]
        scenes = generate_visual_beat_plan(clips, total_dur=6.0)
        csv_path = os.path.join(self.temp_dir.name, "beat_map.csv")
        out = export_beat_map_csv(scenes, csv_path)
        self.assertTrue(os.path.exists(out))
        with open(out, "r", encoding="utf-8") as f:
            content = f.read()
            self.assertIn("beat_id,chapter", content)
            self.assertIn("B001", content)
            self.assertIn("B002", content)


class TestAudioTrackPipeline(unittest.TestCase):
    """Tests Step 1: Audio Track processing."""

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_process_audio_track_dry_run(self):
        outbox = os.path.join(self.temp_dir.name, "outbox")
        inbox = os.path.join(self.temp_dir.name, "inbox")
        os.makedirs(inbox, exist_ok=True)
        os.makedirs(outbox, exist_ok=True)

        editor = SwarmEditor(
            slug="test_audio",
            inbox_dir=inbox,
            outbox_dir=outbox,
            dry_run=True,
            target_dur=10.0,
        )
        res = editor.process_audio_track()

        self.assertIn("master_audio", res)
        self.assertIn("transcript_path", res)
        self.assertIn("ass_captions", res)
        self.assertIn("srt_captions", res)
        self.assertTrue(os.path.exists(res["ass_captions"]))
        self.assertTrue(os.path.exists(res["srt_captions"]))
        self.assertTrue(os.path.exists(res["master_audio"]))
        self.assertAlmostEqual(res["total_dur"], 10.0)

    @patch("tools.swarm_editor.build_master_audio")
    def test_process_audio_track_live_calls_build_master_audio(self, mock_build_audio):
        inbox = os.path.join(self.temp_dir.name, "inbox")
        outbox = os.path.join(self.temp_dir.name, "outbox")
        os.makedirs(inbox, exist_ok=True)
        os.makedirs(outbox, exist_ok=True)

        # Place dummy voiceover
        vo_path = os.path.join(inbox, "voiceover.wav")
        with open(vo_path, "wb") as f:
            f.write(b"mock_audio")

        editor = SwarmEditor(
            slug="live_audio",
            inbox_dir=inbox,
            outbox_dir=outbox,
            dry_run=False,
            vo_path=vo_path,
            target_dur=8.0,
        )
        res = editor.process_audio_track()
        self.assertTrue(mock_build_audio.called)
        self.assertEqual(res["total_dur"], 8.0)

    def test_process_audio_track_missing_vo_raises_without_dry_run(self):
        empty_inbox = os.path.join(self.temp_dir.name, "empty_inbox")
        os.makedirs(empty_inbox, exist_ok=True)
        editor = SwarmEditor(slug="missing_vo", inbox_dir=empty_inbox, dry_run=False)
        with self.assertRaises(FileNotFoundError):
            editor.process_audio_track()


class TestVisualTimelinePipeline(unittest.TestCase):
    """Tests Step 2: Visual Timeline processing."""

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_process_visual_timeline_dry_run(self):
        outbox = os.path.join(self.temp_dir.name, "outbox")
        inbox = os.path.join(self.temp_dir.name, "inbox")
        os.makedirs(inbox, exist_ok=True)
        os.makedirs(outbox, exist_ok=True)

        editor = SwarmEditor(
            slug="test_visual",
            inbox_dir=inbox,
            outbox_dir=outbox,
            dry_run=True,
            target_dur=12.0,
        )
        res = editor.process_visual_timeline()

        self.assertIn("scenes", res)
        self.assertIn("trimmed_clips", res)
        self.assertIn("beat_map_csv", res)
        self.assertGreater(len(res["scenes"]), 0)
        self.assertTrue(os.path.exists(res["beat_map_csv"]))
        self.assertAlmostEqual(res["total_visual_dur"], 12.0)

    @patch("tools.swarm_editor.smart_trim")
    def test_process_visual_timeline_live_calls_smart_trim(self, mock_smart_trim):
        mock_smart_trim.side_effect = lambda src_path, start_sec, dur_sec, out_path: out_path
        inbox = os.path.join(self.temp_dir.name, "inbox")
        outbox = os.path.join(self.temp_dir.name, "outbox")
        os.makedirs(inbox, exist_ok=True)
        os.makedirs(outbox, exist_ok=True)

        clip1 = os.path.join(inbox, "shot_01.mp4")
        clip2 = os.path.join(inbox, "shot_02.mp4")
        for c in (clip1, clip2):
            with open(c, "wb") as f:
                f.write(b"mock_mp4")

        editor = SwarmEditor(
            slug="live_visual",
            inbox_dir=inbox,
            outbox_dir=outbox,
            dry_run=False,
            target_dur=6.0,
        )
        res = editor.process_visual_timeline()
        self.assertTrue(mock_smart_trim.called)
        self.assertEqual(len(res["scenes"]), 2)

    def test_process_visual_timeline_missing_clips_raises_without_dry_run(self):
        empty_inbox = os.path.join(self.temp_dir.name, "empty_inbox")
        os.makedirs(empty_inbox, exist_ok=True)
        editor = SwarmEditor(slug="missing_clips", inbox_dir=empty_inbox, dry_run=False)
        with self.assertRaises(FileNotFoundError):
            editor.process_visual_timeline()


class TestMasterRenderPipeline(unittest.TestCase):
    """Tests Step 3: Master Render dispatch."""

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_process_master_render_dry_run(self):
        outbox = os.path.join(self.temp_dir.name, "outbox")
        os.makedirs(outbox, exist_ok=True)
        editor = SwarmEditor(slug="test_render", outbox_dir=outbox, dry_run=True)

        audio_res = {
            "master_audio": "dummy.wav",
            "ass_captions": "dummy.ass",
            "srt_captions": "dummy.srt",
            "sfx": [],
            "total_dur": 10.0,
        }
        visual_res = {
            "scenes": [{"src": "clip.mp4", "ss": 0.0, "dur": 10.0, "zoom": "scale=1080:1920"}],
            "total_visual_dur": 10.0,
        }

        render_res = editor.process_master_render(audio_res, visual_res)
        self.assertEqual(render_res["status"], "success")
        self.assertTrue(os.path.exists(render_res["master"]))
        self.assertTrue(os.path.exists(render_res["preview"]))
        self.assertTrue(os.path.exists(render_res["hq"]))
        self.assertIn("gpu_encoder", render_res)
        self.assertIn("gpu_type", render_res)

    @patch("tools.swarm_editor.render_project_fast")
    def test_process_master_render_live_calls_fast_pipeline(self, mock_render_fast):
        outbox = os.path.join(self.temp_dir.name, "outbox")
        mock_render_fast.return_value = {
            "master": os.path.join(outbox, "final.mp4"),
            "preview": os.path.join(outbox, "preview.mp4"),
            "hq": os.path.join(outbox, "hq.mp4"),
            "total_time": 1.2,
        }
        editor = SwarmEditor(slug="live_render", outbox_dir=outbox, dry_run=False)

        audio_res = {
            "master_audio": "audio.wav",
            "ass_captions": "captions.ass",
            "srt_captions": "captions.srt",
            "sfx": [],
            "total_dur": 8.0,
        }
        visual_res = {
            "scenes": [{"src": "clip.mp4", "ss": 0.0, "dur": 8.0, "zoom": "scale=1080:1920"}],
            "total_visual_dur": 8.0,
        }

        render_res = editor.process_master_render(audio_res, visual_res)
        self.assertTrue(mock_render_fast.called)
        self.assertEqual(render_res["status"], "success")


class TestSwarmEditorOrchestration(unittest.TestCase):
    """Tests overall orchestration in single mode and swarm mode."""

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_run_single_mode(self):
        outbox = os.path.join(self.temp_dir.name, "outbox")
        editor = SwarmEditor(
            slug="orch_single",
            outbox_dir=outbox,
            mode="single",
            dry_run=True,
            target_dur=6.0,
        )
        receipt = editor.run()

        self.assertEqual(receipt["slug"], "orch_single")
        self.assertEqual(receipt["mode"], "single")
        self.assertEqual(receipt["status"], "success")
        self.assertTrue(os.path.exists(receipt["master"]))
        self.assertTrue(os.path.exists(receipt["captions_ass"]))
        self.assertGreater(receipt["elapsed_time"], 0.0)

    def test_run_swarm_mode_parallel(self):
        outbox = os.path.join(self.temp_dir.name, "outbox")
        editor = SwarmEditor(
            slug="orch_swarm",
            outbox_dir=outbox,
            mode="swarm",
            dry_run=True,
            target_dur=6.0,
        )
        receipt = editor.run()

        self.assertEqual(receipt["slug"], "orch_swarm")
        self.assertEqual(receipt["mode"], "swarm")
        self.assertEqual(receipt["status"], "success")
        self.assertTrue(os.path.exists(receipt["master"]))
        self.assertTrue(os.path.exists(receipt["captions_ass"]))
        self.assertGreater(receipt["scenes_count"], 0)


class TestCommandLineInterface(unittest.TestCase):
    """Tests CLI parser and main entry point."""

    def test_parser_defaults(self):
        parser = build_arg_parser()
        args = parser.parse_args([])
        self.assertEqual(args.slug, "demo")
        self.assertEqual(args.mode, "swarm")
        self.assertFalse(args.dry_run)
        self.assertEqual(args.aspect_ratio, "9:16")

    def test_parser_custom_args(self):
        parser = build_arg_parser()
        args = parser.parse_args([
            "--slug", "my_explainer",
            "--mode", "single",
            "--dry-run",
            "--aspect-ratio", "16:9",
            "--style", "mini-drama",
            "--target-dur", "20.5",
        ])
        self.assertEqual(args.slug, "my_explainer")
        self.assertEqual(args.mode, "single")
        self.assertTrue(args.dry_run)
        self.assertEqual(args.aspect_ratio, "16:9")
        self.assertEqual(args.style, "mini-drama")
        self.assertEqual(args.target_dur, 20.5)

    @patch("tools.swarm_editor.SwarmEditor.run")
    def test_cli_main_invocation(self, mock_run):
        mock_run.return_value = {
            "slug": "cli_test",
            "status": "success",
            "master": "test.mp4",
        }
        with patch.object(sys, "argv", ["swarm_editor.py", "--slug", "cli_test", "--dry-run"]):
            main()
        self.assertTrue(mock_run.called)


if __name__ == "__main__":
    unittest.main()
