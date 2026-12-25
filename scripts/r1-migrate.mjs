#!/usr/bin/env node
/*
 * R1 一次性数据迁移：先对当前正式库做只读快照（VACUUM INTO），再打开库执行 v2→v3 模式迁移，
 * 最后把 cutoff 之前的历史进展摘要（episode）与点名的进展日志型 fact 归档。SQL 只经 lib/db.js
 * 与 lib/store 执行；本脚本仅负责参数与编排。用法：
 *   node scripts/r1-migrate.mjs --backup <新备份文件> --cutoff <ISO时间> [--fact-ids 14,45]
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { backupDatabaseFile, openDatabase } from '../lib/db.js';
import { loadConfig, resolveDbPath } from '../lib/config.js';
import { createSoulStore } from '../lib/store/index.js';

function arg(name, fallback = undefined) {
  const i = process.argv.indexOf('--' + name);
  if (i === -1) return fallback;
  const value = process.argv[i + 1];
  return value === undefined || value.startsWith('--') ? fallback : value;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const backup = arg('backup');
  const cutoff = arg('cutoff');
  const factIds = String(arg('fact-ids', '')).split(',').map((s) => s.trim()).filter(Boolean).map(Number);
  if (!backup || !cutoff) {
    console.error('用法: node scripts/r1-migrate.mjs --backup <新备份文件> --cutoff <ISO时间> [--fact-ids 14,45]');
    process.exit(2);
  }
  const config = loadConfig({});
  const dbPath = resolveDbPath(config, process.env);
  if (!existsSync(dbPath)) {
    console.error(`数据库不存在：${dbPath}`);
    process.exit(1);
  }
  if (!existsSync(backup)) backupDatabaseFile(dbPath, backup);
  const db = openDatabase({ path: dbPath });
  try {
    const store = createSoulStore({ db, config });
    const result = store.archiveLegacyWorkLogs({ cutoff, factIds });
    console.log(JSON.stringify({ dbPath, backup, ...result }, null, 2));
  } finally {
    db.close();
  }
}
