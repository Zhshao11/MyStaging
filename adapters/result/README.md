# 结果适配器

把其他算法组件的输出整理成复核系统可读取的输入格式：

```text
目标根目录/
  子文件夹/
    原图.JPG
    原图.npy
    原图_overheating.json
```

其中 JSON 会被统一成系统使用的 `image_name + shapes` 结构。

## 用法

```bash
cd /path/to/MyStaging
python3 adapters/result/adapt_component_output.py \
  --input /path/to/algorithm-output \
  --output runtime/adapted-review-data
```

默认会复制文件。测试时可以加 `--dry-run` 只看会处理哪些文件：

```bash
python3 adapters/result/adapt_component_output.py \
  --input /path/to/algorithm-output \
  --output runtime/adapted-review-data \
  --dry-run
```

如果输出目录已存在，默认不会覆盖已有文件；加 `--overwrite` 可以覆盖。
