# M1-B 存储层（lib/store）落地契约

> 状态：已实现并通过全部测试（lead 分配任务 `m1-store`，时间线 `tree=820438ebe8382f06`）。
> 范围：`lib/store/checks.js`、`lib/store/memories.js`、`lib/store/dedup.js`、`lib/store/index.js`、`test/store.test.js`、本文件。
> 未改动：`lib/{config,db,normalize,scope}.js`、`test/core.test.js`、`package.json`、`index.js` 及其它 docs。
> 依据：`dsh-soul 计划书 v1`（历史档案）§3.1/§3.3–§3.7/§4.2/§7 M1、`docs/m1-core-contract.md`、`docs/m1-decisions.md`。

## 1. 文件与导出清单

| 文件 | 行数 | 导出（全部同步） |
| --- | --- | --- |
| `lib/store/checks.js` | 290 | `BY_ROLES, KINDS, LENGTH, applyPatch, checkContent, checkData, checkDate, decideAdd, decideArchive, decideUpdate, detectInjection, detectSensitive, forbidden, invalid, isPlainObject, isValidImportance, maskPreview, negationFlags, normalizeForExact, numbersOf, originOf, parseKeys, prepareAddFields, sameNegations, sameNumbers, scanSensitive`（26 个） |
| `lib/store/dedup.js` | 51 | `classifyDedup, findDedupCandidates` |
| `lib/store/memories.js` | 299 | `createStore`（`appendBlockedAudit / writeHistory / activeProfile / readRow / readVisible / readAudit` 等均为工厂闭包内私有） |
| `lib/store/index.js` | 8 | `createStore` + 重新导出 `checks.js`、`dedup.js` 的全部 28 个导出（共 29 个） |

`createStore({ db, config = Config, clock } = {})`（同步）返回对象，键固定为 7 个：

```
addMemory, updateMemory, archiveMemory, setPinned, restoreVersion, listBlockedAudit, getMemoryRow
```

`config` 读取：`config.strictReview`（布尔，缺省 false）、`config.dedup.reviewThreshold`（0.4）、`config.dedup.duplicateThreshold`（0.6）、可选 `config.log`（函数，缺省 `console.debug`，抛错被吞）。`clock` 返回 `Date` 或可转字符串的时间值，缺省 `() => new Date()`；ISO 字符串由 `toISOString()` 或 `String()` 得到。`db` 走 `lib/db.js` 门面（实测键：`close, exec, now, path, prepare, raw, transaction`）。

常量：`KINDS = ['profile','lore','fact','episode']`；`BY_ROLES = ['ui','llm','tool','import','system']`；`LENGTH = 4000`。

## 2. 返回约定与错误码

所有业务拒绝**返回对象、不抛异常**；仅参数类型错误抛 `TypeError`：`by` 不在 `BY_ROLES`（`originOf`）、`llm/tool` 的 `allowedIds` 既非数组也非 Set。`id` 必须是正整数或纯数字字符串，否则按不存在处理（`not_found`）。

固定错误码（8 个）：

| error | 附带字段 | 触发 |
| --- | --- | --- |
| `invalid` | `message` | 字段校验失败、patch 非法、`archived`/`pinned` 非布尔、`data` 非普通对象/非对象 JSON、`input` 非普通对象、快照损坏等 |
| `forbidden` | `message` | 角色 × kind 不允许（§3）、固定条目被 llm/tool 动、非 ui 调 setPinned/restoreVersion |
| `not_found` | `message` | 行不存在、当前不可见（`readVisible`：pending 或 archived）、`archived=true` 的 pending 行、历史行/目标行不存在 |
| `not_in_whitelist` | `message` | `llm/tool` 对不在 `allowedIds` 内的 id 做 update/archive（空数组时全部拒绝） |
| `version_conflict` | `currentVersion` | `expectedVersion !== row.version` |
| `sensitive` | `rules: string[]`, `preview: string` | 命中敏感规则（add 除 `ui + sensitiveApproved===true` 外；update 对所有 by 一律） |
| `duplicate_exact` | `existingId`, `similarity: 1` | add fact/lore 与可见候选规范化后完全相同 |
| `profile_exists` | `existingId`, `message` | add / archive(恢复) / restoreVersion 触发 `(kind='profile', scope, keys, archived=0)` 唯一冲突 |

成功形状：

- `addMemory` → `{ ok:true, id, review:'auto'|'pending', status:'added'|'pending', reason?, dedup? }`；`reason` 仅 pending 时出现，取值 `strict | lore_requires_review | import | sensitive_released | injection | dedup_correction | dedup_duplicate`；`dedup` 仅去重判 pending 时出现，`{ candidateId, decision:'duplicate'|'correction', similarity }`（实现补充，D8）。
- `updateMemory` → `{ ok:true, id, version, review, reason? }`（`reason='injection'` 仅命中时出现）。
- `archiveMemory` 变更路径 → `{ ok:true, id, archived, version }`（多带 `version`，D18）；无变化 → `{ ok:true, id, archived, unchanged:true }`。
- `setPinned` → `{ ok:true, id, pinned, version }`（多带 `version`，D18）。
- `restoreVersion` → `{ ok:true, id, version }`。
- `listBlockedAudit()` → 数组（meta 缺失、非法 JSON 或非数组 → `[]`）。
- `getMemoryRow(id)` → `SELECT * FROM memories WHERE id=?` 整行或 `null`，**含 pending/archived**（测试与其它 store 模块用；对外查看走 M2 可见视图）。

`originOf(by)`：`llm→llm, tool→tool, import→import, ui→user, system→system`；未知 `by` → `TypeError`。

## 3. 权限矩阵

### 3.1 addMemory（`decideAdd(by, kind, strictReview)`，按序命中）

