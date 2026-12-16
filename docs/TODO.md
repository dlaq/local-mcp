# LocalMCP 待办路线（TODO）

## 1. 移动端应用封装与本地 UI 缓存（Android / iOS）
- [x] **Android 超薄原生客户端闭环（已在 `preview` 分支完成落地）**
  - 完成正式 Release 签名、CI 自动构建产物与版本清单流水线。
  - 完成 Android App Links（`.well-known/assetlinks.json` 双域声明、会话深链直达与路由恢复）。
  - 完成内置隧道域名后缀识别、手机浏览器网页拉起原生 App 闭环与未安装引导下载条。
  - 完成应用内自更新闭环（`/api/mobile/*` 白名单代理、版本校验与一键更新拉起）。
  - 完成移动端三栏左右跟手横滑、安卓返回键四层逐级收起、软键盘视口吸底及原生沉浸安全区硬隔离。
- [ ] **PWA 离线增强与 iOS 打包扩展（后续批次）**
  - 扩展 Service Worker 静态指纹强缓存与离线提示页。
  - 复用同套移动工程产出 iOS IPA 与 App Store / TestFlight 分发流水线。

## 2. 代码瘦身与模块化重构（持续推进）
- [ ] **前端模块拆分**：以 Phase 1 群聊与时间线模块预解耦为起点，将 `src/ui/public/app.js` 按域拆入独立前端模块（群组/会话列表、群时间线/点名输入、右栏协同面板、状态、API、布局、预览），同步拆分 `src/ui/public/styles.css`。
- [ ] **桌面主进程解耦**：将 `desktop/runtime-manager.cjs` 拆分为 `updater-service.cjs`、`tunnel-service.cjs`、`mcp-process.cjs` 与薄协调层。
- [ ] **测试与文案拆分**：将 `scripts/backend.test.js` 按领域拆到 `scripts/tests/*.test.js` 提升定位效率；将 `src/ui/copy.js` 按语言拆为 `locales/{zh,en,ja}.js`。

## 3. 多端同步与发版（按指令触发）
- [ ] 同步 MacBook Air 本地安装版（`/Applications/LocalMCP.app`）至最新稳定分支。
- [ ] 按正式发版指令更新 `version.json` 三语说明、执行 `npm run version:sync`、全量门禁与三段式原子发版。

## 4. Group Mesh 与声明式触发器三期演进路线（规格见 `docs/GROUP_MESH_SPEC.md`）

