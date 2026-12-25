# M5 管理台 Host 侧契约（lib/admin.js + lib/http.js）

> 范围：M5 管理页的 Host 服务层（数据视图 + 写入动作 + 本机 HTTP 路由）。
> 不涉及：`index.js` 接线、`client.js`/`lib/client/*` 前端、`lib/store/*` 现有实现（本次未改动任何 store 文件）。
> 代码：`lib/admin.js`（874 行）、`lib/http.js`（343 行）；测试：`test/admin.test.js`（15 项）、`test/http.test.js`（10 项）。

---

## 1. 模块导出

### `lib/admin.js`

| 导出 | 说明 |
|---|---|
| `createAdminApi(deps)` | 创建管理台 API 对象（默认导出同此）。 |
| `ADMIN_TABS` | `['profile','lore','fact','episode','raw','pending','blocked']`（冻结） |
| `ADMIN_KINDS` | `['profile','lore','fact','episode']`（冻结；不含 raw） |
| `ADMIN_STATUSES` | `['active','archived','all','stale']`（冻结） |

`createAdminApi({ store, config, llm?, runtime?, now?, activeSessionIds? })`

- `store`（必填）：`createSoulStore()` 返回值，内部用 `store.db.prepare/transaction` 做只读查询与审批/原话的直连 SQL。
- `config`：可选；缺省回退 `runtime?.config ?? store.config ?? {}`（只读 `capture.strictReview`）。
- `llm`：可选；有 `llm.status()` 时把 `{provider, configured, model, reason}` 放进 `stats.capture`（前端据此显示「提炼/捕获是否就绪」），没有则 `stats.capture = null`。
- `runtime`：可选，提供 `runtime.config` 兜底。
- `now`：可选，返回 `Date | number | ISO 字符串`，单测注入固定时间；缺省 `Date.now()`。
- `activeSessionIds`：可选，`Iterable<string>`（数组/Set）或同步函数 `() => Iterable<string>`；只有它存在时 `syncDeletedRaw()` 才工作，否则明确返回 `active_sessions_unavailable`（不猜）。
- 缺 `store` 或缺 `store.db.prepare/transaction` 或缺必要 store 方法（`addMemory/updateMemory/archiveMemory/setPinned/restoreVersion/getMemoryRow/listBlockedAudit/markStale/exportAll/importAll/listCaptureSessions`）会抛 `TypeError`（这是装配错误，不是请求错误）。

返回值是一个 **冻结** 的对象，方法都做了异常兜底：**任何方法都不向调用方抛异常**，统一返回 `{ ok: true, ... }` 或 `{ ok: false, error, message, ... }`。

### `lib/http.js`

| 导出 | 说明 |
|---|---|
| `PANEL_PATH` | `/api/dsh-soul/panel` |
| `ACTION_PATH` | `/api/dsh-soul/action` |
| `NORMAL_BODY_LIMIT` / `LARGE_BODY_LIMIT` | `64 KiB` / `4 MiB` |
| `ADMIN_ACTIONS` | 白名单动作名数组（冻结，20 个，见 §5） |
| `createAdminHandler(api, { allowedOrigins?, log? })` | 返回 Node 风格 `async (req, res) => void` |
| `registerAdminRoutes(ctx, { api, allowedOrigins?, log?, handler? })` | 把两个精确路由挂到 DSH `webServer`；返回 disposer-safe 句柄（默认导出同此） |
| `isLoopbackRemote / isLoopbackHost / isAllowedOrigin` | 纯函数，便于单测/复用 |

---

## 2. 通用约定

- **结果**：成功 `{ ok: true, ... }`；失败 `{ ok: false, error, message, ... }`。
- **错误码 → HTTP**（`lib/http.js` `statusOf`）：`ok:true` → 200；`error==='not_found'` → 404；`error==='internal'` → 500；其余业务错误（`invalid / forbidden / version_conflict / profile_exists / duplicate_exact / not_pending / not_in_whitelist / sensitive / active_sessions_unavailable / content_unavailable / unsupported_schema`）→ 400，响应体原样透传。
- **写身份**：`update / archive / unarchive / pin / add / approve / reject / restoreVersion / releaseBlocked` 一律 `by='ui'`，HTTP 层不接受客户端传 `by`（白名单丢弃）。审批/归档写 `memory_history.changed_by='user'`（沿用 store 的 ui→user 映射）。
- **id 参数**：接受数字或纯数字字符串；非法一律 `not_found`（不区分「不存在」与「格式错」，避免探测）。
- **乐观锁**：`update` 必带 `expectedVersion`（整数，可为数字字符串）；不匹配返回 `{ok:false,error:'version_conflict',currentVersion,message}`。
- **脱敏**：列表/详情不返回 `index_body`、`access_*` 除 `access_count` 外的内部字段；`blocked` 只返回审计里的掩码 `preview`，**永不返回原文**。

