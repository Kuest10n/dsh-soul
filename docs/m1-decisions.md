# M1 执行假设与裁决记录（2026-12-25）

用户/SOTA 尚未对 M0 的待裁决项给出书面回复。目标轮要求继续推进；以下为主代理采用的**可回退默认假设**，任何一条被用户否决即可改配置或回滚，不影响 M0 成果。

| 编号 | 事项 | 采用假设 | 依据 / 回退方式 |
| --- | --- | --- | --- |
| A | 数据存储 | 插件自有 SQLite 文件，默认 `~/.dsh/state/dsh-soul/soul.db`（可用配置 `dbPath` 覆盖） | 实测 Host 下 `~/.dsh/state/...` 可建目录可写（docs/m0-extra.md）；不依赖 DSH RPC storage，不修改计划书 471 行之外的机制。若用户坚持"位置由 storage 服务决定"，可换成任意 `dbPath` 或改回降级方案。 |
| B | 工具名 | 全部加 `soul_` 前缀：`soul_memory_search` / `soul_memory_get` / `soul_memory_add` / `soul_memory_update` / `soul_memory_forget` / `soul_memory_search_raw` / `soul_memory_read_raw` | 实测同名工具重复注册直接抛错（docs/m0-extra.md）；现有 dsh-memory 已占用裸名。 |
| C | 参数与配置校验 | 工具参数用原生 JSON Schema；`config.js` 手写深合并 + 校验，不引入 zod/schemastery | 插件内 import zod/schemastery 全部 ERR_MODULE_NOT_FOUND（docs/m0-extra.md）；验证失败抛带字段名的错误，插件不启动。 |
| D | 自动便签注入 | 暂缓（M3 前再定）；M1/M2 先实现 `inject.js` 的便签组装纯函数并用预算样例验收；真实注入入口待用户批准 `agent/pre-step` 或选备选 | 计划书第五项有否决链；M1 只做组装纯函数，不触碰插件事件注册。 |
| E | 中文检索 | 按 v1.2 §3.2：`unicode61` + `index_body` 预分词（整词 + 相邻双字，去停用字）；查询 OR，候选 >2000 改整词 AND，再超取前 2000；判定与打分按公式 | 计划书规定公式不得改写；M0 实测 unicode61 预分词可命中单字/整词。 |
| F | better-sqlite3 | 不引入；使用 `node:sqlite`（Node 24 内置） | M0 实测 better-sqlite3 不随 link 型 bundle 安装。 |
| G | 严格模式、权限矩阵 | 按计划书 §3.6 实现，`by` 仅 `llm/tool/ui/import/system` | 不改公式与阈值。 |
| H | 范围 | 只做 M1；M2 的 inject.js 纯函数可留到 M2，M1 完成 store/search/quality gate 与基准 | 计划书"只做当前里程碑"。 |

## 与计划书的已知偏差（待用户裁决）

1. 计划书 §4.7 写 config.js 用 zod 校验 → 改为手写（依据 C）。
2. 计划书工具名为裸名 → 改为 `soul_` 前缀（依据 B）。
3. 计划书 §1.4 写"位置由 storage 服务决定" → 改为插件自有目录（依据 A）。
4. 计划书 §4.1 文件清单没有 `lib/store/` 的 `index.js` 之外的兼容层；保持目录模块。

以上偏差在 M8 前若未获用户追认，应在发布说明中标注为"执行期决议，待追认"。
