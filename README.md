# 灵魂记忆（dsh-soul）

面向 DeepSeek Harness（DSH）的本地优先长期记忆插件：把值得记住的事存在本机 SQLite，在需要时自动想起，并且能回到原话核对出处。

- 版本：**0.1.0**（MIT）
- 仓库：<https://github.com/Kuest10n/dsh-soul>（tag `v0.1.0` 为初始快照）
- 包名：`@local/dsh-soul`（本地包，**未发布到 npm**；`private: true`）
- 运行环境：DSH 0.3.0-rc.5 Desktop（Host 进程内建 `node:sqlite`，零第三方依赖）

> 当前状态：M0–M6 已实现并通过单测（存储、检索、自动注入、捕获提炼、7 个工具、管理页、billion context 共存、文档）。干净机器/新 profile 上按本 README 的完整安装冒烟仍需人工验收（见「已知局限」）。

## 特性

- **本地 SQLite 存储**：数据落在本机 `~/.dsh/state/dsh-soul/soul.db`（WAL），检索与更新全部在本机完成。
- **四类记忆 + 作用域**：`profile`（画像，每 scope 唯一）、`lore`（世界书，关键词触发）、`fact`（事实）、`episode`（进展/经历）；作用域为 `global` 或 `project:<工作区路径>`。原话档案同样按工作区隔离（项目会话的原话不会出现在其他项目或全局查询中）。
- **自动便签注入**：静态「记忆使用引导」通过 `ctx.systemPrompt.section()` 注册；每轮对话由 `agent/pre-step` 追加一条带来源标识（`source.kind='dsh-soul'`）的合成 UserMessage 便签（画像 → 最近进展 → 世界书 → 相关事实）。默认标准档预算 1500 token、安全系数 0.85（生效上限 1275），按分项 caps/limits 逐项截断。
- **自动捕获与提炼**：监听会话事件与空闲状态（`session/event`、`agent/status`、30 秒定时器），按 `turnsPerJob` / `idleMinutes` / `minIdleMessages` 攒批，调用 DSH 内部模型或 OpenAI 兼容接口提炼成结构化记忆。
- **审核与隐私闸门**：敏感内容拦截（常见 token 家族、自然语言口令、Bearer、编码隐藏密钥、密钥/令牌/隐私模式等；对零宽字符、content/data/keys 跨边界拼接同样生效）并记打码审计；导入与实时原话捕获同样过闸门；`strictReview` 开启时模型写入全部进待审；注入/投毒检测；默认自动入库，可在管理页逐条审批、编辑、归档、固定、恢复历史版本。`llm.openai.baseUrl` 只接受不含内嵌凭据的 http(s) URL，本机/局域网 http 可用；这是配置信任模型，填写的任意第三方主机都会收到请求与 API Key，请只配置你信任的模型端点。
- **7 个工具**：`soul_memory_search`、`soul_memory_get`、`soul_memory_add`、`soul_memory_update`、`soul_memory_forget`（软归档）、`soul_memory_search_raw`、`soul_memory_read_raw`（按 `offset/nextOffset` 分页读原话）。两个原话工具只检索/读取当前工作区会话的原话。模型/工具只能修改本轮被允许的条目，敏感放行只对管理页（ui）开放。
- **管理页**：5 个新类型——协作规范、用户偏好、背景资料、经验教训、会话摘要，加上原话、待确认、已拦截；旧类型的分类只在库里仍有对应活跃行时出现并标「（旧）」（事实 / 画像 / 摘要）；支持搜索/筛选/分页、审批/批量审批、编辑、归档/恢复、固定、版本历史与恢复、导出/导入、清空原话、同步删除原话、清除已删原话、重新提供全文后放行已拦截的记忆（原话拦截记录只保留打码审计，不能放行为记忆）。中英文界面（跟随 DSH 语言）。
- **与 billion context 共存**：自动/开/关三档；检测到长上下文插件时切换紧凑档（预算 500、更小 caps/limits）；原话回查工具照常可用；存储完全独立。

## 安装

`@local/dsh-soul` 是本地 bundle，不通过 npm 发布。安装由 DSH 的插件管理完成：

