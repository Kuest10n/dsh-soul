# 灵魂记忆（dsh-soul）说明

> 版本 0.1.0 · 当前阶段 **M6 完成 + 审计加固回归通过（开发 profile 真实 GUI 基础验收通过；干净环境与写操作 GUI 验收待人工）**
> 一句话：面向 DeepSeek Harness（DSH）的本地优先长期记忆插件——把值得记住的事存在本机 SQLite，需要时自动想起，并能回到原话核对出处。

## 这是什么

「灵魂记忆」（Soul Memory）为 DSH 及其 Agent 提供跨会话的长期记忆能力：

- **记得住**：把对话中值得保留的信息提炼为画像、世界书、事实、进展四类记忆，存在本机 SQLite；
- **想得起**：每轮对话按预算注入一条记忆便签（静态引导 + 动态便签），相关事实按关键词检索，世界书按触发词命中；
- **查得到**：记忆可追溯到来源会话与原话，7 个工具支持搜索、读取、写入、修改、归档以及原话分页回查；
- **管得住**：管理页可查看、审批、编辑、归档、恢复版本、导出导入与清理；敏感内容默认拦截，模型写入可要求人工审核。

## 当前状态

| 能力 | 状态 |
| --- | --- |
| 作为 local bundle 被 DSH 0.3.0-rc.5 Desktop 安装并激活 | 已完成（开发 profile 实测） |
| 本地 SQLite 存储（`node:sqlite`，WAL）与检索 | 已完成（M1） |
| 自动便签注入（静态 section + 每轮 pre-step 合成消息） | 已完成（M2） |
| 捕获与提炼（会话事件 / 空闲 / 定时；DSH 内部模型或 OpenAI 兼容接口） | 已完成（M3） |
| 7 个记忆工具（`soul_memory_*`） | 已完成（M4） |
| 管理页（7 页签）与两条回环同源 HTTP 路由 | 已完成（M5） |
| 与 billion context 共存（检测、三档开关、紧凑预算、注入日志） | 已完成（M6） |
| README / DETAIL / 共存契约与验收记录 | 已完成（M6） |
| 审计加固与回归（原话作用域隔离、导入/审批/原话敏感闸门、导出脱敏、LLM URL 校验、活跃会话同步、管理页搜索修复） | 已完成（全量 349/349 回归通过） |
| 开发 profile 真实桌面 GUI 基础验收（只读交互） | 已完成（页面加载、语言切换、设置展开、待审列表、搜索无结果/命中/清除；见 `docs/verify/verify-audit-20261225-1305.md`） |
| 干净 profile/机器按 README 安装冒烟、写操作 GUI 验收 | **待人工验收**（见「已知局限」） |

## 能做什么

