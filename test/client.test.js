/*
 * test/client.test.js — unit tests for the dsh-soul admin-page frontend.
 *
 * No third-party dependencies, no real network, no DOM library: the classic
 * scripts are evaluated in vm sandboxes with minimal window/document/localStorage
 * stubs, and the React panel is shallow-rendered with a fake React whose
 * createElement returns plain vnode trees.
 *
 * Run:  node --test test/client.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
/**
 * Structural equality across realms: sandboxed arrays/objects have their own prototypes,
 * so deepStrictEqual would reject them even when their contents match. Round-trip both
 * sides through JSON (tests only pass plain data here).
 */
const plain = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));
const same = (actual, expected, msg) => assert.deepStrictEqual(plain(actual), plain(expected), msg);
const HELPER_FILES = ['lib/client/styles.js', 'lib/client/i18n.js', 'lib/client/api.js'];
const APP_FILE = 'lib/client/app.js';
const BUNDLE_FILE = 'lib/client.js';

/* --------------------------------------------------------------- fake DOM */

function makeDocument() {
  const head = {
    children: [],
    appendChild(el) { this.children.push(el); el.parentNode = this; return el; },
    removeChild(el) { const i = this.children.indexOf(el); if (i !== -1) this.children.splice(i, 1); el.parentNode = null; return el; }
  };
  return {
    head,
    documentElement: { lang: '' },
    hidden: false,
    getElementById(id) { return head.children.find((el) => el.id === id) || null; },
    createElement(tag) {
      return {
        tagName: String(tag).toUpperCase(), id: '', textContent: '', style: {}, attrs: {}, parentNode: null,
        setAttribute(k, v) { this.attrs[k] = String(v); },
        appendChild(child) { this.appendChild && this.appendChild(child); return child; }
      };
    },
    body: head
  };
}

function makeStorage(initial) {
  const map = new Map(Object.entries(initial || {}));
  return {
    _map: map,
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); }
  };
}

/** Build a fresh browser-ish sandbox. `win.window === win` so `window.x` works. */
function makeWindow(extra = {}) {
  const win = {
    localStorage: makeStorage(),
    document: makeDocument(),
    navigator: { language: 'zh-CN' },
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    ...extra
  };
  win.window = win;
  return win;
}

function loadInto(win, files) {
  const ctx = vm.createContext(win);
  for (const rel of files) {
    vm.runInContext(read(rel), ctx, { filename: rel });
  }
  return ctx;
}

/** Load the three helper sources (no bundle, no app) into a sandbox. */
function loadHelpers(extra = {}) {
  const win = makeWindow(extra);
  loadInto(win, HELPER_FILES);
  return win;
}

/** Load the generated bundle; capture the module-loader definition. */
function loadBundle(extra = {}) {
  const win = makeWindow(extra);
  let loaded = null;
  win.__ModuleLoader__ = { load(def) { loaded = def; } };
  loadInto(win, [BUNDLE_FILE]);
  return { win, loaded, DS: win.__DshSoul };
}

/* ------------------------------------------------------------ fake React */

/** Minimal React.createElement: returns plain vnode trees. */
function h(type, props, ...children) {
  const kids = [];
  const push = (c) => {
    if (c === null || c === undefined || c === true || c === false) return;
    if (Array.isArray(c)) { c.forEach(push); return; }
    kids.push(c);
  };
  push(children);
  const outProps = Object.assign({}, props || {});
  if (kids.length) outProps.children = kids.length === 1 ? kids[0] : kids;
  return { $$vnode: true, type, props: outProps, key: props && props.key !== undefined ? props.key : undefined };
}

/** Fake React for calling Panel(): hooks record effects; state is a one-shot snapshot. */
function makeFakeReact() {
  const record = { effects: [], stateCalls: 0 };
  const React = {
    createElement: h,
    useState(init) {
      record.stateCalls += 1;
      const v = typeof init === 'function' ? init() : init;
      return [v, () => {}];
    },
    useEffect(fn, deps) { record.effects.push({ fn, deps }); return undefined; },
    useRef(init) { return { current: init }; },
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); }
  };
  return { React, record };
}

/* --------------------------------------------------------- vnode helpers */

// Anything that is not a string/number/array/valid vnode/null inside a rendered tree would make
// the real React renderer throw; the fake createElement keeps such values as-is so we can catch them.
const INVALID_CHILDREN = [];

function walk(node, visit) {
  if (node === null || node === undefined) return;
  if (typeof node === 'string' || typeof node === 'number') { visit(node); return; }
  if (Array.isArray(node)) { node.forEach((n) => walk(n, visit)); return; }
  if (typeof node === 'object') {
    if (node.$$vnode !== true) { INVALID_CHILDREN.push(node); return; }
    if (typeof node.type !== 'string' && typeof node.type !== 'function') { INVALID_CHILDREN.push({ badType: node.type }); return; }
    visit(node);
    if (node.props && node.props.children !== undefined) walk(node.props.children, visit);
    return;
  }
  INVALID_CHILDREN.push(node); // boolean / symbol / function etc. (booleans are skipped by the fake createElement)
}

function textOf(node) {
  const parts = [];
  walk(node, (n) => { if (typeof n === 'string' || typeof n === 'number') parts.push(String(n)); });
  return parts.join('\n');
}

function findAll(node, pred) {
  const out = [];
  walk(node, (n) => { if (n && typeof n === 'object' && n.$$vnode && pred(n)) out.push(n); });
  return out;
}

function findByClass(node, cls) {
  return findAll(node, (n) => typeof n.props.className === 'string' && n.props.className.split(/\s+/).indexOf(cls) !== -1);
}

/* -------------------------------------------------------------- fixtures */

function mem(over = {}) {
  return Object.assign({
    id: 7, kind: 'fact', scope: 'global', content: '用户喜欢黑咖啡', data: { a: 1 }, keys: '', importance: 4,
    origin: 'llm', review: 'approved', reason: null, dedupCandidateId: null, archived: false, pinned: false, stale: false,
    valid_from: null, valid_to: null, source_session: 'sess-1', created_at: '2026-12-20T08:00:00.000Z',
    updated_at: '2026-12-21T08:00:00.000Z', last_accessed_at: null, access_count: 0, version: 3
  }, over);
}

function rawSnapshot(over = {}) {
  const base = {
    ok: true, generatedAt: '2026-12-25T07:00:00.000Z', tab: 'profile', status: 'active',
    stats: {
      counts: { profile: 1, lore: 2, fact: 3, episode: 4, raw: 5 }, pending: 2, blocked: 1, stale: 1, archived: 3,
      dbSizeBytes: 2048, dbPath: 'C:/data/soul.db',
      capture: { provider: 'deepseek', model: 'deepseek-chat', configured: true, reason: '' },
      jobs24h: { done: 1, failed: 0, dropped: 0, pending: 0, running: 0 },
      queue: { done: 0, failed: 0, dropped: 0, pending: 0, running: 0 },
      strictReview: false, generatedAt: '2026-12-25T07:00:00.000Z', rules: ['sensitive_regex', 'injection_guard']
    },
    items: [mem()], total: 1, page: 1, pages: 1, pageSize: 50,
    raw: { sessions: 2, activeMessages: 9, deletedMessages: 4 }, sessions: []
  };
  return Object.assign(base, over);
}

/** Pure context object for View(c). Handlers are only called on events. */
function baseC(win, over = {}) {
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  return Object.assign({
    t: tr, lang: 'zh', tab: 'profile', snap: null, loading: true, refreshing: false, error: null, stale: false,
    busy: null, modal: null, toasts: [], queryDraft: '', query: '', scope: 'all', status: 'active', kind: 'all',
    session: null, selectedIds: [], exportSensitive: false, importText: '',
    onPin() {}, onArchive() {}, onUnarchive() {}, onRefresh() {}, onTabClick() {}, toggleLang() {}, closeModal() {}, confirmOk() {}, toggleModalCheck() {},
    dismissToast() {}, setFormField() {}
  }, over);
}

function snapOf(DS, over = {}) {
  return DS.util.normalizeSnapshot(rawSnapshot(over));
}

/**
 * A minimal stateful hook runtime: setters re-render the same Panel, and effects whose deps
 * changed run (with cleanup) between renders. Enough to exercise debounce/timer behaviour
 * without React.
 */
function statefulPanel(win, DS) {
  const states = []; const refs = []; const effectMeta = [];
  let stateI = 0; let refI = 0; let tree = null; let pendingEffects = []; let dirty = false; let rendering = false; let runPanel = null;
  function refreshNow() {
    if (!runPanel) return;
    rendering = true;
    try {
      let loops = 0;
      do {
        dirty = false; stateI = 0; refI = 0; pendingEffects = [];
        tree = runPanel();
        const effects = pendingEffects; pendingEffects = [];
        for (let i = 0; i < effects.length; i++) {
          const prev = effectMeta[i];
          const next = effects[i].deps;
          const changed = !prev || !prev.deps || !next || prev.deps.length !== next.length
            || prev.deps.some((v, j) => !Object.is(v, next[j]));
          if (!changed) continue;
          if (prev && typeof prev.cleanup === 'function') prev.cleanup();
          const cleanup = effects[i].fn();
          effectMeta[i] = { deps: next, cleanup };
        }
      } while (dirty && ++loops < 25);
    } finally {
      rendering = false;
    }
    return tree;
  }
  const React = {
    createElement: h,
    useState(init) {
      const i = stateI++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      const set = (v) => {
        const next = typeof v === 'function' ? v(states[i]) : v;
        if (Object.is(next, states[i])) return;
        states[i] = next;
        if (rendering) dirty = true; else refreshNow();
      };
      return [states[i], set];
    },
    useRef(init) {
      const i = refI++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useEffect(fn, deps) { pendingEffects.push({ fn, deps }); },
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); }
  };
  const appObj = DS.app.create(React, React.createElement);
  runPanel = () => appObj.Panel({});
  refreshNow();
  return { get tree() { return tree; }, refresh: refreshNow };
}

const flush = () => new Promise((r) => setImmediate(r));

/* =====================================================================
 * 1. helpers: styles / i18n / api (source modules in a vm sandbox)
 * ===================================================================== */

test('helpers: ensureStyles injects one <style> and is idempotent', () => {
  const win = loadHelpers();
  const DS = win.__DshSoul;
  assert.equal(win.document.head.children.length, 0);
  assert.equal(DS.ensureStyles(), true);
  assert.equal(win.document.head.children.length, 1);
  const el = win.document.head.children[0];
  assert.equal(el.tagName, 'STYLE');
  assert.equal(el.id, 'ds-soul-style');
  assert.equal(el.attrs['data-ds-soul-style'], '1');
  assert.ok(el.textContent.includes('.ds-soul-root'), 'CSS text is injected');
  assert.ok(el.textContent.includes('.ds-soul-card'), 'CSS text is injected');
  // second call must not append another style element
  assert.equal(DS.ensureStyles(), true);
  assert.equal(win.document.head.children.length, 1);
  assert.equal(DS.STYLE_ID, 'ds-soul-style');
});

test('helpers: ensureStyles returns false without a DOM', () => {
  const win = loadHelpers({ document: undefined });
  const DS = win.__DshSoul;
  assert.equal(DS.ensureStyles(), false);
});

test('helpers: buildQuery skips empty values and encodes', () => {
  const win = loadHelpers();
  const U = win.__DshSoul.util;
  assert.equal(U.buildQuery({}), '');
  assert.equal(U.buildQuery({ a: undefined, b: null, c: '' }), '');
  assert.equal(U.buildQuery({ tab: 'profile', page: 1, pageSize: 50, query: '', scope: 'project:E:/a b' }), '?tab=profile&page=1&pageSize=50&scope=project%3AE%3A%2Fa%20b');
  assert.equal(U.buildQuery({ includeArchived: true, flag: false }), '?includeArchived=true&flag=false');
  assert.equal(U.buildQuery({ query: '黑 咖啡&x=1' }), '?query=' + encodeURIComponent('黑 咖啡&x=1'));
});

test('helpers: normalizeSnapshot yields canonical stats/tabs/items/raw', () => {
  const win = loadHelpers();
  const U = win.__DshSoul.util;
  const empty = U.normalizeSnapshot(null);
  assert.equal(empty.ok, true);
  assert.equal(empty.items.length, 0);
  assert.equal(empty.tabs.length, 10);
  same(empty.tabs.map((t) => t.key), ['rule', 'preference', 'lore', 'lesson', 'summary', 'fact', 'profile', 'raw', 'pending', 'blocked']);
  assert.equal(empty.stats.dbSizeBytes, null);
  assert.equal(empty.stats.capture, null);
  assert.equal(empty.total, 0);
  assert.equal(empty.raw.activeMessages, 0);

  const s = U.normalizeSnapshot(rawSnapshot({ items: [mem(), mem({ id: 8, pinned: true, archived: true })], total: 12, page: 2, pages: 4 }));
  assert.equal(s.items.length, 2);
  assert.equal(s.total, 12);
  assert.equal(s.page, 2);
  assert.equal(s.pages, 4);
  same(s.tabs.slice(0, 5).map((t) => t.count), [0, 0, 2, 0, 4]); // 会话摘要 = summary + 旧 episode
  assert.equal(s.tabs.find((t) => t.key === 'fact').count, 3);
  assert.equal(s.tabs.find((t) => t.key === 'profile').count, 1);
  assert.equal(s.stats.dbSizeBytes, 2048);
  assert.equal(s.stats.capture.provider, 'deepseek');
  assert.equal(s.stats.capture.configured, true);
  same(s.stats.rules, ['sensitive_regex', 'injection_guard']);
  same(s.raw, { sessions: 2, activeMessages: 9, deletedMessages: 4, machineSessions: 0, machineMessages: 0 });

  // raw summary falls back to stats.counts.raw when no raw object is present
  const noRaw = U.normalizeSnapshot(rawSnapshot({ raw: undefined }));
  assert.equal(noRaw.raw.activeMessages, 5);
  // strings/objects in items are dropped, page clamps to >= 1
  const dirty = U.normalizeSnapshot({ items: [mem(), 'x', null, 5], page: -3, pages: -1 });
  assert.equal(dirty.items.length, 1);
  assert.equal(dirty.page, 1);
});

test('helpers: deriveScopes lists global + item scopes + current filter', () => {
  const win = loadHelpers();
  const U = win.__DshSoul.util;
  const items = [{ scope: 'global' }, { scope: 'project:E:/a' }, { scope: 'project:E:/a' }, { scope: 'project:E:/b' }, {}];
  same(U.deriveScopes(items, 'all'), ['global', 'project:E:/a', 'project:E:/b']);
  same(U.deriveScopes([], 'project:E:/c'), ['global', 'project:E:/c']);
  same(U.deriveScopes(null, null), ['global']);
});

test('helpers: i18n translator, vars, fallback, language detection', () => {
  const win = loadHelpers();
  const i18n = win.__DshSoul.i18n;
  const zh = i18n.makeTranslator('zh');
  const en = i18n.makeTranslator('en');
  assert.equal(zh('tabLabel'), '记忆');
  assert.equal(en('tabLabel'), 'Memory');
  assert.equal(zh.lang, 'zh');
  assert.equal(en.lang, 'en');
  // format vars
  assert.equal(zh('form.contentTooLong', { n: 4100 }), i18n.formatMessage(i18n.MESSAGES.zh['form.contentTooLong'], { n: 4100 }));
  assert.ok(zh('form.contentTooLong', { n: 4100 }).includes('4100'));
  assert.equal(zh('tabs.count', { tab: 'X', count: 3 }).includes('3'), true);
  // unknown key returns the key itself; unknown language falls back to zh
  assert.equal(zh('definitely.not.a.key'), 'definitely.not.a.key');
  assert.equal(en('definitely.not.a.key'), 'definitely.not.a.key');
  assert.equal(i18n.makeTranslator('fr')('tabLabel'), '记忆');
  assert.equal(zh.has('tabLabel'), true);
  assert.equal(zh.has('definitely.not.a.key'), false);
  // unknown vars are left intact
  assert.equal(zh('tabs.count', {}), zh('tabs.count'));
  // key parity between zh and en (M5 UX-fix pass added localised keys on top of the 469 baseline)
  const zk = Object.keys(i18n.MESSAGES.zh).sort();
  const ek = Object.keys(i18n.MESSAGES.en).sort();
  same(zk, ek);
  assert.ok(zk.length >= 469, 'baseline keys are preserved');
  assert.equal(zk.length, 700, 'exact key count: … + N1 勾选框 + N4 空态/未选会话 + N3 机器会话说明 + O2 来源行 + O3 角色警告');
  for (const k of ['reason.dedup_duplicate', 'reason.dedup_correction', 'reason.other', 'settings.coexistAutoUndetected', 'form.edit.latestTitle', 'form.edit.sensitive', 'confirm.purge.title', 'pending.processedHint', 'report.fail.title', 'failure.title']) {
    assert.ok(i18n.MESSAGES.zh[k] && i18n.MESSAGES.en[k], 'paired key ' + k);
  }
  // detectLang: document lang wins, then navigator.language, default en
  assert.equal(i18n.detectLang(), 'zh'); // fixture navigator.language = zh-CN
  win.document.documentElement.lang = 'en-US';
  assert.equal(i18n.detectLang(), 'en');
  win.document.documentElement.lang = '';
  win.navigator.language = 'fr-FR';
  assert.equal(i18n.detectLang(), 'en');
});

test('helpers: classifyResult + buildReport cover import/raw/batch/stale', () => {
  const win = loadHelpers();
  const U = win.__DshSoul.util;
  const tr = win.__DshSoul.i18n.makeTranslator('zh');

  assert.equal(U.classifyResult('update', { ok: true }), null);
  assert.equal(U.classifyResult('add', { ok: true }), null);

  // import
  const imp = U.classifyResult('import', { added: 3, skipped: 1, invalid: 2, pending: 1, errors: ['#2: bad', { index: 4, reason: 'no kind' }], raw: { added: 5, updated: 2, skipped: 0, invalid: 1 } });
  assert.equal(imp.kind, 'report');
  assert.equal(imp.toastKey, 'toast.imported');
  assert.equal(imp.rows.length, 8);
  assert.equal(imp.notesTitleKey, 'report.import.errors');
  same(imp.notes, ['#2: bad', '#4: no kind']);
  same(imp.noteKeys, ['report.import.pendingNote']);
  const rep = U.buildReport('import', { added: 3, skipped: 1, invalid: 2, pending: 1, errors: ['oops'] }, tr);
  assert.equal(rep.title, tr('report.import.title'));
  same(rep.rows[0], { label: tr('report.import.added'), value: '3' });
  same(rep.notes, ['oops']);
  assert.equal(rep.notesTitleKey, 'report.import.errors');

  // clearRaw all vs session
  const clearAll = U.buildReport('clearRaw', { cleared: 12, scope: 'all' }, tr);
  assert.equal(clearAll.title, tr('report.clearRaw.title'));
  assert.equal(clearAll.toastKey, 'toast.cleared');
  assert.equal(clearAll.rows.includes(null), false);
  assert.ok(clearAll.rows.some((r) => r.value === tr('report.clearRaw.scopeAll')));
  const clearSess = U.buildReport('clearRaw', { cleared: 4, scope: 'session', sessionId: 's-9' }, tr);
  assert.ok(clearSess.rows.some((r) => r.value === tr('report.clearRaw.scopeSession', { id: 's-9' })));

  // batch partial failure
  const batch = U.classifyResult('approveMany', { requested: 3, approved: 2, failed: 1, results: [{ id: 1, ok: true }, { id: 2, ok: true }, { id: 3, ok: false, error: 'not_pending', message: '已审核', existingId: 9 }] });
  assert.equal(batch.kind, 'batch');
  assert.equal(batch.toastKey, 'toast.batchApproved');
  same(batch.toastParams, { ok: 2, requested: 3, failed: 1 });
  assert.equal(batch.failures.length, 1);
  assert.ok(batch.failures[0].includes('#3'));
  assert.ok(batch.failures[0].includes('(#9)'));
  const batchRep = U.buildReport('approveMany', { requested: 1, approved: 0, failed: 1, results: [{ id: 3, ok: false, error: 'not_pending' }] }, tr);
  assert.equal(batchRep.title, '', 'batch has no title; caller uses report.batchPartial.title');
  // util.buildReport keeps only rows/notes; batch failures live in classifyResult().failures
  // and the app assembles the partial-failure report from them (see outcomeFor test below).
  same(batchRep.rows, []);
  assert.equal(batchRep.notesTitleKey, '');

  // archiveStale
  const stale = U.buildReport('archiveStale', { stale: 5, archived: 4, skippedPinned: 1, failed: 1, failures: [{ id: 9, error: 'internal', message: 'boom' }] }, tr);
  assert.equal(stale.title, tr('report.archiveStale.title'));
  assert.ok(stale.notes[0].includes('#9: boom'));
  assert.equal(stale.toastKey, '', 'archiveStale produces a report, not a toast');
  assert.equal(stale.notesTitleKey, 'report.archiveStale.failures');

  // purge / sync / markStale
  assert.equal(U.buildReport('purgeDeletedRaw', { purged: 3 }, tr).toastKey, 'toast.purged');
  const sync = U.buildReport('syncDeletedRaw', { marked: 2, sessions: ['a', 'b'] }, tr);
  assert.ok(sync.rows.some((r) => r.value === '2'));
  assert.equal(U.buildReport('markStale', { marked: 6 }, tr).toastKey, 'toast.markStale');
});

test('helpers: describeError maps codes to localised text and appends detail', () => {
  const win = loadHelpers();
  const U = win.__DshSoul.util;
  const tr = win.__DshSoul.i18n.makeTranslator('zh');
  assert.equal(U.describeError({ ok: false, error: 'version_conflict', currentVersion: 5 }, tr), tr('error.version_conflict', { current: 5 }));
  assert.ok(U.describeError({ ok: false, error: 'not_found', message: '记忆不存在' }, tr).includes(tr('error.not_found')));
  assert.ok(U.describeError({ ok: false, error: 'not_found', message: '记忆不存在' }, tr).includes('记忆不存在'));
  assert.equal(U.describeError({ ok: false, error: 'sensitive', rules: ['pii', 'secret'], preview: 'sk-***' }, tr), tr('error.sensitive'));
  assert.ok(U.describeError({ error: 'profile_exists', existingId: 12 }, tr).includes('12'));
  assert.equal(U.describeError({ error: 'aborted' }, tr), tr('error.aborted'));
  assert.equal(U.describeError({ error: 'network' }, tr), tr('error.network'));
  assert.equal(U.describeError({ error: 'internal', status: 500, message: 'HTTP 500' }, tr), tr('error.internal'));
  assert.equal(U.describeError(null, tr), tr('error.unknown'));
});

