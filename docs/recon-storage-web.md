# dsh-soul M0 侦察报告：Storage / Web 通道 / Client 设置页 / 配置持久化

- 侦察时间：2026-12-25 00:00–00:07（本机，DSH Runtime.getVersion → `0.3.0-rc.5`，实测）
- 环境：Windows；Desktop Host 端口 `http://127.0.0.1:60159`（运行时上下文）；`DSH_HOME` 未另设时用户目录 `C:\Users\<user>\.dsh` 即 `~/.dsh`
- 证据等级标注：**实测**＝本会话调用 `cordis_inspect` 读运行中服务或只读命令/HTTP 探测；**源码**＝`.dsh-ref\pkgs\...` 或 `dsh-video-read` 实际代码；**文档**＝`.dsh-ref\` 官方文档；**推断**＝由前几项综合，未直接验证
- 范围：只读侦察。未安装/启停插件、未改 profile、未写除本文件外的任何文件；HTTP 探测只发了 4 个 GET。

---

## A. Storage 服务真实形态（关键项）

### A1. 结论（先说答案）

1. **`ctx.storage` / `ctx.storageDomain` 没有任何“给我一个目录”或“给我一个 SQLite 文件路径”的 API。** 它们只提供“命名后端 + 整单元 KV 原语 / 领域表”语义。想要自定义 SQLite 文件路径：**不可用（不提供）**。实测 + 文档双重确认。
2. DSH 自己的持久化数据默认落在 **`~/.dsh/storages/`**（更准确：`$DSH_HOME/storages/`，缺省 `~/.dsh`）。本机实测该目录下同时存在 `workspace.json`、`dsh_prompt.json`、`schedule.json`、`session_projcache.json`、`message_feedback.json`、`session_auto_resume.json`、`cua_permissions_<sha256>.json` 单文件，以及 `dsh-context/`、`remote_config/`、`session_projcache/` 目录——即 JSON 后端的 `single` 与 `per-record` 两种布局都在用。
3. 对 dsh-soul 的推荐（**推断/工程建议**）：
   - **配置**走插件行的 `config`（见 D，经 `ctx.configEditor.edit` 写回 profile patch）；
   - **需要 SQLite + FTS5 trigram 的记忆库**由插件自己在 `$DSH_HOME` 下建自有数据目录，例如 `~/.dsh/state/dsh-soul/soul.sqlite`（可被 config 的 `dataDir` 覆盖）；
   - 若只想要“DSH 管理的简单 KV”（不适合全文检索/向量），才用 `ctx.storageDomain.open({name:'dsh_soul', version:1, tables:{...}})`，物理落盘为 `~/.dsh/storages/dsh_soul.json`（single，默认）或 `~/.dsh/storages/dsh_soul/` 树（per-record）。
   - 不建议自注册 storage backend：可行但等于自己实现介质，仍要自己决定路径，收益为零。

### A2. 运行时实测签名（cordis_inspect，host `Service.listService`）

**服务 `storage`**（access：可选 `ctx.get("storage")` 需判空；硬依赖 `inject: ["storage"]`，`ctx.storage`）：

| 成员 | 签名 | 含义 |
|---|---|---|
| `backend` | `readonly backend: BackendRegistry`（`register(name: string, backend: StorageBackend): () => void` / `get(name)` / `names()`） | 命名后端并排挂载；后端拥有介质（一个文件树根或一个数据库文件） |
| `mount` | `mount<K extends keyof StorageForms>(form: K, facility: StorageForms[K]): () => void` | 把一种数据形态挂到枢纽（disposer 卸载） |
| `form` | `form<K extends keyof StorageForms>(form: K): StorageForms[K]` | 解析已挂载的数据形态 |

`StorageForms` 运行时为**空接口**；domain 形态由 `storage-domain` 插件另行挂载。所以 `ctx.storage` 本身连 `kv.open` 都没有直接暴露——开放 KV 单元是后端内部 facet（`StorageBackend { readonly kv?: KvFacet; close(): Promise<void> }`，`KvFacet.open(descriptor: KvUnitDescriptor): Promise<KvUnit>`），产品包不应直接碰后端（文档 storage.md:5 明确“产品包绝不直接触碰后端”，后端约定的唯一 Consumer 是 storage-domain）。

`KvUnitDescriptor { name: string; version: number; tables: readonly string[]; hasGlobal: boolean; layout?: 'single'|'per-record'; compatibleVersions?: readonly number[] }`；`KvUnit { loadAll(); putRecord(table,key,value); deleteRecord(table,key); deleteRecords(table,keys); backupRecord?(table,key); setGlobal(value); close() }`。**全是表/键/整文档，无路径、无文件句柄、无 SQL 接口。**

**服务 `storageDomain`**（可选 `ctx.get("storageDomain")`；硬依赖 `inject: ["storageDomain"]`）：

| 成员 | 签名 |
|---|---|
| `open` | `open<S extends DomainSpec>(spec: S): Promise<Domain<S>>` |
| `get` | `get(name: string): DomainImpl \| undefined`（诊断用） |
| `closeAll` | `closeAll(): Promise<void>` |

`Domain<S>`：`readonly name: string`、`readonly global: DomainGlobalHandleOf<S>`（`get(): G` / `set(value): Promise<void>`）、`table(name): KvTable<K,V>`、`close(): Promise<void>`。`KvTable<K,V>`：`get(key): V | undefined`、`entries()`、`keys()`、`readonly size`、`put(key,value): Promise<void>`、`delete(key): Promise<boolean>`、`deleteMany(keys): Promise<number>`、`update(key, fn): Promise<V>`。

`DomainSpec`（实测 referencedTypes 原文结构）：

```ts
interface DomainSpec {
  readonly name: string
  readonly version: number
  readonly layout?: 'single' | 'per-record'
  readonly compatibleVersions?: readonly number[]
  readonly invalidRecords?: 'backup-and-skip'
  readonly global?: { readonly schema: ZodType<unknown>; readonly initial: unknown }
  readonly tables: Record<string, { readonly valueSchema: ZodType<V>; readonly __key?: K }>
}
```

- `open` 的拒绝码：`already-open`（同名只能一个活句柄）、`backend-not-found`、`facet-unsupported`、`version-mismatch`、`malformed-medium`、`invalid-record`。
- **生命周期**：调用方拥有 handle，必须自己在 `ctx.effect` 的清理里 `await domain.close()`；facility 不把 domain 绑到任何 consumer fiber。单句柄、非并发安全，并发写顺序由调用方负责。
- **注意**：`valueSchema` 是 zod 风格的 `ZodType`（有 `safeParse/parse`）。dsh-video-read 并未使用 storageDomain；若 dsh-soul 用 domain 方式，需要自带 `zod` 依赖或提供一个兼容对象（**推断**：未实测最小兼容面）。
- `DomainSpec.name`/表名/unit 名必须匹配 `UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/`（源码 `pkgs\dsh-storage\src\backend.ts:10`）→ 只能小写字母开头、`a-z0-9_`，故 `dsh_soul` 合法，`dsh-soul` **不合法**（连字符不行）。`per-record` 布局的记录键须匹配 `[a-zA-Z0-9_-]+`（backend.ts:135-136）。

### A3. 物理落盘证据

- 源码 `pkgs\dsh-storage-json\src\single-unit.ts:3,22-34`：each single unit is `<root>/<name>.json`，`const path = join(root, `${descriptor.name}.json`)`。
- 源码 `pkgs\dsh-storage-json\src\index.ts:24-30`：`Config.root: string` —— “`root` has NO default on purpose: a `process.cwd()` fallback would scatter unit files wherever the process happens to start; assemblies state the location explicitly.”；`:65` `mkdir(this.root, { recursive: true, mode: 0o700 })`；`:69-71` 按 `layout` 选 `openPerRecordUnit` / `openSingleUnit`。**根目录由 profile 组装配置显式给出，不由 storage 服务决定，插件无法查询它（没有读取 root 的公开 API）。**
- 配置目录 `config-catalog.md:4912-4932`（json：`root: string`，目录下每 unit 一个 `<unit>.json` 或 `<unit>/` 树）；`:4937-4972`（sqlite：`path: string` 数据库文件路径、`journalMode?: 'wal'|'delete'|'truncate'|'persist'` 默认 wal；`path` 可 `:memory:`；POSIX 上缺失目录与库文件以 owner-only 创建）。即 **SQLite 后端的文件路径是部署方在 profile 组装里给某个后端实例配置的，不是插件能申请的**。`ctx.storage` 不暴露当前 root/path。
- 文档 `subsystems\storage.md:5`：seam 结构（hub `ctx.storage` / providers `json`、`sqlite` / consumer `storage-domain` `ctx.storageDomain`）；`:47` 说明后端拥有介质、KV 原语与版本/恢复语义。
- 文档升级指南 `upgrade-guide\v0.2.1-rc.2\cua-consent-storage\guide.md:12`：“Computer Use stores application consent through `storageDomain`. With the default JSON backend, each canonical profile directory has its own `$DSH_HOME/storages/cua_permissions_<sha256>.json`.”
- **实测**本机 `C:\Users\<user>\.dsh\storages\` 目录列表与上条完全吻合（`cua_permissions_<64位hex>.json`、`workspace.json`、`dsh_prompt.json`、`schedule.json` 等 + `dsh-context`、`remote_config`、`session_projcache` 目录）。→ 本机 Desktop 默认后端是 `json`，root = `~/.dsh/storages`。**推断**：该 profile 的 domain 路由仍是 json（未见 sqlite 库文件在 storages 下）。

### A4. 对 dsh-soul 的落盘建议（工程推断，非 DSH API 承诺）

- **可行性**：Host 插件是普通 Node ESM，`node:fs` 可直接写用户目录；dsh-video-read 就是现成先例——`lib\progress.js:19-27` 用 `join(homedir(), '.dsh', 'cache', 'dsh-video-read')` 作为默认缓存根并在其下原子写 `settings.json` / `progress.json`。本机 `~/.dsh/cache/dsh-video-read/` 实测存在且已由该插件写入（`ffmpeg-bin.json`、`bin/` 等）。所以“在 `~/.dsh` 下建自有目录”**可行，且是第三方插件现行做法**。
- **路径约定**：`~/.dsh/storages` 归 DSH storage 保留，不要塞自己的 sqlite；`~/.dsh/cache/<plugin>/` 用于可丢弃缓存（但 video-read 连 settings 也放 cache，属可议）；`$DSH_HOME/state/<plugin>/` 是 DSH 自己也在用的状态目录约定（文档 `upgrade-guide\v0.2.3-alpha.4\exec-host-rename\guide.md:24`：`$DSH_HOME/state/exec-host-ssh/known_hosts`）。**建议 dsh-soul：`~/.dsh/state/dsh-soul/` 放 `soul.sqlite`（WAL 会伴生 `-wal`/`-shm`）及迁移/备份；可被插件 config `dataDir` 覆盖。**
- **DSH_HOME 尊重**：video-read 硬编码 `homedir()+'.dsh'`，若用户设了 `DSH_HOME` 会与 DSH 分家。dsh-soul 应取 `process.env.DSH_HOME?.trim() || join(homedir(),'.dsh')`（DSH 文档口径：`$DSH_HOME` 非空优先，否则 `~/.dsh`；见 `upgrade-guide\v0.2.1-alpha.1\instruction-home-override\guide.md:12`）。未见 `ctx.dshHome` 服务（未验证是否存在，列未决）。
- **为何不用 storageDomain 存记忆**：只能整单元/整表读写、无查询/SQL/全文索引/向量索引；`single` 布局每次变更重写整个 `dsh_soul.json`，随记忆量增长会退化；且是否落 SQLite 由 profile 路由决定，插件不能强求。domain 只适合极小的开关/游标元数据。
- 已知能力（上游 lead 已实测，转录）：Host 是 ESM，`process.versions.node=24.22.3`、Electron 44.11.5、内置 `node:sqlite` 可用（SQLite 3.54.1，FTS5 trigram 可用），`better-sqlite3` 默认未安装。故自用 `node:sqlite` 零依赖即可。

---

## B. Client ↔ Host 数据通道

### B1. 推荐：`webServer.register` 精确 JSON 路由 + 浏览器轮询（dsh-video-read 已验证的路线）

**服务 `webServer`**（cordis_inspect host 实测；docs `subsystems\web-server.md` 一致）。访问方式：可可选 `ctx.get("webServer")`（需判空）；硬依赖 `inject: ["webServer"]`。

```ts
register(route: WebRoute | WebResourceRoute): () => void
interface WebRoute {
  kind: 'exact' | 'prefix'
  path: string
  handler: (req: IncomingMessage, res: ServerResponse, peer?: PeerScope) => void | Promise<void>
  auth?: WebAuthenticationRule        // 'anonymous' | 'required' | 'deny' | ((request: WebAuthRequest) => WebAuthPolicy)
}
interface WebResourceRoute { kind: WebRouteKind; path: string; resource: (request: Request, peer?: PeerScope) => Promise<Response>; auth?: WebAuthenticationRule }
```

其它方法（实测）：`getOrigin(): string`（如 `http://127.0.0.1:3010`）；`registerUpgrade(route: WebUpgradeRoute): () => void`（exact-path HTTP upgrade，自己负责协议协商与 socket，重复路径抛错）；`registerFallback(...)`（唯一兜底座位，SPA dist 占用）；`readResource` / `tapIndex` / `applyIndexTaps` / `collectIndexInjections` / `renderIndex`。**重复 `(kind, path)` 抛错**；注册返回 disposer，应挂 `ctx.effect` 或由 fiber 生命周期回收。`register` 的 handler 自己写 `res`（raw `ServerResponse`），不走 Koa/Express。Resource 形式则返回标准 `Response`。

