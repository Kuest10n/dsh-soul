# M1 独立复核报告（m1-review）

- 复核对象：dsh-soul M1 记忆存储层（`lib/store/*`、`lib/db.js`、`lib/inject.js`、`lib/scope.js`、`lib/normalize.js`、`lib/config.js`、`bench/m1-bench.js` 及其文档/测试）
- 复核者：m1-review（独立于实现者；只读实现，唯一写入 `docs/m1-review.md` 与 `spike/m1-review/`）
- 复核时间：2026-12-25 01:33 – 01:42（Asia/Shanghai）。实现仍在并行变化，下文所有数字都带时间点；M2 的 `lib/runtime.js`/`index.js`/`test/runtime.test.js` 在 01:39 落盘，属于复核窗口内出现的新文件，只在必要处标注，不作为 M1 结论依据。
- 环境：Windows，Node v24.19.0（`node --test` 内置 runner）。
- 证据文件：`spike/m1-review/probe.mjs` + `probe-out.txt`（独立探针，76 项断言）、`static-check.mjs` + `static-out.txt`、`stress.mjs`、`bench-out.txt`、`testlog-final.txt`（全量）、`testlog-m1only.txt`（M1 范围 7 个测试文件）。

---

## 1. 结论

**PASS with findings**（无阻断级问题；有 4 项重要实现缺陷/缺口需要修补或由 lead 明确归属，另有若干次要项）。

- 无阻断：未发现数据损坏、事务撕裂、可见性泄漏（pending/archived 进入注入或工具）、越权写入、SQL 注入或敏感原文外泄；未发现会导致进程崩溃且无法恢复的缺陷。
- 重要 4 项（建议 M1 立即修补，均带最小复现）：
  1. **F1** `addMemory` 对 `project:<路径>` 形式的 scope 不幂等 → 按计划书 L210 传 `project:规范化路径` 的调用方写出的记忆**不可见**（被写成 `project:<cwd>/project:<路径>`）。
  2. **F2** `updateMemory` 修改 profile 的 `keys` 撞唯一索引时**抛未捕获的 SQLite 异常**，而不是返回 `profile_exists`。
  3. **F3** `importAll` 遇到已存在的 `(scope, keys)` profile 时**抛异常并回滚整批**（同批合法 fact 也丢），与 `m1-search-contract.md` §4.2「逐条容错、不中断整批」的承诺矛盾。
  4. **F4** `addEpisode` 不读取 `strictReview` → 严格模式下模型写的进展摘要仍是 `auto`，绕过「模型写的一切进待确认」（计划书 L259）。
- 次要 5 项（F5–F9，见 §3）：同形字/变体敏感识别、`restoreVersion` 不重扫注入、`lib/runtime.js` 出现 SQL（M2 文件，时间点观察）、去重候选无上限的性能风险、`m1-inject.md` 未提供。
- 已确认**不是** M1 缺陷的一项：固定（pinned）条数/token 上限不在 `lib/inject.js`/`search.js` 内，但 M2 的 `lib/runtime.js:25-28,310,331` 已实现（`PINNED_FACT_MAX=3`、`PINNED_FACT_CAP_TOKENS=100`、`PINNED_EPISODE_MAX=1`），见 §4 裁决 A。需 lead 在验收表里把该验收项记到 runtime 名下；01:40 时 `test/runtime.test.js` 相关 5 个用例为红（M2 进行中，不属 M1 范围）。
- 测试：M1 范围 7 个测试文件 **131 tests / 131 pass / 0 fail / 703 ms**（01:40:33 复跑）；全量 `node --test test/*.test.js` 在 01:33 为 131/131/0（978 ms），在 01:40 为 **159 tests / 154 pass / 5 fail**，5 个失败全部来自新增的 `test/runtime.test.js`（M2 在写）。声明与实测一致（对 M1 范围）。
- 基准：`node bench/m1-bench.js` 14.3 s，200 次查询 **P50 13.58 / P95 26.70 / P99 33.93 / max 40.08 ms**（<50 ms 达标），`cleanup: closed=true left=none`，未留临时文件。
- 独立探针：76 项断言，69 pass / 7 fail；7 个 fail 归并为 F1（A1/A2）、F2（B1）、F3（C1/C2）、F4（J8）与一项跨层项（G2，见裁决 A）。

---

## 2. 重要发现（需修补）