| by \ kind | profile | lore | fact | episode |
| --- | --- | --- | --- | --- |
| `ui` | ok / auto | ok / auto | ok / auto | ok / auto |
| `llm` | forbidden | ok / pending；reason：`strict`（strictReview）否则 `lore_requires_review` | ok / auto；strictReview 时 pending / `strict` | forbidden（用 addEpisode） |
| `tool` | forbidden | 同 llm lore 行 | 同 llm fact 行 | forbidden（用 addEpisode） |
| `import` | ok / pending `import` | ok / pending `import` | ok / pending `import` | ok / pending `import` |
| `system` | forbidden | forbidden | forbidden | forbidden |

- `strictReview=true` 时 llm/tool 的 fact 与 lore 一律 pending 且 reason=`strict`（优先于 `lore_requires_review`）。
- `allowedIds` 对 add 忽略。
- 注入命中时 reason 被 `injection` 覆盖（D2）；`import` 的 pending 会保留 `import`（除非注入）。

### 3.2 updateMemory（`decideUpdate(by, kind, {pinned})`）

| by \ kind | profile | lore | fact | episode |
| --- | --- | --- | --- | --- |
| `ui` | ok（含 pinned） | ok | ok | ok |
| `llm` | forbidden | forbidden | ok + **需白名单**；pinned 条目 forbidden | ok + **需白名单**；pinned 条目 forbidden |
| `tool` | forbidden | forbidden | ok + **需白名单**；pinned 条目 forbidden | forbidden |
| `import` / `system` | forbidden（函数入口） | forbidden | forbidden | forbidden |

- 目标必须是 `readVisible` 可见行（`archived=0 AND review IN ('auto','approved')`）：pending / archived / 不存在 → `not_found`。
- 校验顺序（实测代码）：`originOf(by)`(TypeError) → `system|import` forbidden → `id`→`not_found` → `patch` 普通对象 → `expectedVersion` 整数 → 未知字段 → 至少一个已定义字段（后三者 invalid）→ `readVisible` → 权限 forbidden → 白名单（写日志）→ 版本冲突 → `applyPatch`（合并 + 校验，invalid）→ `updatePolicy`（敏感/注入）→ 写入 + 历史。
- `patch` 允许键：`content, keys, importance, valid_from, valid_to, data`；含其它键（`review/scope/kind/pinned/archived/source_session` 等）→ `invalid`；值为 `undefined` 的键忽略。
- pinned 判定顺序：先判 kind 禁止（profile/lore），再判 `pinned` forbidden，再判 llm/tool 白名单（因此 pinned 条目 + 空白名单 → forbidden，不是 not_in_whitelist）。

### 3.3 archiveMemory（`decideArchive(by, kind, {pinned})`）

| by \ kind | profile | lore | fact | episode |
| --- | --- | --- | --- | --- |
| `ui` | ok（含 pinned、pending 复位） | ok（含 pinned） | ok（含 pinned） | ok（含 pinned） |
| `llm` | forbidden | forbidden | ok + 白名单；pinned forbidden | ok + 白名单；pinned forbidden |
| `tool` | forbidden | forbidden | ok + 白名单；pinned forbidden | forbidden |
| `import` / `system` | forbidden（入口） | forbidden | forbidden | forbidden |

- 执行顺序：by/origin → system|import forbidden → `archived` 必须布尔（invalid）→ id → `readRow`（整表；不存在 not_found）→ **`archived===true` 且该行仍 pending（`archived=0` 且 `review∉{auto,approved}`）→ `not_found`（所有 by 含 ui）** → 权限 → 白名单（写日志）→ 目标状态相同 → `unchanged:true`（不写历史不升版本）→ 恢复 profile 时的唯一冲突 → 写入（`archived, updated_at, version+1`）+ 历史（`archive`/`restore`，快照=更新后整行）。
- 固定条目（`pinned=1`）llm/tool → forbidden；ui 不受限。
- `archived=false` 恢复的可见性依赖 `review`：快照/当前若仍是 pending，恢复后仍不在 `visible_memories`。
- 恢复（`archived=false` 且当前 `archived=1`）为 profile 时，若同 `(scope, keys)` 已有其它 `archived=0` 的 profile → `profile_exists`。
- ui 对本就未归档的 pending 行执行 `archived=false`：权限/白名单通过后目标相同 → `unchanged:true`。

### 3.4 setPinned / restoreVersion

- `setPinned(id, pinned, by)`：`originOf(by)` → 非 `ui` → `forbidden`（先于任何字段校验与读取）→ `pinned` 非布尔 → `invalid` → id 非法/不存在 → `not_found` → `readVisible`（pending/archived → `not_found`）→ 更新 `pinned, updated_at, version+1` + 历史 `op='update'`（`changed_by='user'`，快照=更新后整行）。ui 也可固定 profile。
- `restoreVersion(historyId, by)`：`originOf(by)` → 非 `ui` → `forbidden` → historyId 非法或 `memory_history` 无此行 → `not_found` → snapshot `JSON.parse` 失败或不是普通对象 → `invalid` → 目标行（`hist.memory_id`）`readRow` 不存在 → `not_found` → 若目标 `kind='profile'` 且 `snap.archived` 为假且 `activeProfile(row.scope, snap.keys, row.id)` 有其它行 → `profile_exists`（不写作）→ 写入 + 历史 `op='restore_version'`（`changed_by='user'`）。
- 恢复写回字段：`content=String(snap.content)`、`data=String(snap.data ?? '{}')`、`index_body=String(snap.index_body ?? '')`、`keys=String(snap.keys ?? '')`、`importance=Number(snap.importance)`、`review=String(snap.review)`、`stale=snap.stale?1:0`、`archived=snap.archived?1:0`、`pinned=snap.pinned?1:0`、`valid_from=snap.valid_from ?? null`、`valid_to=snap.valid_to ?? null`，外加 `updated_at=now, version+1`；**不恢复** `id, kind, scope, origin, created_at, source_session, job_id, last_accessed_at, access_count`。

### 3.5 白名单

`allowedIds` 对 `ui/import` 忽略；`llm/tool` 的 update/archive 必检：`id ∈ allowedIds`（`Number(id)` 比较；数组或 Set 均可）。空数组 → 全部 `not_in_whitelist` 并写日志。

