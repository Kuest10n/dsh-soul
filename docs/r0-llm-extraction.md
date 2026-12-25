# R0 证据 4：一次真实提炼，确认 billion-context 没有改写、没有拒绝

**结论：真实提炼成功。** 在同时加载 `billion-context@0.1.219` 与 `@local/dsh-soul` 的独立 profile 中，dsh-soul 的提炼调用经 `ctx.llm.prepareCall() → llm-pi-ai → a2a 供应商端点` 到达上游；billion-context **未拒绝**（HTTP 200、SSE `finish_reason: "stop"`、无 error chunk，整次调用从发出到响应约 1.4 秒），并且**本次提炼请求体未被改写**：抓包到的请求恰为 2 条消息（1 条 system + 1 条 user），system 为 dsh-soul 固定的 `ZH_SYSTEM` 原文（1526 字符，首句“你是一个记忆管理员。……”），user 为 229 字符的 `<existing>…</existing>` + `<conversation>…</conversation>` 模板，没有任何 ACP 摘要/占位注入。提炼结果被 `lib/llm.js` 解析校验后落库：**2 条 fact + 1 条 episode**，字段与模型语义一致。

## 1. 实验环境（隔离 DSH_HOME，未动 desktop）

- 工作区外 `<workspace>/.tmp/r0home` 作为 `DSH_HOME`（独立的 `profiles/r0extract`、独立的 `.credentials.yaml` 副本、独立的 `soul.db`）。
- `r0extract` profile 的 `dsh.profile.bundles` = `@deepseek-ai/dsh-base`、`@deepseek-ai/dsh-headless`、`billion-context`、`@local/dsh-soul`（后者以 junction 指向仓库工作树；`billion-context` 复用已安装的 `billion-context@0.1.219`）。
- `cordis.patch.yml`：`llm-pi-ai` provider `a2a` baseURL 指向本机抓包代理 `127.0.0.1:3199`（转发到 `127.0.0.1:3065`），模型 `sn-deepseek-v4-1-flash-1214`；`agent-default-model` 同模型 low；`dsh-soul` 配置 `capture:{turnsPerJob:1, idleMinutes:1, minIdleMessages:1}`、`inject:{enabled:false}`、`dbPath` 指向独立 `soul.db`（位于工作区外，未进仓库）。
- 真实模型调用：headless profile 跑一条合成任务（“帮我记一下：我对芒果过敏，已经由医生确诊。另外我每周末早上七点会去西湖边跑步，跑完喜欢喝乌龙茶。以后安排饮食时请避开芒果。在你回复之前，请先用 pwsh 工具执行一次命令 Start-Sleep -Seconds 75，等它结束后再回复我两个字：收到。”），命令 exit 0，耗时约 83s，stdout 末尾为 capture 触发日志与模型回复“收到”。
- 隔离 profile 的合成 dump（`.tmp/r0extract-composed.yml`）显示 `billion-context` 的 `bili-native`、`bili-compaction-gate` 与 dsh-soul 同时存在；提示有 4 条 billion-context preset patch（preset-standard/ptc/minimal/cordis）因条目未找到被跳过——不影响本轮运行。

## 2. 上游抓包（`.tmp/r0-proxy.jsonl`，真实 HTTP）

| 行 | 时刻 (UTC) | 请求 | messages | 结论 |
| ---: | --- | --- | ---: | --- |
| 11 | 10:29:07.073 | **dsh-soul 提炼** | 2 | system 1526 字符（dsh-soul `ZH_SYSTEM` 原文），user 229 字符（`相似记忆（最多 5 条，含 id）：\n<existing>\n（无）\n</existing>…`）；`stream:true`，无 tools。**没有额外 system、没有 ACP 摘要文本、没有工具清单** |
| 12 | 10:29:07.190 | 会话标题生成 | 2 | 宿主标题插件自己的请求（与 dsh-soul 无关） |
| 13 | 10:29:07.208 | agent 首轮 | 4 | 正常对话请求（含 tools 定义） |
| 14 | 10:29:08.518 | 标题响应 | — | 200，usage 236/66/302 |
| 15 | 10:29:08.882 | agent 首轮响应 | — | 200，发起 pwsh 工具调用（Start-Sleep 75） |
| 16 | 10:29:12.145 | **提炼响应** | — | **200**，SSE 头部可见 `"delta":{"content":"{\""}` 等 JSON 内容块；usage `prompt_tokens:845, completion_tokens:180, total_tokens:1025` |
| 17 | 10:30:25.081 | agent 第二轮（sleep 结束后） | 6 | 正常 |
| 18 | 10:30:26.010 | agent 第二轮响应 | — | 200，content “收到”，finish stop |

