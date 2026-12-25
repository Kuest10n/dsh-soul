// dsh-soul 去重与纠正判定（§3.7）：只读查询 + 纯函数，不做任何写入。
import { Config } from '../config.js';
import { queryTokens, tokenize, dice } from '../normalize.js';
import { normalizeForExact, sameNumbers, sameNegations } from './checks.js';

function tokenSet(text) {
  return new Set(tokenize(text).tokens);
}

/**
 * 用新内容自身的查询词元做 FTS 召回，在「当前 mode + 当前 scope + global」的可见记忆里取最相似的 limit 条。
 * 模式隔离（§3.3）：work 与 role 的记忆互不参与去重，避免跨模式把正常内容判成重复。
 * 排序：Dice 相似度（tokenize 词元集合）降序，同分按 id 升序；sim 即 classifyDedup 的 similarity。
 * @returns {{id:number, content:string, sim:number}[]}；queryTokens 为空时返回 []。
 */
export function findDedupCandidates(db, content, scope = 'global', limit = 5, mode = 'work') {
  const tokens = queryTokens(content);
  const cap = Number.isInteger(limit) && limit >= 0 ? limit : 5;
  if (tokens.length === 0 || cap === 0) return [];
  const match = tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(' OR ');
  const rows = db.prepare(
    `SELECT m.id AS id, m.content AS content
       FROM memories_fts f JOIN visible_memories m ON m.id = f.rowid
      WHERE memories_fts MATCH ? AND m.mode = ? AND (m.scope = ? OR m.scope = 'global')`,
  ).all(match, mode, scope);
  const mine = tokenSet(content);
  const scored = rows.map((row) => ({
    id: Number(row.id), content: row.content, sim: dice(mine, tokenSet(row.content)),
  }));
  scored.sort((a, b) => b.sim - a.sim || a.id - b.id);
  return scored.slice(0, cap);
}

/**
 * 判定新内容与一条已有内容的去重关系（纯函数，阈值为 config.dedup）。
 * @returns {{decision:'drop'|'new'|'pending', reason:'exact'|'none'|'duplicate'|'correction', similarity:number}}
 * 规则：normalizeForExact 相同 → drop/exact；Dice < reviewThreshold → new/none；
 * 数字集合不同或否定词出现情况不同 → pending/correction；Dice ≥ duplicateThreshold → pending/duplicate；否则 new/none。
 */
export function classifyDedup(content, existingContent, thresholds = Config.dedup) {
  const similarity = dice(tokenSet(content), tokenSet(existingContent));
  if (normalizeForExact(content) === normalizeForExact(existingContent)) {
    return { decision: 'drop', reason: 'exact', similarity };
  }
  const { reviewThreshold, duplicateThreshold } = thresholds;
  if (similarity < reviewThreshold) return { decision: 'new', reason: 'none', similarity };
  if (!sameNumbers(content, existingContent) || !sameNegations(content, existingContent)) {
    return { decision: 'pending', reason: 'correction', similarity };
  }
  if (similarity >= duplicateThreshold) return { decision: 'pending', reason: 'duplicate', similarity };
  return { decision: 'new', reason: 'none', similarity };
}
