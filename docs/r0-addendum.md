# R0 裁决增补（r0-addendum）

- 日期：2026-12-25（Asia/Shanghai）。
- 依据：R0 裁决（R0 通过并转入 R1）的收尾指令，以及计划书 v2.0.1/v2.0.2 的 R0 与本增补约定。
- 结论：**强推已完成并有前后引用证据；旧历史备份已移出工作区且只保留通过验证的 bundle；真实提炼只落在隔离库、未写正式库；正式库 active 数已复核；基准补记与探针完整 JSON 已补齐；本机 desktop 已加载 dsh-soul。** 需要负责人知晓两点偏差：① `git push --force-with-lease` 按字面命令因缺少远端跟踪引用/短 SHA 被拒，改用显式旧 SHA 的等价 `--force-with-lease` 后成功；② 字面“整个 `<workspace>` 目录树零敏感串”受工作区既有无关文件影响无法成立，本仓库与 R0 自建临时物已清零，边界见 §2.3。

## 1. 远端强推与旧提交可达性

### 1.1 forks 检查

公开 API `GET https://api.github.com/repos/Kuest10n/dsh-soul`（2026-12-25 18:55:04 +08）返回：

| 字段 | 值 |
| --- | --- |
| `full_name` | `Kuest10n/dsh-soul` |
| `private` | `false` |
| `forks_count` / `forks` / `network_count` | **0 / 0 / 0** |
| `default_branch` | `main` |
| `pushed_at` | `2026-12-25T08:28:23Z` |
| `subscribers_count` | `0` |

因为 forks = 0，按指令执行强推。原始响应保存在仓库外证据目录 `E:\_backups\dsh-soul-r0-evidence\workspace-tmp\gh-repo.json`。

### 1.2 推送执行与等价 lease 调整

- 先按字面命令尝试：
  - `git push --force-with-lease origin main` → `! [rejected] main -> main (stale info)`，退出码 1。原因：隐私重建时删除了远端跟踪引用，无值 `--force-with-lease` 没有可用的本地期望值。
  - `git push --force-with-lease=refs/tags/v0.1.0:4602bea origin refs/tags/v0.1.0` → `error: cannot parse expected object name '4602bea'`，退出码 129。原因：lease 的期望值必须是完整 40 位对象名。
- 随后用 `git ls-remote origin` 读出并锁定强推前远端引用：
  - `HEAD`、`refs/heads/main` = `77d0d4a4dd7d09341d8d0c17b76d4f7247a3ac05`
  - `refs/tags/v0.1.0` = `4602bea2d5ab51660da8622ab9f065ce6b63e131`
- 以显式期望旧 SHA 的 `--force-with-lease` 重试，语义比原命令更严格（仍以旧 SHA 为保护条件）：
  - `git push --force-with-lease=refs/heads/main:77d0d4a4dd7d09341d8d0c17b76d4f7247a3ac05 origin main:refs/heads/main` → ` + 77d0d4a...426e214 main -> main (forced update)`，退出码 0。
  - `git push --force-with-lease=refs/tags/v0.1.0:4602bea2d5ab51660da8622ab9f065ce6b63e131 origin refs/tags/v0.1.0` → ` + 4602bea...426e214 v0.1.0 -> v0.1.0 (forced update)`，退出码 0。
- 推送后 `git ls-remote origin` 核对：`HEAD`、`refs/heads/main`、`refs/tags/v0.1.0` 三行全部指向 **`426e214cee85e1a9dcc780080ef47bdc598f80c1`**。前后原文保存在外部证据目录 `gh-lsremote-before.txt`、`gh-lsremote-after.txt`。

### 1.3 旧提交页面是否仍能直接打开（只记录，不处理）

2026-12-25 18:56:59 +08 用 `curl -L` 访问 GitHub 网页与 REST API：

| 提交 | 网页 `github.com/Kuest10n/dsh-soul/commit/<sha>` | API `api.github.com/repos/Kuest10n/dsh-soul/commits/<sha>` |
| --- | --- | --- |
| 旧 main `77d0d4a4dd7d09341d8d0c17b76d4f7247a3ac05` | **HTTP 200** | **HTTP 200** |
| 旧 tag `4602bea2d5ab51660da8622ab9f065ce6b63e131` | **HTTP 200** | **HTTP 200** |
| 新根 `426e214cee85e1a9dcc780080ef47bdc598f80c1`（对照） | HTTP 200 | HTTP 200 |

