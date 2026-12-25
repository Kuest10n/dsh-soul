# M1-C 检索/原话/队列/导入导出 接口契约（search / raw / jobs / transfer / seed）

> 范围：M1 里程碑 C 组（任务 `m1-search`，tree `tree-820438ebe8382f06`）。
> 依据：计划书 v1 §3.2、§3.3–§3.5、§3.9、§4.2、§4.4、§4.8、§4.10、§4.11、§7 M1、附录 G；`docs/m1-decisions.md`、`docs/m1-core-contract.md`、`docs/m1-store-contract.md`、`docs/m1-fixtures.md`。
> 本文件描述的是**已落地并经测试的现状**；凡与计划书/任务说明有出入的地方都在「偏差与未完成」一节明确列出。

## 0. 文件与集成方式

| 文件 | 作用 | 导出 |
| --- | --- | --- |
| `lib/store/search.js` | 记忆检索 / 注入判定 / profile / episode / lore / 访问计数 / 过期标记 | `attachSearch(store)`（default 同） |
| `lib/store/raw.js` | 原话档案写入、FTS 检索、分页读取 | `attachRaw(store)`（default 同） |
| `lib/store/jobs.js` | 任务分段、入队、认领、结算、恢复、写入 episode | `attachJobs(store)`、`splitRangeForInput(messages, maxInputChars, maxMessageChars = Config.capture.maxMessageChars)`（纯函数） |
| `lib/store/transfer.js` | 导出 / 导入（M1 骨架） | `attachTransfer(store)`、`TRANSFER_SCHEMA_VERSION = 1` |
| `lib/store/seed.js` | 测试/基准专用批量 seed（**不是**插件运行时公共 API） | `seedVisibleMemories(store, records, { now } = {})`（default 同） |
| `test/search.test.js` `test/raw.test.js` `test/jobs.test.js` `test/transfer.test.js` | 37 条 `node:test` 用例 | — |
| `bench/m1-bench.js` | 10,000 记忆 + 100,000 原话基准 | 见 `docs/m1-bench.md` |

- **集成**：每个 `attachX(store)` 接收 `createStore()` 返回的 store（或其包装），把方法挂到 store 上并**返回同一 store**；幂等（隐藏标记 `__soulSearchAttached` / `__soulRawAttached` / `__soulJobsAttached` / `__soulTransferAttached`，重复 attach 不重复定义）。lead 在 `lib/store/index.js` 里依次调用即可。
- **store 上下文**（本组实际读取的字段）：`store.db`（必需：`prepare / exec / transaction / now / close`，测试里为 `openDatabase()` 门面）、`store.config`（可选，缺省 `Config`）、`store.clock`（可选，给定时 `nowIso(store.clock)` 取当前时间，否则用 `db.now()`）、`store.log`（可选，用于候选截断告警）。`attachSearch` 在 `store.db` 或 `db.prepare/transaction` 缺失时抛 `TypeError`。
- 本组模块**不修改** `lib/store/index.js`、`config.js`、`db.js`、`normalize.js`、`scope.js`、`checks.js`、`dedup.js`、`memories.js`、`package.json`。
- 时间规则：所有“谁更新/是否过期”的判断都走 `Date.parse()` 得到毫秒再比较，**不比较时间字符串**。SQL 里只有“按 ISO 字符串原样存/取”以及 `nowIso()` 产生的同格式 UTC 字符串。
- 所有 `now`/`at` 参数最终经 `nowIso()` 规范化为 ISO 字符串；非法时间返回 `{ ok:false, error:'invalid', message }`（见各函数）。

## 1. search.js

### 1.1 `searchMemories(query, opts = {})`

**opts**：`{ scope = 'global', kind?, limit = 5, now?, forInjection = false }`

- `scope` 经 `resolveScope`：`undefined/null` → 用 `opts.scope`；字符串以 `project:` 开头时先去掉前缀再 `normalizeScope`（保证已是 `project:<path>` 的 scope 幂等）；其余直接 `normalizeScope`。可见范围 = `m.scope = ? OR m.scope = 'global'`。
- `kind` 给定时只保留该 kind（SQL 里 `AND m.kind = ?`）。
- `limit`：缺省 5；能转成有限的数就 `Math.floor` 后夹到 `0..100`；`0` 直接返回 `[]`。
- `now`：缺省用 store 时钟（`store.clock` 或 `db.now()`）；用于 recency 计算。非法时间回退到当前时钟（不报错）。
- `forInjection = true` 时启用 §3.2 命中判定与 stale 过滤（见 1.2）。
- `queryTokens` 为空（空串、纯停用词、非字符串）→ `[]`。
- **FTS5 查询**：对 `queryTokens` 每个词元加双引号并转义内部 `"`，以 ` OR ` 连接；只对 `memories_fts` 的 `index_body`（`content='memories'` 外部内容表）做 MATCH。

**候选召回 SQL**（先取候选再在 JS 里精算 rel/score，最多 `config.search.maxCandidates`，默认 2000）：

```sql
SELECT m.* FROM memories_fts f JOIN memories m ON m.id = f.rowid
WHERE memories_fts MATCH ?            -- "词1" OR "词2" ...
  AND m.archived = 0
  AND m.review IN ('auto','approved')
  AND (m.scope = ? OR m.scope = 'global')
  [AND m.kind = ?]
ORDER BY m.id ASC
LIMIT maxCandidates + 1
```

