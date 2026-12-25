# M1-C 基准报告（m1-bench）

> 对应实现：`lib/store/search.js`、`lib/store/raw.js`、`lib/store/seed.js`、`bench/m1-bench.js`。
> 目标：在 10,000 条记忆 + 100,000 条原话的真实文件库上，混合 200 次查询（工具式/注入式记忆检索、原话检索、profile/episode/lore 读取）单次延迟 **P95 < 50 ms**。

## 1. 复现方式

```bash
cd "/e/<workspace>/dsh-soul"
node bench/m1-bench.js
```

- 单轮约 **13.9 秒**（含 seed、测量、清理；本机 `time` 实测 `real 0m13.867s`）。
- 脚本每次用 `bench/.tmp-m1-bench-<pid>.db` 新建库，结束时 `db.close()` 并删除 `.db` / `-wal` / `-shm`，**不保留大产物**；输出中 `cleanup: closed=true left=none` 可核对。
- 随机种子固定 `20261225`（`mulberry32`），时钟固定 `BASE_MS = Date.parse('2026-12-25T00:00:00.000Z')`，同一 Node/SQLite 版本下可重复。
- 退出码：`overall.p95 >= 50 ms` 或有查询报错时为 1，否则为 0（本次为 0）。

## 2. 环境

| 项 | 值 |
| --- | --- |
| 运行时间（UTC） | 2026-12-24T17:26:37Z（本地 2026-12-25 01:26，Asia/Shanghai） |
| Node | v24.19.0 |
| 平台 / OS | win32 x64 / Windows_NT 10.0.26300 |
| CPU | Intel(R) Core(TM) i7-9700F CPU @ 3.00GHz（8 逻辑核） |
| 内存 | 11.9 GB |
| SQLite | 3.53.3（Node 内置 `node:sqlite`） |
| 随机种子 | 20261225 |

## 3. 数据集与负载

**记忆语料（10,000 条，均经 `seedVisibleMemories` 直接插入，`review='auto'`、`archived=0`、跳过 dedup）**

| 类别 | 条数 | 构造 |
| --- | ---: | --- |
| profile | 3 | global user、global persona、项目 scope（`normalizeScope('D:/bench/soul-proj')` → `project:D:/bench/soul-proj`）的 user 各 1 |
| lore | 240 | keys 为 1–3 个中文触发词；30% 属项目 scope；每 5 条额外带 ASCII 触发词（Rust/API/dsh-soul/SQLite） |
| episode | 300 | `data = {summary, decisions[], open_loops[]}`；`updated_at` 按小时从 `BASE-1h` 往回铺开；50% 属项目 scope |
| fact | 9,457 | `buildCorpus()` 的 1,001 条（31 真实 + 970 填充）+ 8,456 条生成：2–4 个词表词（68 词表）、importance 1–5、20% 项目 scope、`pinned = i % 97 === 0`、`stale = i % 53 === 0`、`updated_at` 随机分布在 0–150 天前 |
| 合计 | **10,000** | FTS 由触发器维护（`memories_ai/ad/au`） |

**原话档案（100,000 条）**：500 个会话 × 200 条；`text = 我们聊到a、b和c[，顺便记一下x和y]，这是第 m 条消息。`（a/b/c/x/y 取自同一 68 词表，每 5 条多两个词）；`index_body = tokenize(text).indexBody`；role 交替 user/assistant；时间戳按会话倒推。直接单事务 prepared INSERT（与 `addRawMessage` 同表同列，评测规模所需；`addRawMessage` 的校验/触发器语义由 `test/raw.test.js` 覆盖）。

**查询混合（200 次，每次单独计时；每类前 6 次作为预热不计入）**

| 类别 | 次数 | 调用 | 参数与查询词来源 |
| --- | ---: | --- | --- |
| searchMemories 工具式 | 70 | `searchMemories(q, { scope, forInjection:false, limit:5, now: BASE })` | 前 4 条固定：`咖啡`、`机器学习 检索`、`插件 部署 性能`、`项目 复盘 计划 预算`；其余按种子随机取 1–3 个词表词。scope 在 `global` 与项目 scope 间交替 |
| searchMemories 注入式 | 60 | `searchMemories(q, { scope, forInjection:true, limit:8, now: BASE })` | 前 3 条固定：`咖啡 乌龙茶 偏好`、`检索 性能 优化 缓存`、`项目 计划 复盘 预算`；其余随机 2–4 个词表词 |
| searchRaw | 50 | `searchRaw(q, { limit:5 })` | 前 3 条固定：`咖啡 乌龙茶`、`性能 优化`、`数据 模型 训练`；其余随机 1–3 个词表词 |
| getProfiles | 8 | `getProfiles(scope)` | `global` / 项目 scope 交替 |
| getLatestEpisode | 6 | `getLatestEpisode(scope)` | 交替 |
| matchLore | 6 | `matchLore(text, scope)` | text 取自若干条 lore 的触发词拼成的句子（有的含 ASCII 触发词） |

