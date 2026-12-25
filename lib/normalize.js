// dsh-soul 文本规范化纯函数：分词（整词 + 相邻双字）、停用词、idf、Dice、token 估算与截断。
// 无 I/O、无状态；Intl.Segmenter 模块级复用只读实例。
const SEGMENTER = new Intl.Segmenter('zh', { granularity: 'word' });

// 停用字：含这些字的相邻双字不进索引（计划书 §3.2 列表 + 语气助词 们/嘛/哦/嗯/呀/啦）。
export const STOP_CHARS = '的了是我你他她它在和与就也都而及或把被这那有个吗呢吧啊么着过地得们嘛哦嗯呀啦';
export const STOP_CHARS_SET = new Set([...STOP_CHARS]);

// 查询停用词表：查询切分后整词若在此表或所有字都是停用字，则从查询词元中去掉。
export const STOP_WORDS = new Set([
  '的', '了', '是', '在', '和', '与', '就', '也', '都', '而', '及', '或', '把', '被', '这', '那', '有', '个',
  '吗', '呢', '吧', '啊', '么', '着', '过', '地', '得', '我', '你', '他', '她', '它',
  '我们', '你们', '他们', '她们', '它们', '咱们', '自己',
  '可以', '然后', '进行', '一个', '这个', '那个', '什么', '怎么', '如何', '还是', '就是', '可能', '觉得',
  '一下', '没有', '知道', '请问', '帮忙', '帮我', '接着', '聊到',
  '为什么', '怎样', '是否', '以及', '但是', '不过', '因为', '所以', '如果', '那么', '虽然', '或者', '而且',
  '并且', '已经', '正在', '一直', '非常', '比较', '真的', '其实', '应该', '需要', '希望', '想要', '请',
  '谢谢', '你好', '您好', '一些', '一点', '有点', '很多', '许多', '大家', '这里', '那里', '这些', '那些',
  '这样', '那样', '时候', '现在',
]);

const HAN_RUN = /[\p{Script=Han}]+/gu;
const HAN_CHAR = /\p{Script=Han}/u;
// 全角标点：CJK 符号与标点、全角标点块、常见中文引号/破折号/省略号。
const FULLWIDTH_PUNCT = /[\u3000-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65\u2014\u2018\u2019\u201C\u201D\u2026]/u;
// 长度超过 20 的连续可打印 ASCII 串（不含空白），如网址、哈希。
const LONG_ASCII_RUN = /[\x21-\x7E]{21,}/g;
const SENTENCE_END = new Set(['。', '！', '？', '；', '.', '!', '?', ';', '\n']);

function asText(text) {
  return typeof text === 'string' ? text : text === null || text === undefined ? '' : String(text);
}