1. 准备本目录（`dsh-soul/`，含 `package.json`、`cordis.patch.yml`、`index.js`、`lib/`、`locale/`、`icon.svg`）。
2. 在 DSH Desktop 0.3.0-rc.5 中打开 **Plugins（插件）面板 → 添加插件**，选择本目录；或由主代理调用 `plugin_manager` 的 `install_bundle`，目标为本地路径/`@local/dsh-soul`。不需要、也不要手工改 DSH profile 目录或 `package.json`。
3. 确认插件处于 enabled / active。若刚替换过本目录的文件（开发场景下 profile 里是指向本目录的符号链接），对插件执行一次禁用→启用或重启 DSH Desktop 让 Host 重新 `apply`。
4. 冒烟检查：对话中应能看到 `soul_memory_*` 工具；产生记忆后，Host 日志出现 `[dsh-soul] inject note tokens~=…`；DSH 设置中出现「灵魂记忆」管理页；插件启用后首次需要存储时创建数据库文件。

停用与卸载同样交给 DSH 插件管理；卸载插件不会自动删除已产生的数据文件，需要时手动删除数据库（见「保留与删除」）。

## 配置

配置写在 DSH 该插件条目的 `config`（profile 的 `cordis.patch.yml` 中 `dsh-soul` 行的 `config`，或插件配置编辑处）。所有键可省略，缺省值如下（`lib/config.js`）；非法值会回退默认并记日志。

```yaml
- insert:
    - id: dsh-soul
      name: '@local/dsh-soul'
      config:
        dbPath: ''            # 空 = ~/.dsh/state/dsh-soul/soul.db；可填绝对路径或 ':memory:'
        capture:
          enabled: true       # 自动捕获/提炼总开关
          turnsPerJob: 10     # 每攒够多少轮对话形成一个提炼任务
          idleMinutes: 10     # 空闲多久触发
          minIdleMessages: 4  # 至少多少条消息才触发空闲提炼
          maxMessageChars: 1500   # 单条原话落库/送模型的最大字符
          maxInputChars: 24000    # 一次提炼输入总字符上限
          maxPendingJobs: 20      # 待处理任务上限（超限合并相邻 pending）
          maxAttempts: 5          # 任务最大尝试次数
          strictReview: false     # true = 模型写入一律进待审（pending）
        inject:
          enabled: true
          budgetTokens: 1500          # 标准档预算
          compactBudgetTokens: 500    # 紧凑档预算
          safetyFactor: 0.85          # 实际生效上限 = floor(预算 × 系数)
        caps:                 # 分项 token 上限（标准 / 紧凑）
          standard: { profile: 300, episode: 250, lore: 200, fact: 120 }
          compact:  { profile: 160, episode: 150, lore: 120, fact: 80 }
        limits:               # 分项条数上限（标准 / 紧凑）
          standard: { profile: 2, episode: 2, lore: 4, fact: 8 }
          compact:  { profile: 2, episode: 1, lore: 2, fact: 3 }
        raw:
          maxChars: 4000      # 单条原话保留/读取上限
          retentionDays: 0    # 预留：当前版本未实现按天自动过期（见「已知局限」）
        dedup:
          reviewThreshold: 0.4    # 相似度达到该值标记待审候选
          duplicateThreshold: 0.6 # 达到该值判重
        decay:
          enabled: true
          daysUnused: 90      # 长期未用且重要度低于阈值的记忆可标记过期（stale）
          minImportance: 2
          staleMinRelevance: 0.7
        search:
          maxCandidates: 2000
          bigramFallbackMinRel: 0.5
        llm:
          provider: auto      # auto | openai | none；auto 优先用 DSH 内部模型，未配置则跳过提炼
          model: ''           # 空 = 使用 DSH 默认模型（auto 时）
          maxOutputTokens: 1500
          openai: { baseUrl: '', apiKey: '', model: '' }   # provider=openai 时 baseUrl 必填；须为不含用户名/密码的 http(s) URL（允许本机/局域网 http；第三方主机由你信任）
          remote: { sendHistory: false }  # true 才允许第三方通道收到相似记忆候选
        embedding:
          provider: none      # 预留；当前检索为关键词/FTS，不调用向量
          openai: { baseUrl: '', apiKey: '', model: 'bge-m3' }
        coexist:
          mode: auto          # auto | on | off
          longContextPluginIds: []   # 额外的长上下文插件 id/moduleName 匹配
          longContextToolNames: []   # 额外的长上下文工具名（精确匹配）
```

说明：LLM 未配置时，捕获任务不会认领/调用模型，注入、工具、管理页仍正常工作。

## 管理页动作映射（面板 v4）

换肤不改功能：旧管理页的每个动作在新面板里都能找到入口。服务端没有的动作不再出现在界面上（下方标注「服务端无此动作」的是删除项，不是隐藏项）。

