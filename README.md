# dkz-mcp — DKZ12345 Unified MCP Hub

统一聚合 `dkz12345.com` 六大站点的远程 MCP 网关：`https://mcp.dkz12345.com/mcp`。

## 聚合能力（默认精简布局：71 项操作 → 19 个工具，保留旧名与原独立 MCP 兼容）
默认启用 `MCP_TOOL_LAYOUT=compact`，将 6 站共 71 项底层细粒度操作按站点与读写权限合并为 19 个分组/核心工具（减少 73% 工具列表占用），同时所有旧的细粒度工具名仍作为隐藏别名保持可调用（同样受 scope 与站点白名单校验）；如需恢复原 71 工具平铺列表，可设置 `MCP_TOOL_LAYOUT=legacy`。

- `dkz_hub_status` — 6 站实时连通状态、工具数与底层操作总览
- `nbd_*`（4 工具 / 12 操作）— `nbd_get_context`、`nbd_query`、`nbd_record_moment`、`nbd_follow_up`（隐藏已停用排程的 2 个兼容空壳，保留透传提示词）
- `games_*`（3 工具 / 17 操作）— `games_query`、`games_manage_game`、`games_admin`（保留透传资源与提示词）
- `uf_*`（3 工具 / 13 操作）— `uf_query`、`uf_manage_application`、`uf_manage_comment`
- `clawdrop_*`（3 工具 / 12 操作）— `clawdrop_query`、`clawdrop_manage_file`、`clawdrop_share`
- `plos_*`（2 工具 / 9 操作）— `plos_query`、`plos_manage`
- `algomind_*`（3 工具 / 7 操作）— `algomind_get_context`、`algomind_query`、`algomind_save_draft`

## 鉴权方式
1. **统一 Bearer API 密钥（`dkzmcp_...`）**：支持按权限（`read`/`write`）与站点白名单细粒度授权，适用于 Antigravity、Claude Code、Codex。
2. **OAuth 2.1 + PKCE S256 + CIMD / DCR**：接入 `accounts.dkz12345.com` 统一账号授权，适用于 Claude Web/Desktop/iOS App、ChatGPT 连接器。