说明：词表只有 68 个词，10 万原话下**每个词出现在约 5,000 条消息里**，1–3 个词的 OR 查询命中约 5,000–14,000 条，属于原话检索的重命中压力场景；记忆侧 `maxCandidates = 2000` 同样会被常见词打满。

## 4. 结果（正式运行）

seed：记忆 10,000 条 **1,154.52 ms**；原话 100,000 条 **9,013.76 ms**（含 FTS 触发器）。库大小：**db 35.6 MB**，wal 0.00 MB，shm 0.06 MB。所有类别 `errors = 0`。

| 类别 | 次数 | P50 (ms) | P95 (ms) | P99 (ms) | 平均 (ms) | 最大 (ms) | 非空结果 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| searchMemories 工具式（forInjection=false, limit 5） | 70 | 19.96 | 30.82 | 33.61 | 18.71 | 33.61 | 69/70 |
| searchMemories 注入式（forInjection=true, limit 8） | 60 | 17.33 | 22.59 | 40.05 | 17.12 | 40.05 | 53/60 |
| searchRaw（limit 5） | 50 | 7.16 | 12.33 | 14.07 | 7.52 | 14.07 | 50/50 |
| getProfiles | 8 | 0.11 | 0.21 | 0.21 | 0.12 | 0.21 | 8/8 |
| getLatestEpisode | 6 | 1.77 | 2.62 | 2.62 | 1.99 | 2.62 | 6/6 |
| matchLore | 6 | 1.77 | 2.29 | 2.29 | 1.85 | 2.29 | 6/6 |

**总体 200 次**：P50 **12.64 ms**，P95 **26.44 ms**，P99 **32.32 ms**，平均 13.69 ms，最大 40.05 ms。
**目标 P95 < 50 ms：达标 PASS（实测 26.44 ms）**。基准后库大小不变（db 35.6 MB / wal 0.00 MB / shm 0.06 MB），`cleanup: closed=true left=none`。

**复测（同日稍后，同脚本同种子）**：seed 1,186.57 ms / 9,053.96 ms；总体 P50 12.85 ms、P95 **26.55 ms**、P99 32.35 ms、平均 13.81 ms、最大 40.98 ms；工具式 P95 31.85、注入式 22.70、searchRaw 12.65；仍为 **PASS**，总耗时 `real 0m13.867s`。两次运行波动约 ±0.1–1 ms，结论稳定。

分位数取 nearest-rank（排序后下标 `ceil(p·n)-1`）。非空结果数：工具式 69/70、注入式 53/60（`咖啡 乌龙茶 偏好` 这类查询全命中；空的是随机词组合没有对应记忆，属预期）；profile/episode/lore 均非空。

## 5. 优化记录（如实记录过程）

**初版（同一 bench、同一环境、同一天）**：searchRaw 用一条 SQL 对全部命中做 `bm25` 排序 + JOIN 过滤 + `ORDER BY bm25, r.id DESC LIMIT ?`。实测：

| 类别 | P50 | P95 | 平均 | 最大 |
| --- | ---: | ---: | ---: | ---: |
| searchMemories 工具式（70） | 19.70 | 31.00 | 18.94 | 34.20 |
| searchMemories 注入式（60） | 17.43 | 22.98 | 17.34 | 40.25 |
| searchRaw（50） | 70.59 | 88.00 | 69.10 | 90.39 |
| getProfiles / getLatestEpisode / matchLore | 0.11 / 1.80 / 1.78 | 0.37 / 2.55 / 2.37 | — | — |

总体 P50 20.04 ms、**P95 82.07 ms**、最大 90.39 ms → **FAIL（> 50 ms）**。瓶颈在 searchRaw：100k 原话、常见词命中 14,000+ 条时，要在全量命中集上计算 bm25 并临时 B-tree 排序。

