#!/usr/bin/env python3
import argparse
import json
import os
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime
from pathlib import Path

from openpyxl import Workbook, load_workbook
from openpyxl.comments import Comment
from openpyxl.drawing.image import Image as ExcelImage
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from PIL import Image, ImageDraw, ImageFont


DEDUP_DIR_NAME = "设备编号汇总最终结果_添加过热"
REVIEW_STATUS_FILE = "review_status.json"
IMAGE_EXTS = [".jpg", ".jpeg", ".png", ".bmp", ".webp", ".tif", ".tiff", ".JPG", ".JPEG", ".PNG"]
NORMAL_VALUES = {"", "正常", "无缺陷", "无异常", "normal", "none", "ok", "pass"}
ACCEPTED_OVERHEAT_REVIEWS = {"正确", "完全正确"}
EXCLUDED_BY_REVIEW_MESSAGE = "该部件已被人工复核为非过热部件"
LEVEL_HEADERS = ["异常", "一般", "严重", "紧急", "其他"]
MAX_THUMB_WIDTH = 260
MAX_THUMB_HEIGHT = 205
CAPTION_HEIGHT = 38


def parse_args():
    parser = argparse.ArgumentParser(description="Generate defect report xlsx with highlighted component images.")
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--template", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--asset-dir", required=True)
    parser.add_argument("--allow-incomplete-review", action="store_true")
    return parser.parse_args()


def normalize_text(value):
    return str(value or "").strip()


def normalize_level(value):
    text = normalize_text(value)
    lower = text.lower()
    if lower in NORMAL_VALUES or text in NORMAL_VALUES:
        return ""
    if "危急" in text or "危机" in text or "紧急" in text:
        return "紧急"
    if "严重" in text:
        return "严重"
    if "一般" in text:
        return "一般"
    if "异常" in text:
        return "异常"
    return "其他"


def is_abnormal(value):
    return normalize_level(value) != ""


def normalize_relative_path(value):
    return normalize_text(value).replace("\\", "/").lstrip("./")


def is_accepted_overheat_review(value):
    return normalize_text(value) in ACCEPTED_OVERHEAT_REVIEWS


def normalize_dedup_choice(value, fallback=""):
    text = normalize_text(value).lower()
    if text in {"是", "yes", "true", "1", "重复"}:
        return "是"
    if text in {"否", "no", "false", "0", "不重复"}:
        return "否"
    return fallback


def read_review_status(data_dir):
    status_path = data_dir / REVIEW_STATUS_FILE
    if not status_path.exists():
        return {}

    try:
        payload = json.loads(status_path.read_text(encoding="utf-8"))
    except Exception:
        return {}

    statuses = {}
    for raw_key, raw_item in (payload.get("items") or {}).items():
        item = raw_item if isinstance(raw_item, dict) else {}
        image_path = normalize_relative_path(item.get("imagePath"))
        shape_id = normalize_text(item.get("shapeId"))
        if (not image_path or shape_id == "") and "::" in raw_key:
            fallback_path, fallback_id = raw_key.rsplit("::", 1)
            image_path = image_path or normalize_relative_path(fallback_path)
            shape_id = shape_id or normalize_text(fallback_id)
        if image_path and shape_id != "":
            statuses[(image_path, shape_id)] = item
    return statuses


def normalize_excel_image_name(value):
    text = normalize_text(value)
    if not text:
        return ""
    name = Path(text).name
    name = re.sub(r"\.(jpe?g|png|bmp|webp|tiff?)$", "", name, flags=re.I)
    return name


def to_overheating_key(base_name):
    base = normalize_excel_image_name(base_name)
    if not base:
        return ""
    return base if base.lower().endswith("_overheating") else f"{base}_overheating"


def sort_key_text(text):
    parts = re.split(r"(\d+)", normalize_text(text))
    return [int(p) if p.isdigit() else p for p in parts]


class UnionFind:
    def __init__(self):
        self.parent = {}

    def add(self, item):
        if item and item not in self.parent:
            self.parent[item] = item

    def find(self, item):
        self.add(item)
        parent = self.parent[item]
        if parent != item:
            self.parent[item] = self.find(parent)
        return self.parent[item]

    def union(self, a, b):
        if not a or not b:
            return
        root_a = self.find(a)
        root_b = self.find(b)
        if root_a == root_b:
            return
        self.parent[root_b] = root_a

    def groups(self):
        grouped = defaultdict(set)
        for item in list(self.parent):
            grouped[self.find(item)].add(item)
        return grouped


def get_objects(data):
    for key in ("shapes", "results", "objects"):
        value = data.get(key)
        if isinstance(value, list):
            return value
    return []


