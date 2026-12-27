// dsh-soul 检索层（只读查询 + 两个轻量写入：recordAccess / markStale）。
// 依据计划书 §3.2 / §3.3 / §3.4 / §3.9 与 docs/m1-search-contract.md。
// 约定：store 需带 store.db（openDatabase() 门面）、可选 store.config（缺省 Config）、
// 可选 store.clock（函数，返回 Date 或可解析时间；缺省用 db.now()）。
import { Config } from '../config.js';
import { nowIso } from '../db.js';
import { normalizeScope } from '../scope.js';
import { querySplit, queryTokens, tokenize, idf } from '../normalize.js';
import { normalizeForExact } from './checks.js';

const DEFAULT_LIMIT = 5;
const LIMIT_MAX = 100;
const CACHE_MAX = 50000;
const DAY_MS = 24 * 60 * 60 * 1000;

function configOf(store) {
  return store?.config ?? Config;
}

function dbOf(store) {
  const db = store?.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.transaction !== 'function') {
    throw new TypeError('search: store.db 不存在（需为 openDatabase() 返回的 db 门面）');
  }
  return db;
}

function nowOf(store, db) {
  return store.clock !== undefined ? nowIso(store.clock) : db.now();
}

// scope 入参既可是工作区路径 / 'global'，也可是已规范化的 'project:<路径>'（幂等，避免二次拼接前缀）。
function resolveScope(value, fallback = 'global') {
  const v = value === undefined || value === null ? fallback : value;
  if (typeof v === 'string' && v.startsWith('project:')) return normalizeScope(v.slice('project:'.length));
  return normalizeScope(v);
}

function timeValue(value) {
  if (typeof value !== 'string') return -Infinity;
  const t = Date.parse(value);
  return Number.isNaN(t) ? -Infinity : t;
}

function parseDataObj(data) {
  if (typeof data !== 'string' || data === '') return {};
  try {
    const parsed = JSON.parse(data);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// episode 的 data 规范化为 {summary, decisions, open_loops}（缺失字段给默认值）。
function episodeDataObj(data, fallbackSummary = '') {
  const obj = parseDataObj(data);
  const strings = (list) => (Array.isArray(list) ? list.filter((item) => typeof item === 'string') : []);
  return {
    summary: typeof obj.summary === 'string' ? obj.summary : fallbackSummary,
    decisions: strings(obj.decisions),
    open_loops: strings(obj.open_loops),
  };
}

function decorate(row) {
  return { ...row, dataObj: parseDataObj(row.data) };
}

function quoteToken(token) {
  return `"${String(token).replace(/"/g, '""')}"`;
}

function toId(value) {
  const n = typeof value === 'string' && /^\d+$/u.test(value.trim()) ? Number(value.trim()) : value;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
}

function clampLimit(value, fallback = DEFAULT_LIMIT) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(LIMIT_MAX, Math.floor(n)));
}

// 规则（lead 裁决，按 §3.2 + §3.3）：pinned 优先 → 综合分降序 → updated_at（Date.parse）降序 → id 升序；非法时间排在最后。
function compareByScore(a, b) {
  if (Number(b.pinned) !== Number(a.pinned)) return Number(b.pinned) - Number(a.pinned);
  if (b.score !== a.score) return b.score - a.score;
  const ta = timeValue(a.updated_at);
  const tb = timeValue(b.updated_at);
  if (ta !== tb) return tb - ta;
  return Number(a.id) - Number(b.id);
}

// 规则：pinned 优先 → updated_at 降序 → id 升序。
function comparePinnedThenUpdated(a, b) {
  if (Number(b.pinned) !== Number(a.pinned)) return Number(b.pinned) - Number(a.pinned);
  const ta = timeValue(a.updated_at);
  const tb = timeValue(b.updated_at);
  if (ta !== tb) return tb - ta;
  return Number(a.id) - Number(b.id);
}

const TRIGGER_CACHE = new Map(); // trigger 文本 → RegExp（跨 store 共享，纯函数）
const TRIGGER_ASCII_ALNUM = /[A-Za-z0-9]/;
const TRIGGER_PURE_HAN = /^[\p{Script=Han}]+$/u;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// §3.9：纯中文且长度≥2 → 大小写不敏感子串；含 ASCII 字母数字且长度≥2 → 整词（前后不紧邻字母数字）；
// 其他（长度 1、或既非纯中文又不含 ASCII 字母数字）→ 子串匹配（单字触发词允许，管理页提示风险）。
function triggerRegex(trigger) {
  let re = TRIGGER_CACHE.get(trigger);
  if (re) return re;
  const length = [...trigger].length;
  const core = escapeRegExp(trigger);
  if (length >= 2 && TRIGGER_ASCII_ALNUM.test(trigger)) {
    re = new RegExp(`(?<![A-Za-z0-9])${core}(?![A-Za-z0-9])`, 'iu');
  } else {
    re = new RegExp(core, 'iu');
  }
  if (TRIGGER_CACHE.size >= 5000) TRIGGER_CACHE.clear();
  TRIGGER_CACHE.set(trigger, re);
  return re;
}

