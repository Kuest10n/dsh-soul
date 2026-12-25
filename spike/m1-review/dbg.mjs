import { openDatabase } from '../../lib/db.js';
import { createSoulStore } from '../../lib/store/index.js';
const db = openDatabase({ path: ':memory:', clock: () => new Date('2026-12-20T00:00:00.000Z') });
const store = createSoulStore({ db });
const r = store.addMemory({ kind: 'fact', content: 'Zephyr 协议在项目甲的端口是 9443。' }, 'ui');
const old = store.addMemory({ kind: 'fact', content: 'Zephyr 协议的旧端口规划是 8080，已废弃。', importance: 1 }, 'ui');
console.log('old', old);
console.log('row', db.prepare('SELECT id,review,archived,stale,scope,importance,updated_at FROM memories WHERE id=?').get(old.id));
console.log('fts', db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?").all('"zephyr"'));
db.prepare('UPDATE memories SET updated_at = ? WHERE id = ?').run('2026-01-01T00:00:00.000Z', old.id);
console.log('fts after update', db.prepare("SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?").all('"zephyr"'));
store.markStale('2026-12-20T00:00:00.000Z');
console.log('row after stale', db.prepare('SELECT id,review,archived,stale FROM memories WHERE id=?').get(old.id));
console.log('search', store.searchMemories('Zephyr 协议 旧端口规划', { limit: 20, now: '2026-12-20T00:00:00.000Z' }).map(x => [x.id, x.rel, x.injectEligible]));
console.log('search2', store.searchMemories('Zephyr 协议', { limit: 20, now: '2026-12-20T00:00:00.000Z' }).map(x => [x.id, x.rel, x.injectEligible]));

