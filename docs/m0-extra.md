# M0 补充实测：依赖、工具重名与插件自有数据目录

实测时间：2026-12-25（本机 DSH 0.3.0-rc.5 Desktop，Host 运行时 Node v24.22.3）。
方法：临时探针插件 `@local/dsh-soul-m0-extra`（源码留在 `spike/m0-extra/`，结果 `spike/m0-extra/extra-result.json`），通过 plugin_manager 安装运行后已卸载；探针只在 `~/.dsh/state/dsh-soul-probe/` 写入测试文件，读完后已删除。正式插件 `@local/dsh-soul` 期间保持 enabled / active。

## 1. 依赖：插件内无法直接 import 这些包

从 Host 插件模块路径做动态 import，四项全部 `ERR_MODULE_NOT_FOUND`：

| 包 | 结果 |
| --- | --- |
| `zod` | 找不到 |
| `schemastery` | 找不到 |
| `@deepseek-ai/cordis` | 找不到 |
| `yaml` | 找不到 |

含义：内部 HOST 能 import 不等于插件能 import。
建议：参数直接使用工具定义原生接受的 JSON Schema 对象；配置校验手写；不要把这四个包当作运行时依赖。若需要 zod，必须自带打包或安装到插件自己的依赖，会增加复杂度，不建议 M1 就上。

## 2. 工具名冲突：重复注册会直接抛错

在同一个插件里用临时工具名 `soul_probe_dup_x` 注册两次：

- 第一次：成功，返回的 dispose 是函数。
- 第二次：抛 `Error: tool "soul_probe_dup_x" is already registered (for a per-agent variant, register through that agent's agent.ctx instead)`。
- 第一次的 dispose 正常。

且当前会话中已有 `memory_search`、`memory_get`、`memory_forget` 等由现有 `dsh-memory` 插件（0.61.1）提供的工具。也就是说，《计划书 v1.2》里七个工具按裸名注册，至少 `memory_search` / `memory_get` / `memory_forget` 会与其他插件重名，很可能使 `dsh-soul` 在 apply 阶段直接注册失败（不是静默覆盖）。
待裁决：建议全部加统一前缀（例如 `soul_memory_search` / `soul_memory_get` / `soul_memory_add` / `soul_memory_update` / `soul_memory_forget` / `soul_memory_search_raw` / `soul_memory_read_raw`），或在注册前检测同名并跳过并写 warning——前者更明确、更可预期。

## 3. 插件自有数据目录可写（不需要 storage API）

`~/.dsh/state/dsh-soul-probe/write-test.txt` 成功创建并写入 48 字节；结果记录的目录为 `C:\Users\<user>\.dsh\state\dsh-soul-probe`。测试后文件与目录已删除。
含义：`os.homedir() + '.dsh/state/dsh-soul'` 这类插件自有路径在真实 Host 进程下可创建可写，不需要走 RPC storage。
对决策 A 的意义：计划书里 storage 两处否决（471/473 行）指向"不能用 RPC 私有存储伪装本地文件"。若采纳"插件自己管理 SQLite 文件（如 `~/.dsh/state/dsh-soul/soul.db`，可用配置覆盖）"，该路径已实测可写，不依赖 DSH 内部存储，也避免了 API 不匹配问题。**仍待你/SOTA 正式裁决。**

## 4. 其他

- 插件可用的依赖注入点仍以 `inject` 声明；上下文上的 `tools` 服务存在且正常。
- 本次实测未发现对正式插件的副作用；`@local/dsh-soul` 安装后 `enabled=true, fiberPhase=active`。
