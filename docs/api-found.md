# dsh-soul M0 接口实测与裁决

- 编写：m0-contract（受主代理 lead 委派）；日期：2026-12-25。
- 环境：DSH Desktop 0.3.0-rc.5，profile=desktop，GUI `http://127.0.0.1:60159`，Windows x64。
- 依据：`docs/recon-events.md`、`docs/recon-llm-billion.md`、`docs/recon-storage-web.md` 三份实测侦察报告；`spike/m0-probe/probe-result.json`、`spike/m0-better/better-result.json` 两份探针结果；主代理在探针内亲测的驱动与注册表结论；计划书原文（`.dsh-ref/b4-original.txt`，行号以该文件的行首编号为准）。
- 结论用语只有四种：**可用**、**备选可用**、**不可用并降级**、**不可用且无备选**（计划书 471 行原文为「可用、备选可用、不可用并降级」，本文件按主代理指令把「不可用并降级」与「不可用且无备选」分开写）。
- 本文件只做 M0 契约裁决，不含 M1 业务代码，不写入任何密钥或令牌。文中「实测」指本机探针或对运行中 Host 的实时查询，「源码」指安装包解包只读结果，「推断」指未经运行验证的工程结论。

---

## 0. 结论摘要

| 编号 | 问题 | 结论 | 一句话采用方案 |
|---|---|---|---|
| 一 | Node／Electron 版本与数据库驱动 | **可用**（node:sqlite 内建驱动） | 用 `node:sqlite` 的 `DatabaseSync`，WAL + busy_timeout；放弃 better-sqlite3 |
| 二 | storage 服务形态（路径／目录／键值） | **不可用且无备选**（针对「由 storage 服务给定数据路径」） | 触发 471／473 行否决：M0 结束、不开 M1，等用户／SOTA 改计划；替代选项 A／B 仅备讨论 |
| 三 | 插件可用的模型服务及签名 | **可用**（`ctx.llm`，须 `inject:['llm']`） | `prepareCall(...)` → `call.stream({...})`，逐块攒文本并检查 `finish.kind`；OpenAI 兼容直连未实测 |
| 四 | 消息完成／会话空闲／agent 创建／会话删除四类事件 | **可用**（前三类）；**不可用且无备选**（会话删除） | `session/event` 过滤 `assistant/message`；`agent/status` 取 idle；`agent/created`；删除改用 `sessionQuery` 周期对账 + 归档事件降权 |
| 五 | `systemPrompt.section()` 能否拿到本轮用户消息 | **备选可用**（section 能读历史，拿不到本轮消息；备选 1 的 `agent/pre-step` 可用） | 自动便签须经 `agent/pre-step` 返回 `{kind:'enter',messages:[...]}`；与计划书 459 行冲突，请求破例裁决 |
| 六 | 当前会话工作区路径来源 | **可用** | `ctx.workingDirectory.get(session)` 同步取值，`session.header.cwd` 兜底 |
| 七 | 运行时能否列出工具／服务／插件 | **可用** | `ctx.tools.getAll(agent)` + `ctx.pluginManager.listPlugins()`；工具同名注册行为待测 |
| 八 | 浏览器↔Host 数据通道、模型能否触达、Client 页面 | **可用**（设置页原型级；管理页 `plugins.tab` 未验证） | `webServer.register` 精确路由（默认 auth，不设匿名）+ HTTP 短轮询；Client 用预构建 `window.__ModuleLoader__.load` 注册 `settings.section` |
| 九 | billion context 的插件 id 与工具名 | **可用**（可检测；共存影响待 M1 实测） | 按 `include:bili-native`／`billion-context`／工具名组合检测；只读不碰；`dsh-memory` 的三个同名工具待裁决 |
| 十（附加） | 插件能否读取历史会话事件（原话重建） | **可用**（旧日志格式兼容性待测） | `ctx.get('sessionQuery')` 的 `listSessions()` + `readSession(id)`，读 `events` 而非 `readSurface` |

> **否决声明（醒目）**
>
> 第二项「storage 服务形态」落到「不可用且无备选」：`ctx.storage`／`ctx.storageDomain` 没有任何返回数据目录或 SQLite 文件路径的 API，只有命名后端与 KV 文档读写。按计划书 471 行「只有键值时 SQLite 方案不成立，结论为降级到 JSON 文件存储加内存检索，或放弃」与 473 行否决规则，**第二项触发否决：M0 结束，不开 M1，等用户与 SOTA 裁决**（改计划书或明确放弃／降级）。
>
> 主代理建议的「替代选项 A」（见第 2 节）**尚未获批，不得作为 M0 结论执行**；需用户／SOTA 先改写计划书「位置由 storage 服务给定」一条，再另行授权。
>
> **待裁决点**：A 存储路径（建议 A）；B 自动注入是否批准破例使用 `agent/pre-step` 返回改写（建议批准）；次要待决：工具重名（`memory_search`／`memory_get`／`memory_forget`）、zod 依赖不可用、FTS5 分词路线（trigram 的短查询限制）、计划书数据库首选驱动需由 better-sqlite3 改为 node:sqlite。

---

## 1. 一、Node 与 Electron 版本，数据库驱动结论

### 实测证据

- 探针在 DSH Desktop 的 Host 进程内运行（`probe-result.json` 的 `loadedFrom`、`execPath`、`dshEnv`）：
  - `versions.node = 24.22.3`、`versions.electron = 44.11.5`、`versions.chrome = 152.0.7977.169`、`versions.v8 = 15.2.124.45-electron.0`、`versions.modules = 149`、`versions.sqlite = 3.54.1`、`versions.zstd = 1.6.0`；
  - `platform = win32`、`arch = x64`、`dshEnv.DSH_CLIENT_VERSION = 0.3.0-rc.5`。
