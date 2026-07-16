#!/usr/bin/env python3
import argparse
import hashlib
import json
import os
import shutil
from pathlib import Path


IMAGE_EXTS = {".jpg", ".jpeg", ".png", ".bmp", ".tif", ".tiff"}
VIS_SUFFIXES = ("_overheating", "_vis", "_visualization", "_mask", "_annotated")
SKIP_IMAGE_DIR_NAMES = {
    "annotated_output",
    "labels",
    "preds",
    "vis",
    "visualization",
    "mask",
    "masks",
}


def parse_args():
    parser = argparse.ArgumentParser(
        description="Convert component output to task-layout review input format."
    )
    parser.add_argument("--input", "-i", required=True, help="其他算法组件输出根目录")
    parser.add_argument("--output", "-o", required=True, help="适配后的系统输入根目录")
    parser.add_argument(
        "--overwrite",
        action="store_true",
        help="覆盖已存在的目标文件",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="只打印计划，不复制或写入文件",
    )
    parser.add_argument(
        "--copy-sidecar",
        action="store_true",
        help="额外复制同目录下的 xlsx 等旁路结果文件；默认不复制",
    )
    return parser.parse_args()


def main():
    args = parse_args()
    input_root = Path(args.input).resolve()
    output_root = Path(args.output).resolve()

    if not input_root.is_dir():
        raise SystemExit(f"输入目录不存在: {input_root}")

    groups = discover_groups(input_root)
    if not groups:
        raise SystemExit(f"没有找到可适配的图片+JSON+NPY: {input_root}")

    stats = {
        "groups": 0,
        "images": 0,
        "json": 0,
        "npy": 0,
        "skipped": 0,
        "sidecar": 0,
    }

    print(f"输入目录: {input_root}")
    print(f"输出目录: {output_root}")
    print(f"发现可适配子目录: {len(groups)}")

    for source_dir, records in groups:
        folder_name = build_output_folder_name(input_root, source_dir)
        dest_dir = output_root / folder_name
        stats["groups"] += 1
        print(f"\n[{stats['groups']}] {source_dir} -> {dest_dir}")

        if not args.dry_run:
            dest_dir.mkdir(parents=True, exist_ok=True)

        for record in records:
            copied = adapt_record(record, dest_dir, args.overwrite, args.dry_run)
            for key, value in copied.items():
                stats[key] += value

        if args.copy_sidecar:
            stats["sidecar"] += copy_sidecar_files(source_dir, dest_dir, args.overwrite, args.dry_run)

    print("\n完成")
    print(json.dumps(stats, ensure_ascii=False, indent=2))


def discover_groups(input_root):
    groups = []
    for current_dir, dir_names, file_names in os.walk(input_root):
        dir_names[:] = [
            name for name in dir_names
            if name not in SKIP_IMAGE_DIR_NAMES and not name.startswith(".")
        ]
        current = Path(current_dir)
        records = discover_records_in_dir(current, file_names)
        if records:
            groups.append((current, records))
    return groups


def discover_records_in_dir(current_dir, file_names):
    files_by_name = {name: current_dir / name for name in file_names}
    image_files = [
        current_dir / name
        for name in sorted(file_names)
        if is_original_image_name(name)
    ]

    records = []
    for image_path in image_files:
        stem = image_path.stem
        json_path = find_json_for_image(files_by_name, stem)
        npy_path = files_by_name.get(stem + ".npy")
        if not json_path or not npy_path:
            continue
        records.append({
            "image": image_path,
            "json": json_path,
            "npy": npy_path,
            "stem": stem,
        })
    return records


def is_original_image_name(name):
    path = Path(name)
    if path.suffix.lower() not in IMAGE_EXTS:
        return False
    stem_lower = path.stem.lower()
    return not any(stem_lower.endswith(suffix) for suffix in VIS_SUFFIXES)


def find_json_for_image(files_by_name, stem):
    candidates = [
        stem + "_overheating.json",
        stem + ".json",
    ]
    for name in candidates:
        path = files_by_name.get(name)
        if path:
            return path
    return None