| 旧面板动作 | 新面板位置 |
| --- | --- |
| 页签：画像 / 世界书 / 事实 / 进展 | 分类栏：画像 / 世界书 / 事实 / 经验教训（`lesson`，原进展）/ 待确认 / 已拦截 / 原话 |
| 新建记忆（逐类） | 页头「新建记忆」对话框；类型：协作规范 `rule`、用户偏好 `preference`、背景资料 `lore`、经验教训 `lesson`、会话摘要 `summary`（原话不可手工新建） |
| 编辑记忆 | 卡片 →「编辑」 |
| 单条审批 / 拒绝 | 待确认卡 →「批准 / 拒绝」 |
| 批量审批 / 批量拒绝 | 待确认顶部的批量条（含全选 / 清空） |
| 归档 / 取消归档 | 卡片 →「归档」（确认后执行）；已归档卡片上显示「恢复」 |
| 固定 / 取消固定 | 卡片右上角星标（点按切换）；编辑对话框里的「置顶」复选框同样可用 |
| 版本历史与恢复 | 卡片 →「历史」 |
| 彻底删除（已归档） | 卡片 →「彻底删除」（红字 + 二次确认） |
| 查看原话 | 卡片 →「查看原话」，跳到原话页并按该会话筛选 |
| 已拦截：放行为记忆 | 已拦截卡 →「转为待确认」 |
| 已拦截：丢弃 | 已拦截卡 →「忽略」 |
| 导出（含敏感原文） | 维护区 →「导出备份 / 导入备份」→ 导出，勾「包含敏感原文（不脱敏）」后二次确认 |
| 导入（文件 / 粘贴文本） | 维护区 →「导出备份 / 导入备份」→「导入文件 / 导入文本」 |
| 重新检测过时 | 维护区 →「过时与衰减」→「重新检测」 |
| 归档全部疑似过时 | 维护区 →「过时与衰减」→「归档疑似过时」 |
| 清全局原话档案 | 维护区 →「原话维护」 |
| 清空当前会话原话 | 维护区 →「原话维护」→「清空当前会话」 |
| 同步删除原话 | 维护区 →「原话维护」→「同步删除」 |
| 彻底删除已清空原话 | 维护区 →「危险操作」组 |
| 清理过期待确认 | 服务端无此动作，已从界面移除 |
| 重建索引 | 服务端无此动作，已从界面移除 |
| 清空所有记忆 | 服务端无此动作，已从界面移除 |

范围筛选也换了形态：范围多选默认「全部范围」，部分选中显示「已选 N 项」；筛选行保留状态下拉（活跃 / 已归档）。

## 与 billion context 共存

共存检测由 `lib/billion.js` 封装，三档开关 `coexist.mode`：

| 档位 | 行为 | 便签预算（默认） |
| --- | --- | --- |
| `auto`（默认） | 自动检测；检测到长上下文插件在场 → 紧凑档；未检测到 → 标准档，并在界面提示「如已安装请手动开启」 | 500 / 1500 |
| `on` | 无论是否检测到，强制紧凑档 | 500 |
| `off` | 无论是否检测到，强制标准档 | 1500 |

检测来源：

- **插件列表**：`ctx.pluginManager.listPlugins()`。命中规则：插件 id 匹配 `bili-native` 或 `bili-compaction-gate`；`moduleName` 为 `billion-context` 或 `billion-context/dsh-compaction-gate`；或命中 `coexist.longContextPluginIds`（id 包含，或 moduleName 严格相等）。
- **工具列表**：`ctx.tools.getAll(agent)`。内置识别要求 bili 的锚点工具（`acp_status` / `acp_cache` / `acp_read_original_image`）与通用工具（`compress` / `decompress` / `search_context`）同时在场；`coexist.longContextToolNames` 精确匹配任一即命中。
- **重检时机**：插件启动时检测一次；每次 `agent/created` 重新检测（serial，让首个 pre-step 看到最新档位）；每次注入时若距上次检测超过 10 秒也会重检。检测只是进程内只读列表 + 字符串匹配，失败只记 debug 日志并按「未检测到」降级，不抛错、不阻塞会话。
- **日志**：每次实际注入便签记一条 info：`[dsh-soul] inject note tokens~=123/1500 mode=standard scope=global safety=0.85 cap=1275`（紧凑档为 `/500 … mode=compact … cap=425`）。不记录便签正文。
- **原话回查**：`soul_memory_search_raw` / `soul_memory_read_raw` 等 7 个工具在紧凑档下照常可用。
- **存储独立**：与 billion context 不共享数据库、表或文件；不向会话日志追加事件、不修改会话日志。
- **界面提示**：`runtime.describeCoexist()` 返回 `{ mode, detected, effective, sources:{plugin,tool}, hint }`，`hint='manual_enable_when_installed'` 表示自动模式未检测到，管理页据此提示手动开启（`snapshot.coexist` 由宿主接线，见 `docs/m6-contract.md`）。

