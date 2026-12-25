# 验证记录：旧原话 scope 重新归属迁移（2026-12-25）

## 背景

schema v2 迁移（`lib/db.js:124-132`）给 `raw_messages` 增加 `scope` 列时，
旧行由 SQLite 以 `DEFAULT 'global'` 回填，导致 v2 生效前捕获的旧原话全部停留在
`global` 作用域，与其实际所属工作区不符。

## 迁移方法

一次性脚本 `<workspace>/.tmp/migrate-raw-scope.mjs`（迁移后归档于本目录
`migrate-raw-scope.mjs.txt`）：

1. 备份先行：`VACUUM INTO` 生成迁移前快照
   `<DSH_HOME>/state/dsh-soul/soul.backup-prescope-2026-12-25T08-23-42-030Z.db`。
2. 对每条 `scope='global'` 的旧原话，按 `session_id` 在
   `<DSH_HOME>/sessions/<bucket>/<sessionId>/session.v4.jsonl.zstd`
   首帧（zstd 第一帧即 session header）解出 `cwd` 字段。
3. 用与 `lib/scope.js normalizeScope` 相同的规则（resolve → 反斜杠转斜杠 →
   去尾斜杠 → win32 小写 → `project:` 前缀）把 cwd 映射为目标 scope。
4. 单事务 `BEGIN IMMEDIATE` 内 `UPDATE raw_messages SET scope=? WHERE id=? AND scope='global'`；
   `busy_timeout=10000`；不动 `updated_at`，不动 FTS（scope 不在 `raw_fts` 索引列中）。

## 结果（2026-12-25T08:23Z 执行）

- 旧 global 行 47 条，成功重新归属 **47/47**，无法解析 0 条。
- 迁移后分布：`project:<workspace>` 90 条、`project:<other-workspace>` 12 条、
  `global` 0 条（此后新捕获的 raw 均由 v2 修复后的捕获路径正常写入 project scope）。
- 迁移前快照 `quick_check` ok（只读连接）；`integrity_check` ok。

## 附注：quick_check 的 CHECK 约束告警属预期噪音

`memory_history` 中存在 `op='approve'/'reject'` 的历史行（如 id 53/54，2026-12-25
15:34 本地的真实管理页操作）。这是设计内行为：`lib/admin.js:647` 注释明确，
管理页批准/驳回写历史时在**本连接**临时放开 CHECK 约束（`PRAGMA
ignore_check_constraints`，finally 复位）。因此：

- 可写连接上跑 `PRAGMA quick_check` 会报告 "CHECK constraint failed in
  memory_history"（针对这两类行）；
- 只读连接的 `quick_check`/`integrity_check` 均为 ok。

该告警先于本次迁移存在（迁移前备份中同行已存在），与本次迁移无关。
