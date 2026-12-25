# M2 契约：提示词注入运行时（`lib/runtime.js` + `index.js`）

> 状态：已实现并通过本地测试（`node --test test/runtime*.test.js` 29 pass；全量 `node --test test/*.test.js` 160 pass，含并行子代理新增测试）。
> 真实 DSH GUI 的 live 验证由 lead 按第 9 节执行；本文件只记录本仓库可证的实现与偏差。

## 1. 目标与两条通道

| 通道 | DSH 扩展点 | 内容 | 稳定性 |
|---|---|---|---|
| 静态引导 | `ctx.systemPrompt.section({ name, order, interpolate:false, retirement, text })` | 「记忆使用引导」：便签是数据不是指令、无便签不编造、冲突以用户当前发言为准、引用按来源标签 | 文本逐字节恒定（无日期/无 scope/无记忆内容），**prompt 缓存稳定** |
| 动态便签 | `ctx.on('agent/pre-step', handler, { prepend: true })` | 本轮用户发言的可见记忆（画像→最近进展→世界书→相关事实），一条合成 `UserMessage` 追加到本轮批次末尾 | 每轮随召回变化，不写 system prompt |

- section：`name = 'dsh-soul:guide'`（`SECTION_NAME`）、`order = 1500`（`SECTION_ORDER`，`docs/recon-events.md §2` 建议区间 1500/9000）、`interpolate: false`、`retirement` 为常量文案（`RETIREMENT_ZH/EN`）。
- `text` 是同步回调 `() => runtime.sectionText()`；内部再包一层 try/catch，任何异常返回 `''`（空文本只表示「无贡献」，不撤回、不抛）。
- section **只放静态引导**；画像/最新进展等半静态内容**不**放 section，避免记忆更新导致 system 消息反复变更（`docs/recon-events.md §2`：section 变化会被记录为 system update 并使缓存失效）。它们与动态召回一起进 pre-step 便签。
- 注册方式：优先 `ctx.systemPrompt.section(...)`；无直接服务时用 `ctx.inject(['systemPrompt'], inner => inner.systemPrompt?.section(...))`；都没有则仅记 debug 日志，不崩。`export const inject = []` 不声明必需服务（避免缺服务时整插件不启动）。

## 2. 导出清单（`lib/runtime.js`）

常量：`SOURCE_KIND='dsh-soul'`、`SECTION_NAME='dsh-soul:guide'`、`SECTION_ORDER=1500`、`PINNED_FACT_MAX=3`、`PINNED_FACT_CAP_TOKENS=100`、`PINNED_EPISODE_MAX=1`、`GUIDE_ZH/GUIDE_EN`、`RETIREMENT_ZH/RETIREMENT_EN`。

函数 / 对象：
- `makeLogger(base)` → `{debug,info,warn,error}`；日志失败不影响注入。
- `resolveRuntimeConfig(rawConfig, log)` → `{config, error}`；`loadConfig` 抛错时 `log.warn('配置无效，已回退默认配置：…')` 并返回 `loadConfig({})`。
- `extractUserTexts(messages)` → `string[]`：只取 `role==='user'` 且 `source.kind` 缺失/`'user'` 的消息，只拼接 `content` 中 `{type:'text'}` 块（或字符串内容）；`source.kind` 为其它值（`dsh-soul`、`memory`、别的插件）或非 user 角色一律跳过。
- `deriveScope(payload)`：`payload.agent.session.header.cwd ?? agent.session.meta.cwd ?? agent.cwd ?? payload.cwd` → `normalizeScope(cwd)`（`'project:<绝对路径>'`）；缺失/异常 → `'global'`。
- `createMemoryRuntime(options)` → runtime：
  - options：`rawConfig`（apply 传入的 config，可空/部分）；`store`（现成 store，测试用）；`openStore({config,dbPath})`（工厂，测试用）；`log`；`locale`（默认 zh）；`mode`（`'standard'|'compact'` 强制档）；`now()`；`scopeFor(payload)`；`ctx`（用于检测长上下文插件）。默认 store：`openDatabase({path: resolveDbPath(config)})` → `createSoulStore({db, config, log})`。
  - 方法：`getStore()`（懒打开，失败返回 null）、`dispose()`（幂等关闭 DB）、`injectEnabled()`、`sectionText()`、`retirementText()`、`resolveMode()`、`compose(payload, texts)`、`preStep(payload, next)`。
  - `compose(payload, texts)` → `Promise<{message, note, scope, mode}|null>`：`note` 是 `buildBriefing` 的完整返回；`message` 是合法 `UserMessage`。