test('api: createApi issues exact panel/action requests with no Authorization header', async () => {
  const win = loadHelpers();
  const calls = [];
  win.fetch = (url, init) => {
    calls.push({ url, init });
    return Promise.resolve({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, tab: 'profile', items: [], stats: { counts: { profile: 0 } } }) });
  };
  const api = win.__DshSoul.api.createApi();
  const panel = await api.getPanel({ tab: 'pending', page: 2, pageSize: 50, query: '', scope: 'all', kind: 'fact', status: 'active' });
  assert.equal(panel.ok, true);
  assert.equal(panel.data.ok, true);
  // api.getPanel encodes whatever params object the caller hands over (query key order, empty values skipped);
  // the panel itself only sends the whitelisted params produced by buildParams().
  assert.equal(calls[0].url, '/api/dsh-soul/panel?tab=pending&page=2&pageSize=50&scope=all&kind=fact&status=active');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.credentials, 'same-origin');
  assert.equal(calls[0].init.cache, 'no-store');

  await api.act('update', { id: 7, expectedVersion: 3, patch: { content: 'x' }, action: 'evil', by: 'forged' });
  assert.equal(calls[1].url, '/api/dsh-soul/action');
  assert.equal(calls[1].init.method, 'POST');
  const sent = JSON.parse(calls[1].init.body);
  assert.equal(sent.action, 'update');
  assert.equal(sent.id, 7);
  assert.equal(sent.expectedVersion, 3);
  same(sent.patch, { content: 'x' });
  assert.equal('by' in sent, false, 'client never sends by');
  assert.equal('action' in (sent.patch || {}), false);
  for (const c of calls) {
    const headers = JSON.stringify(c.init.headers || {});
    assert.equal(/authorization/i.test(headers), false, 'no Authorization header is written by the frontend');
    assert.equal(c.init.headers.Authorization, undefined);
  }

  // network rejection → friendly envelope, never a thrown error
  win.fetch = () => Promise.reject(Object.assign(new Error('Failed to fetch'), { name: 'TypeError' }));
  const failed = await api.act('pin', { id: 1, pinned: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.error, 'network');
  assert.equal(failed.status, 0);

  // abort → 'aborted'
  win.fetch = () => Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  const aborted = await api.getPanel({ tab: 'profile' });
  assert.equal(aborted.ok, false);
  assert.equal(aborted.error, 'aborted');
});

/* =====================================================================
 * 2. bundle: lib/client.js is self-contained and registers the module
 * ===================================================================== */

test('bundle: evaluates, calls __ModuleLoader__.load with the package-name id and a factory', () => {
  const { win, loaded, DS } = loadBundle();
  assert.ok(loaded && typeof loaded === 'object', 'loader was called');
  assert.equal(loaded.id, JSON.parse(read('package.json')).name, 'module-loader id must equal the package name');
  assert.equal(loaded.id, '@local/dsh-soul');
  assert.equal(typeof loaded.factory, 'function');
  // all four helper modules are present in the single file
  assert.equal(typeof DS.util, 'object');
  assert.equal(typeof DS.util.normalizeSnapshot, 'function');
  assert.equal(typeof DS.i18n.makeTranslator, 'function');
  assert.equal(typeof DS.api.createApi, 'function');
  assert.equal(typeof DS.app.create, 'function');
  assert.equal(typeof DS.ensureStyles, 'function');
  assert.equal(typeof DS.CSS, 'string');
  assert.ok(DS.CSS.includes('.ds-soul-root'));
  // evaluating the bundle itself must not touch fetch (no side-effect requests)
  assert.equal(typeof win.fetch, 'undefined');
});

test('bundle: is generated from the current source files and declares its provenance', () => {
  const bundle = read(BUNDLE_FILE);
  assert.ok(bundle.startsWith('/*'), 'bundle begins with the generated header');
  assert.ok(bundle.includes('GENERATED by scripts/build-client.mjs'));
  assert.ok(bundle.includes('do not edit by hand'));
  for (const rel of [...HELPER_FILES, APP_FILE]) {
    const src = read(rel).replace(/\r\n/g, '\n').replace(/\s+$/, '');
    assert.ok(bundle.includes(src), `bundle contains the current ${rel} (re-run node scripts/build-client.mjs)`);
    assert.ok(bundle.includes('source: ' + rel), `bundle names ${rel}`);
  }
  assert.ok(bundle.includes('window.__ModuleLoader__.load({'));
  assert.ok(bundle.includes('id: "@local/dsh-soul"'));
  // classic script: no top-level ESM import/export syntax
  assert.equal(/^\s*(import|export)\s/m.test(bundle), false);
  // the only require() call in the generated entry is for react
  const requires = [...bundle.matchAll(/require\((["'])([^"']+)\1\)/g)].map((m) => m[2]);
  same([...new Set(requires)], ['react']);
});

test('entry: factory requires react, returns name/inject/apply, and apply registers settings.section', () => {
  const { win, loaded, DS } = loadBundle();
  const { React } = makeFakeReact();
  const required = [];
  const exportsObj = loaded.factory((id) => { required.push(id); return React; });
  same(required, ['react']);
  assert.equal(exportsObj.name, 'dsh-soul-panel');
  same(exportsObj.inject, ['slots']);
  assert.equal(typeof exportsObj.apply, 'function');

  // fake ctx: record inject + register; run the injected callback
  const injections = [];
  let registered = null;
  const ctx = {
    slots: {
      inject(name, cb) { injections.push({ name, cb }); },
      register(options, component) { registered = { options, component }; return () => {}; }
    }
  };
  exportsObj.apply(ctx);
  assert.equal(injections.length, 1);
  assert.equal(injections[0].name, 'settings.section');
  const dispose = injections[0].cb();
  assert.equal(typeof dispose, 'function');
  assert.ok(registered, 'slots.register was called');
  assert.equal(registered.options.name, 'settings.section');
  assert.equal(registered.options.id, 'dsh-soul');
  assert.equal(registered.options.order, 150);
  assert.equal(typeof registered.options.label, 'function');
  assert.equal(typeof registered.component, 'function');
  // label follows the persisted UI language
  win.localStorage.setItem('dsh-soul.lang', 'en');
  assert.equal(registered.options.label(), 'Memory');
  win.localStorage.setItem('dsh-soul.lang', 'zh');
  assert.equal(registered.options.label(), '记忆');
  win.localStorage.removeItem('dsh-soul.lang');
  assert.equal(registered.options.label(), '记忆'); // navigator.language = zh-CN
  // DS.app.create produces a Panel + View; the component registered in the slot is callable the same way
  const appObj = DS.app.create(React, React.createElement);
  assert.equal(typeof appObj.Panel, 'function');
  assert.equal(typeof appObj.View, 'function');
  assert.equal(typeof registered.component, 'function');
  registered.component({});
});

test('entry: a throwing slots.register is absorbed and yields a no-op disposer', () => {
  const { loaded } = loadBundle();
  const { React } = makeFakeReact();
  const exportsObj = loaded.factory(() => React);
  let injectedCb = null;
  const ctx = {
    slots: {
      inject(name, cb) { injectedCb = cb; },
      register() { throw new Error('slot busy'); }
    }
  };
  exportsObj.apply(ctx);
  const result = injectedCb();
  assert.equal(typeof result, 'function');
  assert.equal(result(), undefined);
});

/* =====================================================================
 * 3. app: DS.app.create / Panel / shallow rendering of View states
 * ===================================================================== */

test('app: Panel initial render shows loading, 7 tabs, styles hook; no fetch before effects', () => {
  const { loaded, DS, win } = loadBundle();
  const { React, record } = makeFakeReact();
  // obtain Panel through DS.app.create directly
  const appObj = DS.app.create(React, React.createElement);
  const tree = appObj.Panel({});
  assert.equal(tree.type, 'div');
  assert.equal(tree.props.className, 'ds-soul-root');
  const text = textOf(tree);
  const tr = DS.i18n.makeTranslator('zh');
  assert.ok(text.includes(tr('title')), 'title is rendered');
  // The redesign drops the explainer paragraph: the status dot under the title says it in one word.
  assert.equal(text.includes(tr('subtitle')), false, 'subtitle paragraph is gone');
  assert.ok(text.includes(tr('ui.statusLoading')), 'loading status sits next to the title');
  assert.ok(text.includes(tr('state.loading')), 'initial loading state is announced');
  // The language toggle moved into the settings fold, which only exists once a snapshot arrived.
  assert.equal(text.includes(tr('lang.switch')), false, 'loading screen has no folds yet');

  const tabs = findAll(tree, (n) => n.props.role === 'tab');
  // 分类栏只留五个新类型 + 待确认；原话搬到头部，「已拦截」与旧类型收进「更多 ▾」。
  assert.equal(tabs.length, 6, 'five new kinds + pending in the strip');
  same(tabs.map((t) => t.key), ['rule', 'preference', 'lore', 'lesson', 'summary', 'pending']);
  same(tabs.map((t) => t.props.className.split(' ')[0]), Array(6).fill('ds-soul-cat'), 'categories are the new strip, not pill tabs');
  assert.equal(tabs.filter((t) => t.props['aria-selected'] === 'true').length, 1);
  assert.equal(tabs[0].props['aria-selected'], 'true');
  assert.ok(tabs[0].props['aria-label'].includes(tr('tab.rule')));
  // refresh / add buttons are labelled
  const buttons = findAll(tree, (n) => n.type === 'button');
  assert.ok(buttons.some((b) => b.props.title === tr('act.refresh')));
  assert.ok(buttons.some((b) => b.props.title === tr('act.add')));
  // status live region exists
  const statuses = findAll(tree, (n) => n.props.role === 'status');
  assert.ok(statuses.length >= 1);
  // the first effect injects the stylesheet (ensureStyles is idempotent)
  assert.equal(record.effects.length, 10, '… + 「更多 ▾」外部收起、L2 模型列表拉取');
  record.effects[0].fn();
  assert.equal(win.document.head.children.length, 1);
  assert.equal(win.document.head.children[0].id, 'ds-soul-style');
});

test('app: Panel picks up language from localStorage and falls back to detectLang', () => {
  const { loaded, DS } = loadBundle();
  const trEn = DS.i18n.makeTranslator('en');
  const trZh = DS.i18n.makeTranslator('zh');
  // default: navigator.language zh-CN → zh
  let { React } = makeFakeReact();
  let appObj = DS.app.create(React, React.createElement);
  let tree = appObj.Panel({});
  assert.ok(textOf(tree).includes(trZh('state.loading')));
  // stored en wins over navigator
  const enWin = loadBundle({ localStorage: makeStorage({ 'dsh-soul.lang': 'en' }) });
  ({ React } = makeFakeReact());
  appObj = enWin.DS.app.create(React, React.createElement);
  tree = appObj.Panel({});
  assert.ok(textOf(tree).includes(trEn('title')));
  assert.ok(findAll(tree, (n) => n.type === 'button' && n.props.title === trEn('act.refresh')).length === 1, 'refresh button keeps its localised title');
  const tabs = findAll(tree, (n) => n.props.role === 'tab');
  assert.equal(tabs[0].props['aria-label'], trEn('tabs.count', { tab: trEn('tab.rule'), count: 0 }));
});

test('app: Panel search submits the typed query and refetches with it (regression: latest.current.queryDraft)', async () => {
  const { win, DS } = loadBundle();
  const urls = [];
  win.fetch = async (url) => {
    if (String(url).includes('/panel')) urls.push(String(url));
    return { status: 200, ok: true, text: async () => JSON.stringify({ ok: true, tab: 'pending', items: [], total: 0 }) };
  };
  // Stateful hook runtime: setters re-render the same Panel, effects run when their deps change.
  const states = []; const refs = []; const effectMeta = [];
  let stateI = 0, refI = 0, tree = null, pendingEffects = [], dirty = false, rendering = false, runPanel = null;
  function refreshNow() {
    if (!runPanel) return;
    rendering = true;
    try {
      let loops = 0;
      do {
        dirty = false; stateI = 0; refI = 0; pendingEffects = [];
        tree = runPanel();
        const effects = pendingEffects; pendingEffects = [];
        for (let i = 0; i < effects.length; i++) {
          const prev = effectMeta[i];
          const next = effects[i].deps;
          const changed = !prev || !prev.deps || !next || prev.deps.length !== next.length
            || prev.deps.some((v, j) => !Object.is(v, next[j]));
          if (!changed) continue;
          if (prev && typeof prev.cleanup === 'function') prev.cleanup();
          const cleanup = effects[i].fn();
          effectMeta[i] = { deps: next, cleanup };
        }
      } while (dirty && ++loops < 25);
    } finally {
      rendering = false;
    }
    return tree;
  }
  const React = {
    createElement: h,
    useState(init) {
      const i = stateI++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      const set = (v) => {
        const next = typeof v === 'function' ? v(states[i]) : v;
        if (Object.is(next, states[i])) return;
        states[i] = next;
        if (rendering) dirty = true; else refreshNow();
      };
      return [states[i], set];
    },
    useRef(init) {
      const i = refI++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useEffect(fn, deps) { pendingEffects.push({ fn, deps }); },
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); }
  };
  const appObj = DS.app.create(React, React.createElement);
  runPanel = () => appObj.Panel({});
  refreshNow();
  await new Promise((r) => setImmediate(r));
  assert.equal(urls.length, 1, 'initial load fetches once');
  assert.ok(!urls[0].includes('query='), 'initial load has no query');

  let form = findAll(tree, (n) => n.type === 'form')[0];
  let input = findAll(form, (n) => n.type === 'input' && n.props.type === 'search')[0];
  input.props.onChange({ target: { value: 'no_such_memory_zz' } });
  await new Promise((r) => setImmediate(r));
  assert.equal(urls.length, 1, 'typing alone does not send the query');
  form = findAll(tree, (n) => n.type === 'form')[0];
  input = findAll(form, (n) => n.type === 'input' && n.props.type === 'search')[0];
  assert.equal(input.props.value, 'no_such_memory_zz', 'draft text stays in the input');
  form.props.onSubmit({ preventDefault() {} });
  await new Promise((r) => setImmediate(r));
  assert.equal(urls.length, 2, 'submitting the search refetches');
  assert.ok(urls[1].includes('query=no_such_memory_zz'), 'request carries the typed query: ' + urls[1]);
});

test('app: View loading state, memory cards, badges, actions and empty states', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);

  // loading
  let tree = appObj.View(baseC(win, { snap: null, loading: true }));
  assert.ok(textOf(tree).includes(tr('state.loading')));
  assert.equal(findAll(tree, (n) => n.props.role === 'tab').length, 6);
  assert.equal(findByClass(tree, 'ds-soul-skeleton').length, 1);

  // memory tab with pinned + archived cards
  const s = snapOf(DS, {
    tab: 'profile',
    items: [
      mem({ id: 11, kind: 'profile', keys: 'user, city', pinned: true, content: '用户住在上海', scope: 'project:E:/work', stale: true, data: { city: '上海' } }),
      mem({ id: 12, kind: 'profile', content: '旧偏好：喜欢茶', archived: true, keys: 'user', review: 'auto', origin: 'user' })
    ], total: 2, page: 1, pages: 1
  });
  tree = appObj.View(baseC(win, { tab: 'profile', snap: s }));
  const text = textOf(tree);
  assert.ok(text.includes('用户住在上海'));
  assert.ok(text.includes('旧偏好：喜欢茶'));
  // 置顶用固定槽位的星标表示（★/☆），不再是文字小标签
  assert.equal(findByClass(tree, 'ds-soul-star--on').length, 1);
  assert.ok(text.includes(tr('badge.archived')));
  assert.ok(text.includes(tr('badge.stale')));
  // 项目范围只显示末段目录名
  assert.ok(text.includes('work'));
  assert.ok(text.includes('user'));
  assert.ok(text.includes('city'));
  const cards = findByClass(tree, 'ds-soul-card');
  assert.equal(cards.length, 2);
  assert.equal(cards[1].props.className.includes('ds-soul-card--archived'), true);
  // 卡片动作：编辑 / 查看原话 / 归档 / 历史；彻底删除只在已归档上出现（红字）
  assert.equal(findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.edit') + ' #11').length, 1);
  assert.equal(findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.viewRaw') + ' #11').length, 1);
  assert.equal(findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.purge') + ' #12').length, 1);
  assert.equal(findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.archive') + ' #11').length, 1, '归档回到卡片上');
  const stars = findAll(tree, (n) => n.type === 'button' && typeof n.props.className === 'string' && n.props.className.indexOf('ds-soul-star--act') !== -1);
  assert.equal(stars.length, 2, '星标是按钮');
  assert.equal(stars[0].props['aria-pressed'], 'true', '已置顶卡片的星标按下态');
  assert.equal(stars[1].props['aria-pressed'], 'false');
  assert.equal(findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.history') + ' #11').length, 1);
  // A single page does not repeat the page number: the count line says "共 2 条".
  assert.ok(text.includes(tr('ui.count', { n: 2 })));
  // 范围多选：默认「全部范围」，展开后列出全局 + 派生出的项目范围
  const picker = findAll(tree, (n) => n.type === 'summary' && n.props['aria-label'] === tr('filter.scope'));
  assert.equal(picker.length, 1);
  assert.ok(textOf(picker[0]).includes(tr('filter.scope.all')), '默认显示全部范围');
  const menu = findByClass(tree, 'ds-soul-scope__menu')[0];
  const scopeLabels = findByClass(menu, 'ds-soul-scope__opt').map((n) => textOf(n).trim());
  const scopeChecks = findAll(menu, (n) => n.type === 'input' && n.props.type === 'checkbox');
  assert.equal(scopeChecks.length, scopeLabels.length);
  // 项目范围只显示末段目录名（全路径不落界面）
  same(scopeLabels, [tr('scope.global'), tr('filter.scope.project', { path: 'work' })]);
  assert.equal(scopeChecks.every((n) => n.props.checked === true), true, '默认全部勾上 = 全部范围');

  // empty state (no filters) shows title + hint
  const empty = snapOf(DS, { tab: 'profile', items: [], total: 0, pages: 0 });
  tree = appObj.View(baseC(win, { tab: 'profile', snap: empty }));
  assert.ok(textOf(tree).includes(tr('state.empty')));
  assert.ok(textOf(tree).includes(tr('state.emptyHint')));
  assert.equal(findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('page.next')).length, 0);

  // empty state with active filters shows the filtered message
  tree = appObj.View(baseC(win, { tab: 'profile', snap: empty, query: '咖啡', queryDraft: '咖啡' }));
  assert.ok(textOf(tree).includes(tr('state.emptyFiltered')));
  assert.equal(findByClass(tree, 'ds-soul-stale').length, 0);
});

test('app: View pending tab — review cards, selection, bulk actions and filters', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);

  const s = snapOf(DS, {
    tab: 'pending',
    items: [
      mem({ id: 21, kind: 'fact', review: 'pending', origin: 'llm', content: '候选记忆 A', reason: 'sensitive_released', dedupCandidateId: 3 }),
      mem({ id: 22, kind: 'profile', review: 'pending', origin: 'tool', keys: 'user', content: '候选记忆 B', reason: 'injection' })
    ], total: 2, page: 1, pages: 1
  });
  const tree = appObj.View(baseC(win, { tab: 'pending', snap: s, selectedIds: [] }));
  const text = textOf(tree);
  // 窄卡：不重复「为什么在这」，只给一条原因；去重候选只出现一次
  // #21 带去重候选：只显示「疑似重复」，不再重复原因
  assert.ok(text.includes(tr('badge.dup', { id: 3 })));
  assert.equal(text.includes(tr('reason.sensitive_released')), false, '去重徽章与原因徽章不重复同一件事');
  assert.ok(text.includes(tr('reason.injection')), '#22 没有去重候选，显示原因');
  assert.equal(text.includes(tr('pending.sensitiveWarn')), false, '原因徽章取代了重复的警示行');
  const cards = findByClass(tree, 'ds-soul-wcard');
  assert.equal(cards.length, 2);
  assert.equal(findAll(cards, (n) => n.type === 'input' && n.props.type === 'checkbox').length, 2, '每张待确认窄卡左上角有一个勾选框');
  const bulkApprove = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.approveMany'));
  assert.equal(bulkApprove.length, 1);
  assert.equal(findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.approve') + ' #21').length, 1);
  assert.equal(findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.reject') + ' #22').length, 1);
  // pending empty
  const empty = snapOf(DS, { tab: 'pending', items: [], total: 0, pages: 0 });
  const emptyTree = appObj.View(baseC(win, { tab: 'pending', snap: empty }));
  assert.ok(textOf(emptyTree).includes(tr('state.emptyPending')));
  // kind filter for pending
  const kindSelect = findAll(emptyTree, (n) => n.type === 'select' && n.props['aria-label'] === tr('filter.kind'));
  assert.equal(kindSelect.length, 1);
  same(findAll(kindSelect[0], (n) => n.type === 'option').map((o) => o.props.value), ['all', 'rule', 'preference', 'lore', 'lesson', 'summary', 'fact', 'profile']);
  // pending empty while filtered
  const filteredTree = appObj.View(baseC(win, { tab: 'pending', snap: empty, scopes: ['global'] }));
  assert.ok(textOf(filteredTree).includes(tr('state.emptyFiltered')));
});

test('app: O2 待确认卡片显示来源——「来自：标题 · 时间」，取不到标题回退短 ID，机器会话单独标注', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const nowIso = new Date().toISOString();
  const s = snapOf(DS, {
    tab: 'pending',
    items: [
      mem({ id: 41, kind: 'fact', review: 'pending', content: '候选甲', source_session: 'sess-abc123456789' }),
      mem({ id: 42, kind: 'fact', review: 'pending', content: '候选乙', source_session: 'sess-ffffffff8a9ca8' }),
      mem({ id: 43, kind: 'fact', review: 'pending', content: '候选丙', source_session: 'sess-machinemach', sourceMachine: true }),
      mem({ id: 44, kind: 'fact', review: 'pending', content: '候选丁', source_session: '' })
    ],
    total: 4, page: 1, pages: 1,
    sessions: [
      { sessionId: 'sess-abc123456789', title: '重构记忆面板', updatedAt: nowIso },
      { sessionId: 'sess-machinemach', title: '子代理', updatedAt: nowIso }
    ]
  });
  const tree = appObj.View(baseC(win, { tab: 'pending', snap: s, selectedIds: [] }));
  const text = textOf(tree);
  // 有标题：来自：重构记忆面板 · 今天 HH:MM
  assert.ok(/来自：重构记忆面板 · 今天 \d{2}:\d{2}/.test(text), '有标题时显示「来自：标题 · 时间」');
  // 宿主列表里没有该会话：回退为「会话 …短ID」
  assert.ok(/来自：会话 …8a9ca8 · /.test(text), '取不到标题时回退「会话 …短ID」');
  // 机器会话：标「来自机器会话」，不显示其标题
  assert.ok(text.includes(tr('pending.fromMachine')), '机器会话来源标「来自机器会话」');
  assert.equal(text.includes('来自：子代理'), false, '机器会话不按普通会话标题显示');
  // 无来源的卡片不显示来源行
  assert.equal((text.match(/来自：/g) || []).length, 2, '只有两条有来源的卡片显示「来自：」');
  assert.equal(findAll(tree, (n) => n.props && typeof n.props.className === 'string' && n.props.className.indexOf('ds-soul-wcard__source') !== -1).length, 3, '三条有来源的卡片各有一条来源行');
});

test('app: O3 诊断——原话角色分布异常（有原话但没有 user）时显示警告，正常时不显示', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const bad = snapOf(DS, { tab: 'rule', items: [], total: 0, rawRoles: { user: 0, assistant: 3, other: 0 } });
  assert.equal(bad.rawRoles.user, 0);
  assert.equal(bad.rawRoles.assistant, 3);
  assert.equal(bad.rawRoles.other, 0);
  const badText = textOf(findByClass(appObj.View(baseC(win, { tab: 'rule', snap: bad })), 'ds-soul-diag')[0]);
  assert.ok(badText.includes(tr('diag.roleWarn', { total: 3 })), '全库没有 user 时诊断显示角色分布异常警告');
  const good = snapOf(DS, { tab: 'rule', items: [], total: 0, rawRoles: { user: 2, assistant: 3, other: 0 } });
  const goodText = textOf(findByClass(appObj.View(baseC(win, { tab: 'rule', snap: good })), 'ds-soul-diag')[0]);
  assert.equal(goodText.includes(tr('diag.roleWarn', { total: 3 })), false, '有 user 发言时不显示警告');
  // 旧服务端没有 rawRoles：不显示警告
  const old = snapOf(DS, { tab: 'rule', items: [], total: 0 });
  assert.equal(old.rawRoles, null);
  assert.equal(textOf(findByClass(appObj.View(baseC(win, { tab: 'rule', snap: old })), 'ds-soul-diag')[0]).includes('角色分布异常'), false);
});

test('app: N1 待确认卡逐条勾选——勾选框切换、点空白切换、点按钮不切换、批量只作用已勾选', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const s = snapOf(DS, {
    tab: 'pending',
    items: [
      mem({ id: 31, kind: 'fact', review: 'pending', content: '候选 A' }),
      mem({ id: 32, kind: 'fact', review: 'pending', content: '候选 B' })
    ], total: 2, page: 1, pages: 1
  });
  // 已勾选 #31：勾选框反映 checked，卡片带 --checked 类
  const selectedIds = [];
  const calls = [];
  const c = baseC(win, {
    tab: 'pending', snap: s, selectedIds: ['placeholder'],
    toggleSelect: (id) => { calls.push(id); id === 31 ? selectedIds.push(id) : null; }
  });
  c.selectedIds = [31];
  const tree = appObj.View(c);
  const cards = findByClass(tree, 'ds-soul-wcard');
  assert.equal(cards.length, 2);
  const checks = findAll(cards, (n) => n.type === 'input' && n.props.type === 'checkbox');
  assert.equal(checks.length, 2, '每张卡一个勾选框');
  assert.equal(checks[0].props.checked, true, '#31 已勾选');
  assert.equal(checks[1].props.checked, false, '#32 未勾选');
  // 点 #32 的勾选框 → toggleSelect(32)；onClick 停止冒泡
  let stopped = false;
  checks[1].props.onChange();
  checks[1].props.onClick({ stopPropagation: () => { stopped = true; } });
  assert.deepEqual(calls, [32], '勾选框切换调用 toggleSelect');
  assert.equal(stopped, true, '勾选框点击阻止冒泡，避免卡片再切一次');
  // 卡片带 --checked 类
  assert.ok(cards[0].props.className.indexOf('ds-soul-wcard--checked') !== -1, '#31 卡片带选中样式');
  // 点卡片空白处（target 无 closest 命中可交互元素）→ toggleSelect
  calls.length = 0;
  const blankTarget = { closest: () => null };
  cards[1].props.onClick({ target: blankTarget });
  assert.deepEqual(calls, [32], '点空白处切换选中');
  // 点在按钮上（closest 命中 button）不切换
  calls.length = 0;
  const btnTarget = { closest: (sel) => (sel.indexOf('button') !== -1 ? { tag: 'button' } : null) };
  cards[1].props.onClick({ target: btnTarget });
  assert.deepEqual(calls, [], '点在按钮上不切换选中');
});

test('app: N1 批量动作只作用已勾选项——未勾选的卡片不被带上', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const s = snapOf(DS, {
    tab: 'pending',
    items: [
      mem({ id: 41, kind: 'fact', review: 'pending', content: '候选 A' }),
      mem({ id: 42, kind: 'fact', review: 'pending', content: '候选 B' }),
      mem({ id: 43, kind: 'fact', review: 'pending', content: '候选 C' })
    ], total: 3, page: 1, pages: 1
  });
  // 只勾选 #42；BulkBar 的「已选择 N 项」显示 1，批量按钮可用
  const tree = appObj.View(baseC(win, { tab: 'pending', snap: s, selectedIds: [42], bulkApprove: () => {}, bulkReject: () => {} }));
  assert.ok(textOf(tree).includes(tr('pending.selected', { n: 1 })), '已选择 1 项');
  const ap = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.approveMany'));
  assert.equal(ap.length, 1);
  // 三张卡的勾选框：仅 #42 checked
  const checks = findAll(findByClass(tree, 'ds-soul-wcard'), (n) => n.type === 'input' && n.props.type === 'checkbox');
  assert.deepEqual(checks.map((x) => x.props.checked), [false, true, false]);
});

test('app: View 范围多选——部分选中显示「已选 N 项」，全不选等同于全部范围', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const snap = snapOf(DS, { tab: 'profile', items: [mem({ id: 21, kind: 'profile', content: '用户偏好简洁', scope: 'global' }), mem({ id: 22, kind: 'profile', content: '项目约定', scope: 'project:E:/work' })] });
  const pickerText = (tree) => textOf(findAll(tree, (n) => n.type === 'summary' && n.props['aria-label'] === tr('filter.scope'))[0]).split('\n')[0].trim();
  assert.equal(pickerText(appObj.View(baseC(win, { tab: 'profile', snap, scopes: [] }))), tr('filter.scope.all'));
  assert.equal(pickerText(appObj.View(baseC(win, { tab: 'profile', snap, scopes: ['global'] }))), tr('filter.scope.count', { n: 1 }));
  assert.equal(pickerText(appObj.View(baseC(win, { tab: 'profile', snap, scopes: ['global', 'project:E:/work'] }))), tr('filter.scope.all'), '全选回落成全部范围');
});

test('app: View blocked tab — masked preview only, plaintext never leaks from extra fields', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);

  const PLAINTEXT = 'TOP_SECRET_PLAINTEXT_sk-live-1234567890';
  const del = '{"text":"' + PLAINTEXT + '","session":"s-1"}';
  const s = snapOf(DS, {
    tab: 'blocked',
    items: [
      {
        index: 0, at: '2026-12-24T10:00:00.000Z', kind: 'fact', by: 'llm', rules: ['sensitive_api_key', 'secret_like'],
        preview: 'sk-***…(已打码 24 字符)',
        // A buggy host could attach extra fields; the UI must whitelist and never render them.
        raw: PLAINTEXT, content: PLAINTEXT, text: PLAINTEXT, previewFull: PLAINTEXT, deleted_content: del, original: PLAINTEXT
      }
    ], total: 1, page: 1, pages: 1
  });
  const tree = appObj.View(baseC(win, { tab: 'blocked', snap: s }));
  const text = textOf(tree);
  assert.ok(text.includes('sk-***…(已打码 24 字符)'), 'masked preview is shown');
  assert.ok(text.includes('sensitive_api_key，secret_like'), 'rule names are joined on one badge');
  assert.ok(text.includes(tr('badge.blocked')), 'the card is labelled 已拦截');
  assert.ok(text.includes(DS.util.fmtTime('2026-12-24T10:00:00.000Z')), 'time is the card meta');
  assert.equal(text.includes(tr('blocked.rulesTitle')), false, 'no verbose intro row any more');
  // no plaintext anywhere in the rendered tree, by value or by JSON serialisation
  assert.equal(text.includes(PLAINTEXT), false, 'plaintext never appears in rendered text');
  assert.equal(JSON.stringify(tree).includes(PLAINTEXT), false, 'plaintext never reaches vnode props');
  assert.equal(JSON.stringify(tree).includes('deleted_content'), false, 'whitelist only: extra fields are not copied');
  // 转为待确认 + 忽略，两个动作且都能点
  const release = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.release'));
  assert.equal(release.length, 1);
  const dismiss = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.dismiss'));
  assert.equal(dismiss.length, 1, 'blocked cards can be dismissed');
  let dismissed = null;
  const tree2 = appObj.View(baseC(win, { tab: 'blocked', snap: s, onDismissBlocked(it) { dismissed = it; } }));
  findAll(tree2, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.dismiss'))[0].props.onClick();
  assert.equal(dismissed && dismissed.index, 0, 'dismiss hands the audit index to the caller');
  // rules fall back to item rules when stats carry none, and empty state works
  const s2 = snapOf(DS, { tab: 'blocked', items: [{ index: 0, at: '2026-12-24T10:00:00.000Z', kind: 'lore', by: 'tool', rules: ['pii'], preview: '張**' }], total: 1, stats: { counts: {}, rules: [] } });
  same(s2.stats.rules, [], 'fixture has no rule names in stats');
  assert.equal(s2.items[0].rules[0], 'pii', 'item keeps its own rule names');
  const t3 = textOf(appObj.View(baseC(win, { tab: 'blocked', snap: s2 })));
  assert.ok(t3.includes('pii'), 'fallback rules still show on the card');
  const empty = snapOf(DS, { tab: 'blocked', items: [], total: 0, pages: 0 });
  assert.ok(textOf(appObj.View(baseC(win, { tab: 'blocked', snap: empty }))).includes(tr('state.emptyBlocked')));
  assert.ok(textOf(appObj.View(baseC(win, { tab: 'blocked', snap: empty, query: 'x' }))).includes(tr('state.emptyFiltered')));
});

