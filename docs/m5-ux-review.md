# dsh-soul M5 管理页 UI/UX 评审（只读 · 静态）

- 评审范围：`lib/client/app.js`、`api.js`、`i18n.js`、`styles.js`、`docs/m5-admin-contract.md` §5–§6、`docs/m5-ui-contract.md`；为核对交互语义另读了 `lib/admin.js`、`lib/store/memories.js`、`lib/http.js`。
- 主题 token 核对：读取本机 DSH 安装包 `resources/app.asar` 内 CSS 变量定义（未在页面 computed style 上验证）。
- 方法限制：未启动浏览器/服务/桌面控制，无真实 React 渲染、截图与交互证据。下文「视觉/交互」结论均为**静态推断**；能从源码路径或 token 实际值直接推出的，已注明证据。

## 1. 结论先行

**带条件可用**：浅色主题下主流程完整、可交付给用户试用；**DSH 深色主题在修掉 P0-1 之前不建议交付**。

最担心的 3 个风险：

1. **深色主题主操作控件白字近白底，几乎不可读（P0，静态高置信）**。DSH 暗色主题 `body[data-ds-dark-theme]` 把 `--dsw-alias-brand-primary` 定义为 `rgb(249,250,251)`（近白），而插件把它当作主色背景并硬编码 `color:#fff`：主按钮、激活标签、选中会话 chip 全部命中。只缺真机截图确认，代码与 token 值都已核实。
2. **编辑保存的错误恢复会丢用户输入或把状态带歪（P1，代码路径确定）**。版本冲突时用服务端最新内容整体覆盖用户正在编辑的表单；「内容保存成功但固定失败」被报成「保存失败，内容仍保留」，且 `expectedVersion` 未更新，重试必再冲突。
3. **键盘可达性与失败反馈不足（P1，静态推断）**。弹窗无初始聚焦/焦点陷阱/Escape/焦点还原；错误 toast 6 秒自动消失且放在 `aria-live="polite"` 容器里；导入文件入口是 `<label>` 非键盘可达。离开片刻就看不到失败原因，读屏用户可能听不到错误。

另有两项与用户目标直接相关的**功能缺口**（不是渲染问题）：面板没有「删除记忆」（只有归档）；被「拒绝」的条目在界面上无处可查。

## 2. 分级问题清单

### P0（阻断）

**P0-1 深色主题：主按钮 / 激活标签 / 激活会话 chip 白字近白底，文字不可见**
- 位置：`lib/client/styles.js:23`（`--ds-accent: var(--dsw-alias-brand-primary, …)`）、`:64-65`（`.ds-soul-btn--primary{background:var(--ds-accent);color:#fff}`）、`:123-128`（`.ds-soul-tab--active` 及角标）、`:191`（`.ds-soul-session-chip--active`）。
- 证据：DSH 安装包 `app.asar` 中 `--dsw-alias-brand-primary` 在浅色为 `rgb(15,17,21)`、在 `body[data-ds-dark-theme]` 为 `rgb(249,250,251)`；`--dsw-alias-label-primary-inverted` 在浅色为 `#fff`、深色为 `rgb(53,54,56)`。
- 现象：深色下 `.ds-soul-btn--primary` 是 `#fff` 字 on `#f9fafb` 底（≈1.04:1）。受影响：批准/保存/导出/新增提交等所有主按钮、7 个标签的当前激活态与角标、原话页选中的会话 chip。
- 影响：暗色主题下用户几乎找不到/读不出主操作和当前分区——这是用户目标里明确要求的「深色主题」失效。同类但较轻：`:68` `.ds-soul-btn--danger-solid{background:var(--ds-danger);color:#fff}` 在深色为白字 on `#f25a5a`（≈3.3:1，低于 AA 4.5:1）。
- 建议修法：把「主色底上的前景色」换成成对 token：`color: var(--dsw-alias-label-primary-inverted, #fff)`（浅色白、深色深灰），角标/描边/半透明叠加同理；danger-solid 在深色改用深色前景或更深的红。fallback `#6fa3ff` 也一并换。补一条真实暗色主题的目视回归。

### P1（明显体验缺陷）