- 若返回行数 `> maxCandidates`：按 §3.2 改为**整词 AND** 再查一次（`"词1" AND "词2" ...`，同样条件）；若 AND 结果 `<= maxCandidates` 则用 AND 结果；否则取 `(AND 结果或 OR 结果)` 的前 `maxCandidates` 行并 `store.log(...)` 一条告警。AND 查询本身抛错时忽略并回退 OR 结果。
- 可见性：`archived = 1`、`review` 为 `pending/rejected`、其他 scope 的行**不会**进入候选；`global` 与当前 scope 合并。

**N / df / idf 口径（准确、可复核）**：

- `N = SELECT count(*) FROM memories`：**全表行数**（含 archived/pending/rejected/所有 scope，与计划 §3.2 的“N 为 memories 表总行数”一致）。
- `df(term)`：在 **`memories_fts` 全索引**里包含该整词的不同文档数。实现：每个连接首次使用时建临时表
  `CREATE TEMP TABLE IF NOT EXISTS soul_memories_vocab USING fts5vocab(main, memories_fts, 'row')`，然后对每个词元执行
  `SELECT doc FROM temp.soul_memories_vocab WHERE term = ?`；**只有能进 FTS5 unicode61 词元索引的查询整词**（匹配 `/^[\p{Script=Han}a-z0-9]+$/u`）才走 vocab，其余（含标点/混合大小写等情况）回退为 `SELECT count(*) FROM memories_fts WHERE memories_fts MATCH '"<tok>"'`。两种情况都是全索引口径。
- `idf(N, df) = Math.log(1 + N / (1 + df))`，直接复用 `lib/normalize.js` 的 `idf`。
- 手工校验（N=1001）：df=0 → ln(1+1001)=6.9098；df=1 → ln(1+1001/2)=6.2176；`Math.log(N/2)=Math.log(500.5)=6.2156`。因此 df=1 的单整词 idf 6.2176 ≥ 6.2156 **过**；df=2 → ln(1+333.67)=5.8124 **不过**。

**覆盖率 / rel（§3.2）**：

- 对每条候选，`tokenize(row.content)` 取整词集合与相邻双字集合（按 id 缓存在 `store.__soulSearchCache`，以 `index_body` + `content` 为键防旧值；不改表）。
- `matchedWholeWords` = 查询整词中出现在文档整词集合里的（去重、按查询词元顺序）；`matchedBigrams` = 查询双字中出现在文档双字集合里的。
- `coverage = Σ idf(N, df(词)) / Σ idf(N, df(词))`，分子分母都只取**查询整词**。
- `substring`：`normalizeForExact(content).includes(normalizeForExact(query))`（`checks.js` 的 `normalizeForExact`：去标点空白并转小写；查询处理结果为空则 `false`）。
- `rel = 0.85 * coverage + 0.15 * substring`，**原始浮点**返回（测试里用约等；文档表格里另四舍五入到 4 位仅为展示）。
- 附加调试字段：`matchedWholeWords: string[]`、`matchedBigrams: string[]`、`wholeHits`（命中的整词种类数）、`bigramHits`（命中的双字种类数）、`injectEligible: boolean`、`recency`、`score`。

**注入命中判定**（`injectEligible`，逐条计算）：

1. 整词命中数 ≥ 2；或
2. 整词命中恰为 1 且该词 `idf(N, df) >= Math.log(N / 2)`（**注意是 ≥**；N=1001 时阈值 6.2156，df=1 的 6.2176 过）；或
3. 命中的相邻双字种类数 ≥ 3 且 `rel >= config.search.bigramFallbackMinRel`（默认 0.5）。

- `forInjection = true`：只保留 `injectEligible === true` 的行；且 `stale === 1` 的行只有 `rel >= config.decay.staleMinRelevance`（默认 0.7）才保留。
- `forInjection = false`（工具检索）：**不做**命中判定过滤、**不**过滤 stale（stale 照常带标记返回），所有可见候选都按分数返回。
- 注入结果必为工具结果的子集（同一 query/scope/now 下）。

**排序（plan §3.2 综合分，见「偏差」）**：

- `score = 2 * rel + 0.5 * recency + 0.5 * (importance / 5)`；`recency = exp(-days / 30)`，`days = max(0, (now - Date.parse(updated_at)) / 86400000)`，`updated_at` 非法时 `recency = 0`。`importance` 缺省/非法按 0。
- 排序键：`pinned` 降序（1 在前）→ `score` 降序 → `updated_at` 降序（`Date.parse`，非法视为最小）→ `id` 升序。然后截 `limit`。

**返回**：对象数组，每项为 `memories` 行的全部可见列（`SELECT m.*` 展开，`data` 保持数据库里的 JSON 字符串，与 `getMemoryRow`/`getVisibleMemoryRow` 形态一致，工具与便签可直接 `JSON.parse(row.data)`），另加：
`dataObj`（`JSON.parse(data)` 后的对象；解析失败为 `{}`）、`rel`（原始浮点）、`recency`、`score`、`injectEligible`、`matchedWholeWords`、`matchedBigrams`、`wholeHits`、`bigramHits`。行内至少有：`id, kind, content, keys, data, dataObj, scope, importance, pinned, stale, review, origin, updated_at, created_at, valid_from, valid_to, version, last_accessed_at, access_count, source_session, job_id`（后两列由 `m.*` 带出）。

### 1.2 `getProfiles(scope = 'global')`

- 从 `visible_memories`（`archived = 0 AND review IN ('auto','approved')` 视图）取 `kind = 'profile'` 且 `scope IN (当前 scope, 'global')` 的行，按 `id ASC` 读入。
- 对 `['user', 'persona']` 顺序逐个：先找 `row.scope === 当前 scope` 的行，没有再找 `row.scope === 'global'`；都没有则跳过。返回按 `[user, persona]` 顺序的数组（最多 2 条），可能为空数组 `[]`。
- 字段形态同上（`data` 字符串 + `dataObj`）。`scope` 经 `resolveScope`。