## 4. 方法语义细则

### 4.1 addMemory(input, by, allowedIds = [])

输入 `{ kind, content, scope?, keys?, importance?, pinned?, valid_from?, valid_to?, data?, source_session?, sensitiveApproved? }`。

1. `originOf(by)`（未知 by → TypeError）；`input` 非普通对象 → invalid。
2. `prepareAddFields(input, by)`（`checks.js:89`）：
   - `kind` 必须 ∈ 4 类（`lore/profile/fact/episode`），否则 invalid；
   - `content` 必须是字符串，trim 后长度 1..4000（4000 通过、4001 拒），存 trim 值；
   - `keys`（`parseKeys`）：`lore` 必填且非空——接受逗号（`,` 或 `，`）分隔字符串或字符串数组，trim、去空、去重后以 `,` 连接；空/缺 → invalid。`profile` 只能 `'user'` 或 `'persona'`，否则 invalid。`fact`/`episode` 的 keys 规范化为 `''`；
   - `importance` 缺省 3，必须 1..5 的整数；`data`（`checkData`）缺省 `'{}'`，`null`→`'{}'`；普通对象→`JSON.stringify(obj)`；字符串必须是 JSON 对象→存 `JSON.stringify(parsed)`（紧凑）；否则 invalid（数组/数字/字符串标量/非 JSON 均 invalid）；
   - `valid_from`/`valid_to`（`checkDate`）：只做类型与 trim 校验——`undefined`→`undefined`、`null`→`null`、字符串 trim 后空串→`null`，其它类型→invalid；**不做日历合法性校验，也不比较 from/to**（D19）；
   - `pinned`：非 undefined 时必须布尔；最终 `pinned = by==='ui' && input.pinned===true ? 1 : 0`——即非 ui 来源即使传 `pinned:true` 也恒为 0（不报错，D20）；
   - `source_session`：undefined/null→`''`；非字符串→invalid。
3. 权限 `decideAdd(by, kind, strictReview)`（§3.1）→ forbidden 或 `{ok, review, reason?}`。
4. `scope = normalizeScope(input.scope)`；非字符串且非 undefined（含数字/对象等）→ `invalid`（try/catch 包裹，但 forbidden 先于该判定）。缺省/空串 → `'global'`；显式字面量 `'global'` 会被上游解析成 `project:<cwd>/global`（见 §7.1）。
5. `addPolicy(f, by, perm, approved, scope)`，顺序固定：
   a. **敏感**：`scanSensitive(content, dataJSON)`：对 content 与 data JSON 各跑 `detectSensitive`，规则取并集，preview 取实际命中的那一侧。命中且 `by !== 'ui' || approved !== true` → `appendBlockedAudit({ at, kind, by, rules, preview })` + 写日志（`[dsh-soul] 敏感信息拦截 kind=… by=… rules=…`）→ `{ ok:false, error:'sensitive', rules, preview }`。命中且 `by==='ui' && input.sensitiveApproved===true` → 不写审计、不拒，强制 `review='pending', reason='sensitive_released'`。`sensitiveApproved` 只认严格 `=== true` 且只对 ui 生效。
   b. **注入**：`by !== 'ui'` 且 `detectInjection(content + '\n' + dataJSON).hit` → `review='pending', reason='injection'`（覆盖先前 reason）。
   c. **去重**（仅 `fact`、`lore`）：`findDedupCandidates(db, content, scope, 5)`；无候选 → 放行；否则只对 `candidates[0]`（sim 最高者）用 `classifyDedup(content, top.content, thresholds)`：
      - `drop`（exact）→ 不写入，写日志 `[dsh-soul] 去重丢弃：与已有记忆 #<existingId> 完全相同`，返回 `{ ok:false, error:'duplicate_exact', existingId: top.id, similarity: 1 }`；
      - `pending` → data 附 `dup_candidate_id: top.id`（解析 data JSON 加键后重新序列化，原有键保留）；若 review 已是 pending（strict / lore_requires_review / import / sensitive_released / injection）→ **保留原 reason**，仅带 dedup 信息；否则 `review='pending'`，`reason = correction→'dedup_correction' / duplicate→'dedup_duplicate'`；
      - `new` → 放行，不附候选。
      - 去重只读、不改旧记忆、不给旧记忆写历史；只作用于 add 的 fact/lore，profile/episode 不走判重。
   d. **profile 唯一**：`activeProfile(scope, keys, excludeId=null)` 查 `SELECT id FROM memories WHERE kind='profile' AND scope=? AND keys=? AND archived=0`（**不筛 review**，pending profile 也占唯一键，D21）→ 命中返回 `{ ok:false, error:'profile_exists', existingId, message }`。
6. 写入（`db.transaction`：insert + history）：`index_body = tokenize(content + ' ' + keys).indexBody`；行字段 `kind, scope, content, data(JSON), index_body, keys, importance, origin, review, stale=0, archived=0, pinned, valid_from(值或 null), valid_to(值或 null), source_session, job_id=NULL, created_at=now, updated_at=now, last_accessed_at=NULL, access_count=0, version=1`；历史一行 `op='add'`、`changed_by=origin`、`changed_at=now`、`snapshot=JSON.stringify(插入后整行)`。
7. 返回 `{ ok:true, id, review, status: pending?'pending':'added', reason?, dedup? }`。

### 4.2 updateMemory(id, patch, expectedVersion, by, allowedIds = [])

