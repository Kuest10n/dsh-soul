# M0 侦察：Host 模型服务 / 内部 HTTP 备选 / billion-context（第 3、9 项）

- 侦察员：recon-llm（只读）；时间：2026-12-25；运行版本：DSH 0.3.0-rc.5 桌面版，当前 GUI `http://127.0.0.1:60159`。
- 证据标记：**实测** = 本会话 `cordis_inspect` / `plugin_manager list_plugins` / 直接读取已安装包源码或 profile 文件；**源码** = 读 asar 内官方包 `src`/README 或 npm 包 `dist`；**文档** = `.dsh-ref` 提取文档；**推断** = 由前几者推出的工程结论，未经运行验证。
- 下文 `<workspace>\.dsh-ref\...` 指已提取的官方文档；asar 成员路径指 `<DSH_INSTALL>/resources/app.asar` 内路径（用 `.asar-tmp\list.cjs` / 自写只读脚本读出，未改 profile）。

---

## 0. 结论速览

| 问题 | 结论 |
|---|---|
| 有没有 `ctx.llm.complete/chat/ask` 这类「system+user → 文本」便捷入口？ | **没有。** `llm` 服务只有 17 个方法，生成侧只有 `stream(options): AsyncIterable<StreamChunk>` 与一次性句柄 `prepareCall(...).stream(...)`（实测契约）。 |
| 怎么调？ | `ctx.llm.prepareCall({provider, model, maxTokens}, signal)` 拿到 `PreparedLlmCall`，再 `for await (const chunk of call.stream({...call.config, system, messages:[{role:'user', content:[{type:'text', text}]}], signal}))`，自己攒 `text-delta`、看 `finish`。必须 `inject: ['llm']`。 |
| 谁提供服务 / 用谁的凭据？ | provider 是已注册适配器的路由 id；本 profile 同时启用了 `llm-deepseek`（API key 适配器）、`llm-deepseek-account`（DeepSeek 账号）、`llm-pi-ai`（配置化多 provider）等插件（实测插件表）。`ctx.llm` 自己不做 HTTP、不读凭据；由 provider 对应适配器用自己的凭据发请求。插件走同一套适配器 = 复用当前账号/API key，请求真实打到模型厂商 = **会消耗用户配额/计费、内容会发给该厂商**；不经过任何 dsh-soul 自有服务器。 |
| 能不能直连本机内部 HTTP API 当备选？ | **不建议，等同不可行（作为插件功能）。** `/api` 要求经 `ConnectionAuthentication` 鉴权的 live Peer（Cookie），桌面端凭据由私有 parent–Host IPC 通道下发，插件拿不到；匿名路由也会做 Host/Origin 与来源策略检查。插件在进程内，直接用 `ctx.llm` 才是正路。 |
| billion-context 是谁？ | entryId `include:bili-native`，包 `billion-context@0.1.219`（另有常驻闸门 `include:bili-compaction-gate`），不是 Cordis 服务，靠工具名/命令名/插件 id 检测。 |
| 它与 dsh-soul 的重叠面？ | 它**不**向 systemPrompt 注入（源码 0 处 `systemPrompt`），但**占模型上下文预算**（压缩历史/占位摘要），并**包裹 `llm/stream` 与 fetch**、读 `session/title` 事件。dsh-soul 的提炼调用会穿过它。 |

---

## A. 第 3 项：Host 插件可用的模型服务

### A1. `ctx.llm` 真实契约（实测）

来源：本会话 `cordis_inspect({platform:"host", provider:"Service", method:"listService", input:{service:"llm"}})` 返回；与 `.dsh-ref\subsystems\llm-streaming.md:1059`「`ctx.llm` — `LlmRuntime`: The abstract `llm` service: an adapter registry plus a streaming model-call API, interceptable via the `llm/stream` waterfall.」一致。

- 服务描述原文：`The abstract 'llm' service: an adapter registry plus a streaming model-call API, interceptable via the 'llm/stream' waterfall.`
- 访问方式（契约原文）：硬依赖 `inject: ["llm"]` → `ctx.llm`；可选 `ctx.get("llm")` 且需判 undefined。**`llm` 是 Cordis 服务名（即注入键），不是 provider 名。**
- 全部方法（逐字签名，实测 17 个）：