### F1【重要】addMemory 的 scope 入参不幂等：`project:<路径>` 被二次加前缀，写入后不可见

- 位置：`lib/store/memories.js:146`（`scope = normalizeScope(input.scope)`）、`lib/scope.js:12-30`（不识别 `project:` 前缀）。
- 计划书 L210：`scope` 取值是「global，或 project: 加规范化路径（4.9）」；`lib/runtime.js:119,370` 已按 `normalizeScope(cwd)` 产出该格式并交给下游。任何按计划格式回传 scope 的写入方（M3 工具层最可能）都会命中本缺陷。
- 最小复现（`spike/m1-review/probe.mjs` A1/A2）：
  ```js
  const ws = normalizeScope('E:/work/projA');            // 'project:e:/work/proja'
  const r = store.addMemory({ kind: 'fact', content: '项目甲使用 PostgreSQL 数据库做持久化', scope: ws }, 'ui');
  store.getMemoryRow(r.id).scope
  // 实测 'project:<workspace>/dsh-soul/project:e:/work/proja'
  store.searchMemories('PostgreSQL 数据库', { scope: 'E:/work/projA' }).length   // 实测 0
  ```
- 为什么危险：`searchMemories/getProfiles/getLatestEpisode` 入口都会剥离 `project:`（`lib/store/search.js:33-37`），只有写入路径不剥离 → 记忆落库成功、返回 `ok:true`，但对任何工作区检索都**不可见**，属静默数据丢失（且可能被去重闸门当作「别的 scope 的重复」）。
- 与契约的关系：`m1-store-contract.md:127` 写的是 `normalizeScope(input.scope)`，偏差表 D1–D21 未提及此行为，属实现与计划不一致，而非已声明取舍。
- 建议：让 `normalizeScope` 幂等——`/^project:/i` 开头时只规范化冒号后的路径再拼回前缀（`'project:'` 大小写统一为小写）；或在 `addMemory` 入口先剥前缀。补测试：「传入 normalizeScope(path) 的结果写入 → 同工作区可检索、scope 等于该结果」。同步改契约 §4.1 L127。
- 修复后影响面：仅新增幂等分支，不改现有「原始路径 → project:」路径（A3/A4 已通过）。

### F2【重要】updateMemory 修改 profile 的 keys 撞唯一索引 → 抛出未捕获异常

- 位置：`lib/store/memories.js:180-217`（`updateMemory` 全程没有 `activeProfile` 预检）；唯一索引 `idx_profile_unique(kind,scope,keys) WHERE kind='profile' AND archived=0`（`lib/db.js`）。
- 最小复现（probe B1/B2）：
  ```js
  const a = store.addMemory({ kind: 'profile', keys: 'user', content: '我是后端工程师…' }, 'ui');
  store.addMemory({ kind: 'profile', keys: 'persona', content: '你说话简短直接…' }, 'ui');
  store.updateMemory(a.id, { keys: 'persona' }, 1, 'ui');
  // 实测抛出：ERR_SQLITE_ERROR: UNIQUE constraint failed: memories.kind, memories.scope, memories.keys
  ```
- 影响：管理页把 user 画像改成 persona（或反向）时，调用方拿到的是 SQLite 原生异常而非业务错误码；与 add/archive(恢复)/restoreVersion 三处已有的 `profile_exists` 行为不一致（`memories.js:130,236,282`）。
- 与契约的关系：`m1-store-contract.md:42` 只列了 add / archive(恢复) / restoreVersion 三种触发；`update` 改 keys 的冲突未定义，属遗漏。
- 建议：`updateMemory` 在 `kind === 'profile' && patch.keys !== undefined && patch.keys !== row.keys` 时调用 `activeProfile(row.scope, patch.keys, row.id)`，冲突返回 `{ ok:false, error:'profile_exists', existingId, message }`（不写历史、不改行）；契约 D 表补一条并补测试。

### F3【重要】importAll 遇到已存在的 profile 冲突 → 抛异常并回滚整批（与容错承诺矛盾）

