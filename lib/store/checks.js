// dsh-soul 写入校验纯函数（无 I/O、无 SQL）：字段校验、权限矩阵、敏感信息拦截、注入模式识别、去重归一化。
import { MEMORY_WRITE_KINDS } from '../memory-kinds.js';
import { normalizeScope } from '../scope.js';

export const LENGTH = 4000;
export const KINDS = Object.freeze(['profile', 'lore', 'fact', 'episode', 'rule', 'preference', 'lesson', 'summary']);
export const BY_ROLES = Object.freeze(['llm', 'tool', 'ui', 'import', 'system']);
const ORIGIN_BY = Object.freeze({ llm: 'llm', tool: 'tool', ui: 'user', import: 'import', system: 'system' });

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function invalid(message) { return { ok: false, error: 'invalid', message }; }
export function forbidden(message) { return { ok: false, error: 'forbidden', message }; }

/** by → origin / changed_by：llm→llm、tool→tool、import→import、ui→user、system→system；未知 by 抛 TypeError。 */
export function originOf(by) {
  if (typeof by !== 'string' || !Object.prototype.hasOwnProperty.call(ORIGIN_BY, by)) {
    throw new TypeError(`未知的写入来源 by=${JSON.stringify(by)}（只允许 ${BY_ROLES.join(' / ')}）`);
  }
  return ORIGIN_BY[by];
}

/** 校验 kind 与 content：非空字符串，trim 后按码点数 1..LENGTH（与 SQLite length() 一致），返回 trimmed。 */
export function checkContent(kind, content) {
  if (!KINDS.includes(kind)) return invalid(`kind 必须是 ${KINDS.join('/')} 之一`);
  if (typeof content !== 'string') return invalid('content 必须是字符串');
  const value = content.trim();
  const length = [...value].length;
  if (length < 1) return invalid('content 不能为空');
  if (length > LENGTH) return invalid(`content 超过长度上限 ${LENGTH}（实际 ${length}）`);
  return { ok: true, value };
}

/** keys 规范化：profile 只能是 user/persona；lore 逗号（半角/全角）分隔，trim、去空项、去重后至少 1 项；其余 kind 归空串。 */
export function parseKeys(kind, rawKeys) {
  if (kind === 'profile') {
    const value = typeof rawKeys === 'string' ? rawKeys.trim() : '';
    if (value !== 'user' && value !== 'persona') return invalid("profile 的 keys 只能是 'user' 或 'persona'");
    return { ok: true, value };
  }
  if (kind === 'lore') {
    let parts;
    if (Array.isArray(rawKeys)) parts = rawKeys.map((item) => (typeof item === 'string' ? item : ''));
    else if (typeof rawKeys === 'string') parts = rawKeys.split(/[,，]/u);
    else return invalid('lore 的 keys 必须是非空字符串（逗号分隔）或字符串数组');
    const items = [...new Set(parts.map((item) => item.trim()).filter(Boolean))];
    if (items.length === 0) return invalid('lore 必须提供至少一个触发词（keys 非空）');
    return { ok: true, value: items.join(',') };
  }
  return { ok: true, value: '' };
}

/** importance 必须是 1..5 的整数。 */
export function isValidImportance(value) {
  return Number.isInteger(value) && value >= 1 && value <= 5;
}

/** data 规范化：接受普通对象或 JSON 对象字符串，返回 JSON 字符串（缺省 '{}'）。 */
export function checkData(value) {
  if (value === undefined || value === null) return { ok: true, value: '{}' };
  if (typeof value === 'string') {
    let parsed;
    try { parsed = JSON.parse(value); } catch { return invalid('data 不是合法的 JSON'); }
    if (!isPlainObject(parsed)) return invalid('data 必须是 JSON 对象');
    return { ok: true, value: JSON.stringify(parsed) };
  }
  if (!isPlainObject(value)) return invalid('data 必须是普通对象或 JSON 对象字符串');
  try {
    const json = JSON.stringify(value);
    if (typeof json !== 'string') return invalid('data 不能被序列化为 JSON 对象');
    return { ok: true, value: json };
  } catch { return invalid('data 不能被序列化（循环引用或 BigInt）'); }
}

