# GROUP_MESH_SPEC.md

本规格书定义 LocalMCP 面向终端用户的顶层产品定位、三大核心支柱、三端统一极简导航架构，以及群聊协同（Group Mesh）、锁主控语义仲裁、跨用户轻度协作与本地声明式触发器的完整三期演进规范。全文采用确定性正向规范表述，直接明确目标形态、接口契约与工程边界。

---

## 1. 总体架构与三期演进边界

### 1.0 顶层产品定位、三大核心支柱与导航收拢原则

- **终端用户消费级定位**：面向广大日常用户与多设备协作者，界面语言与交互默认保持消费级极简、直觉化（定位区别于 T3 Code 等纯开发者工具），将底层工程细节与低频运维开关统一收拢至 `设置` 层。
- **三大核心支柱（产品设计最高优先级锚点）**：
  1. **支柱 1｜对外 MCP 供给**：作为标准 MCP Server 无感服务外部设备与网页版 AI（ChatGPT / Gemini / Claude 网页端与移动端），主界面通过极简状态胶囊（一键复制 / 扫码 / 连接状态）提供秒级接入入口。
  2. **支柱 2｜内部多智能体协同打通**：打通用户自有设备上的多个本地智能体，支持在对话与群聊中直接互相沟通、派发任务、实时查看进度与跨引擎无缝接力。
  3. **支柱 3｜跨用户轻度智能体协调**：支持不同用户各自的智能体基于 `localmcp://` 轻度邀请与作用域边界进行跨用户协作，在触达敏感或跨界动作时弹出轻度权限提醒卡片（`允许本次` / `本会话放行` / `拒绝`），兼顾安全与流畅体验。
- **三端统一极简交互与导航收拢原则**：
  - **三端共用一套响应式前端与 3 个核心一级入口**：Electron 桌面端、Web（`/remote/chat`）与 Android 超薄原生壳主导航收敛为 `消息`（内部多 Agent 互聊 + 跨用户协作群 + 外部 MCP 实时动态 + 置顶轻度权限提醒）、`通讯录`（我的设备与 Agent + 外部联系人 Agent）、`设置`（隧道、权限边界、技能、自动化与更新全部收拢）。
  - **页面与抽屉收拢**：对话与群聊设置统一收进右上角 `···` 抽屉；移动端进入具体对话页自动隐藏底部 Tab 栏，桌面端与宽屏端采用可折叠极简侧栏。

LocalMCP Group Mesh 以零中心服务器、零新增生产依赖（沿用 Node 24 内置 `node:sqlite` WAL 与现有 `src/peers/*`、`src/agents/hub.js`、`src/ui/*` 基础设施）为根本原则，按三期平滑演进：

```mermaid
flowchart LR
  subgraph P1["Phase 1: 单人单机 / 多机虚拟协同群"]
    UI1["三端统一极简工作台 (3 核心入口)"]
    DB1["node:sqlite WAL 群账本与模板库"]
    ORCH1["Locked Master 编排 + 软阈值语义仲裁"]
    TRIG1["零 Token 本地声明式触发器引擎 (5 类)"]
    PEER1["现有 src/peers/* 跨机路由"]
  end
  subgraph P2["Phase 2: 多人 Bot 群聊治理"]
    SIG2["Ed25519 四段签名信封 + Gossip 账本"]
    RBAC2["群主 / 管理员 RBAC + 分级通知"]
    SAND2["隔离沙箱执行权 + POLICY_ACK 门禁"]
  end
  subgraph P3["Phase 3: 跨用户轻度智能体协调"]
    ISO3["localmcp:// 轻度邀请 + 作用域边界与权限提醒"]
    RATE3["每小时轮次频控 + Bot-to-Bot 侧边通道"]
    AUDIT3["号主透明审计 + 一键熔断"]
  end
  P1 --> P2 --> P3
```

### 1.1 Phase 1（当前交付基线）