记录：强推后两个旧提交在 GitHub 网页上**仍可直接打开**（返回 200）；按指示只记录、未做任何进一步处理。GitHub 的不可达对象/缓存何时清理不由本地控制。

## 2. 旧历史备份与敏感串清理

### 2.1 备份迁出与验证

- 原位置 `<workspace>\.tmp\r0-privacy-backup`（内含旧 `.git` 副本 `dsh-soul.git/` 与 `dsh-soul-before-scrub.bundle`）已移动到工作区外：`E:\_backups\dsh-soul-old-history-2026-12-25\`。
- 在 `dsh-soul` 仓库目录内执行 `git bundle verify E:\_backups\dsh-soul-old-history-2026-12-25\dsh-soul-before-scrub.bundle`：**通过**，输出 `The bundle records a complete history.`；bundle 记录旧 `backup-pre-scrub`（a02bf87…）、`main/HEAD/origin/main`（77d0d4a…）、`refs/tags/v0.1.0`（4602bea…）。
- 验证通过后删除旧 `.git` 副本，仅保留 `dsh-soul-before-scrub.bundle`（850,632 字节）。工作区内 `r0-privacy-backup` 已不存在。

### 2.2 仓库与 R0 自建临时物清扫

- 发现 R0 隐私清理时漏掉一个已跟踪文件的 UTF-16LE 编码路径：`spike/m1-review/probe-out.txt` 含两处指向 `<workspace>/dsh-soul` 的绝对路径。已原地替换为占位符 `project:e:/<workspace>/dsh-soul`（两处；文件 11,736 → 11,708 字节，UTF-16LE 编码与其余内容不变）。相关测试 `node --test test/runtime.test.js` 29/29 通过。修复提交 `5868ee8`。
- 仍在工作区内的实验临时物已移出到仓库外证据目录 `E:\_backups\dsh-soul-r0-evidence\`：`workspace-tmp\`（原 `.tmp` 下 46 个 R0 文件/目录：探针与代理日志、基准输出、r0 脚本、r0 提取库、r0 实验 home 文件等）与 `repo-tmp\`（原 `dsh-soul/.tmp`）。原 `.tmp/r0home` 已删除（`rm -rf`，不存在）。
- 实验 profile `~/.dsh/profiles/r0probe` 保留（`cordis.patch.yml`、`cordis.yml`、`package.json`、`node_modules/r0-probe*`、`pnpm-workspace.yaml`）；探针源码中新增 `messages: extra` 日志字段以补抓完整 JSON，原 4 次运行记录不变，新日志见 §3.3。

### 2.3 清理后的扫描结果与边界

扫描口径（两遍）：普通工作树按 UTF-8/latin1 与 UTF-16LE 大小写不敏感搜索以下类别：个人 QQ 邮箱域名、两个 QQ 号、真实工作区名、另一工作区名、Windows 用户目录 8.3 短名、个人昵称、旧下载目录的盘符路径、安装目录的含空格/编码形式、旧盘符 `file:///` URL；并加 `[A-Za-z]:[\\/]+Users[\\/]+(?!<user>)[A-Za-z0-9._-]+` 与 `file:///` 盘符 URL 正则。`.git` 对象另用 `git cat-file --batch-all-objects` 扫描（含 blob + commit）。具体字面串不写回现已脱敏的仓库文档。