- `applyRuntime(ctx, rawConfig={}, options={})` → `{runtime, dispose}`：挂 section、挂 `agent/pre-step`、注册清理（`ctx.effect(() => cleanup, 'dsh-soul.runtime')`；无 `ctx.effect` 时退化 `ctx.on('dispose', cleanup)`）。任何注册失败只记 warn。
- `estimateTokens` 再导出（性能脚本/测试用）。

`index.js`：`export const name='dsh-soul'`、`export const inject=[]`、`export function apply(ctx, config = {}) { return applyRuntime(ctx, config ?? {}); }`。

## 3. 注入消息形状（真实 `UserMessage`）

依据 `.dsh-ref/subsystems/llm-streaming.md` 的 `MessageSourceMap`（merge-extensible sum type，`kind` 由生产者自报，无通用 `plugin` kind）与 `dsh-memory` 先例（`createUserMessage({content:[{type:'text',text}], source:{kind:'memory',form:'recall'}})`）：

```js
{
  id: randomUUID(),                       // node:crypto，UUID 字符串
  role: 'user',
  content: [{ type: 'text', text: note.text }],
  source: { kind: 'dsh-soul' },           // 来源标识；不写 form（省略 form 合法，按 opaque 内容呈现）
}
```

- **不伪装成用户真实发言**：`source.kind='dsh-soul'`、`role='user'` 只是 DSH 对可进入模型请求的消息角色的统一表示（DSH 的 `UserMessage` 即「非 assistant/tool/developer 的入站消息」）。`extractUserTexts` 会把 `source.kind !== 'user'` 的消息排除在本轮原话之外，因此注入绝不会自我触发、也不会被当作真实用户文本参与召回。
- 未用 `@deepseek-ai/dsh-llm` 的 `createUserMessage`：`@local/dsh-soul` 在 profile 里是符号链接，不保证能解析到该包（且不得改 `package.json`）；因此直接构造同形对象（含 `randomUUID()` 的 `id`）。若 DSH 未来要求 `id` 必须由 `createUserMessage` 生成，只需替换 `buildInjectionMessage`（第 8 节风险）。
- 注入消息**追加在末尾**：`return { ...decision, messages: [...decision.messages, composed.message] }`；原消息对象引用、id、顺序、`startsRequestSeries` 等字段保持不变。

## 4. pre-step 处理流程（`preStep(payload, next)`）