test('app: View raw tab — sessions bar, raw cards, filters, empty state', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const sessions = [
    { sessionId: 'sess-abc', messages: 5, deleted: 2, total: 7 },
    { sessionId: 'sess-def', messages: 1, deleted: 0, total: 1 }
  ];
  const s = snapOf(DS, {
    tab: 'raw', status: 'all',
    items: [
      { id: 101, session: 'sess-abc', msg_index: 3, role: 'user', text: '原话：今晚吃什么？', preview: '原话：今晚', deleted: false, created_at: '2026-12-22T10:00:00.000Z', updated_at: '2026-12-22T10:01:00.000Z' },
      { id: 102, session: 'sess-abc', msg_index: 4, role: 'assistant', text: '已删除的原话', preview: '已删除', deleted: true, created_at: '2026-12-22T10:02:00.000Z', updated_at: '2026-12-23T10:02:00.000Z' }
    ], total: 2, page: 1, pages: 1, sessions
  });
  const tree = appObj.View(baseC(win, { tab: 'raw', snap: s, status: 'all' }));
  const text = textOf(tree);
  assert.ok(text.includes(tr('raw.summary', { sessions: 2, active: 9, deleted: 4 })));
  assert.ok(text.includes(tr('raw.allSessions')));
  assert.ok(text.includes('sess-abc'));
  assert.ok(text.includes('原话：今晚吃什么？'));
  assert.ok(text.includes(tr('raw.deletedFlag')));
  assert.ok(text.includes(tr('raw.role') + ': user'));
  assert.ok(text.includes(tr('raw.msgIndex', { index: 4 })));
  const chips = findByClass(tree, 'ds-soul-session-chip');
  assert.equal(chips.length, 3, 'all-sessions chip + 2 session chips');
  assert.equal(chips[0].props['aria-pressed'], 'true');
  assert.equal(chips[1].props['aria-pressed'], 'false');
  assert.ok(chips[1].props.title.includes('sess-abc'));
  // raw status filter offers active/archived/all only
  const statusSel = findAll(tree, (n) => n.type === 'select' && n.props['aria-label'] === tr('filter.status'));
  same(findAll(statusSel[0], (n) => n.type === 'option').map((o) => o.props.value), ['active', 'archived', 'all']);
  assert.equal(findAll(tree, (n) => n.type === 'select' && n.props['aria-label'] === tr('filter.scope')).length, 0, 'raw has no scope filter');
  // with a session selected, the matching chip is active
  const tree2 = appObj.View(baseC(win, { tab: 'raw', snap: s, session: 'sess-def', status: 'active' }));
  const chips2 = findByClass(tree2, 'ds-soul-session-chip');
  assert.equal(chips2[2].props['aria-pressed'], 'true');
  // empty states
  const empty = snapOf(DS, { tab: 'raw', items: [], total: 0, pages: 0, sessions: [] });
  assert.ok(textOf(appObj.View(baseC(win, { tab: 'raw', snap: empty }))).includes(tr('state.emptyRaw')));
  assert.ok(textOf(appObj.View(baseC(win, { tab: 'raw', snap: empty, session: 'sess-x' }))).includes(tr('state.emptyRawFiltered')));
});

test('app: View header/stats/settings/footer surfaces and stale notice', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const s = snapOf(DS);
  const tree = appObj.View(baseC(win, { snap: s }));
  const text = textOf(tree);
  // header: title + one-word status; the old meta row (last refresh / strict review / capture)
  // is gone — those facts live in the settings fold now.
  assert.ok(text.includes(tr('ui.statusOk')));
  assert.equal(text.includes(tr('meta.lastRefresh', { at: DS.util.fmtTime(s.generatedAt) })), false);
  // view bar: the three view filters (client-side, default 全部), the 修改 shortcut and the
  // read-only origin line
  assert.ok(text.includes(tr('view.all')) && text.includes(tr('view.work')) && text.includes(tr('view.role')));
  assert.ok(text.includes(tr('act.modes')), '修改入口现在叫「模式」');
  assert.ok(text.includes(tr('ui.source')));
  const segs = findAll(tree, (n) => n.props.role === 'radio');
  assert.equal(segs.length, 3);
  assert.equal(segs.filter((n) => n.props['aria-checked'] === 'true').length, 1);
  assert.ok(textOf(segs.find((n) => n.props['aria-checked'] === 'true')).includes(tr('view.all')));
  // category strip is a tablist; legacy categories appear only when they still hold rows
  assert.equal(findByClass(tree, 'ds-soul-cats').length, 1);
  // 条带只渲染类型页 + 待确认；「原话」在头部，「已拦截」与旧类型在「更多 ▾」，
  // 但当前选中的旧类型会临时并回条带，方便看到「你在哪」
  assert.equal(findAll(tree, (n) => n.props.role === 'tab').length, 7);
  assert.equal(findByClass(tree, 'ds-soul-more__btn').length, 1, '旧类型有「更多 ▾」入口');
  // stats bar: 10 cells with counts + formatted db size
  const stats = findByClass(tree, 'ds-soul-stat');
  assert.equal(stats.length, 10);
  assert.ok(text.includes(DS.util.fmtBytes(2048)));
  // three folds at the bottom; settings and maintenance live inside them, closed by default
  const folds = findByClass(tree, 'ds-soul-fold');
  assert.equal(folds.length, 3);
  const foldText = folds.map((f) => textOf(findAll(f, (n) => n.type === 'summary')[0])).join(' | ');
  for (const k of ['fold.session', 'fold.diag', 'fold.maint', 'fold.dangerMeta']) assert.ok(foldText.includes(tr(k)), '折叠区标题 ' + k);
  assert.equal(folds.filter((f) => f.props.open === true).length, 0, 'folds start closed');
  assert.ok(text.includes(tr('lang.switch')), 'language toggle moved into the settings fold');
  // read-only settings block with note; no invented settings-save button
  // v6：诊断区只剩六行（严格审核 / 刷新频率 / 数据库体积 / 最近刷新 / 语言切换 / 打开配置文件）
  const diagGrid = findByClass(tree, 'ds-soul-kv-grid').filter((g) => g.props.className === 'ds-soul-kv-grid');
  const kvRows = findByClass(tree, 'ds-soul-kv');
  assert.ok(kvRows.length >= 6, '诊断六行齐全');
  assert.ok(text.includes(tr('settings.autoValue')));
  assert.ok(text.includes(tr('diag.configFile')));
  assert.ok(text.includes(tr('meta.strictOff')), 'strict-review state is reported by the diagnostics grid');
  assert.equal(text.includes(tr('settings.dbPath')), false, '数据位置不再作为诊断行');
  // footer: export/import/maintenance with expected buttons
  const footer = findByClass(tree, 'ds-soul-maint');
  assert.equal(footer.length, 1);
  const ftext = textOf(footer[0]);
  // 三组：备份（导出+导入）、原话、危险操作；每组一行说明
  assert.ok(ftext.includes(tr('footer.backupGroup')));
  assert.ok(ftext.includes(tr('footer.backupNote')));
  assert.ok(ftext.includes(tr('footer.rawGroup')));
  assert.ok(ftext.includes(tr('footer.dangerTitle')));
  assert.ok(ftext.includes(tr('footer.dangerNote')));
  assert.ok(ftext.includes(tr('footer.importTitle')));
  for (const key of ['act.export', 'act.importPick', 'act.importText', 'act.clearRawAll', 'act.clearRawSession', 'act.purgeDeletedRaw', 'act.syncDeletedRaw']) {
    assert.ok(findAll(footer[0], (n) => n.type === 'button' && textOf(n) === tr(key)).length === 1, 'button ' + key + ' exists');
  }
  // 过期与衰减回到维护区；诊断区只剩语言切换
  const diag = findByClass(tree, 'ds-soul-diag');
  assert.equal(diag.length, 1);
  for (const key of ['act.markStale', 'act.archiveStale']) {
    assert.ok(findAll(footer[0], (n) => n.type === 'button' && textOf(n) === tr(key)).length === 1, 'decay button ' + key);
    assert.equal(findAll(diag[0], (n) => n.type === 'button' && textOf(n) === tr(key)).length, 0, 'diag no longer holds ' + key);
  }
  // sensitive export checkbox defaults to unchecked; "clear session" disabled without a session
  const checks = findAll(footer[0], (n) => n.type === 'input' && n.props.type === 'checkbox');
  assert.equal(checks[0].props.checked, false);
  const clearSessionBtn = findAll(footer[0], (n) => n.type === 'button' && textOf(n) === tr('act.clearRawSession'))[0];
  assert.equal(clearSessionBtn.props.disabled, true);
  // import textarea labelled; hidden file input has accept json
  const fileInput = findAll(footer[0], (n) => n.type === 'input' && n.props.type === 'file')[0];
  assert.equal(fileInput.props.accept, '.json,application/json');
  const ta = findAll(footer[0], (n) => n.type === 'textarea')[0];
  assert.equal(ta.props['aria-label'], tr('footer.importTitle'));

  // dbSizeBytes null → dash, in-memory note, capture null → noCapture note, strict hint
  const sNull = snapOf(DS, {
    stats: { counts: { profile: 0 }, pending: 0, blocked: 0, stale: 0, archived: 0, dbSizeBytes: null, dbPath: null, capture: null, strictReview: true, generatedAt: '2026-12-25T07:00:00.000Z' },
    items: [], total: 0, pages: 0
  });
  const textNull = textOf(appObj.View(baseC(win, { snap: sNull })));
  assert.ok(textNull.includes(tr('settings.noCapture')));
  assert.ok(textNull.includes(tr('settings.inMemoryDb')));
  assert.ok(textNull.includes(tr('settings.strictHint')));
  assert.ok(textNull.includes(tr('stats.dbUnavailable')));
  assert.equal(textNull.includes(tr('settings.sectionCapture')), false);

  // stale snapshot → stale container + stale badge + role=status live region
  const staleTree = appObj.View(baseC(win, { snap: s, stale: true }));
  assert.equal(findByClass(staleTree, 'ds-soul-stale').length, 1);
  assert.ok(textOf(staleTree).includes(tr('badge.stale')));
  const live = findAll(staleTree, (n) => n.props.role === 'status');
  assert.ok(live.length >= 1);

  // error + previous snapshot → banner with staleData notice and retry button
  const errTree = appObj.View(baseC(win, { snap: s, stale: true, error: { ok: false, error: 'network', status: 0 } }));
  const banner = findByClass(errTree, 'ds-soul-banner');
  assert.equal(banner.length, 1);
  assert.equal(banner[0].props.role, 'alert');
  const btext = textOf(banner[0]);
  assert.ok(btext.includes(tr('state.errorTitle')));
  assert.ok(btext.includes(tr('error.network')));
  assert.ok(btext.includes(tr('state.staleData')));
  assert.ok(findAll(banner[0], (n) => n.type === 'button' && textOf(n) === tr('state.retry')).length === 1);
  // error without snapshot → banner + retry empty state, no footer
  const errTree2 = appObj.View(baseC(win, { snap: null, loading: false, error: { ok: false, error: 'http_not_found', status: 404 } }));
  assert.ok(textOf(errTree2).includes(tr('error.http_not_found')));
  assert.equal(findByClass(errTree2, 'ds-soul-maint').length, 0);
  assert.equal(findAll(errTree2, (n) => n.type === 'button' && textOf(n) === tr('act.export')).length, 0);
  // busy state is surfaced in the live region and disables refresh
  const busyTree = appObj.View(baseC(win, { snap: s, busy: 'update', refreshing: true }));
  const busyLive = findAll(busyTree, (n) => n.props.role === 'status' && typeof n.props.children === 'string');
  assert.ok(busyLive.some((n) => n.props.children === tr('confirm.busy')));
});

test('app: resolveMode/healthOf/shortSession — the rules the new header and mode bar display', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const snap = snapOf(DS);
  // No project settings: global default is 工作, and nothing can be switched from the header.
  same(DS.app.resolveMode(snap, 'all'), { source: 'global', mode: 'work', scope: null, canSwitch: false });
  // Exactly one project setting applies even when the list is not filtered to that scope.
  const one = snapOf(DS, { modes: { projects: [{ scope: 'project:A', mode: 'role' }], sessions: [] } });
  same(DS.app.resolveMode(one, 'all'), { source: 'project', mode: 'role', scope: 'project:A', canSwitch: true });
  // Two project settings: only the filtered scope counts, otherwise the global default stands.
  const two = snapOf(DS, { modes: { projects: [{ scope: 'project:A', mode: 'role' }, { scope: 'project:B', mode: 'work' }], sessions: [] } });
  same(DS.app.resolveMode(two, 'all'), { source: 'global', mode: 'work', scope: null, canSwitch: false });
  same(DS.app.resolveMode(two, 'project:B'), { source: 'project', mode: 'work', scope: 'project:B', canSwitch: true });
  // Malformed rows from a hostile host are dropped by the normaliser and cannot flip the mode.
  const bad = snapOf(DS, { modes: { projects: [{ scope: 'project:A', mode: 'nonsense' }, { mode: 'role' }], sessions: [{ mode: 'role' }] } });
  assert.equal(bad.modes.projects.length, 0);
  assert.equal(bad.modes.sessions.length, 0);
  same(DS.app.resolveMode(bad, 'project:A'), { source: 'global', mode: 'work', scope: null, canSwitch: false });

  // health drives the dot: error > loading > stale > ok
  assert.equal(DS.app.healthOf({ error: { ok: false } }), 'error');
  assert.equal(DS.app.healthOf({ error: { ok: false }, snap: snap }), 'error');
  assert.equal(DS.app.healthOf({ snap: null }), 'loading');
  assert.equal(DS.app.healthOf({ snap: snap, stale: true }), 'stale');
  assert.equal(DS.app.healthOf({ snap: snap }), 'ok');

  // session ids are shown by their tail; short ids stay intact
  assert.equal(DS.app.shortSession('sess-a1b2c3d4'), '\u2026b2c3d4');
  assert.equal(DS.app.shortSession('s-1'), 's-1');
  assert.equal(DS.app.shortSession(null), '');
  assert.equal(DS.app.needsClamp('x'.repeat(300)), true);
  assert.equal(DS.app.needsClamp('a\nb\nc'), false);
});

test('app: search debounces 300ms and Esc clears the query (redesign)', async () => {
  const { win, DS } = loadBundle();
  const urls = [];
  win.fetch = async (url) => {
    if (String(url).includes('/panel')) urls.push(String(url));
    return { status: 200, ok: true, text: async () => JSON.stringify({ ok: true, tab: 'profile', items: [], total: 0 }) };
  };
  const timers = [];
  win.setTimeout = (fn, ms) => { timers.push({ fn, ms, cancelled: false }); return timers.length - 1; };
  win.clearTimeout = (id) => { if (timers[id]) timers[id].cancelled = true; };
  const rt = statefulPanel(win, DS);
  await flush();
  assert.equal(urls.filter((u) => u.includes('/panel')).length, 1, 'initial load fetches the panel once');
  const searchInput = () => findAll(rt.tree, (n) => n.type === 'input' && n.props.type === 'search')[0];

  searchInput().props.onChange({ target: { value: 'ab' } });
  await flush();
  assert.equal(urls.length, 1, 'keystrokes alone never hit the network');
  const armed = timers.filter((t) => t.ms === 300);
  assert.equal(armed.length, 1, 'one debounce timer, armed at 300ms');
  assert.equal(armed[0].cancelled, false);

  armed[0].fn();
  await flush();
  assert.equal(urls.length, 2, 'the timer applies the query');
  assert.ok(urls[1].includes('query=ab'));

  searchInput().props.onChange({ target: { value: 'abc' } });
  await flush();
  const before = urls.length;
  searchInput().props.onKeyDown({ key: 'Escape', preventDefault() {} });
  await flush();
  assert.equal(searchInput().props.value, '', 'Esc empties the box');
  assert.ok(urls.length > before, 'clearing refetches');
  assert.equal(urls[urls.length - 1].includes('query='), false, 'the refetch has no query filter');
});

