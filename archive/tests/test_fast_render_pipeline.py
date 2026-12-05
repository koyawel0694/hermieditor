import os
import sys
import unittest
import tempfile
from unittest.mock import patch, MagicMock

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from templates.fast_render_pipeline import (
    build_single_pass_filter_script,
    render_project_fast,
    _format_ffmpeg_path,
    _render_scene_worker
)

class TestFastRenderPipeline(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_format_ffmpeg_path(self):
        p = _format_ffmpeg_path("C:/folder/captions.ass")
        self.assertIn("C\\:/folder/captions.ass", p)

    def test_build_single_pass_filter_script_with_ass(self):
        ass_path = "C:/path/to/captions.ass"
        script_content = build_single_pass_filter_script(ass_path, enable_split=True)
        self.assertIn("ass=", script_content)
        self.assertIn("split=3", script_content)
        self.assertIn("[m]", script_content)
        self.assertIn("[mob]", script_content)
        self.assertIn("[hq]", script_content)

    def test_build_single_pass_filter_script_without_ass(self):
        script_content = build_single_pass_filter_script(None, enable_split=True)
        self.assertNotIn("ass=", script_content)
        self.assertIn("split=3", script_content)

    @patch("subprocess.run")
    def test_render_scene_worker(self, mock_run):
        mock_run.return_value = MagicMock(returncode=0, stdout="", stderr="")
        idx, out_scene, dt = _render_scene_worker((
            0,
            {"src": "test.mp4", "dur": 2.0, "ss": 0.0},
            "out.mp4",
            ["-c:v", "libx264"]
        ))
        self.assertEqual(idx, 0)
        self.assertEqual(out_scene, "out.mp4")

    @patch("subprocess.run")
    def test_render_project_fast_dry_run(self, mock_run):
        mock_run.return_value = MagicMock(returncode=0, stdout="", stderr="")
        
        scenes = [
            {"src": "scene1.mp4", "dur": 3.0, "ss": 0.0},
            {"src": "scene2.mp4", "dur": 4.0, "ss": 1.0}
        ]
        outbox = os.path.join(self.temp_dir.name, "outbox")
        master_audio = os.path.join(self.temp_dir.name, "audio.wav")
        open(master_audio, "w").close()

        # Run with max_workers=1 so mocked subprocess.run in current process is used
        res = render_project_fast(
            scenes=scenes,
            master_audio=master_audio,
            ass_captions=None,
            target_dur=7.0,
            outbox_dir=outbox,
            slug="test_slug",
            max_workers=1
        )
        self.assertTrue(os.path.exists(outbox))
        self.assertIn("master", res)
        self.assertIn("preview", res)
        self.assertIn("hq", res)

if __name__ == "__main__":
    unittest.main()