**P1-1 版本冲突时用服务端最新内容整体覆盖用户未保存的编辑，文案却让用户「核对后再次点击保存」**
- 位置：`lib/client/app.js:1418-1433`（`form: formFromMemory(mem)` 覆盖 `mm.form`）；文案 `lib/client/i18n.js:507`、`form.edit.conflict`。
- 现象：另一标签页/轮询期间别人改了这条记忆 → 用户保存冲突 → 弹窗表单被替换成最新版本，自己刚输入的内容直接丢失，错误提示却暗示「你的内容还在，核对后保存即可」。
- 影响：用户纠正记忆的输入白费且不知情；对「纠正记忆」这一核心目标是数据损失级体验。
- 建议修法：冲突时保留用户表单；另把最新版本作为只读对照/字段级 diff 展示，提供「采用最新并丢弃我的修改」显式按钮；文案改为「你的修改仍保留在表单中，请对照最新版本合并后再保存」。

**P1-2 「内容已保存、仅固定失败」被报成保存失败，且状态过期导致重试必冲突**
- 位置：`lib/client/app.js:1438-1446`；`lib/store/memories.js:180-221`（update 成功已 version+1）。
- 现象：`update` 成功、随后 `pin` 失败 → 弹窗仍在、`memory/expectedVersion` 还是旧值，错误为 `describeError(r2) + ' ' + form.saveFailedStay`（「保存失败，内容仍保留在表单中…」）。但内容其实已入库，再点保存要么 `noChanges` 要么 `version_conflict`。
- 影响：用户误以为内容没保存而重复操作；重试必撞冲突，再触发 P1-1 的覆盖。
- 建议修法：pin 失败时把 `r.version` 回写进 `memory/expectedVersion`，文案改为「内容已保存，仅固定状态未生效，请重试固定」；或把 pin 拆成保存后的独立提示，不阻塞弹窗关闭。

**P1-3 编辑命中敏感规则是死路：提示「需要再次确认后才能写入」，但编辑弹窗没有任何确认/放行入口**
- 位置：`lib/store/memories.js:165-170`（`updatePolicy` 对 `by='ui'` 也返回 `{ok:false,error:'sensitive'}`）；`lib/client/app.js:1435` 只 `setModalError(describeError(r))`；文案 `lib/client/i18n.js:511`。
- 现象：用户把一段含密钥/密码的内容填进编辑框保存 → 报「内容命中敏感规则，需要再次确认后才能写入」。编辑弹窗只有「保存/取消」，重试永远失败（host 对 update 没有确认参数）。同时 host 会追加一条「已拦截」审计，但 UI 没告诉用户去哪放行。
- 影响：用户被文案误导反复重试；唯一出路（改写内容，或到「已拦截」重新填写放行）不可发现。
- 建议修法：update 的 `sensitive` 用专用文案：「编辑内容命中敏感规则，无法保存。请改写内容，或归档后在『新增记忆』中提交并在提示时确认」；可选加一个「去『已拦截』查看」的提示。

**P1-4 没有「删除记忆」能力，只有归档（与用户目标「归档/删除记忆」不符）**
- 位置：`lib/http.js:136` `ACTIONS` 白名单与 `lib/admin.js` 均无 delete/purge memory 动作；前端 `MemoryCard` 只有 编辑/固定/归档(恢复)/历史（`app.js:818` 起）。
- 现象：归档是软删除，归档条目仍留在库里、仍在「已归档」视图可查，无法彻底清除；含敏感内容的记忆无法从面板移除。
- 影响：用户要「删掉一条不该被记住的记忆」时只能归档，若误以为已删除会造成隐私预期偏差。
- 建议修法：二选一并写进契约——(a) 在归档确认里明说「归档后不再参与检索，可在『已归档』中找回，不会物理删除」；(b) 补 `delete`/`purge` host 动作 + 仅对已归档条目开放的二次确认删除。

**P1-5 被「拒绝」的条目在面板中无处可查，审批后的「原因」也无法回看**
- 位置：`lib/admin.js:383` 起 `listMemoryTab` 恒带 `review IN ('auto','approved')`；7 个 tab 与状态筛选（active/archived/stale/all）都不含 rejected；`MemoryCard` 虽定义了 `rejected` 徽标（`app.js:796`）却永远渲染不到。
- 现象：待确认条目点「拒绝」后从列表消失，之后在任何分区/筛选里都找不到它；`pending.hint` 说「记录仍留在历史中」，但界面没有入口查看被拒条目及其原因/历史。
- 影响：用户目标「审批待确认条目并看到通过或被拒的原因」只完成了一半；误拒后无法回看与纠正。
- 建议修法：在待确认分区加「已处理」筛选（approved/rejected 切换），或新增只读的「已拒绝」视图；至少让被拒条目能点开历史。

