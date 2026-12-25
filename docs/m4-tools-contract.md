# dsh-soul 工具层契约（M4 / m4-tools）

> 状态：**实现与单测完成**。文件：`lib/tools.js`、`test/tools.test.js`、本契约；`spike/m4/` 仅探针脚本。
> 本轮**未**注册进 `index.js`（由 lead 在 M2 集成时接线，见 §10）。未改动任何受限文件（index.js / runtime* / inject.js / config.js / store/* / llm.js / capture.js / package.json / 其他测试）。
> 单测：`node --test test/tools.test.js` → **tests 23 / pass 23 / fail 0**（约 0.28s，真实 store + `:memory:` SQLite）。

## 1. 结论速览

- 七个工具严格取附录 C 的七个：`memory_search`、`memory_get`、`memory_add`、`memory_update`、`memory_forget`、`memory_search_raw`、`memory_read_raw`。附录 C 里**没有** `memory_save`、`memory_trend`、`restore`、`pin` 这些工具；恢复/固定/审批只走管理页 UI 或 store 层 UI 接口，不暴露给模型。
- 默认注册名为 `soul_` 前缀（`soul_memory_search` …，M1 裁决 B，避免与已安装的 dsh-memory 工具重名）；`namePrefix: ''` 可得到附录 C 裸名（单测同时校验两套命名）。
- DSH 真实 `ToolDefinition` 是**裸对象**（不是 `defineTool` 包装）：`{ name, description, parameters, output:{schema, render(args,value)}, execute(args, exec) }`，经 `ctx.tools.register(def)` 注册，返回 disposer。详见 §2。
- 全部写操作走 `store.addMemory / updateMemory / archiveMemory`，**不直接写 SQL、不绕过**权限/白名单/去重/注入/敏感闸门。`by` 一律为 `'tool'`（附录 C 第 696 行原文：“写入走 store，by 为 tool”）。
- 任何输入错误或 store 异常都转成 `{ ok:false, error, message, ... }`，工具 Promise 不 reject，不让 DSH 循环崩溃。
- `memory_forget` = 软归档（`archived=1` + 写 `memory_history`，不物理删除）。
- `memory_search` 只来自 `store.searchMemories`（visible 视图：仅 `auto`/`approved`、未归档、当前 scope 或 global）；结果逐条带 `review`、`stale`、`pinned` 等附录 C 字段，不返回 pending/archived。
- `memory_search_raw` 的 `preview` 严格为前 **300** 字（Unicode 码点）；`memory_read_raw` 默认 `maxChars=1000`、上限 `raw.maxChars`（默认 4000），3000 字长文按 `offset/nextOffset/truncated` **三页读完**且拼接等于原文。

## 2. DSH ToolDefinition 实测形状与注册方式

依据：`.dsh-ref/subsystems/tools.md`、`docs/api-found.md`、`docs/recon-events.md`、已安装插件 `<workspace>\dsh-video-read\index.js` 的 `ctx.tools.register({... execute(...) })` 写法。

```jsonc
// 一个工具定义（lib/tools.js 返回的数组元素）
{
  "name": "soul_memory_search",
  "description": "……（给模型看的能力/限制说明，含中文）",
  "parameters": {                 // 原生 JSON Schema 对象，直接放参数（不是 { schema } 包装，也不是 zod）
    "type": "object",
    "properties": { "query": { "type": "string", "description": "…" }, "kind": { "type": "string", "enum": ["profile","lore","fact","episode"] }, "limit": { "type": "integer", "default": 5 } },
    "required": ["query"],
    "additionalProperties": false
  },
  "output": {                     // DSH 工具输出声明
    "schema": { "type": "object", "additionalProperties": true },
    "render": "(args, value) => [{ type: 'text', text: JSON.stringify(value) }]"
  },
  "execute": "async (args, exec) => result"   // 第一参=已解析参数对象；第二参=ToolExecution/ToolRunContext
}
```

- **支持的关键字子集**（DSH 会校验）：`type`、`oneOf`、`properties`、`required`、`additionalProperties`、`items`、`enum`、`const`、`description`、`title`、`default`、`examples`。**`minimum` / `maximum` 不在子集内**，所以 `importance` 的 1..5 范围只在 description 说明并最终由 store 校验（`invalid`），不在 schema 里写 `minimum/maximum`。`oneOf` 只允许出现在参数/输出 schema 内部，不用于顶层 `parameters`。
- 未使用 `host`、`timeoutMs` 等未在参考插件中出现的字段（工具全部本地只读/写 SQLite，很快；不需要 host 能力）。
- 注册：`const dispose = ctx.tools.register(def)`；dispose 幂等移除。`ctx.effect(() => cleanup)` 用于绑定插件卸载。详见 §10。
- 单测用假的 `ctx`（仅验证注册协议，不在 store 层做任何 mock）。

## 3. 导出 API（稳定签名）

```js
// lib/tools.js
export function createToolDefinitions(deps = {}) -> ToolDefinition[] // 恰好 7 个、固定顺序 [search,get,add,update,forget,searchRaw,readRaw]
// deps: { store, config?, now?, scope?, resolveScope?, namePrefix? }
//   store        createSoulStore() 的返回值（必需）
//   config       插件配置（用于 raw.maxChars；缺省 store.config 或 Config）
//   now          预留时钟（未使用；所有时间戳由 store.clock 生成）
//   scope        string | (exec)=>string，默认 'global'（单测/无 ctx 场景）
//   resolveScope (exec)=> 工作区路径 | 'project:...' | 'global'（优先于 scope）
//   namePrefix   默认 'soul_'；'' 即附录 C 裸名

export function registerTools(ctx, deps = {}) -> {
  definitions: ToolDefinition[],  // 本次注册的 7 个定义
  names: string[],                // 7 个注册名（definitions.map(d=>d.name)）
  dispose(): void,                // 幂等；逆序调用 7 个 disposer
  get disposed(): boolean
}
// deps 同 createToolDefinitions。若未显式给 resolveScope/scope，默认用 ctx.workingDirectory 解析当前工作区（§5）。
// ctx.tools.register 不含 disposer / 注册中途抛错（如重名）：回滚已注册的项并重新抛出，不留半注册状态。
// 无 ctx.effect 时也能工作（只手动 dispose）；有 ctx.effect 时在全部注册成功后调用 ctx.effect(() => dispose)。

export function buildToolNames(prefix = 'soul_') -> { search, get, add, update, forget, searchRaw, readRaw } // 每项是完整注册名
export function makeCtxScopeResolver(ctx) -> (exec) => rawScope
export const DEFAULT_NAME_PREFIX = 'soul_'
export const APPENDIX_C_TOOL_NAMES = { search:'memory_search', get:'memory_get', add:'memory_add', update:'memory_update', forget:'memory_forget', searchRaw:'memory_search_raw', readRaw:'memory_read_raw' }
export const SEARCH_LIMIT_DEFAULT = 5, RAW_LIMIT_DEFAULT = 5, READ_RAW_DEFAULT_MAX_CHARS = 1000, READ_RAW_RAW_MAX_DEFAULT = 4000, LIMIT_SERVER_MAX = 100, RAW_PREVIEW_CHARS = 300
```

**execute 的两种调用形态**（同一函数）：

1. `await def.execute(args, exec)` —— 与 DSH 实际调用 / dsh-video-read 一致。`args` 是已解析的参数对象；`exec` 是 ToolExecution/ToolRunContext（可缺省）。
2. `await def.execute(toolExecution)` —— 兼容单参形式：当未传第二参，且第一参是对象、自带 `arguments` 且含 `callId`/`signal`/`name`/`agent` 之一时，取 `toolExecution.arguments` 为参数（非对象则按空参数走校验）。两参形态下**忽略** `exec.arguments`。`null`/字符串等非对象参数按空对象处理并返回 `invalid`，不抛错。

`exec` 仅用于：读会话 id（白名单归属）与解析 scope。无会话时 session key 记 `'default'`。

## 4. 命名与注册名

- 默认 `soul_` 前缀：`soul_memory_search / soul_memory_get / soul_memory_add / soul_memory_update / soul_memory_forget / soul_memory_search_raw / soul_memory_read_raw`（`name` 字段与 `description` 里引用的工具名一致）。
- `namePrefix: ''` 时 `name` 就是附录 C 裸名（用于对照/未来改名）。
- 因与已有 `dsh-memory` 插件重名的风险，集成时**不要**改回裸名，除非确认无冲突（注册冲突会抛错，registerTools 回滚并抛出，由调用方决定是否降级）。

## 5. 调用上下文：by / scope / 会话白名单

### by
- 所有工具写入/归档调用 store 时 `by='tool'`（附录 C：memory_add “写入走 store，by 为 tool”；权限矩阵里 tool 只能写 fact、写 lore 必 pending、不能写/改 profile、不能改 lore/pinned）。工具是给模型用的，但 store 的权限语义按附录 C 归为 `tool`，不是 `llm`。
- 因此 `origin='tool'`、`changed_by='tool'`；`strictReview=true` 时 store 仍会把写入置 pending（单测覆盖）。

### scope（附录 C 七个工具都没有 scope 参数）
- 模型**不能**通过参数指定 scope/review/pinned/origin/by：schema 不含这些键（`additionalProperties:false`），且 `memory_add` 只拷贝 `kind/content/keys/importance`，`memory_update` 只拷贝 `content/keys/importance`，多余键被忽略（单测：调用方塞 `scope:'global'` 仍写入当前项目）。
- 解析顺序：
  1. `createToolDefinitions({ resolveScope })`（`registerTools` 的 deps.resolveScope）优先；
  2. 否则 `{ scope }`（函数则调用，字符串直接用）；
  3. 否则 `'global'`。
  - `registerTools` 未传 resolveScope 且未传 scope 时，默认 `makeCtxScopeResolver(ctx)`：`ctx.workingDirectory.get(exec.agent.session)` → 非空字符串即工作区路径；其次 `exec.workingDirectory / exec.cwd / exec.agent.workingDirectory / session.workingDirectory`；最后 `'global'`。
- 统一 `normalizeScope(raw)`（`lib/scope.js`）：项目路径 → `project:<归一化路径>`；`'global'` 保留。返回值/异常时安全降级为 `'global'`。
- `memory_add` 给 store 传 `'global'` 或去掉 `project:` 前缀的原始路径（store 内部会再 normalize）；`memory_search` 传归一化后的 `'global' | 'project:...'`；`memory_get/update/forget` 用同一解析结果做可见性过滤。
- 可见性规则（读）：行 `scope==='global'` 或 `scope===当前scope`，且 `archived=0`、`review ∈ {auto, approved}`。项目 B 看不到项目 A 的条目（单测覆盖 search/get/update/forget 四个入口）；global 条目对两者可见。

### 会话白名单（store 的 allowedIds 由本层维护）
- `createToolDefinitions` 闭包内一个 `Map<sessionId, Set<id>>`（每实例独立；上限 500 会话 × 500 id，LRU 淘汰），等价于 M1 store 的“本会话白名单”语义：
  - 进白名单：`memory_search` **实际返回**的每个 id；`memory_add` **成功**（含 pending）的 id。
  - 不进白名单：`memory_get`、`memory_search_raw`、失败/被拒的 add。
  - `memory_update` / `memory_forget`：先判可见性（不存在/待确认/归档/其他项目 → `not_found`，不泄露存在性），再判白名单（不在 → `not_in_whitelist`），再把白名单（或补丁/版本）交给 store，store 仍会再次校验 `allowedIds`。
- session key：`exec.agent.session.id ?? exec.sessionId ?? exec.session_id ?? exec.session?.id ?? exec.agent?.id`，否则 `'default'`。单测覆盖：A search/add 的 id 对会话 B 无效；同一 id 在其他会话需重新 search。
- 白名单只在内存中：插件重载/进程重启后模型需重新搜索（符合“本会话白名单”语义）；同一进程内 `registerTools` 调一次建一套。

## 6. 返回约定与错误语义

- 渲染：`def.output.render(_args, value)` 永远返回 `[{ type:'text', text: JSON.stringify(value) }]`（序列化失败也有兜底 JSON），模型看到的文本就是结果信封的 JSON。
- 成功：`ok:true` + 工具特有字段（§7）；写工具附 `message`（中文可读，pending 时明确提示“去管理页确认”）。
- 失败：`{ ok:false, error:<code>, message:<可读中文> }`，按 store 返回附带结构化字段：`rules[]`、`preview`、`existingId`、`similarity`、`currentVersion`、`id`、`kind`、`field`、`dedup`（`message` 优先用 store 原始可读错误，没有则由本层补写）。敏感拒绝的 `message`/`preview` 只含打码预览，不回显完整秘密（单测校验 JSON 不含完整密钥）。

| error | 触发 | 是否可重试 |
|---|---|---|
| `invalid` | 缺必填/类型错/limit<1/importance 越界/空内容/lore 缺 keys/bad kind | 改参数后可以 |
| `not_found` | id 不存在、待确认、已归档、其他项目、或 raw message 不存在 | 用 search 拿可见 id |
| `not_in_whitelist` | update/forget 的 id 可见但本会话没 search 返回过、也不是本会话 add 的 | 先 `memory_search` 或 `memory_get` 重新确认（get 不进白名单，必须 search） |
| `forbidden` | store 权限矩阵拒绝：写 profile / 写 episode / 改或归档 profile、lore、pinned | 不可；引导用户到管理页 |
| `duplicate_exact` | 与已有条目完全相同 | 去更新已有 `existingId` |
| `sensitive` | 命中敏感规则（token/password/phone/…） | 去掉敏感信息后可以 |
| `version_conflict` | store 层乐观锁冲突（工具层取最新 version，正常单线程下不出现；出现时透传 `currentVersion`） | 重新 `memory_get` 后再试 |
| `internal` | store 方法缺失/返回无法识别/抛异常（含读取路径） | 内部错误；`message` 截断到 500 字符并前缀“工具执行异常（已捕获，不影响继续对话）：” |

- 成功但“待确认”不是错误：`ok:true` + `status:'pending'` + `review:'pending'` + `reason` + `message`（提示管理页确认）。`reason`: `strict` / `lore_requires_review` / `dedup_correction` / `dedup_duplicate` / `injection`。

## 7. 七个工具（参数、行为、返回样本）

以下样本均来自真实 store 运行（`spike/m4/probe5.mjs` 可见；`NOW='2026-06-01T00:00:00.000Z'` 固定时钟、scope=`project:e:/proj/alpha`）。

### 7.1 `memory_search` / 注册名 `soul_memory_search`
| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| query | string | 是 | — | 检索词/自然语言问题；空串或纯空白直接返回空列表（不查库） |
| kind | string enum(profile/lore/fact/episode) | 否 | 全部 | 只搜该类 |
| limit | integer | 否 | 5 | 正整数；>100 截到 100（store 服务端上限），非整数或 <1 → invalid |

行为：`store.searchMemories(query,{scope,limit,kind?})`；只可能返回 visible 行（auto/approved、未归档、当前范围/global）。返回的每个 id 进本会话白名单。条目字段**恰好**：`id, kind, content, updated_at, importance, pinned(boolean), stale(boolean), review, origin`。
```json
{"ok":true,"count":1,"results":[{"id":1,"kind":"fact","content":"用户喜欢用方格笔记本做手账","updated_at":"2026-06-01T00:00:00.000Z","importance":3,"pinned":false,"stale":false,"review":"auto","origin":"tool"}]}
```
失败样本：`{"ok":false,"error":"invalid","message":"query 必填，且必须是字符串"}`；`kind` 非法 `invalid`；`limit:0`/`"abc"` → `invalid`。

### 7.2 `memory_get` / `soul_memory_get`
| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| id | integer | 是 | 正整数（也接受纯数字字符串）；必填 |

行为：可见性 = `archived=0` 且 `review∈{auto,approved}` 且 scope 为当前范围/global；否则 `not_found`（不存在、pending、archived、其他项目统一同一错误，不泄露存在性）。不写白名单、不写访问计数。返回 `memory` 详情（`data` 已从 JSON 字符串解析为对象）。
```json
{"ok":true,"memory":{"id":1,"kind":"fact","scope":"project:e:/proj/alpha","content":"用户每天晚上十一点前睡觉","keys":"","importance":4,"pinned":false,"stale":false,"review":"auto","origin":"tool","valid_from":null,"valid_to":null,"data":{},"created_at":"2026-06-01T00:00:00.000Z","updated_at":"2026-06-01T00:00:00.000Z","version":1}}
```
失败样本：`{"ok":false,"error":"invalid","message":"id 必填，且必须是正整数（来自 memory_search 返回的 id）"}`；`{"ok":false,"error":"not_found","message":"记忆不存在或当前不可见（不存在、待确认、已归档，或属于其他项目），id=#99999。"}`。

### 7.3 `memory_add` / `soul_memory_add`
| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| kind | string enum(fact,lore) | 是 | — | 附录 C：只能是 fact 或 lore；profile/episode 被拒 |
| content | string | 是 | — | 正文（非空；长度上限由 store 校验） |
| keys | string | lore 必填 | — | 触发词，逗号分隔（也接受字符串数组——schema 写 string，store 兼容数组） |
| importance | integer | 否 | 3 | 1..5；越界 store 返回 invalid |

行为：`store.addMemory({kind,content,keys?,importance?,scope}, 'tool')`。这是唯一入口会经过的闸门（全部在 store 内）：敏感信息 → `sensitive` 不落库；完全重复 → `duplicate_exact`；权限：fact 可写、lore 必须 pending、profile/episode forbidden；注入模式 → pending(reason injection)；严格模式 → pending(reason strict)；近似重复 → pending(dedup_*)。成功时 id 进本会话白名单。
```json
{"ok":true,"id":1,"status":"added","review":"auto","message":"已写入长期记忆（id=#1，review=auto）。"}
```
pending（lore / strict / injection）：
```json
{"ok":true,"id":2,"status":"pending","review":"pending","reason":"lore_requires_review","message":"已记为待确认（id=#2，原因：世界书（lore）写入必须经用户确认）。在用户于管理页（dsh-soul 记忆管理页）确认之前，这条记忆不会出现在搜索、读取或注入中；请提示用户去管理页确认。"}
```
失败样本：
- 写画像：`{"ok":false,"error":"forbidden","message":"tool 禁止写入 profile"}`（即使带 `keys:'user'`）
- 敏感：`{"ok":false,"error":"sensitive","rules":["token"],"preview":"我的*","message":"内容命中敏感信息规则（token），已拒绝写入且未保存任何内容；打码预览：我的*。请去掉密钥、密码、证件号、手机号等敏感信息后重试。"}`
- 重复：`{"ok":false,"error":"duplicate_exact","existingId":1,"similarity":1,"message":"与已有记忆 #1 内容重复（相似度 1），未写入；如要修改请先用 soul_memory_search 找到该 id，再用 soul_memory_update 更新。"}`
- lore 缺 keys：`{"ok":false,"error":"invalid","message":"lore 的 keys 必须是非空字符串（逗号分隔）或字符串数组"}`
- `kind:'episode'` / `kind:'profile'` 即使绕过 schema enum 直接调 execute：store 返回 forbidden（`tool 不能通过 addMemory 写入 episode…`）。

### 7.4 `memory_update` / `soul_memory_update`
| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| id | integer | 是 | 必须在当前会话白名单内、且当前可见 |
| content | string | 否 | 新正文 |
| keys | string | 否 | 附录 C 列出；实际上 tool 只能改 fact，store 对 fact 忽略 keys（见偏差 §8） |
| importance | integer | 否 | 1..5 |

行为：至少给 `content/keys/importance` 之一，否则 `invalid`。先 `visibleMemory`（不可见 → not_found）→ 白名单检查（不在 → not_in_whitelist）→ `store.updateMemory(id, patch, version, 'tool', allowedIds)`，`version` 取当前行版本。store 权限：tool 只能改 fact；profile/lore/pinned 一律 forbidden；敏感 → `sensitive` 且不改库；注入 → **成功但 pending**（`status:'pending', review:'pending', reason:'injection', version+1`，随即不可见）；正常 → `version+1`、`review:'auto'`、返回更新后的 `memory` 详情。
```json
{"ok":true,"id":1,"status":"updated","version":2,"review":"auto","memory":{"id":1,"kind":"fact","scope":"project:e:/proj/alpha","content":"用户喜欢用方格笔记本做手账和记账","keys":"","importance":3,"pinned":false,"stale":false,"review":"auto","origin":"tool","valid_from":null,"valid_to":null,"data":{},"created_at":"2026-06-01T00:00:00.000Z","updated_at":"2026-06-01T00:00:00.000Z","version":2},"message":"已更新记忆（id=#1，version v2）。"}
```
pending 样本：
```json
{"ok":true,"id":1,"status":"pending","version":2,"review":"pending","reason":"injection","message":"已更新但转入待确认（id=#1，原因：内容含疑似提示注入模式，已转入待确认）：用户批准前不会出现在搜索、读取或注入中，请提示用户到管理页确认。"}
```
失败样本：
- 固定条目：`{"ok":false,"error":"forbidden","message":"固定条目只能由 ui 修改"}`；lore：`{"ok":false,"error":"forbidden","message":"lore 只允许 ui 修改"}`；profile：`{"ok":false,"error":"forbidden","message":"tool 不能修改 profile（画像只能由 ui 修改）"}`
- 白名单外：`{"ok":false,"error":"not_in_whitelist","message":"目标 id #7 不在本会话白名单：只能修改本会话 soul_memory_search 返回过、或 soul_memory_add 新增的 id。"}`
- 无字段：`{"ok":false,"error":"invalid","message":"至少提供 content、keys、importance 之一"}`；`importance:9` → `{"ok":false,"error":"invalid","message":"importance 必须是 1..5 的整数"}`。

### 7.5 `memory_forget` / `soul_memory_forget`
| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| id | integer | 是 | 必须在当前会话白名单内且可见 |

行为：可见性检查 → 白名单检查 → `store.archiveMemory(id, true, 'tool', allowedIds)`。成功即 `archived=1`（行仍在库中）、写一条 `op='archive'`、`changed_by='tool'` 的 `memory_history`（snapshot 为归档后的行，含 `archived:1`）；`version+1`。归档后 search 不再返回、get/update/forget 均 not_found。tool 只能归档 fact；pinned/lore/profile 被 store 拒绝（forbidden，不写历史）。重复归档 → not_found。
```json
{"ok":true,"id":1,"archived":true,"version":2,"message":"已归档记忆（id=#1；软归档而非物理删除，变更已写入历史，可在管理页查看或恢复）。"}
```
失败样本：`{"ok":false,"error":"forbidden","id":3,"message":"tool 只能归档或恢复 fact，不能操作 lore"}`；固定条目 `{"ok":false,"error":"forbidden","id":5,"message":"固定条目只能由 ui 归档或恢复"}`；白名单外 `not_in_whitelist`；不存在 `not_found`。

### 7.6 `memory_search_raw` / `soul_memory_search_raw`
| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| query | string | 是 | — | 关键词；空串/纯空白 → `{ok:true,count:0,results:[]}` |
| limit | integer | 否 | 5 | 正整数，>100 截到 100；非法 → invalid |

行为：`store.searchRaw(query,{limit})`（只返回未删除消息）；对每条命中用 `store.getRawMessage(messageId).text` 重新计算 `preview = 前 300 个码点`（store.searchRaw 自带的 preview 只有 200 字；若 getRawMessage 不可用/取不到文本才退回 store 的 preview）。条目字段**恰好**：`messageId, session_id, msg_index, role, created_at, preview`。
```json
{"ok":true,"count":1,"results":[{"messageId":1,"session_id":"raw-sess-1","msg_index":0,"role":"user","created_at":"2026-06-01T00:00:00.000Z","preview":"星露谷农场经营甲甲甲……（共 300 字）"}]}
```
失败样本：`{"ok":false,"error":"invalid","message":"query 必填，且必须是字符串"}`；`limit:0` 等 invalid。

### 7.7 `memory_read_raw` / `soul_memory_read_raw`
| 参数 | 类型 | 必填 | 默认 | 说明 |
|---|---|---|---|---|
| messageId | integer | 是 | — | 来自 memory_search_raw 的 messageId（纯数字字符串也接受） |
| offset | integer | 否 | 0 | 非负整数；nil/缺省 0；负数/小数/非数字 → invalid |
| maxChars | integer | 否 | 1000 | 正整数；默认 `min(1000, rawMax)`；> rawMax 时截到 rawMax；≤0/非整数 → invalid |

`rawMax = deps.config.raw.maxChars`（缺省 store.config 或 `Config.raw.maxChars=4000`），在 `createToolDefinitions` 时读一次。读取调 `store.readRaw(messageId,{offset, maxChars: requested})`（store 侧同样按 raw.maxChars 夹取）。
返回：`ok, messageId, session_id, msg_index, role, created_at, offset, length, maxChars, text, truncated, nextOffset`。其中 `length` 是**整条消息总长度（码点）**；`offset` 是本次起点；`nextOffset` 为下次应传的 offset，读完为 `null`；`truncated = nextOffset !== null`；`text` 是 `[offset, offset+maxChars)` 的切片。
```json
{"ok":true,"messageId":1,"session_id":"raw-sess-1","msg_index":3,"role":"assistant","created_at":"2026-06-01T00:00:00.000Z","offset":0,"length":3000,"maxChars":1000,"text":"星露谷农场经营甲甲……（1000 字）","truncated":true,"nextOffset":1000}
```
分页链（3000 字，默认配置）：`offset 0 → text 1000/truncated true/nextOffset 1000`；`offset 1000 → nextOffset 2000`；`offset 2000 → text 1000/truncated false/nextOffset null`，三页拼接 === 原文（单测断言）。`maxChars:99999` → `maxChars:4000`、整条 3000 字一页、`truncated:false`、`nextOffset:null`。`offset` 超过总长度 → `ok:true,text:"",truncated:false,nextOffset:null`。
失败样本：`{"ok":false,"error":"invalid","message":"messageId 必填，且必须是正整数（来自 memory_search_raw 返回的 messageId）"}`；`maxChars:0` → `{"ok":false,"error":"invalid","message":"maxChars 必须是正整数（默认 1000，上限等于 raw.maxChars=4000）"}`；不存在的 id → `{"ok":false,"error":"not_found","message":"操作失败（not_found）。"}`（store 的 not_found 无 message，本层补写）。

## 8. 与附录 C 的逐条对应及偏差

| 附录 C 行 | 原文要点 | 实现 | 偏差 |
|---|---|---|---|
| memory_search | query 必填、kind 可选、limit 默认 5；返回列表 id/kind/content/updated_at/importance/pinned/stale/review/origin；只查可见视图；返回 id 进本会话白名单 | `soul_memory_search`：同参数/默认；每条同九字段；store.searchMemories visible；命中 id 进白名单 | ① 结果包在 `{ok,count,results:[…]}` 信封里而非裸数组（为了统一错误/状态，DSH 只看到 JSON 文本）；② limit>100 截到 100（附录未规定上限，取 store 服务端上限）；③ 空 query 不查库直接空列表（附录对 search_raw 明说，对 search 是合理推广） |
| memory_get | id 必填；返回单条详情含 data；只查可见视图 | 同；`{ok:true,memory:{…,data:{}}}` | ① 包在 `{ok,memory}` 信封；② 详情除 data 外含 keys/importance/pinned/stale/review/origin/valid_*/created_at/updated_at/version/scope（管理页同源展示字段）；③ store 无 getVisibleMemory，本层用 getMemoryRow + 等价过滤（§9） |
| memory_add | kind 只能 fact/lore；content 必填；keys lore 必填；importance 可选；返回 id、待确认、或拒绝原因；写入走 store，by=tool | 同；schema enum ['fact','lore']；`{ok,id,status,review,message,…}`；store by='tool' | ① 成功返回是 `status:'added'|'pending'` 而非布尔；pending 也有 ok:true（它不是失败）；② 额外返回 `message/reason/dedup`；拒绝沿用 store 的结构化 error 字段；③ importance 缺省 3 由 store 定（schema 标 default:3） |
| memory_update | id、content 可选、keys 可选、importance 可选；返回修改后的记忆或拒绝原因；id 必须在白名单；画像/固定条目/世界书拒绝 | 同；返回 `{ok,id,status,version,review,memory?,message?}` | ① keys 参数保留（附录列出），但 tool 只能改 fact，store 对 fact 忽略 keys（仍会 version+1）——要改 keys 只能改 lore，而 lore 被拒，所以 keys 实际是 no-op；建议契约后续保持或从 schema 移除由 lead 定夺；② pending 更新成功时 ok:true/status pending 且不返回 memory；③ 额外返回 version/status/review |
| memory_forget | id；ok 或拒绝原因；归档并写历史；画像/固定条目/世界书拒绝 | 同；`{ok,id,archived:true,version,message}`；软归档+历史；store 拒绝 profile/pinned/lore | ① 额外返回 id/archived/version/message；② “ok”即 ok:true+archived:true；没有物理删除接口 |
| memory_search_raw | query 必填、limit 默认 5；列表 messageId/session_id/msg_index/role/created_at/preview（前 300 字）；只查未删除；query 为空返回空 | 同；每条恰好六字段；preview 由全文前 300 码点计算；空 query 空列表 | ① `{ok,count,results}` 信封；② preview 由本层用 store.getRawMessage 重算（store.searchRaw 只给 200 字，见 §9）；③ limit>100 截到 100；④ 未删除由 store.searchRaw 保证（M1 未暴露 raw 删除接口，无法在本层再验） |
| memory_read_raw | messageId 必填、offset 默认 0、maxChars 默认 1000 最大等于 raw.maxChars；返回 text、truncated、nextOffset；按字符偏移分页读完整 | 同；返回含 text/truncated/nextOffset 并附 messageId/session_id/msg_index/role/created_at/offset/length/maxChars | ① 多了 7 个元数据字段（模型续读/核对用）；② `length` 语义=消息总长度（store 定义）；③ `maxChars` 是本次实际生效上限（被 rawMax 夹取后的值）；④ raw.maxChars 小于原文长度时 store 在采集阶段就截断（§9.6），与工具层无关 |