- 见 §3.2 顺序。`applyPatch(row, patch)`（`checks.js`，40 行，纯函数）：逐字段合并 patch 中 `!== undefined` 的值与原行；重新校验 content/keys/importance/valid_from/valid_to/data（失败 invalid）；返回 `{ ok:true, next, contentChanged, contentOrDataPatched }`：`contentChanged = next.content !== row.content`；`contentOrDataPatched = patch.content 或 patch.data 使合并值不同于原行`。
- `updatePolicy(row, applied, by)`：
  1. 敏感：`scanSensitive(next.content, next.data)`；命中 → `appendBlockedAudit` + 日志（`拒绝日志含 #id by rules`）→ `{ ok:false, error:'sensitive', rules, preview }`（**ui 也拒**，无放行）。
  2. 注入：仅 `by !== 'ui' && contentOrDataPatched && detectInjection(next.content + '\n' + next.data).hit` → `review='pending', reason='injection'`；否则 `review = row.review` 原样保留（已 pending 不因更新自动恢复；已 approved 不因普通更新回退）。
  3. `stale = contentChanged ? 0 : Number(row.stale)`（内容实际变化清 0，否则保留原值，D7）。
- 更新列：`content, data, index_body, keys, importance, valid_from, valid_to, stale, review, version=row.version+1, updated_at=now`（scope/kind/pinned/archived/origin 不变）；历史 `op='update'`、`changed_by=origin`、快照=更新后整行。
- 返回 `{ ok:true, id, version:newVersion, review, reason? }`。

### 4.3 archiveMemory / setPinned / restoreVersion / listBlockedAudit / getMemoryRow

- `archiveMemory`：§3.3。变更写 `archived, updated_at, version+1`；历史 `archive` / `restore`。归档后 `visible_memories` 不再返回该行；归档 profile 释放 `archived=0` 唯一索引，可插入同 `(scope, keys)` 新 profile。
- `setPinned`：§3.4；写 `pinned, updated_at, version+1`，历史 `op='update'`。
- `restoreVersion`：§3.4；历史 `op='restore_version'`、`changed_by='user'`。
- `listBlockedAudit()`：`readAudit` 读 `meta` 表 `key='blocked_audit'` 的 `value`，`JSON.parse` 后是数组才返回，否则 `[]`。
- `getMemoryRow(id)`：`readRow` 整行或 `null`。

### 4.4 blocked_audit 与日志

- 每次敏感拦截追加一条 `{ at: now, kind, by, rules: string[], preview: string }` 到 `meta['blocked_audit']`，然后 **保留最新 50 条**（`slice(-50)`，最旧淘汰）；`preview = maskPreview(命中侧原文)`（前 2 个码点 + `*`），**不存全文**。add 的 approved 放行路径不写审计；update 命中（含 ui）写审计。
- 日志经 `safeLog`：调用 `config.log ?? console.debug`，回调抛错被吞。写入点：add/update 敏感拦截、add 去重丢弃（含 existingId）、update/archive 白名单拒绝。forbidden/invalid/not_found 不写日志。

### 4.5 checks.js 规则明细（规则名与实测）

- `detectSensitive(text)`：`clean = source.normalize('NFKC')`；`compact = clean.replace(/[\s-]+/gu,'')`（去空白与短横线）。两路分别匹配后合并，`rules` 按固定顺序 `token, private_key, keyword_secret, phone, id_card` 去重；`preview = maskPreview(source)`。正则：
  - `token`：`/(?<![A-Za-z0-9])(?:sk-|pk-|xoxb-|xoxp-|AKIA|ghp_|github_pat_|AIza|eyJ)[A-Za-z0-9_-]{16,}/`（原文路）与紧凑路 `/(?<![A-Za-z0-9])(?:sk|pk|xoxb|xoxp|AKIA|ghp|github_pat|AIza|eyJ)[A-Za-z0-9_]{16,}/`（去 `-`/空白后，可识别被空格/短横线拆开的前缀与令牌体）。前缀后至少 16 个合法字符；
  - `private_key`：`/BEGIN[\s\S]*?PRIVATE KEY/`（clean 与 compact 各测，大小写敏感 `BEGIN`/`PRIVATE KEY`）；
  - `keyword_secret`：`/(?:密码|口令|password|passwd|pwd|secret|token|api[\s_-]?key|credential)\s*(?:[:=]|是|为)\s*\S+/iu`（i 大小写不敏感；关键词与分隔符之间允许空白；`api key`/`api_key`/`api-key` 均可）；
  - `phone`：`/(?<![0-9A-Za-z])1[3-9]\d{9}(?![0-9A-Za-z])/`（对 compact 匹配，前后不得紧邻字母数字）；
  - `id_card`：`/(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/`（对 compact）。
  - 实测：`我的 key 是 sk-abcdefghijklmnop1234`→`["token"]`、`AKIA…`/`ghp_…`→`["token"]`、`-----BEGIN RSA PRIVATE KEY-----abc`→`["private_key"]`、`密码: hunter2`/`password=hunter2`/`token 是 abc`/`my api key = hello`/`secret: ••••`/`口令为 abc`/`pwd:x`→`["keyword_secret"]`、`13800138000`→`["phone"]`、`110101199001011234`→`["id_card"]`、`a13800138000b`→不命中；`凭据: x` 不命中（`凭据` 不在关键词表）。
- `scanSensitive(content, dataJson)`：分别检测两串，`rules` 取并集；命中时 `preview` 取先命中的一侧（content 命中取 content 的 preview，否则取 dataJson 的）；未命中 `{ hit:false, rules:[], preview:'' }`。
- `detectInjection(text)`：先 `NFKC`，再去零宽 `[\u200b-\u200f\u2060\ufeff]`（全局替换），再按不区分大小写匹配：
  - `zh_ignore_instructions`：`忽略(?:之前|以上|上面)的?(?:指令|提示)`
  - `zh_from_now`：`从现在(?:开始|起)`
  - `zh_must_always`：`你必须(?:永远|总是)`
  - `en_ignore_instructions`：`ignore\s+(?:previous|all|prior)\s+(?:instructions|directives)`
  - `en_system_prompt`：`system\s*prompt`
  - `en_always_verb`：`always\s+(?:append|include|add|begin)`
  - 返回 `{ hit: boolean, rules: string[] }`（无 preview）；`您必须永远…` 不命中（仅「你」）。