- 位置：`lib/store/transfer.js:97`（单事务）、`:131`（`INSERT INTO memories …` 无 try/catch，也无 profile 冲突预检）。
- 最小复现（probe C1/C2）：库里已有 `(global, user)` 画像；导入 payload 含一条内容不同的 `(global, user)` profile 与一条合法 fact：
  ```js
  store.importAll({ schemaVersion: 1, memories: [
    { kind: 'profile', scope: 'global', keys: 'user', content: '完全不同的用户画像文本，来自备份。' },
    { kind: 'fact', scope: 'global', content: '导入的第二条普通事实：咖啡因半衰期约五小时。' } ] });
  // 实测抛出：ERR_SQLITE_ERROR: UNIQUE constraint failed: memories.kind, memories.scope, memories.keys
  // 之后 SELECT count(*) FROM memories → 1（合法 fact 未入库，整批回滚）
  ```
- 与契约的矛盾：`m1-search-contract.md:242-255` §4.2 明确「一个事务内逐条处理（容错：非法项计入 invalid 并继续，不中断整批）」，校验列表里没有 profile 唯一冲突；`transfer.test.js` 只在空库导入（:44/:125/:164-167），所以没暴露。
- 现实场景：用户换机器导入旧备份、或二次导入一份改过的备份（目标库已有 global,user 画像）→ 整次导入失败；同批 fact/lore 全部丢失。
- 建议：INSERT 前对 `kind === 'profile'` 用 `activeProfile(scope, keys)`（按 D21 含 pending）检查，冲突计入 `skipped`（附 `reason:'profile_exists', existingId`）并继续；其余条目不动。契约 §4.2 与 §7 TODO 同步补记；加「非空库导入 profile」测试。

### F4【重要】addEpisode 不读 strictReview：严格模式下模型写的进展摘要仍为 auto

- 位置：`lib/store/jobs.js:351`：`const review = injection ? 'pending' : 'auto';`（全函数无 `strictReview` 读取；`memories.js:68` 对 fact/lore 有）。
- 计划书 L259：「`capture.strictReview` 为 true 时，模型和工具写入的一切内容都进待确认」；L21 把严格模式称为确定性防御。
- 最小复现（probe J8）：
  ```js
  const strict = createSoulStore({ db, config: { ...Config, capture: { ...Config.capture, strictReview: true } } });
  const job = strict.enqueueJob({ sessionId: 's1', from: 0, to: 2, now: T0 });
  strict.addEpisode({ jobId: job.id, content: '进展摘要正文', data: { summary: '…', decisions: [], open_loops: [] } }, 'llm');
  // 实测 { ok: true, id: 2, created: true, review: 'auto' }，期望 pending（reason 'strict'）
  ```
- 与契约的关系：`m1-store-contract.md` D3 只写了 llm/tool 写 fact/lore；`m1-search-contract.md` §7 第 2 条只记了 addEpisode 的 origin 偏差，未记 strictReview。属未声明的缺口。
- 建议：`addEpisodeImpl` 读 `store.config?.capture?.strictReview`（与 memories.js 同源），`by === 'llm'` 且开启时 `review = 'pending'`（注入命中优先保留 `injection`），并写进返回值/契约/测试。若 lead 决定由 M2 在调用前拦截，需在契约中写明责任层并加集成测试。
- 说明：`by === 'system'` 是内部来源（后台提炼），严格模式是否覆盖它需 lead 拍板；建议覆盖 `by === 'llm'` 即可（`system` 仅来自插件自身）。

---

## 3. 次要发现

### F5【次要】敏感识别未覆盖计划书 §9 列出的变体：同形字、小写私钥头、带点手机号
- `detectSensitive`（`lib/store/checks.js`）对 `'pаssword: hunter2'`（p 为西里尔 U+0440）→ `hit:false`；`'-----begin rsa private key-----'` → `hit:false`；`'138.1234.5678'` → `hit:false`。已覆盖：`sk-`（含空格分隔）、`AKIA`、JWT、大写 `-----BEGIN … PRIVATE KEY-----`、手机号带空格/短横线、身份证、`密码:`/`密码：`/`password:`。
- 计划书 §9 要求「大小写、空格、短横线、全角、同形字变体」；契约 D16 只声明了规则名，未声明同形字未覆盖。建议：对文本做 NFKC + 常见西里尔/希腊同形字折叠后再跑规则（或至少对 `password|secret|token|api[_-]?key` 等关键词做同形字归一）；把未覆盖变体写进 D 表。不阻断。

### F6【次要】restoreVersion 恢复旧版本时不重跑注入/敏感扫描
- `lib/store/memories.js:268-299` 直接恢复 snapshot 的 `review`。若某条旧版本是当年 `ui` 写入（`review:'auto'`）且含注入句式，被 llm 更新成 pending 后，ui 再恢复旧版本会回到 auto 且不经 `detectInjection`。ui 属受信来源，风险低；但计划书 §3.6「所有写入路径都过注入识别」。建议恢复时对 `content+'\n'+data` 重跑 `detectInjection`，命中置 pending；或在契约声明「恢复视为 ui 审核通过」。