### 1.3 `getLatestEpisode(scope = 'global')`

- 从 `visible_memories` 取 `kind = 'episode'` 且 `scope IN (当前 scope, 'global')` 的行；按 `Date.parse(updated_at)` 最大者胜出，**时间相同取 `id` 更大者**（非法时间视为 `-Infinity`）。无行返回 `null`。
- 返回单行对象（同 1.1 行形态，带 `dataObj`）。`dataObj` 规整为 `{ summary, decisions, open_loops }`：`summary` 缺省回退为 `content`，`decisions`/`open_loops` 只保留字符串并过滤其它类型，缺省 `[]`（原始 `data` 字符串照常保留）。

### 1.4 `matchLore(text, scope = 'global')`

- `text` 非字符串或空串 → `[]`。
- 从 `visible_memories` 取 `kind = 'lore'`、`archived = 0`、`scope IN (当前 scope, 'global')` 的行（**不看** `keys` 是否为空；`keys` 为空则无触发词，不命中）。
- `keys` 为逗号分隔触发词：按 `/[,，]/` 切分、`trim`、去空、去重（大小写敏感）。
- 触发规则（§3.9）：
  - 触发词长度（码点）≥ 2 且含 ASCII 字母或数字（`/[A-Za-z0-9]/`）→ **整词**匹配：前后不得紧邻 `[A-Za-z0-9]`。实现：`new RegExp('(?<![A-Za-z0-9])' + escaped + '(?![A-Za-z0-9])', 'iu')`。例：`Rust` 命中 “I use Rust daily” 与 “用Rust写”，不命中 “Rustacean”。
  - 纯中文且长度 ≥ 2 → 子串包含匹配（不被字母数字边界约束；`i` 标志下中文等价普通包含）。
  - 其他（长度 1 的触发词，含单个 ASCII 字母/数字/单个汉字）→ 同样按子串包含匹配（plan 规则）。实现上第二、三类共用“转义后直接匹配、flags `iu`”的正则；逐触发词构造成缓存（`Map<trigger, RegExp>`），未合并为单条 alternation。
- 返回命中的 lore 行数组，每项 `{ ...row, dataObj, matchedTriggers: string[] }`（按 `keys` 中顺序）。
- 排序：`pinned` 降序 → `updated_at` 降序（`Date.parse`）→ `id` 升序。

### 1.5 `recordAccess(ids, at?)`

- `ids` 非数组 → `{ ok:false, error:'invalid', message:'ids 必须是数组' }`。数组元素可为正整数或纯数字字符串（`toId`）；非法元素忽略；去重。空数组或去重后无有效 id → 直接返回 `{ ok:true, updated:0 }`（no-op，不开事务，**也不校验 `at`**）。
- `at` 缺省为当前时钟，非法时间 → `{ ok:false, error:'invalid', message:'at 不是合法时间' }`。
- 单事务执行：`UPDATE memories SET last_accessed_at = ?, access_count = access_count + 1 WHERE archived = 0 AND id IN (...)`。**不修改** `updated_at / version / content / index_body`，**不写** `memory_history`。
- 命中范围：`archived = 0` 的所有 review 状态（含 `pending/rejected/approved/auto`）；不存在的 id、已归档行被忽略，不报错。
- 返回 `{ ok:true, updated: 实际更新行数 }`。

### 1.6 `markStale(now?)`

- 读 `config.decay`：`{ enabled = true, daysUnused = 30, minImportance = 2 }`（缺省按 Config）。`enabled === false` → `{ ok:true, marked:0 }`（no-op）。
- `now` 缺省当前时钟；非法时间 → `{ ok:false, error:'invalid', message:'now 不是合法时间' }`。
- 候选：`archived = 0 AND pinned = 0 AND stale = 0 AND importance <= minImportance`（已是 stale=1 的不重复计数）。
- 过期条件（满足其一）：
  1. `valid_to` 非空且 `Date.parse(valid_to) < nowMs`；
  2. `base = Date.parse(last_accessed_at ?? updated_at)`（字段为空用 `updated_at` 兜底；`base` 非法视为不过期）；`nowMs - base > daysUnused * 86400000`（**严格大于**；恰好等于不算）。
- 单事务内更新 `stale = 1`，返回 `{ ok:true, marked: n }`。

### 1.7 未实现

- `listMemories(filter)`：**M1-C 未实现**（非 M1 硬性要求，留给后续管理页/lead 决定）。

## 2. raw.js（原话档案）

`raw_messages` / `raw_fts` 由 `db.js` 的触发器维护，本模块**不**手动写 FTS 表。

### 2.1 `addRawMessage({ sessionId, msgIndex, role, text, createdAt? })`

- 校验：`input` 普通对象；`sessionId` 非空字符串；`msgIndex` 非负整数；`role ∈ {'user','assistant'}`；`text` 为字符串；`createdAt` 可解析为时间（缺省当前时钟）。失败 → `{ ok:false, error:'invalid', message }`。
- 入库文本按 `config.raw.maxChars`（默认 4000）**按码点**截断（`[...text].slice(0, maxChars)`），`index_body = tokenize(body).indexBody`。
- 唯一键 `(session_id, msg_index)`：已存在则 `UPDATE role, text, index_body, deleted = 0, updated_at = ?`，**保留原 `id` 与 `created_at`**（`createdAt` 入参仅在首次插入时生效）；否则 `INSERT`，`deleted = 0`、`created_at = createdAt`、`updated_at = nowOf(store)`。
- 返回 `{ ok:true, id, inserted: boolean }`（插入 `true`，冲突更新 `false`）。FTS 由触发器同步。