## 数据存储位置与隐私

- **位置**：`~/.dsh/state/dsh-soul/soul.db`（可用 `dbPath` 覆盖；相对路径不支持语义保证，建议绝对路径）。目录不存在时首次注入/使用时创建。另有 WAL 伴随文件（`-wal`、`-shm`）。
- **只存本机**：记忆、原话、历史版本、拦截审计、任务队列都在该 SQLite 文件内；不上传、不作为遥测。导出文件由用户自己保存。
- **哪些数据会发给模型**：仅在自动提炼/摘要任务中，把当前任务覆盖的对话原话片段（经 `maxMessageChars`/`maxInputChars` 截断）与提炼提示发给已配置的 LLM 通道（DSH 内部模型，或你显式配置的 OpenAI 兼容接口；请求会发往 `baseUrl` 指定的主机，含 API Key，请只配置可信端点）。相似记忆候选**仅当**走 DSH 内部通道或显式设置 `llm.remote.sendHistory: true` 时才发送（最多 5 条、每条 200 字、过敏感检查）；第三方通道默认只发当前任务原话。注入便签只进本机会话上下文，不产生网络请求。
- **敏感拦截**：疑似密钥/令牌/隐私模式的内容被拒收（工具/模型/管理页审批、导入的每条记忆）并记审计（只存打码预览，最多 50 条）；导入命中整条拒绝、不入库也不写历史。实时捕获与管理页导入的原话同样拦截，不入原话库/FTS、不覆盖已有行。管理页可对记忆显式重新提供全文后「放行」为待审（`sensitive_released`）；审批时按当前规则复扫，命中者默认拒绝，只有管理页在敏感批准确认框中勾选确认（请求显式带 `confirmSensitive: true`）后才可见；原话拦截记录不能放行为记忆。注入/投毒检测命中的更新会退回待审。
- **导出脱敏**：管理页导出默认脱敏（敏感记忆正文只留前 2 个码点 + `*`、`data` 置空、`keys` 打码并清空派生索引、原话正文/会话 id 命中时打码并标 `sensitiveRedacted`）；只有显式选择包含敏感内容才原样导出 `installationId` 与原文。导入的数据一律进待审，敏感条目被拒收。
- **不修改会话日志**：插件不向 DSH 会话日志追加事件，不写 `session*`；原话是插件自己的副本并随会话工作区归属 scope，删除/清空只影响插件数据库。

详见 [docs/DETAIL.md](docs/DETAIL.md)。

## 保留与删除

| 数据 | 默认保留 | 清理方式 |
| --- | --- | --- |
| 原话（`raw_messages`） | 长期（`raw.retentionDays` 当前未生效，见已知局限） | 管理页「清空原话」（按会话/全部，软删 `deleted=1`）、「同步删除」（按 DSH 活跃会话快照，把已不存在的会话原话置软删；快照不可用时安全拒绝）、「清除已删原话」（物理删除 `deleted=1` 行）。`maxChars` 限制单条长度。**升级提示**：旧库（schema v1）的原话在迁移时全部归 `global`，升级后项目会话的原话工具（严格按项目 scope 查询）看不到这些升级前的历史原话；新产生的项目原话按工作区正常隔离。 |
| 记忆（`memories`） | 长期 | 归档 = 软删（`archived=1`，不再注入/检索）；管理页「彻底删除」仅对已归档条目物理删除，并一并删除其历史。模型工具的 `soul_memory_forget` 也只是软归档。 |
| 历史版本（`memory_history`） | 随记忆 | 每次新增/修改/归档/恢复/恢复版本/固定都会追加一行；当前只在彻底删除该记忆时一并清理，无按天清理。 |
| 拦截审计（`blocked_audit`，存于 `meta`） | 最近 50 条 | 新拦截追加后只保留最新 50 条（打码预览，不含全文）。 |
| 提炼任务（`jobs`） | 完成后保留状态记录 | 合并相邻待处理任务时删除被合并的 pending 行；`done`/`dropped` 行保留用于去重与恢复判断。 |
| 数据库整体 | 手动 | 停用/卸载插件不会自动删库；需要彻底清除时停用插件后删除 `soul.db` 及其 `-wal`/`-shm` 文件。 |