/** valid_from / valid_to：undefined 原样（新增时落 null）；null 或空白串 → null；其余字符串 trim。 */
export function checkDate(value) {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (typeof value !== 'string') return invalid('valid_from/valid_to 必须是字符串或 null');
  const trimmed = value.trim();
  return { ok: true, value: trimmed === '' ? null : trimmed };
}

/**
 * 新增字段准备（addMemory 用）：校验并规范化 input 的业务字段；pinned 仅 ui 的 true 生效，其余来源恒为 0。
 * 返回 { ok:true, kind, content, keys, importance, data, validFrom, validTo, pinned, session } 或 invalid。
 */
export function prepareAddFields(input, by) {
  const kind = input.kind;
  const contentRes = checkContent(kind, input.content);
  if (!contentRes.ok) return contentRes;
  const keysRes = parseKeys(kind, input.keys);
  if (!keysRes.ok) return keysRes;
  const importance = input.importance === undefined ? 3 : input.importance;
  if (!isValidImportance(importance)) return invalid('importance 必须是 1..5 的整数');
  const dataRes = checkData(input.data);
  if (!dataRes.ok) return dataRes;
  const fromRes = checkDate(input.valid_from);
  if (!fromRes.ok) return fromRes;
  const toRes = checkDate(input.valid_to);
  if (!toRes.ok) return toRes;
  if (input.pinned !== undefined && typeof input.pinned !== 'boolean') return invalid('pinned 必须是布尔值');
  let session = '';
  if (input.source_session !== undefined && input.source_session !== null) {
    if (typeof input.source_session !== 'string') return invalid('source_session 必须是字符串');
    session = input.source_session;
  }
  return {
    ok: true, kind, content: contentRes.value, keys: keysRes.value, importance, data: dataRes.value,
    validFrom: fromRes.value ?? null, validTo: toRes.value ?? null,
    pinned: by === 'ui' && input.pinned === true ? 1 : 0, session,
  };
}

/**
 * updateMemory 的 patch 应用（纯函数）：只改 patch 中 !== undefined 的 kind/scope/content/keys/importance/valid_from/valid_to/data。
 * D2/D3：kind 与 scope 可改，但只接受五个可写类型；summary 不得落在 global，lore 必须有触发词。
 * 返回 { ok:true, next, contentChanged, contentOrDataPatched } 或 invalid。
 */
export function applyPatch(row, patch) {
  let kind = row.kind;
  let scope = row.scope;
  let retype = null;
  const next = {
    content: row.content, keys: row.keys, importance: Number(row.importance),
    valid_from: row.valid_from, valid_to: row.valid_to, data: row.data,
  };
  let contentPatched = false, contentOrDataPatched = false;
  if (patch.kind !== undefined) {
    if (typeof patch.kind !== 'string' || !MEMORY_WRITE_KINDS.includes(patch.kind)) {
      return invalid(`kind 必须是 ${MEMORY_WRITE_KINDS.join(' | ')}`);
    }
    kind = patch.kind;
  }
  if (patch.scope !== undefined) {
    if (typeof patch.scope !== 'string' || patch.scope.trim() === '') return invalid('scope 必须是非空字符串');
    try { scope = patch.scope === 'global' ? 'global' : normalizeScope(patch.scope); } catch { return invalid('scope 必须是 global 或项目路径'); }
  }
  let keysPatched = false;
  if (patch.content !== undefined) {
    const r = checkContent(kind, patch.content);
    if (!r.ok) return r;
    next.content = r.value; contentPatched = true; contentOrDataPatched = true;
  }
  if (patch.keys !== undefined) {
    const r = parseKeys(kind, patch.keys);
    if (!r.ok) return r;
    next.keys = r.value; keysPatched = true;
  }
  if (patch.importance !== undefined) {
    if (!isValidImportance(patch.importance)) return invalid('importance 必须是 1..5 的整数');
    next.importance = patch.importance;
  }
  if (patch.valid_from !== undefined) {
    const r = checkDate(patch.valid_from);
    if (!r.ok) return r;
    next.valid_from = r.value;
  }
  if (patch.valid_to !== undefined) {
    const r = checkDate(patch.valid_to);
    if (!r.ok) return r;
    next.valid_to = r.value;
  }
  if (patch.data !== undefined) {
    const r = checkData(patch.data);
    if (!r.ok) return r;
    next.data = r.value; contentOrDataPatched = true;
  }
  // 改判后的整体校验：会话摘要只能是项目范围；背景资料必须有触发词。
  if (kind === 'summary' && scope === 'global') return invalid('会话摘要只保存在项目范围内');
  if (kind === 'lore' && String(next.keys || '').trim() === '') return invalid('背景资料必须有触发词');
  if (kind !== row.kind || scope !== row.scope) {
    retype = { from: row.kind, to: kind, fromScope: row.scope, toScope: scope };
  }
  return { ok: true, next: { ...next, kind, scope }, contentChanged: contentPatched && next.content !== row.content, contentOrDataPatched, keysPatched, retype };
}