- **前端轻量预解耦**：从 `src/ui/public/app.js` 拆出群组列表、群时间线与点名输入、群右栏协同面板与三端统一导航独立前端 ES 模块，并在 `src/ui/static-assets.js` 注册统一构建与指纹缓存；三语精炼自解释词条统一先定稿于 `src/ui/copy.js`。
- **单人单机 / 多机虚拟协同群（Virtual Collab Room）与 Policy-Acked 全能力**：单用户可在同一群房间内混合拉入本机与已配对远端设备（复用 `src/peers/store.js` 与 `src/peers/mcp-gateway.js`）上的多个智能体节点，支持「直接绑定已有活会话」与「基于可复用 Bot 模板新建群专属会话」两种接入方式；默认 `restrictedSandbox = false`，Agent 阅读 `POLICY.md` 并确认动态 `POLICY_ACK` 后自动放行完整已启用本地能力，受限只读沙箱作为可选显式降级开关保留。
- **异步持久化 `ask_user` 提问与回推唤醒**：MCP 工具 `agent_notify(action="ask_user")` 保持即时异步响应，持久化待答卡片到 `pending_questions` 表并返回 `queued_async`，用户稍后在 `消息` 置顶提醒、时间线卡片或 `设置` 内自动化收件箱点击回答后自动唤醒原会话续跑。
- **锁主控编排与软阈值语义仲裁（方案 A）**：支持锁定任意群内 Bot 为 `Master`、配置 `orchestratorOnly` 开关（默认关闭以允许主控兼顾编排与实操），提供顶栏一键全局急停（Room Kill-Switch）；人类无 `@` 消息仅定向唤醒 `Master`；`@节点名`（兼容 `/handoff`、`/advisor`、`/committee`）推送精炼任务包与群消息锚点 URI（`room://<roomId>/msg/<seq>`）；Worker 完结后由本地事件总线反向唤醒 `Master` 验收汇总；自动接力链达到软阈值（默认 `10` 步）时打包阶段增量快照唤醒 `Master` 仲裁（`CONTINUE +N` / `FINALIZE` / `TRIP_BREAKER`），检测到主控连续重复相同派单（状态哈希振荡）时自动升级至旁路独立裁判或触发熔断提醒，并以 `50` 步作为物理硬上限保底。
- **零 Token 本地声明式触发器引擎**：在本地进程内执行零 Token 前置规则匹配，完整支持 5 类触发源，并为每个新建群默认预置「Worker 完结回推主控」与「10 步主控阶段仲裁」两条可开关规则卡。
- **三端统一极简架构与 3 核心一级入口**：Electron 桌面端、Web 与 Android 薄壳共用一套响应式前端，主导航收敛为 `消息` / `通讯录` / `设置`；主界面顶部提供极简状态胶囊承接外部 MCP 秒级接入，对话与群聊设置收进右上角 `···` 抽屉，移动端进入具体对话页自动隐藏底部 Tab 栏并保留跟手横滑体验，桌面与宽屏采用可折叠极简侧栏，严格遵循 `U = 64px` 模数、`>= 13px` 字号与 `<= 3px` 几何圆角。

### 1.2 Phase 2（多人 Bot 群聊与可信治理）

- **Ed25519 四段签名发件信封与 Gossip 账本**：节点间消息携带持久化 Ed25519 签名与四段发件头（`member@peerId(device)/engine:sessionId` + `reply_to`）；基于 `node:sqlite` WAL 同步纯文本因果有序 Gossip 账本，大文件与图片仅广播签名指针（`peerId + fileId + sha256`），按需走 `HTTP 206 Range` 懒拉取。
- **`@人 / @Bot / @主控` 点名路由与分级通知**：区分人类参与者与 Bot 成员路由策略，按强提醒（被 `@` / 审批 / 熔断）、常规与静默三档联动 Android 原生系统通知。
- **群主 / 管理员 RBAC 与隔离沙箱基础执行权**：建立 `owner` / `admin` / `member` / `observer` 四级权限矩阵；对外放开的群内 Bot 运行于受控沙箱目录边界内，并在执行前强制校验 `POLICY.md` 动态 `POLICY_ACK` 阅读确认口令。

### 1.3 Phase 3（跨用户轻度智能体协调与受控开放）

- **`localmcp://` 轻度邀请、作用域边界与轻度权限提醒**：支持不同用户各自的智能体基于 `localmcp://` 轻度邀请与显式作用域边界开展跨用户协作；当动作触达敏感资源或跨界权限时，即时弹出并置顶轻度权限提醒卡片（`允许本次` / `本会话放行` / `拒绝`），兼顾安全边界与交互流畅度。
- **按访客硬隔离会话与准入控制**：为每位跨用户访客创建独立隔离会话与独立沙箱上下文；通过号主手动准入审批或一次性时效邀请码建立协作绑定。
- **每小时轮次频控与 Bot-to-Bot 侧边子通道**：按访客维度实施每小时轮次频控配额；提供结构化 Bot-to-Bot 侧边子通道承载协商、工具探针与结果回执。
- **号主透明审计与一键熔断**：所有访客对话、工具调用与配额消耗全量写入可检索审计账本；号主可按单访客或全局粒度一键熔断并立即撤销会话凭证。

---

## 2. `node:sqlite` WAL 持久化数据结构

群聊持久化层直接复用 `src/ui/ui-db.js` 打开的 `node:sqlite` WAL 数据库实例（`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;`），并在无磁盘路径测试模式下以 `:memory:` 数据库提供一致契约。所有表通过幂等建表语句初始化，确保历史会话缓存库零损平滑升级。

### 2.1 Bot 模板表（`bot_templates`）

用于沉淀可跨群复用的智能体规格与沙箱政策：

