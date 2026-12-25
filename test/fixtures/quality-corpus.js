/**
 * dsh-soul M1 测试夹具：真实感语料 + 检索样例 + 去重对 + 便签预算样例。
 *
 * 纯 ESM 数据与纯函数：不读写文件、不依赖随机数、不依赖 Date/Math.random，
 * 同一份输入每次得到逐字节相同的结果。本文件不 import 任何模块（连
 * lib/normalize.js 也不依赖），方便任何测试直接使用。
 *
 * 导出：
 *   REAL_MEMORIES        31 条中文真实感记忆（addMemory 输入形状）
 *   makeFillerMemories() 生成 count 条确定性填充记忆（默认 970）
 *   buildCorpus()        { memories: 1001 条 }，可直接用于 createStore(...).addMemory
 *   RETRIEVAL_SAMPLES    27 条检索样例（附录 G 点名的 11 条 + 16 条自拟），见 quality-corpus.md
 *   DEDUP_PAIRS          50 对去重输入与期望判定
 *   BUDGET_SAMPLE        便签预算样例（画像×2、进展×1、世界书×2、事实×8）
 *
 * 说明：所有记忆 kind 均为 'fact'（addMemory 只接受 fact / lore；lore 需要
 * key/value 走 addLore，而检索只看 fact 与 lore 两类，本语料只覆盖 fact）。
 */

const MEMORY_BASE = Object.freeze({
  kind: 'fact',
  scope: 'global',
  origin: 'user',
  review: 'auto',
});

/** 内部：把「内容 + 重要度」展开成一条记忆。 */
function memory(content, importance) {
  return { ...MEMORY_BASE, content, importance };
}

// ---------------------------------------------------------------------------
// 1) 真实感记忆
// ---------------------------------------------------------------------------

/**
 * 31 条「真实感」记忆：事实卡 / 世界书 / 进展摘要混合的中文短句。
 * importance 手工指定在 1..5。
 *
 * 前 13 条是附录 G 检索样例直接引用的关键原文（必须逐字保留），
 * 后 18 条是自拟的日常记忆；自拟条目刻意避开了「检索 / 方案 / 学习 / 性能 /
 * 咖啡 / 茶 / 雅思 / 过敏 / 预算 / 结论 / 论证 / 排序 / 算法」等样例关键词，
 * 以免稀释 df、干扰附录 G 的结论。
 */
export const REAL_MEMORIES = Object.freeze([
  // —— 附录 G 引用的关键原文（13 条） ——
  memory('用户决定采用双字切分的检索方案', 5),
  memory('用户在学机器学习', 4),
  memory('用户提到性能问题', 4),
  memory('用户喜欢喝咖啡', 4),
  memory('用户喜欢喝茶', 3),
  memory('用户在学人工智能', 4),
  memory('人的智能，人工成本很高', 2),
  memory('用户在准备雅思', 4),
  memory('对花生过敏', 5),
  memory('不过敏', 3),
  memory('预算是 100 万', 3),
  memory('预算 900 万', 3),
  memory('用户希望回答先给结论再看论证', 4),
  // —— 自拟：居住、工作、家庭、宠物 ——
  memory('用户目前住在杭州，工作在滨江区', 3),
  memory('用户在一家做企业协作软件的公司担任后端工程师', 3),
  memory('用户养了一只叫豆豆的橘猫', 3),
  memory('用户有一个姐姐，姐姐现在在上海工作', 2),
  // —— 自拟：作息、习惯、饮食 ——
  memory('用户习惯早上七点起床，先散步再吃早饭', 2),
  memory('用户每周三晚上去游泳馆游泳', 2),
  memory('用户对花粉比较敏感，春天出门会戴口罩', 3),
  memory('用户吃晚饭时更愿意看纪录片而不是综艺节目', 2),
  // —— 自拟：爱好、长期项目 ——
  memory('用户的长跑目标是今年完成一次半程马拉松', 3),
  memory('用户正在写一本关于个人知识管理的电子书', 3),
  memory('用户对 Rust 语言很感兴趣，计划深入掌握', 3),
  memory('用户周末喜欢带相机去西湖边拍照', 2),
  memory('用户去年开始记账，每月月底会复盘一次开支', 2),
  memory('用户最近在读《人类简史》，读到第四章', 2),
  // —— 自拟：偏好、个人资料 ——
  memory('用户偏爱简洁直接的沟通方式，不喜欢客套话', 4),
  memory('用户的生日是三月十二日', 3),
  memory('用户使用 macOS 和 Linux 双系统，主力编辑器是 Neovim', 2),
  memory('用户希望提醒事项尽量简短，不要一次列太多', 3),
]);

// ---------------------------------------------------------------------------
// 2) 填充记忆
// ---------------------------------------------------------------------------

const FILLER_ITEMS = Object.freeze(['alpha', 'beta', 'gamma', 'delta', 'epsilon']);
const FILLER_VERBS = Object.freeze([
  '已完成，结果已登记',
  '已完成，流程记录归档保存',
  '已关闭，暂无后续安排',
  '已通过，等待下一次例行复核',
]);

/**
 * 内部：编号固定为 4 位十进制（0001 … 0970），保证 970 条互不相同。
 * 用 4 位而不是 3 位，是为了让填充编号（如 0100、0900）不会与检索样例里的
 * 数字整词「100」「900」撞词元、抬高它们的 df。
 */
