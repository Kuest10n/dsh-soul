# R0 证据 3：pre-step 参数能否识别子代理（真实模型实测）

**结论：能识别，且有两处独立信号。** 在 `agent/pre-step` 的第二个参数（先经 `next()` 拿到的 decision 之前的 payload）里：
- `payload.agent.options.subagentDepth`：主 agent 无此字段，子代理为 `1`；
- `payload.agent.session.header.origin`：主 agent 无此字段，子代理为 `'subagent'`；伴随 `parentSession`（父会话 id）与 `delegationDepth: 1`。
因此 R1+ 可在 `agent/pre-step` 注入前显式跳过子代理（`subagentDepth > 0 || header.origin === 'subagent'`），防止对常驻子代理远程投递（其消息来源会被构造成 `user`）时误注入。

## 1. 实测数据

来源：工作区外 `.tmp/r0-probe-events.jsonl`（2026-12-25T10:21:43–10:21:52 UTC，真实模型 + subagent 工具调用），探针在 `agent/pre-step` 的 waterfall 进入时、调用 `next()` 前记录 `payload`。

| 字段 | 主 agent（行 2、12、25） | 子代理（行 11） |
| --- | --- | --- |
| `payloadKeys` | `['messages','turn','step','signal','modelSelection','agent']` | 同左 |
| `agent.id` | `session-a5497441-9666-4c00-982f-32ca53847f4c` | `396e34dc-bd31-4b5d-9a76-418f81760053` |
| `agent.options.subagentDepth` | **不存在**（`agentOptions={provider,model}`） | **1** |
| `agent.options.provider/model` | `a2a` / `sn-deepseek-v4-1-flash-1214` | 同左 |
| `session.header.id` | `session-a5497441-9666-4c00-982f-32ca53847f4c` | `396e34dc-bd31-4b5d-9a76-418f81760053` |
| `session.header.origin` | **不存在** | `subagent` |
| `session.header.parentSession` | **不存在** | `session-a5497441-9666-4c00-982f-32ca53847f4c` |
| `session.header.delegationDepth` | **不存在** | `1` |
| `session.header.cwd` | `<workspace>/.tmp/r0-work`（脱敏） | 同左 |

补充：
- `agent.id` 与 `session.header.id` 在主/子会话均相同，不能拿“id 是否以 session- 开头”当可靠判据，`subagentDepth`/`origin` 才是一等信号。
- `agent.options` 还包含 `provider`、`model`（探针只把这些 keys 列入 agentOptions，`subagentDepth` 为整数）。
- payload 里的这批主/子首条消息来源分别是 `source.kind='user'`（主）与 `{kind:'agent-message', form:'relay', senderSessionId:<父会话>}`（子代理任务），二者已被现有捕获过滤区分（只有 `user` 被记录）。主 agent 后续还收到 `{kind:'subagent-settled', form:'notice', summary, stopReason:'completed', senderSessionId:<子会话>}`。
- 注意：本实验里探针对**两个** agent 都做了注入（探针无子代理判断），结果子代理回合也收到了 `dsh-soul` 便签（见 `docs/r0-runtime-context.md` 抓包第 6 行）。正因如此才需要在 R1+ 显式跳过子代理。

## 2. 源码对照（工作区外只读解包）

- `agent/pre-step` 是 waterfall，签名为 `(payload, next)`，payload 含 `agent` 与已 claim 的 `messages`；见仓库 `docs/api-found.md:148-149`（M0 侦察）与本实测。
- 子代理首条任务由宿主构造成 `source.kind='agent-message'`（relay）；常驻子代理的远程投递可能以 `user` 来源进入，因此不能只靠消息 source 过滤，必须加 agent 维度判断。

## 3. 建议实现口径（R1+ 写代码时落地，R0 不改）

在 `lib/runtime.js` 的 `preStep` 中，在 `next()` 之后、compose 之前：

```js
const opts = payload?.agent?.options;
const header = payload?.agent?.session?.header;
const isSubagent = (Number.isInteger(opts?.subagentDepth) && opts.subagentDepth > 0) || header?.origin === 'subagent';
if (isSubagent) return decision; // 不向子代理注入；其原话捕获仍按 source.kind==='user' 判断
```

需补测试：主 agent（无 subagentDepth、无 origin）仍注入；`subagentDepth:1` 不注入；`origin:'subagent'` 不注入；两者皆无但 `source.kind='agent-message'` 无真实 user 文本时不注入。以上为规则草案，按规矩 5 先写验证用例跑出结果再进代码（R1 实施）。

## 4. 局限

- 只测了同进程 `subagent-spawn-in-process` 派生的后台子代理（depth 1，见上）。更深层嵌套、常驻远程子代理、不同 preset 的子代理未实测；建议实现里两个信号都用“或”并辅以单元测试。
- 实验期间探针未记录 `ui` 侧的注入呈现；不影响“能否识别”的结论。