- `sqlite` 字段：`available: true`；`exports` 含 `DatabaseSync`、`StatementSync`、`backup`；`sqliteVersion = 3.54.1`；`:memory:` 建表、插入中文、`ORDER BY` 查询正常；`jsonExtract = 1`（JSON 函数可用）；`closed = true`。
- FTS5：`fts5` 字段显示 trigram 虚表 `fts5(body, tokenize='trigram')` 建表成功，`MATCH '猫和安'` 命中「喜欢猫和安静的地方」，并用 `bm25(f)` 得到分数 `-0.000001`；`fts5Default` 为空数组——默认分词虚表能建、能查，但 `MATCH '猫'` 返回 0 行（默认 unicode61 不分词中文），且没有报错字段。
- `optionalImports`：`node:sqlite` 动态 `import` 成功（`ok: true`，keys 含 `DatabaseSync`、`default` 等）；`better-sqlite3` 为 `ok:false`、`ERR_MODULE_NOT_FOUND`。
- better-sqlite3 专测：`spike/m0-better/package.json` 声明依赖 `better-sqlite3@^12.4.1`，但目录内无 `node_modules`；`better-result.json` 记录 `loaded:false`，错误为 `Cannot find module 'better-sqlite3'`、`code: MODULE_NOT_FOUND`。主代理结论：该本地 bundle 以 link 方式安装时**不会触发 npm 安装原生依赖**，插件内 import 直接失败。

### 结论

**可用**：`node:sqlite` 内建驱动可用（`process.getBuiltinModule('node:sqlite')` 或 `import('node:sqlite')` 均可）。**better-sqlite3 放弃**：原生依赖需要预编译或安装期构建，而 link 型本地 bundle 不安装依赖。

### 采用方案

- 数据库驱动固定为 `node:sqlite` 的 `DatabaseSync`，不引入任何原生依赖。
- 打开数据库后设 `journal_mode = WAL`、`busy_timeout = 5000`（计划书 351 行口径：WAL、`synchronous = FULL`、busy_timeout 5000 毫秒），单写入入口放在 `lib/db.js` 与 `lib/store`（计划书 535 行）。
- FTS5 方案：trigram 分词器已实测可命中中文子串、可用 `bm25()`；默认分词需要配合计划书 444 行的 `Intl.Segmenter` 预分词（写入前把整词与双字写入 `index_body`），该组合**未在 M0 隔离实测**。主代理采用建议：trigram 作中文检索主路径，默认分词 + `Intl.Segmenter` 预分词作备选；注意 trigram 对短于 3 个字符的查询不命中（SQLite trigram 的已知限制，本机未单独实测），短查询需另有兜底（待 M1 前定）。
- 索引形态（外部内容表 + 触发器）与迁移脚本留给 M1；M0 只裁决驱动。
- 计划书 442 行把 better-sqlite3 列为首选、node:sqlite 列为运行时备选，实测应反过来：最终方案以 `node:sqlite` 为准，计划书技术选型表需同步改写（见第 11 节）。

---

## 2. 二、storage 服务形态：文件路径、数据目录还是只有键值

### 实测证据

- 运行时签名（`recon-storage-web.md` 第 A2 节）：`ctx.storage` 只有 `backend`（`register`／`get`／`names` 的命名后端注册表）、`mount(form, facility)`、`form(form)`；`ctx.storageDomain` 只有 `open(spec)`、`get(name)`、`closeAll()`。二者都没有 `getPath`／`dataDir`／`root` 之类方法，也没有 SQL 入口。
- `Domain` 是 KV 表 + `global`：`table(name)` 的 `get`／`entries`／`keys`／`size`／`put`／`delete`／`deleteMany`／`update`，`global` 是整文档 `get`／`set`；`KvUnitDescriptor` 只有 `name`、`version`、`tables`、`layout` 等字段，**无路径、无文件句柄、无查询语言**。
- `DomainSpec.name`、表名、unit 名必须匹配 `UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/`（源码 `pkgs/dsh-storage/src/backend.ts:10`）：`dsh_soul` 合法，`dsh-soul` 不合法；`per-record` 的记录键须匹配 `[a-zA-Z0-9_-]+`。
- 物理落盘（源码与实测）：json 后端 single 写 `<root>/<name>.json`（`dsh-storage-json/src/single-unit.ts`），per-record 写 `<root>/<name>/` 目录树；`Config.root` 在 `dsh-storage-json/src/index.ts:24-30` **故意无默认值**，由上层 profile 组装显式给出，插件没有读取 root 的公开 API；本机实测 root 为 `C:\Users\<user>\.dsh\storages`（含 `workspace.json`、`dsh_prompt.json`、`dsh-context/`、`session_projcache/` 等，single 与 per-record 两种布局都在用）。
- 计划书原文（`b4-original.txt`）：第 57 行「插件数据的位置由 DSH 的 storage 服务决定」；第 469 行「在 storage 服务给定的正式路径上能否建库写入读取」；第 471 行「二，storage 服务形态：文件路径、数据目录还是只有键值；只有键值时 SQLite 方案不成立，结论为『降级到 JSON 文件存储加内存检索，或放弃』」。

### 结论

**不可用且无备选**（针对计划书要求的「由 storage 服务给定数据路径」）。用 storage 的 domain KV 只能存整篇文档，无法实现计划书要求的 SQLite 表结构、FTS5 与单写入入口；插件也不能通过 storage 服务获得 JSON 后端的 root，更不能自定义 SQL 表结构。按计划书 471 行规则，第二项触发否决：**M0 结束，不开 M1，等用户／SOTA 改计划**。

### 采用方案

按 471 行降级规则，本项须走「降级到 JSON 文件存储加内存检索，或放弃」；本文件不擅自选择降级实现。按 473 行，结论写入否决与原因。

### 供讨论的替代选项（未批准，不得作为 M0 结论执行）