function unique(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function rawWords(text) {
  const out = [];
  for (const segment of SEGMENTER.segment(text)) {
    if (!segment.isWordLike) continue;
    const word = segment.segment.toLowerCase();
    if ([...word].length < 2) continue; // 单字/单字符整词不保留
    out.push(word);
  }
  return unique(out);
}

function rawBigrams(text) {
  const out = [];
  for (const match of text.matchAll(HAN_RUN)) {
    const chars = [...match[0]];
    for (let i = 0; i + 1 < chars.length; i++) {
      if (STOP_CHARS_SET.has(chars[i]) || STOP_CHARS_SET.has(chars[i + 1])) continue;
      out.push(chars[i] + chars[i + 1]);
    }
  }
  return unique(out);
}

/**
 * 切分文本为索引词元。
 * @returns {{tokens: string[], words: string[], bigrams: string[], indexBody: string}}
 * tokens = words 与 bigrams 的并集去重（words 在前）；indexBody = tokens.join(' ')。
 */
export function tokenize(text) {
  const source = asText(text);
  const words = rawWords(source);
  const bigrams = rawBigrams(source);
  const tokens = [...words];
  const seen = new Set(words);
  for (const bigram of bigrams) {
    if (seen.has(bigram)) continue;
    seen.add(bigram);
    tokens.push(bigram);
  }
  return { tokens, words, bigrams, indexBody: tokens.join(' ') };
}

function isStopWord(word) {
  if (STOP_WORDS.has(word)) return true;
  const chars = [...word];
  return chars.length > 0 && chars.every((ch) => STOP_CHARS_SET.has(ch));
}

/**
 * 查询切分：整词过滤停用词表与「全部字都是停用字」的词；双字沿用索引期规则。
 * 注意 words 与 bigrams 各自完整、可能含同一词元（例如「咖啡」既可能是整词也可能是双字），
 * 消费方不要假设二者互斥；需要去重并集请用 queryTokens。
 * @returns {{words: string[], bigrams: string[]}}
 */
export function querySplit(text) {
  const source = asText(text);
  // 整词去掉停用词表（含双字停用词）与「全部字都是停用字」的词；双字先已排除含停用字的，再滤停用词表。
  const words = rawWords(source).filter((word) => !isStopWord(word));
  const bigrams = rawBigrams(source).filter((bigram) => !STOP_WORDS.has(bigram));
  return { words, bigrams };
}

/** 查询词元：querySplit 的并集去重（words 在前）；为空表示不应发起检索。 */
export function queryTokens(text) {
  const { words, bigrams } = querySplit(text);
  const out = [...words];
  const seen = new Set(words);
  for (const bigram of bigrams) {
    if (seen.has(bigram)) continue;
    seen.add(bigram);
    out.push(bigram);
  }
  return out;
}

/** 逆文档频率：ln(1 + N / (1 + df))。N 为文档总数，df 为词元文档频率。 */
export function idf(N, df) {
  const n = Number(N);
  const d = Number(df);
  if (!Number.isFinite(n) || !Number.isFinite(d) || n < 0 || d < 0) {
    throw new RangeError('idf: N 与 df 必须是非负有限数字');
  }
  return Math.log(1 + n / (1 + d));
}

/** 集合 Dice 系数：2|A∩B| / (|A|+|B|)；两个集合都为空时返回 0。 */
export function dice(aTokens, bTokens) {
  const a = aTokens instanceof Set ? aTokens : new Set(aTokens ?? []);
  const b = bTokens instanceof Set ? bTokens : new Set(bTokens ?? []);
  if (a.size === 0 && b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let intersection = 0;
  for (const token of small) if (large.has(token)) intersection += 1;
  return (2 * intersection) / (a.size + b.size);
}

/**
 * token 估算（不是真实分词）：
 * 1) 先抽出长度 > 20 的连续可打印 ASCII 串，每个按 ceil(len/2) 计并移出；
 * 2) 剩余字符中汉字与全角标点每字 1 token；其他字符统一按 ceil(个数/4) 计。
 */
export function estimateTokens(text) {
  let source = asText(text);
  if (source === '') return 0;
  let tokens = 0;
  source = source.replace(LONG_ASCII_RUN, (run) => {
    tokens += Math.ceil(run.length / 2);
    return '';
  });
  let other = 0;
  for (const ch of source) {
    if (HAN_CHAR.test(ch) || FULLWIDTH_PUNCT.test(ch)) tokens += 1;
    else other += 1;
  }
  return tokens + Math.ceil(other / 4);
}

/**
 * 按 token 上限截断（按码点切）。已放得下则原样返回。
 * 放不下时：取能放下的最长前缀（预留末尾 '…' 的 1 token），若其中有句末标点
 * （。！？；.!?;换行）则回退到最后一个句末处；末尾追加 '…'（计入 cap）。
 * cap < 1 返回 ''；cap >= 1 至少返回 '…'。结果保证 estimateTokens(结果) <= floor(cap)。
 */
export function truncateToTokens(text, cap) {
  const source = asText(text);
  const limit = typeof cap === 'number' && Number.isFinite(cap) ? Math.floor(cap) : 0;
  if (limit < 1) return '';
  if (estimateTokens(source) <= limit) return source;
  const chars = [...source];
  // 二分找满足 estimateTokens(prefix) + 1 <= limit 的最大码点前缀长度。
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(chars.slice(0, mid).join('')) + 1 <= limit) lo = mid;
    else hi = mid - 1;
  }
  let cut = lo;
  for (let i = lo - 1; i >= 0; i--) {
    if (!SENTENCE_END.has(chars[i])) continue;
    cut = chars[i] === '\n' ? i : i + 1; // 换行本身不保留
    break;
  }
  let prefix = chars.slice(0, cut).join('').replace(/\s+$/u, '');
  while (prefix.length > 0 && estimateTokens(prefix) + 1 > limit) {
    prefix = [...prefix].slice(0, -1).join('');
  }
  return `${prefix}…`;
}

/**
 * 短查询兜底用的归一化原文：去标点、空白、符号后转小写（与 checks.normalizeForExact 同口径）。
 * 写入时落 memories.norm_content；v3 迁移回填旧行；查询侧对 query 做同样归一化后做 LIKE。
 */
export function normalizeForSearch(text) {
  const source = typeof text === 'string' ? text : text === null || text === undefined ? '' : String(text);
  return source.replace(/[\p{P}\p{S}\p{Z}\s]/gu, '').toLowerCase();
}
