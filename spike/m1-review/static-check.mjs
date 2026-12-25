// 静态检查：M1 范围内所有 import 只能是 node: 内置或相对路径；SQL 只出现在 lib/db.js 与 lib/store/*.js
import fs from 'node:fs';
const files = ['index.js', ...fs.readdirSync('lib').filter((f) => f.endsWith('.js')).map((f) => 'lib/' + f), ...fs.readdirSync('lib/store').filter((f) => f.endsWith('.js')).map((f) => 'lib/store/' + f)];
const ext = [];
const sqlOutside = [];
for (const f of files) {
  const t = fs.readFileSync(f, 'utf8');
  for (const m of t.matchAll(/from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]/g)) {
    const s = m[1] || m[2];
    if (!s.startsWith('.') && !s.startsWith('node:')) ext.push(f + ' -> ' + s);
  }
  if (!f.startsWith('lib/store/') && f !== 'lib/db.js' && /\.prepare\(|\.exec\(|\.run\(/.test(t)) sqlOutside.push(f);
  if (/DatabaseSync|node:sqlite/.test(t) && f !== 'lib/db.js') sqlOutside.push(f + ' (sqlite)');
}
console.log('files scanned:', files.length);
console.log('external (non node:/relative) imports:', ext.length ? ext.join(' | ') : 'NONE');
console.log('SQL/sqlite outside lib/db.js + lib/store:', sqlOutside.length ? sqlOutside.join(' | ') : 'NONE');
// 编码：UTF-8 无 BOM、无替换字符
const bad = [];
for (const f of [...files, ...fs.readdirSync('docs').map((x) => 'docs/' + x), ...fs.readdirSync('test').filter((x) => x.endsWith('.js')).map((x) => 'test/' + x)]) {
  if (!/\.(js|md|json|yml)$/.test(f)) continue;
  const buf = fs.readFileSync(f);
  if (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) bad.push(f + ' (BOM)');
  const s = buf.toString('utf8');
  if (s.includes('\uFFFD')) bad.push(f + ' (U+FFFD)');
}
console.log('encoding issues:', bad.length ? bad.join(' | ') : 'NONE');