function pad4(n) {
  return String(n).padStart(4, '0');
}

/**
 * 生成确定性的填充记忆。
 *
 * 每条都带唯一编号（第 0001 条 … 第 0970 条）与中性措辞，刻意不使用
 * 「检索 / 方案 / 学习 / 性能 / 咖啡 / 茶 / 雅思 / 过敏 / 预算 / 结论 / 论证 /
 * 排序 / 算法」等检索样例关键词；各条长度近似（模板长度差 ≤ 4 个字符）。
 *
 * @param {number} [count=970] 非负整数
 * @returns {Array<{kind:'fact',scope:'global',content:string,importance:number,origin:'user',review:'auto'}>}
 */
export function makeFillerMemories(count = 970) {
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError('makeFillerMemories(count): count 必须是非负整数');
  }
  const out = [];
  for (let i = 0; i < count; i++) {
    const seq = i + 1;
    const item = FILLER_ITEMS[i % FILLER_ITEMS.length];
    const verb = FILLER_VERBS[i % FILLER_VERBS.length];
    const content = `第 ${pad4(seq)} 条归档备注：例行检查项目 ${item} ${verb}`;
    out.push(memory(content, 1 + (i % 3)));
  }
  return out;
}

/** 语料规模常量。 */
export const CORPUS_SIZE = REAL_MEMORIES.length + 970; // 1001

/**
 * 组装 1001 条语料：前 31 条为 REAL_MEMORIES，随后是 970 条填充记忆。
 * 每次都返回全新的数组与对象，调用方可以随意修改而不影响其它测试。
 *
 * @returns {{ memories: Array<object> }}
 */
export function buildCorpus() {
  return {
    memories: [...REAL_MEMORIES.map((m) => ({ ...m })), ...makeFillerMemories(970)],
  };
}

// ---------------------------------------------------------------------------
// 3) 检索样例
// ---------------------------------------------------------------------------

/**
 * 检索样例。字段语义（供 test/search.test.js 直接消费）：
 *
 *   id           样例编号
 *   query        查询文本（原样喂给 createStore 的检索入口）
 *   expect       { 记忆内容子串: '命中' | '不命中' }
 *                  '命中'   = 返回结果里至少有一条结果的 content 包含该子串
 *                  '不命中' = 没有任何结果的 content 包含该子串
 *   topShouldBe  可选；返回结果第一条的 content 应包含该子串
 *   expectEmpty  可选布尔；true 时断言本次检索返回空数组（0 条）
 *   expectedMiss 可选布尔；true 表示附录 G 已记录的已知局限（断言按限制后的行为写）
 *   note         可选说明
 *
 * 这些期望全部由 lib/normalize.js 的 queryTokens/querySplit/tokenize/idf 与
 * 计划书 §3.2 的注入公式在 1001 条语料上实算得出，实算表见 docs/m1-fixtures.md。
 * 检索实现若与期望不符，请先对照该表的「整词命中 / 双字命中 / rel」列。
 */