| 字段名 | SQLite 类型 | 约束与语义 |
| :--- | :--- | :--- |
| `id` | `TEXT` | 主键（`tpl_<12hex>`） |
| `name` | `TEXT` | 模板显示名（非空，单行自解释） |
| `slug` | `TEXT` | 规范化短标识（用于默认节点别名，唯一索引） |
| `engine` | `TEXT` | 目标引擎（如 `codex`、`claude`、`antigravity`、`dsh`、`opencode`、`auto`） |
| `default_model` | `TEXT` | 默认模型 ID（可空，回退引擎默认） |
| `default_effort` | `TEXT` | 默认思考强度（可空） |
| `sandbox_root` | `TEXT` | 沙箱根工作目录路径（受 `allowedRoots` 校验约束） |
| `mount_boundaries_json` | `TEXT` | JSON 数组，记录允许挂载的子目录或只读边界声明 |
| `policy_md` | `TEXT` | 模板附带的 `POLICY.md` 行为边界正文 |
| `policy_ack_token` | `TEXT` | 动态 `POLICY_ACK` 阅读哨兵口令（如 `policy-ack-<hex>`） |
| `role_prompt` | `TEXT` | 实例化注入的精炼职责提示 |
| `meta_json` | `TEXT` | JSON 扩展字段（默认角色、预设偏好等） |
| `created_at` | `TEXT` | ISO-8601 创建时间 |
| `updated_at` | `TEXT` | ISO-8601 更新时间 |

### 2.2 群房间表（`collab_rooms`）

| 字段名 | SQLite 类型 | 约束与语义 |
| :--- | :--- | :--- |
| `id` | `TEXT` | 主键（`room_<12hex>`） |
| `title` | `TEXT` | 群名称（非空） |
| `mode` | `TEXT` | 群编排模式，Phase 1 默认 `locked_master`（可选 `open_mention`） |
| `master_member_id` | `TEXT` | 当前锁定主控成员 `id`（可热切换） |
| `orchestrator_only` | `INTEGER` | `0`（默认，允许主控兼顾编排与实操）或 `1`（主控仅负责编排与验收） |
| `chain_soft_limit` | `INTEGER` | 软阈值默认步数（默认 `10`，范围 `2..49`） |
| `chain_hard_limit` | `INTEGER` | 物理硬上限步数（默认且最高 `50`） |
| `status` | `TEXT` | `ready` / `running` / `arbitrating` / `tripped` / `killed` |
| `active_chain_id` | `TEXT` | 当前活跃自动接力链 ID |
| `cwd` | `TEXT` | 群默认工作目录（可空） |
| `meta_json` | `TEXT` | JSON 扩展字段（Phase 2/3 预留群主与策略字段） |
| `created_at` | `TEXT` | ISO-8601 创建时间 |
| `updated_at` | `TEXT` | ISO-8601 最近活跃时间（索引排序） |

### 2.3 群成员表（`collab_room_members`）

| 字段名 | SQLite 类型 | 约束与语义 |
| :--- | :--- | :--- |
| `id` | `TEXT` | 主键（`mbr_<12hex>`） |
| `room_id` | `TEXT` | 外键指向 `collab_rooms.id`（联合索引 `idx_room_members_room`） |
| `alias` | `TEXT` | 群内 `@` 提及短名（群内唯一，大小写不敏感匹配） |
| `display_name` | `TEXT` | 界面展示名 |
| `kind` | `TEXT` | `bound_session`（绑定已有活会话）或 `template_session`（模板新建专属会话） |
| `role` | `TEXT` | `master` / `worker` / `arbiter` |
| `device_id` | `TEXT` | 所属设备 ID（本机为 `selfDeviceId`，远端为 `peer.deviceId`） |
| `device_label` | `TEXT` | 设备可读标签（如本机名或已配对设备别名） |
| `engine` | `TEXT` | 引擎标识 |
| `session_id` | `TEXT` | 原始会话 ID（未实例化前可空，创建后回填） |
| `session_key` | `TEXT` | 标准下钻键（`<engine>:<sessionId>`） |
| `template_id` | `TEXT` | 关联的 `bot_templates.id`（模板模式填充） |
| `model` | `TEXT` | 绑定模型覆盖 |
| `cwd` | `TEXT` | 成员工作目录 |
| `sandbox_roots_json` | `TEXT` | JSON 数组，记录沙箱挂载边界 |
| `policy_ack_token` | `TEXT` | 生效的 `POLICY_ACK` 哨兵口令 |
| `policy_acked` | `INTEGER` | `0` / `1` 阅读确认状态 |
| `status` | `TEXT` | `ready` / `running` / `waiting` / `error` / `offline` |
| `current_task_id` | `TEXT` | 当前执行中的任务 ID（用于事件总线关联与全局急停） |
| `telemetry_json` | `TEXT` | JSON 实时遥测（工具调用计数、最近动作、耗时、上下文占用） |
| `joined_at` | `TEXT` | ISO-8601 入群时间 |
| `updated_at` | `TEXT` | ISO-8601 状态更新时间 |

