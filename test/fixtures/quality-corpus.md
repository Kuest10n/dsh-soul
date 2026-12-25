# quality-corpus 测试夹具使用说明

`test/fixtures/quality-corpus.js` 是 m1 的共享测试数据：一份 1001 条的「真实感」记忆语料、27 条检索样例、50 对去重样例、一份便签预算样张。纯 ESM，**不 import 任何模块，无副作用、无随机数、无 Date**，同一份输入每次得到逐字节相同的结果。

实测数字与和附录 G 的对账见 [`docs/m1-fixtures.md`](../../docs/m1-fixtures.md)。

## 导出

| 导出 | 类型 | 说明 |
|---|---|---|
| `REAL_MEMORIES` | `Array<MemoryInput>`（31，冻结） | 31 条中文真实感记忆，字段见下 |
| `makeFillerMemories(count = 970)` | `(number) => MemoryInput[]` | 确定性填充；`count` 必须是非负整数，否则抛 `RangeError` |
| `CORPUS_SIZE` | `number` | 1001（31 + 970） |
| `buildCorpus()` | `() => { memories: MemoryInput[] }` | 每次都返回全新的数组与对象（可随意修改），前 31 条是真实感记忆，后 970 条是填充 |
| `RETRIEVAL_SAMPLES` | `Array<RetrievalSample>`（27，冻结） | 检索断言样例，字段见下 |
| `DEDUP_PAIRS` | `Array<DedupPair>`（50，冻结） | 去重样例，字段见下 |
| `BUDGET_SAMPLE` | `BudgetSample`（冻结） | 便签预算样张，字段见下 |

每条记忆的形状（可直接交给 `createStore(...).addMemory`）：

```js
{ kind: 'fact', scope: 'global', content: '...', importance: 1..5, origin: 'user', review: 'auto' }
```

`kind` 一律为 `'fact'`；`lore` 需要 `key/value`，走 `addLore`，本语料不覆盖。

### REAL_MEMORIES 的 31 条（序号：importance · content）

1. 5 · 用户决定采用双字切分的检索方案
2. 4 · 用户在学机器学习
3. 4 · 用户提到性能问题
4. 4 · 用户喜欢喝咖啡
5. 3 · 用户喜欢喝茶
6. 4 · 用户在学人工智能
7. 2 · 人的智能，人工成本很高（噪声条，importance 低于第 6 条）
8. 4 · 用户在准备雅思
9. 5 · 对花生过敏
10. 3 · 不过敏（与第 9 条冲突的单独一条，用于否定/纠正语料）
11. 3 · 预算是 100 万
12. 3 · 预算 900 万
13. 4 · 用户希望回答先给结论再看论证
14. 3 · 用户目前住在杭州，工作在滨江区
15. 3 · 用户在一家做企业协作软件的公司担任后端工程师
16. 3 · 用户养了一只叫豆豆的橘猫
17. 2 · 用户有一个姐姐，姐姐现在在上海工作
18. 2 · 用户习惯早上七点起床，先散步再吃早饭
19. 2 · 用户每周三晚上去游泳馆游泳
20. 3 · 用户对花粉比较敏感，春天出门会戴口罩
21. 2 · 用户吃晚饭时更愿意看纪录片而不是综艺节目
22. 3 · 用户的长跑目标是今年完成一次半程马拉松
23. 3 · 用户正在写一本关于个人知识管理的电子书
24. 3 · 用户对 Rust 语言很感兴趣，计划深入掌握
25. 2 · 用户周末喜欢带相机去西湖边拍照
26. 2 · 用户去年开始记账，每月月底会复盘一次开支
27. 2 · 用户最近在读《人类简史》，读到第四章
28. 4 · 用户偏爱简洁直接的沟通方式，不喜欢客套话
29. 3 · 用户的生日是三月十二日
30. 2 · 用户使用 macOS 和 Linux 双系统，主力编辑器是 Neovim
31. 3 · 用户希望提醒事项尽量简短，不要一次列太多

> 注意第 7 条（噪声）与第 6 条内容相近但不同；`importance` 手工设定，检索排序测试应依赖它（噪声 2 < 干净 5）。第 10 条「不过敏」是独立的短记忆，不参与任何检索样例的强断言。

### 填充记忆

`makeFillerMemories()` 的第 i 条（1 起）形如：

