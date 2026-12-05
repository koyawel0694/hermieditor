#!/usr/bin/env python3
"""
HermiEditor Outbox Organizer
Part of HermiEditor Tool Suite.

Migrates and reorganizes flat or cluttered outbox assets into structured story-based output directories:
  outbox/<story_slug>/
    ├── final/     (<slug>-final.mp4)
    ├── variants/  (<slug>-under20mb.mp4, <slug>-final-45mb.mp4, <slug>-hq-48mb.mp4)
    ├── sidecars/  (<slug>.ass, <slug>.srt, <slug>_beat_map.csv, *.txt, *.json)
    └── .tmp/      (temp render directories like .<slug>_*_tmp)

Usage:
  python tools/organize_outbox.py [--src outbox/all] [--dest outbox] [--dry-run]
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple


IGNORE_FILENAMES = {
    ".gitkeep",
    ".gitignore",
    ".ds_store",
    "thumbs.db",
    "desktop.ini",
}

VIDEO_EXTENSIONS = {".mp4", ".mov", ".mkv", ".webm", ".avi"}
SIDECAR_EXTENSIONS = {".ass", ".srt", ".vtt", ".csv", ".tsv", ".txt", ".json", ".xml", ".lrc"}


def classify_item(item_path: Path) -> Tuple[Optional[str], Optional[str]]:
    """
    Classify a filesystem item into (story_slug, category).
    Categories: 'final', 'variants', 'sidecars', '.tmp'
    """
    name = item_path.name
    lower_name = name.lower()

    if lower_name in IGNORE_FILENAMES:
        return None, None

    # 1. Directories (Temp render folders)
    if item_path.is_dir():
        # Matches e.g. .ocean_fast_tmp, .ocean_ts_tmp, .parot_tmp, .demo_swarm_tmp
        m_tmp = re.match(
            r'^\.?([a-zA-Z0-9_-]+?)(?:_(?:fast|ts|swarm|render|temp|cache))?_tmp$',
            name,
            re.IGNORECASE,
        )
        if m_tmp:
            slug = m_tmp.group(1).lstrip(".")
            return slug, ".tmp"

        m_tmp2 = re.match(r'^\.([a-zA-Z0-9_-]+?)_.*(?:tmp|temp)$', name, re.IGNORECASE)
        if m_tmp2:
            slug = m_tmp2.group(1)
            # If slug ends with _swarm, _fast, _ts, strip it
            for suffix in ("_swarm", "_fast", "_ts", "_render"):
                if slug.endswith(suffix):
                    slug = slug[: -len(suffix)]
                    break
            return slug, ".tmp"

        return None, None

    # 2. Files
    ext = item_path.suffix.lower()

    # Video Files
    if ext in VIDEO_EXTENSIONS:
        stem = item_path.stem

        # Primary Master: <slug>-final or <slug>_final
        m_final = re.match(r'^([a-zA-Z0-9_-]+?)[-_]final$', stem, re.IGNORECASE)
        if m_final:
            return m_final.group(1), "final"

        # Multi-tier variants: <slug>-final-45mb, <slug>-under20mb, <slug>-hq-48mb, preview, etc.
        m_variant = re.match(
            r'^([a-zA-Z0-9_-]+?)[-_](final[-_].+|under\w+|hq[-_].+|preview\w*|mobile\w*|stream\w*|telegram\w*|draft\w*|tier\w*|\d+mb.*)$',
            stem,
            re.IGNORECASE,
        )
        if m_variant:
            return m_variant.group(1), "variants"

        # General video with suffix
        m_general_video = re.match(r'^([a-zA-Z0-9_-]+?)[-_](.+)$', stem)
        if m_general_video:
            return m_general_video.group(1), "variants"

        # Standalone video with no suffix -> treat as final master
        return stem, "final"

    # Sidecar Files (Subtitles, beat maps, metadata, chapters)
    if ext in SIDECAR_EXTENSIONS:
        stem = item_path.stem

        m_sidecar = re.match(
            r'^([a-zA-Z0-9_-]+?)(?:[-_](?:beat[-_]?map|chapters|metadata|transcript|subtitles|receipt|info|scenes|preview|final|hq|under\w+|\d+mb.*))*$',
            stem,
            re.IGNORECASE,
        )
        if m_sidecar:
            return m_sidecar.group(1), "sidecars"

        parts = re.split(r'[-_]', stem)
        if parts:
            return parts[0], "sidecars"

        return stem, "sidecars"

    return None, None


def organize_outbox(
    src_dir: str | Path,
    dest_dir: str | Path = "outbox",
    dry_run: bool = False,
    clean_src: bool = True,
) -> dict:
    """
    Scans src_dir, categorizes files and folders by story slug, and organizes
    them into dest_dir/<slug>/{final,variants,sidecars,.tmp}/.
    """
    src_path = Path(src_dir).resolve()
    dest_path = Path(dest_dir).resolve()

    if not src_path.exists():
        raise FileNotFoundError(f"Source directory does not exist: {src_path}")

    summary: Dict[str, Dict[str, List[str]]] = {}
    skipped: List[str] = []
    actions: List[Tuple[Path, Path, str, str]] = []

    # Read items non-recursively from src_path
    for item in sorted(src_path.iterdir()):
        if item.name.lower() in IGNORE_FILENAMES:
            continue

        # If scanning outbox itself, do not recursively move already-structured folders
        if src_path == dest_path and item.is_dir():
            if (item / "final").is_dir() or (item / "variants").is_dir() or (item / "sidecars").is_dir():
                continue
            if item.name == "all":
                continue

        slug, category = classify_item(item)
        if not slug or not category:
            skipped.append(item.name)
            continue

        target_dir = dest_path / slug / category
        target_path = target_dir / item.name
        actions.append((item, target_path, slug, category))

        if slug not in summary:
            summary[slug] = {"final": [], "variants": [], "sidecars": [], ".tmp": []}
        summary[slug][category].append(item.name)

    print("=" * 68)
    print(f"HermiEditor Outbox Organizer {'[DRY RUN]' if dry_run else ''}")
    print(f"  Source:      {src_path}")
    print(f"  Destination: {dest_path}")
    print(f"  Total Items: {len(actions)} classified, {len(skipped)} skipped")
    print("=" * 68)

    if skipped:
        print("\n[SKIPPED ITEMS]")
        for s in skipped:
            print(f"  - {s}")

    print("\n[PLANNED ACTIONS]")
    for src_item, dst_item, slug, category in actions:
        prefix = "[DRY-RUN]" if dry_run else "[MOVE]"
        rel_dst = dst_item.relative_to(dest_path) if dst_item.is_relative_to(dest_path) else dst_item
        print(f"  {prefix} {src_item.name} -> {rel_dst}")

    if not dry_run:
        for src_item, dst_item, slug, category in actions:
            dst_item.parent.mkdir(parents=True, exist_ok=True)
            if dst_item.exists():
                if dst_item.is_dir():
                    shutil.rmtree(dst_item)
                else:
                    dst_item.unlink()
            shutil.move(str(src_item), str(dst_item))

        # Source directory cleanup
        if clean_src and src_path != dest_path:
            remaining = [p for p in src_path.iterdir() if p.name.lower() not in IGNORE_FILENAMES]
            if not remaining:
                print(f"\n[CLEANUP] Cleaning up empty source directory: {src_path}")
                # Remove any leftover ignore files (.gitkeep) before rmdir
                for leftover in src_path.iterdir():
                    try:
                        if leftover.is_file():
                            leftover.unlink()
                        elif leftover.is_dir():
                            shutil.rmtree(leftover)
                    except OSError:
                        pass
                try:
                    src_path.rmdir()
                    print(f"[CLEANUP] Removed {src_path}")
                except OSError as err:
                    print(f"[WARNING] Could not remove source directory {src_path}: {err}")
            else:
                print(f"\n[CLEANUP] Source directory not empty, {len(remaining)} items remain.")

    print("\n" + "=" * 68)
    print("MIGRATION SUMMARY")
    print("=" * 68)
    for slug, cats in sorted(summary.items()):
        print(f"Story: {slug}")
        for cat in ["final", "variants", "sidecars", ".tmp"]:
            items = cats.get(cat, [])
            print(f"  +-- {cat:10} ({len(items)} items)")
            for it in items:
                print(f"  |     * {it}")

    return {
        "summary": summary,
        "skipped": skipped,
        "action_count": len(actions),
        "dry_run": dry_run,
    }


def main():
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:
            pass
    if hasattr(sys.stderr, "reconfigure"):
        try:
            sys.stderr.reconfigure(encoding="utf-8")
        except Exception:
            pass

    parser = argparse.ArgumentParser(
        description="HermiEditor Outbox Organizer: Migrates and cleans up flat outbox files into structured story namespaces."
    )
    parser.add_argument(
        "--src",
        type=str,
        default=None,
        help="Source directory to scan (default: 'outbox/all' if present and populated, else 'outbox')",
    )
    parser.add_argument(
        "--dest",
        type=str,
        default="outbox",
        help="Destination outbox directory (default: 'outbox')",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview actions without moving files",
    )
    parser.add_argument(
        "--no-clean-src",
        dest="clean_src",
        action="store_false",
        default=True,
        help="Do not delete source directory even if completely emptied",
    )

    args = parser.parse_args()

    # Determine default src path
    if args.src is None:
        candidate_all = Path("outbox") / "all"
        if candidate_all.is_dir() and any(candidate_all.iterdir()):
            src_path = candidate_all
        else:
            src_path = Path("outbox")
    else:
        src_path = Path(args.src)

    dest_path = Path(args.dest)

    try:
        organize_outbox(
            src_dir=src_path,
            dest_dir=dest_path,
            dry_run=args.dry_run,
            clean_src=args.clean_src,
        )
    except Exception as exc:
        print(f"\n[ERROR] Migration failed: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