**没有实现的附录 C 之外的东西**（有意）：无 `memory_save`/`memory_trend`/`restore`/`pin` 工具；无 scope 参数；无审批/管理动作。

## 9. 上游接口缺口与观察（未越界修改，仅记录）

1. **无 `store.getVisibleMemory(id, scope)`**。`memories.js` 只有 `getMemoryRow(id)`（含 pending/archived/跨 scope）；`search.js` 的 visible 语义在 SQL 视图 `visible_memories` 里。本层在 `visibleMemory()` 做等价判定：`archived=0 && review∈{auto,approved} && (scope==='global' || scope===row.scope)`。**风险**：若上游以后改视图定义（如新增 review 状态），这里会漂移。`visibleMemory` 已写成“若 store 将来提供 `getVisibleMemory(id, scope)` 则优先用它并再做同样防御性过滤”。建议 M1 维护者补 `getVisibleMemory(id, scope)`（或 `getMemoryRow(id,{scope})` 的 visible 变体）。
2. **`store.listMemories(filter)` 不够按 id 取可见行**：review 只能单值等值（不能 `IN ('auto','approved')`），无 id 过滤；`items/total` 形状。因此 memory_get/update/forget 都无法用 listMemories 精确取一行 → 用了缺口 1 的 workaround。
3. **`store.searchRaw` 的 preview 只有 200 码点**，附录 C 要求 300。本层对每个命中再调 `store.getRawMessage(messageId)` 取全文重算（一条命中一次额外查询；命中上限 100）。建议 `searchRaw(query,{limit,previewChars})` 支持 300，或直接按附录 C 返回 300。另：`getRawMessage` 返回的是 raw 行 snake_case（`id, session_id, msg_index, role, text, index_body, deleted, created_at, updated_at`），而 `searchRaw` 返回 camelCase（messageId/sessionId/…），本层已各自解包并统一成附录 C 命名（search_raw 用 snake_case 字段名，read_raw 附带的元数据用 snake_case）。
4. **`store.readRaw` 的 `length` 是消息总长度**（不是本片长度）；文档与工具返回保持此语义。另其失败返回 `{ok:false,error:'invalid'|'not_found'}` 有时不带 `message`（not_found 无 message），工具层用 `failureMessage` 补可读文案。
5. **`store.addRawMessage` 在采集时就按 `raw.maxChars` 截断存储**（实测 raw.maxChars=1500 时 3000 字入参只存 1500 字，getRawMessage 读出 1500；`length`=1500）。所以“3000 字三页读完”在默认 4000 下成立；若用户把 raw.maxChars 调到 <3000，长消息在写入阶段已被截，读取端无法恢复。若产品要求“完整原文不受 raw.maxChars 影响”，需要 M1/capture 改语义（本轮未动）。
6. **无 raw 删除接口**：store 只暴露 addRawMessage/searchRaw/readRaw/getRawMessage；“只查未删除”依赖 store 内部 `deleted = 0` 过滤（searchRaw/readRaw SQL 均含），本层无法额外验证。
7. `store.searchMemories`/`searchRaw`/`getMemoryRow` 为同步返回，工具 `await` 可兼容将来改异步；`store.updateMemory` 的 `expectedVersion` 必须是整数（本层传 `Number(row.version)`），传 row 对象会得到 `invalid 'expectedVersion 必须是整数'`。
8. `strictReview` 位于 `config.capture.strictReview`；store.addMemory 用 `config?.capture?.strictReview===true`，对 `by='tool'` 同样生效（已测：tool 写 fact → pending reason strict）。
9. 工具 `by='tool'` 与 lead 消息中“LLM 工具调用即为 'llm'”的口径差异：以附录 C 第 696 行“写入走 store，by 为 tool”为准。若 lead 希望改为 `llm`（例如让某类审批策略对工具调用生效），只需改 `lib/tools.js` 中 4 处字面量 `'tool'`（add/update/archive 及其 message 文案），但会改变权限矩阵（`llm` 可改 episode、写 lore 仍 pending、profile 仍禁止，`llm` 的 strictReview 行为相同）——请 lead 决定，默认按附录 C。