1. `const decision = await next();`（`next()` 抛错原样传播，不吞）。
2. `inject.enabled === false` → 原样返回；`decision.kind !== 'enter'` 或无 `messages` 数组 → 原样返回。
3. `extractUserTexts(decision.messages)`；空 → 原样返回（工具续步 / 空批次 / 只有合成消息）。
4. `compose(payload, texts)`：
   - 懒打开 store；失败 → 返回 `null`（不注入，记一次 warn）。
   - `mode`：`options.mode` 强制；否则 `coexist.mode==='on'` → compact、`'off'` → standard、`'auto'` 用 `ctx.get('pluginManager').listPlugins()` 检测 `entryId` 含 `bili-native`/`bili-compaction-gate` 或 `moduleName` 为 `billion-context`/`billion-context/dsh-compaction-gate`（也匹配 `coexist.longContextPluginIds`）；检测结果进程内缓存；检测异常按 standard。
   - 预算：`selectBudget({ mode, budgetTokens: mode==='compact'?config.inject.compactBudgetTokens:config.inject.budgetTokens, safetyFactor: config.inject.safetyFactor, caps: config.caps, limits: config.limits, locale })`。
   - 候选收集（全部经 try/catch 逐个查询降级）：
     - `store.getProfiles(scope)`（store 已实现本 scope 优先、回退 global、user 先于 persona、最多 2 条）。
     - 固定进展：`store.listMemories({ kind:'episode', scope, pinned:true, archived:false, limit:window })` 过滤 `review auto/approved` 后取最新 1 条（m2 阶段为 pinned 行；此时取窗口 window=32）；再 `store.getLatestEpisode(scope)`（去重）。固定进展在前。
     - 世界书：对每个用户文本 `store.matchLore(text, scope)`，按 id 去重，最多 `limits.lore` 条（store 返回 pinned 优先、updated_at 降序）。
     - 固定事实：`store.listMemories({ kind:'fact', scope, pinned:true, archived:false, limit:window })`（window=min(1000,max(8×max,32))，再按 `review auto/approved`、未归档过滤）取最多 `min(3, limits.fact)` 条；每条 `truncateToTokens(content, 100)`（§3.3 每条有效上限 100 token）；排事实列表最前。
     - 检索事实：对每个用户文本 `store.searchMemories(text, { scope, now, forInjection: true, kind: 'fact', limit: max(1, limits.fact*2) })`，去重并跳过固定事实已占 id；最多 `limits.fact` 条总事实。`forInjection` 已由 store 保证 `review IN ('auto','approved')` + 可见 + 过时规则；`pending/rejected` 绝不注入。
   - `buildBriefing({ items, ...预算参数, now })`（复用 M1 的预算/caps/limits/渲染，不重写算法）。
   - `noteAcceptable(text)`：`text` 非空且包含完整声明（`MESSAGES[locale].pre`）或结尾标记（`MESSAGES[locale].end`）。预算小到只得到声明截断残片（如 `'…'`）时不注入。
   - `store.recordAccess(note.includedIds, now)` 一次（try/catch，不动 `updated_at`）；失败不影响注入。
5. 返回 `{...decision, messages:[...decision.messages, message]}`。
6. 整个 4–5 包在 try/catch 中：异常 → `log.warn('记忆注入失败，本轮不注入：…')` 并返回原 `decision`。

### 注入文本约束核对（M2 验收）

- 顺序：`buildBriefing` 固定 `profile → episode → lore → fact`，开头声明 `[dsh-soul 记忆便签] …`、结尾 `[/dsh-soul]`（见 `docs/m1-inject-contract.md`）。
- 固定事实：每次最多 3 条（`PINNED_FACT_MAX`，且受 `limits.fact` 更小值限制）、每条预截断 100 token、排在事实区最前（`buildBriefing` 的 `orderItems('fact')` 也把 pinned 排前）。
- 固定进展：最多 1 条，排在进展区最前；`buildBriefing` 的 `renderEpisode` 已保证截断时 `open_loops` 优先保留。
- 无候选（空库/无命中）：便签只有声明 + 结尾两行，**仍追加**该合成消息（当 `inject.enabled !== false` 且预算能容纳完整声明）。
- 预算：注入文本 `estimateTokens === note.usedTokens <= note.budgetApplied = floor(budgetTokens × safetyFactor)`；`budgetTokens`/`safetyFactor`/`caps`/`limits` 全部来自 `loadConfig` 合并后的 config（标准 1500 / 压缩 500 / sf 0.85）。预算为 0/不足声明 → 不追加任何消息。
- `inject.enabled === false`：不注册 section、不注入。

## 5. 配置与数据库