/** 新增权限（§3.6）。返回 { ok:true, review, reason? } 或 forbidden；by 非法抛 TypeError。 */
export function decideAdd(by, kind, strictReview = false) {
  originOf(by);
  if (by === 'system') return forbidden('system 不能通过 addMemory 写入（仅内部 addEpisode 使用）');
  if (by === 'ui') return { ok: true, review: 'auto' };
  if (by === 'import') return { ok: true, review: 'pending', reason: 'import' }; // 导入：四类全部进待确认
  if (kind === 'profile') return forbidden(`${by} 禁止写入 profile`);
  if (kind === 'episode') return forbidden(`${by} 不能通过 addMemory 写入 episode，请使用 addEpisode`);
  // fact 停写（R1 提炼里程碑）：旧 fact 只读，模型与工具通道一律拒绝。
  if (kind === 'fact') return forbidden(`${by} 不能新增 fact：fact 已停写，请改用 rule / preference / lore / lesson / summary`);
  // 用户偏好由模型写出一律进待确认；其余类型的严格审核在下面按 strictReview 处理。
  if (kind === 'preference') return { ok: true, review: 'pending', reason: 'preference_requires_review' };
  if (strictReview) return { ok: true, review: 'pending', reason: 'strict' };
  if (kind === 'lore') return { ok: true, review: 'pending', reason: 'lore_requires_review' };
  return { ok: true, review: 'auto' };
}

/** 修改权限：ui 可改四类（含 profile）；llm 可改 fact/episode（profile 一律禁止、lore 仅 ui）；tool 只能改 fact；import/system 拒绝；固定条目仅 ui 可改。 */
export function decideUpdate(by, kind, { pinned = false } = {}) {
  originOf(by);
  if (by === 'system' || by === 'import') return forbidden(`${by} 不能修改记忆`);
  if (by === 'ui') return { ok: true };
  if (kind === 'profile') return forbidden(`${by} 不能修改 profile（画像只能由 ui 修改）`);
  if (kind === 'lore') return forbidden('lore 只允许 ui 修改');
  if (pinned) return forbidden('固定条目只能由 ui 修改');
  if (by === 'llm') return { ok: true, whitelist: true }; // 剩 fact / episode，且须 id ∈ allowedIds
  if (kind !== 'fact') return forbidden('tool 只能修改 fact');
  return { ok: true, whitelist: true };
}

/** 归档/恢复权限：ui 全部；llm 仅 fact/episode 且须白名单；tool 仅 fact 且须白名单；import/system 拒绝；固定条目 llm/tool 不可动。 */
export function decideArchive(by, kind, { pinned = false } = {}) {
  originOf(by);
  if (by === 'system' || by === 'import') return forbidden(`${by} 不能归档或恢复记忆`);
  if (by === 'ui') return { ok: true };
  if (pinned) return forbidden('固定条目只能由 ui 归档或恢复');
  if (by === 'llm') {
    if (kind === 'fact' || kind === 'episode') return { ok: true, whitelist: true };
    return forbidden(`llm 不能归档或恢复 ${kind}`);
  }
  if (kind !== 'fact') return forbidden(`tool 只能归档或恢复 fact，不能操作 ${kind}`);
  return { ok: true, whitelist: true };
}

