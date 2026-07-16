#!/usr/bin/env python3
import argparse
import json
import os
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps


IMAGE_EXTS = {".jpg", ".jpeg", ".png"}
NORMAL_RESULT_VALUES = {"", "正常", "正常设备", "nan", "none", "null", "无字段", "未找到设备"}
FONT_CANDIDATES = [
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument(
        "--image-path",
        default="",
        help="Optional single image path, relative to data-dir or absolute.",
    )
    parser.add_argument(
        "--max-edge",
        type=int,
        default=2560,
        help="Resize display image so the longest edge is at most this value. Use 0 to keep original size.",
    )
    parser.add_argument(
        "--include-normal",
        action="store_true",
        help="Generate a display image even when no abnormal component exists.",
    )
    return parser.parse_args()


def result_relative_path(image_path, data_dir):
    rel = image_path.relative_to(data_dir)
    return rel.with_name(f"{rel.stem}_result_vis.jpg")


def list_source_images(data_dir, image_path=""):
    if image_path:
        candidate = Path(image_path)
        if not candidate.is_absolute():
            candidate = data_dir / candidate
        candidate = Path(os.path.abspath(candidate))
        try:
            candidate.relative_to(data_dir)
        except ValueError:
            return []
        if (
            candidate.is_file()
            and candidate.suffix.lower() in IMAGE_EXTS
            and not candidate.stem.endswith("_result_vis")
        ):
            return [candidate]
        return []

    return sorted(
        path for path in data_dir.rglob("*")
        if path.is_file()
        and path.suffix.lower() in IMAGE_EXTS
        and not path.stem.endswith("_result_vis")
    )


def load_objects(json_path):
    if not json_path.exists():
        return None

    with json_path.open("r", encoding="utf-8") as f:
        data = json.load(f)

    if isinstance(data.get("results"), list):
        return data["results"]
    if isinstance(data.get("shapes"), list):
        return data["shapes"]
    return []


def find_review_json(image_path):
    candidates = [
        image_path.with_name(f"{image_path.stem}_overheating.json"),
        image_path.with_suffix(".json"),
    ]
    for candidate in candidates:
        if candidate.exists():
            return candidate
    return candidates[0]


def normalize_points(raw_points):
    points = []
    for point in raw_points or []:
        if not isinstance(point, (list, tuple)) or len(point) < 2:
            continue
        try:
            points.append((int(round(float(point[0]))), int(round(float(point[1])))))
        except (TypeError, ValueError):
            continue
    return points


def object_points(obj):
    return normalize_points(obj.get("points") or obj.get("boundary_point") or [])


def is_abnormal(obj):
    result = obj.get("overheating_result")
    if result is None:
        result = obj.get("defect_level")
    if result is None:
        result = obj.get("delta_level")
    if result is None:
        result = obj.get("result")

    text = str(result or "").strip()
    return text.lower() not in NORMAL_RESULT_VALUES


def abnormal_objects(objects):
    return [obj for obj in objects if is_abnormal(obj)]


def load_font(size):
    for font_path in FONT_CANDIDATES:
        try:
            return ImageFont.truetype(font_path, size)
        except OSError:
            continue
    return ImageFont.load_default()


def text_size(draw, text, font):
    if hasattr(draw, "textbbox"):
        left, top, right, bottom = draw.textbbox((0, 0), text, font=font)
        return right - left, bottom - top
    return draw.textsize(text, font=font)


def draw_label(draw, xy, text, font, color, image_size):
    padding_x = 7
    padding_y = 4
    text_w, text_h = text_size(draw, text, font)
    x = max(0, min(int(xy[0]), image_size[0] - text_w - padding_x * 2))
    y = max(0, min(int(xy[1]), image_size[1] - text_h - padding_y * 2))
    draw.rectangle(
        [x, y, x + text_w + padding_x * 2, y + text_h + padding_y * 2],
        fill=color,
        outline=(255, 255, 255, 235),
    )
    draw.text((x + padding_x, y + padding_y), text, fill=(255, 255, 255, 255), font=font)


def draw_objects(image, objects):
    width, height = image.size
    line_width = max(3, min(width, height) // 180)
    overlay = Image.new("RGBA", image.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)

    for obj in objects:
        points = object_points(obj)
        if len(points) < 2:
            continue

        stroke = (255, 71, 87, 235)
        fill = (255, 71, 87, 55)

        if len(points) >= 3:
            draw.polygon(points, fill=fill)
        draw.line(points + [points[0]], fill=stroke, width=line_width, joint="curve")

    return Image.alpha_composite(image.convert("RGBA"), overlay).convert("RGB")


def scale_object_points(objects, scale_x, scale_y):
    if abs(scale_x - 1) < 1e-9 and abs(scale_y - 1) < 1e-9:
        return objects

    scaled = []
    for obj in objects:
        item = dict(obj)
        points = object_points(obj)
        if points:
            scaled_points = [
                (int(round(x * scale_x)), int(round(y * scale_y)))
                for x, y in points
            ]
            if obj.get("points"):
                item["points"] = scaled_points
            else:
                item["boundary_point"] = scaled_points
        scaled.append(item)
    return scaled


def resize_for_display(image, objects, max_edge):
    if not max_edge or max_edge <= 0:
        return image, objects

    width, height = image.size
    longest = max(width, height)
    if longest <= max_edge:
        return image, objects

    ratio = max_edge / longest
    new_size = (
        max(1, int(round(width * ratio))),
        max(1, int(round(height * ratio))),
    )
    resized = image.resize(new_size, Image.Resampling.LANCZOS)
    return resized, scale_object_points(objects, new_size[0] / width, new_size[1] / height)


def load_temperature_stats(npy_path):
    try:
        matrix = np.load(npy_path)
    except Exception:
        return None

    if matrix.ndim < 2 or matrix.size == 0:
        return None

    if matrix.ndim > 2:
        matrix = matrix[..., 0]

    max_index = int(np.nanargmax(matrix))
    height, width = matrix.shape[:2]
    y, x = divmod(max_index, width)
    return {
        "width": int(width),
        "height": int(height),
        "max_x": int(x),
        "max_y": int(y),
        "max_temp": float(matrix[y, x]),
    }


def scale_temperature_point(stats, image_size):
    if not stats or not stats.get("width") or not stats.get("height"):
        return None
    image_w, image_h = image_size
    x = round(stats["max_x"] * image_w / stats["width"])
    y = round(stats["max_y"] * image_h / stats["height"])
    return (
        max(0, min(image_w - 1, int(x))),
        max(0, min(image_h - 1, int(y))),
    )


def draw_temperature_marker(image, stats):
    point = scale_temperature_point(stats, image.size)
    if point is None:
        return image

    width, height = image.size
    x, y = point
    radius = max(10, min(width, height) // 42)
    line_width = max(3, radius // 4)
    label_font = load_font(max(15, min(width, height) // 32))
    label = f"MAX {stats['max_temp']:.2f}C"

    overlay = Image.new("RGBA", image.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    outline = (255, 255, 255, 245)
    red = (255, 0, 0, 245)

    for color, extra_width, extra_radius in ((outline, line_width + 3, radius + 2), (red, line_width, radius)):
        draw.line([(x - extra_radius, y), (x + extra_radius, y)], fill=color, width=extra_width)
        draw.line([(x, y - extra_radius), (x, y + extra_radius)], fill=color, width=extra_width)

    label_x = x + radius + 8
    label_y = y - radius - 24
    draw_label(draw, (label_x, label_y), label, label_font, (220, 0, 0, 235), image.size)
    return Image.alpha_composite(image.convert("RGBA"), overlay).convert("RGB")


def should_regenerate(image_path, json_path, npy_path, output_path, script_mtime, max_edge=0):
    if not output_path.exists():
        return True
    output_mtime = output_path.stat().st_mtime
    source_mtime = image_path.stat().st_mtime
    json_mtime = json_path.stat().st_mtime if json_path.exists() else 0
    npy_mtime = npy_path.stat().st_mtime if npy_path.exists() else 0
    if max_edge and max_edge > 0:
        try:
            with Image.open(output_path) as output_image:
                if max(output_image.size) > max_edge:
                    return True
        except Exception:
            return True
    return output_mtime < max(source_mtime, json_mtime, npy_mtime, script_mtime)


def remove_output(output_path):
    if output_path.exists():
        output_path.unlink()
        return 1
    return 0


def remove_orphan_outputs(output_dir, kept_files):
    if not output_dir.exists():
        return 0

    kept = {Path(file_path) for file_path in kept_files}
    removed = 0
    for output_path in output_dir.rglob("*"):
        if (
            output_path.is_file()
            and output_path.suffix.lower() in IMAGE_EXTS
            and output_path.relative_to(output_dir) not in kept
        ):
            output_path.unlink()
            removed += 1

    return removed


def save_visualized_image(image_path, json_path, npy_path, output_path, objects, max_edge):
    output_path.parent.mkdir(parents=True, exist_ok=True)

    with Image.open(image_path) as image:
        image = ImageOps.exif_transpose(image).convert("RGB")
        image, objects = resize_for_display(image, objects, max_edge)
        visualized = draw_objects(image, objects)
        visualized = draw_temperature_marker(visualized, load_temperature_stats(npy_path))
        visualized.save(output_path, "JPEG", quality=92)


def main():
    args = parse_args()
    data_dir = Path(args.data_dir).resolve()
    output_dir = Path(args.output_dir).resolve()
    script_mtime = Path(__file__).stat().st_mtime

    generated = 0
    skipped = 0
    missing_json = 0
    missing_npy = 0
    no_abnormal = 0
    removed = 0
    failed = 0
    files = []

    for image_path in list_source_images(data_dir, args.image_path):
        json_path = find_review_json(image_path)
        npy_path = image_path.with_suffix(".npy")
        output_path = output_dir / result_relative_path(image_path, data_dir)

        if not npy_path.exists():
            missing_npy += 1
            removed += remove_output(output_path)
            continue

        objects = load_objects(json_path)
        if objects is None:
            missing_json += 1
            removed += remove_output(output_path)
            continue

        objects = abnormal_objects(objects)
        if not objects and not args.include_normal:
            no_abnormal += 1
            removed += remove_output(output_path)
            continue

        if should_regenerate(image_path, json_path, npy_path, output_path, script_mtime, args.max_edge):
            try:
                save_visualized_image(image_path, json_path, npy_path, output_path, objects, args.max_edge)
                generated += 1
            except Exception as exc:
                failed += 1
                print(f"Failed to render {image_path}: {exc}", flush=True)
                continue
        else:
            skipped += 1

        files.append(str(output_path.relative_to(output_dir)).replace("\\", "/"))

    if not args.image_path:
        removed += remove_orphan_outputs(output_dir, files)

    print(json.dumps({
        "ok": failed == 0,
        "dataDir": str(data_dir),
        "outputDir": str(output_dir),
        "files": len(files),
        "generated": generated,
        "skipped": skipped,
        "missingJson": missing_json,
        "missingNpy": missing_npy,
        "noAbnormal": no_abnormal,
        "removed": removed,
        "failed": failed,
        "relativeFiles": files,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