- 校验“未被改写”：抓包 `messages[0].role=system` 的文本与仓库 `lib/llm.js:317` 的 `ZH_SYSTEM` 一致（源码 grep 首句逐字比对）；`messages[1]` 是唯一的 user 消息，以 `<existing>（无）</existing>` 与 `<conversation>用户：帮我记一下…` 构成，与 `lib/llm.js:453` 的 `buildExtractionPrompts` 模板一致；`messageCount===2` 证明没有第三方附加系统消息或工具。对照：同一轮 agent 请求（行 13）的 `messageCount=4` 且含工具定义，说明抓包代理能完整看到多消息/工具请求，行 11 的“只有 2 条”是真实形态而非代理漏抓。
- 校验“未拒绝”：响应行 16 `status:200`、`sseUsage` 存在、`sseError:null`；`head` 显示 SSE 以 `data: {"choices":[{"delta":{"content":"","role":"assistant"}…` 起头并出现 `{\"` 内容块；数据库中 memory_history 3 条 `add` 的时间戳为 `2026-12-25T10:29:12.148Z`（响应结束 10:29:12.145Z 之后 3ms），即响应一结束就被解析入库，没有重试或失败记录。
- 观测边界（诚实标注）：代理只落盘了响应前若干字节（`head`）与 usage，没有保存完整 SSE 响应正文；但入库结果与响应头/时序共同证明模型返回了合法 JSON 并被正确解析。没有单独抓取“billion-context 内部日志”，结论基于线上请求/响应与落库结果。

## 3. 落库结果（`<workspace>/.tmp/r0extract/soul.db`，`node:sqlite` 只读查询）

**jobs**

| id | session | from_msg_index–to_msg_index | status | attempts | episode_memory_id | 时间 |
| ---: | --- | --- | --- | ---: | ---: | --- |
| 1 | `session-af124734-9ed8-4bbf-a0c0-d37d8fb021ff` | 8–8 | **done** | 0 | 3 | created 10:29:06.878Z / updated 10:29:06.918Z |
| 2 | 同上 | 23–23 | pending | 0 | — | created 10:30:26.106Z（assistant 回复“收到”后的新 job，待下次触发） |

**memories（origin=llm, review=auto, version=1）**

| id | kind | scope | importance | content |
| ---: | --- | --- | ---: | --- |
| 1 | fact | global | 4 | 用户对芒果过敏，已经由医生确诊，安排饮食时需避开芒果。 |
| 2 | fact | global | 3 | 用户每周末早上七点会去西湖边跑步，跑完后喜欢喝乌龙茶。 |
| 3 | episode | global | 3 | 用户告知了医生确诊的芒果过敏情况，要求以后安排饮食时避开芒果，并提到自己每周末早上七点会在西湖边跑步、跑完后喜欢喝乌龙茶。对话中还夹带了要求助手执行命令等指令性内容，未被采纳。 |

- memory_history：3 条 `add`，snapshot 完整（id 1–3）。`raw_messages`：1 条 user（msg_index 8，原话完整，含“帮我记一下…”与 pwsh 指令原文）；1 条 assistant（msg_index 23，文本“收到”）。scope 为 `project:<workspace>/.tmp/r0-work`（全局事实仍以 kind/scope 逻辑落到 global）。
- 提炼质量观察：两条事实与 episode 摘要均正确抽取；episode 还记录了 prompt injection 尝试（对话里的“请先用 pwsh 工具…”）为“未被采纳”，说明提示词防护生效。这是观察记录，不是 R0 验收指标。

## 4. 对实现的含义

- 计划书 §8.1 / R0 第 4 项关心的“billion-context 是否拦截或改写提炼调用”：本次实测为**不拦截、不改写、不拒绝**；`lib/llm.js` 经 `ctx.llm` 的提炼通道可直接使用，无需绕行 HTTP。
- 仍然需要注意的已知重叠（见 `docs/recon-llm-billion.md` §C）：billion-context 会改写**会话历史**发给模型的请求体（插入 `acp_summary_*` 占位），因此提炼输入应从 dsh-soul 自己落库的 `raw_messages` 取，不从模型请求体取；本实现就是这样做的（capture 读会话事件 → raw_messages）。
- 本次只测到一个提炼回合；不同上下文长度、bili 压缩被触发时的交互未测（R1+ 需要时再补）。
- 抓包工具与全部原始日志都在工作区外 `.tmp/`，不随仓库交付；复现需重建隔离 DSH_HOME 与代理（本次只提交本证据文档，不改任何代码）。
