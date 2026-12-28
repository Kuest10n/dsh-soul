// dsh-soul 配置：默认值、深合并、手写校验（不依赖 zod）。
// 计划书 §4.7 全量配置 + dbPath（M1 裁决 A：插件自有 SQLite 文件）。
import { homedir } from 'node:os';
import { join } from 'node:path';

export const Config = {
  capture: {
    enabled: true, turnsPerJob: 10, idleMinutes: 10, minIdleMessages: 4,
    // I1：每日批次/手动提炼的短会话门槛（低于任一阈值就不入队，记 reason='too_short'）。
    shortSessionMinMessages: 3, shortSessionMinChars: 300,
    schedule: { mode: 'daily', hour: 4, minute: 0 },
    maxMessageChars: 1500, maxInputChars: 24000, maxPendingJobs: 20,
    maxAttempts: 5, strictReview: false,
  },
  inject: { enabled: true, budgetTokens: 1500, compactBudgetTokens: 500, safetyFactor: 0.85 },
  caps: {
    standard: { profile: 300, episode: 250, lore: 200, fact: 120 },
    compact: { profile: 160, episode: 150, lore: 120, fact: 80 },
  },
  limits: {
    standard: { profile: 2, episode: 2, lore: 4, fact: 8 },
    compact: { profile: 2, episode: 1, lore: 2, fact: 3 },
  },
  raw: { maxChars: 4000, retentionDays: 0 },
  dedup: { reviewThreshold: 0.4, duplicateThreshold: 0.6 },
  decay: { enabled: true, daysUnused: 90, minImportance: 2, staleMinRelevance: 0.7 },
  search: { maxCandidates: 2000, bigramFallbackMinRel: 0.5 },
  llm: {
    provider: 'auto', model: '', maxOutputTokens: 4000,
    openai: { baseUrl: '', apiKey: '', model: '' },
    remote: { sendHistory: false },
  },
  embedding: { provider: 'none', openai: { baseUrl: '', apiKey: '', model: 'bge-m3' } },
  coexist: { mode: 'auto', longContextPluginIds: [], longContextToolNames: [] },
  dbPath: '',
  dataDir: '',
};

const T = (type, extra = {}) => ({ type, ...extra });
const int = (min, max = Infinity) => T('integer', { min, max });
const num = (min, max = Infinity) => T('number', { min, max });
const bool = T('boolean');
const str = T('string');
const strArray = T('stringArray');
const enm = (...values) => T('enum', { values });
const obj = (children) => ({ type: 'object', children });

// 规则树与 Config 同形：每个叶子声明类型与范围。
const RULES = {
  capture: obj({
    enabled: bool, turnsPerJob: int(1), idleMinutes: num(1), minIdleMessages: int(1),
    shortSessionMinMessages: int(1), shortSessionMinChars: int(1),
    maxMessageChars: int(1), maxInputChars: int(1), maxPendingJobs: int(1),
    maxAttempts: int(1), strictReview: bool,
    schedule: obj({ mode: enm('daily', 'off'), hour: int(0, 23), minute: int(0, 59) }),
  }),
  inject: obj({
    enabled: bool, budgetTokens: num(200), compactBudgetTokens: num(1), safetyFactor: num(0, 1),
  }),
  caps: obj({
    standard: obj({ profile: int(1), episode: int(1), lore: int(1), fact: int(1) }),
    compact: obj({ profile: int(1), episode: int(1), lore: int(1), fact: int(1) }),
  }),
  limits: obj({
    standard: obj({ profile: int(0), episode: int(0), lore: int(0), fact: int(0) }),
    compact: obj({ profile: int(0), episode: int(0), lore: int(0), fact: int(0) }),
  }),
  raw: obj({ maxChars: int(1), retentionDays: int(0) }),
  dedup: obj({ reviewThreshold: num(0, 1), duplicateThreshold: num(0, 1) }),
  decay: obj({ enabled: bool, daysUnused: int(1), minImportance: int(1, 5), staleMinRelevance: num(0, 1) }),
  search: obj({ maxCandidates: int(1), bigramFallbackMinRel: num(0, 1) }),
  llm: obj({
    provider: enm('auto', 'openai', 'none'),
    model: str,
    maxOutputTokens: int(1),
    openai: obj({ baseUrl: str, apiKey: str, model: str }),
    remote: obj({ sendHistory: bool }),
  }),
  embedding: obj({
    provider: enm('none', 'openai'),
    openai: obj({ baseUrl: str, apiKey: str, model: str }),
  }),
  coexist: obj({
    mode: enm('auto', 'on', 'off'),
    longContextPluginIds: strArray,
    longContextToolNames: strArray,
  }),
  dbPath: str,
  dataDir: str,
};

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = cloneValue(value[key]);
    return out;
  }
  return value;
}

