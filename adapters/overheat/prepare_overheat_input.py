#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
import shutil
from pathlib import Path


IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".bmp", ".tif", ".tiff"}
VIS_SUFFIXES = (
    "_overheating",
    "_vis",
    "_visualization",
    "_mask",
    "_masked",
    "_annotated",
    "_thumb",
)
SKIP_DIR_NAMES = {
    "annotated_output",
    "labels",
    "preds",
    "vis",
    "visualization",
    "mask",
    "masks",
    "thumbs",
    "result",
    "results",
    "reports",
    "review",
    "review_input",
    "overheat_input",
    "overheating_output",
}
SKIP_DIR_PREFIXES = (
    "vis_review_",
    "设备编号汇总",
)


def parse_args():
    parser = argparse.ArgumentParser(
        description="Normalize arbitrary uploaded image folders for the overheat recognition API."
    )
    parser.add_argument("--input", "-i", required=True, help="用户上传的原始目录")
    parser.add_argument("--output", "-o", required=True, help="过热识别接口标准输入目录")
    parser.add_argument("--overwrite", action="store_true", help="覆盖已有输出文件")
    parser.add_argument("--dry-run", action="store_true", help="只统计和打印，不落盘")
    parser.add_argument(
        "--link-mode",
        choices=["hardlink", "symlink", "copy"],
        default="hardlink",
        help="图片整理方式；hardlink 失败会自动退回 copy",
    )
    return parser.parse_args()


def main():
    args = parse_args()
    input_root = Path(args.input).resolve()
    output_root = Path(args.output).resolve()

    if not input_root.is_dir():
        fail(f"输入目录不存在: {input_root}")

    images = discover_images(input_root)
    if not images:
        fail(f"没有找到可用于过热识别的原始图片: {input_root}")

    manifest = []
    stats = {
        "ok": True,
        "inputDir": str(input_root),
        "outputDir": str(output_root),
        "imageCount": 0,
        "groupCount": 0,
        "skipped": 0,
        "linkMode": args.link_mode,
    }
    used_targets = set()
    groups = set()

    if not args.dry_run:
        output_root.mkdir(parents=True, exist_ok=True)

    for image_path in images:
        rel_path = image_path.relative_to(input_root)
        group_name = build_group_name(input_root, image_path.parent)
        groups.add(group_name)
        target_dir = output_root / group_name
        target_name = build_target_file_name(image_path, target_dir, used_targets)
        target_path = target_dir / target_name
        used_targets.add(str(target_path))

        if target_path.exists() and not args.overwrite:
            stats["skipped"] += 1
            continue

        if not args.dry_run:
            target_dir.mkdir(parents=True, exist_ok=True)
            place_file(image_path, target_path, args.link_mode)

        stats["imageCount"] += 1
        manifest.append({
            "source": rel_path.as_posix(),
            "target": target_path.relative_to(output_root).as_posix(),
            "group": group_name,
            "size": image_path.stat().st_size,
        })

    stats["groupCount"] = len(groups)

    if not args.dry_run:
        write_json(output_root / "manifest.json", {
            "schemaVersion": 1,
            **stats,
            "files": manifest,
        })

    print(json.dumps(stats, ensure_ascii=False))


def discover_images(input_root):
    images = []
    for current_dir, dir_names, file_names in os.walk(input_root):
        dir_names[:] = [
            name for name in dir_names
            if should_enter_dir(name)
        ]
        current = Path(current_dir)
        for file_name in sorted(file_names):
            image_path = current / file_name
            if is_original_image(image_path):
                images.append(image_path)
    return sorted(images, key=lambda item: item.relative_to(input_root).as_posix())


def should_enter_dir(name):
    lowered = name.lower()
    if lowered.startswith("."):
        return False
    if lowered in SKIP_DIR_NAMES:
        return False
    return not any(name.startswith(prefix) for prefix in SKIP_DIR_PREFIXES)


def is_original_image(path):
    if path.suffix.lower() not in IMAGE_EXTS:
        return False
    lowered_stem = path.stem.lower()
    if "_overheating_to_" in lowered_stem:
        return False
    return not any(lowered_stem.endswith(suffix) for suffix in VIS_SUFFIXES)


def build_group_name(input_root, parent_dir):
    rel = parent_dir.relative_to(input_root)
    parts = [part for part in rel.parts if part and part != "."]
    if not parts:
        parts = ["root"]
    raw_name = "_".join(parts)
    safe_name = sanitize_name(raw_name)
    if len(safe_name) > 120:
        digest = hashlib.sha1(rel.as_posix().encode("utf-8")).hexdigest()[:8]
        safe_name = safe_name[:111].rstrip("_") + "_" + digest
    return safe_name


def sanitize_name(name):
    cleaned = []
    for char in str(name):
        if char in {"/", "\\", "\0", ":", "*", "?", '"', "<", ">", "|"}:
            cleaned.append("_")
        else:
            cleaned.append(char)
    return "".join(cleaned).strip(" ._") or "group"


def build_target_file_name(source_path, target_dir, used_targets):
    target_name = source_path.name
    target_path = target_dir / target_name
    if str(target_path) not in used_targets and not target_path.exists():
        return target_name

    digest = hashlib.sha1(str(source_path).encode("utf-8")).hexdigest()[:8]
    return f"{source_path.stem}_{digest}{source_path.suffix}"


def place_file(source_path, target_path, link_mode):
    if target_path.exists() or target_path.is_symlink():
        target_path.unlink()

    if link_mode == "symlink":
        relative_source = os.path.relpath(source_path, target_path.parent)
        target_path.symlink_to(relative_source)
        return

    if link_mode == "hardlink":
        try:
            os.link(source_path, target_path)
            return
        except OSError:
            pass

    shutil.copy2(source_path, target_path)


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as file:
        json.dump(data, file, ensure_ascii=False, indent=2)


def fail(message):
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
    raise SystemExit(1)


if __name__ == "__main__":
    main()
