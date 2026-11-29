# Multica ↔ Muse Unified Bridge

基于 **Cloudflare Workers Free Plan**（Hono + 单例 SQLite Durable Object `Inbox`）构建的 **Meta Muse ↔ Multica** 双向最小权限 MCP 网关，扩展自 [`Code-Hex/MuseKnock`](https://github.com/Code-Hex/MuseKnock) 基线。该网关在单套无服务器部署中隔离承载 Muse 主动查询/委托建单（`/mcp/multica`）、Multica 关键节点/每日简报推送（`/mcp/muse`）与人工运维管理（`/admin/*`）。

[系统架构与核心能力](#一当前架构与核心能力概览对齐-main) · [跨系统关联组件清单](#二跨系统关联组件清单coupled-components) · [Muse 侧协作规范参考摘要](#三脱敏版muse-侧协作与-markdown-简报展示规范参考摘要) · [变更联动检查清单](#四变更联动检查清单change-impact-checklist) · [部署与运维指南](BRIDGE_SETUP.md)

---

## 一、当前架构与核心能力概览（对齐 `main`）

### 系统关联拓扑

```mermaid
flowchart LR
    subgraph muse["Muse 侧"]
        agent["Muse Personal Agent<br/>(Custom Connector)"]
        chat["专用 Ops Side Chat<br/>(如 Multica Ops)"]
    end

    subgraph cf["Cloudflare Worker (multica-muse-bridge)"]
        mcp_mc["POST /mcp/multica<br/>(Muse → Multica)"]
        mcp_ms["POST /mcp/muse<br/>(Multica → Muse)"]
        admin["GET/POST /admin/*<br/>(人工运维接口)"]
        do["SQLite Durable Object (Inbox)<br/>7 天幂等去重 · 滑动窗口限流<br/>24h 滚动窗口熔断器"]
    end

    subgraph multica["Multica 工作区侧"]
        api["Multica REST API"]
        ws_mcp["Workspace MCP: muse-bridge<br/>(Mika / Lead / Runner 授权;<br/>Engineer 显式禁止)"]
        skills["delivery-brief Skill &<br/>每日工作简报 Autopilot"]
    end

    op["人工运维浏览器"]

    agent -->|Bearer MCP| mcp_mc
    mcp_mc -->|写幂等/限流守卫| do
    mcp_mc -->|REST API| api
    ws_mcp -->|Bearer MCP| mcp_ms
    skills -.->|单点推送 / 定时简报| ws_mcp
    mcp_ms -->|入队 / 去重 / 熔断| do
    do -->|Muse Gadget Link| chat
    op -->|Bearer ADMIN_RECOVERY_TOKEN| admin
    admin -->|状态查看 / 配对 / 手动 rearm| do
```

### 核心路由与工具清单

| 路由 | 调用方 | 鉴权 Secret | 核心能力（对齐 `main`） |
| --- | --- | --- | --- |
| `GET /health` | 公开探活 | 无 | 返回 `{ ok: true, service: "multica-muse-bridge" }` |
| `POST /mcp/multica` | Muse Custom Connector | `MCP_MUSE_TO_MULTICA_TOKEN` | **5 个只读工具 + 2 个受控写工具**（Streamable HTTP） |
| `POST /mcp/muse` | Multica Workspace MCP (`muse-bridge`) | `MCP_MULTICA_TO_MUSE_TOKEN` | **3 个工具**：结构化推送、健康检查与投递状态查询 |
| `GET/POST /admin/*` | 仅限人工运维 | `ADMIN_RECOVERY_TOKEN` | `GET /admin/status`、`POST /admin/breaker/rearm`、`POST /admin/setup-link`、`POST /admin/settings-link` |
| `POST /mcp` | 遗留 MuseKnock 管理/只读客户端 | `MCP_ADMIN_TOKEN` / `MCP_TOKEN` / `MCP_RECOVERY_TOKEN` | 保留上游 MuseKnock 管理、只读查询与恢复工具 |

#### `/mcp/multica` 白名单工具（7 个）

- **只读类（5 个）**
  - `list_issues`：按状态、项目、优先级、指派人或关键词检索 Issue 列表，有界分页（单页最多 30 条）。
  - `get_issue`：按 UUID 或单号读取单张 Issue 的有界详情，包含关联 PR 元数据与最近评论线程摘要。
  - `list_unread_inbox`：拉取未读 Multica Inbox 通知，用于识别待验收（`in_review`）、阻塞（`blocked`）及 `@` 提及。
  - `list_workspace_catalog`：查询活跃项目、Agent 与 Squad 元数据（**已对齐 `main`：项目名优先读取 `title` 并保留 `name` fallback**，自动剥离密钥、环境变量与 Prompt）。
  - `check_execution_readiness`：只读探活本地 Runtime 心跳与目标 Agent/Squad 空闲状态，绝不暴露写管理能力。
- **受控写类（2 个）**
  - `create_issue`：创建结构化 Issue（**默认 `status: "backlog"`**，仅当 Owner 明确要求立即执行时可传 `status: "todo"`）。
  - `add_issue_comment`：向已有 Issue 或指定评论线程追加评论。
  - 两个写工具均受 Durable Object 写守卫保护：显式 `idempotency_key` 去重缓存 **24 小时**，自动载荷哈希去重缓存 **5 分钟**，并执行 **10 次/分钟**写限流。

#### `/mcp/muse` 白名单工具（3 个）

- `notify_muse_sidechat`：向已绑定的专用 Ops Side Chat 投递结构化事件（`event_type`: `needs_signoff` | `blocked_question` | `digest`，载荷 schema `multica.muse.notification.v1`）。
  - 严格字段白名单与长度硬截断：`title` ≤ 120 字符、`summary` ≤ 1000 字符、`action_needed` ≤ 400 字符，`pr_url` 仅允许公网 `https://` URL，强制附带 `no_callback_required` 与 `approval_policy: "human_confirmation_required"`。
- `check_muse_bridge_health`：只读查询 Gadget 配对状态、Side Chat 绑定状态、近 1 分钟 Multica 入站计数与熔断器状态。
- `get_muse_delivery_status`：只读查询指定 `delivery_id` 的投递状态（`queued` / `sending` / `sent` / `suppressed` / `expired` / `unknown`）。

### 关键安全与稳定性防线

- **DO 7 天幂等去重**：`Inbox` Durable Object 按 `source + key` 保存 7 天投递历史，防止相同 `idempotency_key` 或载荷重复推送。
- **滑动窗口限流**：`/mcp/muse` 入站限流 **10 次/分钟**、出站投递 **3 次/分钟**；`/mcp/multica` 受控写操作限流 **10 次/分钟**。
- **24 小时滚动窗口熔断器**：`wrangler.jsonc` 默认启用 `{"enabled":true,"maxAttempts":100,"maxAttemptsPerSource":50,"windowSeconds":86400,"suppressReturns":true}`。
  - 窗口在首条投递尝试时懒启动（`windowStartedAt`），满 `86400` 秒且无在途 `'sending'` 投递后自动重置预算并递增 `generation`。
  - 传入 `parent_delivery_id` 时自动拦截互踢回环（`loop_return`）；紧急情况下也可由人工查询 `/admin/status` 后调用 `POST /admin/breaker/rearm`（校验 `expected_generation`）立即恢复。
- **凭据角色隔离与 Fail-Closed**：所有 Bearer Token 及 `MULTICA_PAT` 必须相互独立；任意两个角色 Token 冲突时，受保护路由一律返回 `503` 拒绝服务；`CREDENTIAL_ENCRYPTION_KEY` 禁止与其他绑定变量复用。
- **高危能力硬拦截**：严禁通过 MCP 暴露 `issue delete`、Agent `env`/密钥读写、Agent/Squad/Autopilot/Runtime 变更、PR 合并或熔断器 `rearm`。
- **Free Plan 节能策略**：`wrangler.jsonc` 刻意禁用了每 5 分钟轮询 Cron（避免每日 288 次无谓 DO 唤醒），仅靠 DO Alarm 驱动按需投递。

---

## 二、跨系统关联组件清单（Coupled Components）

维护或升级本仓库时，需同步关注以下跨系统耦合组件：

### 1. Muse 侧

| 组件 | 作用与约束 | 维护注意事项 |
| --- | --- | --- |
| **《Muse 侧协作与 Markdown 简报展示规范》** | 持久化在 Muse 记忆 / 自定义指令中，约定工程委托格式、按需现查优先、Markdown 简报展示、隐藏底层字段、防回环与不代批红线 | 变更 `/mcp/multica` 工具名/参数或 `notify_muse_sidechat` 输出结构时需同步更新（详见[第三节](#三脱敏版muse-侧协作与-markdown-简报展示规范参考摘要)） |
| **Muse Custom Connector** | 指向 `https://<worker-url>/mcp/multica`，在 Muse Secure Credentials Store 托管 Bearer Token（`MCP_MUSE_TO_MULTICA_TOKEN`） | Token 轮换或 Worker URL 变更时需同步更新连接器配置 |
| **Muse Gadget 配对与 Side Chat 绑定** | 通过 `/admin/setup-link` 完成设备授权并绑定专用 Ops Side Chat（如 `Multica Ops`），避免污染 Main Chat | 更换目标 Side Chat 或重新授权时通过 `/admin/settings-link` 或 `/admin/setup-link` 操作 |

### 2. Multica 工作区侧

- **Workspace MCP Server `muse-bridge`**（指向 `/mcp/muse`，凭据类型 `write-only`）：
  - **已授权范围**：仅授权给 `Mika`、`Lead`、`Runner`。
  - **未授权 / 显式禁止**：`Engineer`、`Reviewer`、`Researcher` 不得用于日常推送；即使本地 Runtime 继承了 MCP 配置，`Engineer` 仍在 `instructions` 中硬性禁止调用。

- **关联 Agent `instructions` 与能力边界**

| Agent | `muse-bridge` 权限 | 耦合约定与护栏 |
| --- | --- | --- |
| `Mika` | 已授权 | 接收 `[via Muse]` 工程委托单并在 Multica 内部静默路由给 `Engineer` / `Reviewer` / `Lead`；跟进单进入 `in_review`（`needs_signoff`）或 `blocked`（`blocked_question`）时单点调用 `notify_muse_sidechat`（`summary` ≤ 600 字 Markdown、稳定 `idempotency_key`、`no_callback_required: false`）；网站团队交付单由 `Lead` 单点推送，不重复推送；严禁代人审批或合并 PR |
| `Lead` | 已授权 | 网站团队任务经 `Reviewer` 给出 `Ready to merge` 进入 `in_review`，或进入 `blocked` 需人工拍板时，结合 `delivery-brief` 单点调用 `notify_muse_sidechat`（≤ 600 字 Markdown、稳定 `idempotency_key`）；内部开发与评审往返不推送 Muse |
| `Runner` | 已授权（仅限简报） | **仅限每日工作简报任务**中调用 `notify_muse_sidechat`（强制 `no_callback_required: true`）；严禁在其他例行运维任务中私自调用，严禁外发隐私文件、密钥或整段源码日志 |
| `Engineer` | **显式禁止** | `instructions` 中配置硬性护栏，禁止调用 `muse-bridge` 及其全部工具（`notify_muse_sidechat`、`check_muse_bridge_health`、`get_muse_delivery_status`） |

- **关联 Skill**：`delivery-brief`
  - 包含 Muse 单点推送章节，统一规范 `in_review` / `blocked` 推送格式、600 字内 Markdown 摘要、稳定去重键命名及“未获人工确认绝不合并 PR”的审批红线。
- **关联 Autopilot**：每日工作简报 Autopilot
  - **配置**：指派 `Runner`、执行模式 `run_only`（不新建例行 Issue 污染看板）、定时每日 `09:00 Asia/Shanghai`。
  - **行为**：拉取过去 24 小时工作区有实质变动的 Issue（`done`、`in_review`、`blocked`、`in_progress` 重点及重要新立项），使用 **600 字内 Markdown 分组模板**推送 `event_type: "digest"`、`no_callback_required: true`。
  - **降噪规则**：自动过滤例行成功的纯运维任务（仅失败或 `blocked` 时纳入播报）；若过去 24 小时无实质变更则静默跳过，绝不调用 `notify_muse_sidechat`。

### 3. Cloudflare 侧

- **`wrangler.jsonc` 与环境变量**：
  - `MULTICA_API_BASE_URL`：Multica API 基址（默认 `https://api.multica.ai`）。
  - `CIRCUIT_BREAKER`：熔断器 JSON 配置（默认 `{"enabled":true,"maxAttempts":100,"maxAttemptsPerSource":50,"windowSeconds":86400,"suppressReturns":true}`）。
  - **`keep_vars: true` 注意事项**：`wrangler.jsonc` 启用了 `keep_vars: true`，执行 `npm run deploy` 时会保留 Cloudflare Dashboard 中已手动设置的环境变量。**修改 `wrangler.jsonc` 的变量默认值后，不会自动覆盖 Dashboard 里的线上变量**，必须在 Cloudflare Dashboard 核对并同步；且 `CIRCUIT_BREAKER` 限额变更会在下一个 24h 窗口滚动或人工 `POST /admin/breaker/rearm` 后生效。
- **Cloudflare Secrets 清单（仅列变量名，绝不记录真实值）**：

| Secret 变量名 | 归属 / 用途 | 隔离要求 |
| --- | --- | --- |
| `MULTICA_PAT` | Bridge 调用 Multica REST API 的凭证 | 独立凭据，严禁与任何 Bearer Token 相同 |
| `MULTICA_WORKSPACE_ID` | 目标 Multica 工作区 ID | 与 `MULTICA_PAT` 对应工作区一致 |
| `MUSE_SDK_TOKEN` | Meta Gadget SDK Token（设备认证与刷新） | 仅个人非商用；存于 CF Secrets |
| `CREDENTIAL_ENCRYPTION_KEY` | 32-byte（64 位 hex）密钥，加密存储 Gadget 设备凭证 | 独立随机密钥，禁止与其他绑定变量复用 |
| `MCP_MUSE_TO_MULTICA_TOKEN` | `/mcp/multica` 路由 Bearer Token（Muse Custom Connector） | 独立高熵随机值 |
| `MCP_MULTICA_TO_MUSE_TOKEN` | `/mcp/muse` 路由 Bearer Token（Multica `muse-bridge`） | 独立高熵随机值 |
| `ADMIN_RECOVERY_TOKEN` | `/admin/*` 人工运维接口 Bearer Token | 独立高熵随机值，绝不暴露给任何 Agent |
| `MCP_ADMIN_TOKEN` | 遗留 `/mcp` 管理接口与 `/v1/setup/pairing` Bearer Token | 独立高熵随机值 |

---

## 三、脱敏版《Muse 侧协作与 Markdown 简报展示规范》参考摘要

以下为持久化在 Muse 侧的脱敏协作规范摘要，供后续核查、比对或重建上下文时直接参考：

> 1. **按需现查优先（Pull）**：回答当前任务进度、待办列表或项目细节前，优先调用 `/mcp/multica` 只读工具现查实时状态，不要仅凭历史记忆臆断。
> 2. **工程委托触发与探活**：遇到多文件工程开发、修仓库 Bug、需要跑测试/开 PR 的需求时，先与 Owner 对齐目标与约束再委托 Multica；建单前先调用 `check_execution_readiness` 探活，若本地 Runtime 离线则提醒 Owner 并默认落 `backlog`。
> 3. **统一入口、来源标记与动态路由**：通过 `list_workspace_catalog` 动态获取目标项目与 `Mika` ID，委托单统一指派给 `Mika`（由其在 Multica 内部路由 `Engineer` / `Reviewer` / `Lead`）；正文开头统一带 `[via Muse]` 标记，并写明目标仓库/项目、背景目标、验收标准（DoD）与约束红线。
> 4. **状态分级**：Owner 明确要求立即执行且不涉及生产发布、花钱或改权限的常规开发可设为 `todo`；备忘、待进一步讨论或高风险改动默认落 `backlog`。
> 5. **Markdown 简报展示与隐藏底层字段**：收到 Multica 推送（`digest` / `needs_signoff` / `blocked_question`）或查询结果并向 Owner 播报时，使用清晰简洁的中文 Markdown 分组呈现（保留单号 `POLA-xx`、核心进展/结论、PR 链接与待拍板事项），**隐藏底层技术噪声字段**（如原始 JSON 结构、内部 UUID、`side_chat_id`、`idempotency_key`、`schema` 版本等）。
> 6. **人工决策回写**：收到 `needs_signoff` / `blocked_question` 并获得 Owner 明确决策后，调用 `add_issue_comment` 回写至原 Issue 并提及对应负责 Agent（如 `Mika` 或 `Lead`）唤醒续跑。
> 7. **防回环与审批红线**：收到携带 `no_callback_required: true` 的推送（如每日 `digest` 简报或纯状态通知）时**绝不回写** Multica；合并 PR、发布上线、权限/域名变更等高风险操作必须由人类显式拍板，**绝不代人审批或合并 PR**。

---

## 四、变更联动检查清单（Change Impact Checklist）

在修改本仓库代码或配置前，请按下方对照表同步检查外部关联项：

| 改动类型 | 需同步检查的关联项 | 核验要点 |
| --- | --- | --- |
| 修改 `/mcp/multica` 工具名、入参或返回结构 | 《Muse 侧协作与 Markdown 简报展示规范》、Muse Custom Connector | 核对 Muse 侧工具说明与字段读取（如项目 `title`）是否兼容，必要时刷新连接器工具缓存 |
| 修改 `notify_muse_sidechat` 参数、`event_type` 或长度上限 | `Mika` / `Lead` / `Runner` `instructions`、`delivery-brief` Skill、每日工作简报 Autopilot Prompt、《Muse 侧协作与 Markdown 简报展示规范》 | 核对入参字段、600 字内摘要模板、长度硬截断（≤ 1000）及 Muse 展示解析是否一致 |
| 修改 `wrangler.jsonc` 变量默认值（如 `CIRCUIT_BREAKER`、`MULTICA_API_BASE_URL`） | Cloudflare Dashboard 线上 Variables（受 `keep_vars: true` 影响）、`GET /admin/status`、`POST /admin/breaker/rearm` | 确认 Dashboard 线上变量已同步更新，并按需触发 `rearm` 或等待窗口滚动使新配置生效 |
| 调整可推送 Agent 范围或路由策略 | Multica Workspace MCP `muse-bridge` 授权、相关 Agent `instructions`（含 `Engineer` 禁调护栏与 `Runner` 仅简报红线）、单点防重推约定 | 确认最小权限边界、避免 `Mika` 与 `Lead` 双推同一交付单，且纯通知坚持 `no_callback_required: true` |
| 轮换任意 Secret 或重绑 Gadget / Side Chat | Cloudflare Secrets、Muse Custom Connector、Multica Workspace MCP `muse-bridge`、`/admin/setup-link` / `/admin/settings-link` | 确认各角色 Token 互不重复（防止 `503` fail-closed），部署后调用 `/admin/status` 与 `check_muse_bridge_health` 验证就绪 |

---

## 五、本地开发、部署与上游基线说明

- **本地开发与验证**：
  ```sh
  cp .dev.vars.bridge.example .dev.vars   # 填入各角色独立随机测试值
  npm run check                           # TypeScript 类型检查
  npm test                                # 运行全量单元测试
  npm run dev                             # 启动本地 wrangler dev
  ```
- **部署与运维操作**：完整的 Secrets 初始化、`npm run deploy`、Gadget 配对（`/admin/setup-link`）、Side Chat 切换（`/admin/settings-link`）与熔断器手动恢复（`/admin/breaker/rearm`）命令，请参阅 [`BRIDGE_SETUP.md`](BRIDGE_SETUP.md)。
- **上游基线文档**：本仓库保留了 `Code-Hex/MuseKnock` 的 Gadget Link 协议、SQLite DO 投递队列与多平台 Webhook 能力；原始上游文档保留于 [`README.zh-CN.md`](README.zh-CN.md) 与 [`README.ja.md`](README.ja.md) 仅供参考。