```
第 0042 条归档备注：例行检查项目 gamma 已完成，流程记录归档保存。
```

- 项目词 `alpha/beta/gamma/delta/epsilon` 五选一（`i % 5`），短语 `已完成，结果已登记 / 已完成，流程记录归档保存 / 已关闭，暂无后续安排 / 已通过，等待下一次例行复核` 四选一（`i % 4`），合起来 20 条一循环；importance = `1 + (i % 3)`。
- 编号是 **4 位补零**（`0001`…`0970`）。这是有意的：若用 3 位编号，`100`、`900` 会各出现两次而不再「罕见」，以数字为唯一整词的 `r25『900 万』` 就召回不到；改 4 位后语料中 `100`、`900` 的 df 都是 1。
- 模板词被故意选成中性词，与检索样例关键词不重叠；但 `安排`（df 242）、`一次`（df 245）、`记录`、`完成` 等高频词会拉低含这些词的长查询的覆盖度，属预期噪声。

## RETRIEVAL_SAMPLES

字段：

| 字段 | 必填 | 含义 |
|---|---|---|
| `id` | 是 | 样例编号（`r01-…`…`r27-…`） |
| `query` | 是 | 查询文本，原样喂给检索入口 |
| `expect` | 是 | `{ 记忆内容子串: '命中' \| '不命中' }`。命中 = 结果里至少有一条 `content` 含该子串；不命中 = 没有任何结果含该子串 |
| `topShouldBe` | 否 | 第一条结果的 `content` 必须包含该子串 |
| `expectEmpty` | 否 | 为 `true` 时结果必须为空（0 条） |
| `expectedMiss` | 否 | 为 `true` 表示这是附录 G 已记录的**已知局限**：仍按 `expect` 断言（即断言「召回不到」），只是标签上表明它不该被当成回归 |
| `note` | 否 | 给人看的说明，不参与断言 |

覆盖：r01–r11 对应附录 G 点名的 11 条样例（r01 记忆插件检索方案、r02 我之前定的检索方案是什么、r03 机器学习课程、r04 31 词元长查询、r05 含性能问题的长消息、r06 我是你了和的、r07 继续、r08 那个呢、r09 帮我写个排序算法、r10 人工智能、r11 我喜欢什么饮料）；r12–r27 是自拟的补充（单词罕见词、多词、共享词、数字、边界与已知局限）。其中 `expectedMiss:true` 的有 r11、r24（单独的「预算」，df=2 不罕见）、r27（单独的「雅思」，只有双字不满足 ≥3 个双字）。

建议的测试写法：

```js
import { buildCorpus, RETRIEVAL_SAMPLES, DEDUP_PAIRS, BUDGET_SAMPLE } from '../test/fixtures/quality-corpus.js';

const store = createStore(/* … */);
const { memories } = buildCorpus();
// 写入 1001 条（注意 addMemory 可能对相似内容走去重：语料里第 4/5、9/10、11/12 等对会互相 pending，
// 写入时请使用「强制新增」或按 ids／allowPending 方式落库，具体以 m1-store 的接口为准）
for (const m of memories) store.addMemory(m /* … */);

for (const s of RETRIEVAL_SAMPLES) {
  const hits = store.searchMemories(s.query /* … 参数见 docs/m1-core-contract.md */);
  if (s.expectEmpty) assert.equal(hits.length, 0, s.id);
  for (const [sub, want] of Object.entries(s.expect)) {
    const got = hits.some((h) => String(h.content).includes(sub));
    assert.equal(got, want === '命中', `${s.id}: ${sub}`);
  }
  if (s.topShouldBe) assert.ok(String(hits[0]?.content).includes(s.topShouldBe), `${s.id}: top`);
}
```

> 重要：`RETRIEVAL_SAMPLES` 的 `expect` 是**词元层面的理论结果**，按 `lib/normalize.js` 的 `tokenize/querySplit/queryTokens/idf` 与计划书公式实算得到（见 `docs/m1-fixtures.md` 第 4 节），**不保证** createStore 的实现逐条一致（scope/kind 过滤、待确认条目的排除、遗忘衰减、新近度加权、`maxCandidates`、importance 权重都可能改变最终结果）。写测试时先跑一遍 store，把实际有出入的样例回报给 m1-search / lead 对齐；不要直接改 `expect` 来迁就实现，除非确认是夹具预期写错。

## DEDUP_PAIRS

