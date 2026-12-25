# M3-B 运行接线契约（lib/wiring.js + index.js）

> 里程碑：M3 捕获与提炼接线。实现：`lib/wiring.js`（新建，477 行）、`index.js`（仅做接线改动，103 行）、`test/wiring.test.js`（14 个测试）。
> 上游：`lib/llm.js`（`createLlmClient` / `createDSHAdapter`）、`lib/capture.js`（`createCapture` / `createRunner` / `createCapture` 返回 `observe/tick/flush`）、`lib/store/jobs.js`（`recoverJobs/claimNextJob/listRawRange/addEpisode/settleJob/mergePendingJobs`）。
> 未改动：`lib/runtime.js`、`lib/tools.js`、`lib/config.js`、`lib/store/*`、`package.json`。`lib/wiring.js` 与 `index.js` 为本轮新增/修改文件。

## 1. 数据流

```
DSH Host
  │ agent/pre-step ───────────────► runtime.preStep（M2 注入便签，不改）
  │
  ├─ session/event(user/message|assistant/message) ─► extractEventMessage
  │        │ 仅 user/assistant 正文（text blocks；便签/空文本/纯工具步骤跳过）
  │        ▼
  │    capture.observe({sessionId,msgIndex,role,text}) ──► store.addRawMessage（raw 落库，4000 字截断由 store 做）
  │        │  plan.triggered ?  ──► schedulePump()
  │
  ├─ agent/status(idle) ──► capture.tick(now)（空闲 ≥10min 且 ≥4 条未入队消息 → 入队）──► schedulePump()
  └─ setInterval(30s)   ──► capture.tick(now) ──► schedulePump()        （进程内兜底；unref，不阻止退出）

capture.planJobs：按 turnsPerJob / idleMinutes / minIdleMessages 判定 → splitRangeForInput(maxInputChars) → enqueueJobs
                 → 若 pending 数 > maxPendingJobs → job 级 mergePendingJobs（capture → jobs 单一实现）

schedulePump / pump()（单飞 + pumpAgain 链）
  notReadyReason()：not_configured / capture_disabled / no_model_selected → 不认领、只记 lastPump，任务保持 pending
  否则 runner.drain({max:5, now})：claimNextJob → listRawRange → 候选记忆（隐私门控）→ LLM complete → parseExtraction
        → applyExtraction（addMemory/updateMemory/archiveMemory，白名单=候选 id）→ store.addEpisode
        → settleJob(ok/fail)（退避/重试/dropped 全在 jobs.js）
```

启动时：`createWiring` 先做 `store.recoverJobs({now})`（补建 done 水位之后未覆盖的 raw 范围，幂等，不认领不执行）。退出时：`dispose()` 停定时器 → 摘监听 → `capture.flush(now)`（把所有会话尚未入队的 raw 范围落盘成 pending 任务；不认领、不执行）。

## 2. 对外接口

### 2.1 index.js

| 导出 | 说明 |
| --- | --- |
| `name = 'dsh-soul'`、`inject = []` | 不变；**不**把 `llm` / `agentDefaultModel` / `tools` 写成必需注入，缺服务只降级 |
| `apply(ctx, config)` | ① `applyRuntime(ctx, config)`（M2 注入运行时，失败只 warn）→ ② `runtime.getStore()` → ③ `createWiring(ctx,{store, config: runtime.config ?? config})`（任何异常只 warn，`wiring=null`）→ ④ `ctx.tools.register` 注册工具（原逻辑不变）。返回幂等 cleanup |
| `getHealth()` | `activeWiring.getHealth()`；无活动接线（未 init / 已 dispose / dispose 中）→ 固定降级快照 `{ok:true,degraded:true,problem:'not_initialized', llm:{provider:'none',configured:false,reason:'not_initialized',model:'',maxOutputTokens:1500,sendHistory:false}, route:'none', configured:false, pending:null, dropped:null, countsAvailable:false, capture:{...}, updatedAt}`。不抛异常 |
| `getWiring()` | 当前活动 wiring 对象（诊断/测试）；dispose 后为 `null` |