**活样例（源码 `<workspace>\dsh-video-read`）**：

- 路径常量 `lib\panel.js:25-28`：`/api/dsh-video-read/panel`、`/config`、`/cache`、`/asr`。**惯例：`/api/<插件 id>/<资源>`**（服务器不强制，仅是约定；精确/最长前缀匹配）。
- 懒挂载 `index.js:2068-2085`：apply 时 Web carrier 可能尚未组合，所以 `if (ctx.get('webServer') === undefined) ctx.inject(['webServer'], (webCtx) => mountPanelRoutes(webCtx)); else mountPanelRoutes(ctx)`；注释明确“Electron-only profile 永不挂载，tools 照常工作”。`mountPanel` 内部 `const webServer = ctx?.get?.('webServer'); if (!webServer?.register) return null`（`panel.js:701-706`）。
- 注册形状 `panel.js:708-728`：`webServer.register({ kind: 'exact', path: PANEL_PATH, handler: async (req, res) => { ... } })`。GET 只读快照，POST 写配置，返回统一 JSON。
- 响应助手 `panel.js:604-613` `respondJson(res, status, body)`：`content-type: application/json; charset=utf-8`、`cache-control: no-store`、`x-content-type-options: nosniff`、显式 `content-length`；body 统一 `{ ok: true/false, ... }`；错误 `{ ok:false, error: string }`，方法不对 405、校验失败 400/422。
- 请求校验：`MAX_BODY_BYTES = 64*1024`（`:29`）；`readBody(req, limit)`（`:671-694`）流式累计限长，超限 destroy；POST 要求 `content-type: application/json`（`isJsonRequest` `:666-669`）；`req.method` 白名单。
- 安全守卫（插件自带，见 B3）：`isLoopbackHost(req)`（`:620-625`，Host 裸名仅 `127.0.0.1`/`[::1]`/`localhost`，防 DNS rebinding）；`isSameOrigin(req)`（`:631-635`，有 Origin 必须与 Host 同源）；`isSameOriginWrite(req)`（`:658-664`：有合法 Origin 按同源；`Origin: null` 或无 Origin 时只认 `Sec-Fetch-Site: same-origin` 或自定义头 `x-dsh-video-read-client: 1`（该头会触发预检而服务器不答 CORS，故跨站无法伪造）；curl 两者皆无 → 拒绝）。写操作 `config` 返回 `{ ok:true, saved, ignored, config, persistence:{settings,path} }`（`:761-767`）。
- 前端如何知道路由：`panel.js:446` 把 `routes: { panel, config, cache, asr }` 随快照/注入数据给面板；`client.js:18` 只用基址 `var API = "/api/dsh-video-read"`。同一台 Host 同源 `fetch` 自动带 Cookie。