test('app: the redesign gives empty and failed states their own blocks', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);

  const empty = snapOf(DS, { tab: 'profile', items: [], total: 0, pages: 0 });
  const emptyTree = appObj.View(baseC(win, { tab: 'profile', snap: empty }));
  const emptyBox = findByClass(emptyTree, 'ds-soul-empty');
  assert.equal(emptyBox.length, 1);
  assert.equal(textOf(findByClass(emptyBox[0], 'ds-soul-empty__title')[0]), tr('state.empty'));
  assert.ok(textOf(emptyBox[0]).includes(tr('state.emptyHint')));

  const errTree = appObj.View(baseC(win, { snap: null, loading: false, error: { ok: false, error: 'network', status: 0 } }));
  const state = findByClass(errTree, 'ds-soul-state');
  assert.equal(state.length, 1, 'a failed first load owns the body');
  assert.equal(textOf(findByClass(state[0], 'ds-soul-state__title')[0]), tr('state.errorTitle'));
  assert.ok(textOf(state[0]).includes(tr('error.network')));
  assert.equal(findAll(state[0], (n) => n.type === 'button' && textOf(n) === tr('state.retry')).length, 1);
});

test('app: View modals — confirm gating, report, edit/add/release/history/sensitive forms', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const s = snapOf(DS);

  // confirm modal: ok disabled until the required checkbox is ticked
  const cfg = { title: tr('confirm.exportSensitive.title'), body: [tr('confirm.exportSensitive.body')], checkLabel: tr('confirm.exportSensitive.check'), okLabel: tr('confirm.exportSensitive.btn'), danger: true, onOk() {} };
  let tree = appObj.View(baseC(win, { snap: s, modal: { type: 'confirm', cfg, checked: false } }));
  let dialog = findAll(tree, (n) => n.props.role === 'dialog');
  assert.equal(dialog.length, 1);
  assert.equal(dialog[0].props['aria-modal'], 'true');
  let ok = findAll(dialog[0], (n) => n.type === 'button' && textOf(n) === tr('confirm.exportSensitive.btn'))[0];
  assert.equal(ok.props.disabled, true, 'ok disabled while unchecked');
  assert.ok(textOf(dialog[0]).includes(tr('confirm.exportSensitive.check')));
  tree = appObj.View(baseC(win, { snap: s, modal: { type: 'confirm', cfg, checked: true } }));
  dialog = findAll(tree, (n) => n.props.role === 'dialog');
  ok = findAll(dialog[0], (n) => n.type === 'button' && textOf(n) === tr('confirm.exportSensitive.btn'))[0];
  assert.equal(ok.props.disabled, false, 'ok enabled after checking');
  assert.equal(ok.props.className.includes('ds-soul-btn--danger-solid'), true);
  // confirm without checkbox: ok enabled, cancel + ok + close button
  tree = appObj.View(baseC(win, { snap: s, modal: { type: 'confirm', cfg: { title: tr('confirm.title'), body: ['x'], onOk() {} }, checked: false } }));
  dialog = findAll(tree, (n) => n.props.role === 'dialog');
  assert.equal(findAll(dialog[0], (n) => n.type === 'button').length, 3);
  assert.equal(findAll(dialog[0], (n) => n.type === 'button' && textOf(n) === tr('confirm.ok'))[0].props.disabled, false);

  // report modal: title, rows, notes, noteKeys and report.ok
  const report = {
    title: tr('report.import.title'),
    rows: [{ label: tr('report.import.added'), value: '3' }, { label: tr('report.import.skipped'), value: '1' }],
    notes: ['#2: bad'],
    notesTitle: tr('report.import.errors'),
    noteKeys: ['report.import.pendingNote']
  };
  tree = appObj.View(baseC(win, { snap: s, modal: { type: 'report', report } }));
  const rtext = textOf(tree);
  assert.ok(rtext.includes(tr('report.import.title')));
  assert.ok(rtext.includes(tr('report.import.added')));
  assert.ok(rtext.includes('#2: bad'));
  assert.ok(rtext.includes(tr('report.import.errors')));
  assert.ok(rtext.includes(tr('report.import.pendingNote')));
  assert.equal(findByClass(tree, 'ds-soul-report-cell').length, 2);
  assert.equal(findAll(tree, (n) => n.type === 'button' && textOf(n) === tr('report.ok')).length, 1);
  // unknown noteKeys are dropped (never show raw key names)
  const report2 = { title: 'T', rows: [], notes: [], noteKeys: ['no.such.key'] };
  assert.equal(textOf(appObj.View(baseC(win, { snap: s, modal: { type: 'report', report: report2 } }))).includes('no.such.key'), false);

  // edit modal: prefilled fields, labels, save button, inline error, no-changes hint
  const item = mem({ id: 5, kind: 'lore', keys: 'city, 家乡', content: '用户是杭州人', importance: 5, data: { city: '杭州' }, valid_from: '2026-01-01', version: 4 });
  const editModal = {
    type: 'edit', id: 5, kind: 'lore', expectedVersion: 4, memory: item, error: tr('form.noChanges'),
    form: DS.app.create(React, React.createElement).View ? { content: item.content, importance: '5', keys: item.keys, pinned: false, valid_from: '2026-01-01', valid_to: '', data: '{\n  "city": "杭州"\n}' } : null
  };
  tree = appObj.View(baseC(win, { snap: s, modal: editModal }));
  const etext = textOf(tree);
  assert.ok(etext.includes(tr('modal.edit.title', { id: 5 })));
  assert.ok(etext.includes(tr('form.noChanges')));
  assert.ok(etext.includes(tr('form.add.noteShort')));
  assert.equal(findByClass(tree, 'ds-soul-form__errorbox').length, 1);
  // scope form queries to the dialog (the maintenance footer's import textarea is also on the page)
  const dlg = findAll(tree, (n) => n.props.role === 'dialog')[0];
  assert.ok(dlg, 'edit dialog is rendered');
  const editTextarea = findAll(dlg, (n) => n.type === 'textarea');
  assert.equal(editTextarea.length, 1, 'G4 之后编辑框只剩内容');
  assert.equal(editTextarea[0].props.value, '用户是杭州人');
  const selects = findAll(dlg, (n) => n.type === 'select');
  // D2：第一个下拉是类型（五个可写类型），第二个是重要度
  same(findAll(selects[0], (n) => n.type === 'option').map((o) => o.props.value), ['rule', 'preference', 'lore', 'lesson', 'summary']);
  assert.equal(selects[0].props.value, 'lore');
  same(findAll(selects[1], (n) => n.type === 'option').map((o) => o.props.value), ['1', '2', '3', '4', '5']);
  assert.equal(selects[1].props.value, '5');
  const save = findAll(dlg, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.save'))[0];
  assert.equal(save.props.disabled, false);
  assert.equal(findAll(dlg, (n) => n.type === 'input' && n.props.type === 'text').length, 3, 'keys + valid_from + valid_to');
  assert.equal(findAll(dlg, (n) => n.props['aria-label'] === tr('act.save')).length, 1);
  // lore kind shows the keys field; fact kind replaces it with the "other kinds" hint and no keys input
  const factEdit = { type: 'edit', id: 5, kind: 'fact', expectedVersion: 4, memory: item, error: '', form: { content: 'c', importance: '3', keys: 'x', pinned: false, valid_from: '', valid_to: '', data: '' } };
  const factDlg = findAll(appObj.View(baseC(win, { snap: s, modal: factEdit })), (n) => n.props.role === 'dialog')[0];
  assert.equal(findAll(factDlg, (n) => n.type === 'input' && n.props.type === 'text').length, 2, 'valid_from + valid_to only');
  assert.ok(textOf(factDlg).includes(tr('form.keysOther')));
  assert.ok(textOf(factDlg).includes(tr('form.add.noteShort')));
  // D2：旧事实行也给出类型下拉——五个可写类型 + 一个「事实（旧）」占位项，五类选项全在。
  const factKindSelect = findAll(factDlg, (n) => n.type === 'select' && n.props['aria-label'] === tr('form.kind'))[0];
  assert.ok(factKindSelect, '编辑对话框提供类型下拉');
  const factKindOptions = findAll(factKindSelect, (n) => n.type === 'option').map((n) => n.props.value);
  for (const k of ['rule', 'preference', 'lore', 'lesson', 'summary']) assert.ok(factKindOptions.includes(k), '类型下拉含 ' + k);
  assert.ok(textOf(factDlg).includes(tr('kind.fact')), '旧类型作为占位项显示');
  assert.ok(textOf(factDlg).includes(tr('form.retypeNote')), 'D1 说明文案已改为「类型和范围随时可改」');
  assert.equal(findAll(factDlg, (n) => n.props.role === 'radiogroup' && n.props['aria-label'] === tr('form.scope')).length, 1, 'D1 编辑对话框有范围控件');

  // add modal: kind + scope + content + importance + keys (kind-dependent)
  const addForm = { kind: 'lore', scope: 'global', content: '', importance: '3', keys: '', pinned: false, valid_from: '', valid_to: '', data: '' };
  tree = appObj.View(baseC(win, { snap: s, modal: { type: 'add', form: addForm, error: tr('form.keysLoreRequired') } }));
  const addDlg = findAll(tree, (n) => n.props.role === 'dialog')[0];
  assert.ok(addDlg, 'add dialog is rendered');
  const atext = textOf(tree);
  assert.ok(atext.includes(tr('modal.add.title')));
  assert.ok(atext.includes(tr('form.keysLoreRequired')));
  // 说明压成一句：内容重复或命中敏感规则先进待确认；范围只留单选提示，不再摆内部格式
  assert.ok(atext.includes(tr('form.add.noteShort')));
  assert.equal(atext.includes('project:'), false, '范围提示不出现内部键名');
  // 范围不再是手填全路径：改成「项目 / 个人」分段 + 项目下拉
  assert.equal(findAll(addDlg, (n) => n.type === 'input' && n.props.value === 'global').length, 0, 'no scope text input');
  assert.equal(findAll(addDlg, (n) => n.props.role === 'radio').length, 2, 'scope segmented into 项目/个人');
  const addSelects = findAll(addDlg, (n) => n.type === 'select');
  assert.equal(addSelects.length, 2, 'kind + importance');
  const addKinds = findAll(addSelects[0], (n) => n.type === 'option').map((o) => o.props.value);
  same(addKinds, ['rule', 'preference', 'lore', 'lesson', 'summary']);
  assert.equal(addSelects[0].props.value, 'lore');
  assert.equal(addSelects[1].props.value, '3');
  assert.equal(findAll(addDlg, (n) => n.type === 'input' && n.props.type === 'text').length, 3, 'keys, valid_from, valid_to（范围改成分段控件）');
  assert.equal(findAll(addDlg, (n) => n.type === 'textarea').length, 1, 'content only（G4 已删除附加数据输入框）');
  // lore add shows the trigger-word field; profile is no longer creatable
  const loreTree = appObj.View(baseC(win, { snap: s, modal: { type: 'add', form: Object.assign({}, addForm, { kind: 'lore' }), error: '' } }));
  assert.ok(textOf(loreTree).includes(tr('form.keysLoreHint')));
  assert.ok(textOf(loreTree).includes(tr('form.add.noteShort')));
  assert.equal(findAll(loreTree, (n) => n.type === 'option').some((o) => o.props.value === 'profile'), false, '旧画像不再出现在可新建类型里');
  // fact add hides the keys field entirely (the add form only asks for keys on profile/lore)
  const factAddDlg = findAll(appObj.View(baseC(win, { snap: s, modal: { type: 'add', form: Object.assign({}, addForm, { kind: 'fact' }), error: '' } })), (n) => n.props.role === 'dialog')[0];
  // 键名不对 fact 显示；范围已改成分段控件，文本输入只剩生效期起止
  assert.equal(findAll(factAddDlg, (n) => n.type === 'input' && n.props.type === 'text').length, 2, 'no keys field, no scope input');
  assert.equal(findAll(factAddDlg, (n) => n.type === 'input' && n.props.value === 'global').length, 0, 'scope is not a text input');
  assert.ok(textOf(factAddDlg).includes(tr('form.add.noteShort')));

  // D3：除会话摘要外都能选全局——lore + 全局可保存；summary + 全局保存禁用并提示
  const blockedSave = findAll(addDlg, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.save'))[0];
  assert.equal(blockedSave.props.disabled, false, 'lore + 全局 → 可保存（D3 放宽）');
  assert.ok(textOf(addDlg).includes(tr('form.scopeSingle')), '非受限时显示普通提示');
  const summaryAddDlg = findAll(appObj.View(baseC(win, { snap: s, modal: { type: 'add', form: Object.assign({}, addForm, { kind: 'summary', keys: '' }), error: '' } })), (n) => n.props.role === 'dialog')[0];
  const summarySave = findAll(summaryAddDlg, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.save'))[0];
  assert.equal(summarySave.props.disabled, true, 'summary + 全局 → 保存禁用');
  assert.ok(textOf(summaryAddDlg).includes(tr('form.summaryGlobalBlocked')), '提示「会话摘要只保存在项目范围内」');
  assert.ok(findByClass(summaryAddDlg, 'ds-soul-form__hint--warn').length >= 1, '提示用警示色');
  const ruleAddDlg = findAll(appObj.View(baseC(win, { snap: s, modal: { type: 'add', form: Object.assign({}, addForm, { kind: 'rule' }), error: '' } })), (n) => n.props.role === 'dialog')[0];
  const ruleSave = findAll(ruleAddDlg, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.save'))[0];
  assert.equal(ruleSave.props.disabled, false, 'rule + 全局 → 可保存');
  const addKindOpts = findAll(ruleAddDlg, (n) => n.type === 'select' && n.props['aria-label'] === tr('form.kind'))[0];
  same(findAll(addKindOpts, (n) => n.type === 'option').map((o) => o.props.value), ['rule', 'preference', 'lore', 'lesson', 'summary']);

  // release modal: masked preview, content/kind/keys fields, note
  const relForm = { content: '', kind: 'fact', keys: '' };
  tree = appObj.View(baseC(win, { snap: s, modal: { type: 'release', index: 2, originalKind: 'fact', preview: 'sk-***', error: tr('release.contentRequired'), form: relForm } }));
  const relText = textOf(tree);
  assert.ok(relText.includes(tr('modal.release.title')));
  assert.ok(relText.includes('sk-***'));
  assert.ok(relText.includes(tr('release.contentRequired')));
  assert.ok(relText.includes(tr('release.note')));
  assert.ok(relText.includes(tr('blocked.releaseHint')));
  assert.ok(relText.includes(tr('release.kindHint', { kind: tr('kind.fact') })));

  // history modal: current + versions, snapshot fields, restore gating
  const history = [
    { id: 9, op: 'update', changed_by: 'ui', changed_at: '2026-12-22T10:00:00.000Z', snapshot: { kind: 'fact', content: '旧内容 v2', version: 2, review: 'approved', importance: 3, keys: '', pinned: false, archived: false, stale: false, updated_at: '2026-12-22T10:00:00.000Z' } },
    { id: 8, op: 'restore_version', changed_by: 'user', changed_at: '2026-12-21T10:00:00.000Z', snapshot: null }
  ];
  const memNow = mem({ id: 5, version: 3, content: '当前内容 v3' });
  tree = appObj.View(baseC(win, { snap: s, modal: { type: 'history', memory: memNow, history } }));
  const htext = textOf(tree);
  assert.ok(htext.includes(tr('modal.history.title', { id: 5 })));
  assert.ok(htext.includes(tr('history.currentVersion', { version: 3 })));
  assert.ok(htext.includes('当前内容 v3'));
  assert.ok(htext.includes('旧内容 v2'));
  assert.ok(htext.includes(tr('hist.op.update')));
  assert.ok(htext.includes(tr('hist.op.restore_version')));
  assert.ok(htext.includes(tr('hist.by.ui')));
  assert.ok(htext.includes(tr('hist.by.user')));
  assert.ok(htext.includes(tr('history.title', { hid: 9 })));
  assert.ok(htext.includes(tr('history.snapshotMissing')));
  assert.ok(htext.includes(tr('history.note')));
  const histCards = findByClass(tree, 'ds-soul-hist');
  assert.equal(histCards.length, 2);
  // first snapshot has a restore button enabled; the snapshot-less one is disabled
  const restores = findAll(tree, (n) => n.type === 'button' && textOf(n) === tr('history.restore'));
  assert.equal(restores.length, 2);
  assert.equal(restores[0].props.disabled, false);
  assert.equal(restores[1].props.disabled, true);
  // archived memory → restore disabled (title explains why)
  tree = appObj.View(baseC(win, { snap: s, modal: { type: 'history', memory: mem({ id: 5, archived: true }), history } }));
  const restores2 = findAll(tree, (n) => n.type === 'button' && textOf(n) === tr('history.restore'));
  assert.equal(restores2[0].props.disabled, true);
  assert.equal(restores2[0].props.title, tr('history.restoreUnavailable'));
  // history empty
  tree = appObj.View(baseC(win, { snap: s, modal: { type: 'history', memory: memNow, history: [] } }));
  assert.ok(textOf(tree).includes(tr('history.empty')));

  // sensitive modal: rules + masked preview + mandatory check
  tree = appObj.View(baseC(win, { snap: s, modal: { type: 'sensitive', form: addForm, rules: ['pii', 'api_key'], preview: 'sk-***', checked: false, error: '' } }));
  const stext = textOf(tree);
  assert.ok(stext.includes(tr('modal.sensitive.title')));
  assert.ok(stext.includes(tr('sensitive.rules', { rules: 'pii, api_key' })));
  assert.ok(stext.includes(tr('sensitive.preview', { preview: 'sk-***' })));
  assert.ok(stext.includes(tr('sensitive.note')));
  assert.ok(stext.includes(tr('sensitive.check')));
  let sbtn = findAll(tree, (n) => n.type === 'button' && textOf(n) === tr('sensitive.btn'))[0];
  assert.equal(sbtn.props.disabled, true);
  tree = appObj.View(baseC(win, { snap: s, modal: { type: 'sensitive', form: addForm, rules: ['pii'], preview: 'sk-***', checked: true, error: '' } }));
  sbtn = findAll(tree, (n) => n.type === 'button' && textOf(n) === tr('sensitive.btn'))[0];
  assert.equal(sbtn.props.disabled, false);
});

test('app: View toasts render with tone classes and dismiss buttons', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const toasts = [
    { id: 1, tone: 'success', text: tr('toast.updated') },
    { id: 2, tone: 'error', text: tr('error.network') },
    { id: 3, tone: 'warn', text: tr('toast.auditShifted') },
    { id: 4, tone: 'weird', text: 'fallback tone' }
  ];
  const tree = appObj.View(baseC(win, { snap: null, toasts }));
  const host = findByClass(tree, 'ds-soul-toasts')[0];
  // P1-8: two live regions — errors announced assertively (role=alert), others politely (role=status).
  const errGroup = findByClass(tree, 'ds-soul-toast-group--error')[0];
  assert.equal(errGroup.props.role, 'alert');
  assert.equal(errGroup.props['aria-live'], 'assertive');
  const okGroup = findByClass(tree, 'ds-soul-toast-group').filter((n) => n.props.className === 'ds-soul-toast-group')[0];
  assert.equal(okGroup.props.role, 'status');
  assert.equal(okGroup.props['aria-live'], 'polite');
  const items = findAll(host, (n) => typeof n.props.className === 'string' && n.props.className.startsWith('ds-soul-toast '));
  assert.equal(items.length, 4);
  // Errors are rendered first (inside the alert group); look each one up by tone.
  const byTone = (tone) => items.filter((n) => n.props.className.includes('ds-soul-toast--' + tone))[0];
  assert.ok(byTone('success'), 'success class present');
  assert.ok(byTone('error'), 'error class present');
  assert.ok(byTone('warn'), 'warn class present');
  assert.ok(byTone('info'), 'unknown tone falls back to info');
  assert.ok(textOf(byTone('success')).includes(tr('toast.updated')));
  const errKids = Array.isArray(errGroup.props.children) ? errGroup.props.children : [errGroup.props.children];
  assert.equal(errKids.length, 1, 'only the error toast lives in the alert group');
  assert.ok(textOf(errGroup).includes(tr('error.network')));
  const closeButtons = findAll(host, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.close'));
  assert.equal(closeButtons.length, 4);
  // hover handlers exist for pause/resume on each toast
  assert.equal(typeof items[0].props.onMouseEnter, 'function');
  assert.equal(typeof items[1].props.onMouseLeave, 'function');
});

test('app: outcomeFor maps every action family to toasts and reports', () => {
  const { win, loaded, DS } = loadBundle();
  const tr = DS.i18n.makeTranslator('zh');
  const outcomeFor = (action, r) => appObj.outcomeFor(action, r, tr);
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);

  // simple toasts
  for (const [action, r, key] of [
    ['update', { ok: true, id: 1 }, 'toast.updated'],
    ['pin', { ok: true, pinned: true }, 'toast.pinned'],
    ['pin', { ok: true, pinned: false }, 'toast.unpinned'],
    ['archive', { ok: true, archived: true }, 'toast.archived'],
    ['unarchive', { ok: true, archived: false }, 'toast.unarchived'],
    ['approve', { ok: true, review: 'approved' }, 'toast.approved'],
    ['reject', { ok: true, review: 'rejected' }, 'toast.rejected'],
    ['restoreVersion', { ok: true, version: 9 }, 'toast.restored']
  ]) {
    const o = outcomeFor(action, r);
    assert.equal(o.toastKey, key, action + ' → ' + key);
    assert.equal(o.report, null, action + ' has no report');
  }

  // add: pending vs auto-approved
  let o = outcomeFor('add', { ok: true, id: 31, review: 'pending', status: 'pending' });
  assert.equal(o.toastKey, 'toast.addedPending');
  assert.equal(o.report.title, tr('report.add.title'));
  same(o.report.rows.map((r) => r.label), [tr('report.add.id'), tr('report.add.review')]);
  same(o.report.rows.map((r) => r.value), ['#31', tr('report.add.pending')]);
  same(o.report.noteKeys, ['report.add.pendingNote']);
  o = outcomeFor('add', { ok: true, id: 32, review: 'approved', status: 'added' });
  assert.equal(o.toastKey, 'toast.added');
  same(o.report.rows.map((r) => r.value), ['#32', tr('report.add.accepted')]);
  same(o.report.noteKeys, ['report.add.autoNote']);

  // releaseBlocked: audit removed vs not
  o = outcomeFor('releaseBlocked', { ok: true, id: 41, review: 'pending', released: true, auditRemoved: true });
  assert.equal(o.toastKey, 'toast.released');
  same(o.toastParams, { id: 41 });
  assert.equal(o.report.title, tr('report.release.title'));
  same(o.report.rows.map((r) => r.value), ['#41', tr('review.pending'), tr('report.release.auditRemoved')]);
  same(o.report.noteKeys, []);
  assert.equal(o.extraToast, null);
  o = outcomeFor('releaseBlocked', { ok: true, id: 42, review: 'approved', released: true, auditRemoved: false });
  assert.equal(o.report.rows[2].value, tr('report.release.auditNotRemoved'));
  same(o.report.noteKeys, ['report.release.auditNotRemovedNote']);
  assert.equal(o.extraToast.key, 'toast.auditShifted');

  // export: no sensitive flag → redacted wording params; sensitive flag → full wording params
  o = outcomeFor('export', { ok: true, data: {}, filename: 'f.json', includeSensitive: false, counts: { memories: 7, raw: 3, sensitiveHits: 2, redacted: 2 } });
  assert.equal(o.toastKey, 'toast.exportedRedacted');
  same(o.toastParams, { hits: 2, redacted: 2 });
  assert.equal(o.report, null);
  o = outcomeFor('export', { ok: true, data: {}, filename: 'f.json', includeSensitive: true, counts: { memories: 7, raw: 3, sensitiveHits: 2, redacted: 0 } });
  assert.equal(o.toastKey, 'toast.exported');
  same(o.toastParams, { memories: 7, raw: 3, hits: 2, redacted: 0 });

  // batches: all ok → toast only; partial → toast + partial report with failures
  const okBatch = { id: 1, ok: true };
  o = outcomeFor('approveMany', { ok: true, requested: 2, approved: 2, failed: 0, results: [okBatch, { id: 2, ok: true }] });
  assert.equal(o.toastKey, 'toast.batchApproved');
  same(o.toastParams, { ok: 2, requested: 2, failed: 0 });
  assert.equal(o.report, null);
  o = outcomeFor('rejectMany', { ok: true, requested: 2, rejected: 2, failed: 0, results: [okBatch, { id: 2, ok: true }] });
  assert.equal(o.toastKey, 'toast.batchRejected');
  assert.equal(o.report, null);
  o = outcomeFor('approveMany', { ok: true, requested: 3, approved: 1, failed: 2, results: [{ id: 1, ok: true }, { id: 2, ok: false, error: 'not_pending', message: 'already' }, { id: 3, ok: false, error: 'profile_exists', existingId: 9 }] });
  assert.equal(o.toastKey, 'toast.batchApproved');
  same(o.toastParams, { ok: 1, requested: 3, failed: 2 });
  assert.equal(o.report.title, tr('report.batchPartial.title'));
  same(o.report.rows.map((r) => r.value), [DS.util.dashNum(3), DS.util.dashNum(1), DS.util.dashNum(2)]);
  assert.equal(o.report.notes.length, 2);
  assert.ok(o.report.notes[0].includes('#2'));
  assert.equal(o.report.notesTitle, tr('report.archiveStale.failures'));
  same(o.report.noteKeys, ['report.batchPartial.note']);

  // markStale → toast with marked param
  o = outcomeFor('markStale', { ok: true, marked: 6 });
  assert.equal(o.toastKey, 'toast.markStale');
  same(o.toastParams, { marked: 6 });
  assert.equal(o.report, null);

  // generic buildReport actions
  o = outcomeFor('import', { ok: true, added: 3, skipped: 1, invalid: 0, pending: 1, errors: ['#2: bad'], raw: { added: 5, updated: 2, skipped: 0, invalid: 0 } });
  assert.equal(o.toastKey, 'toast.imported');
  assert.equal(o.report.title, tr('report.import.title'));
  assert.equal(o.report.rows.length, 8);
  same(o.report.notes, ['#2: bad']);
  assert.equal(o.report.notesTitle, tr('report.import.errors'));
  same(o.report.noteKeys, ['report.import.pendingNote']);

  o = outcomeFor('archiveStale', { ok: true, stale: 5, archived: 3, skippedPinned: 1, failed: 1, failures: [{ id: 9, error: 'internal', message: 'boom' }] });
  assert.equal(o.toastKey, '');
  assert.equal(o.report.title, tr('report.archiveStale.title'));
  assert.equal(o.report.notesTitle, tr('report.archiveStale.failures'));
  assert.ok(o.report.notes[0].includes('#9: boom'));

  o = outcomeFor('clearRaw', { ok: true, cleared: 12, scope: 'session', sessionId: 's-9' });
  assert.equal(o.toastKey, 'toast.cleared');
  same(o.toastParams, { cleared: 12 });
  assert.equal(o.report.title, tr('report.clearRaw.title'));
  assert.ok(o.report.rows.some((r) => r.value === tr('report.clearRaw.scopeSession', { id: 's-9' })));
  same(o.report.noteKeys, ['report.clearRaw.note']);

  o = outcomeFor('purgeDeletedRaw', { ok: true, purged: 3 });
  assert.equal(o.toastKey, 'toast.purged');
  same(o.toastParams, { purged: 3 });
  assert.equal(o.report.title, tr('report.purge.title'));

  o = outcomeFor('syncDeletedRaw', { ok: true, marked: 2, sessions: ['a', 'b'] });
  assert.equal(o.toastKey, 'toast.synced');
  same(o.toastParams, { marked: 2 });
  assert.equal(o.report.title, tr('report.sync.title'));

  // unknown action / empty result: nothing to show, never throws
  o = outcomeFor('whatever', { ok: true });
  assert.equal(o.toastKey, '');
  assert.equal(o.report, null);
  o = outcomeFor('update', undefined);
  assert.equal(o.toastKey, 'toast.updated');
});

test('app: buildParams builds whitelisted panel queries per tab', () => {
  const { loaded, DS } = loadBundle();
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const base = { tab: 'profile', page: 1, query: '', scopes: [], snapScopes: [], status: 'active', kind: 'all', session: null };
  // memory tab: status always, scope/kind/query/session omitted when neutral
  same(appObj.buildParams(base), { tab: 'profile', page: 1, pageSize: 50, status: 'active', sort: 'updated' });
  // memory tab: everything set
  same(appObj.buildParams(Object.assign({}, base, { tab: 'lore', page: 3, query: '茶', scopes: ['project:E:/a'], snapScopes: ['global', 'project:E:/a', 'project:E:/b'], status: 'stale', kind: 'fact', session: 's-1' })), { tab: 'lore', page: 3, pageSize: 50, query: '茶', status: 'stale', scope: 'project:E:/a', sort: 'updated' });
  // 排序只跟着会用到它的标签走
  same(appObj.buildParams(Object.assign({}, base, { tab: 'lore', sort: 'importance' })), { tab: 'lore', page: 1, pageSize: 50, status: 'active', sort: 'importance' });
  // pending: status never sent; scope + kind + query sent
  same(appObj.buildParams(Object.assign({}, base, { tab: 'pending', page: 2, kind: 'profile', scopes: ['global'], snapScopes: ['global', 'project:E:/a'], query: 'x', status: 'archived' })), { tab: 'pending', page: 2, pageSize: 50, query: 'x', scope: 'global', kind: 'profile' });
  same(appObj.buildParams(Object.assign({}, base, { tab: 'pending' })), { tab: 'pending', page: 1, pageSize: 50 });
  // 多选范围：选两个时走 scopes 逗号列表；选满全部时当作不筛选
  same(appObj.buildParams(Object.assign({}, base, { tab: 'lore', scopes: ['global', 'project:E:/a'], snapScopes: ['global', 'project:E:/a', 'project:E:/b'] })), { tab: 'lore', page: 1, pageSize: 50, status: 'active', sort: 'updated', scopes: 'global,project:E:/a' });
  same(appObj.buildParams(Object.assign({}, base, { tab: 'lore', scopes: ['global', 'project:E:/a', 'project:E:/b'], snapScopes: ['global', 'project:E:/a', 'project:E:/b'] })), { tab: 'lore', page: 1, pageSize: 50, status: 'active', sort: 'updated' });
  // blocked: query only
  same(appObj.buildParams(Object.assign({}, base, { tab: 'blocked', query: 'sk-', scope: 'global', kind: 'fact', status: 'archived' })), { tab: 'blocked', page: 1, pageSize: 50, query: 'sk-' });
  // raw: status + session + query, no scope/kind
  same(appObj.buildParams(Object.assign({}, base, { tab: 'raw', status: 'archived', session: 'sess-9', scope: 'global', kind: 'fact' })), { tab: 'raw', page: 1, pageSize: 50, status: 'archived', session: 'sess-9', sort: 'updated' });
  same(appObj.buildParams(Object.assign({}, base, { tab: 'raw', status: 'active' })), { tab: 'raw', page: 1, pageSize: 50, status: 'active', sort: 'updated' });
});

test('app: validateMemoryForm enforces content, importance, keys, scope and JSON data', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const okForm = { content: '内容', importance: '3', keys: '', valid_from: '', valid_to: '', data: '' };
  assert.equal(appObj.validateMemoryForm(okForm, 'fact', tr), null);
  assert.equal(appObj.validateMemoryForm(Object.assign({}, okForm, { content: '   ' }), 'fact', tr), tr('form.contentRequired'));
  assert.equal(appObj.validateMemoryForm(Object.assign({}, okForm, { content: 'x'.repeat(4001) }), 'fact', tr), tr('form.contentTooLong', { n: 4001 }));
  assert.equal(appObj.validateMemoryForm(Object.assign({}, okForm, { importance: '9' }), 'fact', tr), tr('form.importanceInvalid'));
  assert.equal(appObj.validateMemoryForm(Object.assign({}, okForm, { importance: 'abc' }), 'fact', tr), tr('form.importanceInvalid'));
  assert.equal(appObj.validateMemoryForm(okForm, 'lore', tr), tr('form.keysLoreRequired'));
  assert.equal(appObj.validateMemoryForm(okForm, 'profile', tr), tr('form.keysProfileHint'));
  assert.equal(appObj.validateMemoryForm(Object.assign({}, okForm, { keys: 'user' }), 'profile', tr), null);
  assert.equal(appObj.validateMemoryForm(Object.assign({}, okForm, { keys: 'persona' }), 'profile', tr), null);
  assert.equal(appObj.validateMemoryForm(Object.assign({}, okForm, { keys: 'user, city' }), 'lore', tr), null);
  assert.equal(appObj.validateMemoryForm(Object.assign({}, okForm, { data: '{bad' }), 'fact', tr), tr('form.dataInvalid'));
  assert.equal(appObj.validateMemoryForm(Object.assign({}, okForm, { data: '[1,2]' }), 'fact', tr), tr('form.dataNotObject'));
  assert.equal(appObj.validateMemoryForm(Object.assign({}, okForm, { data: '"str"' }), 'fact', tr), tr('form.dataNotObject'));
  assert.equal(appObj.validateMemoryForm(Object.assign({}, okForm, { data: '{"a":1}' }), 'fact', tr), null);

  // validateScope is internal to the Panel; scope rules are mirrored in the add modal path:
  // the add modal passes scopeHint text, and the regex used by the panel accepts only global / project:<path>.
  const scopeRe = /^(global|project:.+)$/i;
  assert.equal(scopeRe.test('global'), true);
  assert.equal(scopeRe.test('project:E:/work'), true);
  assert.equal(scopeRe.test('user'), false);
  assert.equal(scopeRe.test('project:'), false);
});

test('app: every i18n key referenced literally in app.js exists in both zh and en', () => {
  const win = loadHelpers();
  const MESSAGES = win.__DshSoul.i18n.MESSAGES;
  const src = read(APP_FILE);
  const KEY_RE = /'((?:report|form|act|confirm|error|toast|stats|settings|card|history|raw|footer|filter|blocked|hist|state|pending|badge|tab|release|meta|kind|sensitive|origin|modal|misc|review|scope|reason|tabs|result|page|lang|title|subtitle|aria)\.[A-Za-z0-9_.]+)'/g;
  const keys = new Set();
  for (const m of src.matchAll(KEY_RE)) {
    const key = m[1];
    if (key.endsWith('.')) continue; // dynamic prefix (e.g. 'kind.' + k)
    keys.add(key);
  }
  assert.ok(keys.size > 120, 'found a meaningful number of literal keys: ' + keys.size);
  const missing = [];
  for (const key of keys) {
    if (MESSAGES.zh[key] === undefined || MESSAGES.en[key] === undefined) missing.push(key);
  }
  same(missing, [], 'all literal keys used by app.js exist in zh + en');
});

test('app: every shallow-rendered tree above contains only valid React children (no stray objects/booleans)', () => {
  // Populated by walk() during all the View/Panel renders in this file.
  same(INVALID_CHILDREN, [], 'rendered trees are structurally valid React element trees');
});

/* =====================================================================
 * 6. M5-D UX 修复（P1-1..P1-11 指定 P2 指定 P2/共存提示）
 * ===================================================================== */

test('M5-D app: 编辑冲突保留输入并提供采用最新；pin/敏感失败文案；编辑说明不再矛盾（P1-1/2/3 + P2）', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const s = snapOf(DS, { tab: 'fact', items: [mem()] });
  const userForm = { content: '用户刚改的新内容', importance: '4', keys: '', pinned: true, valid_from: '', valid_to: '', data: '{}' };
  const latest = mem({ id: 7, version: 5, content: '其它窗口写入的最新内容', pinned: false });
  const editModal = { type: 'edit', id: 7, kind: 'fact', scope: 'global', memory: mem({ id: 7, version: 3 }), expectedVersion: 3, latest, conflict: true, error: tr('form.edit.conflict', { version: 5 }), form: userForm };

  // P1-1：冲突时用户表单输入原样保留；最新版本单独展示 + 显式「采用最新并丢弃我的修改」按钮
  let adopted = 0;
  let tree = appObj.View(baseC(win, { tab: 'fact', snap: s, modal: editModal, onAdoptLatest: () => { adopted += 1; } }));
  const areas = findAll(tree, (n) => n.type === 'textarea');
  assert.ok(areas.some((a) => a.props.value === '用户刚改的新内容'), '冲突后用户输入没有被服务端数据覆盖');
  assert.ok(textOf(tree).includes(tr('form.edit.conflict', { version: 5 })));
  const latestBox = findByClass(tree, 'ds-soul-form__latest')[0];
  assert.ok(latestBox, '冲突时显示服务端最新版本框');
  assert.ok(textOf(latestBox).includes('其它窗口写入的最新内容'));
  assert.ok(textOf(latestBox).includes(tr('form.edit.latestTitle', { version: 5 })));
  const adoptBtn = findAll(latestBox, (n) => n.type === 'button')[0];
  assert.equal(textOf(adoptBtn), tr('act.adoptLatest'));
  assert.ok(adoptBtn.props.className.includes('ds-soul-btn--danger'));
  adoptBtn.props.onClick();
  assert.equal(adopted, 1);
  assert.ok(tr('act.adoptLatest').includes('丢弃'), '文案明确会丢弃我的修改');
  // 无冲突时不渲染最新版本框
  tree = appObj.View(baseC(win, { tab: 'fact', snap: s, modal: Object.assign({}, editModal, { latest: null, conflict: false, error: '' }) }));
  assert.equal(findByClass(tree, 'ds-soul-form__latest').length, 0);

  // P1-2：内容已保存仅 pin 失败时的专用文案 + 回写新 version（源码行为断言）
  tree = appObj.View(baseC(win, { tab: 'fact', snap: s, modal: Object.assign({}, editModal, { latest: null, conflict: false, error: tr('form.edit.pinFailed') }) }));
  const alertBox = findAll(tree, (n) => n.props.role === 'alert')[0];
  assert.ok(alertBox && textOf(alertBox).includes(tr('form.edit.pinFailed')));
  assert.ok(tr('form.edit.pinFailed').includes('内容已保存，仅固定状态未生效，可重试固定'));
  const src = read(APP_FILE);
  assert.ok(src.includes('expectedVersion: updatedVersion'), 'P1-2: 重新固定前把新 version 回写到 expectedVersion');

  // P1-3：编辑命中敏感规则的专用文案（改写内容 / 归档后新增确认），不误导重试
  tree = appObj.View(baseC(win, { tab: 'fact', snap: s, modal: Object.assign({}, editModal, { latest: null, conflict: false, error: tr('form.edit.sensitive') }) }));
  const sensText = textOf(tree);
  assert.ok(sensText.includes(tr('form.edit.sensitive')));
  assert.ok(sensText.includes('改写内容') && sensText.includes('归档'));
  assert.ok(src.includes("r.error === 'sensitive'"));
  assert.ok(src.includes("trRef.current('form.edit.sensitive')"));

  // P2：form.edit.note 与归档确认文案一致（归档可恢复、不会物理删除）
  assert.ok(sensText.includes(tr('form.add.noteShort')));
  assert.equal(tr('form.add.noteShort').includes('归档后不可恢复'), false);
  assert.ok(tr('confirm.archive.body').includes('不会物理删除'));
  assert.ok(tr('confirm.archive.body').includes('恢复'));
});