**P1-6 待确认的「原因」对去重类不本地化，直接显示内部码**
- 位置：`lib/client/app.js:72`（`reasonText` 回退原始串）、`:874`；`lib/store/memories.js:97,126`（`reason='dedup_duplicate'` / `'dedup_correction'`）；`lib/client/i18n.js:213-214` 只有 `reason.sensitive_released`、`reason.injection`。
- 现象：去重闸门判为待确认的事实/世界书，卡片上显示「原因：dedup_duplicate」；敏感/注入类则同时显示警告框和一行重复的「原因：敏感内容放行」。
- 影响：用户看不懂为什么这条要人工确认，削弱审批判断。
- 建议修法：补 `reason.dedup_duplicate`（「与已有记忆高度相似，等待确认」）与 `reason.dedup_correction`（「疑似对已有记忆的修正」）；`reasonText` 未知码回退为「其它原因」而不是原码；warn 与 reason 去重显示。

**P1-7 弹窗没有焦点管理：打开不聚焦、Tab 会跑到背后页面、Escape/点遮罩都不关**
- 位置：`lib/client/app.js:277-295`（`Modal` 只有 `role="dialog" aria-modal="true" aria-label`，无 keydown、无 backdrop onClick、无 ref/聚焦逻辑）；全局无 focus trap。
- 现象：键盘用户打开编辑/确认/历史弹窗后，焦点仍留在触发按钮（背后页面），Tab 顺序继续走背后的控件；无法用 Escape 关闭；关闭后焦点无还原。`aria-modal="true"` 与真实焦点行为不一致，读屏体验更差。
- 影响：键盘/读屏用户难以完成编辑、审批、放行等主流程；属于无障碍阻断。
- 建议修法：打开时聚焦弹窗标题或首个可交互控件；Tab/Shift+Tab 循环；Escape 在非 busy 时调用 `closeModal`；关闭后还原触发元素焦点；用 `aria-labelledby` 指向标题。

**P1-8 操作失败只靠 6 秒自动消失的 toast；错误也用 `aria-live="polite"` 播报；单条审批失败没有持久报告/重试**
- 位置：`lib/client/app.js:1203-1216`（`TOAST_MS=6000` 自动移除）、`:591`（toast 容器 `role="status" aria-live="polite"`）、`:1282-1298`（`perform` 失败只 `pushToast('error', …)`）；仅「刷新失败」才有持久 `ErrorBanner`。
- 现象：批准因 `profile_exists` 被拒、固定失败、导入失败等只在右下角闪 6 秒；离开工位/被别的事情打断就再也看不到原因，也没有「重试」按钮。`profile_exists` 的提示虽写了「请先归档已有画像」，但失败后列表已刷新，用户还得自己找回待确认项。
- 影响：失败可恢复性差；读屏用户可能听不到 polite 错误。
- 建议修法：错误 toast 不自动消失（或至少 15s + hover 暂停）；错误容器改 `role="alert" aria-live="assertive"`；单条审批失败也走 `report` 弹窗（带原因与下一步）；在列表顶部保留「上一次操作失败」条带重试。

**P1-9 批量部分失败后仍清空全部选择，含失败项**
- 位置：`lib/client/app.js:1613-1620`（`onSuccess: function () { setSelectedIds([]); }` 无条件清空；`ok:true, failed>0` 走 onSuccess）；失败明细见 `lib/client/api.js:374-466`。
- 现象：批量批准 5 条、2 条因画像冲突失败 → 报告显示失败 2 条，但选择已清空，用户要重试失败项必须重新勾选（且失败项通常需先处理冲突）。
- 影响：多一步操作，且用户容易以为失败项也已被处理。
- 建议修法：onSuccess 用 `r.results` 计算失败 id 保留在 `selectedIds`；报告关闭后失败项保持勾选。