**为什么不用 Remote RPC**：仓库的 `ctx.remote.*` 是由 Typert 装饰器在 Host 生成严格 descriptor、codec、声明合并与 source map，再由 Client `api-remotes` 装配的构建期机制（文档 `subsystems\web-client.md:30-34`）。第三方零构建 ESM 插件要接入成本高；官方定位是 API controller 包用 Remote，**插件自有下载/管理页用 exact Fetch 路由**（web-client.md:34：“Controller operations belong on generated Remote methods or explicit Remote streams; feature-owned downloads register exact Fetch routes.”）。dsh-video-read 是可用先例。

**SSE/WebSocket**：`register` 的 handler 拿 raw `res`，技术上可 `text/event-stream` 长连；WebSocket 需 `registerUpgrade` 且路径唯一、自管 socket。但 video-read 的选择是**短轮询**（注释 `panel.js:4-6`：“the browser polls them”）。对 dsh-soul 管理页建议同样：GET 快照 + 2–3s 轮询（页面打开期间），无需长连。

### B2. 模型能否触达该通道？（关键结论）

**默认不能（对“没有浏览器凭据的本机 HTTP 客户端”）。** 实测（本机 `http://127.0.0.1:60159`，2026-12-25 00:04）：

| 请求 | 结果 |
|---|---|
| `GET /api/dsh-video-read/panel`（curl，默认头，无 Cookie） | `HTTP/1.1 401 Unauthorized`，`Cache-Control: no-store`，body `unauthorized` |
| 同上 + `Host: evil.example:60159` | `HTTP/1.1 403 Forbidden`，body `forbidden` |
| `GET /api/dsh-soul/definitely-not-registered`（未知路径） | `401 Unauthorized`（先鉴权，后匹配路由） |
| `GET /` | `401 Unauthorized`（HTML 外壳亦需会话） |