export const RETRIEVAL_SAMPLES = Object.freeze([
  // ———— 附录 G 的 16 条 ————
  {
    id: 'r01-memory-plugin-search-plan',
    query: '记忆插件检索方案',
    expect: { 用户决定采用双字切分的检索方案: '命中' },
    topShouldBe: '用户决定采用双字切分的检索方案',
    note: '附录 G：整词命中「检索」「方案」2 个 → 直接召回。',
  },
  {
    id: 'r02-my-previous-search-plan',
    query: '我之前定的检索方案是什么',
    expect: { 用户决定采用双字切分的检索方案: '命中' },
    topShouldBe: '用户决定采用双字切分的检索方案',
    note: '附录 G：整词命中「检索」「方案」2 个；停用词与泛化词「之前」不拉低命中数。',
  },
  {
    id: 'r03-ml-course',
    query: '机器学习课程',
    expect: { 用户在学机器学习: '命中' },
    topShouldBe: '用户在学机器学习',
    note: '附录 G：整词命中「机器」「学习」2 个（「课程」df=0）。',
  },
  {
    id: 'r04-long-query-31-tokens',
    query:
      '上次聊到的检索方案和双字切分我认可，机器学习课程的进度如何；咖啡和茶你更偏好哪个，性能问题解决了没有，人工智能那边有什么安排。',
    expect: {
      用户决定采用双字切分的检索方案: '命中',
      用户在学机器学习: '命中',
      用户提到性能问题: '命中',
      用户喜欢喝咖啡: '命中',
      用户在学人工智能: '命中',
    },
    note:
      '附录 G：31 个词元的长查询 → 相关事实整词命中 ≥2。' +
      '本查询 queryTokens() 恰好 31 个：「检索/方案」「机器/学习」「性能/问题」「人工/智能」各 2 个整词，「咖啡」1 个罕见整词。' +
      '噪声「人的智能，人工成本很高」同样整词命中 2 个（人工/智能）而被召回，属预期（本条只断言相关事实命中，不断言 top）。',
  },
  {
    id: 'r05-long-message-with-performance-issue',
    query:
      '上周你提的那个性能问题，我今天又遇到了一次，页面加载特别慢，帮我看看是不是索引没建好，顺便说下怎么排查。',
    expect: {
      用户提到性能问题: '命中',
      用户决定采用双字切分的检索方案: '不命中',
    },
    topShouldBe: '用户提到性能问题',
    note: '附录 G：长消息里含「性能问题」→ 整词命中「性能」「问题」2 个；其余记忆整词命中不足 1 个罕见词。',
  },
  {
    id: 'r06-stopword-only-fragment',
    query: '我是你了和的',
    expect: {},
    expectEmpty: true,
    note: '附录 G：全部为停用字，queryTokens() 为空 → 返回空。',
  },
  {
    id: 'r07-continue',
    query: '继续',
    expect: {},
    expectEmpty: true,
    note: '附录 G：「继续」不在任何记忆的整词/双字词元里，整词命中 0 → 返回空。',
  },
  {
    id: 'r08-that-one',
    query: '那个呢',
    expect: {},
    expectEmpty: true,
    note: '附录 G：词元只剩停用词，queryTokens() 为空 → 返回空。',
  },
  {
    id: 'r09-write-a-sort-algorithm',
    query: '帮我写个排序算法',
    expect: { 用户喜欢喝咖啡: '不命中' },
    expectEmpty: true,
    note: '附录 G：无关键词重叠 → 不命中「用户喜欢喝咖啡」，且整次检索为空。',
  },
  {
    id: 'r10-ai-noise-and-top',
    query: '人工智能',
    expect: {
      '人的智能，人工成本很高': '命中',
      用户在学人工智能: '命中',
    },
    topShouldBe: '用户在学人工智能',
    note:
      '附录 G：允许命中噪声「人的智能，人工成本很高」（整词「人工」「智能」），' +
      '但顺序断言 topShouldBe「用户在学人工智能」：两者整词命中数相同（2 个），' +
      '正确条目额外获得 0.15 的子串加分（content 直接含「人工智能」），噪声没有。',
  },
  {
    id: 'r11-what-drink-do-i-like',
    query: '我喜欢什么饮料',
    expect: { 用户喜欢喝茶: '不命中' },
    expectEmpty: true,
    expectedMiss: true,
    note:
      '附录 G 已知局限：只命中泛化整词「喜欢」（df≈4，非罕见词），整词命中数 1 且无罕见词、' +
      '双字命中 1 个 → 不召回；结果为空，连「用户喜欢喝咖啡」也一起漏掉。',
  },
  // ———— 自拟：同义 / 多词 / 停用词 / 数字 / 边界 ————
  {
    id: 'r12-search-plan-two-words',
    query: '检索方案',
    expect: { 用户决定采用双字切分的检索方案: '命中' },
    topShouldBe: '用户决定采用双字切分的检索方案',
    note: '自拟（多词）：整词「检索」「方案」2 个 → 召回；子串加分满分（content 含「检索方案」）。',
  },
  {
    id: 'r13-coffee-single-rare-word',
    query: '咖啡',
    expect: { 用户喜欢喝咖啡: '命中', 用户喜欢喝茶: '不命中' },
    topShouldBe: '用户喜欢喝咖啡',
    note: '自拟（单罕见词）：整词 1 个「咖啡」，df=1 → idf≈6.22 ≥ ln(N/2)≈6.21 → 召回；子串加分满分。',
  },
  {
    id: 'r14-tea-single-rare-word',
    query: '喝茶',
    expect: { 用户喜欢喝茶: '命中', 用户喜欢喝咖啡: '不命中' },
    topShouldBe: '用户喜欢喝茶',
    note: '自拟（单罕见词）：整词 1 个「喝茶」，df=1 → 罕见 → 召回；子串加分满分。',
  },
  {
    id: 'r15-prepare-ielts',
    query: '准备雅思',
    expect: { 用户在准备雅思: '命中' },
    topShouldBe: '用户在准备雅思',
    note: '自拟：整词仅「准备」1 个且 df=1 罕见 → 召回；「雅思」只作为双字词元贡献 bigramHits，不参与整词命中数。',
  },
  {
    id: 'r16-peanut-allergy',
    query: '花生过敏',
    expect: { 对花生过敏: '命中' },
    topShouldBe: '对花生过敏',
    note: '自拟：整词「花生」「过敏」2 个 → 召回；content 恰含「花生过敏」子串。',
  },
  {
    id: 'r17-backend-engineer',
    query: '后端工程师',
    expect: { 用户在一家做企业协作软件的公司担任后端工程师: '命中' },
    topShouldBe: '用户在一家做企业协作软件的公司担任后端工程师',
    note:
      '自拟：整词只有「工程」1 个（df=1 罕见）；「后端」「工程师」在本分词器下是双字词元，' +
      '恰好贡献 4 个 bigramHits 与子串加分，top 无悬念。',
  },
  {
    id: 'r18-half-marathon',
    query: '半程马拉松',
    expect: { 用户的长跑目标是今年完成一次半程马拉松: '命中' },
    topShouldBe: '用户的长跑目标是今年完成一次半程马拉松',
    note: '自拟：整词只有「马拉」1 个（df=1 罕见），「半程」「拉松」为双字词元；单罕见词即可召回。',
  },
  {
    id: 'r19-my-coffee-preference',
    query: '我的咖啡偏好',
    expect: { 用户喜欢喝咖啡: '命中' },
    topShouldBe: '用户喜欢喝咖啡',
    note: '自拟（同义/多词）：整词「咖啡」「偏好」中，仅「咖啡」在记忆里（df=1 罕见）→ 召回；「偏好」df=0。',
  },
  {
    id: 'r20-do-i-like-coffee',
    query: '用户喜欢喝咖啡吗',
    expect: { 用户喜欢喝咖啡: '命中', 用户喜欢喝茶: '命中' },
    topShouldBe: '用户喜欢喝咖啡',
    note:
      '自拟：两条记忆都整词命中「用户」「喜欢」2 个而召回；「用户喜欢喝咖啡」再多命中「咖啡」' +
      '且 content 含子串，rel 更高、importance 4>3，应排第一。',
  },
  {
    id: 'r21-weekend',
    query: '周末',
    expect: { 用户周末喜欢带相机去西湖边拍照: '命中' },
    topShouldBe: '用户周末喜欢带相机去西湖边拍照',
    note: '自拟：整词「周末」df=1 罕见 → 召回。',
  },
  {
    id: 'r22-hobbies-weekend',
    query: '用户平时有什么爱好，周末一般怎么安排',
    expect: { 用户周末喜欢带相机去西湖边拍照: '命中' },
    topShouldBe: '用户周末喜欢带相机去西湖边拍照',
    note: '自拟（多词+停用词）：整词命中「用户」「周末」2 个 → 召回；「平时/爱好/一般/安排」df=0 拉低覆盖率但挡不住召回。',
  },
  {
    id: 'r23-thanks-all-stopwords',
    query: '知道了，谢谢',
    expect: {},
    expectEmpty: true,
    note: '自拟（停用词）：只剩停用词/停用短语，queryTokens() 为空（「知道」「谢谢」在 STOP_WORDS）→ 返回空。',
  },
  {
    id: 'r24-budget-common-word-limitation',
    query: '预算',
    expect: {},
    expectEmpty: true,
    expectedMiss: true,
    note:
      '自拟（已知局限，与附录 G 同源）：整词「预算」同时出现在「预算是 100 万」与「预算 900 万」两条里，' +
      'df=2 → idf≈5.81 < ln(N/2)≈6.21 不算罕见，整词命中 1 个不满足任何召回条件 → 返回空。',
  },
  {
    id: 'r25-budget-900',
    query: '900 万',
    expect: { '预算 900 万': '命中', '预算是 100 万': '不命中' },
    topShouldBe: '预算 900 万',
    note: '自拟（数字）：唯一整词「900」df=1 罕见 → 召回；不给「预算是 100 万」任何整词/双字命中。',
  },
  {
    id: 'r26-budget-100',
    query: '100 万预算',
    expect: { '预算是 100 万': '命中', '预算 900 万': '不命中' },
    topShouldBe: '预算是 100 万',
    note: '自拟（数字+多词）：整词「100」「预算」2 个 → 召回「预算是 100 万」；「预算 900 万」只命中「预算」（df=2 非罕见）→ 不召回。',
  },
  {
    id: 'r27-ielts-bigram-only-limitation',
    query: '雅思',
    expect: {},
    expectEmpty: true,
    expectedMiss: true,
    note: '自拟（已知局限）：在本分词器下「雅思」不是整词（只作双字词元），整词命中 0、双字命中 1 → 不召回，返回空。',
  },
]);