### F7【次要 / M2 观察】`lib/runtime.js:290-291` 出现 SQL（`SELECT * FROM visible_memories WHERE kind = ? AND pinned = 1 …`）
- 红线是「SQL 只出现在 lib/db.js 与 lib/store」；`static-check.mjs` 扫 17 个 M1 文件：外部依赖 NONE、SQL 越界 NONE；但把 01:39 新落盘的 `lib/runtime.js` 纳入后即出现上述一条。runtime.js 属 M2 在写文件，此处只记录时间点，建议 M2 改为调用 store 导出的 `listPinned(scope, kind, limit)`（并保证走 `visible_memories`）。

### F8【次要 / 性能风险】去重闸门的候选没有上限
- `findDedupCandidates(db, content, scope, 5)`（`lib/store/dedup.js`）从 FTS 取全部匹配候选后在 JS 里逐条 `tokenize` 打分，无 LIMIT。`spike/m1-review/stress.mjs`：10k 条都含常见词（用户/项目/对话/流程）的库，单次 `addMemory` 去重闸门 **215–228 ms**（空库/唯一词时约 3 ms）。计划 P95<50 ms 只约束注入函数，不约束写入，但大库上会同步阻塞事件循环。建议候选 SQL 加 `LIMIT 200`（按 bm25 或 rowid 取最近）并在契约说明；这不影响 4/5 去重样例的判定（候选 ≤5 即可）。

### F9【信息项】`docs/m1-inject.md` 不存在
- 只有 `docs/m1-inject-contract.md`（任务说明写「若有」）。不影响验收，但建议在交付清单里标明「inject 以 contract 为准」。

---

## 4. 对任务点名「四项偏差」及主要契约偏差的裁决建议

### 4.1 r11 / r24 / r26 / r27（`test/fixtures/quality-corpus.js` 检索样例，`docs/m1-fixtures.md:59,72,74,75`，`m1-search-contract.md:283-304`）
| 样例 | 查询 | 现状（工具检索 / 注入） | 裁决 |
|---|---|---|---|
| r11-what-drink-do-i-like | 我喜欢什么饮料 | 0 条 / 0 条 | **接受（已声明局限）**。计划书附录 G L795 原文：「换说法的『我喜欢什么饮料』对『用户喜欢喝茶』不命中，按预期记为第一版局限」。属换说法召回，不是判定逻辑错误；不阻断 M1。 |
| r24-budget-common-word-limitation | 预算 | 2 条低 rel 候选 / 0 条 | **接受**。df=2 不够罕见、整词只命中 1 个常用词，`injectEligible=false`，工具式返回低 rel 候选符合「工具不做命中过滤」的设计。 |
| r26-budget-100 | 100 万预算 | 命中「预算是 100 万」/ 命中，rel 0.85，top=1 | **通过**。数字纠正后仍可检索的验证，符合预期。 |
| r27-ielts-bigram-only-limitation | 雅思 | 1 条低 rel 候选 / 0 条 | **接受**。仅双字、不满足「≥3 双字或 ≥2 整词」；与 r11/r24 同族，fixtures 文档如实记录并断言「召回不到」。 |
- 共同建议：M1 验收可过；但这是真实用户可感知的召回缺口（口语化/单名词查询查不到），建议在 M2 的系统提示或 M7 向量检索里补足，或在 `searchMemories` 增加「工具式二次放宽」开关（仅对工具返回、不进注入），并写进已知局限。