- **选项 A（主代理建议）**：改用插件自有数据目录的单一 SQLite 文件，例如按 `DSH_HOME` 固定推导 `~/.dsh/state/dsh-soul/soul.sqlite`，并支持 `config.dataDir` 覆盖；先例是 `dsh-video-read` 自建 `~/.dsh/cache/dsh-video-read`（本机目录已实测存在，源码 `lib/progress.js:19-27` 用 `join(homedir(), '.dsh', 'cache', 'dsh-video-read')`）。需用户／SOTA 修改计划书「位置由 storage 服务决定」「storage 服务给定的正式路径」两条，并把 471 行第二项改写为「允许插件自有目录」。
- **选项 B（不推荐）**：退回 storage domain KV + 内存检索。会失去 FTS5／BM25 与 SQL 事务／单写入入口，基本推翻计划书 4.x 的存储与检索设计；`single` 布局每次变更重写整文件，随记忆量增长会退化。

**主代理建议 A，待用户裁决。**

---

## 3. 三、是否有可供插件调用的模型服务及签名

### 实测证据（`recon-llm-billion.md` 第 A 节）

- 服务名 `llm`（Cordis 注入键，不是 provider 名）：契约原文「an adapter registry plus a streaming model-call API, interceptable via the `llm/stream` waterfall」；硬依赖写法 `inject: ['llm']` → `ctx.llm`，可选写法 `ctx.get('llm')` 并判空。**没有** `complete`／`chat`／`ask`／`generateText` 之类非流式入口；生成只有 `stream(options)` 与 `prepareCall(config, signal?, configure?)` 后 `PreparedLlmCall.stream(options)`。
- `LlmCallConfig = { provider, model, reasoningEffort?, temperature?, maxTokens?, stop? }`；`GenerateOptions` 含 `provider`、`model`、`messages`、`system?`、`temperature?`、`maxTokens?`、`signal?`、`sessionId?`、`purpose?`，`system` 被官方注释为「serves direct one-shot callers such as title providers」。
- `PreparedLlmCall` 有 `config`（已物化默认值、深冻结）、`retryPolicy`、`adapterDefaults` 与 `stream(options)`；文档 `llm-streaming.md:887-914`：适配器关闭库级重试，**一次 prepared call 只能消费一次**，复用或 provider/model 不一致会报 `INVALID_PREPARED_CALL`，重试必须重新 `prepareCall`。
- `StreamChunk` 联合：`block-start`、`text-delta`、`reasoning-delta`、`tool-call-delta`、`block-end`、`usage`、`finish`；`finish.reason` 为 `{kind:'stop'|'tool-calls'|'max-tokens'|'aborted'|'error', failure?}`。适配器选路、派发、迭代失败会变成终端 `error`／`aborted` finish chunk，**不抛异常**；只有中间件、嵌套调用、清理与消费者错误才抛。
- 调用流程与官方先例（`dsh-session-title-llm`）：先 `await ctx.llm.prepareCall({provider, model, maxTokens}, signal)`，再 `for await (const chunk of call.stream({...call.config, system, messages:[{role:'user', content:[{type:'text', text}]}], signal}))`，自己攒 `text-delta`，检查 `finish.kind`；用 `AbortSignal` 做超时，单个 signal 同时给两个调用。
- 模型路由：优先用插件 Config 里的 `provider` + `model` 成对配置；缺失时回退 `agentDefaultModel.currentSelection()`（需注入 `agentDefaultModel` 或 `ctx.get`，返回 `ModelSelection`，字段名使用前先打印确认）。
- 内部 HTTP `/api`：`api-gateway.md:126-128`、`subsystems/web-server.md:53-59,114`、`dsh-client-connection/README.md` 说明每个 Host RPC 与 WebSocket 流都要求经 `ConnectionAuthentication` 认证的 live Peer；桌面端凭据由私有 parent–Host IPC 通道下发，插件拿不到。插件去抓凭据等于绕过凭据边界，且无收益（插件进程内 `ctx.llm` 就是这些 Remote 背后的同一对象）。**不可用，也不必要。**
- 计费与外发：`ctx.llm` 只做适配器注册表与流式门面，不读凭据、不发 HTTP；实际请求由 `llm-deepseek`／`llm-deepseek-account`／`llm-pi-ai` 等适配器用当前账号或 API key 发出，会消耗用户额度并可能计费，且提炼内容会发给当前所选 provider。

### 结论

**可用**（`ctx.llm`，必须 `inject: ['llm']`）。

### 采用方案

- 后台提炼统一走 `ctx.llm.prepareCall(...)` → `call.stream({...})`；`finish.kind` 必须检查：`stop` 接受，`max-tokens` 视为截断失败，`error`／`aborted` 取 `failure.code` 并走降级；单次超时由 dsh-soul 自己控制，重试前重新 `prepareCall`。
- 不调内部 HTTP `/api`；不读、不存任何 API key。
- `provider`／`model` 放插件 Config（成对），缺省回退 `agentDefaultModel.currentSelection()`；`purpose`／`sessionId` 初期不传（运行时是否校验未实测）。
- custom OpenAI 兼容直连（`provider: 'openai'` 的 baseUrl／apiKey／model 走 `fetch`）：报告仅在模型服务不可用时列为降级适配器，**未实测，列为 M1 前补齐**；一旦启用需明示数据外发并控制频控。
- dsh-soul 自己的提炼调用是否穿过 billion-context 的 `llm/stream`／fetch 包裹：报告推断会穿过（小体积 JSON 影响可忽略），**M1 实测**。

---

## 4. 四、消息完成、会话空闲、agent 创建、会话删除四类事件的名字和参数

### 实测证据（`recon-events.md` 第 1 节）