cleanup 顺序（`index.js:94-102`）：`wiring.dispose()`（停定时器/摘监听/flush）→ `activeWiring = null` → `tools.dispose()` → `disposeRuntime()`（最后关 store）。幂等。

### 2.2 `createWiring(ctx, options)`（`lib/wiring.js:142`）

`ctx`：真实 Cordis ctx 或测试 fake（`on/effect/get/inject/logger` 均可缺，缺了对应能力静默跳过）。
`options`（**非 Config 字段**，仅程序化接线/测试用）：

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `store` | 无（必需） | M1 store；缺关键方法 → 返回降级对象不抛 |
| `config` | `Config` | 已校验配置；部分字段缺省回退 `Config.*` |
| `log` | `ctx.logger` | `{debug,info,warn,error}`；再用 `runtime.makeLogger` 包一层 |
| `now` | `() => new Date()` | 注入时钟（ISO 序列化、退避都走 jobs.js 的 now 参数） |
| `intervalMs` | `30000` | 定时 tick 间隔；`<=0` 关闭 |
| `timer` | `true` | `false` 不启动 setInterval |
| `llm` | 无 | 测试用 fake 客户端，需含 `complete/configured/route/status`；给了就不走 `createLlmClient` 也不登记可选注入 |
| `workerId` | `soul-<pid>-<uuid8>` | 任务认领者标识 |
| `idleRole` | `'all'` | 透传给 `createCapture`：空闲计数用全部未入队消息还是仅 user（默认按计划原文「至少 4 条未提炼消息」；见 §8 偏差 1） |

返回对象（`lib/wiring.js:460-475`）：getter `degraded(false)/workerId/capture/llm/runner/disposed/lastPump/lastFlush/recovered`；方法 `getHealth()/pump(nowArg?)/drain(nowArg?)/tick(nowArg?)/flush(nowArg?)/dispose()`。`drain` 与 `pump` 等价（`pump` 是唯一执行入口）。降级对象（`degradedWiring`，`:115`）：`{degraded:true, problem, capture:null, llm:null, runner:null, getHealth(), pump/drain → {ok:true,processed:0,skipped:'wiring_unavailable',results:[]}, dispose(){}}`。

### 2.3 事件抽取纯函数

- `textOfContent(content)`（`:45`）：字符串 → trim；数组 → 只收 `type==='text'` 且 `text.trim()!==''` 的块，用 `'\n'` 连接；字符串元素也接受；`reasoning` / `tool-call` / 其它块丢弃；空 → `''`。
- `extractEventMessage(session, event)`（`:76`）→ `{sessionId, msgIndex, role, text}` 或 `null`：
  - 仅 `event.type` 为 `user/message`（原话取自 `event.data`，兼容 `data.message`；要求 role 缺省或 `'user'`）或 `assistant/message`（原话取自 `event.data.message`，要求 role 缺省或 `'assistant'`）；`data.source?.kind === 'dsh-soul'`（合成便签）跳过。
  - `msgIndex = event.seq`（必须为非负整数；缺失/非法 → 返回 null，首个此类事件 warn 一次）。**不**用 `turn/step` 拼序号 —— seq 是会话事件流的单调序号，重放/重复投递同 seq 幂等（store 按 `(session_id,msg_index)` upsert）。
  - `sessionId = session.header.id ?? session.id ?? event.sessionId` 中第一个非空字符串。
  - 正文 trim 后为空 → 跳过。工具调用步骤（assistant/message 只有 tool-call/reasoning 块）→ text 为空 → 不产生 raw。

## 3. 事件与触发映射

| 宿主事件 | 处理 | 触发动作 |
| --- | --- | --- |
| `session/event(session, event)` type=`user/message` / `assistant/message` | `extractEventMessage` → `capture.observe(extracted)` | `observe` 返回 `{ok:true, plan:{triggered:true}}` 时 `schedulePump()`（不 await，异步执行，不阻塞对话） |
| `agent/status(payload)` `payload.status==='idle'` | `capture.tick(nowFn())`（空闲判定：未入队消息数 ≥ `minIdleMessages` 且 距会话最后活动 > `idleMinutes` 分钟；`idleRole` 控制计数范围） | 无条件 `schedulePump()`（让此前失败退避到期的任务也能被取走） |
| `agent/status` 其它状态、其它事件类型 | 忽略 | — |
| `setInterval(intervalMs=30000)`（unref） | `capture.tick(nowFn())` + `schedulePump()` | 空闲触发的进程内兜底 + 失败任务退避到期重试的时钟脉冲 |
| 插件卸载 `cleanup()` → `wiring.dispose()` | 清定时器、摘监听、`capture.flush(nowFn())` 落盘剩余范围（转成 pending，不执行） | — |