---

## 3. API 方法签名与返回

| 方法 | 参数 | 成功返回（除 `ok:true` 外） |
|---|---|---|
| `snapshot(p)` | `{tab?, kind?, scope?, query?, status?, session?, page?, pageSize?, includeArchived?}` | `generatedAt, tab, status, filters, stats, tabs, items, total, page, pages, pageSize, raw`；`tab==='raw'` 额外 `sessions` |
| `detail(id)` | id | `memory`（§4）, `history:[{id,op,changed_by,changed_at,snapshot}]`（快照为对象；解析失败给 `snapshot:null,snapshotError`）。含 pending/archived/rejected 行 |
| `update(id, patch, expectedVersion)` | `patch` 仅 `content/keys/importance/valid_from/valid_to/data` | `{id, version, review, reason?}`（store 原样）；对 pending/archived 行 → `not_found` |
| `archive(id)` | id | `{id, archived:true, version?, unchanged?}`（store 原样）；profile 同 (scope,keys) 冲突 → `profile_exists{existingId}` |
| `unarchive(id)` | id | 同上 `archived:false` |
| `pin(id, pinned)` | `pinned: boolean`（也接受 `1/0/'true'/'false'`） | `{id, pinned, version?}`（store 原样） |
| `add(input)` | `kind/scope/content/data/keys/importance/pinned/source_session/valid_from/valid_to/sensitiveApproved` | `{id, review, status}`（`pending` 或 `added`）。UI 新增命中敏感规则时必须显式 `sensitiveApproved:true`，否则 `{ok:false,error:'sensitive',rules,preview}`；approve 前该行对模型不可见 |
| `approve(id)` | id | `{id, review:'approved', version, updated_at, visible:true}`；非 pending → `not_pending{review}`；profile 冲突 → `profile_exists{existingId}`（不覆盖） |
| `reject(id)` | id | `{id, review:'rejected', version, updated_at}`；rejected 行对 `visible_memories`（模型检索）不可见，仍可在详情/历史中看到 |
| `approveMany(ids)` / `rejectMany(ids)` | 数组，≤500，自动去重 | `{requested, processed, approved\|rejected, failed, results:[{id, ok, review, version} \| {id, ok:false, error, message, existingId?}]}`；部分成功；非数组/超长 → `invalid` |
| `restoreVersion(id, historyId)` | 必须属于该记忆 | `{id, version}`（store 原样）；历史不存在 → `not_found`；不属于 → `invalid` |
| `markStale()` | — | store `markStale` 结果原样（`{ok, stale? ...}`） |
| `archiveStale()` | — | `{stale, archived, skippedPinned, failed, failures:[{id,error,message}]}`；置顶行跳过；写 `by='ui'` |
| `rawSessions()` | — | `{total, sessions:[{sessionId, messages, deleted, total, firstMsgIndex, lastMsgIndex, lastAt, jobs:{pending,running,done,failed,dropped}}], summary:{sessions,activeMessages,deletedMessages}}` |
| `clearRaw(sessionId?)` | 省略/`null`/`''` = 整个原话归档；字符串 = 单个会话；其它类型 → `invalid` | `{cleared, sessionId:null\|string, scope:'session'\|'all'}`；软删 `deleted=1`（FTS 触发器同步）；只统计本次从 0→1 的行 |
| `purgeDeletedRaw()` | — | `{purged, summary}` 物理删除 `deleted=1` 的行（不可恢复） |
| `syncDeletedRaw()` | — | `{marked, sessions:[...]}`；把 `deleted=0` 但不在 `activeSessionIds` 中的会话标记 `deleted=1`；无 `activeSessionIds` → `active_sessions_unavailable` |
| `exportData({includeSensitive}?)` | `includeSensitive:true` 才导出未脱敏的敏感内容；默认 false 脱敏 | `{data, filename:'dsh-soul-export-<UTC时间戳>.json', includeSensitive, counts:{memories, raw, sensitiveHits, redacted}}`；`data` 是 `store.exportAll` 的完整 payload（`schemaVersion`、`memories`、`raw` 等） |
| `importData(payload\|jsonString)` | payload 对象或 JSON 字符串 | 透传 `store.importAll(p,{by:'import'})`：`{added, skipped, pending, invalid, errors?, raw:{added,updated,skipped,invalid}}`；导入行一律 `origin='import', review='pending'`；`data.memories` 重复/坏 schema → `unsupported_schema` 等 |
| `releaseBlocked(index, content, kind?, keys?)` | 见 §7 | 同 `add` 的 `{id, review}` + `{released:true, auditRemoved}`；无 `content` → `content_unavailable` |