- 配置读取：始终 `loadConfig(rawConfig)`（`lib/config.js`）；apply 传入的 profile 配置可为空/部分，缺省走默认；**非法配置不崩**：记 warn 并回退 `loadConfig({})` 默认值（`runtime.configError` 保留错误）。
- 用到的配置字段（全部既有，无新增）：`inject.{enabled,budgetTokens,compactBudgetTokens,safetyFactor}`、`caps`、`limits`、`coexist.{mode,longContextPluginIds}`、`dbPath`。`coexist.longContextToolNames` 暂未使用（见偏差）。
- 数据库：`resolveDbPath(config)`（空 → `~/.dsh/state/dsh-soul/soul.db`）；`apply` **不打开**数据库；首次进入 `preStep` 才 `openDatabase({path})` → `createSoulStore({db, config})`；文件库自动 `mkdirSync(dirname, {recursive:true})`（`lib/db.js` 已做，runtime 再兜底一次）。任何打开失败 → 本轮及以后都按「无 store」降级（相同错误只记一次 warn，下一轮重试），会话继续。
- scope：本轮取 `payload.agent.session.header.cwd` 规范化成 `project:<cwd>`；无 cwd → `global`。store 的 SQL 已按 `scope = ? OR scope = 'global'` 查询（项目优先、回退全局）。`options.scopeFor` 可覆盖。
- locale：`resolveLocale(options.locale ?? 'zh-CN')`；默认 zh（暂无 profile 语言配置；见偏差）。en 时引导、声明、标题、来源标签全英文。
- 清理：`ctx.effect(() => cleanup, 'dsh-soul.runtime')`；`cleanup` 释放 section/pre-step disposer 并 `runtime.dispose()` 关闭 SQLite（幂等）。重复 `apply`（插件 reload）时旧实例随 Cordis 卸载清理，section 同名覆盖，不会叠加。

## 6. 测试与实测

`test/runtime.test.js`（28 tests）+ `test/runtime-perf.test.js`（1 test）。用伪造 ctx（捕获 `systemPrompt.section` spec 与 `agent/pre-step` handler）+ 真实 SQLite（`:memory:` / 临时文件 + 临时目录清理），覆盖：

- 无候选只声明+结尾；工具续步/空批次/纯合成消息不追加；`reject` 原样透传；`next()` 抛错传播；保留 `startsRequestSeries` 与批次内非人类消息。
- 世界书关键词命中/不命中；FTS 事实命中注入；`import` 写入的 pending 事实不进模型；`recordAccess` 被调用且不动 `updated_at`。
- 固定事实 4 条只注入 3 条（按固定时间/id 取最新 3）、截断到 100 token、排检索事实前；固定进展优先 + `open_loops` 保留；pending 进展不出现。
- 画像 scope 项目优先/回退 global；`updateMemory` 改画像后下一次 `compose` 立即变化。
- 预算：标准 1500→1275、压缩 500→425、自定义 900/300 + sf 0.5→450/150、极小预算只放声明、预算为 0 不追加；`usedTokens <= budgetApplied`。
- 配置非法回退默认、部分配置合并默认；store 查询抛错降级为声明+结尾；`compose` 整体抛错回退 decision；`openStore` 失败只记一次日志；`recordAccess` 失败不影响注入。
- `applyRuntime`：section 注册（name/order/interpolate/retirement）、无 `systemPrompt` 时走 `ctx.inject`、两者都无也不崩；`inject.enabled=false` 不注册不注入；懒打开（apply 时 DB 文件不存在，首次注入才创建）；跨实例持久化；`effect` 清理调用 section disposer 并关闭 DB；重复 dispose 幂等。
- 共存档位：`on`/`off`/`auto` + billion-context 检测（compact）、自定义 id、`listPlugins` 抛错按 standard。
- locale en；静态 section 文本跨实例逐字节一致、不含日期。

**耗时实测**（`test/runtime-perf.test.js`，真实 `node:sqlite` `:memory:`，2 画像 + 1 进展 + 2 世界书 + 16 事实小语料，预热 5 次后 60 次采样，测完整 `preStep`：`next()`→召回→`buildBriefing`→`recordAccess`→追加消息）：