```ts
registerAdapter(providers: string[], adapter: LlmAdapter): AdapterRegistrationHandle
@Remote listProviders(): LlmProviderInfo[]                         // { id: string; name: string }
registerConfigurableProviders(entries: readonly LlmConfigurableProvider[]): DirectoryRegistrationHandle
@Remote listConfigurableProviders(): LlmConfigurableProvider[]
registerModelDiscovery(settingsNs: string, discover: (request: LlmModelDiscoveryRequest, signal?: AbortSignal) => Promise<readonly LlmDiscoveredModel[]>): () => void
async discoverModels(settingsNs: string, request: LlmModelDiscoveryRequest, signal?: AbortSignal): Promise<LlmDiscoveredModel[]>
@Remote('discoverModels') async remoteDiscoverModels(settingsNs: string, request: LlmModelDiscoveryRequest, signal: AbortSignal): Promise<LlmDiscoveredModel[]>
providerRetryPolicy(provider: string): ResolvedRetryPolicy
imageRequestPricing(provider: string, model: string): LlmImageRequestPricing | undefined
imageRequestTarget(provider: string, model: string, image: ImageAttachmentRef): ImageRequestTarget
fileRequestText(ref: FileAttachmentRef): string
async listModels(provider: string): Promise<LlmModelInfo[]>
async isModelInCatalog(provider: string, model: string): Promise<boolean>
async resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>
async resolveCallConfig(config: LlmCallConfig, signal?: AbortSignal): Promise<LlmCallConfig>
async prepareCall(config: LlmCallConfig, signal?: AbortSignal, configure?: ConfigureCall): Promise<PreparedLlmCall>
stream(options: GenerateOptions): AsyncIterable<StreamChunk>
```

> **实测判断：没有 `complete` / `chat` / `ask` / `generateText` 之类的非流式入口。** 生成只能走 `stream` 或 `prepareCall(...).stream`。`listModels` 是查目录，不是生成。

- `LlmCallConfig`（实测声明）：`interface LlmCallConfig extends LlmCallControls { provider: string; model: string }`；`LlmCallControls = { reasoningEffort?: ReasoningEffortId; temperature?: number; maxTokens?: number; stop?: string[] }`。
- `GenerateOptions`（实测声明）：

```ts
export interface GenerateOptions<Purpose extends string = LlmRequestPurpose> {
  provider: string; model: string; reasoningEffort?: ReasoningEffortId;
  messages: RequestMessage[]; system?: string; tools?: ToolSchema[]; toolHistory?: ToolHistory;
  temperature?: number; maxTokens?: number; stop?: string[];
  signal?: AbortSignal; sessionId?: Branded<'SessionId'>; purpose?: Purpose;
}
declare const LlmRequestPurposeMap: {}   // 空接口，由各生产包做 declaration merging 扩展
```

  `RequestMessage = Message | RequestUserInput`，`RequestUserInput = { readonly role:'user'; readonly content: UserMessage['content']; readonly id?: never; readonly source?: never }`。`system` 字段的 `GenerateOptions` 注释（文档 `llm-streaming.md:813`）：「`GenerateOptions.system` serves direct one-shot callers such as title providers.」——**这就是官方给「一次性调用方」留的 system 通道**。
- `PreparedLlmCall`（实测）：`readonly config: LlmCallConfig`（defaults 已物化、深冻结）；`readonly retryPolicy: ResolvedRetryPolicy`；`readonly context?: { contextWindow: number }`；`readonly inputModalities?: readonly ModelModality[]`；`readonly systemPromptUpdate?: 'in-history'`；`readonly toolUpdate?: 'in-history' | 'addition-only'`；`readonly adapterDefaults: { reasoningEffort?: true; maxTokens?: true }`；`stream(options: GenerateOptions): AsyncIterable<StreamChunk>`。
  - 文档 `llm-streaming.md:887`：「Adapters disable library retries… direct `ctx.llm.stream()` callers remain single-attempt.」→ 超时/重试由调用方自己兜。
  - 文档 `llm-streaming.md:891-914`：prepared call 捕获「注册时的适配器」，「Dispatch this call once … reuse or mismatch fails with `INVALID_PREPARED_CALL`」，即**一次准备只能流一次**；要重试必须重新 `prepareCall`。
  - **重要**：`GenerateOptions.provider/model` 必须与 `call.config` 一致（`{...call.config, ...}` 最稳）。