### 2.2 `searchRaw(query, { limit = 5 } = {})`

- `queryTokens(query)` 为空 → `[]`；`limit` 夹到 `0..100`，`0` → `[]`。
- FTS5 查询：`queryTokens` 每个词元加双引号、` OR ` 连接（与搜索记忆相同的中文词元处理）。
- 排序：**`bm25(raw_fts)` 升序（越相关越小）**，同分按 `r.id DESC`（新消息优先）。选择 bm25 而非时间是因原话检索的第一诉求是相关度；`id` 是插入顺序，同分时新消息优先。时间字段只按原样返回，不参与 SQL 排序。
- 只查 `deleted = 0` 的原话。**性能实现**：先让 FTS5 在子查询里按 `bm25(raw_fts) ASC, rowid DESC` 取 top-K（`K = min(limit * 8 + 32, 2000)`），再 `JOIN raw_messages` 过滤 `deleted = 0`、按 `score ASC, id DESC` 取 `limit`；若 top-K 中因混有已删除消息导致返回不足 `limit` 条，则回退到“全量命中排序”SQL 补足（结果与全量排序一致）。优化前 100k 原话上常见词 P95 约 88ms，优化后约 12ms。
- 返回数组，每项：`{ messageId, sessionId, msgIndex, role, createdAt, updatedAt, preview, truncated, length, score }`。`preview` 为最多 200 个码点的前缀；`truncated = 原文码点数 > 200`；`length` 为原文码点数；`score` 为 bm25 浮点（越小越相关）。

### 2.3 `readRaw(messageId, { offset = 0, maxChars = config.raw.maxChars } = {})`

- `messageId` 经 `toId`；非正整数/不存在/已删除 → `{ ok:false, error:'not_found' }`。
- `offset` 必须是非负整数，`maxChars` 必须是正整数（缺省 `config.raw.maxChars`），`maxChars` 会被夹到不超过 `config.raw.maxChars`；非法 → `{ ok:false, error:'invalid', message }`。
- 按**码点**切片：`chars = [...text]`；`offset >= chars.length` 时返回空串。
- 返回 `{ ok:true, messageId, sessionId, msgIndex, role, createdAt, updatedAt, text, offset, length, truncated, nextOffset }`：`length` 为原文总码点数；`truncated` 表示后面还有内容；`nextOffset` 为下一分页起点，没有更多时为 `null`。

### 2.4 `getRawMessage(messageId)`

- 返回原话完整行（`{ ...row }`，含 `deleted` 字段）或 `null`；供 jobs/恢复等内部使用，不过滤 deleted。

## 3. jobs.js（任务队列）

`jobs` 表：`id, session_id, from_msg_index, to_msg_index, status, attempts, next_run_at, last_error, claimed_at, claimed_by, created_at, updated_at, episode_memory_id`；唯一键 `(session_id, from_msg_index)`。状态机：`pending` → `running` → `done` / `failed`（可重试）/ `dropped`（超最大次数）。

### 3.1 `splitRangeForInput(messages, maxInputChars)`（纯函数；store 上同名方法用 store 配置）

- `messages`：按 `msgIndex` 升序的 `[{ msgIndex, text }]`（函数内部仍按 `msgIndex` 升序排序；`text` 非字符串视为空串；`msgIndex` 非负整数否则 `TypeError`）。`maxInputChars` 非正整数 → `RangeError`。`maxMessageChars` 缺省 `Config.capture.maxMessageChars`（默认 2000）。
- 每条消息先按码点截到 `maxMessageChars`，再累计码点数；累计超过 `maxInputChars` 就切成连续范围 `[{ from, to }]`（`from`/`to` 是消息的 `msgIndex`）。单条本身就超过 `maxInputChars` 的**单独成段**（不丢、不拆）。
- 空输入 → `[]`。输入 `msgIndex` 不连续时**不**按缺口拆段（纯函数只按累计长度分段；`recoverJobs` 会先把未覆盖原话切成连续 runs 再调用）。
- 返回 `[{ from, to }, ...]`。

### 3.2 `enqueueJob({ sessionId, from, to, now? } = {})`

- 校验：`input` 普通对象；`sessionId` 非空字符串；`from`/`to` 非负整数且 `from <= to`；`now` 可解析（缺省当前时钟）。失败 → `{ ok:false, error:'invalid', message }`。
- 插入 `status='pending'`, `attempts=0`, `next_run_at = created_at = updated_at = nowIso(now)`。唯一 `(session_id, from_msg_index)` 冲突则忽略，返回已有任务的 `{ ok:true, id, inserted:false, from: 已有.from, to: 已有.to }`。
- 新插入返回 `{ ok:true, id, inserted:true, from, to }`。

### 3.3 `enqueueJobs(sessionId, ranges, now?)`

- 先校验全部 ranges（`from/to` 非负整数且 `from<=to`；非数组 → `invalid`），再在**单事务**里逐个 `insertJob`（重复忽略）。返回 `{ ok:true, inserted: 新插入数, jobs: [{ id, inserted, from, to }, ...] }`（按传入顺序，含重复项对应的已有任务）。

### 3.4 `claimNextJob({ workerId, now? } = {})`