- dsh-video-read 的 `register` 调用**没有写 `auth`**，却得到 401 → **默认策略是 `required`**，由 Connection/webServer 在 handler 之前完成准入；403 则来自 Host 信任检查（DNS rebinding 防护）。（实测+文档 web-client.md:34：“Connection owns … trust checks …”。）
- 浏览器面板可用，是因为 DSH Web GUI 页面已持有本机会话凭据（Cookie/会话）；`fetch` 同源自动携带。模型侧的工具（bash/curl、web_fetch）不在该浏览器会话里：**没有 Cookie 就是 401**，未知路径也同样 401，无法枚举或调用管理接口（实测覆盖 GET；POST 未测，推断同样先经准入）。
- 如果某路由显式写 `auth: 'anonymous'`，则等于对任何能连到监听端口的人开放（本机回环其他进程可访问）；**dsh-soul 的写接口绝不应设 anonymous**。`'deny'` 或函数规则可用于更细控制。
- 注意边界（推断/未验证）：(1) 模型若拥有任意文件读/终端权限，理论上可读取用户目录里的会话凭据再重放——这不是 HTTP 通道本身的漏洞，DSH 的权限模型如此；本报告未验证凭据落盘位置与格式。(2) 插件自己的 Host 工具（`video_*` 等）与 HTTP 路由同进程、不经过 HTTP，因此“模型不能调管理路由”≠“模型不能触发插件功能”；dsh-soul 的 MCP/工具面与设置面应分开设计。(3) video-read 的 `isSameOriginWrite` 对 Origin-less 请求只认可 `Sec-Fetch-Site` 或自定义头——即便未来 knife 被改，写仍受 CSRF 保护。
- **结论**：管理页专用路由可安全放在 `webServer.register` 默认 `auth` 下；模型（无浏览器凭据）不能调用。应同时保留插件自带的 loopback Host 检查 + 同源/写守卫（纵深防御，尤其防浏览器跨站请求）。