## 开发与测试

```bash
# 定向（M6 相关）
node --test test/billion.test.js test/runtime.test.js test/runtime-perf.test.js test/inject.test.js
# 全量（Node 24 下不要用目录形式 node --test test/）
node --test test/*.test.js
# 重建浏览器端单文件产物（修改 lib/client/* 后）
node scripts/build-client.mjs
```

- 零外部依赖，测试用 `node:test` + 真实 `:memory:`/临时 SQLite；运行环境需 Node 22.5+（DSH 0.3.0-rc.5 内建 `node:sqlite`）。
- 目录：`index.js`（Host 接线）、`lib/`（runtime / inject / billion / capture / llm / tools / wiring / admin / http / store/* / client/*）、`lib/client.js`（构建产物）、`test/`、`docs/`、`locale/`、`icon.svg`、`cordis.patch.yml`。
- 文档：`docs/m6-contract.md`（共存、日志、接入）、`docs/m2-contract.md`（注入）、`docs/m3-capture-contract.md`（捕获/提炼）、`docs/m4-tools-contract.md`（工具）、`docs/m5-admin-contract.md` / `docs/m5-ui-contract.md`（管理页）、`docs/m1-*-contract.md`（存储/检索/注入）、`docs/DETAIL.md`（说明与隐私/局限/保留）、`docs/verify/`（验收记录）。

## 已知局限

- **检索是关键词/FTS**：没有向量语义检索；`embedding` 配置为预留，当前不生效。中文短查询依赖 bigram 回退。
- **数据库驱动**：使用 Node 内建 `node:sqlite`（`DatabaseSync`）；`better-sqlite3` 在本地 bundle 下不可用（原生模块不会随 link 型安装自动构建），因此不引入。需要 Node 22.5+ 的 DSH 0.3.0-rc.5。
- **会话删除事件不可监听**：DSH 没有可订阅的会话删除事件，管理页提供「同步删除原话」手动对账（通过 `sessionQuery.listSessions()` 的活跃会话快照，把 DSH 中已不存在的会话原话置软删），不保证实时；快照未就绪或过期时返回 `active_sessions_unavailable` 并安全拒绝，不会误删。
- **`raw.retentionDays` 未生效**：配置键与校验存在，但当前版本没有按天自动过期逻辑；清理请用管理页操作或手动删库。
- **管理页与干净安装验收**：浏览器端单文件产物需在修改 `lib/client/*` 后用 `scripts/build-client.mjs` 重建；开发 profile 已在真实 DSH Desktop GUI 中完成管理页基础交互验收（页面加载、语言切换、设置展开、待审列表、搜索无结果/命中/清除，见 `docs/verify/verify-audit-20261225-1305.md`）。审批/拒绝/新增/编辑/导入导出等写操作的真实 GUI 交互，以及干净 profile/机器按 README 的完整安装冒烟仍待人工完成。
- **LLM 提炼质量依赖所配模型**：未配置模型时不提炼（仅保留原话与手动工具写入）；提炼结果是模型生成，可能漏记/错记，重要记忆请在管理页核对。
- **紧凑档检测的边界**：PTC root 下 `getAll(agent)` 只返回 `[run_code]`，工具名层可能检测不到；插件层仍生效。只有工具可见而插件不可见的部署可在 `auto` 未检测到提示下手动切 `on`，或配置 `longContextToolNames`。
- **不保证跨设备同步**：数据只在本机 SQLite；迁移用管理页导出/导入（导入进待审）。

## 版本

0.1.0（2026-12）：首个功能完整版本——本地 SQLite 记忆、自动便签注入、捕获提炼、7 个工具、管理页、billion context 共存、隐私/保留文档。变更见 [docs/DETAIL.md](docs/DETAIL.md) 末尾。

---

*English (brief)*: **dsh-soul** ("Soul Memory") is a local-first long-term memory plugin for DeepSeek Harness 0.3.0-rc.5: SQLite (`node:sqlite`) storage, per-turn memory notes, automatic capture/extraction, 7 `soul_memory_*` tools, and a management page. It coexists with billion context (compact 500-token budget when detected; `coexist.mode: auto|on|off`). Package `@local/dsh-soul` v0.1.0, MIT, not published to npm; install as a local bundle via DSH Plugins → Add plugin. Docs: [docs/DETAIL.md](docs/DETAIL.md), [docs/m6-contract.md](docs/m6-contract.md).
