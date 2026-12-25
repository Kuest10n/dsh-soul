/*
 * scripts/ui-mock/render-preview.mjs
 *
 * 用示例数据渲染当前客户端的管理面板，生成一张可离线打开的对照页。
 * 默认输出 docs/ui/legacy-panel.html —— 这一份是「改版前」的冻结基线快照；
 * 以后每轮改版都可以再跑一次，输出到别的路径做前后对照。
 *
 * 做法：面板是注入宿主的 React 组件，独立打开时没有 React 与宿主鉴权，
 * 因此这里用与 test/client.test.js 相同的做法（假 React + vnode 树）调用真实的
 * lib/client/app.js 的 View，再把 vnode 序列化成 HTML，并注入真实的 DS.CSS。
 * 样式与结构都来自现有代码，不手写。
 *
 * 数据：全部为合成示例（项目 project-A，会话 sess-a1b2c3，编号 101–104），
 * 不含任何真实记忆、真实路径或真实会话 ID。
 *
 * 用法：node scripts/ui-mock/render-preview.mjs [输出路径]
 *       默认 docs/ui/legacy-panel.html
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const HELPER_FILES = ['lib/client/styles.js', 'lib/client/i18n.js', 'lib/client/api.js'];
const APP_FILE = 'lib/client/app.js';

/* ------------------------------------------------------------- 沙箱 */

function makeStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
}

function makeWindow() {
  const head = { children: [], appendChild(el) { this.children.push(el); return el; } };
  const win = {
    localStorage: makeStorage(),
    document: {
      head,
      documentElement: { lang: '' },
      hidden: false,
      getElementById: (id) => head.children.find((el) => el.id === id) || null,
      createElement: (tag) => ({ tagName: String(tag).toUpperCase(), id: '', textContent: '', style: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = String(v); } }),
      body: head
    },
    navigator: { language: 'zh-CN' },
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {}
  };
  win.window = win;
  return win;
}

const win = makeWindow();
const ctx = vm.createContext(win);
for (const rel of [...HELPER_FILES, APP_FILE]) vm.runInContext(read(rel), ctx, { filename: rel });
const DS = win.__DshSoul;

/* ------------------------------------------------------- 假 React / vnode */

function h(type, props, ...children) {
  const kids = [];
  const push = (c) => {
    if (c === null || c === undefined || c === true || c === false) return;
    if (Array.isArray(c)) { c.forEach(push); return; }
    kids.push(c);
  };
  push(children);
  const out = Object.assign({}, props || {});
  if (kids.length) out.children = kids.length === 1 ? kids[0] : kids;
  return { $$vnode: true, type, props: out };
}

const React = {
  createElement: h,
  useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
  useEffect: () => undefined,
  useRef: (init) => ({ current: init }),
  useCallback: (fn) => fn,
  useMemo: (fn) => fn()
};

/* ------------------------------------------------------------- 示例数据 */

const NOW = new Date('2026-12-25T11:40:00.000Z');
const iso = (daysAgo, hh = 11, mm = 40) => {
  const d = new Date(NOW.getTime() - daysAgo * 86400000);
  d.setUTCHours(hh, mm, 0, 0);
  return d.toISOString();
};

const mem = (id, content, extra = {}) => Object.assign({
  id,
  kind: 'fact',
  scope: 'project:project-A',
  content,
  data: {},
  keys: '',
  importance: 4,
  origin: 'llm',
  review: 'approved',
  reason: null,
  dedupCandidateId: null,
  archived: false,
  pinned: false,
  stale: false,
  valid_from: null,
  valid_to: null,
  source_session: 'sess-a1b2c3',
  created_at: iso(0),
  updated_at: iso(0),
  last_accessed_at: iso(0),
  access_count: 3,
  version: 1
}, extra);