> `snapshot` 参数语义：`tab` 缺省 `'profile'`，只接受 `ADMIN_TABS`；`status` 缺省 `'active'`，只接受 `ADMIN_STATUSES`；`kind` 在「待确认」页用于按类型过滤，在其它 tab 被忽略；`scope` 为 `'all'` 或 `global` / `project:<路径>`；`query` 为子串匹配（对 content/keys）；`includeArchived:true` 时 active 视图并入已归档；`pageSize` 缺省 50、上限 200；页码越界自动收敛到合法范围；非法参数返回 `{ok:false,error:'invalid'}`。

`tabs` 固定 7 项，顺序与标签：

```json
[{"key":"profile","label":"画像","count":0},{"key":"lore","label":"世界书","count":0},
 {"key":"fact","label":"事实","count":1},{"key":"episode","label":"摘要","count":0},
 {"key":"raw","label":"原话","count":0},{"key":"pending","label":"待确认","count":0},
 {"key":"blocked","label":"已拦截","count":1}]
```

`count`：画像/世界书/事实/摘要 = 该 kind 且 `review IN ('auto','approved') AND archived=0`；原话 = 未删除条数；待确认 = `review='pending'`；已拦截 = 审计条数。

---

## 4. snapshot JSON 形状（实测输出，节选）

```json
{
  "ok": true,
  "generatedAt": "2026-12-25T02:00:00.000Z",
  "tab": "fact",
  "status": "active",
  "filters": {"tab":"fact","kind":"fact","scope":"all","query":"","status":"active","session":null,"includeArchived":false,"page":1,"pageSize":50},
  "stats": {
    "counts": {"profile":0,"lore":0,"fact":1,"episode":0,"raw":0},
    "pending": 0, "blocked": 1, "stale": 0, "archived": 0,
    "dbSizeBytes": null, "dbPath": ":memory:",
    "capture": null,
    "jobs24h": {"done":0,"failed":0,"dropped":0,"pending":0,"running":0},
    "queue":   {"done":0,"failed":0,"dropped":0,"pending":0,"running":0},
    "strictReview": false,
    "generatedAt": "2026-12-25T02:00:00.000Z"
  },
  "tabs": [ {"key":"profile","label":"画像","count":0}, "…共 7 项" ],
  "items": [
    {
      "id": 1, "kind": "fact", "scope": "global",
      "content": "用户喜欢喝乌龙茶",
      "data": {}, "keys": "", "importance": 4,
      "origin": "tool", "review": "auto",
      "reason": null, "dedupCandidateId": null,
      "archived": false, "pinned": false, "stale": false,
      "valid_from": null, "valid_to": null,
      "source_session": "",
      "created_at": "2026-12-25T02:00:00.000Z",
      "updated_at": "2026-12-25T02:00:00.000Z",
      "last_accessed_at": null, "access_count": 0, "version": 1
    }
  ],
  "total": 1, "page": 1, "pages": 1, "pageSize": 50,
  "raw": {"sessions":0,"activeMessages":0,"deletedMessages":0}
}
```

- `stats.counts.raw` = 未删除原话条数；`stats.archived` = 已归档的 auto/approved 行数；`stats.stale` = 活跃且 stale 的行数；`stats.jobs24h` 是 `jobs.updated_at >= 现在-24h` 按状态分组（jobs 表缺失/为空时全 0，不抛错）；`stats.queue` 是全量任务状态。
- `stats.dbSizeBytes`：从数据库文件 `stat` 得到；`:memory:` 库为 `null`（测试/内存库），`stats.dbPath` 是库路径字符串或 `null`。管理页显示数据库体积时，`null` 要显示「—」而不是 0。
- `stats.capture`：`createAdminApi` 未传 `llm` 时为 `null`；传了为 `{provider, configured, model, reason}`。
- `stats.strictReview`：`config.capture.strictReview === true`。
- `items` 按 tab 的形态不同：
  - 记忆类（profile/lore/fact/episode/pending）：上面这种 `item`；
  - `raw`：`{id, session, msg_index, role, text, preview, deleted, created_at, updated_at}`；
  - `blocked`：`{index, at, kind, by, rules, preview}`（**只有掩码 preview**，`index` 即当前审计数组下标，页面刷新后会变）。
