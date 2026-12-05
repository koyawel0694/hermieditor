#!/usr/bin/env python3
"""
Unit tests for tools.hardware_accel module.
Tests detection of NVENC, QSV, AMF, and CPU fallback, plus config generation.
"""

import unittest
from unittest.mock import patch, MagicMock
import subprocess
import json
import sys
import os

# Add repo root to path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

from tools.hardware_accel import (
    detect_best_encoder,
    get_encoder_flags,
    probe_ffmpeg_capabilities,
    is_encoder_functional,
)


class TestHardwareEncoderDetection(unittest.TestCase):
    def setUp(self):
        # Clear cached encoder before each test
        import tools.hardware_accel as ha
        ha._CACHED_BEST_ENCODER = None

    @patch("tools.hardware_accel.is_encoder_functional")
    @patch("tools.hardware_accel.probe_ffmpeg_capabilities")
    def test_detection_nvenc_success(self, mock_probe, mock_functional):
        mock_probe.return_value = {
            "encoders": ["h264_nvenc", "h264_qsv", "libx264"],
            "hwaccels": ["cuda", "dxva2", "qsv"],
        }
        mock_functional.side_effect = lambda enc: enc == "h264_nvenc"

        best = detect_best_encoder(force_refresh=True)
        self.assertEqual(best["type"], "nvenc")
        self.assertEqual(best["encoder"], "h264_nvenc")
        self.assertEqual(best["hwaccel"], "cuda")

    @patch("tools.hardware_accel.is_encoder_functional")
    @patch("tools.hardware_accel.probe_ffmpeg_capabilities")
    def test_detection_qsv_when_nvenc_fails(self, mock_probe, mock_functional):
        mock_probe.return_value = {
            "encoders": ["h264_nvenc", "h264_qsv", "libx264"],
            "hwaccels": ["cuda", "qsv"],
        }
        # nvenc fails functional test, qsv succeeds
        mock_functional.side_effect = lambda enc: enc == "h264_qsv"

        best = detect_best_encoder(force_refresh=True)
        self.assertEqual(best["type"], "qsv")
        self.assertEqual(best["encoder"], "h264_qsv")
        self.assertEqual(best["hwaccel"], "qsv")

    @patch("tools.hardware_accel.is_encoder_functional")
    @patch("tools.hardware_accel.probe_ffmpeg_capabilities")
    def test_detection_amf_when_nvenc_qsv_fail(self, mock_probe, mock_functional):
        mock_probe.return_value = {
            "encoders": ["h264_amf", "libx264"],
            "hwaccels": ["amf", "d3d11va"],
        }
        mock_functional.side_effect = lambda enc: enc == "h264_amf"

        best = detect_best_encoder(force_refresh=True)
        self.assertEqual(best["type"], "amf")
        self.assertEqual(best["encoder"], "h264_amf")
        self.assertIn(best["hwaccel"], ["d3d11va", "amf"])

    @patch("tools.hardware_accel.is_encoder_functional")
    @patch("tools.hardware_accel.probe_ffmpeg_capabilities")
    def test_detection_cpu_fallback_when_hw_fails(self, mock_probe, mock_functional):
        mock_probe.return_value = {
            "encoders": ["h264_nvenc", "libx264"],
            "hwaccels": ["cuda"],
        }
        # All hardware functional checks fail
        mock_functional.return_value = False

        best = detect_best_encoder(force_refresh=True)
        self.assertEqual(best["type"], "cpu")
        self.assertEqual(best["encoder"], "libx264")
        self.assertIsNone(best["hwaccel"])

    @patch("tools.hardware_accel.probe_ffmpeg_capabilities")
    def test_detection_cpu_fallback_when_no_hw_in_ffmpeg(self, mock_probe):
        mock_probe.return_value = {
            "encoders": ["libx264"],
            "hwaccels": [],
        }

        best = detect_best_encoder(force_refresh=True)
        self.assertEqual(best["type"], "cpu")
        self.assertEqual(best["encoder"], "libx264")
        self.assertIsNone(best["hwaccel"])

    @patch("subprocess.run")
    def test_probe_ffmpeg_capabilities_parsing(self, mock_subproc):
        def fake_run(cmd, *args, **kwargs):
            mock_res = MagicMock()
            mock_res.returncode = 0
            if "-encoders" in cmd:
                mock_res.stdout = (
                    "Encoders:\n"
                    " V..... h264_nvenc           NVIDIA NVENC H.264 encoder\n"
                    " V..... libx264              libx264 H.264 / AVC\n"
                )
            elif "-hwaccels" in cmd:
                mock_res.stdout = (
                    "Hardware acceleration methods:\n"
                    "cuda\n"
                    "dxva2\n"
                    "qsv\n"
                )
            return mock_res

        mock_subproc.side_effect = fake_run
        caps = probe_ffmpeg_capabilities()
        self.assertIn("h264_nvenc", caps["encoders"])
        self.assertIn("libx264", caps["encoders"])
        self.assertIn("cuda", caps["hwaccels"])
        self.assertIn("qsv", caps["hwaccels"])

    @patch("subprocess.run")
    def test_probe_ffmpeg_handles_missing_ffmpeg(self, mock_subproc):
        mock_subproc.side_effect = FileNotFoundError("ffmpeg not found")
        caps = probe_ffmpeg_capabilities()
        self.assertEqual(caps["encoders"], ["libx264"])
        self.assertEqual(caps["hwaccels"], [])