- **自动注入**：`ctx.systemPrompt.section()` 注册静态「记忆使用引导」（文本恒定以保护 prompt 缓存）；`agent/pre-step` 每轮追加一条 `source.kind='dsh-soul'` 的合成 UserMessage 便签，内容顺序为画像 → 最近进展 → 世界书 → 相关事实。标准档默认预算 1500 token、紧凑档 500，安全系数 0.85，实际上限 = floor(预算 × 0.85)（默认 1275 / 425），并按分项 caps（token）与 limits（条数）逐项截断。
- **作用域**：记忆按 `global` 或 `project:<工作区路径>` 隔离；注入时取当前工作区 scope 与 global 可见记忆。原话档案按工作区严格隔离（项目查询只看本项目、默认/全局查询只看 global，互相不可见）；旧库升级（`user_version` 1→2）时既有原话默认归 `global`。
- **自动捕获与提炼**：监听 `session/event`（用户/助手消息、回合结束）、`agent/status`（idle）与 30 秒定时器，按 `turnsPerJob` / `idleMinutes` / `minIdleMessages` 攒批创建任务；后台 worker 认领任务、读取原话、调用 LLM 提炼结构化操作（新增/更新/归档），逐个经 store 权限与闸门应用。未配置 LLM 时不认领、不调用模型。
- **记忆类型**：`profile`（画像，每 scope 唯一、可带 keys）、`lore`（世界书，关键词触发才注入）、`fact`（事实，FTS/关键词检索）、`episode`（进展/经历，按时间取最近）。
- **7 个工具**：`soul_memory_search`、`soul_memory_get`、`soul_memory_add`、`soul_memory_update`、`soul_memory_forget`（软归档）、`soul_memory_search_raw`（预览前 300 字，仅当前工作区会话）、`soul_memory_read_raw`（默认 1000 字、上限 `raw.maxChars` 默认 4000，按 `offset/nextOffset/truncated` 分页，仅当前工作区会话；跨 scope 统一 `not_found`）。写操作走 store 的权限矩阵：工具/模型只能修改本轮被允许的条目，不能放行敏感内容；输入错误与存储异常转成 `{ ok:false, error, message }` 不抛。
- **管理页**：7 个页签——画像、世界书、事实、进展、原话、待审、拦截；支持搜索/筛选/分页、审批与批量审批、编辑、归档/恢复、固定、版本历史与恢复、导出/导入、清空原话、同步删除原话、清除已删原话、重新提供全文后放行已拦截的记忆、查看拦截审计。界面只通过 `/api/dsh-soul/panel` 与 `/api/dsh-soul/action` 两条回环同源路由与宿主通信，不直接访问存储。
- **与 billion context 共存**：`coexist.mode` 为 `auto`（默认）/`on`/`off`；自动检测插件列表与工具列表（启动时、每次 `agent/created`、以及注入时 10 秒 TTL 重检），检测到即用紧凑档；`auto` 未检测到时返回提示 `manual_enable_when_installed`（管理页显示「如已安装请手动开启」）。每次实际注入记一条 `inject note tokens~=…/… mode=… scope=… safety=… cap=…` 日志（不记正文）。不向会话日志追加或修改事件，存储与 billion context 完全独立，原话回查工具照常可用。

## 数据与隐私

- **本地存储**：全部数据在本机 `~/.dsh/state/dsh-soul/soul.db`（可用 `dbPath` 覆盖；空串回退默认）。数据库用 Node 内建 `node:sqlite` 的 `DatabaseSync`，WAL 模式与 busy_timeout；不引入第三方依赖，不上传、不做遥测。首次使用时懒创建目录与文件。
- **哪些数据会发给模型**：
  - 仅在自动提炼任务中，把当前任务覆盖的对话原话片段（单条截到 `capture.maxMessageChars`，总输入截到 `capture.maxInputChars`）与提炼系统提示发给已配置的 LLM 通道：DSH 内部模型（`llm.provider: auto`，使用 `ctx.get('llm')` 与默认模型），或你显式配置的 OpenAI 兼容接口（`llm.provider: openai`）。
  - 相似记忆候选（用于判重/纠正）**仅当**通道是 DSH 内部模型（`routeKind==='dsh'`）或显式设置 `llm.remote.sendHistory: true` 时才随输入发送；最多 5 条、每条截 200 字符，且逐条过敏感检查；第三方通道默认只发当前任务原话。
  - 注入便签只进入本机会话上下文，不产生网络请求；管理页只与宿主通信。
  - `llm.provider: none` 或未配置可用模型时不认领任务、不发送任何内容。
