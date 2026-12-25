# M1-A 核心模块契约（config / db / normalize / scope）

- 编写：m1-core（受 lead 委派）；日期：2026-12-25。
- 范围与写权限：只写了 `lib/config.js`、`lib/db.js`、`lib/normalize.js`、`lib/scope.js`、`test/core.test.js`、本文件。
- 依据：计划书 v1.2 §3.1、§3.2、§4.4（token 估算/截断）、§4.7、§4.9、§7 M1；`docs/m1-decisions.md`（A 自有 SQLite、C 手写校验、E 中文检索、F node:sqlite）。
- 运行时：本机 `node v24.19.0`（Host 内为 24.22.3），ESM，`node:sqlite` 内建，零第三方依赖。全部模块为纯 ESM 命名导出。
- 测试命令：`cd dsh-soul && node --test test/core.test.js`（内存库 + 一个临时文件库，测试后清理）。

## 0. 实测结果摘要

`node --test test/core.test.js`：`tests 20 / suites 4 / pass 20 / fail 0`（约 220 ms；`node:sqlite` 的 ExperimentalWarning 忽略）。
`node --test --experimental-test-coverage test/core.test.js`：行覆盖 config.js 99.48%、db.js 100%、normalize.js 98.96%、scope.js 100%，合计 99.52%。