def component_id(shape, index):
    for key in ("number", "设备ID", "device_id", "object_id", "id"):
        value = normalize_text(shape.get(key))
        if value:
            return value
    label = normalize_text(shape.get("label")) or "部件"
    return f"{label}{index + 1}"


def locate_image(json_path, data):
    folder = json_path.parent
    image_name = normalize_text(data.get("image_name"))
    candidates = []

    if image_name:
        candidates.append(folder / image_name)
        candidates.append(folder / Path(image_name).name)

    stem = json_path.stem
    base = re.sub(r"_overheating$", "", stem, flags=re.I)
    for ext in IMAGE_EXTS:
        candidates.append(folder / f"{base}{ext}")

    for candidate in candidates:
        if candidate.exists() and candidate.is_file():
            return candidate

    lower_targets = {candidate.name.lower() for candidate in candidates}
    for file_path in folder.iterdir():
        if file_path.is_file() and file_path.name.lower() in lower_targets:
            return file_path
    return None


def load_components(data_dir, review_statuses, allow_incomplete_review=False):
    components = {}
    defects = {}
    stats_by_level = Counter()
    stats_by_type = Counter()

    for json_path in sorted(data_dir.rglob("*.json"), key=lambda p: str(p)):
        if any(part == DEDUP_DIR_NAME or part == "reports" or part.startswith("report_assets") for part in json_path.parts):
            continue
        try:
            data = json.loads(json_path.read_text(encoding="utf-8"))
        except Exception:
            continue

        objects = get_objects(data)
        if not objects:
            continue

        image_path = locate_image(json_path, data)
        file_key = to_overheating_key(json_path.stem)
        image_name = normalize_text(data.get("image_name")) or (image_path.name if image_path else re.sub(r"_overheating$", "", json_path.stem, flags=re.I))
        folder_rel = str(json_path.parent.relative_to(data_dir)).replace(os.sep, "/")
        if image_path:
            try:
                review_image_path = normalize_relative_path(image_path.relative_to(data_dir))
            except ValueError:
                review_image_path = normalize_relative_path(f"{folder_rel}/{image_name}")
        else:
            review_image_path = normalize_relative_path(f"{folder_rel}/{image_name}")

        for index, shape in enumerate(objects):
            comp_id = component_id(shape, index)
            result = normalize_text(
                shape.get("defect_level") if shape.get("manual_missed") else (
                    shape.get("overheating_result") or shape.get("defect_level") or shape.get("delta_level")
                )
            )
            level = normalize_level(result)
            label = normalize_text(shape.get("label")) or re.sub(r"\d+$", "", comp_id) or "部件"
            key = (file_key, comp_id)
            review_status = review_statuses.get((review_image_path, str(index)), {})
            reviewed = bool(review_status.get("reviewed"))
            human_review = normalize_text(review_status.get("humanReview"))
            algorithm_defect = bool(level)
            review_accepted = reviewed and is_accepted_overheat_review(human_review)
            report_included = algorithm_defect and (
                review_accepted or (allow_incomplete_review and not reviewed)
            )
            record = {
                "key": key,
                "file_key": file_key,
                "component_id": comp_id,
                "label": label,
                "level": level,
                "raw_result": result,
                "shape": shape,
                "json_path": json_path,
                "image_path": image_path,
                "image_name": image_name,
                "folder_rel": folder_rel,
                "review_image_path": review_image_path,
                "shape_index": index,
                "reviewed": reviewed,
                "human_review": human_review,
                "algorithm_defect": algorithm_defect,
                "report_included": report_included,
                "order": len(components),
            }
            components[key] = record
            if report_included:
                defects[key] = record
                stats_by_level[level] += 1
                stats_by_type[label] += 1

    return components, defects, stats_by_level, stats_by_type


def read_dedup_rows(data_dir):
    rows = []
    for excel_path in sorted(data_dir.rglob(f"{DEDUP_DIR_NAME}/*.xlsx"), key=lambda p: str(p)):
        if excel_path.name.startswith("~$"):
            continue
        try:
            workbook = load_workbook(excel_path, data_only=True, read_only=True)
            worksheet = workbook[workbook.sheetnames[0]]
            headers = [normalize_text(cell.value) for cell in next(worksheet.iter_rows(min_row=1, max_row=1))]
            for row in worksheet.iter_rows(min_row=2, values_only=True):
                item = {headers[index]: row[index] if index < len(row) else "" for index in range(len(headers))}
                item["_excel_path"] = str(excel_path)
                rows.append(item)
        except Exception:
            continue
    return rows