- **敏感拦截**：写入/更新/导入/审批/原话捕获时扫描疑似密钥与隐私模式，覆盖常见 token 家族（GitHub/GitLab/npm/Hugging Face/PyPI/Stripe/Slack 等）、自然语言口令、Bearer、显式/通用 base64 与 hex 编码、零宽字符规避，以及 content 与 data 字符串的跨边界拼接。记忆导入命中整条拒绝（不写 memories/memory_history）；实时捕获与管理页导入的原话命中整条拒绝（不写 raw_messages/FTS、不覆盖已有行，审计 `kind='raw'`、`by='import'` 或 `capture`）；审计只存打码预览（前 2 个码点 + `*`）、命中规则与时间，最多 50 条。管理页（ui）可对记忆显式重新提供全文并带 `sensitiveApproved` 放行，强制落为待审（`reason='sensitive_released'`）；审批（含批量）前按当前规则复扫敏感内容，命中则默认拒绝且不改状态，只有显式传入布尔 `confirmSensitive: true`（管理页敏感批准确认框中勾选确认）才放行；原话拦截记录不能放行为记忆。注入/投毒模式命中的更新（非 ui 更新）退回待审（`reason='injection'`）。
- **LLM 地址校验**：`llm.openai.baseUrl` 必须是无内嵌用户名/密码的 `http(s)` URL；本机/局域网 `http`（如 `http://127.0.0.1:11434/v1`、`http://[::1]:11434/v1`）允许。路由解析、OpenAI 适配器与客户端三层校验，非法地址返回 `invalid_base_url`/`BAD_CONFIG` 且不发请求。
- **审核闸门**：`capture.strictReview: true` 时模型写入全部进待审；`lore` 命中待审策略、导入条目、判重/纠正候选等也按规则进待审；只有 `auto`/`approved` 且未归档的记忆才会被注入或检索。
- **导出脱敏**：管理页导出默认脱敏——敏感记忆正文只保留前 2 个码点 + `*`、`data` 置 `{}`、`keys` 打码并清空派生 `index_body`、`source_session` 命中时打码、原话正文与会话 id 命中时打码，并带 `sensitiveRedacted` 标记与 `sensitiveHits/redacted/rawRedacted` 计数；`installationId` 只在 `includeSensitive=true` 时导出。只有显式选择包含敏感内容才原样导出。导入的数据一律先进入待审（`review='pending'`），敏感条目被拒收。
- **不修改会话日志**：插件不向 DSH 会话日志追加任何事件，不写 `session*` 数据；`agent/created` 只读 payload。原话是插件自己数据库中的副本，清空/同步删除只影响插件库。
- **密钥**：插件不保存 LLM API Key 到数据库；`llm.openai.apiKey` 与 `embedding.openai.apiKey` 只从配置读取，不写入日志、不导出。项目仓库不包含任何密钥。

## 保留策略

按 `lib/store/*` 与 `lib/admin.js` 的现有行为：

| 数据 | 保留 | 清理方式 |
| --- | --- | --- |
| 原话 `raw_messages` | 默认长期保留；单条长度受 `raw.maxChars`（默认 4000）限制；按工作区 scope 隔离 | 管理页「清空原话」按会话或全部置 `deleted=1`（软删，不可见但仍在库中）；「同步删除原话」按 DSH 活跃会话快照把已不存在的会话原话置软删（快照未就绪/过期则返回 `active_sessions_unavailable` 并安全拒绝）；「清除已删原话」物理删除 `deleted=1` 的行。`raw.retentionDays` 配置键存在但当前版本**未实现**按天自动过期。 |
| 记忆 `memories` | 长期；归档为软删（`archived=1`） | 归档后不再注入/检索/可见；`soul_memory_forget` 与模型归档都是软删。仅管理页「彻底删除」对已归档条目物理删除，并同时删除其 `memory_history`。 |
| 历史 `memory_history` | 随记忆长期保留 | 每次 add/update/archive/restore/restore_version/固定（update）追加整行快照；当前没有按天清理，只在彻底删除某条记忆时一并删除。 |
| 拦截审计 `meta.blocked_audit` | 最近 50 条 | 每次敏感拦截/白名单拒绝追加，`slice(-50)` 淘汰最旧；只含打码预览、规则、来源与时间，不含全文。 |
| 提炼任务 `jobs` | 状态记录保留 | 超过 `maxPendingJobs` 时合并相邻 pending 并删除被合并行；`done`/`dropped` 保留用于范围覆盖判断与去重；失败按 `maxAttempts` 重试。 |
| 数据库整体 | 手动 | 停用/卸载插件不会自动删除数据文件；彻底清除请停用插件后删除 `soul.db` 及其 `-wal`/`-shm` 文件。 |

