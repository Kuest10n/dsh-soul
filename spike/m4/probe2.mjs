// M4 临时探针 2：raw 检索命中、归档与历史、profile 拒绝
import { openDatabase } from '../../lib/db.js';
import { Config } from '../../lib/config.js';
import { createSoulStore } from '../../lib/store/index.js';

const NOW = '2026-06-01T00:00:00.000Z';
const clock = () => new Date(NOW);
const db = openDatabase({ clock });
const store = createSoulStore({ db, config: Config, clock, log: () => {} });
const j = (x) => JSON.stringify(x);
const long = `星露谷是一座农场经营的休闲游戏。${'长'.repeat(2990)}`;
console.log('addRaw', j(store.addRawMessage({ sessionId: 's1', msgIndex: 1, role: 'user', text: long, createdAt: NOW })));
console.log('searchRaw 星露谷', j(store.searchRaw('星露谷', { limit: 5 })));
const full = store.getRawMessage(1);
console.log('getRawMessage', full && { id: full.id, session_id: full.session_id, msg_index: full.msg_index, role: full.role, created_at: full.created_at, textLen: full.text.length, keys: Object.keys(full) });
console.log('searchRaw empty', j(store.searchRaw('', { limit: 5 })));
console.log('addRaw dup?', j(store.addRawMessage({ sessionId: 's1', msgIndex: 1, role: 'user', text: long, createdAt: NOW })));
let r = store.addMemory({ kind: 'profile', content: '用户偏好简洁、重视隐私', keys: 'user', scope: 'global' }, 'tool');
console.log('profile tool with keys', j(r));
r = store.addMemory({ kind: 'profile', content: '用户偏好简洁、重视隐私', keys: 'user', scope: 'global' }, 'ui');
console.log('profile ui', j(r));
const pid = r.id;
r = store.addMemory({ kind: 'fact', content: '用户喜欢简洁的回答', scope: 'e:/proj/a' }, 'tool');
const fid = r.id;
r = store.archiveMemory(fid, true, 'tool', [fid]);
console.log('archive ok', j(r));
console.log('row archived', j(store.getMemoryRow(fid)));
console.log('history', j(db.prepare('SELECT id, memory_id, action, by, version FROM memory_history WHERE memory_id = ? ORDER BY id').all(fid)));
r = store.archiveMemory(fid, true, 'tool', [fid]);
console.log('archive again', j(r));
r = store.updateMemory(pid, { content: '改画像' }, 1, 'tool', [pid]);
console.log('update profile', j(r));
// stale mark
console.log('markStale?', typeof store.markStale, typeof store.recordAccess);
// strict config
const strictConfig = { ...Config, capture: { ...Config.capture, strictReview: true } };
const store2 = createSoulStore({ db: openDatabase({ clock }), config: strictConfig, clock, log: () => {} });
console.log('strict add fact', j(store2.addMemory({ kind: 'fact', content: '严格模式事实', scope: 'global' }, 'tool')));
console.log('strict add import', j(store2.addMemory({ kind: 'fact', content: '导入事实', scope: 'global' }, 'import')));
console.log('normalizeScope e:/proj/a', (await import('../../lib/scope.js')).normalizeScope('e:/proj/a'));
console.log('normalizeScope g:/x', (await import('../../lib/scope.js')).normalizeScope('g:/other'));
console.log('addMemory scope e:/proj/a via store', j(store.getMemoryRow(fid).scope));