def build_output_folder_name(input_root, source_dir):
    rel = source_dir.relative_to(input_root)
    parts = [
        part for part in rel.parts
        if part not in {"overheating_output"} and not part.startswith(".")
    ]
    if not parts:
        parts = [source_dir.name]
    raw_name = "_".join(parts)
    safe_name = sanitize_folder_name(raw_name)
    if len(safe_name) > 120:
        digest = hashlib.sha1(str(rel).encode("utf-8")).hexdigest()[:8]
        safe_name = safe_name[:111].rstrip("_") + "_" + digest
    return safe_name


def sanitize_folder_name(name):
    cleaned = []
    for char in name:
        if char in {"/", "\\", "\0"}:
            cleaned.append("_")
        else:
            cleaned.append(char)
    return "".join(cleaned).strip() or "adapted_output"


def adapt_record(record, dest_dir, overwrite=False, dry_run=False):
    image_path = record["image"]
    json_path = record["json"]
    npy_path = record["npy"]
    stem = record["stem"]

    dest_image = dest_dir / image_path.name
    dest_npy = dest_dir / npy_path.name
    dest_json = dest_dir / f"{stem}_overheating.json"

    print(f"  - {image_path.name}")
    counters = {"images": 0, "json": 0, "npy": 0, "skipped": 0}
    counters["images"] += copy_file(image_path, dest_image, overwrite, dry_run)
    counters["npy"] += copy_file(npy_path, dest_npy, overwrite, dry_run)

    if dest_json.exists() and not overwrite:
        counters["skipped"] += 1
    else:
        if not dry_run:
            data = load_json(json_path)
            adapted = adapt_json(data, image_path.name)
            write_json(dest_json, adapted)
        counters["json"] += 1

    return counters


def copy_file(src, dest, overwrite=False, dry_run=False):
    if dest.exists() and not overwrite:
        return 0
    if not dry_run:
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest)
    return 1


def load_json(path):
    with open(path, "r", encoding="utf-8") as file:
        return json.load(file)


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as file:
        json.dump(data, file, ensure_ascii=False, indent=2)


def adapt_json(data, image_name):
    if isinstance(data.get("shapes"), list):
        shapes = [adapt_shape(shape) for shape in data.get("shapes", [])]
    elif isinstance(data.get("results"), list):
        shapes = [adapt_result_to_shape(item) for item in data.get("results", [])]
    else:
        shapes = []

    return {
        "image_name": data.get("image_name") or data.get("imagePath") or image_name,
        "shapes": shapes,
    }


def adapt_shape(shape):
    copied = dict(shape)
    if "points" not in copied:
        copied["points"] = normalize_points(
            copied.get("boundary_point") or copied.get("boundary_points") or []
        )
    copied.setdefault("overheating_result", copied.get("defect_level") or copied.get("delta_level") or "")
    return copied


def adapt_result_to_shape(item):
    shape = dict(item)
    points = normalize_points(
        shape.get("points") or shape.get("boundary_point") or shape.get("boundary_points") or []
    )
    shape["points"] = points
    shape.pop("boundary_point", None)
    shape.setdefault("overheating_result", shape.get("result") or shape.get("defect_level") or "")
    return shape


def normalize_points(points):
    normalized = []
    if not isinstance(points, list):
        return normalized
    for point in points:
        if not isinstance(point, (list, tuple)) or len(point) < 2:
            continue
        try:
            normalized.append([int(round(float(point[0]))), int(round(float(point[1])))])
        except (TypeError, ValueError):
            continue
    return normalized


def copy_sidecar_files(source_dir, dest_dir, overwrite=False, dry_run=False):
    count = 0
    for path in sorted(source_dir.iterdir()):
        if path.suffix.lower() not in {".xlsx", ".xls", ".csv"}:
            continue
        count += copy_file(path, dest_dir / path.name, overwrite, dry_run)
    return count


if __name__ == "__main__":
    main()