**P1-10 导入区两个相邻控件都叫「导入」，且文件选择入口键盘不可达**
- 位置：`lib/client/app.js:1085-1087`（`input.ds-soul-hidden-file` + `label.ds-soul-btn[htmlFor]` 文案 `act.import`，紧邻 `btn('go', … tr('act.import'))`）；`lib/client/styles.js:202`（`.ds-soul-hidden-file{opacity:0;pointer-events:none}`）。
- 现象：同一个行里出现两个「导入 / Import」——左边点开文件选择器，右边提交文本框内容；用户不知道该点哪个。`<label>` 不可 Tab 聚焦、无 role/tabIndex/keydown，键盘与读屏用户打不开文件选择。
- 影响：导入主流程对新用户不清晰；键盘用户无法用文件方式导入。
- 建议修法：label 文案改「选择文件…」，按钮改「导入文本」/「导入」并放在文本框旁；label 加 `role="button" tabIndex={0}` + Enter/Space 触发 `input.click()`（或直接用可见 button 触发）。

**P1-11 范围下拉只从「当前页 items」派生，跨页的项目范围无法选择**
- 位置：`lib/client/app.js:723`（`['all'].concat(U.deriveScopes(snap.items, c.scope))`）；`lib/client/api.js:204-210`（只取 items[].scope）；`lib/admin.js:304-337` `buildStats` 未返回 scopes 列表。
- 现象：若某项目范围（`project:…`）的条目都在第 2 页之后，第 1 页的下拉里看不到它；切 tab 会重置 scope 为 all，回到原分区又要重新翻页找。
- 影响：用户无法稳定按项目范围筛选；项目多的用户基本用不了这个筛选项。
- 建议修法：host 在 snapshot 顶层返回 `scopes`（去重排序的全量范围），前端直接消费；过渡期可把已见过的 scope 缓存在组件级 state/ref 里。

### P2（打磨项）

- **文案自相矛盾**：`form.edit.note`（`i18n.js:319`）说「固定/归档状态不在这里修改」，但编辑弹窗里就有「固定」复选框且保存会发 `pin`（`app.js:436-446`）；归档确认框正文直接拼 `card.archivedHint`（「已归档：…可点『恢复』」），归档前读起来像已归档（`app.js:1463`）。→ 改 note 为「归档状态不在这里修改」，归档确认换成「归档后不再参与检索，可在『已归档』中恢复」。
- **`raw.sessionNone` 文案与实际行为不符**：`i18n.js:259` 说「当前没有选中会话，将清空整个原话档案」，但无选中会话时「清空当前会话原话」按钮是禁用的（`app.js:1105` 附近），该文案只作为禁用态 title 与无会话 toast 出现，易被误读为「点它会清空全部」。→ 改为「请先在上方选择一个会话」。
- **导入确认缺摘要**：`openImportConfirm`（`app.js:1724-1738`）只显示通用说明，不告诉用户将导入多少条、是否含敏感原文/原话；空文本点「导入」只报「不是合法 JSON」。→ 确认框展示 `memories/raw` 条数与「导入后全部进入待确认」；空文本提示「请先选择文件或粘贴 JSON」。
- **导出下载失败后数据不保留**：`app.js:1692-1704` 失败只 toast「导出已生成，但浏览器未允许触发下载」，用户只能整包重新导出；可缓存最近一次 `r.data` 提供「重试下载」。
- **英文界面混入中文服务端消息**：`describeError` 末尾追加 `message`（`api.js:290-315`），批量/归档失败明细用 `f.message`（`api.js` classifyResult），英文 locale 下会看到中文句子。→ 英文只显示本地化码，服务端 message 放进 `title` 或仅 debug。
- **内部术语直出**：`settings.noCapture` 的「capture = null」、`settings.note` 的 API 路径、`blocked.rulesKnown` 的「stats.rules / stats.blockedRules」、`pending.sensitiveWarn` 的「(sensitive_released)」、`error.active_sessions_unavailable` 的「activeSessionIds」（`i18n.js:41,47,225,513` 等）——面向终端用户偏技术。→ 改为白话，技术细节折叠到「高级信息」。
- **设置区只读的困惑**：Header 已显示「严格审核 关闭」，设置 details 里再重复一次；「请到 dsh-soul 配置中修改」没说具体在哪（`i18n.js:40`）。→ 给出 DSH 设置入口/配置文件路径，或整块默认折叠并在标题注明「只读」。
- **首屏错误态重复**：`ErrorBanner` 已含标题+重试，`View` 的 `!snap && error` 分支又给一遍「无法加载记忆管理数据」+重试按钮（`app.js:1135,1139-1143`）；此时 tabs 仍以 0 计数渲染，容易误以为「真的没有数据」。→ 合并为单一错误态，tabs 在无快照时隐藏或置灰。
- **React key 警告**：`View` 中 `children.push(Header(...))`、`SettingsPanel(...)`、`FooterPanel(...)` 返回的元素没有 key（`app.js:1132,1134,1160`）；`errorBox` 被直接塞进 body 数组（`app.js:333,430` 等）；`fieldInput` 的 input 无 key（`app.js:298`）；`:1133` 还有一个恒为空的 `<p>`。→ dev 控制台会刷 warning，顺手补 key 并删死代码。
- **历史版本恢复的确认框替换了历史弹窗**：`onHistoryRestore`（`app.js:1483-1495`）调 `openConfirm` 覆盖 `modal`，取消后回不到历史列表，得重新打开。→ 确认框叠在历史弹窗上，或取消时恢复 `{type:'history'}`。
- **同步删除按钮始终可点**：`app.js:1108`；契约 §7.10 建议宿主不支持时隐藏/禁用，现在只能等点了以后用错误文案解释 `active_sessions_unavailable`。→ snapshot 带能力位或按错误码置灰。
- **轮询 3 秒偏激进**：`app.js` `POLL_MS=3000`、`i18n.js:46`；契约建议 15–30s。库大时每 3 秒一次快照。→ 调到 10–15s，或在 `document.hidden` 之外再按「上次操作时间」退避。
- **视觉打磨（静态）**：meta/badge/hint 11.5–12px 偏小；输入框 focus 仅淡 `box-shadow: rgba(77,141,255,.18)` 且 `outline:none`（`styles.js:135`），键盘用户几乎看不出焦点；toast 关闭按钮无 focus 样式；暗色下 `--dsw-alias-border-l1/l2` 是否够对比需目视。
- **长内容**：归档记忆 5 行截断且无展开（`styles.js:164`；i18n 有未用的 `act.expand/collapse`）；原话长消息全量铺开无折叠；历史快照全文也不折叠。→ 提供「展开全文/收起」，原话卡片默认截断 N 行。
- **敏感确认弹窗（新增记忆路径）**：`viewSensitive`（`app.js:394-415`）只有「取消/仍然写入到待确认」，取消即关闭并丢失已填写的整份表单，没有「返回编辑」。→ 加「返回修改」回到 add 弹窗并保留 form。
- **编辑弹窗不显示 kind/scope**（标题只有 `#id`），用户不知道自己在改哪类/哪范围的记忆。→ 标题下加一行只读元信息。
- **搜索范围**：`listMemoryTab` 只对 `content`、`keys` 做 `LIKE`，不搜 `data` 结构化字段（`admin.js:379-383`）。中文子串搜索可用（LIKE 子串匹配，无分词问题，**不需要**「中文分词」提示）；placeholder「搜索内容或关键词…」准确。若 `data` 里常放要点，建议提示「只搜正文与关键词」。