| 类别 | 确切名字与参数 | 说明 |
|---|---|---|
| 消息完成 | `ctx.on('session/event', (session, event) => event.type === 'assistant/message')`；`event.data` 为 `{turn, step, message, stream, usage?, interrupted?}`，`message.content` 含 text／reasoning／tool-call 块 | 没有名为 `assistant/message` 的 Cordis 事件；带工具调用的步骤也会发一条 `assistant/message`；只要最终答复时结合 `turn/end{reason.kind:'completed'}` 或判断最后一条无 tool-call |
| 会话空闲 | `ctx.on('agent/status', payload => payload.status === 'idle')`，payload `{agent, status}`，`AgentStatus = 'idle' \| 'running'`，仅状态真正变化时 emit | 不是 `session/event`；另有 `agent/turn-stopping`（serial，收尾钩子）、session 事件 `turn/end`（带 `reason`）可参考 |
| agent 创建 | `ctx.on('agent/created', payload => ...)`，payload `{agent, source, signal?}`，`source: SessionStartSource`，**serial** 模式（可返回 Promise，会阻塞后续监听器，保持快）；相关 `session/created`、`agent/disposed` | `source` 的具体枚举值未逐一核对 |
| 会话删除 | **无事件**。实时事件目录没有 `session/deleted`／`session/removed`；`session/disposed` 只是会话离开内存 store，`api-session/removed` 只是离开实时 Host 注册表，`workspace/session-archived` 是归档，三者都不是删除 | 日志只追加、从不重写（`subsystems/persistence.md:362`），也没有 `deleteSession`／`removeSession` API |

- `session/event` 签名（实时目录）：「Post-commit, fire-and-forget append feed」，emit 模式，所有 session 追加都会来（含 `user/message`、`assistant/message`、`turn/end`、`tool/*`）。回调是提交后同步 fire-and-forget，**只做轻量同步或入队**，不要在里面做长耗时或同步写库。
- 会话删除的现状：`session/disposed` 为「Emitted once when an announced session leaves the store, including publication rollback…」；`api-session/removed` 为「A Session left the live Host registry.」；`workspace/session-archived` 是工作区归档后广播。

### 结论

**可用**（消息完成、会话空闲、agent 创建三类）；**不可用且无备选**（会话删除不可监听）。

### 采用方案

- 主监听三条：`session/event`（过滤 `user/message`、`assistant/message`、`turn/end`，只做轻量处理或入队）、`agent/status`（`idle` 时入队提炼任务）、`agent/created`（绑定 `sessionId ↔ agent ↔ cwd`）。
- 会话删除按备选方案处理：周期性对账 `sessionQuery.listSessions()` 与本地记忆的 `session_id`，对 `readSession` 失败或已不在列表的会话打删除标记／降权；`workspace/session-archived` 只用作降权信号，不当作删除。
- 管理页提供「同步删除」按钮列出 DSH 中已不存在的会话（计划书 420 行口径），物理删除只在用户已标记且二次确认后进行。

---

## 5. 五、`ctx.systemPrompt.section()` 回调签名，能否拿到当前用户消息

### 实测证据（`recon-events.md` 第 2 节）

- 签名（源码 `@deepseek-ai/dsh-system-prompt/src/index.ts:549`）：`section(section: PromptSection): () => void`；`PromptSection` 为 `{ name: string（唯一）, order: number（升序，相等按 name 字典序）, text: string \| ((context: AssembleContext) => string), interpolate?, complete?, replacement?, retirement? }`；返回 disposer；非有限 `order` 抛 `TypeError`。
- `AssembleContext` 只有 `session?`、`scope?`、`signal?`（dsh-system-prompt）与 `agent?`、`modelSelection?`（dsh-agent 扩展），**没有 `messages`／`inbox`／`content` 字段**。
- 求值时机（源码 `dsh-agent-loop/src/agent.ts` preStep，约 285–311 行）：① `inbox.claim(...)` 把本轮要送的用户消息从 inbox 取出；② `systemPrompt.assemble(...)` 此阶段求值所有 `text(context)` 回调；③ 才到 `agent/pre-step` waterfall（payload 带 `messages: claimed`）；④ 之后才 append `user/message` 并调模型。因此 section 回调早于 `pre-step`、早于 `user/message` 落盘，`agent.inbox` 此刻已被 claim 清空，拿不到本轮用户原话，只能读已落盘历史（`agent.session.deriveMessages()`／`snapshotEvents()` 等）、`workingDirectory`、`tools` 等。
- 备选 1：`agent/pre-step` 为 **waterfall**，`payload = {agent, messages, turn, step, signal, modelSelection}`，`messages` 是本步已领取用户消息；可返回 `{kind:'enter', messages:[...payload.messages, ...]}` 改写本步模型输入。`agent.inject(input)` 只进下一步（当前批已 claim），pre-step 回调里调 `inject` 不影响当前步。
- 备选 2：提示词引导模型主动调 `memory_search`，在 section 里只写静态指南 + 当前 cwd + 记忆条目索引。

### 结论

**备选可用**。`systemPrompt.section()` 本身可用（只读已落盘历史、工作区、配置）；「自动便签注入」（需要本轮用户原话的召回）必须走备选 1 的 `agent/pre-step` 返回 `enter`，否则拿不到本轮原话。

### 采用方案（待裁决）

- 静态指南、cwd、记忆索引走 `ctx.systemPrompt.section()`（同步文本回调，控制体积，保持确定性，避免 prompt 缓存抖动）。
- 自动便签（若用户批准破例）走 `agent/pre-step` waterfall：读 `payload.messages` 的当前用户原话，按计划书 4.4 组装便签，返回 `{kind:'enter', messages:[...payload.messages, injected]}` 只注入当前步；必须处理只注入一次、别重复注入、别破坏默认 `next()` 的语义。
- **冲突**：计划书 459 行第一条「只用 ctx.systemPrompt.section() 注入，不监听 system-prompt/assemble，**不改写 agent/pre-step**」，而 351 行又要求「用 section 注册便签生成函数……用当前消息检索出的事实卡」。实测证明 section 拿不到当前消息，两条要求不可同时满足，必须显式裁决：
  - **选项 (1)**（主代理建议）：批准破例，自动便签允许使用 `agent/pre-step` 返回改写（这是「自动注入」的核心）。
  - **选项 (2)**：不破例，注入只做「静态便签 + 提示词引导模型调 `memory_search`」，自动便签降级为半自动。
- **待用户／SOTA 裁决**；在裁决前不得按选项 (1) 编码。

---

## 6. 六、工作区路径来源

### 实测证据（`recon-events.md` 第 3 节）

