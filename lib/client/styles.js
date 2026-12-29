/*
 * dsh-soul admin page — stylesheet (classic script, loaded before the entry script).
 *
 * Layer order matters here: this file is a *skin* on top of a host that ships its own
 * button/input/heading rules, so every rule below is written in this order
 *   1. semantic variables on .ds-soul-root (mapped onto real DSH theme aliases)
 *   2. an explicit control reset, so inherited host styles cannot leak in
 *   3. rebuilt component rules with a root-scoped class selector
 * Component rules only ever reference our own --ds-* names; the host aliases appear
 * exactly once, in the token block, so a theme change is a one-line edit.
 */
(function () {
  'use strict';
  var w = typeof window !== 'undefined' ? window : null;
  if (!w) return;
  var DS = w.__DshSoul = w.__DshSoul || {};
  if (DS.STYLE_ID) return; // already evaluated
  DS.STYLE_ID = 'ds-soul-style';

  var CSS = `/* ---------- 1. semantic tokens ----------
   Every --ds-* below maps to one host alias (verified in the installed app.asar) and
   carries a literal fallback for hosts whose theme does not define it. The fallbacks are
   the host's dark "neutral-bluish" palette. */
.ds-soul-root{
  --ds-accent: var(--dsw-alias-state-business-primary, #3B82F6);
  --ds-bg-1: var(--dsw-alias-bg-layer-1, #232324);
  --ds-bg-2: var(--dsw-alias-bg-layer-2, #2c2c2e);
  --ds-bg-3: var(--dsw-alias-bg-layer-3, #353638);
  --ds-border: var(--dsw-alias-border-l1, rgba(255,255,255,.06));
  --ds-border-strong: var(--dsw-alias-border-l2, rgba(255,255,255,.12));
  --ds-text-1: var(--dsw-alias-label-primary, #f9fafb);
  --ds-text-2: var(--dsw-alias-label-secondary, #cfd3d6);
  --ds-text-3: var(--dsw-alias-label-caption, #adb2b8);
  --ds-success: var(--dsw-alias-state-success-primary, #22c55e);
  --ds-danger: var(--dsw-alias-state-error-primary, #e5484d);
  --ds-warning: var(--dsw-alias-state-warn-primary, #f59e0b);
  /* accent as a wash and as text: the fill itself is too dark for small text on bg-1,
     so labels mix towards white once, here, and every rule just uses --ds-accent-text. */
  --ds-accent-soft: color-mix(in srgb, var(--ds-accent) 18%, transparent);
  --ds-accent-text: color-mix(in srgb, var(--ds-accent) 72%, #ffffff);
  --ds-hover: var(--dsw-alias-interactive-bg-hover, rgba(255,255,255,.06));
  --ds-on-accent: var(--dsw-alias-label-primary-inverted, #ffffff);
  --ds-radius: 12px;
  --ds-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;

  container-type: inline-size;
  container-name: soul;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: 100%;
  max-width: 720px;
  margin: 0 auto;
  overflow: hidden;
  border: 1px solid var(--ds-border);
  border-radius: var(--ds-radius);
  background: var(--ds-bg-1);
  color: var(--ds-text-1);
  font-family: inherit;
  font-size: 13.5px;
  line-height: 1.5;
  text-align: left;
}
/* ---------- 2. control reset ----------
   The host stylesheet styles bare button/input/h1 elements inside the panel. Reset them
   here so the component rules below start from the same baseline on every host. */.ds-soul-root, .ds-soul-root *, .ds-soul-root *::before, .ds-soul-root *::after{ box-sizing: border-box; }
.ds-soul-root h1, .ds-soul-root h2, .ds-soul-root h3, .ds-soul-root h4, .ds-soul-root p, .ds-soul-root ul, .ds-soul-root ol{ margin: 0; padding: 0; font: inherit; font-weight: inherit; }
.ds-soul-root ul, .ds-soul-root ol{ list-style: none; }
.ds-soul-root button, .ds-soul-root input, .ds-soul-root select, .ds-soul-root textarea, .ds-soul-root summary{
  margin: 0; font: inherit; color: inherit; background: none; border: 0; border-radius: 0;
  box-shadow: none; appearance: none; -webkit-appearance: none;
}
.ds-soul-root button{ cursor: pointer; }
.ds-soul-root button:disabled{ cursor: not-allowed; opacity: .55; }
.ds-soul-root summary{ cursor: pointer; list-style: none; }
.ds-soul-root summary::-webkit-details-marker{ display: none; }
.ds-soul-root :focus-visible{ outline: 2px solid var(--ds-accent); outline-offset: 2px; border-radius: 6px; }
.ds-soul-root ::selection{ background: var(--ds-accent); color: var(--ds-on-accent); }
/* ---------- 3. components ---------- */
.ds-soul-root .ds-soul-shell{ display: flex; flex-direction: column; }
/* header: title + count + health on the left, a quiet refresh and the primary add on the right */
.ds-soul-root .ds-soul-header{ display: flex; align-items: center; gap: 10px; padding: 14px 16px; border-bottom: 1px solid var(--ds-border); }
.ds-soul-root .ds-soul-header__title{ display: flex; align-items: center; gap: 8px; flex: 1 1 auto; min-width: 0; }
.ds-soul-root .ds-soul-title{ font-size: 17px; font-weight: 600; letter-spacing: -.01em; color: var(--ds-text-1); }
.ds-soul-root .ds-soul-count{ font-size: 12px; color: var(--ds-text-3); font-variant-numeric: tabular-nums; }
.ds-soul-root .ds-soul-header-actions{ display: flex; align-items: center; gap: 8px; flex: 0 0 auto; }
.ds-soul-root .ds-soul-statustext{ display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-dot{ width: 7px; height: 7px; border-radius: 50%; background: var(--ds-text-3); flex: 0 0 auto; }
.ds-soul-root .ds-soul-dot--ok{ background: var(--ds-success); }
.ds-soul-root .ds-soul-dot--stale{ background: var(--ds-warning); }
.ds-soul-root .ds-soul-dot--error{ background: var(--ds-danger); }
.ds-soul-root .ds-soul-dot--loading{ background: var(--ds-text-3); }
/* buttons: one quiet base, one primary fill, and a few text-level variants */
.ds-soul-root .ds-soul-btn{
  display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 10px;
  border: 1px solid var(--ds-border); border-radius: 8px; background: var(--ds-bg-2);
  font-size: 12.5px; color: var(--ds-text-2); white-space: nowrap;
  transition: background .15s ease, color .15s ease, border-color .15s ease;
}
.ds-soul-root .ds-soul-btn:hover{ background: var(--ds-hover); color: var(--ds-text-1); }
.ds-soul-root .ds-soul-btn--primary{ background: var(--ds-accent); border-color: transparent; color: var(--ds-on-accent); font-weight: 500; }
.ds-soul-root .ds-soul-btn--primary:hover{ background: var(--ds-accent); color: var(--ds-on-accent); filter: brightness(1.06); }
.ds-soul-root .ds-soul-btn--plain{ background: none; border-color: transparent; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-btn--plain:hover{ background: var(--ds-hover); color: var(--ds-text-1); }
.ds-soul-root .ds-soul-btn--ghost{ background: none; border-color: transparent; color: var(--ds-text-2); height: 26px; padding: 0 6px; }
.ds-soul-root .ds-soul-btn--ghost:hover{ background: var(--ds-hover); color: var(--ds-text-1); }
.ds-soul-root .ds-soul-btn--sm{ height: 26px; padding: 0 8px; font-size: 12px; }
.ds-soul-root .ds-soul-btn--danger{ color: var(--ds-text-1); border-color: var(--ds-danger); background: none; }
.ds-soul-root .ds-soul-btn--danger:hover{ background: var(--ds-bg-3); color: var(--ds-text-1); border-color: var(--ds-danger); }
.ds-soul-root .ds-soul-btn--danger:disabled{ color: var(--ds-text-3); border-color: var(--ds-border); background: none; }
.ds-soul-root .ds-soul-btn--danger-solid{ background: var(--ds-danger); border-color: transparent; color: var(--ds-on-accent); }
.ds-soul-root .ds-soul-btn--outline{ background: none; border-color: var(--ds-border-strong); color: var(--ds-text-2); }
.ds-soul-root .ds-soul-btn--outline:hover{ background: var(--ds-hover); color: var(--ds-text-1); }
.ds-soul-root .ds-soul-btn--neutral{ background: none; border-color: transparent; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-btn--neutral:hover{ background: var(--ds-hover); color: var(--ds-text-2); }
.ds-soul-root .ds-soul-iconbtn{ display: grid; place-items: center; width: 30px; height: 30px; border-radius: 8px; border: 1px solid transparent; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-iconbtn:hover{ background: var(--ds-hover); color: var(--ds-text-1); }
.ds-soul-root .ds-soul-icon{ display: block; width: 15px; height: 15px; }
.ds-soul-root .ds-soul-linkbtn{ font-size: 12px; color: var(--ds-accent); padding: 0 2px; height: 22px; border-radius: 6px; }
.ds-soul-root .ds-soul-linkbtn:hover{ text-decoration: underline; text-underline-offset: 2px; }
/* view bar: 全部|工作|角色 on the left (client-side filter), the read-only origin line under it */
.ds-soul-root .ds-soul-viewbar{ display: flex; flex-direction: column; gap: 8px; padding: 12px 16px 10px; border-bottom: 1px solid var(--ds-border); }
.ds-soul-root .ds-soul-viewbar__row{ display: flex; align-items: center; gap: 8px; }
.ds-soul-root .ds-soul-seg{ display: inline-flex; align-items: center; gap: 2px; padding: 2px; border-radius: 9px; background: var(--ds-bg-2); border: 1px solid var(--ds-border); }
.ds-soul-root .ds-soul-seg__item{
  height: 24px; padding: 0 10px; border: 1px solid transparent; border-radius: 7px; font-size: 12.5px;
  color: var(--ds-text-3); white-space: nowrap; transition: background .12s ease, color .12s ease, border-color .12s ease;
}
.ds-soul-root .ds-soul-seg__item:hover{ color: var(--ds-text-2); }
.ds-soul-root .ds-soul-seg__item--on{ background: var(--ds-accent); border-color: transparent; color: var(--ds-on-accent); font-weight: 600; }
/* 视图筛选的选中态走中性：分类栏才是主色填充，两块主色上下相邻会把顶栏压过分类栏。 */
.ds-soul-root .ds-soul-seg--view .ds-soul-seg__item--on{
  background: var(--ds-bg-3); border-color: var(--ds-border-strong); color: var(--ds-text-1);
}
.ds-soul-root .ds-soul-origin{ display: flex; align-items: center; gap: 4px; flex-wrap: wrap; font-size: 12px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-origin__strong{ color: var(--ds-text-1); font-weight: 500; }
.ds-soul-root .ds-soul-origin__scope{ color: var(--ds-text-2); }
/* category strip: counts next to labels, zero-counts muted, a right-edge fade while overflowing */
.ds-soul-root .ds-soul-catsbar{ position: relative; padding: 10px 16px; border-bottom: 1px solid var(--ds-border); }
.ds-soul-root .ds-soul-cats{ display: flex; align-items: stretch; overflow-x: auto; scrollbar-width: none; -ms-overflow-style: none; border: 1px solid var(--ds-border); border-radius: var(--ds-radius); background: var(--ds-bg-2); }
.ds-soul-root .ds-soul-cats::-webkit-scrollbar{ display: none; }
.ds-soul-root .ds-soul-cat{
  display: inline-flex; flex: 0 0 auto; flex-direction: column; align-items: center; justify-content: center; gap: 1px;
  height: 52px; padding: 0 14px; border: 0; border-radius: 0; background: none;
  font-size: 13px; color: var(--ds-text-2); white-space: nowrap;
}
.ds-soul-root .ds-soul-cat + .ds-soul-cat{ border-left: 1px solid var(--ds-border); }
.ds-soul-root .ds-soul-cat:hover{ background: var(--ds-hover); color: var(--ds-text-1); }
.ds-soul-root .ds-soul-cat--on{ background: var(--ds-accent); border-color: transparent; color: var(--ds-on-accent); font-weight: 500; }
.ds-soul-root .ds-soul-cat--zero{ color: var(--ds-text-3); }
.ds-soul-root .ds-soul-cat__n{ font-size: 12px; color: var(--ds-text-3); font-variant-numeric: tabular-nums; }
.ds-soul-root .ds-soul-cat--on .ds-soul-cat__n{ color: var(--ds-on-accent); opacity: .85; }
.ds-soul-root .ds-soul-cat--attn .ds-soul-cat__n{ color: var(--ds-warning); }
/* While the strip overflows, the right edge is masked so the row fades out instead of
   being sliced. A mask works on the text itself; a same-colour gradient overlay only
   painted a patch of the strip's own surface and faded nothing. */
.ds-soul-root .ds-soul-catsbar--fade{
  -webkit-mask-image: linear-gradient(90deg, #000 calc(100% - 28px), transparent);
  mask-image: linear-gradient(90deg, #000 calc(100% - 28px), transparent);
}
/* filters: search first, then the panel's own dropdowns, count on the right */
.ds-soul-root .ds-soul-filters{ display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 16px; }
.ds-soul-root .ds-soul-search{ position: relative; flex: 1 1 200px; min-width: 0; }
.ds-soul-root .ds-soul-input, .ds-soul-root .ds-soul-select, .ds-soul-root .ds-soul-textarea{
  width: 100%; height: 30px; padding: 0 10px; border: 1px solid var(--ds-border); border-radius: 8px;
  background: var(--ds-bg-3); color: var(--ds-text-1); font-size: 12.5px;
}
.ds-soul-root .ds-soul-input::placeholder, .ds-soul-root .ds-soul-textarea::placeholder{ color: var(--ds-text-3); }
.ds-soul-root .ds-soul-input:focus, .ds-soul-root .ds-soul-select:focus, .ds-soul-root .ds-soul-textarea:focus{ border-color: var(--ds-accent); outline: none; }
.ds-soul-root .ds-soul-input--search{ padding-right: 26px; }
.ds-soul-root .ds-soul-search__clear{ position: absolute; right: 5px; top: 50%; transform: translateY(-50%); width: 18px; height: 18px; border-radius: 50%; color: var(--ds-text-3); display: grid; place-items: center; font-size: 13px; line-height: 1; }
.ds-soul-root .ds-soul-search__clear:hover{ background: var(--ds-hover); color: var(--ds-text-1); }
/* 范围多选：summary 长得像下拉，展开后是带复选框的清单。 */
.ds-soul-root .ds-soul-scope{ position: relative; }
.ds-soul-root .ds-soul-scope__btn{ display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 10px; border: 1px solid var(--ds-border); border-radius: var(--ds-radius); background: var(--ds-bg-2); color: var(--ds-text-1); font: inherit; font-size: var(--ds-fs-md); cursor: pointer; list-style: none; }
.ds-soul-root .ds-soul-scope__btn::-webkit-details-marker{ display: none; }
.ds-soul-root .ds-soul-scope__btn:hover{ border-color: var(--ds-border-strong); }
.ds-soul-root .ds-soul-scope__btn:focus-visible{ outline: 2px solid var(--ds-accent); outline-offset: 1px; }
.ds-soul-root .ds-soul-scope__caret{ color: var(--ds-text-3); font-size: 10px; }
.ds-soul-root .ds-soul-scope__menu{ position: absolute; z-index: 20; top: calc(100% + 4px); left: 0; min-width: 190px; max-height: 260px; overflow: auto; padding: 6px; border: 1px solid var(--ds-border); border-radius: var(--ds-radius); background: var(--ds-bg-1); box-shadow: 0 8px 24px rgba(0,0,0,.35); }
.ds-soul-root .ds-soul-scope__opt{ display: flex; align-items: center; gap: 8px; min-height: 32px; padding: 6px 8px; border-radius: 6px; color: var(--ds-text-2); font-size: var(--ds-fs-md); cursor: pointer; }
.ds-soul-root .ds-soul-scope__opt:hover{ background: var(--ds-bg-2); color: var(--ds-text-1); }
.ds-soul-root .ds-soul-scope__opt input{ width: 14px; height: 14px; margin: 0; accent-color: var(--ds-accent); }
.ds-soul-root .ds-soul-select{ flex: 0 0 auto; width: auto; min-width: 78px; max-width: 180px; padding-right: 26px; cursor: pointer;
  background-image: linear-gradient(45deg, transparent 50%, var(--ds-text-3) 50%), linear-gradient(135deg, var(--ds-text-3) 50%, transparent 50%);
  background-position: calc(100% - 13px) 50%, calc(100% - 9px) 50%; background-size: 4px 4px, 4px 4px; background-repeat: no-repeat;
}
.ds-soul-root .ds-soul-select option{ background: var(--ds-bg-1); color: var(--ds-text-1); }
.ds-soul-root .ds-soul-textarea{ height: auto; min-height: 92px; padding: 8px 10px; line-height: 1.6; resize: vertical; }
.ds-soul-root .ds-soul-resultline{ display: flex; align-items: center; gap: 8px; margin-left: auto; font-size: 12px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-pager{ display: inline-flex; align-items: center; gap: 4px; }
/* list + cards: same surface for row cards and fold sections, separated by 12px of air */
.ds-soul-root .ds-soul-shell__body{ display: flex; flex-direction: column; }
.ds-soul-root .ds-soul-list{ display: flex; flex-direction: column; gap: 12px; padding: 0 16px 14px; }
.ds-soul-root .ds-soul-card{ display: flex; flex-direction: column; gap: 8px; padding: 14px 16px; border: 1px solid transparent; border-radius: var(--ds-radius); background: var(--ds-bg-2); }
.ds-soul-root .ds-soul-card:hover{ border-color: var(--ds-border); }
.ds-soul-root .ds-soul-card--archived{ opacity: .78; }
.ds-soul-root .ds-soul-card__top{ display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ds-soul-root .ds-soul-card__id{ font-size: 12px; color: var(--ds-text-3); font-variant-numeric: tabular-nums; }
.ds-soul-root .ds-soul-card__spacer{ flex: 1 1 auto; }
.ds-soul-root .ds-soul-badge{ font-size: 11.5px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-badge--scope{ padding: 1px 6px; border: 1px solid var(--ds-border-strong); border-radius: 6px; color: var(--ds-text-2); }
.ds-soul-root .ds-soul-badge--warn{ color: var(--ds-warning); }
.ds-soul-root .ds-soul-badge--danger{ color: var(--ds-danger); }
.ds-soul-root .ds-soul-badge--success{ color: var(--ds-success); }
.ds-soul-root .ds-soul-badge--kind{ color: var(--ds-text-3); }
.ds-soul-root .ds-soul-badge--muted{ color: var(--ds-text-3); }
.ds-soul-root .ds-soul-star{ width: 26px; height: 26px; border-radius: 6px; color: var(--ds-text-3); font-size: 15px; line-height: 1; display: grid; place-items: center; }
.ds-soul-root .ds-soul-star:hover{ background: var(--ds-hover); color: var(--ds-text-2); }
.ds-soul-root .ds-soul-star--on{ color: var(--ds-warning); }
/* 星标可点：清掉浏览器按钮默认样式，只留尺寸与颜色 */
.ds-soul-root .ds-soul-star--act{ border:0; background:transparent; padding:0; cursor:pointer; font-family:inherit; font-size:15px; }
.ds-soul-root .ds-soul-card__content{ font-size: 14px; line-height: 22px; color: var(--ds-text-1); white-space: pre-wrap; overflow-wrap: anywhere; }
.ds-soul-root .ds-soul-card__content--clamped{ display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.ds-soul-root .ds-soul-card__content--raw{ font-size: 12.5px; color: var(--ds-text-2); }
.ds-soul-root .ds-soul-expand{ align-self: flex-start; font-size: 12px; color: var(--ds-accent); padding: 0; height: 20px; }
.ds-soul-root .ds-soul-expand:hover{ text-decoration: underline; text-underline-offset: 2px; }
.ds-soul-root .ds-soul-card__keys{ display: flex; flex-wrap: wrap; gap: 6px; }
.ds-soul-root .ds-soul-card__keys .ds-soul-badge{ color: var(--ds-text-3); }
.ds-soul-root .ds-soul-meta{ display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; font-size: 12px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-meta__item{ display: inline-flex; gap: 4px; align-items: baseline; }
.ds-soul-root .ds-soul-meta__item b{ color: var(--ds-text-2); font-weight: 500; }
.ds-soul-root .ds-soul-meta__sep{ color: var(--ds-text-3); }
.ds-soul-root .ds-soul-mono{ font-family: var(--ds-mono); font-size: 11.5px; }
.ds-soul-root .ds-soul-card__actions, .ds-soul-root .ds-soul-actions{ display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.ds-soul-root .ds-soul-act{ height: 24px; padding: 0 6px; border-radius: 6px; font-size: 12px; color: var(--ds-accent); }
.ds-soul-root .ds-soul-act:hover{ background: var(--ds-hover); }
.ds-soul-root .ds-soul-act--danger{ color: var(--ds-danger); }
.ds-soul-root .ds-soul-act:disabled{ color: var(--ds-text-3); }
.ds-soul-root .ds-soul-reason{ font-size: 12px; color: var(--ds-text-2); }
.ds-soul-root .ds-soul-reason--sensitive{ color: var(--ds-danger); }
/* 待确认 / 已拦截：三行信息的窄卡。时间在左上，状态与原因并列，正文只有一段，动作在最下。 */
.ds-soul-root .ds-soul-wcard{
  display: flex; flex-direction: column; gap: 8px;
  padding: 12px 14px; border: 1px solid var(--ds-border); border-radius: 8px; background: var(--ds-bg-3);
}
.ds-soul-root .ds-soul-wcard + .ds-soul-wcard{ margin-top: 10px; }
.ds-soul-root .ds-soul-wcard__top{ display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ds-soul-root .ds-soul-wcard__chk{ width: 15px; height: 15px; margin: 0; flex: none; cursor: pointer; accent-color: var(--ds-accent); }
.ds-soul-root .ds-soul-wcard--pending{ cursor: pointer; }
.ds-soul-root .ds-soul-wcard--pending.ds-soul-wcard--checked{ border-color: var(--ds-accent); background: color-mix(in srgb, var(--ds-accent) 6%, var(--ds-bg-3)); }
.ds-soul-root .ds-soul-wcard__time{ font-size: 12px; color: var(--ds-text-3); font-variant-numeric: tabular-nums; }
.ds-soul-root .ds-soul-wcard__source{ margin: 2px 0 4px; color: var(--ds-text-3); word-break: break-word; }
.ds-soul-root .ds-soul-wcard__snip{
  font-size: 13.5px; line-height: 21px; color: var(--ds-text-2); white-space: pre-wrap; overflow-wrap: anywhere;
}
.ds-soul-root .ds-soul-wcard__snip--clamped{ display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.ds-soul-root .ds-soul-wcard__acts{ display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ds-soul-root .ds-soul-stale{ opacity: .92; }
/* empty + loading states */
.ds-soul-root .ds-soul-empty{ display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 44px 20px 40px; text-align: center; font-size: 12.5px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-empty__title{ font-size: 13px; color: var(--ds-text-2); }
.ds-soul-root .ds-soul-empty__action{ margin-top: 4px; }
.ds-soul-root .ds-soul-state{ display: flex; flex-direction: column; align-items: center; gap: 8px; padding: 44px 20px; text-align: center; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-state__title{ font-size: 13px; color: var(--ds-text-1); }
.ds-soul-root .ds-soul-state__hint{ font-size: 12.5px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-skeleton{ display: flex; flex-direction: column; gap: 12px; padding: 8px 16px 16px; }
.ds-soul-root .ds-soul-skeleton__row{ height: 62px; border-radius: var(--ds-radius); background: var(--ds-bg-2); animation: ds-soul-pulse 1.4s ease-in-out infinite; }
.ds-soul-root .ds-soul-loading-line{ display: flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--ds-text-3); padding: 4px 0 2px; }
.ds-soul-root .ds-soul-spinner, .ds-soul-root .ds-soul-btn__spinner{ width: 13px; height: 13px; border-radius: 50%; border: 2px solid var(--ds-border-strong); border-top-color: var(--ds-accent); animation: ds-soul-spin .8s linear infinite; }
@keyframes ds-soul-spin{ to{ transform: rotate(360deg); } }
@keyframes ds-soul-pulse{ 0%, 100%{ opacity: .55; }50%{ opacity: .9; } }
/* folds: 设置 / 模式设置 / 导入导出与维护 — same surface as row cards */
.ds-soul-root .ds-soul-folds{ display: flex; flex-direction: column; gap: 12px; padding: 2px 16px 16px; }
.ds-soul-root .ds-soul-fold{ border-radius: var(--ds-radius); background: var(--ds-bg-2); }
.ds-soul-root .ds-soul-fold__head{
  position: relative; display: flex; align-items: center; gap: 8px; padding: 12px 16px 12px 22px;
  font-size: 13px; font-weight: 400; color: var(--ds-text-2);
}
/* 3px 主色竖条标出折叠区标题，和列表里的卡片标题区分开。 */
.ds-soul-root .ds-soul-fold__head::before{
  content: ''; position: absolute; left: 12px; top: 50%; width: 3px; height: 14px; margin-top: -7px;
  border-radius: 2px; background: var(--ds-accent);
}
/* 宿主对 summary 也有一层 15px/600/白字设置，插件样式先注入、宿主后到，同特异性下宿主胜出，因此这三项用 !important 压过它。 */
.ds-soul-root summary.ds-soul-fold__head, .ds-soul-root .ds-soul-fold__head{ font-size: 13px !important; font-weight: 400 !important; color: var(--ds-text-2) !important; }
.ds-soul-root .ds-soul-fold__head:hover{ color: var(--ds-text-1); }
.ds-soul-root .ds-soul-fold__head::after{ content: ''; margin-left: auto; width: 7px; height: 7px; border-right: 1.5px solid var(--ds-text-3); border-bottom: 1.5px solid var(--ds-text-3); transform: rotate(45deg) translate(-2px, -2px); transition: transform .15s ease; }
.ds-soul-root .ds-soul-fold[open] > .ds-soul-fold__head::after{ transform: rotate(-135deg) translate(-2px, -2px); }
.ds-soul-root .ds-soul-fold__body{ padding: 2px 16px 16px; border-top: 1px solid var(--ds-border); margin-top: 0; }
/* 分类栏一行：条带（可滚动）+ 「更多 ▾」。条带吃掉剩余宽度，更多按钮永远不被挤出去。 */
.ds-soul-root .ds-soul-catsrow{ position: relative; display: flex; align-items: center; gap: 8px; }
.ds-soul-root .ds-soul-catsrow .ds-soul-cats{ flex: 1 1 auto; min-width: 0; }
/* 「更多」不占分类格：它排在条带右侧，条带按剩余宽度等分六个类型页 */
.ds-soul-root .ds-soul-cat{ flex: 1 1 0; min-width: 0; padding: 5px 4px; font-size: 12px; }
.ds-soul-root .ds-soul-cat__label{ white-space: nowrap; }
.ds-soul-root .ds-soul-more{ position: relative; flex: 0 0 auto; }
.ds-soul-root .ds-soul-more__btn{
  display: inline-flex; align-items: center; gap: 3px; height: 30px; padding: 0 8px; cursor: pointer;
  border: 1px solid var(--ds-border); border-radius: var(--ds-radius); background: var(--ds-bg-2);
  color: var(--ds-text-2); font-family: inherit; font-size: 12px; white-space: nowrap;
}
.ds-soul-root .ds-soul-more__btn:hover{ background: var(--ds-hover); color: var(--ds-text-1); }
.ds-soul-root .ds-soul-more__btn--on{ color: var(--ds-accent); border-color: var(--ds-accent); }
.ds-soul-root .ds-soul-more__btn:focus-visible{ outline: 2px solid var(--ds-accent); outline-offset: 1px; }
.ds-soul-root .ds-soul-more__caret{ font-size: 10px; line-height: 1; }
.ds-soul-root .ds-soul-more__badge{ margin-left: 4px; min-width: 16px; height: 16px; padding: 0 4px; border-radius: 999px; background: var(--ds-danger); color: #fff; font-size: 10.5px; line-height: 16px; text-align: center; font-variant-numeric: tabular-nums; }
.ds-soul-root .ds-soul-more__menu{
  position: absolute; right: 0; top: calc(100% + 4px); z-index: 30; min-width: 196px; padding: 6px;
  background: var(--ds-bg-2); border: 1px solid var(--ds-border); border-radius: var(--ds-radius);
  box-shadow: 0 8px 24px rgba(0,0,0,.28);
}
.ds-soul-root .ds-soul-more__head{ padding: 4px 8px 6px; color: var(--ds-text-3); font-size: 11px; }
.ds-soul-root .ds-soul-more__item{
  display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 8px; cursor: pointer;
  border: 0; border-radius: 6px; background: transparent; color: var(--ds-text-1); font-family: inherit; font-size: 12px; text-align: left;
}
.ds-soul-root .ds-soul-more__item:hover{ background: var(--ds-hover); }
.ds-soul-root .ds-soul-more__item:focus-visible{ outline: 2px solid var(--ds-accent); outline-offset: -1px; }
.ds-soul-root .ds-soul-more__item--on{ color: var(--ds-accent); }
.ds-soul-root .ds-soul-more__n{ margin-left: auto; color: var(--ds-text-3); font-variant-numeric: tabular-nums; }
/* 折叠区标题右侧的补充说明（维护区标「含危险操作」） */
.ds-soul-root .ds-soul-fold__meta{ margin-left: 8px; font-size: 11px; font-weight: 400; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-fold--danger .ds-soul-fold__meta{ color: var(--ds-warning); }
/* 头部「原话」按钮处于当前页时的状态 */
.ds-soul-root .ds-soul-btn--on{ background: var(--ds-bg-3); color: var(--ds-text-1); }
/* 固定星标：悬停用 CSS 提示条说明「固定/取消固定」，不依赖浏览器原生 title */
.ds-soul-root .ds-soul-star{ position: relative; }
.ds-soul-root .ds-soul-star--act:hover::after{
  content: attr(aria-label); position: absolute; right: 0; top: calc(100% + 4px); z-index: 40;
  padding: 3px 6px; border-radius: 6px; background: var(--ds-bg-3); border: 1px solid var(--ds-border);
  color: var(--ds-text-1); font-size: 11px; white-space: nowrap; pointer-events: none;
}
/* 表单里的范围分段：撑满一行，避免和下拉挤在一起 */
.ds-soul-root .ds-soul-seg--form{ display: inline-flex; width: auto; max-width: 100%; }
.ds-soul-root .ds-soul-seg--form .ds-soul-seg__item{ flex: 0 0 auto; min-width: 88px; padding: 0 18px; justify-content: center; }
.ds-soul-root .ds-soul-diag .ds-soul-kv-grid{ margin-bottom: 10px; }

/* panels inside folds */
.ds-soul-root .ds-soul-panel__title{ font-size: 12px; font-weight: 600; color: var(--ds-text-3); margin: 14px 0 6px; letter-spacing: .02em; }
.ds-soul-root .ds-soul-panel__hint{ font-size: 12px; color: var(--ds-text-3); margin: 6px 0; }
/* 列表上方直接排在面板主体里的提示与批量工具条，和列表内容同一边距 */
.ds-soul-root .ds-soul-shell__body > .ds-soul-panel__hint{ padding: 0 16px; }
.ds-soul-root .ds-soul-toolbar{ padding: 0 16px; }
.ds-soul-root .ds-soul-small{ font-size: 12px; }
.ds-soul-root .ds-soul-muted{ color: var(--ds-text-3); }
.ds-soul-root .ds-soul-kv-grid{ display: grid; gap: 6px; margin: 10px 0; }
.ds-soul-root .ds-soul-kv{ display: flex; gap: 10px; font-size: 12.5px; }
.ds-soul-root .ds-soul-kv__k{ flex: 0 0 auto; min-width: 88px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-kv__v{ min-width: 0; color: var(--ds-text-1); overflow-wrap: anywhere; }
.ds-soul-root .ds-soul-stats{ display: grid; grid-template-columns: repeat(auto-fit, minmax(84px, 1fr)); gap: 8px; margin: 10px 0 12px; }
.ds-soul-root .ds-soul-stat{ padding: 8px 10px; border-radius: 10px; background: var(--ds-bg-1); }
.ds-soul-root .ds-soul-stat__value{ font-size: 16px; font-weight: 600; color: var(--ds-text-1); font-variant-numeric: tabular-nums; }
.ds-soul-root .ds-soul-stat__label{ font-size: 11.5px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-stat--accent .ds-soul-stat__value{ color: var(--ds-accent); }
.ds-soul-root .ds-soul-stat--warn .ds-soul-stat__value{ color: var(--ds-warning); }
.ds-soul-root .ds-soul-stat--danger .ds-soul-stat__value{ color: var(--ds-danger); }
/* forms */
.ds-soul-root .ds-soul-form{ display: flex; flex-direction: column; gap: 2px; }
.ds-soul-root .ds-soul-form__row{ display: flex; gap: 8px; align-items: flex-end; flex-wrap: wrap; }
.ds-soul-root .ds-soul-form__field{ display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; flex: 0 0 auto; min-width: 0; }
/* J3：表单是纵向 flex，字段若带 flex-basis 就会在纵向分到多余空间——范围栏被撑出几十像素空白，
   看起来像「内容框上方有一个空行」。横向并排（__row 里）才需要按 160px 均分。 */
.ds-soul-root .ds-soul-form__row > .ds-soul-form__field{ flex: 1 1 160px; }
/* G5：范围选「全局」时没有项目控件，这一栏不留额外间距，内容框上方不出现空行。 */
.ds-soul-root .ds-soul-form__field--tight{ margin-bottom: 6px; }
/* G1/G2：项目下拉与「手动输入路径」上下叠放（下拉在上，手填在下），两者间距 6px，不额外撑高表单 */
.ds-soul-root .ds-soul-form__scope{ display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
.ds-soul-root .ds-soul-form__label{ font-size: 12px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-form__hint{ font-size: 11.5px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-form__hint--warn{ color: var(--ds-warning); }
/* 编辑对话框里类型只读展示（旧事实只读类型，见计划书 §3.1.1） */
.ds-soul-root .ds-soul-form__readonly{ display:block; padding:6px 10px; border-radius:6px; border:1px solid var(--ds-border); background: var(--ds-bg-3); color: var(--ds-text-1); font-size:13px; }
.ds-soul-root .ds-soul-form__note{ font-size: 12px; color: var(--ds-text-3); margin: 8px 0; }
.ds-soul-root .ds-soul-form__actions{ display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
.ds-soul-root .ds-soul-form__errorbox{ margin: 8px 0; padding: 8px 10px; border-left: 2px solid var(--ds-danger); border-radius: 6px; background: var(--ds-bg-3); font-size: 12px; color: var(--ds-danger); }
.ds-soul-root .ds-soul-form__warnbox{ margin: 8px 0; padding: 8px 10px; border-left: 2px solid var(--ds-warning); border-radius: 6px; background: var(--ds-bg-3); font-size: 12px; color: var(--ds-text-2); }
.ds-soul-root .ds-soul-form__latest{ margin: 8px 0; padding: 10px 12px; border-radius: 10px; background: var(--ds-bg-1); }
.ds-soul-root .ds-soul-form__latest__title{ font-size: 12px; color: var(--ds-text-3); margin-bottom: 4px; }
.ds-soul-root .ds-soul-form__latest__content{ font-size: 13px; color: var(--ds-text-1); }
.ds-soul-root .ds-soul-check{ display: inline-flex; align-items: center; gap: 7px; font-size: 12.5px; color: var(--ds-text-2); margin: 6px 0; }
.ds-soul-root .ds-soul-check input{ width: 14px; height: 14px; border: 1px solid var(--ds-border-strong); border-radius: 4px; background: var(--ds-bg-3); }
.ds-soul-root .ds-soul-check input:checked{ background: var(--ds-accent); border-color: transparent; }
.ds-soul-root .ds-soul-hidden-file{ display: none; }
.ds-soul-root .ds-soul-import-file, .ds-soul-root .ds-soul-import-text{ width: 100%; }
/* mode panel rows */
.ds-soul-root .ds-soul-modes{ display: flex; flex-direction: column; }
.ds-soul-root .ds-soul-modes__list{ display: flex; flex-direction: column; }
.ds-soul-root .ds-soul-modes__row{ display: flex; align-items: center; gap: 8px; padding: 7px 0; border-bottom: 1px solid var(--ds-border); }
.ds-soul-root .ds-soul-modes__row:last-child{ border-bottom: 0; }
.ds-soul-root .ds-soul-modes__name{ flex: 1 1 auto; min-width: 0; font-size: 12.5px; color: var(--ds-text-1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ds-soul-root .ds-soul-modes__input{ flex: 1 1 200px; width: auto; max-width: 280px; }
/* 会话列表：一行一个可点条目（标题 + 时间 + 当前模式），选中后有描边底 */
.ds-soul-root .ds-soul-modes__item{ display: flex; align-items: center; gap: 8px; width: 100%; padding: 7px 8px; border: 0; border-radius: 8px; background: none; color: var(--ds-text-1); font-size: 12.5px; text-align: left; cursor: pointer; }
.ds-soul-root .ds-soul-modes__item:hover{ background: var(--ds-hover); }
.ds-soul-root .ds-soul-modes__item:focus-visible{ outline: 2px solid var(--ds-accent); outline-offset: 1px; }
.ds-soul-root .ds-soul-modes__item--on{ background: var(--ds-bg-3); box-shadow: inset 0 0 0 1px var(--ds-border-strong); }
.ds-soul-root .ds-soul-modes__when{ margin-left: auto; color: var(--ds-text-3); font-size: 11.5px; white-space: nowrap; }
.ds-soul-root .ds-soul-btn__count{ margin-left: 6px; color: var(--ds-text-3); font-variant-numeric: tabular-nums; }
.ds-soul-root .ds-soul-rawbar{ padding: 0 0 8px; }
.ds-soul-root .ds-soul-modebar{ display: flex; flex-direction: column; gap: 8px; }
.ds-soul-root .ds-soul-modebar__row{ display: flex; align-items: center; gap: 8px; }
.ds-soul-root .ds-soul-mode-badge{ padding: 1px 6px; border: 1px solid var(--ds-border-strong); border-radius: 6px; font-size: 11.5px; color: var(--ds-text-2); }
/* banners, warnings, footers */
.ds-soul-root .ds-soul-warnbox, .ds-soul-root .ds-soul-inline-warn{ font-size: 12px; color: var(--ds-text-2); padding: 8px 10px; margin: 8px 0; border-left: 2px solid var(--ds-warning); border-radius: 6px; background: var(--ds-bg-1); }
.ds-soul-root .ds-soul-inline-warn{ border-left: 0; padding: 0; background: none; color: var(--ds-warning); }
.ds-soul-root .ds-soul-shell__banner{ padding: 10px 16px 0; }
.ds-soul-root .ds-soul-banner{ display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px; border-radius: 10px; background: var(--ds-bg-2); border-left: 2px solid var(--ds-danger); }
.ds-soul-root .ds-soul-banner__body{ flex: 1 1 auto; min-width: 0; }
.ds-soul-root .ds-soul-banner__title{ font-size: 12.5px; color: var(--ds-text-1); }
.ds-soul-root .ds-soul-banner__text{ font-size: 12px; color: var(--ds-text-2); }
.ds-soul-root .ds-soul-failure-banner{ display: flex; align-items: center; gap: 8px; margin: 0 16px 10px; padding: 8px 10px; border-radius: 10px; background: var(--ds-bg-2); border-left: 2px solid var(--ds-warning); }
.ds-soul-root .ds-soul-failure-banner__text{ flex: 1 1 auto; font-size: 12px; color: var(--ds-text-2); }
.ds-soul-root .ds-soul-maint{ display: flex; flex-direction: column; gap: 10px; }
.ds-soul-root .ds-soul-maint__group{ display: flex; flex-direction: column; }
.ds-soul-root .ds-soul-maint__head{ font-size: 12.5px; color: var(--ds-text-2); }
.ds-soul-root .ds-soul-maint__hint{ font-size: 12px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-maint__row{ display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 6px; }
.ds-soul-root .ds-soul-current{ padding: 8px 10px; border-radius: 10px; background: var(--ds-bg-1); }
.ds-soul-root .ds-soul-current__title{ font-size: 12px; color: var(--ds-text-3); }
/* session chips, history, tables */
.ds-soul-root .ds-soul-sessionbar{ display: flex; flex-wrap: wrap; gap: 6px; margin: 6px 0; }
.ds-soul-root .ds-soul-session-chip{ display: inline-flex; align-items: center; gap: 6px; height: 26px; padding: 0 8px; border-radius: 7px; border: 1px solid var(--ds-border); background: var(--ds-bg-1); font-size: 12px; color: var(--ds-text-2); }
.ds-soul-root .ds-soul-session-chip--active{ border-color: var(--ds-accent); color: var(--ds-text-1); }
.ds-soul-root .ds-soul-session-chip__id{ font-family: var(--ds-mono); font-size: 11.5px; }
.ds-soul-root .ds-soul-session-chip__n{ color: var(--ds-text-3); }
.ds-soul-root .ds-soul-history{ display: flex; flex-direction: column; gap: 8px; }
.ds-soul-root .ds-soul-hist{ border: 1px solid var(--ds-border); border-radius: 10px; padding: 10px 12px; }
.ds-soul-root .ds-soul-hist__head{ display: flex; align-items: center; gap: 8px; font-size: 12px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-hist__op{ color: var(--ds-text-2); }
.ds-soul-root .ds-soul-hist__meta{ display: flex; gap: 8px; font-size: 11.5px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-hist__content{ font-size: 12.5px; color: var(--ds-text-2); white-space: pre-wrap; }
.ds-soul-root .ds-soul-hist__content--clamped{ display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
.ds-soul-root .ds-soul-hist__snapshot{ font-size: 12px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-hist__kv{ display: flex; gap: 8px; font-size: 12px; }
.ds-soul-root .ds-soul-hist__foot{ display: flex; justify-content: flex-end; gap: 6px; margin-top: 6px; }
.ds-soul-root .ds-soul-kv__k, .ds-soul-root .ds-soul-kv__v{ overflow-wrap: anywhere; }
.ds-soul-root .ds-soul-report-table{ width: 100%; border-collapse: collapse; font-size: 12.5px; }
.ds-soul-root .ds-soul-report-cell{ padding: 4px 0; vertical-align: top; }
.ds-soul-root .ds-soul-report-cell__label{ width: 120px; color: var(--ds-text-3); }
.ds-soul-root .ds-soul-report-cell__value{ color: var(--ds-text-1); }
.ds-soul-root .ds-soul-report-notes{ margin-top: 8px; }
.ds-soul-root .ds-soul-report-notes__title{ font-size: 12px; color: var(--ds-text-3); margin-bottom: 4px; }
.ds-soul-root .ds-soul-preview{ font-family: var(--ds-mono); font-size: 11.5px; color: var(--ds-text-2); }
.ds-soul-root .ds-soul-chips{ display: flex; flex-wrap: wrap; gap: 6px; }
.ds-soul-root .ds-soul-bulk{ display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 16px 10px; padding: 8px 12px; border-radius: 10px; background: var(--ds-bg-2); }
.ds-soul-root .ds-soul-rules{ display: flex; flex-direction: column; gap: 6px; margin: 0 16px 12px; }
/* modals + toasts */
.ds-soul-root .ds-soul-backdrop{ position: fixed; inset: 0; z-index: 40; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgba(0,0,0,.55); }
.ds-soul-root .ds-soul-modal{ width: 100%; max-width: 520px; max-height: 86vh; overflow: auto; padding: 16px; border-radius: var(--ds-radius); border: 1px solid var(--ds-border-strong); background: var(--ds-bg-1); }
.ds-soul-root .ds-soul-modal--wide{ max-width: 680px; }
.ds-soul-root .ds-soul-modal__head{ display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.ds-soul-root .ds-soul-modal-title, .ds-soul-root .ds-soul-modal__title{ font-size: 14px; font-weight: 600; color: var(--ds-text-1); }
.ds-soul-root .ds-soul-modal__note{ font-size: 12px; color: var(--ds-text-3); margin: 6px 0; }
.ds-soul-root .ds-soul-modal__note--danger{ color: var(--ds-danger); }
.ds-soul-root .ds-soul-modal__body{ margin: 10px 0; }
.ds-soul-root .ds-soul-modal__foot{ display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; }
.ds-soul-root .ds-soul-confirm-check{ display: flex; align-items: flex-start; gap: 8px; font-size: 12.5px; color: var(--ds-text-2); margin: 10px 0; }
.ds-soul-root .ds-soul-toasts{ position: fixed; right: 16px; bottom: 16px; z-index: 50; display: flex; flex-direction: column; gap: 8px; max-width: 360px; }
.ds-soul-root .ds-soul-toast{ padding: 9px 12px; border-radius: 10px; border: 1px solid var(--ds-border-strong); background: var(--ds-bg-3); color: var(--ds-text-1); font-size: 12.5px; box-shadow: 0 10px 28px rgba(0,0,0,.38); }
.ds-soul-root .ds-soul-toast-group{ display: flex; align-items: flex-start; gap: 8px; }
.ds-soul-root .ds-soul-toast-group--error{ border-left: 2px solid var(--ds-danger); }
.ds-soul-root .ds-soul-toast__action{ flex: none; margin-right: 8px; padding: 2px 8px; border: 1px solid currentColor; border-radius: 6px; background: none; color: inherit; font: inherit; font-size: 12px; cursor: pointer; }
.ds-soul-root .ds-soul-toast__action:hover{ background: var(--ds-bg-3); }
.ds-soul-root .ds-soul-toast__text{ flex: 1 1 auto; }
.ds-soul-root .ds-soul-toast__close{ width: 18px; height: 18px; border-radius: 50%; color: var(--ds-text-3); display: grid; place-items: center; }
.ds-soul-root .ds-soul-toast__close:hover{ background: var(--ds-hover); color: var(--ds-text-1); }
.ds-soul-root .ds-soul-sr{ position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
/* ---------- 4. narrow panel (420px) ---------- */
@container soul (max-width: 520px){.ds-soul-root .ds-soul-header{ padding: 12px 12px; gap: 8px; }
.ds-soul-root .ds-soul-title{ font-size: 16px; }
.ds-soul-root .ds-soul-header .ds-soul-btn--plain{ padding: 0 8px; }
.ds-soul-root .ds-soul-viewbar{ padding: 10px 12px 8px; }
.ds-soul-root .ds-soul-catsbar{ padding: 8px 12px; }
.ds-soul-root .ds-soul-filters{ padding: 8px 12px; gap: 6px; }
.ds-soul-root .ds-soul-search{ flex: 1 1 100%; }
.ds-soul-root .ds-soul-select{ max-width: 100%; }
.ds-soul-root .ds-soul-resultline{ margin-left: 0; }
.ds-soul-root .ds-soul-list{ padding: 0 12px 12px; gap: 10px; }
.ds-soul-root .ds-soul-card{ padding: 12px 12px; }
.ds-soul-root .ds-soul-folds{ padding: 2px 12px 12px; }
.ds-soul-root .ds-soul-shell__banner{ padding: 8px 12px 0; }
.ds-soul-root .ds-soul-failure-banner{ margin: 0 12px 8px; }
.ds-soul-root .ds-soul-bulk{ margin: 0 12px 8px; }
.ds-soul-root .ds-soul-rules{ margin: 0 12px 10px; }
.ds-soul-root .ds-soul-skeleton{ padding: 8px 12px 12px; }
.ds-soul-root .ds-soul-toasts{ right: 8px; bottom: 8px; left: 8px; max-width: none; }
.ds-soul-root .ds-soul-modal{ padding: 14px 14px 12px; }
.ds-soul-root .ds-soul-backdrop{ padding: 10px 8px; }
.ds-soul-root .ds-soul-stats{ grid-template-columns: repeat(auto-fit, minmax(92px, 1fr)); }
}
/* The reduced-motion block is the one place !important is still needed: it must beat the
   animation declarations above (same specificity, so a later declaration is not enough
   because the two shorthand lists differ in matched rules). */
@media (prefers-reduced-motion: reduce){.ds-soul-root .ds-soul-spinner, .ds-soul-root .ds-soul-btn__spinner, .ds-soul-root .ds-soul-skeleton__row, .ds-soul-root .ds-soul-toast{ animation: none !important; }
}
`;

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