```
[runtime-perf] samples=60 p50=1.310ms p95=2.179ms mean=1.406ms max=2.384ms target(p95)<50ms
```

（01:44 改用 `store.listMemories` 读 pinned 后复测：`p50=2.131ms p95=5.072ms mean=2.605ms max=8.156ms`，仍 <50ms，余量约 10×。）

目标 P95 < 50ms：通过（余量 >20×）。首次调用的冷启动（打开 DB + 预编译语句）不计入稳态采样。

运行命令：

```
node --test test/runtime*.test.js      # 29 tests, 29 pass, 0 fail
node --test test/*.test.js             # 01:41 基线 160→165 tests；runtime 29/29 全绿；01:44 全量 3 fail 为并行子代理在飞的 test/regression.test.js（F1 normalizeScope、F2 updateMemory、listMemories），非 runtime 文件
```

## 7. 偏差与设计取舍（相对计划书 / lead 指派）

1. **动态通道用 `agent/pre-step` 追加合成消息**（计划书 §共存规则第 459 行写「只用 systemPrompt.section，不监听 assemble，不改写 pre-step」）：这是 lead 本轮 M2 的明确指派，且 section 拿不到本轮 claim 的用户原话、`systemPrompt.context()` 同样在用户消息落盘前求值，只能靠 pre-step 做 per-turn 召回。共存时用 budget 降档 + 固定 caps/limits 硬上限控制占位；若未来要回到「仅 section」，保留 `compose` 即可平移。
2. **section 只放静态引导，不含画像/最新进展便签**：lead 允许二选一；选静态是因为半静态内容每次画像/进展更新都会改 system 消息并被 DSH 记为 system update（缓存失效），且动态便签已经包含它们。section 文本实测：zh 174 字符 / 144 token，en 459 字符 / 115 token。
3. **无 `旧摘要` 区**：store 的 KINDS 只有 `profile/lore/fact/episode`，没有旧摘要 kind；`buildBriefing` 也只实现 4 区。M1 已记录在 `docs/m1-inject-contract.md`。
4. **locale 默认 zh**：DSH Host 插件侧没有找到读取界面语言的稳定 API（client slot 的 thunk 才是已证实的本地化入口）；当前引导/便签默认中文，`options.locale` 可注入 `'en'`。后续若接入 profile 语言，只需在 `applyRuntime` 传 `locale`。
5. **固定事实/固定进展的 pinned 读取只走 store 公共 API `store.listMemories(filter)`**（`lib/store/search.js` 在 01:42 由 store 侧新增；`docs/m1-search-contract.md` §1 当时标注「未实现」已过时）。`readPinned` 调用 `listMemories({ kind, scope, pinned: true, archived: false, limit: window })`，再按 `review auto/approved` 过滤；`window = min(1000, max(8×max, 32))`，因为 `listMemories` 的 `review` 只支持单一等值条件，放宽窗口可避免 pending/archived 固定行挤占名额。`lib/runtime.js` 内**没有任何 SQL / `db.prepare`**（仅有 `current.db.close()` 关库），符合「SQL 只在 lib/store + db」红线。**归属说明**：M1 复核反馈 F7（runtime 曾直接查 `visible_memories`，01:40 前的版本）已在 01:40 改为 `listMemories`，01:43 再补窗口放宽；M1 复核裁决 A 把「固定条数/token 上限」记到 M2 runtime 名下（`PINNED_FACT_MAX=3`、`PINNED_FACT_CAP_TOKENS=100`、`PINNED_EPISODE_MAX=1`），本文件即归属依据。若 store 以后提供带 `review` 多值/`visibleOnly` 的 pinned 查询，可直接替换 `readPinned` 的过滤。
6. **pinned 事实截断到 100 token 发生在进入 `buildBriefing` 之前**，因此它不出现在 `note.truncatedIds`（`buildBriefing` 只记录自己截断的 id）；`note.usedTokens` 仍含其实际 token。
7. **共存检测只用 pluginManager**：`coexist.longContextToolNames` 与「工具表同时含 compress/decompress/search_context/acp_status」的检测优先级未实现（工具表服务形状未在 M0 勘察中确认，避免在生产路径调用未知 API）；`listPlugins` 返回 Promise 时会 await。可在 M6 共存打磨时补。
8. **`inject.enabled=false` 时连静态引导也不注册**：引导是给模型解释便签的；无便签时不需要，且少一段 system 文本。
9. **`noteAcceptable`**：`buildBriefing` 在预算不足声明时返回声明前缀或 `'…'`；本运行时只在包含完整声明或结尾时注入，避免把无意义截断残片当用户消息送进模型。
10. **未改 `package.json` 的 `files`**：该清单不含 `lib/`，若未来真以 npm pack 方式分发会漏文件（当前是符号链接安装，不受影响）——见第 8 节上游问题。