- `ctx.workingDirectory.get(session): string`（`@deepseek-ai/dsh-working-directory/src/index.ts:162`）：读投影状态或 `defaultDirectory`，**同步**、无文件系统 I/O；另有 `host(session)` 与 `ensure(agent, signal?)`（异步校验／恢复目录）。
- `session.header.cwd?: string`（实时 `SessionHeader`）：会话创建时的 canonical 目录，是 `workingDirectory` 投影的初值；之后可被 session 事件 `workspace-root/change{cwd}` 更新，所以当前值以 `workingDirectory.get(session)` 为准。
- section 回调里 `context.session` 与 `context.agent.session` 都可用，可直接 `ctx.workingDirectory.get(context.session!)`。
- 无会话时无契约（`get(null)` 类调用不在契约内）；`workingDirectory` 的 `defaultDirectory` 行为未验证。

### 结论

**可用**。

### 采用方案

- 优先 `ctx.workingDirectory.get(session)`；取不到或该进程无会话时用 `session.header.cwd` 兜底；都没有按计划书 4.9 归到 `global`。路径规范化按计划书 424 行规则（绝对路径、反斜杠转正斜杠、去末尾斜杠、Windows 转小写）。
- 在 `agent/created`、`pre-step`、section 回调中统一从一个 `lib/scope.js` 函数取路径，避免多处口径不一。

---

## 7. 七、插件运行时能否列出工具或服务

### 实测证据（`recon-events.md` 第 4 节）

- 工具：`ctx.tools.getAll(scope?: ScopeKey): readonly ToolDefinition[]`（`@deepseek-ai/dsh-tools/src/index.ts:387`）、`get(name, scope?)`；`ScopeKey = object`，传 `agent` 即可。`subsystems/tools.md:303,307`：AgentLoop 每步前调用 `ctx.tools.getAll(agent)`；**native root 下返回该 scope 可见的全部工具；PTC root 下只有 `[run_code]`**；无 root 的 scope 会抛 `ToolRegistryUnavailableError`。列工具用 `getAll(agent).map(t => t.name)`，别对工具对象做 JSON 序列化。
- 服务：Cordis 服务即 `ctx.<name>`（已 inject）或 `ctx.get('<name>')`（可选，需判空）；没有「列出全部服务名」的公开插件 API。与 dsh-soul 相关的键：`tools`、`systemPrompt`、`sessionQuery`、`sessionPersistence`、`workingDirectory`、`agents`、`pluginManager`、`commands`、`skills`、`schedule`、`llm`、`storage`、`storageDomain` 等；探针 `services` 字段对 `tools`／`systemPrompt`／`llm`／`webServer`／`sessionQuery`／`pluginManager` 等 16 个键返回 `object`，`agent`、`plugins`、`prompt`、`uiConversation` 四个为 `null`。
- 已加载插件：`ctx.pluginManager.listPlugins(): Promise<PluginInfo[]>`，`PluginInfo` 形如 `{ entryId, moduleName, meta?, enabled, fiberPhase: 'pending'|'loading'|'active'|'failed'|'unloading'|null, diagnostic?, patchId }`（或带 `readOnlyReason` 的只读行）。标注 `@Remote`，但**进程内可直接 await**；profile patch 不可读时会抛 `PLUGIN_MANAGER_PROFILE_READ_FAILED`，建议 try/catch 并用 `ctx.get('pluginManager')` 判空。主代理在插件进程内实测 `listPlugins()` 返回 **42 个**（`recon-events.md` 第 4.3 节列为未测，本文件以主代理实测为准）；`recon-llm-billion.md` 提到的 `plugin_manager list_plugins` 319 条是另一路经（inspect／bundle），口径差异未核对，列待测。
- `(ctx as any).get('工具名')` 可内省注册项，但不是承诺 API；未实测可靠返回结构。

### 结论

**可用**（用于 billion-context 与 dsh-memory 检测）；**注意** native 下同名工具注册行为未测（列待测）。

### 采用方案

- 启动时与 `agent/created` 时用 `ctx.pluginManager.listPlugins()` 查 `entryId`／`moduleName`／`meta`，结合 `ctx.tools.getAll(agent).map(t => t.name)` 判断 billion-context 与 dsh-memory 是否在场（见第 9 节）；全部 try/catch，失败时按「未检测到」处理并提示可手工开启。
- 不依赖 `(ctx as any).get` 做业务判断；PTC root 下 `getAll(agent)` 只有 `run_code` 是正常现象，检测工具时应区分 root 类型或改查 `pluginManager`。
- 同名工具注册（`memory_search`／`memory_get`／`memory_forget`）行为未实测，列为 M1 前待测；建议加前缀或与 dsh-memory 互斥，待用户裁决。

---

## 8. 八、浏览器端到 Host 的数据通道，以及模型能否触达该通道

### 实测证据（`recon-storage-web.md` 第 B、C 节）

