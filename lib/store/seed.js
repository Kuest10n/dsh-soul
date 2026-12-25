// dsh-soul 测试/基准专用种子助手：批量插入「可见」记忆，绕过 dedup/checks，仅供 test/bench 使用。
// 不进入插件运行时 index.js 的公共 API（lead 合并 attach 时不要挂它；测试可直接 import 本文件）。
import { nowIso } from '../db.js';
import { tokenize } from '../normalize.js';

const KINDS = new Set(['profile', 'lore', 'fact', 'episode', 'rule', 'preference', 'lesson', 'summary']);

function dbOf(store) {
  const db = store?.db;
  if (!db || typeof db.prepare !== 'function' || typeof db.transaction !== 'function') {
    throw new TypeError('seedVisibleMemories: store.db 不存在');
  }
  return db;
}

/**
 * 直接 SQL 批量写入 memories（review 默认 'auto'，archived=0），正确计算 index_body（tokenize(content).indexBody），
 * FTS 由 memories_ai 触发器自动维护（不手写 FTS）。单事务。
 * records: [{kind='fact', content, scope='global', keys='', data={}（对象或 JSON 字符串）, importance=3,
 *            pinned=0, stale=0, review='auto'(auto|approved), origin='user', valid_from, valid_to,
 *            created_at, updated_at, last_accessed_at, access_count=0, version=1, source_session='', job_id=null}]
 * opts.now：未给 created_at/updated_at 时使用（缺省 store.clock / db.now()）。
 * 返回 {ok:true, inserted:n, ids:[...]}。
 */
export function seedVisibleMemories(store, records, opts = {}) {
  const db = dbOf(store);
  if (!Array.isArray(records)) throw new TypeError('seedVisibleMemories: records 必须是数组');
  const now = opts && opts.now !== undefined ? nowIso(opts.now) : (store.clock !== undefined ? nowIso(store.clock) : db.now());
  const stmt = db.prepare(`INSERT INTO memories (kind, scope, content, data, index_body, keys, importance, origin, review, stale, archived, pinned, valid_from, valid_to, source_session, job_id, created_at, updated_at, last_accessed_at, access_count, version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const ids = db.transaction(() => {
    const out = [];
    for (const rec of records) {
      const kind = rec.kind ?? 'fact';
      if (!KINDS.has(kind)) throw new TypeError(`seedVisibleMemories: kind 非法: ${String(kind)}`);
      const review = rec.review ?? 'auto';
      // 测试需要构造 pending/rejected 行验证可见性过滤；archived 固定 0（测试可再 UPDATE 归档）。
      if (!['auto', 'approved', 'pending', 'rejected'].includes(review)) throw new TypeError('seedVisibleMemories: review 只能是 auto/approved/pending/rejected');
      const content = String(rec.content ?? '');
      if (content.length === 0) throw new TypeError('seedVisibleMemories: content 不能为空');
      const data = rec.data === undefined ? '{}' : (typeof rec.data === 'string' ? rec.data : JSON.stringify(rec.data));
      const indexBody = rec.indexBody !== undefined ? rec.indexBody : tokenize(content).indexBody;
      const info = stmt.run(
        kind, rec.scope ?? 'global', content, data, indexBody, rec.keys ?? '', rec.importance ?? 3, rec.origin ?? 'user', review,
        rec.stale ?? 0, rec.pinned ?? 0, rec.valid_from ?? null, rec.valid_to ?? null, rec.source_session ?? '', rec.job_id ?? null,
        rec.created_at ?? now, rec.updated_at ?? rec.created_at ?? now, rec.last_accessed_at ?? null, rec.access_count ?? 0, rec.version ?? 1,
      );
      out.push(Number(info.lastInsertRowid));
    }
    return out;
  });
  return { ok: true, inserted: ids.length, ids };
}

export default seedVisibleMemories;
