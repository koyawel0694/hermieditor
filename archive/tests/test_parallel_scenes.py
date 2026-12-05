import os
import sys
import unittest
import tempfile
import subprocess

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from templates.fast_render_pipeline import render_project_fast

class TestParallelScenes(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_parallel_scene_rendering_integration(self):
        # Generate 2 tiny synthetic clips
        clip1 = os.path.join(self.temp_dir.name, "clip1.mp4")
        clip2 = os.path.join(self.temp_dir.name, "clip2.mp4")
        audio = os.path.join(self.temp_dir.name, "audio.wav")
        outbox = os.path.join(self.temp_dir.name, "outbox")

        subprocess.run([
            "ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=red:s=160x120:d=1.0",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", clip1
        ], check=True, capture_output=True)

        subprocess.run([
            "ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=blue:s=160x120:d=1.0",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", clip2
        ], check=True, capture_output=True)

        subprocess.run([
            "ffmpeg", "-y", "-f", "lavfi", "-i", "sine=frequency=1000:duration=2.0",
            "-c:a", "pcm_s16le", audio
        ], check=True, capture_output=True)

        scenes = [
            {"src": clip1, "dur": 1.0, "ss": 0.0, "zoom": "scale=160:120,fps=25"},
            {"src": clip2, "dur": 1.0, "ss": 0.0, "zoom": "scale=160:120,fps=25"}
        ]

        res = render_project_fast(
            scenes=scenes,
            master_audio=audio,
            ass_captions=None,
            target_dur=2.0,
            outbox_dir=outbox,
            slug="parallel_test",
            max_workers=2
        )

        self.assertTrue(os.path.exists(res["master"]))
        self.assertTrue(os.path.exists(res["preview"]))
        self.assertTrue(os.path.exists(res["hq"]))
        self.assertGreater(os.path.getsize(res["master"]), 0)
        self.assertGreater(os.path.getsize(res["preview"]), 0)
        self.assertGreater(os.path.getsize(res["hq"]), 0)

if __name__ == "__main__":
    unittest.main()