说明：
- 事件 handler 全部 try/catch，异常只 warn（相同错误文本去重，避免刷屏），不会冒泡到 Host / 影响对话。
- `capture.enabled === false`：`createCapture` 的 `observe` 跳过落库、`tick` 不触发、`pump` 返回 `skipped:'capture_disabled'`（已有 pending 任务保持不动）。`recoverJobs` 与 `flush` 仍会执行（只补建/落盘 pending，不执行）。
- 不做 fork/删除/回滚处理：M3 只按 `session/event.seq` 收集 user/assistant 正文。

## 4. pump 语义（`lib/wiring.js:288-337`）

- **单飞**：`state.pumping && state.pumpPromise` 时再次调用 `pump()` 不会并发 `drain`，而是返回在飞 promise 并置 `pumpAgain=true`。本轮（`runPump`，`runner.drain({max: PUMP_BATCH=5, now})`）结束后若 `pumpAgain` 且未 dispose，自动再跑一轮，调用方拿到合并结果 `{ok, processed: first.processed+more.processed, results:[...]}`。解决的问题：上一轮 pump 在 claim 时无任务即将返回 idle，期间新任务入队（trigger/tick/可选注入重建）不能等下一个 30s 定时器。事件 handler 里的 `schedulePump()` 也走同一入口（其返回值无人 await，仍会补跑）。
- **就绪门控** `notReadyReason()`（`:275`）：
  1. 无 `llm`/`runner` 或 `llm.configured !== true` → `'not_configured'`；
  2. `config.capture.enabled === false` → `'capture_disabled'`；
  3. 未注入 fake（`opts.llm` 为空）、路由为 `dsh`、且未配置 `llm.openai.baseUrl` 兜底，而 `agentDefaultModel.currentSelection()` 拿不到 `{provider, model}`（抛错/为 null/字段空）→ `'no_model_selected'`（若抛错 → `'not_configured'`）。
  命中时 `skipPump(reason)`：**不认领任何任务**、不增加 attempts，仅记 `lastPump={at, processed:0, skipped:reason}`，返回 `{ok:true, processed:0, skipped:reason, results:[]}`。目的：DSH 当前无选中模型/服务晚到时不要把任务白白记成 failed 直至 dropped。
- **执行**：`runner.drain({max:5, now: nowArg ?? nowFn()})`（`lib/capture.js` 的 runner 负责 claim/读取/LLM/apply/addEpisode/settle，全部错误转成任务 failed/退避，不抛出业务异常）。`processed` 取 drain 返回的 `processed`（无则 `results.filter(r=>r.jobId).length`）。
- **记录**：drain 结果中最后一个 `ok===false && jobId` → `state.lastJobError = {at, jobId, code, message}` 并 warn；`processed>0 || failed` 时 `state.lastPump = {at, processed, failed: failed?1:0, ok}`（空跑不覆盖上次有效统计；`skipPump` 例外，会写 skipped）。`runPump` 整体 try/catch：异常 → `lastJobError={at, code:'PUMP_ERROR', message}`、`lastPump={at,processed:0,failed:1,ok:false}`、返回 `{ok:false, processed:0, results:[], error:{code:'PUMP_ERROR',message}}`；**永不 reject**。

## 5. LLM 路由与可选注入（`lib/wiring.js:203-260`）

