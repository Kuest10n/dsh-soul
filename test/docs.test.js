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

test('docs: 客户端类型列表是服务端白名单的子集，新增类型只在服务端先行', () => {
  const api = read('lib/client/api.js');
  const admin = read('lib/admin.js');
  const clientList = /var MEMORY_KINDS = \[([^\]]*)\]/.exec(api)[1].match(/'([a-z_]+)'/g).map((s) => s.slice(1, -1));
  const serverList = /export const ADMIN_KINDS = Object\.freeze\(\[([^\]]*)\]\)/.exec(admin)[1].match(/'([a-z_]+)'/g).map((s) => s.slice(1, -1));
  for (const k of clientList) assert.ok(serverList.includes(k), '客户端类型在服务端白名单里：' + k);
  // 新四类已在服务端白名单，客户端迁移完成前不应出现在客户端列表里
  for (const k of ['rule', 'preference', 'lesson', 'summary']) {
    assert.ok(serverList.includes(k), '服务端白名单含 ' + k);
    assert.ok(!clientList.includes(k), '客户端尚未暴露 ' + k + '（留待类型迁移提交）');
  }
  assert.ok(!serverList.includes('episode') === false, 'episode 仍在服务端白名单里（迁移前兼容）');
});