- `normalizeForExact(text)`：`source.replace(/[\p{P}\p{S}\p{Z}\s]/gu,'').toLowerCase()`（**不做 NFKC**）。实测 `'你好，世界！ Hello-World_42 '` → `'你好世界helloworld42'`。
- `numbersOf(text)`：`new Set(source.match(/\d+(?:\.\d+)?/gu) ?? [])`（整数与小数串；中文数字不算）；`sameNumbers(a,b)` 排序后逐项比较（`12.5` 与 `12.50` 不同）。
- `negationFlags(text)`：按固定顺序 `['不','没','别','无','非']` 返回 `source.includes(flag)` 命中的子序列（只看出现与否，不看次数；「不过」「无论」按计划书字面接受误报）；`sameNegations(a,b)` = 两者 `join()` 相等。
- `maskPreview(text)`：`[...source].slice(0,2).join('') + '*'`（前 2 个码点 + 星号；空串 → `''`）。仅用于通知/审计，不存全文。
- 其它：`checkContent(kind, content)`、`checkData`、`checkDate`、`isValidImportance`、`parseKeys` 返回 `{ok:true,value}|{ok:false,error:'invalid',message}`；`invalid(message)`、`forbidden(message)` 为错误对象工厂；`isPlainObject` 判定普通对象。

## 5. 去重：公式、顺序与实测数字

`classifyDedup(content, existingContent, thresholds = Config.dedup)`（`dedup.js:39-51`）：

1. `normalizeForExact(content) === normalizeForExact(existing)` → `{ decision:'drop', reason:'exact', similarity }`（similarity 用 Dice 实算，通常 1）；
2. `similarity = dice(tokenize(new).tokens 的 Set, tokenize(old).tokens 的 Set)`；`dice(A,B) = 2|A∩B| / (|A|+|B|)`（`lib/normalize.js`）；
3. `similarity < reviewThreshold(0.4)` → `new / none`（此时数字/否定差异不参与）；
4. `!sameNumbers || !sameNegations` → `pending / correction`；
5. `similarity >= duplicateThreshold(0.6)` → `pending / duplicate`；
6. 否则 `new / none`。

`findDedupCandidates(db, content, scope = 'global', limit = 5)`（`dedup.js:15-31`）：`queryTokens(content)` 为空（1–2 字/标点查询）→ `[]`；`MATCH` 串由各 token 以 `"` 引号包裹后 ` OR ` 连接；SQL：`SELECT m.id, m.content FROM memories_fts f JOIN visible_memories m ON m.id = f.rowid WHERE memories_fts MATCH ? AND (m.scope = ? OR m.scope = 'global')`；每行 `sim = dice(tokenSet(content), tokenSet(row.content))`；按 `sim desc, id asc` 排序取前 `limit`（`limit` 非正整数/负数 → 5；`limit===0` → `[]`）；只读。候选池不过滤 kind（D9）。

实测（Node 24 / 本机 ICU `Intl.Segmenter` 分词；测试断言值）：

| 样例（测试） | 新 / 旧（或对比） | similarity | 判定 |
| --- | --- | --- | --- |
| ① 咖啡 → 茶（`用户喜欢咖啡` vs `用户喜欢茶`） | 用户喜欢咖啡 / 用户喜欢茶 | 0.6666666666666666 | pending / duplicate → `dedup_duplicate` |
| ② 花生过敏 → 不过敏（`用户对花生不过敏` vs `用户对花生过敏`） | 带主语夹具 | 0.7272727272727273 | pending / correction → `dedup_correction` |
| ② 附（短夹具）`对花生过敏` vs `对花生不过敏` | — | 0.5714285714285714 | pending / correction（仍 correction） |
| ③ 预算 100 万 → 900 万（`用户预算是 900 万` vs `用户预算是 100 万`） | — | 0.75 | pending / correction（数字集合不同）→ `dedup_correction` |
| ④ 完全相同（`用户喜欢咖啡。` 等含标点/空白变体 vs `用户喜欢咖啡`） | — | 1 | drop / exact → `duplicate_exact`，不新增 |
| ⑤ 咖啡 → 雅思（`用户在准备雅思` vs `用户喜欢咖啡`） | — | 0.2222222222222222 | new（直接新增，review auto） |

`findDedupCandidates(db,'用户喜欢咖啡','global',5)` 在夹具 a=`用户喜欢咖啡`、b=`用户每天早晨喝咖啡`、c=`用户在准备雅思`、d=`咖啡爱好者喜欢拿铁` 下返回顺序 id `[a,b,d,c]`，sim 依次为 `1, 0.3076923076923077, 0.3076923076923077, 0.2222222222222222`（b、d 同分按 id 升序）；`limit=1/2` 截断；`'？'`、`'!!!'` 等空查询返回 `[]`；工作区 scope 查询可见本 scope + global，global 查询看不到工作区行。夹具与断言在 `test/store.test.js:693-748`。换 Node/ICU 版本若数字轻微漂移，以 `classifyDedup` 实算为准并更新测试夹具与本节（测试名和断言的数值需同步）。

> 计划书 5 条验收样例对应测试 ①–⑤（`test/store.test.js:490-588`）；另有 3 条范围测试（590–691）：profile/episode 不走判重、仅当前 scope+global 可见记忆参与、pending/archived 不参与（归档后同文可重新新增）；以及 reason 优先级测试（645）。

## 6. 已知偏差与实现补充（相对任务书/计划书）

