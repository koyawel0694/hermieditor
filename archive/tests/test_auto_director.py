import json
import os
import subprocess
import sys
import tempfile
import unittest

# Add repository root to path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from tools.auto_director import (
    load_sound_catalog,
    match_sfx_for_transcript,
    generate_visual_beat_plan,
    run_auto_director_cli,
    ZOOM_STYLES,
    SAFE_ZONES,
    COLOR_PRESETS
)


class TestAutoDirector(unittest.TestCase):
    def setUp(self):
        self.repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
        self.catalog_path = os.path.join(self.repo_root, "my-sounds", "catalog.json")

    def test_load_sound_catalog_default(self):
        catalog = load_sound_catalog(self.catalog_path)
        required_categories = ["riser", "impact", "swoosh", "ui", "ambient", "ding", "drama"]
        
        for cat in required_categories:
            self.assertIn(cat, catalog, f"Category '{cat}' missing from indexed catalog")
            self.assertGreater(len(catalog[cat]), 0, f"Category '{cat}' has no indexed sounds")
            
            # Inspect first item in category
            sound = catalog[cat][0]
            self.assertIn("filename", sound)
            self.assertIn("path", sound)
            self.assertIn("duration", sound)
            self.assertTrue(os.path.exists(sound["path"]), f"File path does not exist on disk: {sound['path']}")

    def test_load_sound_catalog_custom_path(self):
        with tempfile.TemporaryDirectory() as tmp_dir:
            custom_catalog_file = os.path.join(tmp_dir, "custom_catalog.json")
            dummy_sound_file = os.path.join(tmp_dir, "boom-impact.mp3")
            with open(dummy_sound_file, "w") as f:
                f.write("mock audio")

            custom_data = [
                {
                    "category": "test",
                    "filename": "boom-impact.mp3",
                    "rel_path": "boom-impact.mp3",
                    "duration": 2.5
                }
            ]
            with open(custom_catalog_file, "w") as f:
                json.dump(custom_data, f)

            catalog = load_sound_catalog(custom_catalog_file)
            self.assertIn("impact", catalog)
            self.assertEqual(len(catalog["impact"]), 1)
            self.assertEqual(catalog["impact"][0]["filename"], "boom-impact.mp3")

    def test_load_sound_catalog_file_not_found(self):
        with self.assertRaises(FileNotFoundError):
            load_sound_catalog("non_existent_directory_xyz/catalog.json")

    def test_match_sfx_for_transcript_narrative_triggers(self):
        # Test narrative trigger words specified in requirements:
        # "now", "suddenly", "first", "million", "success", "danger", "secret", "reveal"
        transcript_words = [
            {"text": "now", "start": 0.5},
            {"text": "first", "start": 1.2},
            {"text": "suddenly", "start": 3.0},
            {"text": "danger", "start": 4.5},
            {"text": "secret", "start": 6.1},
            {"text": "reveal", "start": 8.0},
            {"text": "million", "start": 9.5},
            {"text": "success", "start": 11.2}
        ]

        matches = match_sfx_for_transcript(transcript_words, scene_boundaries=[], catalog_path=self.catalog_path)
        self.assertEqual(len(matches), len(transcript_words))

        for idx, match in enumerate(matches):
            word_expected = transcript_words[idx]["text"]
            self.assertIn(word_expected, match["trigger"])
            self.assertEqual(match["timestamp"], transcript_words[idx]["start"])
            self.assertEqual(match["timestamp_ms"], int(round(transcript_words[idx]["start"] * 1000)))
            
            # Safe gains requirement: -14dB to -22dB
            self.assertGreaterEqual(match["gain_db"], -22.0)
            self.assertLessEqual(match["gain_db"], -14.0)
            
            # Valid sound file attached
            self.assertTrue(len(match["name"]) > 0)
            if match["path"]:
                self.assertTrue(os.path.exists(match["path"]), f"Path should exist: {match['path']}")

    def test_match_sfx_for_transcript_scene_cuts(self):
        scene_boundaries = [0.0, 3.5, 7.2]
        matches = match_sfx_for_transcript([], scene_boundaries=scene_boundaries, catalog_path=self.catalog_path)

        # 0.0 is skipped, cuts at 3.5 and 7.2 should place swooshes
        self.assertEqual(len(matches), 2)
        self.assertEqual(matches[0]["timestamp"], 3.5)
        self.assertEqual(matches[0]["timestamp_ms"], 3500)
        self.assertEqual(matches[0]["trigger"], "scene_cut")
        self.assertEqual(matches[0]["category"], "swoosh")
        self.assertGreaterEqual(matches[0]["gain_db"], -22.0)
        self.assertLessEqual(matches[0]["gain_db"], -14.0)

        self.assertEqual(matches[1]["timestamp"], 7.2)
        self.assertEqual(matches[1]["timestamp_ms"], 7200)

    def test_match_sfx_empty_inputs(self):
        matches = match_sfx_for_transcript([], [], catalog_path=self.catalog_path)
        self.assertEqual(matches, [])

    def test_match_sfx_case_and_punctuation(self):
        words = [
            {"word": "SUDDENLY!", "start": 1.0},
            {"text": "Million...", "start": 2.5},
            {"text": "REVEAL?!", "start": 4.0}
        ]
        matches = match_sfx_for_transcript(words, catalog_path=self.catalog_path)
        self.assertEqual(len(matches), 3)
        self.assertIn("suddenly", matches[0]["trigger"])
        self.assertIn("million", matches[1]["trigger"])
        self.assertIn("reveal", matches[2]["trigger"])

    def test_generate_visual_beat_plan_9_16(self):
        scenes = [
            {"src": "scene1.mp4", "dur": 4.0},
            {"src": "scene2.mp4", "dur": 5.0},
            {"src": "scene3.mp4", "dur": 3.0},
            {"src": "scene4.mp4", "dur": 4.5}
        ]
        plan = generate_visual_beat_plan(scenes, format="9:16", style="editorial")

        self.assertEqual(len(plan), 4)
        self.assertEqual(plan.format, "9:16")
        self.assertEqual(plan.style, "editorial")

        # Safe-zone checks
        self.assertEqual(plan.safe_zone["width"], 1080)
        self.assertEqual(plan.safe_zone["height"], 1920)
        self.assertGreaterEqual(plan.safe_zone["margin_v"], 280)

        # Check each scene has required properties
        for sc in plan:
            self.assertIn("zoom_style", sc)
            self.assertIn(sc["zoom_style"], ZOOM_STYLES)
            self.assertIn("zoom", sc)
            self.assertIn("crop", sc)
            self.assertIn("safe_zone", sc)
            self.assertIn("color_grading", sc)
            self.assertIn("fps=30", sc["zoom"])
            self.assertIn("scale=1080:1920", sc["crop"])

    def test_generate_visual_beat_plan_16_9(self):
        scenes = [{"src": "shot_01.mp4", "dur": 6.0}]
        plan = generate_visual_beat_plan(scenes, format="16:9", style="cinematic")

        self.assertEqual(len(plan), 1)
        self.assertEqual(plan.format, "16:9")
        self.assertEqual(plan.safe_zone["width"], 1920)
        self.assertEqual(plan.safe_zone["height"], 1080)
        self.assertIn("scale=1920:1080", plan[0]["crop"])
        self.assertEqual(plan[0]["color_grading"]["name"], "cinematic")

    def test_generate_visual_beat_plan_zoom_cycling(self):
        # 4 scenes should cycle through all 4 zoom styles
        scenes = [{"src": f"scene_{i}.mp4", "dur": 3.0} for i in range(4)]
        plan = generate_visual_beat_plan(scenes, format="9:16")

        assigned_styles = [sc["zoom_style"] for sc in plan]
        self.assertEqual(assigned_styles, ["zoom_in", "zoom_out", "pan_left", "pan_right"])

    def test_generate_visual_beat_plan_styles(self):
        styles = ["editorial", "cinematic", "warm_drama", "vibrant_social", "vintage", "noir"]
        for st in styles:
            plan = generate_visual_beat_plan([{"src": "test.mp4"}], format="9:16", style=st)
            self.assertEqual(plan[0]["color_grading"]["name"], st)
            self.assertIn(COLOR_PRESETS[st]["filter"], plan[0]["zoom"])

    def test_generate_visual_beat_plan_dict_compatibility(self):
        scenes = [{"src": "clip.mp4", "dur": 5.0}]
        plan = generate_visual_beat_plan(scenes, format="9:16")

        # List compatibility
        self.assertTrue(isinstance(plan, list))
        self.assertEqual(len(plan), 1)
        self.assertEqual(plan[0]["src"], "clip.mp4")

        # Dict compatibility
        self.assertIn("scenes", plan)
        self.assertEqual(len(plan["scenes"]), 1)
        self.assertEqual(plan.get("scenes")[0]["src"], "clip.mp4")
        self.assertEqual(plan.to_dict()["format"], "9:16")

    def test_cli_execution_with_inbox_story(self):
        # Test CLI invocation: python tools/auto_director.py --inbox inbox/story --format 9:16
        inbox_story = os.path.join(self.repo_root, "inbox", "story")
        cmd = [
            sys.executable,
            os.path.join(self.repo_root, "tools", "auto_director.py"),
            "--inbox", inbox_story,
            "--format", "9:16",
            "--style", "editorial"
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, f"CLI failed: {res.stderr}")

        output_data = json.loads(res.stdout)
        self.assertEqual(output_data["status"], "success")
        self.assertEqual(output_data["format"], "9:16")
        self.assertEqual(output_data["style"], "editorial")
        self.assertGreater(output_data["summary"]["scene_count"], 0)
        self.assertTrue(os.path.exists(output_data["saved_to"]))

    def test_cli_execution_16_9(self):
        inbox_story = os.path.join(self.repo_root, "inbox", "story")
        cmd = [
            sys.executable,
            os.path.join(self.repo_root, "tools", "auto_director.py"),
            "--inbox", inbox_story,
            "--format", "16:9",
            "--style", "cinematic"
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, f"CLI failed: {res.stderr}")

        output_data = json.loads(res.stdout)
        self.assertEqual(output_data["format"], "16:9")
        self.assertEqual(output_data["style"], "cinematic")
        self.assertEqual(output_data["safe_zone"]["width"], 1920)

    def test_cli_invalid_inbox(self):
        cmd = [
            sys.executable,
            os.path.join(self.repo_root, "tools", "auto_director.py"),
            "--inbox", "inbox/non_existent_slug_12345",
            "--format", "9:16"
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        self.assertNotEqual(res.returncode, 0)


if __name__ == "__main__":
    unittest.main()