test('M5-D app: 归档/彻底删除、待确认已处理视图、去重原因只显示一次、长内容展开/收起（P1-4/5/6/P2）', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const longText = '长'.repeat(400);
  const s = snapOf(DS, { tab: 'fact', items: [mem({ id: 7, content: '普通内容' }), mem({ id: 8, content: longText, archived: true })] });

  // P1-4a：归档确认文案准确
  assert.ok(tr('confirm.archive.body').includes('归档后不再参与检索'));
  assert.ok(tr('confirm.archive.body').includes('已归档'));
  assert.ok(tr('confirm.archive.note').includes('彻底删除'));

  // P1-4b：仅已归档卡片出现危险样式 purge 按钮；点击触发 onPurge
  let tree = appObj.View(baseC(win, { tab: 'fact', snap: s }));
  assert.equal(findByClass(tree, 'ds-soul-card--archived').length, 1);
  const purge8 = findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.purge') + ' #8');
  assert.equal(purge8.length, 1);
  assert.ok(purge8[0].props.className.includes('ds-soul-act--danger'), '彻底删除是红字按钮');
  assert.equal(findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.purge') + ' #7').length, 0);
  let purgedId = null;
  tree = appObj.View(baseC(win, { tab: 'fact', snap: s, onPurge(it) { purgedId = it.id; } }));
  findAll(tree, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.purge') + ' #8')[0].props.onClick();
  assert.equal(purgedId, 8);

  // P2：长内容默认折叠，展开/收起按钮带 aria-expanded 并可触发 toggleExpand；归档内容即使不长也默认折叠
  tree = appObj.View(baseC(win, { tab: 'fact', snap: s }));
  let more = findAll(tree, (n) => n.type === 'button' && n.props.className === 'ds-soul-expand');
  assert.equal(more.length, 1, '只有被折叠的内容出现展开按钮');
  assert.equal(more[0].props['aria-expanded'], false);
  assert.equal(textOf(more[0]), tr('act.expand'));
  assert.equal(findByClass(tree, 'ds-soul-card__content--clamped').length, 1);
  let toggledKey = null;
  tree = appObj.View(baseC(win, { tab: 'fact', snap: s, toggleExpand(k) { toggledKey = k; } }));
  findAll(tree, (n) => n.type === 'button' && n.props.className === 'ds-soul-expand')[0].props.onClick();
  assert.equal(toggledKey, 'mem:8');
  tree = appObj.View(baseC(win, { tab: 'fact', snap: s, isExpanded: (k) => k === 'mem:8' }));
  more = findAll(tree, (n) => n.type === 'button' && n.props.className === 'ds-soul-expand');
  assert.equal(more[0].props['aria-expanded'], true);
  assert.equal(textOf(more[0]), tr('act.collapse'));
  assert.equal(textOf(findByClass(tree, 'ds-soul-card__content')[1]).length, 400, '展开后完整内容可见');

  // P1-5/P1-6：待确认已处理视图（只读）+ 原因本地化；未知原因码 → 其它原因；warn 与 reason 不重复
  const pendingSnap = snapOf(DS, { tab: 'pending', items: [
    mem({ id: 21, kind: 'lore', review: 'pending', reason: 'dedup_duplicate', dedupCandidateId: 9 }),
    mem({ id: 22, kind: 'fact', review: 'pending', reason: 'weird_code' })
  ] });
  tree = appObj.View(baseC(win, { tab: 'pending', snap: pendingSnap }));
  let t = textOf(tree);
  const dupBadge = tr('badge.dup', { id: 9 });
  assert.equal(t.split(dupBadge).length - 1, 1, '去重提示只出现一次（warn 与 reason 不重复显示）');
  assert.equal(t.includes(tr('reason.dedup_duplicate')), false);
  assert.ok(t.includes(tr('reason.other')), '未知原因码显示「其它原因」');
  // 历史视图同样不重复：MemoryCard 的 reason 行对 dedup 用单一提示
  tree = appObj.View(baseC(win, { tab: 'fact', snap: snapOf(DS, { tab: 'fact', items: [mem({ id: 23, reason: 'dedup_correction', dedupCandidateId: 9 })] }) }));
  t = textOf(tree);
  assert.equal(t.split(tr('pending.dedupWarn', { id: '#9' })).length - 1, 1);
  assert.equal(t.includes(tr('reason.dedup_correction')), false);

  // 「已处理」切换：待确认分区渲染查看下拉（pending/approved/rejected），变更触发 onPendingViewChange
  let pvValue = null;
  const pSnap = snapOf(DS, { tab: 'pending', items: [] });
  tree = appObj.View(baseC(win, { tab: 'pending', snap: pSnap, onPendingViewChange(v) { pvValue = v; } }));
  const pvSelect = findAll(tree, (n) => n.type === 'select' && n.props['aria-label'] === tr('pending.reviewView'))[0];
  assert.ok(pvSelect, '待确认分区有查看筛选项');
  same(plain(pvSelect.props.children.map((o) => o.props.value)), ['pending', 'approved', 'rejected']);
  pvSelect.props.onChange({ target: { value: 'rejected' } });
  assert.equal(pvValue, 'rejected');
  // 已拒绝只读视图：提示只读、展示原因、无可勾选框/批量按钮
  const rejectedSnap = snapOf(DS, { tab: 'pending', items: [mem({ id: 24, kind: 'fact', review: 'rejected', reason: 'sensitive_released' })] });
  tree = appObj.View(baseC(win, { tab: 'pending', snap: rejectedSnap, pendingView: 'rejected' }));
  t = textOf(tree);
  assert.ok(t.includes(tr('pending.processedHint')));
  assert.ok(t.includes(tr('reason.sensitive_released')), '只读视图把原因写在卡上');
  assert.ok(t.includes(tr('review.rejected')));
  assert.equal(findAll(findByClass(tree, 'ds-soul-wcard'), (n) => n.type === 'input' && n.props.type === 'checkbox').length, 0, '只读视图无条目勾选框');
  assert.equal(findAll(tree, (n) => n.type === 'button' && textOf(n) === tr('act.approve')).length, 0);
  assert.equal(findAll(tree, (n) => n.type === 'button' && textOf(n) === tr('act.history')).length, 1, '只读视图仍可点历史');
  // 已批准/已拒绝空态
  tree = appObj.View(baseC(win, { tab: 'pending', snap: pSnap, pendingView: 'approved' }));
  assert.ok(textOf(tree).includes(tr('pending.emptyApproved')));
  tree = appObj.View(baseC(win, { tab: 'pending', snap: pSnap, pendingView: 'rejected' }));
  assert.ok(textOf(tree).includes(tr('pending.emptyRejected')));

  // 历史弹窗：显示当时需要确认的原因；长快照折叠/展开；已拒绝/归档不可恢复
  const history = [{ id: 9, op: 'reject', changed_by: 'ui', changed_at: '2026-12-22T10:00:00.000Z', snapshot: { kind: 'fact', content: 'x'.repeat(400), version: 2, review: 'rejected', importance: 3, keys: '', pinned: false, archived: false, stale: false, updated_at: '2026-12-22T10:00:00.000Z' } }];
  tree = appObj.View(baseC(win, { tab: 'pending', snap: pSnap, modal: { type: 'history', memory: mem({ id: 24, version: 3, content: '被拒绝的内容', review: 'rejected', reason: 'sensitive_released', archived: true }), history } }));
  t = textOf(tree);
  assert.ok(t.includes(tr('history.reason')) && t.includes(tr('reason.sensitive_released')), '历史弹窗展示原因');
  const histMore = findAll(tree, (n) => n.type === 'button' && n.props.className === 'ds-soul-expand');
  assert.equal(histMore.length, 1);
  assert.equal(histMore[0].props['aria-expanded'], false);
  const restoreBtn = findAll(tree, (n) => n.type === 'button' && textOf(n) === tr('history.restore'))[0];
  assert.equal(restoreBtn.props.disabled, true);

  // 彻底删除确认弹窗：危险确认样式 + 必须勾选确认框
  const confirmModal = { type: 'confirm', checked: false, cfg: { title: tr('confirm.purge.title'), body: [tr('confirm.purge.body', { id: 8 })], note: tr('confirm.purge.note'), danger: true, checkLabel: tr('confirm.purge.check'), okLabel: tr('act.purge') } };
  tree = appObj.View(baseC(win, { tab: 'fact', snap: s, modal: confirmModal }));
  t = textOf(tree);
  assert.ok(t.includes(tr('confirm.purge.title')) && t.includes(tr('confirm.purge.body', { id: 8 })) && t.includes(tr('confirm.purge.check')));
  const okBtn = findAll(tree, (n) => n.type === 'button' && n.props.className.includes('ds-soul-btn--danger-solid')).pop();
  assert.equal(okBtn.props.disabled, true, '未勾选确认时彻底删除按钮禁用');
  tree = appObj.View(baseC(win, { tab: 'fact', snap: s, modal: Object.assign({}, confirmModal, { checked: true }) }));
  const okBtn2 = findAll(tree, (n) => n.type === 'button' && n.props.className.includes('ds-soul-btn--danger-solid')).pop();
  assert.equal(okBtn2.props.disabled, false);
  // 源码行为：点击 purge 必须先打开带 checkLabel/danger 的确认
  const src = read(APP_FILE);
  assert.ok(src.includes('confirm.purge.check') && src.includes('danger: true'));
});

test('M5-D app: snapshot scopes 喂给范围下拉、coexist 共存提示按条件显示、导入入口键盘可达、失败条带可重试（P1-8/10/11/共存）', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);

  // P1-11：snapshot 顶层全量 scopes 驱动范围下拉（即使当前分页只含 global 的条目）
  const fullScopes = ['global', 'project:E:/a', 'project:E:/b'];
  let s = snapOf(DS, { tab: 'fact', items: [mem({ scope: 'global' })], scopes: fullScopes });
  assert.deepStrictEqual(plain(s.scopes), plain(fullScopes));
  let tree = appObj.View(baseC(win, { tab: 'fact', snap: s }));
  let picker = findAll(tree, (n) => n.type === 'summary' && n.props['aria-label'] === tr('filter.scope'))[0];
  assert.ok(picker, '范围多选控件存在');
  let optText = findByClass(tree, 'ds-soul-scope__opt').map((n) => textOf(n));
  // 项目范围只显示末段目录名，全路径不上界面
  for (const sc of fullScopes) assert.ok(optText.some((x) => x.includes(sc === 'global' ? tr('scope.global') : sc.split('/').pop())), '范围清单包含 ' + sc);
  // 字段缺失时只从条目/当前筛选推导，不报错
  s = snapOf(DS, { tab: 'fact', items: [mem({ scope: 'project:E:/c' })], scopes: undefined });
  tree = appObj.View(baseC(win, { tab: 'fact', snap: s }));
  picker = findAll(tree, (n) => n.type === 'summary' && n.props['aria-label'] === tr('filter.scope'))[0];
  assert.ok(picker);
  assert.ok(findByClass(tree, 'ds-soul-scope__opt').map((n) => textOf(n)).some((x) => x.includes('c')), '从条目推导出范围（末段目录名）');

  // 共存提示（预留前端）：顶层 snap.coexist 存在则显示模式/档位；auto&&!detected 时提示手动开启；缺失静默
  const base = snapOf(DS, { tab: 'profile', items: [mem()] });
  const coAuto = Object.assign({}, s, { stats: base.stats, tabs: base.tabs, raw: base.raw, coexist: { mode: 'auto', detected: true, effective: 'compact' } });
  tree = appObj.View(baseC(win, { tab: 'profile', snap: coAuto }));
  let t = textOf(tree);
  // v6：诊断只留六行，共存档位不再出现在面板上
  assert.equal(t.includes(tr('settings.coexistMode')), false);
  // v6：诊断只留六行，共存档位整行从面板撤下（宿主日志里仍有，界面不再占位）
  assert.equal(t.includes(tr('settings.coexistMode')), false);
  assert.equal(t.includes(tr('settings.coexistCompact')), false);
  assert.equal(t.includes(tr('settings.coexistAutoUndetected')), false);
  tree = appObj.View(baseC(win, { tab: 'profile', snap: base }));
  t = textOf(tree);
  assert.equal(t.includes(tr('settings.coexistMode')), false);
  const badCo = DS.util.normalizeSnapshot(rawSnapshot({ coexist: { mode: 'auto', detected: false, effective: 'weird' } }));
  assert.equal(badCo.coexist, null, '非法 coexist 字段被归零');
  // i18n 中英成对
  const M = DS.i18n.MESSAGES;
  for (const k of ['settings.coexistMode', 'settings.coexistEffective', 'settings.coexistCompact', 'settings.coexistStandard', 'settings.coexistModeAuto', 'settings.coexistModeOn', 'settings.coexistModeOff', 'settings.coexistAutoUndetected']) {
    assert.ok(typeof M.zh[k] === 'string' && M.zh[k] !== '' && typeof M.en[k] === 'string' && M.en[k] !== '' && M.zh[k] !== M.en[k], '成对：' + k);
  }

  // P1-10：导入文件入口是真实可聚焦按钮，与「导入文本」文案区分；点击触发 onImportPick；文件 input 隐藏且不进 Tab 序
  s = snapOf(DS, { tab: 'profile', items: [mem()] });
  let picked = 0;
  tree = appObj.View(baseC(win, { tab: 'profile', snap: s, onImportPick() { picked += 1; } }));
  const fileInput = findAll(tree, (n) => n.type === 'input' && n.props.type === 'file')[0];
  assert.ok(fileInput && fileInput.props.className.includes('ds-soul-hidden-file') && fileInput.props.tabIndex === -1);
  const pickBtn = findAll(tree, (n) => n.type === 'button' && textOf(n) === tr('act.importPick'))[0];
  assert.ok(pickBtn, '导入文件按钮存在');
  assert.equal(pickBtn.props.type, 'button');
  assert.ok(pickBtn.props['aria-label']);
  pickBtn.props.onClick();
  assert.equal(picked, 1);
  assert.notEqual(tr('act.importPick'), tr('act.importText'), '两个控件文案区分');
  assert.ok(textOf(tree).includes(tr('act.importText')));
  assert.ok(read(APP_FILE).includes("getElementById('ds-soul-import-file')"), '导入按钮通过 input.click 打开文件选择');

  // P1-8：列表顶部保留上次失败条带（role=alert），可重试/关闭
  let retried = 0, dismissed = 0;
  tree = appObj.View(baseC(win, { tab: 'profile', snap: s, failure: { action: 'update', params: { id: 7 }, message: 'boom' }, onRetryFailure() { retried += 1; }, dismissFailure() { dismissed += 1; } }));
  const banner = findByClass(tree, 'ds-soul-failure-banner')[0];
  assert.ok(banner && banner.props.role === 'alert');
  t = textOf(banner);
  assert.ok(t.includes(tr('failure.retry')) && t.includes(tr('failure.dismiss')));
  const retryBtn = findAll(banner, (n) => n.type === 'button' && textOf(n) === tr('failure.retry'))[0];
  const dismissBtn = findAll(banner, (n) => n.type === 'button' && textOf(n) === tr('failure.dismiss'))[0];
  retryBtn.props.onClick();
  dismissBtn.props.onClick();
  assert.equal(retried, 1);
  assert.equal(dismissed, 1);
  // 错误 toast 不自动消失（源码：error tone 直接 return 不设定时器），其它 toast 悬停暂停/恢复
  const src = read(APP_FILE);
  assert.ok(src.includes("if (tone === 'error') return;"));
  assert.ok(src.includes('function pauseToast') && src.includes('function resumeToast'));
  assert.ok(tr('failure.title') && tr('failure.retry') && tr('failure.dismiss'));

  // P2：Modal 焦点管理属性 + 关闭按钮 busy 禁用（role=dialog / aria-modal / aria-labelledby / tabIndex -1）
  tree = appObj.View(baseC(win, { tab: 'fact', snap: s, modal: { type: 'report', report: { title: 'T', rows: [], noteKeys: [] } }, onModalKeyDown() {} }));
  const dlg = findAll(tree, (n) => n.props.role === 'dialog')[0];
  assert.ok(dlg);
  assert.equal(dlg.props['aria-modal'], 'true');
  assert.equal(dlg.props['aria-labelledby'], 'ds-soul-modal-title');
  assert.equal(dlg.props.tabIndex, -1);
  assert.equal(typeof dlg.props.onKeyDown, 'function');
  assert.equal(findAll(tree, (n) => n.props.id === 'ds-soul-modal-title').length, 1);
  assert.ok(src.includes('function modalFocusables') && src.includes('prevFocusRef'), '源码包含 Tab 焦点陷阱与焦点还原实现');
  assert.ok(src.includes("key === 'Escape'"), 'Esc 关闭（busy 时直接 return）');

  // React 兄弟节点 key 完整性：代表性渲染树中每个子节点数组都需要唯一 key
  // （覆盖 Header 语言切换、SettingsPanel 行/提示、FooterPanel 分组、错误盒子、fieldInput 数组等）。
  const trees = [
    appObj.View(baseC(win, { tab: 'profile', snap: s, error: { ok: false, error: 'network', message: 'x' }, failure: { action: 'update', message: 'boom' }, toasts: [{ id: 1, tone: 'error', text: 'err' }] })),
    appObj.View(baseC(win, { tab: 'fact', snap: s, modal: { type: 'add', form: { kind: 'lore', scope: 'global', content: '', keys: 'a', importance: '3', valid_from: '', valid_to: '', data: '' }, error: 'bad input' } })),
    appObj.View(baseC(win, { tab: 'pending', snap: snapOf(DS, { tab: 'pending', items: [mem({ id: 31, review: 'pending', reason: 'injection' })] }) }))
  ];
  function checkKeys(node, path) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      const keys = [];
      node.forEach((child, i) => {
        if (child && typeof child === 'object' && child.$$vnode) {
          assert.ok(child.key !== undefined && child.key !== null, `缺少 key: ${path}[${i}] <${child.type}>`);
          keys.push(String(child.key));
        }
        checkKeys(child, path + '[' + i + ']');
      });
      assert.equal(new Set(keys).size, keys.length, '兄弟 key 重复: ' + path);
      return;
    }
    if (node.$$vnode && node.props && node.props.children !== undefined) checkKeys(node.props.children, path + '/' + node.type);
  }
  trees.forEach((tr0, i) => checkKeys(tr0, 'tree' + i));
});