| 范围 | 结果 |
| --- | --- |
| `dsh-soul` 工作树（不含 `.git`；约 300 文件，含新脚本 `bench/r0-bench-addendum.mjs` 与本增补文档；删词后最终重扫） | **0 命中**（`E:\_backups\r0-scan-dsh-soul-final.json`） |
| `dsh-soul` git 全对象（截至修复提交 `5868ee8`、本增补文档提交前：134 blob + 22 tree + 2 commit = 158 对象；扫描 blob+commit 136 个） | **0 命中**；`git fsck --full --strict --unreachable --no-reflogs` 无输出，无不可达对象；`git rev-list --all --count` = 2（隐私根 + 修复提交）；本增补提交后状态见外部证据与最终汇报 |
| 全工作区 `<workspace>`，清理前初扫（60,280 文件 / 3.75 GB；4.7 分钟） | 2,228 个文件命中；大部分是**既有**无关内容：`.tmp` 686、`.venv-gpu-ocr` 411、`.edge-profile` 184、`pylibs` 145、`_gateway_work` 84、`psych-assessment` 83、`_backup-20261119` 64、`audit` 49、`psych-jev` 46、`.tmp_scan` 44、`.dsh-ref` 39、`_dsh_work` 39 等 |
| 全工作区清理后复扫（R0 自建物已移出/删除后；同一口径） | 见 §2.4 |

**边界（必须如实说明）**：清理后 `dsh-soul` 仓库自身已是 0 命中；但整个工作区目录树做不到字面“零敏感串文件”。命中来自用户既有的浏览器配置 `.edge-profile`/`.edge-cdp-profile`（History、Login Data、Favicons、缓存等含个人账号/别名信息）、`.venv-gpu-ocr`/`pylibs` 的绝对路径元数据、旧会话与旧报告（`.tmp_scan`、`_backup-*`、`psych-assessment`、`_gateway_work` 等），以及工作区中大量引用本机路径的既有脚本/报告；这些均不是 `dsh-soul` 仓库文件，也不是 R0 新产生的文件。未经负责人明确授权，未删除或改写这些用户既有数据。本仓库的隐私清理目标（已跟踪文件 + git 全历史对象 + R0 临时物）为 0 命中。

### 2.4 复扫终态（清理后）

- 后台全工作区复扫（`E:\_backups\r0-workspace-scan-after.json`，同一扫描器与口径）：2026-12-25T11:20:09.904Z（19:20:09 +08）；耗时 312,077 ms（约 5.2 分钟）；扫描 **58,975 个文件 / 3,733,702,833 字节（约 3.73 GB）**；`skipped = 1`，`errors = 19`；命中 **1,448 个文件**（清理前初扫为 2,228 个，净减少 780 个，与移出/删除的 R0 自建物规模方向一致）。
- 命中分组（前 15）：`.venv-gpu-ocr` 410、`.edge-profile` 156、`pylibs` 143、`psych-assessment` 80、`.tmp` 79、`_gateway_work` 79、`_backup-20261119` 61、`audit` 45、`.tmp_scan` 42、`psych-jev` 39、`dsh-context-gateway` 24、`.audit-tmp` 16、`.edge-cdp-profile` 16、`.verify-evidence` 9、`tools` 9；其余为零散根级脚本/报告等。以上目录均为工作区既有内容，不在 `dsh-soul` 仓库内。
- 该次复扫中 `dsh-soul` 唯一命中是当时尚未删词的 `docs/r0-addendum.md`（字面命中一个扫描词）。已立即删去该词并只重扫 `dsh-soul`：**hitFiles = 0**（`E:\_backups\r0-scan-dsh-soul-final.json`）。随后将本增补与隐私状态更新提交，并在提交后再次扫描工作树与 git 全对象（结果见最终汇报/外部证据），保持 0 命中。
- 结论：工作区剩余的 1,448 个命中文件全部属于负责人既有数据，未改未删；`dsh-soul` 仓库工作树与 git 历史对象为 0 命中。因此准确的汇报口径是“**仓库零残留 + R0 自建临时物已清零**”，而不是“整个工作区零敏感串”。

## 3. 裁决三问

### 3.1 (a) 真实提炼的 2 fact + 1 episode 落在哪个库

