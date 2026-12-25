# R1 里程碑汇报：模式与迁移（r1-report）

- 日期：2026-12-25（Asia/Shanghai）。
- 依据：计划书 v2.0.1 的 R1 条目与 R0 裁决落定的 v2.0.2 修订项。
- 状态：**R1 实现、正式库迁移与全量测试已完成；本地 7 个提交已落库，尚未推送远端。按约定在里程碑结束处停下，等待负责人确认后进入 R2。**

## 1. 提交明细（每次提交 ≤5 个文件）

| 提交 | 内容 | 文件数 |
| --- | --- | --- |
| `91bcd4e` | 模式基础（`lib/mode.js`）、schema v3、`backupDatabaseFile`、配置与归一化 | 5 |
| `36bb192` | 记忆、原话、模式设置存储与检索按模式隔离 | 4 |
| `7dfacd7` | 提炼任务、查重、导入导出、store 组合携带 mode | 5 |
| `16e3245` | 模式设置管理 API 与 HTTP 动作白名单 | 3 |
| `49964ec` | 捕获、运行时注入、工具、会话接线跟随模式 | 5 |
| `7f6aba1` | 管理页模式面板（项目模式、会话切换）与客户端构建物 | 4 |
| `de13b9e` | 模式隔离/迁移测试与 `scripts/r1-migrate.mjs` | 2 |

HEAD = `de13b9e3cd077258668e634fb29fc8977f2a20d0`，工作树干净；7 个提交的作者身份均为 noreply。本里程碑未执行 `git push`。

## 2. 实现结果

### 2.1 存储与隔离

- schema 升至 v3：`memories` 与 `raw_messages` 增加 `mode TEXT NOT NULL DEFAULT 'work'`；`memories` 增加 `norm_content TEXT`；新增 `mode_settings(kind, target, mode, updated_at, changed_by)`；`visible_memories` 暴露 `mode`。旧库升级时既有行回填 `work`。
- `lib/store/modes.js` 提供 `setProjectMode` / `clearProjectMode` / `setSessionMode` / `clearSessionMode` / `listModeSettings` / `resolveMode`。优先级为：**会话级临时切换 > 项目设置（按工作区路径，与 scope 规则一致）> 全局默认 `work`**。
- 记忆、原话、检索、注入、工具、捕获、提炼任务、查重与导入导出均携带当前模式：
  - AI 读取路径按当前模式过滤，`work` 与 `role` 记忆互不可见；管理端读取保持全量、不过滤模式。
  - 捕获时把会话模式写入 `raw_messages.mode`；旧原话默认 `work`。
  - `episode` 仅工作模式生成，角色模式提炼不写进展摘要；`jobs`/`dedup` 按模式隔离，导入导出携带 mode。
- HTTP 动作白名单新增 `listModes`、`setProjectMode`、`clearProjectMode`、`setSessionMode`、`clearSessionMode`、`resolveMode`。
- 管理页新增可折叠模式面板（`.ds-soul-modes`）：项目模式 work/role/清除、输入 sessionId 后临时切换/清除；`lib/client.js` 已由 `node scripts/build-client.mjs` 重新生成。
- 新增 `backupDatabaseFile()`（只读源连接 `VACUUM INTO`，拒绝覆盖已有目标）与幂等的 `archiveLegacyWorkLogs()`（按 cutoff 归档旧 episode 与点名 fact，可恢复、写历史）。

### 2.2 测试

- 命令：`node --test test/*.test.js`（2026-12-25 19:44 +08）。
- 结果：**tests 359 / pass 359 / fail 0 / cancelled 0 / skipped 0 / todo 0**，耗时约 2.51s。原始输出：`E:\_backups\dsh-soul-r1-evidence\r1-test-final.out`。
- `test/modes.test.js` 8 项全部通过：模式隔离（work/role 互不可见、默认 work、检索过滤）；模式层级与会话临时切换回落；旧库 v3 回填；原话按模式隔离；管理端模式接口与 HTTP 白名单；捕获与 episode 仅 work；工具层跟随会话模式；旧数据迁移归档可恢复且幂等。
- 既有测试同步更新期望：db 迁移版本、jobs/client/i18n/http/core 的默认 work 行为。

### 2.3 正式库迁移

- 正式库：`<DSH_HOME>/state/dsh-soul/soul.db`；迁移命令：

  `node scripts/r1-migrate.mjs --backup "E:/_backups/dsh-soul-r1-presnapshot-2026-12-25T11-43Z.db" --cutoff "2026-12-25T11:43:30.000Z" --fact-ids 14,45`

- 结果（`E:\_backups\dsh-soul-r1-evidence\r1-migrate-result.json`）：`archived` 37 条、`skipped` 0 条。
  - 归档旧 `episode`（work 模式进展摘要）35 条：id `4,5,7,8,9,10,12,13,15,17,18,19,22,23,24,26,27,28,29,30,31,33,34,36,37,38,40,41,42,43,46,47,50,54,56`。
  - 归档点名的工作日志型 `fact` 2 条：id `14`、`45`（过时的审计进展/计划进展记录）。
  - 保留 active 的 fact（8 条）：`39,44,48,49,51,52,53,55`（批评建议、用户规则/偏好/决定）。