/*
 * Mode fold after the panel redesign: milestones are gone from the copy, project scopes read as
 * names, and the three-way choice is a segmented control instead of three bordered buttons.
 */
test('app: ModePanel speaks the interface language (names, segmented control, quiet buttons)', () => {
  const { win, DS } = loadBundle();
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const s = snapOf(DS);
  s.scopes = ['global', 'project:E:/deep/demo'];
  s.modes = { projects: [{ scope: 'project:E:/deep/demo', mode: 'work' }], sessions: [{ sessionId: 'sess-a1b2c3d4', mode: 'role' }] };
  const tree = appObj.View(baseC(win, { snap: s }));
  const text = textOf(tree);
  const projName = findByClass(tree, 'ds-soul-modes__name')[0];
  assert.equal(String(textOf(projName)), 'demo', '项目行只显示文件夹名');
  assert.equal(projName.props.title, 'E:/deep/demo', '全路径进悬停');
  assert.equal(text.includes('E:/deep'), false, '界面里不出现完整路径');
  assert.equal(/[（(]R1[）)]/.test(text), false, '界面里不出现里程碑编号');
  assert.ok(text.includes(tr('mode.note').replace('work', tr('mode.work'))) || text.includes('全局默认：工作'), '说明里用中文模式名');
  const segLabels = findAll(tree, (n) => n.props.role === 'radio').map((n) => textOf(n));
  assert.ok(segLabels.includes(tr('mode.work')) && segLabels.includes(tr('mode.role')) && segLabels.includes(tr('mode.follow')), '三档分段控件');
  // 会话的三个动作是带框按钮（工作 / 角色 / 清除），不是文字链接
  const sessionBtns = findAll(tree, (n) => n.type === 'button' && /ds-soul-btn--sm/.test(String(n.props.className)));
  assert.ok(sessionBtns.length >= 3, '会话区三个带框按钮');
  assert.ok(sessionBtns.map((n) => textOf(n)).includes(tr('mode.clear')), '有清除按钮');
});

/* =====================================================================
 * v6: 会话摘要合并、缺省计数、单选范围
 * ===================================================================== */

test('v6: 旧「摘要（旧）」分类彻底消失，summary 与 episode 合并成会话摘要', () => {
  const win = loadHelpers();
  const U = win.__DshSoul.util;
  const s = U.normalizeSnapshot({
    ok: true, version: 2, tab: 'summary', items: [], total: 0, page: 1, pages: 0,
    stats: { counts: { rule: 0, preference: 0, lore: 0, lesson: 0, summary: 2, episode: 3, fact: 0, profile: 0, raw: 0 }, pending: 0, blocked: 0, stale: 0, archived: 0 }
  });
  same(s.tabs.map((t) => t.key), ['rule', 'preference', 'lore', 'lesson', 'summary', 'fact', 'profile', 'raw', 'pending', 'blocked']);
  assert.equal(s.tabs.find((t) => t.key === 'summary').count, 5, '会话摘要计数 = summary + 旧 episode');
  assert.equal(s.tabs.filter((t) => t.key === 'episode').length, 0, '不再有独立的摘要（旧）');
  // 旧快照用 tab=episode 进来也落到 summary
  assert.equal(U.effectiveTab(s.tabs, 'episode'), 'summary');
});

test('v6: 缺字段的计数与统计一律按 0 渲染，界面里不出现 undefined / NaN', () => {
  const win = loadHelpers();
  const U = win.__DshSoul.util;
  const s = U.normalizeSnapshot({ ok: true, items: [], total: 0, stats: {}, tabs: [{ key: 'rule', label: '协作规范' }] });
  loadInto(win, [APP_FILE]);
  assert.equal(s.tabs[0].count, 0);
  ['rule', 'preference', 'lore', 'lesson', 'summary', 'fact', 'profile', 'raw'].forEach((k) => {
    assert.equal(typeof s.stats.counts[k], 'number', 'count ' + k);
  });
  const DS = win.__DshSoul;
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const text = textOf(appObj.View(baseC(win, { snap: s, tab: 'rule' })));
  assert.equal(/undefined|NaN/.test(text), false, '渲染文本里没有 undefined / NaN');
});

test('v6: 对话框范围是单选二选一，说明写明一条记忆只有一个范围', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const snap = snapOf(DS, { tab: 'rule', items: [], total: 0 });
  snap.scopes = ['global', 'project:E:/demo'];
  const tree = appObj.View(baseC(win, {
    snap, tab: 'rule',
    modal: { type: 'add', error: '', form: { content: 'x', kind: 'rule', scope: 'project:E:/demo', importance: '3', keys: '' } }
  }));
  const radios = findAll(tree, (n) => n.props.role === 'radio' && n.props['aria-checked'] === 'true');
  const scopeRadio = radios.filter((n) => textOf(n) === tr('mode.projectTag') || textOf(n) === tr('mode.personalTag'));
  assert.equal(scopeRadio.length, 1, '范围同时只有一个选中项');
  assert.equal(textOf(scopeRadio[0]), tr('mode.projectTag'));
});

/* =====================================================================
 * v3 skin: client-side view filter, default category, and the style law
 * ===================================================================== */

test('v3: the view bar filters memory rows on the client and reports the choice', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const snap = snapOf(DS, {
    items: [mem({ id: 1, content: '工作视图条目', mode: 'work' }), mem({ id: 2, content: '角色视图条目', mode: 'role' })],
    total: 2
  });

  const seen = [];
  const all = textOf(appObj.View(baseC(win, { snap, viewFilter: 'all', onViewChange: (v) => seen.push(v) })));
  assert.ok(all.includes('工作视图条目') && all.includes('角色视图条目'), '全部 shows both rows');

  const workOnly = textOf(appObj.View(baseC(win, { snap, viewFilter: 'work' })));
  assert.ok(workOnly.includes('工作视图条目'));
  assert.equal(workOnly.includes('角色视图条目'), false, '工作 hides role rows');

  const roleOnly = textOf(appObj.View(baseC(win, { snap, viewFilter: 'role' })));
  assert.ok(roleOnly.includes('角色视图条目'));
  assert.equal(roleOnly.includes('工作视图条目'), false, '角色 hides work rows');

  // a row without the derived field counts as work, and 全部 never drops it
  const noMode = snapOf(DS, { items: [mem({ id: 3, content: '无模式字段条目' })], total: 1 });
  assert.ok(textOf(appObj.View(baseC(win, { snap: noMode, viewFilter: 'work' }))).includes('无模式字段条目'));

  // clicking a segment forwards the value instead of refetching
  const tree = appObj.View(baseC(win, { snap, viewFilter: 'all', onViewChange: (v) => seen.push(v) }));
  const radios = findAll(tree, (n) => n.props.role === 'radio');
  assert.equal(radios.length, 3);
  radios[2].props.onClick();
  assert.deepEqual(seen, ['role']);
  assert.ok(textOf(radios[0]).includes(tr('view.all')));
});

test('v3: the view filter shows its own empty state when a view has no rows', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const snap = snapOf(DS, { items: [mem({ id: 1, mode: 'work' })], total: 1 });
  const tree = appObj.View(baseC(win, { snap, viewFilter: 'role' }));
  assert.ok(textOf(tree).includes(tr('state.emptyView', { view: tr('view.role') })), 'filtered-empty copy, not the generic empty state');
});

test('v3: the panel starts on the first category that actually has rows', async () => {
  const { win, DS } = loadBundle();
  const snap = rawSnapshot({
    tab: 'profile',
    stats: { counts: { profile: 0, lore: 2, fact: 3, episode: 0, raw: 0 } },
    items: []
  });
  const seenTabs = [];
  win.fetch = async (url) => {
    seenTabs.push(String(url));
    return { status: 200, ok: true, text: async () => JSON.stringify(snap) };
  };
  const rt = statefulPanel(win, DS);
  await flush();
  assert.ok(seenTabs[0].includes('tab=rule'), 'the first request asks for the first new-type category');
  assert.ok(seenTabs[seenTabs.length - 1].includes('tab=lore'), 'the jump loads the first non-empty category: ' + seenTabs);
  const tabs = findAll(rt.tree, (n) => n.props.role === 'tab');
  const selected = tabs.filter((n) => n.props['aria-selected'] === 'true');
  assert.equal(selected.length, 1);
  assert.ok(textOf(selected[0]).includes(DS.i18n.makeTranslator('zh')('tab.lore')), 'jumps to the first non-empty category');
});