## 3. 做得好的点

- **blocked 的脱敏边界干净**：`BlockedCard` 只读取白名单字段（rules/index/kind/by/at/preview），不碰任何额外字段（`app.js:914-941`）；host 只存打码预览、放行必须重填全文；测试用 vnode 序列化断言不泄露明文。
- **导出安全**：默认脱敏；勾选「包含敏感原文」后必须过二次确认+勾选+危险按钮，并明说文件将含明文密钥/密码；结果报告含命中/脱敏计数。
- **确认门控到位**：归档、恢复版本、清空原话（全部/当前会话）、彻底删除、归档全部过时、批量拒绝、敏感批准都有确认，危险操作有 danger 样式。
- **旧数据与断线处理**：刷新失败保留旧快照并显示 stale 横幅+重试；轮询在忙/弹窗/页面隐藏时暂停；写操作有 busy 重入保护，不并发打架。
- **结果分类与报告**：批量部分失败、归档过时、清空原话、导入都有报告；放行 blocked 的 `not_found` 审计前移有明确处理；导入一律进待确认。
- **i18n**：469 个键中英成对、缺键回退、无占位符残留；术语一致（画像/世界书/事实/摘要/原话/待确认/已拦截），没有把「便签」混进来。
- **样式工程**：全部 scoped 在 `.ds-soul-root`，token 化并带浅/深 fallback，有 640px 窄屏媒体查询与 `prefers-reduced-motion`；aria-label/role 覆盖较广（tablist/tab/alert/status/dialog）。
- **代码结构**：`perform` 单一写出口；api 层不 reject；`classifyResult`/`outcomeFor` 纯函数便于测试。