```js
{ id: 'd07-g-coffee-vs-tea', a: '用户喜欢咖啡', b: '用户喜欢茶', expect: 'pending', reason: 'duplicate', note?: '…' }
```

- `a` 为已存在（旧）内容，`b` 为新写入内容；`expect ∈ {'new','pending','drop'}`，`reason ∈ {'duplicate','correction','exact','none'}`（`new` 配 `none`，`drop` 配 `exact`，`pending` 配 `duplicate` 或 `correction`）。
- 判定按 `lib/store/dedup.js` 的 `classifyDedup(a, b)`：先 `normalizeForExact` 相等 → `drop/exact`；`similarity = dice(tokenize(a).tokens, tokenize(b).tokens)` < 0.4 → `new/none`；否则数字集合不同或否定字（不/没/别/无/非）出现情况不同 → `pending/correction`；否则 similarity ≥ 0.6 → `pending/duplicate`；否则 `new/none`。
- 50 对分布：`drop/exact` 6（d01–d06）、`pending/duplicate` 12（d07–d18）、`pending/correction` 15（d19–d33：数字不同 8、否定不同 7）、`new/none` 17（d34–d50）。与 `classifyDedup` 实跑逐对一致（0 不一致）。
- 五对附录 G 样例即 d07（咖啡/茶 → pending duplicate，Dice 0.6667）、d19（花生过敏/不过敏 → pending correction，0.7273）、d20（预算 100 万/900 万 → pending correction，0.5000）、d01（完全相同 → drop exact）、d34（咖啡/雅思 → new，0.2000）。
- 注意：附录 G 字面上的『对花生过敏』vs『不过敏』算出来是 `new`（后者 tokens 只有「不过」，Dice 0），夹具用的是 `用户对花生过敏` vs `用户对花生不过敏`。详见 `docs/m1-fixtures.md` 第 7 节。
- 边界样例：d10 恰为 0.6000（进 duplicate），d30 恰为 0.4000（进 correction），d33 为 0.4444（否定不同 → correction），d22–d24 数字不同且 Dice=1.0，d45 Dice=0（数字不同但 <0.4 → new）。若将来阈值调整，这些是最先翻转的对。

## BUDGET_SAMPLE

```js
{
  profiles: [{ key: 'user', content }, { key: 'persona', content }],   // 604 / 620 字符
  episodes: [{ content, data: { summary, decisions[3], open_loops[4] } }], // 812 字符
  lore: [{ content }, { content }],                                    // 284 / 227 字符
  facts: [{ kind:'fact', importance, content } × 8],                   // 106–150 字符
}
```

- 对应附录 G 的预算样张：600 字画像 ×2、800 字进展 ×1、世界书 ×2、事实卡 ×8。
- `estimateTokens` 分别为 604、620、791、284、227、126、118、116、122、118、106、123、105；`tokenize().tokens` 数为 401、328、441、152、135、87、83、74、87、81、70、84、72（本机 Node 24.19）。
- `episodes[0].content` 是带 `\n` 的多段长正文（进展摘要、决定、未完成/待确认、风险与备注、下周计划、复盘、分工），`data` 里另有 `summary` / `decisions` / `open_loops` 三个标签字段，可同时测试「正文」与「结构化标签」两条预算路径。正文中不含 `[summary]` 之类的字面标签；需要拼装 `[summary]…\n[decisions]…\n[open_loops]…` 时请调用 m1 的便签装配函数，不要从 `content` 里正则抠。
- 这些内容与 `REAL_MEMORIES` 主题一致（检索、咖啡茶、预算、雅思、花生过敏、结论先行），可直接用来验证便签的选取（例如预算 1500 时应放入画像 2、进展 1、世界书 2、事实 2；预算 500 紧凑模式 497，放入画像 2、进展 1——具体条数由便签模块实测）。

## 稳定性与版本

- 夹具不含随机数、时间戳；`buildCorpus()` 每次返回新对象，顺序固定（真实 31 条在前，填充 970 条在后，填充编号递增）。
- 若 `lib/normalize.js` 的停用词表或 `Intl.Segmenter` 行为改变，`RETRIEVAL_SAMPLES` 的若干结果可能翻转（最敏感：r10 噪声条、r20 的共享词条、r22、r24、r25、r26）；改分词后请按 `docs/m1-fixtures.md` 第 2 节重跑校验并更新该文档的实算表。