- `reason` 推导：优先 `data.reason`（字符串）；否则 pending 行若命中敏感规则 → `'sensitive_released'`、命中注入特征 → `'injection'`；其余 `null`。`dedupCandidateId` 仅在 `data.dup_candidate` 存在时给出，用于「疑似重复」提示；store 没有独立的 reason 列，这就是全部来源。
- `detail(id)` 的 `memory` 与 `items[i]` 同形；`history` 每条 `{id, op, changed_by, changed_at, snapshot}`，`snapshot` 是完整行对象的解析结果（`kind, scope, content, data, keys, importance, review, version, stale, archived, pinned, valid_from, valid_to, updated_at`）。按历史 id 倒序（最新在前）。

---

## 5. HTTP 层

### 5.1 路由（精确匹配，`kind:'exact'`）

| 方法与路径 | 说明 |
|---|---|
| `GET /api/dsh-soul/panel` | 查询参数 `tab,kind,scope,query,status,session,page,pageSize,includeArchived`；带 `id` 时走 `detail(id)`（返回 `{ok,memory,history}`）。成功 200 = `snapshot` JSON。 |
| `POST /api/dsh-soul/action` | 请求体 `{ "action": "<白名单名>", ...参数 }`；成功 200 = 对应 API 结果。 |

- 其它方法（含 HEAD、PUT、DELETE、PATCH）→ `405 {ok:false,error:'method_not_allowed',message}` + `Allow: GET`（panel）/ `Allow: POST`（action）。
- 其它路径 → `404 not_found`。URL 解析失败 → 400 `bad_request`。

### 5.2 注册（`registerAdminRoutes`）

```js
// index.js 接线（不属于本模块写入范围，示意）
const api = createAdminApi({ store, config, llm, activeSessionIds: () => runtime.listActiveSessionIds() });
const routes = registerAdminRoutes(ctx, { api, log });   // 幂等；返回 { paths, handler, mounted, dispose() }
ctx.on('dispose', () => routes.dispose());               // 若宿主没有自动释放
```

- 若 `ctx.get('webServer')` 已就绪：立即 `webServer.register({kind:'exact', path, handler})` 两次（**不传 `auth`**，沿用 DSH 路由默认认证；绝不 `auth:'anonymous'`）。
- 否则走 `ctx.inject(['webServer'], c => mount(c))`（dsh-video-read 同款模式），等 webServer 出现再注册；`dispose()` 会撤销注入并调用所有 register 返回的 disposer（幂等）。
- 若宿主提供 `ctx.effect`，会自动登记清理函数。
- 单个路由注册抛错会被 `log` 记录并继续注册另一个，不阻断插件启动；`deps.api` 缺失则抛 `TypeError`（装配错误，启动期暴露）。
- 返回句柄：`{ paths: ['/api/dsh-soul/panel','/api/dsh-soul/action'], handler, get mounted(), dispose() }`。

### 5.3 请求校验顺序与状态码

1. `api` 无效 → 500 `internal`。
2. `remoteAddress` 必须是 `127.0.0.1` / `::1` / `::ffff:127.0.0.1`，否则 403 `forbidden`。
3. `Host` 必须是 `localhost` / `127.0.0.1` / `[::1]`（可带端口），否则 403 `forbidden`（防 DNS rebinding）。
4. 路径必须是两条精确路由之一，否则 404。
5. 带 `Origin` 的请求必须与 `Host` 同源（协议 http/https，端口敏感），或显式在 `allowedOrigins` 白名单内；`Origin: null` 一律 403。GET 不带 Origin 直接放行；POST 也允许不带 Origin（同源工具客户端），带则必须同源。
6. 方法：panel 只 `GET`，action 只 `POST`；否则 405 + `Allow`。
7. POST 的 `Content-Type` 必须是 `application/json`（允许 `; charset=utf-8` 参数），否则 415 `unsupported_media_type`。
8. 请求体：`Content-Length` > 4 MiB → 413 `body_too_large`；流式读取上限 4 MiB（超过 → 413）；JSON 解析失败 → 400 `bad_json`；不是普通对象 → 400 `invalid_body`。
9. `action` 必须命中白名单且为字符串，否则 400 `unknown_action`（`constructor`/`__proto__`/`toString` 等原型属性也会被拒）。
10. 非 `export`/`import` 的动作，序列化后 > 64 KiB → 413 `body_too_large`。
11. 执行动作：经 try/catch；返回非对象或 `ok!==true` → 500 `internal`。`ok:true` → 200；`not_found` → 404；`internal` → 500；其余 → 400。
12. 响应头：`Content-Type: application/json; charset=utf-8`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`Content-Length`。任何分支都**只写一次**；提前拒绝前会 `req.resume()` 排干请求体，避免 keep-alive 残留污染下一个请求。