## 安装、启用与停用

`@local/dsh-soul` 是本地包（未发布 npm）。安装由 DSH 插件管理完成：Plugins 面板 → 添加插件 → 选择本目录，或由主代理调用 `plugin_manager` 的 `install_bundle`。本仓库不含安装脚本，不应手工改动 DSH profile 目录或 `package.json`。安装后确认插件 enabled/active；开发场景下 profile 内为指向本目录的符号链接，改动 `index.js`/`lib/*` 后需禁用→启用或重启 DSH Desktop 重新 `apply`。停用与卸载同样交给插件管理；数据文件不随卸载删除。完整步骤与配置见 [README.md](../README.md)。

## 显示元数据与图标

| 项 | 中文环境（`locale/zh.json`） | 英文环境（`locale/en.json`） |
| --- | --- | --- |
| `meta.title` | 灵魂记忆 | Soul Memory |
| `meta.description` | 「灵魂记忆」是一个本地优先的长期记忆插件：把记忆保存在本机 SQLite 数据库，提供自动便签注入、原话回查、待确认审批与可视化管理页。 | Soul Memory is a local-first long-term memory plugin for DSH agents: memories live in a local SQLite database, with automatic memory notes, original-quote lookup, approval of pending items, and a management panel. |

- 图标 `icon.svg`：一页带折角的记忆纸，中央一枚暖色四角星火；透明背景、自包含 SVG，无脚本、无事件属性、无外链图片，经 `package.json` 的 `exports["./icon"]` 导出。
- 未声明 `meta.detail`：DSH 详情页回退显示仓库根目录的 `README.md`；本说明 `docs/DETAIL.md` 随包分发并在文档索引中引用。

## 目录结构

| 路径 | 作用 |
| --- | --- |
| `package.json` | npm 清单（`@local/dsh-soul@0.1.0`、MIT、private）、`dsh.bundle.patch`、`dsh.client`、`exports`、`files`（含 `docs/DETAIL.md`） |
| `cordis.patch.yml` | bundle 补丁：插入 `id: dsh-soul`、`name: '@local/dsh-soul'`、`config: {}` |
| `index.js` | Host 入口：`apply()` 依次接线 runtime → wiring → tools → admin 路由，返回清理函数 |
| `lib/runtime.js` | 注入运行时：静态 section、pre-step 便签、档位解析、共存检测接入、注入日志 |
| `lib/billion.js` | billion context 共存检测与开关判定（插件/工具/自定义名单、TTL、describe） |
| `lib/inject.js`、`lib/normalize.js`、`lib/scope.js` | 预算装配与 token 估算、文本归一化、工作区 scope 规范化 |
| `lib/capture.js`、`lib/llm.js`、`lib/wiring.js` | 捕获与提炼执行器、LLM 路由/适配、事件与定时器接线 |
| `lib/tools.js` | 7 个 `soul_memory_*` 工具定义与注册 |
| `lib/admin.js`、`lib/http.js` | 管理台数据接口（快照/动作白名单/导入导出）与两条回环同源路由 |
| `lib/store/*`、`lib/db.js`、`lib/config.js` | SQLite 表结构/视图/迁移（当前 `user_version=2`，`raw_messages.scope`）、记忆/原话/任务/搜索/迁移存储、配置默认值与校验 |
| `lib/active-sessions.js` | 活跃会话快照适配器（`sessionQuery.listSessions()` + `session/event` 增量，15 秒刷新/60 秒过期），供「同步删除原话」安全对账 |
| `lib/client.js`、`lib/client/*` | 浏览器端单文件产物（经典脚本）与 React 源码（api/i18n/app/ensureStyles 等） |
| `locale/zh.json`、`locale/en.json` | 插件展示标题与描述 |
| `icon.svg` | 插件图标 |
| `README.md`、`docs/DETAIL.md` | 项目说明与本说明（随包分发） |
| `docs/m*-contract.md`、`docs/api-found.md`、`docs/recon-*.md` | 各里程碑契约与 M0 调研报告（不随包分发，仅仓库） |
| `test/`、`scripts/build-client.mjs`、`bench/`、`spike/` | 测试、客户端构建脚本、基准与 M0 探针（不随包分发） |