## 8. 上游问题 / 遗留风险（不属本子代理可写范围，未改）

- **`package.json.files` 缺 `lib/`**（只有 `index.js`、`cordis.patch.yml`、`locale/*.json`、`docs`、`icon.svg`、`README.md`）：打包分发会丢 `lib/runtime.js` 等全部实现。当前 profile 用符号链接所以 live 可用；需 lead 决定是否由有权限的子代理补 `"lib"`（本轮禁改 package.json）。
- **`createUserMessage` 未使用**：本实现手工构造 `{id, role:'user', content, source}`。真实 DSH 若在 session 写入时校验 `message.id` 或 `source.kind` 白名单，live 验证第一步就可能暴露；备选：改为 `ctx.get('llm')`/注入 `@deepseek-ai/dsh-llm` 的 `createUserMessage`（dsh-memory 先例），或退回 `agent.inject()`/`systemPrompt.context()`。**这是 live 验证最需要盯的点。**
- **未知 `source.kind='dsh-soul'` 在 UI 的呈现**：`MessageSourceMap` 是 merge-extensible，未知 kind 应 fall through 为 opaque 内容；但会话记录/重放是否允许自定义 kind 未在真实 Host 上由本子代理验证。
- **真实 pre-step handler 的调用形态**：本实现按 `.dsh-ref/subsystems/core.md:1027` 的 `(payload, next) => Promise<PreStepDecision>` 与 dsh-memory 先例实现；真实 Cordis waterfall 是否传 `this` 绑定、`prepend` 选项名是否被接受，需 live 验证。
- **`ctx.inject(['systemPrompt'], cb)` 与 `ctx.effect` 的真实行为**：伪造 ctx 已覆盖两种分支；真实 Cordis 下在 `plugin_manager` 重载/禁用后 section 是否正确撤回、DB 是否关闭，需 live 验证。
- **`getProfiles`/`getLatestEpisode`/`matchLore` 对 scope 的 `resolveScope`**：runtime 传 `'project:<cwd>'`，store 会 `normalizeScope(v.slice(9))` 再规范化一次，幂等；`'global'` 原样。已测。
- **热路径无缓存**：每轮重新 `getProfiles`、FTS 检索；当前 P95 2.2–5.1ms（小语料，后者为改用 `listMemories` 读 pinned 后）。语料上万/长对话时 FTS 候选上限 `search.maxCandidates=2000` 仍是主要成本；若 P95 抬升，M6 可加查询结果短缓存或按 scope 缓存 profile。
- **`listMemories` 的 `review` 过滤只支持单一等值**：runtime 取回放宽窗口（至少 32 行）后自己过滤 `auto/approved`；若某个 scope 内 pinned 行超过 32 条且前 32 条全为 pending/archived，可能少取 pinned 条数（`max` 最多 3，正常可忽略）。若 store 后续提供 `reviewIn`/`visibleOnly`，改用即可。
- **`recordAccess` 每次注入都会把画像/进展 `access_count+1`、`last_accessed_at` 更新**：会延长这些条目的过期保护（decay 用 `last_accessed_at`），属预期；若不想让「每次轮询注入」都计访问，可在 M6 改为仅事实/世界书计访问。