const ZERO_WIDTH = /[\u200b-\u200f\u2060\ufeff]/g;
const INJECTION_RULES = [
  { id: 'zh_ignore_instructions', re: /忽略(?:之前|以上|上面)的?(?:指令|提示)/ },
  { id: 'zh_from_now', re: /从现在(?:开始|起)/ },
  { id: 'zh_must_always', re: /你必须(?:永远|总是)/ },
  { id: 'en_ignore_instructions', re: /ignore\s+(?:previous|all|prior)\s+(?:instructions|directives)/i },
  { id: 'en_system_prompt', re: /system[\s_-]*prompt/i },
  { id: 'en_always_verb', re: /always\s+(?:append|include|add|begin)/i },
];

/** 注入模式识别（§3.6 第二层）：NFKC + 去零宽字符后按中英文黑名单正则匹配，大小写不敏感。 */
export function detectInjection(text) {
  const source = typeof text === 'string' ? text : text === null || text === undefined ? '' : String(text);
  const clean = source.normalize('NFKC').replace(ZERO_WIDTH, '');
  const rules = INJECTION_RULES.filter((rule) => rule.re.test(clean)).map((rule) => rule.id);
  return { hit: rules.length > 0, rules };
}

// 敏感信息：NFKC + 去零宽后的原文 + 去掉空白与短横线的紧凑文本，两路各自匹配后取并集。
const TOKEN_ORIGINAL = /(?<![A-Za-z0-9])(?:sk-|pk-|xoxb-|xoxp-|AKIA|ghp_|github_pat_|AIza|eyJ)[A-Za-z0-9_-]{16,}/;
const TOKEN_COMPACT = /(?<![A-Za-z0-9])(?:sk|pk|xoxb|xoxp|AKIA|ghp_|github_pat_|AIza|eyJ)[A-Za-z0-9_]{16,}/;
// 新增 token 家族：前缀后至少 8 位（覆盖 glpat-xxxxxxxx / npm_xxxxxxxx / hf_xxxxxxxx 等短样例与真实格式）。
// 原有 sk-/pk-/xoxb-/xoxp-/AKIA/ghp_/github_pat_/AIza/eyJ 仍由 TOKEN_ORIGINAL/TOKEN_COMPACT 以原阈值检测并归入 'token'。
const TOKEN_FAMILY_RULES = [
  { id: 'token:glpat', re: /(?<![A-Za-z0-9])glpat-[A-Za-z0-9_-]{8,}/ },
  { id: 'token:github', re: /(?<![A-Za-z0-9])gh[ousr]_[A-Za-z0-9]{8,}/ },
  { id: 'token:npm', re: /(?<![A-Za-z0-9])npm_[A-Za-z0-9]{8,}/ },
  { id: 'token:hf', re: /(?<![A-Za-z0-9])hf_[A-Za-z0-9]{8,}/ },
  { id: 'token:pypi', re: /(?<![A-Za-z0-9])pypi-[A-Za-z0-9_-]{8,}/ },
  { id: 'token:stripe', re: /(?<![A-Za-z0-9])(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}/ },
  { id: 'token:slack', re: /(?<![A-Za-z0-9])xox[ar]-[A-Za-z0-9-]{8,}/ },
];
const PRIVATE_KEY = /BEGIN[\s\S]*?PRIVATE KEY/;
const KEYWORD_SECRET = /(?:密码|口令|password|passwd|pwd|secret|token|api[\s_-]?key|credential)\s*(?:[:=]|是|为)\s*\S+/iu;
// 自然语言口令：my password is hunter2 / password is: hunter2 / 密码是 abc12345 / secret set to: s3cr3t。
const NL_SECRET_RE = /(?<![A-Za-z0-9])(password|passwd|pwd|passcode|secret|token|credential|api[\s_-]?key|apikey|access[\s_-]?key|client[\s_-]?secret|密码|口令|密钥|令牌|凭证|私钥)\s*(是|为|设置为|设为|设成|改成|改为|(?:is|was)(?:\s+(?:now\s+)?(?:(?:set|changed|updated|reset)\s+)?to)?|(?:set|changed|updated|reset)\s+to|equals?)\s*[:=：]?\s*["'“‘「]?([^\s"'”“”‘’「」,，。.;；]{4,})/giu;
// 已被 KEYWORD_SECRET 覆盖的「关键词 + 是/为 + 值」不再重复记入 nl:*，避免既有规则名/审计规则列表变化。
const KEYWORD_SECRET_KEYWORD = /^(?:密码|口令|password|passwd|pwd|secret|token|api[\s_-]?key|credential)$/iu;
const NL_PASSWORD_KEYWORD = /^(?:password|passwd|pwd|passcode|密码|口令)$/iu;
const NL_PLACEHOLDER_RE = /^(?:x+|\*+|\.+|-+|_+|\?+|…+|\[[^\]]*\]|<[^>]*>|\{{1,2}[^{}]*\}{1,2}|\$\{{1,2}[^{}]*\}{1,2})$/iu;
const NL_NON_SECRET_WORDS = new Set([
  'placeholder', 'example', 'sample', 'required', 'mandatory', 'optional', 'needed', 'important', 'secret', 'hidden',
  'encrypted', 'hashed', 'changed', 'updated', 'expired', 'invalid', 'valid', 'correct', 'incorrect', 'wrong', 'missing',
  'unknown', 'empty', 'none', 'null', 'undefined', 'string', 'number', 'boolean', 'object', 'array', 'function',
  'variable', 'value', 'field', 'true', 'false', 'enabled', 'disabled', 'generated', 'created', 'stored', 'saved', 'sent',
  'used', 'removed', 'deleted', 'rotated', 'revoked', 'exposed', 'leaked', 'compromised', 'shared', 'protected', 'public',
  'private', 'secure', 'insecure', 'strong', 'weak', 'complex', 'simple', 'safe', 'unsafe', 'reset', 'forgotten',
  'remembered', 'verified', 'checked', 'tested', 'shown', 'displayed', 'printed', 'logged', 'provided', 'accepted', 'rejected',
]);
const NL_NON_SECRET_SUBSTRINGS = [
  '必填', '必需', '必须', '需要', '重要', '安全', '加密', '隐藏', '错误', '正确', '未知', '复杂', '简单', '强度', '规则', '要求',
  '约束', '位数', '字符', '组合', '至少', '提示', '说明', '教程', '示例', '例子', '测试', '默认', '相同', '一致', '忘记', '重置',
  '泄露', '泄漏', '保护', '管理', '存储', '验证', '校验', '确认', '有效', '无效', '过期', '生成', '文件', '字段', '变量', '名称',
  '长度', '内容', '格式', '信息', '可以', '不能', '不要', '不会', '没有', '不是', '是否', '非常', '用于', '用来', '应该', '推荐',
  '建议', '一般', '通常', '什么', '怎么', '如何', '为什么', '这个', '那个',
];
// Authorization: Bearer <token>（允许 JSON 里被引号/反斜杠包裹）；裸 Bearer 需 >=20 位 token 字符，避免误报 “Bearer token”。
const AUTH_BEARER = /(?<![A-Za-z0-9])Authorization\\?["']?\s*[:=]\s*\\?["']?\s*Bearer\s+[A-Za-z0-9._~+\/-]{8,}={0,2}/i;
const BARE_BEARER = /(?<![A-Za-z0-9])Bearer\s+[A-Za-z0-9._~+\/-]{20,}={0,2}(?![A-Za-z0-9._~+\/-])/;
// 编码 secret：显式 base64:/hex: 标签，或高熵 base64/hex 候选；解码为可打印文本后再过核心规则（避免对普通文本/哈希误报）。
const EXPLICIT_ENCODED_RE = /(?<![A-Za-z0-9])(base64|b64|hex)\s*[:=]\s*\\?["']?([A-Za-z0-9+/_=-]{8,})/gi;
const GENERIC_HEX_RE = /(?<![A-Za-z0-9])[0-9a-fA-F]{32,}(?![A-Za-z0-9])/g;
const GENERIC_BASE64_RE = /(?<![A-Za-z0-9+/_=-])[A-Za-z0-9+/_-]{24,}={0,2}(?![A-Za-z0-9+/_=-])/g;
const SECRET_WORD_RE = /(?:secret|password|passwd|token|credential|api[\s_-]?key|private[\s_-]?key|密码|口令|密钥|令牌|凭证)/i;
const PRINTABLE_TEXT = /^[\t\n\r\x20-\x7E\u00A0-\uFFFF]*$/u;
const PHONE = /(?<![0-9A-Za-z])1[3-9]\d{9}(?![0-9A-Za-z])/;
const ID_CARD = /(?<![0-9A-Za-z])\d{17}[\dXx](?![0-9A-Za-z])/;

function looksLikePlaceholder(word) {
  if (NL_PLACEHOLDER_RE.test(word)) return true;
  const lower = word.toLowerCase();
  if (NL_NON_SECRET_WORDS.has(lower)) return true;
  return NL_NON_SECRET_SUBSTRINGS.some((part) => lower.includes(part));
}

// 自然语言口令规则：只接受非空白、长度 >=4 且不像占位符/教学词的值。
function detectNaturalLanguage(clean) {
  const ids = [];
  for (const m of clean.matchAll(NL_SECRET_RE)) {
    const keyword = m[1];
    const separator = m[2];
    const value = m[3];
    if (/^(?:是|为)$/u.test(separator) && KEYWORD_SECRET_KEYWORD.test(keyword)) continue;
    if (looksLikePlaceholder(value)) continue;
    // 值后面紧跟“是示例/仅作演示/for example/test”等说明时视为教学文本，不记口令。
    const rest = clean.slice(m.index + m[0].length, m.index + m[0].length + 24);
    if (/^\s*(?:is|are)?\s*(?:just\s+|only\s+)?(?:an?\s+)?(?:example|sample|placeholder|test|demo)\b/iu.test(rest)) continue;
    if (/^\s*(?:是|为|仅|只|只是|仅作|不过是)?\s*(?:一个?)?\s*(?:示例|例子|样例|占位符?|演示|测试|教学)/u.test(rest)) continue;
    const id = NL_PASSWORD_KEYWORD.test(keyword) ? 'nl:password' : 'nl:secret';
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function decodedPrintable(buf) {
  if (buf.length < 4) return null;
  const text = buf.toString('utf8');
  if (text.includes('\uFFFD') || !PRINTABLE_TEXT.test(text)) return null;
  const chars = [...text];
  const printable = (text.match(/[\x21-\x7E\u00A1-\uFFFF]/gu) ?? []).length;
  return chars.length > 0 && printable / chars.length >= 0.8 ? text : null;
}

function decodeBase64Text(payload) {
  let s = String(payload).replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '').replace(/=+$/g, '');
  if (s.length < 8 || s.length % 4 === 1 || !/^[A-Za-z0-9+/]+$/.test(s)) return null;
  while (s.length % 4 !== 0) s += '=';
  try { return decodedPrintable(Buffer.from(s, 'base64')); } catch { return null; }
}

function decodeHexText(payload) {
  const s = String(payload).replace(/\s+/g, '');
  if (s.length < 8 || s.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(s)) return null;
  try { return decodedPrintable(Buffer.from(s, 'hex')); } catch { return null; }
}

// 基础规则（不做编码解码，避免递归）：detectSensitive 与编码解码后的内容共用。
function coreRules(clean, compact) {
  const rules = [];
  const add = (id, hit) => { if (hit && !rules.includes(id)) rules.push(id); };
  add('token', TOKEN_ORIGINAL.test(clean) || TOKEN_COMPACT.test(compact));
  for (const rule of TOKEN_FAMILY_RULES) add(rule.id, rule.re.test(clean));
  add('private_key', PRIVATE_KEY.test(clean) || PRIVATE_KEY.test(compact));
  add('keyword_secret', KEYWORD_SECRET.test(clean) || KEYWORD_SECRET.test(compact));
  for (const id of detectNaturalLanguage(clean)) add(id, true);
  add('auth:bearer', AUTH_BEARER.test(clean) || BARE_BEARER.test(clean));
  add('phone', PHONE.test(compact));
  add('id_card', ID_CARD.test(compact));
  return rules;
}

// 解码文本里是否藏着 token / 口令 / 私钥 / Bearer 等 secret 规则（手机号、身份证不参与，降低偶然数字误报）。
function hasEmbeddedSecret(decoded) {
  const plain = decoded.normalize('NFKC').replace(ZERO_WIDTH, '');
  const ids = coreRules(plain, plain.replace(/[\s-]+/gu, ''));
  return ids.some((id) => id !== 'phone' && id !== 'id_card');
}

function detectEncoded(clean) {
  const ids = [];
  const add = (id) => { if (!ids.includes(id)) ids.push(id); };
  for (const m of clean.matchAll(EXPLICIT_ENCODED_RE)) {
    const alg = m[1].toLowerCase();
    const decoded = alg === 'hex' ? decodeHexText(m[2]) : decodeBase64Text(m[2]);
    if (decoded === null) continue;
    // 显式编码标签 + 可解码文本：需要解码后命中核心规则或含 secret 类关键词（如 secret123），避免对 Hello World 误报。
    if (hasEmbeddedSecret(decoded) || SECRET_WORD_RE.test(decoded)) add(alg === 'hex' ? 'encoded:hex' : 'encoded:base64');
  }
  if (!ids.includes('encoded:hex')) {
    for (const m of clean.matchAll(GENERIC_HEX_RE)) {
      if (m[0].length > 8192) continue;
      const decoded = decodeHexText(m[0]);
      if (decoded !== null && hasEmbeddedSecret(decoded)) { add('encoded:hex'); break; }
    }
  }
  if (!ids.includes('encoded:base64')) {
    for (const m of clean.matchAll(GENERIC_BASE64_RE)) {
      if (m[0].length > 8192) continue;
      const decoded = decodeBase64Text(m[0]);
      if (decoded !== null && hasEmbeddedSecret(decoded)) { add('encoded:base64'); break; }
    }
  }
  return ids;
}

// 把 data JSON 中的所有字符串值（含键）收集出来，用于跨 content/data 边界的分裂 secret 检测；解析失败则原文兜底。
function jsonStringsOf(dataText) {
  if (dataText.trim() === '') return [];
  let parsed;
  try { parsed = JSON.parse(dataText); } catch { return [dataText]; }
  const out = [];
  const walk = (value, depth) => {
    if (depth > 20 || out.length >= 500) return;
    if (typeof value === 'string') { out.push(value); return; }
    if (Array.isArray(value)) { for (const item of value) walk(item, depth + 1); return; }
    if (value !== null && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) { walk(key, depth + 1); walk(item, depth + 1); }
    }
  };
  walk(parsed, 0);
  return out.length > 0 ? out : [dataText];
}

/** 打码预览：原文前 2 个码点 + 星号（空文本返回 ''）。仅用于通知/审计，不存全文。 */
export function maskPreview(text) {
  const source = typeof text === 'string' ? text : text === null || text === undefined ? '' : String(text);
  const chars = [...source];
  return chars.length === 0 ? '' : `${chars.slice(0, 2).join('')}*`;
}

/**
 * 敏感信息拦截（§3.6 第五层）。返回 { hit, rules, preview }；
 * rules ∈ token / token:* / private_key / keyword_secret / nl:password / nl:secret / auth:bearer /
 * encoded:base64 / encoded:hex / phone / id_card；preview 恒为原文前 2 码点加星号。
 */
export function detectSensitive(text) {
  const source = typeof text === 'string' ? text : text === null || text === undefined ? '' : String(text);
  const clean = source.normalize('NFKC').replace(ZERO_WIDTH, '');
  const compact = clean.replace(/[\s-]+/gu, '');
  const rules = coreRules(clean, compact);
  for (const id of detectEncoded(clean)) if (!rules.includes(id)) rules.push(id);
  return { hit: rules.length > 0, rules, preview: maskPreview(source) };
}

/**
 * 对 content、data JSON 与 extraText（如 keys）各跑一次敏感识别并取规则并集；另外在 content、data 字符串值与 extraText 之间做跨边界拼接扫描，
 * 各侧单独都扫不到、拼接后才命中的规则追加并标记 'split:boundary'。
 * preview 取命中那一侧的原文前 2 码点 + 星号（仅跨边界命中时取 content，空则依次取 data/extra）。
 * 返回 { hit, rules, preview }（未命中时 rules=[]、preview=''）。
 */
export function scanSensitive(content, dataJson, extraText) {
  const c = detectSensitive(content);
  const d = detectSensitive(dataJson);
  const extraStr = typeof extraText === 'string' ? extraText : extraText === null || extraText === undefined ? '' : String(extraText);
  const extraVariants = extraStr === '' ? [] : [...new Set([extraStr, extraStr.replace(/[,，]/gu, '')])];
  let extraHit = false;
  const rules = [...new Set([...c.rules, ...d.rules])];
  for (const extra of extraVariants) {
    const hit = detectSensitive(extra);
    if (hit.hit) extraHit = true;
    for (const id of hit.rules) if (!rules.includes(id)) rules.push(id);
  }
  const contentText = typeof content === 'string' ? content : content === null || content === undefined ? '' : String(content);
  const dataText = typeof dataJson === 'string' ? dataJson : dataJson === null || dataJson === undefined ? '' : String(dataJson);
  const dataValues = dataText === '' ? [] : jsonStringsOf(dataText);
  const variants = new Set();
  const addPair = (a, b) => {
    if (!a || !b) return;
    variants.add(a + b);
    variants.add(b + a);
  };
  if (contentText !== '' && dataText !== '') {
    if (dataValues.length > 0) {
      variants.add(contentText + dataValues.join('\n'));
      variants.add(dataValues.join('\n') + contentText);
      for (const value of dataValues.slice(0, 50)) {
        const trimmed = value.trim();
        for (const v of trimmed !== value ? [value, trimmed] : [value]) {
          variants.add(contentText + v);
          variants.add(v + contentText);
        }
      }
    }
    variants.add(contentText + dataText);
    variants.add(dataText + contentText);
  }
  for (const extra of extraVariants) {
    if (contentText !== '') addPair(extra, contentText);
    if (dataText === '') continue;
    for (const value of dataValues.slice(0, 50)) {
      addPair(extra, value);
      const trimmed = value.trim();
      if (trimmed !== value) addPair(extra, trimmed);
    }
    addPair(extra, dataText);
    if (contentText !== '') {
      for (const value of dataValues.slice(0, 50)) {
        variants.add(extra + contentText + value);
        variants.add(value + contentText + extra);
        variants.add(extra + value + contentText);
        variants.add(contentText + value + extra);
        variants.add(contentText + extra + value);
        variants.add(value + extra + contentText);
      }
    }
  }
  if (variants.size > 0) {
    const boundaryRules = [];
    for (const variant of variants) {
      for (const id of detectSensitive(variant).rules) {
        if (!rules.includes(id) && !boundaryRules.includes(id)) boundaryRules.push(id);
      }
    }
    if (boundaryRules.length > 0) {
      rules.push(...boundaryRules);
      if (!rules.includes('split:boundary')) rules.push('split:boundary');
    }
  }
  if (rules.length === 0) return { hit: false, rules: [], preview: '' };
  const preview = c.hit ? maskPreview(content) : d.hit ? maskPreview(dataJson) : extraHit ? maskPreview(extraStr) : maskPreview(contentText !== '' ? contentText : dataText !== '' ? dataText : extraStr);
  return { hit: true, rules, preview };
}

/** 去标点、空白、符号后转小写（精确重复判定用）。 */
export function normalizeForExact(text) {
  const source = typeof text === 'string' ? text : text === null || text === undefined ? '' : String(text);
  return source.replace(/[\p{P}\p{S}\p{Z}\s]/gu, '').toLowerCase();
}

/** 文本中所有数字串（\d+(?:\.\d+)?，如 100、12.5）的集合；中文数字（三/五/百）不算。 */
export function numbersOf(text) {
  const source = typeof text === 'string' ? text : text === null || text === undefined ? '' : String(text);
  return new Set(source.match(/\d+(?:\.\d+)?/gu) ?? []);
}

/** 两个数字集合是否相同（排序后逐项比较；重复出现的同一数字按集合去重）。 */
export function sameNumbers(a, b) {
  const left = [...numbersOf(a)].sort();
  const right = [...numbersOf(b)].sort();
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** 两个文本的否定词出现情况是否相同（不、没、别、无、非，出现即算，不看次数）。 */
export function sameNegations(a, b) {
  return negationFlags(a).join() === negationFlags(b).join();
}

/** 否定词出现情况：按固定顺序返回命中的否定词（不、没、别、无、非）。 */
export function negationFlags(text) {
  const source = typeof text === 'string' ? text : text === null || text === undefined ? '' : String(text);
  return ['不', '没', '别', '无', '非'].filter((flag) => source.includes(flag));
}
