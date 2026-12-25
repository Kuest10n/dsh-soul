// dsh-soul 工作区作用域规范化（计划书 §4.9）。
// scope 形态：'global' 或 'project:' + 规范化绝对路径。
import { resolve } from 'node:path';

/**
 * 规范化工作区路径为 scope。
 * 规则：无/空/纯空白 → 'global'；其余解析为绝对路径（相对路径按当前工作目录补全）、
 * 反斜杠转正斜杠、去尾斜杠（盘符根与 '/' 等根路径保留一个尾斜杠）、
 * Windows（platform === 'win32'，默认取 process.platform）整体转小写，其他平台保留大小写。
 * 第二参数仅用于测试覆盖大小写分支；路径解析仍遵循宿主 node:path 语义。
 */
export function normalizeScope(input, platform = process.platform) {
  if (input === undefined || input === null) return 'global';
  if (typeof input !== 'string') throw new TypeError('normalizeScope: 工作区路径必须是字符串');
  const trimmed = input.trim();
  if (trimmed === '') return 'global';
  if (trimmed === 'global') return 'global'; // 已规范化的全局 scope 原样返回（避免被当成相对路径）
  // 幂等：已带 `project:` 前缀的 scope 先剥离前缀，再规范化路径部分（F1）。
  let raw = trimmed;
  if (/^project:/iu.test(raw)) {
    raw = raw.slice('project:'.length).trim();
    if (raw === '') throw new TypeError('normalizeScope: project: 后缺少路径');
  }
  let abs = resolve(raw).replace(/\\/g, '/');
  abs = abs.replace(/\/+$/u, '');
  if (abs === '') abs = '/';
  if (/^[A-Za-z]:$/u.test(abs)) abs += '/'; // 'E:/' 去尾斜杠后保留根斜杠
  if (platform === 'win32') abs = abs.toLowerCase();
  return `project:${abs}`;
}

/** 是否为全局作用域。 */
export function isGlobal(scope) {
  return scope === 'global';
}

/** 作用域匹配：任一方为 global 即匹配，否则要求规范化字符串全等。入参应为已规范化的 scope。 */
export function scopeMatches(a, b) {
  if (isGlobal(a) || isGlobal(b)) return true;
  return a === b;
}
