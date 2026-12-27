#!/usr/bin/env node
// F2 旧类型收尾：
//   A. kind='episode' 且 archived=0 且 review IN ('auto','approved') → kind='summary'，
//      review / archived / scope / 正文全部不变，历史记 op='retype'（说明「episode → summary，旧类型收尾 2026-12-27」）。
//   B. kind='episode' 且 review='pending'（#120 #121 #122）→ review='rejected'，历史记 op='reject'，
//      changed_by='user'，说明「旧类型阶段摘要，负责人拒绝 2026-12-27」。
//
// 用法：
//   node scripts/f2-episode-retire.mjs            # dry-run
//   node scripts/f2-episode-retire.mjs --execute   # 备份 + 迁移 + 执行
// 选项：--db <path>
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, backupDatabaseFile, nowIso } from '../lib/db.js';

const RETYPE_NOTE = 'episode → summary，旧类型收尾 2026-12-27';
const REJECT_NOTE = '旧类型阶段摘要，负责人拒绝 2026-12-27';

function parseArgs(argv) {
  const out = { execute: false, db: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--execute') out.execute = true;
    else if (a === '--dry-run') out.execute = false;
    else if (a === '--db') { out.db = argv[i + 1] ?? null; i += 1; }
    else if (a.startsWith('--db=')) out.db = a.slice('--db='.length);
    else { console.error(`未知参数：${a}`); process.exit(1); }
  }
  return out;
}

function defaultDbPath() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh');
  return join(home, 'state', 'dsh-soul', 'soul.db');
}

const args = parseArgs(process.argv.slice(2));
const dbPath = args.db ?? defaultDbPath();
if (!existsSync(dbPath)) { console.error(`库文件不存在：${dbPath}`); process.exit(1); }

const RETYPE_SQL = "SELECT id, scope, review, archived, job_id, source_session, created_at, substr(content, 1, 40) AS head FROM memories WHERE kind = 'episode' AND archived = 0 AND review IN ('auto','approved') ORDER BY id";
const REJECT_SQL = "SELECT id, scope, review, archived, job_id, source_session, created_at, substr(content, 1, 40) AS head FROM memories WHERE kind = 'episode' AND review = 'pending' AND archived = 0 ORDER BY id";

const show = (rows) => {
  const pad = (v, n) => String(v ?? '').padEnd(n);
  console.log(pad('id', 5) + pad('scope', 34) + pad('review', 10) + pad('arch', 5) + pad('job', 5) + pad('session', 20) + pad('created_at', 26) + 'content');
  for (const r of rows) console.log(pad(r.id, 5) + pad(r.scope, 34) + pad(r.review, 10) + pad(r.archived, 5) + pad(r.job_id ?? '', 5) + pad(String(r.source_session ?? '').slice(0, 18), 20) + pad(r.created_at, 26) + String(r.head));
};

if (!args.execute) {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  let retype; let reject;
  try {
    retype = ro.prepare(RETYPE_SQL).all().map((r) => ({ ...r }));
    reject = ro.prepare(REJECT_SQL).all().map((r) => ({ ...r }));
  } finally { ro.close(); }
  console.log(`[dry-run] 库：${dbPath}`);
  console.log(`[dry-run] A 组 kind=episode 且 archived=0 且 review IN (auto,approved)：${retype.length} 条 → 改 kind=summary（review/archived/scope/正文不变，历史 op=retype、说明「${RETYPE_NOTE}」）`);
  show(retype);
  console.log(`[dry-run] B 组 kind=episode 且 review=pending：${reject.length} 条 → review=rejected（历史 op=reject、changed_by=user、说明「${REJECT_NOTE}」）`);
  show(reject);
  const after = retype.length + reject.length;
  console.log(`[dry-run] 合计处理 ${after} 条；执行后 kind=episode 的活跃行应为 0`);
  process.exit(0);
}

const stamp = nowIso(new Date()).replace(/[:.]/g, '-');
const backupPath = `${dbPath}.f2-${stamp}.bak`;
backupDatabaseFile(dbPath, backupPath);
console.log(`备份：${backupPath}`);

const db = openDatabase({ path: dbPath });
try {
  const at = nowIso(new Date());
  const retyped = [];
  const rejected = [];
  db.transaction(() => {
    for (const row of db.prepare(RETYPE_SQL).all()) {
      const cur = db.prepare('SELECT * FROM memories WHERE id = ?').get(row.id);
      if (!cur || cur.kind !== 'episode') continue;
      const version = Number(cur.version) + 1;
      db.prepare("UPDATE memories SET kind = 'summary', updated_at = ?, version = ? WHERE id = ?").run(at, version, row.id);
      const after = db.prepare('SELECT * FROM memories WHERE id = ?').get(row.id);
      const snapshot = { ...after, retype: { from: 'episode', to: 'summary' }, note: RETYPE_NOTE };
      db.prepare('INSERT INTO memory_history (memory_id, op, snapshot, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)')
        .run(row.id, 'retype', JSON.stringify(snapshot), 'user', at);
      retyped.push(Number(row.id));
    }
    for (const row of db.prepare(REJECT_SQL).all()) {
      const cur = db.prepare('SELECT * FROM memories WHERE id = ?').get(row.id);
      if (!cur || cur.review !== 'pending') continue;
      const version = Number(cur.version) + 1;
      db.prepare("UPDATE memories SET review = 'rejected', updated_at = ?, version = ? WHERE id = ?").run(at, version, row.id);
      const after = db.prepare('SELECT * FROM memories WHERE id = ?').get(row.id);
      const snapshot = { ...after, review_from: 'pending', note: REJECT_NOTE };
      db.prepare('INSERT INTO memory_history (memory_id, op, snapshot, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)')
        .run(row.id, 'reject', JSON.stringify(snapshot), 'user', at);
      rejected.push(Number(row.id));
    }
  });
  console.log(`已 retype ${retyped.length} 条：#${retyped.join(' #')}`);
  console.log(`已 reject ${rejected.length} 条：#${rejected.join(' #')}`);
  const stat = (sql) => db.prepare(sql).all().map((r) => `${r.k}=${r.n}`).join('  ');
  console.log(`kind 分布（活跃）：${stat("SELECT kind AS k, count(*) AS n FROM memories WHERE archived = 0 GROUP BY kind ORDER BY kind")}`);
  console.log(`episode 活跃：${db.prepare("SELECT count(*) AS n FROM memories WHERE kind = 'episode' AND archived = 0").get().n}`);
  console.log(`summary 活跃：${db.prepare("SELECT count(*) AS n FROM memories WHERE kind = 'summary' AND archived = 0").get().n}`);
  console.log(`history 新 op：${stat("SELECT op AS k, count(*) AS n FROM memory_history WHERE op IN ('retype','reject') GROUP BY op")}`);
  console.log(`user_version=${db.prepare('PRAGMA user_version').get().user_version}`);
} finally {
  db.close();
}