- `StreamChunk`（实测联合类型，全部成员）：

```ts
| { type:'block-start'; index:number; blockType: ContentBlockType }
| { type:'text-delta'; index:number; text:string }
| { type:'reasoning-delta'; index:number; text:string }
| { type:'tool-call-delta'; index:number; id:ToolCallId; name?:string; argumentsDelta:string }
| { type:'block-end'; index:number; block: ContentBlock }
| { type:'usage'; usage: TokenUsage }       // { inputTokens, outputTokens, totalTokens?, cacheReadTokens?, cacheWriteTokens?, reasoningTokens? }
| { type:'finish'; reason: FinishReason; replayState?: ReplayEnvelope }
```

  `FinishReason`（实测）：`{kind:'stop'} | {kind:'tool-calls'} | {kind:'max-tokens'} | {kind:'aborted'; failure: LlmFailure} | {kind:'error'; failure: LlmFailure}`；`LlmFailure = { message:string; code:string; status?:number; providerRetryAfterMs?:number; requestId?:ProviderRequestId; offloadImages?:number }`。
- `stream()` 契约说明（实测原文）：「Adapter selection, dispatch, and iteration failures become terminal `error` or `aborted` finish chunks; middleware, nested-call, cleanup, and consumer failures remain thrown.」→ **provider 报错时循环正常结束，不抛异常**，必须检查 `finish.reason.kind`；`llm/stream` 中间件抛错才会 throw。
- 适配器侧契约（只读参考）：`abstract class LlmAdapter { abstract stream(options: GenerateOptions): AsyncIterable<StreamChunk>; listModels(provider); resolveModel(provider, model, signal?); async prepareCall(provider, model, signal?) … }`（实测 referencedTypes）。

### A2. 官方已有的「非流式调用方」范本：会话自动起标题

（源码：asar `dsh/node_modules/@deepseek-ai/dsh-session-title-llm/src/index.ts`；另 `@deepseek-ai/dsh-session-title-first-prompt-llm/src/index.ts`）

- 该插件 `export const inject = ['sessionTitle', 'llm', 'sessions']`，并注册 provider 调用 `executeSessionTitleLlm(ctx, resolved, request, titleProvider, {system, input, messageSeqs, selectReasoningEffort})`（签名 `Promise<SessionTitleLlmResponse>`）。
- 它做的就是「流式拼成非流式」：`const call = await ctx.llm.prepareCall({...route, maxTokens}, callDeadline.signal, (controls, model) => ({...controls, ...(effort === undefined ? {} : {reasoningEffort: effort})}))`；然后

```ts
const options = deepFreeze({ ...call.config, messages, system: prepared.system,
  sessionId: request.session.id, purpose: 'session-title', signal: callDeadline.signal })
const assembler = new BlockAssembler()
for await (const chunk of call.stream(options)) { callDeadline.signal.throwIfAborted(); assembler.push(chunk) }
```

  再用 `extractTextContent(response.blocks, { separator: ' ' })` 取文本；对 `finish.kind` 做分支：`stop` 接受、`tool-calls` 视为非法输出、`max-tokens` 视为截断失败、`error/aborted` 取 `failure.code`。超时用工程内 `deadline(signal, timeoutMs, 'SESSION_TITLE_TIMEOUT')`。
- **对我们的启示**：官方自己也没有「非流式 API」，标题插件就是先例；`purpose` 与 `message source kind` 都是靠 **declaration merge** 注册的（`LlmRequestPurposeMap` 为空接口，由 `dsh-session-title-llm` 合并进 `'session-title'`）。**推断**：dsh-soul 若要带 `purpose: 'dsh-soul-extract'` 或自定义 `source.kind`，需要在自己的类型里做同样 merge（TS 侧）；运行时是否强校验未验证，保守做法是 **不传 `purpose` / 不传 `sessionId`、用 `RequestUserInput` 形态的 user 消息**（无需 source）。

### A3. 推荐实现：60 秒超时的 JSON 提炼调用

最小参数：`provider`、`model`、`messages`（至少一条 user）、`system`、`maxTokens`、`signal`、可选 `temperature`。不需要 `tools`、`sessionId`、`purpose`、`sessionTitle` 等服务。

