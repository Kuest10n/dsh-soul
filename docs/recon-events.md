# dsh-soul M0 侦察报告：事件 / systemPrompt / 工作区 / 注册表 / 历史会话

- 侦察时间：2026-12-25（本机 DSH 0.3.0-rc.5 桌面版，profile=desktop）
- 侦察员：recon-events（只读；本文件是唯一写入）
- 证据来源三类：
  1. **实时**：`cordis_inspect` 查询正在运行的 Host（`host Service.listService`、`host Event.listEvents`），2026-12-25 实测输出；
  2. **文档**：`<workspace>\.dsh-ref\` 下由安装包提取的官方文档（下文路径相对该目录）；
  3. **源码**：`<DSH_INSTALL>/resources/app.asar` 解包只读得到的 `@deepseek-ai/dsh-*` 源文件（只读，行号来自该源码），与文档冲突时以实时/源码为准并注明。

---

## 0. 速览结论

| 项 | 结论 | 采用方案 |
|---|---|---|
| 4 事件 | **可用**（但要注意：会话“删除”没有事件；“消息完成”是 session 事件不是 Cordis 事件） | 主监听 `ctx.on('session/event', …)` + `ctx.on('agent/status', …)` + `ctx.on('agent/created', …)`；删除不可监听，最多用 `api-session/removed`/`session/disposed` 做弱信号 |
| 5 systemPrompt | **可用**：`section()` 同步签名已确认，回调在每次模型请求的 assemble 阶段求值，上下文里**有 agent/session**，但**拿不到“本次待发用户消息”**（assemble 早于 pre-step 且早于 claim；`AssembleContext` 无 messages/inbox 字段） | 提醒段落放进 section：静态指南 + `ctx.workingDirectory.get(agent.session)` 等即可；要“当前用户消息”必须去 `agent/pre-step` waterfall（payload.messages 里有已 claim 的 UserMessage），或改为提示词引导模型调 `memory_search`。**不要**指望 section 回调读 inbox（claim 在 assemble 之前，inbox 已空） |
| 6 工作区路径 | **可用**：`ctx.workingDirectory.get(agent.session)`（同步，字符串）；或 `session.header.cwd`；或 section 的 `context.agent.session.header.cwd` | `ctx.workingDirectory.get(session)` 优先 |
| 7 工具与服务列举 | **可用**：`ctx.tools.getAll(agent)`（注意 PTC root 下只有 `run_code`；native root 下是全部可见工具）；已加载插件用 `ctx.pluginManager.listPlugins()` | `ctx.tools.getAll(agent)` + `ctx.pluginManager.listPlugins()`（`@Remote` 但可进程内直接 await） |
| 额外 历史会话 | **可用**：`ctx.sessionQuery` 服务（`listSessions`/`readSession`/`listEvents`/`searchEvents`/`readEvent`/`observeSession`/`readSurface`…），无需审批；落盘位置 `C:\Users\<user>\.dsh\sessions\--<编码的cwd>--\session-<uuid>\session.v3.jsonl.zstd` | `ctx.get('sessionQuery')`（可选依赖，判空）或 `inject:['sessionQuery']`；读历史用 `readSession(id)` / `searchEvents({sessionId, query})` |

---

## 1. 第 4 项：四类事件的确切名字、时机、payload

### 1.1 先分清两类“事件”
- **Cordis 事件**（可 `ctx.on('name', fn)` 监听）：由 `cordis_inspect(host Event.listEvents)` 列出（本次实测目录共 ~120 个，见下）。
- **Session 事件**（append-only 日志里的 `SessionEvent`，只能通过 `ctx.on('session/event', (session, event) => …)` 或读日志拿到）：`assistant/message`、`turn/end`、`user/message`、`tool/result` 等都属于这类，**它们不是 Cordis 事件名**，不能 `ctx.on('assistant/message')`。

Session 事件类型全集（实时 `Service.listService sessionQuery` 返回的 `SessionEventMap`，同 `subsystems/session.md`）：
`turn/start{turn}`、`turn/end{turn, reason:TurnEndReason}`、`step/start{turn,step}`、`step/end{turn,step}`、`user/message`(UserMessage)、`developer/message{turn,step,message,headerSeq?}`、`system/message{turn,step,message}`、`assistant/message{turn,step,message,stream,usage?,interrupted?}`、`assistant/attempt{turn,step,stream}`、`tool/call{turn,step,callId,name,arguments}`、`tool/result{turn,step,message,error?,meta?}`、`request/header{header,reason,startsSeries?}`、`request/context`、`session/end-seed` 等。
`TurnEndReasonMap`：`completed` / `aborted{reason:AgentCancelCause}` / `blocked` / `error{error:LlmFailure}` / `max-tokens` / `interrupted` / `forked`。

**推荐的总入口**：
```ts
ctx.on('session/event', (session, event) => { /* session: Session, event: SessionEvent */ })
```
实测签名（`host Event.listEvents`）：
```
'session/event'(this: Scoped<Session>, session: Session, event: SessionEvent): void
description: "Post-commit, fire-and-forget append feed."   mode: emit
```
它是“提交后、不等待”的广播，所有 session 追加都会来（含 `user/message`、`assistant/message`、`turn/end`、`tool/*`）。插件里先用 `event.type` 过滤即可。注意它是同步 fire-and-forget：回调里不要做长耗时（DB 写入请排队/异步）。

### 1.2 消息完成
- **没有**名为 `assistant/message` 的 Cordis 事件（实测 `listEvents` 目录中不存在；只有 `agent/assistant-stream` 流式帧）。
- “一条助手消息完成” = session 事件 `assistant/message`：payload 是 `{ turn:number; step:number; message: AssistantMessage; stream: AssistantStreamRecord[]; usage?: TokenUsage; interrupted?: true }`，通过 `ctx.on('session/event', (session, event) => { if (event.type === 'assistant/message') … })` 拿到（`event.data.message` 就是 AssistantMessage，含 content blocks：text/reasoning/tool-call 等；`MessageBase` 有 `id/role/source/content` 等字段，`AssistantMessage.source: {kind:'model',provider,model}`）。
- 源码佐证（`dsh-agent-loop/src/agent.ts`）：正常路径在流结束后、工具调用前 append `assistant/message`（约 555–564 行）；被中断的助手消息带 `interrupted:true` 在 486–500 行 append。所以模型调工具的那一步**也会**发一条 `assistant/message`（带 tool-call block），不是只发最终答复。若只需要“最终答复”，要结合 `turn/end`（`reason.kind==='completed'`）或判断最后一条 assistant 无 tool-call。
- 备选：`agent/assistant-stream`（`{agent, frame}`）是增量流，不用于落库；“turn/end”只表示一轮结束，不等于消息。
- **结论：可用。用 `session/event` 过滤 `assistant/message`（若按“一轮结束”记忆，用 `turn/end` + `reason.kind`）。**

### 1.3 会话空闲（agent 变为 idle）
实时目录：
```
'agent/status'(this: Scoped<Agent>, payload: { agent: Agent; status: AgentStatus }): void   mode: emit
description: "Agent status changed (`idle` ⇄ `running`)."
```
`AgentStatus` 源码（`dsh-agent/src/runtime-types.ts`）为 `'idle' | 'running'`。仅在状态**真正变化**时 emit（`agent.ts:158-165` setPhase）。所以“完成一轮→空闲”就是 `payload.status === 'idle'`。

另外两个可组合的信号：
- `agent/turn-stopping`（serial）：`{ agent, turn, signal }`，“The turn is about to close: the model owes no response…”，在关闭 turn 之前发（`agent.ts:378`），是**收尾钩子**（可 await），适合在会话进入空闲前做一次 flush/整理；但它不是“已空闲”。
- session 事件 `turn/end{turn, reason}`：一轮真正结束（`agent.ts:409` finally 内 append）。`reason.kind` 可为 completed/aborted/blocked/error/max-tokens/forked。注意 aborted（用户打断）时也会发 turn/end，需自行决定是否算“可记忆”。
- `agent/whenIdle()` 是轮询/等待 Promise，不是事件。
- 还有 `api-session/status'(sessionId, running:boolean)`（Web 层的镜像）与 `api-session/activity'(sessionId, updatedAt)`（“One user-authored durable message advanced Session list activity”）。

**结论：可用。`ctx.on('agent/status', ({agent,status}) => status==='idle' …)` 为主，`turn/end` 取结束原因，`agent/turn-stopping` 做收尾。**

### 1.4 agent 创建
实时目录：
```
'agent/created'(this: Scoped<Agent>, payload: { agent: Agent; source: SessionStartSource; signal?: AbortSignal }): undefined | Promise<undefined>   mode: serial
description: "An entered agent is ready for per-agent initialization after factory setup."
```
- `source: SessionStartSource` 区分来源（新建/恢复等；具体枚举值未逐一核对，属未验证点）。serial 模式意味着你的监听器可以返回 Promise，会阻塞后续监听器（慎用，保持快）。
- 相关的还有：`session/created'(this: Scoped<Session>, session: Session): void`（emit，“Read-only creation announcement after store entry”，即 Session 一进入 store 就发，比 agent 就绪更早）；`api-session/added'(summary: SessionSummary)`（Web 层，“A Session became visible or its Agent was created or disposed”）；`agent/disposed'(this: Scoped<Agent>, payload:{agent})`（agent 离开 registry，在 session detach 之前）。
- **结论：可用。`agent/created` 用于绑定 sessionId↔agent；`session/created` 可用于更早登记 session。**

### 1.5 会话删除
- 实时 `listEvents` 全目录中**没有** `session/deleted`、`session/removed` 之类删除事件；文档 grep（`subsystems/*.md` 全量）也没有 `deleteSession/removeSession` 的 API。
- 现有最接近的（都不是“删除”）：
  - `session/disposed'(this: Scoped<Session>, session: Session): void` — “Emitted once when an announced session leaves the store, including publication rollback, but never for an entry whose creation announcement did not begin.”（Session 离开内存 store：卸载/回滚，数据仍在磁盘）
  - `api-session/removed'(sessionId: SessionId): void` — “A Session left the live Host registry.”（只是离开实时 Host 注册表，如进程重启/关闭）
  - `workspace/session-archived'(request: SessionActivityRequest)`（parallel）— 工作区把会话**归档**后广播；`workspace/session-unarchiving`、`workspace/session-stop` 配套。归档 ≠ 删除，仍可读。
- 持久化侧：`subsystems/persistence.md:362`“events are contiguous from seq 0 and never rewritten”，日志文件只追加；`Session` 是 append-only。UI 上的“删除会话”在本版本里没有服务端事件，最多是归档/从列表隐藏，或直接删磁盘文件（那也不会发事件）。
- **结论：不可用（无删除事件）。** 建议：dsh-soul 的记忆生命周期不依赖删除事件——记忆按 sessionId 存，靠检索时校验源会话是否还能读到（`sessionQuery.readSession` 抛错/返回）来判定孤儿，或只在归档事件 `workspace/session-archived` 时优化。若产品必须“删会话即删记忆”，需要另外跟 DSH 方确认 UI 删除的实际行为（未验证）。

### 1.6 其他对 dsh-soul 有用的事件（实测目录摘录）
- `agent/pre-step`（**waterfall**）：`payload: { agent: Agent; messages: UserMessage[]; turn: number; step: number; signal: AbortSignal; modelSelection: Readonly<ModelSelection> }`，`next: () => Promise<PreStepDecision>`。**这是唯一能在“请求即将发出”时看到本次用户消息的地方**（见第 2 节）。
- `agent/inbox/inserted` / `agent/inbox/claimed` / `agent/inbox/discarded`（emit，`{agent,message,…}`）：消息进入/被领取/丢弃。`agent/inbox/claimed` 有 `{agent, message, turn}`，是“用户消息被领用”的实时信号（但只对用户经 inbox 进入的消息；且它是 emit 不可改写）。
- `system-prompt/assemble`（waterfall）：`(this: Scoped<SystemPrompt>, assembly: PromptPresentation, context: AssembleContext, next)` — 可改 PromptPresentation；`system-prompt/change`（emit）指向 provider 变化。
- `agent/turn-stopping`、`agent/error`（`{agent,turn,step,error}`）、`agent/request-error`、`agent/disposed`。
- `tools/change`（emit，工具注册表变化）、`tools/execute`/`pre-execute`/`post-execute`/`result`（waterfall/emit，工具调用生命周期，可用于记录“记忆被用过”）。
- `plugin-manager/changed`、`session/flush`（parallel，持久化检查点）等。

---

## 2. 第 5 项（最关键）：`ctx.systemPrompt.section()` 完整签名与求值时机

### 2.1 签名（源码 `@deepseek-ai/dsh-system-prompt/src/index.ts`，经 app.asar 只读解包核对）
```ts
section(section: PromptSection): () => void        // 第 549 行；非有限 order 抛 TypeError；返回 disposer
getSectionOrder(name: SectionOrderKey): number      // 575，只接受已提交命名
getContextOrder(name: ContextOrderKey): number      // 584
context(context: PromptContext): () => void         // 594
variable(name: string, provider: …): () => void     // ~640
suppressRuntimeContext(): () => void                // 611
assemble(context: AssembleContext = {}): Promise<PromptAssembly>   // 695
refreshContext(assembly: PromptAssembly, context?: AssembleContext): PromptAssembly  // 663
```
`PromptSection`（同文件 65–100 行）：
```ts
interface PromptSection {
  readonly name: string;            // 必须唯一，即 section 的键
  readonly order: number;           // 升序；相等时按 name 的 code-unit 字典序（comparePromptSections: a.order - b.order || compareNames(a.name,b.name)）
  readonly text: string | ((context: AssembleContext) => string);  // 回调：在该 assembly 有效期间求值；字符串可含 {{variable}}（interpolate:false 关闭）；结果会 trim
  readonly interpolate?: boolean;
  readonly complete?: boolean;      // true = 唯一 system prompt，替代其他全部 section
  readonly replacement?: string;    // 文本变化时在旧→新之间插入的替换通知
  readonly retirement?: string;     // 取消注册时的退役说明
}
```
语义（源码 JSDoc + `subsystems/system-prompt.md`）：“nearest scope wins, then latest registration within that scope”（同一 name 按作用域就近、同作用域后注册覆盖先注册）；空文本 = 撤回该 section；`order` 是数值排序，不限于内置 key（内置 `SECTION_ORDERS`：HARNESS_IDENTITY -1000、DEPLOYMENT_PERSONA_PREFIX 0、PLAN_POLICY 500、TEAM_POLICY 600、PTC_ONLY 800、FILE_REFERENCE 900、TOOL_BASH 1000…TOOLS_SDK 5000、DELIVERABLE_FILE_REFERENCES 9000、STRUCTURED_OUTPUT 9900、HARNESS_SOURCE 10000、WEB_SURFACE 10100、DEPLOYMENT_PERSONA_SUFFIX 10200）。上下文类 `CONTEXT_ORDERS`：WORKING_DIRECTORY 100、SANDBOX_POLICY 110、APPROVAL_POLICY 115、SUBAGENT_DELEGATION 120、HARNESS_SOURCE 200、WEB_SURFACE 210、PLUGIN_CLIS 220。dsh-soul 的“记忆引导”section 建议放在 persona 之后、工具说明之前或之后自定（例如 order: 1500 或 9000 附近），必要时用负值贴近顶部。

`AssembleContext`：
```ts
interface AssembleContext { session?: Session; scope?: ScopeKey; signal?: AbortSignal }   // dsh-system-prompt 52–62
// 由 dsh-agent/src/runtime-types.ts:18-23 扩展：
interface AssembleContext { agent?: Agent; modelSelection?: Readonly<ModelSelection> }
```
**结论：section 回调拿到的 context 含 `agent`、`session`、`scope`、`modelSelection`、`signal`，但没有任何“当前待发消息/消息列表/inbox”字段。**

### 2.2 求值时机（源码 `dsh-agent-loop/src/agent.ts` preStep，285–311 行）
顺序（每次模型 step 之前，即每个 `step/start` 的 preStep）：
1. `const claimed = this.inbox.claim(target, position.turn)`（289 行）——把本轮要送的用户消息**从 inbox 取出**（claim 后 inbox 队列里不再有它们，只存在于 `claimed` 局部变量）。
2. `const assembly = await this.loopCtx.systemPrompt.assemble({ ...assembleContextFor(this, signal), modelSelection: selection, toolStep })`（295 行）——**此处求值所有 section 的 `text(context)` 回调并渲染出 system prompt**。
3. `agent/pre-step` waterfall（297–307 行）——payload 里才带 `messages: claimed`；默认 terminal 返回 `{kind:'enter', messages: context===undefined ? claimed : [...claimed, context]}`。
4. 之后才 append `user/message` 等并调 LLM。

`assembleContextFor(agent, signal)`（`dsh-agent/src/dispatch.ts:173-175`）= `{ agent, session: agent.session, scope: agent, ...(signal ? {signal} : {}) }`。

**推论（关键）：**
- section 回调在**一次请求的 assemble 阶段**求值，每次 step 都会重新求值（所以每次请求都能看到最新状态）；它早于 `agent/pre-step`，也早于 `user/message` 落盘。
- 回调内若想拿“当前这一步用户刚说了什么”——**拿不到**。`context.agent.inbox` 里此刻已经被 claim 清空；`session` 上最新的 `user/message` 是**上一步/上一轮**的（本轮还没 append）；`claimed` 数组根本没出现在 context 里。
- 但 `agent` 本身有 `agent.session`、`agent.model`、`agent.ctx`、`agent.status`、`agent.options`、`agent.inbox`（有 `nextTurn/nextStep/hasPending/clear()`，但 claim 后为空）。在 section 里可以读的是**已落盘历史**：`agent.session.deriveMessages()` / `snapshotEvents()` / `eventAt()`，以及 `workingDirectory`、`tools` 等。用来做“跨会话记忆提示、上次摘要、工作区说明”完全够用；用来做“根据本次用户原话实时召回”不够。
- 另：`system-prompt.md:698` 说明“Committed names and provider values are captured before the waterfall can yield”，且 `systemPromptUpdate` 机制会把 system prompt 变化以 in-history `system/message` 记录，不放在 `request/header`（`session.md:182`）。所以 section 输出必须尽量**确定性**，频繁变化会让 prompt 缓存失效并产生 in-history 更新记录；动态事实（如当前时间、记忆条目）即使放 section 也要控制体积。

### 2.3 备选路径评估
**备选 A：`agent/pre-step` waterfall**
- 实测签名见 1.6；`payload.messages: UserMessage[]` 是已 claim 的本步消息（含用户原话），`payload.agent` 可拿 `session`、`cwd`。能够在这个钩子里做：读当前用户消息、调用记忆检索、把召回结果作为“附加上下文”注入。
- 注入方式有两种：
  1. **返回修改后的 `PreStepDecision`**：`{ kind:'enter', messages:[...payload.messages, injectedMsg] }`——PreStepDecision 的字段是 `messages`（数组），把附加消息塞进本步模型输入（注意语义是“用户消息”，会出现在对话里，模型需要能被提示词解释为系统注入；也可能被 UI 呈现为用户气泡，需验证）。
  2. **`agent.inject(input: UserMessage)`**：源码 `runtime-types.ts` 的 `inject(message): void` 注释：“Queue model-facing context for the next pre-step without waking the driver… may miss a request whose pre-step already claimed its batch”。agent-loop 实现 `inject(input){ this.send(input,'next-step',false) }`（`agent.ts:184-186`）。**在 pre-step 回调内部调用 `inject` 是为“下一步”排队，不会进当前这一步**（当前批已 claim）；所以若要在当前请求生效，必须用上面 (1) 的返回值改 messages，或者提早在 `agent/inbox/inserted`/`agent/turn-stopping` 等时机 inject。
  - 结论：**可用，能拿到当前用户消息**，但要写 waterfall 中间件、处理“只注入一次/别重复注入/别破坏默认 next()”的语义，并验证注入的消息在模型视图与 UI 中的呈现。属于“备选可用”。
**备选 B（推荐组合）：提示词引导模型调 `memory_search`**
- 在 section 里写“何时使用记忆、如何调 memory_search/memory_save、当前工作区、记忆条目格式”等**静态指南**（由 `workingDirectory.get(session)` 填当前 cwd）；真正的召回由模型在对话中主动调用工具完成。零时序风险、零 prompt 缓存抖动、符合 DSH 的工具哲学；缺点是依赖模型自觉调用。
- **推荐采用 B 为默认路径，A 作为“需要在用户开口前/每轮自动注入”时的增强；section 只做静态引导 + 工作区/会话元信息。**

### 2.4 未验证的疑点（第 5 项）
- `agent/pre-step` 返回 `{kind:'enter', messages}` 时注入的消息以什么角色/UI 呈现（user 气泡还是上下文块）——未实测，建议在 M0 探针或后续 spike 验证。
- 在 section 回调里读 `agent.inbox.nextTurn/nextStep` 是否在 claim 后仍可能非空（比如别的并发消息）——不确定；不作为数据源。
- section 的 `name` 冲突规则/`order` 是否接受小数、负值极大极小——只确认“非有限数抛 TypeError”，其他未逐一实测。

---

## 3. 第 6 项：插件如何拿当前会话的工作区路径

**结论：可用，三条路，优先 1。**
1. `ctx.workingDirectory` 服务（`@deepseek-ai/dsh-working-directory/src/index.ts`）：
   - `get(session: Session): string`（162 行）——“读投影状态或 defaultDirectory，无文件系统 I/O”。同步。
   - `host(session: Session): { id: string; cwd: string } | undefined`（173 行）。
   - `ensure(agent: Agent, signal?: AbortSignal): Promise<string>`（186 行）——异步校验/恢复目录（可能触发 `working-directory/access` 事件、必要时补 `workspace-root/change`）；只在需要“确保目录存在”时用。
2. `session.header.cwd?: string`（实时 `SessionHeader` 定义：`{ version, id, createdAt, cwd?, parentSession?, isSeeded, origin?, delegationDepth?, agentPreset? }`）。这是会话创建时的 canonical 目录；`workingDirectory` 投影的初值就来自它，之后可被 `workspace-root/change{cwd}` 事件更新，所以“当前值”以 `workingDirectory.get(session)` 为准。持久化对 cwd 的说明见 `subsystems/persistence.md:158-160`（“Canonical absolute working directory the session was created in (if any)”）。
3. 在 section 回调里：`context.agent?.session` 或 `context.session` 直接可用（见 2.2 `assembleContextFor`），所以 `ctx.workingDirectory.get(context.session!)` 直接可调。
- 不需要 `working-directory-context` 插件的那套 prompt 渲染（它注册 `context('working-directory:current')` 文本 ``Current working directory: ${JSON.stringify(directory)}.``）——那是给模型的，不是给插件 API 的。
- 相关事件：`'working-directory/access'(request:{agent,path,signal}, next)`（waterfall，与目录资源操作协调）、`'workspace-root/change'` 会携带 `{cwd}`（session 事件）。

**未验证**：`workingDirectory` 服务在无会话（如全局）时的 `defaultDirectory` 行为；`get(null)` 类调用不在契约内。

---

## 4. 第 7 项：运行时列出已注册工具、服务、已加载插件

### 4.1 工具
- 服务：`ctx.tools`（`ToolsService`，`@deepseek-ai/dsh-tools/src/index.ts`）：
  - `getAll(scope?: ScopeKey): readonly ToolDefinition[]`（387 行）
  - `get(name: string, scope?: ScopeKey): ToolDefinition | undefined`（373 行）
  - `register(tool): () => void`（168）、`include(registry)`（224）、`restrict(filter)`（273）、`guard`、`execute(args, exec)`（556）、`setRoot/setHosts`。
- **关键语义**（`subsystems/tools.md:307`）：AgentLoop 每步前调用 `ctx.tools.getAll(agent)` 捕获该步工具集；`native` root 下返回该 scope 可见的全部工具；**PTC root 下 `ctx.tools.getAll()` 只有 `[run_code]`**（`subsystems/tools.md:303`）。所以应该 `ctx.tools.getAll(agent)`（agent 是 `ScopeKey`，`scope.md:15 type ScopeKey = object`）；无 scope 的 `getAll()` 在 PTC 模式下会误导。无 root 的 scope 会抛 `ToolRegistryUnavailableError`。
- `ToolDefinition extends ToolSchema { name, description, parameters, deferLoading?, output?, execute(args, exec) }`（`contracts.ts:57`/实时 `ToolSchema`）。列出工具只需 `getAll(agent).map(t => t.name)`（别对工具对象做 JSON.stringify，可能含函数/循环引用）。
- 变更通知：`tools/change`（emit）。
- 结论：**可用**；注意 PTC root。

### 4.2 服务
- Cordis 的服务即 `ctx.<name>`（已 inject）或 `ctx.get('<name>')`（可选，返回 `undefined` 需判空）。实时目录里与 dsh-soul 相关的服务键包括：`tools`、`systemPrompt`、`sessionQuery`、`sessionPersistence`、`workingDirectory`、`agents`、`pluginManager`、`commands`、`skills`、`schedule` 等。
- 插件只能在 `inject`（硬依赖 `inject:['sessionQuery']`）或 `ctx.get('sessionQuery')`（可选）范围内使用；`cordis_inspect` 的 `access` 字段给出两种表达式。**未见任何审批门禁**。
- 没有“列出全部服务名”的公开插件 API（Cordis 内部 registry 不对外承诺稳定）；若只是想诊断，可用开发期 `cordis_inspect`。运行时若必须探测某个服务，逐个 `ctx.get('name')` 判空即可。

### 4.3 已加载插件 id
- `ctx.pluginManager.listPlugins(): Promise<PluginInfo[]>`（实时，`@Remote` 标注但**可进程内调用**；文档见 `cordis_inspect` 返回）。`PluginInfo` 形状（实时类型）：
  `{ entryId: PluginEntryId; moduleName: string; meta?: PluginLocalizedMeta; enabled: boolean; fiberPhase: 'pending'|'loading'|'active'|'failed'|'unloading'|null; diagnostic?: string; patchId: string }`（或带 `readOnlyReason` 的只读行）。
  - 注意：`@Remote` 方法进程内调用时，profile patch 不可读会抛 `PluginManagerError 'PLUGIN_MANAGER_PROFILE_READ_FAILED'`——建议 try/catch。`pluginManager` 在 profile 中可用（`ctx.get('pluginManager')` 判空更稳）。
  - 这意味着“某个插件是否加载”可用 `moduleName`/`entryId` + `fiberPhase==='active'` 判定（例如判断 `dsh-soul` 自身或 `dsh-memory` 是否存在）。
- 相关通知：`plugin-manager/changed`（emit，`(change: PluginChange)`）。
- 未验证：`entryId` 与 bundle 名的映射（bundle 层可用 `listBundles()`）；不要依赖其内部格式。

---

## 5. 额外项：插件能否读取历史会话事件（“原话重建”可行性）

**结论：可用，且有官方服务接口，无需直接摸文件。**

### 5.1 服务接口（实时 `Service.listService sessionQuery`，描述 “Unified live-preferred session query service”）
- 访问：`ctx.get("sessionQuery")`（optional，需判空）或 `inject:['sessionQuery']` → `ctx.sessionQuery`。`cordis_inspect` 的 access 未列任何审批要求，视为可用。
- 方法（实测签名摘录）：
  - `listSessions(signal?: AbortSignal): Promise<SessionRecord[]>` — “确定性 newest-first”；`SessionRecord { header: SessionHeader; live: boolean; persisted: boolean; formatStatus?: 'current'|'migration-required' }`。
  - `readSession(sessionId: SessionId): Promise<SessionLogSnapshot>` — “Read and replay-validate one complete logical session log without making it live”；返回 `{ session: SessionHeader; inheritedEventCount; events: SessionEvent[] }`。**这是“原话重建”的主入口**：events 里 `user/message` / `assistant/message` / `tool/call` / `tool/result` 全在，data 是上面 1.1 的结构。
  - `listEvents(sessionId): Promise<SessionEventRecord[]>` — 轻量记录（无 payload：`{sessionId,seq,type,time,surface}`）。
  - `searchEvents({sessionId, query, filters?, limit?, cursor?}): Promise<SessionEventSearchPage>` — 单会话全文检索；`searchSessions({query, filters?, limit?, cursor?})` 跨会话；`filterEvents(sessionId, filters)` — 按 `{kind:'type'|'seq'|'time'|'surface'|'text'}` 过滤，返回带 `text` 的文档。
  - `readEvent({sessionId, seq, before?, after?}): Promise<SessionEventWindow>` — 单事件 + 上下文窗口（`target`、`events`、`startSeq/endSeq`）。
  - `readSurface(sessionId): Promise<SessionSurfaceSnapshot>` — 当前模型可见面；`traceSession` / `traceEvent` — 血缘与替换链（`surfaceOp:'replace'`、compaction 派生）。
  - `observeSession(sessionId, options?)` — 返回 `SessionObservation`（含 header、events、cursor、projections、data、`retain()`/dispose），是租约式观察；记得 dispose。
  - `filterSessions(filters)`、`readTitle/readTitleSnapshot(sessionIds)`、`getListMetadata(session)`。
  - `SessionResultFilter` 支持 `{kind:'cwd', values:[…]}`——**可按工作区目录筛会话**（对 dsh-soul 很实用）、`created-at` 范围、`availability`、`parent`、`id`。
- 事件类型过滤示例：`filterEvents(sessionId, [{kind:'type', values:['user/message','assistant/message']}])` 或直接 `readSession` 后 `.events.filter(e => e.type === 'user/message')`。
- 数据是克隆的（cloned），可安全持有；live-preferred：活会话读内存，冷会话读磁盘并校验。docs：`subsystems/session-query.md`、`subsystems/session.md`。

### 5.2 持久化位置（实测）
- 目录：`C:\Users\<user>\.dsh\sessions\--<cwd 编码>--\session-<uuid>\session.v3.jsonl.zstd`（本机实例实测一个旧会话：`.../sessions/--<cwd 编码>--/session-<uuid>/session.v3.jsonl.zstd`，约 22 KB）。文件名带格式版本 `v3`；`architecture.md:128` 说明 v1+ 用 `session.vN.jsonl[.zstd]`，已提交代际文件**从不改名/替换/删除**。默认 zstd 压缩、逐帧校验（`persistence.md:325`）；另有 SQLite provider 可选（`persistence.md:326`）。底层可用 `ctx.sessionPersistence`（`create/open/stat/list`，`SessionHandle` 的 `read/append/flush/close`，单写者）——**只读推荐 `open(id,'read')` 或直接用 `sessionQuery`**，不要写。
- 其他相关：`~/.dsh/storages/session_projcache.json`、`workspace.json`、`session_auto_resume.json`、`task-board`、`schedule.json` 等（不要动）。`~/.dsh` 下还装了第三方插件 dsh-session-archive / memory-vector 等，与本任务无关。
- **权限**：在 danger-full-access + 用户目录读写下，文件层面可读；但官方建议走服务（handle-based，校验完整性和版本迁移）。插件运行在 Host 进程内，读到的是 live 内存 + 磁盘持久化，无额外审批。

### 5.3 “原话重建”可行性判断
- **可行**：`sessionQuery.readSession(id)` 或 `listSessions` + 逐条 `readSession` 即可拿到完整 user/assistant 原文；`assistant/message.data.message` 是结构化的 content blocks（提取 text 即可）；`user/message.data` 是 UserMessage（content blocks 含 text/image/file 引用）。
- 注意：**长对话有 compaction**：`surfaceOp:'replace'` 与 `sourceEventSeqs` 会产生派生/被替换事件（`traceEvent`、`readSurface`）；若要“原话”请直接读 `events`（完整日志），不要只读 `readSurface`（压缩后的模型面）。`readEvents` 的 `toSeqExclusive`、`inheritedEventCount` 用于分叉会话前缀（fork/subagent 的父前缀不计入自身）——重建时可用 `inheritedEventCount` 判断继承边界。
- 体量：`readSession` 会返回全会话，长会话可能很大；优先 `searchEvents`/`filterEvents`，或按需 `listEvents` + `readEvent(seq window)` 局部读。

---

## 6. 给 dsh-soul 的实现建议（基于以上证据）
1. **事件订阅**：`inject:['systemPrompt','tools','workingDirectory','sessionQuery','sessionPersistence']`（或对 sessionQuery 用 `ctx.get` 判空）；监听 `session/event`（过滤 `user/message`、`assistant/message`、`turn/end`）、`agent/status`（idle）、`agent/created`（绑定 agent↔session/cwd）、`tools/change`（索引工具）。
2. **每轮自动上下文**：systemPrompt section（静态指南 + cwd + 记忆条目索引），不要试图在回调里读本轮消息；若产品必须“先召回再回答”，用 `agent/pre-step` waterfall 返回注入消息的 `messages`（并实测 UI 呈现），**不要**在 pre-step 内调用 `inject()` 指望当前步生效。
3. **记忆落库**：放在插件自有位置（如 `~/.dsh/dsh-soul/…` 或工作区 `.dsh-soul/…`），别写 session 日志；用 `sessionId` + `cwd` 关联。
4. **历史重建**：`sessionQuery.listSessions()` → `readSession()`；按 `{kind:'cwd'}` 过滤当前工作区；对大型历史用 `searchEvents`。
5. **删除**：不依赖删除事件；定期校验孤儿或在 `workspace/session-archived` 上降权。

## 7. 未决/未验证清单
- `agent/created` 的 `source: SessionStartSource` 枚举值（新建 vs 恢复）未逐一核对。
- 在 `agent/pre-step` 返回额外 messages 的 UI 呈现与角色（user 气泡 or 上下文）。
- `section()` 的 order 取值边界（小数/负数）只确认非有限抛错。
- UI 的“删除会话”到底调用了什么（归档/隐藏/删文件）——服务端事件目录里无删除事件，需向 DSH 侧确认；文档也无 deleteSession API。
- `pluginManager.listPlugins()` 在插件进程内的实际返回（`@Remote` 标注是否限制进程内调用）：签名来源于实时 inspect，未在插件内实测；建议 try/catch 并退路到 `plugin-manager/changed` + 配置读取。
- `ctx.sessionPersistence` 的 `list/stat` 细节与 `sessionQuery.listSessions` 的差异未展开（推荐后者）。
- `SessionObservation.dispose` / `retain()` 的租约生命周期需按 docs 正确使用，避免泄漏。

---
*本报告所有实时接口结论均来自 2026-12-25 对运行中 Host 的 cordis_inspect 查询（host Service.listService: sessionQuery / pluginManager；host Event.listEvents）；源码结论来自 app.asar 只读解包；文档行号以 `.dsh-ref` 提取版本为准。*