- 装配：`createLlmClient({llmConfig: config.llm, dshAdapter})`。路由规则（见 `lib/llm.js` / `docs/m3-capture-contract.md`）：`provider:'auto'` 优先 DSH，DSH 不可用（无服务/无选择/adapter 构造失败）时若 `llm.openai.baseUrl` 非空则回落 openai-compatible，否则 `configured:false`；`provider:'openai'` 仅 openai；`provider:'none'` 关闭。`configured:false` 时 wiring 不认领任务，`getHealth().configured === false` 且 `capture.lastPump.skipped` 反映原因。
- DSH 适配器要求（`buildDshAdapter`，`:203`）：`ctx.get('llm') ?? ctx.llm` 存在且 `typeof prepareCall === 'function'`，并且 `ctx.get('agentDefaultModel') ?? ctx.agentDefaultModel` 存在且 `typeof currentSelection === 'function'`；两者齐备才 `createDSHAdapter(llmService, () => selectionService.currentSelection(), {timeoutMs: 60000})`（每次调用时现取 currentSelection，不缓存，切模型即生效）。缺任一 → 不建 adapter（auto 会尝试 openai 兜底，否则未配置）。
- 可选注入（`optionalInject`，`:242`）：非 `opts.llm` 且 `ctx.inject` 可用时，对缺失的服务分别登记 `ctx.inject(['llm'], cb)` / `ctx.inject(['agentDefaultModel'], cb)`；回调里（未 dispose 时）`rebuildLlm()` 重建 client + runner，并 `schedulePump()`。`export const inject` 保持 `[]`，服务缺失不影响插件加载。
- 重建（`rebuildLlm`，`:216`）：重新 `createDSHAdapter` → `createLlmClient` → `createRunner({store, config, llm, workerId, now, log})`；任何异常 → `llm/runner=null`、`llmProblem` 记录、warn，捕获/注入不受影响（`pump` 随后 `skipped:'not_configured'`）。
- 隐私：是否附带相似记忆（最多 5 条、每条截 200 码点、过敏感检查）由 runner 按路由决定：DSH 路由或 `llm.remote.sendHistory===true` 才附带；openai-compatible 默认只发当前任务原话（`lib/capture.js` runner 负责）。wiring 不额外传历史。

## 6. getHealth() schema（`lib/wiring.js:408`）

```jsonc
{
  "ok": true,
  "llm": { "provider": "dsh|openai|none", "configured": true, "reason": "…", "model": "deepseek-chat", "maxOutputTokens": 1500, "sendHistory": false, "timeoutMs": 60000, "retries": 1 },
  "route": "dsh|openai|none",          // = llm.provider
  "configured": true,                   // = llm.configured
  "pending": 0, "dropped": 0, "failed": 0, "running": 0, "done": 0, "total": 0,
  "countsAvailable": true,
  "capture": {
    "enabled": true, "observeReady": true, "pumping": false, "timer": true, "intervalMs": 30000,
    "lastPump": { "at": "ISO", "processed": 1, "failed": 0, "ok": true } /* 或 {at,processed:0,skipped:"not_configured"}；初始 null */,
    "lastJobError": null /* 或 {at, jobId, code:"BAD_JSON|TIMEOUT|…|PUMP_ERROR", message} */
  },
  "workerId": "soul-<pid>-<uuid8>",
  "problem": null,
  "updatedAt": "ISO"
}
```

- llm 状态快照来自 `llm.status()`，显式 `delete apiKey`（**不含任何密钥**）；DSH 路由的 `model` 为当前 `currentSelection().model` 回填（`status()` 本身对 dsh 返回空串）。
- 任务计数：`store.db.prepare('SELECT status, COUNT(*) AS n FROM jobs GROUP BY status').all()` 的**只读**聚合（无结果的状态补 0）；失败（如 store 已关）→ `countsAvailable:false`、`pending/dropped/failed/running/done/total` 全 `null`。这是 wiring 里唯一的 SQL（只读、无写入），按「SQL 只在 db.js 与 lib/store」纪律属偏差，见 §8。
- 降级对象（store 缺方法 / createCapture 失败）的 `getHealth()`：`{ok:true, degraded:true, problem, ...llm/route/configured, pending:null, dropped:null, failed:null, running:null, done:null, total:null, countsAvailable:false, capture:{enabled,observeReady:false,pumping:false,intervalMs,timer:false,lastPump:null,lastJobError:null}, updatedAt}`（无 workerId/llm.runner 等）。
- `index.getHealth()` 在未初始化时的快照与上面同形（`problem:'not_initialized'`）。