### B3. Host → Client 推送：`ctx.emit` 还是轮询？

- 文档 `subsystems\web-client.md:14`：Transport/API 层负责“forward **selected** Cordis events”；`:34`：“API Gateway owns Remote dispatch, cancellation, logical streams, and **selected Host event forwarding**”；`:36`：“The internal `$events` logical stream is the Connection generation source… `ctx.remote.$on()` delivers **allowlisted** ordinary events to the root Client Context and scoped waterfall events…”。`:87`：“Ordinary forwarded notifications are not replayed. Stateful domains need a baseline, cursor, or explicit query”。
- `api-gateway.md` 未见面向第三方插件的“任意 `ctx.emit` 即广播到浏览器”的公开约定；转发是**白名单 + Remote/gateway 生成物**（`ctx.remote.<namespace>`、`$on`）。**结论：不可依赖裸 `ctx.emit` 推给 Client（无文档、非公开面，推断不会送达）**；要真推送得走生成的 Remote stream 或自建 `registerUpgrade` WebSocket。对 dsh-soul：**用 HTTP 轮询**（状态快照 GET），简单、与 video-read 同等已验证；任务进度类可只读 `progress`/`job` 字段。未验证项：`ctx.emit` 在 gateway allowlist 中是否存在插件可注册的口子——本轮未找到公开 API。

---

## C. Client 插件：往设置页/插件页注册 React 页面

### C1. 加载机制（实测 + 源码）

- `dsh-video-read\package.json`：`dsh.bundle.patch: "./cordis.patch.yml"`；`dsh.client: { "platform": "web" }`；`exports`: `"."→./index.js`、`"./client"→./lib/client.js`、`"./locale/*.json"→./locale/*.json`、`"./icon"→./icon.svg`。
- `lib\client.js:1-16` 注释：浏览器半是“预构建模块加载器 bundle”，**无需构建步骤**，作为 classic script 原样加载，仅注册惰性工厂，shell materialize 时才跑真正模块体：
  ```js
  window.__ModuleLoader__.load({
    id: "dsh-video-read",
    factory: (require) => {
      var module = { exports: {} }; var exports = module.exports
      var React = require("react"); var h = React.createElement
      ...
      exports.name = "dsh-video-read-panel"
      exports.inject = ["slots"]
      exports.apply = apply
      return module.exports
    },
  })
  ```
  （`client.js:10-16, 1055-1058`）。locale：包通过 `./locale/*.json` 导出；video-read 面板标签直接写死英文 `"Video Reader"`（`:1044`），未见其用 i18n API。slot label 可为 thunk，每次投影重读随 locale 变化（slot catalog，实测）——这是最省事的本地化入口（是否自动重渲染需验证，列未决）。