### 2.4 群消息账本表（`collab_room_messages`）

| 字段名 | SQLite 类型 | 约束与语义 |
| :--- | :--- | :--- |
| `room_id` | `TEXT` | 所属群 ID（复合主键 `(room_id, seq)`） |
| `seq` | `INTEGER` | 群内严格单调递增整数序号（从 `1` 起） |
| `msg_id` | `TEXT` | 全局唯一消息 ID（`msg_<12hex>`） |
| `parent_seq` | `INTEGER` | 父消息序号（派单/回执因果关联，无父为 `0`） |
| `anchor_uri` | `TEXT` | 标准锚点 URI：`room://<roomId>/msg/<seq>` |
| `sender_kind` | `TEXT` | `human` / `agent` / `system` / `trigger` / `arbiter` |
| `sender_id` | `TEXT` | 人类标识、`member.id` 或 `trigger.id` |
| `sender_alias` | `TEXT` | 发送者显示别名 |
| `sender_device_id` | `TEXT` | 发送者所属设备 ID |
| `sender_engine` | `TEXT` | 发送者引擎（人类/系统为空） |
| `sender_session_key` | `TEXT` | 原生单聊下钻键（`<engine>:<sessionId>`） |
| `role` | `TEXT` | `user` / `assistant` / `system` |
| `kind` | `TEXT` | `chat` / `dispatch` / `result` / `arbitration` / `breaker` / `kill` / `trigger` |
| `content` | `TEXT` | 消息正文（Markdown 文本） |
| `summary` | `TEXT` | 单行精炼摘要（用于时间线预览与任务包上下文） |
| `mentions_json` | `TEXT` | JSON 数组，记录解析出的 `@alias` 与预设命令 |
| `chain_id` | `TEXT` | 所属自动接力链 ID |
| `chain_step` | `INTEGER` | 所属接力链步数序号 |
| `task_id` | `TEXT` | 关联的 `AgentHub` 任务 ID |
| `status` | `TEXT` | `ok` / `running` / `error` / `cancelled` / `tripped` |
| `telemetry_json` | `TEXT` | JSON 工具流折叠遥测（`toolCount`、`phase`、`durationMs`、`lastTool`、`sessionKey`） |
| `meta_json` | `TEXT` | JSON 扩展元数据（仲裁裁决、触发器名、Phase 2 签名信封占位） |
| `created_at` | `TEXT` | ISO-8601 写入时间 |

### 2.5 声明式触发器规则表（`collab_triggers`）

| 字段名 | SQLite 类型 | 约束与语义 |
| :--- | :--- | :--- |
| `id` | `TEXT` | 主键（`trg_<12hex>`） |
| `room_id` | `TEXT` | 所属群 ID（索引 `idx_triggers_room`） |
| `name` | `TEXT` | 单行自解释规则标题 |
| `trigger_type` | `TEXT` | 五类枚举：`mention_or_master` / `keyword_regex_slash` / `task_lifecycle` / `schedule_probe` / `webhook` |
| `enabled` | `INTEGER` | `1` 启用 / `0` 关闭 |
| `builtin_key` | `TEXT` | 预置规则稳定标识（`worker_done_to_master` / `soft_arbiter` / `""`） |
| `config_json` | `TEXT` | JSON 匹配配置（关键词、正则、斜杠命令、事件名、软阈值、周期秒数、前置探针命令、Webhook 密钥与方向） |
| `action_json` | `TEXT` | JSON 触发动作（唤醒目标、提示模板、出站 URL、仲裁参数） |
| `last_fired_at` | `TEXT` | 最近触发 ISO-8601 时间 |
| `fire_count` | `INTEGER` | 累计触发次数 |
| `last_status` | `TEXT` | `idle` / `fired` / `skipped` / `error` |
| `last_error` | `TEXT` | 最近错误摘要 |
| `created_at` | `TEXT` | ISO-8601 创建时间 |
| `updated_at` | `TEXT` | ISO-8601 更新时间 |

### 2.6 自动接力链追踪表（`collab_chains`）

| 字段名 | SQLite 类型 | 约束与语义 |
| :--- | :--- | :--- |
| `chain_id` | `TEXT` | 主键（`chn_<12hex>`） |
| `room_id` | `TEXT` | 所属群 ID |
| `root_seq` | `INTEGER` | 触发本链条的起始消息 `seq` |
| `step_count` | `INTEGER` | 已执行的自动接力步数 |
| `soft_limit` | `INTEGER` | 当前动态软阈值（初始取群 `chain_soft_limit`，随 `CONTINUE +N` 递增且上限 `hard_limit`） |
| `hard_limit` | `INTEGER` | 物理硬上限（默认且最高 `50`） |
| `status` | `TEXT` | `active` / `arbitrating` / `finalized` / `tripped` / `killed` |
| `dispatch_hashes_json` | `TEXT` | JSON 数组，记录近期派单状态哈希以检测振荡 |
| `arbiter_count` | `INTEGER` | 已执行的阶段仲裁次数 |
| `last_verdict` | `TEXT` | 最近一次仲裁结论（`CONTINUE +N` / `FINALIZE` / `TRIP_BREAKER`） |
| `created_at` | `TEXT` | ISO-8601 创建时间 |
| `updated_at` | `TEXT` | ISO-8601 更新时间 |