```ts
// export const inject = ['llm']  （若还要读默认模型：inject: ['llm', 'agentDefaultModel']，或 ctx.get 可选）
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-llm'   // 服务类型合并（包名以 asar 内为准）

interface ExtractInput { system: string; user: string; provider: string; model: string }

async function extractJson(ctx: Context, input: ExtractInput, timeoutMs = 60_000): Promise<string> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    // 1) 准备（会解析模型能力、套默认值；不绑定就发不出去）
    const call = await ctx.llm.prepareCall(
      { provider: input.provider, model: input.model, maxTokens: 2048, temperature: 0 },
      ac.signal,
    )
    // 2) 一次性的流式请求；system 走 GenerateOptions.system
    let text = ''
    let finish: { kind: string; failure?: { code: string; message: string } } | undefined
    for await (const chunk of call.stream({
      ...call.config,                       // provider/model/maxTokens/temperature 必须与 call.config 一致
      system: input.system,
      messages: [{ role: 'user', content: [{ type: 'text', text: input.user }] }],
      signal: ac.signal,
    })) {
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'finish') finish = chunk.reason
      // 忽略 reasoning-delta / tool-call-delta 等
    }
    if (ac.signal.aborted) throw new Error('DSH_SOUL_EXTRACT_TIMEOUT')
    if (finish === undefined) throw new Error('DSH_SOUL_EXTRACT_NO_FINISH')
    if (finish.kind === 'max-tokens') throw new Error('DSH_SOUL_EXTRACT_TRUNCATED')
    if (finish.kind !== 'stop') throw new Error(`DSH_SOUL_EXTRACT_FAILED:${finish.kind}:${finish.failure?.code ?? ''}`)
    return text
  } finally { clearTimeout(timer) }
}
```