### Phase 1：单人单机 / 多机 Bot 群聊、锁主控仲裁、Policy-Acked 全能力、异步 `ask_user` 与移动端 4-Tab 体验（当前落地）
- [x] **前端会话、时间线与移动端 4-Tab 模块化预解耦**：拆出群组/会话列表、群时间线/点名输入、群右栏协同与移动端 4-Tab 模块，在 `src/ui/copy.js` 同步定死 `zh`、`en`、`ja` 三语精炼自解释文案。
- [x] **单人单机 / 多机虚拟协同群（Virtual Collab Room）与 Bot 模板**：基于 `src/ui/ui-db.js`（`node:sqlite` WAL 模式）持久化群房间、成员、消息账本、触发器、接力链、可复用 Bot 模板、全局 `POLICY.md` 与 `pending_questions` 异步提问箱；支持「绑定本机/已配对远端已有活会话」与「基于 Bot 模板实例化群专属会话」双模式。
- [x] **Policy-Acked Full Capability 与异步持久化 `ask_user`**：默认 `restrictedSandbox = false`，Agent 读完 `POLICY.md` 并确认 `POLICY_ACK` 后即放行完整已启用本地能力；`agent_notify(action="ask_user")` 立即持久化待答卡片并非阻塞返回 `queued_async`，用户稍后回答自动唤醒原会话续跑。
- [x] **锁主控编排与软阈值语义仲裁（方案 A）**：支持锁定群主控 `Master`、可选 `orchestratorOnly` 开关（默认关闭）与顶栏 `32×32` 一键全局急停（Room Kill-Switch）；无 `@` 消息仅唤醒 `Master`，`@节点名`（兼容 `/handoff`、`/advisor`、`/committee`）携带精炼任务包与 `room://<roomId>/msg/<seq>` 锚点 URI 派单；Worker 完结经本地事件总线反向唤醒 `Master` 验收汇总；达到软阈值（默认 `10` 步）时自动触发阶段增量快照仲裁（`CONTINUE +N` / `FINALIZE` / `TRIP_BREAKER`），检测主控状态哈希振荡时升级旁路独立裁判或熔断提醒，并以 `50` 步作为物理硬上限保底。
- [x] **零 Token 本地声明式触发器引擎**：支持 `@提及 / 默认主控`、`关键词 / 正则 / 斜杠`、`任务生命周期 on_task_completed / on_task_failed / on_chain_budget`、`定时 + 本地命令前置探针` 及 `入站 / 出站 Webhook` 5 类触发源；新建群默认预置「Worker 完结回推主控」与「10 步主控阶段仲裁」两条可开关规则卡。
- [x] **三栏同构 UI、三端 4-Tab 导航与消费级配对页**：修复移动端 `.brand-home-link` 误跳 `/` 黑屏，瘦身移动端列表顶栏至清爽 2 行，新增手机底部 4-Tab、Web 桌面端 56px 左侧 4-Tab 垂直导航轨与 Electron 桌面端 `GroupMeshModal`/托盘/OS 非抢焦点通知闭环，优化登录/配对/连接页卡片体验，全 7 档视口 Playwright 与 `< 15800B` 工具体积门禁全绿。
- [x] **同会话内跨软件热交接（Cross-Engine In-Thread Handoff）**：落地 `session_chains`（SQLite WAL）、ACP 标准 `role: "user"|"assistant"` 对齐快照（`~/.local-mcp/handoffs/<handoffId>.{json,md}`）、Hook 优先（ACP `resource` 块）+ 前台软件 1 行内链（`↪ @handoff/<shortId>`）无刷屏双投递、`agent_notify(action="room_read", anchor="@handoff/<shortId>")` 零体积增量回查、同窗合并时间线可点击切换分割线及 429/额度耗尽一键切换救援。

### Phase 2：多人 Bot 群聊与去中心化可信治理
- [ ] **Ed25519 四段签名发件信封与 Gossip 账本**：为跨人节点签发持久化 Ed25519 身份并强制注入四段签名发件头（`member@peerId(device)/engine:sessionId` + `reply_to`），基于 `node:sqlite` WAL 实现纯文本 Gossip 账本同步，二进制附件仅广播签名指针按需 `HTTP 206 Range` 懒拉取。
- [ ] **`@人 / @Bot / @主控` 点名路由与分级通知**：区分人类成员与 Bot 成员路由规则，按强提醒 / 常规 / 静默分级联动安卓原生系统通知。
- [ ] **群主 / 管理员 RBAC 与隔离沙箱执行权**：实现群主、管理员、成员、只读观察者四级权限矩阵；面向群内外部调用启用隔离沙箱基础执行权，并执行 `POLICY.md` 动态 `POLICY_ACK` 阅读哨兵门禁后放行写入/执行能力。

### Phase 3：跨用户 Bot 私聊与受控开放
- [ ] **访客硬隔离会话与准入审批**：为每位跨用户访客分配独立隔离会话上下文，支持号主准入审批与一次性时效邀请码。
- [ ] **每小时轮次频控与 Bot-to-Bot 侧边子通道**：按访客与 Bot 维度实施每小时轮次配额限流；提供结构化 Bot-to-Bot 侧边子通道用于自动化协商与结果回执。
- [ ] **号主透明审计与一键熔断**：全量记录跨用户调用审计日志与上下文快照，支持号主单键熔断冻结指定访客或全部外部私聊通道。