### 2.7 异步持久化提问表（`pending_questions`）与全局策略键值表（`room_kv_settings`）

| 表 / 字段名 | SQLite 类型 | 约束与语义 |
| :--- | :--- | :--- |
| `pending_questions.id` | `TEXT` | 主键（`ask_<12hex>`） |
| `pending_questions.room_id` | `TEXT` | 关联协同群 ID（单聊提问可为空） |
| `pending_questions.session_key` | `TEXT` | 发起提问的原始会话键（`<engine>:<sessionId>`），用户回答后精准唤醒原会话 |
| `pending_questions.caller_agent` | `TEXT` | 发起提问的智能体标识或群内别名 |
| `pending_questions.engine` / `device_id` | `TEXT` | 来源引擎与设备 ID（支持跨机原设备回推唤醒） |
| `pending_questions.title` | `TEXT` | 简明问题标题 |
| `pending_questions.context_summary` | `TEXT` | 上下文摘要或背景说明 |
| `pending_questions.options_json` | `TEXT` | JSON 数组，支持 2–5 个可点选候选项 |
| `pending_questions.multi_select` | `INTEGER` | `0` 单选（默认）/ `1` 多选 |
| `pending_questions.allow_free_text` | `INTEGER` | `1` 允许附带自由补充输入（默认） |
| `pending_questions.status` | `TEXT` | `pending` / `answered` / `dismissed` |
| `pending_questions.answer_json` / `answer_text` | `TEXT` | 用户选中项 JSON 与补充文本 |
| `pending_questions.answered_by` / `answered_at` | `TEXT` | 回复人标识与 ISO-8601 回复时间 |
| `room_kv_settings` | `key` / `value_json` / `updated_at` | 持久化全局 `POLICY.md` 模板、动态 `POLICY_ACK` 口令与默认 `restrictedSandbox` 开关（默认 `false`） |

---

## 3. MCP 工具层升级契约、Policy-Acked 全能力与异步持久化 `ask_user`

工具层坚持零新增冗余顶层工具，继续保持全平台工具数 `<= 30`，通过轻量扩展现有 `agent_*` 工具字段与 `localmcp-mesh` 群名册注入完成群聊上下文、策略放行与异步提问闭环：

1. **严格序列化体积门禁**：`win32`、`darwin`、`linux` 三平台 `descriptorsFor({ kind: "secret-key" })` 序列化后 UTF-8 字节数严格小于 `15800` 字节；所有顶层及嵌套 `object` 节点声明 `additionalProperties: false`，全部 `description` 长度 `<= 140` 字符、以 `.` 结尾且句中不含英文句号。
2. **Policy-Acked Full Capability（策略确认即放行完整能力）**：
   - `bot_templates` 与 `collab_room_members` 均支持 `restrictedSandbox` 显式开关，**默认关闭（`false`）**。
   - 当 Agent 阅读 `POLICY.md` 并携带或回执有效的动态 `POLICY_ACK` 口令且未触犯策略红线时，即自动获得当前环境已启用的完整本地能力（文件读写、受控终端执行、跨智能体协同），默认不阉割为只读。
   - 受限只读沙箱仅在显式开启 `restrictedSandbox = true`、尚未完成必须的 `POLICY_ACK` 确认或触发策略违例时生效。
3. **复用 `agent_*` 轻量扩展字段与异步持久化 `ask_user`**：
   - `agent_list`：新增可选字段 `room_id`（`string`）。传入 `room_id` 时返回对应群详情与实时成员名册；未传时在存在活跃群的情况下附带精简 `rooms` 列表。
   - `agent_dispatch`：新增可选字段 `room_id`（`string`）。传入 `room_id` 时将派单写入群账本、生成 `room://<roomId>/msg/<seq>` 锚点 URI，并自动挂载 Worker 完结回推与接力链预算计数。
   - `agent_notify`：将 `action` 枚举扩展为 `["send", "inbox", "room_read", "room_post", "ask_user"]`，新增可选字段 `room_id`、`anchor`、`options`（`string[]`）、`multi_select`（`boolean`）与 `policy_ack`（`string`）。
     - `action="room_read"`：按 `anchor`（`room://<roomId>/msg/<seq>`）或 `room_id` 按需拉取锚点前后上下文窗口与群名册。
     - `action="room_post"`：将 Agent 回复、阶段汇总或仲裁裁决直接写入群账本，并自动触发群内 `@提及` 路由或软阈值仲裁解析。
     - `action="ask_user"`：**永不阻塞挂死 MCP 请求**。服务端立即将问题（标题、上下文摘要、2–5 个可点击单选/多选选项与自由输入配置）持久化写入 `pending_questions`、同步写入关联群时间线卡片、广播实时事件驱动手机端原生通知与可选出站 Webhook，并立刻返回 `{ ok: true, status: "queued_async", questionId }`；当用户稍后（数秒或数小时后）在网页/安卓端点击回答时，后端更新数据库并自动通过 `AgentHub` 向原提问会话（或群主控）推送结构化 `[USER_ANSWER]` 恢复执行。