function fail(path, message) {
  throw new Error(`配置校验失败：${path} ${message}`);
}

function mergeInto(base, raw, prefix) {
  for (const key of Object.keys(raw)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (!Object.prototype.hasOwnProperty.call(base, key)) fail(path, '是未知配置项');
    const baseValue = base[key];
    const rawValue = raw[key];
    if (isPlainObject(baseValue)) {
      if (!isPlainObject(rawValue)) fail(path, '应为对象');
      mergeInto(baseValue, rawValue, path);
    } else {
      base[key] = Array.isArray(rawValue) ? rawValue.map(cloneValue) : rawValue;
    }
  }
}

function validate(value, rule, path) {
  switch (rule.type) {
    case 'object': {
      if (!isPlainObject(value)) fail(path, '应为对象');
      for (const key of Object.keys(rule.children)) {
        validate(value[key], rule.children[key], path ? `${path}.${key}` : key);
      }
      return;
    }
    case 'boolean':
      if (typeof value !== 'boolean') fail(path, '应为布尔值 true/false');
      return;
    case 'string':
      if (typeof value !== 'string') fail(path, '应为字符串');
      return;
    case 'stringArray':
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) fail(path, '应为字符串数组');
      return;
    case 'enum':
      if (!rule.values.includes(value)) fail(path, `只接受枚举 ${rule.values.join(' / ')}，收到 ${JSON.stringify(value)}`);
      return;
    case 'integer':
    case 'number': {
      if (typeof value !== 'number' || !Number.isFinite(value)) fail(path, '应为有限数字');
      if (rule.type === 'integer' && !Number.isInteger(value)) fail(path, '应为整数');
      if (value < rule.min) fail(path, `不得小于 ${rule.min}，收到 ${value}`);
      if (value > rule.max) fail(path, `不得大于 ${rule.max}，收到 ${value}`);
      return;
    }
    default:
      throw new Error(`内部错误：未知校验规则 ${rule.type}`);
  }
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

deepFreeze(Config);

/**
 * 深合并默认值并校验。raw 省略/为 null 时返回默认配置的副本。
 * 未知键、类型错误、越界都抛 Error（消息首段为「配置校验失败：<字段路径>」）。
 */
export function loadConfig(raw = {}) {
  if (raw === undefined || raw === null) raw = {};
  if (!isPlainObject(raw)) throw new Error('配置校验失败：顶层配置应为普通对象');
  const merged = cloneValue(Config);
  mergeInto(merged, raw, '');
  validate(merged, obj(RULES), '');
  if (merged.llm.provider === 'openai' && merged.llm.openai.baseUrl.trim() === '') {
    fail('llm.openai.baseUrl', '在 llm.provider 为 openai 时必填（非空字符串）');
  }
  if (merged.embedding.provider === 'openai' && merged.embedding.openai.baseUrl.trim() === '') {
    fail('embedding.openai.baseUrl', '在 embedding.provider 为 openai 时必填（非空字符串）');
  }
  return merged;
}

/**
 * 数据库文件解析（§12.1）：dbPath 显式配置优先；否则 dataDir 覆盖；否则
 * $DSH_HOME/state/dsh-soul/soul.db（设置了 DSH_HOME 时）；否则 ~/.dsh/state/dsh-soul/soul.db。
 */
export function resolveDbPath(config = Config, env = process.env) {
  const p = config?.dbPath;
  if (p !== undefined && p !== null) {
    if (typeof p !== 'string') throw new TypeError('resolveDbPath: dbPath 必须是字符串');
    const trimmed = p.trim();
    if (trimmed !== '') return trimmed;
  }
  const dir = config?.dataDir;
  if (dir !== undefined && dir !== null) {
    if (typeof dir !== 'string') throw new TypeError('resolveDbPath: dataDir 必须是字符串');
    const trimmedDir = dir.trim();
    if (trimmedDir !== '') return join(trimmedDir, 'soul.db');
  }
  const home = env && typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  if (home !== '') return join(home, 'state', 'dsh-soul', 'soul.db');
  return join(homedir(), '.dsh', 'state', 'dsh-soul', 'soul.db');
}