**诊断**（`EXPLAIN QUERY PLAN` + 临时计时脚本，脚本已删除）：计划为 `SCAN f VIRTUAL TABLE ... → SEARCH r USING INTEGER PRIMARY KEY → USE TEMP B-TREE FOR ORDER BY`。内存库微基准（3 词 OR，命中约 14,100 条，5 次平均）：全量 bm25+JOIN 排序 12.1–12.3 ms、仅 `count(*)` 0.7 ms、仅取 FTS rowid LIMIT 30 0.07 ms、内层 `bm25 ORDER BY ... LIMIT 30` 子查询 8.7 ms、时间排序 6.6 ms。说明 bm25 全量打分是主要成本；文件库默认页缓存只有约 2 MB 时冷页读又把 12 ms 放大到约 70–88 ms。额外验证（临时 file DB 诊断）：给连接加 `PRAGMA cache_size/mmap_size` 能让全量方案降到约 12 ms，但属于连接级副作用、不应由检索模块擅改。

**改动**（`lib/store/raw.js` 的 `searchRawImpl`）：保留 bm25 排序语义，把排序拆成两段——内层 FTS5 子查询 `SELECT rowid AS rid, bm25(raw_fts) AS score FROM raw_fts WHERE raw_fts MATCH ? ORDER BY bm25(raw_fts) ASC, rowid DESC LIMIT ?`（`K = min(limit * 8 + 32, 2000)`，与全局排序键一致，SQLite 只需维护 top-K 堆、不再对全量命中建临时 B-tree），外层 `JOIN raw_messages r ON r.id = s.rid WHERE r.deleted = 0 ORDER BY s.score ASC, r.id DESC LIMIT ?`。若 top-K 里混有已删除消息导致不足 `limit` 条，则回退到原全量 SQL 补足（结果与全量排序完全一致；`test/raw.test.js` 中“删除后只剩 9 条、limit=10”的用例会走到回退）。未改动 `db.js` 的 PRAGMA、未改表结构/索引/触发器。

**优化后**（见 §4）：searchRaw P95 88.00 → **12.33 ms**（P50 70.59 → 7.16）；总体 P95 82.07 → **26.44 ms**，达标。searchMemories 保持 ≈20 ms / 注入式 ≈17 ms（P95 31 / 23），未做进一步修改。

## 6. 异常与局限

- **单机单进程**：仅本机（8 核 i7-9700F、Node v24.19.0、SQLite 3.53.3）；未测并发 worker 竞争、磁盘休眠、杀毒扫描等干扰。
- **热缓存**：测量紧接在同一连接/进程的 seed 之后，SQLite 页缓存与 OS 文件缓存是热的；冷启动首个查询会更慢（未单独统计，首次查询通常也在 100 ms 量级以内，未作为验收口径）。
- **合成负载**：词表 68 词、固定模板，常见词命中密度高于一般真实聊天；它代表压力场景而非真实分布。原话查询多为 1–3 个常见词 OR，没有测极长查询、大量停用词、空查询（测试覆盖其正确性，不计入性能）。
- **样本量**：每类 50–70 次、总体 200 次，P95 由第 190 个样本决定，分值对单次抖动敏感（复测波动见 §4，仍在阈值一半左右）；没有做多轮取均值/分布置信区间。
- **写入性能**：seed 记忆 10,000 条约 1.15 s（含 FTS 触发器），原话 100,000 条约 9.0 s（含 FTS 触发器与 500 会话 10 万行）；这是批量插入的启动/导入成本参考，不是在线写入延迟指标；`addRawMessage` 逐条入队/单条写入未在此基准中测。
- **searchMemories 未达到上限的场景**：候选超过 `maxCandidates` 时会改用整词 AND 并记日志（如 `咖啡 乌龙茶 偏好` 这类常见词查询）；若 AND 仍超限则只对前 2000 条候选精算，可能遗漏低 id 之后的更深命中——这是计划 §3.2 允许的降级，日志可观测。
- **仅测查询延迟**：不测内存峰值/RSS、不测导出导入、不测 `addEpisode`/jobs；这些由测试覆盖功能正确性。
- **benchmark 输出**：正式结果来自 §4 所列运行（终端汇总），本文件不保留原始 JSON 大输出；重跑同命令可复现。
