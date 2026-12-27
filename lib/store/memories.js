// dsh-soul 记忆写入入口（唯一写 memories / memory_history / meta.blocked_audit 的地方）：
// 新增、修改、归档/恢复、固定、恢复历史版本、已拦截审计。全部同步；业务拒绝用返回值，不抛异常。
import { Config } from '../config.js';
import { nowIso } from '../db.js';
import { normalizeScope } from '../scope.js';
import { tokenize, normalizeForSearch } from '../normalize.js';
import { normalizeMode } from '../mode.js';
import {
  originOf, isPlainObject, invalid, forbidden, prepareAddFields, applyPatch, decideAdd, decideUpdate, decideArchive,
  detectInjection, scanSensitive, maskPreview,
} from './checks.js';
import { findDedupCandidates, classifyDedup } from './dedup.js';
import { MEMORY_WRITE_KINDS } from '../memory-kinds.js';

const PATCH_FIELDS = Object.freeze(['kind', 'scope', 'content', 'keys', 'importance', 'valid_from', 'valid_to', 'data']);
const AUDIT_KEY = 'blocked_audit';
const AUDIT_LIMIT = 50;
const INSERT_MEMORY = `INSERT INTO memories (kind, scope, mode, norm_content, content, data, index_body, keys, importance, origin, review, stale, archived, pinned, valid_from, valid_to, source_session, job_id, created_at, updated_at, last_accessed_at, access_count, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const notFound = (message = '记忆不存在') => ({ ok: false, error: 'not_found', message });
const notInWhitelist = () => ({ ok: false, error: 'not_in_whitelist', message: '目标 id 不在本批白名单（allowedIds）内' });

function toId(value) {
  const n = typeof value === 'string' && /^\d+$/u.test(value.trim()) ? Number(value.trim()) : value;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : null;
}

function whitelistHas(allowedIds, id) {
  if (!Array.isArray(allowedIds)) throw new TypeError('allowedIds 必须是数组');
  return allowedIds.some((value) => value !== null && typeof value !== 'boolean' && Number(value) === id);
}

// 给 data JSON 附上 dup_candidate_id（其余键保留）。
function attachDupCandidate(dataJson, existingId) {
  let obj = {};
  try { const parsed = JSON.parse(dataJson); if (isPlainObject(parsed)) obj = parsed; } catch { /* 上游已校验 */ }
  obj.dup_candidate_id = existingId;
  return JSON.stringify(obj);
}

// createStore：绑定已打开的 db，返回 { addMemory, updateMemory, archiveMemory, setPinned, restoreVersion, listBlockedAudit, getMemoryRow }。
// clock 缺省用 db.now()；log 缺省 console.debug（回调抛错会被吞掉，不影响业务）。
export function createStore({ db, config = Config, clock, log = (...args) => console.debug(...args) } = {}) {
  if (!db || typeof db.prepare !== 'function' || typeof db.transaction !== 'function') throw new TypeError('createStore: 需要 openDatabase() 返回的 db');
  const strictReview = config?.capture?.strictReview === true;
  const thresholds = {
    reviewThreshold: config?.dedup?.reviewThreshold ?? Config.dedup.reviewThreshold,
    duplicateThreshold: config?.dedup?.duplicateThreshold ?? Config.dedup.duplicateThreshold,
  };
  const nowOf = clock === undefined ? () => db.now() : () => nowIso(clock);
  const safeLog = (message) => { try { log(message); } catch { /* 日志失败不影响业务 */ } };

  function readRow(memId) {
    const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(memId);
    return row ? { ...row } : null;
  }
  function readVisible(memId, mode) {
    const sql = mode === undefined ? 'SELECT * FROM visible_memories WHERE id = ?' : 'SELECT * FROM visible_memories WHERE id = ? AND mode = ?';
    const row = mode === undefined ? db.prepare(sql).get(memId) : db.prepare(sql).get(memId, mode);
    return row ? { ...row } : null;
  }
  function getMemoryRow(id) {
    const memId = toId(id);
    return memId === null ? undefined : readRow(memId) ?? undefined;
  }
  // 写一行整行 JSON 快照历史；必须在事务内、行写入之后调用。
  // extra：op='retype' 时带上 { from, to, fromScope, toScope }，让历史能读出「旧类型 → 新类型」。
  // 老库的 memory_history CHECK 不认识 'retype'，本连接临时放开 CHECK（写法与 admin.decideReview 一致）。
  function writeHistory(memoryId, op, changedBy, at, extra) {
    const row = readRow(memoryId);
    const snapshot = extra === undefined ? { ...row } : { ...row, retype: extra };
    if (op === 'retype') {
      db.exec('PRAGMA ignore_check_constraints = ON');
      try {
        db.prepare('INSERT INTO memory_history (memory_id, op, snapshot, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)')
          .run(memoryId, op, JSON.stringify(snapshot), changedBy, at);
      } finally {
        db.exec('PRAGMA ignore_check_constraints = OFF');
      }
      return;
    }
    db.prepare('INSERT INTO memory_history (memory_id, op, snapshot, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)')
      .run(memoryId, op, JSON.stringify(snapshot), changedBy, at);
  }
  // 同 (mode, scope, keys) 下未归档的 profile id（排除 excludeId）；没有返回 null。
  function activeProfile(scope, keys, excludeId = null, mode = 'work') {
    const sql = `SELECT id FROM memories WHERE kind = 'profile' AND mode = ? AND scope = ? AND keys = ? AND archived = 0${excludeId === null ? '' : ' AND id <> ?'}`;
    const row = excludeId === null ? db.prepare(sql).get(mode, scope, keys) : db.prepare(sql).get(mode, scope, keys, excludeId);
    return row ? Number(row.id) : null;
  }
  function readAudit() {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(AUDIT_KEY);
    if (!row) return [];
    try { const parsed = JSON.parse(row.value); return Array.isArray(parsed) ? parsed : []; } catch { return []; }
  }
  function listBlockedAudit() { return readAudit(); }
  // 追加已拦截审计（只存 { at, kind, by, rules, preview }，preview 已打码）；上限 50 条，最旧淘汰。
  function appendBlockedAudit(entry) {
    db.transaction(() => {
      const list = readAudit();
      list.push(entry);
      db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(AUDIT_KEY, JSON.stringify(list.slice(-AUDIT_LIMIT)));
    });
  }
  // 去重闸门（仅 fact/lore）：{ pending:false } | { error:'duplicate_exact', existingId } | { pending:true, data, reason, info }。
  function dedupGate(content, dataJson, scope, mode = 'work') {
    const candidates = findDedupCandidates(db, content, scope, 5, mode);
    if (candidates.length === 0) return { pending: false };
    const top = candidates[0]; // 已按 sim 降序、id 升序
    const verdict = classifyDedup(content, top.content, thresholds);
    if (verdict.decision === 'drop') return { error: 'duplicate_exact', existingId: top.id };
    if (verdict.decision !== 'pending') return { pending: false };
    const reason = verdict.reason === 'correction' ? 'dedup_correction' : 'dedup_duplicate';
    return { pending: true, data: attachDupCandidate(dataJson, top.id), reason, info: { candidateId: top.id, decision: verdict.reason, similarity: verdict.similarity } };
  }

  // 新增策略：敏感拦截/放行 → 注入 → 去重 → profile 冲突。返回 { ok:false, error, ... } 或 { ok:true, review, reason?, data, dedup? }。
  function addPolicy(f, by, perm, approved, scope, mode = 'work') {
    let { review, reason } = perm;
    const sens = scanSensitive(f.content, f.data, f.keys);
    if (sens.hit) {
      if (by !== 'ui' || approved !== true) {
        appendBlockedAudit({ at: nowOf(), kind: f.kind, by, rules: sens.rules, preview: sens.preview });
        safeLog(`[dsh-soul] 敏感信息拦截 kind=${f.kind} by=${by} rules=${sens.rules.join(',')}`);
        return { ok: false, error: 'sensitive', rules: sens.rules, preview: sens.preview };
      }
      review = 'pending';
      reason = 'sensitive_released';
    }
    if (by !== 'ui' && detectInjection(`${f.content}\n${f.data}`).hit) { review = 'pending'; reason = 'injection'; }
    let data = f.data;
    let dedupInfo;
    if (f.kind === 'fact' || MEMORY_WRITE_KINDS.includes(f.kind)) {
      const gate = dedupGate(f.content, data, scope, mode);
      if (gate.error) {
        safeLog(`[dsh-soul] 去重丢弃：与已有记忆 #${gate.existingId} 完全相同`);
        return { ok: false, error: 'duplicate_exact', existingId: gate.existingId, similarity: 1 };
      }
      if (gate.pending) {
        data = gate.data;
        dedupInfo = gate.info;
        if (review !== 'pending') { review = 'pending'; reason = gate.reason; }
      }
    }
    if (f.kind === 'profile') {
      const other = activeProfile(scope, f.keys, null, mode);
      if (other !== null) return { ok: false, error: 'profile_exists', existingId: other, message: `同 scope 同 keys 的 profile 已存在（#${other}）` };
    }
    return { ok: true, review, reason, data, dedup: dedupInfo };
  }

  // 新增记忆：校验 → 权限矩阵 → 策略（敏感/注入/去重/画像冲突）→ 写入 + op='add' 历史。返回 { ok:true, id, review, status, reason?, dedup? } 或 { ok:false, error, ... }。
  function addMemory(input, by, allowedIds = []) {
    void allowedIds; // 仅为签名对齐；新增不使用白名单
    const origin = originOf(by);
    if (!isPlainObject(input)) return invalid('input 必须是普通对象');
    const f = prepareAddFields(input, by);
    if (!f.ok) return f;
    const perm = decideAdd(by, f.kind, strictReview);
    if (!perm.ok) {
      // 拒绝日志：fact 停写等拒绝对外可见，便于排查"为什么没写进去"。
      safeLog(`[dsh-soul] 写入被拒绝：kind=${f.kind} by=${by} error=${perm.error}${perm.message ? ` message=${perm.message}` : ''}`);
      return perm;
    }
    let scope;
    try { scope = normalizeScope(input.scope); } catch { return invalid('scope 必须是字符串（工作区路径）或省略'); }
    let mode;
    try { mode = normalizeMode(input.mode); } catch { return invalid('mode 只允许 work 或 role'); }
    if (f.kind === 'episode' && mode !== 'work') return invalid('episode 只允许写入 work 模式');
    // 会话摘要的范围只能是项目：global 摘要无法归属到任何项目，直接拒绝。
    if (f.kind === 'summary' && scope === 'global') {
      safeLog(`[dsh-soul] 写入被拒绝：kind=summary by=${by} error=invalid 原因=global_summary`);
      return invalid('会话摘要只能是项目范围：scope 不能是 global');
    }
    const verdict = addPolicy(f, by, perm, input.sensitiveApproved === true, scope, mode);
    if (!verdict.ok) return verdict;
    const now = nowOf();
    const indexBody = tokenize(`${f.content} ${f.keys}`).indexBody;
    const normContent = normalizeForSearch(f.content);
    const id = db.transaction(() => {
      const info = db.prepare(INSERT_MEMORY).run(f.kind, scope, mode, normContent, f.content, verdict.data, indexBody, f.keys, f.importance, origin,
        verdict.review, 0, 0, f.pinned, f.validFrom, f.validTo, f.session, null, now, now, null, 0, 1);
      const newId = Number(info.lastInsertRowid);
      writeHistory(newId, 'add', origin, now);
      return newId;
    });
    const out = { ok: true, id, review: verdict.review, status: verdict.review === 'pending' ? 'pending' : 'added' };
    if (verdict.reason) out.reason = verdict.reason;
    if (verdict.dedup) out.dedup = verdict.dedup;
    return out;
  }

  // 修改策略：敏感一律拒绝并审计；llm/tool 改动 content 或 data 且命中注入 → 重新 pending；内容原文变化则清 stale。
  function updatePolicy(row, applied, by) {
    const next = applied.next;
    const sens = scanSensitive(next.content, next.data, next.keys);
    if (sens.hit) {
      appendBlockedAudit({ at: nowOf(), kind: row.kind, by, rules: sens.rules, preview: sens.preview });
      safeLog(`[dsh-soul] 修改被敏感信息拦截 #${row.id} by=${by} rules=${sens.rules.join(',')}`);
      return { ok: false, error: 'sensitive', rules: sens.rules, preview: sens.preview };
    }
    let review = row.review;
    let reason;
    if (by !== 'ui' && applied.contentOrDataPatched && detectInjection(`${next.content}\n${next.data}`).hit) { review = 'pending'; reason = 'injection'; }
    return { ok: true, review, reason, stale: applied.contentChanged ? 0 : Number(row.stale) };
  }

  // 修改记忆（乐观锁 + 白名单）：只改 patch 中 !== undefined 的 content/keys/importance/valid_from/valid_to/data。返回 { ok:true, id, version, review, reason? } 或 { ok:false, error, ... }。
  function updateMemory(id, patch, expectedVersion, by, allowedIds = [], mode = undefined) {
    const origin = originOf(by);
    if (by === 'system' || by === 'import') return forbidden(`${by} 不能修改记忆`);
    const memId = toId(id);
    if (memId === null) return notFound();
    if (!isPlainObject(patch)) return invalid('patch 必须是普通对象');
    if (!Number.isInteger(expectedVersion)) return invalid('expectedVersion 必须是整数');
    const unknown = Object.keys(patch).filter((key) => patch[key] !== undefined && !PATCH_FIELDS.includes(key));
    if (unknown.length > 0) return invalid(`patch 不允许修改字段：${unknown.join(', ')}`);
    if (!PATCH_FIELDS.some((key) => patch[key] !== undefined)) return invalid('patch 没有可更新的字段');
    const row = readVisible(memId, mode);
    if (!row) return notFound('记忆不存在或当前不可见（待确认/已归档）');
    const perm = decideUpdate(by, row.kind, { pinned: Number(row.pinned) === 1 });
    if (!perm.ok) return perm;
    if (perm.whitelist && !whitelistHas(allowedIds, memId)) {
      safeLog(`[dsh-soul] 拒绝修改 #${memId} by=${by}：不在白名单`);
      return notInWhitelist();
    }
    if (Number(row.version) !== expectedVersion) return { ok: false, error: 'version_conflict', currentVersion: Number(row.version), message: `版本冲突：期望 ${expectedVersion}，当前 ${row.version}` };
    const applied = applyPatch(row, patch);
    if (!applied.ok) return applied;
    const next = applied.next;
    // F2：改 profile 的 keys 不能撞上同 scope 下已有的活跃 profile（唯一索引会抛 SQLITE 异常）。
    if (row.kind === 'profile' && next.keys !== row.keys) {
      const other = activeProfile(row.scope, next.keys, memId, row.mode);
      if (other !== null) return { ok: false, error: 'profile_exists', existingId: other, message: `修改该 profile 会与现有 profile #${other} 冲突` };
    }
    const policy = updatePolicy(row, applied, by);
    if (!policy.ok) return policy;
    const now = nowOf();
    const version = Number(row.version) + 1;
    const indexBody = tokenize(`${next.content} ${next.keys}`).indexBody;
    const normContent = normalizeForSearch(next.content);
    const retype = applied.retype || null;
    db.transaction(() => {
      db.prepare(`UPDATE memories SET kind = ?, scope = ?, content = ?, norm_content = ?, data = ?, index_body = ?, keys = ?, importance = ?, valid_from = ?,
          valid_to = ?, stale = ?, review = ?, updated_at = ?, version = ? WHERE id = ?`)
        .run(next.kind, next.scope, next.content, normContent, next.data, indexBody, next.keys, next.importance, next.valid_from, next.valid_to, policy.stale, policy.review, now, version, memId);
      writeHistory(memId, retype ? 'retype' : 'update', origin, now, retype || undefined);
    });
    return { ok: true, id: memId, version, review: policy.review, ...(retype ? { retype } : {}), ...(policy.reason ? { reason: policy.reason } : {}) };
  }

  // 归档（true）或恢复（false）：读整表（存档行也能被找回恢复）；待确认行不可见 → 归档（true）返回 not_found（不能把 pending 藏进归档）；
  // 已是目标状态 → { ok:true, id, archived, unchanged:true }（不写历史、不升版本）；恢复 profile 时若同 (scope, keys) 已有其它未归档 profile → profile_exists。
  function archiveMemory(id, archived, by, allowedIds = [], mode = undefined) {
    const origin = originOf(by);
    if (by === 'system' || by === 'import') return forbidden(`${by} 不能归档或恢复记忆`);
    if (typeof archived !== 'boolean') return invalid('archived 必须是布尔值');
    const memId = toId(id);
    if (memId === null) return notFound();
    const row = readRow(memId);
    if (!row) return notFound();
    if (mode !== undefined && row.mode !== mode) return notFound();
    const target = archived ? 1 : 0;
    if (target === 1 && Number(row.archived) === 0 && row.review !== 'auto' && row.review !== 'approved') return notFound();
    const perm = decideArchive(by, row.kind, { pinned: Number(row.pinned) === 1 });
    if (!perm.ok) return perm;
    if (perm.whitelist && !whitelistHas(allowedIds, memId)) {
      safeLog(`[dsh-soul] 拒绝归档/恢复 #${memId} by=${by}：不在白名单`);
      return notInWhitelist();
    }
    if (Number(row.archived) === target) return { ok: true, id: memId, archived, unchanged: true };
    if (row.kind === 'profile' && archived === false) {
      const other = activeProfile(row.scope, row.keys, memId, row.mode);
      if (other !== null) return { ok: false, error: 'profile_exists', existingId: other, message: `恢复该 profile 会与现有 profile #${other} 冲突` };
    }
    const now = nowOf();
    const version = Number(row.version) + 1;
    db.transaction(() => {
      db.prepare('UPDATE memories SET archived = ?, updated_at = ?, version = ? WHERE id = ?').run(target, now, version, memId);
      writeHistory(memId, archived ? 'archive' : 'restore', origin, now);
    });
    return { ok: true, id: memId, archived, version };
  }

  /** 固定/取消固定：只允许 ui；目标必须可见（不存在、待确认、已归档 → not_found）。写 op='update' 历史。 */
  function setPinned(id, pinned, by) {
    originOf(by);
    if (by !== 'ui') return forbidden('固定/取消固定只允许 ui');
    if (typeof pinned !== 'boolean') return invalid('pinned 必须是布尔值');
    const memId = toId(id);
    if (memId === null) return notFound();
    const row = readVisible(memId);
    if (!row) return notFound('记忆不存在或当前不可见（待确认/已归档）');
    const now = nowOf();
    const version = Number(row.version) + 1;
    db.transaction(() => {
      db.prepare('UPDATE memories SET pinned = ?, updated_at = ?, version = ? WHERE id = ?').run(pinned ? 1 : 0, now, version, memId);
      writeHistory(memId, 'update', originOf(by), now);
    });
    return { ok: true, id: memId, pinned, version };
  }

  /**
   * 彻底删除已归档记忆（仅 ui；物理删除，不可恢复）。
   * 仅允许 archived = 1 的条目；未归档、待确认、已拒绝等一律返回 { ok:false, error:'not_archived' }，不删除任何行。
   * 同一事务内：删除该条全部历史（memory_history）、把 jobs.episode_memory_id 关联置空，再删除 memories 行；
   * memories_fts 的外部内容索引由 memories 表的 memories_ad 触发器同步移除。任一步失败整体回滚。
   */
  function purgeArchivedMemory(id, by) {
    originOf(by);
    if (by !== 'ui') return forbidden('彻底删除已归档记忆只允许 ui');
    const memId = toId(id);
    if (memId === null) return notFound();
    const row = readRow(memId);
    if (!row) return notFound();
    if (Number(row.archived) !== 1) {
      return { ok: false, error: 'not_archived', message: '只能彻底删除已归档的记忆，请先归档后再试', archived: false };
    }
    let out;
    try {
      out = db.transaction(() => {
        const hist = db.prepare('DELETE FROM memory_history WHERE memory_id = ?').run(memId);
        const refs = db.prepare('UPDATE jobs SET episode_memory_id = NULL WHERE episode_memory_id = ?').run(memId);
        const del = db.prepare('DELETE FROM memories WHERE id = ? AND archived = 1').run(memId);
        if (Number(del && del.changes) !== 1) {
          return { ok: false, error: 'not_archived', message: '只能彻底删除已归档的记忆，请先归档后再试', archived: false };
        }
        return {
          ok: true, id: memId, purged: true, archived: true,
          historyDeleted: Number((hist && hist.changes) ?? 0),
          referencesCleared: Number((refs && refs.changes) ?? 0),
        };
      });
    } catch (error) {
      safeLog(`[dsh-soul] 彻底删除 #${memId} 失败：${error && error.message ? error.message : String(error)}`);
      return { ok: false, error: 'internal', message: `彻底删除失败，数据已回滚：${error && error.message ? error.message : String(error)}` };
    }
    return out;
  }

  // 恢复到历史版本（只允许 ui）：取 snapshot 整行，把 content/data/index_body/keys/importance/review/stale/archived/pinned/valid_from/valid_to
  // 写回当前 memories 行（id、scope、origin 等不变），version+1、updated_at=now，追加 op='restore_version'、changed_by='user' 的整行快照历史。
  function restoreVersion(historyId, by) {
    originOf(by);
    if (by !== 'ui') return forbidden('恢复历史版本只允许 ui');
    const hid = toId(historyId);
    if (hid === null) return notFound('历史记录不存在');
    const hist = db.prepare('SELECT * FROM memory_history WHERE id = ?').get(hid);
    if (!hist) return notFound('历史记录不存在');
    let snap;
    try { snap = JSON.parse(hist.snapshot); } catch { snap = null; }
    if (!isPlainObject(snap)) return invalid('历史快照不是合法 JSON 对象');
    const row = readRow(Number(hist.memory_id));
    if (!row) return notFound('目标记忆不存在');
    const archived = snap.archived ? 1 : 0;
    if (row.kind === 'profile' && archived === 0) {
      const other = activeProfile(row.scope, snap.keys, Number(row.id), row.mode);
      if (other !== null) return { ok: false, error: 'profile_exists', existingId: other, message: `恢复该画像会与现有画像 #${other} 冲突` };
    }
    const now = nowOf();
    const version = Number(row.version) + 1;
    db.transaction(() => {
      db.prepare(`UPDATE memories SET content = ?, norm_content = ?, data = ?, index_body = ?, keys = ?, importance = ?, review = ?, stale = ?,
          archived = ?, pinned = ?, valid_from = ?, valid_to = ?, updated_at = ?, version = ? WHERE id = ?`)
        .run(String(snap.content), normalizeForSearch(String(snap.content)), String(snap.data ?? '{}'), String(snap.index_body ?? ''), String(snap.keys ?? ''),
          Number(snap.importance), String(snap.review), snap.stale ? 1 : 0, archived, snap.pinned ? 1 : 0,
          snap.valid_from ?? null, snap.valid_to ?? null, now, version, Number(row.id));
      writeHistory(Number(row.id), 'restore_version', 'user', now);
    });
    return { ok: true, id: Number(row.id), version };
  }

  // 供 AI 读取路径使用：只返回可见记忆，可按 mode/scope 过滤（跨模式/跨 scope 统一 undefined，不泄漏是否存在）。
  function getVisibleMemory(id, opts = {}) {
    const memId = toId(id);
    if (memId === null) return undefined;
    const { mode, scope } = isPlainObject(opts) ? opts : {};
    const row = readVisible(memId, mode);
    if (!row) return undefined;
    if (scope !== undefined) {
      let wanted;
      try { wanted = normalizeScope(scope); } catch { return undefined; }
      if (row.scope !== wanted && row.scope !== 'global') return undefined;
    }
    return row;
  }

  /**
   * R1 旧数据打标归档：把 cutoff 之前仍活跃的会话摘要（历史 episode / 新 summary）以及显式点名的
   * 工作日志型 fact 归档为 work 模式（本库升级到 v3 后旧行默认 work）。逐条沿用 archiveMemory
   * 的权限与历史记录（op='archive'，origin='ui'），可经 restoreVersion/恢复接口还原；幂等。
   */
  function archiveLegacyWorkLogs({ cutoff, factIds = [] } = {}) {
    if (typeof cutoff !== 'string' || Number.isNaN(Date.parse(cutoff))) throw new TypeError('archiveLegacyWorkLogs: cutoff 必须是可解析的时间字符串');
    const factSet = new Set((Array.isArray(factIds) ? factIds : []).map(Number).filter(Number.isInteger));
    const rows = db.prepare("SELECT id, kind, created_at, review, origin, job_id FROM memories WHERE archived = 0 AND kind IN ('episode','summary','fact') ORDER BY id").all();
    const archived = [];
    const skipped = [];
    const exempted = [];
    for (const row of rows) {
      const isSummary = row.kind === 'episode' || row.kind === 'summary';
      let eligible;
      if (isSummary) {
        // F1 豁免：人工批准/拒绝过的、非模型提炼（llm）来源的、或没有关联提炼任务的摘要行，
        // 永远不自动归档——自动归档只清理「模型自动提炼且未被人工确认」的历史阶段摘要。
        if (row.review !== 'auto' || row.origin !== 'llm' || row.job_id === null || row.job_id === undefined) {
          exempted.push({ id: Number(row.id), review: String(row.review), origin: String(row.origin), jobId: row.job_id === undefined ? null : row.job_id });
          continue;
        }
        eligible = String(row.created_at) < cutoff;
      } else {
        eligible = factSet.has(Number(row.id));
      }
      if (!eligible) continue;
      const res = archiveMemory(row.id, true, 'ui');
      if (res && res.ok) archived.push(Number(row.id));
      else skipped.push({ id: Number(row.id), error: res && res.error ? res.error : 'unknown' });
    }
    return { cutoff, factIds: [...factSet], archived, skipped, exempted };
  }

  return { addMemory, updateMemory, archiveMemory, purgeArchivedMemory, setPinned, restoreVersion, listBlockedAudit, getMemoryRow, getVisibleMemory, archiveLegacyWorkLogs };
}
