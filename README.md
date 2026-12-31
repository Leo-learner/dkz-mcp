# dkz-mcp — DKZ12345 Unified MCP Hub

统一聚合 `dkz12345.com` 六大站点的远程 MCP 网关：`https://mcp.dkz12345.com/mcp`。

## 聚合能力（统一前缀，保留各站原独立 MCP 兼容）
- `dkz_hub_status` — 6 站实时连通状态与工具总览
- `nbd_*` — 透传 NBD 全部工具与提示词（情绪记录、补记、回看、规律洞察）
- `games_*` — 透传 Game Hub 全部运营工具、资源与提示词（游戏发布、备份、玩家、日志）
- `uf_*` — Unfortunately 全部 13 项工具（投递增删改查、统计、导出、留言回复）
- `clawdrop_*` — ClawDrop 全部 12 项工具（文件列表、文本读写、上传、重命名、一键快传分享、旧文件清理）
- `plos_*` — PLOS 全部 9 项工具（今日计划、精力排程、灵活休息、晚间汇报、月度目标与导出）
- `algomind_*` — AlgoMind 全部 7 项工具（上下文、模型目录、查询检索、草稿创建/更新、使用记录）

## 鉴权方式
1. **统一 Bearer API 密钥（`dkzmcp_...`）**：支持按权限（`read`/`write`）与站点白名单细粒度授权，适用于 Antigravity、Claude Code、Codex。
2. **OAuth 2.1 + PKCE S256 + CIMD / DCR**：接入 `accounts.dkz12345.com` 统一账号授权，适用于 Claude Web/Desktop/iOS App、ChatGPT 连接器。