## 7. 降级与故障隔离矩阵

| 故障 | 行为 |
| --- | --- |
| `applyRuntime` 返回 `runtime:null`（配置非法等） | 原逻辑只 warn；`getHealth().problem='not_initialized'` |
| `runtime.getStore()` 返回 null / 抛错 | 抛错被 apply 的 try/catch 吞掉 → warn；wiring 未建；注入/工具不受影响 |
| store 缺 `recoverJobs/addRawMessage/enqueueJobs/listRawAfter/getJobWatermarks/claimNextJob/listRawRange/addEpisode/getMemoryRow` 任一 | `degradedWiring`：不抛，事件/定时器不注册（没有 capture），`getHealth().degraded=true, problem='store 缺少方法：…'`，`pump` 返回 `skipped:'wiring_unavailable'`，`dispose` 幂等无害 |
| `createCapture` 抛错 | 同上降级（problem 含 `createCapture 失败：…`） |
| LLM 未配置 / 服务缺失 / 无选中模型 | 不降级：事件照常入 raw、满阈值照常入队；`pump` 跳过不认领；`getHealth().configured=false` + `llm.reason`、`capture.lastPump.skipped` |
| LLM 调用/解析失败、addEpisode 被拒 | runner 内部 catch → `settleJob(ok:false, error:'CODE: msg')`（failed→退避→第 5 次 dropped）；wiring 记 `lastJobError`；不向宿主抛，不阻塞对话 |
| 事件 handler 抛错 | 只 warn（同文案去重），同一事件其它监听照常 |
| `recoverJobs` 抛错 | 只 warn（`state.recovered=null`），后续捕获/定时/pump 照常 |
| 定时器创建失败 | 只 warn（`timer:false`）；事件触发仍工作 |
| `ctx.effect` 不可用 | 跳过托管清理（仍可手动 `dispose()` / 依赖 apply cleanup）；`ctx.on` 不可用 → 不注册监听（定时器 + flush 仍可用） |

## 8. 关键决策与偏差

1. **空闲触发口径**：计划 §4.3 原文是「该会话有至少 4 条未提炼消息且空闲超过 idleMinutes」，未限定 role；简报写成「至少 minIdleMessages(4) 条用户消息」。`createCapture` 默认 `idleRole:'all'`（历史轮），`createWiring` 默认不覆盖。若产品裁决改为仅 user，调用 `createWiring(ctx,{...})` 时传 `idleRole:'user'` 即可（不改 config schema）；`turnsPerJob` 始终只计 `role='user'`。
2. **健康计数 SQL**：wiring 内含只读 `SELECT status, COUNT(*) … FROM jobs GROUP BY status`（没有现成的 store 计数 API，且禁止改存储文件）；无写库、无 schema 变更。如后续 lead 提供 `store.jobStats()` 可替换为纯 store 调用。
3. **空闲时长比较**依赖 `capture.tick(nowFn())` 传入的 now（与 raw `created_at/updated_at` 的 ISO 比较），不直接读 `Date.now()`；默认时钟 `() => new Date()`。
4. **定时器 30s** 是接线新增的运行参数（计划未规定轮询间隔；空闲判定以分钟计，30s 足够；unref 防止阻止进程退出）。tick 幂等（同范围已入队则 `enqueueJobs` 返回 inserted:0）。
5. **`pumpAgain` 链**：`await wiring.pump()` 在单飞期间调用也会置 `pumpAgain`，因此一次显式 await 之后可能多跑一轮空 drain（无任务时立即返回），代价可忽略，换取「await 之后本轮触发必被处理」的确定性；`lastPump` 只记录有处理量/失败的轮次。
6. **DSH 未选模型不认领**：`no_model_selected` 的跳过发生在 wiring 的 `notReadyReason`，runner 的 `NOT_CONFIGURED` 路径仍然保留（直接调用 runner 时可见）。
7. **`llm.status()` 的 dsh 模型回填**只在 `describeLlm` 里做（不改 llm.js 的 status 语义）；实时 `currentSelection()` 抛错时回填空串。
8. **`dispose` 不等待在飞 pump**：cleanup 是同步链；若此刻有 LLM 请求在飞，随后 `disposeRuntime()` 关库，该任务的 settle 会失败被 runner 的 catch 吞掉 → 任务留在 running 直到租约过期（10 分钟）后被重新认领，**不丢消息、不重复写 episode（addEpisode 幂等）**。测试里未覆盖该竞态。
9. **文件规模**：`lib/wiring.js` 约 477 行、`lib/capture.js` 341 行、`lib/llm.js` 566 行，超过计划 §8「单文件 ≤300 行」的纪律（M2 的 runtime.js 亦如此）；本轮优先把接线集中在一个可测模块，未拆分为 `wiring-*.js`。如需严格遵守可后续纯搬迁。
10. **未改 Config**：`idleRole`、`intervalMs`、`workerId`、`llm.timeoutMs` 等均为 `createWiring`/`createLlmClient` 的程序化选项，不进入 `lib/config.js` 持久配置（配置校验拒绝未知键）。

