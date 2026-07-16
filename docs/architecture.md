# 系统架构

```mermaid
flowchart LR
  Browser["Vue Web 客户端"] --> API["Express API"]
  API --> Store["SQLite 任务与作业状态"]
  Browser --> ObjectStorage["又拍云临时上传"]
  ObjectStorage --> API
  API --> Queue["GPU 作业队列"]
  Queue --> Overheat["过热识别服务"]
  Queue --> Dedup["图像去重服务"]
  Overheat --> Adapters["输入/结果适配器"]
  Dedup --> Review["人工复核数据"]
  Adapters --> Review
  Review --> Report["Excel 报告生成"]
```

## 应用边界

本仓库负责：

- 浏览器文件夹选择、任务指纹和幂等上传会话。
- `taskId` 级运行上下文、复核状态和报告一致性。
- SQLite 任务持久化和双 GPU 作业调度。
- 对象存储临时上传、服务器导入及生命周期清理。
- 过热识别与去重算法的接口编排，不负责训练和模型管理。

外部系统负责：

- 过热识别推理及模型权重。
- 图像去重推理、LoFTR/FAISS 等算法依赖。
- Cloudflare Tunnel、正式域名和服务器进程守护。

## 当前架构取舍

系统保持模块化单体 API，并将 GPU 算法作为独立服务。该结构适合单服务器交付，避免为简历展示而引入没有实际收益的微服务。后续拆分应优先围绕上传、任务、复核、报告和集成模块整理 `server.cjs`，不改变 production 行为。
