# R0 证据 5：模型服务是否返回用量字段（实测）

**结论：返回。** 通过 OpenAI 兼容 `openai-completions` 路由（provider `a2a`，baseURL 本机 3065 供应商端点）发起的流式请求，HTTP 200，SSE 响应中带 `usage`（在流末尾的 usage 块）。DSH 把它归一化为 `assistant/message` 会话事件上的 `usage`（`hasUsage: true`），字段为 `inputTokens` / `outputTokens` / `totalTokens` / `cacheReadTokens`。因此 R0 之后的成本估算与“用量明细”可以直接读会话事件或解析 SSE `usage`，无需另建计费探针。

## 1. 抓包原始 usage（供应商 SSE，未改写）

来源：工作区外 `.tmp/r0-proxy.jsonl` 的 `response` 行；代理把 SSE 中最后一个 `usage` 字段原样落盘。全部 9 个上游响应都是 HTTP 200、`stream=true`、`jsonUsage=undefined`、`sseUsage` 非空、`sseError=null`。

**实验 1：探针回合（r0probe，工作区外，真实模型 + 子代理）**

| 响应行 | 时刻 (UTC) | `prompt_tokens` | `completion_tokens` | `total_tokens` | 明细（原文） |
| ---: | --- | ---: | ---: | ---: | --- |
| 3 | 10:21:44.535 | 191 | 44 | 235 | `completion_tokens_details:{reasoning_tokens:37}`, `prompt_tokens_details:{cached_tokens:128}` |
| 4 | 10:21:46.249 | 7062 | 428 | 7490 | `completion_tokens_details:{reasoning_tokens:340,text_tokens:87}`, `prompt_tokens_details:{cached_tokens:0,image_tokens:0,text_tokens:7062}` |
| 7 | 10:21:47.597 | 7543 | 112 | 7655 | `completion_tokens_details:{reasoning_tokens:69,text_tokens:42}`, `prompt_tokens_details:{cached_tokens:7168,image_tokens:0,text_tokens:7543}` |
| 8 | 10:21:49.885 | 7377 | 171 | 7548 | `completion_tokens_details:{reasoning_tokens:167}`, `prompt_tokens_details:{}` |
| 10 | 10:21:52.184 | 7734 | 25 | 7759 | `completion_tokens_details:{reasoning_tokens:20,text_tokens:4}`, `prompt_tokens_details:{cached_tokens:7488,image_tokens:0,text_tokens:7734}` |

**实验 2：真实提炼回合（r0extract，工作区外隔离 DSH_HOME）**

| 响应行 | 时刻 (UTC) | 用途 | `prompt_tokens` | `completion_tokens` | `total_tokens` | 明细 |
| ---: | --- | --- | ---: | ---: | ---: | --- |
| 14 | 10:29:08.518 | 会话标题生成 | 236 | 66 | 302 | `reasoning_tokens:58`, `cached_tokens:128` |
| 15 | 10:29:08.882 | agent 首轮 | 11408 | 162 | 11570 | `reasoning_tokens:77`, `cached_tokens:0` |
| 16 | 10:29:12.145 | **dsh-soul 提炼调用** | 845 | 180 | 1025 | `reasoning_tokens:0`, `cached_tokens:0` |
| 18 | 10:30:26.010 | agent 第二轮（sleep 工具结束后） | 11618 | 2 | 11620 | `reasoning_tokens:0`, `cached_tokens:11520` |

## 2. DSH 归一化后的字段（`assistant/message` 事件）

探针记录 `session/event` 的 `assistant/message`（工作区外 `.tmp/r0-probe-events.jsonl`）：

| 事件行 | session | `usage`（归一化） | `hasUsage` |
| ---: | --- | --- | --- |
| 9 | 主 `session-a549…` | `{inputTokens:7062, outputTokens:428, totalTokens:7490}` | true |
| 22 | 主 `session-a549…` | `{inputTokens:375, outputTokens:112, totalTokens:7655, cacheReadTokens:7168}` | true |
| 23 | 子 `396e34dc-…` | `{inputTokens:7377, outputTokens:171, totalTokens:7548}` | true |
| 30 | 主 `session-a549…` | `{inputTokens:246, outputTokens:25, totalTokens:7759, cacheReadTokens:7488}` | true |

换算关系（实测自洽）：`cacheReadTokens` = `prompt_tokens_details.cached_tokens`；`inputTokens` = `prompt_tokens − cached_tokens`（例：7543 − 7168 = 375）；`totalTokens` = `prompt_tokens + completion_tokens` = `inputTokens + cacheReadTokens + outputTokens`。归一化后 reasoning/text 的拆分不保留，只保留总量；需要细分时看供应商 SSE。

## 3. 说明与边界

- 走的是 `llm-pi-ai`（`api: openai-completions`）→ DSH 内部 `llm` 通道（`ctx.llm.prepareCall`）；billion-context 包裹了流式层，但未剥离 `usage`（走同一通道的提炼调用也在响应 16 拿到完整 usage）。
- 若将来改用自定义 HTTP 直连（不经 DSH 通道），需要自己解析供应商的 SSE `usage`；字段名/是否存在取决于供应商，本证据只证明当前 `a2a` 路由返回。
- 未确认非流式（`stream:false`）的返回形状（本次全部流式，`jsonUsage=undefined` 是因为没有非流式请求）。
- 用量字段可用于 R4+ 的成本查看，但 R0 不实现功能，仅记录事实。