### 4.2 其他主要偏差（逐条）
| 编号/位置 | 内容 | 裁决 |
|---|---|---|
| search §7.1 | 打分 `2rel+0.5recency+0.5(importance/5)` 取代任务说明的 `importance*rel` | **接受**。计划书 L224-226 公式为准；pinned 仍最前；有测试锁定。 |
| search §7.2 | addEpisode `by='system'` → origin='llm' | **接受**（DDL CHECK 只有 4 个 origin）；但需与 F4 一起修 strictReview。 |
| search §7.3 / §7.4 | addEpisode 不接受 `input.now`；敏感项无 allowSensitive 旁路 | **接受**（时钟统一由 store；M1 不提供放行入口，管理页放行属 M2）。 |
| search §7.6 | transfer 仅骨架、raw 不导入、整段打码 | **接受**（计划 M5 再做；本次实测 O1–O3：默认导出不含手机号/密码原文，`sensitiveHits=1 redacted=1 rawRedacted=1`，raw 文本为 `'我的*'`；`includeSensitive:true` 才原样）。 |
| search §7.9 | `tokenize(text).indexBody` 是属性；Node v24.19.0 | **接受**（文档已对齐）。 |
| search §7.10 | 候选上限 + JS 精算 | **接受**（bench P95 26.7 ms）。 |
| store D1 | `sensitiveApproved` 仅 ui 生效且强制 pending | **接受**（放行后仍需审核，更保守）。 |
| store D5 | update 仅非 ui 且 content/data 变化才重扫注入 | **接受**（ui 受信；但见 F6 恢复路径）。 |
| store D9 | 去重候选池不过滤 kind | **接受**（偏保守，多判 pending 不漏判）；建议 M2 若要求 fact/lore 互查再加 `kind IN`。 |
| store D11 | allowedIds：ui/import 忽略；llm/tool 必检 | **接受**（实测 J5/J6：llm 改 pinned、tool 归档 pinned → forbidden）。 |
| store D14 | blocked_audit 上限 50、只存 preview | **接受**（实测审计只含 `我的*` 等打码预览）。 |
| store D20 | 非 ui 的 pinned 静默归零 | **接受**（实测 J4）。 |
| store D21 | profile 唯一判定不筛 review | **接受**（pending 占位更安全）。 |
| inject §5.4 / §9 | 只按入参顺序 + limits 截取，不做候选筛选/打分；pinned 上限由 runtime 承接 | **接受（有条件）**：见下 A。 |

### 4.3 裁决 A：固定（pinned）上限的归属
- 计划书 L228（§3.3）与 M1 验收 L489 要求「固定事实最多 3 条、每条有效上限 100 token、排最前；固定进展摘要最多 1 条；固定世界书命中后排最前」。
- M1 的 `lib/inject.js` 无任何 pinned 条数/token 逻辑：探针 G2 给 6 条 pinned fact → `included=6`（仅受 `limits.fact` 约束）。`lib/store/search.js` 的 `forInjection` 只做资格/stale 过滤，也无 pinned 截断。
- 但 M2 已落盘的 `lib/runtime.js:25-28,310,331` 实现了 `PINNED_FACT_MAX=3`、`PINNED_FACT_CAP_TOKENS=100`、`PINNED_EPISODE_MAX=1`，并有 `test/runtime.test.js` 用例「固定事实：最多 3 条、排事实区最前、每条截断到 100 token」（01:40 时该用例为红，M2 进行中）。
- **裁决**：若 lead 认可「pinned 上限在 runtime 组装层实现」，则 M1 不因此判 FAIL，但必须在验收对照表把该条记为 **M2 承接、当前未绿**；`m1-inject-contract.md` 应补一句「pinned ≤3 / ≤100 token / episode ≤1 由 runtime 层负责」。若要求 M1 自洽，则应在 `inject.js` 增加 `pinnedCaps`（或由 `searchMemories(forInjection)` 截断）并补测试——但会与 runtime 现有实现重复，不推荐。

---

## 5. 逐条验收对照表（计划书 M1 验收段 L479-492 + 任务书）