4. **锚点 URI 与精炼任务包协议**：
   - 锚点格式固定为 `room://<roomId>/msg/<seq>`。
   - 派单推送给目标 Worker 的信封仅包含：`[Room <roomId> | Anchor room://<roomId>/msg/<seq> | Master @<masterAlias> | Sender @<senderAlias>]`、精炼任务指令、Policy-Acked 能力提示、异步 `ask_user` 规范与回查命令提示（`agent_notify(action="room_read", anchor="room://<roomId>/msg/<seq>")`）。
5. **`localmcp-mesh` 群名册与命令注入**：
   - `src/core/mesh.js` 与 `src/core/context-discovery.js` 在存在协同群时自动向 `localmcp-mesh` 与服务端指令注入精简群名册摘要、`POLICY_ACK` 与异步 `ask_user` 指引，并在 `mesh.mjs` 提供 `room list`、`room read`、`room post` 与 `ask` 快捷命令。

---

## 4. 锁主控编排、事件闭环与软阈值语义仲裁（方案 A）

### 4.1 锁定主控路由与 `orchestratorOnly`

- **默认定向唤醒**：在 `locked_master` 模式下，人类发送不含 `@` 提及的消息时，本地路由层仅定向唤醒当前锁定的 `Master` 节点，群内其他 Worker 保持静默零 Token 消耗。
- **点名派单与工作流预设兼容**：人类或 `Master` 在消息中使用 `@节点别名`（或 `@master`、`@all`）时，路由层按别名解析目标成员（支持本机与已配对远端设备节点），并兼容前缀斜杠预设 `/handoff`、`/advisor`、`/committee`（复用 `src/agents/workflow-presets.js` 指令构造）。
- **`orchestratorOnly` 开关（默认 `false`）**：关闭时允许 `Master` 既做拆解验收也可直接执行实操任务；开启时向 `Master` 派单信封注入明确编排约束，指示其专职拆解派单、审查回执与最终汇总。
- **全局急停（Room Kill-Switch）**：触发 `POST /api/ui/rooms/:roomId/kill` 后，立即将群内所有活跃接力链置为 `killed`、取消全部关联活跃任务（本机调用 `agentHub` 取消、远端透传 `peerGateway` 取消），并向群账本写入系统急停记录及广播实时事件。

### 4.2 Worker 完结反向唤醒主控

- 群服务监听 `agentHub` 任务状态变更事件总线。
- 当任一 Worker 关联任务进入终态（`completed` 或 `failed`）：
  1. 提取精炼结果摘要与遥测指标写入 `collab_room_messages` 并更新成员状态；
  2. 触发本地 `task_lifecycle` 规则匹配（`on_task_completed` / `on_task_failed`）；
  3. 当预置「Worker 完结回推主控」规则开启且当前接力链未熔断/急停时，递增接力链步数并自动反向唤醒 `Master` 执行验收、汇总或下一步派单。

### 4.3 软阈值语义仲裁与物理硬上限

- **触发条件**：单条自动接力链累计步数达到当前 `soft_limit`（默认 `10` 步，可在触发器规则卡配置）时，立即触发 `on_chain_budget` 仲裁流程。
- **阶段增量快照**：打包自本链起点或上次仲裁以来的增量消息与任务状态摘要，唤醒 `Master` 产出结构化裁决：
  - `CONTINUE +N`：批准追加 `N` 步预算（`soft_limit = min(hard_limit, soft_limit + N)`），接力链继续运行；
  - `FINALIZE`：指示任务已满足收口条件，写入阶段结论并终止自动接力；
  - `TRIP_BREAKER`：立即触发语义熔断，终止自动接力并高亮提醒人类介入。
- **状态哈希振荡检测与旁路升级**：每次自动派单计算标准化状态哈希 `sha256(fromAlias|toAlias|normalizedIntent)`；当检测到连 `Master` 自身连续重复相同派单或形成 `A-B-A-B` 振荡循环时，优先切换群内旁路独立裁判节点（`role="arbiter"` 或非涉事成员）执行独立仲裁；若无可用旁路裁判则直接执行熔断并在时间线写入告警卡提醒人类。
- **物理硬上限保底**：无论软阈值如何续期，单条接力链触达 `hard_limit`（固定最大 `50` 步）时由本地引擎无条件强制熔断终止，确保零失控消耗。