const snapshot = {
  ok: true,
  generatedAt: iso(0),
  tab: 'fact',
  status: 'active',
  filters: { tab: 'fact', kind: 'all', scope: 'all', query: '', status: 'active', session: null, includeArchived: false, review: 'pending', page: 1, pageSize: 50 },
  review: 'pending',
  scopes: ['global', 'project:project-A'],
  coexist: null,
  stats: {
    counts: { profile: 2, lore: 1, fact: 8, episode: 0, raw: 24 },
    pending: 1,
    blocked: 0,
    stale: 1,
    archived: 2,
    dbSizeBytes: 213504,
    dbPath: 'soul.db',
    capture: { provider: 'example', model: 'example-model', configured: true, reason: '' },
    jobs24h: { done: 3, failed: 0, dropped: 0, pending: 0, running: 0 },
    queue: { done: 0, failed: 0, dropped: 0, pending: 0, running: 0 },
    strictReview: false,
    generatedAt: iso(0),
    rules: ['sensitive_regex', 'injection_guard']
  },
  tabs: [
    { key: 'profile', label: '画像', count: 2 },
    { key: 'lore', label: '世界书', count: 1 },
    { key: 'fact', label: '事实', count: 8 },
    { key: 'episode', label: '摘要', count: 0 },
    { key: 'raw', label: '原话', count: 24 },
    { key: 'pending', label: '待确认', count: 1 },
    { key: 'blocked', label: '已拦截', count: 0 }
  ],
  modes: {
    projects: [{ projectId: 'project-A', mode: 'work' }],
    sessions: [{ sessionId: 'sess-a1b2c3', mode: 'role' }]
  },
  items: [
    mem(101, '示例条目：阅读长文时先看结论段，再回头补细节；判断依据不足时先问清楚，再动手。', { pinned: true, scope: 'global' }),
    mem(102, '示例条目：项目约定——周会固定在周二上午；改动超过三个文件时先写一页说明；评审意见以书面记录为准，口头结论当天补记；发布前留 24 小时观察窗口；回滚脚本与发布脚本同时提交；变更说明只写改了什么，不写过程。', { version: 2 }),
    mem(103, '示例条目：对外发送正式文件前，先把草稿放一天再读一遍。', { scope: 'global', updated_at: iso(3), last_accessed_at: iso(3) }),
    mem(104, '示例条目：清单只用一层，不再分子项。', { origin: 'user', last_accessed_at: null, access_count: 0, source_session: '', updated_at: iso(3) })
  ],
  total: 8,
  page: 1,
  pages: 1,
  pageSize: 50,
  raw: { sessions: 2, activeMessages: 24, deletedMessages: 3 },
  sessions: []
};

/* ------------------------------------------------ 用真实 View 渲染旧界面 */

const snap = DS.util.normalizeSnapshot(snapshot);
const app = DS.app.create(React, h);
const tr = DS.i18n.makeTranslator('zh');
const noop = () => {};
const c = {
  t: tr, lang: 'zh', tab: 'fact', snap, loading: false, refreshing: false, error: null, stale: false,
  busy: null, modal: null, toasts: [], queryDraft: '', query: '', scope: 'all', status: 'active', kind: 'all',
  session: null, selectedIds: [], exportSensitive: false, importText: '', pendingView: 'pending',
  expandedMap: {}, failure: null, modeSessionId: '',
  onRefresh: noop, onTabClick: noop, toggleLang: noop, closeModal: noop, confirmOk: noop, toggleModalCheck: noop,
  dismissToast: noop, setFormField: noop, pauseToast: noop, resumeToast: noop, onModalKeyDown: noop,
  onBackdropClick: noop, toggleExpand: noop, isExpanded: () => false, onExportClick: noop,
  onExportSensitiveChange: noop, onImportFile: noop, onImportTextChange: noop, onImportClick: noop,
  onMarkStale: noop, onArchiveStale: noop, onClearRawAll: noop, onClearRawSession: noop,
  onPurgeDeletedRaw: noop, onSyncDeletedRaw: noop, onHistoryRestore: noop, onReleaseOpen: noop,
  onReleaseSave: noop, onAdoptLatest: noop, onPurge: noop, onPendingViewChange: noop,
  onRetryFailure: noop, dismissFailure: noop, onImportPick: noop, onSearchInput: noop,
  onSearchSubmit: noop, onScopeChange: noop, onStatusChange: noop, onKindChange: noop,
  onSessionChange: noop, onPageChange: noop, onToggleSelect: noop, onSelectAll: noop,
  onBulkArchive: noop, onBulkDelete: noop, onBulkMarkStale: noop,
  onAdd: noop, onEdit: noop, onArchive: noop, onHistory: noop, onRestore: noop, onApprove: noop,
  onReject: noop, onDelete: noop, onUnblock: noop, onRawClear: noop, onRawSession: noop,
  onModeSessionIdChange: noop, onSetProjectMode: noop, onClearProjectMode: noop,
  onSetSessionMode: noop, onClearSessionMode: noop
};
const tree = app.View(c);

/* ------------------------------------------------------------ vnode → HTML */