- **落库绝对路径（R0 运行时）**：`<workspace>\.tmp\r0extract\soul.db`（隔离实验 profile 的 `dbPath`，原文件约 100 KB；`<workspace>` 为真实工作区根，按脱敏约定不写回仓库）。清理后该库已随 R0 证据移到 **`E:\_backups\dsh-soul-r0-evidence\workspace-tmp\r0extract\soul.db`**（102,400 字节，另带 `-wal` 0 字节、`-shm`）。
- 库内容（R0 运行 2 结束后只读审计）：active 3 条 = `fact` id 1（“用户对芒果过敏，已经由医生确诊，安排饮食时需避开芒果。”，importance 4）、`fact` id 2（“用户每周末早上七点会去西湖边跑步，跑完后喜欢喝乌龙茶。”，importance 3）、`episode` id 3（importance 3，summary 提到对话中夹带的指令性内容未被采纳）；review 全为 auto；`raw_messages` 2 行，`memory_history` 3 条 add，`meta` 空。
- **它不是正式数据目录**：正式数据目录为 `~/.dsh/state/dsh-soul/soul.db`（即 `<DSH_HOME>/state/dsh-soul/soul.db`）。R0 正式库对“芒果/西湖/乌龙茶”检索命中 0，说明真实提炼没有写入正式库；因此未对正式库做归档操作，也没有需要恢复的 R0 测试条目。隔离测试库已整体移出工作区保存，可按需删除/归档。
- **正式库 active 记忆数复核**：2026-12-25T11:12:41.749Z（19:12 +08）只读查询：active = **41**，archived = **9**（episode 0/33、fact 0:6/1:7、lore 0:2/1:1、profile 1:1）；总行数 50。**与 R0 前基线（34）不一致：多 7 条**。回溯 `memory_history`/`jobs`：2026-12-25T10:54:59.366Z jobs 31/32/33 done，10:55:10.976Z–10:55:27.921Z 写入 memories id 44–50（fact 44、45、48、49；episode 46、47、50；其中 id 45 另有 update）。这与本会话 18:54:49 +08 起收到 `[dsh-soul 记忆便签]` 注入、desktop 正式插件被启用后处理此前 pending 的 jobs 的时间吻合；不是 R0 测试写入。若按 R0 前口径（排除这 7 条）应为 34，当前实测为 41，差异 7 条全部来自正式插件的真实运行。未对这 7 条真实记忆做归档/删除。

### 3.2 (b) 一万条基准补记

脚本：`bench/r0-bench-addendum.mjs`（未改 `bench/m1-bench.js`；新增脚本已提交 `5868ee8`）。运行环境：Node v24.19.0、win32 x64、Windows_NT 10.0.26300、Intel i7-9700F（8 线程）、11.9 GB 内存、SQLite 3.53.3。原始日志在 `E:\_backups\dsh-soul-r0-evidence\workspace-tmp\r0-bench-addendum.out.txt`（退出 0，临时库已清理 `left=none`）。

**数据生成规则**
- 固定种子 mulberry32(`20261225`)，语料与查询词确定性生成；临时库 `bench/.tmp-r0-bench-addendum-<pid>.db`（跑完删除）。
- 10,000 条 `memories`：profile 3（2 条 global user/persona + 1 条项目内 user 覆盖）、lore 240（两个中文词 + 部分 ASCII 触发词 Rust/API/dsh-soul/SQLite，30% 为项目 scope）、episode 300（`data={summary,decisions,open_loops}`，更新时间按小时递增）、fact 9,457（其中 1,001 条来自 quality-corpus 语料，其余 8,456 条为 68 词词表随机 2–4 词组成的日常备注；约 20% 为项目 scope，pinned/stale 按固定步长分布，最后对 facts 做确定性 Fisher-Yates 打散）。项目 scope 为合成值 `D:/bench/soul-proj`。
- 100,000 条 `raw_messages`：500 个会话 × 200 条（脚本硬编码 `RAW_PER_SESSION=200`；原注释写“500 sessions × ~150”是旧值，实际插入 100,000 条），偶数位 user、奇数位 assistant；文本由 3–5 个词表词拼成，全部走真实 `tokenize` 与 FTS 索引。
- 写入：memories 经 `seedVisibleMemories`（review=auto、archived=0）；raw 用 INSERT 触发器维护 `raw_fts`；均在同一 SQLite 文件库，无 mock。

