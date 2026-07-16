#!/usr/bin/env python3
"""
Organize peidian overheating outputs into the task-layout review layout.

Output layout:
  target_root/
    group_name/
      image.JPG
      image_overheating.json
      image.npy

By default files are symlinked so the 20GB+ source dataset is not duplicated.
Use --copy when real file copies are needed.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import shutil
from pathlib import Path


IMAGE_EXTS = {".jpg", ".jpeg", ".png"}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--source",
        required=True,
        help="Source root containing nested overheating_output folders.",
    )
    parser.add_argument(
        "--target",
        default="runtime/organized-images",
        help="Target root in task-layout review layout.",
    )
    parser.add_argument(
        "--copy",
        action="store_true",
        help="Copy files instead of creating symlinks.",
    )
    parser.add_argument(
        "--clean",
        action="store_true",
        help="Delete the target root before organizing.",
    )
    return parser.parse_args()


def safe_name(value: str, max_len: int = 90) -> str:
    value = re.sub(r'[<>:"/\\|?*\s]+', "_", value.strip())
    value = re.sub(r"_+", "_", value).strip("._")
    return (value or "group")[:max_len]


def short_hash(value: str) -> str:
    return hashlib.sha1(value.encode("utf-8")).hexdigest()[:8]


def group_name_for(overheating_dir: Path, source_root: Path) -> str:
    rel_parent = overheating_dir.parent.relative_to(source_root)
    parts = rel_parent.parts
    leaf = parts[-1] if parts else "group"
    parent = parts[-2] if len(parts) >= 2 else ""
    label = safe_name(f"{parent}_{leaf}" if parent else leaf)
    return f"{label}_{short_hash(rel_parent.as_posix())}"


def source_triplets(overheating_dir: Path) -> list[tuple[Path, Path, Path]]:
    triplets = []
    for json_path in sorted(overheating_dir.glob("*_overheating.json")):
        base = json_path.name[: -len("_overheating.json")]
        npy_path = overheating_dir / f"{base}.npy"
        image_path = next(
            (
                overheating_dir / f"{base}{ext}"
                for ext in [".JPG", ".jpg", ".JPEG", ".jpeg", ".PNG", ".png"]
                if (overheating_dir / f"{base}{ext}").exists()
            ),
            None,
        )
        if image_path and npy_path.exists():
            triplets.append((image_path, json_path, npy_path))
    return triplets


def link_or_copy(src: Path, dst: Path, copy: bool) -> None:
    dst.parent.mkdir(parents=True, exist_ok=True)
    if dst.exists() or dst.is_symlink():
        dst.unlink()
    if copy:
        shutil.copy2(src, dst)
    else:
        os.symlink(src, dst)


def organize(source_root: Path, target_root: Path, copy: bool) -> dict[str, int]:
    stats = {
        "overheating_dirs": 0,
        "groups": 0,
        "images": 0,
        "jsons": 0,
        "npys": 0,
        "skipped_empty_dirs": 0,
    }

    for overheating_dir in sorted(source_root.rglob("overheating_output")):
        if not overheating_dir.is_dir():
            continue
        stats["overheating_dirs"] += 1
        triplets = source_triplets(overheating_dir)
        if not triplets:
            stats["skipped_empty_dirs"] += 1
            continue

        group_dir = target_root / group_name_for(overheating_dir, source_root)
        group_dir.mkdir(parents=True, exist_ok=True)
        stats["groups"] += 1

        for image_path, json_path, npy_path in triplets:
            for src in [image_path, json_path, npy_path]:
                link_or_copy(src, group_dir / src.name, copy=copy)
            stats["images"] += 1
            stats["jsons"] += 1
            stats["npys"] += 1

    return stats


def main() -> None:
    args = parse_args()
    source_root = Path(args.source).resolve()
    target_root = Path(args.target).resolve()

    if not source_root.exists():
        raise SystemExit(f"Source does not exist: {source_root}")

    if args.clean and target_root.exists():
        shutil.rmtree(target_root)

    target_root.mkdir(parents=True, exist_ok=True)
    stats = organize(source_root, target_root, copy=args.copy)

    print(f"source: {source_root}")
    print(f"target: {target_root}")
    print(f"mode: {'copy' if args.copy else 'symlink'}")
    for key, value in stats.items():
        print(f"{key}: {value}")


if __name__ == "__main__":
    main()