## 开发文档索引

- `docs/m6-contract.md`：billion context 共存检测、开关优先级、重检时机、注入日志格式、`snapshot.coexist` 接入片段；
- `docs/m2-contract.md`：注入通道（section + pre-step）、预算与截断；
- `docs/m3-capture-contract.md`、`docs/m3-wiring-contract.md`：捕获、提炼与事件接线；
- `docs/m4-tools-contract.md`：7 个工具与权限矩阵；
- `docs/m5-admin-contract.md`、`docs/m5-ui-contract.md`、`docs/m5-ux-review.md`：管理台接口与界面；
- `docs/m1-core-contract.md`、`docs/m1-store-contract.md`、`docs/m1-search-contract.md`、`docs/m1-inject-contract.md`、`docs/m1-decisions.md`：存储、检索、注入与裁决；
- `docs/api-found.md`、`docs/recon-events.md`、`docs/recon-llm-billion.md`、`docs/recon-storage-web.md`：M0 实测调研；
- `docs/verify/`：各里程碑验收记录；`docs/backups/`：改动前备份。

## 开发约定

- 运行环境：DSH 0.3.0-rc.5 Desktop，Node ESM（`"type": "module"`），零第三方依赖，测试用 `node:test`。
- Host 入口 `index.js` 只使用命名导出（`name`、`inject`、`apply`、`getHealth`、`getWiring`）；注册放在 `apply` 内并返回清理函数。
- 注入只用 `ctx.systemPrompt.section()`（静态引导）与既有 `agent/pre-step` 便签（M0 裁决后的现行实现）；不监听 `system-prompt/assemble`，不向会话日志追加/修改事件。
- 任何检测/注册/存储失败只记日志并降级，不向 Host 抛错、不破坏会话。
- 修改 `lib/client/*` 后运行 `node scripts/build-client.mjs` 重建 `lib/client.js`，否则 `test/client.test.js` 的产物一致性断言会失败。
- 全量测试用 `node --test test/*.test.js`（Node 24 下 `node --test test/` 会把目录当入口模块报 `MODULE_NOT_FOUND`）。
- 中文文件用 write/edit 工具写入（UTF-8），不用 PowerShell 重定向。

## 如何确认这是 0.1.0 版本

- `package.json` 版本为 `0.1.0`，`files` 含 `docs/DETAIL.md`，无 `dependencies`；
- 存在 `lib/billion.js` 且 `lib/runtime.js` 含 `createBillionDetector` 与 `inject note tokens~=`；
- `node --test test/billion.test.js test/runtime.test.js test/runtime-perf.test.js test/inject.test.js` 全绿；
- `docs/verify/verify-m6-*.md` 有 M6 验收记录；`docs/m6-contract.md` 存在。

## 已知局限