| 验收点 | 实测 |
| --- | --- |
| Config 默认值按 §4.7 全量 + `dbPath:''`，冻结 | 通过 |
| loadConfig 深合并、不改默认值、数组整体替换 | 通过 |
| 数值边界（budgetTokens 199 拒/200 过、turnsPerJob 0 拒/1 过、idleMinutes 0.5 拒/1 过、阈值 0 与 1 过、-0.01/1.01 拒） | 通过，错误消息含字段路径 |
| 枚举 llm.provider / embedding.provider / coexist.mode，未知值拒 | 通过 |
| openai 时 baseUrl 必填（llm 与 embedding 两处，空白串也拒） | 通过 |
| 未知键、类型错误、坏结构报错且含字段名 | 通过 |
| resolveDbPath 空串/空白回退 `homedir()/.dsh/state/dsh-soul/soul.db` | 通过 |
| nowIso UTC 毫秒 Z + 注入时钟 + 非法时间抛 RangeError | 通过 |
| 建全量表/索引/view/虚表/6 个触发器，`PRAGMA user_version = 1` | 通过（sqlite_master 核对） |
| memories FTS 插入命中 → UPDATE 后旧词不命中、新词命中 → DELETE 后不命中 → `integrity-check` 通过 | 通过 |
| raw FTS 同上（含 deleted 列更新、唯一索引 (session_id,msg_index) 冲突） | 通过 |
| visible_memories 只含 archived=0 且 review IN (auto,approved)；pending/rejected/archived 不可见 | 通过 |
| profile 唯一索引含 scope：同 scope 同 keys 二次插入 UNIQUE 失败；不同 scope 成功；归档后可重插；非 profile 不受限 | 通过 |
| 事务 COMMIT 返回值、抛错 ROLLBACK 且原样抛出、异步 fn 被拒并回滚、close 幂等 | 通过 |
| 文件库：自动建父目录、journal_mode=wal、synchronous=2(FULL)、busy_timeout=5000、重开不重复迁移、user_version 高于代码时拒绝打开 | 通过 |
| normalize：整词小写、单字丢弃、相邻双字去停用字、去重、indexBody | 通过 |
| queryTokens：停用词/全停用字词/双字停用词都被剔除，空查询返回 [] | 通过 |
| idf 公式、dice 集合系数（含空集返回 0、接受 Set） | 通过 |
| estimateTokens：汉字/全角标点 1、其他 ceil(n/4)、>20 连续 ASCII ceil(len/2) | 通过 |
| truncateToTokens：放得下原样返回；句末优先；`…` 计入 cap；cap=1 → `'…'`；cap<1 → `''`；逐 cap 扫描不超限 | 通过 |
| scope：空归 global；`E:\Work\Project\` → `project:e:/work/project`；`..` 折叠；根路径；大小写分支 | 通过 |

## 1. `lib/config.js`

导出：`Config`（深冻结对象）、`loadConfig(raw)`、`resolveDbPath(config)`。

- `Config` 的键与 §4.7 完全一致，另加 `dbPath: ''`。默认值：capture（enabled/turnsPerJob=10/idleMinutes=10/minIdleMessages=4/maxMessageChars=1500/maxInputChars=24000/maxPendingJobs=20/maxAttempts=5/strictReview=false）、inject（enabled/budgetTokens=1500/compactBudgetTokens=500/safetyFactor=0.85）、caps（standard 300/250/200/120，compact 160/150/120/80）、limits（standard 2/2/4/8，compact 2/1/2/3；顺序 profile/episode/lore/fact）、raw（maxChars=4000/retentionDays=0）、dedup（0.4/0.6）、decay（enabled/daysUnused=90/minImportance=2/staleMinRelevance=0.7）、search（maxCandidates=2000/bigramFallbackMinRel=0.5）、llm（provider='auto'/model=''/maxOutputTokens=1500/openai{baseUrl,apiKey,model 空}/remote.sendHistory=false）、embedding（provider='none'/openai{baseUrl,apiKey 空,model='bge-m3'}）、coexist（mode='auto'/longContextPluginIds=[]/longContextToolNames=[]）、dbPath=''。
- `loadConfig(raw = {})`：`raw` 为 `undefined`/`null` 视为 `{}`；返回全新普通对象（默认值深拷贝，不共享引用）。**深合并**：普通对象逐键递归；数组与标量整体替换（数组也复制）。**未知键报错**（不忽略）。`raw` 非普通对象（数组、标量）报错。
- `resolveDbPath(config = Config)`：`dbPath` 为字符串且 `trim()` 非空时返回去首尾空白的值；否则返回 `join(homedir(), '.dsh', 'state', 'dsh-soul', 'soul.db')`；`dbPath` 非字符串（且非 undefined/null）抛 `TypeError`。不做 `~` 展开。
- 错误：`throw new Error('配置校验失败：<字段路径> <原因>')`。字段路径形如 `llm.openai.baseUrl`、`inject.budgetTokens`、`coexist.mode`、`capture.bogus`；`capture.turnsPerJob: undefined` 也会落成类型错误。早退：首个失败即抛出。

校验规则（除计划书点名项外，其余为工程上合理的类型/尺度约束，均会在下节列为补充假设）：

| 字段 | 规则 |
| --- | --- |
| capture.enabled / strictReview，inject.enabled，decay.enabled，llm.remote.sendHistory | boolean |
| capture.turnsPerJob、minIdleMessages、maxMessageChars、maxInputChars、maxPendingJobs、maxAttempts | 整数 ≥ 1 |
| capture.idleMinutes | 有限数 ≥ 1 |
| inject.budgetTokens | 有限数 ≥ 200（计划书点名） |
| inject.compactBudgetTokens | 有限数 ≥ 1 |
| inject.safetyFactor、dedup.reviewThreshold、dedup.duplicateThreshold、decay.staleMinRelevance、search.bigramFallbackMinRel | 有限数，0 ≤ x ≤ 1（闭区间） |
| caps.standard/compact.{profile,episode,lore,fact} | 整数 ≥ 1 |
| limits.standard/compact.{profile,episode,lore,fact} | 整数 ≥ 0 |
| raw.maxChars | 整数 ≥ 1；raw.retentionDays 整数 ≥ 0 |
| decay.daysUnused | 整数 ≥ 1；decay.minImportance 整数 1..5 |
| search.maxCandidates、llm.maxOutputTokens | 整数 ≥ 1 |
| llm.provider | `'auto' \| 'openai' \| 'none'` |
| embedding.provider | `'none' \| 'openai'` |
| coexist.mode | `'auto' \| 'on' \| 'off'` |
| llm.openai.{baseUrl,apiKey,model}、embedding.openai.*、llm.model、dbPath | string |
| coexist.longContextPluginIds / longContextToolNames | string[] |
| llm.provider === 'openai' | `llm.openai.baseUrl.trim() !== ''`，否则 `llm.openai.baseUrl` 报错 |
| embedding.provider === 'openai' | `embedding.openai.baseUrl.trim() !== ''`，否则 `embedding.openai.baseUrl` 报错 |

示例：

```js
import { Config, loadConfig, resolveDbPath } from './lib/config.js';
const cfg = loadConfig({ inject: { budgetTokens: 2000 }, llm: { openai: { baseUrl: 'http://127.0.0.1:8000/v1' } } });
// cfg.inject.budgetTokens === 2000；cfg.inject.safetyFactor === 0.85（其余默认值保留）
loadConfig({ inject: { budgetTokens: 100 } }); // Error: 配置校验失败：inject.budgetTokens 不得小于 200，收到 100
const dbFile = resolveDbPath(cfg); // C:\Users\<user>\.dsh\state\dsh-soul\soul.db（dbPath 为 '' 时）
```

## 2. `lib/db.js`（后续 store 子代理直接使用）

导出：`SCHEMA_VERSION`（=1）、`migrations`（`[{version:1, sql}]`，只读参考）、`nowIso(clock)`、`openDatabase({ path=':memory:', clock } = {})`。

```js
import { openDatabase } from './lib/db.js';
const db = openDatabase({ path: resolveDbPath(cfg), clock: () => new Date() });