- 官方文档（`subsystems\web-client.md:22-28`）：Host 把 `WebBootGraph` 写进 `window.__DSH_BOOT__`；浏览器模块系统是惰性 CommonJS 表；Cordis 服务注入决定激活，模块图顺序只影响同步 require 时机。`subsystems\client-modules.md`、`subsystems\slots.md` 为机制细节（lead 已要求压缩范围，未逐条展开）。

### C2. Slot 注册实测写法与选型

**`settings.section`（推荐，video-read 活样例）** — 运行时 `Slots.listSubTree` 实测：kind `list`、scope `root`、`declaredBy: factory "settings.section.view"`；注册字段 `id: string`（必填，自己的 cell key）、`order?: number`（默认 0，升序）、`label?: string | (() => string)`（导航/标签显示文本）。ownerProps：`SettingsSectionOwnerProps { close: () => void }`。standardProps 含 `useTheme`、`useResource`、`useSessions` 等。源码写法（`client.js:1035-1053`）：

```js
function apply(ctx) {
  ctx.slots.inject("settings.section", function () {
    return ctx.slots.register(
      { name: "settings.section", id: "dsh-video-read", order: 140,
        label: function () { return "Video Reader" } },
      VideoReadPanel,
    )
  })
}
```

实测现行 occupants：`account(-10)`、`general(0)`、`models(10)`、`agent-presets(20)`、`memory(24)`、`dsh-session-archive(25)`、`bili(100)`、`web-ui-plugins(110)`、`dsh-video-read(140)`、`wallpaper-engine(500)`、`dsh-prompt-toolbox(50, priority 10)`。**注意已存在内置 `memory`（order 24）设置页**——dsh-soul 应使用新 id 如 `dsh-soul`（order 建议 150+，避开 video-read/壁纸），不要复用 `memory` 否则会替换内置页。schema catalog 注明：plugins 页面也会在“其模块即注册包且自身无配置表单”的 bundle 行上显示该 settings 入口；带 `only` 过滤由 owner 决定。

**`plugins.tab`（实测存在）**：kind `list`、scope `root`，purpose：“Tabs after the page's own Installed tab, such as Discover: `label` names the tab and `order` places it.”；registration 同样 `{ id(必填), order?, label? }`；occupants 实测：`discover`、`connectors`、`builtin-plugins(20)`、`agent-presets(30)`。ownerProps 截断可见 `PluginTabProps`：`install(target)`、`update(target)`、`openPackage(packageName)`、`openPage` 等——它是**插件管理页的标签**（面向“安装/发现/连接器”这类页面，内容自绘），适合把 dsh-soul 做成“可安装的发现项/独立管理页”，而不是普通偏好设置。M0/M5 最小可用路径选 **`settings.section`**：与 video-read 完全同构，注册 20 行、零构建、无 owner 业务回调依赖。若产品要求出现在 Plugins 页签再评估 `plugins.tab`（需接受 PluginTabProps 语义并验证；未实测其渲染）。

**主题 token**：video-read 面板全部 inline style，用 DSH 主题 CSS 变量带 fallback（`client.js:178-187`，实测源码）：`--dsw-alias-bg-layer-1/2`、`--dsw-alias-border-l1/l2`、`--dsw-alias-label-primary/secondary`、`--dsw-alias-brand-primary`、`--dsw-alias-state-error-primary/-success-primary/-warn-primary`。也可用 slot standardProps 的 `useTheme`（实测 catalog）；具体 token 全表未查（未决，M5 视觉阶段再取）。组件用 `React.createElement`（`require("react")`）即可，无需 JSX/打包器；若引入 JSX 则需自建构建或提交预构建的 `window.__ModuleLoader__.load` 产物。

---

## D. 插件配置持久化：config 行 vs 插件数据目录

### D1. 官方口径（文档 `skill-dsh-doc\references\configuration.md:3-12`，全文仅 12 行）