- `workerId` 必须是非空字符串（否则 `TypeError`）；`now` 非法 `RangeError`。
- 单事务内：读出 `status IN ('pending','failed','running')` 的任务，按 `Date.parse(next_run_at)` 升序（非法视为 `Infinity`）再按 `id` 升序；选第一条满足 `Date.parse(next_run_at) <= nowMs` 且（`claimed_at IS NULL` 或 `nowMs - Date.parse(claimed_at) > LEASE_MS`，或 `claimed_at` 非法）的任务。`LEASE_MS = 10 * 60 * 1000`（租约严格大于 10 分钟才算过期）。
- `UPDATE jobs SET status='running', claimed_at=nowIso(now), claimed_by=workerId, updated_at=nowIso(now) WHERE id=? AND status=? AND claimed_at IS ? RETURNING *`（条件更新，原子认领；两并发 worker 不会重复认领同一任务；过期的 `running` 任务可被重新认领，`claimed_by` 改为新 worker）。返回任务对象或 `null`。

### 3.5 `settleJob(jobId, { ok, error?, now?, workerId? } = {})`

- `jobId` 非法 → `{ ok:false, error:'not_found', message:'任务不存在' }`；`ok` 不是布尔或 `now` 非法 → `{ ok:false, error:'invalid', message }`。
- 单事务：任务不存在 → `{ ok:false, error:'not_found', message }`；`status !== 'running'` → `{ ok:false, error:'not_running', message }`；若给了 `workerId` 且与 `claimed_by` 不同 → `{ ok:false, error:'not_running', message }`（不结算别人的任务；不传 `workerId` 则不校验归属）。
- 成功（`ok === true`）：`status='done'`, `last_error=NULL`, `claimed_at/claimed_by=NULL`, `updated_at=now`。
- 失败（`ok === false`）：`attempts = attempts + 1`；若 `attempts >= config.capture.maxAttempts`（默认 5）→ `status='dropped'`；否则 `status='failed'`，`next_run_at = now + BACKOFF_MINUTES[min(attempts - 1, 3)] 分钟`，退避表 **`[1, 5, 15, 60]` 分钟**：第 1 次失败退 1 分钟、第 2 次 5 分钟、第 3 次 15 分钟、第 4 次及以后 60 分钟。`last_error = error == null ? null : String(error)`；`claimed_at/claimed_by` 清空。
- 返回 `{ ok:true, status, job: {...最新行} }`。

### 3.6 `recoverJobs({ now? } = {})`

- `now` 可解析（缺省当前时钟）。单事务：
  1. 只处理**有 `done` 任务**的会话：每个会话 `maxTo = MAX(to_msg_index)`（数值比较）取该会话 done 任务的最大 `to_msg_index`；没有 done 任务的会话不动。
  2. 取该会话 `deleted = 0 AND msg_index > maxTo` 的原话，按 `msg_index` 升序；排除已被任何任务（`pending/running/failed/done` 均算覆盖）区间 `[from,to]` 覆盖的消息。
  3. 剩余的未覆盖原话按 `msg_index` 连续切成 runs，每个 run 经 `splitRangeForInput` 按 `maxInputChars` 分段，逐段 `insertJob`（唯一 `(session,from)` 防重）。
- 返回 `{ ok:true, created: n, jobs: [新建任务完整行...] }`。二次调用（无新原话/已被覆盖）`created: 0`（幂等）。

### 3.7 `addEpisode(input, by)`

- **权限**：`by` 只能是 `'llm'` 或 `'system'`；否则 `{ ok:false, error:'forbidden', message }`（不写库）。`input` 必须是普通对象（否则 `invalid`）。
- `input = { jobId, content, data?, sessionId?, scope? }`：
  - `jobId`：正整数（或纯数字字符串），且 `jobs.id` 必须存在，否则 `{ ok:false, error:'not_found', message:'任务 #<jobId> 不存在' }`。
  - `content`：`checkContent('episode', content)`（trim 非空、≤4000 码点），返回 trim 后的文本；失败 → `{ ok:false, error:'invalid', message }`。
  - `data`：先经 `checkData`（`undefined/null` → `'{}'`；字符串须为 JSON 普通对象；对象直接序列化）；再规整为 `{ summary, decisions, open_loops }`：`summary` 必须是字符串或 `undefined/null`（缺省/空时回退为 `content`）；`decisions`、`open_loops` 缺省 `[]`，必须是数组且每项为字符串；额外字段丢弃；不符合 → `invalid`。
  - `scope`：缺省（`undefined`/`null`）→ `'global'`；字符串以 `project:` 开头先去掉前缀再 `normalizeScope`；非法 → `invalid`。
  - `session`：优先 `job.session_id`；任务行为空时用 `input.sessionId`（非字符串 → `invalid`）。
  - 时间：**用 store 时钟**（`nowOf(store)`），不读取 `input.now`（任务说明的 `input` 签名里没有 `now`，实现未支持；见偏差）。
- **敏感检查**：`scanSensitive(content, dataJson)`（`checks.js`；同时扫 content 与 `data` 的 JSON 文本）。命中 → 把 `{ at: now, kind:'episode', by, rules, preview }` 追加到 `meta` 表的 `blocked_audit` JSON 数组（保留最近 50 条，键名同 `memories.js` 的 `blocked_audit` 约定），`store.log` 一条，返回 `{ ok:false, error:'sensitive', rules, preview }`；**不**写 memories、不写历史、不动任务。默认拒绝，无 `allowSensitive` 旁路（任务说明未要求；见偏差）。
- **注入检查**：`detectInjection(content + '\n' + dataJson)`；命中 → `review = 'pending'`，否则 `'auto'`。
- **写库（单事务）**：
  - 若 `jobs.episode_memory_id` 已指向存在的 episode 行（同一任务重跑）：**更新同一条**：`content, data, index_body, review, stale = 0, updated_at = now, version = version + 1`（不改 `scope/origin/session/job_id`），并写 `memory_history` `op='update'`、`changed_by = by`、快照为更新后的整行；返回 `{ ok:true, id, created:false, review }`。
  - 否则 `INSERT` 新 episode 行：`kind='episode'`, `content`, `data`（规整后的 JSON 字符串）, `index_body = tokenize(content).indexBody`, `keys=''`, `importance=3`, `origin`（见偏差）, `review`, `stale=0`, `archived=0`, `pinned=0`, `source_session=session`, `job_id=jobId`, `created_at=updated_at=now`, `last_accessed_at=NULL`, `access_count=0`, `version=1`；`UPDATE jobs SET episode_memory_id=?, updated_at=?`；写 `memory_history` `op='add'`、`changed_by=by`；返回 `{ ok:true, id, created:true, review }`。
