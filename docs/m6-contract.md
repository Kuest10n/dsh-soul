# dsh-soul M6 契约：billion context 共存检测、注入日志与文档

时间：2026-12-25（M6）。范围：`lib/billion.js`（新建）、`lib/runtime.js`（接入）、`test/billion.test.js`（新建）、`test/runtime.test.js` / `test/runtime-perf.test.js`（补断言）、`README.md`、`docs/DETAIL.md`、`docs/verify/verify-m6-*.md`。
不在本子代理写范围：`lib/admin.js`、`lib/client/*`、`lib/http.js`、`lib/wiring.js`、`index.js`、`lib/config.js`、`package.json`（`snapshot.coexist` 由 lead 接入，见第 8 节）。

## 1. 实测依据

| 事实 | 依据（docs/*） |
| --- | --- |
| 运行时能列插件：`ctx.pluginManager.listPlugins()`（`@Remote` 但可进程内直接 await），返回条目含 `entryId` / `moduleName` / `meta` | `docs/api-found.md:21`、`:202`；`docs/recon-events.md:19` |
| 运行时能列工具：`ctx.tools.getAll(agent)` 返回 `ToolDefinition[]`，取 `.name`；native root 下是该 scope 全部可见工具，**PTC root 下只有 `[run_code]`**；无 root 的 scope 会抛 `ToolRegistryUnavailableError` | `docs/api-found.md:191`、`:203`；`docs/recon-events.md:185-189` |
| billion context（bili 主插件）注册的工具名（实测工具表）：`compress`、`decompress`、`search_context`、`acp_status`、`acp_cache`、`acp_read_original_image`；**不注册任何 Cordis 服务**，只能靠工具名 / 命令名 / 插件 id / loader entry 检测；工具是动态注册的（从旁路代理取 manifest），代理不可达时会退化 | `docs/recon-llm-billion.md:200-215`；`docs/api-found.md:238` |
| 存在 `agent/created` 事件：`payload {agent, source, signal?}`，**serial** 模式（可返回 Promise，阻塞后续监听器） | `docs/recon-events.md:71`；`docs/api-found.md:124` |
| 会话删除事件不可监听（删除改用 `sessionQuery` 周期对账 + 归档事件降权） | `docs/api-found.md:18`；`docs/recon-events.md:16` |
| 注入通道（M0 裁决后的现行实现）：静态引导走 `ctx.systemPrompt.section()`；动态便签走 `agent/pre-step` 追加一条 `source.kind='dsh-soul'` 的合成 UserMessage；不监听 `system-prompt/assemble` | `docs/m2-contract.md:10-11`、`:125`、`:15` |
| 配置键：`coexist: { mode: 'auto', longContextPluginIds: [], longContextToolNames: [] }`；`inject: { budgetTokens: 1500, compactBudgetTokens: 500, safetyFactor: 0.85 }` | `lib/config.js:31`、`:9`（只读） |

## 2. 设计（lib/billion.js，206 行，零依赖，只读不写）

导出：

- 常量：`BILI_PLUGIN_ID_PATTERN = /bili-native|bili-compaction-gate/i`、`BILI_MODULE_NAMES = ['billion-context', 'billion-context/dsh-compaction-gate']`、`BILI_TOOL_ANCHORS = ['acp_status', 'acp_cache', 'acp_read_original_image']`、`BILI_TOOL_GENERIC = ['compress', 'decompress', 'search_context']`、`HINT_MANUAL_ENABLE = 'manual_enable_when_installed'`、`COEXIST_MODES = ['auto', 'on', 'off']`、`DEFAULT_TTL_MS = 10000`。
- 纯函数：`normalizeCoexistConfig(config)`（接受完整配置或 `coexist` 子对象；非法 mode 回退 `auto`；两个数组 trim/去空/去重）、`matchPlugin(plugin, customIds)`、`matchToolNames(names, customNames)`、`decideEffective(mode, detected)`。
- 工厂：`createBillionDetector({ config, ctx, log, deps, ttlMs, now })` → `{ detect({agent}?), ensureDetected({agent}?), describe(), invalidate() }`。

检测三层：

1. **启动时检测**：`applyRuntime` 创建 runtime 后立即调用 `runtime.refreshCoexist()`（= `detect()`），不阻塞 apply；失败只记 debug。
2. **每次 agent 创建时重检**：`applyRuntime` 注册 `ctx.on('agent/created', payload => refreshCoexist(payload?.agent))`。因为 `agent/created` 是 serial 模式，监听器返回 `detect()` 的 Promise（内部不抛，失败 resolve `undefined`），让后续监听器与首个 `agent/pre-step` 看到最新档位；Promise 不会等太久——检测只是两次进程内只读列表调用，单次 `getAll(agent)` / `listPlugins()`。注册失败只记 debug（沿用启动检测 + TTL 重检）。
3. **配置/自定义名单层**：`coexist.longContextPluginIds` 命中规则 `id.includes(x) || mod === x`；`coexist.longContextToolNames` 精确匹配工具名（任一命中即触发）。配置每次 `detect()` 实时读取（热更新生效，无需重建 detector）。

插件层命中规则（`sources.plugin` 记录 `entryId || id || moduleName`）：

- 插件 id 匹配 `/bili-native|bili-compaction-gate/i`；
- `moduleName` 等于 `billion-context` 或 `billion-context/dsh-compaction-gate`；
- 自定义 `longContextPluginIds`：`entryId`/`id` 包含，或 `moduleName` 严格等于。

工具层命中规则（`sources.tool` 记录实际命中的工具名）：

- 内置名采用**锚点 + 通用名同时在场**：至少一个 `BILI_TOOL_ANCHORS`（`acp_status` / `acp_cache` / `acp_read_original_image`）**且**至少一个 `BILI_TOOL_GENERIC`（`compress` / `decompress` / `search_context`）才判定命中。理由：bili 的工具是动态注册的（代理不可达时退化），单个 `compress` 或单个 `acp_status` 可能是别的插件/内置工具，两者同时在场的误报最低；`acp_status` 是 bili 独有的强信号但单独出现时不足以证明长上下文压缩在场。
- 自定义 `longContextToolNames`：工具名精确匹配任一即触发（不要求锚点组合），便于用户覆盖工具改名或 PTC root 场景。
- 已知局限：PTC root 下 `getAll(agent)` 只有 `[run_code]`，内置工具名检测会落空；此时插件层（`listPlugins` 不受 root 影响）仍能命中；若某部署只有工具可见、插件不可见且处于 PTC root，自动模式会判未检测到 → 界面提示「如已安装请手动开启」→ 用户可切 `on` 或配置 `longContextToolNames: ['run_code']`。不伪造工具名。

源获取顺序（`deps` 优先，便于单测）：插件层 `deps.pluginManager` → `ctx.get('pluginManager')`（非空）→ `ctx.pluginManager`；工具层 `deps.tools` → `ctx.get('tools')`（非空）→ `ctx.tools`。`listPlugins()` 兼容 Promise / 数组 / 函数；`getAll(agent)` 在 agent 存在时传 `agent`，否则无参调用，兼容返回函数或数组；若返回 Promise 则 debug 跳过（真实 `getAll` 同步，Promise 只可能是测试替身或 API 变化，宁可不判也不阻塞）。`ctx.get` / 属性 getter 抛错时静默按源不可得跳过；列表方法抛错时 `log.debug('长上下文插件检测失败（按未检测到处理）：…')` / `log.debug('长上下文工具检测失败（按未检测到处理）：…')`，降级为未检测到，绝不抛。

开关优先级（`decideEffective(mode, detected)`）：

| `coexist.mode` | 检测到 | 未检测到 | `describe().effective` | `describe().hint` |
| --- | --- | --- | --- | --- |
| `on` | 任意 | 任意 | `compact`（预算 500） | `null` |
| `off` | 任意 | 任意 | `standard`（预算 1500） | `null` |
| `auto` | 是 | — | `compact`（预算 500） | `null` |
| `auto` | — | 否 | `standard`（预算 1500） | `manual_enable_when_installed` |

`opts.mode`（runtime 测试注入）仍最优先：`'compact'` / `'standard'` 直接返回；`describeCoexist()` 也会把 `effective` 改写为强制值，其余字段不变。

`describe()` 返回：`{ mode: 'auto'|'on'|'off', detected: boolean, effective: 'compact'|'standard', sources: { plugin: string[], tool: string[] }, hint: 'manual_enable_when_installed'|null }`。每次返回浅拷贝，调用方修改不影响内部状态。

`detect()`：每次强制重检并刷新 `checkedAt`；`ensureDetected()`：仅当从未检测或 `now - checkedAt >= ttlMs`（默认 10s，可注入 `now` 便于单测）才重检；`invalidate()`：清空缓存，下次 `ensureDetected()` 必重检。

## 3. 重检时机实测结论

- M0 已证实运行时可以低成本列出插件（`listPlugins()`）与工具（`getAll(agent)`），因此启用计划书第三层的「每次 agent 创建时重新检测」，订阅点用实测存在的 `agent/created`（serial）。
- 另外每次注入（`buildNote` → `resolveMode`）调用 `ensureDetected({agent})`：缓存为空或超过 10s TTL 才重检。理由：`agent/created` 只覆盖 agent 新建；同一 agent 后续轮次里若插件被热重载/卸载，TTL 重检能在 10s 内感知；同时避免每轮都调用 `getAll(agent)`。`detect()` 强制重检供 `refreshCoexist` 使用。
- 未使用 `tools/change` 事件：TTL + `agent/created` 已足够，且不增加订阅面；如将来需要实时感知，可在 `refreshCoexist` 外挂。
- 耗时：检测是纯进程内只读列表 + 字符串匹配，无 I/O、无网络；`agent/created` 监听器返回 Promise 但同步完成（`listPlugins()` 在真实 DSH 是 `@Remote` 可 await 的同步/微任务，`getAll` 同步）。对注入延迟的影响在 runtime-perf 的 p95 内（见第 7 节）。

## 4. 注入日志格式

`lib/runtime.js` 的 `buildNote` 在真正产出注入消息（`inject.enabled !== false`、store 可用、便签文本非空）后，用传入 `log` 记一条 `info`：

```
inject note tokens~=123/1500 mode=standard scope=global safety=0.85 cap=1275
```

`makeLogger` 实际输出带 `[dsh-soul] ` 前缀（DSH Host 日志形如 `[dsh-soul] inject note tokens~=123/1500 mode=standard scope=global safety=0.85 cap=1275`）。

字段：

- `tokens~=`：`note.usedTokens`（复用 `lib/inject.js` 的 `estimateTokens` 对便签正文的估算，不重复实现）；
- `/1500`：`note.budgetTokens`（档位预算：`standard` 默认 1500，`compact` 默认 500，可配置）；
- `mode=`：`note.mode`（`standard` / `compact`）；
- `scope=`：本便签所属 scope（`global` 或 `project:<路径>`）；
- `safety=`：`note.safetyFactor`（默认 0.85）；
- `cap=`：`note.budgetApplied = Math.floor(budgetTokens * safetyFactor)`（默认 1275 / 425），即逐项截断与总预算实际使用的上限。

不记录便签正文、记忆内容、用户原话；不注入（`inject.enabled=false` 或存储不可用）时不记该行。store 读取失败时仍会注入降级声明便签，也记一条（tokens 为声明便签的估算）。

## 5. 降级说明

| 情况 | 行为 |
| --- | --- |
| `ctx.get` / 属性读取抛错 | 该源视为不可得，静默跳过（另一源仍检测） |
| `listPlugins()` / `getAll()` 抛错 | debug 日志，该层按未检测到；不抛 |
| `getAll` 返回 Promise | debug 日志并跳过工具层（真实 API 同步） |
| 日志器抛错 | 吞掉，不影响检测（`debugLog` try/catch） |
| 检测全失败 | `detected=false`；`auto` → `standard` + `hint='manual_enable_when_installed'`；`on` 仍 `compact` |
| `agent/created` 注册失败 | debug 日志，沿用启动检测 + TTL 重检 |
| `coexist.mode` 非法 | `normalizeCoexistConfig` 回退 `auto` |
| `opts.mode` 强制（测试） | 优先于 `coexist.mode` 与检测结果 |

## 6. 六条共存规则对照

1. 注入只用 `ctx.systemPrompt.section()`（静态引导）与既有 `agent/pre-step` 便签（M0 裁决后的现行实现，见 `docs/m2-contract.md:125`）；本次 M6 未新增任何 `system-prompt/assemble` 监听，未改 pre-step 语义。
2. 不向会话日志追加事件、不修改会话日志：`lib/billion.js` 与 M6 的 `runtime.js` 改动不触碰 `ctx.session*`；`agent/created` 只读 payload。
3. 三层检测：启动检测（`refreshCoexist`）、`agent/created` 重检、配置自定义名单；管理页开关（`coexist.mode`）优先于自动检测；`auto` 未检测到时 `describe().hint='manual_enable_when_installed'`（界面提示由 lead 接 `snapshot.coexist`）。
4. 检测到在场进入紧凑模式：`resolveMode` 返回 `compact`，`budgetOptions` 用 `compactBudgetTokens=500` 与 `caps.compact` / `limits.compact`，按 4.4 逐项截断（已有实现，M6 只改档位来源）。
5. 翻原话工具照常可用：`soul_memory_search_raw` / `soul_memory_read_raw` 等 7 个工具未改动，不依赖档位。
6. 存储完全独立：`~/.dsh/state/dsh-soul/soul.db`（或 `dbPath`），与 billion context 无共享表/文件；每次注入日志打印 token 估算（第 4 节）。

## 7. 测试证据

- 定向：`node --test test/billion.test.js test/runtime.test.js test/runtime-perf.test.js test/inject.test.js` → **tests 66 / pass 66 / fail 0**（~578ms）。其中 `test/billion.test.js` 14 个、`test/runtime.test.js` 新增 1 个、`test/runtime-perf.test.js` 补日志与 ≤1500 断言。
- 全量：`node --test test/*.test.js` 两次运行（并行子代理仍在改 client/admin）：
  - 08:44:56 → tests 294 / pass 291 / fail 3（`test/client.test.js:301`、`:482`，`test/http.test.js:222`）；
  - 08:46:40 复跑 → tests 294 / pass 288 / fail 6（`test/client.test.js` 5 项：`:301`、`:482`、`:836`、`:1100`、`:1301`；`test/http.test.js:222` 1 项）。失败全部位于同时被其他子代理编辑的 `lib/client/*`、`lib/admin.js` 相关测试；本轮定向 66/66 复跑全绿，`lib/runtime.js` / `lib/billion.js` / `test/billion.test.js` 未再变动。
  - 说明：`node --test test/`（目录形式）在 Node v24.19.0 Windows 下报 `MODULE_NOT_FOUND`（Node 把目录当入口模块解析），不是代码失败；全量请用 `node --test test/*.test.js`。
- `runtime-perf` 采样（全量 08:46 复跑）：`samples=60 p50=2.363ms p95=8.228ms mean=3.218ms max=11.665ms target(p95)<50ms`，且断言每条 `inject note` 日志 tokens ≤1500、标准档便签 ≤1500。
- 复跑：`test/billion.test.js`、`test/runtime.test.js`、`test/runtime-perf.test.js`、`test/inject.test.js` 全绿；`test/inject.test.js` 未改动。

## 8. 给 lead 的 `snapshot.coexist` 接入片段

`lib/client/api.js:187-211` 已读取 `o.coexist`，字段为 `{ mode, detected, effective }`；界面提示条件建议 `coexist.hint === 'manual_enable_when_installed'`（或 `mode==='auto' && !detected`）。

1) `index.js:107`（createAdminApi 处）传入 describe：

```js
const api = createAdminApi({
  store, config: resolved, llm: wiring?.llm ?? null,
  describeCoexist: () => {
    try { return typeof runtime?.describeCoexist === 'function' ? runtime.describeCoexist() : null; } catch { return null; }
  },
});
```

2) `lib/admin.js`：`createAdminApi({ store, config, llm, describeCoexist = null })`；在 `snapshot(params)` 组装成功结果处（返回对象字面量）加一个字段：

```js
coexist: (() => {
  try { return typeof describeCoexist === 'function' ? describeCoexist() : null; } catch { return null; }
})(),
```

字段与 `describe()` 完全一致：`{ mode:'auto'|'on'|'off', detected:boolean, effective:'compact'|'standard', sources:{plugin:string[],tool:string[]}, hint:'manual_enable_when_installed'|null }`。`opts.mode` 强制的 runtime（仅测试）会把 `effective` 改写为强制值。建议在 `snapshot()` 每次调用时实时取（不缓存），这样管理页刷新能看到 `agent/created` 重检后的最新状态。若 `describeCoexist` 未传或抛错，`coexist` 为 `null`，不影响现有字段。

注意：`lib/admin.js` 与 `index.js` 不在本子代理写范围，未改动；由 lead 按上述片段接入并跑 `test/admin.test.js` / `test/http.test.js`。

## 9. 文档交付

- `README.md`：重写为正式中文 README（是什么、特性、安装、配置、与 billion context 共存、数据与隐私、保留/删除、开发与测试、已知局限、版本 0.1.0）。
- `docs/DETAIL.md`：按原结构重写为 0.1.0 实际实现说明，含隐私、已知局限、保留策略。
- `docs/verify/verify-m6-20261225-0846.md`：命令与结果摘要。
- 备份：`docs/backups/{runtime.js,runtime.test.js,runtime-perf.test.js,README.md,DETAIL.md}.20261225-084145.bak`。