- **禁止**插件代码自己读取、过滤、重写活动 profile 的 `cordis.patch.yml`，也禁止从包目录向上查找定位它：该文件属于用户，含其他插件的 `insert` 行、注释、`!!js` 表达式；插件自己的 bundle patch 也不是它。
- `apply` 返回后要改自身配置，用 config editor：

```js
const entry = ctx.fiber.entry
const editor = ctx.get('configEditor')
if (entry === undefined || editor === undefined) throw new Error('Configuration cannot be saved in this profile')
await editor.edit(entry, current => ({ ...current, field: value }))
```

- editor 保留文件其余部分、校验候选、与其他 profile 写入串行、拒绝被更高层覆盖的值；失败/缺 editor 要如实报给用户，不得声称已保存。
- 改普通字段会**重启插件**使 `apply` 重建状态；声明 `.volatile()` 的字段原地更新，用 `config.field.get()` 读。密钥类（登录得到的 token 等）存 `ctx.credentials.modifyRecord()`，不存配置。

**运行时实测 `configEditor` 服务**（cordis_inspect host，2026-12-25 00:06）：“Persist complete raw configs and profile rows, and apply them through the normal Loader path.” 方法：
- `entries(): Entry[]`（可寻址的 profile 行；嵌套 Includes 有独立配置所有权）
- `configuration(): Array<{ entry, inherited, override, inserted }>`（每行继承层与显式层值；`inserted` 标记 profile patch 的 `insert` 项直接列出的行）
- `edit(entry: Entry, change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>): Promise<void>`（校验、持久化、经 Loader 对账；插件会被替换时检测）
- `editRow(...)`（插件未运行也可改；启用中的行必须在重对账后 active，否则拒绝并回滚文件）
- `insert(row: { id: string; name: string; config: Record<string, unknown> }): Promise<void>`（在 profile patch 末尾加一行并启动）
- `remove(entry: Entry): Promise<void>`（仅能移除 profile patch 直接 insert 的行）

### D2. dsh-video-read 的现状（源码）——与官方口径的偏差

- bundle 补丁 `dsh-video-read\cordis.patch.yml:12-20`：`- insert: [{ id: dsh-video-read, name: 'dsh-video-read', config: { autoDownloadFfmpeg: true, autoDownloadYtdlp: true, cookieFile: '', maxFrames: 16, keepSource: true } }]`。这是**随包默认 config 行**。
- 但它的网页面板**没有**走 `configEditor.edit`，而是 `lib\progress.js:19-28` + `persistSettings`（经 Select-String 读到的函数体）：写 `join(~/.dsh/cache/dsh-video-read, 'settings.json')`，`mkdirSync` 后写临时文件再 `renameSync` 原子替换；`index.js:2063-2067` 在 apply 时 `readSettings(...)` 覆盖 bundle patch 默认值。注释自述 “Persisted settings (written by the Web panel) win over the bundle patch … without editing YAML.”；`cordis.patch.yml:8-11` 也写“机器相关路径留在 YAML/env/settings.json”。
- 评价（推断）：这是第三方插件为绕开 YAML 编辑与重启而做的**私有 settings 层**，不是 DSH 推荐机制，也带来“YAML 里改了却被 settings.json 盖掉”的优先级混乱。对 dsh-soul：**可配置项（开关、阈值、模型路由等）声明在插件 Config schema → 落 profile patch 行；面板修改调用 `ctx.configEditor.edit`**。若某些字段要求“改后立即生效不重启”，按文档用 `.volatile()`。若担心普通字段保存触发重启打断页面，可把纯 UI 偏好放独立数据文件，但核心配置仍走官方 editor。

### D3. 数据 vs 配置分工（建议）

| 类别 | 位置 | 写入方式 |
|---|---|---|
| 插件配置（确定性、用户可编辑、需进补丁/可被更高层覆盖） | profile 的 `cordis.patch.yml` 中 dsh-soul 行的 `config`（bundle 默认在 `dsh-soul/cordis.patch.yml` 的 `insert`） | `ctx.get('configEditor').edit(ctx.fiber.entry, current => ({...}))`；读 `apply(ctx, config)` |
| 密钥/token | credentials store（`ctx.credentials.modifyRecord`） | DSH credentials API，不入 config/不入报告 |
| 记忆正文、索引、游标、审计 | `~/.dsh/state/dsh-soul/soul.sqlite`（`DSH_HOME` 优先，config `dataDir` 可覆盖） | `node:sqlite`（DatabaseSync），WAL；schema 版本自管；备份用 `VACUUM INTO` 或备份 API |
| 可丢弃缓存（模型下载、临时导出） | `~/.dsh/cache/dsh-soul/` | 自身 fs，启动/定时清理 |
| （可选）DSH 可观测的小型 KV | `ctx.storageDomain.open({name:'dsh_soul',...})` → `~/.dsh/storages/dsh_soul.json` | 仅当需要被 DSH 托管；不建议存大记忆 |

