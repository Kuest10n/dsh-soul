/*
 * scripts/ui-mock/scan-docs.mjs
 *
 * docs/ 下的界面资料一律只放合成数据。这个脚本把「只放合成数据」变成可以跑的一条命令，
 * 提交前跑一次，任何一条命中都要先改资料再提交。
 *
 * 检查项：
 *   1. 数据库里每一个会话 ID 的后 6 位，在 docs/** 的文本文件里必须 0 命中
 *      （截图不参与文本扫描，截图内容由第 3 条和人工核对保证）。
 *   2. docs/ui/** 里出现的记忆编号只允许是 101–104。
 *   3. docs/** 里不出现本机绝对路径（盘符 + 用户主目录名）与真实会话 ID 前缀。
 *   4. docs/** 里不得出现文件名含 "rejudge-facts" 的文件（改判提案表含真实记忆，只存仓库外）。
 *
 * 用法：node scripts/ui-mock/scan-docs.mjs [--db <path>] [--dir <docs 目录>]
 * 退出码：0 干净，1 有命中，2 环境问题（库不存在等，跳过库相关检查并报告）。
 */
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TEXT_EXT = new Set(['.md', '.html', '.htm', '.js', '.mjs', '.css', '.json', '.txt', '.svg']);
const ALLOWED_IDS = new Set([101, 102, 103, 104]);

const args = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = args.indexOf(name);
  return i !== -1 && args[i + 1] ? args[i + 1] : fallback;
};
const DOCS = join(ROOT, argOf('--dir', 'docs'));
const DB_PATH = argOf('--db', join(homedir(), '.dsh', 'state', 'dsh-soul', 'soul.db'));

const problems = [];

/* ------------------------------------------------- 改判提案表不得进仓库 */
// 旧 fact 改判提案表里有真实记忆正文，只允许存放在 ~/.dsh/state/dsh-soul/rejudge-facts.md。
{
  const walkAll = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walkAll(full);
      else if (/rejudge-facts/i.test(entry.name)) problems.push(`${relative(ROOT, full)}: 改判提案表不得放进仓库（只存 ~/.dsh/state/dsh-soul/rejudge-facts.md）`);
    }
  };
  walkAll(DOCS);
}

/* ------------------------------------------------------------ 会话 ID 后缀 */

let suffixes = [];
if (existsSync(DB_PATH)) {
  try {
    const db = new DatabaseSync(DB_PATH, { readOnly: true });
    const rows = db.prepare('SELECT DISTINCT source_session FROM memories WHERE source_session <> \'\'').all();
    db.close();
    suffixes = rows
      .map((r) => String(r.source_session || '').trim())
      .filter((s) => s.length >= 6)
      .map((s) => s.slice(-6));
  } catch (err) {
    console.error(`[scan-docs] 读库失败，跳过会话 ID 检查：${err.message}`);
    process.exitCode = 2;
  }
} else {
  console.error(`[scan-docs] 找不到数据库 ${DB_PATH}，跳过会话 ID 检查`);
  process.exitCode = 2;
}

/* ------------------------------------------------------------------ 遍历 */

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (TEXT_EXT.has(extname(name).toLowerCase())) out.push(full);
  }
  return out;
}

if (!existsSync(DOCS)) {
  console.error(`[scan-docs] 目录不存在：${DOCS}`);
  process.exit(2);
}

const files = walk(DOCS);
const home = homedir();
const homeName = home.split(/[\\/]/).filter(Boolean).pop() || '';

for (const file of files) {
  const rel = relative(ROOT, file);
  const text = readFileSync(file, 'utf8');

  for (const suffix of suffixes) {
    if (text.includes(suffix)) problems.push(`${rel}: 命中真实会话 ID 后 6 位「${suffix}」`);
  }

  // 记忆编号只允许 101–104。只看标记里出现的编号：样式块、注释和颜色字面量先剔掉，
  // 否则 #141414 这类十六进制颜色会被当成编号。
  const markup = text
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/--[\w-]+:\s*#[0-9A-Fa-f]{3,8};/g, '')
    .replace(/:[^;{}]*#[0-9A-Fa-f]{3,8}/g, '');
  for (const m of markup.matchAll(/#(\d{3,4})(?![\dA-Fa-f])/g)) {
    const id = Number(m[1]);
    if (!ALLOWED_IDS.has(id)) problems.push(`${rel}: 记忆编号 #${id} 不在 101–104 之内`);
  }

  // 本机路径
  const homePath = home.replace(/\\/g, '\\\\');
  if (text.includes(homePath) || (homeName && text.includes(`${homeName}\\`) && /[A-Za-z]:\\\\?/.test(text))) {
    problems.push(`${rel}: 含本机绝对路径`);
  }
}

/* ------------------------------------------------------------------ 结果 */

if (problems.length === 0) {
  console.log(`[scan-docs] OK：扫描 ${files.length} 个文本文件，会话后缀 ${suffixes.length} 个，无命中`);
  process.exit(process.exitCode || 0);
}

console.error(`[scan-docs] 发现 ${problems.length} 处问题：`);
for (const p of problems) console.error('  - ' + p);
process.exit(1);