> 安全决策：DSH 路由默认认证是第一道闸（公网/远程调用方拿不到 DSH 的认证态），handler 内的回环/Host/Origin 校验是第二道（防本机浏览器上的跨站请求与 DNS rebinding）。本层**不读 cookie/token**，也不提供 `by`、`auth` 之类的客户端可控字段。

### 5.4 动作白名单（20 个，`ADMIN_ACTIONS` 排序后）

| action | 请求体参数（其余字段被忽略） | 转发到 |
|---|---|---|
| `snapshot` | `tab,kind,scope,query,status,session,page,pageSize,includeArchived` | `api.snapshot(p)` |
| `detail` | `id` | `api.detail(id)` |
| `update` | `id, patch, expectedVersion` | `api.update(id, patch, expectedVersion)` |
| `archive` / `unarchive` | `id` | `api.archive` / `api.unarchive` |
| `pin` | `id, pinned` | `api.pin(id, pinned)` |
| `add` | `input`（也接受平铺字段）；input 仅 `kind,scope,content,data,keys,importance,pinned,source_session,valid_from,valid_to,sensitiveApproved` | `api.add(input)` |
| `approve` / `reject` | `id` | `api.approve` / `api.reject` |
| `approveMany` / `rejectMany` | `ids: number[]` | 同名 |
| `restoreVersion` | `id, historyId` | `api.restoreVersion(id, historyId)` |
| `markStale` | — | `api.markStale()` |
| `archiveStale` | — | `api.archiveStale()` |
| `clearRaw` | `sessionId?` | `api.clearRaw(sessionId)` |
| `purgeDeletedRaw` | — | `api.purgeDeletedRaw()` |
| `syncDeletedRaw` | — | `api.syncDeletedRaw()` |
| `export` | `includeSensitive?: boolean`（仅 `true` 才生效） | `api.exportData({includeSensitive})` |
| `import` | `payload`（或 `data`）；可为对象或 JSON 字符串 | `api.importData(payload)` |
| `releaseBlocked` | `index, content, kind?, keys?` | `api.releaseBlocked(index, content, kind, keys)` |

`snapshot` 也可用 `GET /panel` 取；`detail` 也可用 `GET /panel?id=` 取。

---

## 6. UI 集成指南（前端子代理照此对接）

前端是同源 SPA 里的页面，直接 `fetch` 即可（浏览器自动带 DSH 的认证 cookie；**不要**手写 `Authorization`，也不要设置跨域 `mode`）。

```js
const PANEL = '/api/dsh-soul/panel';
const ACTION = '/api/dsh-soul/action';

async function getPanel(params = {}) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) q.set(k, String(v));
  const res = await fetch(`${PANEL}?${q}`, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  return res.json();                      // { ok, ...snapshot } 或 { ok:false, error, message }
}

// body: { action, ...params }；同源 POST 自动带 Origin，服务端校验 Origin===Host
async function act(action, params = {}) {
  const res = await fetch(ACTION, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ action, ...params }),
  });
  return res.json();                      // http 状态码可能是 400/404/413/500，但 body 恒为 JSON
}
```

### 6.1 首屏 / 切 tab

```js
const s = await getPanel({ tab: 'profile', page: 1, pageSize: 50 });
// s.stats → 顶部卡片（s.stats.counts / pending / blocked / stale / dbSizeBytes / capture / jobs24h / strictReview）
// s.tabs  → 左侧/顶部 tab 列表 + 角标 count（7 项顺序固定）
// s.items / s.total / s.page / s.pages → 表格 + 分页器
// s.raw   → {sessions, activeMessages, deletedMessages}
```

默认 tab 是 `profile`；**没有 `tab=all`**（传了会得到 `{ok:false,error:'invalid'}`）。参数全部走 query string 或 `act('snapshot', {...})`。

### 6.2 筛选与分页

```js
getPanel({ tab:'fact', scope:'project:E:\\demo', query:'乌龙', status:'active', page:2, pageSize:20 });
// status: 'active'(默认) | 'archived' | 'all' | 'stale'；includeArchived:true 在 active 视图里并入已归档
// scope: 'all'（默认）| 'global' | 'project:<路径>'；kind 只在 tab='pending'/'blocked' 下生效
```

### 6.3 详情 / 历史