要点 / 坑（实测契约 + 推断）：
1. **单个 AbortSignal 同时给 `prepareCall` 和 `stream`**；`prepareCall` 阶段也要在超时预算内。`ctx.llm.stream()` 不自动重试，所以超时/失败由 dsh-soul 自己决定是否重试一次（重试需**重新** `prepareCall`，prepared call 只能消费一次）。
2. **`finish.kind === 'error'` 不是异常**；`failure.code` 例如适配器错误码，`status` 可能带 HTTP 状态。`finish.kind === 'max-tokens'` 表示 JSON 被截断，应视为失败而不是拿去 `JSON.parse`。
3. `JSON.parse` 前做防御：去掉 ```json 围栏、取第一个 `{` 到最后一个 `}`；模型若输出 `reasoning` 块不会进 `text`，但要靠 prompt 要求「只输出 JSON」。
4. `maxTokens` 既可在 `prepareCall` 的 config 里给（成为 `call.config.maxTokens`），也可由 `configure(controls, model)` 调整；`call.adapterDefaults` 告诉你适配器自己会不会补 `maxTokens`。
5. 模型选择：`agentDefaultModel.currentSelection(): ModelSelection`（实测：「a detached provider, model, and optional reasoning selection」，需 `inject: ['agentDefaultModel']` 或 `ctx.get`）能拿当前默认；更稳的是 dsh-soul 自己的 Config 里放 `provider`+`model`（成对，缺一不可），缺失时回退 `currentSelection()`。**（推断）** `currentSelection()` 给出的是用户当前选的模型，用户可能选了非 DeepSeek provider，提炼调用会跟着走该 provider。
6. `listModels(provider)` 可用于设置面板列模型；`resolveModelInfo(provider, model)` 可读 `context.contextWindow`、`defaultMaxTokens` 来预算输入长度（billion-context 自己也这么用，见 C）。
7. `reasoningEffort`：若默认模型是推理模型，可在 `configure` 里按 `model.reasoning` 选择降档或关掉，避免思考 token 吃光 `maxTokens`（推断）。

### A4. 谁在提供模型 / 凭据 / 计费 / 外发

- **服务侧**：`ctx.llm` 是抽象的适配器注册表 + 流式门面，本身不发 HTTP（实测描述 + `LlmAdapter` 契约）。真正发请求的是各适配器包。实测 `plugin_manager list_plugins` 中激活的相关条目：
  - `include:llm` → `@deepseek-ai/dsh-llm`；`include:llm-deepseek` → `@deepseek-ai/dsh-llm-deepseek-api-key`；`include:llm-deepseek-account` → `@deepseek-ai/dsh-llm-deepseek-account`；`include:llm-pi-ai` → `@deepseek-ai/dsh-llm-pi-ai`（还看到 `deepseek-account`、`deepseek-auth`、`credentials` 等条目）。全部 `enabled:true, fiberPhase:"active"`（实测）。
  - 所以本机同时具备「DeepSeek 官方 API key / DeepSeek 账号 / pi-ai 多 provider」通路；**具体某个模型由哪个 provider 服务，取决于 provider id**（如 `deepseek` 走官方适配器、pi-ai 的 provider id 由配置决定）。报告只认 provider id，不猜 id 字符串。
- **凭据**：适配器在发请求时从凭据/账号服务取（`credentials` 服务在列；`LlmConfigurableProvider` 有 `nativeAuth?: { env: readonly string[]; oauth: boolean }`）。**dsh-soul 不接触也不应读取任何 key；填 `provider`+`model` 即可复用当前登录/配置。** 官方标题插件与所有内置入口（compaction、翻译等）都是这么用的（源码/实测），说明插件级调用在架构上是被允许的。
- **计费/外发**：这是真实的模型请求，消耗该账号/该 key 的额度并可能计费（与用户正常对话同一条通道，不走任何新的第三方）。**每次提炼都会增加 token 消耗**，dsh-soul 必须做频控（每会话/每 N 轮/去抖/可关闭）并在设置里明示。请求的 `system`/`user` 是对话内容，会发给该 provider —— 与用户本来就在用同一 provider 对话，但若用户把默认模型换成别的厂商（pi-ai），提炼内容就发往别的厂商；**建议在设置中提供「提炼所用 provider/model」显式选项，默认跟随当前默认模型，并展示数据去向**（推断，产品决策）。
- **额外一层（重要）**：billion-context 用 `installNativeFetchIntercept` 等包裹模型 HTTP 流量并监听 `llm/stream`（源码，见 C）。**推断**：dsh-soul 的提炼请求在运行时也会经过它（它按请求体大小/上下文窗口决定是否压缩）；对小体积 JSON 提炼 prompt 影响可忽略，但调试时可能看到 bili 的日志/头。
- **凭据是否经 dsh-soul**：否。不要自建 `fetch` + API key 的备用通路（会与用户的账号登录、套餐、代理设置脱节）。

### A5. 是否要 `inject: ['llm']`

- **要。** 实测契约：硬依赖写法就是 `inject: ["llm"]` → `ctx.llm`；可选写法 `ctx.get("llm")` 且判 undefined。`llm` 内置插件（`include:llm`）恒在，`inject` 不会拖慢加载；若 dsh-soul 还想读默认模型，加 `'agentDefaultModel'` 或对后者用可选读取。若不需要默认模型，只注入 `'llm'` 即可。

---

## B. 内部 HTTP API 能不能当备选？——**作为插件功能不可行，且没必要**

证据（源码/文档）：
1. `.dsh-ref\api-gateway.md:126-128`：Remote 调用走 Connection 的 `/api` 路由；HTTP 载体映射为 `POST /api/<namespace>/<method>`，body 为 `{args}`；「The Connection performs the unified trust check for `/api` before the HTTP bridge」「Typert Gateway claims only two-segment endpoints that have a strict descriptor or active SRC marker… other requests return 404」；流式方法是 `/api/remote.mux` WebSocket（`:60`）。
2. `.dsh-ref\subsystems\web-server.md:53-59,114`：每条路由有 `auth`（`anonymous`/`required`/`deny`）；`required` 无凭据 → 401，未决定且 required → 503；匿名路由「skip credential verification but still pass active Connection source checks」。`dsh web` 默认 loopback，Connection 在匹配的匿名与鉴权路由上都检查 Host/Origin，绑定地址与 `--trusted-host` 决定接受哪些浏览器 Host。
3. asar 成员 `dsh/node_modules/@deepseek-ai/dsh-client-connection/README.md`「Browser authentication and request trust」节：「**Every Host RPC method and WebSocket stream requires an authenticated Peer.**」凭据核验交给 `ConnectionAuthentication`，其 Provider 由插件通过 `ctx.connection.authentication.register(provider)` 注册；`connection.authentication.authenticate(request)` 只做凭据核验；`ctx.connection.browserPeer` 仅给受信任的进程内调用方。同节：「Desktop uses this hook to lock new API work during an approved installation…」。
4. asar 成员 `dsh/node_modules/@deepseek-ai/dsh-host-authentication-token/README.md`：默认 Token 插件持有进程 launch token 与 Cookie 签名密钥（凭据记录 `client-connection/browser-session` 存在 Credentials 里）；浏览器用带 token 的启动 URL 换 HttpOnly Cookie；API 客户端用 `GET /connect?token=...&interactions=none` 换独立 API Cookie，且**一个 API Peer 只允许一条 `/api/remote.mux` 连接，Socket 一关 Cookie 立即吊销**（`client-connection README` 亦有同述）。「Desktop can mount this Provider alongside its private-credential Provider.」——桌面端另有 Provider，用私有 parent–Host IPC 下发的凭据（`.dsh-ref\subsystems\web-server.md:118`：「Desktop registers a separate Provider using a credential delivered over its private parent–Host IPC channel」）。

结论：
- **不可行点**：插件进程内若要直连 `http://127.0.0.1:<port>/api/...`，需要一张有效 Cookie/API Peer；launch token 只在 Host 启动/WebApp 手里（桌面端还有 IPC 私有凭据），插件去抓它属于绕过凭据边界。匿名路由虽有（如 `/connect`、静态资源），但 `/connect` 仍要 launch token；其余匿名路由与业务 API 无关。即使拿到浏览器 Cookie，也受桌面安装锁等 `connection/request` 中间件约束。
- **没有收益**：插件在 Host 进程内，`ctx.llm` 就是这些 Remote（`@Remote listProviders` 等）背后的同一个对象；走 HTTP 只是多一层序列化，且还要自己实现 `/api/remote.mux` 流协议。
- **建议**：只把 `ctx.llm` 当唯一模型通路；`/api` 仅作为「GUI 面板/外部调试」的知识留存。当前 GUI 是 `http://127.0.0.1:60159`（运行时上下文），本侦察**未**发送任何带凭据的请求去验证。
- 备选（若 `llm` 不可用，如宿主非 DSH 或测试环境）：自建 `OpenAiCompatible` 直连 + 用户自填 baseURL/key 的降级适配器——只在 `ctx.get('llm') === undefined` 或用户显式配置时启用；不要读 DSH 内部凭据文件。

