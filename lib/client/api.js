/*
 * dsh-soul admin page — pure helpers + API layer (classic script).
 * No React, no DOM required (except the optional window.fetch fallback).
 */
(function () {
  'use strict';
  var w = typeof window !== 'undefined' ? window : null;
  if (!w) return;
  var DS = w.__DshSoul = w.__DshSoul || {};

  var PANEL_PATH = '/api/dsh-soul/panel';
  var ACTION_PATH = '/api/dsh-soul/action';
  // 类型体系（计划书 §3.1.1）：五个新键可新建；`fact` 是旧键，迁移完成前只读。
  var MEMORY_KINDS = ['rule', 'preference', 'lore', 'lesson', 'summary'];
  // 分类 → 库内 kind 的映射表，与 lib/memory-kinds.js 同形（test/docs-kinds.test.js 断言一致）。
  // 会话摘要固定用 summary，旧 episode 行并入「会话摘要」显示，不再单独成类。
  var KIND_TABS = {
    rule: ['rule'], preference: ['preference'], lore: ['lore'], lesson: ['lesson'],
    summary: ['summary', 'episode'], fact: ['fact'], profile: ['profile']
  };
  // 会用到重要度的类型：卡片上只有这些类型显示「n / 5」。
  var IMPORTANCE_KINDS = ['lore', 'lesson', 'fact', 'profile'];
  // 旧键（fact / profile）仍然可读可筛，分类栏只在计数大于 0 时显示，标「（旧）」。
  var MEMORY_TABS = MEMORY_KINDS.concat(['fact', 'profile']);
  var ALL_TABS = MEMORY_TABS.concat(['raw', 'pending', 'blocked']);

  /* 类型映射的唯一来源：分类栏、更多菜单、页签标题都读这张表。
   * creatable 决定「新增记忆」里能选哪些类型；legacy 标记旧键（只读、仅计数>0 时出现）；
   * page 表示它不是记忆类型而是一个页面（原话/待确认/已拦截）。 */
  var TAB_META = {
    rule: { i18n: 'tab.rule', creatable: true },
    preference: { i18n: 'tab.preference', creatable: true },
    lore: { i18n: 'tab.lore', creatable: true },
    lesson: { i18n: 'tab.lesson', creatable: true },
    summary: { i18n: 'tab.summary', creatable: true },
    fact: { i18n: 'tab.fact', legacy: true },
    profile: { i18n: 'tab.profile', legacy: true },
    raw: { i18n: 'tab.raw', page: true },
    pending: { i18n: 'tab.pending', page: true },
    blocked: { i18n: 'tab.blocked', page: true }
  };
  function tabMeta(key) { return TAB_META[key] || { i18n: 'tab.' + key }; }
  function isLegacyTab(key) { return tabMeta(key).legacy === true; }

  /* ------------------------------------------------------------------ basics */

  function extend(target) {
    target = target || {};
    for (var i = 1; i < arguments.length; i++) {
      var src = arguments[i];
      if (!src || typeof src !== 'object') continue;
      Object.keys(src).forEach(function (k) { target[k] = src[k]; });
    }
    return target;
  }

  function asArray(v) { return Array.isArray(v) ? v : []; }

  function num(v, fallback) {
    if (typeof v === 'number' && isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '' && isFinite(Number(v))) return Number(v);
    return fallback;
  }

  function toInt(v, fallback) {
    var n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
    if (!isFinite(n)) return fallback;
    return Math.floor(n);
  }

  function str(v) { return typeof v === 'string' ? v : ''; }

  function pad2(n) { return n < 10 ? '0' + n : String(n); }

  function fmtBytes(n) {
    if (n === null || n === undefined) return '—';
    var v = typeof n === 'number' ? n : Number(n);
    if (!isFinite(v) || v < 0) return '—';
    if (v < 1024) return Math.round(v) + ' B';
    var units = ['KB', 'MB', 'GB', 'TB'];
    var i = -1;
    do { v = v / 1024; i++; } while (v >= 1024 && i < units.length - 1);
    return v.toFixed(1).replace(/\.0$/, '') + ' ' + units[i];
  }

  /** Local time 'YYYY-MM-DD HH:mm'; '—' when missing or unparseable. */
  function fmtTime(value, fallback) {
    if (fallback === undefined) fallback = '—';
    if (value === null || value === undefined || value === '') return fallback;
    var d = value instanceof Date ? value : new Date(value);
    var t = d.getTime();
    if (isNaN(t)) return fallback;
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function defaultExportFilename(now) {
    var d = now instanceof Date ? now : new Date();
    if (isNaN(d.getTime())) d = new Date();
    return 'dsh-soul-export-' + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) + '.json';
  }

  /* ----------------------------------------------------- snapshot normalising */

  function normalizeRules(src) {
    var out = [];
    function add(list) {
      asArray(list).forEach(function (r) {
        var name = '';
        if (typeof r === 'string') name = r;
        else if (r && typeof r === 'object') name = str(r.name) || str(r.label) || str(r.id) || str(r.rule);
        name = name.trim();
        if (name && out.indexOf(name) === -1) out.push(name);
      });
    }
    if (src && typeof src === 'object') {
      add(src.rules); add(src.blockedRules); add(src.redactRules); add(src.blocked_rules);
      if (src.capture && typeof src.capture === 'object') { add(src.capture.rules); add(src.capture.redactRules); }
      if (src.blocked && typeof src.blocked === 'object') { add(src.blocked.rules); add(src.blocked.ruleNames); }
    }
    return out;
  }

  function jobCounts(raw) {
    var out = { done: 0, failed: 0, dropped: 0, pending: 0, running: 0 };
    if (raw && typeof raw === 'object') {
      Object.keys(out).forEach(function (k) { out[k] = num(raw[k], 0); });
    }
    return out;
  }

  function normalizeStats(raw) {
    var s = raw && typeof raw === 'object' ? raw : {};
    var counts = s.counts && typeof s.counts === 'object' ? s.counts : {};
    var countMap = {};
    // 分类计数缺字段一律按 0；summary 把旧 episode 一起算进去（与分类栏同一口径）。
    MEMORY_TABS.forEach(function (k) { countMap[k] = num(counts[k], 0); });
    countMap.summary = num(counts.summary, 0) + num(counts.episode, 0);
    countMap.raw = num(counts.raw, 0);
    var out = {
      counts: countMap,
      pending: num(s.pending, 0), blocked: num(s.blocked, 0), stale: num(s.stale, 0), archived: num(s.archived, 0),
      dbSizeBytes: null, dbPath: null, capture: null,
      jobs24h: jobCounts(s.jobs24h), queue: jobCounts(s.queue),
      strictReview: s.strictReview === true,
      generatedAt: str(s.generatedAt) || null,
      rules: normalizeRules(s)
    };
    if (typeof s.dbSizeBytes === 'number' && isFinite(s.dbSizeBytes) && s.dbSizeBytes >= 0) out.dbSizeBytes = s.dbSizeBytes;
    if (typeof s.dbPath === 'string' && s.dbPath) out.dbPath = s.dbPath;
    if (s.capture && typeof s.capture === 'object' && !Array.isArray(s.capture)) {
      out.capture = {
        provider: str(s.capture.provider), model: str(s.capture.model),
        configured: s.capture.configured === true ? true : (s.capture.configured === false ? false : null),
        reason: str(s.capture.reason)
      };
    }
    return out;
  }

  /**
   * Tabs always come back in the canonical 7-item order with a numeric count.
   * Accepts the contract's array shape, an object map, or no tabs at all (falls
   * back to stats.counts / stats.pending / stats.blocked).
   */
  function normalizeTabs(rawTabs, rawStats, counts) {
    counts = counts || {};
    var stats = rawStats && typeof rawStats === 'object' ? rawStats : {};
    var byKey = {};
    if (Array.isArray(rawTabs)) {
      rawTabs.forEach(function (t) {
        if (typeof t === 'string') { byKey[t] = { count: null, label: '' }; }
        else if (t && typeof t === 'object' && typeof t.key === 'string') {
          byKey[t.key] = { count: num(t.count, null), label: str(t.label) };
        }
      });
    } else if (rawTabs && typeof rawTabs === 'object') {
      Object.keys(rawTabs).forEach(function (k) {
        var v = rawTabs[k];
        if (typeof v === 'number') byKey[k] = { count: v, label: '' };
        else if (Array.isArray(v)) byKey[k] = { count: v.length, label: '' };
        else if (v && typeof v === 'object') byKey[k] = { count: num(v.count, null), label: str(v.label) };
      });
    }
    return ALL_TABS.map(function (key) {
      var fallback;
      if (key === 'raw') fallback = num(counts.raw, 0);
      else if (key === 'pending') fallback = num(stats.pending, 0);
      else if (key === 'blocked') fallback = num(stats.blocked, 0);
      else if (key === 'summary') fallback = num(counts.summary, 0) + num(counts.episode, 0);
      else fallback = num(counts[key], 0);
      var info = byKey[key] || {};
      // 缺字段一律按 0：界面上任何位置都不允许出现 undefined。
      var c = (typeof info.count === 'number' && isFinite(info.count)) ? info.count : num(fallback, 0);
      if (key === 'summary' && !(typeof info.count === 'number' && isFinite(info.count))) c = num(fallback, 0);
      return { key: key, count: c, label: info.label || '' };
    });
  }

  // 旧类型的分类（fact / profile）只在库里仍有对应活跃行时出现；计数为 0 时隐藏。
  var LEGACY_TABS = ['fact', 'profile'];
  function visibleTabs(rawTabs) {
    return asArray(rawTabs).filter(function (t) {
      if (!t || typeof t.key !== 'string') return false;
      if (t.key === 'episode') return false; // 已并入「会话摘要」
      return LEGACY_TABS.indexOf(t.key) === -1 || num(t.count, 0) > 0;
    });
  }
  // 当前分类若被隐藏（例如旧事实清零），视图落到第一个可见分类，避免“没有选中项”。
  function effectiveTab(tabs, tab) {
    if (tab === 'episode') tab = 'summary';
    var list = asArray(tabs);
    for (var i = 0; i < list.length; i++) if (list[i].key === tab) return tab;
    return list.length ? list[0].key : tab;
  }

  function normalizeSnapshot(raw) {
    var o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    var rawStats = o.stats && typeof o.stats === 'object' ? o.stats : {};
    var stats = normalizeStats(rawStats);
    var tabs = normalizeTabs(o.tabs, rawStats, stats.counts);
    var items = asArray(o.items).filter(function (x) { return x && typeof x === 'object' && !Array.isArray(x); });
    var rawObj = o.raw && typeof o.raw === 'object' ? o.raw : null;
    var rawSummary = rawObj
      ? { sessions: num(rawObj.sessions, 0), activeMessages: num(rawObj.activeMessages, 0), deletedMessages: num(rawObj.deletedMessages, 0), machineSessions: num(rawObj.machineSessions, 0), machineMessages: num(rawObj.machineMessages, 0) }
      : { sessions: 0, activeMessages: stats.counts.raw, deletedMessages: 0, machineSessions: 0, machineMessages: 0 };
    var sessions = asArray(o.sessions).filter(function (x) { return x && typeof x === 'object' && typeof x.sessionId === 'string'; });
    var total = num(o.total, items.length);
    if (total < 0) total = items.length;
    var pages = num(o.pages, total > 0 ? 1 : 0);
    if (pages < 0) pages = 0;
    var page = num(o.page, 1);
    if (page < 1) page = 1;
    var pageSize = num(o.pageSize, 50);
    if (pageSize < 1) pageSize = 50;
    var tab = typeof o.tab === 'string' && ALL_TABS.indexOf(o.tab) !== -1 ? o.tab : '';
    var scopes = asArray(o.scopes).filter(function (s) { return typeof s === 'string' && s !== ''; });
    var review = typeof o.review === 'string' && ['pending', 'approved', 'rejected'].indexOf(o.review) !== -1 ? o.review : 'pending';
    var coexist = null;
    if (o.coexist && typeof o.coexist === 'object' && !Array.isArray(o.coexist)) {
      var cm = o.coexist.mode, ce = o.coexist.effective;
      if ((cm === 'auto' || cm === 'on' || cm === 'off') && (ce === 'compact' || ce === 'standard')) {
        coexist = { mode: cm, detected: o.coexist.detected === true, effective: ce };
      }
    }
    /* R1 mode settings ride along in the snapshot; keep only the fields the panel shows so a
     * host that adds columns later cannot leak them into the UI. */
    var modes = null;
    if (o.modes && typeof o.modes === 'object' && !Array.isArray(o.modes)) {
      var onlyMode = function (m) { return m === 'work' || m === 'role'; };
      modes = {
        projects: asArray(o.modes.projects).filter(function (p) { return p && typeof p.scope === 'string' && onlyMode(p.mode); })
          .map(function (p) { return { scope: p.scope, mode: p.mode }; }),
        sessions: asArray(o.modes.sessions).filter(function (s) { return s && typeof s.sessionId === 'string' && onlyMode(s.mode); })
          .map(function (s) { return { sessionId: s.sessionId, mode: s.mode }; })
      };
    }
    /* G1/G6：宿主工作区项目列表与提炼排期也随快照下发；只保留面板要用的字段。 */
    var projects = asArray(o.projects).filter(function (p) { return p && typeof p === 'object' && typeof p.scope === 'string' && p.scope.indexOf('project:') === 0; })
      .map(function (p) {
        return {
          scope: p.scope,
          path: str(p.path) || String(p.scope).replace(/^project:/, ''),
          name: str(p.name) || ''
        };
      });
    var schedule = null;
    if (o.schedule && typeof o.schedule === 'object' && !Array.isArray(o.schedule)) {
      schedule = {
        mode: o.schedule.mode === 'off' ? 'off' : 'daily',
        hour: num(o.schedule.hour, 4),
        minute: num(o.schedule.minute, 0),
        nextRunAt: str(o.schedule.nextRunAt),
        lastBatchAt: str(o.schedule.lastBatchAt)
      };
    }
    // I2/I3：用量统计（上次批次成功/失败、今日字符量、待处理任务数）。
    // I3：用量字段全可空；老服务端没有 usage 时也给出全空对象，渲染层不用分支判断。
    var rawUsage = o.usage && typeof o.usage === 'object' && !Array.isArray(o.usage) ? o.usage : {};
    var usage = {
      lastOk: num(rawUsage.lastOk, null),
      lastFail: num(rawUsage.lastFail, null),
      lastSplit: num(rawUsage.lastSplit, null),
      todayChars: num(rawUsage.todayChars, null),
      pending: num(rawUsage.pending, null)
    };
    return {
      ok: true,
      generatedAt: str(o.generatedAt) || stats.generatedAt || '',
      tab: tab,
      status: str(o.status),
      filters: o.filters && typeof o.filters === 'object' ? o.filters : null,
      stats: stats,
      tabs: tabs,
      items: items,
      total: total,
      page: page,
      pages: pages,
      pageSize: pageSize,
      raw: rawSummary,
      // O3：原话角色分布（诊断用）；旧服务端没有该字段时为 null，不显示警告。
      rawRoles: (function () {
        var rr = o.rawRoles && typeof o.rawRoles === 'object' && !Array.isArray(o.rawRoles) ? o.rawRoles : null;
        return rr ? { user: toInt(rr.user, 0), assistant: toInt(rr.assistant, 0), other: toInt(rr.other, 0) } : null;
      })(),
      sessions: sessions,
      review: review,
      scopes: scopes,
      coexist: coexist,
      modes: modes,
      projects: projects,
      schedule: schedule,
      usage: usage,
      // L1：提炼状态（未就绪要带原因）与当前模型线路；旧服务端没有该字段时为 null。
      extract: (function () {
        var ex = o.extract && typeof o.extract === 'object' ? o.extract : null;
        var st = ex && ex.status && typeof ex.status === 'object' ? ex.status : null;
        var llm = ex && ex.llm && typeof ex.llm === 'object' ? ex.llm : null;
        return {
          status: st ? {
            at: str(st.at) || null,
            ready: st.ready === true,
            reason: str(st.reason) || null,
            claimed: toInt(st.claimed, 0),
            // P3：recent/inflight 必须原样带过来——被过滤掉后，状态行会退回用 claimed
            // 显示「就绪（1 条正在提炼）」，而真正的在跑/疑似卡住与最近失败都看不到。
            recent: asArray(st.recent).filter(function (r) { return r && typeof r === 'object'; }).map(function (r) {
              return { status: str(r.status) || null, error: r.error === null || r.error === undefined ? null : String(r.error) };
            }),
            inflight: st.inflight && typeof st.inflight === 'object'
              ? { active: toInt(st.inflight.active, 0), stuck: toInt(st.inflight.stuck, 0) }
              : null,
            error: st.error && typeof st.error === 'object' ? { code: str(st.error.code) || 'ERROR', message: str(st.error.message) } : null
          } : null,
          llm: llm ? {
            provider: str(llm.provider) || null,
            model: str(llm.model) || null,
            configured: llm.configured !== false,
            reason: str(llm.reason) || null
          } : null
        };
      })()
    };
  }

  /** Scope options: always 'global', plus snapshot scopes / every scope seen in items / current filter. */
  function deriveScopes(items, current, extra) {
    var seen = ['global'];
    function push(s) { if (typeof s === 'string' && s && seen.indexOf(s) === -1) seen.push(s); }
    asArray(extra).forEach(push);
    asArray(items).forEach(function (it) { if (it && typeof it.scope === 'string') push(it.scope); });
    if (typeof current === 'string' && current !== 'all') push(current);
    return seen;
  }

  /* -------------------------------------------------------------- query build */

  function buildQuery(params) {
    var parts = [];
    if (params && typeof params === 'object') {
      Object.keys(params).forEach(function (k) {
        var v = params[k];
        if (v === undefined || v === null || v === '') return;
        if (typeof v === 'boolean') { parts.push(encodeURIComponent(k) + '=' + (v ? 'true' : 'false')); return; }
        if (typeof v !== 'string' && typeof v !== 'number') return;
        parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
      });
    }
    return parts.length ? '?' + parts.join('&') : '';
  }

  /* ------------------------------------------------------------------ errors */

  function httpError(status) {
    var code = 'http_error';
    if (status === 401) code = 'unauthorized';
    else if (status === 403) code = 'forbidden';
    else if (status === 404) code = 'http_not_found';
    else if (status === 405) code = 'method_not_allowed';
    else if (status === 413) code = 'body_too_large';
    else if (status === 415) code = 'unsupported_media_type';
    else if (status >= 500) code = 'server_error';
    return { ok: false, error: code, message: 'HTTP ' + status, status: status, data: null };
  }

  /**
   * Turn a fetch Response into an envelope:
   *   { ok, status, error?, message?, ...serverFields, data: serverJson|null }
   * Never rejects. Non-JSON bodies (e.g. an HTML login page, a proxy 502) are
   * mapped to friendly codes by HTTP status.
   */
  function readJson(res) {
    if (!res || typeof res !== 'object') return Promise.resolve({ ok: false, error: 'bad_response', message: 'Empty response', status: 0, data: null });
    var status = typeof res.status === 'number' ? res.status : 0;
    var bodyPromise;
    try {
      if (typeof res.text === 'function') bodyPromise = Promise.resolve(res.text());
      else if (typeof res.json === 'function') bodyPromise = Promise.resolve(res.json()).then(function (v) { return { __parsed: v }; });
      else bodyPromise = Promise.resolve('');
    } catch (e) {
      return Promise.resolve({ ok: false, error: 'bad_response', message: String((e && e.message) || e), status: status, data: null });
    }
    return bodyPromise.then(function (body) {
      var data = null;
      var isJson = false;
      if (body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, '__parsed')) { data = body.__parsed; isJson = true; }
      else if (typeof body === 'string' && body.trim() !== '') {
        try { data = JSON.parse(body); isJson = true; } catch (e) { isJson = false; }
      }
      if (isJson && data && typeof data === 'object' && !Array.isArray(data)) {
        var env = extend({}, data);
        env.data = data;
        env.status = status;
        if (data.ok === true) { env.ok = true; if (data.message !== undefined) env.message = String(data.message); return env; }
        env.ok = false;
        if (typeof env.error !== 'string' || !env.error) env.error = status >= 400 ? httpError(status).error : 'generic';
        if (typeof env.message !== 'string') env.message = status >= 400 ? 'HTTP ' + status : '';
        return env;
      }
      if (status >= 200 && status < 300) return { ok: false, error: 'bad_response', message: 'HTTP ' + status, status: status, data: null };
      var h = httpError(status);
      if (isJson && data !== null && data !== undefined) h.data = data;
      return h;
    }).catch(function (e) {
      return { ok: false, error: 'bad_response', message: String((e && e.message) || e), status: status, data: null };
    });
  }

  /**
   * Friendly text for any error envelope (or {error,message} object).
   * Known error codes map to localized explanations; the server's own detail
   * message is appended when it adds information.
   */
  function describeError(err, tr) {
    if (!err) return tr('error.unknown');
    var code = typeof err.error === 'string' && err.error ? err.error : 'unknown';
    var status = typeof err.status === 'number' ? err.status : (typeof err.httpStatus === 'number' ? err.httpStatus : 0);
    var key = 'error.' + code;
    var text;
    if (status >= 500 && (code === 'internal' || code === 'server_error' || code === 'http_error')) {
      text = tr(code === 'internal' ? 'error.internal' : 'error.server_error');
    } else if (tr.has(key)) {
      text = tr(key, {
        current: err.currentVersion !== undefined && err.currentVersion !== null ? err.currentVersion : '?',
        existing: err.existingId !== undefined && err.existingId !== null ? err.existingId : '?',
        rules: asArray(err.rules).join(', '),
        status: status
      });
    } else if (status >= 500) {
      text = tr('error.server_error');
    } else if (status > 0 && code === 'http_error') {
      text = tr('error.http_error', { status: status });
    } else {
      text = tr('error.generic', { error: code });
    }
    var msg = typeof err.message === 'string' ? err.message.trim() : '';
    if (msg && !/^HTTP \d+$/.test(msg) && msg !== code && text.indexOf(msg) === -1) text += ' — ' + msg;
    return text;
  }

  /* ---------------------------------------------------------------- API layer */

  function createApi(options) {
    options = options || {};
    function getFetch() {
      if (typeof options.getFetch === 'function') return options.getFetch();
      var win = typeof window !== 'undefined' ? window : null;
      if (win && typeof win.fetch === 'function') return win.fetch.bind(win);
      if (typeof fetch === 'function') return fetch;
      throw new Error('fetch is unavailable');
    }
    function call(url, init) {
      return Promise.resolve().then(getFetch).then(function (f) { return f(url, init); }).then(readJson).catch(function (e) {
        var aborted = !!(e && (e.name === 'AbortError' || e.code === 20));
        return { ok: false, error: aborted ? 'aborted' : 'network', message: String((e && e.message) || e || ''), status: 0, data: null };
      });
    }
    function getPanel(params) {
      var init = { method: 'GET', headers: { Accept: 'application/json' }, cache: 'no-store', credentials: 'same-origin' };
      var url = PANEL_PATH + buildQuery(params || {});
      return call(url, init);
    }
    function act(action, params) {
      var body = { action: String(action) };
      if (params && typeof params === 'object') {
        Object.keys(params).forEach(function (k) {
          if (k !== 'action' && k !== 'by' && params[k] !== undefined) body[k] = params[k];
        });
      }
      var init;
      try {
        init = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(body),
          credentials: 'same-origin',
          cache: 'no-store'
        };
      } catch (e) {
        return Promise.resolve({ ok: false, error: 'invalid', message: String((e && e.message) || e), status: 0, data: null });
      }
      return call(ACTION_PATH, init);
    }
    return { getPanel: getPanel, act: act };
  }

  /* --------------------------------------------------- result → report/toast */

  function dashNum(v) {
    return (typeof v === 'number' && isFinite(v)) ? v : (typeof v === 'string' && v.trim() !== '' && isFinite(Number(v)) ? Number(v) : '—');
  }

  /**
   * Semantic classification of a successful action result, so the panel can
   * both toast and show a report without knowing every endpoint's shape.
   * Rows carry i18n label keys; the caller localises them.
   */
  function classifyResult(action, r) {
    r = r && typeof r === 'object' ? r : {};
    if (action === 'import') {
      var rows = [
        { labelKey: 'report.import.added', value: dashNum(r.added) },
        { labelKey: 'report.import.skipped', value: dashNum(r.skipped) },
        { labelKey: 'report.import.invalid', value: dashNum(r.invalid) },
        { labelKey: 'report.import.pending', value: dashNum(r.pending) }
      ];
      var notes = asArray(r.errors).map(function (e) {
        if (typeof e === 'string') return e;
        if (e && typeof e === 'object') {
          var idx = e.index !== undefined ? '#' + e.index : '';
          var why = e.reason !== undefined ? String(e.reason) : (e.message !== undefined ? String(e.message) : '');
          if (why) return (idx ? idx + ': ' : '') + why;
          try { return JSON.stringify(e); } catch (x) { return String(e); }
        }
        return String(e);
      });
      var rawObj = r.raw && typeof r.raw === 'object' ? r.raw : null;
      if (rawObj) {
        rows.push({ labelKey: 'report.import.rawAdded', value: dashNum(rawObj.added) });
        rows.push({ labelKey: 'report.import.rawUpdated', value: dashNum(rawObj.updated) });
        rows.push({ labelKey: 'report.import.rawSkipped', value: dashNum(rawObj.skipped) });
        rows.push({ labelKey: 'report.import.rawInvalid', value: dashNum(rawObj.invalid) });
      }
      return { kind: 'report', titleKey: 'report.import.title', rows: rows, notes: notes, notesTitleKey: 'report.import.errors', noteKeys: ['report.import.pendingNote'], toastKey: 'toast.imported', toastParams: {} };
    }
    if (action === 'approveMany' || action === 'rejectMany') {
      var results = asArray(r.results);
      var failedRows = results.filter(function (x) { return x && x.ok === false; });
      var requested = num(r.requested, results.length);
      var okCount = num(action === 'approveMany' ? r.approved : r.rejected, results.filter(function (x) { return x && x.ok === true; }).length);
      var failedCount = num(r.failed, failedRows.length);
      var batchNotes = failedRows.map(function (f) {
        return '#' + (f.id !== undefined ? f.id : '?') + ': ' + String(f.message || f.error || 'error') + (f.existingId !== undefined && f.existingId !== null ? ' (#' + f.existingId + ')' : '');
      });
      return {
        kind: 'batch', requested: requested, ok: okCount, failed: failedCount,
        failures: batchNotes,
        toastKey: action === 'approveMany' ? 'toast.batchApproved' : 'toast.batchRejected',
        toastParams: { ok: okCount, requested: requested, failed: failedCount }
      };
    }
    if (action === 'archiveStale') {
      var fails = asArray(r.failures).map(function (f) {
        if (!f || typeof f !== 'object') return String(f);
        return '#' + (f.id !== undefined ? f.id : '?') + ': ' + (f.message ? String(f.message) : String(f.error || 'error'));
      });
      return {
        kind: 'report', titleKey: 'report.archiveStale.title',
        rows: [
          { labelKey: 'report.archiveStale.stale', value: dashNum(r.stale) },
          { labelKey: 'report.archiveStale.archived', value: dashNum(r.archived) },
          { labelKey: 'report.archiveStale.skippedPinned', value: dashNum(r.skippedPinned) },
          { labelKey: 'report.archiveStale.failed', value: dashNum(r.failed) }
        ],
        notes: fails, notesTitleKey: 'report.archiveStale.failures', noteKeys: []
      };
    }
    if (action === 'clearRaw') {
      return {
        kind: 'report', titleKey: 'report.clearRaw.title',
        rows: [{ labelKey: 'report.clearRaw.cleared', value: dashNum(r.cleared) }],
        notes: [], noteKeys: ['report.clearRaw.note'],
        toastKey: 'toast.cleared', toastParams: { cleared: dashNum(r.cleared) },
        scope: r.scope === 'session' ? 'session' : 'all', sessionId: str(r.sessionId)
      };
    }
    if (action === 'purgeDeletedRaw') {
      return {
        kind: 'report', titleKey: 'report.purge.title',
        rows: [{ labelKey: 'report.purge.purged', value: dashNum(r.purged) }],
        notes: [], noteKeys: [],
        toastKey: 'toast.purged', toastParams: { purged: dashNum(r.purged) }
      };
    }
    if (action === 'syncDeletedRaw') {
      return {
        kind: 'report', titleKey: 'report.sync.title',
        rows: [
          { labelKey: 'report.sync.marked', value: dashNum(r.marked) },
          { labelKey: 'report.sync.sessions', value: asArray(r.sessions).length }
        ],
        notes: [], noteKeys: [],
        toastKey: 'toast.synced', toastParams: { marked: dashNum(r.marked) }
      };
    }
    if (action === 'markStale') {
      return { kind: 'toast', toastKey: 'toast.markStale', toastParams: { marked: dashNum(r.marked) }, rows: [], notes: [], noteKeys: [] };
    }
    return null;
  }

  /** Localised report description from classifyResult's semantic output. */
  function buildReport(action, r, tr) {
    if (action === 'clearRaw') {
      var c = classifyResult(action, r);
      var rows = c.rows.map(function (row) { return { label: tr(row.labelKey), value: String(row.value) }; });
      rows.push({ label: tr('report.clearRaw.scope'), value: c.scope === 'session' ? tr('report.clearRaw.scopeSession', { id: c.sessionId || '—' }) : tr('report.clearRaw.scopeAll') });
      return { title: tr(c.titleKey), rows: rows, notes: c.notes || [], noteKeys: c.noteKeys || [], toastKey: c.toastKey, toastParams: c.toastParams };
    }
    var info = classifyResult(action, r);
    if (!info) return null;
    return {
      title: info.titleKey ? tr(info.titleKey) : '',
      rows: asArray(info.rows).map(function (row) { return { label: tr(row.labelKey), value: String(row.value) }; }),
      notes: asArray(info.notes),
      notesTitleKey: info.notesTitleKey || '',
      noteKeys: asArray(info.noteKeys),
      toastKey: info.toastKey || '', toastParams: info.toastParams || {}
    };
  }
  

  /** M3：把「最近几次调用结果」折算成线路异常（配置齐全也要报出来）。 */
  function extractAnomaly(st) {
    var recent = st && Array.isArray(st.recent) ? st.recent : [];
    var last = recent.length ? recent[0] : null;
    // P3：最近一次失败可能已被之后入队的 pending 任务挤出 recent[0]（失败后队列里又排了新任务），
    // 这时以 pump 记录的最近一次错误（status.error）为准；若最近一条是 done 则视为已恢复，不报旧错。
    var errText = last && last.status === 'failed' && last.error ? String(last.error)
      : (!last || last.status === 'pending' || last.status === 'running') && st && st.error
        ? (String(st.error.code || '') + ' ' + String(st.error.message || ''))
        : '';
    var trunc = /truncat|max[_\s-]?token/i.test(errText);
    var cred = /credential|api[_\s-]?key|PROVIDER_ERROR/i.test(errText);
    var allFailed = recent.length >= 3 && recent.every(function (r) { return r && r.status === 'failed'; });
    if (allFailed) return { code: 'ALL_FAILED', message: errText };
    if (errText && (trunc || cred)) return { code: trunc ? 'TRUNCATED' : 'PROVIDER_ERROR', message: errText };
    return null;
  }

  /** L1/M3：提炼状态 → 一句人话（未就绪要说清是哪一种未就绪；线路异常先于「就绪」报出）。 */
  function extractStatus(tr, extract) {
    var st = extract && extract.status ? extract.status : null;
    var llm = extract && extract.llm ? extract.llm : null;
    if (!st) {
      if (llm && llm.configured === false) {
        return { ready: false, text: tr('diag.extractNotReady') + '：' + reasonText(tr, llm.reason || 'not_configured', null) };
      }
      return { ready: null, text: tr('diag.extractUnknown') };
    }
    var at = st.at ? ' · ' + tr('diag.extractAt', { time: fmtTime(st.at) }) : '';
    var anomaly = extractAnomaly(st);
    if (anomaly) {
      var aw = anomaly.code === 'TRUNCATED' ? tr('diag.extractReason.truncated')
        : anomaly.code === 'PROVIDER_ERROR' ? tr('diag.extractReason.noKey')
        : tr('diag.extractReason.error', { code: 'FAILED', message: String(anomaly.message || '').slice(0, 120) });
      return { ready: false, text: tr('diag.extractAnomaly') + '：' + aw + at };
    }
    if (st.ready === true) {
      var ok = tr('diag.extractReady');
      var active = st.inflight && Number.isFinite(st.inflight.active) ? st.inflight.active : (Number.isFinite(st.claimed) ? st.claimed : 0);
      var stuck = st.inflight && Number.isFinite(st.inflight.stuck) ? st.inflight.stuck : 0;
      if (active > 0) ok += ' · ' + tr('diag.extractClaimed', { n: active });
      if (stuck > 0) ok += ' · ' + tr('diag.extractStuck', { n: stuck });
      return { ready: true, text: ok + at };
    }
    var why = reasonText(tr, st.reason, st.error);
    // pump 若真的停了，这里的「检查时间」就会停住不动——这行本身就是 pump 是否在跑的证据。
    return { ready: false, text: tr('diag.extractNotReady') + '：' + why + at };
  }

  function reasonText(tr, reason, error) {
    if (error && (error.code === 'PROVIDER_ERROR' || /credential|api[_ -]?key/i.test(String(error.message || '')))) {
      return tr('diag.extractReason.noKey');
    }
    if (reason === 'not_configured' || reason === 'provider_none') return tr('diag.extractReason.notConfigured');
    if (reason === 'no_model_selected') return tr('diag.extractReason.noModel');
    if (reason === 'capture_disabled') return tr('diag.extractReason.captureOff');
    if (error) return tr('diag.extractReason.error', { code: error.code || 'ERROR', message: String(error.message || '').slice(0, 120) });
    return tr('diag.extractReason.unknown');
  }

  DS.util = {
    PANEL_PATH: PANEL_PATH, ACTION_PATH: ACTION_PATH, ALL_TABS: ALL_TABS, MEMORY_KINDS: MEMORY_KINDS, MEMORY_TABS: MEMORY_TABS, visibleTabs: visibleTabs, effectiveTab: effectiveTab,
    KIND_TABS: KIND_TABS, LEGACY_TABS: LEGACY_TABS, IMPORTANCE_KINDS: IMPORTANCE_KINDS,
    TAB_META: TAB_META, tabMeta: tabMeta, isLegacyTab: isLegacyTab,
    extend: extend, asArray: asArray, num: num, toInt: toInt, str: str, pad2: pad2,
    fmtBytes: fmtBytes, fmtTime: fmtTime, defaultExportFilename: defaultExportFilename,
    normalizeRules: normalizeRules, normalizeStats: normalizeStats, normalizeTabs: normalizeTabs, normalizeSnapshot: normalizeSnapshot, deriveScopes: deriveScopes,
    buildQuery: buildQuery, httpError: httpError, readJson: readJson, describeError: describeError,
    classifyResult: classifyResult, buildReport: buildReport, dashNum: dashNum,
    extractStatus: extractStatus
  };
  DS.api = { createApi: createApi, PANEL_PATH: PANEL_PATH, ACTION_PATH: ACTION_PATH };
})();