```js
const d = await getPanel({ id: 12 });              // 等价于 act('detail', { id: 12 })
// d.memory：§4 的 item；d.history：[{id, op:'add'|'update'|'archive'|'restore'|'restore_version'|'approve'|'reject', changed_by, changed_at, snapshot:{content,review,importance,version,...}}]
```

历史里的 `snapshot.version` 是快照产生时的版本；要回滚到某条：`act('restoreVersion', { id: 12, historyId: h.id })`。

### 6.4 编辑 / 置顶 / 归档

```js
await act('update', { id: 12, expectedVersion: d.memory.version, patch: { content:'新内容', importance: 4 } });
// 成功 → {ok:true, id, version: 2, review, reason?}；版本冲突 → {ok:false,error:'version_conflict',currentVersion,message}，刷新详情让用户重试
await act('pin', { id: 12, pinned: true });
await act('archive', { id: 12 });  await act('unarchive', { id: 12 });
```

注意：`update` 只对 `auto/approved` 且未归档的行有效（pending 行先 `approve`；archived 行先 `unarchive`）。`patch` 允许字段仅 `content, keys, importance, valid_from, valid_to, data`；`keys` 对 profile/lore 必填。

### 6.5 新增（画像 / 世界书 / 事实 / 摘要）

```js
await act('add', { input: { kind:'lore', scope:'global', keys:'项目偏好', content:'用户偏好深色主题', importance:3 } });
// 敏感内容（命中 sk- 密钥、password 等规则）→ {ok:false,error:'sensitive',rules,preview}；用户确认后带 sensitiveApproved:true 重试
await act('add', { input: { kind:'fact', content:'我的密码是 hunter3', sensitiveApproved:true } });
// → {ok:true,id,review:'pending',status:'pending'}，随后出现在「待确认」
```

### 6.6 待确认（审批）

```js
const p = await getPanel({ tab:'pending', kind:'fact' });      // 可再按 kind 过滤
await act('approve', { id: p.items[0].id });                    // → {ok:true,id,review:'approved',version,updated_at,visible:true}
await act('reject',  { id: p.items[1].id });                    // → {ok:true,id,review:'rejected',version,updated_at}；之后模型不可见
await act('approveMany', { ids: [3,4,5] });                     // → {ok:true,requested:3,processed:3,approved:3,failed:0,results:[...]}
await act('rejectMany',  { ids: [6,7] });
// 单条 profile 冲突：{ok:false,error:'profile_exists',existingId,message}；批量时该条在 results[i] 里失败，其余继续
// 非 pending：{ok:false,error:'not_pending',review:'approved',...}
```

### 6.7 原话

```js
const r = await getPanel({ tab:'raw', session:'sess-1', page:1 });
// r.items: {id,session,msg_index,role,text,preview,deleted,created_at,updated_at}；r.sessions: rawSessions() 的会话汇总
await act('clearRaw', { sessionId:'sess-1' });   // 或不带参数清空全部 → {ok:true,cleared,scope}
await act('purgeDeletedRaw');                    // 物理删除已软删行 → {ok:true,purged,summary}
await act('syncDeletedRaw');                     // 仅当 Host 传入了 activeSessionIds 时可用，否则 400 active_sessions_unavailable
```

### 6.8 已拦截

```js
const b = await getPanel({ tab:'blocked' });
// b.items[i] = {index, at, kind, by, rules:[...], preview:'已掩码的片段'}
// 只能放行「用户自己重新提供全文」的条目（审计里没有全文可恢复）：
await act('releaseBlocked', { index: 0, content: '用户重新输入的完整内容', kind: b.items[0].kind });
// 画像/世界书需要 keys：act('releaseBlocked', { index: 0, content:'…', kind:'lore', keys:'项目偏好' })
// 成功 → {ok:true,id,review,status,released:true,auditRemoved:true}；没带 content → 400 {ok:false,error:'content_unavailable',message}
// kind 省略时取审计条目的 kind；画像/世界书仍必须给 keys（否则 400 invalid）；写入时 sensitiveApproved 恒为 true（敏感内容 → pending）
// auditRemoved 表示审计条目是否已移除（若期间审计被别的请求改动、条目对不上，则为 false，此时刷新后重试）
// 审计条目被移除后，其余条目 index 前移；失败后请重新 getPanel({tab:'blocked'}) 再取 index
```

### 6.9 过时 / 衰减

```js
await act('markStale');      // 按 store 的衰减规则标记 stale（不改内容）
await act('archiveStale');   // {ok:true,stale,archived,skippedPinned,failed,failures}；置顶行保留
```

### 6.10 导出 / 导入（大包，4 MiB）

