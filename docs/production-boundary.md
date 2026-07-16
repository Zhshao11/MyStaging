# Production 冻结边界

当前 production 部署位于服务器：

```text
/data/zsh_peidian/xitong_move/yem/task-layout
```

除非用户明确要求修改 production，否则 staging 工作必须遵守：

1. 不覆盖、移动、清理或格式化 production 源码。
2. 不重启 production Web、API、Cloudflare Tunnel 或 GPU worker。
3. 不修改 production `.env`、`.env.upyun`、SQLite 和任务目录。
4. 不使用 production 的上传目录、对象存储前缀或测试任务。
5. 允许只读检查 production，用于核对 staging 基线和接口行为。
6. staging 变更只有在独立验证后，经过明确指令才允许发布到 production。

本仓库当前基线提取自 2026-07-15 正式运行版本。GitHub 同步属于独立操作，未获明确指令前不执行。
