import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import MagicMock, patch

# Add parent directory to path so tools module can be imported
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from tools.smart_cut import get_keyframes, smart_trim


class TestSmartCut(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()

    def tearDown(self):
        self.temp_dir.cleanup()

    def test_get_keyframes_mocked(self):
        mock_ffprobe_output = {
            "frames": [
                {"pict_type": "I", "pts_time": "0.000000"},
                {"pict_type": "P", "pts_time": "0.040000"},
                {"pict_type": "B", "pts_time": "0.080000"},
                {"pict_type": "I", "pkt_pts_time": "2.000000"},
                {"pict_type": "I", "pts_time": "4.500000"},
            ]
        }
        with patch("os.path.exists", return_value=True), \
             patch("subprocess.run") as mock_run:
            mock_run.return_value = MagicMock(
                returncode=0,
                stdout=json.dumps(mock_ffprobe_output),
                stderr=""
            )
            kfs = get_keyframes("dummy.mp4")
            self.assertEqual(kfs, [0.0, 2.0, 4.5])

    def test_get_keyframes_file_not_found(self):
        with self.assertRaises(FileNotFoundError):
            get_keyframes("non_existent_video_file_xyz.mp4")

    def test_smart_trim_validation(self):
        dummy_file = os.path.join(self.temp_dir.name, "dummy.mp4")
        with open(dummy_file, "w") as f:
            f.write("mock")

        with self.assertRaises(ValueError):
            smart_trim(dummy_file, start_sec=-1.0, dur_sec=2.0, out_path="out.mp4")

        with self.assertRaises(ValueError):
            smart_trim(dummy_file, start_sec=0.0, dur_sec=0.0, out_path="out.mp4")

        with self.assertRaises(ValueError):
            smart_trim(dummy_file, start_sec=0.0, dur_sec=-5.0, out_path="out.mp4")

        with self.assertRaises(FileNotFoundError):
            smart_trim("non_existent.mp4", start_sec=0.0, dur_sec=2.0, out_path="out.mp4")

    def test_smart_trim_aligned_direct_copy(self):
        """When cut aligns with keyframe boundaries, should use direct -c copy."""
        dummy_file = os.path.join(self.temp_dir.name, "dummy.mp4")
        out_file = os.path.join(self.temp_dir.name, "out.mp4")
        with open(dummy_file, "w") as f:
            f.write("mock")

        # Keyframes at 0.0, 2.0, 4.0, 6.0
        # Cut is 2.0 to 4.0 (start 2.0, dur 2.0 -> end 4.0)
        with patch("tools.smart_cut.get_keyframes", return_value=[0.0, 2.0, 4.0, 6.0]), \
             patch("subprocess.run") as mock_run:
            mock_run.return_value = MagicMock(returncode=0, stdout="", stderr="")

            result = smart_trim(dummy_file, start_sec=2.0, dur_sec=2.0, out_path=out_file)
            self.assertEqual(result, out_file)

            # Check that only 1 subprocess call was made and contains -c copy
            self.assertEqual(mock_run.call_count, 1)
            cmd = mock_run.call_args[0][0]
            self.assertIn("-c", cmd)
            self.assertIn("copy", cmd)

    def test_smart_trim_inside_single_gop(self):
        """When cut is entirely within one GOP, re-encodes only that slice."""
        dummy_file = os.path.join(self.temp_dir.name, "dummy.mp4")
        out_file = os.path.join(self.temp_dir.name, "out.mp4")
        with open(dummy_file, "w") as f:
            f.write("mock")

        # Keyframes at 0.0, 4.0, 8.0. Cut is 1.0 to 2.5 (no interior keyframes)
        with patch("tools.smart_cut.get_keyframes", return_value=[0.0, 4.0, 8.0]), \
             patch("subprocess.run") as mock_run:
            mock_run.return_value = MagicMock(returncode=0, stdout="", stderr="")

            result = smart_trim(dummy_file, start_sec=1.0, dur_sec=1.5, out_path=out_file)
            self.assertEqual(result, out_file)

            # Exactly 1 re-encode call to output
            self.assertEqual(mock_run.call_count, 1)
            cmd = mock_run.call_args[0][0]
            self.assertIn("-c:v", cmd)

    def test_smart_trim_split_gop_head_body_tail(self):
        """When cut spans across GOPs with unaligned start/end, slices head, body, tail and concats."""
        dummy_file = os.path.join(self.temp_dir.name, "dummy.mp4")
        out_file = os.path.join(self.temp_dir.name, "out.mp4")
        with open(dummy_file, "w") as f:
            f.write("mock")

        # Keyframes at 0.0, 2.0, 4.0, 6.0
        # Cut is 1.0 to 5.0 (dur 4.0)
        # Head: 1.0 to 2.0 (re-encode)
        # Body: 2.0 to 4.0 (copy)
        # Tail: 4.0 to 5.0 (re-encode)
        # Concat: head + body + tail
        with patch("tools.smart_cut.get_keyframes", return_value=[0.0, 2.0, 4.0, 6.0]), \
             patch("subprocess.run") as mock_run:
            mock_run.return_value = MagicMock(returncode=0, stdout="", stderr="")

            result = smart_trim(dummy_file, start_sec=1.0, dur_sec=4.0, out_path=out_file)
            self.assertEqual(result, out_file)

            # Slices: head (1), body (1), tail (1), concat (1) = 4 calls
            self.assertEqual(mock_run.call_count, 4)

            # The 4th call should be ffmpeg concat
            concat_cmd = mock_run.call_args_list[3][0][0]
            self.assertIn("concat", concat_cmd)
            self.assertIn("copy", concat_cmd)

    def test_smart_trim_e2e_synthetic_video(self):
        """End-to-end test on real synthetic video with ffmpeg."""
        src_path = os.path.join(self.temp_dir.name, "test_e2e.mp4")
        out_aligned = os.path.join(self.temp_dir.name, "out_aligned.mp4")
        out_gop = os.path.join(self.temp_dir.name, "out_gop.mp4")
        out_split = os.path.join(self.temp_dir.name, "out_split.mp4")

        # Create 6-second video with keyframe every 2 seconds (0.0, 2.0, 4.0)
        gen_cmd = [
            "ffmpeg", "-y",
            "-f", "lavfi", "-i", "testsrc=duration=6:size=320x240:rate=25",
            "-f", "lavfi", "-i", "sine=frequency=1000:duration=6",
            "-c:v", "libx264", "-g", "50", "-keyint_min", "50", "-c:a", "aac",
            src_path
        ]
        res = subprocess.run(gen_cmd, capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, f"FFmpeg video generation failed: {res.stderr}")

        # Check get_keyframes on real video
        kfs = get_keyframes(src_path)
        self.assertTrue(len(kfs) >= 3, f"Expected at least 3 keyframes, got {kfs}")
        self.assertAlmostEqual(kfs[0], 0.0, delta=0.1)
        self.assertAlmostEqual(kfs[1], 2.0, delta=0.1)
        self.assertAlmostEqual(kfs[2], 4.0, delta=0.1)

        # 1. Aligned cut: 2.0 to 4.0 (dur 2.0)
        smart_trim(src_path, start_sec=2.0, dur_sec=2.0, out_path=out_aligned)
        self.assertTrue(os.path.exists(out_aligned))
        self.assertGreater(os.path.getsize(out_aligned), 0)

        # 2. Inside single GOP: 0.5 to 1.5 (dur 1.0)
        smart_trim(src_path, start_sec=0.5, dur_sec=1.0, out_path=out_gop)
        self.assertTrue(os.path.exists(out_gop))
        self.assertGreater(os.path.getsize(out_gop), 0)

        # 3. Split GOP (head + body + tail): 0.5 to 4.5 (dur 4.0)
        smart_trim(src_path, start_sec=0.5, dur_sec=4.0, out_path=out_split)
        self.assertTrue(os.path.exists(out_split))
        self.assertGreater(os.path.getsize(out_split), 0)

    def test_cli_execution(self):
        """Test invoking tools/smart_cut.py via CLI."""
        src_path = os.path.join(self.temp_dir.name, "cli_src.mp4")
        out_path = os.path.join(self.temp_dir.name, "cli_out.mp4")

        # Generate a small 3-second video
        subprocess.run([
            "ffmpeg", "-y",
            "-f", "lavfi", "-i", "testsrc=duration=3:size=160x120:rate=25",
            "-c:v", "libx264", "-g", "25",
            src_path
        ], check=True, capture_output=True)

        cmd = [
            sys.executable,
            os.path.join("tools", "smart_cut.py"),
            src_path,
            "--start", "1.0",
            "--duration", "1.0",
            "-o", out_path
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, f"CLI failed: {res.stderr}")
        self.assertTrue(os.path.exists(out_path))


if __name__ == "__main__":
    unittest.main()