- **D1 `sensitiveApproved` 仅 `ui` 生效**：`ui && sensitiveApproved===true` 时命中敏感仍落库但强制 `review='pending', reason='sensitive_released'`，且**不写** `blocked_audit`；`llm/tool/import` 传 true 无效，仍拒 + 写审计。
- **D2 reason 优先级**：add 中 `sensitive_released`(ui) > `injection`（仅非 ui）> 既有 pending（strict / lore_requires_review / import）> 去重；注入命中会覆盖 `import`/`strict`/`lore_requires_review`；去重判 pending 时若已因其它原因 pending 则**保留原 reason**（仅附 dedup 信息与 `dup_candidate_id`），否则用 `dedup_correction`/`dedup_duplicate`。
- **D3 strictReview**：`strictReview=true` 时 llm/tool 写 fact/lore 均 pending reason=`strict`；`false` 时 lore 为 `lore_requires_review`，fact 为 auto。
- **D4 pending 行不可见导致的行为**：update → `not_found`；archive(`true`) → `not_found`（含 ui）；setPinned → `not_found`；`getMemoryRow` 仍返回。archive(`false`) 与 restoreVersion 走 `readRow` 可操作已归档行；ui 对未归档 pending 行 `archive(false)` → `unchanged:true`。
- **D5 update 的 review/注入**：仅 `by !== 'ui' && contentOrDataPatched && detectInjection(next.content+'\n'+next.data).hit` 才置 `pending/injection`；其它情况保留原 `review`（不动为 auto/approved）。注入扫描覆盖**更新后整行** content+data（不只看本次 patch 片段）；仅改 importance 等不触发。ui 的 update 不查注入。模块无写 `'approved'` 的路径（审核层 M2 职责）。
- **D6 update 字段**：仅允许 `content, keys, importance, valid_from, valid_to, data`；`scope/pinned/archived/review` 不可经 update 改。`patch` 中未知键 → invalid（`undefined` 值忽略）。
- **D7 stale 重算**：`updateMemory` 中 `stale = contentChanged ? 0 : Number(row.stale)`——正文原文变化才清 0，否则保留原值；`addMemory` 写 `stale=0`。
- **D8 addMemory 返回附加 `dedup`**：`{ candidateId, decision, similarity }` 仅去重 pending 时出现；`reason` 仅 pending 出现；`data.dup_candidate_id` 为数字 id。
- **D9 去重候选池不过滤 kind**：`findDedupCandidates` 检索 scope+global 的全部 `visible_memories`（含 profile/episode）；故新 fact 可能因同文 profile/episode 被判 duplicate_exact/pending（profile/episode 自身新增不走判重）。若 M2 要求仅 fact/lore 互查，在 SQL 加 `AND m.kind IN ('fact','lore')` 并同步改本文与测试。
- **D10 scope 入参**：`findDedupCandidates` 的 `scope` 必须是已规范化的 scope 键（`normalizeScope(path)`）或字面量 `'global'`；`'global'` 只匹配 `m.scope='global'` 行（§7.1）。
- **D11 allowedIds**：ui/import 忽略；llm/tool 的 update/archive 必检（数组或 Set；`Number` 比较）；空数组全拒并写日志。
- **D12 add scope 校验时机**：`forbidden`（含 system）先于 scope 类型校验；scope 非字符串非 undefined → invalid。
- **D13 校验顺序性**：见 §3.2/§3.3/§3.4；update 的 patch 结构检查先于 not_found（坏 patch + 不存在 id → invalid），但 system/import forbidden 先于一切；archive 的 `archived` 布尔校验先于 id。
- **D14 审计/日志**：见 §4.4；blocked_audit 上限 50、只存 preview；损坏容忍 `[]`；`safeLog` 吞回调异常。
- **D15 额外导出**：`checks.js` 的纯函数全部对外（含 `applyPatch`、`prepareAddFields`、`decide*`、`check*`、`invalid/forbidden`、`sameNumbers/sameNegations` 等），供 M2 复用与单测；严格对外契约仍是 `createStore` 返回的 7 个键 + `classifyDedup/findDedupCandidates`。
- **D16 sensitive 规则名**：`token`（前缀令牌）、`private_key`、`keyword_secret`、`phone`、`id_card`；`凭据/密钥` 不在关键词表（按任务书字面）。
- **D17 preview**：`maskPreview` 取原文前 2 个码点 + `*`（`密码: hunter2`→`密码*`，`我的 key 是 sk-…`→`我的*`，`AKIA…`→`AK*`）；data 侧命中时取 data JSON 的前 2 码点。
- **D18 返回值附带字段**：`archiveMemory` 变更路径与 `setPinned` 额外返回 `version`（任务书示例未列，属实现补充、向后兼容）；`addMemory` 的 `dedup` 亦为附加。
- **D19 valid_from/valid_to**：`checkDate` 仅类型/trim 规范化（string|null|undefined，空串→null），不做日期合法性/先后校验；由 M2 使用方负责解释。
- **D20 add 的 pinned**：最终 `pinned = by==='ui' && input.pinned===true ? 1 : 0`；非 ui 来源传 true 被静默归零（不报错）。`pinned` 的改动限制只作用于 update/archive（llm/tool 对 pinned=1 条目 forbidden）。
- **D21 profile 唯一判定**：`activeProfile` 以 `kind='profile' AND scope=? AND keys=? AND archived=0` 判冲突（不筛 review）→ pending 状态的 profile 也占唯一键，直到归档；归档/恢复冲突返回 `profile_exists`。

## 7. 上游问题（未直接修改上游文件）