class TestEncoderConfigFlags(unittest.TestCase):
    def test_cpu_flags(self):
        master = get_encoder_flags("master", "cpu")
        self.assertIn("libx264", master)
        self.assertIn("-crf", master)

        preview = get_encoder_flags("preview", "cpu")
        self.assertIn("libx264", preview)
        self.assertIn("-maxrate", preview)

        hq = get_encoder_flags("hq", "cpu")
        self.assertIn("libx264", hq)
        self.assertIn("-crf", hq)

    def test_nvenc_flags(self):
        master = get_encoder_flags("master", "nvenc")
        self.assertIn("h264_nvenc", master)
        self.assertIn("-cq", master)

        preview = get_encoder_flags("preview", "nvenc")
        self.assertIn("h264_nvenc", preview)
        self.assertIn("-b:v", preview)

        hq = get_encoder_flags("hq", "nvenc")
        self.assertIn("h264_nvenc", hq)

    def test_qsv_flags(self):
        master = get_encoder_flags("master", "qsv")
        self.assertIn("h264_qsv", master)
        self.assertIn("-global_quality", master)

        preview = get_encoder_flags("preview", "qsv")
        self.assertIn("h264_qsv", preview)
        self.assertIn("-b:v", preview)

        hq = get_encoder_flags("hq", "qsv")
        self.assertIn("h264_qsv", hq)

    def test_amf_flags(self):
        master = get_encoder_flags("master", "amf")
        self.assertIn("h264_amf", master)

        preview = get_encoder_flags("preview", "amf")
        self.assertIn("h264_amf", preview)

        hq = get_encoder_flags("hq", "amf")
        self.assertIn("h264_amf", hq)

    def test_invalid_tier_or_encoder(self):
        with self.assertRaises(ValueError):
            get_encoder_flags("invalid_tier", "cpu")

        with self.assertRaises(ValueError):
            get_encoder_flags("master", "unknown_encoder")

    @patch("tools.hardware_accel.detect_best_encoder")
    def test_encoder_type_none_uses_detected(self, mock_detect):
        mock_detect.return_value = {"type": "nvenc", "encoder": "h264_nvenc", "hwaccel": "cuda"}
        flags = get_encoder_flags("master", encoder_type=None)
        self.assertIn("h264_nvenc", flags)


class TestHardwareAccelCLI(unittest.TestCase):
    def test_cli_execution_json_output(self):
        cmd = [sys.executable, os.path.join(os.path.dirname(__file__), "..", "tools", "hardware_accel.py")]
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=10)
        self.assertEqual(res.returncode, 0)
        data = json.loads(res.stdout)
        self.assertIn("best_encoder", data)
        self.assertIn("available_encoders", data)
        self.assertIn("available_hwaccels", data)
        self.assertIn("tiers", data)
        self.assertIn("master", data["tiers"])
        self.assertIn("preview", data["tiers"])
        self.assertIn("hq", data["tiers"])



if __name__ == "__main__":
    unittest.main()