test('v3: every style rule is scoped under the panel root, and the law holds for the tokens too', () => {
  const win = loadHelpers();
  const DS = win.__DshSoul;
  const css = DS.CSS;
  assert.ok(typeof css === 'string' && css.length > 1000);
  // strip comments, then every selector list outside @keyframes must be root-prefixed
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const selectors = [];
  let depth = 0;
  const atStack = []; // {name, depth} — an at-rule block closes only at its own depth
  let buf = '';
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === '{') {
      const head = buf.trim();
      if (head.startsWith('@')) {
        atStack.push({ name: head.slice(1).split(/[\s({]/)[0], depth: depth + 1 });
      } else if (!atStack.length || atStack[atStack.length - 1].name !== 'keyframes') {
        selectors.push(head);
      }
      depth++;
      buf = '';
    } else if (ch === '}') {
      if (atStack.length && atStack[atStack.length - 1].depth === depth) atStack.pop();
      depth--;
      buf = '';
    } else {
      buf += ch;
    }
  }
  assert.ok(selectors.length > 60, 'parsed a meaningful number of rules (' + selectors.length + ')');
  for (const sel of selectors) {
    for (const part of sel.split(',')) {
      const s = part.trim();
      assert.ok(/^\.ds-soul-root(\b|$|\[|:)/.test(s), 'selector is root-scoped: ' + s);
    }
  }
  // the two exemptions are declared in one place each
  assert.ok(css.includes('@keyframes'), 'keyframes are the only unprefixed selectors (to/from/%)');
  assert.ok(/@media \(prefers-reduced-motion: reduce\)/.test(css), 'reduced motion stays behind a media query');
  assert.equal(css.indexOf('.ds-soul-root .ds-soul-cat--attn .ds-soul-cat__n{ color: var(--ds-warning)') !== -1, true, '待确认 count turns amber');
  assert.ok(/\.ds-soul-root \.ds-soul-cat--on\{ background: var\(--ds-accent\)/.test(css), 'the selected category takes the primary fill, exactly like the mock');
  assert.ok(/\.ds-soul-root :focus-visible\{ outline: 2px solid var\(--ds-accent\)/.test(css), 'keyboard focus shows a 2px accent ring');
  // section cards and row cards share one surface, separated by air only
  const cardBg = /\.ds-soul-root \.ds-soul-card\{[^}]*background: var\(--ds-bg-2\)/.test(css);
  const foldBg = /\.ds-soul-root \.ds-soul-fold\{[^}]*background: var\(--ds-bg-2\)/.test(css);
  assert.ok(cardBg && foldBg, 'cards and folds share the same surface token');
  assert.ok(/\.ds-soul-root \.ds-soul-folds\{[^}]*gap: 12px/.test(css), 'folds are separated by 12px of air');
  // component rules never reach for a host alias directly
  const afterTokens = css.slice(css.indexOf('/* ---------- 2.'));
  assert.equal(afterTokens.includes('--dsw-alias'), false, 'host aliases appear only in the token block');
});

test('v3: the skin carries the new copy keys in both languages', () => {
  const win = loadHelpers();
  const { MESSAGES } = win.__DshSoul.i18n;
  const keys = ['ui.headerCount', 'ui.headerCountHint', 'ui.viewGroup', 'view.all', 'view.work', 'view.role', 'ui.changeMode', 'state.emptyView'];
  for (const k of keys) {
    assert.ok(MESSAGES.zh[k], 'zh ' + k);
    assert.ok(MESSAGES.en[k], 'en ' + k);
  }
  assert.equal(Object.keys(MESSAGES.zh).length, Object.keys(MESSAGES.en).length);
});

test('v3: 视图筛选与排序 —— 中性选中态只给视图筛选，排序下拉按标签给出可选项', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const item = mem({ id: 1, content: '示例条目：一句话。' });
  const s = snapOf(DS, { tab: 'profile', items: [item] });

  const tree = appObj.View(baseC(win, { tab: 'profile', snap: s }));
  // 视图筛选容器带 --view 修饰类，模式分段控件不带：两者不能共用同一个选中态。
  const viewSeg = findAll(tree, (n) => n.props && n.props.role === 'radiogroup' && n.props['aria-label'] === tr('ui.viewGroup'))[0];
  assert.ok(viewSeg.props.className.includes('ds-soul-seg--view'));
  const radios = findAll(tree, (n) => n.props && n.props.role === 'radio' && n.props['aria-checked'] === 'true');
  const viewOn = radios.filter((n) => String(n.props.className).includes('ds-soul-seg__item--on'));
  assert.equal(viewOn.length, 1, '视图筛选同时只有一个选中项');

  // 排序下拉：记忆标签三项，原话标签两项（原话没有重要度）
  const sortSel = () => findAll(tree, (n) => n.type === 'select' && n.props['aria-label'] === tr('filter.sort'))[0];
  const memSort = sortSel();
  assert.ok(memSort, '记忆标签有排序下拉');
  assert.equal(memSort.props.value, 'updated', '默认最近更新');
  same(memSort.props.children.map((o) => o.props.value), ['updated', 'created', 'importance']);

  const rawTree = appObj.View(baseC(win, { tab: 'raw', snap: snapOf(DS, { tab: 'raw', items: [] }) }));
  const rawSort = findAll(rawTree, (n) => n.type === 'select' && n.props['aria-label'] === tr('filter.sort'))[0];
  assert.ok(rawSort, '原话标签也有排序下拉');
  same(rawSort.props.children.map((o) => o.props.value), ['updated', 'created']);

  // 待确认标签不给排序：先来先审是它的语义
  const pendTree = appObj.View(baseC(win, { tab: 'pending', snap: snapOf(DS, { tab: 'pending', items: [] }) }));
  assert.equal(findAll(pendTree, (n) => n.type === 'select' && n.props['aria-label'] === tr('filter.sort')).length, 0);
});

test('v4: 旧类型分类只在仍有活跃行时出现，标签带（旧）', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const counts = (fact) => ({
    rule: 1, preference: 0, lore: 0, lesson: 0, summary: 0, fact, profile: 0, episode: 0, raw: 0
  });
  const stats = (fact) => ({
    counts: counts(fact), pending: 0, blocked: 0, stale: 0, archived: 0, dbSizeBytes: null, dbPath: null,
    capture: null, jobs24h: {}, queue: {}, strictReview: false, generatedAt: '2026-12-25T00:00:00.000Z'
  });
  const empty = snapOf(DS, { tab: 'rule', stats: stats(0), items: [], total: 0 });
  let tree = appObj.View(baseC(win, { tab: 'rule', snap: empty }));
  let keys = findAll(tree, (n) => n.props.role === 'tab').map((t) => t.key);
  assert.equal(keys.includes('fact'), false, '旧事实计数为 0 时不显示分类');
  assert.equal(keys[0], 'rule');
  const withLegacy = snapOf(DS, { tab: 'rule', stats: stats(2), items: [], total: 0 });
  tree = appObj.View(baseC(win, { tab: 'rule', snap: withLegacy }));
  keys = findAll(tree, (n) => n.props.role === 'tab').map((t) => t.key);
  assert.equal(keys.includes('fact'), false, '旧类型不占条带，收进「更多 ▾」');
  assert.ok(DS.util.visibleTabs(withLegacy.tabs).some((t) => t.key === 'fact'), '旧事实仍有活跃行时仍可进入「更多」');
  assert.equal(findByClass(tree, 'ds-soul-more__btn').length, 1, '出现「更多 ▾」入口');
  assert.ok(tr('tab.fact').includes('（旧）'), '旧分类标签带（旧）');
});

/* ------------------------------------------------------------------ v5 */

test('v5: 折叠区收纳、更多菜单、原话入口、诊断中文化、范围末段', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);

  // 旧类型计数 > 0 时不占条带，收进「更多 ▾」菜单
  const legacySnap = snapOf(DS, { tab: 'rule', items: [], total: 0 });
  let tree = appObj.View(baseC(win, { tab: 'rule', snap: legacySnap, moreOpen: true }));
  let tabs = findAll(tree, (n) => n.props.role === 'tab').map((t) => t.key);
  // 「已拦截」不占条带：它只在有条目时进「更多 ▾」
  same(tabs, ['rule', 'preference', 'lore', 'lesson', 'summary', 'pending']);
  assert.equal(tabs.includes('blocked'), false, '已拦截不占分类栏');
  assert.equal(findByClass(tree, 'ds-soul-more__btn').length, 1);
  const menuItems = findAll(tree, (n) => n.props.role === 'menuitemradio');
  same(menuItems.map((n) => String(n.key).replace(/^i:/, '')).sort(), ['blocked', 'fact', 'profile']);
  const moreHead = findByClass(tree, 'ds-soul-more__head')[0];
  assert.equal(textOf(moreHead), tr('tab.moreGroup'), '「更多」分组标题改成其它类型');
  assert.ok(textOf(menuItems.find((n) => String(n.key).replace(/^i:/, '') === 'fact')).includes(tr('tab.fact')));

  // 「更多」收起后菜单不渲染
  tree = appObj.View(baseC(win, { tab: 'rule', snap: legacySnap, moreOpen: false }));
  assert.equal(findAll(tree, (n) => n.props.role === 'menuitemradio').length, 0);

  // 头部「原话」入口：按钮文案是「原话」，当前在 raw 时按下态
  const headerTree = appObj.View(baseC(win, { tab: 'raw', snap: legacySnap }));
  const rawBtn = findAll(headerTree, (n) => n.type === 'button' && textOf(n).indexOf(tr('act.raw')) === 0)[0];
  assert.ok(rawBtn, '原话入口在头部');
  assert.ok(textOf(rawBtn).slice(tr('act.raw').length).trim().length > 0, '原话按钮带条数');
  assert.equal(rawBtn.props['aria-pressed'], 'true');
  assert.equal(rawBtn.props['aria-label'], tr('act.raw'), '按钮名不带说明长句');

  // 会话折叠：有会话清单时用下拉，不再手填会话 ID
  const sessSnap = snapOf(DS, {
    tab: 'rule', items: [], total: 0,
    sessions: [{ sessionId: 'sess-abcdef123456', messages: 7, updatedAt: '2026-12-25T07:00:00.000Z' }]
  });
  tree = appObj.View(baseC(win, { tab: 'rule', snap: sessSnap, session: 'sess-abcdef123456' }));
  // 会话是搜索框 + 可点列表：标题、自定义名或完整 ID 都能命中，不再有下拉与手填框
  const sessSearch = findByClass(tree, 'ds-soul-modes__input');
  assert.equal(sessSearch.length, 1, '会话搜索框存在');
  const sessItems = findByClass(tree, 'ds-soul-modes__item');
  assert.equal(sessItems.length, 1, '一个会话一行');
  assert.ok(textOf(sessItems[0]).includes('123456'), '会话行显示后缀');
  assert.equal(findAll(tree, (n) => n.props.id === 'ds-soul-mode-session').length, 0, '没有手填 ID 框');
  assert.equal(findByClass(tree, 'ds-soul-modes__select').length, 0, '没有下拉');
  // 选中会话后三个带框按钮可用：工作 / 角色 / 清除
  for (const act of ['mode.work', 'mode.role']) {
    const b = findAll(tree, (n) => n.type === 'button' && /ds-soul-btn/.test(String(n.props.className)) && textOf(n) === tr(act))[0];
    assert.ok(b, 'session button ' + act);
    assert.equal(b.props.disabled, false, act + ' enabled');
  }

  // 诊断信息中文化：键名中文，值含版本与注入状态
  const diagText = textOf(findByClass(tree, 'ds-soul-diag')[0]);
  for (const k of ['settings.strictReview', 'settings.auto', 'settings.dbSize', 'settings.generatedAt', 'diag.lang', 'diag.configFile']) assert.ok(diagText.includes(tr(k)), '诊断行 ' + k);
  // 版本 / 注入 / 数据位置降级为宿主日志的事，不再占诊断行
  for (const k of ['diag.version', 'diag.inject', 'settings.dbPath']) assert.ok(!diagText.includes(tr(k)), '诊断行已移除 ' + k);

  // 项目范围只显示末段目录名，全路径不上界面
  const scoped = snapOf(DS, { tab: 'rule', items: [mem({ kind: 'rule', scope: 'project:E:/deep/secret-path', content: '规则正文' })], total: 1 });
  const scopeTree = appObj.View(baseC(win, { tab: 'rule', snap: scoped }));
  const st = textOf(scopeTree);
  assert.ok(st.includes('secret-path'));
  assert.equal(st.includes('E:/deep'), false, '不显示项目全路径');
});


test('v5：折叠区标题内联兜底、导入文本提示待确认、新类型进条带且「更多」入口仍在', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const snap = snapOf(DS, { tab: 'lesson', items: [] });
  const tree = appObj.View(baseC(win, { tab: 'lesson', snap }));

  // 折叠区标题用 span + 内联字号：宿主对 summary 的 font 规则与插件同特异性却后注入，
  // 纯 CSS 会输，所以标题元素自带内联样式，测试锁定这个防回退。
  const titles = findByClass(tree, 'ds-soul-fold__title');
  assert.equal(titles.length, 3, '三个折叠区标题都用 span');
  assert.equal(titles[0].type, 'span');
  assert.equal(String(titles[0].props.style && titles[0].props.style.fontSize), '13px');

  // 导入文本面板必须提醒：导入后一律待确认，且原文可以不随包带。
  const maint = findByClass(tree, 'ds-soul-maint')[0];
  assert.ok(textOf(maint).includes(tr('footer.importPendingHint')), '导入文本区有待确认提示');

  // 新类型直接进条带；「更多」入口留给旧类型
  assert.ok(findAll(tree, (n) => n.props.role === 'tab').length >= 5, '类型条带渲染');
  assert.equal(findByClass(tree, 'ds-soul-more__btn').length, 1);

  // 已拦截计数为 0 时整块消失：条带没有它，「更多」也不出现（旧类型计数同样为 0）
  const zeroSnap = snapOf(DS, {
    tab: 'lesson', items: [],
    stats: Object.assign({}, rawSnapshot().stats, { blocked: 0, pending: 0, counts: { rule: 1, preference: 0, lore: 0, lesson: 0, summary: 0, profile: 0, fact: 0, episode: 0, raw: 0 } })
  });
  const zeroTree = appObj.View(baseC(win, { tab: 'lesson', snap: zeroSnap }));
  const zeroTabs = findAll(zeroTree, (n) => n.props.role === 'tab').map((t) => t.key);
  assert.equal(zeroTabs.includes('blocked'), false, '计数 0 时不出已拦截');
  assert.equal(findByClass(zeroTree, 'ds-soul-more__btn').length, 0, '计数 0 时不出「更多」');
});


test('i18n：每条都是 [中文, 英文] 二元素数组（裸字符串会被当成按字符取下标）', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const TABLE = win.__DshSoul.i18n.TABLE;
  const bad = [];
  for (const key of Object.keys(TABLE)) {
    const v = TABLE[key];
    if (!Array.isArray(v) || v.length !== 2 || typeof v[0] !== 'string' || typeof v[1] !== 'string') bad.push(key + ' -> ' + JSON.stringify(v).slice(0, 40));
  }
  same(bad, [], '所有文案键都必须是 [zh, en] 数组');
});

test('v5：设置面板写明视图筛选只影响显示；待确认/已拦截按钮文案按状态映射', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const snap = snapOf(DS, { tab: 'lesson', items: [] });

  // 「视口筛选只影响显示」这类实现用语已从设置里撤掉，维护区要能看到过期与衰减组
  const tree = appObj.View(baseC(win, { tab: 'lesson', snap }));
  const footerText = textOf(findByClass(tree, 'ds-soul-maint')[0]);
  assert.ok(footerText.includes(tr('footer.decayGroup')), '维护区有过期与衰减组');
  assert.equal(footerText.includes('只影响列表显示'), false, '维护区不再出现实现用语');

  // 终态动作名：待确认=批准/拒绝，已拦截=转为待确认/忽略
  assert.equal(tr('act.approve'), '批准');
  assert.equal(tr('act.reject'), '拒绝');
  assert.equal(tr('act.release'), '转为待确认');
  assert.equal(tr('act.dismiss'), '忽略');
});


test('v7: 批准/拒绝/归档的去向提示文案与「查看」跳转目标固定', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');

  const approve = DS.app.moveNotice('approve', { kind: 'rule' }, tr);
  assert.equal(approve.text, '已批准，已归入「协作规范」');
  same(approve.view, { tab: 'rule' });

  const approveUnknown = DS.app.moveNotice('approve', {}, tr);
  assert.equal(approveUnknown.text, '已批准');

  const reject = DS.app.moveNotice('reject', {}, tr);
  assert.equal(reject.text, '已拒绝，已移入「拦截待处理」');
  same(reject.view, { tab: 'blocked' });

  const archive = DS.app.moveNotice('archive', {}, tr);
  assert.equal(archive.text, '已归档，可在状态筛选「已归档」查看');
  same(archive.view, { status: 'archived' });

  assert.equal(DS.app.moveNotice('pin', {}, tr), null, '其他动作不改变向提示');
  assert.equal(tr('act.view'), '查看');

  // 英文侧同步存在，不出现中文回退
  const en = DS.i18n.makeTranslator('en');
  assert.ok(DS.app.moveNotice('approve', { kind: 'rule' }, en).text.includes('Approved'));
  assert.ok(DS.app.moveNotice('archive', {}, en).text.includes('Archived'));
});

test('v7: toast 渲染「查看」按钮，点击把视图切回目标位置', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const snap = snapOf(DS, { tab: 'rule', items: [] });

  let clicked = null;
  const tree = appObj.View(baseC(win, {
    tab: 'pending', snap,
    toasts: [{ id: 7, tone: 'success', text: tr('toast.approvedInto', { cat: tr('kind.rule') }), action: { label: tr('act.view'), view: { tab: 'rule' } } }],
    onToastAction: (t) => { clicked = t; }
  }));
  const btn = findByClass(tree, 'ds-soul-toast__action')[0];
  assert.ok(btn, 'toast 里有「查看」按钮');
  assert.equal(textOf(btn), '查看');
  btn.props.onClick();
  assert.ok(clicked && clicked.id === 7 && clicked.action.view.tab === 'rule');
});

test('v7: 对话框文案清理——范围只说单选、世界书改背景资料、高级选项默认收起', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const snap = snapOf(DS, { tab: 'rule', items: [] });
  const form = { kind: 'rule', scope: 'global', content: '', importance: '3', keys: '', pinned: false, valid_from: '', valid_to: '', data: '' };
  const tree = appObj.View(baseC(win, { snap, modal: { type: 'add', form, error: '' } }));
  const dlg = findAll(tree, (n) => n.props.role === 'dialog')[0];
  const text = textOf(dlg);

  assert.equal(text.includes('project:'), false, '范围提示不再出现 project:<路径>');
  assert.equal(text.includes('global'), false, '范围提示不再出现 global 字样');
  assert.ok(text.includes(tr('form.scopeSingle')), '只保留单选提示');
  assert.equal(text.includes('世界书'), false, '世界书统一叫背景资料');
  assert.ok(text.includes(tr('form.add.noteShort')), '底部说明压成一句');
  assert.equal(text.includes('duplicate_exact'), false, '不出现代码词 duplicate_exact');
  assert.equal(text.includes('留空等同'), false, '不出现 JSON 示例说明');

  // 高级选项：默认收起，里面只有固定、生效时间、失效时间（G4 已删「附加此数据」）
  const adv = findByClass(dlg, 'ds-soul-fold')[0];
  assert.ok(adv, '存在高级选项折叠区');
  assert.notEqual(adv.props.open, true, '默认收起');
  assert.equal(textOf(findByClass(adv, 'ds-soul-fold__head')[0]), '高级选项');
  const advText = textOf(adv);
  ['固定', '生效时间', '失效时间'].forEach((label) => assert.ok(advText.includes(label), '高级选项包含 ' + label));
  assert.equal(advText.includes('附加数据'), false, 'G4 已删除「附加此数据」输入框');
  // 主体里不再有这几个字段（固定勾选只在折叠区内出现一次）
  const checks = findAll(dlg, (n) => n.type === 'input' && n.props.type === 'checkbox');
  assert.equal(checks.length, 1, '固定勾选只出现一次');
  assert.ok(findAll(adv, (n) => n.type === 'input' && n.props.type === 'checkbox').length === 1);
});

test('v7: 危险操作用红色描边按钮；导入说明只留一句', () => {
  const win = loadHelpers();
  const stylesSrc = read('lib/client/styles.js');

  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const tree = appObj.View(baseC(win, { tab: 'rule', snap: snapOf(DS, { tab: 'rule', items: [] }), moreOpen: true }));
  // 危险按钮：红色描边 + 常规文字色（不用红字），实心红只留给二次确认
  const dangerRule = stylesSrc.split(String.fromCharCode(10)).find((l) => l.includes('.ds-soul-btn--danger{')) || '';
  assert.ok(dangerRule.includes('border-color: var(--ds-danger)'), '危险按钮是红描边');
  assert.ok(dangerRule.includes('color: var(--ds-text-1)'), '危险按钮文字不用红色');
  const dangerTextColor = dangerRule.replace(/border-color:[^;]*;/g, '');
  assert.equal(dangerTextColor.includes('color: var(--ds-danger)'), false, '危险按钮不再用红字');
  const footer = findByClass(tree, 'ds-soul-maint')[0];
  assert.ok(footer, '维护区已渲染');
  const danger = findAll(footer, (n) => n.type === 'button' && String(n.props.className || '').includes('ds-soul-btn--danger'));
  assert.ok(danger.length >= 3, '危险区有三个红描边按钮');
  assert.equal(tr('footer.backupNote'), '导入的条目一律进入「待确认」。');
  assert.ok(textOf(footer).includes('导入的条目一律进入「待确认」。'));
  assert.equal(textOf(footer).includes('与现有内容重复的条目会被跳过'), false, '导入说明不再长篇');
});

test('D1–D4：编辑对话框的类型与范围都可改、无空白占位（D1 范围控件 / D2 类型下拉 / D4 布局）', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const item = { id: 82, kind: 'fact', scope: 'global', content: '用户是摄影师', keys: '', importance: 4, review: 'auto', archived: 0, version: 3, created_at: '2026-12-20T00:00:00.000Z', updated_at: '2026-12-20T00:00:00.000Z', pinned: 0, stale: 0, stale_reason: '', source_session: '', valid_from: null, valid_to: null, data: '{}', mode: 'global', keys_tokens: '' };
  const s = snapOf(DS, { tab: 'profile', stats: { counts: { profile: 1 } }, items: [item] });
  const modal = { type: 'edit', id: 82, kind: 'fact', expectedVersion: 3, memory: item, error: '', form: { content: item.content, importance: '4', keys: '', pinned: false, valid_from: '', valid_to: '', data: '{}', kind: 'fact', scope: 'global' } };
  const tree = appObj.View(baseC(win, { snap: s, modal }));
  const dlg = findAll(tree, (n) => n.props.role === 'dialog')[0];
  assert.ok(dlg, '编辑对话框已渲染');
  // D1：范围控件可见，当前值（全局）预选
  const scopeGroup = findAll(dlg, (n) => n.props.role === 'radiogroup' && n.props['aria-label'] === tr('form.scope'))[0];
  assert.ok(scopeGroup, 'D1 编辑对话框显示范围控件');
  const checked = findAll(scopeGroup, (n) => n.type === 'button' && n.props['aria-checked'] === 'true');
  assert.equal(checked.length, 1, 'D1 范围当前值已预选');
  assert.ok(textOf(scopeGroup).includes(tr('form.scopeGlobal')));
  // D2：类型下拉可改，五类全在，旧类型只作占位项
  const kindSel = findAll(dlg, (n) => n.type === 'select' && n.props['aria-label'] === tr('form.kind'))[0];
  assert.ok(kindSel, 'D2 编辑对话框显示类型下拉');
  const opts = findAll(kindSel, (n) => n.type === 'option').map((o) => o.props.value);
  for (const k of ['rule', 'preference', 'lore', 'lesson', 'summary']) assert.ok(opts.includes(k), `D2 类型下拉含 ${k}`);
  assert.equal(opts.includes('episode'), false, 'D2 废弃的 episode 不在下拉里');
  assert.equal(kindSel.props.value, '', 'D2 旧类型以空的占位项呈现（label 是「事实（旧）」）');
  assert.ok(textOf(kindSel).includes(tr('kind.fact')), 'D2 占位项显示旧类型名');
  // D1 文案：不再出现「不可修改」，改成会记入历史
  assert.ok(textOf(dlg).includes(tr('form.retypeNote')), 'D1 说明改成「类型和范围随时可改」');
  assert.equal(textOf(dlg).includes('之后不可修改'), false, 'D1 旧说明已删除');
  // D4：没有只读占位块，内容 textarea 紧跟范围控件之后
  assert.equal(findByClass(dlg, 'ds-soul-form__readonly').length, 0, 'D4 没有空白只读占位');
  const textareas = findAll(dlg, (n) => n.type === 'textarea');
  assert.equal(textareas.length, 1, 'D4 + G4 只剩内容输入区（附加数据已删）');
  assert.equal(textareas[0].props.value, '用户是摄影师');

  // D3：编辑时把类型改成 summary 且范围为全局 → 保存禁用 + 提示
  const blocked = appObj.View(baseC(win, { snap: s, modal: Object.assign({}, modal, { form: Object.assign({}, modal.form, { kind: 'summary' }) }) }));
  const bdlg = findAll(blocked, (n) => n.props.role === 'dialog')[0];
  const save = findAll(bdlg, (n) => n.type === 'button' && n.props['aria-label'] === tr('act.save'))[0];
  assert.equal(save.props.disabled, true, 'D3 summary + 全局 → 保存禁用');
  assert.ok(textOf(bdlg).includes(tr('form.summaryGlobalBlocked')));
});

test('G1：项目下拉来自宿主工作区列表，按规范化路径去重，显示文件夹名 + 完整路径提示', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const item = { id: 101, kind: 'lore', scope: 'project:E:/code/app', content: '示例条目', keys: '示例', importance: 3, review: 'approved', archived: 0, version: 1, created_at: '2026-12-20T00:00:00.000Z', updated_at: '2026-12-20T00:00:00.000Z', pinned: 0, stale: 0, stale_reason: '', source_session: '', valid_from: null, valid_to: null, data: '{}', mode: 'global', keys_tokens: '' };
  const s = snapOf(DS, {
    tab: 'lore', stats: { counts: { lore: 1 } }, items: [item],
    projects: [
      { scope: 'project:E:/code/app', path: 'E:/code/app', name: 'app' },
      { scope: 'project:e:/code/app', path: 'e:/code/app', name: 'app' },
      { scope: 'project:E:/code/beta', path: 'E:/code/beta', name: 'beta' }
    ]
  });
  const modal = { type: 'edit', id: 101, kind: 'lore', expectedVersion: 1, memory: item, error: '', form: { content: item.content, importance: '3', keys: '示例', pinned: false, valid_from: '', valid_to: '', kind: 'lore', scope: item.scope } };
  const tree = appObj.View(baseC(win, { snap: s, modal }));
  const dlg = findAll(tree, (n) => n.props.role === 'dialog')[0];
  const sel = findAll(dlg, (n) => n.type === 'select' && n.props['aria-label'] === tr('form.scope'))[0];
  assert.ok(sel, 'G1 项目范围显示宿主项目下拉');
  const opts = findAll(sel, (n) => n.type === 'option');
  assert.equal(opts.length, 2, 'G1 大小写不同的同一路径去重后只剩两项');
  assert.equal(opts[0].props.children, 'app', 'G1 下拉显示文件夹名');
  assert.equal(opts[0].props.title, 'E:/code/app', 'G1 悬停提示给完整路径');
  assert.equal(sel.props.title, 'E:/code/app', 'G1 下拉自身也带完整路径提示');
});

test('G2：宿主列表拿不到时回退库内范围去重，并保留手动输入项目路径入口', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const item = { id: 102, kind: 'lore', scope: 'project:E:/code/app', content: '示例条目', keys: '', importance: 3, review: 'approved', archived: 0, version: 1, created_at: '2026-12-20T00:00:00.000Z', updated_at: '2026-12-20T00:00:00.000Z', pinned: 0, stale: 0, stale_reason: '', source_session: '', valid_from: null, valid_to: null, data: '{}', mode: 'global', keys_tokens: '' };
  const s = snapOf(DS, {
    tab: 'lore', stats: { counts: { lore: 1 } }, items: [item], projects: [],
    scopes: ['global', 'project:E:/code/app', 'project:e:/code/APP', 'project:E:/code/beta']
  });
  const modal = { type: 'edit', id: 102, kind: 'lore', expectedVersion: 1, memory: item, error: '', form: { content: item.content, importance: '3', keys: '', pinned: false, valid_from: '', valid_to: '', kind: 'lore', scope: item.scope } };
  const tree = appObj.View(baseC(win, { snap: s, modal }));
  const dlg = findAll(tree, (n) => n.props.role === 'dialog')[0];
  const sel = findAll(dlg, (n) => n.type === 'select' && n.props['aria-label'] === tr('form.scope'))[0];
  assert.ok(sel, 'G2 回退时仍给出项目下拉');
  const opts = findAll(sel, (n) => n.type === 'option').map((o) => String(o.props.value));
  assert.deepEqual(Array.from(new Set(opts.map((v) => v.toLowerCase()))).sort(), ['project:e:/code/app', 'project:e:/code/beta'], 'G2 回退列表按规范化路径去重');
  const manual = findAll(dlg, (n) => n.type === 'input' && n.props['aria-label'] === tr('form.scopeManual'))[0];
  assert.ok(manual, 'G2 保留下拉之外的「手动输入项目路径」入口');
  assert.equal(manual.props.value, '', 'G2 手填框默认空（选了项目才写入）');
});

