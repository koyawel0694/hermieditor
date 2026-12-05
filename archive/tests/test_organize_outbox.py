"""
Unit tests for HermiEditor Outbox Organizer (tools/organize_outbox.py).
"""

import shutil
import tempfile
import unittest
from pathlib import Path

from tools.organize_outbox import classify_item, organize_outbox


class TestOrganizeOutbox(unittest.TestCase):
    def test_classify_final_video(self):
        slug, cat = classify_item(Path("ocean-final.mp4"))
        self.assertEqual(slug, "ocean")
        self.assertEqual(cat, "final")

        slug, cat = classify_item(Path("parot_final.mkv"))
        self.assertEqual(slug, "parot")
        self.assertEqual(cat, "final")

    def test_classify_variants(self):
        slug, cat = classify_item(Path("ocean-final-45mb.mp4"))
        self.assertEqual(slug, "ocean")
        self.assertEqual(cat, "variants")

        slug, cat = classify_item(Path("ocean-under20mb.mp4"))
        self.assertEqual(slug, "ocean")
        self.assertEqual(cat, "variants")

        slug, cat = classify_item(Path("ocean-hq-48mb.mp4"))
        self.assertEqual(slug, "ocean")
        self.assertEqual(cat, "variants")

        slug, cat = classify_item(Path("story-preview.mp4"))
        self.assertEqual(slug, "story")
        self.assertEqual(cat, "variants")

    def test_classify_sidecars(self):
        slug, cat = classify_item(Path("ocean.ass"))
        self.assertEqual(slug, "ocean")
        self.assertEqual(cat, "sidecars")

        slug, cat = classify_item(Path("ocean.srt"))
        self.assertEqual(slug, "ocean")
        self.assertEqual(cat, "sidecars")

        slug, cat = classify_item(Path("ocean_beat_map.csv"))
        self.assertEqual(slug, "ocean")
        self.assertEqual(cat, "sidecars")

        slug, cat = classify_item(Path("story_chapters.txt"))
        self.assertEqual(slug, "story")
        self.assertEqual(cat, "sidecars")

    def test_classify_tmp_directories(self):
        temp_dir = Path(tempfile.mkdtemp(prefix="test_tmp_"))
        try:
            d1 = temp_dir / ".ocean_fast_tmp"
            d1.mkdir()
            slug, cat = classify_item(d1)
            self.assertEqual(slug, "ocean")
            self.assertEqual(cat, ".tmp")

            d2 = temp_dir / ".parot_ts_tmp"
            d2.mkdir()
            slug, cat = classify_item(d2)
            self.assertEqual(slug, "parot")
            self.assertEqual(cat, ".tmp")

            d3 = temp_dir / ".demo_swarm_tmp"
            d3.mkdir()
            slug, cat = classify_item(d3)
            self.assertEqual(slug, "demo")
            self.assertEqual(cat, ".tmp")
        finally:
            shutil.rmtree(temp_dir)

    def test_ignore_files(self):
        slug, cat = classify_item(Path(".gitkeep"))
        self.assertIsNone(slug)
        self.assertIsNone(cat)

        slug, cat = classify_item(Path(".DS_Store"))
        self.assertIsNone(slug)
        self.assertIsNone(cat)

    def test_migration_lifecycle(self):
        test_root = Path(tempfile.mkdtemp(prefix="outbox_test_"))
        src = test_root / "src"
        dest = test_root / "dest"
        src.mkdir()
        dest.mkdir()

        try:
            # Create mock cluttered assets
            (src / "mock-final.mp4").write_text("dummy final", encoding="utf-8")
            (src / "mock-under20mb.mp4").write_text("dummy preview", encoding="utf-8")
            (src / "mock-hq-48mb.mp4").write_text("dummy hq", encoding="utf-8")
            (src / "mock.ass").write_text("dummy subtitles", encoding="utf-8")
            (src / "mock.srt").write_text("dummy captions", encoding="utf-8")
            (src / "mock_beat_map.csv").write_text("dummy beat map", encoding="utf-8")
            tmp_folder = src / ".mock_fast_tmp"
            tmp_folder.mkdir()
            (tmp_folder / "scene_1.mp4").write_text("scene data", encoding="utf-8")

            # 1. Test Dry Run
            dry_res = organize_outbox(src_dir=src, dest_dir=dest, dry_run=True, clean_src=True)
            self.assertTrue(dry_res["dry_run"])
            self.assertEqual(dry_res["action_count"], 7)
            self.assertTrue(src.exists())
            self.assertFalse((dest / "mock").exists())

            # 2. Test Real Migration
            real_res = organize_outbox(src_dir=src, dest_dir=dest, dry_run=False, clean_src=True)
            self.assertFalse(real_res["dry_run"])
            self.assertEqual(real_res["action_count"], 7)

            # Check that files were placed in the proper directories
            self.assertTrue((dest / "mock" / "final" / "mock-final.mp4").is_file())
            self.assertTrue((dest / "mock" / "variants" / "mock-under20mb.mp4").is_file())
            self.assertTrue((dest / "mock" / "variants" / "mock-hq-48mb.mp4").is_file())
            self.assertTrue((dest / "mock" / "sidecars" / "mock.ass").is_file())
            self.assertTrue((dest / "mock" / "sidecars" / "mock.srt").is_file())
            self.assertTrue((dest / "mock" / "sidecars" / "mock_beat_map.csv").is_file())
            self.assertTrue((dest / "mock" / ".tmp" / ".mock_fast_tmp" / "scene_1.mp4").is_file())

            # Source dir should be cleaned up
            self.assertFalse(src.exists())

        finally:
            if test_root.exists():
                shutil.rmtree(test_root)


if __name__ == "__main__":
    unittest.main()