- 可见性：`review='pending'` 的行不会被 `searchMemories(forInjection=true)` / `visible_memories` / `getLatestEpisode` 注入；工具检索也看不到 pending（`review IN ('auto','approved')`）。
- **偏差**：`db.js` 的 `memories.origin` CHECK 只允许 `('user','llm','tool','import')`，所以 `by='system'` 时 `origin` 写 `'llm'`、`changed_by` 写 `'system'`（`by='llm'` 时 `origin='llm'`、`changed_by='llm'`）；契约字段 `origin` 无法区分 system/llm，历史与审计可区分。

## 4. transfer.js（M1 骨架）

### 4.1 `exportAll({ includeSensitive = false } = {})`

- 返回 `{ schemaVersion: 1, installationId?, exportedAt, memories: [...], raw: [...], redacted, sensitiveHits, rawRedacted }`。
- `memories`：`review IN ('auto','pending','approved')` 的所有行（**含已归档，不含 rejected**），`ORDER BY id ASC`，列为表原始列（`...row`）。
- `raw`：`raw_messages` 中 `deleted = 0` 的行，`ORDER BY session_id, msg_index`，原始列。
- `installationId`：从 `meta` 表读 `installation_id` 或 `installationId`；没有则省略该键。`exportedAt` = 当前时钟 ISO。
- **敏感处理（M1 粗粒度）**：
  - 默认 `includeSensitive = false`：对每条记忆的 `content` 与 `data`（非空且非 `'{}'` 时）分别 `scanSensitive`。命中则 `sensitiveHits++`；`content` 命中 → 导出内容替换为 `maskPreview(content)`（`checks.js`，前 2 码点 + `*`）且 `index_body = ''`；`data` 命中 → `data = '{}'`；该行带 `sensitiveRedacted: true` 且 `redacted++`。未命中行带 `sensitiveRedacted: false`。
  - 对 raw：命中 → `sensitiveHits++`；默认把 `text` 换成 `maskPreview(text)`、`sensitiveRedacted: true`、`rawRedacted++`、`redacted++`；命中但未脱敏的行不存在。未命中行 `sensitiveRedacted: false`。
  - `includeSensitive = true`：不脱敏，所有行 `sensitiveRedacted: false`；`sensitiveHits` 仍统计命中数，`redacted = 0`。
  - 这是可逆性很低的粗粒度脱敏（整段替换成 2 码点 + `*`），不是逐项打码，也不改写 `keys`/`index_body` 中可能出现的敏感片段；正式逐项脱敏留待 M5。导出不会修改库内数据。
- **TODO(M5)**：归档范围选项（是否包含 archived）、按 scope 导出、真正的逐项字段级脱敏、附件/embedding/审计等扩展字段、导入 raw。

### 4.2 `importAll(payload, { by = 'import' } = {})`

- `by` 只能是 `'import'` 或 `undefined`（内部固定写 `origin='import'`, `changed_by='import'`）；其他 → `{ ok:false, error:'forbidden', message }`。`payload` 非普通对象 → `{ ok:false, error:'invalid', message }`；`payload.schemaVersion !== 1` → `{ ok:false, error:'unsupported_schema', message }`；`payload.memories` 非数组 → `{ ok:false, error:'invalid', message }`。空数组 → `{ ok:true, added:0, skipped:0, pending:0, invalid:0 }`（不写库）。
- 在**一个事务**内逐条处理 `payload.memories`（容错：非法项计入 `invalid` 并继续，不中断整批）：
  - 校验：普通对象；`kind ∈ KINDS`；`content` 经 `checkContent`（trim 非空 ≤ 上限）；`data` 经 `checkData`（缺省 `'{}'`）；`scope` 经 `normalizeScope`（`project:` 幂等；缺省 `'global'`，非法 scope → invalid）；`importance`：缺省 3，必须是 1..5 的整数否则 invalid；`keys`：`profile` 只允许 `user`/`persona`，`lore` 为逗号分隔非空触发词（按 `parseKeys` 规则），其它 kind 允许为空/忽略（`''`）。
  - **dedup（不覆盖、不删除）**：按 `content` 规范化后的文本（`trim` + 空白折叠为单个空格 + 小写；不做标点/语义归一）与该库**全部已有记忆**（含 archived/rejected/pending）以及本批已成功导入的记录比较；已存在 → `skipped++`，跳过。去重判断发生在全部校验通过之后（校验失败的记录不会占用去重位，后面同样的合法 content 仍可导入）。
  - 通过 → `INSERT`：`kind, scope, content(trim), data, index_body = tokenize(content).indexBody, keys, importance, origin='import', review='pending', stale=0, archived=0, pinned=0, valid_from/valid_to=NULL, source_session='', job_id=NULL, created_at=updated_at=now, last_accessed_at=NULL, access_count=0, version=1`；写 `memory_history` `op='add'`、`changed_by='import'`。`added++`。
  - 不导入 `raw`；不导入 `pinned/stale/review/valid_*/timestamps` 等状态字段（一律按上面重置）。