```js
const e = await act('export', { includeSensitive: false });   // {ok:true,data,filename,includeSensitive,counts}
// 下载：new Blob([JSON.stringify(e.data)], {type:'application/json'}) → <a download={e.filename}>
await act('import', { payload: e.data });                     // → {ok:true,added,skipped,pending,invalid,raw:{added,updated,skipped,invalid},errors?}
// payload 也可以直接是 JSON 字符串；导入行一律 pending，需在「待确认」里 approve
```

### 6.11 错误处理建议

- 统一 `if (!j.ok) { toast(j.message || j.error); }`；`j.error==='version_conflict'` 时重新 `getPanel({id})` 并回填版本。
- 413：提示「请求过大」；导出/导入动作上限 4 MiB，其它动作 64 KiB。
- 403/404/405/415/500 都是 JSON 体，可直接按 `j.error` 区分。
- 页面每 15–30s 轮询 `getPanel({tab: 当前tab})` 刷新 `stats/tabs` 即可；无 websocket/push 通道（不在 M5 范围）。
- `stats.dbSizeBytes === null` 时显示 `—`；`stats.capture === null` 时视为「未提供捕获状态」，不显示「未配置」。

---

## 7. 偏差与已知缺口（如实说明）

1. **已拦截条目无法自动恢复原文**。`listBlockedAudit()` 只保留掩码 `preview`，审计里没有全文。`releaseBlocked(index, content, kind?, keys?)` 要求用户重新提供完整内容，再用 `add` 写入（敏感内容自动走 pending 并标 `sensitive_released`）。不带 `content` 返回 `{ok:false,error:'content_unavailable',message}`。若 store 以后在审计里存全文，此方法可改为自动回填。
2. **`memory_history.op` 的 CHECK 约束**（v1 只允许 `add/update/archive/restore/restore_version`）不包含 `approve/reject`。审批写入在**单条连接**上临时 `PRAGMA ignore_check_constraints=ON`（同步执行，`try/finally` 复位），不改 store 文件/表结构；如果以后重建表加上 approve/reject，可去掉这个绕过。`changed_by` 写 `'user'`（与 store 的 ui→user 约定一致）。
3. **`jobs` 表**缺失或为空时，`stats.jobs24h/queue` 全部按 0 计，不报错；`listCaptureSessions` 不可用时 `rawSessions`/tab=raw 的 `sessions` 为空数组。
4. **`dbSizeBytes`** 取 `store.db.path` 对应文件的 `stat.size`；`:memory:` 或路径不可读时 `null`。没有用 `PRAGMA page_count*page_size` 估算。
5. **敏感内容导出**：默认 `export` 走 `store.exportAll({includeSensitive:false})`（脱敏）；`includeSensitive:true` 是显式操作，前端必须二次确认。`counts.sensitiveHits/redacted` 反映脱敏命中数。
6. **导入不做内容审查以外的权限校验**：`store.importAll` 自己校验 schema/kind/content/data/scope/keys/importance；非法项进 `errors`（最多返回原始明细），合法项全部 `pending`，不会继承来源的 `approved`/`pinned` 状态。重复内容按归一化文本跳过。`raw` 原话导入时用 `addRawMessage` 逐条写（重复 `(session,msgIndex)` 记为 `updated` 或 `skipped`）。
7. **`update` 不能改 pinned/archived/review**（分别用 `pin` / `archive` / `approve|reject`）；`update` 对 pending 行返回 `not_found`（先审批再编辑），与 store 的「可见行」语义一致。
8. **`archiveStale` 跳过 pinned 行**（不强行归档置顶记忆）；`markStale` 不修改 pinned 行（store 规则）。
9. **HTTP 层不做 CSRF token**：DSH 的路由默认认证 + 同源 Origin 校验 + 回环地址限制已覆盖威胁模型；不引入额外 token 状态。
10. **`syncDeletedRaw`** 依赖 Host 注入的同步 `activeSessionIds`；若只存在异步接口，Host 需在调用前取好数组再传入，否则该方法返回 `active_sessions_unavailable`，前端应隐藏/禁用该按钮。
11. **没有 `tab=all`**：统计在 `stats`，列表按 7 个 tab 分页。
12. `ADMIN_KINDS` 不含 `raw`：`add` 不接受 `kind:'raw'`（原话只由捕获管线写入）。

---

## 8. 测试证据

环境：Windows，Node v24.19.0，`node:test` + `node:assert/strict`，真实 sqlite（`openDatabase` 内存库 + 临时文件库），无网络（HTTP 仅回环真实 `node:http` 服务器一次）。

