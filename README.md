# 配电设备红外图像智能复核平台

这是从已验收 production 系统提取的干净 staging 源码基线。仓库包含 Web、API、任务隔离、上传桥接、GPU 队列、复核、可视化、报告生成和数据适配代码，不包含业务数据、访问密钥、模型权重或 GPU 算法仓库。

## 环境边界

- production 保持冻结，除非明确要求修改 production。
- staging 默认使用 API `3002`、前端 `5174` 和本地 `runtime/` 数据目录。
- staging 不得连接 production 的 SQLite、上传目录、又拍云对象前缀或 GPU 调度器。
- GitHub 仓库暂未连接，后续按明确指令同步到 `Zhshao11/MyStaging`。

详细边界见 [docs/production-boundary.md](docs/production-boundary.md)。

## 运行要求

- Node.js 22 或更高版本（后端使用 `node:sqlite`）
- npm 10 或更高版本
- Python 3.9 或更高版本（production 当前使用 3.10）
- 可选：`cwebp`，用于生成 WebP 缩略图
- 可选：NVIDIA GPU 与外部算法服务，用于真实过热识别和图像去重

## 本地启动

```bash
cp .env.example .env
npm ci
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
npm run verify
npm run build
npm run dev
```

启动后访问：

- Web：`http://127.0.0.1:5174`
- API 健康检查：`http://127.0.0.1:3002/api/health`

`npm run dev` 同时管理 Web 与 API，日志写入 `runtime/logs/`。脚本不会自动终止占用端口的其他进程。

## 外部算法服务

应用本身可以独立安装、构建和启动。真实过热识别与图像去重依赖独立 GPU 服务：

- 过热识别：`OVERHEAT_API_BASE_URL`
- 图像去重：`DEDUP_API_BASE_URL`
- 多 GPU 设备：`GPU_QUEUE_DEVICES`

算法仓库和模型权重体积大、部署环境专用，不纳入本仓库。接口和部署约束见 [docs/external-services.md](docs/external-services.md)。

## 源码结构

```text
src/                    Vue 前端与复核界面
server.cjs              Express API 与业务编排
lib/                    任务存储、GPU 队列、R2/又拍云集成
adapters/               过热输入与识别结果适配器
reporting/              Excel 报告生成
result-visualization/    算法结果可视化
assets/report-templates  报告模板
scripts/                运维与源码完整性检查脚本
runtime/                本地运行数据（Git 忽略）
```

系统关系见 [docs/architecture.md](docs/architecture.md)。

## 安全说明

- `.env`、`.env.upyun`、SQLite、缓存、上传文件和识别结果禁止提交。
- `.env.example` 只提供无密钥示例。
- 上传服务密码必须放在 `.env.upyun`，对象前缀应使用 staging 专用值。
- 对外部署前还需要增加正式身份认证和组织级数据权限；浏览器客户端 ID 只用于任务隔离，不是安全凭证。