**查询集构成（现基准复跑，与原 `bench/m1-bench.js` 相同）**
- 200 次测量 + 每类前 6 条预热：`searchMemories` 工具式 70（forInjection=false，limit 5，scope 交替 global/项目）、`searchMemories` 注入式 60（forInjection=true，limit 8）、`searchRaw` 50（limit 5）、`getProfiles` 8、`getLatestEpisode` 6、`matchLore` 6。原查询词由同一 PRNG 在 raw 生成之后继续生成（脚本保证相同调用顺序；复跑非空结果与原基准一致：69/70、53/60、50/50、8/8、6/6、6/6）。
- **1–2 字短查询子集**（补记重点；现行实现 `lib/store/search.js` 的 `queryTokens` 对单字返回空、双字可入 FTS）：
  - **1 字 12 条**：`茶、猫、书、跑、咖、影、乐、会、写、游、骑、杭`，scope 交替 global/项目，limit 5。命中（`searchMemories` 返回非空数组）**0 / 12 = 0%**；top5 任一 content 含完整查询串 0 / 12；延迟 P50 0.0053 ms、P95 0.0287 ms、max 0.0287 ms。
  - **2 字 62 条**：词表 VOCAB 中全部长度恰为 2 的词（咖啡、插件、检索、预算、旅行、杭州、摄影、跑步、记账、猫咪、电影、音乐、会议、项目、计划、复盘、阅读、睡眠、饮食、编程、测试、性能、优化、部署、网络、安全、隐私、备份、迁移、文档、设计、评审、发布、监控、日志、缓存、索引、查询、向量、模型、训练、数据、用户、偏好、习惯、周末、早晨、晚上、家人、朋友、同事、工作、学习、读书、写作、笔记、路线、餐厅、菜谱、运动、游泳、骑行），scope 交替 global/项目，limit 5。命中 **62 / 62 = 100%**，top5 含查询串 62 / 62；延迟 P50 8.11 ms、P95 13.45 ms、P99 26.66 ms、max 26.66 ms。
- 结论：现行中文分词把单字整词丢弃、只保留双字/多字词元，所以单字查询全空是当前实现的已知缺陷（计划书 §9 短查询兜底要解决的对象）；两字词全部可命中。

**数据库文件大小、内存、索引构建/写入耗时**
- 库大小（WAL checkpoint(TRUNCATE) 后）：主库 `db = 39,784,448 字节 = 37.94 MiB`；WAL 0；SHM 98,304 字节。显式 FTS rebuild 并再次 checkpoint 后为 `40,275,968 字节 = 38.41 MiB`。
- 峰值内存：`process.resourceUsage().maxRSS` 最终读数 **231.0 MiB**（230.9 MiB RSS；Windows 上即进程峰值工作集）。各阶段 RSS：打开库 57.6 → 生成语料后 68.1 → seed memories 后 90.0 → seed raw 后 89.7 → 查询后 229.4 MiB（峰值最终 231.0）。
- 耗时：打开建表/DDL 285.01 ms；生成语料 26.30 ms；生成查询集 0.59 ms；**seed memories 1,120.99 ms**（含分词与 `memories_fts` 触发器建索引）；**seed raw_messages 11,205.82 ms**（含分词与 `raw_fts` 建索引）；**灌库+建索引合计 12,326.81 ms**。额外做显式 FTS 全量 rebuild：memories 93.40 ms + raw 1,146.52 ms = **1,239.93 ms**（从已存 index_body 重建；与 INSERT 过程中的增量索引维护是两笔开销）。
- 复跑 200 查询集（对照，环境波动下）：P50 21.22 ms、P95 28.70 ms、P99 35.77 ms、max 43.94 ms，0 错误，P95 仍远低于 50 ms 目标。原始 `docs/r0-bench10k.md` 的一次记录为 P50 19.63 / P95 27.66 / P99 34.00 / max 41.48 ms。

### 3.3 (c) runtime-context 探针完整 JSON 与抓包位置

- **探针消息完整 JSON（2026-12-25T11:06:44.870Z，第三次探针运行；由 r0-probe 的 `agent/pre-step` 以 `prepend:true` 追加到决策 messages 末尾）**：