```
node --test test/admin.test.js   →  tests 15 | pass 15 | fail 0
node --test test/http.test.js    →  tests 10 | pass 10 | fail 0
node --test test/*.test.js       →  tests 245 | suites 4 | pass 245 | fail 0 | cancelled 0 | skipped 0  (~1.5s)
```

（`test/admin.test.js` 15 项、`test/http.test.js` 10 项为本轨新增；其余 220 项为既有测试，全绿，未改动任何既有测试文件。）

覆盖点：

- **admin**：snapshot 统计/7 个 tab 计数/分页（pageSize 上限 200、越界收敛）、scope/query/status/includeArchived 过滤、raw tab 条目与会话汇总；detail + history（含 pending/archived/rejected 行、快照对象化、坏快照容错）；update（白名单、版本冲突、pending 行 not_found）、pin/archive/unarchive；approve/reject（非 pending 拒绝、**profile 同 (scope,keys) 冲突不覆盖**、rejected 从 `visible_memories` 消失、approved 可见）；approveMany/rejectMany（部分成功、去重、未知 id、超长/非数组 → invalid、profile 冲突逐条报告）；add 四类（画像/世界书/事实/摘要）+ 敏感放行 + 未放行返回 sensitive；restoreVersion（回滚内容/版本号 +1、跨记忆 history 拒绝）；markStale/archiveStale（pinned 保留、计数）；raw（clearRaw 单会话/全部、FTS 搜索随软删失效、purgeDeletedRaw 物理删除、syncDeletedRaw 标记已消失会话且不动活跃会话、导出排除已删）；export/import（脱敏导出、includeSensitive、往返后 pending、幂等、raw 往返、坏 schema/坏 payload 报错）；blocked（仅 preview、**不泄露全文**、releaseBlocked 缺 content → content_unavailable 且审计保留、补全后成功且审计移除、lore 缺 keys → invalid）。
- **http**：回环 remote 放行 / 非回环 403 / Host 非回环 403 / Origin 跨站 403 / `Origin: null` 403 / 无 Origin 允许 / 同源 `127.0.0.1:port` 与 `localhost:port` 成对允许 / allowedOrigins 白名单；415（text/plain、缺 content-type、form-urlencoded）；`application/json; charset=utf-8` 接受；坏 JSON → 400 bad_json；非对象 → 400 invalid_body；413（Content-Length 超 4 MiB、非 export/import 超 64 KiB、分块无长度超 4 MiB、分块 padded JSON 超 64 KiB）；export/import 动作可到 4 MiB；未知 action/原型属性（`constructor`/`__proto__`/`toString`）→ 400 unknown_action；`ADMIN_ACTIONS` 恰为 20 个并含 `releaseBlocked`；方法/路径 404/405 + `Allow`；dispatch 全动作（add 的 `by:'llm'` 被忽略、history.changed_by 恒 `'user'`；update 版本 1→2 与 version_conflict 400；pin/archive/unarchive；detail 404；approve 再 approve → not_pending；approveMany 2；markStale/archiveStale；raw 三动作及 active_sessions_unavailable；export→import 报告闭合 `added+skipped+invalid===导出 memories 数` 且 `pending===added`；坏 import 400；releaseBlocked 全流程）；api 抛错/返回非 `ok:true` → 500 且只写一次；真实回环 `http.createServer` 上 GET 200 + 响应头、跨站 POST 403、同源 POST 200、text/plain 415；`registerAdminRoutes`（精确注册 2 条、不传 auth、`mounted`、`dispose` 幂等、延迟 `ctx.inject` 注册、dispose 后不再注册、注册抛错只记录不阻断、缺 `deps.api` 抛 TypeError、`ctx.effect` 自动清理）。

---

## 9. 给集成方的检查清单

- [ ] `index.js` 用 `createAdminApi({ store, config, llm, activeSessionIds })` 建 api；`llm` 传 `createLlmClient()` 的返回值即可（只读 `.status()`）。
- [ ] `registerAdminRoutes(ctx, { api })` 返回值在插件卸载时调用 `dispose()`（或依赖 `ctx.effect` 自动释放）。
- [ ] 前端只用 `GET /api/dsh-soul/panel` 与 `POST /api/dsh-soul/action`，不访问任何其它路径；POST 必带 `Content-Type: application/json`。
- [ ] 前端不实现 `by`、`auth` 字段；敏感操作（includeSensitive 导出、purge、releaseBlocked）加二次确认弹窗。
- [ ] 页面加载后先 `getPanel({tab:'profile'})` 拿 `tabs/stats`，失败就展示 `message` 与「重试」。