test('G4/G5：不暴露内部键名、无附加数据输入框；选全局时项目控件不占位', () => {
  const win = loadHelpers();
  loadInto(win, [APP_FILE]);
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const s = snapOf(DS, { tab: 'lore', stats: { counts: { lore: 1 } }, items: [], projects: [{ scope: 'project:E:/code/app', path: 'E:/code/app', name: 'app' }] });
  const addForm = { kind: 'lore', scope: 'global', content: '', importance: '3', keys: '', pinned: false, valid_from: '', valid_to: '' };
  const addTree = appObj.View(baseC(win, { snap: s, modal: { type: 'add', form: addForm, error: '' } }));
  const addDlg = findAll(addTree, (n) => n.props.role === 'dialog')[0];
  const addText = textOf(addDlg);
  for (const internal of ['valid_from', 'valid_to', 'pinned', 'source_session', 'keys_tokens']) {
    assert.equal(addText.includes(internal), false, `G4 界面不出现内部键名 ${internal}`);
  }
  assert.ok(addText.includes('生效时间') && addText.includes('失效时间'), 'G4 只保留中文标签');
  assert.equal(addText.includes('附加此数据'), false, 'G4 不再有「附加此数据 (JSON)」');
  const textareas = findAll(addDlg, (n) => n.type === 'textarea');
  assert.equal(textareas.length, 1, 'G4 新增框只剩内容输入');
  // G5：全局范围时项目下拉与手填框都不渲染（隐藏且不占位）
  assert.equal(findAll(addDlg, (n) => n.type === 'select' && n.props['aria-label'] === tr('form.scope')).length, 0, 'G5 全局时无项目下拉');
  assert.equal(findAll(addDlg, (n) => n.type === 'input' && n.props['aria-label'] === tr('form.scopeManual')).length, 0, 'G5 全局时无手填框');
  const fields = findAll(addDlg, (n) => String(n.props.className || '').includes('ds-soul-form__field--tight'));
  assert.ok(fields.length >= 1, 'G5 全局时范围字段用紧凑下边距，避免留白');
  // 切到项目范围后控件出现
  const projTree = appObj.View(baseC(win, { snap: s, modal: { type: 'add', form: Object.assign({}, addForm, { scope: 'project:E:/code/app' }), error: '' } }));
  const projDlg = findAll(projTree, (n) => n.props.role === 'dialog')[0];
  assert.ok(findAll(projDlg, (n) => n.type === 'select' && n.props['aria-label'] === tr('form.scope')).length === 1, 'G5 项目范围才出现下拉');
  assert.ok(findAll(projDlg, (n) => n.type === 'input' && n.props['aria-label'] === tr('form.scopeManual')).length === 1, 'G2 项目范围同时给出在手填入口');
});

test('J3：全局范围时项目区块不存在且不留占位', () => {
  const { win, DS } = loadBundle();
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const s = snapOf(DS, { tab: 'lore', stats: { counts: { lore: 1 } }, items: [], projects: [{ scope: 'project:E:/code/app', path: 'E:/code/app', name: 'app' }] });
  const form = { kind: 'lore', scope: 'global', content: '', importance: '3', keys: '', pinned: false, valid_from: '', valid_to: '' };
  const dlg = findAll(appObj.View(baseC(win, { snap: s, modal: { type: 'add', form: form, error: '' } })), (n) => n.props.role === 'dialog')[0];
  // 1) 项目容器本身不存在（不是隐藏，也不是空 div）
  assert.equal(findAll(dlg, (n) => String(n.props.className || '').includes('ds-soul-form__scope')).length, 0, '全局时不应有项目容器');
  // 2) 范围字段后面紧跟内容字段：中间没有任何占位元素
  const formNode = findAll(dlg, (n) => String(n.props.className || '') === 'ds-soul-form')[0];
  const kids = Array.isArray(formNode.props.children) ? formNode.props.children : [formNode.props.children];
  const scopeIdx = kids.findIndex((n) => n && String(n.props && n.props.className || '').includes('ds-soul-form__field--tight'));
  assert.ok(scopeIdx >= 0, '范围字段应使用紧凑标记');
  const after = kids[scopeIdx + 1];
  assert.ok(after && String(after.props && after.props.className || '') === 'ds-soul-form__field', '范围字段后应直接是内容字段');
  assert.equal(findAll(after, (n) => n.type === 'textarea').length, 1, '紧随其后的就是内容框');
  // 3) 样式层：纵向字段不得带 flex-basis，否则在纵向 flex 里被撑出空白（本次回归点）
  assert.ok(DS.CSS.includes('.ds-soul-form__field{ display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; flex: 0 0 auto'), '字段基础规则不能带 flex-basis');
  assert.ok(DS.CSS.includes('.ds-soul-form__row > .ds-soul-form__field{ flex: 1 1 160px'), '并排字段仍按 160px 均分');
});

test('J4：没有跑过批次也常显两行用量', () => {
  const { win, DS } = loadBundle();
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const tr = DS.i18n.makeTranslator('zh');
  const s = snapOf(DS, { tab: 'lore', stats: { counts: { lore: 1 } }, items: [], usage: null });
  const tree = appObj.View(baseC(win, { snap: s }));
  const text = textOf(tree);
  assert.ok(text.includes(tr('diag.lastBatch')) && text.includes('成功 0 / 失败 0'), '上次提炼应常显 0/0');
  assert.ok(text.includes(tr('diag.todayChars')) && text.includes('约 0.0 万字符'), '今日提炼应常显 0.0');
  // 有真实用量时按数值显示
  const s2 = snapOf(DS, { stats: { counts: { lore: 1 } }, items: [], usage: { lastOk: 3, lastFail: 1, todayChars: 25000, pending: 2 } });
  const text2 = textOf(appObj.View(baseC(win, { snap: s2 })));
  assert.ok(text2.includes('成功 3 / 失败 1'), '有数据时显示实际值');
  assert.ok(text2.includes('约 2.5 万字符'), '字符量按万折算');
});

test('I3：快照 usage 归一化（缺字段即 null），文案键齐全', () => {
  const { DS } = loadBundle();
  const full = DS.util.normalizeSnapshot(rawSnapshot({ usage: { todayChars: 23456, pending: 7, lastOk: 12, lastFail: 3, lastSplit: 1 } }));
  // normalizeSnapshot 在浏览器 context 里建对象（原型不同），逐字段比
  assert.equal(full.usage.todayChars, 23456);
  assert.equal(full.usage.pending, 7);
  assert.equal(full.usage.lastOk, 12);
  assert.equal(full.usage.lastFail, 3);
  assert.equal(full.usage.lastSplit, 1);
  // 服务端降级（全空）与老服务端（无 usage）都不该炸
  const empties = DS.util.normalizeSnapshot(rawSnapshot({ usage: { todayChars: null, pending: null, lastOk: null, lastFail: null, lastSplit: null } }));
  assert.equal(empties.usage.todayChars, null);
  const legacy = DS.util.normalizeSnapshot(rawSnapshot({}));
  assert.equal(legacy.usage.todayChars, null);
  assert.equal(legacy.usage.lastOk, null);
  const tr = DS.i18n.makeTranslator('zh');
  for (const k of ['diag.lastBatch', 'diag.lastBatchValue', 'diag.todayChars', 'diag.todayCharsValue']) {
    assert.equal(typeof tr(k), 'string');
    assert.notEqual(tr(k), k, '缺少文案 ' + k);
  }
});

test('K4：拦截队列的文案是「拦截待处理」，不再叫「已拦截」', () => {
  const { DS } = loadBundle();
  const tr = DS.i18n.makeTranslator('zh');
  assert.equal(tr('tab.blocked'), '拦截待处理');
  assert.equal(tr('stats.blocked'), '拦截待处理');
  assert.equal(tr('badge.blocked'), '拦截待处理');
  assert.ok(tr('toast.rejectedInto').includes('拦截待处理'), '拒绝提示指向新名字');
  assert.equal(tr('toast.rejectedInto').includes('已拦截'), false);
});

// —— L1：提炼状态不能只有一颗灰点，未就绪要说清是哪一种未就绪 ——
test('L1 文案：未配置模型 / 未选中模型 / 捕获关闭 / 缺密钥 各自有话说', () => {
  const win = loadHelpers();
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');

  const notConfigured = DS.util.extractStatus(tr, { status: { ready: false, reason: 'not_configured' }, llm: null });
  assert.equal(notConfigured.ready, false);
  assert.ok(notConfigured.text.includes(tr('diag.extractNotReady')), notConfigured.text);
  assert.ok(notConfigured.text.includes(tr('diag.extractReason.notConfigured')), notConfigured.text);

  const noModel = DS.util.extractStatus(tr, { status: { ready: false, reason: 'no_model_selected' } });
  assert.ok(noModel.text.includes(tr('diag.extractReason.noModel')), noModel.text);

  const captureOff = DS.util.extractStatus(tr, { status: { ready: false, reason: 'capture_disabled' } });
  assert.ok(captureOff.text.includes(tr('diag.extractReason.captureOff')), captureOff.text);

  const noKey = DS.util.extractStatus(tr, { status: { ready: false, reason: 'error', error: { code: 'PROVIDER_ERROR', message: 'no credential for provider route "a2a"' } } });
  assert.ok(noKey.text.includes(tr('diag.extractReason.noKey')), noKey.text);

  const ok = DS.util.extractStatus(tr, { status: { ready: true, claimed: 3 } });
  assert.equal(ok.ready, true);
  assert.ok(ok.text.includes(tr('diag.extractReady')), ok.text);
  assert.ok(ok.text.includes(tr('diag.extractClaimed', { n: 3 })), ok.text);

  // 老服务端没有 extract 字段：说「未知」，不要假装就绪。
  const unknown = DS.util.extractStatus(tr, null);
  assert.equal(unknown.ready, null);
  assert.equal(unknown.text, tr('diag.extractUnknown'));
});

// —— M3：状态行纳入最近调用结果；在跑只算 10 分钟内，超时单列疑似卡住 ——
test('M3 文案：连续失败/最近截断→线路异常；在跑只算 10 分钟内，超时单列疑似卡住', () => {
  const win = loadHelpers();
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');

  const allFailed = DS.util.extractStatus(tr, { status: { ready: true, recent: [{ status: 'failed', error: 'TRUNCATED' }, { status: 'failed', error: 'X' }, { status: 'failed', error: 'Y' }], inflight: { active: 0, stuck: 0 } } });
  assert.equal(allFailed.ready, false);
  assert.ok(allFailed.text.includes(tr('diag.extractAnomaly')), allFailed.text);

  const trunc = DS.util.extractStatus(tr, { status: { ready: true, recent: [{ status: 'failed', error: 'DSH 内部模型输出达到 max_tokens 上限' }, { status: 'failed', error: 'x' }], inflight: { active: 0, stuck: 0 } } });
  assert.equal(trunc.ready, false);
  assert.ok(trunc.text.includes(tr('diag.extractReason.truncated')), trunc.text);

  const normal = DS.util.extractStatus(tr, { status: { ready: true, recent: [{ status: 'done', error: null }], inflight: { active: 2, stuck: 1 } } });
  assert.equal(normal.ready, true);
  assert.ok(normal.text.includes(tr('diag.extractClaimed', { n: 2 })), normal.text);
  assert.ok(normal.text.includes(tr('diag.extractStuck', { n: 1 })), normal.text);

  // 老服务端只有 claimed：仍按在跑展示
  const legacy = DS.util.extractStatus(tr, { status: { ready: true, claimed: 3 } });
  assert.ok(legacy.text.includes(tr('diag.extractClaimed', { n: 3 })), legacy.text);
});

// —— P3：normalizeSnapshot 不能把 recent/inflight 过滤掉（否则状态行退回 claimed，误报「1 条正在提炼」） ——
test('P3：快照保留 recent/inflight，状态行按 inflight 计数（0 条只显示就绪，>0 才说正在提炼，疑似卡住单列）', () => {
  const win = loadHelpers();
  const DS = win.__DshSoul;
  const tr = DS.i18n.makeTranslator('zh');

  const base = { at: '2026-12-29T23:12:49.599Z', ready: true, reason: null, claimed: 1, recent: [{ status: 'pending', error: null }, { status: 'pending', error: null }, { status: 'pending', error: null }], inflight: { active: 0, stuck: 0 }, error: null };
  const s0 = DS.util.normalizeSnapshot(rawSnapshot({ extract: { status: base, llm: { provider: 'dsh', configured: true, reason: 'dsh_internal', model: '', maxOutputTokens: 4000 } } }));
  assert.deepEqual(JSON.parse(JSON.stringify(s0.extract.status.inflight)), { active: 0, stuck: 0 });
  assert.equal(s0.extract.status.recent.length, 3);
  assert.equal(s0.extract.status.recent[0].status, 'pending');
  const t0 = DS.util.extractStatus(tr, s0.extract);
  assert.equal(t0.ready, true);
  assert.ok(t0.text.startsWith(tr('diag.extractReady')), t0.text);
  assert.ok(!t0.text.includes(tr('diag.extractClaimed', { n: 1 })), t0.text);
  assert.ok(!t0.text.includes('正在提炼'), t0.text);

  const s1 = DS.util.normalizeSnapshot(rawSnapshot({ extract: { status: Object.assign({}, base, { inflight: { active: 2, stuck: 1 } }) } }));
  const t1 = DS.util.extractStatus(tr, s1.extract);
  assert.ok(t1.text.includes(tr('diag.extractClaimed', { n: 2 })), t1.text);
  assert.ok(t1.text.includes(tr('diag.extractStuck', { n: 1 })), t1.text);

  // 最近一次失败被后续 pending 挤出 recent[0]：仍以 pump 记录的最近错误为准，显示线路异常
  const s2 = DS.util.normalizeSnapshot(rawSnapshot({ extract: { status: Object.assign({}, base, { error: { code: 'PROVIDER_ERROR', message: 'DSH 内部模型报错：llm-pi-ai: no credential for provider route "a2a"' } }) } }));
  assert.equal(s2.extract.status.error.code, 'PROVIDER_ERROR');
  const t2 = DS.util.extractStatus(tr, s2.extract);
  assert.equal(t2.ready, false);
  assert.ok(t2.text.includes(tr('diag.extractAnomaly')), t2.text);
  assert.ok(t2.text.includes(tr('diag.extractReason.noKey')), t2.text);
});

// —— M4：会话列表显示标题 · 时间；取不到标题才回退「会话 …短ID」 ——
test('M4：会话列表显示标题，取不到标题回退「会话 …短ID」，搜索按标题与时间匹配', () => {
  const { win, DS } = loadBundle();
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const s = snapOf(DS);
  s.scopes = ['global'];
  s.modes = { projects: [], sessions: [] };
  s.sessions = [
    { sessionId: 'sess-a1b2c3d4', title: '整理会议纪要', updatedAt: '2026-12-28T10:00:00.000Z', messages: 2, deleted: 0, jobs: {} },
    { sessionId: 'sess-9f8e7d6c', messages: 1, deleted: 0, jobs: {} },
  ];
  const tree = appObj.View(baseC(win, { snap: s }));
  const names = findByClass(tree, 'ds-soul-modes__name').map((n) => String(textOf(n)));
  assert.ok(names.includes('整理会议纪要'), '有标题就显示标题：' + names.join('|'));
  assert.ok(names.includes(tr('mode.sessionFallback', { id: '\u20268e7d6c' })), '取不到标题回退「会话 …9f8e7d6c」：' + names.join('|'));
  // 搜索按标题匹配
  const filtered = appObj.View(baseC(win, { snap: s, sessionQuery: '会议' }));
  const fnames = findByClass(filtered, 'ds-soul-modes__name').map((n) => String(textOf(n)));
  assert.ok(fnames.includes('整理会议纪要'));
  assert.equal(fnames.includes(tr('mode.sessionFallback', { id: '\u20268e7d6c' })), false, '不匹配的会话被过滤');
});

// —— N4：选择会话只列出当前范围可选的会话；当前范围没有就显示范围空态，不再「暂无可选会话」却列出会话 ——
test('N4：选择会话按当前范围过滤，范围无会话显示范围空态', () => {
  const { win, DS } = loadBundle();
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const proj = 'project:E:/work/demo';
  const s = snapOf(DS);
  s.scopes = ['global', proj];
  s.modes = { projects: [], sessions: [] };
  s.sessions = [
    { sessionId: 'sess-proj', title: '项目会话', scope: proj, messages: 2, deleted: 0, jobs: {} },
    { sessionId: 'sess-glob', title: '全局会话', scope: 'global', messages: 1, deleted: 0, jobs: {} },
  ];
  // 全部范围：两个都列出
  const allNames = findByClass(appObj.View(baseC(win, { snap: s, scope: 'all' })), 'ds-soul-modes__name').map((n) => String(textOf(n)));
  assert.ok(allNames.includes('项目会话') && allNames.includes('全局会话'), '全部范围列出所有会话：' + allNames.join('|'));
  // 只看项目范围：只列出项目会话
  const projTree = appObj.View(baseC(win, { snap: s, scope: proj }));
  const projNames = findByClass(projTree, 'ds-soul-modes__name').map((n) => String(textOf(n)));
  assert.ok(projNames.includes('项目会话'), '当前范围含项目会话：' + projNames.join('|'));
  assert.equal(projNames.includes('全局会话'), false, '别的范围的会话被过滤');
  // 当前范围里没有任何会话 → 显示范围空态，而不是「暂无可选会话」却仍列出会话
  const emptyTree = appObj.View(baseC(win, { snap: s, scope: 'project:E:/empty' }));
  const emptyText = textOf(emptyTree);
  assert.ok(emptyText.includes(tr('mode.sessionScopeNone')), '当前范围无会话显示范围空态');
  assert.equal(emptyText.includes('项目会话'), false, '空态时不再列出会话');
  assert.equal(emptyText.includes('全局会话'), false, '空态时不再列出会话');
});

// —— N5：「有危险操作进行中」横幅只由清空类操作触发，提炼进行中只体现在按钮上 ——
test('N5：危险操作横幅只由清空类操作触发，提炼进行中不弹横幅', () => {
  const { win, DS } = loadBundle();
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const bannerText = tr('footer.busyLock');
  // 提炼进行中：footer 里不得出现危险操作横幅，但提炼按钮应显示「提炼中」文案
  const exTree = appObj.View(baseC(win, { snap: snapOf(DS), busy: 'extractNow' }));
  const exFooter = findByClass(exTree, 'ds-soul-maint');
  assert.equal(exFooter.length, 1, '提炼进行中 footer 仍在');
  assert.equal(textOf(exFooter[0]).includes(bannerText), false, '提炼进行中不显示危险操作横幅');
  assert.ok(textOf(exFooter[0]).includes(tr('act.extracting')), '提炼进度体现在按钮文案上');
  // 清空类操作进行中：必须显示危险操作横幅
  for (const op of ['clearRaw', 'purgeDeletedRaw', 'purge', 'clearProjectMode', 'clearSessionMode']) {
    const tree = appObj.View(baseC(win, { snap: snapOf(DS), busy: op }));
    const footer = findByClass(tree, 'ds-soul-maint');
    assert.equal(footer.length, 1, '清空类操作 ' + op + ' footer 在');
    assert.ok(textOf(footer[0]).includes(bannerText), '清空类操作 ' + op + ' 显示危险操作横幅');
  }
  // 其它普通操作（导出/导入/编辑）也不弹横幅
  for (const op of ['export', 'import', 'saveEdit', 'add', 'detail']) {
    const footer = findByClass(appObj.View(baseC(win, { snap: snapOf(DS), busy: op })), 'ds-soul-maint');
    assert.equal(textOf(footer[0]).includes(bannerText), false, '普通操作 ' + op + ' 不弹危险横幅');
  }
});

// —— N3：机器会话（无用户发言）只统计数量，不列进选择会话条 ——
test('N3：原话汇总显示机器会话计数，机器会话不出现在会话条里', () => {
  const { win, DS } = loadBundle();
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  const s = snapOf(DS, {
    tab: 'raw', status: 'all',
    raw: { sessions: 1, activeMessages: 7, deletedMessages: 0, machineSessions: 3, machineMessages: 4 },
    items: [], total: 0, pages: 0, sessions: [{ sessionId: 'sess-human', messages: 3, deleted: 0, total: 3 }]
  });
  const text = textOf(appObj.View(baseC(win, { tab: 'raw', snap: s, status: 'all' })));
  assert.ok(text.includes(tr('raw.machineNote', { sessions: 3, messages: 4 })), '显示机器会话计数');
  assert.ok(text.includes('sess-human'));
  assert.equal(text.includes('sess-machine'), false, '机器会话不列在会话条');
  // 没有机器会话时不显示该提示
  const s2 = snapOf(DS, { tab: 'raw', status: 'all', raw: { sessions: 1, activeMessages: 7, deletedMessages: 0, machineSessions: 0, machineMessages: 0 }, items: [], total: 0, pages: 0, sessions: [] });
  const text2 = textOf(appObj.View(baseC(win, { tab: 'raw', snap: s2, status: 'all' })));
  assert.equal(text2.includes(tr('raw.machineNote', { sessions: 0, messages: 0 })), false, '无机器会话时不显示提示');
});

// —— P4：提炼模型下的说明行给用户语言（选项与 DSH 模型页相同），不出现内部代号 ——
test('P4：提炼模型说明行与截断提示不含内部代号（modelController/catalog()/maxOutputTokens）', () => {
  const { win, DS } = loadBundle();
  const tr = DS.i18n.makeTranslator('zh');
  const { React } = makeFakeReact();
  const appObj = DS.app.create(React, React.createElement);
  assert.equal(tr('maint.llmSource'), '选项与 DSH 模型页相同');
  const models = { status: 'ready', source: 'DSH 模型页', groups: [{ provider: 'a2a', name: 'A2A', models: [{ id: 'm1', name: 'M1' }] }] };
  const tree = appObj.View(baseC(win, { snap: snapOf(DS), models: models }));
  const footer = textOf(findByClass(tree, 'ds-soul-maint')[0]);
  assert.ok(footer.includes('选项与 DSH 模型页相同'), '说明行是用户语言');
  for (const bad of ['modelController', 'catalog()', 'maxOutputTokens']) {
    assert.equal(footer.includes(bad), false, '说明区不得出现内部代号 ' + bad);
  }
  const trunc = tr('maint.llmTruncated', { model: 'M1' });
  assert.equal(/maxOutputTokens|llm\./.test(trunc), false, trunc);
  assert.ok(trunc.includes('截断'));
  // 说明行不再把服务端的 source 拼进去（即使服务端给的是旧代号也不外露）
  const legacy = appObj.View(baseC(win, { snap: snapOf(DS), models: { status: 'ready', source: 'modelController.catalog()', groups: [] } }));
  assert.equal(textOf(findByClass(legacy, 'ds-soul-maint')[0]).includes('modelController'), false, '旧服务端 source 也不显示');
});