## 10. 集成到 index.js（lead / M2 执行）

`lib/tools.js` 不在模块加载时注册任何东西；`index.js` 在 `apply(ctx)` 里把已有 store 传入即可：

```js
import { registerTools } from './lib/tools.js';   // 路径以 index.js 实际位置为准（如在根目录则 './lib/tools.js'）

// apply(ctx) 内，store 已由 createSoulStore(...) 建好之后：
ctx.effect(() => {
  const tools = registerTools(ctx, { store, config });   // 逐个 ctx.tools.register，共 7 个，返回 disposer
  return () => tools.dispose();                          // 插件卸载/重载时自动注销；dispose 幂等
});
```

- 或手动管理：`const tools = registerTools(ctx, { store, config });` … 卸载时 `tools.dispose()`。**没有** `ctx.tools.register` 的其他调用约定；本函数已封装 disposer 收集与 `ctx.effect`。
- `registerTools` 的默认 scope 解析器会调 `ctx.workingDirectory.get(exec.agent.session)`（与已安装 dsh-video-read 同源），无需额外接线；若 M2 的 runtime 已在别处解析好了一个 scope 解析函数，可 `registerTools(ctx, { store, config, resolveScope })` 覆盖。
- `config` 传 M2 实际生效的合并配置（含 `capture.strictReview`、`raw.maxChars`）；store 已持有 config 时也可省略（`deps.config ?? store.config ?? Config`）。
- 重名/注册抛错：`registerTools` 回滚已注册的并抛出；如担心与第三方工具冲突，可在 `ctx.effect` 里 try/catch 记日志降级（但不应静默吞掉：工具缺失时记忆能力不可用）。默认 `soul_` 前缀下 7 个名字唯一。
- `dispose` 返回后白名单随之丢弃（闭包随实例卸载）；重新 `registerTools` 即新的白名单。
- 本轮单测**未**在真实 DSH Desktop 里注册/触发（M2 正在改 index.js，避免并发冲突）；真实端到端由 lead 集成后验证（建议至少核对：工具出现在模型的工具列表、一次 search→update、一次 add pending 提示、raw 三页）。

