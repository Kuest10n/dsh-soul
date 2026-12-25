// dsh-soul 模式设置存储（§3.2）：项目模式设置 + 会话级临时切换，以及模式优先级解析。
// SQL 只允许出现在 lib/db.js 与 lib/store/*；其他模块经 store / admin API 调用。
import { normalizeScope } from '../scope.js';
import { normalizeMode, normalizeSessionId, resolveModeHierarchy, isMode, DEFAULT_MODE } from '../mode.js';
import { nowIso } from '../db.js';

function dbOf(store) {
  const db = store?.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.transaction !== 'function') {
    throw new TypeError('modes: store.db 不存在（需为 openDatabase() 返回的 db 门面）');
  }
  return db;
}

function nowOf(store, db) {
  return store.clock !== undefined ? nowIso(store.clock) : db.now();
}

// 项目模式设置的目标：规范化后的 project:<路径>；global 不允许设置项目模式（全局默认固定 work）。
function projectTarget(scope) {
  if (typeof scope !== 'string' || scope.trim() === '') throw new TypeError('项目模式设置需要工作区路径');
  const normalized = scope.startsWith('project:') ? normalizeScope(scope.slice('project:'.length)) : normalizeScope(scope);
  if (normalized === 'global') throw new RangeError('项目模式只能按项目工作区设置，global 没有项目模式设置');
  return normalized;
}

function projectRow(store, scope) {
  const db = dbOf(store);
  const target = projectTarget(scope);
  const row = db.prepare("SELECT * FROM mode_settings WHERE kind = 'project' AND target = ?").get(target);
  if (!row) return null;
  return { scope: String(row.target), mode: String(row.mode), updatedAt: String(row.updated_at), changedBy: String(row.changed_by) };
}

function sessionRow(store, sessionId) {
  const db = dbOf(store);
  const target = normalizeSessionId(sessionId);
  const row = db.prepare("SELECT * FROM mode_settings WHERE kind = 'session' AND target = ?").get(target);
  if (!row) return null;
  return { sessionId: String(row.target), mode: String(row.mode), updatedAt: String(row.updated_at), changedBy: String(row.changed_by) };
}

function upsert(store, kind, target, mode, by) {
  const db = dbOf(store);
  const normalizedMode = normalizeMode(mode);
  const updatedAt = nowOf(store, db);
  const changedBy = typeof by === 'string' && by.trim() !== '' ? by.trim() : 'ui';
  db.prepare(`INSERT INTO mode_settings (kind, target, mode, updated_at, changed_by) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(kind, target) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at, changed_by = excluded.changed_by`)
    .run(kind, target, normalizedMode, updatedAt, changedBy);
  return { mode: normalizedMode, updatedAt, changedBy };
}

function setProjectModeImpl(store, scope, mode, by = 'ui') {
  const target = projectTarget(scope);
  const saved = upsert(store, 'project', target, mode, by);
  return { ok: true, scope: target, ...saved };
}

function clearProjectModeImpl(store, scope) {
  const db = dbOf(store);
  const target = projectTarget(scope);
  const info = db.prepare("DELETE FROM mode_settings WHERE kind = 'project' AND target = ?").run(target);
  return { ok: true, scope: target, cleared: Number(info.changes) > 0 };
}

function setSessionModeImpl(store, sessionId, mode, by = 'ui') {
  const target = normalizeSessionId(sessionId);
  const saved = upsert(store, 'session', target, mode, by);
  return { ok: true, sessionId: target, ...saved };
}

function clearSessionModeImpl(store, sessionId) {
  const db = dbOf(store);
  const target = normalizeSessionId(sessionId);
  const info = db.prepare("DELETE FROM mode_settings WHERE kind = 'session' AND target = ?").run(target);
  return { ok: true, sessionId: target, cleared: Number(info.changes) > 0 };
}

function listModeSettingsImpl(store) {
  const db = dbOf(store);
  const rows = db.prepare('SELECT * FROM mode_settings ORDER BY updated_at DESC, kind ASC, target ASC').all();
  const projects = [];
  const sessions = [];
  for (const row of rows) {
    if (row.kind === 'project') projects.push({ scope: String(row.target), mode: String(row.mode), updatedAt: String(row.updated_at), changedBy: String(row.changed_by) });
    else if (row.kind === 'session') sessions.push({ sessionId: String(row.target), mode: String(row.mode), updatedAt: String(row.updated_at), changedBy: String(row.changed_by) });
  }
  return { projects, sessions };
}

// 解析当前模式：会话级临时切换 > 项目设置（按工作区路径）> 全局默认 work。非法入参按未设置处理。
function resolveModeImpl(store, { sessionId, scope } = {}) {
  let sessionMode;
  if (typeof sessionId === 'string' && sessionId.trim() !== '') {
    try { sessionMode = sessionRow(store, sessionId)?.mode; } catch { sessionMode = undefined; }
  }
  let projectMode;
  if (typeof scope === 'string' && scope.trim() !== '' && scope !== 'global') {
    try { projectMode = projectRow(store, scope)?.mode; } catch { projectMode = undefined; }
  }
  return resolveModeHierarchy({ sessionMode, projectMode });
}

function safeGetProjectMode(store, scope) {
  try { return projectRow(store, scope); } catch { return null; }
}

function safeGetSessionMode(store, sessionId) {
  try { return sessionRow(store, sessionId); } catch { return null; }
}

/** 把模式设置与解析挂到 store 上（幂等）。返回同一 store。 */
export function attachModes(store) {
  if (!store || typeof store !== 'object') throw new TypeError('attachModes: 需要 store 对象');
  dbOf(store);
  if (store.__soulModesAttached === true) return store;
  Object.defineProperty(store, '__soulModesAttached', { value: true, enumerable: false, configurable: true });
  store.getProjectMode = (scope) => safeGetProjectMode(store, scope);
  store.setProjectMode = (scope, mode, by = 'ui') => setProjectModeImpl(store, scope, mode, by);
  store.clearProjectMode = (scope) => clearProjectModeImpl(store, scope);
  store.getSessionMode = (sessionId) => safeGetSessionMode(store, sessionId);
  store.setSessionMode = (sessionId, mode, by = 'ui') => setSessionModeImpl(store, sessionId, mode, by);
  store.clearSessionMode = (sessionId) => clearSessionModeImpl(store, sessionId);
  store.listModeSettings = () => listModeSettingsImpl(store);
  store.resolveMode = (opts = {}) => resolveModeImpl(store, opts);
  return store;
}

export { isMode, DEFAULT_MODE };
export default attachModes;