- 迁移后正式库实测（2026-12-25 19:44–19:46 +08，`r1-final-audit.json`）：
  - `PRAGMA user_version = 3`，`integrity_check = ok`；
  - memories 共 56 行：episode 35 全 archived；fact 8 active / 9 archived；lore 2 active（1 approved、1 rejected）/ 1 archived；profile 1 archived；全部 `mode='work'`；
  - `memories` 最大 id 56、`memory_history` 最大 id 110、`raw_messages` 最大 id 116、`jobs` 最大 id 35（全部 done），19:43 归档后至 19:46 无新写入；
  - `mode_settings` 为空（默认 work）。
- 归档前快照：`E:\_backups\dsh-soul-r1-presnapshot-2026-12-25T11-43Z.db`（1,183,744 字节）。
  - 只读校验：`integrity_check ok`，`user_version = 3`，`memory_history` 最大 id 73；35 条 episode 全部 `archived=0`、10 条 fact active、7 条既有 fact archived、2 条 lore active。**它是“归档前”的完整数据快照（所有 37 条迁移归档都未发生）**；但 schema 已是 v3，不能用来回滚 v2→v3 的 DDL。
- 原话档案（`raw_messages`）：共 116 行，全部 `mode='work'`；scope 仅两种项目作用域（104 行当前工作区 `<workspace>`、12 行 `<other-workspace>`），**`global` 0 行**。更早的旧原话重新归属证据见 `docs/verify/raw-scope-migration-20261225.md`：旧 `global` 47 条 **47/47** 成功按会话首帧 cwd 重归属，无法解析 0 条。

## 3. 验收对照

| R1 验收项 | 结果 | 证据 |
| --- | --- | --- |
| 模式隔离测试通过 | **通过**：359/359，全量通过；`modes.test.js` 8/8 | `E:\_backups\dsh-soul-r1-evidence\r1-test-final.out` |
| 47 条旧原话归属正确 | **通过**：47/47 重新归属；当前 116 行无 global | `docs/verify/raw-scope-migration-20261225.md`；`r1-final-audit.json` |
| mode 列与视图、项目模式设置与会话切换 | **完成** | 提交 `91bcd4e`、`36bb192`、`16e3245`、`49964ec`、`7f6aba1` |
| 旧数据打标归档 | **完成**：37 条按同一规则归档（模式均 work），可恢复 | `r1-migrate-result.json`、`r1-final-audit.json` |

## 4. 偏差、边界与待确认

1. **归档数量与计划书估算不同（26+1 → 实际 35+2）。** 计划书成稿后旧插件仍持续写入（id 51–56 于迁移前约 11:40Z 入正式库），活跃 episode 增至 35 条；另有 2 条活跃 fact 实为工作日志型进展。本次按同一规则（全部 cutoff 前 episode + 点名的日志型 fact）归档 37 条，未动用户偏好/规则类 fact。`r1-migrate-result.json` 与历史记录可逐条核对。
2. **迁移前备份的 schema 已是 v3。** `E:\_backups\dsh-soul-r1-presnapshot-2026-12-25T11-43Z.db` 在归档前生成且数据完整（35 episode 全 active、10 fact active、历史 id 73），可恢复归档数据；但 v2→v3 的 DDL 在快照生成前已落到正式库，故它不是 v2 schema 回滚点。正式库目录中原有更早的 `soul.backup-prescope-2026-12-25T08-23-42-030Z.db`（16:23 本地，R1 之前）只能作为更早的历史参考，不能恢复 R1 前的全部最新写入。当前未发现按“先备份 v2 schema 再迁移”的独立 R1 v2 回滚点；如负责人要求严格 v2 回滚点，需要负责人明确处理方式。
3. **真实 GUI 点击验收未做。** 管理页模式面板通过客户端单测与构建验证（`lib/client.js` 已重建），本轮没有在真实桌面 GUI 中逐项点击；按计划书 §15，真实界面写操作留待发布前清单或负责人授权后做。
4. **提交仅本地。** R1 的 7 个提交未推送 origin；远端是否同步、何时进入 R2 等待负责人确认。
5. desktop 旧插件在 R1 准备期间持续写入，这是本轮归档数量变化的原因；迁移后至 2026-12-25 19:46 +08 观测无新写入。若旧进程之后继续写入，新记忆按旧客户端默认值记为 `work`，可能仍需在后续里程碑清理。

## 5. 证据文件

- 仓库内：`docs/r1-report.md`、`docs/verify/raw-scope-migration-20261225.md`、`test/modes.test.js`、`scripts/r1-migrate.mjs`。
- 仓库外（`E:\_backups\dsh-soul-r1-evidence\`）：`r1-test-final.out`、`r1-migrate-result.json`、`r1-final-audit.json`、`r1-db-audit-before.out`、`r1-db-audit2-before.out`、`r1-migrate.err`。
- 归档前快照：`E:\_backups\dsh-soul-r1-presnapshot-2026-12-25T11-43Z.db`。
- 归档前/后完整集合与计数见 `r1-final-audit.json`（含 `live` 与 `backup` 两个快照）。

## 6. 待负责人确认

1. 是否推送 R1 的 7 个本地提交到 origin。
2. 是否接受“35+2 条归档、其余 8 条 fact + 2 条 lore 保持 active”的迁移结果。
3. 是否接受“归档前快照为 v3 schema、可回滚归档但不可回滚 DDL”的边界说明，或指定另行处理 v2 回滚点。
4. 确认后是否进入 R2（脱敏：四档规则、四个出口、自定义编辑器）。