- 返回 `{ ok:true, added, skipped, pending: added, invalid }`；若有非法项另带 `errors: [{ index, reason }, ...]`（`index` 为 `payload.memories` 下标）。`pending` 等于本批新增数（导入项一律 pending）。
- **TODO(M5)**：导入 raw、导入时保留/映射 review 与 pinned/stale、跨库 id 冲突策略、导入报告/回滚粒度、版本迁移（仅支持 schemaVersion 1）。

## 5. seed.js（内部测试/基准助手）

- `seedVisibleMemories(store, records, { now } = {})`：直接 SQL 批量插入 `memories`（**跳过 dedup/checks**，保证测试/基准语料全部可见）；单事务。每条：`kind = rec.kind ?? 'fact'`（必须在 `profile/lore/fact/episode` 中，否则 `TypeError`）；`review = rec.review ?? 'auto'`，允许显式给 `pending/rejected` 以测试可见性过滤（`auto|approved|pending|rejected`，其它 `TypeError`）；`content = String(rec.content ?? '')` 且不能为空（否则 `TypeError`）；`data`：缺省 `'{}'`，对象则 `JSON.stringify`，字符串原样；`index_body = rec.indexBody ?? tokenize(content).indexBody`；`scope = rec.scope ?? 'global'`（**原样传库，不做 normalizeScope**）；`keys = rec.keys ?? ''`；`importance = rec.importance ?? 3`；`origin = rec.origin ?? 'user'`；`stale = rec.stale ?? 0`（原样，不校验 0/1）；`pinned = rec.pinned ?? 0`；`valid_from/valid_to ?? null`；`source_session ?? ''`；`job_id ?? null`。**`archived` 固定写 0**（不接受 rec.archived；测试要归档请随后 `UPDATE memories SET archived=1`）。时间：`now = opts.now ? nowIso(opts.now) : (store.clock ? nowIso(store.clock) : db.now())`；`created_at = rec.created_at ?? now`，`updated_at = rec.updated_at ?? rec.created_at ?? now`；`last_accessed_at = rec.last_accessed_at ?? null`，`access_count = rec.access_count ?? 0`，`version = rec.version ?? 1`。返回 `{ ok:true, inserted: ids.length, ids }`。
- **仅**测试/基准使用；不导出到插件运行时公共 API（即使 `lib/store/index.js` 选择 re-export，也应标注内部）。

## 6. 验证结果

### 6.1 测试

命令：`cd "/e/<workspace>/dsh-soul" && node --test test/search.test.js test/raw.test.js test/jobs.test.js test/transfer.test.js`
结果：**37 tests / 37 pass / 0 fail**（search 16、raw 7、jobs 7、transfer 7；约 0.5–0.7s）。覆盖点包括：FTS 中文整词与双字召回、rel 手算、三种注入命中分支（含 df=0 与 df=1 两侧 idf 阈值）、stale 注入过滤（rel<0.7 排除、≥0.7 保留）、scope 隔离与 global 合并、visible 过滤（pending/rejected/archived）、kind 过滤、limit 与排序（pinned / score / updated_at / id）、getProfiles 的 scope 优先与 user/persona 顺序、getLatestEpisode、matchLore 规则、recordAccess（计数、不改 updated_at/version、无历史）、markStale（valid_to 过期、久未访问边界、禁用开关、幂等）、raw 增改查分页（含码点截断、已删除过滤、top-K 回退）、jobs 分段/入队/认领/退避/attempts/dropped/recover 幂等/addEpisode 首次与重跑更新同一条+权限+注入→pending+敏感→拒绝+审计、transfer 往返与容错校验。

覆盖率（Node 24 内置，`node --test --experimental-test-coverage --test-coverage-include='lib/store/search.js' ... 'lib/store/seed.js'`，以最近一次测量为准）：整体行 97.0% / 分支 86.3% / 函数 100%；jobs 行 97.97%、raw 100%、search 93.82%、seed 96.36%、transfer 100%（分支 70%–93%）。均 ≥80% 行覆盖。

### 6.2 1001 语料 × 27 个 RETRIEVAL_SAMPLES 实测

语料：`buildCorpus()` 的 1001 条（31 条真实 + 970 条填充），全部经 `seedVisibleMemories` 写入为可见；`N = 1001`。每条样本分别跑工具式（`forInjection:false, limit:10`）与注入式（`forInjection:true, limit:10`）。`tool`/`inj` 为返回条数，`topId` 为工具式首条在语料中的 id，`topRel`/`topScore` 为工具式首条的 rel / 综合分（4 位小数展示）。