## 9. 测试与复现

- 新增 `test/wiring.test.js`（约 505 行，14 个测试，`node --test test/wiring.test.js` → 14 pass / 0 fail，约 0.3s）。全部用真实 `:memory:` SQLite store（M1 `createSoulStore`）+ `makeCtx()` 伪造 Cordis ctx（`on/emit/effect/get/inject`）+ `fakeLlm`（`opts.llm`）或 `fakeDshService`（流式 `text-delta` + `finish`）。

| # | 测试 | 覆盖 |
| --- | --- | --- |
| 1 | extractEventMessage/textOfContent 单元 | 正文块拼接、忽略 reasoning/tool-call、session/seq 来源 |
| 2 | 事件 → raw | user/assistant 落库、便签/空/纯工具/缺 seq 跳过、重复 seq 幂等 |
| 3 | 10 条用户消息 → 自动 pump | 1 job done + fact + episode 绑定 `episode_memory_id`；health 字段；llm 调用参数（maxTokens 1500、json=true、system 含「记忆管理员」、user 含首尾消息） |
| 4 | 空闲触发 | 2 user + 2 assistant；5 分钟不触发、11 分钟 idle 事件触发；tick 幂等；pump 后 episode 1 |
| 5 | dispose | 3 条未入队 → flush 生成 pending [0,2]、`lastFlush{ok:true,enqueued:1}`、监听摘除、后续事件不入 raw、幂等、`pump → skipped:'disposed'` |
| 6 | 定时器 | `intervalMs:10` 自动 tick + pump；dispose 后不再触发 |
| 7 | provider='none' | `configured:false`、pending 任务不被认领（attempts 0）、事件仍入 raw |
| 8 | auto + DSH 可用 | `fakeDshService`（reasoning-delta 被忽略、两段 text-delta 拼接、finish stop）→ job done + episode；`health.llm.{provider:'dsh',model:'deepseek-chat'}`；调用 config `{provider:'deepseek',model:'deepseek-chat',maxTokens:1500}`、`options.system`/`options.messages[0].content[0].text` |
| 9 | 可选注入 | 服务晚到：`ctx.injected` 含 `['agentDefaultModel']` 与 `['llm']` 两次 `ctx.inject`；回调后 `configured:true/provider:'dsh'`；之后 10 条消息经 DSH 通道完成并写 episode |
| 10 | DSH 无选中模型、无兜底 | `skipped:'no_model_selected'`、job 仍 pending attempts 0、DSH 0 次调用 |
| 11 | fake llm 抛错 | job failed attempts 1 / next_run_at 1 分钟档 / last_error；health `failed:1,lastJobError{jobId,...},lastPump.failed:1`；退避未到再 pump 不重复尝试；事件照常入 raw |
| 12 | store 缺方法 | `degraded:true`、problem、pending null、`pump → wiring_unavailable`、dispose 不抛、无监听残留 |
| 13 | 启动恢复 | 预置 done [0,0] + raw 1..3 → `createWiring` 后 `recovered.created=1`、jobs=[done,pending 1..3 attempts 0]；pump 后补成 done + episode；第二个 wiring 再 recover `created=0`（幂等） |
| 14 | index.js 冒烟 | `apply(fakeCtx,{dbPath:':memory:'})`：工具注册（≥7）、事件监听挂载、`getWiring().degraded===false`、无 LLM 时 `configured:false`、10 条事件 `getHealth().pending===1` 且 pump 跳过不认领、cleanup 幂等后 `getWiring()===null`/`getHealth().problem==='not_initialized'`、监听归零 |