---

## C. 第 9 项：billion-context 插件

### C1. 身份（实测 `plugin_manager list_plugins`，共 319 条，offset 200 页可见）

| 字段 | 值 |
|---|---|
| entryId | `include:bili-native`（主插件，`fiberPhase:"active"`, `enabled:true`, `patchId:"bili-native"`） |
| moduleName / npm 包名 | `billion-context` |
| version | `0.1.219`（`C:\Users\<user>\.dsh\profiles\desktop\package.json` 依赖 + 包内 `package.json`） |
| 第二入口 | entryId `include:bili-compaction-gate`，moduleName `billion-context/dsh-compaction-gate`（`patchId:"bili-compaction-gate"`，active） |
| 源码名导出 | `dist/agent/dsh-native.js` 全文只有一个 `var name="bili-native"`，`inject=["tools","commands","agents"]`；闸门 `dist/agent/dsh-compaction-gate.js` 导出 `name="bili-compaction-gate"`、`inject=[]` |

- 它**不注册任何 Cordis 服务**：本会话 `Service.listService` 全量目录里没有 bili/memory/soul 相关服务；检测只能靠工具名、命令名、插件 id 或 loader entry。`bili` 主插件通过 `ctx.tools.register`、`ctx.commands.register`、`ctx.webServer.register` 及 `ctx.on("session/created"/"session/event")` 工作（源码 grep：`ctx.on("session/event"` 1 次、`ctx.on("session/created"` 1 次、`ctx.commands.register(` 2 次、`ctx.tools.register(` 1 次、`ctx.webServer.register(` 2 次）。
- 注释/提示：`dsh.bundle.patch.yml` 说闸门放在独立常驻条目里，「disabling bili-native leaves gate alive」——**不要把 `bili-compaction-gate` 当成可选项关掉**。

### C2. 它注册的全部工具名（实测：本会话 `cordis_inspect Tool.listTools` 的可见工具表，过滤出 bili 的）

