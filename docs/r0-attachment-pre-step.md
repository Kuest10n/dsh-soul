# R0 证据 8：带附件引用的用户消息经过 pre-step 后引用完整性（新增用例）

**结论：完整（PASS）。** 在真实 `lib/runtime.js` 的 `preStep` + 真实 SQLite（`:memory:`）上新增 2 个用例并运行通过：带 `image` / `file` 附件引用的用户消息经过 `agent/pre-step` 后，原消息对象引用、顺序、content 块数量/顺序/类型、附件的每一个字段全部不变；只允许在末尾追加一条 `source.kind='dsh-soul'` 的纯文本便签，附件引用不会被提前投影或改写。全量测试由 349 增至 **351 pass / 0 fail**。

## 1. 新增用例

- 文件：`test/r0-attachment-pre-step.test.js`（新增，已跟踪前 1 个新文件；现有 `lib/runtime.js`、`lib/wiring.js` 未改动）。
- 运行：`node --test test/r0-attachment-pre-step.test.js` → **tests 2，pass 2，fail 0，duration_ms 192.87**。
- 全量回归：`node --test test/*.test.js`（含新用例）→ **tests 351，suites 4，pass 351，fail 0，skipped 0，duration_ms 2187.88**，exit 0。

### 用例 1：附件引用完整

输入（3 条 `source.kind='user'` 的消息，引用取自 DSH 0.3.0-rc.5 的 `ImageAttachmentRef` / `FileAttachmentRef` 类型定义）：

| 消息 | content 块（按序） | 说明 |
| --- | --- | --- |
| `u-text` | `text` | 纯文本“请看看这张截图里的报错。” |
| `u-image` | `text`, `image`, `file`, `text`, `image` | 图一 `{attachmentId:'sha256:'+64×a, mediaType:'image/png', bytes:123456, width:1280, height:720, name:'截图 2026-12-25.png'}`；文件 `{attachmentId:'sha256:'+64×b, name:'需求说明.pdf', bytes:654321}`；图二 webp |
| `u-file-only` | `file` | 只带附件无文本块的用户消息 |

`runtime.preStep(payload, async () => ({kind:'enter', messages}))` 后的断言与实测：

| 断言 | 期望 | 实测 |
| --- | --- | --- |
| 输出消息数 | 3 条输入 → 4 条（仅 +1） | 4 ✔ |
| 原消息对象引用 | `decision.messages[i] === messages[i]`（i=0..2） | 全部同一引用 ✔ |
| 原消息深比较 | 调用前后 `JSON.parse(JSON.stringify(messages))` 相等（6 个附件字段/对象一个不动） | 相等 ✔ |
| image 块 | 2 个；`attachment` 的 `attachmentId/mediaType/bytes/width/height/name` 逐字段相等且键集合一致 | 6/6 字段相等，键一致 ✔ |
| file 块 | 2 个（`u-image` 内 1 + `u-file-only` 1）；`attachmentId/name/bytes` 逐字段相等 | 全部相等 ✔ |
| 块类型序列 | `u-image` 保持 `['text','image','file','text','image']`；`u-file-only` 保持 `['file']` | 未变 ✔ |
| 注入消息 | 位于末尾，`role:'user'`，`source:{kind:'dsh-soul'}`，`content` 仅 1 个 `text` 块（键恰为 `type,text`），`id` 为新 id 不与原消息冲突 | 符合 ✔ |
| 注入文本纯净性 | 便签文本不含图片名/文件名/sha256 hex | 不含 ✔ |

### 用例 2：文本提取与边界

- `extractUserTexts` 对含附件消息只取 `text` 块并以 `'\n'` 连接：`['第一段\n第二段']`（image/file 块不报错、不被当作文本）。
- 只有附件没有文本的用户消息：`extractUserTexts → []`；`preStep` 原样返回同一个 decision 对象（不追加）。
- 混合批次 `[纯附件真实消息, 文本+附件真实消息, 含附件的其他插件合成消息]`：`extractUserTexts → ['第一段\n第二段']`（合成消息被跳过）；输出 = 原 3 条同对象引用 + 末尾 1 条便签；纯附件与合成消息里的 image 引用原样保留；原消息快照不变。

## 2. 与 DSH 类型的对应（只读解包源码）

工作区外 `.tmp/r0-ref` 中 `@deepseek-ai/dsh-attachment` 与 `@deepseek-ai/dsh-llm` 的类型定义：

```ts
ImageAttachmentRef = { attachmentId: 'sha256:…', mediaType: 'image/png'|'image/jpeg'|'image/webp'|'image/gif', bytes, width, height, name? }
FileAttachmentRef  = { attachmentId, name, bytes }
AdmittedPromptContentPart = {type:'text',text} | {type:'image',attachment:ImageAttachmentRef} | {type:'file',attachment:FileAttachmentRef}
```

`dsh-llm/lib/types/content.js` 的 `projectFilesToText` / `fileHandleText` / `textOnlyImageText` 只在请求序列化阶段按模型能力把 `file`/`image` 投影成文本；pre-step 阶段拿到的仍是带引用的原始块。本用例固定这一契约：**pre-step 侧的 dsh-soul 不得改写引用，只做只读提取**。

## 3. 现有实现核对（未改动，仅验证）

- `lib/runtime.js:84-105`：`extractUserTexts` 只收 `role==='user'` 且 `source.kind` 为空/`'user'` 的消息；`extractMessageText` 仅拼 `block.type==='text'`，对 image/file 块不写回、不抛错。
- `lib/runtime.js:403-417`：`preStep` 先 `await next()`；只在 `decision.kind==='enter'` 且存在真实用户文本时 `{...decision, messages:[...decision.messages, composed.message]}`，原 `decision.messages` 及其元素不复制不修改；异常回退原 decision。
- `lib/runtime.js:378-393`：`buildInjectionMessage` 生成纯文本 `text` 块消息，来源 `SOURCE_KIND`（`'dsh-soul'`）。按 R0 证据 2 的结论保留此来源（`runtime-context` 不通）。
- `lib/wiring.js:87`：捕获侧同样跳过 `source.kind !== 'user'`，并用文本块抽取，不把附件/合成消息当原话入库。

## 4. 边界与未测项

- 本用例是 unit-level 验证：真实 runtime/store + 真实 `preStep` 调用链，输入消息对象按 DSH 类型构造，**不是**一次“真实界面上传图片走完整宿主”的端到端实测；DSH 宿主 chat attachment 在 pre-step 之前是否一定保留为原始 image/file 块，依赖 DSH 自身序列化时序（源码显示投影在请求序列化阶段），本轮未用桌面 GUI 上传真实附件验证。
- 未覆盖：base64/本地路径形式的旧式附件、音频/视频等其它模态、超大附件；DSH 0.3.0-rc.5 的 `AdmittedPromptContentPart` 只有上述三种块。
- 该用例是 R0 的新增回归测试，不是新功能；R1+ 若改动 pre-step/捕获逻辑，必须保持本用例通过。
