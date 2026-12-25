# R0 证据 7：一万条数据的检索基准脚本与结果

**结论：达标。** 使用仓库已有基准脚本 `bench/m1-bench.js`（M1-C 交付，真实 SQLite 文件库、无 mock），在 10,000 条记忆 + 100,000 条原话的库上预热后运行 200 次混合查询：**总体 P95 = 27.66 ms**（目标 ≤ 50 ms），P50 19.63 ms，P99 34.00 ms，最大 41.48 ms，0 错误。

## 1. 基准脚本

- 路径：`bench/m1-bench.js`（已跟踪，本轮未修改）。
- 语料：固定种子 `mulberry32(20261225)` 确定性生成。记忆 10,000 条（profile 3 / lore 240 / episode 300 / fact 9,457）；原话 100,000 条（500 会话 × 200 条/会话）。
- 存储：真实文件库 `bench/.tmp-m1-bench-<pid>.db`（WAL），脚本结束（含异常）关闭并删除 `.db/-wal/-shm`，不在仓库留大产物（`.gitignore` 已忽略相关模式；本次运行后 `bench/` 仅剩脚本）。
- 计时：`performance.now()`，预热后按类别计数采样；越界用 nearest-rank。
- 查询类别：`searchMemories` 工具式（forInjection=false, limit 5）×70；注入式（forInjection=true, limit 8）×60；`searchRaw`（limit 5）×50；`getProfiles` ×8；`getLatestEpisode` ×6；`matchLore` ×6。共 200 次。
- 运行命令（在仓库根目录）：`node bench/m1-bench.js`，exit 0（stderr 为空）。

## 2. 本次运行结果（2026-12-25T10:31:45.894Z 启动）

环境（脚本自报）：Node v24.19.0，Windows 10.0.26300 x64，Intel Core i7-9700F @3.00GHz（8 核），内存约 11.9 GB；SQLite 3.53.3。

建库：seed memories 10,000 条耗时 956.90 ms；seed raw_messages 100,000 条耗时 10,837.24 ms；库内计数 memories=10000、raw=100000；库大小 db=37.9 MB、wal=0.00 MB、shm=0.09 MB。

| 类别 | 次数 | P50 (ms) | P95 (ms) | P99 (ms) | 平均 (ms) | 最大 (ms) | 非空结果 | 错误 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| searchMemories 工具式（forInjection=false, limit 5） | 70 | 20.81 | 30.64 | 35.64 | 19.48 | 35.64 | 69/70 | 0 |
| searchMemories 注入式（forInjection=true, limit 8） | 60 | 17.82 | 24.16 | 41.48 | 18.42 | 41.48 | 53/60 | 0 |
| searchRaw（limit 5） | 50 | 22.72 | 27.73 | 29.03 | 22.69 | 29.03 | 50/50 | 0 |
| getProfiles | 8 | 0.11 | 0.26 | 0.26 | 0.14 | 0.26 | 8/8 | 0 |
| getLatestEpisode | 6 | 2.08 | 8.32 | 8.32 | 3.12 | 8.32 | 6/6 | 0 |
| matchLore | 6 | 2.13 | 2.69 | 2.69 | 2.12 | 2.69 | 6/6 | 0 |
| **总体** | **200** | **19.63** | **27.66** | **34.00** | **18.18** | **41.48** | — | **0** |

- 目标 `P95 < 50 ms`：**PASS**（27.66 ms，余量约 22.3 ms）。
- 清理：`cleanup: closed=true left=none`（WAL 已 checkpoint，临时 db/-wal/-shm 全部删除）。
- 说明：`非空结果` 不足 100% 是语料/查询词设计的随机未命中（工具式 1/70、注入式 7/60 为空），不是错误；错误计数均为 0。`searchRaw` 在原话表也走 FTS，50/50 非空。

## 3. 原始日志与复现

- 完整 stdout（含 JSON 区块与 cleanup 行）由 R0 运行保存到工作区外 `dsh-soul/.tmp/r0-bench10k.out.json`（文本，非纯 JSON；约 136 行），stderr 为空；本轮**未**把该日志或任何派生大产物提交进仓库，只提交本证据文档。
- 复现：`cd <repo> && node bench/m1-bench.js`。机器负载/磁盘状态不同会有波动（同日两次运行总体 P95 分别约 27.7 ms 与 28.0 ms 量级），不影响达标结论；以本文件记录的 27.66 ms 为准。
- 已有对照文档 `docs/m1-bench.md` 记录了 M1 阶段同类运行；本文件是 R0 关的复测证据。