## 4. 需真实浏览器目视/交互才能确认的清单

1. **P0-1 深色主题**：在 DSH 切到暗色，核对主按钮/激活标签/角标/选中会话 chip 的实际前景色（是否继承到 `--dsw-alias-brand-primary` 的深色值），以及 danger-solid 观感；切换明暗与语言后是否即时生效。
2. **层叠上下文**：弹窗 backdrop、toasts（z-index 2147483000+）在 DSH 设置页容器内是否被裁切、被侧栏/顶栏压住；窄栏与宽屏下 7 个 tab + 工具栏 + 10 格统计条的换行/溢出；长 `project:` 路径在下拉与标签里是否截断。
3. **真实 React 版本**：缺 key 的 warning 是否只在 dev；`View` 里直接调用函数组件（而非 `h(Header,…)`）在宿主 React 18/19 下是否稳定；受控输入（搜索框、导入 textarea、编辑表单）输入中文 IME 组合时是否丢字或光标跳动。
4. **下载与文件选择**：导出 blob + `a.click()` 在真实浏览器是否触发；`label[htmlFor]` 点文件选择是否打开（各浏览器），键盘 Tab 是否确实跳过它。
5. **键盘与读屏**：Tab 顺序、弹窗内焦点是否跑出、Escape 行为、toast 关闭按钮可达；读屏对 `role="status" aria-live="polite"` 的错误 toast 是否播报。
6. **轮询副作用**：3 秒静默刷新时列表重渲染是否造成滚动位置跳动、正在输入的搜索框失焦（`queryDraft` 是独立 state，理论上不受影响，但需真机确认）。
7. **视觉细节**：暗色下边框/次要文字对比度、11.5px 小字在 100%/125% 缩放下是否可读、输入框焦点环是否可见。
8. **刷新失败 + 旧快照**：断开 /panel 后 stale 横幅、旧数据提示、重试按钮与列表是否一致（有真实渲染才能确认没有闪烁或重复提示）。

---

## lead 处置记录（2026-12-25 07:43）

- **P0-1 已修复**：`lib/client/styles.js` 新增 `--ds-on-accent: var(--dsw-alias-label-primary-inverted, #ffffff)`；主按钮、激活标签文字、激活标签角标、激活会话 chip 的前景由硬编码 `#fff` 改为 `var(--ds-on-accent)`。浅色主题 brand-primary 近黑 + 白字，深色主题 brand-primary 近白 + 深灰字。已重建 `lib/client.js` 并复跑 279 项测试全绿。danger-solid 仍为白字红底（深色下约 3.3:1），留作后续打磨。
- **P1-1 ~ P1-11、P2：未修**，记录在案作为下一轮迭代输入。优先级建议：P1-1（版本冲突保留输入）、P1-2（update 成功 pin 失败的状态回写与文案）、P1-3（编辑命中敏感规则无出口）、P1-4（无物理删除入口）、P1-7/P1-8（弹窗焦点与失败反馈持久化）。
- 真实浏览器目视/交互验收因桌面控制授权超时未完成，仍待用户或后续会话补验。

---

## M5-D 修复记录（2026-12-25 08:55，m5-ux-fix-b）

> 详细证据、命令输出与风险见 `docs/verify/verify-m5d-20261225-0855.md`；前端契约变更见 `docs/m5-ui-contract.md` §8。