// 用法一：便捷门面（全部同步）
db.exec("UPDATE memories SET stale = 1 WHERE ...");              // 无参数多条 SQL
const stmt = db.prepare('SELECT * FROM visible_memories WHERE id = ?'); // 返回 node:sqlite 原生 StatementSync
const row = stmt.get(5);        // 行对象（null 原型；列名→值）；无行返回 undefined
const rows = stmt.all();        // 数组
const info = stmt.run(a, b);    // { changes, lastInsertRowid }（lastInsertRowid 可能是 number 或 bigint，比较/相加请先 Number()）

// 用法二：事务（必须是同步函数，可返回值）
const id = db.transaction(() => {
  const r = db.prepare('INSERT INTO memories(kind, content, index_body, created_at, updated_at) VALUES (?,?,?,?,?)')
    .run('fact', '用户喜欢咖啡', '用户 喜欢 咖啡 欢咖', db.now(), db.now());
  db.prepare('UPDATE meta SET value = ? WHERE key = ?').run('1', 'counter');
  return Number(r.lastInsertRowid);
}); // 抛错则已执行语句全部回滚并原样重抛；fn 返回 Promise 视为错误并回滚
db.close(); // 幂等
```

返回对象 `{ raw, path, now, close, exec, prepare, transaction }`：

| 成员 | 说明 |
| --- | --- |
| `raw` | 原生 `DatabaseSync` 实例（应急/高级用途，如 `raw.exec`、`raw.prepare`、`raw.close` 之外的 API） |
| `path` | 打开时传入的路径字符串（内存库为 `':memory:'`） |
| `now()` | `nowIso(clock)`，UTC 毫秒 ISO Z，如 `2026-12-25T00:00:00.000Z` |
| `close()` | 关闭连接；重复调用安全（第二次直接返回）。关闭后再调 exec/prepare/transaction 会由驱动抛错 |
| `exec(sql)` | 等价 `raw.exec(sql)`，返回 undefined；可执行多条以 `;` 分隔的 SQL |
| `prepare(sql)` | 等价 `raw.prepare(sql)`，返回原生 `StatementSync`（`.run/.get/.all/.iterate`） |
| `transaction(fn)` | `BEGIN IMMEDIATE` → `fn()` → `COMMIT`，返回 `fn` 的返回值；`fn` 抛错或返回 thenable 时 `ROLLBACK` 后抛出（thenable 抛 `Error('transaction: 不支持异步函数')`）；不支持嵌套事务（内层 BEGIN 会触发 SQLite 报错并回滚外层）；`fn` 非函数抛 `TypeError` |

打开行为：

- `path === ':memory:'`（默认）：不建目录、不设 WAL。`busy_timeout = 5000` 仍会设。
- 文件库：`mkdirSync(dirname(path), {recursive:true})` 自动建父目录；`PRAGMA journal_mode = WAL`、`PRAGMA synchronous = FULL`、`PRAGMA busy_timeout = 5000`。不设 `foreign_keys`（schema 无外键）。
- 迁移：读取 `PRAGMA user_version`；若大于 `SCHEMA_VERSION` 抛 `Error('数据库版本 N 高于当前代码支持的 1，请升级 dsh-soul')`；否则在事务里依次执行 `migrations` 中版本更高的项并 `PRAGMA user_version = <version>`。重复打开已到 1 的库不做任何 DDL。打开/迁移失败会关闭连接后重抛。
- `nowIso(clock = () => new Date())`：`clock()` 返回 Date 或可被 `new Date()` 解析的值；输出 `toISOString()`；无效时间抛 `RangeError`。

表结构：严格照计划书 §3.1，原样创建——`memories`（22 列，含 kind/content CHECK、data `json_valid`、importance/origin/review CHECK、version 默认 1）、`idx_profile_unique`（`ON memories(kind, scope, keys) WHERE kind='profile' AND archived=0`）、`idx_memories_kind_scope`、`visible_memories` 视图（`archived=0 AND review IN ('auto','approved')`）、`memories_fts`（外部内容表 `content='memories', content_rowid='id', tokenize='unicode61 remove_diacritics 2'`，UNINDEXED 列 kind/scope/archived/review）、触发器 `memories_ai/ad/au`；`raw_messages` + `idx_raw_session_msg`（唯一）+ `idx_raw_session_id` + `raw_fts`（UNINDEXED session_id/deleted，外部内容 `raw_messages`）+ `raw_ai/ad/au`；`jobs` + `idx_jobs_range`（唯一 `(session_id, from_msg_index)`）；`memory_history` + `idx_history_memory`；`meta`。删除同步用 FTS5 外部内容表的 `'delete'` 命令（`INSERT INTO memories_fts(memories_fts, rowid, ...) VALUES ('delete', old.id, ...)`），已实测 UPDATE 后旧词不命中、新词命中。

给 store / search 的关键注意事项（均已实测）：

1. **UNINDEXED 列不能用于 FTS5 的 MATCH 列过滤**。`memories_fts MATCH '"喝茶" AND review:auto'` 恒返回 0 行（`review:auto` 单独也是 0 行）。§3.2 的「在 SQL 里用 UNINDEXED 列过滤」请实现为对内容表列做 WHERE，例如：
   ```sql
   SELECT m.id, m.index_body, m.kind, m.scope, m.importance, m.updated_at, m.stale
   FROM memories_fts f JOIN memories m ON m.id = f.rowid
   WHERE memories_fts MATCH ? AND m.archived = 0 AND m.review IN ('auto','approved')
     AND (m.scope = ? OR m.scope = 'global')
   ```
   或直接 `JOIN visible_memories m ON m.id = f.rowid`。`memories_fts`/`raw_fts` 的 UNINDEXED 列只在 `SELECT ... FROM memories_fts WHERE rowid = ?` 时回读，不参与检索。
2. **索引文本必须预先切词**：写入 `index_body` 用 `tokenize(text).indexBody`；`content` 存原文。unicode61 把连续汉字段当一个 token、不切单字，因此查询必须用带引号的完整词元（`"咖啡"`）；单字「茶」不会命中 `喝茶`。查询串由 `queryTokens(query)` 各元素加双引号、以 ` OR ` 连接；`queryTokens` 返回 `[]` 时直接返回空结果。
3. **改写 memories/raw_messages 一律走普通 INSERT/UPDATE/DELETE**，触发器自动同步 FTS；禁止直接写 `memories_fts`/`raw_fts`（唯一例外是 `'integrity-check'` 测试语句）。`UPDATE memories SET ...` 只要未改 `index_body` 也会重建同一行 FTS（旧值删除 + 新值插入），结果正确但可用 WHERE 避免无谓写入。
4. 行对象是 null 原型对象：`assert.deepEqual(row, {id:1})` 在 strict 下会因原型不同失败；用属性断言或 `{...row}`。`ORDER BY` 后取 `Number(row.id)` 更稳。
5. 视图 `visible_memories` 是唯一读入口（管理页全表查询除外）；`pending`/`rejected`/`archived=1` 在视图里不存在。`idx_profile_unique` 只对 `kind='profile' AND archived=0` 生效：归档一条画像后可为同 `(scope, keys)` 插入新画像。
6. 全文检索的 `index_body`/`content` 不希望被 store 直接写 FTS；`db.transaction` 是同步的，不要在里面 `await`。
7. 测试/生产中关闭文件库前先 `db.close()`，否则 Windows 上临时目录可能无法删除。

## 3. `lib/normalize.js`（纯函数，无 I/O）

导出：`tokenize(text)`、`queryTokens(text)`、`querySplit(text)`、`idf(N, df)`、`dice(aTokens, bTokens)`、`estimateTokens(text)`、`truncateToTokens(text, cap)`；另导出常量 `STOP_CHARS`（字符串）、`STOP_CHARS_SET`（Set）、`STOP_WORDS`（Set）供 search/checks 复用。`text` 为 null/undefined 按空串，非字符串 `String()`。

- **`tokenize(text)` → `{ tokens, words, bigrams, indexBody }`**
  - `words`：`new Intl.Segmenter('zh', { granularity: 'word' })` 的 `isWordLike` 片段；长度（码点）≥ 2；转小写（英文/数字整词）；按首次出现去重。单字（含单字母）与纯标点丢弃。
  - `bigrams`：对正则 `/\p{Script=Han}+/gu` 的每段连续汉字取所有相邻两字；任一字在 `STOP_CHARS_SET` 中的双字丢弃；按首次出现去重。
  - `tokens`：`words` 后接 `bigrams` 中尚未出现的词元（并集去重）；`indexBody = tokens.join(' ')`。
  - `words` 与 `bigrams` 可含同一词元（如「喜欢」「咖啡」既是整词也是双字）；`tokens` 不重复。
  - 例：`tokenize('我喜欢喝咖啡，也喜欢喝茶。')` → `words:['喜欢','咖啡','喝茶']`，`bigrams:['喜欢','欢喝','喝咖','咖啡','喝茶']`，`tokens:['喜欢','咖啡','喝茶','欢喝','喝咖']`，`indexBody:'喜欢 咖啡 喝茶 欢喝 喝咖'`。
  - 例：`tokenize('Hello WORLD GPT4 插件支持中文检索')` → `words:['hello','world','gpt4','支持','中文','检索']`，`bigrams:[...,'插件','件支',...]`（「插件」被分词器切成单字，双字兜住；这是计划书 §3.2 的设计目的）。
  - 停用字 `STOP_CHARS`：`的了是我你他她它在和与就也都而及或把被这那有个吗呢吧啊么着过地得` + 补充 `们嘛哦嗯呀啦`（共 38 个）。停用字表只约束双字，不影响 `words`。
- **`querySplit(text)` → `{ words, bigrams }`**：先做与索引期相同的切分；`words` 去掉 `STOP_WORDS` 中的词以及「所有字都在 `STOP_CHARS_SET` 中」的词（如「我是」「我们」）；`bigrams` 沿用索引期规则并再去掉 `STOP_WORDS` 中的双字（如「可以」「然后」「如何」「一下」「知道」「帮忙」）。**words 与 bigrams 不保证互斥**（「咖啡」可同时在两数组），需要去重并集请用 `queryTokens`。
- **`queryTokens(text)` → `string[]`**：`words` + `bigrams` 并集去重（words 在前），顺序稳定；查询为空或全是停用词时返回 `[]`（search 此时直接空结果，不发 FTS 查询）。
  - 例：`queryTokens('我们 的 插件 可以 然后 一个 这个 什么 ...')` → `['插件']`。
  - `STOP_WORDS` 除计划书列举的（我们、可以、然后、进行、一个、这个、那个、什么、怎么、如何、还是、就是、可能、觉得、一下、没有、知道、请问、帮忙、帮我、接着、聊到…）外，补充了常见虚词/寒暄（你们、他们、自己、为什么、是否、以及、但是、不过、因为、所以、如果、那么、虽然、或者、而且、并且、已经、正在、一直、非常、比较、真的、其实、应该、需要、希望、想要、请、谢谢、你好、您好、一些、一点、有点、很多、许多、大家、这里、那里、这些、那些、这样、那样、时候、现在 等），完整列表见源码 `STOP_WORDS`。
- **`idf(N, df)`** = `Math.log(1 + N / (1 + df))`；`N`、`df` 必须为非负有限数，否则抛 `RangeError`。`idf(0,0)=0`。
- **`dice(aTokens, bTokens)`**：集合 Dice = `2|A∩B| / (|A|+|B|)`；接受数组或 Set；两者皆空返回 0。仅用于去重相似度（不是打分 rel）。
- **`estimateTokens(text)` → 非负整数**：
  1. 先匹配 `/[\x21-\x7E]{21,}/g`（长度 > 20 的连续可打印、非空白 ASCII 串，如网址/哈希），每段计 `ceil(len/2)` 并移出文本；
  2. 剩余每个码点：汉字（`\p{Script=Han}`）或全角标点计 1；其他（ASCII 短串、空白、换行、emoji 等）合并计数后 `ceil(个数/4)`。
  - 全角标点定义：`\u3000-\u303F`、`\uFF01-\uFF0F`、`\uFF1A-\uFF20`、`\uFF3B-\uFF40`、`\uFF5B-\uFF65` 以及 `— ‘ ’ “ ” …`（U+2014/2018/2019/201C/201D/2026）。
  - 例：`'你好'`=2；`'，。！？；：'`=6；`'hello'`=2；`'hello world'`=3；`'a'.repeat(20)`=5；`'a'.repeat(21)`=11；`'a'.repeat(21)+'中'`=12；`'…'`=1；`'😀'`=1。注意前缀估算非严格线性（20→21 个 ASCII 字符会从 5 跳到 11），但随长度单调不减。
- **`truncateToTokens(text, cap)` → string**：
  - `limit = Math.floor(cap)`（非有限/非数字视为 0）；`limit < 1` 返回 `''`；`estimateTokens(text) <= limit` 时**原样返回 text**（不追加 `…`）。
  - 否则在码点序列上二分找最大前缀 `P` 使 `estimateTokens(P) + 1 <= limit`（预留 `…` 的 1 token）；若 `P` 内出现句末标点 `。！？；.!?;` 或换行 `\n`，回退到**最后一个**句末标点之后（标点保留；换行本身不保留），所以结果可能明显短于 cap；`P` 内没有句末标点则直接按 `P` 切。
  - 前缀去掉末尾空白后追加 `…`（U+2026，1 token）。保证 `estimateTokens(结果) <= floor(cap)`；`cap >= 1` 至少返回 `'…'`；不会产生半个代理对（按码点切）。
  - 例：`truncateToTokens('今天天气很好。我们一起去公园散步吧，然后吃午饭。', 8)` → `'今天天气很好。…'`（cap 15、23 同样回退到第一个句号）；`truncateToTokens('abcdefghijklmnopqrstuvwxyz0123456789', 5)` → `'abcdefghijklmnop…'`（16 字符前缀未超 20，按 4/ token 计=4，加 `…`=5）；`truncateToTokens('第一行\n第二行内容很长', 4)` → `'第一行…'`；`cap=1` → `'…'`；`cap=0` → `''`。

## 4. `lib/scope.js`

导出：`normalizeScope(input, platform = process.platform)`、`isGlobal(scope)`、`scopeMatches(a, b)`。

- `normalizeScope(input)`：`undefined`/`null`/`''`/纯空白 → `'global'`；非字符串抛 `TypeError`。其余：`trim()` → `path.resolve`（相对路径按当前工作目录补成绝对路径、折叠 `.`/`..`）→ 反斜杠换正斜杠 → 去掉末尾所有斜杠；若结果是空（原为 `/`）保留 `/`；若结果是盘符根 `E:` 补回 `/`（`E:/` 保留根斜杠）；`platform === 'win32'` 时整体 `toLowerCase()`。返回 `'project:' + 规范路径`。
  - 例（Windows）：`E:\Work\Project\` → `project:e:/work/project`；`E:/Work/Project/` 同；`e:\work\Project\Sub\` → `project:e:/work/project/sub`；`E:\Work\a\..\Project\` → `project:e:/work/project`；`E:\` → `project:e:/`。
  - 第二参数仅用于覆盖大小写分支（测试用）：`normalizeScope('E:\\Work\\Project\\', 'linux')` → `project:E:/Work/Project`；路径解析仍遵循宿主 `node:path`。生产调用只传一个参数。
- `isGlobal(scope)`：`scope === 'global'`。
- `scopeMatches(a, b)`：任一方为 `'global'` 即 true，否则 `a === b`（入参应为已规范化 scope，本函数不再规范化）。

## 5. `test/core.test.js`

`node:test` + `node:assert/strict`，4 个 suite 共 20 个 test。覆盖矩阵见第 0 节。使用 `:memory:`；另有一个 `mkdtempSync(os.tmpdir())` 的临时文件库用例验证 WAL/FULL/busy_timeout/重开/版本上限，`finally` 中 `close` + `rmSync`。未改 `package.json`（`"type":"module"` 已够用）、`index.js`、其他 docs、`spike/`。

## 6. 与计划书/裁决的偏差与补充假设（请 lead/下游知悉）

1. **zod → 手写校验**（裁决 C）；错误消息格式 `配置校验失败：<字段路径> <原因>`，字段路径带嵌套前缀（如 `llm.openai.baseUrl`）。
2. **`dbPath` 为新增配置项**（裁决 A），空串回退 `~/.dsh/state/dsh-soul/soul.db`；`resolveDbPath` 在 config.js 而非 db.js。
3. **`coexist.mode` 枚举取值 `'auto' | 'on' | 'off'`**（按计划书「自动、开、关」；计划书未写英文值）；`llm.provider` 取 `'auto' | 'openai' | 'none'`（计划书 §4.5 只提到这三个语义；DSH 内部模型归入 `auto`）；`embedding.provider` 取 `'none' | 'openai'`。若其它模块需要 DSH 内部 provider 独立枚举值，需 lead 裁决后统一扩展。
4. **`embedding.provider === 'openai'` 也要求 `embedding.openai.baseUrl` 非空**（任务书要求；计划书 §4.7 只点名 llm）。
5. **未知键报错**（而非忽略）；顶层必须是普通对象。
6. **额外数值约束**（计划书只点名 budgetTokens/turnsPerJob/idleMinutes/阈值/provider/openai.baseUrl）：compactBudgetTokens ≥ 1、minIdleMessages/maxMessageChars/maxInputChars/maxPendingJobs/maxAttempts/daysUnused/maxCandidates/maxOutputTokens/caps ≥ 1、retentionDays/limits ≥ 0、minImportance 1..5；阈值含端点 0 与 1；整数项拒绝小数。
7. **normalize 停用字补充** 们、嘛、哦、嗯、呀、啦；**停用词表扩充**（见 §3）；**查询双字也过滤停用词表**（否则「可以」「然后」这类双字停用词仍会作为 OR 词元进入 FTS）；`querySplit` 的 `words` 与 `bigrams` 不互斥，`queryTokens` 负责并集去重。`querySplit('咖啡')` → `{ words:['咖啡'], bigrams:['咖啡'] }`。
8. **estimateTokens 细化**：长 ASCII 串限定为可打印非空白 ASCII（`\x21-\x7E`、长度 ≥ 21）；「其他字符」合并后一次向上取整；全角标点按 §3 列出的 Unicode 区段判定；组合 emoji/代理对按码点各算一个「其他字符」。
9. **truncateToTokens 细化**：放得下原样返回；「尽量句末截断」实现为在可放下的最长前缀内取最后一个句末标点（可能较短）；换行作为句末但不保留换行；前缀末尾空白会去除再追加 `…`；cap 向下取整。
10. **scope 细化**：空/纯空白归 global；根路径（`E:/`、`/`）保留一个尾斜杠（否则盘符根变成 `E:`）；相对路径用 `path.resolve` 补全；`normalizeScope` 增加仅测试用的第二参数 `platform`。
11. **db.js 细化**：文件库自动 `mkdirSync(dirname, {recursive:true})`；内存库也设 `busy_timeout`；`transaction` 拒绝 thenable 并回滚，不支持嵌套；`close()` 幂等；`nowIso` 对无效时间抛 `RangeError`；`migrations` 与 `SCHEMA_VERSION` 一并导出。
12. **M0 实测结论**：FTS5 `unicode61` 下 UNINDEXED 列不能做 MATCH 列过滤（与计划书 §3.2 的表述有出入，实现时以 JOIN 内容表列过滤为准，见 §2 注意 1）；此结论供 search 子代理直接采用，建议写入最终 DETAIL.md。

## 7. 遗留 / 下游注意

- 本任务不含 store/search/checks/dedup/raw/jobs 的实现；`lib/store/*`、`search.js` 可基于本契约的 `openDatabase`、`tokenize/queryTokens/querySplit/idf/dice/estimateTokens/truncateToTokens`、`normalizeScope/scopeMatches` 直接开发。
- 词典/停用词表是模块级常量；若后续需要可配置，应由 lead 裁决后改 `normalize.js` 并同步本契约。
- `Intl.Segmenter` 的切词受上下文影响（同一词在不同句子中可能被切成整词或单字），这是引擎行为；双字兜底已按计划书实现，测试按本机 Node v24.19 ICU 的实际切分断言。
- `test/core.test.js` 共 426 行，超过「单文件尽量 ≤ 300 行」的软目标（4 个模块的用例合在一个文件；任务只授权写 `test/core.test.js` 一个测试文件）；四个源文件均 ≤ 204 行。`test/core.test.js` 未覆盖 config.js 第 150 行（未知校验规则类型的内部防御分支）与 normalize.js 的安全回退 while 分支（190–191 行），均为不可达的防御性代码。