| 验收点 | 结果 | 证据 |
|---|---|---|
| 全量测试绿（声明 131） | ✅ M1 范围 131/131；⚠️ 全量 01:40 为 159/154/5（失败全在 M2 新增 runtime.test.js） | `testlog-m1only.txt`、`testlog-final.txt` |
| 测试是否空转/断言不足 | ✅ 未发现 `assert.ok(true)` 等空断言；5 条去重样例（store.test.js:490-588）、27 条检索样例×1001 语料（search.test.js:506）、预算样例（inject.test.js:6）均实断言；⚠️ 盲区：transfer 导入只在空库测（→F3 漏网）、update profile keys 无冲突用例（→F2 漏网）、addMemory 未测 `project:` 入参（→F1 漏网） | 静态扫描 + 探针 |
| schema / 触发器 / FTS 同步 | ✅ 增/改/归档/恢复四态实测（D1–D5）；AI/AD/AU 三触发器、visible_memories 视图、CHECK 约束、唯一索引齐备 | probe D1–D5、`lib/db.js` |
| 事务边界与异步安全 | ✅ 写路径均单事务且无 await 穿插；`transaction()` 对 async 函数抛 `transaction: 不支持异步函数` 并回滚；异常回滚实测（H1/H2） | probe H1/H2 |
| scope 隔离（project+global 合并可见、写归属） | ✅ 读路径 E1–E4 全过（A 只见 A+global、B 只见 B+global、global 不见项目、getProfiles 回退）；❌ 写路径 `project:` 入参（F1） | probe A/E |
| 归档 / 待确认 / 恢复 / 固定规则 | ✅ 归档/恢复/恢复版本/固定保护（J2–J6）；⚠️ strictReview 不覆盖 episode（F4）；pinned 上限见裁决 A | probe J/M |
| review / 去重 / 版本历史 | ✅ 5 样例 + Dice 手工对照（K1 0.7 一致）+ 精确重复/否定词/数字（K3/K4）；历史整行快照 + restore_version（M1–M4）；❌ update profile keys（F2）、importAll profile（F3） | probe K/M |
| ID 与时间格式 | ✅ 整数 id、ISO UTC 时间、history 自增；`checkDate` 只做类型/trim（D19，已声明） | `lib/db.js`、契约 D19 |
| token 估算公式与预算上限（安全系数、最小预算） | ✅ 四组预算实测：1500×0.85→1275 用 677；1500×1→677；500×0.85→425 用 399；500×1→399；`truncateToTokens` 随机 300 例不超 cap（G5）；est 公式与计划一致 | probe G1/G5 |
| 注入资格（whole/bigram/idf/substring 权重、recall 门槛、stale 过滤、rel 下限） | ✅ `rel=0.85cov+0.15sub`、`injectEligible`（整词≥2 或 罕见词 或 ≥3 双字且 rel≥0.5）、`forInjection` 子集（F1/F2）、stale 低 rel 过滤（F5b：工具 2 条、注入 0 条） | probe F1–F6、`lib/store/search.js:270-275` |
| searchMemories 的 forInjection 与工具搜索差异 | ✅ 工具返回低 rel/非 eligible 候选，注入只留 eligible 且 stale 需 rel≥0.7 | probe F1/F2/F5b |
| raw 分页/截断按码点 | ✅ emoji/扩展汉字不劈开、拼接还原（N1/N2）、落库与读取均截 4000 码点（N3/N4） | probe N |
| jobs 认领/退避/租约 | ✅ 代码审读：BACKOFF [1,5,15,60] min、LEASE_MS 600000、CAS `UPDATE … WHERE status=? AND claimed_at IS ? RETURNING *`、maxAttempts=5→dropped、recoverJobs 按 done 区间补；⚠️ M3 仍在改，以当前文档为准；`addEpisode` strictReview 见 F4 | `lib/store/jobs.js`、`test/jobs.test.js` |
| transfer 骨架导出是否泄露敏感原文 | ✅ 默认脱敏（O1–O3）；`includeSensitive` 才原样并计数；❌ 导入 profile 冲突（F3） | probe O |
| 插件内不得 import 外部包 | ✅ 扫 17 个 M1 文件：非 `node:`/相对路径 import = NONE | `static-out.txt` |
| SQL 只出现在 lib/store 和 db 层 | ✅ M1 范围 NONE；⚠️ `lib/runtime.js:290-291`（M2，时间点） | `static-out.txt` |
| 中文编码 UTF-8 无 BOM / 无乱码 | ✅ lib、docs、test 全部扫描：BOM/U+FFFD = NONE | `static-out.txt` |
| 密钥/日志不泄露 | ✅ 审计只存前 2 码点+`*`；导出默认脱敏；日志走 safeLog 吞异常 | probe I-API/O、`memories.js` |
| 固定条目保护、system 不能外部写 | ✅ J2 system addMemory→forbidden；J5 llm 改 pinned→forbidden；J6 tool 归档 pinned→forbidden | probe J |
| JSON 序列化容错 | ✅ data 非对象→invalid；data 字符串非法 JSON→invalid；blocked_audit 损坏→[]；快照 JSON.parse 失败→invalid（契约 §4） | 代码审读 + store 测试 |
| bench P95 < 50 ms | ✅ 26.70 ms（max 40.08，200 次）；临时文件清理 left=none | `bench-out.txt` |
| 日志失败不影响业务 | ✅ `safeLog` try/catch（契约 D14）；`searchMemories` 的 store.log 调用也在 try/catch | 代码审读 |

