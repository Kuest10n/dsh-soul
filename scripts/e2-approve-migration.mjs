#!/usr/bin/env node
// E2 迁移批准：把 R1 迁移产出的 review='auto' 行改成 'approved'，并写 op='approve' 历史
// （changed_by='user'，说明「R1 迁移，负责人批准 2026-12-27」）。不改 archived 状态，不动其他字段语义。
//
// 用法：
//   node scripts/e2-approve-migration.mjs             # dry-run：只列受影响的 id
//   node scripts/e2-approve-migration.mjs --execute    # 备份 + 迁移 + 执行
// 选项：--db <path> 指定库文件（默认 $DSH_HOME/state/dsh-soul/soul.db 或 ~/.dsh/state/dsh-soul/soul.db）
// 退出码：0 正常；1 参数/执行错误。
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDatabase, backupDatabaseFile, nowIso } from '../lib/db.js';

const IDS = Object.freeze([39, 44, 48, 49, 69, 70, 71, 73, 74, 75, 76, 78, 79, 80, 82, 92]);
const NOTE = 'R1 迁移，负责人批准 2026-12-27';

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

const placeholders = IDS.map(() => '?').join(',');
const listSql = `SELECT id, kind, scope, review, archived, version, updated_at FROM memories WHERE id IN (${placeholders}) ORDER BY id`;

function rowsOf(conn) {
  return conn.prepare(listSql).all(...IDS).map((r) => ({ ...r }));
}

function printRows(rows) {
  const pad = (v, n) => String(v ?? '').padEnd(n);
  console.log(pad('id', 5) + pad('kind', 11) + pad('review', 10) + pad('archived', 9) + pad('ver', 5) + 'updated_at');
  for (const r of rows) console.log(pad(r.id, 5) + pad(r.kind, 11) + pad(r.review, 10) + pad(r.archived, 9) + pad(r.version, 5) + String(r.updated_at));
}

if (!args.execute) {
  const ro = new DatabaseSync(dbPath, { readOnly: true });
  let rows;
  try { rows = rowsOf(ro); } finally { ro.close(); }
  const affected = rows.filter((r) => r.review === 'auto');
  console.log(`[dry-run] 库：${dbPath}`);
  console.log(`[dry-run] 清单 ${IDS.length} 个 id，命中行 ${rows.length} 条，其中 review='auto' 需改 approved 的 ${affected.length} 条：`);
  printRows(rows);
  console.log(`[dry-run] 将改动的 id：${affected.map((r) => r.id).join(' ') || '（无）'}`);
  console.log(`[dry-run] 不改 archived；将写 memory_history op='approve'、changed_by='user'、说明「${NOTE}」`);
  process.exit(0);
}

// 执行：先物理备份，再打开（openDatabase 会把库迁到 SCHEMA_VERSION，含 v5 的 op='approve' CHECK）
const stamp = nowIso(new Date()).replace(/[:.]/g, '-');
const backupPath = `${dbPath}.e2-${stamp}.bak`;
backupDatabaseFile(dbPath, backupPath);
console.log(`备份：${backupPath}`);

const db = openDatabase({ path: dbPath });
try {
  const before = rowsOf(db);
  const targets = before.filter((r) => r.review === 'auto');
  const archivedTargets = targets.filter((r) => Number(r.archived) === 1);
  console.log(`待批准 ${targets.length} 条（其中已归档 ${archivedTargets.length} 条：只改 review，archived 保持 1）`);

  const at = nowIso(new Date());
  const done = [];
  db.transaction(() => {
    for (const row of targets) {
      const cur = db.prepare('SELECT * FROM memories WHERE id = ?').get(row.id);
      if (!cur || cur.review !== 'auto') continue;
      const version = Number(cur.version) + 1;
      db.prepare('UPDATE memories SET review = ?, updated_at = ?, version = ? WHERE id = ?').run('approved', at, version, row.id);
      const after = db.prepare('SELECT * FROM memories WHERE id = ?').get(row.id);
      const snapshot = { ...after, review_from: 'auto', note: NOTE };
      db.prepare('INSERT INTO memory_history (memory_id, op, snapshot, changed_by, changed_at) VALUES (?, ?, ?, ?, ?)')
        .run(row.id, 'approve', JSON.stringify(snapshot), 'user', at);
      done.push(Number(row.id));
    }
  });

  console.log(`已批准 ${done.length} 条：#${done.join(' #')}`);

  const dist = db.prepare("SELECT review, count(*) AS n FROM memories WHERE kind = 'rule' GROUP BY review ORDER BY review").all()
    .map((r) => `${r.review}=${r.n}`).join('  ');
  console.log(`rule 按 review 分布：${dist}`);
  const epActive = db.prepare("SELECT count(*) AS n FROM memories WHERE kind = 'episode' AND archived = 0").get().n;
  const epPending = db.prepare("SELECT count(*) AS n FROM memories WHERE kind = 'episode' AND review = 'pending' AND archived = 0").get().n;
  const sumActive = db.prepare("SELECT count(*) AS n FROM memories WHERE kind = 'summary' AND archived = 0").get().n;
  console.log(`episode 活跃 ${epActive} 条（其中待确认 ${epPending} 条）；summary 活跃 ${sumActive} 条`);
  const hist = db.prepare("SELECT op, count(*) AS n FROM memory_history WHERE op IN ('approve') GROUP BY op").all().map((r) => `${r.op}=${r.n}`).join('  ');
  console.log(`memory_history：${hist || '（无）'}；user_version=${db.prepare('PRAGMA user_version').get().user_version}`);
} finally {
  db.close();
}