---

## 5. 零 Token 本地声明式触发器引擎

触发器匹配层运行于本地 Node 进程内，所有规则过滤与前置探针均在零大模型 Token 消耗下完成，仅当条件真正命中时才唤醒目标 Bot 或执行出站动作：

| # | 触发源类型 (`trigger_type`) | 本地零 Token 匹配逻辑 | 典型动作 |
| :--- | :--- | :--- | :--- |
| 1 | `mention_or_master` | 解析 `@alias` / `@master` / `@all` 与锁主控默认归属 | 唤醒目标成员或锁定主控 |
| 2 | `keyword_regex_slash` | 关键词包含、安全长度限制正则或 `/cmd` 斜杠命令前缀匹配 | 按预设或模板定向派单指定 Bot |
| 3 | `task_lifecycle` | 监听 `on_task_completed` / `on_task_failed` / `on_chain_budget` 本地事件 | 反向唤醒主控验收或触发阶段语义仲裁 |
| 4 | `schedule_probe` | 定时器驱动本地命令前置探针（校验退出码与输出正则/非空） | 仅探针命中时才消费 Token 唤醒目标 Bot |
| 5 | `webhook` | 入站校验 `POST /api/ui/rooms/:roomId/webhooks/:triggerId` 令牌；出站按事件向外部 URL 发送 JSON POST | 入站写账本并按规则唤醒 Bot；出站同步外部系统 |

新建每个群房间时自动写入两条预置可开关规则卡：
1. **Worker 完结回推主控**（`builtin_key = "worker_done_to_master"`，`task_lifecycle`，监听 `on_task_completed` 与 `on_task_failed`，默认启用）。
2. **10 步主控阶段仲裁**（`builtin_key = "soft_arbiter"`，`task_lifecycle`，监听 `on_chain_budget`，软阈值 `10` 步、物理硬上限 `50` 步，默认启用）。

---

## 6. 三端统一极简架构与五档响应式 UI 模数规范

群聊与三端界面遵循消费级极简定位与 `docs/DESIGN.md` 定义的 `ZENITH`（浅色）/ `ECLIPSE`（暗色暖金 `#dfb053`）机能工业视觉令牌：

- **硬视觉底线**：基准栅格模数 `U = 64px`（`--btn-mod-w: 128px`、`--btn-icon-mod-w: 32px`、`--btn-h: 32px`）；全端可见文字计算字号 `>= 13px`；所有面板、分段胶囊、芯片、按钮与开关圆角严格 `<= 3px`（仅状态圆点为圆形）；全端统一 Lucide 线性矢量图标；所有标题与控件保持消费级单行自解释，精简冗余副文案。
- **主界面极简 MCP 状态胶囊**：顶栏常驻极简 MCP 状态胶囊（一键复制 / 扫码 / 连接状态），为外部设备及 ChatGPT / Gemini / Claude 网页端与移动端提供秒级无感接入入口。
- **三端统一 3 个核心一级入口**：
  - **1. `消息`**：集中展示内部多 Agent 互聊、跨用户协作群、外部 MCP 实时动态与置顶轻度权限提醒卡片（触达敏感或跨界动作时弹出 `允许本次` / `本会话放行` / `拒绝` 快捷裁决），顶部提供 `全部 · 群组 · 单聊` 轻量筛选与 `+ 群组` / `模板` 入口；群列表卡片单行展示群名、状态点、`[设备 · 节点数]` 遥测标（如 `[2 DEV · 4 BOT]`）与最近活跃时间。
  - **2. `通讯录`**：集中管理「我的设备与 Agent」（本机与已配对设备节点及本地多引擎）与「外部联系人 Agent」（基于 `localmcp://` 轻度邀请建立的跨用户协作节点及关联协作群）。
  - **3. `设置`**：集中收拢隧道通道、权限边界、技能管理、声明式触发器与自动化规则（含待答提示）、全局 `POLICY.md` 策略及版本更新与关于信息，将低频工程运维参数完整收拢至设置层。
- **对话舞台与右上角 `···` 设置抽屉**：
  - 对话顶栏聚焦会话/群标题、`[ MASTER // <alias> ▾ ]` 主控热切换下拉胶囊与 `32×32` 红色全局急停按钮（Kill-Switch），将对话与群聊设置（`orchestratorOnly` 开关、`节点与权限` 绑定与模板实例化、`触发器` 规则卡、以及按需展开的 `文件` / `变更` / `终端` 工作区视图）统一收拢至右上角 `···` 抽屉（宽屏端可按需固定或折叠展开）；
  - 群时间线将 Bot 中间思考与工具流折叠为单行实时遥测状态条（展示状态点、节点名、引擎/设备、工具计数与用时），点击 Bot 头像或遥测条一键下钻进入该 Bot 原生单聊完整工具流，并在原生单聊顶栏提供一键返回原群入口；
  - 输入栏支持 `@` 触发成员上浮选择菜单，手机端输入框上方提供可横向滚动的 `@master` / `@节点` 快捷点名芯片条。