- Host 路由：`webServer.register({ kind: 'exact' | 'prefix', path, handler(req, res, peer?), auth? }) → disposer`，handler 拿 raw `IncomingMessage`／`ServerResponse` 自己写响应；另有 `registerUpgrade`、`registerFallback`、`getOrigin`。重复 `(kind, path)` 抛错；返回 disposer 应挂 `ctx.effect`。惯例 `/api/<plugin>/<资源>`（如 dsh-video-read 的 `/api/dsh-video-read/panel`）。Web carrier 可能晚于插件 apply 组合，懒挂载写法：`if (ctx.get('webServer') === undefined) ctx.inject(['webServer'], c => mount(c)); else mount(ctx)`。
- 鉴权：`dsh-video-read` 的 `register` 未写 `auth` 却得到 401，说明**默认策略 required**，由 Connection／webServer 在 handler 之前完成准入。实测（`http://127.0.0.1:60159`）：无凭据 `GET /api/dsh-video-read/panel` → `401 Unauthorized`；加 `Host: evil.example:60159` → `403 Forbidden`；未知 `/api/dsh-soul/definitely-not-registered` → `401`（先鉴权、后匹配路由）；`GET /` → `401`。POST 未测，按同一机制推断同样先 401。
- 模型能否触达：**不能**（没有浏览器 Cookie／会话凭据的本机 HTTP 客户端一律 401；模型侧工具（bash/curl、web_fetch）都不在该浏览器会话内）。模型不能用 HTTP 管理路由读写记忆，必须由 Host 工具（如 `memory_search`）代劳；管理页专用路由可安全放在默认 auth 下。纵深防御仍要做：loopback Host 检查、写操作的 same-origin（`Sec-Fetch-Site` 或自定义头）、JSON content-type、64KB body 限长。
- Host → Client：没有面向第三方插件的「裸 `ctx.emit` 广播到浏览器」公开 API（Remote 转发是白名单 + 生成物，`subsystems/web-client.md:14,34,87`）。采用 **HTTP 短轮询**（GET 快照，页面打开期间 2–3 秒一次），不用 SSE／WS。
- Client 侧（`dsh-video-read` 活样例 + 实测 slot 目录）：`package.json` 的 `dsh.client: { platform: 'web' }`、`exports: { './client': './lib/client.js' }`；Client 是**预构建、无构建步骤**的 classic script，模块体写成 `window.__ModuleLoader__.load({ id, factory(require) { ... exports.inject = ['slots']; exports.apply = apply; return module.exports } })`，用 `require('react')`；`apply` 内 `ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'dsh-soul', order, label }, Comp))`。`settings.section` 注册字段 `{ id（必填）, order?, label? }`，实测已有 `memory(order 24)` 与 `dsh-video-read(order 140)` 等；`plugins.tab` 槽位存在（实测 occupants：`discover`、`connectors`、`builtin-plugins(20)`、`agent-presets(30)`），但**未做原型、渲染与 `PluginTabProps` 语义未验证**。

### 结论

**可用**（设置页 `settings.section` 原型级已验证；管理页 `plugins.tab` 未验证，按降级方案处理）。模型不能触达该 HTTP 通道，取记忆要走 Host 工具。

### 采用方案

- 路由：`/api/dsh-soul/panel`、`/config` 等 `kind:'exact'`，全部用默认 `auth`（不设 `anonymous`）；方法白名单 + JSON content-type + 64KB 限长；响应 `{ok:true,...}`／`{ok:false,error}`，`cache-control: no-store`、`nosniff`。
- 面板数据用短轮询；Host 侧状态放内存快照或读 SQLite，不用 SSE／WS。
- Client：新 id `dsh-soul`，`order` 建议 150 起（避开内置 `memory` 的 24 与 `dsh-video-read` 的 140），不复用 `memory` 这个 id。
- 管理页若产品坚持放在插件页：`plugins.tab` **M1 前先做原型验证**；失败则降级回 `settings.section`。
- 配置写回走 `ctx.configEditor.edit(ctx.fiber.entry, ...)`，不手写 profile YAML（`recon-storage-web.md` 第 D 节）。

---

## 9. 九、billion context 的插件 id 与工具名

### 实测证据（`recon-llm-billion.md` 第 C 节）

- 身份：`entryId = include:bili-native`，`moduleName = billion-context`，版本 `0.1.219`，`enabled:true`、`fiberPhase:"active"`、`patchId:"bili-native"`；另有常驻闸门 `entryId = include:bili-compaction-gate`（`billion-context/dsh-compaction-gate`，`patchId:"bili-compaction-gate"`，active）。`dsh.bundle.patch.yml` 明说「disabling bili-native leaves gate alive」——**勿关**。
- 不注册任何 Cordis 服务；检测只能靠工具名、命令名、插件 id／loader entry。
- 工具（实测工具表）：`compress`、`decompress`、`search_context`、`acp_status`、`acp_cache`、`acp_read_original_image`；命令：`acp`、`acp-cache`。工具是动态注册的（从旁路代理取 manifest 后 `ctx.tools.register`），代理不可达时会退化。
- 行为：不向 systemPrompt 注入（源码 `systemPrompt` 出现 0 次）；会占上下文预算（压缩摘要占位、按 `contextWindow` 判定）；只读会话事件（`session/created`、`session/event` 过滤 `session/title`），不写会话日志；用 `installNativeFetchIntercept` 与 `llm/stream` 包裹模型请求；不注册服务。
- 另一重叠：`dsh-memory@0.61.1`（`entryId: include:dsh-memory`，`moduleName: @restregular/dsh-memory`）已占用工具名 `memory_save`、`memory_search`、`memory_list`、`memory_get`、`memory_forget`、`memory_scopes`、`memory_block`、`memory_hooks`、`memory_move`；其中 **`memory_search`、`memory_get`、`memory_forget` 三个与计划书附录 C 的七工具同名**（计划书 353、499 行要求注册附录 C 的 7 个工具）。

### 结论

**可用**（可检测，可共存设计）；dsh-soul 的 LLM 调用是否会穿过其 `llm`／fetch 包裹影响，**M1 实测**。

### 采用方案

- 检测优先级：① `ctx.pluginManager.listPlugins()` 中 `entryId` 含 `bili-native`／`bili-compaction-gate` 或 `moduleName === 'billion-context'`；② 工具表同时含 `compress`／`decompress`／`search_context` 与 `acp_status`（组合最稳）；③ 命令 `acp`／`acp-cache`。不按 Cordis 服务名检测。
- 共存纪律：不调用、不重注册、不注销其工具；不把 `acp_summary_*` 合成消息当用户原话（提炼输入需过滤该前缀）；不挂 `llm/stream` 改写请求；便签设硬上限并尊重上下文预算；提炼调用不因 bili 代理不可用而失败；管理页显示「检测到 billion-context：是／否」。
- 工具重名：与 dsh-memory 的 `memory_search`／`memory_get`／`memory_forget` 冲突，重名注册行为未实测；建议加前缀（或在检测到 dsh-memory 时互斥停用），**待用户裁决**；不得在未测前假定注册会成功。
- 持久化说明：`sessionQuery` 事件是事实来源，bili 的压缩改写只影响模型看到的载荷，不影响 dsh-soul 读到的事件原文。