const VOID = new Set(['input', 'img', 'br', 'hr', 'meta', 'link']);
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function styleToCss(style) {
  return Object.keys(style).map((k) => {
    const v = style[k];
    const name = k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase());
    return name + ':' + (typeof v === 'number' ? v + 'px' : v);
  }).join(';');
}

function attrs(props) {
  const out = [];
  for (const k of Object.keys(props || {})) {
    if (k === 'children' || k === 'key' || k === 'dangerouslySetInnerHTML') continue;
    const v = props[k];
    if (typeof v === 'function' || v === undefined || v === null || v === false) continue;
    let name = k;
    if (k === 'className') name = 'class';
    else if (k === 'htmlFor') name = 'for';
    else if (k === 'style') { out.push('style="' + esc(styleToCss(v)) + '"'); continue; }
    else if (/^on[A-Z]/.test(k)) continue;
    if (v === true) { out.push(name); continue; }
    out.push(name + '="' + esc(v) + '"');
  }
  return out.length ? ' ' + out.join(' ') : '';
}

function render(node) {
  if (node === null || node === undefined || node === true || node === false) return '';
  if (typeof node === 'string' || typeof node === 'number') return esc(node);
  if (Array.isArray(node)) return node.map(render).join('');
  if (typeof node === 'function') return render(node({}));
  if (typeof node === 'object' && node.$$vnode) {
    const { type, props } = node;
    if (typeof type === 'function') return render(type(props || {}));
    const tag = String(type);
    const html = props && props.dangerouslySetInnerHTML && typeof props.dangerouslySetInnerHTML.__html === 'string'
      ? props.dangerouslySetInnerHTML.__html
      : render(props ? props.children : null);
    if (VOID.has(tag)) return '<' + tag + attrs(props) + '>';
    return '<' + tag + attrs(props) + '>' + html + '</' + tag + '>';
  }
  return esc(String(node));
}

const body = render(tree);

/* -------------------------------------------------------------- 输出页面 */

const css = DS.CSS;
const html = [
  '<!doctype html>',
  '<!--',
  '  灵魂记忆 — 改版前的管理面板（对照用）。',
  '  由 scripts/ui-mock/render-legacy.mjs 生成：调用真实的 lib/client/app.js View + 真实的',
  '  lib/client/styles.js CSS，示例数据渲染；请勿手工编辑，改源码后重新生成。',
  '-->',
  '<html lang="zh-CN">',
  '<head>',
  '<meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<title>灵魂记忆 · 改版前（对照）</title>',
  '<style>',
  'html,body{margin:0;background:#0B0B0C;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei","PingFang SC",sans-serif;}',
  '.legacy-stage{width:720px;margin:24px auto 40px;}',
  '.legacy-cap{font-size:12px;color:#8A8A8A;margin:0 0 10px;padding:0 2px;}',
  /* 模拟宿主深色主题：旧面板把配色全部交给宿主的 --dsw-alias-* 变量 */
  '.legacy-box{',
  '  --dsw-alias-bg-layer-1:#1C1C1C;--dsw-alias-bg-layer-2:#242424;',
  '  --dsw-alias-border-l1:#2E2E2E;--dsw-alias-border-l2:#3A3A3A;',
  '  --dsw-alias-label-primary:#EDEDED;--dsw-alias-label-secondary:#A3A3A3;--dsw-alias-label-primary-inverted:#0E0E14;',
  '  --dsw-alias-brand-primary:#8B9CFF;',
  '  --dsw-alias-state-error-primary:#F87171;--dsw-alias-state-success-primary:#4ADE80;--dsw-alias-state-warn-primary:#FBBF24;',
  '}',
  '.legacy-box{background:#141414;border:1px solid #2E2E2E;border-radius:12px;padding:18px 20px;min-height:740px;overflow:hidden;}',
  'body[data-ds-dark-theme] .legacy-box{background:#141414;}',
  css,
  '</style>',
  '</head>',
  '<body data-ds-dark-theme="true">',
  '<div class="legacy-stage">',
  '<p class="legacy-cap">改版前 · 交付时的管理面板（真实样式与结构，合成示例数据）</p>',
  '<div class="legacy-box">',
  body,
  '</div>',
  '</div>',
  '</body>',
  '</html>'
].join('\n');

const arg = process.argv[2];
const outFile = arg ? resolve(process.cwd(), arg) : join(ROOT, 'docs', 'ui', 'legacy-panel.html');
mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, html, 'utf8');
console.log('wrote ' + outFile + ' (' + html.length + ' bytes)');
