// dsh-soul 模式（§3.1）：work 工作 / role 角色。纯函数，无 I/O、无 SQL。
// mode 缺失一律回落 work（旧数据/旧客户端兼容）；非法值由调用方转成 invalid。
export const MODES = Object.freeze(['work', 'role']);
export const DEFAULT_MODE = 'work';

export function isMode(value) {
  return value === 'work' || value === 'role';
}

/** 规范化 mode：undefined/null/空串 → fallback（默认 work）；非字符串或未知值抛错。 */
export function normalizeMode(value, fallback = DEFAULT_MODE) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string') throw new TypeError('mode 必须是字符串');
  const v = value.trim();
  if (v === '') return fallback;
  if (!isMode(v)) throw new RangeError(`mode 只允许 work 或 role（收到 ${String(value)}）`);
  return v;
}

/** 宽松取值：任何异常都回落 fallback，供运行时/管理端读取旧数据时使用。 */
export function safeMode(value, fallback = DEFAULT_MODE) {
  if (isMode(value)) return value;
  return fallback;
}

/** 会话 id：非空字符串，去首尾空白；只做形状校验，不限制格式。 */
export function normalizeSessionId(value) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError('sessionId 必须是非空字符串');
  return value.trim();
}

/**
 * 解析当前会话模式：会话级临时切换 > 项目设置（按工作区路径，与 scope 规则一致）> 全局默认 work。
 * 纯函数：入参是已经查出的设置值（或 null/undefined）。
 */
export function resolveModeHierarchy({ sessionMode, projectMode } = {}) {
  if (isMode(sessionMode)) return sessionMode;
  if (isMode(projectMode)) return projectMode;
  return DEFAULT_MODE;
}

export default { MODES, DEFAULT_MODE, isMode, normalizeMode, safeMode, normalizeSessionId, resolveModeHierarchy };