## 11. 测试与验收对照（`test/tools.test.js`）

运行：`node --test test/tools.test.js` → **tests 23, pass 23, fail 0**（约 0.28 s）。真实 `openDatabase(':memory:')` + `createSoulStore`，无 store mock；只有 `registerTools` 用假 ctx。

| 附录 C / lead 要求 | 对应测试（均通过） |
|---|---|
| search：visible only、九字段、review、白名单、stale | “memory_add fact…”、“memory_search：空 query…stale…”、“改固定条目被拒…pinned=true”、“memory_get…” |
| get：详情含 data、可见性、非法/不存在 | “memory_get：返回完整详情…”、“strictReview…”、“scope 隔离…”、“错误兜底…” |
| add：fact auto、strict pending、lore pending、写画像拒、注入 pending、敏感拒、去重 | “memory_add fact…”、“strictReview=true…”、“写画像被拒…”、“memory_add lore…”、“注入闸门命中…”、“敏感拒绝…”、“memory_add 去重…” |
| update：白名单内改 fact、version+1；白名单外/固定条目/画像/lore 拒；注入 → pending；敏感拒且不改库 | “memory_update（fact）…”、“改固定条目被拒…”、“改白名单外 key / 非 fact 被拒…”、“memory_update 注入闸门…”、“敏感拒绝…” |
| forget：归档写历史、列表不可见、非物理删除；白名单/固定条目/画像/lore 拒 | “memory_forget：软归档…”、“改固定条目被拒…”、“改白名单外 key / 非 fact 被拒…”、“注入闸门…”（pending 条目不可 forget） |
| raw search：messageId 等六字段、preview 300、空 query 空结果、limit 校验 | “memory_search_raw：命中字段…”、“错误兜底…” |
| read_raw：默认 1000、上限 rawMax、offset 分页；“3000 字三页读完” | “memory_read_raw：3000 字长文…”、“memory_read_raw：raw.maxChars=1500…” |
| 调用形态/入参兼容与稳定签名 | “调用形态：execute(args, exec) 与单参 ToolExecution 等价…”、“形状：…” |
| 注册协议、dispose、冲突回滚 | “registerTools：逐个调用…”、“registerTools：注册中途冲突…” |
| 错误不抛穿、store 异常 → internal | “错误兜底：…” |
| 不越权跨项目、模型不能指定 scope | “scope 隔离：…”、“memory_add fact…”（模型塞 scope 被忽略） |