| 样本 id | tool 条数 | inj 条数 | top id | top rel | top score |
| --- | ---: | ---: | ---: | ---: | ---: |
| r01-memory-plugin-search-plan | 1 | 1 | 1 | 0.5464 | 2.0928 |
| r02-my-previous-search-plan | 1 | 1 | 1 | 0.5464 | 2.0928 |
| r03-ml-course | 1 | 1 | 2 | 0.5464 | 1.9928 |
| r04-long-query-31-tokens | 10 | 6 | 1 | 0.0943 | 1.1886 |
| r05-long-message-with-performance-issue | 10 | 1 | 3 | 0.1386 | 1.1773 |
| r06-stopword-only-fragment | 0 | 0 | — | — | — |
| r07-continue | 0 | 0 | — | — | — |
| r08-that-one | 0 | 0 | — | — | — |
| r09-write-a-sort-algorithm | 0 | 0 | — | — | — |
| r10-ai-noise-and-top | 2 | 2 | 6 | 1 | 2.9 |
| r11-what-drink-do-i-like | 4 | 0 | 4 | 0.3691 | 1.6383 |
| r12-search-plan-two-words | 1 | 1 | 1 | 1 | 3 |
| r13-coffee-single-rare-word | 1 | 1 | 4 | 1 | 2.9 |
| r14-tea-single-rare-word | 1 | 1 | 5 | 1 | 2.8 |
| r15-prepare-ielts | 1 | 1 | 8 | 1 | 2.9 |
| r16-peanut-allergy | 1 | 1 | 9 | 1 | 3 |
| r17-backend-engineer | 1 | 1 | 15 | 1 | 2.8 |
| r18-half-marathon | 1 | 1 | 22 | 1 | 2.8 |
| r19-my-coffee-preference | 1 | 1 | 4 | 0.4026 | 1.7052 |
| r20-do-i-like-coffee | 10 | 4 | 4 | 0.85 | 2.6 |
| r21-weekend | 1 | 1 | 25 | 1 | 2.7 |
| r22-hobbies-weekend | 10 | 1 | 25 | 0.26 | 1.2201 |
| r23-thanks-all-stopwords | 0 | 0 | — | — | — |
| r24-budget-common-word-limitation | 2 | 0 | 11 | 1 | 2.8 |
| r25-budget-900 | 1 | 1 | 12 | 1 | 2.8 |
| r26-budget-100 | 2 | 1 | 11 | 0.85 | 2.5 |
| r27-ielts-bigram-only-limitation | 1 | 0 | 8 | 0.15 | 1.2 |

**与 `docs/m1-fixtures.md` 期望的对照（按 plan §3.2 公式为准，不改 fixtures）**：

- 空查询/停用词 r06/r07/r08/r09/r23 → `[]`：一致。
- `expectedMiss` r11/r24/r27：**注入式**均为 0 条（漏召）✅；但**工具式**按 §3.2 不做命中判定过滤，会返回低 rel 候选（r11 4 条，首条 rel 0.3691；r24 2 条，首条 rel 1.0；r27 1 条，rel 0.15），且首条 `injectEligible` 均为 `false`，不会进入注入结果。这是与 fixtures 文档「召回为空」表述的**口径差异**，不是实现偏差：fixtures 的「空」对应注入召回；工具检索如实返回低分候选。
- r26（「100 万预算」期望「预算 900 万」不命中）：工具式返回 2 条 `['预算是 100 万', '预算 900 万']`，首条 rel 0.85、`injectEligible=true`；第二条 rel 未达注入判定、`injectEligible=false`，注入式只返回 1 条。fixtures 的「不命中」同样应按注入判定理解。
- r10（人工智能）：工具式 top2 恰为 `用户在学人工智能`（rel=1, score=2.9）与噪声 `人的智能，人工成本很高`（rel=0.85, score=2.6? 表中 topScore 为首条 2.9）；`importance=5` 的 `用户在学人工智能` 排在噪声前 ✅。r10 是排序断言，不是不命中断言。r20 首条 `用户喜欢喝咖啡` rel=0.85 ✅；r12–r19、r21、r25、r03 等首条与期望一致。
- 实现偏差汇总（测试里 `deviations` 的 id）：`r11`、`r24`、`r26`、`r27`——均属“工具式返回低 rel 候选、注入式不命中”，按 plan 公式为准并记录。

## 7. 偏差与未完成（TODO）

1. **综合分 vs 任务说明的简化排序**：任务说明写“score = importance*rel，pinned 优先”；计划书 §3.2（224–226 行）给出的是 `score = 2*rel + 0.5*recency + 0.5*(importance/5)`。按“以 plan 公式为准”执行了后者；`pinned` 仍最优先，同分按 `updated_at` 降序、`id` 升序。若 lead 最终决定切回 `importance*rel`，只需改 `search.js` 的 `score` 一行与对应测试。
2. **addEpisode 的 `origin`**：`db.js` CHECK 只有 `('user','llm','tool','import')`，`by='system'` 时 `origin='llm'`、`changed_by='system'`（已在 3.7 记录）。
3. **addEpisode 不接受 `input.now`**：时间一律取 store 时钟（测试用 `store.clock` 控制）。若 M3 需要外部传入时间，可在后续加。
4. **addEpisode 敏感项默认拒绝且无旁路**：`{ ok:false, error:'sensitive', rules, preview }`，并写 `meta.blocked_audit`（保留最近 50 条）。未实现 `allowSensitive`/用户确认后入库。
5. **matchLore 逐触发词正则**（带缓存），未合并成单条 alternation；语义与 §3.9 一致（含长度 1 触发词按包含匹配）。
6. **transfer M1 仅骨架**：raw 不导入；导出不含 `rejected`；脱敏是整段替换（`maskPreview`）而非逐项；不保留 review/pinned/stale/时间戳等（导入统一 `pending/origin=import`）；仅支持 schemaVersion 1；去重为内容规范化文本相等（不是语义/标点归一）。见 §4 的 TODO(M5)。
7. **listMemories 未实现**。
8. **seed 的 review 允许 `pending/rejected`**（为测试可见性过滤），生产路径不要用它。
9. **上游说明**：`lib/normalize.js` 的 `tokenize(text).indexBody` 是属性（不是函数）；`getMemoryRow` 返回的 `data` 为字符串（本组返回一致，另附 `dataObj`）。运行环境 Node 实测 v24.19.0（任务说明写 v24.22.3，差异仅为补丁版本，未影响测试）。
10. **性能优化**：`searchRaw` 采用 top-K 子查询 + 回退；`searchMemories` 候选上限 + 分数在 JS 精算（无 SQL 侧 bm25 排序），P95 见 `docs/m1-bench.md`。
