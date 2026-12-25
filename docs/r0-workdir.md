# R0 证据 6：读取会话工作目录的可用方式

**结论：有三条可用路径，推荐按场景分开用。**

| 场景 | 可用方式 | 实测/依据 |
| --- | --- | --- |
| `agent/pre-step` 内（同步，已拿到 payload） | `payload.agent.session.header.cwd` | **本次实测**：探针记录主 agent 与子代理的 `session.header.cwd` 均为 `<workspace>/.tmp/r0-work`（子代理继承父会话工作目录） |
| 任意持有 `session` 对象处（事件回调、工具执行、section） | `ctx.workingDirectory.get(session)` → string（实时值，随 `workspace-root/change{cwd}` 更新） | M0 只读解包 + 现有实现已在用；本次提炼落库的 `scope` 为 `project:<workspace>/.tmp/r0-work`，即 `resolveScope`（workingDirectory.get）给出的会话工作目录被正确归一为 scope（`raw_messages.scope`） |
| 只有 `session` 对象、不想依赖服务 | `session.header.cwd`（创建时的 canonical 绝对路径，可能为 `undefined`） | 宿主 `SessionHeader` 定义：`{version,id,createdAt,cwd?,parentSession?,isSeeded,origin?,delegationDepth?,agentPreset?}` |

三者关系：`session.header.cwd` 是会话创建时的规范目录；`workingDirectory` 服务的 `get(session)` 以它为初值并在会话中途改工作区时保持最新，所以“当前值”以 `ctx.workingDirectory.get(session)` 为准。`agent.session.workingDirectory` 之类的属性不是宿主契约，现有 `lib/tools.js:651` 的 `makeCtxScopeResolver` 仅把它们当兜底候选。

## 1. 本次实测数据

- 来源：工作区外 `.tmp/r0-probe-events.jsonl` 的 `pre-step-enter`（行 2 主 agent、行 11 子代理）。两条均记录到 `session.header.cwd = "<workspace>/.tmp/r0-work"`（原值为测试工作目录的绝对路径，本文档脱敏）。
- 该路径同时写入了两处产物：探针 profile 中宿主运行时上下文（system-reminder 里的工作目录）；以及 r0extract 提炼测试的 `raw_messages.scope = "project:<workspace>/.tmp/r0-work"`（`node:sqlite` 只读查询 `.tmp/r0extract/soul.db`）。
- 子代理从父会话继承 `cwd`（两者同值），因此 scope 判断不必对子代理单独处理；但注入仍应按 `docs/r0-subagent-detection.md` 跳过子代理。

## 2. 现有代码中的用法（只读核对）

- `lib/runtime.js:107-119` `deriveScope(payload)`：优先 `payload?.agent?.session?.header?.cwd`，再 `session.meta.cwd`、`agent.cwd`、`payload.cwd`，空/非字符串回落 `'global'`，否则 `normalizeScope(cwd)`。用于 pre-step 召回 scope。
- `lib/tools.js:651-675` `makeCtxScopeResolver(ctx)`：先 `ctx.get('workingDirectory')`（免 `inject` 声明；Cordis 属性读取需要 inject），调 `workingDirectory.get(session)`；异常再回退候选属性；最终 `'global'`。用于记忆工具的 scope 解析。
- `lib/wiring.js:400-408` `sessionScopeOf(session)`：用同一 resolver（`resolveScope({agent:{session}})`）→ `normalizeScope`；把捕获的原话归到会话所属工作区。r0extract 的 raw scope 实测即来自此路径。
- `docs/recon-events.md:168-177`：`workingDirectory` 服务来自 `@deepseek-ai/dsh-working-directory/src/index.ts`；`get(session)` 同步返回字符串；`session.header.cwd` 为 canonical；section 回调中可用 `context.agent.session.header.cwd`。边界：`get(null)` 等无会话调用不在契约内；`defaultDirectory` 行为未验证。

## 3. 结论与建议口径（R1+ 实施时采用，R0 不改代码）

1. `agent/pre-step` 里做注入/召回：直接用 `payload.agent.session.header.cwd`（零依赖、同步、实测可用）；需要“最新当前值”时改用 `ctx.workingDirectory.get(session)`。
2. 工具执行与后台任务（有 `ctx` + `session`、无 payload）：用 `ctx.get('workingDirectory')?.get(session)`；缺失时回落 `session.header.cwd` → `'global'`。
3. 不要把 `agent.id` 当会话 id 用，也不要依赖 `session.workingDirectory` 等未声明属性（仅兜底）。
4. scope 归一继续用 `normalizeScope`（`project:<规范化路径>`），跨会话召回按 scope 过滤的语义不变；非本机/无 cwd 会话落 `'global'`。
5. 本次未测：`workingDirectory.get` 在“会话运行中切换工作区（workspace-root/change）”后的新旧值差异、远程/无文件系统会话的返回值——这些在 R1+ 如需可直接用隔离 profile 补测。
