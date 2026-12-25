/*
 * dsh-soul admin page — stylesheet (classic script, loaded before the entry script).
 * Everything is scoped under .ds-soul-root / ds-soul-* class names and injected once
 * via <style data-ds-soul-style>. Colours come from DSH theme tokens with fallbacks.
 */
(function () {
  'use strict';
  var w = typeof window !== 'undefined' ? window : null;
  if (!w) return;
  var DS = w.__DshSoul = w.__DshSoul || {};
  if (DS.STYLE_ID) return; // already evaluated
  DS.STYLE_ID = 'ds-soul-style';

  var CSS = [
    /* ---------- design tokens (local aliases on top of DSH theme vars) ----------
       Every colour below is read from a host theme variable that the DSH GUI really
       exposes (verified in the installed app.asar), so the panel follows the host
       theme instead of hardcoding the mock's values:
         --dsw-alias-bg-layer-1 / -bg-layer-2      surfaces, cards
         --dsw-alias-border-l1 / -border-l2        dividers, card outline
         --dsw-alias-label-primary / -secondary    primary and secondary text
         --dsw-alias-label-caption / -tertiary     third-level text, icons, dividers
         --dsw-alias-state-business-primary        accent (buttons, selected chip)
         --dsw-alias-state-warn/success/error-primary
         --dsw-alias-interactive-bg-hover          hover wash
         --dsw-alias-label-primary-inverted        text on an accent fill
       The literals after each comma are only fallbacks for hosts without the tokens. */
    '.ds-soul-root{',
    '  --ds-bg-1: var(--dsw-alias-bg-layer-1, #232324);',
    '  --ds-bg-2: var(--dsw-alias-bg-layer-2, #2c2c2e);',
    '  --ds-bg-3: var(--dsw-alias-bg-base, #151517);',
    '  --ds-border-1: var(--dsw-alias-border-l1, rgba(255,255,255,.06));',
    '  --ds-border-2: var(--dsw-alias-border-l2, rgba(255,255,255,.12));',
    '  --ds-text-1: var(--dsw-alias-label-primary, #f9fafb);',
    '  --ds-text-2: var(--dsw-alias-label-secondary, #cfd3d6);',
    '  --ds-text-3: var(--dsw-alias-label-caption, #a9aeb3);',
    '  --ds-deco: var(--dsw-alias-label-tertiary, #81858c);',
    '  --ds-accent: var(--dsw-alias-state-business-primary, #4176e6);',
    /* Accent *text* on a dark surface needs more contrast than the accent fill affords
       (business-primary is ~4.4:1 on bg-base), so text uses the lighter tint. */
    '  --ds-accent-text: color-mix(in srgb, var(--ds-accent) 62%, #ffffff);',
    '  --ds-on-accent: var(--dsw-alias-label-primary-inverted, #ffffff);',
    '  --ds-danger: var(--dsw-alias-state-error-primary, #e5484d);',
    '  --ds-success: var(--dsw-alias-state-success-primary, #22c55e);',
    '  --ds-warn: var(--dsw-alias-state-warn-primary, #f59e0b);',
    '  --ds-hover: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.08));',
    '  --ds-focus: var(--ds-accent);',
    '  color: var(--ds-text-1);',
    '  max-width: 720px;',
    '  margin: 0 auto;',
    '  padding: 0;',
    '  background: var(--ds-bg-1);',
    '  border: 1px solid var(--ds-border-1);',
    '  border-radius: 14px;',
    '  box-sizing: border-box;',
    '  font-size: 13.5px;',
    '  line-height: 1.5;',
    '  font-family: inherit;',
    '  text-align: left;',
    '  overflow: hidden;',
    '}',
    '.ds-soul-root :focus-visible{outline:2px solid var(--ds-focus);outline-offset:2px;border-radius:6px;}',
    '.ds-soul-root *,.ds-soul-root *::before,.ds-soul-root *::after{box-sizing:border-box;}',
    '.ds-soul-root button{font-family:inherit;}',
    '.ds-soul-root a{color:var(--ds-accent);}',

    /* ---------- shell / header ---------- */
    '.ds-soul-shell{padding:16px 16px 12px;}',
    '.ds-soul-shell__banner{padding:0 16px;}',
    '.ds-soul-shell__body{padding:0 16px 16px;}',
    '.ds-soul-header{display:flex;flex-wrap:wrap;gap:10px 12px;align-items:center;justify-content:space-between;}',
    '.ds-soul-title{margin:0;font-size:24px;line-height:1.2;font-weight:600;letter-spacing:.2px;display:flex;flex-wrap:wrap;align-items:center;gap:10px;min-width:0;}',
    '.ds-soul-header-actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center;}',
    '.ds-soul-statustext{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:400;color:var(--ds-text-3);white-space:nowrap;}',
    '.ds-soul-dot{width:7px;height:7px;border-radius:50%;display:inline-block;flex:none;background:var(--ds-deco);}',
    '.ds-soul-dot--ok{background:var(--ds-success);}',
    '.ds-soul-dot--stale{background:var(--ds-warn);}',
    '.ds-soul-dot--error{background:var(--ds-danger);}',
    '.ds-soul-dot--loading{background:var(--ds-deco);}',
    '.ds-soul-iconbtn{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;padding:0;border-radius:8px;border:1px solid var(--ds-border-2);background:transparent;color:var(--ds-text-2);cursor:pointer;}',
    '.ds-soul-iconbtn:hover:not(:disabled){background:var(--ds-hover);color:var(--ds-text-1);}',
    '.ds-soul-iconbtn:disabled{opacity:.5;cursor:not-allowed;}',
    '.ds-soul-icon{width:16px;height:16px;display:block;}',
    '.ds-soul-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0;}',

    /* ---------- mode bar ---------- */
    '.ds-soul-modebar{margin:14px -16px 0;padding:10px 16px;border-top:1px solid var(--ds-border-1);border-bottom:1px solid var(--ds-border-1);}',
    '.ds-soul-modebar__row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;}',
    '.ds-soul-seg{display:inline-flex;gap:2px;padding:2px;border-radius:8px;background:var(--ds-bg-2);border:1px solid var(--ds-border-1);}',
    '.ds-soul-seg__item{border:none;background:transparent;color:var(--ds-text-2);font:inherit;font-size:12.5px;padding:3px 12px;border-radius:6px;cursor:pointer;}',
    '.ds-soul-seg__item:hover:not(:disabled){color:var(--ds-text-1);}',
    '.ds-soul-seg__item--on{background:var(--ds-accent);color:var(--ds-on-accent);font-weight:600;}',
    '.ds-soul-seg__item--on:hover{color:var(--ds-on-accent);}',
    '.ds-soul-seg__item:disabled{cursor:default;opacity:.75;}',
    '.ds-soul-linkbtn{border:none;background:transparent;padding:0;color:var(--ds-accent-text);font:inherit;font-size:12.5px;cursor:pointer;}',
    '.ds-soul-linkbtn:hover{text-decoration:underline;}',
    '.ds-soul-origin{margin:8px 0 0;font-size:12.5px;color:var(--ds-text-3);}',
    '.ds-soul-origin__strong{color:var(--ds-text-2);font-weight:600;}',
    '.ds-soul-origin__scope{color:var(--ds-deco);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;}',

    /* ---------- badges / chips ---------- */
    '.ds-soul-badge{display:inline-flex;align-items:center;gap:4px;border:1px solid var(--ds-border-2);border-radius:999px;padding:1px 8px;font-size:11.5px;line-height:18px;white-space:nowrap;color:var(--ds-text-2);background:var(--ds-bg-2);max-width:100%;overflow:hidden;text-overflow:ellipsis;}',
    '.ds-soul-badge--brand{color:var(--ds-accent);border-color:var(--ds-accent);background:transparent;font-weight:600;}',
    '.ds-soul-badge--danger{color:var(--ds-danger);border-color:var(--ds-danger);background:transparent;font-weight:600;}',
    '.ds-soul-badge--warn{color:var(--ds-warn);border-color:var(--ds-warn);background:transparent;font-weight:600;}',
    '.ds-soul-badge--success{color:var(--ds-success);border-color:var(--ds-success);background:transparent;font-weight:600;}',
    '.ds-soul-badge--muted{opacity:.85;}',
    '.ds-soul-badge--pinned{color:var(--ds-accent);border-color:var(--ds-accent);}',
    '.ds-soul-badge--kind{color:var(--ds-text-1);font-weight:600;}',

    /* ---------- buttons ---------- */
    '.ds-soul-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:30px;padding:4px 12px;border-radius:7px;border:1px solid var(--ds-border-2);background:var(--ds-bg-1);color:var(--ds-text-1);font-size:12.5px;line-height:18px;cursor:pointer;transition:background-color .12s ease,border-color .12s ease,opacity .12s ease;white-space:nowrap;vertical-align:middle;}',
    '.ds-soul-btn:hover:not(:disabled){background:var(--ds-bg-2);border-color:var(--ds-accent);}',
    '.ds-soul-btn:focus-visible{outline:2px solid var(--ds-accent);outline-offset:2px;}',
    '.ds-soul-btn:disabled{opacity:.5;cursor:not-allowed;}',
    '.ds-soul-btn--primary{background:var(--ds-accent);border-color:var(--ds-accent);color:var(--ds-on-accent);font-weight:600;}',
    '.ds-soul-btn--primary:hover:not(:disabled){background:var(--ds-accent);border-color:var(--ds-accent);opacity:.88;}',
    '.ds-soul-btn--danger{color:var(--ds-danger);border-color:var(--ds-danger);background:var(--ds-bg-1);font-weight:600;}',
    '.ds-soul-btn--danger:hover:not(:disabled){background:var(--ds-danger);border-color:var(--ds-danger);color:#fff;}',
    '.ds-soul-btn--danger-solid{background:var(--ds-danger);border-color:var(--ds-danger);color:#fff;font-weight:600;}',
    '.ds-soul-btn--danger-solid:hover:not(:disabled){background:var(--ds-danger);border-color:var(--ds-danger);opacity:.88;}',
    '.ds-soul-btn--ghost{border-color:transparent;background:transparent;color:var(--ds-text-2);}',
    '.ds-soul-btn--ghost:hover:not(:disabled){background:var(--ds-bg-2);border-color:var(--ds-border-2);color:var(--ds-text-1);}',
    '.ds-soul-btn--sm{min-height:26px;padding:1px 8px;font-size:12px;border-radius:6px;}',
    '.ds-soul-btn--active{border-color:var(--ds-accent);color:var(--ds-accent);}',
    '.ds-soul-btn__spinner{width:11px;height:11px;border-radius:50%;border:2px solid currentColor;border-right-color:transparent;display:inline-block;animation:ds-soul-spin .7s linear infinite;}',
    '@keyframes ds-soul-spin{to{transform:rotate(360deg);}}',

    /* ---------- panels ---------- */
    '.ds-soul-panel{background:var(--ds-bg-1);border:1px solid var(--ds-border-1);border-radius:12px;padding:14px 16px;margin-bottom:14px;}',
    '.ds-soul-panel__title{margin:0 0 8px;font-size:13.5px;font-weight:700;display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
    '.ds-soul-panel__hint{margin:0 0 10px;color:var(--ds-text-2);font-size:12.5px;}',
    '.ds-soul-panel__hint:last-child{margin-bottom:0;}',
    '.ds-soul-muted{color:var(--ds-text-2);}',
    '.ds-soul-small{font-size:12px;}',
    '.ds-soul-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;font-size:12px;}',

    /* ---------- stats ---------- */
    '.ds-soul-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(104px,1fr));gap:8px;margin-bottom:10px;}',
    '.ds-soul-stat{background:var(--ds-bg-2);border:1px solid var(--ds-border-1);border-radius:10px;padding:8px 10px;min-width:0;}',
    '.ds-soul-stat__value{font-size:19px;font-weight:700;line-height:1.25;font-variant-numeric:tabular-nums;}',
    '.ds-soul-stat__label{font-size:11.5px;color:var(--ds-text-2);margin-top:2px;display:flex;align-items:center;gap:5px;flex-wrap:wrap;}',
    '.ds-soul-stat--warn .ds-soul-stat__value{color:var(--ds-warn);}',
    '.ds-soul-stat--danger .ds-soul-stat__value{color:var(--ds-danger);}',
    '.ds-soul-stat--accent .ds-soul-stat__value{color:var(--ds-accent);}',
    '.ds-soul-stat__dot{width:7px;height:7px;border-radius:50%;background:var(--ds-text-2);display:inline-block;flex:none;}',
    '.ds-soul-stat__dot--ok{background:var(--ds-success);}',
    '.ds-soul-stat__dot--bad{background:var(--ds-danger);}',
    '.ds-soul-stat__dot--unknown{background:var(--ds-text-2);}',
    '.ds-soul-health{display:flex;flex-wrap:wrap;gap:8px 18px;align-items:flex-start;justify-content:space-between;padding-top:4px;}',
    '.ds-soul-health__block{min-width:150px;flex:1 1 220px;}',
    '.ds-soul-health__label{font-size:11.5px;color:var(--ds-text-2);margin-bottom:3px;text-transform:none;letter-spacing:.2px;}',
    '.ds-soul-health__value{display:flex;flex-wrap:wrap;gap:4px 8px;align-items:center;font-size:12px;}',
    '.ds-soul-jobs{display:flex;flex-wrap:wrap;gap:4px 10px;align-items:center;font-size:12px;}',
    '.ds-soul-jobs span{white-space:nowrap;}',
    '.ds-soul-warnbox{border:1px solid var(--ds-warn);color:var(--ds-warn);background:transparent;border-radius:8px;padding:6px 10px;font-size:12px;margin-top:8px;}',
    '.ds-soul-infobox{border:1px solid var(--ds-border-1);color:var(--ds-text-2);background:var(--ds-bg-2);border-radius:8px;padding:6px 10px;font-size:12px;margin-top:8px;}',

    /* ---------- settings (collapsible) ---------- */
    '.ds-soul-settings summary{cursor:pointer;font-weight:600;font-size:13px;outline:none;user-select:none;list-style:none;display:flex;align-items:center;gap:6px;}',
    '.ds-soul-settings summary::-webkit-details-marker{display:none;}',
    '.ds-soul-settings summary::before{content:"\\25B8";display:inline-block;transition:transform .12s ease;color:var(--ds-text-2);font-size:11px;}',
    '.ds-soul-settings[open] summary::before{transform:rotate(90deg);}',
    '.ds-soul-settings summary:focus-visible{outline:2px solid var(--ds-accent);outline-offset:2px;border-radius:6px;}',
    '.ds-soul-kv-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:6px 18px;margin-top:10px;}',
    '.ds-soul-kv{display:flex;gap:8px;align-items:baseline;min-width:0;font-size:12.5px;}',
    '.ds-soul-kv__k{color:var(--ds-text-2);flex:none;min-width:74px;}',
    '.ds-soul-kv__v{min-width:0;overflow-wrap:anywhere;}',

    /* ---------- category strip ---------- */
    '.ds-soul-catsbar{position:relative;margin:0 -16px;padding:4px 16px 0;border-bottom:1px solid var(--ds-border-1);}',
    '.ds-soul-cats__fade{position:absolute;right:0;top:0;bottom:1px;width:16px;pointer-events:none;background:linear-gradient(90deg,rgba(20,20,20,0) 30%,rgba(20,20,20,.92) 100%);box-shadow:inset -1px 0 0 rgba(255,255,255,.06),inset -8px 0 8px -8px rgba(0,0,0,.9);}',
    /* Narrow panels cannot fit seven categories; the strip scrolls, and the right edge
       fades only while there is still something to scroll to (data-at-end flips that). */
    '.ds-soul-cats{display:flex;gap:20px;overflow-x:auto;scrollbar-width:none;-ms-overflow-style:none;padding-bottom:9px;}',
    '.ds-soul-cats::-webkit-scrollbar{display:none;}',
    '.ds-soul-cat{flex:none;display:inline-flex;align-items:center;gap:6px;padding:2px 0 6px;border:none;background:transparent;color:var(--ds-text-3);font:inherit;font-size:13px;cursor:pointer;border-bottom:2px solid transparent;border-radius:2px;}',
    '.ds-soul-cat:hover{color:var(--ds-text-1);}',
    '.ds-soul-cat--on{color:var(--ds-text-1);font-weight:600;border-bottom-color:transparent;}',
    '.ds-soul-cat--on .ds-soul-cat__label{padding:1px 8px;border-radius:6px;background:var(--ds-accent);color:var(--ds-on-accent);}',
    '.ds-soul-cat__n{font-variant-numeric:tabular-nums;font-size:12px;color:var(--ds-deco);}',
    '.ds-soul-cat--on .ds-soul-cat__n{color:var(--ds-on-accent);opacity:.85;}',
    '.ds-soul-cat--attn .ds-soul-cat__n{color:var(--ds-warn);}',
    '.ds-soul-cat--on.ds-soul-cat--attn .ds-soul-cat__n{color:var(--ds-on-accent);}',

    /* ---------- toolbar / filters ---------- */
    '.ds-soul-toolbar{display:flex;flex-direction:column;gap:8px;padding:14px 0 12px;}',
    '.ds-soul-filters{display:flex;flex-wrap:wrap;gap:8px;align-items:center;}',
    '.ds-soul-field{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--ds-text-2);min-width:0;}',
    '.ds-soul-input,.ds-soul-select,.ds-soul-textarea{font-family:inherit;font-size:12.5px;color:var(--ds-text-1);background:var(--ds-bg-2);border:1px solid var(--ds-border-1);border-radius:7px;padding:5px 8px;line-height:1.45;min-height:32px;max-width:100%;}',
    '.ds-soul-input::placeholder,.ds-soul-textarea::placeholder{color:var(--ds-deco);opacity:1;}',
    '.ds-soul-input:focus,.ds-soul-select:focus,.ds-soul-textarea:focus{outline:2px solid var(--ds-accent);outline-offset:1px;border-color:var(--ds-accent);}',
    '.ds-soul-check input:focus-visible{outline:2px solid var(--ds-accent);outline-offset:2px;}',
    '.ds-soul-input:disabled,.ds-soul-select:disabled,.ds-soul-textarea:disabled{opacity:.6;cursor:not-allowed;}',
    '.ds-soul-input--search{width:210px;max-width:60vw;}',
    '.ds-soul-select{max-width:240px;}',
    '.ds-soul-select--compact{padding:4px 6px;min-height:32px;font-size:12.5px;color:var(--ds-text-2);}',
    '.ds-soul-textarea{width:100%;min-height:110px;resize:vertical;display:block;}',
    '.ds-soul-search{flex:1 1 200px;display:flex;align-items:center;gap:4px;min-width:0;position:relative;}',
    '.ds-soul-search .ds-soul-input{flex:1 1 auto;width:auto;padding-left:30px;}',
    '.ds-soul-search__icon{position:absolute;left:9px;top:50%;transform:translateY(-50%);width:14px;height:14px;color:var(--ds-deco);pointer-events:none;}',
    '.ds-soul-search__clear{position:absolute;right:4px;top:50%;transform:translateY(-50%);width:24px;height:24px;padding:0;border:none;border-radius:6px;background:transparent;color:var(--ds-text-3);font:inherit;font-size:15px;line-height:1;cursor:pointer;}',
    '.ds-soul-search__clear:hover{background:var(--ds-hover);color:var(--ds-text-1);}',
    '.ds-soul-check{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--ds-text-1);cursor:pointer;user-select:none;}',
    '.ds-soul-check input{width:15px;height:15px;margin:0;accent-color:var(--ds-accent);cursor:pointer;}',
    /* Count sits at the right end of the filter row (small width) or on its own line. */
    '.ds-soul-resultline{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center;justify-content:space-between;margin:0;font-size:12px;color:var(--ds-text-2);flex:1 1 auto;min-width:0;}',
    '.ds-soul-resultline__count{white-space:nowrap;margin-left:auto;}',
    '.ds-soul-pager{display:inline-flex;align-items:center;gap:6px;}',

    /* ---------- banners ---------- */
    '.ds-soul-banner{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center;justify-content:space-between;border:1px solid var(--ds-danger);border-radius:10px;padding:10px 12px;margin-bottom:12px;background:var(--ds-bg-1);}',
    '.ds-soul-banner__body{flex:1 1 260px;min-width:0;}',
    '.ds-soul-banner__title{font-weight:700;color:var(--ds-danger);font-size:13px;}',
    '.ds-soul-banner__text{font-size:12.5px;margin-top:2px;overflow-wrap:anywhere;}',
    '.ds-soul-banner--warn{border-color:var(--ds-warn);}',
    '.ds-soul-banner--warn .ds-soul-banner__title{color:var(--ds-warn);}',
    '.ds-soul-stale{opacity:.78;}',

    /* ---------- item list ---------- */
    '.ds-soul-list{display:flex;flex-direction:column;gap:10px;}',
    '.ds-soul-card{background:var(--ds-bg-2);border:1px solid var(--ds-border-1);border-radius:10px;padding:12px 14px;min-width:0;}',
    '.ds-soul-card:hover{border-color:var(--ds-border-2);}',
    '.ds-soul-card--pending{border-color:var(--ds-warn);}',
    '.ds-soul-card--archived{opacity:.82;}',
    '.ds-soul-card--blocked{border-color:var(--ds-danger);}',
    '.ds-soul-card__top{display:flex;flex-wrap:wrap;gap:6px 8px;align-items:center;margin-bottom:8px;}',
    '.ds-soul-card__id{font-size:12px;color:var(--ds-deco);font-variant-numeric:tabular-nums;flex:none;}',
    '.ds-soul-card__spacer{flex:1 1 auto;}',
    '.ds-soul-card__content{white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px;line-height:1.62;margin:0 0 10px;color:var(--ds-text-1);max-width:640px;}',
    '.ds-soul-card__content--clamped{display:-webkit-box;-webkit-line-clamp:5;-webkit-box-orient:vertical;overflow:hidden;}',
    '.ds-soul-expand{padding:0;margin:0;border:none;background:transparent;color:var(--ds-text-3);font:inherit;font-size:12.5px;cursor:pointer;display:inline-block;}',
    '.ds-soul-expand:hover{color:var(--ds-text-1);text-decoration:underline;}',
    '.ds-soul-expand:focus-visible{outline:2px solid var(--ds-focus);outline-offset:2px;border-radius:3px;}',
    '.ds-soul-card__content--raw{font-size:13px;background:var(--ds-bg-1);border-radius:8px;padding:8px 10px;}',
    '.ds-soul-card__keys{display:flex;flex-wrap:wrap;gap:4px;margin:0 0 8px;}',
    '.ds-soul-meta{display:flex;flex-wrap:wrap;align-items:center;font-size:12px;color:var(--ds-text-3);margin-bottom:10px;}',
    '.ds-soul-meta b{font-weight:600;color:var(--ds-text-2);}',
    '.ds-soul-meta__item{overflow-wrap:anywhere;}',
    '.ds-soul-meta__sep{color:var(--ds-border-2);margin:0 6px;}',
    '.ds-soul-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;font-size:11.5px;}',
    /* Text-weight actions: a hairline above them would read as another card edge. */
    '.ds-soul-actions{display:flex;flex-wrap:wrap;gap:14px;align-items:center;padding-top:0;}',
    /* Key/value rows inside folds: labels keep their width, controls size to content. */
    '.ds-soul-kv__v{display:flex;flex-wrap:wrap;gap:8px;align-items:center;}',
    '.ds-soul-kv__v>*{flex:0 0 auto;}',
    '.ds-soul-kv__v .ds-soul-input,.ds-soul-kv__v .ds-soul-select{flex:1 1 160px;min-width:0;}',
    /* Mode fold: one row per project/session, segmented control on the right. */
    '.ds-soul-modes__list{display:flex;flex-direction:column;gap:8px;margin:0 0 14px;}',
    '.ds-soul-modes__row{display:flex;flex-wrap:wrap;gap:10px;align-items:center;}',
    '.ds-soul-modes__name{color:var(--ds-text-2);font-size:13px;min-width:80px;}',
    '.ds-soul-modes__input{flex:1 1 200px;min-width:0;max-width:320px;}',
    '.ds-soul-mode-badge{color:var(--ds-text-1);font-size:13px;}',
    /* Buttons that sit directly in a kv grid keep their natural width instead of filling the cell. */
    '.ds-soul-kv-grid>.ds-soul-btn{justify-self:start;align-self:center;min-width:0;}',
    /* Card actions are quiet text buttons; the bordered kit is for dialogs and the header. */
    '.ds-soul-actions .ds-soul-btn{background:transparent;border-color:transparent;padding:0;min-height:20px;font-size:13px;color:var(--ds-text-2);}',
    '.ds-soul-actions .ds-soul-btn:hover:not(:disabled){background:transparent;border-color:transparent;color:var(--ds-text-1);text-decoration:underline;text-underline-offset:2px;}',
    '.ds-soul-actions .ds-soul-btn--danger{color:var(--ds-text-2);}',
    '.ds-soul-actions .ds-soul-btn--danger:hover:not(:disabled){background:transparent;color:var(--ds-danger);}',
    '.ds-soul-actions .ds-soul-btn--danger-solid{background:transparent;color:var(--ds-danger);}',
    '.ds-soul-card__actions .ds-soul-card__spacer{flex:1 1 auto;}',
    '.ds-soul-reason{border-left:2px solid var(--ds-warn);padding:2px 0 2px 8px;margin:0 0 8px;font-size:12px;color:var(--ds-text-2);overflow-wrap:anywhere;}',
    '.ds-soul-reason--sensitive{border-left-color:var(--ds-danger);}',
    '.ds-soul-preview{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--ds-bg-1);border:1px dashed var(--ds-border-2);border-radius:8px;padding:8px 10px;font-size:12.5px;color:var(--ds-text-1);margin:0 0 8px;}',
    '.ds-soul-chips{display:flex;flex-wrap:wrap;gap:4px;margin:0 0 8px;}',

    /* ---------- empty / loading / error ---------- */
    '.ds-soul-empty{border:1px dashed var(--ds-border-2);border-radius:10px;padding:32px 16px;text-align:center;color:var(--ds-text-3);font-size:13px;}',
    '.ds-soul-empty__title{font-weight:600;color:var(--ds-text-1);margin-bottom:6px;font-size:13.5px;}',
    '.ds-soul-state{padding:32px 4px;text-align:center;color:var(--ds-text-3);font-size:13px;}',
    '.ds-soul-state__title{font-weight:600;color:var(--ds-text-1);font-size:13.5px;margin-bottom:6px;overflow-wrap:anywhere;}',
    '.ds-soul-state__hint{margin:0 0 12px;overflow-wrap:anywhere;}',
    '.ds-soul-skeleton{display:flex;flex-direction:column;gap:10px;}',
    '.ds-soul-skeleton__row{height:64px;border-radius:12px;background:linear-gradient(90deg,var(--ds-bg-2) 25%,var(--ds-border-1) 50%,var(--ds-bg-2) 75%);background-size:200% 100%;animation:ds-soul-shimmer 1.3s ease infinite;}',
    '@keyframes ds-soul-shimmer{0%{background-position:200% 0;}100%{background-position:-200% 0;}}',
    '.ds-soul-spinner{width:16px;height:16px;border-radius:50%;border:2px solid var(--ds-accent);border-right-color:transparent;display:inline-block;animation:ds-soul-spin .7s linear infinite;vertical-align:middle;flex:none;}',
    '.ds-soul-loading-line{display:inline-flex;align-items:center;gap:6px;color:var(--ds-text-2);font-size:12px;}',

    /* ---------- raw session chips ---------- */
    '.ds-soul-sessionbar{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:10px;}',
    '.ds-soul-session-chip{display:inline-flex;align-items:center;gap:5px;border:1px solid var(--ds-border-1);border-radius:8px;background:var(--ds-bg-2);color:var(--ds-text-1);padding:3px 8px;font-size:11.5px;cursor:pointer;max-width:100%;min-height:26px;}',
    '.ds-soul-session-chip:hover{border-color:var(--ds-accent);}',
    '.ds-soul-session-chip:focus-visible{outline:2px solid var(--ds-accent);outline-offset:2px;}',
    '.ds-soul-session-chip--active{background:var(--ds-accent);border-color:var(--ds-accent);color:var(--ds-on-accent);font-weight:600;}',
    '.ds-soul-session-chip__id{max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,"Liberation Mono",monospace;}',
    '.ds-soul-session-chip__n{opacity:.8;font-variant-numeric:tabular-nums;}',

    /* ---------- maintenance footer ---------- */
    '.ds-soul-maint{display:flex;flex-direction:column;gap:0;}',
    '.ds-soul-maint__group{padding:10px 0;border-top:1px solid var(--ds-border-1);}',
    '.ds-soul-maint__group:first-of-type{border-top:none;padding-top:2px;}',
    '.ds-soul-maint__head{font-weight:600;font-size:12.5px;margin-bottom:4px;}',
    '.ds-soul-maint__hint{color:var(--ds-text-2);font-size:12px;margin:0 0 8px;}',
    '.ds-soul-maint__row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;}',
    '.ds-soul-hidden-file{position:absolute;width:1px;height:1px;opacity:0;overflow:hidden;pointer-events:none;}',
    '.ds-soul-inline-warn{color:var(--ds-warn);font-size:12px;margin-left:4px;}',
    '.ds-soul-failure-banner{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:8px 10px;margin:0 0 10px;border:1px solid var(--ds-danger,#c62828);border-radius:8px;background:var(--ds-bg-2);color:var(--ds-text-1);font-size:12.5px;}',
    '.ds-soul-failure-banner__text{flex:1 1 220px;overflow-wrap:anywhere;}',
    '.ds-soul-inline-danger{color:var(--ds-danger);font-size:12px;margin-left:4px;}',

    /* ---------- modal ---------- */
    '.ds-soul-backdrop{position:fixed;inset:0;z-index:2147483000;background:rgba(10,14,22,.55);display:flex;align-items:flex-start;justify-content:center;padding:32px 14px;overflow-y:auto;}',
    '.ds-soul-modal{background:var(--ds-bg-1);color:var(--ds-text-1);border:1px solid var(--ds-border-2);border-radius:14px;box-shadow:0 18px 60px rgba(0,0,0,.35);width:100%;max-width:640px;margin:auto 0;padding:16px 18px 14px;outline:none;text-align:left;}',
    '.ds-soul-modal--wide{max-width:820px;}',
    '.ds-soul-modal__head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:10px;}',
    '.ds-soul-modal__title{margin:0;font-size:16px;font-weight:700;line-height:1.3;overflow-wrap:anywhere;}',
    '.ds-soul-modal:focus-visible{outline:2px solid var(--ds-accent);outline-offset:2px;}',
    '.ds-soul-modal__body{font-size:13px;line-height:1.55;overflow-wrap:anywhere;}',
    '.ds-soul-modal__body p{margin:0 0 8px;}',
    '.ds-soul-modal__body p:last-child{margin-bottom:0;}',
    '.ds-soul-modal__note{border-left:3px solid var(--ds-warn);padding:2px 0 2px 9px;margin:10px 0 0;font-size:12.5px;color:var(--ds-text-1);}',
    '.ds-soul-modal__note--danger{border-left-color:var(--ds-danger);color:var(--ds-danger);}',
    '.ds-soul-modal__foot{display:flex;flex-wrap:wrap;gap:8px;justify-content:flex-end;align-items:center;margin-top:14px;padding-top:10px;border-top:1px solid var(--ds-border-1);}',
    '.ds-soul-modal__foot .ds-soul-card__spacer{flex:1 1 auto;}',
    '.ds-soul-form{display:flex;flex-direction:column;gap:10px;}',
    '.ds-soul-form__row{display:flex;flex-wrap:wrap;gap:10px 14px;}',
    '.ds-soul-form__row > .ds-soul-form__field{flex:1 1 180px;}',
    '.ds-soul-form__field{display:flex;flex-direction:column;gap:4px;min-width:0;}',
    '.ds-soul-form__label{font-size:12px;font-weight:600;color:var(--ds-text-1);display:flex;flex-wrap:wrap;gap:4px 6px;align-items:baseline;}',
    '.ds-soul-form__label em{font-style:normal;font-weight:400;color:var(--ds-text-2);font-size:11.5px;}',
    '.ds-soul-form__hint{font-size:11.5px;color:var(--ds-text-2);margin:0;overflow-wrap:anywhere;}',
    '.ds-soul-form__error{font-size:12px;color:var(--ds-danger);margin:0;overflow-wrap:anywhere;}',
    '.ds-soul-form__field .ds-soul-input,.ds-soul-form__field .ds-soul-select{width:100%;max-width:100%;}',
    '.ds-soul-form__area textarea{min-height:140px;}',
    '.ds-soul-form__errorbox{border:1px solid var(--ds-danger);border-radius:8px;padding:6px 10px;font-size:12.5px;color:var(--ds-danger);overflow-wrap:anywhere;}',
    '.ds-soul-form__latest{border:1px solid var(--ds-warn);border-radius:8px;padding:8px 10px;font-size:12.5px;background:var(--ds-bg-2);overflow-wrap:anywhere;}',
    '.ds-soul-form__latest__title{font-weight:700;margin-bottom:4px;}',
    '.ds-soul-form__latest__content{white-space:pre-wrap;overflow-wrap:anywhere;margin-bottom:6px;}',
    '.ds-soul-form__actions{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:6px;}',
    '.ds-soul-form__warnbox{border:1px solid var(--ds-warn);border-radius:8px;padding:6px 10px;font-size:12.5px;color:var(--ds-warn);overflow-wrap:anywhere;}',
    '.ds-soul-form__note{border:1px solid var(--ds-border-1);background:var(--ds-bg-2);border-radius:8px;padding:6px 10px;font-size:12px;color:var(--ds-text-2);}',
    '.ds-soul-checkrow{display:flex;flex-wrap:wrap;gap:8px;align-items:center;}',
    '.ds-soul-confirm-check{border:1px solid var(--ds-border-1);background:var(--ds-bg-2);border-radius:8px;padding:8px 10px;margin-top:10px;}',
    '.ds-soul-report-table{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px;margin:0 0 10px;}',
    '.ds-soul-report-cell{background:var(--ds-bg-2);border:1px solid var(--ds-border-1);border-radius:9px;padding:8px 10px;}',
    '.ds-soul-report-cell__label{font-size:11.5px;color:var(--ds-text-2);}',
    '.ds-soul-report-cell__value{font-size:17px;font-weight:700;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;}',
    '.ds-soul-report-kv{display:flex;gap:8px;font-size:12.5px;padding:2px 0;overflow-wrap:anywhere;}',
    '.ds-soul-report-kv__k{color:var(--ds-text-2);flex:none;min-width:120px;}',
    '.ds-soul-report-notes{margin:8px 0 0;padding:8px 10px;background:var(--ds-bg-2);border-radius:8px;font-size:12px;max-height:220px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;}',
    '.ds-soul-report-notes__title{font-weight:600;margin-bottom:4px;}',

    /* ---------- history ---------- */
    '.ds-soul-history{display:flex;flex-direction:column;gap:8px;max-height:56vh;overflow-y:auto;padding-right:2px;}',
    '.ds-soul-hist{border:1px solid var(--ds-border-1);border-radius:10px;padding:9px 11px;background:var(--ds-bg-2);}',
    '.ds-soul-hist__head{display:flex;flex-wrap:wrap;gap:4px 8px;align-items:center;margin-bottom:5px;font-size:12px;}',
    '.ds-soul-hist__op{font-weight:700;color:var(--ds-text-1);}',
    '.ds-soul-hist__meta{color:var(--ds-text-2);font-size:11.5px;}',
    '.ds-soul-hist__snapshot{background:var(--ds-bg-1);border:1px solid var(--ds-border-1);border-radius:8px;padding:7px 9px;font-size:12.5px;overflow-wrap:anywhere;}',
    '.ds-soul-hist__content{white-space:pre-wrap;overflow-wrap:anywhere;margin-bottom:5px;}',
    '.ds-soul-hist__content--clamped{display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;}',
    '.ds-soul-hist__kv{display:flex;flex-wrap:wrap;gap:3px 12px;color:var(--ds-text-2);font-size:11.5px;}',
    '.ds-soul-hist__foot{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end;margin-top:6px;}',
    '.ds-soul-current{border:1px solid var(--ds-accent);border-radius:10px;padding:9px 11px;background:var(--ds-bg-1);}',
    '.ds-soul-current__title{font-weight:700;font-size:12.5px;color:var(--ds-accent);margin-bottom:4px;}',

    /* ---------- toasts ---------- */
    '.ds-soul-toasts{position:fixed;right:16px;bottom:16px;z-index:2147483100;display:flex;flex-direction:column;gap:8px;max-width:min(420px,calc(100vw - 32px));pointer-events:none;}',
    '.ds-soul-toast{pointer-events:auto;display:flex;align-items:flex-start;gap:8px;background:var(--ds-bg-1);color:var(--ds-text-1);border:1px solid var(--ds-border-2);border-left-width:4px;border-radius:9px;padding:9px 12px;box-shadow:0 8px 28px rgba(0,0,0,.22);font-size:12.5px;line-height:1.5;overflow-wrap:anywhere;animation:ds-soul-toast-in .16s ease-out;}',
    '.ds-soul-toast--success{border-left-color:var(--ds-success);}',
    '.ds-soul-toast--error{border-left-color:var(--ds-danger);}',
    '.ds-soul-toast--warn{border-left-color:var(--ds-warn);}',
    '.ds-soul-toast--info{border-left-color:var(--ds-accent);}',
    '.ds-soul-toast-group{display:flex;flex-direction:column;gap:8px;align-items:flex-end;pointer-events:none;}',
    '.ds-soul-toast-group:empty{display:none;}',
    '.ds-soul-toast__text{flex:1 1 auto;min-width:0;}',
    '.ds-soul-toast__close{border:none;background:transparent;color:var(--ds-text-2);cursor:pointer;font-size:15px;line-height:1;padding:0 2px;flex:none;}',
    '.ds-soul-toast__close:hover{color:var(--ds-text-1);}',
    '@keyframes ds-soul-toast-in{from{transform:translateY(6px);opacity:0;}to{transform:translateY(0);opacity:1;}}',

    /* ---------- card badges / star ---------- */
    /* The card header stays quiet: a hairline chip and a mono id, no filled tag rows. */
    '.ds-soul-card__top .ds-soul-badge{border-radius:6px;padding:0 7px;line-height:18px;font-size:11px;font-weight:400;background:var(--ds-bg-1);color:var(--ds-text-3);border-color:var(--ds-border-1);}',
    '.ds-soul-badge--scope{font-weight:400;}',
    '.ds-soul-star{flex:none;width:24px;height:24px;padding:0;margin-left:auto;border:none;border-radius:6px;background:transparent;color:var(--ds-deco);font-size:15px;line-height:1;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;}',
    '.ds-soul-star:hover:not(:disabled){background:var(--ds-hover);color:var(--ds-text-2);}',
    '.ds-soul-star:disabled{opacity:.6;cursor:not-allowed;}',
    '.ds-soul-star--on{color:var(--ds-warn);}',
    '.ds-soul-star--on:hover:not(:disabled){color:var(--ds-warn);}',

    /* ---------- footer folds ---------- */
    '.ds-soul-folds{padding:8px 16px 16px;}',
    '.ds-soul-fold{border:1px solid var(--ds-border-1);border-radius:10px;margin-top:8px;background:transparent;}',
    '.ds-soul-fold__head{list-style:none;cursor:pointer;user-select:none;display:flex;align-items:center;gap:8px;padding:10px 14px;font-size:13px;color:var(--ds-text-1);}',
    '.ds-soul-fold__head::-webkit-details-marker{display:none;}',
    '.ds-soul-fold__head::before{content:"\\25B8";display:inline-block;font-size:10px;color:var(--ds-deco);transition:transform .12s ease;}',
    '.ds-soul-fold[open] .ds-soul-fold__head::before{transform:rotate(90deg);}',
    '.ds-soul-fold__head:hover{background:var(--ds-hover);}',
    '.ds-soul-fold__body{padding:0 14px 12px;border-top:1px solid var(--ds-border-1);margin-top:2px;padding-top:10px;}',
    '.ds-soul-fold__hint{color:var(--ds-text-3);font-size:12px;margin:0 0 10px;}',

    /* ---------- responsive ---------- */
    '@media (max-width:640px){',
    '  .ds-soul-root{border-radius:12px;}',
    '  .ds-soul-shell{padding:14px 12px 10px;}',
    '  .ds-soul-shell__banner,.ds-soul-shell__body{padding:0 12px;}',
    '  .ds-soul-modebar,.ds-soul-catsbar{margin-left:-12px;margin-right:-12px;padding-left:12px;padding-right:12px;}',
    '  .ds-soul-folds{padding:6px 12px 12px;}',
    '  .ds-soul-title{font-size:21px;}',
    '  .ds-soul-input--search{width:100%;max-width:100%;}',
    '  .ds-soul-search{flex:1 1 100%;}',
    '  .ds-soul-field{flex:1 1 auto;}',
    '  .ds-soul-select{max-width:100%;}',
    '  .ds-soul-filters{gap:6px;}',
    '  .ds-soul-resultline{justify-content:flex-start;}',
    '  .ds-soul-backdrop{padding:10px 8px;}',
    '  .ds-soul-modal{padding:13px 13px 12px;}',
    '  .ds-soul-stats{grid-template-columns:repeat(auto-fit,minmax(92px,1fr));}',
    '  .ds-soul-toasts{right:8px;bottom:8px;left:8px;max-width:none;}',
    '}',
    '@media (prefers-reduced-motion:reduce){',
    '  .ds-soul-root .ds-soul-spinner,.ds-soul-root .ds-soul-btn__spinner,.ds-soul-root .ds-soul-skeleton__row,.ds-soul-root .ds-soul-toast{animation:none !important;}',
    '}'
  ].join('\n');

  /**
   * Inject the stylesheet once per document. Safe to call repeatedly and safe when
   * there is no DOM yet (returns false).
   */
  DS.ensureStyles = function ensureStyles() {
    try {
      if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return false;
      if (document.getElementById && document.getElementById(DS.STYLE_ID)) return true;
      var head = document.head || document.documentElement;
      if (!head || typeof head.appendChild !== 'function') return false;
      var el = document.createElement('style');
      el.setAttribute('data-ds-soul-style', '1');
      if ('id' in el) el.id = DS.STYLE_ID;
      el.textContent = CSS;
      head.appendChild(el);
      return true;
    } catch (e) { return false; }
  };

  DS.CSS = CSS;
})();