## 12. 遗留风险 / 待 lead 决定

- **by 口径**：默认 `'tool'`（附录 C）；如产品要 `'llm'`，见 §9.9，4 处字面量改动 + 回归。
- **`memory_update.keys`**：按附录 C 保留在 schema，但 fact 上是 no-op（store 忽略）；是否从 schema 移除、或未来允许改 lore keys，待 lead 定。
- **真实 DSH 运行期入参**：`execute(args, exec)` 形状来自参考插件与 `.dsh-ref`；另外兼容了单参形态。真实 `exec.agent.session.id` 字段若与假设不同，session key 会落到 `'default'`（同进程内所有无会话调用共享白名单）——集成后需实测确认；`ToolExecution` 的 signal 等其它字段本层不消费。
- **白名单仅进程内**：插件重启后丢失，模型需重新 search；不会跨进程持久化（符合“本会话”语义）。
- **rawMax 在 createToolDefinitions 时缓存**：运行期若热改 `config.raw.maxChars`，需重注册工具（或重建实例）。默认配置下无影响。
- **工具层只保证读侧不泄漏 pending/archived/跨项目**；待确认条目的管理页确认、注入可见性、审批是 M2/M3/UI 的职责。
- **依赖 lead 的 M2 集成**：本轮未注册、未跑全量 `node --test`（其他测试文件由他人维护，不在写作用域）。
