/**
 * 记忆类型 → 管理页分类的映射表（唯一事实来源）。
 *
 * 约定（负责人裁定）：
 *   - 新建只开放五种：协作规范 rule、用户偏好 preference、背景资料 lore、经验教训 lesson、会话摘要 summary。
 *   - 会话摘要固定用 summary；旧 episode 行并入「会话摘要」分类显示，不再单独成类。
 *   - 旧的 fact / profile 在迁移完成前保留只读入口。
 *   - 原话（raw）不是记忆类型，走单独的原话档案。
 *
 * 客户端打包的是 classic script，不能 import 本文件，因此 lib/client/api.js 内有一份
 * 同形副本；test/docs-kinds.test.js 断言两份完全一致，改一边必须改另一边。
 */
export const KIND_TABS = Object.freeze({
  rule: Object.freeze(['rule']),
  preference: Object.freeze(['preference']),
  lore: Object.freeze(['lore']),
  lesson: Object.freeze(['lesson']),
  summary: Object.freeze(['summary', 'episode']),
  fact: Object.freeze(['fact']),
  profile: Object.freeze(['profile']),
});

/** 管理页分类的展示顺序。 */
export const TAB_KINDS = Object.freeze(Object.keys(KIND_TABS));

/**
 * 提炼与手写唯一允许的写入类型（顺序即界面顺序）。
 * fact / profile 只读，raw 不是记忆类型，episode 不再写入。
 */
export const MEMORY_WRITE_KINDS = Object.freeze(['rule', 'preference', 'lore', 'lesson', 'summary']);

/** 只读旧分类：迁移完成后可以整块删除。 */
export const LEGACY_TABS = Object.freeze(['fact', 'profile']);

/** 某个分类对应的库内 kind 列表。 */
export function kindsOfTab(tab) {
  const list = KIND_TABS[tab];
  return Array.isArray(list) ? list : [tab];
}