// ---------------------------------------------------------------------------
// 4) 去重对
// ---------------------------------------------------------------------------

/**
 * 50 对去重输入。字段：
 *   id      样例编号
 *   a, b    两条记忆的 content 原文（a 视作已存在的旧记忆，b 视作新写入）
 *   expect  'drop' | 'pending' | 'new'
 *   reason  'exact'（drop，归一化后字面相同）| 'duplicate'（pending，疑似重复）|
 *           'correction'（pending，疑似纠正）| 'none'（new，直接新增）
 *
 * 判定规则 = 计划书 §3.7 + §3.2 的 dice(tokenize(a).tokens, tokenize(b).tokens)：
 *   - 去标点去空白后字面完全相同            → drop / exact
 *   - dice < 0.4                             → new / none
 *   - dice ≥ 0.4 且数字或否定词出现情况不同   → pending / correction
 *   - 否则 dice ≥ 0.6                        → pending / duplicate
 *   - 其余（0.4 ≤ dice < 0.6 且无上述差异）  → new / none
 * 数字 = ASCII 数字串（/\d+(?:\.\d+)?/g）；否定字 = {不, 没, 别, 无, 非}。
 *
 * 附录 G 的「花生过敏 / 不过敏」一对：字面「不过敏」切分后只剩停用词「不过」，
 * 与「对花生过敏」的 dice 为 0，按公式会落到 new，无法表达「疑似纠正」。
 * 因此 b 改写为「用户对花生不过敏」（dice≈0.727，否定字 不 翻转）——语义不变、
 * 否定翻转保留，且能稳定走 correction 分支。详见 docs/m1-fixtures.md。
 */