---

## 10. 十（附加）、插件能否读取历史会话的事件

### 实测证据（`recon-events.md` 第 5 节）

- 访问：`ctx.get('sessionQuery')`（可选，需判空）或 `inject: ['sessionQuery']` → `ctx.sessionQuery`；`cordis_inspect` 的 access 未列任何审批要求，**无审批门禁**。
- 方法（实时签名）：`listSessions(signal?)` → `SessionRecord[]`（`{header, live, persisted, formatStatus?}`，newest-first）；`readSession(sessionId)` → `{session, inheritedEventCount, events}`（完整逻辑会话日志、不使会话 live，**原话重建主入口**）；`listEvents(sessionId)`（轻量记录，无 payload）；`searchEvents({sessionId, query, filters?, limit?, cursor?})`、`searchSessions(...)`、`filterEvents(sessionId, filters)`（支持 `{kind:'type'|'seq'|'time'|'surface'|'text'}`）；`readEvent({sessionId, seq, before?, after?})`（单事件 + 上下文窗口）；`readSurface(sessionId)`（当前模型可见面，**被压缩后的面，不是原话**）；`traceSession`／`traceEvent`（血缘与替换链，`surfaceOp:'replace'`）；`observeSession(sessionId, options?)`（租约式观察，记得 `dispose`）；`filterSessions(filters)`、`readTitle`／`readTitleSnapshot`、`getListMetadata`。
- 过滤：`SessionResultFilter` 支持 `{kind:'cwd', values:[…]}`（按工作区筛旧会话），还有 `created-at`、`availability`、`parent`、`id` 等。
- 落盘：`C:\Users\<user>\.dsh\sessions\--<cwd 编码>--\session-<uuid>\session.v3.jsonl.zstd`（实测一个约 22 KB 的旧会话）；默认 zstd 压缩、逐帧校验；v1+ 用 `session.vN.jsonl[.zstd]`，已提交代际从不改名／替换／删除（`architecture.md:128`、`persistence.md:325`）。
- 原话重建：`readSession(id).events` 里 `user/message`、`assistant/message`、`tool/call`、`tool/result` 齐全；`assistant/message.data.message` 是结构化 content blocks；分叉会话有 `inheritedEventCount` 边界；长对话有 compaction（`surfaceOp:'replace'`、`sourceEventSeqs`），**要原话必须读 `events`，不要只读 `readSurface`**。`readSession` 返回全会话，长会话可能很大，优先 `searchEvents`／`filterEvents` 或按 seq 窗口局部读。

### 结论

**可用**（原话「重建」可行；旧日志格式 v3／v4 的兼容性仍需覆盖实测）。

### 采用方案

- 以 `ctx.get('sessionQuery')` 为唯一入口（判空），不直接摸 `~/.dsh/sessions` 文件、不使用 `ctx.sessionPersistence` 写日志（计划书 459 行「不往会话日志追加事件」）。
- 捕获／重建：`listSessions()` → `readSession(id)`，按 `inheritedEventCount` 切继承前缀；按 cwd 过滤旧会话用 `filterSessions({kind:'cwd', values:[…]})`；大体量会话用 `searchEvents`／`filterEvents` 先筛再取。
- 会话删除对账复用本服务：`readSession` 抛错或不在 `listSessions()` 即视为已删除，供第 4 项的降级方案使用。

---

## 11. 触发否决的条目与需要用户改写的计划书原文

| 计划书行 | 原文（节录） | 实测冲突 | 需要的改动／裁决 |
|---|---|---|---|
| 57 | 「插件数据的位置由 DSH 的 storage 服务决定」 | storage 不提供路径／目录 | 若采纳替代选项 A：改为「位置由插件在 `$DSH_HOME/state/dsh-soul/` 下自管，支持 `dataDir` 覆盖」 |
| 469 | 「在 storage 服务给定的正式路径上能否建库写入读取」 | 同上，该路径不存在 | 同上；并把「用 install_bundle 安装、安装是否执行依赖安装」的结论补全（本轮只测了 link 型） |
| 471 | 「二，storage 服务形态：文件路径、数据目录还是只有键值；只有键值时 SQLite 方案不成立，结论为『降级到 JSON 文件存储加内存检索，或放弃』」 | 实测只有键值 | 二选一改写：接受 A（允许自有 SQLite 文件），或确认走 B（降级 JSON + 内存检索，或放弃） |
| 473 | 「第二项落到『不可用且无备选』，或第五项三条路径全部不可用，则 M0 结束时不开 M1，改为重新设计，并在契约文件里写明原因」 | 第二项已落到「不可用且无备选」 | **本次触发**：M0 结束、不开 M1；改计划后再授权续做 |
| 459 | 「第一，只用 ctx.systemPrompt.section() 注入，不监听 system-prompt/assemble，不改写 agent/pre-step」 | section 拿不到本轮用户消息 | 若批准选项 (1)：改为「允许在 `agent/pre-step` 返回注入消息（仅当前步）」；否则按选项 (2) 降级为半自动 |
| 351 | 「用 ctx.systemPrompt.section() 注册便签生成函数……用当前消息检索出的事实卡和旧摘要」 | 同上 | 同上，需注明当前消息来源 |
| 442 | 「better-sqlite3，运行时备选 node:sqlite」 | better-sqlite3 加载失败 | 改为「node:sqlite（内建）；不引入 better-sqlite3」 |
| 416 | 「config.js 用 zod 校验合并后的配置」 | link 型 bundle 不安装依赖，zod 是否可 import 未实测 | 裁决依赖策略：自备兼容校验或手写校验（待测后再定） |
| 353／499 | 「注册附录 C 的 7 个工具」 | 与 dsh-memory 的 3 个工具同名 | 裁决加前缀或互斥 |