- **P1-1 已修**：版本冲突不再覆盖用户输入。`onSaveEdit` 冲突时只拉取并展示 `modal.latest`（最新版本框），`modal.form` 原样保留；提供危险按钮「采用最新并丢弃我的修改」（`act.adoptLatest`）仅显式点击才覆盖；`form.edit.conflict` 文案改写准确。
- **P1-2 已修**：`update` 成功而 `pin` 失败时回写新 `version` 到 `expectedVersion` 与 `modal.memory.version`，错误文案「内容已保存，仅固定状态未生效，可重试固定。」+ 具体原因；重试保存只重发 pin，不再版本冲突。
- **P1-3 已修**：编辑命中敏感规则返回 `sensitive` 时显示专用文案 `form.edit.sensitive`（改写内容去掉敏感信息后重试，或归档后到「新增记忆」提交并在敏感提示时确认），不再误导直接重试。
- **P1-4a 已修**：归档确认文案为「归档 #{id}：归档后不再参与检索，可在『已归档』中恢复，不会物理删除。」；note 指引彻底删除先归档。
- **P1-4b 已修**：新增 Host 动作 `purge`（`ADMIN_ACTIONS` 白名单、`store.purgeArchivedMemory`）：仅已归档条目可物理删除，否则 `{ok:false,error:'not_archived',archived:false}`；非法/不存在 id → `not_found`。删除 memories + memory_history + 清空 jobs.episode_memory_id；FTS 由 DELETE 触发器同步（测试断言 FTS 行数减一且 `integrity-check` 通过）。前端仅已归档卡片显示危险实心「彻底删除」按钮，二次确认带 `danger:true` + 必须勾选 `confirm.purge.check`。
- **P1-5 已修**：`snapshot({tab:'pending', review:'pending'|'approved'|'rejected'})` 支持只读已处理视图（非法值 `invalid`）；待确认分区加「查看」下拉（待确认/已批准/已拒绝），只读视图无勾选框/批量操作；`mapMemory` 为已拒绝条目派生原因（敏感/注入重判、去重候选给 `dedup_duplicate`）；历史弹窗新增 `history.reason` 行显示「当时需要确认的原因」。
- **P1-6 已修**：`reason.dedup_duplicate` / `reason.dedup_correction` / `reason.other` 本地化 zh/en；未知原因码显示「其它原因」；待确认/记忆卡片对 dedup 只显示一行 `pending.dedupWarn`，不再重复「原因：…」。
- **P1-7 已修**：Modal 弹窗打开聚焦首个可交互控件或标题（`data-autofocus` 优先），Tab/Shift+Tab 焦点陷阱，非 busy 时 Esc 关闭，关闭后还原焦点；`role=dialog aria-modal=true aria-labelledby="ds-soul-modal-title"`、`tabIndex:-1`、关闭键 busy 禁用。真实 DOM 焦点行为仍需 GUI 验收。
- **P1-8 已修**：错误 toast 不再自动消失（仅手动关闭），非错误 toast 7 秒且悬停暂停/离开恢复；toast 分两组：错误组 `role="alert" aria-live="assertive"`、其余 `role="status" aria-live="polite"`；单条审批失败弹 report 报告（原因+下一步）；列表顶部新增 `failure` 条带（`role="alert"`）保留上次失败动作并可重试或关闭。
- **P1-9 已修**：批量审批/拒绝部分失败时 `setSelectedIds(failedIds)` 只保留失败项勾选（全成功清空），并提示 ok/failed 计数与失败报告。
- **P1-10 已修**：新增真实 `<button>`「选择文件…」（`act.importPick`）键盘可达（Tab/Enter/Space 原生支持），点击触发隐藏文件 input 的 `click()`；与「导入文本」文案区分。
- **P1-11 已修**：Host `snapshot()` 顶层新增全量 `scopes`（`listScopes()`：从 memories 去重排序，global 优先），不随分页/筛选/review 变化；`normalizeSnapshot` 保留并由范围下拉消费（兼容仅从已见条目推导的过渡逻辑）。
- **P2 已修**：`form.edit.note` 与归档确认矛盾修正；`raw.sessionNone` 文案；导入确认展示条数摘要（`footer.importCount`）；Header/SettingsPanel/FooterPanel/errorBox/fieldInput 等 React 缺 key 补齐并有兄弟 key 完整性测试；历史恢复确认取消/Esc/backdrop 回到历史弹窗（`onCancel` 返回历史弹窗状态）；轮询间隔 `POLL_MS = 12000` 且 `settings.autoValue` 同步改 12 秒；输入/按钮/标签等可见 focus 样式；长内容（归档记忆/原话/历史快照）「展开全文/收起」带 `aria-expanded`。
- **共存提示前端预留**：`snap.coexist = {mode, detected, effective}` 合法时设置区显示共存模式与当前档位（`data-coexist-*`）；`mode==='auto' && detected!==true` 显示 `settings.coexistAutoUndetected` 提示；字段缺失或非法静默不显示；中英文案成对。Host 侧字段待 lead 接入。
- **测试**：`node scripts/build-client.mjs` 重建 `lib/client.js`（243,194 bytes）；`node --test test/*.test.js` → **tests 298 / pass 298 / fail 0**（client 30、admin 16 全部通过；Node v24 下需用 glob，`node --test test/` 会报 Cannot find module）。i18n 键总数 469 → 546（测试断言同步更新）。