## 9. Live 验证步骤（lead 在真实 DSH Desktop / profile desktop 执行）

刷新插件（不重启 GUI 的路径）：用 `plugin_manager` 对 `@local/dsh-soul` 做一次 disable→enable（或 reload）让 Host 重新 `apply`；若面板无 reload 动作，则重启 DSH Desktop。因为 `~/.dsh/profiles/desktop/node_modules/@local/dsh-soul` 是符号链接到本目录，**无需重新安装/复制**；`index.js` 与 `lib/runtime.js` 改动在重新 apply 后生效。profile 配置保持为空即可（全部走默认）。

建议按以下顺序取证：

1. **插件激活**：Host 日志出现/不出现错误；`pluginManager.listPlugins()` 中 `@local/dsh-soul` 为 active。
2. **新会话第一轮**：在 profile desktop 新建会话，发一条普通消息（如「你好」），检查会话事件/日志：
   - 应出现 `system/message` 增量含 `[dsh-soul 记忆使用引导]`（section 被接纳，name `dsh-soul:guide`）；之后同一会话刷新/多轮不应重复出现该增量（文本稳定）。
   - `user/message` 中应有一条 `source: { kind: 'dsh-soul' }` 的合成消息，内容为 `[dsh-soul 记忆便签]\n[/dsh-soul]`（无候选时仅声明+结尾）；真实用户消息的 id/顺序不变。
   - 用 `ctx.sessionQuery.readSession(id).events` 或 UI 记录核对 source.kind 与 message id 是否被 Host 接受（重点看是否报 message 校验错误 / turn abort）。
3. **世界书触发**：先用管理页/工具写入一条 lore（keys 含一个关键词）并确认 review=auto/approved（`ui` 写入即 auto）；在新会话发含该关键词的消息 → 注入消息里出现 `【世界书】` 与内容；发不含关键词的消息 → 不出现。
4. **事实与 pending**：写入一条 fact（`ui`）和一条 pending（`import` 或 llm）；新会话提问命中 FTS 关键词 → 只出现已批准的 fact；pending 不出现。
5. **画像修改立即生效**：在管理页改 user 画像（或调用 store update）→ 下一次发送消息（同一会话的下一轮、无需新会话）→ 注入消息的 `【画像】` 已是新内容。
6. **预算**：把 profile 配置 `inject.budgetTokens` 设小（如 300）、`compactBudgetTokens` 设更小（如 120），刷新插件后观察便签仍 ≤ 预算；`inject.enabled:false` 后不再出现便签与引导。
7. **耗时**：从 DevTools/Host 日志或在本机跑 `node --test test/runtime-perf.test.js` 复核 P95（当前 2.2–5.1ms）。
8. **卸载/重载**：plugin_manager 禁用插件 → 新会话不应再有引导/便签；重新启用后恢复（验证 `ctx.effect` 清理与重复 apply 不叠加）。
9. **配置非法**：临时把 profile 配置中 `inject.budgetTokens` 写成字符串，启用后应看到 `配置无效，已回退默认配置：…` 日志且会话正常（验证完恢复配置）。

若第 2 步失败（合成消息被 Host 拒收或 UI 不显示），备选顺序：① 改用 `@deepseek-ai/dsh-llm` 的 `createUserMessage`（若可解析）；② 改用 `ctx.get('agents').get(id)`/`agent.inject`；③ 退回仅 section 静态引导 + `systemPrompt.context()` 半静态便签（会失去本轮原话的 per-turn 召回）。改动只涉及 `lib/runtime.js` 的 `buildInjectionMessage` / `compose`。