---

## E. 未验证 / 未决问题（交给 lead 决策）

1. **`storageDomain` 最小可用性未实测**：仅读到运行时类型；`ZodType` 兼容实现/是否必须真 zod 包、`node:sqlite` 与 storage backend 无关未验证。本报告已把它从“SQLite 路径来源”排除，只列为 KV 可选。
2. **`ctx.storage` 是否暴露 root/路径**：实测方法表无；未查 `ctx.storage.backend.names()` 返回的后端实例是否携带可读 `root` 属性（即便有也属私有实现细节，不应依赖）。
3. **DSH_HOME 的运行时取值/是否有 `ctx.dshHome` 服务**：未查；建议直接读 env + homedir 兜底。当前 Desktop 进程实际 home 是否恰为 `C:\Users\<user>\.dsh` 由目录痕迹推断（profile 位于 `~/.dsh/profiles/desktop`）。
4. **模型能否经 `web_fetch` 或其它内建工具访问 localhost**：未测；curl 实测无 Cookie 401 已足够支撑默认拒绝结论。Cookie 名/存储位置未查。
5. **`ctx.emit` → Client**：仅从文档确认“selected/allowlisted events via Remote `$on`”，未找到第三方插件注册白名单或直接广播的公开 API；建议不依赖，用轮询。
6. **`plugins.tab` 渲染**：仅运行时 slot 目录实测存在及字段；未构造原型页面，PluginTabProps 完整签名被 inspect 截断，`install/update/openPage` 语义需另查。
7. **主题 token 全集、locale 自动重渲染、`useTheme` 快照形状**：未展开；video-read 用的 10 个 alias 变量可直接照抄。
8. **POST 未鉴权行为**：只测 GET；按“先鉴权后路由”的同一机制，POST 预期同样 401（推断）。
9. **profile 组装中 storage 路由/root 的显式配置行**：未直接读到（Desktop 组装在应用 asar 内）；`~/.dsh/storages` 为 json root、各 domain 用何种 layout 由实测目录与升级文档推得。

---

## F. 给 dsh-soul M0/M5 的最小落地路径（一屏版）

- Host：ESM 包 `dsh-soul`，`package.json` 带 `dsh.bundle.patch` 与 `dsh.client {platform:'web'}`；`apply(ctx, config)` 里 `import { DatabaseSync } from 'node:sqlite'` 打开 `$DSH_HOME|~/.dsh` 下 `state/dsh-soul/soul.sqlite`（WAL；FTS5 trigram 虚表）；`ctx.effect` 关库。
- 路由：`if (ctx.get('webServer') === undefined) ctx.inject(['webServer'], mount)`；`webServer.register({kind:'exact', path:'/api/dsh-soul/panel', handler})` 等；路由默认 `auth`（required），**不设 anonymous**；每个 handler 自做 `isLoopbackHost` + 读 GET/写 POST 的 same-origin 守卫 + JSON content-type + 64KB body 限长；响应 `{ok:true,...}` / `{ok:false,error}`。
- Client：预构建 classic `lib/client.js`，`window.__ModuleLoader__.load({id:'dsh-soul', factory})`，`require('react')`；`exports = {name:'dsh-soul', inject:['slots'], apply(ctx){ ctx.slots.inject('settings.section', () => ctx.slots.register({name:'settings.section', id:'dsh-soul', order:150, label:()=>'记忆'}, Panel)) }}`；Panel 用 `fetch('/api/dsh-soul/panel')` 轮询 + inline styles 引用 `--dsw-alias-*` token。
- 配置：Config 用 DSH 配置 schema（参考 video-read 的 Config/package 约定），面板写配置走 `ctx.configEditor.edit(ctx.fiber.entry, ...)`；绝不手写 profile 的 patch。
- 证据强度总评：A 的“无路径 API/默认 ~/.dsh/storages/JSON 后端”＝实测+源码+文档三重；A 的“自己建目录”＝源码先例+实测目录；B 的“路由签名/默认 401”＝实测+源码+文档；B 的“模型触达不到”＝实测（GET 无凭据 401）+推断（POST/凭据边界）；C＝实测 slot 目录+源码活样例；D＝官方文档原文+实测 configEditor+源码反例。