function parseTriggerList(keys) {
  const out = [];
  const seen = new Set();
  for (const raw of String(keys ?? '').split(/[,，]/u)) {
    const trigger = raw.trim();
    if (trigger === '' || seen.has(trigger)) continue;
    seen.add(trigger);
    out.push(trigger);
  }
  return out;
}

function searchMemoriesImpl(store, query, opts = {}) {
  const db = dbOf(store);
  const config = configOf(store);
  const options = opts && typeof opts === 'object' ? opts : {};
  const tokens = queryTokens(query);
  if (tokens.length === 0) return [];
  const { words, bigrams } = querySplit(query);
  const scope = resolveScope(options.scope);
  // §3.2 模式隔离：AI 检索缺省只在 work 模式内，role 会话显式传 mode:'role'。
  const mode = options.mode === 'role' ? 'role' : 'work';
  const kind = typeof options.kind === 'string' && options.kind !== '' ? options.kind : null;
  const limit = clampLimit(options.limit);
  if (limit === 0) return [];
  const forInjection = options.forInjection === true;
  let nowTs;
  try {
    nowTs = options.now === undefined ? nowOf(store, db) : nowIso(options.now);
  } catch {
    nowTs = nowOf(store, db);
  }
  const nowMs = Date.parse(nowTs);
  const searchCfg = config.search ?? Config.search;
  const decayCfg = config.decay ?? Config.decay;
  const maxCandidates = Number.isInteger(searchCfg.maxCandidates) && searchCfg.maxCandidates >= 1 ? searchCfg.maxCandidates : Config.search.maxCandidates;
  const bigramMinRel = typeof searchCfg.bigramFallbackMinRel === 'number' ? searchCfg.bigramFallbackMinRel : Config.search.bigramFallbackMinRel;
  const staleMinRel = typeof decayCfg.staleMinRelevance === 'number' ? decayCfg.staleMinRelevance : Config.decay.staleMinRelevance;

  const nRow = db.prepare('SELECT count(*) AS n FROM memories').get();
  const N = Number(nRow?.n ?? 0);
  if (N === 0) return [];
  const rareThreshold = Math.log(N / 2);

  // df：文档频率（口径见契约 §2.3）。用 temp 的 fts5vocab 表直接读 FTS 索引词表；
  // 对不能被 unicode61 原样成词的词元（含标点/重音等）回退为单词语 FTS MATCH count。
  let vocabReady = false;
  const vocabName = 'temp.soul_memories_vocab';
  function ensureVocab() {
    if (vocabReady) return true;
    try {
      db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${vocabName} USING fts5vocab(main, memories_fts, 'row')`);
      vocabReady = true;
    } catch {
      vocabReady = false;
    }
    return vocabReady;
  }
  function dfOf(term) {
    if (ensureVocab() && /^[\p{Script=Han}a-z0-9]+$/u.test(term)) {
      try {
        const r = db.prepare(`SELECT doc FROM ${vocabName} WHERE term = ?`).get(term);
        return r ? Number(r.doc) : 0;
      } catch {
        vocabReady = false;
      }
    }
    const r = db.prepare('SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH ?').get(quoteToken(term));
    return Number(r?.n ?? 0);
  }

  const wordIdf = new Map();
  let denom = 0;
  for (const word of words) {
    const value = idf(N, dfOf(word));
    wordIdf.set(word, value);
    denom += value;
  }

  // 候选召回：FTS5 MATCH（每个词元双引号包裹，OR 连接）+ JOIN memories 做可见性/scope/kind 过滤。
  const baseSql = (extra) => `SELECT m.* FROM memories_fts f JOIN memories m ON m.id = f.rowid
    WHERE memories_fts MATCH ? AND m.archived = 0 AND m.review IN ('auto','approved') AND (m.scope = ? OR m.scope = 'global') AND m.mode = ?${extra}`;
  function fetchCandidates(match, cap, useAnd) {
    const params = [match, scope, mode];
    let sql = baseSql(kind ? ' AND m.kind = ?' : '');
    if (kind) params.push(kind);
    sql += ' ORDER BY m.id ASC LIMIT ?';
    params.push(cap);
    void useAnd;
    return db.prepare(sql).all(...params);
  }

  const orMatch = tokens.map(quoteToken).join(' OR ');
  let rows = fetchCandidates(orMatch, maxCandidates + 1, false);
  if (rows.length > maxCandidates) {
    // §3.2：匹配行数超过 maxCandidates 时改整词 AND 再查；仍超限则取前 maxCandidates 并记日志。
    let narrowed = null;
    if (words.length > 0) {
      const andMatch = words.map(quoteToken).join(' AND ');
      narrowed = fetchCandidates(andMatch, maxCandidates + 1, true);
    }
    if (narrowed !== null && narrowed.length <= maxCandidates) {
      rows = narrowed;
    } else {
      rows = (narrowed !== null ? narrowed : rows).slice(0, maxCandidates);
      try {
        if (typeof store.log === 'function') store.log(`[dsh-soul] search candidates 超过 ${maxCandidates}，已截断为前 ${maxCandidates} 行`);
      } catch { /* 日志失败不影响检索 */ }
    }
  }

  // 候选正文切词缓存：按 id 存 {indexBody, content, words:Set, bigrams:Set}，index_body/content 变化即失效。
  if (!store.__soulSearchCache) {
    Object.defineProperty(store, '__soulSearchCache', { value: new Map(), enumerable: false, configurable: true });
  }
  const cache = store.__soulSearchCache;
  function candidateInfo(row) {
    const id = Number(row.id);
    let entry = cache.get(id);
    if (!entry || entry.indexBody !== row.index_body || entry.content !== row.content) {
      const t = tokenize(row.content);
      entry = { indexBody: row.index_body, content: row.content, words: new Set(t.words), bigrams: new Set(t.bigrams) };
      if (cache.size >= CACHE_MAX) cache.clear();
      cache.set(id, entry);
    }
    return entry;
  }

  const normQuery = normalizeForExact(query);
  const scored = [];
  for (const row of rows) {
    const info = candidateInfo(row);
    const matchedWholeWords = words.filter((word) => info.words.has(word));
    const matchedBigrams = bigrams.filter((bigram) => info.bigrams.has(bigram));
    let cov = 0;
    if (denom > 0) {
      let got = 0;
      for (const word of matchedWholeWords) got += wordIdf.get(word) ?? 0;
      cov = got / denom;
    }
    const sub = normQuery !== '' && normalizeForExact(row.content).includes(normQuery);
    const rel = 0.85 * cov + 0.15 * (sub ? 1 : 0);
    const injectEligible = matchedWholeWords.length >= 2
      || (matchedWholeWords.length === 1 && (wordIdf.get(matchedWholeWords[0]) ?? 0) >= rareThreshold)
      || (matchedBigrams.length >= 3 && rel >= bigramMinRel);
    if (forInjection) {
      if (!injectEligible) continue;
      if (Number(row.stale) === 1 && rel < staleMinRel) continue;
    }
    // §3.2 综合分：2*rel + 0.5*recency + 0.5*(importance/5)；recency = exp(-距今天数/30)，
    // 天数按 updated_at 相对 now（Date.parse 差值 / 86400000），未来时间（负差值）夹到 0。
    const updatedMs = timeValue(row.updated_at);
    const days = updatedMs === -Infinity ? Infinity : Math.max(0, (nowMs - updatedMs) / DAY_MS);
    const recency = Number.isFinite(days) ? Math.exp(-days / 30) : 0;
    const importance = Number(row.importance);
    scored.push({
      ...row,
      rel,
      recency,
      score: 2 * rel + 0.5 * recency + 0.5 * (importance / 5),
      injectEligible,
      matchedWholeWords,
      matchedBigrams,
      wholeHits: matchedWholeWords.length,
      bigramHits: matchedBigrams.length,
      dataObj: parseDataObj(row.data),
    });
  }
  scored.sort(compareByScore);
  return scored.slice(0, limit);
}

function getProfilesImpl(store, scope = 'global', mode = 'work') {
  const db = dbOf(store);
  const sc = resolveScope(scope);
  const md = mode === 'role' ? 'role' : 'work';
  const rows = db.prepare(`SELECT * FROM visible_memories WHERE kind = 'profile' AND archived = 0 AND mode = ? AND (scope = ? OR scope = 'global') ORDER BY id ASC`).all(md, sc).map((r) => ({ ...r }));
  const out = [];
  for (const keys of ['user', 'persona']) {
    const own = rows.find((r) => r.keys === keys && r.scope === sc);
    const globalRow = rows.find((r) => r.keys === keys && r.scope === 'global');
    const row = own ?? globalRow;
    if (row) out.push(decorate(row));
  }
  return out;
}

function getLatestEpisodeImpl(store, scope = 'global', mode = 'work') {
  const db = dbOf(store);
  const sc = resolveScope(scope);
  const md = mode === 'role' ? 'role' : 'work';
  const rows = db.prepare(`SELECT * FROM visible_memories WHERE kind IN ('episode','summary') AND archived = 0 AND mode = ? AND (scope = ? OR scope = 'global')`).all(md, sc).map((r) => ({ ...r }));
  let best = null;
  let bestT = -Infinity;
  for (const row of rows) {
    const t = timeValue(row.updated_at);
    if (best === null || t > bestT || (t === bestT && Number(row.id) > Number(best.id))) {
      best = row;
      bestT = t;
    }
  }
  if (best === null) return null;
  return { ...decorate(best), dataObj: episodeDataObj(best.data, best.content) };
}

function matchLoreImpl(store, text, scope = 'global', mode = 'work') {
  const db = dbOf(store);
  if (typeof text !== 'string' || text === '') return [];
  const sc = resolveScope(scope);
  const md = mode === 'role' ? 'role' : 'work';
  const rows = db.prepare(`SELECT * FROM visible_memories WHERE kind = 'lore' AND archived = 0 AND mode = ? AND (scope = ? OR scope = 'global')`).all(md, sc).map((r) => ({ ...r }));
  const out = [];
  for (const row of rows) {
    const triggers = parseTriggerList(row.keys);
    if (triggers.length === 0) continue;
    const matchedTriggers = triggers.filter((trigger) => triggerRegex(trigger).test(text));
    if (matchedTriggers.length === 0) continue;
    out.push({ ...decorate(row), matchedTriggers });
  }
  out.sort(comparePinnedThenUpdated);
  return out;
}

function recordAccessImpl(store, ids, at) {
  const db = dbOf(store);
  if (!Array.isArray(ids)) return { ok: false, error: 'invalid', message: 'ids 必须是数组' };
  const uniq = [...new Set(ids.map(toId).filter((id) => id !== null))];
  if (uniq.length === 0) return { ok: true, updated: 0 };
  let ts;
  try {
    ts = at === undefined ? nowOf(store, db) : nowIso(at);
  } catch {
    return { ok: false, error: 'invalid', message: 'at 不是合法时间' };
  }
  const placeholders = uniq.map(() => '?').join(', ');
  const updated = db.transaction(() => {
    const info = db.prepare(`UPDATE memories SET last_accessed_at = ?, access_count = access_count + 1 WHERE archived = 0 AND id IN (${placeholders})`).run(ts, ...uniq);
    return Number(info.changes);
  });
  return { ok: true, updated };
}

function markStaleImpl(store, now) {
  const db = dbOf(store);
  const config = configOf(store);
  const decayCfg = config.decay ?? Config.decay;
  if (decayCfg.enabled === false) return { ok: true, marked: 0 };
  let nowTs;
  try {
    nowTs = now === undefined ? nowOf(store, db) : nowIso(now);
  } catch {
    return { ok: false, error: 'invalid', message: 'now 不是合法时间' };
  }
  const nowMs = Date.parse(nowTs);
  const daysUnused = Number(decayCfg.daysUnused ?? Config.decay.daysUnused);
  const minImportance = Number(decayCfg.minImportance ?? Config.decay.minImportance);
  const unusedLimitMs = daysUnused * DAY_MS;
  const marked = db.transaction(() => {
    const rows = db.prepare('SELECT id, valid_to, last_accessed_at, updated_at FROM memories WHERE archived = 0 AND pinned = 0 AND stale = 0 AND importance <= ?').all(minImportance);
    const ids = [];
    for (const row of rows) {
      let expire = false;
      const validTo = row.valid_to;
      if (validTo !== null && validTo !== undefined && String(validTo).trim() !== '') {
        const t = Date.parse(validTo);
        if (!Number.isNaN(t) && t < nowMs) expire = true;
      }
      if (!expire) {
        const base = Date.parse(row.last_accessed_at ?? row.updated_at);
        if (!Number.isNaN(base) && nowMs - base > unusedLimitMs) expire = true;
      }
      if (expire) ids.push(Number(row.id));
    }
    if (ids.length === 0) return 0;
    const placeholders = ids.map(() => '?').join(', ');
    const info = db.prepare(`UPDATE memories SET stale = 1 WHERE stale = 0 AND archived = 0 AND id IN (${placeholders})`).run(...ids);
    return Number(info.changes);
  });
  return { ok: true, marked };
}

/**
 * 通用过滤列表（管理页/运行时 pinned 等读取用；只读，不绕过可见性规则）。
 * filter: { kind?, scope?, review?, archived?, pinned?, stale?, limit?, offset? }
 * - scope 给出时按「当前 scope + global」可见范围过滤（scope='global' 只看 global）；
 * - 其余字段给出时才作为等值条件；archived 缺省时含归档行（管理页需要）。
 * 返回 { items, total }，按 updated_at DESC, id DESC 排序。
 */
function listMemoriesImpl(store, filter = {}) {
  const db = dbOf(store);
  if (filter === null || typeof filter !== 'object' || Array.isArray(filter)) {
    throw new TypeError('listMemories: filter 必须是对象');
  }
  const where = [];
  const params = [];
  if (filter.kind !== undefined) {
    if (typeof filter.kind !== 'string' || filter.kind === '') throw new TypeError('listMemories: kind 必须是非空字符串');
    where.push('kind = ?');
    params.push(filter.kind);
  }
  if (filter.scope !== undefined) {
    const sc = resolveScope(filter.scope);
    if (sc === 'global') where.push("scope = 'global'");
    else {
      where.push("(scope = ? OR scope = 'global')");
      params.push(sc);
    }
  }
  // 管理页默认不按模式过滤（读取全部模式）；显式传 mode 时才收窄，供页面筛选。
  if (filter.mode !== undefined) {
    if (filter.mode !== 'work' && filter.mode !== 'role') throw new TypeError('listMemories: mode 只允许 work 或 role');
    where.push('mode = ?');
    params.push(filter.mode);
  }
  for (const key of ['review', 'pinned', 'stale', 'archived']) {
    const value = filter[key];
    if (value === undefined) continue;
    if (key === 'review') {
      if (typeof value !== 'string') throw new TypeError('listMemories: review 必须是字符串');
    } else if (typeof value === 'boolean') {
      // 布尔转为 0/1 绑定参数，避免 SQLite 对布尔值的隐式转换差异
      where.push(`${key} = ?`);
      params.push(value ? 1 : 0);
      continue;
    } else {
      throw new TypeError(`listMemories: ${key} 必须是布尔值`);
    }
    where.push(`${key} = ?`);
    params.push(value);
  }
  let limit = filter.limit === undefined ? 100 : Number(filter.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new TypeError('listMemories: limit 必须是正整数');
  limit = Math.min(limit, 1000);
  let offset = filter.offset === undefined ? 0 : Number(filter.offset);
  if (!Number.isInteger(offset) || offset < 0) throw new TypeError('listMemories: offset 必须是非负整数');
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM memories ${clause}`).get(...params)?.c ?? 0);
  const rows = db.prepare(`SELECT * FROM memories ${clause} ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  const items = rows.map((row) => {
    const out = decorate(row);
    if (out.kind === 'episode') out.dataObj = episodeDataObj(out.data, out.content);
    return out;
  });
  return { items, total };
}

/** 把检索/访问/过期方法挂到 store 上（幂等）。返回同一 store。 */
export function attachSearch(store) {
  if (!store || typeof store !== 'object') throw new TypeError('attachSearch: 需要 store 对象');
  dbOf(store);
  if (store.__soulSearchAttached === true) return store;
  Object.defineProperty(store, '__soulSearchAttached', { value: true, enumerable: false, configurable: true });
  store.searchMemories = (query, opts = {}) => searchMemoriesImpl(store, query, opts);
  store.getProfiles = (scope = 'global', mode = 'work') => getProfilesImpl(store, scope, mode);
  store.getLatestEpisode = (scope = 'global', mode = 'work') => getLatestEpisodeImpl(store, scope, mode);
  store.matchLore = (text, scope = 'global', mode = 'work') => matchLoreImpl(store, text, scope, mode);
  store.recordAccess = (ids, at) => recordAccessImpl(store, ids, at);
  store.markStale = (now) => markStaleImpl(store, now);
  store.listMemories = (filter) => listMemoriesImpl(store, filter);
  return store;
}

export default attachSearch;