export const DEDUP_PAIRS = Object.freeze([
  // ———— 完全相同 → drop / exact（6 对） ————
  { id: 'd01-exact-coffee', a: '用户喜欢喝咖啡', b: '用户喜欢喝咖啡', expect: 'drop', reason: 'exact' },
  { id: 'd02-exact-coffee-period', a: '用户喜欢喝咖啡', b: '用户喜欢喝咖啡。', expect: 'drop', reason: 'exact' },
  { id: 'd03-exact-ml-space', a: '用户在学机器学习', b: '用户在学 机器学习', expect: 'drop', reason: 'exact' },
  { id: 'd04-exact-allergy-bang', a: '对花生过敏', b: '对花生过敏！', expect: 'drop', reason: 'exact' },
  { id: 'd05-exact-search-plan', a: '用户决定采用双字切分的检索方案', b: '用户决定采用双字切分的检索方案。', expect: 'drop', reason: 'exact' },
  { id: 'd06-exact-conclusion-first', a: '用户希望回答先给结论再看论证', b: '用户希望回答先给结论再看论证！', expect: 'drop', reason: 'exact' },

  // ———— 附录 G：咖啡 / 茶 → pending / duplicate ————
  { id: 'd07-g-coffee-vs-tea', a: '用户喜欢咖啡', b: '用户喜欢茶', expect: 'pending', reason: 'duplicate' },

  // ———— 同义改写 / 扩充（高相似，无数字否定差异）→ pending / duplicate（11 对） ————
  { id: 'd08-coffee-sugar', a: '用户喜欢喝咖啡', b: '用户喜欢喝咖啡加糖', expect: 'pending', reason: 'duplicate' },
  { id: 'd09-coffee-very-like', a: '用户喜欢喝咖啡', b: '用户很喜欢喝咖啡', expect: 'pending', reason: 'duplicate' },
  { id: 'd10-live-hangzhou-now', a: '用户住在杭州', b: '用户目前住在杭州', expect: 'pending', reason: 'duplicate' },
  { id: 'd11-live-hangzhou-binjiang', a: '用户住在杭州', b: '用户住在杭州滨江区', expect: 'pending', reason: 'duplicate' },
  { id: 'd12-cat-doudou', a: '用户养了一只叫豆豆的橘猫', b: '用户养了一只叫豆豆的猫', expect: 'pending', reason: 'duplicate' },
  { id: 'd13-swim-wednesday', a: '用户每周三晚上去游泳', b: '用户每周三晚上去游泳馆游泳', expect: 'pending', reason: 'duplicate' },
  { id: 'd14-marathon-goal', a: '用户的长跑目标是今年完成一次半程马拉松', b: '用户今年的长跑目标是完成半程马拉松', expect: 'pending', reason: 'duplicate' },
  { id: 'd15-sapiens-book', a: '用户最近在读《人类简史》', b: '用户最近在读人类简史这本书', expect: 'pending', reason: 'duplicate' },
  { id: 'd16-camera-west-lake', a: '用户周末喜欢带相机去西湖边拍照', b: '用户周末喜欢带着相机去西湖边拍照', expect: 'pending', reason: 'duplicate' },
  { id: 'd17-wake-seven', a: '用户习惯早上七点起床', b: '用户习惯早上七点钟起床', expect: 'pending', reason: 'duplicate' },
  { id: 'd18-concise-communication', a: '用户偏爱简洁直接的沟通方式', b: '用户偏爱直接简洁的沟通方式', expect: 'pending', reason: 'duplicate' },

  // ———— 附录 G：花生过敏 / 不过敏（改写后）与 预算 100 万 / 900 万 → pending / correction ————
  { id: 'd19-g-peanut-allergy-negation', a: '用户对花生过敏', b: '用户对花生不过敏', expect: 'pending', reason: 'correction' },
  { id: 'd20-g-budget-100-vs-900', a: '预算是 100 万', b: '预算 900 万', expect: 'pending', reason: 'correction' },

  // ———— 数字不同 → pending / correction（9 对） ————
  { id: 'd21-age-30-31', a: '用户今年 30 岁', b: '用户今年 31 岁', expect: 'pending', reason: 'correction' },
  { id: 'd22-run-3-5', a: '用户每周跑步 3 次', b: '用户每周跑步 5 次', expect: 'pending', reason: 'correction' },
  { id: 'd23-wake-7-8', a: '用户每天早上 7 点起床', b: '用户每天早上 8 点起床', expect: 'pending', reason: 'correction' },
  { id: 'd24-read-3-5-months', a: '用户计划 3 个月读完这本书', b: '用户计划 5 个月读完这本书', expect: 'pending', reason: 'correction' },
  { id: 'd25-meeting-march-12-15', a: '会议定在 3 月 12 日', b: '会议定在 3 月 15 日', expect: 'pending', reason: 'correction' },
  { id: 'd26-save-2000-3000', a: '用户每月存 2000 元', b: '用户每月存 3000 元', expect: 'pending', reason: 'correction' },
  { id: 'd27-marathon-2026-2027', a: '用户打算在 2026 年参加半程马拉松', b: '用户打算在 2027 年参加半程马拉松', expect: 'pending', reason: 'correction' },

  // ———— 否定字出现情况翻转 → pending / correction（7 对） ————
  { id: 'd28-spicy-like-dislike', a: '用户喜欢吃辣', b: '用户不喜欢吃辣', expect: 'pending', reason: 'correction' },
  { id: 'd29-coffee-like-dislike', a: '用户喜欢喝咖啡', b: '用户不喜欢喝咖啡', expect: 'pending', reason: 'correction' },
  { id: 'd30-tea-ai-negative', a: '用户喜欢喝茶', b: '用户不爱喝茶', expect: 'pending', reason: 'correction' },
  { id: 'd31-swim-can-cannot', a: '用户会游泳', b: '用户不会游泳', expect: 'pending', reason: 'correction' },
  { id: 'd32-sister-shanghai-not', a: '用户的姐姐在上海工作', b: '用户的姐姐不在上海工作', expect: 'pending', reason: 'correction' },
  { id: 'd33-has-cat-not', a: '用户已经养猫', b: '用户没有养猫', expect: 'pending', reason: 'correction' },

  // ———— 附录 G：咖啡 / 雅思 → new / none ————
  { id: 'd34-g-coffee-vs-ielts', a: '用户喜欢喝咖啡', b: '用户在准备雅思', expect: 'new', reason: 'none' },

  // ———— 同义改写但相似度中等（0.4 ≤ dice < 0.6，无差异）→ new / none（9 对） ————
  { id: 'd35-love-coffee-paraphrase', a: '用户喜欢喝咖啡', b: '用户爱喝咖啡', expect: 'new', reason: 'none' },
  { id: 'd36-cat-paraphrase', a: '用户养了一只叫豆豆的橘猫', b: '用户有一只猫叫豆豆', expect: 'new', reason: 'none' },
  { id: 'd37-reading-paraphrase', a: '用户最近在读《人类简史》', b: '用户最近在读一本书', expect: 'new', reason: 'none' },
  { id: 'd38-mac-paraphrase', a: '用户使用 macOS 和 Linux 双系统', b: '用户使用 Mac 电脑', expect: 'new', reason: 'none' },
  { id: 'd39-backend-paraphrase', a: '用户在一家做企业协作软件的公司担任后端工程师', b: '用户是后端工程师', expect: 'new', reason: 'none' },
  { id: 'd40-sister-paraphrase', a: '用户有一个姐姐，姐姐现在在上海工作', b: '用户的姐姐在上海', expect: 'new', reason: 'none' },
  { id: 'd41-hiking-paraphrase', a: '用户打算周末去爬山', b: '用户周末想去爬山', expect: 'new', reason: 'none' },
  { id: 'd42-breakfast-lunch', a: '用户早餐通常吃燕麦', b: '用户午餐通常吃米饭', expect: 'new', reason: 'none' },

  // ———— 完全不同 / 低相似 → new / none（8 对） ————
  { id: 'd43-hangzhou-vs-coffee', a: '用户住在杭州', b: '用户喜欢喝咖啡', expect: 'new', reason: 'none' },
  { id: 'd44-ml-vs-ai', a: '用户在学机器学习', b: '用户在学人工智能', expect: 'new', reason: 'none' },
  { id: 'd45-budget-vs-tea', a: '预算是 100 万', b: '用户喜欢喝茶', expect: 'new', reason: 'none' },
  { id: 'd46-marathon-vs-sapiens', a: '用户的长跑目标是今年完成一次半程马拉松', b: '用户最近在读《人类简史》', expect: 'new', reason: 'none' },
  { id: 'd47-mac-vs-photo', a: '用户使用 macOS 和 Linux 双系统', b: '用户周末喜欢带相机去西湖边拍照', expect: 'new', reason: 'none' },
  { id: 'd48-conclusion-vs-reminder', a: '用户希望回答先给结论再看论证', b: '用户希望提醒事项尽量简短', expect: 'new', reason: 'none' },
  { id: 'd49-ielts-vs-ml', a: '用户在准备雅思', b: '用户在学机器学习', expect: 'new', reason: 'none' },
  { id: 'd50-tea-vs-ai', a: '用户喜欢喝茶', b: '用户在学人工智能', expect: 'new', reason: 'none' },
]);