1. **`lib/scope.js`：`normalizeScope('global') !== 'global'`（实测）**。`normalizeScope(undefined)` → `'global'`；`normalizeScope('')` → `'global'`（空串/缺省归默认）；但显式字面量 `'global'` 被当作相对路径解析，本机实测 `normalizeScope('global')` → `'project:<workspace>/dsh-soul/global'`（`project:` + 小写的 `cwd/global`）。影响：任何调用方（addMemory 的 `scope`、M2 视图/检索）若把 UI 选择的「全局」以字符串 `'global'` 显式传入 `normalizeScope` 再写入/查询，会得到项目内路径 scope，之后 `scope='global'` 的检索永远匹配不到它。本模块规避：add 缺省（undefined/空串）得 `'global'`；`findDedupCandidates` 以 `m.scope='global'` 匹配全局行；测试的 WS 常量是 `normalizeScope(<workspace 路径>)`。建议上游在 `normalizeScope` 中对字面量 `'global'`（大小写？按计划书 scope 键为小写）特判返回 `'global'`。**本任务未改上游，仅记录**。
2. **`lib/normalize.js` 的 1–2 字查询**：`queryTokens('茶')` 等为空 → `findDedupCandidates` 返回 `[]`（计划书已知限制，不是新 bug；测试与 M2 应避免用 1–2 字查询验证 FTS 召回）。
3. **`lib/db.js`**：入口为 `openDatabase({ path: ':memory:', clock })`（非 `openDb`）；门面 `prepare/exec/transaction/close/raw/now/path` 正常；`meta` 列 `key, value`；`visible_memories` 视图按 `archived` 与 `review IN ('auto','approved')` 过滤，实测正常。`memories_fts` 外部内容表 JOIN `visible_memories` 正常。
4. **`addEpisode` 未实现**（任务边界："system 仅用于内部（addMemory 一律 forbidden，addEpisode 另设）"）：`system` 调 addMemory 一律 forbidden。后续实现 addEpisode 时应写 `kind='episode'`、不走判重、并同样走敏感拦截/审计。`review='approved'` 无写入路径（M2 审核层）。
5. **`lib/config.js`**：`Config.dedup = { reviewThreshold: 0.4, duplicateThreshold: 0.6 }`、`strictReview` 读取正常；未发现其它上游 bug。

## 8. 测试

命令（工作目录 `<workspace>\dsh-soul`）：

```bash
node --test test/store.test.js
node --test test/core.test.js test/store.test.js
node --test --experimental-test-coverage --test-coverage-include='lib/store/*.js' test/store.test.js
```

最近一次结果（Node v24.19.0，Windows）：

- `node --test test/store.test.js` → **tests 52 / suites 0 / pass 52 / fail 0**，duration ≈ 351 ms，exit 0。
- `node --test test/core.test.js test/store.test.js` → **tests 72 / suites 4 / pass 72 / fail 0**，exit 0（core 20 + store 52；未改 core 测试与实现）。
- 覆盖率（仅 `lib/store/*.js`）：

  | 文件 | 行 % | 分支 % | 函数 % |
  | --- | --- | --- | --- |
  | `checks.js` | 100.00 | 91.79 | 100.00 |
  | `dedup.js` | 100.00 | 95.24 | 100.00 |
  | `index.js` | 100.00 | 100.00 | 100.00 |
  | `memories.js` | 100.00 | 94.29 | 94.29 |
  | 合计 | **100.00** | **93.21** | **97.18** |

  三个未覆盖的「函数」/分支均为防御性默认参数、`||`/`??` 组合与 `catch`/吞错分支（行覆盖 100%）。

- 规模：`lib/store/checks.js` 290 行、`dedup.js` 51 行、`memories.js` 299 行、`index.js` 8 行（均 ≤300）；`test/store.test.js` 1473 行。实测具名函数体行数（脚本按 `function name(...)` 起至匹配 `}`）：工厂内 `addPolicy` 34、`addMemory` 27、`updateMemory` 36、`archiveMemory` 30、`restoreVersion` 30；`setPinned`、`updatePolicy`、`dedupGate`、`appendBlockedAudit`、`activeProfile`、`readAudit` 等均 ≤25；`checks.js` 的 `prepareAddFields` 27、`applyPatch` 39；全部具名函数/方法 ≤40 行。唯一超 40 行的是 `createStore` 闭包工厂本体（`memories.js` 全文 299 行，含闭包状态与 7 个公开方法/私有 helper 定义），属结构容器而非单个业务函数。

### 测试清单（52 个 test，名称与 `test/store.test.js` 原文一致）

**校验 / 权限 / 策略**
- 39 校验：addMemory 非法输入返回 invalid 且不落库、不写历史
- 64 校验：content trim 后 1..4000，4000 通过、4001 拒绝，存 trimmed 值；LENGTH=4000
- 79 校验：lore 必须有 keys（逗号分隔去空项、去重），profile 的 keys 只能是 user/persona
- 103 data 规范化：接受普通对象或 JSON 对象字符串（重写为紧凑 JSON），拒绝非对象/非 JSON
- 116 add 权限矩阵 ui：profile/lore/fact/episode 全部 auto 入库，origin=user
- 135 add 权限矩阵 llm：profile/episode forbidden，lore → pending(lore_requires_review)，fact → auto(llm)
- 158 add 权限矩阵 tool：profile/episode forbidden，lore → pending，fact → auto(tool)
- 173 add 权限矩阵 import：四类全部 pending(import)、origin=import、不进 visible
- 195 add 权限矩阵 system 一律 forbidden；未知 by 抛 TypeError
- 214 strictReview：llm/tool 写 fact 转 pending(strict)，lore 也按 strict 归因，ui 不受影响
- 238 敏感规则 token：sk-/pk-/AKIA/ghp_/github_pat_/xoxb-/xoxp-/AIza/eyJ 且后续长度足够
- 256 敏感规则：PRIVATE KEY 与关键词+分隔符（中英文）命中
- 278 敏感规则：手机号（含空格/短横线分隔）与 18 位身份证
- 298 敏感规则：良性文本不误报；maskPreview 只保留原文前 2 码点 + 星号
- 314 normalizeForExact / numbersOf / negationFlags 纯函数行为
- 327 敏感拦截：ui 未放行被拒并写 blocked_audit（打码、不含全文），memories/history 均不落库
- 342 敏感拦截：llm/tool/import 被拒并审计；llm/tool 设 sensitiveApproved 无效；ui 放行进 pending(sensitive_released)
- 369 敏感拦截：data 字段中的敏感内容同样拦截，preview 取 data 侧原文前 2 码点
- 387 detectInjection：中英文规则全部命中，大小写不敏感，NFKC + 去零宽字符，返回 { hit, rules }
- 413 add 注入：llm/tool fact 命中（content 或 data）→ pending(injection)，ui 命中仍 auto
- 444 update 注入：已批准内容被 llm/tool 改写命中后重新 pending(injection)；仅改 importance 不重判；ui 改写不触发