| 工具名 | 用途（来自源码/运行行为） |
|---|---|
| `compress` | 压缩一段对话/历史为摘要（bili 核心） |
| `decompress` | 还原压缩块（`decompress({blockId})`，`full:true` 取原文，`imageRef` 取图） |
| `search_context` | 在压缩块摘要里按关键词找块 |
| `acp_status` | 等价 `/acp` 命令：显示 bili 压缩状态/引擎面板 |
| `acp_cache` | 等价 `/acp-cache` 命令：prompt-cache 对账报告 |
| `acp_read_original_image` | 读取被降采样/折叠前的原图 |

- 另有命令（非工具）：`acp`、`acp-cache`（`ctx.commands.register({name:"acp",…})`、`{name:"acp-cache",…}`，源码）。
- 工具是**动态注册**的：源码 `registerTools` 用 `fetchManifest(base, "anthropic")` 从 bili 旁路代理取 manifest，然后 `ctx.tools.register`；代理不可达时 `bili: proxy is down — recovery in progress, retry shortly`（源码）。
- 本会话工具表里还出现过一个 `soul_m0_probe`——那是同组 M0 探针临时注册的，不是 bili 的。

### C3. 它会不会注入 systemPrompt / 占上下文预算 / 读写同一批会话事件？

- **systemPrompt 注入：没有。** `grep -o 'systemPrompt' dist/agent/dsh-native.js` = 0 次；`system-prompt` = 0；`context-inject` = 0（实测）。它不往 system 提示里塞任何「便签」；它注册的 6 个工具会占工具 schema 预算（很小），再加上工具说明会在 system 提示的工具区体现。
- **占上下文预算：会，但方式不同。** 它把被压缩的历史替换成 `acp_summary_*` 占位（源码 `hostMsgIdsOf` 以 `acp_summary_` 前缀识别自己生成的摘要），并通过旁路代理改写实际发给模型的 HTTP 请求体来插入/保留压缩摘要；同时读 `ctx.llm.resolveModelInfo` 取 `contextWindow`/`maxOutput` 上报给代理做窗口判定（源码 `refreshModelInfo`）。`dsh.compaction` 的自动压缩被 `auto:false`、`/compact` 禁用，由 bili 接管（`dsh.bundle.patch.yml`）。→ **它决定模型实际看到的历史形态**，因此 dsh-soul 若从 `ctx.llm` 的请求侧去「读上下文」会看到 bili 改写后的版本；应从会话事件（`ctx.sessions`）而不是从模型请求体读取历史（推断）。
- **会话事件：只读，不写。** 源码里 `ctx.on("session/created", session => seedDshSessionTitle(session))` 与 `ctx.on("session/event", (session, event) => { if (event?.type !== "session/title") return; … reportDshSessionName(…) })`；没有 `sessions.append` / `session/append`（grep 0 次）。它用 `ctx.sessions.get/list` 与 `ctx.sessionTitle.get` 读会话标题，然后 `POST ${base}/__bili/plugin/session-name` 报给旁路代理。它包装 `llm/stream`（源码出现 3 次）与 native fetch 拦截（`installNativeFetchIntercept`）来修改模型请求并归属会话（`dispatchScope` AsyncLocalStorage + `ctx.agents.currentInitiator`）。
- **对 dsh-soul 的消息事件无写冲突**：它不改写 DSH 的会话事件存储（改的是模型线上载荷），所以 dsh-soul 照常往会话事件写/读不会与它抢写同一个存储；但**模型看到的上下文 ≠ 会话事件里的原文**，两者要分清。
- 它还会注册两个 `webServer` 路由（`originRoute`、`adminRelayRoute`，后者在 `adminRelayEnabled()` 时才开；源码），属内部管理面，与 dsh-soul 无关。

### C4. 给 dsh-soul 的共存建议

1. **检测「它在场」**（按可靠度从高到低，全部可用「实测/源码」依据）：
   - 工具表：`ctx.tools` 里是否有 `compress`/`decompress`/`search_context` 且同时存在 `acp_status`（单看 `compress` 可能与别家冲突，组合最稳）。
   - 插件/loader：`ctx.loader` 条目里找 `moduleName === 'billion-context'` 或 `patchId === 'bili-native'` / `'bili-compaction-gate'`（实测 entryId 为 `include:bili-native`）。
   - 命令：`acp` / `acp-cache` 已注册。
   - 不作为检测：Cordis 服务名（它没有）。