**本次裁决结果：第二项触发否决，M0 结束，不开 M1。** 用户／SOTA 需先对 A、B 及上述改动给出书面裁决并更新计划书，之后才可重新授权 M1；本文件不启动任何 M1 工作。

---

## 12. 未验证／待测清单

1. `plugins.tab` 自定义页原型：槽位存在、字段已知，但未构造页面、未验证渲染与 `PluginTabProps`（`install/update/openPage` 语义被 inspect 截断）；失败时降级 `settings.section`。
2. 同名工具注册行为：native root 下两个插件注册同名工具即覆盖、报错还是并存，未实测；涉及 dsh-memory 的 `memory_search`／`memory_get`／`memory_forget` 三个名字。
3. custom OpenAI 兼容 `fetch` 兜底通道（用户自填 baseUrl／apiKey／model）：未实测，列为 M1 前补齐；启用前需明示数据外发。
4. `agent/pre-step` 返回 `{kind:'enter', messages}` 注入消息在模型视图与 UI 中的呈现（用户气泡还是上下文块）、角色语义未实测；`agent.inject()` 的 UI 呈现同样未测。
5. zod：探针 `optionalImports` 只测了 `better-sqlite3`、`node:sqlite`、`@deepseek-ai/dsh-tools`，**未包含 zod**；按 link 型 bundle 无 `node_modules` 的同一机理推断不可用，但未实测；`storageDomain` 的 `valueSchema` 需要 zod 风格对象，兼容对象未测。
6. `install_bundle`（非 link 型）是否执行依赖安装：better 尖刺为 link 方式，只证明导入失败，未回答计划书 469 行第 1 问。
7. `DSH_HOME` 推导实际值：探针 `dshEnv` 中只有 `DSH_CLIENT_VERSION`、`DSH_PRIMARY_RUNTIME`、`DSH_USER_AGENT_SUFFIX`，**无 `DSH_HOME`**，仅证明该 Host 进程未显式设置；`config.dataDir` 覆盖路径的实现与行为未做。
8. `sessionQuery` 旧日志格式 v3／v4 兼容性、超长会话 `readSession` 的体积与耗时未测。
9. `agent/created` 的 `source: SessionStartSource` 枚举值（新建／恢复）未逐一核对。
10. `pluginManager.listPlugins()` 进程内返回 42 个（主代理实测）与 `recon-llm-billion.md` 里 `plugin_manager list_plugins` 319 条的口径差异未核对。
11. FTS5 路线：默认分词未经 `Intl.Segmenter` 预分词的中文查询不命中（`fts5Default: []` 已证）；trigram 对短于 3 个字符的查询的命中情况本机未单独测，短查询兜底方案未定；外部内容表 + 触发器与 trigram 的组合未设计未测。
12. billion-context 的 `llm/stream`／fetch 包裹对 dsh-soul 提炼调用的实际影响未实测（推断仅轻微）；`purpose`／`sessionId` 是否被校验未测。
13. HTTP 写接口（POST）未带凭据的行为只测了 GET，POST 为推断同样 401。
14. `workingDirectory` 在无会话／全局场景下的 `defaultDirectory` 行为未验证。
15. `(ctx as any).get('工具名')` 的可靠返回结构未测（非承诺 API）。

---

## 13. 证据与复现

- 侦察报告（只读，均 2026-12-25）：
  - `docs/recon-events.md`：第 1 节四类事件；第 2 节 `systemPrompt.section()` 签名与求值时机；第 3 节工作区；第 4 节工具／服务／插件列举；第 5 节 `sessionQuery` 与历史事件；第 7 节未决清单。
  - `docs/recon-llm-billion.md`：第 A 节 `ctx.llm` 契约与调用流程；第 B 节内部 HTTP 不可行；第 C 节 billion-context 身份／工具／包裹行为；第 D 节 dsh-memory 重叠。
  - `docs/recon-storage-web.md`：第 A 节 storage 形态与落盘证据；第 B 节 `webServer.register` 与 401／403 实测、轮询；第 C 节 Client 加载与 slot 注册；第 D 节配置持久化；第 E 节未决。
- 探针结果：
  - `spike/m0-probe/probe-result.json`：`versions`、`sqlite`（`available`、`exports`、`sqliteVersion`、`jsonExtract`、`fts5`、`fts5Default`）、`optionalImports`（`better-sqlite3`、`node:sqlite`、`@deepseek-ai/dsh-tools`）、`services`、`toolRegister`、`systemPromptSection`、`stage: "async-done"`。
  - `spike/m0-better/better-result.json`：`loaded:false`，`MODULE_NOT_FOUND`（`better-sqlite3`）。
  - 探针源码：`spike/m0-probe/index.js`（`:memory:` 建表、JSON、FTS5 trigram／默认分词、bm25 查询逻辑）、`spike/m0-probe/package.json`、`spike/m0-probe/cordis.patch.yml`；`spike/m0-better/package.json`（声明 `better-sqlite3@^12.4.1` 但无 `node_modules`）、`spike/m0-better/index.js`、`spike/m0-better/cordis.patch.yml`。
- 计划书原文恢复文件：`.dsh-ref/b4-original.txt`（行首编号即计划书行号；引用的 57、351、353、416、442、459、469、471、473、499 行均可在该文件检索到），另有 `.dsh-ref/plan-v1-tail.txt`。
- 运行时证据来源：对运行中 Host 的 `cordis_inspect`（`host Service.listService`、`host Event.listEvents`）实时查询；`@deepseek-ai/dsh-*` 源码来自 `<DSH_INSTALL>/resources/app.asar` 只读解包；本机目录 `C:\Users\<user>\.dsh\storages`、`C:\Users\<user>\.dsh\sessions`、`C:\Users\<user>\.dsh\cache\dsh-video-read` 的实际列表。
- 复现注意：探针与 better 尖刺为临时 link 型本地 bundle；复现前确认不覆盖任何 DSH profile 配置、不安装／卸载插件；本轮未发带凭据请求、未写入任何密钥。