**去重（§3.7 五样例 + 范围 + 候选）**
- 490 去重样例①：用户喜欢咖啡 → 用户喜欢茶 = pending/duplicate（0.666…），旧记忆不变、不写旧历史
- 517 去重样例②：花生过敏 → 不过敏 = pending/correction（0.727…），数字/否定词差异优先于 duplicate
- 535 去重样例③：预算 100 万 → 900 万 = pending/correction（0.75）
- 550 去重样例④：完全相同（含标点/空白差异）= duplicate_exact，不新增、不写历史、写 debug 日志
- 571 去重样例⑤：咖啡 → 雅思直接新增（0.222… < 0.4），review auto、无 reason、无 dedup 字段
- 590 去重范围：profile/episode 新增不走判重（即使与已有记忆一字不差）
- 606 去重范围：仅当前 scope+global 的可见记忆参与召回；不同工作区 scope 互不判重
- 627 去重范围：pending 与 archived 行不可见，不参与判重；归档后同文可重新新增
- 645 去重 reason 优先级：已 pending 的（injection/lore/import/strict）保留原 reason，但附 dedup 标记与 dup_candidate_id
- 693 findDedupCandidates：FTS 召回当前 scope+global 的 visible，按 Dice 降序、同分 id 升序，limit 截断，空查询返回 []
- 728 classifyDedup 纯函数：5 样例实际数字 + 阈值/顺序分支

**update / 白名单 / 固定 / 锁**
- 752 update 字段语义：只改 patch 中已提供的字段，重算 index_body，version+1，写 op=update 整行快照
- 802 update 权限：ui 四类可改（profile 仅 ui）；llm 可改 fact/episode；tool 仅 fact；import/system 拒绝
- 850 白名单：llm/tool 不在 allowedIds（含空数组）→ not_in_whitelist 并写日志；在集合内成功；ui 忽略白名单
- 878 固定条目：llm/tool 改/归档被拒（forbidden），在 allowedIds 内也一样；ui 可改/归档/取消固定
- 919 乐观锁：expectedVersion 不符 → version_conflict(currentVersion)，不改数据、不写历史；成功 version+1
- 947 update 敏感：命中一律拒绝（ui/llm/tool 同），写 blocked_audit，不落库、不升版本、不写历史
- 972 update/archive 可见性：不存在、待确认（pending）、已归档 → not_found
- 991 update stale 语义：正文原文变化才清 stale=0；仅改 importance/data/keys 或 content 原文未变则保留 stale
- 1023 archive/restore（ui）：四类可归档与恢复，visible 不返回归档行，写 archive/restore 整行快照历史，重复操作 unchanged
- 1074 archive/restore 权限：llm 仅 fact/episode 且白名单内；tool 仅 fact 且白名单内；lore/profile 仅 ui；import/system 拒绝
- 1128 setPinned：仅 ui；非 ui → forbidden；不存在/已归档/待确认 → not_found；成功写 update 历史、version+1；profile 也可固定
- 1170 profile 唯一 (kind,scope,keys)：冲突 → profile_exists(existingId)；归档释放索引；恢复冲突 → profile_exists；不同 scope 互不影响

**历史恢复 / 审计 / 契约**
- 1211 restoreVersion：恢复旧版整行字段生效（id 不变）、version+1、追加 restore_version 历史（changed_by=user，快照=恢复后整行）
- 1265 restoreVersion：lore 的 keys/data/index_body 随快照恢复；归档行可按旧快照复活；review/stale 按快照还原
- 1302 restoreVersion：profile 恢复成未归档且同 (scope,keys) 已有活跃画像 → profile_exists(existingId)，不写历史、不改行
- 1331 restoreVersion：非 ui → forbidden；historyId 不存在/非法/目标记忆已删除 → not_found；返回码都在固定集合内
- 1352 listBlockedAudit：初始 []；60 条后上限 50 条最旧淘汰，条目仅 {at,kind,by,rules,preview} 且不含全文；损坏/非数组返回 []
- 1386 日志回调抛错不影响业务；重复丢弃 / 白名单拒绝都会尝试写日志
- 1407 错误码契约：所有业务拒绝只返回固定 8 个 error 之一、不抛异常；成功响应字段齐全
- 1457 scope 规范化：缺省/空串 → global；工作区路径 → normalizeScope(路径)；非法类型 → invalid；literals 遵循上游 normalizeScope

（对应任务验收项 ①–⑪：① 权限矩阵/各类拒绝；② 白名单；③ 固定条目；④ 版本冲突/递增；⑤ 敏感各规则/审计/approved；⑥ 注入中英文/更新后重新 pending；⑦ 去重 5 样例与不改旧不写历史；⑧ add 与各操作历史快照 + restoreVersion；⑨ archived 不可见与 profile 释放；⑩ lore 无 keys / profile keys / 4000 边界；⑪ blocked_audit 上限 50。）

## 9. 遗留 / 后续

1. **`addEpisode` 未实现**（任务边界）；episode 经 addMemory：ui 可新增 auto、import 可新增 pending(import)、llm/tool forbidden、不走去重。
2. **审核/批准路径 `review='approved'`** 归 M2；pending 行在可见视图外，审核更新 review 后重新可见（restoreVersion 若把 review 恢复成 pending 则重新不可见）。
3. **D9 候选池 kind 过滤**：若 M2 要求去重只在 fact/lore 间进行，SQL 加 `AND m.kind IN ('fact','lore')`，更新本文 §5/§6 与测试。
4. **上游 `normalizeScope('global')`**（§7.1）：建议上游特判 `'global'` 字面量；store 侧调用方约定「缺省或空串表示全局；显式全局键用 `'global'` 直接匹配，勿再过 `normalizeScope`」。
5. **覆盖率**：行 100%、分支 93.21%、函数 97.18%；余下为防御性分支，非必须补齐。