def build_dedup_groups(dedup_rows):
    uf = UnionFind()
    for row in dedup_rows:
        result = row.get("过热结果")
        if not is_abnormal(result):
            continue
        reviewed_choice = normalize_dedup_choice(row.get("人工复核是否重复"))
        duplicate_choice = reviewed_choice or normalize_dedup_choice(row.get("是否为重复部件"), "是")
        file_key = to_overheating_key(row.get("文件名"))
        component = normalize_text(row.get("设备ID"))
        source_key = to_overheating_key(row.get("来源图片"))
        source_component = normalize_text(row.get("设备去重后ID(匹配点数最多)"))
        if not file_key or not component:
            continue
        current = (file_key, component)
        uf.add(current)
        if duplicate_choice == "是" and source_key and source_component:
            uf.union(current, (source_key, source_component))
    return uf.groups()


def build_detail_groups(components, defects, dedup_groups):
    node_to_root = {}
    for root, nodes in dedup_groups.items():
        for node in nodes:
            node_to_root[node] = root

    grouped = {}
    for key, defect in defects.items():
        root = node_to_root.get(key, key)
        if root not in grouped:
            grouped[root] = {"accepted": set(), "excluded": set()}
        grouped[root]["accepted"].add(key)

        for node in dedup_groups.get(root, set()):
            record = components.get(node)
            if not record:
                continue
            if record["report_included"]:
                grouped[root]["accepted"].add(node)
            elif record["algorithm_defect"] and record["reviewed"]:
                grouped[root]["excluded"].add(node)

    detail_groups = []
    for root, group_keys in grouped.items():
        records = [components[key] for key in group_keys["accepted"] if key in components]
        if not records:
            continue
        records.sort(key=lambda item: (item["order"], sort_key_text(item["component_id"])))
        excluded_records = [
            components[key]
            for key in group_keys["excluded"]
            if key in components and key not in group_keys["accepted"]
        ]
        excluded_records.sort(key=lambda item: (item["order"], sort_key_text(item["component_id"])))
        slots = [
            *[{"record": record, "excluded": False} for record in records],
            *[{"record": record, "excluded": True} for record in excluded_records],
        ]
        slots.sort(key=lambda item: (item["record"]["order"], sort_key_text(item["record"]["component_id"])))
        representative = records[0]
        detail_groups.append({
            "root": root,
            "representative": representative,
            "records": records,
            "excluded_records": excluded_records,
            "slots": slots,
        })

    detail_groups.sort(key=lambda group: group["representative"]["order"])
    return detail_groups


def extract_points(shape):
    for key in ("points", "boundary_point", "boundary_points", "change_points"):
        value = shape.get(key)
        if isinstance(value, list) and value:
            points = []
            for point in value:
                if isinstance(point, (list, tuple)) and len(point) >= 2:
                    try:
                        points.append((float(point[0]), float(point[1])))
                    except Exception:
                        continue
            if points:
                return points
    return []


def bbox_from_points(points, width, height):
    if not points:
        return 0, 0, width, height
    xs = [max(0, min(width - 1, p[0])) for p in points]
    ys = [max(0, min(height - 1, p[1])) for p in points]
    return min(xs), min(ys), max(xs), max(ys)


def load_caption_font(size=16):
    candidates = [
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.otf",
        "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
        "/usr/share/fonts/truetype/arphic/uming.ttc",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    ]
    for candidate in candidates:
        if Path(candidate).exists():
            try:
                return ImageFont.truetype(candidate, size)
            except Exception:
                continue
    return ImageFont.load_default()


def fit_caption(text, font, max_width):
    text = normalize_text(text)
    if not text:
        return ""
    probe = Image.new("RGB", (1, 1), (255, 255, 255))
    draw = ImageDraw.Draw(probe)
    if draw.textbbox((0, 0), text, font=font)[2] <= max_width:
        return text

    ellipsis = "..."
    result = text
    while result:
        result = result[:-1]
        candidate = f"{result}{ellipsis}"
        if draw.textbbox((0, 0), candidate, font=font)[2] <= max_width:
            return candidate
    return ellipsis


