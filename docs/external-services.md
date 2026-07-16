# 外部算法服务

## 过热识别

- 主服务默认地址：`http://127.0.0.1:38065`
- 额外 GPU worker 端口：`OVERHEAT_WORKER_BASE_PORT + GPU 编号`
- API 通过 `OVERHEAT_API_BASE_URL` 配置。
- 输入准备脚本已包含在 `adapters/overheat/`。
- 结果适配脚本已包含在 `adapters/result/`。

## 图像去重

- 主服务默认地址：`http://127.0.0.1:8000`
- 额外 GPU worker 端口：`DEDUP_WORKER_BASE_PORT + GPU 编号`
- API 通过 `DEDUP_API_BASE_URL` 配置。

## staging 约束

- 本机没有 NVIDIA GPU 时，API 仍能启动；GPU 任务会保持排队并显示状态不可用。
- staging 与 production 不应同时使用同一组 GPU，除非两者共享同一个中央调度器。
- 模型权重、训练数据、第三方算法仓库和 Python 虚拟环境不提交到本仓库。
- 接入真实服务前，应先使用测试目录和 staging 专用对象存储前缀验证完整链路。
