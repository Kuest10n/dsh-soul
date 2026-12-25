# R0 证据 2：`runtime-context` 标记的合成消息是否仍发给模型（真实模型实测）

**结论：不发给模型（否）。** 该标记只被宿主当作“运行时上下文快照”的占位符：`agent/pre-step` 返回的任意 `source.kind='runtime-context'` 消息在下游被丢弃/替换为宿主自己的最新快照。计划书 v2.0.1 §8.1 的“首选方案”不成立，应按规定回退到现有 `source.kind='dsh-soul'` 合成消息，并保证原话捕获跳过一切 `source.kind !== 'user'` 的消息（当前 `lib/wiring.js:87` 已如此过滤）。

## 1. 实验环境（独立配置，未动 desktop）

| 项 | 值 |
| --- | --- |
| 时间 | 2026-12-25T10:21:43Z–10:21:52Z（本地 18:21） |
| profile | `~/.dsh/profiles/r0probe`（新建；`cordis.yml` 为 `[]`，`cordis.patch.yml` 只配 `llm-pi-ai`/`agent-default-model`/`credentials` 和探针 bundle） |
| 探针 bundle | `r0-probe`（位于该 profile 的 `node_modules/`，工作区外；不写入仓库） |
| 模型路由 | `a2a/sn-deepseek-v4-1-flash-1214`，reasoningEffort low，baseURL 指到本机抓包代理 |
| 抓包代理 | Node HTTP 代理，`127.0.0.1:3199 → 127.0.0.1:3065`；把每个请求的 `model`、`messageCount`、每条的 `role` 与文本前 4000 字写入工作区外 `.tmp/r0-proxy.jsonl` |
| 真实模型调用 | 是。任务：让 agent 调一次 subagent 工具并返回 `CHILD_OK`；模型确实发起 subagent 工具调用并完成两次主循环 + 一次子代理回合，原始输出见 `.tmp/r0-run1.out`（`CHILD_OK`） |

**探针行为**（`node_modules/r0-probe/index.js`）：
1. 仅用于观测的 `agent/pre-step` waterfall：先 `await next()`，记录 `decision.messages`，然后追加两条合成 `user` 消息并返回 `{...decision, messages:[...decision.messages, ...extra]}`：
   - A：`source: {kind:'runtime-context'}`，文本以 `R0RC_MARKER_INJECTED_BY_PLUGIN_7f3a` 开头（“Reply with the single word ACK.”）
   - B（对照）：`source: {kind:'dsh-soul'}`，文本以 `R0DS_MARKER_INJECTED_BY_PLUGIN_7f3a` 开头（同样 ACK）
2. 两者都在 `pre-step` 返回的 decision 中。抓包代理独立记录真正发往上游的 HTTP 请求体。

## 2. 实测结果

探针日志（工作区外 `.tmp/r0-probe-events.jsonl`，本次实测为该文件 31 行）：

| 行 | 事件 | 关键内容 |
| ---: | --- | --- |
| 2 | `pre-step-enter` | 主 agent，`payloadKeys=[messages,turn,step,signal,modelSelection,agent]`；`sessionHeader.id=session-a5497441-9666-4c00-982f-32ca53847f4c` |
| 3 | `pre-step-decision` | `decision` 的 `messages` 中**尚无**任何探针消息（只有 real user 与宿主 runtime-context 快照） |
| 4 | `pre-step-inject` | `modes:[runtime-context,dsh-soul]`；`injected` 两条（A、B）已随返回 decision 交给宿主 |
| 11 | `pre-step-enter` | 子代理会话 `396e34dc-…`，`origin:subagent` |
| 16–17 | `pre-step-decision` / `pre-step-inject` | 子代理回合同样拿到 decision 后追加 A、B |
| 13–14、26–27 | 主 agent 后续 step（tool 结果后续步、subagent-settled 通知步） | 每步 decision 后同样追加 A、B |

**真实 HTTP 请求记录**（`.tmp/r0-proxy.jsonl` 第 1–10 行，均 HTTP 200）：

| 行 | 时刻 (UTC) | 请求类型 | messages | 含 `R0RC_MARKER` | 含 `R0DS_MARKER` |
| ---: | --- | --- | ---: | ---: | ---: |
| 1 | 10:21:43.208 | 主 agent step1 | 5 | **0** | 1 |
| 2 | 10:21:43.209 | 标题生成（session title，2 条 system/user） | 2 | 0 | 0 |
| 5 | 10:21:46.318 | 主 agent step2（工具结果后） | 8 | **0** | 2 |
| 6 | 10:21:46.342 | 子代理回合（转发的 agent-message） | 5 | **0** | 1 |
| 9 | 10:21:49.917 | 主 agent step3（子代理完成通知后） | 12 | **0** | 3 |

- 全部 5 个真实请求中 `R0RC_MARKER` 出现次数：**0**。即使 `pre-step-inject` 显示 A 已在 decision 中，模型侧从未收到它。
- 对照 B（`source.kind='dsh-soul'`）出现在全部 4 个 agent 请求中（第 1、5、6、9 行），且在主会话随步累积（1 → 2 → 3 份），子代理回合也收到 1 份。这同时证实两个风险：合成消息会进会话历史、逐步重复占 token；且未做子代理判断时会对子代理注入。
- 请求里仍有宿主自己的 `<system-reminder>` 运行时上下文（如工作目录、技能清单）：它们是宿主 `runtime-context` 快照，与探针 A 不同，不受本条结论影响。

## 3. 宿主源码佐证（只读解包，工作区外 `.tmp/r0-ref`）

`@deepseek-ai/dsh-agent-loop/src/agent.ts:446-455`（桌面版 0.3.0-rc.5）：

```ts
for (const message of decision.messages) {
  if (message.source.kind === 'runtime-context') {
    if (context !== undefined && !contextAdmitted) {
      this.session.append('user/message', context, { surfaceOp: 'append' })
      contextAdmitted = true
    }
  } else {
    this.session.append('user/message', message, { surfaceOp: 'append' })
  }
}
```

即：遇到任何 `runtime-context` 来源的消息，宿主只落一次它自己根据当前 system prompt 生成的最新 `context` 快照，**不落该消息本身**；其他来源（如 `dsh-soul`）才原样 `append` 进会话并进入下一次模型请求。这解释了实测的 0 次出现。

## 4. 对实现的直接含义（供 R1+ 采用，R0 不改业务代码）

1. 便签注入消息继续使用 `source.kind='dsh-soul'`；`runtime-context` 不可用于自定义内容。
2. 原话捕获必须跳过非 `user` 来源：`lib/wiring.js:87` 的 `msg.source.kind !== 'user'` 过滤条件保持；需要用测试固化（防 R3+ 回归）。
3. `source.kind='dsh-soul'` 消息会被写入会话日志并随历史重复发给模型（实测主会话 3 步累计 3 份）。这是已接受的回退代价，须在 R1+ 的注入生命周期里正视（计划书 §8.1 备选已写明）。
4. 子代理也能收到注入：需要 R1+ 依据 R0 的子代理识别结论显式跳过（见 `docs/r0-subagent-detection.md`）。

## 5. 复现

探针配置、探针源码在工作区外：`.tmp/r0home` 之外仅 `~/.dsh/profiles/r0probe`；代理脚本 `.tmp/r0-proxy.cjs`；日志 `.tmp/r0-proxy.jsonl`、`.tmp/r0-probe-events.jsonl`、`.tmp/r0-run1-*`。这些均未提交，不进仓库；复现需要重放 profile 与探针（工作区外，本次不随仓库交付）。