def make_highlight_image(record, asset_dir, index):
    image_path = record.get("image_path")
    if not image_path or not Path(image_path).exists():
        return None

    asset_dir.mkdir(parents=True, exist_ok=True)
    output_path = asset_dir / f"highlight_{index:04d}.png"

    with Image.open(image_path) as source:
        image = source.convert("RGB")

    width, height = image.size
    points = extract_points(record["shape"])
    box = bbox_from_points(points, width, height)

    rgba = image.convert("RGBA")
    overlay = Image.new("RGBA", rgba.size, (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)
    int_points = [(int(x), int(y)) for x, y in points]
    if len(int_points) >= 3:
        try:
            line_width = max(5, int(max(width, height) * 0.008))
            draw.polygon(int_points, fill=(0, 255, 80, 80))
            draw.line(int_points + [int_points[0]], fill=(255, 255, 0, 255), width=line_width)
        except Exception:
            pass
    x0, y0, x1, y1 = [int(v) for v in box]
    rect_width = max(6, int(max(width, height) * 0.01))
    draw.rectangle([x0, y0, x1, y1], outline=(0, 255, 0, 255), width=rect_width)
    draw.rectangle(
        [max(0, x0 - rect_width), max(0, y0 - rect_width), min(width - 1, x1 + rect_width), min(height - 1, y1 + rect_width)],
        outline=(255, 255, 0, 255),
        width=max(3, rect_width // 2)
    )
    highlighted = Image.alpha_composite(rgba, overlay).convert("RGB")

    whole_image = highlighted.copy()
    image_area_height = MAX_THUMB_HEIGHT - CAPTION_HEIGHT
    whole_image.thumbnail((MAX_THUMB_WIDTH, image_area_height), Image.LANCZOS)
    canvas = Image.new("RGB", (MAX_THUMB_WIDTH, MAX_THUMB_HEIGHT), (255, 255, 255))
    draw = ImageDraw.Draw(canvas)
    draw.rectangle([0, 0, MAX_THUMB_WIDTH, CAPTION_HEIGHT - 1], fill=(242, 247, 255), outline=(190, 208, 235))
    font = load_caption_font(15)
    caption = fit_caption(f"{record['image_name']}  |  {record['component_id']}", font, MAX_THUMB_WIDTH - 12)
    draw.text((6, 9), caption, fill=(22, 64, 128), font=font)

    offset = ((MAX_THUMB_WIDTH - whole_image.width) // 2, CAPTION_HEIGHT + (image_area_height - whole_image.height) // 2)
    canvas.paste(whole_image, offset)
    canvas.save(output_path)
    return output_path


def remove_existing_images(worksheet):
    if hasattr(worksheet, "_images"):
        worksheet._images = []


def write_report(template_path, output_path, asset_dir, data_dir, stats_by_level, stats_by_type, detail_groups):
    if template_path.exists():
        workbook = load_workbook(template_path)
        worksheet = workbook[workbook.sheetnames[0]]
        worksheet.title = "缺陷报告"
        remove_existing_images(worksheet)
        if worksheet.max_row:
            worksheet.delete_rows(1, worksheet.max_row)
    else:
        workbook = Workbook()
        worksheet = workbook.active
        worksheet.title = "缺陷报告"

    total = sum(stats_by_level.values())
    max_image_count = max([len(group["slots"]) for group in detail_groups] + [1])
    detail_header_row = 6
    first_detail_row = detail_header_row + 1

    headers = ["缺陷部件统计", *LEVEL_HEADERS, "合计"]
    values = ["数量", *[stats_by_level.get(level, 0) for level in LEVEL_HEADERS], total]
    for col, value in enumerate(headers, 1):
        worksheet.cell(1, col).value = value
    for col, value in enumerate(values, 1):
        worksheet.cell(2, col).value = value

    worksheet.cell(3, 1).value = "部件类型统计"
    worksheet.cell(3, 2).value = "；".join(f"{name}: {count}" for name, count in stats_by_type.most_common()) or "无"
    worksheet.cell(4, 1).value = "任务文件夹"
    worksheet.cell(4, 2).value = str(data_dir)
    worksheet.cell(4, 4).value = "生成时间"
    worksheet.cell(4, 5).value = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    worksheet.cell(detail_header_row, 1).value = "缺陷部件详情"
    for index in range(max_image_count):
        worksheet.cell(detail_header_row, index + 2).value = "缺陷部件图" if index == 0 else f"重复图{index}"

    thin = Side(style="thin", color="D9E2F3")
    header_fill = PatternFill("solid", fgColor="D9EAF7")
    stat_fill = PatternFill("solid", fgColor="F7FBFF")
    detail_fill = PatternFill("solid", fgColor="E2F0D9")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)

    max_col = max(max_image_count + 1, len(headers))
    for row in range(1, first_detail_row + len(detail_groups) + 1):
        for col in range(1, max_col + 1):
            cell = worksheet.cell(row, col)
            cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
            cell.border = border
    for col in range(1, max_col + 1):
        worksheet.cell(1, col).fill = header_fill
        worksheet.cell(1, col).font = Font(bold=True)
        worksheet.cell(detail_header_row, col).fill = detail_fill
        worksheet.cell(detail_header_row, col).font = Font(bold=True)
    for col in range(1, len(headers) + 1):
        worksheet.cell(2, col).fill = stat_fill

    worksheet.column_dimensions["A"].width = 38
    for col in range(2, max_col + 1):
        worksheet.column_dimensions[worksheet.cell(1, col).column_letter].width = 38
    worksheet.row_dimensions[1].height = 28
    worksheet.row_dimensions[2].height = 28
    worksheet.row_dimensions[3].height = 32
    worksheet.row_dimensions[4].height = 32
    worksheet.row_dimensions[detail_header_row].height = 28

    image_index = 0
    for row_offset, group in enumerate(detail_groups):
        row = first_detail_row + row_offset
        records = group["records"]
        excluded_records = group["excluded_records"]
        representative = group["representative"]
        duplicate_count = max(len(records) - 1, 0)
        worksheet.row_dimensions[row].height = 158
        worksheet.cell(row, 1).value = (
            f"{representative['component_id']}\n"
            f"类型：{representative['label']}\n"
            f"等级：{representative['level'] or representative['raw_result']}\n"
            f"图片：{representative['image_name']}\n"
            f"重复部件数：{duplicate_count}\n"
            f"人工剔除图数：{len(excluded_records)}"
        )
        worksheet.cell(row, 1).comment = Comment(
            f"JSON: {representative['json_path']}\n"
            f"文件键: {representative['file_key']}",
            "Codex"
        )

        for col_offset, slot in enumerate(group["slots"]):
            record = slot["record"]
            col = 2 + col_offset
            cell = worksheet.cell(row, col)
            if slot["excluded"]:
                cell.value = EXCLUDED_BY_REVIEW_MESSAGE
                cell.font = Font(color="C00000", bold=True, size=12)
                cell.fill = PatternFill("solid", fgColor="FFF2F0")
                cell.comment = Comment(
                    f"部件: {record['component_id']}\n"
                    f"图片: {record['image_name']}\n"
                    f"人工复核: {record['human_review']}\n"
                    f"JSON: {record['json_path']}",
                    "Codex"
                )
                continue

            cell.value = f"{record['component_id']}\n{record['image_name']}"
            cell.comment = Comment(
                f"类型: {record['label']}\n等级: {record['level'] or record['raw_result']}\nJSON: {record['json_path']}",
                "Codex"
            )
            image_index += 1
            highlight_path = make_highlight_image(record, asset_dir, image_index)
            if highlight_path:
                image = ExcelImage(str(highlight_path))
                image.width = MAX_THUMB_WIDTH
                image.height = MAX_THUMB_HEIGHT
                worksheet.add_image(image, cell.coordinate)
            else:
                cell.value = f"{record['component_id']}\n图片缺失"

    worksheet.freeze_panes = f"A{first_detail_row}"
    worksheet.auto_filter.ref = f"A{detail_header_row}:{worksheet.cell(detail_header_row, max_col).coordinate}"
    output_path.parent.mkdir(parents=True, exist_ok=True)
    workbook.save(output_path)


def main():
    args = parse_args()
    data_dir = Path(args.data_dir).resolve()
    template_path = Path(args.template).resolve()
    output_path = Path(args.output).resolve()
    asset_dir = Path(args.asset_dir).resolve()

    if not data_dir.exists():
        raise FileNotFoundError(f"复核数据目录不存在: {data_dir}")

    review_statuses = read_review_status(data_dir)
    components, defects, stats_by_level, stats_by_type = load_components(
        data_dir,
        review_statuses,
        allow_incomplete_review=args.allow_incomplete_review,
    )
    dedup_rows = read_dedup_rows(data_dir)
    dedup_groups = build_dedup_groups(dedup_rows)
    detail_groups = build_detail_groups(components, defects, dedup_groups)
    write_report(template_path, output_path, asset_dir, data_dir, stats_by_level, stats_by_type, detail_groups)

    print(json.dumps({
        "ok": True,
        "output": str(output_path),
        "assetDir": str(asset_dir),
        "defectCount": len(defects),
        "detailRowCount": len(detail_groups),
        "dedupRowCount": len(dedup_rows),
        "reviewStatusCount": len(review_statuses),
        "allowIncompleteReview": args.allow_incomplete_review,
        "excludedByReviewCount": sum(len(group["excluded_records"]) for group in detail_groups),
        "levelStats": {level: stats_by_level.get(level, 0) for level in LEVEL_HEADERS},
        "typeStats": dict(stats_by_type),
    }, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(json.dumps({
            "ok": False,
            "error": str(exc),
        }, ensure_ascii=False))
        sys.exit(1)