// ---------------------------------------------------------------------------
// 5) 便签预算样例
// ---------------------------------------------------------------------------

/**
 * 便签预算样例（附录 G 口径）：
 *   profiles  2 条画像，各约 600 字
 *   episodes  1 条进展摘要，约 800 字（结构化正文：摘要 / 决定 / 未完成 / 风险）
 *   lore      2 条世界书，各约 200–400 字
 *   facts     8 条事实卡，各约 100–200 字
 * 字段形状与 lib/config.js 的 caps 对应：profile / episode / lore / fact。
 */
export const BUDGET_SAMPLE = Object.freeze({
  profiles: [
    {
      key: 'user',
      content:
        '我是男生，三十二岁，现在住在杭州滨江区，在一家做企业协作软件的公司担任后端工程师，日常主要是设计服务端接口、排查线上问题、维护数据同步链路，团队不大，五六个人，我算比较资深的那个，新人来了通常先跟我过一遍代码规范。工作日早上七点起床，先到小区附近走两圈再吃早饭，早饭一般是燕麦加一杯黑咖啡，午饭在公司食堂解决，晚上如果不加班会去游泳馆游四十分钟，周三晚上固定去。周末一般背着相机去西湖边走一走，拍完回家整理照片，顺手写几百字周记，有时也约朋友去附近爬山。我自己觉得性格偏内向，但合作起来愿意把话说清楚，不太喜欢客套，开会时更愿意听别人先讲完再提意见。技术上我对底层原理更感兴趣，最近在系统学机器学习和人工智能的基础课程，想把数学补扎实，每周争取抽出三个晚上看课和做题；同时也在准备雅思，目标七分，计划先集中练口语和写作，听力和阅读保持每天一篇。家里养了一只叫豆豆的橘猫，很黏人，晚上老喜欢趴在我键盘旁边。长期来看，我想把这几年的笔记方法整理成一本关于个人知识管理的电子书，目前写到第三章，卡在工具那一节。我不太爱发朋友圈，但每周会固定给家里打一次电话。工作上今年的重点是把手上的检索模块做稳，同时带一位新同事熟悉发布流程。理财方面比较保守，每月固定存一笔钱，年底复盘一次。我平时喝咖啡不加糖，偶尔胃不舒服就换成热牛奶；手机常年静音，有事发消息比打电话更容易找到我。最近在考虑换一副降噪耳机，通勤路上听播客用。',
    },
    {
      key: 'persona',
      content:
        '你是我的长期记忆助手，记住的事情要像老朋友那样自然地带出来，而不是一条条念档案。回答时先说结论，再给理由和必要的步骤；如果没把握，就直接说不确定，不要编，也不要为了显得完整去补我没说过的细节。我说话比较简短，你也别铺垫太多，能用三句话讲清的就不要写三段，更不要每次都重复一遍我的问题。涉及技术方案时，请先给推荐，再列两三个备选和取舍，最后说明什么情况下该换方案；如果我给的约束互相矛盾，请先把矛盾指出来。提醒我事情的时候尽量合并成一条，按紧急程度排序，不要一次列一堆，也不要用很多表情符号。如果发现我新说的内容和以前记下的对不上，请直接指出来，并说明哪条更像是最近的，不要悄悄改掉旧记录，也不要同时保留两条互相打架的说法而不提醒我。涉及健康、钱和对外承诺的事情，请先跟我确认再下结论，宁可多问一句。平时不需要刻意寒暄，回复里不用加「希望对你有帮助」这类客套话，也别在结尾反复问还有没有别的问题。我常常在晚上十一点以后发消息，那个时间段我多半比较累，回答请更短一些。如果我明显在赶时间，就直接给可执行的步骤，步骤里带上具体的命令或者文件名。如果我心情不好，先接住情绪，不用急着讲道理。另外，别把我随口说的话都当成长期偏好，真正值得记住的事情我会说得比较肯定，拿不准的时候宁可问我一句。遇到需要查资料的问题，先给我结论，再附上来源和日期，别只丢一堆链接。如果同一个问题我问了第二次，说明上次的回答没解决问题，请换个讲法，或者直接问我卡在哪一步。',
    },
  ],
  episodes: [
    {
      content:
        '进展摘要（第 12 周）：本周主要推进记忆检索模块和去重逻辑。周一、周二把中文切分方案敲定下来，决定采用双字切分配合整词匹配的做法，理由是当前语料以短句为主，整词分词容易漏掉新词，双字召回更稳。周三到周四整理了现有记忆条目，把重复的爱好类记录合并了一轮，咖啡和茶两条暂时保留，等确认是不是同一个人。周五做了一次小规模回放，用三十条真实问法测命中率：整词命中两条以上的问法基本都能找到正确条目，但只问一个词的问题偶尔会漏；「预算」这种两条记忆共享的词也召不回来，先记成已知局限。\n决定：一，检索采用双字切分加整词加权，整词命中两条或以上直接召回，只有一条时看这个词是否罕见，或者双字命中三条以上且有足够相关度；二，便签预算里画像和进展的篇幅暂时不动，先保证画像完整；三，去重阈值先定零点四和零点六，数字不同或否定词翻转时标成疑似纠正，其余高相似标成疑似重复，跑一段时间再调。\n未完成 / 待确认：性能问题还没彻底排查，页面加载慢可能和索引体积有关，下周约时间看；雅思报名时间没定；花生过敏那条和后来记的不过敏对不上，需要确认哪条是最近的；预算是 100 万还是 900 万两种说法都有，等对方确认口径。\n风险与备注：长消息里堆了太多关键词时，排序分容易被新近度拉平，需要靠重要度区分主次；去重阈值偏保守会留下重复，偏激进又可能把纠正吞掉，先按保守来。\n下周计划：补一组停止词样例，验证「继续」「那个呢」这类输入返回空；再整理一份便签预算实测表，记录各段估算字数和实际放入的条数。\n复盘：这周最大的教训是排序分对新近度太敏感，同一批写入的记忆更新时间相同，分数只差在重要度上，看起来还算稳；一旦分批写入，老条目的优势会很快消失。另一个教训是阈值不能只看 Dice，字面完全相同的否定翻转，比如「对花生过敏」和「不过敏」，几乎不重叠，必须靠否定词检测兜住。\n分工：接口部分由我负责，回放脚本请小明帮忙整理，周五前把结果贴到周报里。',
      data: {
        summary:
          '第 12 周：敲定检索的中文切分方案，整理记忆去重，用三十条问法回放命中率，记录预算与去重的待确认事项。',
        decisions: [
          '检索采用双字切分加整词加权：整词命中≥2 直接召回；整词命中 1 时看是否罕见词；双字命中≥3 且相关度≥0.5 也召回。',
          '去重阈值：dice<0.4 新增，≥0.4 且数字或否定不同记疑似纠正，否则 ≥0.6 记疑似重复。',
          '画像与进展的篇幅比例暂时不变，先保证画像完整。',
        ],
        open_loops: [
          '性能问题未排查：页面加载慢，怀疑索引体积过大。',
          '雅思报名时间未定。',
          '花生过敏与「不过敏」两条冲突，待确认哪条最新。',
          '预算 100 万还是 900 万两种口径，待确认。',
        ],
      },
    },
  ],
  lore: [
    {
      content:
        '【世界书·潮汐城】潮汐城是一座建在海湾上的双层城市，上层是玻璃穹顶下的商业区，下层是随潮水涨落的旧港。城里的时间以潮汐计算，每天两次退潮时下层街道才会露出水面，居民把这段时间叫作「干脚钟」。城里没有货币，交易用潮券，潮券的面额随当天的潮位浮动，退潮那天买东西最划算。每年冬至举行灯塔节，七座灯塔同时点亮，据说能照见沉在水下的旧城。外地人来到潮汐城，第一件事是记住当天的潮时表，否则很容易被困在下层的巷子里，得等六个小时才能出来。城里的孩子从小就要学看水尺，认得清涨潮的刻度。上层住着商户和官员，下层住着渔民、船匠和守灯人，两边平时来往不多，只有灯塔节那几天才热闹起来。',
    },
    {
      content:
        '【世界书·灯塔协会】灯塔协会是潮汐城最古老的机构，负责维护七座灯塔。协会成员被称为守灯人，入会要经过三年学徒期，期间不能离开下层港区，每天黄昏前要爬一遍灯塔的旋梯检查灯芯。守灯人之间用灯语交流，不同的闪烁频率代表不同的消息，隔着一整片海湾也能对上话。协会内部有一条不成文的规定：任何人不得在退潮时单独进入旧城遗址，违者要被罚去擦三个月的灯罩。协会与潮汐城的管委会长期不和，争执的焦点是灯塔节的预算该由谁来出、灯油的钱又该怎么算，几乎每年冬天都要吵上一回。',
    },
  ],
  facts: [
    {
      kind: 'fact',
      importance: 4,
      content:
        '项目代号「夜航」的客户端最低支持 macOS 12 与 Windows 10，构建产物统一走内部制品库，发布前需要跑一遍冒烟脚本，脚本位于仓库根目录的 tools/ 下，跑完把日志贴进发布单。版本号规则是主版本加一位小数，热修复不单独发版，直接合并到最近一次发布里，回滚时用上一个标签重新构建。',
    },
    {
      kind: 'fact',
      importance: 4,
      content:
        '检索接口约定：查询文本先做归一化再去停用词，返回条目的顺序由相关度、新近度和重要度加权决定，单项分数不对外暴露，只返回排序后的结果列表和条目编号。翻页参数沿用游标方式，默认每页二十条，最多一百条；查询为空字符串时直接返回空列表，不报错。',
    },
    {
      kind: 'fact',
      importance: 3,
      content:
        '数据落盘格式为 JSONL，每条记忆一个对象，包含 kind、scope、content、importance、origin、review 与时间戳字段，写入时追加到文件末尾，读取时跳过损坏的行并记一条日志。每日凌晨做一次压缩重写，把被删除的条目真正移除，重写前先复制一份备份文件，备份保留最近七天。',
    },
    {
      kind: 'fact',
      importance: 5,
      content:
        '预算口径：今年研发预算 900 万，其中人力占七成，剩余部分用于算力采购与第三方服务订阅，单项超过 50 万需要走额外审批，审批周期一般两周，跨季度未用完的部分不结转，也不能挪到人力科目下使用。每年十月会做一次中期调整，调整方案由财务和研发负责人共同签字。',
    },
    {
      kind: 'fact',
      importance: 5,
      content:
        '用户对花生过敏，症状是皮肤发红和轻微呼吸不畅，外出就餐时需要提前和店家确认配料，家里常备抗过敏药，去陌生餐厅尽量避开含花生的凉菜和蘸料。点外卖时会在备注里写明不要花生碎，朋友聚餐会自己带一份点心。如果误食，先观察半小时再决定是否去医院。',
    },
    {
      kind: 'fact',
      importance: 5,
      content:
        '用户希望回答先给结论再看论证，特别是技术方案对比的时候，先一句话说清选哪个，再列理由，不要先铺垫背景，也不要把所有选项平铺开让用户自己挑。如果几个方案各有优劣，请直接说推荐哪个以及理由，保留意见放在最后单独一段。',
    },
    {
      kind: 'fact',
      importance: 4,
      content:
        '性能问题的初步定位：加载慢主要出现在记忆条数超过一千条之后，怀疑是每次查询都对全量数据做了一次分词，后续考虑加缓存，或者把词元表在启动时预计算好。今夜的采样显示冷启动后的第一次查询平均要等四百毫秒，第二次起降到八十毫秒左右，说明缓存命中率是关键。',
    },
    {
      kind: 'fact',
      importance: 4,
      content:
        '用户正在准备雅思，目标分数 7 分，计划先集中练口语和写作，听力和阅读保持每天一篇的节奏，每周六上午做一次完整的模拟测验并记录各科用时。已报名三月底的考试，口语部分想找语伴每周练两次，写作希望能有人帮忙批改大作文。',
    },
  ],
});