- 复现 fake LLM（不经真实网络）：
  ```js
  const wiring = createWiring(fakeCtx, { store, config: makeConfig(), llm: fakeLlm(), intervalMs: 0, now: () => new Date(nowMs) });
  for (let i = 0; i < 10; i += 1) fakeCtx.emit('session/event', { header: { id: 's1' }, id: 's1' }, userEvent(i, `第${i}句`));
  const res = await wiring.pump(); // → { ok:true, processed:1, results:[{ok:true,jobId,status:'done',episode:{id,created,review}}] }
  wiring.getHealth();               // pending:0, done:1, llm.configured:true, capture.lastPump.processed:1
  wiring.dispose();
  ```
  `fakeLlm().complete` 返回 `JSON.stringify({ops:[{op:'add',kind:'fact',content:'…',importance:4}],episode:{summary:'…',decisions:[],open_loops:[]}})`；DSH 通道可用 `fakeDshService`（见测试 helper）或 `createDSHAdapter` 单测。
- 本轮最终测试：`node --test test/wiring.test.js` → 14/14；全量 `node --test test/*.test.js` 见汇报（其余文件由其他代理并行维护）。

## 10. 真实 DSH 验证（未在本轮执行）

1. 在真实 Desktop 上重载/启用插件（由 lead 或后续轮执行；本代理未重启宿主）。配置可为默认 `llm.provider:'auto'`（走当前会话模型）或 `openai` 兼容端点。
2. 看日志：无 `[dsh-soul]` 的 `warn/error`（启动恢复、接线降级、提炼失败都会带前缀）；`getHealth()`（管理页/诊断接口）应 `configured:true, route:'dsh' 或 'openai', llm.model` 非空。
3. 同一会话真实聊 10 轮（10 条 user/message）→ `jobs` 表出现 1 条 pending→running→done，`memories` 新增 kind=episode（`origin:'llm'`、review `auto`/`pending`），`jobs.episode_memory_id` 指向它；管理页出现新摘要。
4. 配错接口（如 openai baseUrl 不可达 / 无当前模型）：对话正常；`jobs` attempts 递增、`next_run_at` 按 1/5/15/60 分钟退避，第 5 次 dropped；`getHealth().capture.lastJobError` 显示错误分类，`dropped` 计数可见。
5. 空闲触发：会话停 11 分钟（或等 30s 定时器/下一次 idle）且 ≥4 条消息 → 自动入队；退出插件（卸载/停用）→ `lastFlush.enqueued` 反映落盘数，重载后 `recovered` 补建、不重复。
6. 已知无法在本环境验证：真实 Cordis 服务解析时序（`ctx.get('llm')` / `ctx.inject` 回调的实际触发点）、`agent/status` 事件负载形状、`session/event` 的 seq 单调性 —— 均按 `docs/recon-events.md` / `docs/recon-llm-billion.md` 实测记录实现，若宿主版本差异导致事件形状不同，只影响捕获不崩溃（extract 返回 null 并 warn）。

## 11. 遗留风险 / 待办

- 空闲口径（`idleRole`）待 lead 与产品确认（见 §8.1）。
- 未在真实宿主重载验证；`ctx.inject` 回调在 Cordis 中的确切语义（是否会随服务销毁重复回调）仅在 fake ctx 覆盖。
- `dispose` 与在飞 pump 的竞态（§8.8）：任务会等租约过期恢复，不丢数据但延迟最多 10 分钟。
- `getHealth()` 的只读 SQL 为临时方案（§8.2）。
- `lib/wiring.js` 行数超计划纪律（§8.9）。
- 多实例同时运行同一 DB：claim 由 jobs.js 事务保证唯一；`recoverJobs` 并发启动时可能双方同时补建同一范围，依赖 `(session_id, from_msg_index)` 唯一约束 → 一方 `inserted:0`，已在 jobs.js 单测覆盖；wiring 层未另加锁。