- **关键词检索，无向量**：`searchMemories` 走 FTS/关键词与 bigram 回退，没有语义向量；`embedding` 配置键仅预留，当前不生效。中文短查询可能召回不足。
- **数据库驱动**：`better-sqlite3` 在本机实测不可用（link 型本地 bundle 不执行依赖安装、无 `node_modules`，import 报 `ERR_MODULE_NOT_FOUND`）；改用 Node 内建 `node:sqlite`（`DatabaseSync`）。因此要求 DSH 0.3.0-rc.5（Node 22.5+ 内建 sqlite），旧运行时不兼容。
- **会话删除事件不可监听**：DSH 未提供可订阅的会话删除事件；管理页用「同步删除原话」手动对账（以 `sessionQuery.listSessions()` 活跃会话快照把已不存在的会话原话置软删；快照缺失/异常/过期时安全拒绝），不是实时同步，删除事件本身不会自动触发。
- **`raw.retentionDays` 未生效**：仅配置键与校验存在，当前无按天自动过期；清理需手动。
- **历史无按天清理**：`memory_history` 随每次修改累积，只在彻底删除记忆时删除；长期使用后库体积会增长。
- **界面与干净安装验收边界**：开发 profile 已在真实桌面 GUI 中通过管理页加载、语言切换、设置展开、待审列表与搜索（无结果/命中/清除）验收；审批/拒绝/新增/编辑/导入导出等写操作的真实 GUI 交互，以及干净 profile/机器按 README 的完整安装冒烟仍需人工完成（见 `docs/m8-release-contract.md` 与 `docs/verify/verify-audit-20261225-1305.md`）。
- **LLM 提炼依赖外部模型**：未配置时不提炼；模型输出可能漏记/错记，重要内容请在管理页核对。
- **PTC root 下工具名检测受限**：`getAll(agent)` 只返回 `[run_code]` 时工具层内置名可能检测不到；插件层仍生效，可手动切 `on` 或配置 `longContextToolNames`。
- **单机数据**：无跨设备同步；迁移靠导出/导入（导入进待审）。

## 变更记录

- 0.1.0（审计加固，2026-12-25）：修复审计发现——原话档案按工作区隔离（`user_version` 2）、导入/审批/原话捕获敏感闸门与打码审计、导出脱敏补 `keys`/`source_session`、敏感规则扩充（token 家族/自然语言口令含 `is:`/`was:` 等冒号/等号分隔、Bearer、编码、零宽、content/data/keys 跨边界，含旧库已存分裂行导出时保守全字段脱敏）、`llm.openai.baseUrl` 校验、活跃会话快照接入同步删除、内部异常错误信息脱敏、移除面板 `dbPath` 暴露；审批敏感待确认项默认拒绝，管理页敏感批准确认框显式勾选后传 `confirmSensitive: true` 才放行；修复管理页搜索框草稿未提交的问题（`latest.current` 缺失 `queryDraft`）并补回归测试、重建 `lib/client.js`、真实 GUI 复验搜索无结果/命中/清除；全量 `node --test test/*.test.js` 349/349 通过。升级行为：旧库原话迁移全归 `global`，项目会话原话工具不再看到升级前的历史原话；`baseUrl` 只校验 URL 形态（无内嵌凭据的 http(s)），第三方主机属配置信任模型，API Key 会发往用户配置的主机。
- 0.1.0（M6，2026-12-25）：完成 billion context 共存检测（`lib/billion.js`：插件/工具/自定义名单三层、`coexist.mode` 三档优先、启动 + `agent/created` + 10s TTL 重检、`describe()` 含 `hint`）、注入 token 估算日志、README/DETAIL/m6 契约与验收记录；全量单测 294 项中 291 通过（3 项为并行 client/admin 改动，与本轮无关）。
- 0.1.0（M5）：管理台数据接口、两条回环同源路由、浏览器端 7 页签面板、导入导出与脱敏。
- 0.1.0（M4）：7 个 `soul_memory_*` 工具。
- 0.1.0（M3）：自动捕获、任务队列、LLM 提炼与接线。
- 0.1.0（M2）：静态引导 section、每轮 pre-step 便签、预算与逐项截断。
- 0.1.0（M1）：`node:sqlite` 存储、表/视图/迁移、FTS/关键词检索、去重与敏感/注入闸门。
- 0.1.0（M0）：插件脚手架、展示元数据、图标与 API 调研。
