/*
 * dsh-soul admin page — React panel (classic script, prebuilt into lib/client.js).
 *
 * Depends on window.__DshSoul.util / .api / .i18n / .styles being evaluated first.
 * No JSX, no imports, no runtime build step: DS.app.create(React, h) receives React
 * from the module-loader factory and returns { Panel, View, ... }.
 *
 * Layout (all class names come from lib/client/styles.js, copy comes from i18n.js):
 *   Panel (stateful container; hooks, fetching, toasts, modals)
 *     └─ View (pure render of state; shallow-renderable in tests)
 *          Header / StatsBar / SettingsPanel / ErrorBanner / Tabs / Toolbar /
 *          ResultLine / TabBody (MemoryCard, PendingCard, BlockedCard, RawCard,
 *          RawSessions, BulkBar, RulesPanel) / FooterPanel / ModalHost / ToastHost
 */
(function () {
  'use strict';
  var w = typeof window !== 'undefined' ? window : null;
  if (!w) return;
  var DS = w.__DshSoul = w.__DshSoul || {};

  var PAGE_SIZE = 50;       // server default & max 200; UI keeps one fixed page size
  var POLL_MS = 12000;      // matches settings.autoValue in i18n.js (10–15 s band)
  var TOAST_MS = 7000;      // non-error toasts auto-dismiss; error toasts persist until closed
  var CLAMP_CHARS = 260;    // raw / history content longer than this gets 展开全文 / 收起
  var SEARCH_DEBOUNCE_MS = 300; // search fires after the user stops typing for this long
  var LANG_KEY = 'dsh-soul.lang';
  var MAX_IMPORT_BYTES = 4 * 1024 * 1024; // footer.importTooLarge / error.body_too_large
  var MAX_CONTENT = 4000;                 // form.contentTooLong
  var TOAST_TONES = { success: 1, error: 1, warn: 1, info: 1 };
  // N5：只有下面这些【清空类操作】进行中才显示「有危险操作进行中」横幅。
  // 提炼（extractNow）等普通操作不弹横幅，进度只体现在各自按钮的文案上。
  var CLEAR_ACTIONS = ['clearRaw', 'purgeDeletedRaw', 'purge', 'clearProjectMode', 'clearSessionMode'];

  /* ------------------------------------------------------------ tiny helpers */

  function asArray(v) { return Array.isArray(v) ? v : []; }

  function splitKeys(keys) {
    if (typeof keys !== 'string') return [];
    var out = [];
    keys.split(',').forEach(function (k) { var s = k.trim(); if (s && out.indexOf(s) === -1) out.push(s); });
    return out;
  }

  function fillTemplate(tpl, vars) {
    if (typeof tpl !== 'string') return '';
    if (!vars) return tpl;
    return tpl.replace(/\{(\w+)\}/g, function (m, name) { return vars[name] === undefined || vars[name] === null ? m : String(vars[name]); });
  }

  /** Read the persisted UI language, falling back to i18n.detectLang(). */
  function readLang(win, i18n) {
    try {
      var v = win.localStorage && win.localStorage.getItem(LANG_KEY);
      if (v === 'zh' || v === 'en') return v;
    } catch (e) { /* storage blocked: use detection */ }
    try { return i18n.detectLang(); } catch (e2) { return 'zh'; }
  }

  function writeLang(win, lang) {
    try { if (win.localStorage) win.localStorage.setItem(LANG_KEY, lang); } catch (e) { /* ignore */ }
  }

  /* ------------------------------------------------- localised label lookups */

  function trOr(tr, key, fallback) {
    if (typeof tr.has !== 'function' || tr.has(key)) return tr(key);
    return fallback === undefined ? key : fallback;
  }

  function kindText(tr, kind) { return kind ? trOr(tr, 'kind.' + kind, String(kind)) : tr('kind.unknown'); }

  function originText(tr, origin) { return origin ? trOr(tr, 'origin.' + origin, String(origin)) : tr('misc.dash'); }

  function reviewText(tr, review) { return review ? trOr(tr, 'review.' + review, String(review)) : tr('misc.dash'); }

  // Unknown reason codes must never leak as raw internal codes: show 其它原因.
  function reasonText(tr, reason) { return reason ? trOr(tr, 'reason.' + reason, tr('reason.other')) : ''; }

  /** Human label for an action code (used by the persistent failure banner / report). */
  function actionText(tr, action) { return trOr(tr, 'failure.act.' + action, String(action || '')); }

  /** True when free text is long enough to need a 展开全文 / 收起 toggle. */
  function needsClamp(text) {
    if (typeof text !== 'string') return false;
    if (text.length > CLAMP_CHARS) return true;
    return text.split('\n').length > 5;
  }

  /** '…a1b2c3': sessions are long ids, and the list only needs the tail to be recognisable. */
  function shortSession(id) {
    var s = String(id === undefined || id === null ? '' : id);
    if (s.length <= 8) return s;
    return '\u2026' + s.slice(-6);
  }

  function histOpText(tr, op) { return op ? trOr(tr, 'hist.op.' + op, String(op)) : tr('misc.dash'); }

  function histByText(tr, by) { return by ? trOr(tr, 'hist.by.' + by, String(by)) : tr('misc.dash'); }

  /**
   * Which work/role mode the panel is currently showing, and where it comes from.
   * The snapshot only carries the raw mode settings (projects + sessions), so the
   * source is derived here instead of inventing a new server field:
   *   1. the scope currently filtered, when it has a project-level setting;
   *   2. the only project-level setting, when exactly one project has one;
   *   3. otherwise the global default (work).
   * canSwitch is false in case 3 because there is no project to write the setting to.
   */
  function resolveMode(snap, scope) {
    var modes = snap && snap.modes && typeof snap.modes === 'object' ? snap.modes : null;
    var projects = modes && Array.isArray(modes.projects) ? modes.projects : [];
    var usable = projects.filter(function (p) { return p && typeof p.scope === 'string' && (p.mode === 'work' || p.mode === 'role'); });
    var pick = null;
    usable.forEach(function (p) { if (p.scope === scope) pick = p; });
    if (!pick && usable.length === 1) pick = usable[0];
    if (pick) return { source: 'project', mode: pick.mode, scope: pick.scope, canSwitch: true };
    return { source: 'global', mode: 'work', scope: null, canSwitch: false };
  }

  /** Health of the panel itself: distinguishes hard errors from cached-but-stale data. */
  function healthOf(c) {
    if (c.error) return 'error';
    if (!c.snap) return 'loading';
    if (c.stale) return 'stale';
    return 'ok';
  }

  /* 项目范围在界面上只显示末段目录名（工作区名），全路径留在 title 里：
   * 列表与详情行不该出现 "project:d:/code/my-app" 这种机器路径。 */
  function scopeShort(scope) {
    if (typeof scope !== 'string') return '';
    if (scope === 'global' || scope === 'all') return '';
    if (scope.indexOf('project:') === 0) {
      var p = scope.slice('project:'.length).replace(/[\\/]+$/, '');
      var parts = p.split(/[\\/]/).filter(Boolean);
      return parts.length ? parts[parts.length - 1] : p;
    }
    return scope;
  }
  function scopeText(tr, scope) {
    if (scope === 'global') return tr('scope.global');
    if (scope === 'all') return tr('scope.all');
    if (typeof scope === 'string' && scope.indexOf('project:') === 0) return tr('scope.projectLabel', { path: scopeShort(scope) });
    return scope ? String(scope) : tr('misc.dash');
  }

  function scopeOptionText(tr, scope) {
    if (scope === 'all') return tr('filter.scope.all');
    if (typeof scope === 'string' && scope.indexOf('project:') === 0) return tr('filter.scope.project', { path: scopeShort(scope) });
    return scopeText(tr, scope);
  }

  /* 动作完成后的去向提示：文案与「查看」跳转目标都由这里决定，测试可直接调用。 */
  function moveNotice(tr, action, ctx) {
    ctx = ctx || {};
    if (action === 'approve') {
      var known = !!(ctx.kind && typeof tr.has === 'function' && tr.has('kind.' + ctx.kind));
      if (!known) return { text: tr('toast.approvedIntoUnknown'), view: { tab: 'pending' }, label: 'act.view' };
      return { text: tr('toast.approvedInto', { cat: tr('kind.' + ctx.kind) }), view: { tab: ctx.kind }, label: 'act.view' };
    }
    if (action === 'reject') return { text: tr('toast.rejectedInto'), view: { tab: 'blocked' }, label: 'act.view' };
    if (action === 'archive') return { text: tr('toast.archivedHint'), view: { status: 'archived' }, label: 'act.view' };
    return null;
  }

  /* --------------------------------------------------- result → toast/report */
  /*
   * outcomeFor(action, result, tr) → { toastKey, toastParams, tone, report|null, extraToast|null }
   * Pure and exported so tests (and any future caller) can check message mapping
   * without driving the React state machine. report = { title, rows:[{label,value}],
   * notes:[string], notesTitle, noteKeys:[i18nKey] }.
   */
  function outcomeFor(action, r, tr, U) {
    r = r && typeof r === 'object' ? r : {};
    var out = { toastKey: '', toastParams: {}, tone: 'success', report: null, extraToast: null };

    if (action === 'update') { out.toastKey = 'toast.updated'; return out; }
    if (action === 'pin') { out.toastKey = r.pinned === true || r.pinned === 1 || r.pinned === 'true' ? 'toast.pinned' : 'toast.unpinned'; return out; }
    if (action === 'archive') { out.toastKey = 'toast.archived'; return out; }
    if (action === 'unarchive') { out.toastKey = 'toast.unarchived'; return out; }
    if (action === 'purge') { out.toastKey = 'toast.memoryPurged'; out.toastParams = { id: U.dashNum(r.id) }; return out; }
    if (action === 'approve') { out.toastKey = 'toast.approved'; return out; }
    if (action === 'reject') { out.toastKey = 'toast.rejected'; return out; }
    if (action === 'restoreVersion') { out.toastKey = 'toast.restored'; return out; }
    if (action === 'dismissBlocked') { out.toastKey = 'toast.dismissed'; return out; }

    if (action === 'add') {
      var pending = r.review === 'pending' || r.status === 'pending';
      out.toastKey = pending ? 'toast.addedPending' : 'toast.added';
      out.report = {
        title: tr('report.add.title'),
        rows: [
          { label: tr('report.add.id'), value: '#' + U.dashNum(r.id) },
          { label: tr('report.add.review'), value: pending ? tr('report.add.pending') : tr('report.add.accepted') }
        ],
        notes: [], notesTitle: '',
        noteKeys: [pending ? 'report.add.pendingNote' : 'report.add.autoNote']
      };
      return out;
    }

    if (action === 'releaseBlocked') {
      var removed = r.auditRemoved === true;
      out.toastKey = 'toast.released';
      out.toastParams = { id: U.dashNum(r.id) };
      out.report = {
        title: tr('report.release.title'),
        rows: [
          { label: tr('report.release.id'), value: '#' + U.dashNum(r.id) },
          { label: tr('report.release.review'), value: reviewText(tr, r.review) },
          { label: tr('report.release.audit'), value: tr(removed ? 'report.release.auditRemoved' : 'report.release.auditNotRemoved') }
        ],
        notes: [], notesTitle: '',
        noteKeys: removed ? [] : ['report.release.auditNotRemovedNote']
      };
      if (!removed) out.extraToast = { key: 'toast.auditShifted', params: {} };
      return out;
    }

    if (action === 'export') {
      var c = r.counts && typeof r.counts === 'object' ? r.counts : {};
      if (r.includeSensitive === true) {
        out.toastKey = 'toast.exported';
        out.toastParams = { memories: U.dashNum(c.memories), raw: U.dashNum(c.raw), hits: U.dashNum(c.sensitiveHits), redacted: U.dashNum(c.redacted) };
      } else {
        out.toastKey = 'toast.exportedRedacted';
        out.toastParams = { hits: U.dashNum(c.sensitiveHits), redacted: U.dashNum(c.redacted) };
      }
      return out;
    }

    if (action === 'approveMany' || action === 'rejectMany') {
      var info = U.classifyResult(action, r) || {};
      out.toastKey = info.toastKey || (action === 'approveMany' ? 'toast.batchApproved' : 'toast.batchRejected');
      out.toastParams = info.toastParams || {};
      if (info.failed > 0) {
        out.report = {
          title: tr('report.batchPartial.title'),
          rows: [
            { label: tr('report.batchPartial.requested'), value: U.dashNum(info.requested) },
            { label: tr('report.batchPartial.ok'), value: U.dashNum(info.ok) },
            { label: tr('report.batchPartial.failed'), value: U.dashNum(info.failed) }
          ],
          notes: asArray(info.failures),
          notesTitle: tr('report.archiveStale.failures'),
          noteKeys: ['report.batchPartial.note']
        };
      }
      return out;
    }

    if (action === 'markStale') {
      var ms = U.classifyResult(action, r) || {};
      out.toastKey = ms.toastKey || 'toast.markStale';
      out.toastParams = ms.toastParams || {};
      return out;
    }

    var rep = U.buildReport(action, r, tr);
    if (rep) {
      if (rep.toastKey) { out.toastKey = rep.toastKey; out.toastParams = rep.toastParams || {}; }
      var rows = asArray(rep.rows);
      var notes = asArray(rep.notes);
      if (rep.title || rows.length || notes.length) {
        out.report = {
          title: rep.title || '', rows: rows, notes: notes,
          notesTitle: rep.notesTitleKey ? tr(rep.notesTitleKey) : '',
          noteKeys: asArray(rep.noteKeys).filter(function (k) { return typeof k === 'string' && (typeof tr.has !== 'function' || tr.has(k)); })
        };
      }
      return out;
    }
    return out;
  }

  /* ------------------------------------------------------------ build params */

  function buildParams(s, U) {
    var p = { tab: s.tab, page: s.page, pageSize: PAGE_SIZE };
    var isMem = U.MEMORY_TABS.indexOf(s.tab) !== -1;
    if (s.query) p.query = s.query;
    if (isMem || s.tab === 'raw') p.status = s.status;
    // 范围多选：一个可选就用老的单选参数；多个走 scopes（服务端按逗号拆开）。
    if (isMem || s.tab === 'pending') {
      var scopes = Array.isArray(s.scopes) ? s.scopes.filter(function (x) { return typeof x === 'string' && x; }) : [];
      var all = U.deriveScopes([], null, s.snapScopes || []);
      var full = scopes.length === 0 || (all.length > 0 && scopes.length === all.length && all.every(function (x) { return scopes.indexOf(x) !== -1; }));
      if (!full) {
        if (scopes.length === 1) p.scope = scopes[0];
        else p.scopes = scopes.join(',');
      }
    }
    if (s.tab === 'pending' && s.kind && s.kind !== 'all') p.kind = s.kind;
    if (s.tab === 'pending' && s.pendingView && s.pendingView !== 'pending') p.review = s.pendingView;
    if (s.tab === 'raw' && s.session) p.session = s.session;
    if (isMem || s.tab === 'raw') p.sort = s.sort || 'updated';
    return p;
  }

  /* ------------------------------------------------------------ form helpers */

  function dataToText(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return '';
    return Object.keys(data).length ? JSON.stringify(data, null, 2) : '';
  }

  function formFromMemory(m) {
    m = m || {};
    return {
      kind: typeof m.kind === 'string' ? m.kind : '',
      scope: typeof m.scope === 'string' ? m.scope : 'global',
      content: typeof m.content === 'string' ? m.content : '',
      importance: String(m.importance || 3),
      keys: typeof m.keys === 'string' ? m.keys : '',
      pinned: m.pinned === true,
      valid_from: m.valid_from === null || m.valid_from === undefined ? '' : String(m.valid_from),
      valid_to: m.valid_to === null || m.valid_to === undefined ? '' : String(m.valid_to),
      data: dataToText(m.data)
    };
  }

  function defaultAddForm(s, U) {
    return {
      kind: U.MEMORY_KINDS.indexOf(s.tab) !== -1 ? s.tab : U.MEMORY_KINDS[0],
      scope: s.scope && s.scope !== 'all' ? s.scope : 'global',
      content: '', importance: '3', keys: '', pinned: false,
      valid_from: '', valid_to: '', data: ''
    };
  }

  /** Validate memory form fields; returns a localised error string or null. */
  function validateMemoryForm(f, kind, tr) {
    if (!f || typeof f.content !== 'string' || f.content.trim() === '') return tr('form.contentRequired');
    if (f.content.length > MAX_CONTENT) return tr('form.contentTooLong', { n: f.content.length });
    var imp = Number(f.importance);
    if (!(imp === 1 || imp === 2 || imp === 3 || imp === 4 || imp === 5) || Math.floor(imp) !== imp) return tr('form.importanceInvalid');
    if (kind === 'lore' && String(f.keys || '').trim() === '') return tr('form.keysLoreRequired');
    if (kind === 'profile') {
      var pk = String(f.keys || '').trim();
      if (pk !== 'user' && pk !== 'persona') return tr('form.keysProfileHint');
    }
    if (f.data !== undefined && f.data !== null && String(f.data).trim() !== '') {
      var parsed;
      try { parsed = JSON.parse(String(f.data)); } catch (e) { return tr('form.dataInvalid'); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return tr('form.dataNotObject');
    }
    return null;
  }

  function validateScope(scope, tr) {
    var v = String(scope === undefined || scope === null ? '' : scope).trim();
    if (!/^(global|project:.+)$/i.test(v)) return tr('form.scopeInvalid');
    return null;
  }

  /* =================================================================== create */

  function create(React, h) {
    if (!React || typeof React.createElement !== 'function') throw new TypeError('DS.app.create: React is required');
    if (typeof h !== 'function') h = React.createElement;
    var U = DS.util, i18n = DS.i18n, styles = DS;
    if (!U || !i18n || !DS.api || typeof DS.api.createApi !== 'function') throw new TypeError('DS.app.create: helper modules are not loaded');
    var api = DS.api.createApi();

    /* ------------------------------------------------------------ Modal shell */

    function Modal(props) {
      var c = props.c, tr = c.t;
      return h('div', { className: 'ds-soul-backdrop', key: 'backdrop', onMouseDown: c.onBackdropClick },
        h('div', {
          key: 'dialog', ref: c.modalRef, tabIndex: -1,
          className: 'ds-soul-modal' + (props.wide ? ' ds-soul-modal--wide' : ''),
          role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title,
          'aria-labelledby': 'ds-soul-modal-title', onKeyDown: c.onModalKeyDown
        }, [
          h('div', { key: 'head', className: 'ds-soul-modal__head' }, [
            h('h2', { key: 't', id: 'ds-soul-modal-title', className: 'ds-soul-modal__title' }, props.title),
            h('button', {
              key: 'x', type: 'button', className: 'ds-soul-btn ds-soul-btn--ghost ds-soul-btn--sm',
              onClick: c.closeModal, disabled: !!c.busy, 'aria-label': tr('act.close'), title: tr('act.close')
            }, tr('act.close'))
          ]),
          h('div', { key: 'body', className: 'ds-soul-modal__body' }, props.children),
          props.foot ? h('div', { key: 'foot', className: 'ds-soul-modal__foot' }, props.foot) : null
        ])
      );
    }

    function fieldInput(label, value, onChange, hint, type, fkey) {
      var input = h('input', {
        key: 'i',
        type: type || 'text', className: 'ds-soul-input', value: value === undefined || value === null ? '' : String(value),
        onChange: function (e) { onChange(e.target.value); }
      });
      return h('label', { key: fkey || 'field', className: 'ds-soul-form__field' }, [
        h('span', { key: 'l', className: 'ds-soul-form__label' }, label),
        input,
        hint ? h('p', { key: 'h', className: 'ds-soul-form__hint' }, hint) : null
      ]);
    }

    function fieldArea(label, value, onChange, hint, rows, placeholder, fkey, auto) {
      return h('label', { key: fkey || 'field', className: 'ds-soul-form__field' }, [
        h('span', { key: 'l', className: 'ds-soul-form__label' }, label),
        h('textarea', {
          key: 't', className: 'ds-soul-textarea', rows: rows || 6, value: value === undefined || value === null ? '' : String(value),
          'data-autofocus': auto ? '1' : undefined,
          placeholder: placeholder || '', spellCheck: false,
          onChange: function (e) { onChange(e.target.value); }
        }),
        hint ? h('p', { key: 'h', className: 'ds-soul-form__hint' }, hint) : null
      ]);
    }

    function fieldSelect(label, value, options, onChange, hint, fkey) {
      return h('label', { key: fkey || 'field', className: 'ds-soul-form__field' }, [
        h('span', { key: 'l', className: 'ds-soul-form__label' }, label),
        h('select', {
          key: 's', className: 'ds-soul-select', value: String(value), 'aria-label': label,
          onChange: function (e) { onChange(e.target.value); }
        }, options.map(function (o) { return h('option', { key: o.value, value: o.value }, o.label); })),
        hint ? h('p', { key: 'h', className: 'ds-soul-form__hint' }, hint) : null
      ]);
    }

    function errorBox(text, fkey) {
      return text ? h('div', { key: fkey || 'errbox', className: 'ds-soul-form__errorbox', role: 'alert' }, text) : null;
    }

    /* --------------------------------------------------------------- modals */

    function viewConfirm(c, m) {
      var tr = c.t, cfg = m.cfg || {};
      var body = [];
      asArray(cfg.body).forEach(function (line, i) {
        body.push(h('p', { key: 'p' + i }, line));
      });
      if (cfg.warn) body.push(h('div', { key: 'w', className: 'ds-soul-form__warnbox', role: 'note' }, cfg.warn));
      if (cfg.note) body.push(h('p', { key: 'n', className: 'ds-soul-modal__note' + (cfg.danger ? ' ds-soul-modal__note--danger' : '') }, cfg.note));
      if (cfg.checkLabel) {
        body.push(h('div', { key: 'ck', className: 'ds-soul-confirm-check' },
          h('label', { className: 'ds-soul-check' }, [
            h('input', { key: 'i', type: 'checkbox', checked: m.checked === true, onChange: c.toggleModalCheck }),
            h('span', { key: 's' }, cfg.checkLabel)
          ])
        ));
      }
      var okDisabled = !!c.busy || (!!cfg.checkLabel && m.checked !== true);
      var foot = [
        h('button', { key: 'cancel', type: 'button', className: 'ds-soul-btn', onClick: c.closeModal, disabled: !!c.busy }, tr('act.cancel')),
        h('button', {
          key: 'ok', type: 'button', className: 'ds-soul-btn ' + (cfg.danger ? 'ds-soul-btn--danger-solid' : 'ds-soul-btn--primary'),
          onClick: c.confirmOk, disabled: okDisabled
        }, cfg.okLabel || tr('confirm.ok'))
      ];
      return Modal({ c: c, title: cfg.title || tr('confirm.title'), children: body, foot: foot });
    }

    function viewReport(c, m) {
      var tr = c.t, r = m.report || {};
      var body = [];
      var rows = asArray(r.rows);
      if (rows.length) {
        body.push(h('div', { key: 'tbl', className: 'ds-soul-report-table' }, rows.map(function (row, i) {
          return h('div', { key: 'c' + i, className: 'ds-soul-report-cell' }, [
            h('div', { key: 'l', className: 'ds-soul-report-cell__label' }, row.label),
            h('div', { key: 'v', className: 'ds-soul-report-cell__value' }, row.value)
          ]);
        })));
      }
      var notes = asArray(r.notes);
      if (notes.length) {
        body.push(h('div', { key: 'notes', className: 'ds-soul-report-notes' }, [
          r.notesTitle ? h('div', { key: 't', className: 'ds-soul-report-notes__title' }, r.notesTitle) : null,
          h('div', { key: 'b', className: 'ds-soul-mono' }, notes.join('\n'))
        ]));
      }
      asArray(r.noteKeys).forEach(function (k, i) {
        if (typeof tr.has === 'function' && !tr.has(k)) return;
        body.push(h('p', { key: 'nk' + i, className: 'ds-soul-small ds-soul-muted' }, tr(k)));
      });
      return Modal({
        c: c, title: r.title || tr('toast.releaseReportTitle'), children: body,
        foot: [h('button', { key: 'ok', type: 'button', className: 'ds-soul-btn ds-soul-btn--primary', onClick: c.closeModal }, tr('report.ok'))]
      });
    }

    function viewSensitive(c, m) {
      var tr = c.t;
      var rules = asArray(m.rules).join(', ');
      var body = [
        errorBox(m.error),
        h('p', { key: 'rules' }, tr('sensitive.rules', { rules: rules || tr('misc.dash') })),
        h('p', { key: 'preview' }, tr('sensitive.preview', { preview: m.preview || tr('misc.dash') })),
        h('p', { key: 'note', className: 'ds-soul-modal__note' }, tr('sensitive.note')),
        h('div', { key: 'ck', className: 'ds-soul-confirm-check' }, h('label', { className: 'ds-soul-check' }, [
          h('input', { key: 'i', type: 'checkbox', checked: m.checked === true, onChange: c.toggleModalCheck }),
          h('span', { key: 's' }, tr('sensitive.check'))
        ]))
      ];
      var foot = [
        h('button', { key: 'cancel', type: 'button', className: 'ds-soul-btn', onClick: c.closeModal, disabled: !!c.busy }, tr('act.cancel')),
        h('button', {
          key: 'ok', type: 'button', className: 'ds-soul-btn ds-soul-btn--danger-solid', onClick: c.onSensitiveConfirm,
          disabled: !!c.busy || m.checked !== true
        }, tr('sensitive.btn'))
      ];
      return Modal({ c: c, title: tr('modal.sensitive.title'), children: body, foot: foot });
    }

    // G1/G2：项目下拉的数据源。宿主本地工作区列表（snapshot.projects，服务端已按规范化路径去重排序）
    // 优先；拿不到时回退库内 scopes（去重后），再不行由调用方退回手动输入。
    function projectChoices(c) {
      var host = asArray(c.snap && c.snap.projects).filter(function (p) {
        return p && typeof p.scope === 'string' && p.scope.indexOf('project:') === 0;
      });
      if (host.length) {
        var seen = {};
        var out = [];
        host.forEach(function (p) {
          var k = p.scope.toLowerCase();
          if (seen[k]) return;
          seen[k] = true;
          out.push({
            scope: p.scope,
            name: typeof p.name === 'string' && p.name !== '' ? p.name : scopeShort(p.scope),
            path: typeof p.path === 'string' && p.path !== '' ? p.path : String(p.scope).replace(/^project:/, '')
          });
        });
        return out;
      }
      var seen2 = {};
      var out2 = [];
      asArray(c.snap && c.snap.scopes).forEach(function (x) {
        if (typeof x !== 'string' || x.indexOf('project:') !== 0) return;
        var k = x.toLowerCase();
        if (seen2[k]) return;
        seen2[k] = true;
        out2.push({ scope: x, name: scopeShort(x), path: String(x).replace(/^project:/, '') });
      });
      return out2;
    }

    function projectPathOf(list, scope) {
      for (var i = 0; i < list.length; i += 1) if (list[i].scope === scope) return list[i].path;
      return null;
    }

    function viewEdit(c, m) {
      var tr = c.t, f = m.form;
      // D2：类型可改，选项只有五个可写类型；旧类型（事实/原话/画像/摘要旧键）不在列表里时给一个占位项。
      var kindOptions = U.MEMORY_KINDS.map(function (k) { return { value: k, label: tr('kind.' + k) }; });
      var curKind = f.kind === undefined || f.kind === null ? m.kind : f.kind;
      var kindIsNew = U.MEMORY_KINDS.indexOf(curKind) >= 0;
      var kindSelect = fieldSelect(tr('form.kind'), kindIsNew ? curKind : '', kindIsNew ? kindOptions : [{ value: '', label: tr('kind.' + curKind) }].concat(kindOptions), function (v) { if (v !== '') c.setFormField('kind', v); }, null, 'kind');
      // D1：范围可编辑，当前值预选；项目/全局二选一，项目下再选具体项目。
      // G1：项目列表来自宿主工作区（snapshot.projects），空时回退库内 scopes（G2）。
      var projectScopes = projectChoices(c);
      var curScope = f.scope === undefined || f.scope === null ? m.scope : f.scope;
      var isProjectScope = typeof curScope === 'string' && curScope.indexOf('project:') === 0;
      var curProject = isProjectScope ? curScope : null;
      var projectOptions = projectScopes.slice();
      if (isProjectScope && !projectOptions.some(function (p) { return p.scope === curProject; })) {
        projectOptions.unshift({ scope: curProject, name: scopeShort(curProject), path: String(curProject).replace(/^project:/, '') });
      }
      var summaryGlobalBlocked = curKind === 'summary' && !isProjectScope;
      var segScope = function (key, label, on, onClick) {
        return h('button', {
          key: key, type: 'button', role: 'radio', 'aria-checked': on ? 'true' : 'false',
          className: 'ds-soul-seg__item' + (on ? ' ds-soul-seg__item--on' : ''), onClick: onClick
        }, label);
      };
      // G2：下拉之外始终保留「手动输入项目路径」入口；手填优先于下拉（改下拉会清空手填）。
      var manualPath = typeof f.manualPath === 'string' ? f.manualPath : '';
      var manualShown = manualPath !== '' ? manualPath : (projectOptions.length ? '' : String(curScope || '').replace(/^project:/, ''));
      var scopeManualInput = h('input', {
        key: 'man', className: 'ds-soul-input', type: 'text', value: manualShown,
        placeholder: tr('form.scopeManual'), 'aria-label': tr('form.scopeManual'),
        onChange: function (e) {
          var v = e.target.value;
          c.setFormField('manualPath', v);
          var t = v.trim().replace(/^project:/, '');
          c.setFormField('scope', t === '' ? (curProject || (projectOptions.length ? projectOptions[0].scope : 'project:')) : 'project:' + t);
        }
      });
      var scopePicker = null;
      if (isProjectScope) {
        scopePicker = h('div', { key: 'pick', className: 'ds-soul-form__scope' }, [
          projectOptions.length
            ? h('select', {
              key: 'sel', className: 'ds-soul-select', value: curProject, 'aria-label': tr('form.scope'),
              title: projectPathOf(projectOptions, curProject),
              onChange: function (e) { c.setFormField('manualPath', ''); c.setFormField('scope', e.target.value); }
            }, projectOptions.map(function (p) { return h('option', { key: 'o' + p.scope, value: p.scope, title: p.path }, p.name); }))
            : null,
          scopeManualInput
        ].filter(Boolean));
      }
      var scopeField = h('div', { key: 'sc', className: 'ds-soul-form__field' + (isProjectScope ? '' : ' ds-soul-form__field--tight') }, [
        h('span', { key: 'l', className: 'ds-soul-form__label' }, tr('form.scope')),
        h('div', { key: 'seg', className: 'ds-soul-seg ds-soul-seg--form', role: 'radiogroup', 'aria-label': tr('form.scope') }, [
          segScope('p', tr('form.scopeProject'), isProjectScope, function () {
            c.setFormField('manualPath', '');
            c.setFormField('scope', curProject || (projectOptions.length ? projectOptions[0].scope : 'project:'));
          }),
          segScope('g', tr('form.scopeGlobal'), !isProjectScope, function () { c.setFormField('manualPath', ''); c.setFormField('scope', 'global'); })
        ]),
        scopePicker,
        h('p', { key: 'h', className: 'ds-soul-form__hint' + (summaryGlobalBlocked ? ' ds-soul-form__hint--warn' : '') }, summaryGlobalBlocked ? tr('form.summaryGlobalBlocked') : tr('form.retypeNote'))
      ]);
      var keysField = null;
      if (curKind === 'lore') {
        keysField = fieldInput(
          tr('form.keysLore'), f.keys,
          function (v) { c.setFormField('keys', v); },
          tr('form.keysLoreHint'), 'text', 'keys'
        );
      } else {
        keysField = h('p', { key: 'kh', className: 'ds-soul-form__hint' }, tr('form.keysOther'));
      }
      var latestBox = null;
      if (m.latest && m.conflict) {
        var latest = m.latest;
        latestBox = h('div', { key: 'latest', className: 'ds-soul-form__latest', role: 'status' }, [
          h('div', { key: 't', className: 'ds-soul-form__latest__title' }, tr('form.edit.latestTitle', { version: latest.version === undefined || latest.version === null ? '?' : latest.version })),
          h('div', { key: 'c', className: 'ds-soul-form__latest__content', 'data-testid': 'latest-content' }, typeof latest.content === 'string' ? latest.content : ''),
          h('div', { key: 'p', className: 'ds-soul-form__hint' }, tr('form.edit.latestPinned', { pinned: latest.pinned === true ? tr('misc.yes') : tr('misc.no') })),
          h('div', { key: 'n', className: 'ds-soul-form__hint' }, tr('form.edit.latestNote')),
          h('div', { key: 'a', className: 'ds-soul-form__actions' }, [
            h('button', { key: 'adopt', type: 'button', className: 'ds-soul-btn ds-soul-btn--danger', onClick: c.onAdoptLatest, disabled: !!c.busy }, tr('act.adoptLatest'))
          ])
        ]);
      }
      var body = [
        errorBox(m.error),
        latestBox,
        h('div', { key: 'form', className: 'ds-soul-form' }, [
          // D4：类型与内容之间不留空白占位——类型与重要度并排成一行，下面直接接内容。
          h('div', { key: 'row1', className: 'ds-soul-form__row' }, [
            kindSelect,
            fieldSelect(tr('form.importance'), f.importance, [1, 2, 3, 4, 5].map(function (n) { return { value: String(n), label: String(n) }; }), function (v) { c.setFormField('importance', v); }, null, 'importance')
          ]),
          scopeField,
          fieldArea(tr('form.content'), f.content, function (v) { c.setFormField('content', v); }, null, 7, tr('form.contentPlaceholder'), 'content', true),
          keysField,
          fold('editAdvanced', tr('form.advanced'), [
            h('label', { key: 'pin', className: 'ds-soul-check' }, [
              h('input', { key: 'i', type: 'checkbox', checked: f.pinned === true, onChange: function (e) { c.setFormField('pinned', !!e.target.checked); } }),
              h('span', { key: 's' }, tr('act.pin'))
            ]),
            h('div', { key: 'row2', className: 'ds-soul-form__row' }, [
              fieldInput(tr('form.validFrom'), f.valid_from, function (v) { c.setFormField('valid_from', v); }, null, 'text', 'vf'),
              fieldInput(tr('form.validTo'), f.valid_to, function (v) { c.setFormField('valid_to', v); }, null, 'text', 'vt')
            ])
          ], { bodyId: 'ds-soul-edit-advanced' }),
          h('p', { key: 'note', className: 'ds-soul-form__note' }, tr('form.add.noteShort')),
          h('p', { key: 'metal', className: 'ds-soul-form__metal' }, [
            '#' + m.id,
            scopeText(tr, m.scope),
            m.memory && m.memory.version !== undefined && m.memory.version !== null ? 'v' + m.memory.version : null,
            m.memory && m.memory.updated_at ? relTime(tr, m.memory.updated_at) : null
          ].filter(Boolean).join(' · '))
        ])
      ];
      // 归档从卡片搬进这里：编辑详情同时管内容与状态，卡上只留「编辑详情 / 查看原话 / 历史 / 彻底删除」
      var archiveBtn = h('button', {
        key: 'arch', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm', disabled: !!c.busy,
        title: tr('act.archive'), 'aria-label': tr('act.archive') + ' #' + m.id,
        onClick: function () { if (c.onArchive) c.onArchive(m.memory || { id: m.id }); }
      }, tr('act.archive'));
      var foot = [
        archiveBtn,
        h('button', { key: 'cancel', type: 'button', className: 'ds-soul-btn', onClick: c.closeModal, disabled: !!c.busy }, tr('act.cancel')),
        h('button', {
          key: 'save', type: 'button', className: 'ds-soul-btn ds-soul-btn--primary', onClick: c.onSaveEdit,
          disabled: !!c.busy || summaryGlobalBlocked, 'aria-label': tr('act.save')
        }, c.busy === 'saveEdit' ? tr('act.saving') : tr('act.save'))
      ];
      return Modal({ c: c, title: tr('modal.edit.title', { id: m.id }), children: body, foot: foot });
    }

    function viewAdd(c, m) {
      var tr = c.t, f = m.form;
      var kindOptions = U.MEMORY_KINDS.map(function (k) { return { value: k, label: tr('kind.' + k) }; });
      // 范围用「项目 / 个人」分段选择，项目名只显示末段目录名；没有项目列表时才回退成手填。
      // G1：项目列表来自宿主工作区（snapshot.projects），空时回退库内 scopes（G2）。
      var projectScopes = projectChoices(c);
      var isProjectScope = typeof f.scope === 'string' && f.scope.indexOf('project:') === 0;
      var curProject = isProjectScope ? f.scope : null;
      var projectOptions = projectScopes.slice();
      if (isProjectScope && !projectOptions.some(function (p) { return p.scope === curProject; })) {
        projectOptions.unshift({ scope: curProject, name: scopeShort(curProject), path: String(curProject).replace(/^project:/, '') });
      }
      // D3：除会话摘要外，任何类型都可以写全局；摘要只能是项目范围，选全局时禁用保存并说明原因。
      var globalBlocked = f.kind === 'summary' && !isProjectScope;
      var segScope = function (key, label, on, onClick) {
        return h('button', {
          key: key, type: 'button', role: 'radio', 'aria-checked': on ? 'true' : 'false',
          className: 'ds-soul-seg__item' + (on ? ' ds-soul-seg__item--on' : ''), onClick: onClick
        }, label);
      };
      // G2：下拉之外始终保留「手动输入项目路径」入口；手填优先于下拉（改下拉会清空手填）。
      var manualPath = typeof f.manualPath === 'string' ? f.manualPath : '';
      var manualShown = manualPath !== '' ? manualPath : (projectOptions.length ? '' : String(f.scope || '').replace(/^project:/, ''));
      var scopeManualInput = h('input', {
        key: 'man', className: 'ds-soul-input', type: 'text', value: manualShown,
        placeholder: tr('form.scopeManual'), 'aria-label': tr('form.scopeManual'),
        onChange: function (e) {
          var v = e.target.value;
          c.setFormField('manualPath', v);
          var t = v.trim().replace(/^project:/, '');
          c.setFormField('scope', t === '' ? (curProject || (projectOptions.length ? projectOptions[0].scope : 'project:')) : 'project:' + t);
        }
      });
      var scopePicker = null;
      if (isProjectScope) {
        scopePicker = h('div', { key: 'pick', className: 'ds-soul-form__scope' }, [
          projectOptions.length
            ? h('select', {
              key: 'sel', className: 'ds-soul-select', value: curProject, 'aria-label': tr('form.scope'),
              title: projectPathOf(projectOptions, curProject),
              onChange: function (e) { c.setFormField('manualPath', ''); c.setFormField('scope', e.target.value); }
            }, projectOptions.map(function (p) { return h('option', { key: 'o' + p.scope, value: p.scope, title: p.path }, p.name); }))
            : null,
          scopeManualInput
        ].filter(Boolean));
      }
      var scopeField = h('div', { key: 'sc', className: 'ds-soul-form__field' + (isProjectScope ? '' : ' ds-soul-form__field--tight') }, [
        h('span', { key: 'l', className: 'ds-soul-form__label' }, tr('form.scope')),
        h('div', { key: 'seg', className: 'ds-soul-seg ds-soul-seg--form', role: 'radiogroup', 'aria-label': tr('form.scope') }, [
          segScope('p', tr('form.scopeProject'), isProjectScope, function () {
            c.setFormField('manualPath', '');
            c.setFormField('scope', curProject || (projectOptions.length ? projectOptions[0].scope : 'project:'));
          }),
          segScope('g', tr('form.scopeGlobal'), !isProjectScope, function () { c.setFormField('manualPath', ''); c.setFormField('scope', 'global'); })
        ]),
        scopePicker,
        // 单选：一条记忆只落在一个范围，跨项目共用的内容写全局。默认取当前筛选范围（项目优先）。
        h('p', { key: 'h', className: 'ds-soul-form__hint' + (globalBlocked ? ' ds-soul-form__hint--warn' : '') }, globalBlocked ? tr('form.summaryGlobalBlocked') : tr('form.scopeSingle'))
      ]);
      var isLore = f.kind === 'lore';
      // 高级选项默认收起：固定、有效期与附加数据都是少数情况才改的字段，标签只说中文，不摆格式示例。
      var advanced = fold('addAdvanced', tr('form.advanced'), [
        h('label', { key: 'pin', className: 'ds-soul-check' }, [
          h('input', { key: 'i', type: 'checkbox', checked: f.pinned === true, onChange: function (e) { c.setFormField('pinned', !!e.target.checked); } }),
          h('span', { key: 's' }, tr('act.pin'))
        ]),
        h('div', { key: 'row2', className: 'ds-soul-form__row' }, [
          fieldInput(tr('form.validFrom'), f.valid_from, function (v) { c.setFormField('valid_from', v); }, null, 'text', 'vf'),
          fieldInput(tr('form.validTo'), f.valid_to, function (v) { c.setFormField('valid_to', v); }, null, 'text', 'vt')
        ])
      ], { bodyId: 'ds-soul-add-advanced' });
      var formNote = h('p', { key: 'fn', className: 'ds-soul-form__note' }, tr('form.add.noteShort'));
      var body = [
        errorBox(m.error),
        h('div', { key: 'form', className: 'ds-soul-form' }, [
          h('div', { key: 'row1', className: 'ds-soul-form__row' }, [
            fieldSelect(tr('form.kind'), f.kind, kindOptions, function (v) { c.setFormField('kind', v); }, null, 'kind'),
            fieldSelect(tr('form.importance'), f.importance, [1, 2, 3, 4, 5].map(function (n) { return { value: String(n), label: String(n) }; }), function (v) { c.setFormField('importance', v); }, null, 'importance')
          ]),
          scopeField,
          fieldArea(tr('form.content'), f.content, function (v) { c.setFormField('content', v); }, null, 7, tr('form.contentPlaceholder'), 'content', true),
          isLore ? fieldInput(tr('form.keysLore'), f.keys, function (v) { c.setFormField('keys', v); }, tr('form.keysLoreHint'), 'text', 'keys') : null,
          advanced,
          formNote
        ])
      ];
      var foot = [
        h('button', { key: 'cancel', type: 'button', className: 'ds-soul-btn', onClick: c.closeModal, disabled: !!c.busy }, tr('act.cancel')),
        h('button', { key: 'save', type: 'button', className: 'ds-soul-btn ds-soul-btn--primary', onClick: c.onAddSave, disabled: !!c.busy || globalBlocked, 'aria-label': tr('act.save') }, c.busy === 'add' ? tr('act.saving') : tr('act.save'))
      ];
      return Modal({ c: c, title: tr('modal.add.title'), children: body, foot: foot, wide: true });
    }

    function viewHistory(c, m) {
      var tr = c.t, mem = m.memory || {}, list = asArray(m.history);
      function kvLine(items) {
        return h('div', { className: 'ds-soul-meta' }, items.map(function (p, i) {
          return h('span', { key: 'i' + i, className: 'ds-soul-meta__item' }, [p[0] + ' ', h('b', { key: 'b' }, p[1])]);
        }));
      }
      var body = [];
      var curKey = 'cur:' + mem.id, curText = typeof mem.content === 'string' ? mem.content : '', curLong = needsClamp(curText);
      var curExpanded = curLong && c.isExpanded ? c.isExpanded(curKey) === true : false;
      body.push(h('div', { key: 'cur', className: 'ds-soul-current' }, [
        h('div', { key: 't', className: 'ds-soul-current__title' }, tr('history.currentVersion', { version: U.dashNum(mem.version) })),
        h('div', { key: 'c', className: 'ds-soul-hist__content' + (curLong && !curExpanded ? ' ds-soul-hist__content--clamped' : '') }, curText),
        curLong ? h('button', {
          key: 'ce', type: 'button', className: 'ds-soul-expand', 'aria-expanded': curExpanded,
          onClick: function () { if (c.toggleExpand) c.toggleExpand(curKey); }
        }, curExpanded ? tr('act.collapse') : tr('act.expand')) : null,
        // 「历史」也是卡片元信息的家：来源、审核状态、版本、来源会话、有效期都搬到这里。
        kvLine([[tr('card.kind'), kindText(tr, mem.kind)], [tr('card.scope'), scopeText(tr, mem.scope)], [tr('card.importance'), tr('card.importanceValue', { value: U.dashNum(mem.importance) })], [tr('card.review'), reviewText(tr, mem.review)], [tr('card.updated'), U.fmtTime(mem.updated_at)]]
          .concat(mem.reason ? [[tr('history.reason'), reasonText(tr, mem.reason)]] : [])
          .concat(mem.origin ? [[tr('card.origin'), originText(tr, mem.origin)]] : [])
          .concat(mem.version === null || mem.version === undefined ? [] : [[tr('card.version'), tr('card.versionValue', { version: mem.version })]])
          .concat(mem.source_session ? [[tr('card.sourceSession'), shortSession(mem.source_session)]] : [])
          .concat(mem.valid_from ? [[tr('card.validFrom'), mem.valid_from]] : [])
          .concat(mem.valid_to ? [[tr('card.validTo'), mem.valid_to]] : []))
      ]));
      body.push(h('p', { key: 'note', className: 'ds-soul-panel__hint ds-soul-small' }, tr('history.note')));
      if (!list.length) {
        body.push(h('div', { key: 'empty', className: 'ds-soul-empty' }, tr('history.empty')));
      } else {
        body.push(h('div', { key: 'list', className: 'ds-soul-history' }, list.map(function (hist) {
          var snap = hist && hist.snapshot && typeof hist.snapshot === 'object' ? hist.snapshot : null;
          var children = [
            h('div', { key: 'h', className: 'ds-soul-hist__head' }, [
              h('span', { key: 'op', className: 'ds-soul-hist__op' }, histOpText(tr, hist.op)),
              h('span', { key: 'id', className: 'ds-soul-hist__meta' }, tr('history.title', { hid: hist.id })),
              h('span', { key: 'at', className: 'ds-soul-hist__meta' }, U.fmtTime(hist.changed_at)),
              h('span', { key: 'by', className: 'ds-soul-hist__meta' }, tr('history.changedBy') + ': ' + histByText(tr, hist.changed_by))
            ])
          ];
          if (snap) {
            var snapKey = 'hist:' + hist.id, snapText = snap.content === null || snap.content === undefined ? tr('history.noSnapshot') : String(snap.content);
            var snapLong = needsClamp(snapText), snapExpanded = snapLong && c.isExpanded ? c.isExpanded(snapKey) === true : false;
            if (snapLong) {
              children.push(h('button', {
                key: 'hx', type: 'button', className: 'ds-soul-expand', 'aria-expanded': snapExpanded,
                onClick: function (k) { return function () { if (c.toggleExpand) c.toggleExpand(k); }; }(snapKey)
              }, snapExpanded ? tr('act.collapse') : tr('act.expand')));
            }
            children.push(h('div', { key: 'sn', className: 'ds-soul-hist__snapshot' }, [
              h('div', { key: 'c', className: 'ds-soul-hist__content' + (snapLong && !snapExpanded ? ' ds-soul-hist__content--clamped' : '') }, snapText),
              h('div', { key: 'kv', className: 'ds-soul-hist__kv' }, [
                h('span', { key: 'v' }, tr('history.version', { version: U.dashNum(snap.version) })),
                h('span', { key: 'r' }, reviewText(tr, snap.review)),
                h('span', { key: 'i' }, tr('card.importanceValue', { value: U.dashNum(snap.importance) })),
                snap.keys ? h('span', { key: 'k' }, tr('card.keys') + ': ' + snap.keys) : null,
                snap.pinned ? h('span', { key: 'p' }, tr('badge.pinned')) : null,
                snap.archived ? h('span', { key: 'a' }, tr('badge.archived')) : null,
                snap.stale ? h('span', { key: 's' }, tr('badge.stale')) : null,
                h('span', { key: 'u' }, tr('card.updated') + ' ' + U.fmtTime(snap.updated_at))
              ])
            ]));
          } else {
            children.push(h('div', { key: 'sn', className: 'ds-soul-hist__snapshot ds-soul-muted' }, tr('history.snapshotMissing')));
          }
          var restoreUnavailable = !snap || mem.review === 'pending' || mem.archived === true;
          children.push(h('div', { key: 'foot', className: 'ds-soul-hist__foot' }, h('button', {
            type: 'button', className: 'ds-soul-btn ds-soul-btn--sm', disabled: !!c.busy || restoreUnavailable,
            title: restoreUnavailable ? tr('history.restoreUnavailable') : tr('history.restore'),
            'aria-label': tr('history.restore') + ' #' + hist.id,
            onClick: function () { c.onHistoryRestore(hist); }
          }, tr('history.restore'))));
          return h('div', { key: 'h' + hist.id, className: 'ds-soul-hist' }, children);
        })));
      }
      return Modal({ c: c, title: tr('modal.history.title', { id: mem.id }), children: body, wide: true });
    }

    function viewRelease(c, m) {
      var tr = c.t, f = m.form;
      var kindOptions = U.MEMORY_KINDS.map(function (k) { return { value: k, label: tr('kind.' + k) }; });
      var body = [
        errorBox(m.error),
        h('div', { key: 'form', className: 'ds-soul-form' }, [
          h('p', { key: 'pl', className: 'ds-soul-form__label' }, tr('release.preview')),
          h('div', { key: 'pv', className: 'ds-soul-preview' }, m.preview || tr('misc.dash')),
          fieldArea(tr('release.content'), f.content, function (v) { c.setFormField('content', v); }, tr('blocked.releaseHint'), 6, tr('release.contentPlaceholder'), 'content', true),
          fieldSelect(tr('form.kind'), f.kind, kindOptions, function (v) { c.setFormField('kind', v); }, tr('release.kindHint', { kind: m.originalKind ? kindText(tr, m.originalKind) : tr('kind.unknown') }), 'kind'),
          (f.kind === 'profile' || f.kind === 'lore') ? fieldInput(tr(f.kind === 'profile' ? 'form.keysProfile' : 'form.keysLore'), f.keys, function (v) { c.setFormField('keys', v); }, f.kind === 'profile' ? tr('form.keysProfileHint') : tr('form.keysLoreHint'), 'text', 'keys') : null,
          h('p', { key: 'note', className: 'ds-soul-form__note' }, tr('release.note'))
        ])
      ];
      var foot = [
        h('button', { key: 'cancel', type: 'button', className: 'ds-soul-btn', onClick: c.closeModal, disabled: !!c.busy }, tr('act.cancel')),
        h('button', { key: 'ok', type: 'button', className: 'ds-soul-btn ds-soul-btn--primary', onClick: c.onReleaseSave, disabled: !!c.busy }, tr('act.release'))
      ];
      return Modal({ c: c, title: tr('modal.release.title'), children: body, foot: foot, wide: true });
    }

    function ModalHost(props) {
      var c = props.c, m = c.modal;
      if (!m) return null;
      if (m.type === 'confirm') return viewConfirm(c, m);
      if (m.type === 'report') return viewReport(c, m);
      if (m.type === 'sensitive') return viewSensitive(c, m);
      if (m.type === 'edit') return viewEdit(c, m);
      if (m.type === 'add') return viewAdd(c, m);
      if (m.type === 'history') return viewHistory(c, m);
      if (m.type === 'release') return viewRelease(c, m);
      return null;
    }

    /* ------------------------------------------------------- presentational */

    function ToastHost(props) {
      var c = props.c, tr = c.t;
      function renderToast(t) {
        var tone = TOAST_TONES[t.tone] ? t.tone : 'info';
        return h('div', {
          key: 't' + t.id, className: 'ds-soul-toast ds-soul-toast--' + tone, role: tone === 'error' ? 'alert' : undefined,
          onMouseEnter: function () { if (c.pauseToast) c.pauseToast(t.id); },
          onMouseLeave: function () { if (c.resumeToast) c.resumeToast(t.id); }
        }, [
          h('span', { key: 'x', className: 'ds-soul-toast__text' }, t.text),
          t.action ? h('button', {
            key: 'a', type: 'button', className: 'ds-soul-toast__action',
            onClick: function () { if (c.onToastAction) c.onToastAction(t); }
          }, t.action.label) : null,
          h('button', {
            key: 'c', type: 'button', className: 'ds-soul-toast__close', 'aria-label': tr('act.close'), title: tr('act.close'),
            onClick: function () { if (c.dismissToast) c.dismissToast(t.id); }
          }, '\u00d7')
        ]);
      }
      var all = asArray(c.toasts);
      var errors = all.filter(function (t) { return t && t.tone === 'error'; });
      var normal = all.filter(function (t) { return !t || t.tone !== 'error'; });
      // Errors persist until dismissed and are announced assertively (role=alert);
      // every other tone stays in the polite status region and auto-dismisses.
      return h('div', { className: 'ds-soul-toasts' }, [
        h('div', { key: 'errors', className: 'ds-soul-toast-group ds-soul-toast-group--error', role: 'alert', 'aria-live': 'assertive' }, errors.map(renderToast)),
        h('div', { key: 'normal', className: 'ds-soul-toast-group', role: 'status', 'aria-live': 'polite' }, normal.map(renderToast))
      ]);
    }

    function ErrorBanner(props) {
      var c = props.c, tr = c.t;
      return h('div', { className: 'ds-soul-banner', role: 'alert' }, [
        h('div', { key: 'b', className: 'ds-soul-banner__body' }, [
          h('div', { key: 't', className: 'ds-soul-banner__title' }, tr('state.errorTitle')),
          h('div', { key: 'x', className: 'ds-soul-banner__text' }, U.describeError(c.error, tr)),
          c.snap && c.stale ? h('div', { key: 's', className: 'ds-soul-banner__text' }, tr('state.staleData')) : null
        ]),
        h('button', { key: 'r', type: 'button', className: 'ds-soul-btn', onClick: c.onRefresh, disabled: !!c.busy }, tr('state.retry'))
      ]);
    }

    var ICON_REFRESH = 'M12 5V2.5L8 6l4 3.5V7a5 5 0 1 1-5 5H5a7 7 0 1 0 7-7z';
    var ICON_PLUS = 'M11 5h2v6h6v2h-6v6h-2v-6H5v-2h6z';

    function icon(key, path) {
      return h('svg', { key: key, className: 'ds-soul-icon', viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false', width: 16, height: 16 },
        [h('path', { key: 'p', d: path, fill: 'currentColor' })]);
    }

    /** Status dot + label: the single place that turns panel health into one word. */
    function StatusDot(props) {
      var c = props.c, tr = c.t, health = healthOf(c);
      var text = health === 'error' ? tr('ui.statusError')
        : health === 'loading' ? tr('ui.statusLoading')
          : health === 'stale' ? tr('ui.statusStale') : tr('ui.statusOk');
      return h('span', { key: 'status', className: 'ds-soul-statustext' }, [
        h('span', { key: 'd', className: 'ds-soul-dot ds-soul-dot--' + health, role: 'img', 'aria-label': text }),
        h('span', { key: 't', className: 'ds-soul-statustext__label', role: 'status', 'aria-live': 'polite' }, text)
      ]);
    }

    function Header(props) {
      var c = props.c, tr = c.t, s0 = c.snap && c.snap.stats ? c.snap.stats : null;
      // 记忆总数 = 活跃的四类记忆之和（不含原话/待确认/已拦截），与分类计数同一口径。
      var total = 0;
      if (s0 && s0.counts) U.MEMORY_TABS.forEach(function (k) { total += Number(s0.counts[k] || 0); });
      return h('header', { key: props.key || 'header', className: 'ds-soul-header' }, [
        h('div', { key: 't', className: 'ds-soul-header__title' }, [
          h('h1', { key: 'h', className: 'ds-soul-title' }, tr('title')),
          h('span', { key: 'c', className: 'ds-soul-count', title: tr('ui.headerCountHint'), 'aria-label': tr('ui.headerCount', { n: total }) }, String(total)),
          StatusDot({ c: c, key: 'sd' })
        ]),
        h('div', { key: 'ha', className: 'ds-soul-header-actions' }, [
          h('button', {
            key: 'raw', type: 'button', className: 'ds-soul-btn ds-soul-btn--plain' + (c.tab === 'raw' ? ' ds-soul-btn--on' : ''),
            title: tr('ui.rawHint'), 'aria-label': tr('act.raw'), 'aria-pressed': c.tab === 'raw' ? 'true' : 'false',
            onClick: function () { if (c.onRawOpen) c.onRawOpen(); }
          }, [tr('act.raw'), h('span', { key: 'n', className: 'ds-soul-btn__count' }, String(c.rawCount || 0))]),
          h('button', {
            key: 'ref', type: 'button', className: 'ds-soul-btn ds-soul-btn--plain', title: tr('act.refresh'), 'aria-label': tr('act.refresh'),
            onClick: c.onRefresh, disabled: !!c.busy || c.refreshing === true
          }, [c.refreshing ? h('span', { key: 'sp', className: 'ds-soul-btn__spinner', 'aria-hidden': 'true' }) : icon('i', ICON_REFRESH), tr('act.refresh')]),
          h('button', {
            key: 'add', type: 'button', className: 'ds-soul-btn ds-soul-btn--primary', title: tr('act.add'), 'aria-label': tr('act.add'),
            onClick: c.onAddOpen, disabled: !!c.busy
          }, [icon('i', ICON_PLUS), tr('act.add')])
        ]),
        // Busy work is announced, not drawn: the header would otherwise have no live region
        // for "wait, something is happening".
        c.busy ? h('span', { key: 'busy', className: 'ds-soul-sr', role: 'status', 'aria-live': 'polite' }, tr('confirm.busy')) : null
      ]);
    }

    /** Localised label of one view filter value. */
    function viewLabel(tr, view) {
      return view === 'work' ? tr('view.work') : view === 'role' ? tr('view.role') : tr('view.all');
    }

    /**
     * View bar: [全部|工作|角色] filtered on the client (the list is already paged), followed by
     * the read-only "which mode is in effect" line. The only way in is the 修改 shortcut, which
     * opens the 模式设置 fold — switching a mode is rare, filtering is not.
     */
    function ViewBar(props) {
      var c = props.c, tr = c.t, snap = c.snap;
      if (!snap) return null;
      var view = c.viewFilter || 'all';
      var item = function (key, value) {
        var on = view === value;
        return h('button', {
          key: key, type: 'button', role: 'radio', 'aria-checked': on ? 'true' : 'false',
          className: 'ds-soul-seg__item' + (on ? ' ds-soul-seg__item--on' : ''),
          onClick: function () { if (c.onViewChange) c.onViewChange(value); }
        }, viewLabel(tr, value));
      };
      var cur = resolveMode(snap, c.scope);
      var sourceText = cur.source === 'project' ? tr('ui.sourceProject') : tr('ui.sourceGlobal');
      return h('div', { key: props.key || 'viewbar', className: 'ds-soul-viewbar' }, [
        h('div', { key: 'r', className: 'ds-soul-viewbar__row' }, [
          h('div', { key: 'seg', className: 'ds-soul-seg ds-soul-seg--view', role: 'radiogroup', 'aria-label': tr('ui.viewGroup') }, [
            item('v:all', 'all'), item('v:work', 'work'), item('v:role', 'role')
          ]),
          h('span', { key: 'sp', className: 'ds-soul-card__spacer' }),
          h('button', {
            key: 'edit', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm',
            title: tr('ui.sessionSwitchHint'), 'aria-label': tr('act.modes'),
            onClick: function () { if (c.onModesOpen) c.onModesOpen(); }
          }, tr('act.modes'))
        ]),
        h('p', { key: 'src', className: 'ds-soul-origin' }, [
          tr('ui.source'),
          h('b', { key: 'b', className: 'ds-soul-origin__strong' }, tr('mode.' + cur.mode)),
          ' \u00b7 ',
          h('span', { key: 's', className: 'ds-soul-origin__scope' }, sourceText + (cur.scope ? '\uff08' + scopeText(tr, cur.scope) + '\uff09' : ''))
        ])
      ]);
    }

    function StatsBar(props) {
      var c = props.c, tr = c.t, s = c.snap.stats;
      var cells = [
        { k: 'rule', v: s.counts.rule }, { k: 'preference', v: s.counts.preference }, { k: 'lore', v: s.counts.lore }, { k: 'lesson', v: s.counts.lesson }, { k: 'summary', v: s.counts.summary }, { k: 'fact', v: s.counts.fact },
        { k: 'raw', v: s.counts.raw }, { k: 'pending', v: s.pending, tone: s.pending > 0 ? 'ds-soul-stat--accent' : '' },
        { k: 'blocked', v: s.blocked, tone: s.blocked > 0 ? 'ds-soul-stat--danger' : '' },
        { k: 'dbSize', v: s.dbSizeBytes === null ? tr('misc.dash') : U.fmtBytes(s.dbSizeBytes) }
      ];
      return h('div', { key: props.key || 'statsbar', className: 'ds-soul-stats' }, cells.map(function (cell) {
        return h('div', { key: cell.k, className: 'ds-soul-stat' + (cell.tone ? ' ' + cell.tone : '') }, [
          h('div', { key: 'v', className: 'ds-soul-stat__value' }, String(cell.v)),
          h('div', { key: 'l', className: 'ds-soul-stat__label' }, tr('stats.' + cell.k))
        ]);
      }));
    }

    function ModePanel(props) {
      var c = props.c, tr = c.t, snap = c.snap || {};
      var modes = snap.modes && typeof snap.modes === 'object' ? snap.modes : { projects: [], sessions: [] };
      var projectList = Array.isArray(snap.scopes) ? snap.scopes.filter(function (s) { return typeof s === 'string' && s !== 'global'; }) : [];
      var projectRows = Array.isArray(modes.projects) ? modes.projects : [];
      projectRows.forEach(function (p) { if (p && typeof p.scope === 'string' && projectList.indexOf(p.scope) === -1) projectList.push(p.scope); });
      // 会话清单优先用 snapshot 的全量会话（带消息条数），否则用已设模式的会话
      var allSessionRows = Array.isArray(snap.sessions) && snap.sessions.length ? snap.sessions : (Array.isArray(modes.sessions) ? modes.sessions : []);
      // N4：只显示「当前范围可选」的会话——按会话所属 scope 与当前筛选范围对齐；
      // 当前范围为「全部范围」时不做限制。避免出现「暂无可选会话」却仍列出会话的矛盾。
      var curScope = typeof c.scope === 'string' && c.scope !== '' ? c.scope : 'all';
      var sessionRows = allSessionRows.filter(function (sr) {
        if (!sr || typeof sr.sessionId !== 'string') return false;
        if (curScope === 'all') return true;
        var ss = typeof sr.scope === 'string' && sr.scope !== '' ? sr.scope : 'global';
        return ss === curScope;
      });
      // Quiet text buttons: the fold should read like the list, not like a dialog full of boxes.
      var textBtn = function (key, label, onClick, disabled) {
        return h('button', { key: key, type: 'button', className: 'ds-soul-btn ds-soul-btn--sm ds-soul-btn--ghost', disabled: !!c.busy || disabled === true, onClick: onClick }, label);
      };
      // 项目模式一行只给文件夹名；完整路径放悬停提示，避免长路径把分段控件挤走。
      var projectName = function (scope) { return scopeShort(scope); };
      var projectTitle = function (scope) {
        return typeof scope === 'string' && scope.indexOf('project:') === 0 ? scope.slice('project:'.length) : String(scope);
      };
      var segItem = function (key, label, active, onClick, disabled) {
        return h('button', {
          key: key, type: 'button', role: 'radio', 'aria-checked': active ? 'true' : 'false',
          className: 'ds-soul-seg__item' + (active ? ' ds-soul-seg__item--on' : ''),
          disabled: !!c.busy || disabled === true, onClick: onClick
        }, label);
      };
      var projectLine = function (scope) {
        var current = null;
        projectRows.forEach(function (p) { if (p.scope === scope) current = p.mode; });
        return h('div', { key: 'pm:' + scope, className: 'ds-soul-modes__row' }, [
          h('span', { key: 'k', className: 'ds-soul-modes__name', title: projectTitle(scope) }, projectName(scope)),
          h('div', { key: 'seg', className: 'ds-soul-seg', role: 'radiogroup', 'aria-label': projectName(scope) }, [
            segItem('pw', tr('mode.work'), current === 'work', function () { if (c.onSetProjectMode) c.onSetProjectMode(scope, 'work'); }),
            segItem('pr', tr('mode.role'), current === 'role', function () { if (c.onSetProjectMode) c.onSetProjectMode(scope, 'role'); }),
            segItem('pf', tr('mode.follow'), current === null, function () { if (current && c.onClearProjectMode) c.onClearProjectMode(scope); }, current === null)
          ])
        ]);
      };
      var projectChildren = projectList.length ? projectList.map(projectLine) : [h('p', { key: 'pn', className: 'ds-soul-panel__hint ds-soul-small' }, tr('mode.none'))];
      // 会话用可搜索列表挑，不再让人手填 ID：标题、短 ID、时间都能当关键词。
      var modeOf = function (id) {
        var m = null;
        asArray(modes.sessions).forEach(function (x) { if (x && x.sessionId === id) m = x.mode; });
        return m;
      };
      var q = String(c.sessionQuery || '').trim().toLowerCase();
      var shownSessions = sessionRows.filter(function (sr) {
        if (!sr || typeof sr.sessionId !== 'string') return false;
        if (!q) return true;
        var hay = [sr.title || '', sr.sessionId, U.fmtTime(sr.updatedAt || sr.lastAt || '')].join(' ').toLowerCase();
        return hay.indexOf(q) !== -1;
      });
      var sessionChildren = shownSessions.length ? shownSessions.map(function (sr) {
        var on = c.session === sr.sessionId;
        var m = modeOf(sr.sessionId) || sr.mode || null;
        // M4：有标题就显示标题，取不到才回退成「会话 …8a9ca8」；时间紧跟其后。
        var nameLabel = sr.title || tr('mode.sessionFallback', { id: shortSession(sr.sessionId) });
        return h('button', {
          key: 'sm:' + sr.sessionId, type: 'button', role: 'radio', 'aria-checked': on ? 'true' : 'false',
          className: 'ds-soul-modes__item' + (on ? ' ds-soul-modes__item--on' : ''),
          title: sr.title ? sr.title + ' · ' + sr.sessionId : nameLabel + ' · ' + sr.sessionId,
          onClick: function () { if (c.onSessionChange) c.onSessionChange(sr.sessionId); }
        }, [
          h('span', { key: 'k', className: 'ds-soul-modes__name' }, nameLabel),
          h('span', { key: 'w', className: 'ds-soul-modes__when' }, relTime(tr, sr.updatedAt || sr.lastAt)),
          m ? h('span', { key: 'm', className: 'ds-soul-mode-badge' }, tr('mode.' + m)) : null
        ]);
      }) : [h('p', { key: 'sn', className: 'ds-soul-panel__hint ds-soul-small' }, tr(
        sessionRows.length ? 'mode.sessionNoMatch'
          : (allSessionRows.length ? 'mode.sessionScopeNone' : 'mode.sessionNone')
      ))];
      // 选中后才出现三个带框按钮：这是会改数据的动作，用描边按钮，不用文字链接。
      var outlineBtn = function (key, label, onClick) {
        return h('button', {
          key: key, type: 'button', className: 'ds-soul-btn ds-soul-btn--sm', disabled: !!c.busy || !c.session, onClick: onClick
        }, label);
      };
      return h('div', { key: props.key || 'modes', className: 'ds-soul-modes' }, [
        h('p', { key: 'note', className: 'ds-soul-panel__hint ds-soul-small' }, tr('mode.note')),
        h('h3', { key: 'ph', className: 'ds-soul-panel__title' }, tr('mode.project')),
        h('div', { key: 'pl', className: 'ds-soul-modes__list' }, projectChildren),
        h('h3', { key: 'sh', className: 'ds-soul-panel__title' }, tr('mode.session')),
        h('input', {
          key: 'sq', className: 'ds-soul-input ds-soul-modes__input', type: 'search', value: c.sessionQuery || '',
          placeholder: tr('mode.searchPlaceholder'), 'aria-label': tr('mode.searchPlaceholder'),
          onChange: function (e) { if (c.onSessionQueryChange) c.onSessionQueryChange(e.target.value); }
        }),
        sessionRows.length ? h('div', { key: 'si', className: 'ds-soul-modes__row' }, [
          h('span', { key: 'l', className: 'ds-soul-modes__name' }, c.session ? tr('mode.current', { id: shortSession(c.session) }) : tr('mode.sessionUnselected')),
          outlineBtn('sw', tr('mode.work'), function () { if (c.onSetSessionMode && c.session) c.onSetSessionMode(c.session, 'work'); }),
          outlineBtn('sr', tr('mode.role'), function () { if (c.onSetSessionMode && c.session) c.onSetSessionMode(c.session, 'role'); }),
          outlineBtn('sx', tr('mode.clear'), function () { if (c.onClearSessionMode && c.session) c.onClearSessionMode(c.session); })
        ]) : null,
        h('div', { key: 'sl', className: 'ds-soul-modes__list' }, sessionChildren)
      ]);
    }

    function SettingsPanel(props) {
      var c = props.c, tr = c.t, s = c.snap.stats, snap = c.snap;
      function kv(k, v, attrs) {
        return h('div', { key: 'kv:' + k, className: 'ds-soul-kv' }, [h('span', { key: 'k', className: 'ds-soul-kv__k' }, k), h('span', Object.assign({ key: 'v', className: 'ds-soul-kv__v' }, attrs || {}), v)]);
      }
      var rows = [];
      rows.push(kv(tr('settings.strictReview'), tr(s.strictReview ? 'meta.strictOn' : 'meta.strictOff')));
      if (s.capture) {
        var cap = s.capture;
        rows.push(kv(tr('settings.route'), (cap.provider || cap.model) ? tr('settings.routeValue', { provider: cap.provider || tr('misc.dash'), model: cap.model || tr('misc.dash') }) : tr('settings.routeNone')));
        rows.push(kv(tr('settings.configured'), cap.configured === true ? tr('settings.configuredYes') : (cap.configured === false ? tr('settings.configuredNo') : tr('settings.unknown'))));
        if (cap.reason) rows.push(kv(tr('settings.reason'), cap.reason));
      }
      rows.push(kv(tr('settings.dbPath'), s.dbPath || tr('misc.dash')));
      rows.push(kv(tr('settings.dbSize'), s.dbSizeBytes === null ? tr('stats.dbUnavailable') : U.fmtBytes(s.dbSizeBytes)));
      rows.push(kv(tr('settings.generatedAt'), U.fmtTime(s.generatedAt || snap.generatedAt)));
      rows.push(kv(tr('settings.auto'), tr('settings.autoValue')));
      // coexist hint: rendered only when the host snapshot carries a well-formed snap.coexist.
      var co = snap.coexist;
      if (co && typeof co === 'object') {
        var modeKey = co.mode === 'on' ? 'settings.coexistModeOn' : (co.mode === 'off' ? 'settings.coexistModeOff' : 'settings.coexistModeAuto');
        var effText = co.effective === 'compact' ? tr('settings.coexistCompact') : tr('settings.coexistStandard');
        rows.push(kv(tr('settings.coexistMode'), tr(modeKey) + ' \u00b7 ' + tr('settings.coexistEffective', { mode: effText }), { 'data-coexist-mode': co.mode, 'data-coexist-effective': co.effective, 'data-coexist-detected': co.detected === true ? '1' : '0' }));
      }
      var notes = [];
      if (co && co.mode === 'auto' && co.detected !== true) notes.push(h('div', { key: 'co', className: 'ds-soul-warnbox', role: 'status' }, tr('settings.coexistAutoUndetected')));
      if (s.strictReview) notes.push(h('p', { key: 'sh', className: 'ds-soul-panel__hint' }, tr('settings.strictHint')));
      if (!s.capture) notes.push(h('p', { key: 'nc', className: 'ds-soul-panel__hint' }, tr('settings.noCapture')));
      else if (s.capture.configured === false) notes.push(h('p', { key: 'cs', className: 'ds-soul-warnbox' }, tr('stats.captureMissingWarn')));
      if (s.dbSizeBytes === null) notes.push(h('p', { key: 'mem', className: 'ds-soul-panel__hint' }, tr('settings.inMemoryDb')));
      notes.push(h('p', { key: 'note', className: 'ds-soul-panel__hint' }, tr('settings.note')));
      return h('div', { key: props.key || 'settings', className: 'ds-soul-settings' },
        [StatsBar({ c: c, key: 'stats' }), h('div', { key: 'g', className: 'ds-soul-kv-grid' }, rows)].concat(notes));
    }

    /**
     * Category strip: the five creatable types plus 待确认/已拦截; 原话 moved to the header and
     * legacy types live behind 「更多 ▾」, so the strip never grows past one screen.
     * The active legacy tab is pulled back in: a hidden selection is worse than a long strip.
     */
    function Tabs(props) {
      var c = props.c, tr = c.t, tabs = props.tabs, activeTab = props.activeTab;
      var shown = [], more = [];
      tabs.forEach(function (t) {
        if (t.key === 'raw') return; /* 原话入口在头部 */
        // 「已拦截」不再占分类栏：它只在有条目时出现在「更多」里，计数为 0 时彻底不渲染。
        if (t.key === 'blocked') { if (t.count > 0) more.push(t); return; }
        if (U.isLegacyTab(t.key)) more.push(t); else shown.push(t);
      });
      tabs.forEach(function (t) { if (t.key === activeTab && shown.indexOf(t) === -1) shown.push(t); });
      var cat = function (t) {
        var active = activeTab === t.key;
        var attn = (t.key === 'pending' || t.key === 'blocked') && t.count > 0;
        var zero = !t.count;
        var label = tr(U.tabMeta(t.key).i18n);
        var title = tr('tabs.count', { tab: label, count: t.count });
        return h('button', {
          key: t.key, type: 'button', role: 'tab', 'aria-selected': active ? 'true' : 'false',
          title: title, 'aria-label': title,
          className: 'ds-soul-cat' + (active ? ' ds-soul-cat--on' : '') + (zero ? ' ds-soul-cat--zero' : '') + (attn ? ' ds-soul-cat--attn' : ''),
          onClick: function () { if (c.onTabClick) c.onTabClick(t.key); }
        }, [h('span', { key: 'l', className: 'ds-soul-cat__label' }, label), h('span', { key: 'n', className: 'ds-soul-cat__n' }, String(t.count))]);
      };
      var nav = h('nav', {
        key: 'tabs', className: 'ds-soul-cats', role: 'tablist', 'aria-label': tr('ui.tabsAria'),
        ref: props.catsRef, 'data-overflow': props.overflow ? '1' : '0', 'data-at-end': props.atEnd ? '1' : '0',
        onScroll: props.onScroll
      }, shown.map(cat));
      var moreOn = more.some(function (t) { return t.key === activeTab; });
      var blockedN = 0;
      more.forEach(function (t) { if (t.key === 'blocked') blockedN = Number(t.count) || 0; });
      var moreBtn = more.length ? h('div', { key: 'more', className: 'ds-soul-more' }, [
        h('button', {
          key: 'b', type: 'button', className: 'ds-soul-more__btn' + (moreOn ? ' ds-soul-more__btn--on' : ''),
          'aria-haspopup': 'menu', 'aria-expanded': c.moreOpen ? 'true' : 'false',
          title: tr('act.moreAria'), 'aria-label': tr('act.moreAria'),
          onClick: function () { if (c.onMoreToggle) c.onMoreToggle(!c.moreOpen); }
        }, [tr('act.more'),
          // 已拦截有条目时在这里点一个红点数字：条带里不再占位，但也不让它悄无声息。
          blockedN > 0 ? h('span', { key: 'n', className: 'ds-soul-more__badge' }, String(blockedN)) : null,
          h('span', { key: 'v', className: 'ds-soul-more__caret', 'aria-hidden': 'true' }, '\u25be')]),
        c.moreOpen ? h('div', { key: 'm', className: 'ds-soul-more__menu', role: 'menu' }, [
          h('div', { key: 'h', className: 'ds-soul-more__head' }, tr('tab.moreGroup'))
        ].concat(more.map(function (t) {
          return h('button', {
            key: 'i:' + t.key, type: 'button', role: 'menuitemradio', 'aria-checked': activeTab === t.key ? 'true' : 'false',
            className: 'ds-soul-more__item' + (activeTab === t.key ? ' ds-soul-more__item--on' : ''),
            onClick: function () { if (c.onTabClick) c.onTabClick(t.key); }
          }, [h('span', { key: 'l', className: 'ds-soul-more__label' }, tr(U.tabMeta(t.key).i18n)), h('span', { key: 'n', className: 'ds-soul-more__n' }, String(t.count))]);
        }))) : null
      ]) : null;
      return h('div', { key: props.key || 'tabsrow', className: 'ds-soul-catsrow' }, [nav, moreBtn]);
    }

    function Toolbar(props) {
      /* 范围筛选：多选，默认「全部范围」。全选/全不选等价于不筛；部分选中才显示「已选 N 项」。
       * 用 <details> 做下拉：不需要额外的开关状态，键盘和读屏都能直接操作里面的复选框。 */
      function ScopePicker(props) {
        var c = props.c, tr = c.t;
        // 全局范围永远在列表里（面板本身在全局层面），项目管理器里的项目作为其余选项。
        var all = U.deriveScopes(c.snap.items, null, c.snap.scopes || []);
        var sel = asArray(c.scopes).filter(function (s) { return all.indexOf(s) !== -1; });
        var isAll = sel.length === 0 || sel.length === all.length;
        var label = isAll ? tr('filter.scope.all') : tr('filter.scope.count', { n: sel.length });
        function toggle(s) {
          var next = isAll ? all.filter(function (x) { return x !== s; }) : (sel.indexOf(s) === -1 ? sel.concat([s]) : sel.filter(function (x) { return x !== s; }));
          if (c.onScopesChange) c.onScopesChange(next);
        }
        return h('details', { key: 'scope', className: 'ds-soul-scope' }, [
          h('summary', { key: 's', className: 'ds-soul-scope__btn', 'aria-label': tr('filter.scope'), title: tr('filter.scope') }, [
            h('span', { key: 'l' }, label),
            h('span', { key: 'c', className: 'ds-soul-scope__caret', 'aria-hidden': 'true' }, '▾')
          ]),
          h('div', { key: 'm', className: 'ds-soul-scope__menu' }, all.map(function (s) {
            return h('label', { key: s, className: 'ds-soul-scope__opt' }, [
              h('input', {
                key: 'i', type: 'checkbox', checked: isAll || sel.indexOf(s) !== -1,
                onChange: function () { toggle(s); }
              }),
              h('span', { key: 't' }, scopeOptionText(tr, s))
            ]);
          }))
        ]);
      }

      var c = props.c, tr = c.t, snap = c.snap, tab = c.tab;
      var isMem = U.MEMORY_TABS.indexOf(tab) !== -1;
      var showScope = isMem || tab === 'pending';
      var showStatus = isMem || tab === 'raw';
      var showKind = tab === 'pending';
      var fields = [];
      var hasText = !!(c.queryDraft || c.query);
      fields.push(h('form', { key: 'search', className: 'ds-soul-search', onSubmit: function (e) { if (e && e.preventDefault) e.preventDefault(); if (c.applySearch) c.applySearch(); } }, [
        h('input', {
          key: 'i', type: 'search', className: 'ds-soul-input ds-soul-input--search', value: c.queryDraft,
          placeholder: tr('filter.query.placeholder'), 'aria-label': tr('filter.query.aria'), title: tr('ui.searchHint'),
          onChange: function (e) { if (c.onQueryDraftChange) c.onQueryDraftChange(e.target.value); },
          onKeyDown: function (e) {
            if (!e || (e.key !== 'Escape' && e.key !== 'Esc')) return;
            if (typeof e.preventDefault === 'function') e.preventDefault();
            if (c.clearSearch) c.clearSearch();
          }
        }),
        hasText ? h('button', {
          key: 'clr', type: 'button', className: 'ds-soul-search__clear',
          'aria-label': tr('ui.searchClear'), title: tr('ui.searchClear'),
          onClick: c.clearSearch
        }, '\u00d7') : null
      ]));
      if (showScope) {
        fields.push(ScopePicker({ c: c, key: 'scope' }));
      }
      if (showStatus) {
        var statusOpts = tab === 'raw'
          ? [{ v: 'active', l: tr('filter.status.active') }, { v: 'archived', l: tr('filter.status.raw.archived') }, { v: 'all', l: tr('filter.status.all') }]
          : [{ v: 'active', l: tr('filter.status.active') }, { v: 'archived', l: tr('filter.status.archived') }, { v: 'stale', l: tr('filter.status.stale') }, { v: 'all', l: tr('filter.status.all') }];
        fields.push(h('select', {
          key: 'status', className: 'ds-soul-select', value: c.status, 'aria-label': tr('filter.status'), title: tr('filter.status'),
          onChange: function (e) { if (c.onStatusChange) c.onStatusChange(e.target.value); }
        }, statusOpts.map(function (o) { return h('option', { key: o.v, value: o.v }, o.l); })));
      }
      if (showKind) {
        var kindOpts = [{ v: 'all', l: tr('filter.kind.all') }].concat(U.MEMORY_TABS.map(function (k) { return { v: k, l: tr('kind.' + k) }; }));
        fields.push(h('select', {
          key: 'kind', className: 'ds-soul-select', value: c.kind, 'aria-label': tr('filter.kind'), title: tr('filter.kind'),
          onChange: function (e) { if (c.onKindChange) c.onKindChange(e.target.value); }
        }, kindOpts.map(function (o) { return h('option', { key: o.v, value: o.v }, o.l); })));
      }
      if (tab === 'pending') {
        var pvOpts = [{ v: 'pending', l: tr('pending.view.pending') }, { v: 'approved', l: tr('pending.view.approved') }, { v: 'rejected', l: tr('pending.view.rejected') }];
        var curPv = c.pendingView || 'pending';
        fields.push(h('select', {
          key: 'pview', className: 'ds-soul-select', value: curPv, 'aria-label': tr('pending.reviewView'), title: tr('pending.reviewView'),
          onChange: function (e) { if (c.onPendingViewChange) c.onPendingViewChange(e.target.value); }
        }, pvOpts.map(function (o) { return h('option', { key: o.v, value: o.v }, o.l); })));
      }
      // 排序只对记忆与原话两个标签有意义：待确认的先后本身就是「先来先审」。
      if (isMem || tab === 'raw') {
        var sortOpts = [{ v: 'updated', l: tr('sort.updated') }, { v: 'created', l: tr('sort.created') }];
        if (isMem) sortOpts.push({ v: 'importance', l: tr('sort.importance') });
        var curSort = c.sort || 'updated';
        fields.push(h('select', {
          key: 'sort', className: 'ds-soul-select', value: curSort, 'aria-label': tr('filter.sort'), title: tr('filter.sort'),
          onChange: function (e) { if (c.onSortChange) c.onSortChange(e.target.value); }
        }, sortOpts.map(function (o) { return h('option', { key: o.v, value: o.v }, o.l); })));
      }
      return h('div', { key: props.key || 'toolbar', className: 'ds-soul-filters' }, fields.concat([ResultLine({ c: c, key: 'result' })]));
    }

    function ResultLine(props) {
      var c = props.c, tr = c.t, snap = c.snap;
      var multi = snap.total > 0 && snap.pages > 1;
      var text = multi ? tr('result.line', { total: snap.total, page: snap.page, pages: snap.pages })
        : tr('ui.count', { n: snap.total > 0 ? snap.total : 0 });
      var pager = null;
      if (multi) {
        pager = h('span', { key: 'p', className: 'ds-soul-pager' }, [
          h('button', { key: 'prev', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm', disabled: !!c.busy || snap.page <= 1, 'aria-label': tr('page.prev'), title: tr('page.prev'), onClick: function () { if (c.onPage) c.onPage(snap.page - 1); } }, tr('act.prev')),
          h('button', { key: 'next', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm', disabled: !!c.busy || snap.page >= snap.pages || snap.pages <= 0, 'aria-label': tr('page.next'), title: tr('page.next'), onClick: function () { if (c.onPage) c.onPage(snap.page + 1); } }, tr('act.next'))
        ]);
      }
      return h('div', { key: props.key || 'resultline', className: 'ds-soul-resultline' }, [h('span', { key: 't' }, text), pager]);
    }

    function EmptyBox(props) {
      return h('div', { key: props.key || 'empty', className: 'ds-soul-empty' }, [
        props.title ? h('div', { key: 't', className: 'ds-soul-empty__title' }, props.title) : null,
        props.hint ? h('div', { key: 'h' }, props.hint) : null,
        props.action ? h('div', { key: 'a', className: 'ds-soul-empty__action' }, props.action) : null
      ]);
    }

    function badgeSpan(key, text, cls) { return h('span', { key: key, className: 'ds-soul-badge' + (cls ? ' ' + cls : '') }, text); }

    function metaItem(key, label, value) {
      return h('span', { key: key, className: 'ds-soul-meta__item' }, [label + ' ', h('b', { key: 'b' }, value)]);
    }

    /*
     * Meta lines read as "今天 20:39 / 昨天 20:39 / 3 天前", with the exact timestamp kept in
     * the title attribute. Beyond a week the plain date is more useful than "9 天前".
     */
    function relTime(tr, value) {
      if (value === null || value === undefined || value === '') return '';
      var d = new Date(value);
      if (isNaN(d.getTime())) return U.fmtTime(value, '');
      var now = new Date();
      var dayStart = function (x) { return new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime(); };
      var days = Math.round((dayStart(now) - dayStart(d)) / 86400000);
      var hm = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
      if (days === 0) return tr('time.today', { time: hm });
      if (days === 1) return tr('time.yesterday', { time: hm });
      if (days > 1 && days < 7) return tr('time.daysAgo', { n: days });
      return U.fmtTime(value, '');
    }

    function keysRow(keys) {
      var list = splitKeys(keys);
      if (!list.length) return null;
      return h('div', { key: 'keys', className: 'ds-soul-card__keys' }, list.map(function (k, i) {
        return h('span', { key: 'k' + i, className: 'ds-soul-badge' }, k);
      }));
    }

    function MemoryCard(props) {
      var c = props.c, tr = c.t, it = props.item;
      var top = [
        h('span', { key: 'id', className: 'ds-soul-card__id' }, '#' + it.id),
        badgeSpan('scope', scopeText(tr, it.scope), 'ds-soul-badge--scope')
      ];
      if (it.stale) top.push(badgeSpan('stale', tr('badge.stale'), 'ds-soul-badge--warn'));
      if (it.archived) top.push(badgeSpan('arch', tr('badge.archived'), ''));
      if (it.review === 'pending') top.push(badgeSpan('pend', tr('badge.pending'), 'ds-soul-badge--warn'));
      if (it.rejected === true) top.push(badgeSpan('rej', tr('badge.rejected'), 'ds-soul-badge--danger'));
      if (it.reason === 'sensitive_released') top.push(badgeSpan('sens', tr('badge.sensitive'), 'ds-soul-badge--danger'));
      if (it.dedupCandidateId) top.push(badgeSpan('dup', tr('badge.dup', { id: it.dedupCandidateId }), 'ds-soul-badge--warn'));
      top.push(h('span', { key: 'sp', className: 'ds-soul-card__spacer' }));
      // 星标既是状态也是入口：点它切换置顶（编辑对话框里的固定勾选仍然保留，但不是唯一入口）。
      var starProps = {
        key: 'pin',
        className: 'ds-soul-star' + (it.pinned ? ' ds-soul-star--on' : '') + (c.onPin ? ' ds-soul-star--act' : ''),
        'aria-label': (it.pinned ? tr('ui.pinOn') : tr('ui.pinOff')) + ' #' + it.id,
        title: it.pinned ? tr('act.unpin') : tr('act.pin'),
        'aria-pressed': it.pinned ? 'true' : 'false'
      };
      if (c.onPin) { starProps.type = 'button'; starProps.onClick = function () { c.onPin(it); }; }
      top.push(h(c.onPin ? 'button' : 'span', starProps, it.pinned ? '\u2605' : '\u2606'));

      // Empty fields are omitted instead of padding the line with dashes: a card should never
      // start with a bare "—" just because one column is missing.
      // 卡片上只留两件影响判断的事：多久没动、有多重要。来源/审核状态/版本/来源会话都进了「历史」。
      var metaBits = [];
      if (it.updated_at) metaBits.push(h('span', { key: 'updated', className: 'ds-soul-meta__item', title: U.fmtTime(it.updated_at, '') }, relTime(tr, it.updated_at)));
      if (it.importance && U.IMPORTANCE_KINDS.indexOf(it.kind) !== -1) metaBits.push(h('span', { key: 'imp', className: 'ds-soul-meta__item' }, tr('card.importanceValue', { value: it.importance })));
      var meta = [];
      metaBits.forEach(function (bit, i) {
        if (i) meta.push(h('span', { key: 'sep' + i, className: 'ds-soul-meta__sep', 'aria-hidden': 'true' }, '\u00b7'));
        meta.push(bit);
      });

      var dedupReason = it.reason === 'dedup_duplicate' || it.reason === 'dedup_correction';
      var reason = it.reason ? h('div', { key: 'reason', className: 'ds-soul-reason' + (it.reason === 'sensitive_released' ? ' ds-soul-reason--sensitive' : '') },
        dedupReason ? tr('pending.dedupWarn', { id: it.dedupCandidateId ? '#' + it.dedupCandidateId : tr('misc.dash') }) : tr('reason.prefix', { reason: reasonText(tr, it.reason) })) : null;
      var memText = it.content || '', memKey = 'mem:' + it.id;
      var memExpanded = c.isExpanded ? c.isExpanded(memKey) === true : false;
      // 超长正文与已归档卡片一定折叠；其余由面板量出来的行数决定（420px 下一行装不到二十个字，
      // 按字数猜会在窄宽度上漏掉「展开」）。测量在 Panel 里统一做，卡片本身不是组件、不能带 hooks。
      var memCandidate = needsClamp(memText) || it.archived === true;
      var memMeasured = !!(c.truncatedIds && c.truncatedIds[String(it.id)] === true);
      var memClamped = !memExpanded && (memCandidate || memMeasured);

      var actions = [
        h('button', {
          key: 'edit', type: 'button', className: 'ds-soul-act ds-soul-act--edit', disabled: !!c.busy,
          title: tr('act.edit'), 'aria-label': tr('act.edit') + ' #' + it.id,
          onClick: function () { if (c.onEditOpen) c.onEditOpen(it); }
        }, tr('act.edit')),
        it.source_session ? h('button', {
          key: 'raw', type: 'button', className: 'ds-soul-act ds-soul-act--edit', disabled: !!c.busy,
          title: tr('act.viewRaw'), 'aria-label': tr('act.viewRaw') + ' #' + it.id,
          onClick: function () { if (c.onViewRaw) c.onViewRaw(it); }
        }, tr('act.viewRaw')) : null,
        h('button', {
          key: 'arch', type: 'button', className: 'ds-soul-act ds-soul-act--edit', disabled: !!c.busy,
          title: it.archived === true ? tr('act.unarchive') : tr('act.archive'),
          'aria-label': (it.archived === true ? tr('act.unarchive') : tr('act.archive')) + ' #' + it.id,
          onClick: function () {
            if (it.archived === true) { if (c.onUnarchive) c.onUnarchive(it); return; }
            if (c.onArchive) c.onArchive(it);
          }
        }, it.archived === true ? tr('act.unarchive') : tr('act.archive')),
        h('button', {
          key: 'hist', type: 'button', className: 'ds-soul-act ds-soul-act--edit', disabled: !!c.busy,
          title: tr('act.history'), 'aria-label': tr('act.history') + ' #' + it.id,
          onClick: function () { if (c.onHistoryOpen) c.onHistoryOpen(it); }
        }, tr('act.history'))
      ].filter(Boolean);
      // 彻底删除只对已归档记忆开放：红字按钮 + 二次确认（确认框里还有勾选）。
      if (it.archived === true) actions.push(h('button', {
        key: 'purge', type: 'button', className: 'ds-soul-act ds-soul-act--danger', disabled: !!c.busy,
        title: tr('act.purge'), 'aria-label': tr('act.purge') + ' #' + it.id,
        onClick: function () { if (c.onPurge) c.onPurge(it); }
      }, tr('act.purge')));

      return h('article', { key: 'm' + it.id, className: 'ds-soul-card' + (it.archived === true ? ' ds-soul-card--archived' : '') }, [
        h('div', { key: 'top', className: 'ds-soul-card__top' }, top),
        h('p', { key: 'content', 'data-mem-id': String(it.id), className: 'ds-soul-card__content' + (memClamped ? ' ds-soul-card__content--clamped' : '') }, memText),
        // 收起时只在真被截断处给"展开"；展开后按钮一直在，否则收不回去。
        memExpanded || memClamped ? h('button', {
          key: 'more', type: 'button', className: 'ds-soul-expand', 'aria-expanded': memExpanded,
          onClick: function () { if (c.toggleExpand) c.toggleExpand(memKey); }
        }, memExpanded ? tr('act.collapse') : tr('act.expand')) : null,
        keysRow(it.keys),
        reason,
        meta.length ? h('div', { key: 'meta', className: 'ds-soul-meta' }, meta) : null,
        h('div', { key: 'actions', className: 'ds-soul-card__actions ds-soul-actions' }, actions)
      ]);
    }

    function PendingCard(props) {
      var c = props.c, tr = c.t, it = props.item, ro = props.readonly === true;
      var checked = !ro && asArray(c.selectedIds).indexOf(it.id) !== -1;
      /* 待确认卡：左上角一个勾选框（点卡片空白处也能切换选中），然后是时间、一句人话的原因、一个片段，
       * 再往下是批准 / 拒绝。点「批准 / 拒绝 / 历史」这类按钮不切换选中——由卡片的 onClick 判断点到的
       * 是不是可交互元素来区分。批量动作仍走顶栏，只作用于已勾选项。 */
      var content = typeof it.content === 'string' ? it.content : '';
      var long = needsClamp(content);
      var expKey = 'pend:' + it.id;
      var dedupReason = /^dedup/.test(String(it.reason || ''));
      var dupInfo = dedupReason || !!it.dedupCandidateId;
      var expanded = long && c.isExpanded ? c.isExpanded(expKey) === true : false;
      var chk = ro ? null : h('input', {
        key: 'chk', type: 'checkbox', className: 'ds-soul-wcard__chk',
        checked: checked, 'aria-label': tr('pending.selectItem', { id: it.id }),
        onChange: function () { if (c.toggleSelect) c.toggleSelect(it.id); },
        onClick: function (e) { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); }
      });
      var top = [
        chk,
        h('span', { key: 't', className: 'ds-soul-wcard__time' }, U.fmtTime(it.created_at)),
        ro
          ? badgeSpan('rv', reviewText(tr, it.review), it.review === 'rejected' ? 'ds-soul-badge--danger' : 'ds-soul-badge--success')
          : badgeSpan('pend', tr('badge.pending'), 'ds-soul-badge--warn')
      ];
      // 去重候选已由 dup 徽章说明过，这里不再重复同一件事
      if (it.reason && !dupInfo) top.push(badgeSpan('rsn', reasonText(tr, it.reason), 'ds-soul-badge--muted'));
      if (it.dedupCandidateId) top.push(badgeSpan('dup', tr('badge.dup', { id: it.dedupCandidateId }), 'ds-soul-badge--warn'));
      top.push(h('span', { key: 'sp', className: 'ds-soul-card__spacer' }));

      // 「历史」两个视图都要能用（旧面板里只读视图也有它），所以先从动作列表里拿出来
      var histBtn = h('button', {
        key: 'hist', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm ds-soul-btn--ghost', disabled: !!c.busy,
        title: tr('act.history'), 'aria-label': tr('act.history') + ' #' + it.id,
        onClick: function () { if (c.onHistoryOpen) c.onHistoryOpen(it); }
      }, tr('act.history'));
      var actions = ro ? [histBtn] : [
        h('button', {
          key: 'approve', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm ds-soul-btn--primary', disabled: !!c.busy,
          title: tr('act.approve'), 'aria-label': tr('act.approve') + ' #' + it.id,
          onClick: function () { if (c.onApprove) c.onApprove(it); }
        }, tr('act.approve')),
        h('button', {
          key: 'reject', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm ds-soul-btn--danger', disabled: !!c.busy,
          title: tr('act.reject'), 'aria-label': tr('act.reject') + ' #' + it.id,
          onClick: function () { if (c.onReject) c.onReject(it); }
        }, tr('act.reject')), histBtn
      ];

      // O2：待确认卡片显示来源——「来自：<会话标题 · 时间>」；来源是机器会话（无用户发言）的标「来自机器会话」。
      // 标题按 N2 规则取：优先宿主会话列表里的标题（c.snap.sessions），取不到回退「会话 …短ID」；时间用该会话的更新时间，缺失时用条目时间。
      var sourceLine = null;
      if (typeof it.source_session === 'string' && it.source_session !== '') {
        if (it.sourceMachine === true) sourceLine = tr('pending.fromMachine');
        else {
          var srcSid = it.source_session;
          var srcRows = asArray(c.snap && c.snap.sessions);
          var srcRow = null;
          for (var si = 0; si < srcRows.length; si++) { if (srcRows[si] && srcRows[si].sessionId === srcSid) { srcRow = srcRows[si]; break; } }
          var srcTitle = (srcRow && srcRow.title) || tr('mode.sessionFallback', { id: shortSession(srcSid) });
          var srcTime = relTime(tr, (srcRow && (srcRow.updatedAt || srcRow.lastAt)) || it.created_at || '');
          sourceLine = tr('pending.fromSource', { title: srcTitle, time: srcTime });
        }
      }
      var cardOnClick = ro ? undefined : function (e) {
        // 点卡片空白处切换选中；点在按钮 / 输入框 / 链接等可交互元素上则交给它们自己处理。
        var t = e && e.target;
        if (t && typeof t.closest === 'function' && t.closest('button,input,a,label,select,textarea')) return;
        if (c.toggleSelect) c.toggleSelect(it.id);
      };
      return h('article', { key: 'p' + it.id, className: 'ds-soul-wcard ds-soul-wcard--pending' + (checked ? ' ds-soul-wcard--checked' : ''), onClick: cardOnClick }, [
        h('div', { key: 'top', className: 'ds-soul-wcard__top' }, top),
        sourceLine ? h('p', { key: 'src', className: 'ds-soul-wcard__source ds-soul-small' }, sourceLine) : null,
        h('p', { key: 'content', className: 'ds-soul-wcard__snip' + (long && !expanded ? ' ds-soul-wcard__snip--clamped' : '') }, content),
        long ? h('button', {
          key: 'more', type: 'button', className: 'ds-soul-expand', 'aria-expanded': expanded,
          onClick: function (e) { if (e && typeof e.stopPropagation === 'function') e.stopPropagation(); if (c.toggleExpand) c.toggleExpand(expKey); }
        }, expanded ? tr('act.collapse') : tr('act.expand')) : null,
        actions.length ? h('div', { key: 'acts', className: 'ds-soul-wcard__acts' }, actions) : null
      ]);
    }

    function BlockedCard(props) {
      var c = props.c, tr = c.t, it = props.item;
      /* Only whitelisted, masked fields are ever read from a blocked entry: never
       * depend on (or accidentally render) any extra field a buggy host might send. */
      var rules = asArray(it.rules).filter(function (r) { return typeof r === 'string'; });
      /* 已拦截卡：时间、一句「为什么被挡」、一个打码片段，然后是 转为待确认 / 忽略。
       * 规则名收进原因位而不是单独一行：卡片里再也不出现「命中规则 / 掩码片段」这类小标题。 */
      var top = [
        h('span', { key: 't', className: 'ds-soul-wcard__time' }, U.fmtTime(it.at)),
        badgeSpan('blk', tr('badge.blocked'), 'ds-soul-badge--danger')
      ];
      if (rules.length) top.push(badgeSpan('rsn', rules.join('，'), 'ds-soul-badge--muted'));
      top.push(h('span', { key: 'sp', className: 'ds-soul-card__spacer' }));
      return h('article', { key: 'b' + (it.index !== undefined ? it.index : props.position), className: 'ds-soul-wcard ds-soul-wcard--blocked' }, [
        h('div', { key: 'top', className: 'ds-soul-wcard__top' }, top),
        h('p', { key: 'pv', className: 'ds-soul-wcard__snip' }, typeof it.preview === 'string' ? it.preview : ''),
        h('div', { key: 'acts', className: 'ds-soul-wcard__acts' }, [
          h('button', {
            key: 'rel', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm ds-soul-btn--outline', disabled: !!c.busy,
            title: tr('blocked.releaseHint'), 'aria-label': tr('act.release'),
            onClick: function () { if (c.onReleaseOpen) c.onReleaseOpen(it); }
          }, tr('act.release')),
          h('button', {
            key: 'dis', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm ds-soul-btn--neutral', disabled: !!c.busy,
            title: tr('blocked.dismissHint'), 'aria-label': tr('act.dismiss'),
            onClick: function () { if (c.onDismissBlocked) c.onDismissBlocked(it); }
          }, tr('act.dismiss'))
        ])
      ]);
    }

    function RawCard(props) {
      var c = props.c, tr = c.t, it = props.item;
      var rawText = typeof it.text === 'string' ? it.text : (typeof it.preview === 'string' ? it.preview : '');
      var rawKey = 'raw:' + it.id, rawLong = needsClamp(rawText);
      var rawExpanded = rawLong && c.isExpanded ? c.isExpanded(rawKey) === true : false;
      var top = [
        h('span', { key: 'id', className: 'ds-soul-card__id' }, '#' + U.dashNum(it.id)),
        badgeSpan('role', tr('raw.role') + ': ' + (it.role ? String(it.role) : tr('misc.dash')), 'ds-soul-badge--kind'),
        badgeSpan('msg', tr('raw.msgIndex', { index: U.dashNum(it.msg_index) }), ''),
        badgeSpan('sess', (it.session ? String(it.session) : tr('misc.dash')), 'ds-soul-mono'),
        it.deleted === true ? badgeSpan('del', tr('raw.deletedFlag'), 'ds-soul-badge--danger') : null,
        h('span', { key: 'sp', className: 'ds-soul-card__spacer' }),
        h('span', { key: 'up', className: 'ds-soul-card__id' }, U.fmtTime(it.updated_at))
      ];
      return h('article', { key: 'r' + it.id, className: 'ds-soul-card' + (it.deleted === true ? ' ds-soul-card--archived' : '') }, [
        h('div', { key: 'top', className: 'ds-soul-card__top' }, top),
        h('p', { key: 'content', className: 'ds-soul-card__content ds-soul-card__content--raw' + (rawLong && !rawExpanded ? ' ds-soul-card__content--clamped' : '') }, rawText),
        rawLong ? h('button', {
          key: 'more', type: 'button', className: 'ds-soul-expand', 'aria-expanded': rawExpanded,
          onClick: function () { if (c.toggleExpand) c.toggleExpand(rawKey); }
        }, rawExpanded ? tr('act.collapse') : tr('act.expand')) : null
      ]);
    }

    function RawSessions(props) {
      var c = props.c, tr = c.t, sessions = asArray(c.snap.sessions);
      var children = [h('span', { key: 'l', className: 'ds-soul-muted ds-soul-small' }, tr('raw.sessions'))];
      children.push(h('button', {
        key: 'all', type: 'button', className: 'ds-soul-session-chip' + (c.session === null ? ' ds-soul-session-chip--active' : ''),
        'aria-pressed': c.session === null ? 'true' : 'false', title: tr('raw.allSessions'),
        onClick: function () { if (c.onSessionChange) c.onSessionChange(null); }
      }, tr('raw.allSessions')));
      sessions.forEach(function (s, i) {
        var active = c.session === s.sessionId;
        var label = tr('raw.sessionLabel', { id: s.sessionId, messages: U.dashNum(s.messages), deleted: U.dashNum(s.deleted) });
        children.push(h('button', {
          key: 's' + i, type: 'button', className: 'ds-soul-session-chip' + (active ? ' ds-soul-session-chip--active' : ''),
          title: label, 'aria-label': label, 'aria-pressed': active ? 'true' : 'false',
          onClick: function () { if (c.onSessionChange) c.onSessionChange(s.sessionId); }
        }, [
          h('span', { key: 'id', className: 'ds-soul-session-chip__id' }, String(s.sessionId)),
          h('span', { key: 'n', className: 'ds-soul-session-chip__n' }, U.dashNum(s.messages) + ' / ' + U.dashNum(s.deleted))
        ]));
      });
      return h('div', { className: 'ds-soul-sessionbar' }, children);
    }

    function RulesPanel(props) {
      var c = props.c, tr = c.t, snap = c.snap;
      var statsRules = asArray(snap.stats.rules);
      var fromItems = [];
      asArray(snap.items).forEach(function (it) {
        asArray(it && it.rules).forEach(function (r) {
          if (typeof r === 'string' && statsRules.indexOf(r) === -1 && fromItems.indexOf(r) === -1) fromItems.push(r);
        });
      });
      var list = statsRules.length ? statsRules : fromItems;
      var hint = statsRules.length ? tr('blocked.rulesKnown') : (fromItems.length ? tr('blocked.rulesFromItems') : tr('blocked.rulesEmpty'));
      return h('div', { className: 'ds-soul-panel' }, [
        h('div', { key: 't', className: 'ds-soul-panel__title' }, tr('blocked.rulesTitle')),
        h('p', { key: 'x', className: 'ds-soul-panel__hint' }, tr('blocked.explain')),
        list.length ? h('div', { key: 'chips', className: 'ds-soul-chips' }, list.map(function (r, i) { return h('span', { key: 'r' + i, className: 'ds-soul-badge' }, r); })) : null,
        h('p', { key: 'h', className: 'ds-soul-panel__hint ds-soul-small' }, hint)
      ]);
    }

    function BulkBar(props) {
      var c = props.c, tr = c.t, ids = asArray(c.selectedIds);
      // 批量动作留在一行里，不单独撑一块面板；窄卡上没有勾选框，选全页靠这里。
      return h('div', { className: 'ds-soul-toolbar ds-soul-actions' }, [
        h('span', { key: 'sel', className: 'ds-soul-small ds-soul-muted' }, tr('pending.selected', { n: ids.length })),
        h('button', { key: 'all', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm', disabled: !!c.busy || props.total <= 0, title: tr('act.selectAll'), 'aria-label': tr('act.selectAll'), onClick: c.selectAll }, tr('act.selectAll')),
        h('button', { key: 'clr', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm ds-soul-btn--ghost', disabled: !!c.busy || ids.length === 0, title: tr('act.clearSelection'), 'aria-label': tr('act.clearSelection'), onClick: c.clearSelection }, tr('act.clearSelection')),
        h('button', { key: 'ap', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm ds-soul-btn--primary', disabled: !!c.busy || ids.length === 0, title: tr('act.approveMany'), 'aria-label': tr('act.approveMany'), onClick: c.bulkApprove }, tr('act.approveMany')),
        h('button', { key: 'rj', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm ds-soul-btn--danger', disabled: !!c.busy || ids.length === 0, title: tr('act.rejectMany'), 'aria-label': tr('act.rejectMany'), onClick: c.bulkReject }, tr('act.rejectMany'))
      ]);
    }

    function TabBody(props) {
      var c = props.c, tr = c.t, snap = c.snap;
      var tab = U.effectiveTab(U.visibleTabs(snap.tabs), c.tab);
      var items = asArray(snap.items);
      var filtered = !!c.query;
      var scoped = !!(c.scopes && c.scopes.length);
      if (U.MEMORY_TABS.indexOf(tab) !== -1) filtered = filtered || scoped || c.status !== 'active';
      if (tab === 'pending') filtered = filtered || scoped || c.kind !== 'all';
      if (tab === 'pending') filtered = filtered || (c.pendingView && c.pendingView !== 'pending') || false;
      if (tab === 'raw') filtered = filtered || c.session !== null || c.status !== 'active';

      if (tab === 'blocked') {
        // 规则名现在长在卡片上，这里不再另起一块「已拦截清单」
        var out = [];
        if (!items.length) out.push(h('div', { key: 'empty' }, EmptyBox({ title: filtered ? tr('state.emptyFiltered') : tr('state.emptyBlocked') })));
        else out.push(h('div', { key: 'list', className: 'ds-soul-list' }, items.map(function (it, i) { return BlockedCard({ c: c, item: it, position: i }); })));
        return out;
      }

      if (tab === 'raw') {
        return [
          // 原话是「从记忆走出去看原文」的地方，顶部留一条回记忆列表的路。
          h('div', { key: 'back', className: 'ds-soul-rawbar' }, h('button', {
            key: 'b', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm', onClick: function () { if (c.onRawClose) c.onRawClose(); }
          }, tr('raw.backToMemories'))),
          h('div', { key: 'sum', className: 'ds-soul-panel__hint ds-soul-small' }, tr('raw.summary', { sessions: U.dashNum(snap.raw.sessions), active: U.dashNum(snap.raw.activeMessages), deleted: U.dashNum(snap.raw.deletedMessages) })),
          (snap.raw.machineSessions > 0 || snap.raw.machineMessages > 0)
            ? h('div', { key: 'machine', className: 'ds-soul-panel__hint ds-soul-small' }, tr('raw.machineNote', { sessions: U.dashNum(snap.raw.machineSessions), messages: U.dashNum(snap.raw.machineMessages) }))
            : null,
          h('div', { key: 'sess' }, RawSessions({ c: c })),
          items.length
            ? h('div', { key: 'list', className: 'ds-soul-list' }, items.map(function (it) { return RawCard({ c: c, item: it }); }))
            : h('div', { key: 'empty' }, EmptyBox({ title: filtered ? tr('state.emptyRawFiltered') : tr('state.emptyRaw') }))
        ];
      }

      if (tab === 'pending') {
        var pv = c.pendingView || 'pending', readOnly = pv !== 'pending';
        var kids = readOnly
          ? [h('div', { key: 'pv', className: 'ds-soul-panel__hint ds-soul-small' }, tr('pending.processedHint'))]
          : [h('p', { key: 'intro', className: 'ds-soul-panel__hint ds-soul-small' }, tr('pending.intro')), h('div', { key: 'bulk' }, BulkBar({ c: c, total: items.length }))];
        if (!items.length) kids.push(h('div', { key: 'empty' }, EmptyBox({ title: filtered && !readOnly ? tr('state.emptyFiltered') : (readOnly ? tr(pv === 'approved' ? 'pending.emptyApproved' : 'pending.emptyRejected') : tr('state.emptyPending')) })));
        else kids.push(h('div', { key: 'list', className: 'ds-soul-list' }, items.map(function (it) { return PendingCard({ c: c, item: it, readonly: readOnly }); })));
        return kids;
      }

      // 视图筛选在客户端按行上的 mode 过滤；服务端标签/计数不受影响（同一页数据里再筛一层）。
      var view = c.viewFilter || 'all';
      if (view !== 'all') {
        items = items.filter(function (it) { return (it.mode || 'work') === view; });
        filtered = true;
      }
      if (!items.length) {
        var emptyTitle = view !== 'all' ? tr('state.emptyView', { view: viewLabel(tr, view) }) : (filtered ? tr('state.emptyFiltered') : tr('state.empty'));
        return EmptyBox({
          title: emptyTitle,
          hint: filtered ? null : tr('state.emptyHint'),
          action: filtered ? null : h('button', { key: 'add', type: 'button', className: 'ds-soul-btn ds-soul-btn--primary', disabled: !!c.busy, onClick: c.onAddOpen }, tr('act.add'))
        });
      }
      return h('div', { key: 'list', className: 'ds-soul-list' }, items.map(function (it) { return MemoryCard({ c: c, item: it }); }));
    }

    /**
     * 诊断信息折叠区：只读事实（版本、注入开关、数据文件、捕获路由、严格审核）+ 两个无害动作。
     * 与「维护」分开，危险动作不在这一区出现。
     */
    /** G6：「下次提炼」文案——排期缺失/关闭/未排期分别给一句，正常时给本地时间。 */
    function nextExtractText(tr, schedule) {
      if (!schedule || typeof schedule !== 'object') return tr('diag.nextNone');
      if (schedule.mode === 'off') return tr('diag.nextOff');
      if (!schedule.nextRunAt) return tr('diag.nextUnset');
      var d = new Date(schedule.nextRunAt);
      if (!isFinite(d.getTime())) return tr('diag.nextUnset');
      var p2 = function (n) { return (n < 10 ? '0' : '') + n; };
      return d.getFullYear() + '-' + p2(d.getMonth() + 1) + '-' + p2(d.getDate()) + ' ' + p2(d.getHours()) + ':' + p2(d.getMinutes());
    }

    // I2/I3：上次批次的成败与今日字符量。J4：两行常显——没跑过批次就显示 0，不整行隐藏，
    // 否则「诊断里看不到用量」会被误读成功能缺失。缺字段一律按 0 处理。
    function usageTexts(tr, usage) {
      var u = usage && typeof usage === 'object' ? usage : {};
      var n = function (v) { return v === null || v === undefined || isNaN(Number(v)) ? 0 : Number(v); };
      var wan = (n(u.todayChars) / 10000).toFixed(1);
      return [
        { key: 'lastBatch', text: tr('diag.lastBatchValue').replace('{ok}', String(n(u.lastOk))).replace('{fail}', String(n(u.lastFail))) },
        { key: 'todayChars', text: tr('diag.todayCharsValue').replace('{n}', wan) }
      ];
    }

    function DiagnosticsPanel(props) {
      var c = props.c, tr = c.t, snap = c.snap, s = snap.stats;
      function kv(k, v, attrs) {
        return h('div', { key: 'kv:' + k, className: 'ds-soul-kv' }, [h('span', { key: 'k', className: 'ds-soul-kv__k' }, k), h('span', Object.assign({ key: 'v', className: 'ds-soul-kv__v' }, attrs || {}), v)]);
      }
      // 诊断只回答六个问题：审核严格不严格、多久刷一次、库多大、什么时候刷的、界面什么语言、
      // 配置文件在哪。其余事实（版本、注入方式、路由）属于宿主日志的事，不在这里重复。
      var cfgPath = s.configPath || snap.configPath || '~/.dsh/profiles/desktop/cordis.patch.yml';
      var rows = [
        kv(tr('settings.strictReview'), tr(s.strictReview ? 'meta.strictOn' : 'meta.strictOff')),
        kv(tr('settings.auto'), tr('settings.autoValue')),
        kv(tr('settings.dbSize'), s.dbSizeBytes === null ? tr('stats.dbUnavailable') : U.fmtBytes(s.dbSizeBytes)),
        kv(tr('settings.generatedAt'), U.fmtTime(s.generatedAt || snap.generatedAt)),
        // G6：下次提炼时间（每天一次；排期来自服务端 snapshot.schedule）。
        kv(tr('diag.nextExtract'), nextExtractText(tr, snap.schedule)),
        // I2/I3：上次提炼成功/失败数、今日提炼字符量（服务端 snapshot.usage）。
        usageTexts(tr, snap.usage).map(function (row) { return kv(tr('diag.' + row.key), row.text); }),
        // L1：提炼就绪不只是一颗灰点，未就绪要说清是哪一种未就绪。
        (function () { var st = U.extractStatus(tr, snap.extract); return kv(tr('diag.extractStatus'), st.text); })(),
        kv(tr('diag.lang'), c.lang === 'en' ? 'English' : '\u4e2d\u6587')
      ];
      var actions = [
        h('button', { key: 'lg', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm ds-soul-btn--ghost', title: tr('lang.switchTitle'), 'aria-label': tr('lang.switchTitle'), onClick: c.toggleLang }, tr('lang.switch'))
      ];
      // 宿主没有「打开配置文件」的能力，就不假装能打开：把路径摆出来，给一个复制按钮。
      var pathRow = h('div', { key: 'cfg', className: 'ds-soul-kv' }, [
        h('span', { key: 'k', className: 'ds-soul-kv__k' }, tr('diag.configFile')),
        h('span', { key: 'v', className: 'ds-soul-kv__v ds-soul-mono', title: cfgPath }, cfgPath),
        h('button', {
          key: 'cp', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm ds-soul-btn--ghost',
          title: tr('diag.copyPath'), 'aria-label': tr('diag.copyPath'),
          onClick: function () { if (c.copyPath) c.copyPath(cfgPath); }
        }, tr('diag.copyPath'))
      ]);
      // O3：角色分布异常警告——库里有原话却一条 user 都没有，说明用户发言可能没被认成 'user'，
      // 会被当成机器会话而不参与提炼（正常宿主下 user 发言的 role 就是 'user'）。
      var rr = snap.rawRoles && typeof snap.rawRoles === 'object' ? snap.rawRoles : null;
      var roleWarn = rr && rr.user === 0 && (rr.assistant + rr.other) > 0
        ? h('p', { key: 'roleWarn', className: 'ds-soul-panel__hint ds-soul-role-warn', role: 'alert' }, tr('diag.roleWarn', { total: rr.assistant + rr.other }))
        : null;
      return h('div', { key: props.key || 'diag', className: 'ds-soul-diag' }, [
        StatsBar({ c: c, key: 'stats' }),
        h('div', { key: 'g', className: 'ds-soul-kv-grid' }, rows.concat([pathRow])),
        h('div', { key: 'a', className: 'ds-soul-maint__row' }, actions),
        roleWarn,
        s.dbSizeBytes === null ? h('p', { key: 'mem', className: 'ds-soul-panel__hint' }, tr('settings.inMemoryDb')) : null,
        s.capture ? null : h('p', { key: 'nc', className: 'ds-soul-panel__hint' }, tr('settings.noCapture')),
        s.strictReview ? h('p', { key: 'sh', className: 'ds-soul-panel__hint' }, tr('settings.strictHint')) : null
      ]);
    }

    function FooterPanel(props) {
      var c = props.c, tr = c.t, snap = c.snap, busy = c.busy, s = snap.stats || {};
      var raw = snap.raw;
      var activeSession = null;
      asArray(snap.sessions).forEach(function (s) { if (s.sessionId === c.session) activeSession = s; });
      var sessN = activeSession ? activeSession.messages : 0;

      function group(key, head, hint, row, extra) {
        var kids = [h('div', { key: 'h', className: 'ds-soul-maint__head' }, head)];
        if (hint) kids.push(h('p', { key: 'p', className: 'ds-soul-maint__hint' }, hint));
        kids.push(h('div', { key: 'r', className: 'ds-soul-maint__row' }, row));
        asArray(extra).forEach(function (x, i) { if (x) kids.push(h('p', { key: 'x' + i, className: 'ds-soul-maint__hint ds-soul-small' }, x)); });
        return h('div', { key: key, className: 'ds-soul-maint__group' }, kids);
      }
      function btn(key, label, onClick, o) {
        o = o || {};
        return h('button', {
          key: key, type: 'button', className: 'ds-soul-btn' + (o.cls ? ' ' + o.cls : ''), onClick: onClick,
          disabled: !!o.disabled, title: o.title || label, 'aria-label': o.title || label
        }, label);
      }

      var exportRow = [
        h('label', { key: 'chk', className: 'ds-soul-check' }, [
          h('input', { key: 'i', type: 'checkbox', checked: c.exportSensitive === true, onChange: function (e) { if (c.onExportSensitiveChange) c.onExportSensitiveChange(!!e.target.checked); } }),
          h('span', { key: 's' }, tr('footer.includeSensitive'))
        ]),
        btn('goe', busy === 'export' ? tr('act.exporting') : tr('act.export'), c.onExportClick, { cls: 'ds-soul-btn--primary', disabled: !!busy })
      ];

      var importRow = [
        h('input', { key: 'file', id: 'ds-soul-import-file', className: 'ds-soul-hidden-file', type: 'file', accept: '.json,application/json', onChange: c.onImportFile, tabIndex: -1, 'aria-hidden': 'true' }),
        // Keyboard-reachable wrapper: the hidden file input itself is not focusable, so a real
        // button proxies the click (Enter/Space work natively on <button>).
        h('button', {
          key: 'pick', type: 'button', className: 'ds-soul-btn', disabled: !!busy,
          title: tr('act.importPick'), 'aria-label': tr('act.importPick'),
          onClick: function () { if (c.onImportPick) c.onImportPick(); }
        }, tr('act.importPick')),
        btn('goi', busy === 'import' ? tr('act.importing') : tr('act.importText'), c.onImportClick, { disabled: !!busy })
      ];
      var importExtra = [
        h('div', { key: 'ta', className: 'ds-soul-form__field' }, [
          h('label', { key: 'l', htmlFor: 'ds-soul-import-text', className: 'ds-soul-form__label' }, tr('footer.importTitle')),
          h('textarea', {
            key: 't', id: 'ds-soul-import-text', className: 'ds-soul-textarea', rows: 4, value: c.importText, spellCheck: false,
            'aria-label': tr('footer.importTitle'), onChange: function (e) { if (c.onImportTextChange) c.onImportTextChange(e.target.value); }
          }),

        ])
      ];

      // 过期与衰减：两个动作都只做标记/归档，不动正文，所以放在维护区而不是危险区。
      var decayRow = [
        btn('mk', tr('act.markStale'), c.onMarkStale, { disabled: !!busy }),
        btn('ar', tr('act.archiveStale'), c.onArchiveStale, { disabled: !!busy || (s.stale || 0) === 0 })
      ];
      // 原话：只保留「同步删除」这一个会碰数据的动作，说明控制在两行以内、不出现实现用语。
      var rawRow = [btn('sync', tr('act.syncDeletedRaw'), c.onSyncDeletedRaw, { disabled: !!busy })];
      var rawExtra = [tr('raw.groupHint')];
      // G6：提炼默认每天一次；「立即提炼」跑一轮后的每日计时会重置。
      var extractRow = [
        btn('ex', busy === 'extractNow' ? tr('act.extracting') : tr('act.extractNow'), c.onExtractNow, { disabled: !!busy })
      ];
      // L2：提炼模型可选——「跟随宿主默认」或宿主模型列表里的任一条；来源只读展示，选择写入 profile。
      var modelOptions = [{ key: 'dflt', value: '', label: tr('maint.llmFollow') }];
      var modelsInfo = c.models || null;
      if (modelsInfo && modelsInfo.status === 'ready') {
        (modelsInfo.groups || []).forEach(function (g, gi) {
          (g.models || []).forEach(function (m, mi) {
            modelOptions.push({ key: 'm' + gi + '_' + mi, value: String(g.provider) + '|' + String(m.id), label: String(m.name) + '（' + String(g.name) + '）' });
          });
        });
      }
      var currentModel = c.extractLlm && c.extractLlm.provider && c.extractLlm.model ? String(c.extractLlm.provider) + '|' + String(c.extractLlm.model) : '';
      var modelSelect = h('select', {
        key: 'sel', id: 'ds-soul-extract-model', className: 'ds-soul-select', value: currentModel,
        'aria-label': tr('maint.llmTitle'),
        onChange: function (e) { if (c.onExtractModelChange) c.onExtractModelChange(e.target.value); }
      }, modelOptions.map(function (o) { return h('option', { key: o.key, value: o.value }, o.label); }));
      var rt = c.routeTest;
      var routeLine = rt && rt.status === 'loading' ? tr('maint.llmTesting')
        : (rt && rt.status === 'done'
          ? (rt.state === 'usable'
            ? tr('maint.llmOk', { model: rt.model || currentModel || tr('maint.llmFollow'), ms: rt.ms || 0 })
            : rt.state === 'truncated'
              ? tr('maint.llmTruncated', { model: rt.model || '' })
              : tr('maint.llmFail', { message: rt.message || '' }))
          : '');
      var extractExtra = [
        h('div', { key: 'lm', className: 'ds-soul-form__field' }, [
          h('label', { key: 'l', htmlFor: 'ds-soul-extract-model', className: 'ds-soul-form__label' }, tr('maint.llmTitle')),
          modelSelect,
          h('p', { key: 'src', className: 'ds-soul-panel__hint' }, modelsInfo && modelsInfo.status === 'error'
            ? tr('maint.llmError', { message: String(modelsInfo.error || '').slice(0, 120) })
            : tr('maint.llmSource', { source: (modelsInfo && modelsInfo.source) || 'modelController.catalog()' }))
        ]),
        h('div', { key: 'rt', className: 'ds-soul-maint__row' }, [
          h('button', {
            key: 't', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm',
            disabled: !!busy || (c.routeTest && c.routeTest.status === 'loading'),
            onClick: function () { if (c.onTestRoute) c.onTestRoute(); }
          }, tr('maint.llmTest')),
          routeLine ? h('span', { key: 'r', className: 'ds-soul-panel__hint' }, routeLine) : null
        ])
      ];
      // 危险操作：全部红描边按钮，点下去还要再过一次确认框。
      var dangerRow = [
        btn('all', tr('act.clearRawAll'), c.onClearRawAll, { cls: 'ds-soul-btn--danger', disabled: !!busy || raw.activeMessages === 0 }),
        btn('sess', tr('act.clearRawSession'), c.onClearRawSession, { cls: 'ds-soul-btn--danger', disabled: !!busy || !c.session || sessN === 0 }),
        btn('purge', tr('act.purgeDeletedRaw'), c.onPurgeDeletedRaw, { cls: 'ds-soul-btn--danger', disabled: !!busy || raw.deletedMessages === 0 })
      ];

      var groups = [
        // 备份：导出（含脱敏勾选）与导入放在同一组，导入仍可用「选择文件」或粘贴文本
        group('backup', tr('footer.backupGroup'), tr('footer.backupNote'), exportRow.concat(importRow), importExtra),
        group('decay', tr('footer.decayGroup'), tr('footer.decayNote'), decayRow),
        group('extract', tr('footer.extractGroup'), tr('footer.extractNote'), extractRow, extractExtra),
        group('raw', tr('footer.rawGroup'), null, rawRow, rawExtra),
        group('danger', tr('footer.dangerTitle'), tr('footer.dangerNote'), dangerRow)
      ];
      // N5：横幅「有危险操作进行中」只允许【清空类操作】触发；提炼等普通操作只体现在各自按钮上。
      if (CLEAR_ACTIONS.indexOf(busy) !== -1) groups.push(h('p', { key: 'busy', className: 'ds-soul-inline-warn', role: 'status', 'aria-live': 'polite' }, tr('footer.busyLock')));
      return h('div', { key: props.key || 'footer', className: 'ds-soul-maint' }, groups);
    }

    /* --------------------------------------------------------------- View */

    function View(props) {
      var c = props, tr = c.t, snap = c.snap;
      // 旧类型的分类只在库里仍有对应活跃行时出现；数量为 0 时隐藏，但不删除数据。
      var tabs = U.visibleTabs(snap ? snap.tabs : U.normalizeTabs(null, {}, {}));
      var children = [];
      children.push(h('div', { key: 'shell', className: 'ds-soul-shell' }, [
        Header({ c: c }),
        c.error ? h('div', { key: 'errbanner', className: 'ds-soul-shell__banner' }, ErrorBanner({ c: c })) : null,
        ViewBar({ c: c }),
        h('div', { key: 'tabs', className: 'ds-soul-catsbar' + (c.catsOverflow && !c.catsAtEnd ? ' ds-soul-catsbar--fade' : '') }, Tabs({ c: c, tabs: tabs, activeTab: U.effectiveTab(tabs, c.tab), catsRef: c.catsRef, overflow: c.catsOverflow, atEnd: c.catsAtEnd, onScroll: c.onCatsScroll, moreOpen: c.moreOpen, onMoreToggle: c.onMoreToggle }))
      ]));

      if (!snap) {
        children.push(h('div', { key: 'body', className: 'ds-soul-shell__body' }, [
          c.error ? h('div', { key: 'empty', className: 'ds-soul-state' }, [
            h('div', { key: 't', className: 'ds-soul-state__title' }, tr('state.errorTitle')),
            h('p', { key: 'x', className: 'ds-soul-state__hint' }, U.describeError(c.error, tr)),
            h('button', { key: 'b', type: 'button', className: 'ds-soul-btn ds-soul-btn--primary', onClick: c.onRefresh, disabled: !!c.busy }, tr('state.retry'))
          ]) : h('div', { key: 'sk', className: 'ds-soul-skeleton', role: 'status', 'aria-busy': 'true', 'aria-label': tr('aria.loading') }, [
            h('div', { key: 'l', className: 'ds-soul-loading-line' }, [h('span', { key: 'sp', className: 'ds-soul-spinner', 'aria-hidden': 'true' }), tr('state.loading')]),
            h('div', { key: 'r1', className: 'ds-soul-skeleton__row' }),
            h('div', { key: 'r2', className: 'ds-soul-skeleton__row' }),
            h('div', { key: 'r3', className: 'ds-soul-skeleton__row' })
          ])
        ]));
      } else {
        children.push(h('div', { key: 'body', className: 'ds-soul-shell__body' + (c.stale ? ' ds-soul-stale' : '') }, [
          Toolbar({ c: c }),
          c.failure ? h('div', { key: 'failure', className: 'ds-soul-failure-banner', role: 'alert' }, [
            h('span', { key: 'x', className: 'ds-soul-failure-banner__text' }, tr('failure.text', { action: actionText(tr, c.failure.action), reason: c.failure.message || '' })),
            h('button', { key: 'r', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm', disabled: !!c.busy, onClick: function () { if (c.onRetryFailure) c.onRetryFailure(); } }, tr('failure.retry')),
            h('button', { key: 'd', type: 'button', className: 'ds-soul-btn ds-soul-btn--sm', disabled: !!c.busy, onClick: function () { if (c.dismissFailure) c.dismissFailure(); } }, tr('failure.dismiss'))
          ]) : null,
          TabBody({ c: c })
        ]));
      }

      if (snap) {
        // Everything destructive or rarely used lives in folds at the bottom, so the list
        // keeps the whole first screen — the mock's whole point.
        children.push(h('div', { key: 'folds', className: 'ds-soul-folds' }, [
          fold('session', tr('fold.session'), [ModePanel({ c: c })], { open: c.modesOpen === true, onToggle: c.onModesToggle, bodyId: 'ds-soul-fold-session' }),
          fold('maint', tr('fold.maint'), [FooterPanel({ c: c })], { bodyId: 'ds-soul-fold-maint', meta: tr('fold.dangerMeta'), danger: true }),
          // 诊断信息放在最后：它是只读事实，不需要在列表下面抢位置。
          fold('diag', tr('fold.diag'), [DiagnosticsPanel({ c: c })], { bodyId: 'ds-soul-fold-diag' })
        ]));
      }

      if (c.modal) children.push(h('div', { key: 'modal' }, ModalHost({ c: c })));
      children.push(h('div', { key: 'toasts' }, ToastHost({ c: c })));
      return h('div', { className: 'ds-soul-root', ref: c.rootRef }, children);
    }

    /** One collapsed row at the bottom of the panel. */
    function fold(key, label, body, opts) {
      opts = opts || {};
      var attrs = { key: 'fold:' + key, className: 'ds-soul-fold' + (opts.danger ? ' ds-soul-fold--danger' : '') };
      if (opts.open !== undefined) attrs.open = opts.open === true;
      if (opts.onToggle) attrs.onToggle = function (e) { opts.onToggle(!!(e && e.target && e.target.open)); };
      var summaryAttrs = { key: 's', className: 'ds-soul-fold__head' };
      if (opts.bodyId) summaryAttrs['aria-controls'] = opts.bodyId;
      // 折叠区标题用内联样式：宿主对 summary 的 font/color 规则与插件同特异性却后注入，
      // CSS 里即使加 !important 也可能被宿主的 !important 压过，内联样式优先级最高且不受注入顺序影响。
      var head = [h('span', { key: 't', className: 'ds-soul-fold__title', style: { fontSize: '13px', fontWeight: 400, color: 'var(--ds-text-2)' } }, label)];
      if (opts.meta) head.push(h('span', { key: 'meta', className: 'ds-soul-fold__meta' }, opts.meta));
      return h('details', attrs, [
        h('summary', summaryAttrs, head),
        h('div', { key: 'b', className: 'ds-soul-fold__body', id: opts.bodyId }, body)
      ]);
    }

    /* --------------------------------------------------------------- Panel */

    function Panel() {
      var s0 = React.useState(function () { return readLang(w, i18n); }); var lang = s0[0], setLang = s0[1];
      var s1 = React.useState(U.MEMORY_KINDS[0]); var tab = s1[0], setTabState = s1[1];
      var s2 = React.useState(null); var snap = s2[0], setSnap = s2[1];
      var s3 = React.useState(true); var loading = s3[0], setLoading = s3[1];
      var s4 = React.useState(false); var refreshing = s4[0], setRefreshing = s4[1];
      var s5 = React.useState(null); var error = s5[0], setError = s5[1];
      var s6 = React.useState(false); var stale = s6[0], setStale = s6[1];
      var s7 = React.useState(null); var busy = s7[0], setBusy = s7[1];
      var s8 = React.useState(null); var modal = s8[0], setModal = s8[1];
      var s9 = React.useState([]); var toasts = s9[0], setToasts = s9[1];
      var s10 = React.useState(''); var queryDraft = s10[0], setQueryDraft = s10[1];
      var s11 = React.useState(''); var query = s11[0], setQuery = s11[1];
      // 范围是多选：空数组 = 全部范围（默认），与服务端「不传 scope 即全部」一致。
      var s12 = React.useState([]); var scopes = s12[0], setScopes = s12[1];
      var scope = scopes.length === 1 ? scopes[0] : 'all';
      var s13 = React.useState('active'); var status = s13[0], setStatus = s13[1];
      var s14 = React.useState('all'); var kind = s14[0], setKind = s14[1];
      var s15 = React.useState(null); var session = s15[0], setSession = s15[1];
      var s16 = React.useState(1); var page = s16[0], setPage = s16[1];
      var s17 = React.useState([]); var selectedIds = s17[0], setSelectedIds = s17[1];
      var s18 = React.useState(false); var exportSensitive = s18[0], setExportSensitive = s18[1];
      var s19 = React.useState(''); var importText = s19[0], setImportText = s19[1];
      var s20 = React.useState('pending'); var pendingView = s20[0], setPendingView = s20[1];
      var s21 = React.useState({}); var expandedMap = s21[0], setExpandedMap = s21[1];
      var s22 = React.useState(null); var failure = s22[0], setFailure = s22[1];
      var s23 = React.useState(''); var sessionQuery = s23[0], setSessionQuery = s23[1];
      var s24 = React.useState(false); var modesOpen = s24[0], setModesOpen = s24[1];
      var s25 = React.useState(false); var catsOverflow = s25[0], setCatsOverflow = s25[1];
      var s26 = React.useState(true); var catsAtEnd = s26[0], setCatsAtEnd = s26[1];
      var s27 = React.useState('all'); var viewFilter = s27[0], setViewFilter = s27[1];
      var sSort = React.useState('updated'); var sort = sSort[0], setSort = sSort[1];
      var sMore = React.useState(false); var moreOpen = sMore[0], setMoreOpen = sMore[1];
      // L1/L2：提炼状态来自快照（snap.extract），模型列表与线路测试是独立请求。
      var sModels = React.useState(null); var models = sModels[0], setModels = sModels[1];
      var sRoute = React.useState(null); var routeTest = sRoute[0], setRouteTest = sRoute[1];
      var rootRef = React.useRef(null);
      var sTrunc = React.useState({}); var truncatedIds = sTrunc[0], setTruncatedIds = sTrunc[1];
      var modalRef = React.useRef(null);
      var prevFocusRef = React.useRef(null);
      var toastMeta = React.useRef({});
      var catsRef = React.useRef(null);
      var searchTimerRef = React.useRef(null);

      var tr = i18n.makeTranslator(lang);
      var trRef = React.useRef(tr); trRef.current = tr;

      var latest = React.useRef({});
      latest.current = {
        lang: lang, tab: tab, queryDraft: queryDraft, query: query, scope: scope, scopes: scopes, snapScopes: (snap && snap.scopes) || [], status: status, kind: kind, session: session,
        page: page, sort: sort,
        snap: snap, busy: busy, modal: modal, selectedIds: selectedIds, exportSensitive: exportSensitive,
        importText: importText, toasts: toasts, pendingView: pendingView, failure: failure
      };
      var reqSeq = React.useRef(0);
      var toastSeq = React.useRef(0);
      var toastTimers = React.useRef([]);

      function dropToast(id) {
        var meta = toastMeta.current[id];
        if (meta && meta.timer) { try { if (typeof w.clearTimeout === 'function') w.clearTimeout(meta.timer); } catch (e) { /* ignore */ } }
        delete toastMeta.current[id];
        setToasts(function (list) { return list.filter(function (t) { return t.id !== id; }); });
      }
      function pushToast(tone, text, action) {
        if (!text) return;
        var id = ++toastSeq.current;
        var entry0 = { id: id, tone: tone, text: String(text) };
        if (action) entry0.action = action;
        setToasts(function (list) { return list.concat([entry0]).slice(-8); });
        // Error toasts never auto-dismiss (they stay until the user closes them);
        // other tones auto-dismiss after TOAST_MS and pause while hovered.
        if (tone === 'error') return;
        var entry = { id: id, remaining: TOAST_MS, startedAt: 0, timer: null, paused: false };
        toastMeta.current[id] = entry;
        try {
          if (typeof w.setTimeout === 'function') {
            entry.startedAt = Date.now();
            entry.timer = w.setTimeout(function () { dropToast(id); }, TOAST_MS);
          }
        } catch (e) { /* ignore */ }
      }
      function pauseToast(id) {
        var e = toastMeta.current[id];
        if (!e || e.paused || !e.timer) return;
        try { if (typeof w.clearTimeout === 'function') w.clearTimeout(e.timer); } catch (err) { /* ignore */ }
        e.timer = null; e.paused = true;
        e.remaining = Math.max(1500, e.remaining - (Date.now() - e.startedAt));
      }
      function resumeToast(id) {
        var e = toastMeta.current[id];
        if (!e || !e.paused) return;
        e.paused = false; e.startedAt = Date.now();
        try {
          if (typeof w.setTimeout === 'function') e.timer = w.setTimeout(function () { dropToast(id); }, e.remaining);
        } catch (err) { /* ignore */ }
      }
      function dismissToast(id) { dropToast(id); }

      /* ------------------------------------------------------------- load */

      var refresh = React.useCallback(function refresh(opts) {
        opts = opts || {};
        var seq = ++reqSeq.current;
        if (!opts.silent) setRefreshing(true);
        var params = buildParams(latest.current, U);
        return api.getPanel(params).then(function (env) {
          if (seq !== reqSeq.current) return env;
          if (env && env.ok === true) {
            var ns = U.normalizeSnapshot(env.data || env);
            setSnap(ns); applyDefaultTab(ns); setError(null); setStale(false);
            setSelectedIds(function (ids) {
              return ids.filter(function (id) { return ns.items.some(function (it) { return it.id === id; }); });
            });
          } else {
            setError(env && typeof env === 'object' ? env : { ok: false, error: 'unknown', message: '' });
            setStale(true);
          }
          setLoading(false); setRefreshing(false);
          return env;
        });
      }, []);

      React.useEffect(function () {
        try { if (styles.ensureStyles) styles.ensureStyles(); } catch (e) { /* ignore */ }
      }, []);

      // L2：模型列表在首个快照到达后再拉（保持首屏只发一个请求）。
      React.useEffect(function () {
        if (snap && !models) loadModels();
      }, [snap]);

      // 卡片正文是否真的超过三行：量 scrollHeight 而不是数字数。line-clamp 下 scrollHeight 仍是全文高度。
      React.useEffect(function () {
        var measure = function () {
          var root = rootRef.current;
          if (!root || typeof root.querySelectorAll !== 'function') return;
          var nodes = root.querySelectorAll('[data-mem-id]');
          var next = {};
          for (var i = 0; i < nodes.length; i++) {
            var el = nodes[i];
            if (!el || typeof el.getAttribute !== 'function') continue;
            var id = el.getAttribute('data-mem-id');
            if (id === null || id === '') continue;
            var cs = w && typeof w.getComputedStyle === 'function' ? w.getComputedStyle(el) : null;
            var lh = cs ? parseFloat(cs.lineHeight) : NaN;
            if (!isFinite(lh) || lh <= 0) lh = 22;
            if (el.scrollHeight > lh * 3 + 1) next[id] = true;
          }
          setTruncatedIds(next);
        };
        measure();
        if (!w || typeof w.addEventListener !== 'function') return;
        w.addEventListener('resize', measure);
        return function () { w.removeEventListener('resize', measure); };
      }, [snap]);

      // 默认选中第一个计数大于 0 的分类：首屏落在空分类上等于把面板空着给人看。
      // 只在第一次拿到快照时决定一次，之后的光与筛选不再抢用户的选择。
      var autoTabRef = React.useRef(false);
      React.useEffect(function () {
        refresh({});
      }, [tab, query, scope, status, kind, session, page, sort]);

      React.useEffect(function () {
        if (typeof w.setInterval !== 'function') return undefined;
        var id = w.setInterval(function () {
          var cur = latest.current;
          if (cur.busy || cur.modal) return;
          try { if (typeof document !== 'undefined' && document && document.hidden) return; } catch (e) { /* ignore */ }
          refresh({ silent: true });
        }, POLL_MS);
        return function () {
          try { if (typeof w.clearInterval === 'function') w.clearInterval(id); } catch (e) { /* ignore */ }
        };
      }, []);

      React.useEffect(function () {
        return function () {
          Object.keys(toastMeta.current).forEach(function (id) {
            var e = toastMeta.current[id];
            if (e && e.timer) { try { if (typeof w.clearTimeout === 'function') w.clearTimeout(e.timer); } catch (err) { /* ignore */ } }
          });
          toastMeta.current = {};
        };
      }, []);

      /* ------------------------------------------------------------ outcome */

      function handleOutcome(action, r) {
        var out = outcomeFor(action, r, trRef.current, U);
        if (out.toastKey) pushToast(out.tone || 'success', trRef.current(out.toastKey, out.toastParams));
        if (out.extraToast && out.extraToast.key) pushToast('warn', trRef.current(out.extraToast.key, out.extraToast.params));
        if (out.report) setModal({ type: 'report', report: out.report });
      }

      /* 「查看」跳转：按视图描述切换分类或状态筛选。 */
      function applyNoticeView(view) {
        if (!view) return;
        if (view.tab) { setTabState(view.tab); setPage(1); setStatus('active'); setKind('all'); }
        if (view.status) { setStatus(view.status); setPage(1); }
      }
      function pushMoveToast(action, item) {
        var n = moveNotice(trRef.current, action, { kind: item && item.kind });
        if (!n) return;
        pushToast('success', n.text, { label: trRef.current(n.label || 'act.view'), view: n.view });
      }
      function onToastAction(t) {
        var view = t && t.action && t.action.view;
        if (t && t.id !== undefined) dropToast(t.id);
        applyNoticeView(view);
      }

      /* Runs one whitelisted action through DS.api.act; guards against re-entry. */
      function perform(action, params, opts) {
        opts = opts || {};
        if (latest.current.busy) { pushToast('warn', trRef.current('toast.busy')); return Promise.resolve(null); }
        setBusy(action); latest.current.busy = action;
        return api.act(action, params).then(function (r) {
          setBusy(null); latest.current.busy = null;
          if (!r || r.ok !== true) {
            if (opts.onFail && opts.onFail(r)) return r;
            var errText = U.describeError(r, trRef.current);
            // Persistent error toast + a top-of-list failure banner that can retry the same action.
            pushToast('error', errText);
            setFailure({ action: action, params: params, opts: opts, message: errText, label: opts.label || '' });
            // Single-item approve/reject (and any caller opting in) also opens a report dialog with reason + next step.
            if (typeof opts.report === 'function') {
              setModal({ type: 'report', report: opts.report(r, errText) });
            }
            return r;
          }
          setFailure(null);
          if (opts.refresh !== false) refresh({ silent: true });
          if (opts.onSuccess) opts.onSuccess(r);
          if (opts.outcome !== false) handleOutcome(action, r);
          return r;
        });
      }

      /** Report object for a failed action: what failed, why, and what to do next. */
      function failReport(action, target) {
        return function (r, errText) {
          var t = trRef.current;
          var nextKey = action === 'approve' ? 'report.fail.nextApprove' : (action === 'reject' ? 'report.fail.nextReject' : 'report.fail.nextGeneric');
          return {
            title: t('report.fail.title', { action: actionText(t, action) }),
            rows: [
              { label: t('report.fail.action'), value: actionText(t, action) },
              { label: t('report.fail.target'), value: target || t('misc.dash') },
              { label: t('report.fail.reason'), value: errText || (r && r.message) || t('misc.dash') }
            ],
            notes: [t(nextKey)], notesTitle: t('report.fail.next'), noteKeys: []
          };
        };
      }

      function onRetryFailure() {
        var f = latest.current.failure;
        if (!f || latest.current.busy) return;
        if (f.action === 'export') { doExport(f.params && f.params.includeSensitive === true); return; }
        perform(f.action, f.params, f.opts || {});
      }
      function dismissFailure() { setFailure(null); }
      function toggleExpand(key) {
        setExpandedMap(function (map) { var next = Object.assign({}, map || {}); if (next[key]) delete next[key]; else next[key] = true; return next; });
      }
      function isExpanded(key) { return !!(expandedMap && expandedMap[key]); }
      function onPendingViewChange(v) {
        var next = v === 'approved' || v === 'rejected' ? v : 'pending';
        setPendingView(next); setPage(1); setSelectedIds([]);
      }

      /* --------------------------------------------------------- UI events */

      function toggleLang() {
        var nextLang = latest.current.lang === 'zh' ? 'en' : 'zh';
        writeLang(w, nextLang); setLang(nextLang);
      }

      // 宿主没有打开配置文件的 API，能做的就是别让人去翻路径：复制走剪贴板，成功后给一句提示。
      function copyPath(path) {
        var nav = w.navigator, done = function (ok) {
          pushToast(ok ? 'ok' : 'warn', trRef.current(ok ? 'toast.copiedPath' : 'toast.copyFailed'));
        };
        if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
          nav.clipboard.writeText(path).then(function () { done(true); }, function () { done(false); });
          return;
        }
        done(false);
      }

      function onRefresh() { refresh({}); }

      function onTabClick(next) {
        if (latest.current.busy) { pushToast('warn', trRef.current('toast.busy')); return; }
        setMoreOpen(false);
        if (next === latest.current.tab) return;
        setTabState(next); setQuery(''); setQueryDraft(''); setScopes([]); setKind('all'); setSession(null); setPage(1); setStatus('active'); setSelectedIds([]);
        setPendingView('pending');
      }

      function onQueryDraftChange(v) { setQueryDraft(String(v === undefined || v === null ? '' : v)); }
      function applySearch() {
        var q = String(latest.current.queryDraft || '').trim();
        if (q === latest.current.query) { refresh({}); return; }
        setPage(1); setQuery(q);
      }
      function clearSearch() {
        setQueryDraft('');
        if (latest.current.query !== '') { setPage(1); setQuery(''); }
      }

      /* Typing searches after a pause instead of on every keystroke: 300ms is long enough
       * that a normal word never fires a request, and short enough to feel immediate.
       * Enter applies at once (applySearch), Esc clears (clearSearch). */
      React.useEffect(function () {
        var draft = String(queryDraft || '').trim();
        if (draft === query) return undefined;
        var timers = w && typeof w.setTimeout === 'function' ? w : null;
        if (!timers) { setPage(1); setQuery(draft); return undefined; }
        try { if (searchTimerRef.current) timers.clearTimeout(searchTimerRef.current); } catch (e0) { /* ignore */ }
        searchTimerRef.current = timers.setTimeout(function () {
          searchTimerRef.current = null;
          setPage(1);
          setQuery(draft);
        }, SEARCH_DEBOUNCE_MS);
        return function () {
          try { if (searchTimerRef.current) { timers.clearTimeout(searchTimerRef.current); searchTimerRef.current = null; } } catch (e1) { /* ignore */ }
        };
      }, [queryDraft, query]);

      /* The category strip scrolls at narrow widths; the fade only makes sense while there
       * is more to see, so measuring overflow and the scroll end position is part of state. */
      function measureCats() {
        var el = catsRef.current;
        if (!el || typeof el.scrollWidth !== 'number') return;
        var overflow = el.scrollWidth > el.clientWidth + 1;
        var atEnd = el.scrollLeft + el.clientWidth >= el.scrollWidth - 2;
        setCatsOverflow(overflow);
        setCatsAtEnd(overflow ? atEnd : true);
      }
      React.useEffect(function () {
        measureCats();
        // Layout is not final on the first effect pass: web fonts land later and change the
        // strip's scrollWidth. Re-measure once the frame settles and once the fonts are ready,
        // so the fade cannot be decided on a pre-font measurement.
        try { if (typeof w.requestAnimationFrame === 'function') w.requestAnimationFrame(function () { measureCats(); }); } catch (e0) { /* ignore */ }
        try {
          if (w.document && w.document.fonts && w.document.fonts.ready && typeof w.document.fonts.ready.then === 'function') {
            w.document.fonts.ready.then(function () { measureCats(); });
          }
        } catch (e1) { /* ignore */ }
        if (!w || typeof w.addEventListener !== 'function') return undefined;
        var onResize = function () { measureCats(); };
        try { w.addEventListener('resize', onResize); } catch (e) { /* ignore */ }
        return function () { try { w.removeEventListener('resize', onResize); } catch (e2) { /* ignore */ } };
      }, [tab, snap]);

      function onCatsScroll() { measureCats(); }
      // 「更多 ▾」只在打开时监听：点外面或按 Esc 就收起，菜单不能一直挂在屏幕上。
      React.useEffect(function () {
        if (!moreOpen) return undefined;
        var onDoc = function (e) {
          var t = e && e.target;
          var box = t && typeof t.closest === 'function' ? t.closest('.ds-soul-more') : null;
          if (!box) setMoreOpen(false);
        };
        var onKey = function (e) { if (e && (e.key === 'Escape' || e.key === 'Esc')) setMoreOpen(false); };
        try { document.addEventListener('mousedown', onDoc); document.addEventListener('keydown', onKey); } catch (err) { /* ignore */ }
        return function () {
          try { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onKey); } catch (e2) { /* ignore */ }
        };
      }, [moreOpen]);
      function onMoreToggle(open) { setMoreOpen(open === true); }
      // 头部「原话」入口：和点分类一样先把筛选清干净，再落到原话页。
      function onRawOpen() {
        if (latest.current.busy) { pushToast('warn', trRef.current('toast.busy')); return; }
        setMoreOpen(false);
        onTabClick('raw');
      }
      function onModesToggle(open) { setModesOpen(open === true); }
      // 原话页顶部「返回记忆」：回到第一个可见的记忆分类。
      function onRawClose() {
        var list = U.visibleTabs(latest.current.snap ? latest.current.snap.tabs : []);
        var first = null;
        list.forEach(function (t) { if (!first && U.MEMORY_TABS.indexOf(t.key) !== -1) first = t.key; });
        onTabClick(first || U.MEMORY_KINDS[0]);
      }
      function onModesOpen() {
        setModesOpen(true);
        try {
          var el = typeof document !== 'undefined' && document && typeof document.getElementById === 'function' ? document.getElementById('ds-soul-fold-session') : null;
          if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' });
        } catch (e) { /* ignore */ }
      }
      // 视图筛选纯客户端：不改服务端筛选语义，也不清空已选条目以外的状态。
      function onViewChange(v) { setViewFilter(v === 'work' || v === 'role' ? v : 'all'); }
      // 首个快照里当前分类为空时，跳到第一个有内容的分类（一次性，用户点过就不再干预）。
      function applyDefaultTab(nextSnap) {
        if (!nextSnap || autoTabRef.current) return;
        autoTabRef.current = true;
        var tabs = Array.isArray(nextSnap.tabs) ? nextSnap.tabs : [];
        var cur = null;
        tabs.forEach(function (t) { if (t && t.key === latest.current.tab) cur = t; });
        if (cur && cur.count > 0) return;
        // 「第一个计数大于 0 的类型」：按条带顺序取，旧类型与原话不参与（它们不算类型页）。
        var pick = null;
        tabs.forEach(function (t) {
          if (pick || !t || t.count <= 0) return;
          if (U.isLegacyTab(t.key) || t.key === 'raw') return;
          pick = t.key;
        });
        if (pick && pick !== latest.current.tab) { setTabState(pick); setPage(1); }
      }
      function onScopesChange(next) {
        // 全选等价于「全部范围」：一个都不勾时也落回全部，避免出现「什么都没选却筛空」的状态。
        var all = U.deriveScopes([], null, (snap && snap.scopes) || []).length;
        setScopes(next.length === all ? [] : next);
        setPage(1);
      }
      function onSortChange(v) { setSort(v === 'created' || v === 'importance' ? v : 'updated'); setPage(1); }
      function onStatusChange(v) { setStatus(v); setPage(1); }
      function onKindChange(v) { setKind(v); setPage(1); }
      function onSessionChange(v) { setSession(v); setPage(1); }
      function onPage(n) {
        var ns = latest.current.snap;
        if (!ns) return;
        var p = Math.max(1, Math.min(n, Math.max(1, ns.pages)));
        setPage(p);
      }

      /* --------------------------------------------------------- confirm */

      function openConfirm(cfg) {
        if (latest.current.busy) { pushToast('warn', trRef.current('toast.busy')); return; }
        setModal({ type: 'confirm', cfg: cfg, checked: false });
      }
      function closeModal() {
        if (latest.current.busy) return;
        var cur = latest.current.modal;
        // A confirm opened on top of another modal (e.g. restore-version over history) can
        // hand control back to its parent modal on cancel/Esc/backdrop.
        if (cur && cur.type === 'confirm' && cur.cfg && typeof cur.cfg.onCancel === 'function') {
          var back = cur.cfg.onCancel();
          setModal(back === undefined ? null : back);
          return;
        }
        setModal(null);
      }

      /* P1-7: modal focus management — focus the first control (or dialog) on open, trap Tab,
       * close on Esc (unless busy), and restore focus to the trigger when closed. */
      React.useEffect(function () {
        if (modal) {
          try {
            if (!prevFocusRef.current && typeof document !== 'undefined' && document && document.activeElement && document.activeElement !== document.body) {
              prevFocusRef.current = document.activeElement;
            }
          } catch (e) { /* ignore */ }
          try {
            var el = modalRef.current;
            if (el && typeof el.querySelectorAll === 'function') {
              var target = null;
              if (typeof el.querySelector === 'function') {
                target = el.querySelector('[data-autofocus="1"]') || el.querySelector('input:not([disabled]):not([type="hidden"]), textarea:not([disabled]), select:not([disabled])') || el.querySelector('button:not([disabled])');
              }
              if ((!target || target.disabled) && typeof el.focus === 'function') target = el;
              if (target && typeof target.focus === 'function') target.focus();
            }
          } catch (e2) { /* ignore */ }
        } else if (prevFocusRef.current) {
          try {
            var p = prevFocusRef.current;
            prevFocusRef.current = null;
            if (p && typeof p.focus === 'function') p.focus();
          } catch (e3) { prevFocusRef.current = null; }
        }
      }, [modal]);

      function modalFocusables(el) {
        var nodes = [];
        if (!el || typeof el.querySelectorAll !== 'function') return nodes;
        var all = el.querySelectorAll('button, [href], input:not([type="hidden"]), select, textarea, [tabindex]:not([tabindex="-1"])');
        for (var i = 0; i < all.length; i++) {
          var n = all[i];
          if (!n || n.disabled) continue;
          if (n.getAttribute && (n.getAttribute('aria-hidden') === 'true' || n.getAttribute('disabled') !== null)) continue;
          if (typeof n.tabIndex === 'number' && n.tabIndex < 0) continue;
          nodes.push(n);
        }
        return nodes;
      }
      function onModalKeyDown(e) {
        if (!e) return;
        var key = e.key;
        if (key === 'Escape' || key === 'Esc') {
          if (latest.current.busy) return;
          if (typeof e.preventDefault === 'function') e.preventDefault();
          if (typeof e.stopPropagation === 'function') e.stopPropagation();
          closeModal();
          return;
        }
        if (key !== 'Tab') return;
        var el = modalRef.current;
        if (!el) return;
        var nodes = modalFocusables(el);
        var doc = typeof document !== 'undefined' ? document : null;
        var active = doc ? doc.activeElement : null;
        if (!nodes.length) {
          if (typeof e.preventDefault === 'function') e.preventDefault();
          if (typeof el.focus === 'function') el.focus();
          return;
        }
        var first = nodes[0], last = nodes[nodes.length - 1];
        var inside = active && nodes.indexOf(active) !== -1;
        if (e.shiftKey) {
          if (!inside || active === first) { if (typeof e.preventDefault === 'function') e.preventDefault(); last.focus(); }
        } else if (!inside || active === last) {
          if (typeof e.preventDefault === 'function') e.preventDefault(); first.focus();
        }
      }
      function onBackdropClick(e) {
        if (!e) return;
        if (e.target !== e.currentTarget) return;
        if (latest.current.busy) return;
        closeModal();
      }
      function toggleModalCheck() {
        setModal(function (m) { return m ? Object.assign({}, m, { checked: m.checked !== true }) : m; });
      }
      function confirmOk() {
        var m = latest.current.modal;
        if (!m || m.type !== 'confirm' || !m.cfg) return;
        if (latest.current.busy) { pushToast('warn', trRef.current('toast.busy')); return; }
        if (m.cfg.checkLabel && m.checked !== true) return;
        var fn = m.cfg.onOk;
        setModal(null);
        if (typeof fn === 'function') fn();
      }
      function setModalError(text) {
        setModal(function (m) { return m ? Object.assign({}, m, { error: text || '' }) : m; });
      }
      function setFormField(field, value) {
        setModal(function (m) {
          if (!m || (m.type !== 'edit' && m.type !== 'add' && m.type !== 'release')) return m;
          var patch = {}; patch[field] = value;
          return Object.assign({}, m, { form: Object.assign({}, m.form, patch), error: '' });
        });
      }

      /* ------------------------------------------------------------ edit */

      function onEditOpen(item) {
        if (latest.current.busy) { pushToast('warn', trRef.current('toast.busy')); return; }
        if (item.archived === true) return;
        setModal({ type: 'edit', id: item.id, kind: item.kind, scope: item.scope, memory: item, expectedVersion: item.version, error: '', form: formFromMemory(item) });
      }

      function finishEdit() {
        setBusy(null); latest.current.busy = null;
        setModal(null);
        pushToast('success', trRef.current('toast.updated'));
        refresh({ silent: true });
      }

      function onSaveEdit() {
        var m = latest.current.modal;
        if (!m || m.type !== 'edit') return;
        if (latest.current.busy) { pushToast('warn', trRef.current('toast.busy')); return; }
        var f = m.form, orig = m.memory || {};
        var fKind = f.kind === undefined || f.kind === null ? m.kind : f.kind;
        var err = validateMemoryForm(f, fKind, trRef.current);
        if (err) { setModalError(err); return; }
        var patch = {};
        // D2：类型可改；只在真的换了类型时才把 kind 放进 patch（旧类型行不改类型也能只改内容）。
        if (fKind !== m.kind) patch.kind = fKind;
        // D1：范围可改，预选值来自行本身；只有变了才提交。
        var fScope = String(f.scope === undefined || f.scope === null ? m.scope : f.scope);
        if (fScope !== String(m.scope)) patch.scope = fScope;
        if (fKind === 'summary' && fScope === 'global') { setModalError(trRef.current('form.summaryGlobalBlocked')); return; }
        if (f.content !== orig.content) patch.content = f.content;
        if (Number(f.importance) !== Number(orig.importance)) patch.importance = Number(f.importance);
        if (fKind === 'lore' || m.kind === 'lore') { if (String(f.keys || '') !== String(orig.keys || '')) patch.keys = String(f.keys || ''); }
        var vf = String(f.valid_from || '').trim() === '' ? null : String(f.valid_from).trim();
        var of = orig.valid_from === undefined || orig.valid_from === null || orig.valid_from === '' ? null : String(orig.valid_from);
        if (vf !== of) patch.valid_from = vf;
        var vt = String(f.valid_to || '').trim() === '' ? null : String(f.valid_to).trim();
        var ot = orig.valid_to === undefined || orig.valid_to === null || orig.valid_to === '' ? null : String(orig.valid_to);
        if (vt !== ot) patch.valid_to = vt;
        // G4：界面不再提供「附加此数据」输入框；只有表单里真的带 data 字段时才比较（否则会把已有 data 清空）。
        if (f.data !== undefined) {
          var newDataText = String(f.data || '').trim();
          var newData = newDataText === '' ? {} : JSON.parse(newDataText);
          var oldData = orig.data && typeof orig.data === 'object' && !Array.isArray(orig.data) ? orig.data : {};
          if (JSON.stringify(newData) !== JSON.stringify(oldData)) patch.data = newData;
        }
        var pinChanged = (f.pinned === true) !== (orig.pinned === true);
        if (!Object.keys(patch).length && !pinChanged) { setModalError(trRef.current('form.noChanges')); return; }

        var id = m.id, expectedVersion = m.expectedVersion;
        var jc = trRef.current;
        setBusy('saveEdit'); latest.current.busy = 'saveEdit';

        var chain = Object.keys(patch).length
          ? api.act('update', { id: id, expectedVersion: expectedVersion, patch: patch })
          : Promise.resolve({ ok: true });

        chain.then(function (r) {
          if (!r || r.ok !== true) {
            if (r && r.error === 'version_conflict') {
              return api.getPanel({ id: id }).then(function (d) {
                if (d && d.ok === true && d.data && d.data.memory) {
                  var mem = d.data.memory;
                  setModal(function (mm) {
                    if (!mm || mm.type !== 'edit') return mm;
                    // P1-1: keep the user's form input untouched; the freshly loaded row is
                    // offered separately as "latest" and only adopted on explicit request.
                    return Object.assign({}, mm, {
                      latest: mem, conflict: true, error: trRef.current('form.edit.conflict', { version: mem.version })
                    });
                  });
                  refresh({ silent: true });
                } else {
                  setModalError(U.describeError(r, trRef.current));
                }
              });
            }
            if (r && r.error === 'sensitive') {
              // P1-3: the edited content now trips a sensitive rule. Rewording or archiving and
              // re-adding through the new-memory confirmation flow is the correct next step; a
              // plain retry of this edit form can never succeed.
              setModalError(trRef.current('form.edit.sensitive'));
              return null;
            }
            setModalError(U.describeError(r, jc));
            return null;
          }
          var updatedVersion = r.version;
          if (updatedVersion === undefined || updatedVersion === null) updatedVersion = expectedVersion + 1;
          if (pinChanged) {
            return api.act('pin', { id: id, pinned: f.pinned === true }).then(function (r2) {
              if (!r2 || r2.ok !== true) {
                // P1-2: the content update already committed; remember its new version so a retry
                // of the save (or of the pin) no longer trips a spurious version conflict.
                setModal(function (mm) {
                  if (!mm || mm.type !== 'edit') return mm;
                  var baseMem = mm.latest || mm.memory || {};
                  return Object.assign({}, mm, {
                    expectedVersion: updatedVersion, latest: null, conflict: false,
                    memory: Object.assign({}, baseMem, { version: updatedVersion }),
                    error: trRef.current('form.edit.pinFailed') + ' ' + U.describeError(r2, trRef.current)
                  });
                });
                refresh({ silent: true });
                return null;
              }
              finishEdit();
              return null;
            });
          }
          finishEdit();
          return null;
        }).then(function () {
          setBusy(null); latest.current.busy = null;
        });
      }

      /** P1-1 explicit choice: discard local form edits and load the server's latest row. */
      function onAdoptLatest() {
        var m = latest.current.modal;
        if (!m || m.type !== 'edit' || !m.latest || latest.current.busy) return;
        var mem = m.latest;
        setModal(function (mm) {
          if (!mm || mm.type !== 'edit') return mm;
          return Object.assign({}, mm, {
            memory: mem, expectedVersion: mem.version, form: formFromMemory(mem),
            latest: null, conflict: false, error: trRef.current('toast.adoptedLatest', { version: mem.version })
          });
        });
      }

      /* -------------------------------------------------------- pin / archive */

      function onPin(item) { perform('pin', { id: item.id, pinned: !(item.pinned === true) }); }

      function onArchive(item) {
        var jc = trRef.current;
        openConfirm({
          title: jc('confirm.title'),
          body: [jc('confirm.archive.body', { id: item.id })],
          note: jc('confirm.archive.note'),
          onOk: function () {
            perform('archive', { id: item.id }, {
              outcome: false,
              onSuccess: function () { pushMoveToast('archive', item); }
            });
          }
        });
      }
      function onUnarchive(item) { perform('unarchive', { id: item.id }); }

      /* 「查看原话」：跳到原话标签并把这个会话筛上，等同旧面板的「只看原话」。 */
      function onViewRaw(item) {
        if (!item || !item.source_session) return;
        setTabState('raw'); setQuery(''); setQueryDraft(''); setScopes([]); setKind('all');
        setSession(String(item.source_session)); setPage(1); setStatus('active');
        requestAnimationFrame(function () { refresh({ silent: true }); });
      }

      /** P1-4(b): physical delete of an archived memory — guarded by a danger-style confirm with a checkbox. */
      function onPurge(item) {
        var jc = trRef.current;
        openConfirm({
          title: jc('confirm.purge.title'),
          body: [jc('confirm.purge.body', { id: item.id })],
          note: jc('confirm.purge.note'),
          danger: true,
          checkLabel: jc('confirm.purge.check'),
          okLabel: jc('act.purge'),
          onOk: function () { perform('purge', { id: item.id }); }
        });
      }

      /* ------------------------------------------------------------ history */

      function onHistoryOpen(item) {
        if (latest.current.busy) { pushToast('warn', trRef.current('toast.busy')); return; }
        setBusy('detail'); latest.current.busy = 'detail';
        api.getPanel({ id: item.id }).then(function (r) {
          setBusy(null); latest.current.busy = null;
          if (!r || r.ok !== true) { pushToast('error', U.describeError(r, trRef.current)); return; }
          var d = r.data || {};
          if (!d.memory) { pushToast('error', trRef.current('error.bad_response')); return; }
          setModal({ type: 'history', memory: d.memory, history: asArray(d.history) });
        });
      }

      function onHistoryRestore(hist) {
        var m = latest.current.modal;
        if (!m || m.type !== 'history') return;
        var jc = trRef.current, mem = m.memory;
        var snap = hist && hist.snapshot && typeof hist.snapshot === 'object' ? hist.snapshot : null;
        if (!snap || mem.review === 'pending' || mem.archived === true) return;
        var historyModal = m;
        openConfirm({
          title: jc('confirm.restore.title'),
          body: [jc('confirm.restore.body', { id: mem.id, hist: hist.id, version: snap.version === null || snap.version === undefined ? '?' : snap.version })],
          note: jc('confirm.restore.note'),
          // P2: cancelling the restore confirmation returns to the history dialog instead of closing everything.
          onCancel: function () { return historyModal; },
          onOk: function () { perform('restoreVersion', { id: mem.id, historyId: hist.id }, { onSuccess: function () { setModal(null); } }); }
        });
      }

      /* ------------------------------------------------------------- add */

      function onAddOpen() {
        if (latest.current.busy) { pushToast('warn', trRef.current('toast.busy')); return; }
        setModal({ type: 'add', form: defaultAddForm(latest.current, U), error: '' });
      }

      function buildInput(form, sensitiveApproved) {
        var f = form, kindName = f.kind;
        var input = { kind: kindName, scope: String(f.scope || 'global').trim(), content: String(f.content || '').trim(), importance: Number(f.importance) };
        if (kindName === 'profile' || kindName === 'lore') input.keys = String(f.keys || '').trim();
        if (String(f.data || '').trim() !== '') input.data = JSON.parse(String(f.data));
        if (f.pinned === true) input.pinned = true;
        if (String(f.valid_from === undefined || f.valid_from === null ? '' : f.valid_from).trim() !== '') input.valid_from = String(f.valid_from).trim();
        if (String(f.valid_to === undefined || f.valid_to === null ? '' : f.valid_to).trim() !== '') input.valid_to = String(f.valid_to).trim();
        if (sensitiveApproved === true) input.sensitiveApproved = true;
        return input;
      }

      function submitAdd(form, sensitiveApproved) {
        if (latest.current.busy) { pushToast('warn', trRef.current('toast.busy')); return Promise.resolve(null); }
        var jc = trRef.current;
        var input;
        try { input = buildInput(form, sensitiveApproved === true); } catch (e) { setModalError(jc('form.dataInvalid')); return Promise.resolve(null); }
        setBusy('add'); latest.current.busy = 'add';
        return api.act('add', { input: input }).then(function (r) {
          setBusy(null); latest.current.busy = null;
          if (r && r.ok === true) {
            refresh({ silent: true });
            setModal(null);
            handleOutcome('add', r);
            return r;
          }
          if (r && r.error === 'sensitive' && sensitiveApproved !== true) {
            setModal({ type: 'sensitive', form: form, rules: asArray(r.rules), preview: typeof r.preview === 'string' ? r.preview : '', checked: false, error: '' });
            return r;
          }
          setModalError(U.describeError(r, trRef.current) + ' ' + trRef.current('form.saveFailedStay'));
          return r;
        });
      }

      function onAddSave() {
        var m = latest.current.modal;
        if (!m || m.type !== 'add') return;
        var jc = trRef.current, f = m.form;
        var err = validateMemoryForm(f, f.kind, jc) || validateScope(f.scope, jc);
        if (err) { setModalError(err); return; }
        if (f.kind === 'summary' && String(f.scope) === 'global') { setModalError(jc('form.summaryGlobalBlocked')); return; }
        submitAdd(f, false);
      }

      function onSensitiveConfirm() {
        var m = latest.current.modal;
        if (!m || m.type !== 'sensitive' || m.checked !== true) return;
        if (latest.current.busy) { pushToast('warn', trRef.current('toast.busy')); return; }
        submitAdd(m.form, true);
      }

      /* ---------------------------------------------------------- pending */

      function onApprove(item) {
        var jc = trRef.current;
        var sensitive = item.reason === 'sensitive_released';
        openConfirm({
          title: jc('confirm.approve.title'),
          body: [jc('confirm.approve.body', { id: item.id })],
          warn: item.reason === 'injection' ? jc('pending.injectionWarn') : (sensitive ? jc('pending.sensitiveWarn') : ''),
          checkLabel: sensitive ? jc('confirm.approve.sensitiveCheck') : '',
          onOk: function () {
            var params = { id: item.id };
            if (sensitive) params.confirmSensitive = true;
            perform('approve', params, {
              label: jc('report.fail.targetApprove', { id: item.id }),
              report: failReport('approve', jc('report.fail.targetApprove', { id: item.id })),
              outcome: false,
              onSuccess: function () {
                setSelectedIds(function (ids) { return ids.filter(function (x) { return x !== item.id; }); });
                pushMoveToast('approve', item);
              }
            });
          }
        });
      }

      function onReject(item) {
        var jc = trRef.current;
        openConfirm({
          title: jc('confirm.reject.title'),
          body: [jc('confirm.reject.body', { id: item.id })],
          danger: true,
          onOk: function () {
            perform('reject', { id: item.id }, {
              label: jc('report.fail.targetReject', { id: item.id }),
              report: failReport('reject', jc('report.fail.targetReject', { id: item.id })),
              outcome: false,
              onSuccess: function () {
                setSelectedIds(function (ids) { return ids.filter(function (x) { return x !== item.id; }); });
                pushMoveToast('reject', item);
              }
            });
          }
        });
      }

      function toggleSelect(id) {
        setSelectedIds(function (ids) { return ids.indexOf(id) !== -1 ? ids.filter(function (x) { return x !== id; }) : ids.concat([id]); });
      }
      function selectAll() {
        var ns = latest.current.snap;
        var items = ns ? asArray(ns.items) : [];
        var ids = [];
        items.forEach(function (it) { if (it && typeof it.id === 'number' && ids.indexOf(it.id) === -1) ids.push(it.id); });
        setSelectedIds(ids);
      }
      function clearSelection() { setSelectedIds([]); }

      function bulk(kindName) {
        var jc = trRef.current;
        var ids = asArray(latest.current.selectedIds).slice();
        if (!ids.length) { pushToast('info', jc('pending.noneSelected')); return; }
        var ns = latest.current.snap;
        var items = (ns ? asArray(ns.items) : []).filter(function (it) { return ids.indexOf(it.id) !== -1; });
        var sensitive = kindName === 'approve' && items.some(function (it) { return it.reason === 'sensitive_released'; });
        var action = kindName === 'approve' ? 'approveMany' : 'rejectMany';
        var params = { ids: ids };
        if (sensitive) params.confirmSensitive = true;
        openConfirm({
          title: jc('confirm.' + kindName + 'Many.title', { n: ids.length }),
          body: [jc('confirm.' + kindName + 'Many.body', { n: ids.length })],
          warn: sensitive ? jc('pending.sensitiveWarn') : '',
          checkLabel: sensitive ? jc('confirm.approve.sensitiveCheck') : '',
          danger: kindName === 'reject',
          onOk: function () {
            perform(action, params, {
              // P1-9: after a batch finishes, only the items that actually failed stay checked.
              onSuccess: function (res) {
                var failedIds = [];
                asArray(res && res.results).forEach(function (x) {
                  if (x && x.ok !== true) {
                    var xid = Number(x.id);
                    if (ids.indexOf(xid) !== -1 && failedIds.indexOf(xid) === -1) failedIds.push(xid);
                  }
                });
                if (failedIds.length) {
                  setSelectedIds(failedIds);
                  pushToast('warn', trRef.current('toast.batchPartial', { ok: Math.max(0, ids.length - failedIds.length), failed: failedIds.length }));
                } else {
                  setSelectedIds([]);
                }
              },
              onFail: function (r) {
                if (r && r.error === 'not_pending') { refresh({ silent: true }); setSelectedIds([]); }
                return false;
              }
            });
          }
        });
      }
      function bulkApprove() { bulk('approve'); }
      function bulkReject() { bulk('reject'); }

      /* --------------------------------------------------------- release */

      function onReleaseOpen(item) {
        if (latest.current.busy) { pushToast('warn', trRef.current('toast.busy')); return; }
        var origKind = typeof item.kind === 'string' ? item.kind : '';
        setModal({
          type: 'release', index: item.index, originalKind: origKind,
          preview: typeof item.preview === 'string' ? item.preview : '',
          error: '',
          form: { content: '', kind: U.MEMORY_KINDS.indexOf(origKind) !== -1 ? origKind : U.MEMORY_KINDS[0], keys: '' }
        });
      }

      function onReleaseSave() {
        var m = latest.current.modal;
        if (!m || m.type !== 'release') return;
        if (latest.current.busy) { pushToast('warn', trRef.current('toast.busy')); return; }
        var jc = trRef.current, f = m.form, kindName = f.kind;
        if (!f.content || String(f.content).trim() === '') { setModalError(jc('release.contentRequired')); return; }
        var keys = String(f.keys || '').trim();
        if ((kindName === 'profile' || kindName === 'lore') && keys === '') { setModalError(jc('release.keysRequired')); return; }
        var params = { index: m.index, content: String(f.content).trim(), kind: kindName };
        if (keys) params.keys = keys;
        setBusy('release'); latest.current.busy = 'release';
        api.act('releaseBlocked', params).then(function (r) {
          setBusy(null); latest.current.busy = null;
          if (!r || r.ok !== true) {
            if (r && r.error === 'not_found') {
              setModal(null); refresh({ silent: true });
              pushToast('warn', trRef.current('toast.auditShifted'));
              return;
            }
            setModalError(U.describeError(r, trRef.current));
            return;
          }
          refresh({ silent: true });
          setModal(null);
          handleOutcome('releaseBlocked', r);
        });
      }

      /* 忽略：服务端把这条审计记录整条删掉，界面上等同「不再处理它」。二次确认是必要的，
       * 因为忽略后原文就不再有机会被重新输入保留。 */
      function onDismissBlocked(item) {
        var jc = trRef.current;
        openConfirm({
          title: jc('confirm.dismiss.title'),
          body: [jc('confirm.dismiss.body')],
          danger: true,
          onOk: function () {
            perform('dismissBlocked', { index: item.index }, { label: jc('act.dismiss') });
          }
        });
      }

      /* ---------------------------------------------------- export/import */

      function triggerDownload(data, filename) {
        try {
          if (typeof Blob === 'undefined' || typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return false;
          var blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
          var url = (w.URL && typeof w.URL.createObjectURL === 'function') ? w.URL.createObjectURL(blob) : null;
          if (!url) return false;
          var a = document.createElement('a');
          a.href = url;
          a.download = filename || U.defaultExportFilename();
          a.style.display = 'none';
          var host = document.body || document.documentElement;
          if (!host || typeof host.appendChild !== 'function') return false;
          host.appendChild(a);
          if (typeof a.click === 'function') a.click();
          if (a.parentNode && typeof a.parentNode.removeChild === 'function') a.parentNode.removeChild(a);
          if (typeof w.setTimeout === 'function' && w.URL && typeof w.URL.revokeObjectURL === 'function') {
            w.setTimeout(function () { try { w.URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }, 1500);
          }
          return true;
        } catch (e) { return false; }
      }

      function doExport(includeSensitive) {
        if (latest.current.busy) { pushToast('warn', trRef.current('toast.busy')); return; }
        setBusy('export'); latest.current.busy = 'export';
        var params = includeSensitive === true ? { includeSensitive: true } : {};
        api.act('export', params).then(function (r) {
          setBusy(null); latest.current.busy = null;
          if (!r || r.ok !== true) {
            var et = U.describeError(r, trRef.current);
            pushToast('error', et);
            setFailure({ action: 'export', params: params, opts: { download: true }, message: et });
            return;
          }
          setFailure(null);
          var out = outcomeFor('export', r, trRef.current, U);
          var ok = triggerDownload(r.data, r.filename);
          if (ok) pushToast('success', trRef.current(out.toastKey, out.toastParams));
          else pushToast('warn', trRef.current('toast.exportDownloadFailed'));
        });
      }

      function onExportClick() {
        var jc = trRef.current;
        if (latest.current.busy) { pushToast('warn', jc('toast.busy')); return; }
        if (latest.current.exportSensitive === true) {
          openConfirm({
            title: jc('confirm.exportSensitive.title'),
            body: [jc('confirm.exportSensitive.body')],
            checkLabel: jc('confirm.exportSensitive.check'),
            okLabel: jc('confirm.exportSensitive.btn'),
            danger: true,
            onOk: function () { doExport(true); }
          });
        } else {
          doExport(false);
        }
      }
      function onExportSensitiveChange(v) { setExportSensitive(v === true); }

      function openImportConfirm(text) {
        var jc = trRef.current;
        var parsed;
        try { parsed = JSON.parse(String(text === undefined || text === null ? '' : text)); } catch (e) { pushToast('error', jc('footer.importBadJson')); return; }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { pushToast('error', jc('footer.importNotObject')); return; }
        // P2: the confirmation shows a count summary of what the payload actually carries.
        var memCount = Array.isArray(parsed.memories) ? parsed.memories.length : 0;
        var histCount = 0;
        if (parsed.history && typeof parsed.history === 'object') histCount = Array.isArray(parsed.history) ? parsed.history.length : Object.keys(parsed.history).length;
        var rawCount = 0;
        if (parsed.rawMessages) rawCount = Array.isArray(parsed.rawMessages) ? parsed.rawMessages.length : Object.keys(parsed.rawMessages).length;
        else if (parsed.raw && typeof parsed.raw === 'object') rawCount = Array.isArray(parsed.raw) ? parsed.raw.length : Object.keys(parsed.raw).length;
        openConfirm({
          title: jc('confirm.title'),
          body: [jc('footer.importCount', { memories: memCount, history: histCount, raw: rawCount }), jc('footer.importNote'), jc('report.import.pendingNote')],
          checkLabel: jc('confirm.check'),
          okLabel: jc('act.import'),
          onOk: function () {
            perform('import', { payload: parsed }, { onSuccess: function () { setImportText(''); } });
          }
        });
      }

      function onImportClick() { openImportConfirm(latest.current.importText); }
      function onImportPick() {
        try {
          var el = typeof document !== 'undefined' && document && typeof document.getElementById === 'function' ? document.getElementById('ds-soul-import-file') : null;
          if (el && typeof el.click === 'function') el.click();
        } catch (e) { /* ignore */ }
      }
      function onImportTextChange(v) { setImportText(String(v === undefined || v === null ? '' : v)); }

      function onImportFile(e) {
        var jc = trRef.current;
        var input = e && e.target;
        var file = input && input.files && input.files[0];
        try { if (input) input.value = ''; } catch (x) { /* some browsers forbid resetting */ }
        if (!file) return;
        if (typeof file.size === 'number' && file.size > MAX_IMPORT_BYTES) {
          setModal({
            type: 'report',
            report: { title: jc('footer.importTooLargeTitle'), rows: [], notes: [jc('footer.importTooLarge', { size: U.fmtBytes(file.size) })], noteKeys: [] }
          });
          return;
        }
        var textPromise;
        try {
          if (typeof file.text === 'function') textPromise = file.text();
          else if (typeof FileReader !== 'undefined') {
            textPromise = new Promise(function (resolve, reject) {
              var fr = new FileReader();
              fr.onload = function () { resolve(String(fr.result || '')); };
              fr.onerror = function () { reject(fr.error || new Error('read failed')); };
              fr.readAsText(file);
            });
          } else textPromise = Promise.reject(new Error('file.text unavailable'));
        } catch (err) { pushToast('error', jc('footer.importReadError')); return; }
        Promise.resolve(textPromise).then(function (text) {
          setImportText(text);
          openImportConfirm(text);
        }).catch(function () { pushToast('error', trRef.current('footer.importReadError')); });
      }

      /* ------------------------------------------------------ maintenance */

      // L2：模型列表只读（来源与 DSH 模型页同源），失败要说清原因。
      function loadModels() {
        setModels({ status: 'loading', groups: [], source: '', error: '' });
        api.act('modelOptions', {}).then(function (r) {
          if (!r || r.ok !== true) { setModels({ status: 'error', groups: [], source: '', error: U.describeError(r, trRef.current) }); return; }
          setModels({ status: 'ready', groups: r.groups || [], source: r.source || '', error: '' });
        }).catch(function (e) { setModels({ status: 'error', groups: [], source: '', error: String((e && e.message) || e) }); });
      }
      function onExtractModelChange(value) {
        var v = String(value || '');
        var parts = v === '' ? ['', ''] : v.split('|');
        perform('setExtractModel', { provider: parts[0] || '', model: parts[1] || '' }, {
          outcome: false,
          onSuccess: function () { pushToast('success', trRef.current('maint.llmSaved')); }
        });
      }
      function onTestRoute() {
        setRouteTest({ status: 'loading', ok: false, state: '', model: '', ms: 0, message: '' });
        api.act('testExtractRoute', {}).then(function (r) {
          var p = (r && r.probe) || {};
          var state = p.state || (p.ok === true ? 'usable' : 'unavailable');
          setRouteTest({ status: 'done', ok: p.ok === true, state: state, model: p.model || '', ms: p.ms || 0, message: p.message || p.code || (state === 'unavailable' ? U.describeError(r, trRef.current) : '') });
        }).catch(function (e) { setRouteTest({ status: 'done', ok: false, state: 'unavailable', model: '', ms: 0, message: String((e && e.message) || e) }); });
      }

      function onMarkStale() { perform('markStale', {}); }

      // G6：「立即提炼」——入队自上次提炼以来的全部未提炼会话并立刻跑一轮，成功后重置每日计时。
      function onExtractNow() {
        perform('extractNow', {}, {
          outcome: false,
          onSuccess: function (r) {
            var b = (r && r.batch) || {};
            pushToast('success', trRef.current('maint.extractDone', {
              scanned: b.scanned || 0, enqueued: b.enqueued || 0, processed: b.processed || 0
            }));
          }
        });
      }

      function onSetProjectMode(scope, mode) { perform('setProjectMode', { scope: scope, mode: mode }); }
      function onClearProjectMode(scope) { perform('clearProjectMode', { scope: scope }); }
      function onSetSessionMode(sessionId, mode) { perform('setSessionMode', { sessionId: sessionId, mode: mode }); }
      function onClearSessionMode(sessionId) { perform('clearSessionMode', { sessionId: sessionId }); }
      function onSessionQueryChange(value) { setSessionQuery(value); }

      function onArchiveStale() {
        var jc = trRef.current, ns = latest.current.snap;
        if (!ns) return;
        openConfirm({
          title: jc('confirm.archiveStale.title'),
          body: [jc('confirm.archiveStale.body', { n: ns.stats.stale })],
          danger: true,
          onOk: function () { perform('archiveStale', {}); }
        });
      }

      function onClearRawAll() {
        var jc = trRef.current, ns = latest.current.snap;
        if (!ns) return;
        openConfirm({
          title: jc('confirm.clearRawAll.title'),
          body: [jc('confirm.clearRawAll.body', { n: ns.raw.activeMessages })],
          note: jc('confirm.clearRawAll.note'),
          danger: true,
          onOk: function () { perform('clearRaw', {}); }
        });
      }

      function onClearRawSession() {
        var jc = trRef.current, ns = latest.current.snap, sid = latest.current.session;
        if (!ns) return;
        if (!sid) { pushToast('info', jc('raw.sessionNone')); return; }
        var info = null;
        asArray(ns.sessions).forEach(function (s) { if (s.sessionId === sid) info = s; });
        openConfirm({
          title: jc('confirm.clearRawSession.title'),
          body: [jc('confirm.clearRawSession.body', { id: sid, n: info ? info.messages : 0 })],
          note: jc('confirm.clearRawAll.note'),
          danger: true,
          onOk: function () { perform('clearRaw', { sessionId: sid }); }
        });
      }

      function onPurgeDeletedRaw() {
        var jc = trRef.current, ns = latest.current.snap;
        if (!ns) return;
        openConfirm({
          title: jc('confirm.purgeDeletedRaw.title'),
          body: [jc('confirm.purgeDeletedRaw.body', { n: ns.raw.deletedMessages })],
          note: jc('confirm.purgeDeletedRaw.note'),
          danger: true,
          onOk: function () { perform('purgeDeletedRaw', {}); }
        });
      }

      function onSyncDeletedRaw() {
        var jc = trRef.current;
        openConfirm({
          title: jc('confirm.title'),
          body: [jc('raw.syncNote')],
          onOk: function () { perform('syncDeletedRaw', {}); }
        });
      }

      /* ---------------------------------------------------------- context */

      var c = {
        t: tr, lang: lang, tab: tab, snap: snap, loading: loading, refreshing: refreshing, error: error, stale: stale, busy: busy,
        modal: modal, toasts: toasts, queryDraft: queryDraft, query: query, scope: scope, scopes: scopes, status: status, kind: kind, sort: sort,
        session: session, selectedIds: selectedIds, exportSensitive: exportSensitive, importText: importText,
        toggleLang: toggleLang, copyPath: copyPath, onRefresh: onRefresh, onTabClick: onTabClick, onQueryDraftChange: onQueryDraftChange,
        applySearch: applySearch, clearSearch: clearSearch, onScopesChange: onScopesChange, onStatusChange: onStatusChange,
        onKindChange: onKindChange, onSessionChange: onSessionChange, onSortChange: onSortChange, onPage: onPage,
        onAddOpen: onAddOpen, onEditOpen: onEditOpen, onPin: onPin, onArchive: onArchive, onUnarchive: onUnarchive, onViewRaw: onViewRaw,
        onHistoryOpen: onHistoryOpen, onSaveEdit: onSaveEdit, onAddSave: onAddSave, onSensitiveConfirm: onSensitiveConfirm,
        onApprove: onApprove, onReject: onReject, toggleSelect: toggleSelect, selectAll: selectAll, clearSelection: clearSelection,
        bulkApprove: bulkApprove, bulkReject: bulkReject,
        onReleaseOpen: onReleaseOpen, onReleaseSave: onReleaseSave, onDismissBlocked: onDismissBlocked, onHistoryRestore: onHistoryRestore,
        onExportClick: onExportClick, onExportSensitiveChange: onExportSensitiveChange,
        onImportFile: onImportFile, onImportTextChange: onImportTextChange, onImportClick: onImportClick,
        models: models, routeTest: routeTest, extractLlm: snap && snap.extract ? snap.extract.llm : null,
        onExtractModelChange: onExtractModelChange, onTestRoute: onTestRoute,
        onMarkStale: onMarkStale, onExtractNow: onExtractNow, onArchiveStale: onArchiveStale, onClearRawAll: onClearRawAll, onClearRawSession: onClearRawSession,
        onPurgeDeletedRaw: onPurgeDeletedRaw, onSyncDeletedRaw: onSyncDeletedRaw,
        closeModal: closeModal, confirmOk: confirmOk, toggleModalCheck: toggleModalCheck, setFormField: setFormField,
        dismissToast: dismissToast, pauseToast: pauseToast, resumeToast: resumeToast,
        pendingView: pendingView, failure: failure, modalRef: modalRef, onModalKeyDown: onModalKeyDown, onBackdropClick: onBackdropClick,
        onAdoptLatest: onAdoptLatest, onPurge: onPurge, onPendingViewChange: onPendingViewChange,
        onRetryFailure: onRetryFailure, dismissFailure: dismissFailure, toggleExpand: toggleExpand, isExpanded: isExpanded,
        onToastAction: onToastAction,
        onImportPick: onImportPick,
        sessionQuery: sessionQuery, onSessionQueryChange: onSessionQueryChange,
        onSetProjectMode: onSetProjectMode, onClearProjectMode: onClearProjectMode,
        onSetSessionMode: onSetSessionMode, onClearSessionMode: onClearSessionMode,
        viewFilter: viewFilter, onViewChange: onViewChange, truncatedIds: truncatedIds, rootRef: rootRef,
        modesOpen: modesOpen, onModesToggle: onModesToggle, onModesOpen: onModesOpen,
        moreOpen: moreOpen, onMoreToggle: onMoreToggle, onRawOpen: onRawOpen, onRawClose: onRawClose,
        rawCount: snap && snap.raw ? U.dashNum(snap.raw.activeMessages) : 0,
        catsRef: catsRef, catsOverflow: catsOverflow, catsAtEnd: catsAtEnd, onCatsScroll: onCatsScroll
      };

      return View(c);
    }

    return {
      Panel: Panel,
      View: View,
      outcomeFor: function (action, r, tr) { return outcomeFor(action, r, tr || i18n.makeTranslator('zh'), U); },
      moveNotice: function (action, ctx, tr) { return moveNotice(tr || i18n.makeTranslator('zh'), action, ctx); },
      buildParams: function (s) { return buildParams(s, U); },
      validateMemoryForm: validateMemoryForm
    };
  }

  DS.app = {
    create: create,
    outcomeFor: function (action, r, tr) { return outcomeFor(action, r, tr || DS.i18n.makeTranslator('zh'), DS.util); },
    moveNotice: function (action, ctx, tr) { return moveNotice(tr || DS.i18n.makeTranslator('zh'), action, ctx); },
    /* Small pure helpers, exported so the panel's presentation rules are testable without a DOM. */
    resolveMode: resolveMode,
    healthOf: healthOf,
    shortSession: shortSession,
    needsClamp: needsClamp,
    /** Slot label: localised with the persisted/current UI language. */
    label: function () {
      var lang = readLang(w, DS.i18n);
      return DS.i18n.makeTranslator(lang)('tabLabel');
    },
    PAGE_SIZE: PAGE_SIZE,
    POLL_MS: POLL_MS
  };
})();