- **五档响应式、三端自适应导航与消费级连接体验**：
  - 覆盖手机（`<= 639px`）、小平板（`640px–959px`）、窄屏笔记本（`960px–1279px`）、标准桌面（`1280px–1919px`）、极宽屏（`>= 1920px`）与矮屏横屏（`max-height: 540px`）；
  - **桌面端与宽屏端（`>= 640px`）**：Electron 桌面端与 Web 工作台采用可折叠极简侧栏承载 `消息` / `通讯录` / `设置` 一级入口与会话列表，切换侧栏视图时保持主对话舞台流畅连续，支持 `?tab=<tab>&questionId=<id>` 深链直达；Electron 桌面端提供托盘入口与非抢焦点原生桌面通知（`question_created` 与权限提醒到达时点击直达对应卡片）；
  - **手机端（`<= 639px`）与 Android 超薄原生壳**：在一级列表视图展示固定底部 3-Tab 导航栏（`消息` / `通讯录` / `设置`），进入具体对话详情页或软键盘弹出时自动隐藏底部 Tab 栏释放完整输入空间，保持清爽 2 行头部（`标题 + ⊕ 新建/扫码 + ···` 与轻量搜索框）及安全的首页返回路由拦截；
  - 登录页（`auth-page.js`）、配对页（`join-page.js`）与安卓壳连接页（`connect.html`）采用居中简洁卡片布局，支持已连接设备一键头像卡进入、醒目主操作按钮与单行清晰 `localmcp://` 邀请/配对码输入；
  - 全 7 档视口（`375x812`、`768x1024`、`1024x768`、`1180x820`、`1440x900`、`2560x1080`、`812x375`）保持零横向溢出、弹层边界位于视口内且零控制台报错。

---

## 7. 同会话内跨软件热交接（Cross-Engine In-Thread Handoff）

面向单聊进行中配额耗尽（429 / Quota Exhausted）、切换推理深度或切换不同本地智能体软件继续同一任务的场景，提供单窗连续上下文跨引擎热交接：

- **SQLite WAL 接力链持久化（`session_chains`）**：
  - 在 `ui-db.js`（`SCHEMA_VERSION = 3`）中记录 `chain_id`、`seq`、`prev_engine`、`prev_session_key`、`next_engine`、`next_session_key`、`next_model`、`handoff_id`、`short_id`、`delivery_mode`、`cwd` 与 `created_at`；
  - 向链中任意旧 `sessionKey` 继续发言时，服务端自动把新轮次路由至链尾最新 `next_session_key`，保持对话连续不断裂。
- **标准 ACP 对齐上下文快照（`~/.local-mcp/handoffs/<handoffId>.{json,md}`）**：
  - 复用 `src/ui/sessions` 已解析的规范对话对，严格按标准 ACP `role: "user" | "assistant"` 结构化提取有效对话，自动剥离冗长工具原始转储且绝不编造猜测；
  - 自动附带工作区 `cwd`、`AGENTS.md`（若存在）及 Git `HEAD` / `git diff --stat` 轻量事实锚点。
- **Hook 优先 + 1 行内短链防刷屏双投递**：
  - **ACP / Hook 支持引擎**：通过 `AcpClient.prompt({ prompt: contextBlocks })` 的标准 `resource` 块后台静默注入交接快照，主对话仅发送纯净用户问题，零历史文本墙；
  - **前台原生软件（Antigravity / ZCode / Codex 等）**：发送极简 1 行内链 `↪ @handoff/<shortId>\n<用户本轮问题>`，彻底避免长段历史刷屏与伪造对话；
  - **毫秒回查（零 Schema 体积增量）**：复用 `agent_notify(action="room_read", anchor="@handoff/<shortId>")` 与 `mesh.mjs handoff <@handoff/shortId>` 毫秒回查完整结构化快照，保持 `descriptorsFor` 工具描述零字节增量（严格 `< 15800` 字节）。
- **单窗连续时间线与 429 一键救援**：
  - 输入框模型选择弹窗底部提供「切换智能体接续」分区，实时展示本机其余就绪引擎、默认模型与剩余额度摘要；
  - 交接成功后保持在同一聊天窗口，按 `session_chains` 拼接合并时间线，在切换节点渲染紧凑可点击分割线 `已切换至 <目标软件 · 模型> 接续`，并在平台 UI 自动折叠隐藏首行 `↪ @handoff/<shortId>` 协议前缀；
  - 当会话出现 429 / 限流 / 额度耗尽错误时，在错误卡片内直接展示「带上下文切至其他智能体继续」一键救援按钮。

---

## 8. 规范阅读确认哨兵

- 本节阅读确认口令：`LOCALMCP_DOC_ACK` 包含 `group-mesh-ack`