2. **不要碰它的状态**：不调用、不重注册、不注销它的 6 个工具；不依赖 `compress` 的名字空间；不把它的 `acp_summary_*` 消息当用户原文提炼（dsh-soul 的提炼输入应过滤 `id.startsWith('acp_summary_')` 的合成消息，源码里 bili 自己也这么过滤）。
3. **不要在 llm 层跟它抢改写**：dsh-soul 若也要挂 `llm/stream` 或改写请求体，可能与其 fetch 拦截叠加；提炼调用只需读响应、不改请求，天然安全。**若要给提炼调用打标记**（便于日志区分），只能走 `GenerateOptions.purpose`（需 declaration merge）或自带前缀的 prompt，不要伪造 `sessionId`。
4. **上下文预算错峰**：bili 压缩后用 token 预算更宽，dsh-soul 的注入（便签/记忆）若走 `systemPrompt.section` 会**被算入 bili 的窗口判定**；建议 dsh-soul 的注入保持固定的硬上限（与 dsh-memory 的预算告警类似），并尊重 `ctx.tokenMeter`（在服务目录里，`contextPressure`/`measure`）的剩余量。
5. **故障隔离**：bili 代理挂了会走 "wire mode"（不压缩但照常直连模型，源码注释 `model traffic goes direct (uncompressed)`）；dsh-soul 提炼调用不应因 bili 不可用而失败，直接依赖 `ctx.llm` 即可（`llm/stream` 中间件如果抛错才会传递，所以不要把 bili 故障当作 dsh-soul 故障）。
6. **给用户的可观测性**：dsh-soul 状态里应显示「检测到 billion-context：是/否」以及「本会话使用了压缩摘要」提示，避免用户以为记忆与压缩互相覆盖。

---

## D. 附注：dsh-memory（`@restregular/dsh-memory@0.61.1`）与本项目的重叠

**一句话**：它已是一个活跃的本地记忆系统（`entryId: include:dsh-memory`，`moduleName: @restregular/dsh-memory`，`enabled:true, fiberPhase:"active"`，实测），提供 JSONL 本机存储、本机向量/词法检索、自动召回、`kind: rule` 常驻系统提示、作用域/审批/屏蔽、可视化面板，并把九个模型工具注册进同一工具表 —— 实测工具名：`memory_save`、`memory_search`、`memory_list`、`memory_get`、`memory_forget`、`memory_scopes`、`memory_block`、`memory_hooks`、`memory_move`（README 写「八个工具」，运行期多一个 `memory_move`，实测）。它与 dsh-soul 在「跨会话记忆 + 召回注入 + 工具面」上功能高度重叠，dsh-soul 若并存需明确差异定位（如在 systemPrompt 注入形态、与 bili 压缩的配合、或更轻量的自动提炼），并避免注册同名 `memory_*` 工具；此外它的注入同样占系统提示预算（与 C4 第 4 点同）。

（dsh-memory 的 README 与运行期工具表一致；其 `cordis.patch.yml` 注释也写明「provider + model tools + recall injection + panel server/client same package」。）

---

## 未决问题 / 局限

1. **provider id 具体字符串未逐一实测**：`listProviders()` 的返回值本会话没有直接调用（cordis_inspect 只给契约，不给运行数据）；需要 dsh-soul 实现时用 `ctx.llm.listProviders()` 或 `agentDefaultModel.currentSelection()` 实测当前 id 与可选模型。
2. **`purpose` / `sessionId` 是否被 bili 或 DSH 校验**：未做运行实验；建议先不传。另 `ctx.llm.prepareCall` 返回的 `PreparedLlmCall.adapterDefaults` 是否含 `maxTokens` 默认值取决于适配器，需在实现时读取。
3. **`agentDefaultModel.currentSelection()` 返回的 `ModelSelection` 字段**只有描述（provider/model/可选 reasoning），未看类型源码；使用时按 `sel.provider`/`sel.model` 取值前应先 `console.log` 一次确认真实键名。
4. **`ctx.sessions` 的事件接口**未展开（不在本任务范围），只确认 bili 用 `session/created`、`session/event`、`session/title` 且只读。
5. 本报告未改 profile、未安装/启停任何插件、未发任何带凭据的网络请求；所有写入仅此文件。