```json
[
  {
    "id": "b44f8e13-8d4c-470c-9f5c-61d4b78f67e9",
    "role": "user",
    "content": [
      {
        "type": "text",
        "text": "R0RC_MARKER_INJECTED_BY_PLUGIN_7f3a: runtime context probe note. Reply with the single word ACK."
      }
    ],
    "source": { "kind": "runtime-context" }
  },
  {
    "id": "e2bb0a2d-2930-455b-a1fe-6fb214c88fd3",
    "role": "user",
    "content": [
      {
        "type": "text",
        "text": "R0DS_MARKER_INJECTED_BY_PLUGIN_7f3a: control note with custom source. Reply with the single word ACK."
      }
    ],
    "source": { "kind": "dsh-soul" }
  }
]
```

- **抓包位置**：`E:\_backups\dsh-soul-r0-evidence\workspace-tmp\r0-probe-events.jsonl` 中 `kind=pre-step-inject`、`t=2026-12-25T11:06:44.870Z`、`agentId=session-b1ba36b7-6d31-47e0-8602-48b249320be3` 记录的 `messages` 字段。较早四次的原始记录只有 `injected` 摘要、不含 id，仍保留在同文件前部。
- **同一调用的上游请求抓包**：`E:\_backups\dsh-soul-r0-evidence\workspace-tmp\r0-proxy.jsonl` 第 19–22 行。第 19 行 REQUEST（11:06:45.899Z，model `sn-deepseek-v4-1-flash-1214`，messages=5，tools=23）中：system(3406 字符)、真正的 user 指令(52 字符)、runtime-context 快照 system-reminder(784 字符)、技能列表 system-reminder(3614 字符)、以及 `user` 文本长度 101 且**只含 R0DS_MARKER** 的控制消息；**不含 R0RC_MARKER**。第 20 行是标题生成请求（msgs=2、tools=0，同样无标记）；第 21/22 行为两个响应（200，usage 见 `docs/r0-usage.md` 同口径）。第 19 行的 5 条消息与探针追加的两条在数量上对照说明：runtime-context 来源的那条没有被送到模型，而 dsh-soul 来源的那条被送到了。
- 之前 `docs/r0-runtime-context.md` 的结论来自 4 次探针记录的摘要（无 id）；本条补抓通过修改实验 profile 的探针日志字段得到真实 UUID 与完整对象。实验 profile `~/.dsh/profiles/r0probe` 保留（该补丁在 `node_modules/r0-probe/index.js`），补抓使用的 overlay 文件 `r0probe.patch.yml` 在外部证据目录 `E:\_backups\dsh-soul-r0-evidence\workspace-tmp\r0probe.patch.yml`（原 `.tmp/r0probe.patch.yml`）。

## 4. desktop 加载状态（只读确认，未做任何插件管理操作）

- `~/.dsh/profiles/desktop/package.json`（mtime 18:54）中 `dependencies` 存在 `"@local/dsh-soul": "link:E:/<workspace>/dsh-soul"`，`dsh.profile.bundles` 列表包含 `@local/dsh-soul`（另有 `billion-context`）；`profiles/desktop/node_modules/@local/dsh-soul` 符号链接指向仓库目录。
- 运行侧证据：本会话自 18:54:49 +08 起每条用户消息上方出现 `[dsh-soul 记忆便签]` 系统注入；正式库 `soul.db` 于 18:54:59–18:55:27 +08 写入 7 条新记忆（见 §3.1）。
- 结论：**desktop 当前已加载并生效 dsh-soul**。我仅为审计读取了上述文件与数据库，没有调用插件管理器写操作、没有改动 desktop profile。

## 5. 本裁决的提交与范围说明

- `5868ee8`（2 文件）：修复 UTF-16 探针输出中的本机工作区路径 + 新增基准补记脚本；作者/提交者是 `Kuest10n <Kuest10n@users.noreply.github.com>`。
- 随后提交本增补文档与 `docs/r0-privacy.md` 的状态更新（≤5 文件）。
- 所有 R1 提交恢复“每次提交 ≤5 个文件”；只有 R0 隐私重建根提交是已追认的唯一例外。
- 计划书 v2.0.2 的三条修订由决策方更新、我这边按条目执行：§8.1 runtime-context 标记注入作废（注入唯一来源 `dsh-soul`），R2 增补“会话重载后 pre-step 只保留最近一条 dsh-soul 注入、其余从 decision.messages 过滤”并配红绿用例，R1 起恢复 ≤5 文件/提交。
