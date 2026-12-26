import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(p, 'utf8');

test('docs: README 动作映射表覆盖旧面板动作，且不再承诺服务端没有的动作', () => {
  const readme = read('README.md');
  const start = readme.indexOf('## 管理页动作映射（面板 v4）');
  assert.ok(start > 0, 'README 里有动作映射表');
  const table = readme.slice(start, readme.indexOf('\n## ', start + 5));
  const rows = table.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| 旧面板动作') && !l.startsWith('| ---'));
  assert.ok(rows.length >= 20, '映射表至少 20 行，实际 ' + rows.length);
  // 服务端没有的动作只允许以「服务端无此动作」的形态出现，且不在客户端源码里被引用
  const client = read('lib/client/app.js');
  for (const name of ['清理过期待确认', '重建索引', '清空所有记忆', 'purgeAll', 'rebuildIndex']) {
    assert.ok(!client.includes(name), '客户端不应引用已移除的动作：' + name);
  }
  assert.ok(table.includes('服务端无此动作'), '表里明确标注了被删除的动作');
  // 维护区四组都在
  for (const label of ['导出备份', '导入备份', '过时与衰减', '原话维护', '危险操作']) {
    assert.ok(table.includes(label), '映射表提到维护区「' + label + '」');
  }
});

test('docs: 客户端类型列表等于服务端可新建白名单，且是服务端类型白名单的子集', () => {
  const api = read('lib/client/api.js');
  const admin = read('lib/admin.js');
  const pick = (src, re) => re.exec(src)[1].match(/'([a-z_]+)'/g).map((x) => x.slice(1, -1));
  const clientList = pick(api, /var MEMORY_KINDS = \[([^\]]*)\]/);
  const serverList = pick(admin, /export const ADMIN_KINDS = Object\.freeze\(\[([^\]]*)\]\)/);
  const kinds = read('lib/memory-kinds.js');
  const creatable = pick(kinds, /export const MEMORY_WRITE_KINDS = Object\.freeze\(\[([^\]]*)\]\)/);
  // 客户端只暴露五个新类型；服务端可新建白名单与它一致
  assert.deepEqual(clientList, ['rule', 'preference', 'lore', 'lesson', 'summary']);
  assert.deepEqual(creatable, clientList);
  for (const k of clientList) assert.ok(serverList.includes(k), '客户端类型在服务端白名单里：' + k);
  // 旧键仍可读（分类栏只在有行时显示），但都不在可新建列表里
  for (const k of ['fact', 'profile']) {
    assert.ok(serverList.includes(k), '旧键仍可读：' + k);
    assert.ok(!clientList.includes(k), '旧键不可新建：' + k);
  }
  // 分类栏 tab = 五新 + 三个旧键 + raw/pending/blocked；旧键由 visibleTabs 按计数隐藏
  const legacyTabs = pick(api, /var MEMORY_TABS = MEMORY_KINDS\.concat\(\[([^\]]*)\]\)/);
  assert.deepEqual(legacyTabs, ['fact', 'profile']);
  assert.ok(api.includes('LEGACY_TABS'), '客户端把旧键列进了 LEGACY_TABS');
});