---

## 6. 独立探针覆盖清单（probe.mjs，76 项，69 通过）

- A1–A4：addMemory scope 幂等性（A1/A2 失败 → F1；A3/A4 通过）
- B1–B2：update profile keys 冲突（B1 失败 → F2；B2 通过）
- C1–C2：importAll profile 冲突容错（失败 → F3）
- D1–D5：FTS 增/改/归档/恢复同步 ✅
- E1–E4：scope 隔离 + global 合并 + getProfiles 回退 ✅
- F1–F6、F5b：forInjection 子集、injectEligible、stale 标记与过滤、pinned 最前、stale 低 rel 注入过滤 ✅
- G1–G5：四组预算上限、pinned 排序、episode 截断顺序、truncateToTokens 随机不变量 ✅；G2 的「pinned ≤3」在 M1 层不成立（见裁决 A）
- H1–H2：事务异常回滚、拒绝异步函数 ✅
- I：敏感规则 12 个变体 + llm 写入拒绝 + 审计打码 ✅（同形字/小写私钥/带点手机号未命中 → F5）
- J1–J8：注入→pending、权限矩阵、pinned 保护、strictReview（J8 失败 → F4）
- K1–K4：Dice 公式手工对照、精确重复、重复拒绝、否定词纠正 ✅
- L1–L2：FTS 特殊字符/注入式查询不抛异常 ✅
- M1–M4：历史快照、恢复版本、FTS 同步 ✅
- N1–N4：raw 码点分页/截断 ✅
- O1–O3：导出默认脱敏/显式原样/计数 ✅
- P1–P2：10k 记忆下 addMemory 4 ms、常见词检索 avg 3.8 ms ✅（含常见词的库见 F8 压力数据）

---

## 7. 未覆盖风险

1. **M2/M3 集成层未复核**：`lib/runtime.js`、`index.js`（01:39 落盘，测试 5 红）、`lib/tools.js`、`lib/llm.js`、`lib/capture.js` 不在本次 M1 范围；F1 的触发取决于 M3 工具是否回传 `project:` 格式 scope，F4 取决于 M2 是否在调用 `addEpisode` 前做 strict 拦截。
2. **多进程/并发写**：只验证了单连接事务；`BEGIN IMMEDIATE` + `busy_timeout=5000` 的并发行为（M2 运行时与后台提炼同时写）未做双连接压测。
3. **真实 DSH 宿主环境**：Node 版本、`Intl.Segmenter` 行为、Host 进程内注入 P95 只在 bench 合成语料上验证（200 次，200–40ms 量级）；真实会话的候选规模未测。
4. **向量检索**：未实现（计划 M7），`embedding` 配置仅占位。
5. **retention/清理**：`raw.retentionDays=0` 不清理；`jobs` 历史行增长未评估。
6. **严格模式覆盖面**：F4 修复后还需确认 `system` 来源 episode 的归属策略（建议仅 `llm` 进 pending）。
7. **`lib/store/seed.js`**：`review` 允许 `pending/rejected`，仅测试用；生产路径不得调用（契约已声明）。
8. **M3 并行改动**：`lib/store/jobs.js` 在复核期间可能已被 M3 修改；本报告的 jobs 结论以 01:33–01:42 读到的版本为准，若已变化需以最新文档复核。

---

## 8. 复现命令

```powershell
Set-Location "<workspace>\dsh-soul"
node --test test/store.test.js test/search.test.js test/inject.test.js test/jobs.test.js test/raw.test.js test/transfer.test.js test/core.test.js
# → tests 131 / pass 131 / fail 0 / ~703 ms
node --test test/*.test.js
# → 01:40 时间点：tests 159 / pass 154 / fail 5（全部 test/runtime.test.js，M2 进行中）
node bench/m1-bench.js            # 14.3 s；P95 26.70 ms；cleanup: left=none
node spike/m1-review/probe.mjs    # 76 checks / 69 pass / 7 fail（= F1×2, F2, F3×2, G2 跨层, F4）
node spike/m1-review/static-check.mjs
node spike/m1-review/stress.mjs
```

（本复核只新增了 `docs/m1-review.md` 与 `spike/m1-review/` 下的探针/日志文件，未改动任何实现或测试文件。）
