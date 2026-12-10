import { deepHtmlSearch, getRoot } from "./domHelper.js";
import { runAutoSolveAdvanceLoop } from "./solve-all-engine.js";

const browser = chrome;

const FORBIDDEN_WALKER_SELECTOR = [
  'a.download-file',
  'a[href$=".pka"]',
  'a[href$=".pdf"]',
  'a[target="_blank"]',
  'button.assessmentResults__retry-btn',
  '.js-assessment-retry-btn',
  'button#reset',
  '.btn__reset',
  '.btn__show-answer',
  '.btn__model-answer',
  '#skip-question',
  '#skip-all-question',
  '.abs__skip-button',
  '.abs__skip-all-button',
  '.meowcad-actions',
  '.meowcad-solve-btn'
].join(', ');

const PASSIVE_TYPES = new Set(['text', 'graphic', 'table', 'dynamic-graphic', 'packettracer', 'code', 'commandwindow']);
const MULTI_ITEM_TYPES = new Set([
  'tabs',
  'accordion',
  'flipcard',
  'flipper',
  'narrative',
  'hotgraphic',
  'hotgrid',
  'reveal',
  'stacklist',
  'stacker',
  'expose',
  'blinds',
  'expandable-card',
  'clickandlearn',
  'cards',
  'switch-it'
]);
const QUIZ_TYPES = new Set([
  'mcq',
  'gmcq',
  'simgmcq',
  'simmcq',
  'matching',
  'matching-dropdown',
  'matching-graphic',
  'object-matching',
  'table-dropdown',
  'association',
  'ordering',
  'dragwords',
  'textinput',
  'opentextinput',
  'slider',
  'fillblanks',
  'yesno',
  'question'
]);

const attemptedStorylines = new WeakSet();

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

export function closestAcrossShadow(el, selector) {
  let current = el;
  while (current) {
    if (typeof current.closest === 'function') {
      const match = current.closest(selector);
      if (match) return match;
    }
    const root = current.getRootNode ? current.getRootNode() : null;
    if (root && root.host) {
      current = root.host;
    } else {
      break;
    }
  }
  return null;
}

export function getComponentId(compEl) {
  if (!compEl) return null;
  const directId =
    compEl.getAttribute?.('modelid') ||
    compEl.getAttribute?.('data-socialgoodpulse-id') ||
    null;
  if (directId) return directId;

  const inner = deepHtmlSearch(compEl, '[data-socialgoodpulse-id], [modelid]');
  return (
    inner?.getAttribute?.('data-socialgoodpulse-id') ||
    inner?.getAttribute?.('modelid') ||
    null
  );
}

/**
 * Retrieves raw `components.json` metadata exposed on `window.netacadComponentMeta`.
 */
export function getComponentMeta(compEl) {
  const id = getComponentId(compEl);
  if (!id) return null;

  const store = window.netacadComponentMeta;
  if (!store) return null;

  if (typeof store.get === 'function') {
    return store.get(id) || null;
  }
  return store[id] || null;
}

export function isComponentOptional(compEl, meta = getComponentMeta(compEl)) {
  if (!meta) return false;
  if (meta._isOptional === true) return true;
  if (meta._pageLevelProgress && meta._pageLevelProgress._isEnabled === false) {
    return true;
  }
  return false;
}

export function isComponentDomComplete(compEl) {
  if (!compEl) return true;
  if (compEl.classList?.contains('is-complete')) return true;

  const innerComplete = deepHtmlSearch(compEl, '.component.is-complete, .component__inner.is-complete');
  if (innerComplete) return true;

  // Storyline uses `img#interactive-progress-state` (pending when src contains `lab-pending`)
  const tag = compEl.tagName?.toLowerCase() || '';
  if (tag === 'storyline-view' || compEl.classList?.contains('storyline')) {
    const stateImg = deepHtmlSearch(compEl, 'img#interactive-progress-state');
    if (stateImg) {
      const src = (stateImg.getAttribute?.('src') || '').toLowerCase();
      if (src && !src.includes('lab-pending') && (src.includes('complete') || src.includes('done') || src.includes('success'))) {
        return true;
      }
    }
  }

  const parentBlock = closestAcrossShadow(compEl, '.block');
  if (parentBlock?.classList?.contains('is-complete')) return true;

  return false;
}

/**
 * Checks whether a component is complete OR optional/excluded from `_pageLevelProgress`.
 */
export function isComponentComplete(compEl) {
  if (!compEl) return true;
  if (isComponentDomComplete(compEl)) return true;
  if (isComponentOptional(compEl)) return true;
  return false;
}

/**
 * Strict safety guard: never click download links (.pka / .pdf / target="_blank")
 * or quiz Reset / Retry / Show Answer / Skip buttons.
 */
export function isForbiddenWalkerElement(el) {
  if (!el) return true;
  if (el.matches?.(FORBIDDEN_WALKER_SELECTOR) || closestAcrossShadow(el, FORBIDDEN_WALKER_SELECTOR)) {
    return true;
  }

  const tag = el.tagName?.toLowerCase() || '';
  if (tag === 'a') {
    const href = (el.getAttribute?.('href') || '').toLowerCase();
    const target = (el.getAttribute?.('target') || '').toLowerCase();
    if (
      target === '_blank' ||
      href.endsWith('.pka') ||
      href.endsWith('.pdf') ||
      href.includes('.pka?') ||
      href.includes('.pdf?')
    ) {
      return true;
    }
    if (href && /^https?:\/\//i.test(href)) {
      try {
        const parsed = new URL(href, window.location?.href || 'https://www.netacad.com');
        if (window.location?.origin && parsed.origin !== window.location.origin) {
          return true;
        }
      } catch (e) { }
    }
  }

  const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  if (/^(reset|retry|try\s*again|show\s*(correct\s*)?answer)$/i.test(text)) {
    return true;
  }

  return false;
}

export function isElementDisabled(el) {
  if (!el || !el.isConnected) return true;
  if (el.disabled) return true;
  if (el.getAttribute?.('aria-disabled') === 'true') return true;
  if (el.classList?.contains('is-disabled')) return true;
  return false;
}

export function isElementVisible(el) {
  if (!el || !el.isConnected) return false;
  if (el.hidden === true || el.getAttribute?.('aria-hidden') === 'true') {
    return false;
  }

  try {
    // Check element itself and up to 6 ancestors across shadow boundaries
    let current = el;
    let depth = 0;
    while (current && depth < 6) {
      if (current.nodeType === 1) {
        if (current.hidden === true) return false;
        const style = window.getComputedStyle ? window.getComputedStyle(current) : null;
        if (style) {
          if (style.display === 'none' || style.visibility === 'hidden' || parseFloat(style.opacity) === 0) {
            return false;
          }
        }
      }
      if (current.parentElement) {
        current = current.parentElement;
      } else {
        const root = current.getRootNode ? current.getRootNode() : null;
        current = root && root.host ? root.host : null;
      }
      depth++;
    }

    // Verify actual rendered geometry when getBoundingClientRect is available
    if (typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      if (rect && rect.width <= 0 && rect.height <= 0) {
        // Custom elements or display:contents wrappers may report 0x0 on host while a child is visible
        const children = [
          ...(el.shadowRoot ? Array.from(el.shadowRoot.children || []) : []),
          ...Array.from(el.children || [])
        ];
        if (children.length === 0) return false;
        const hasVisibleChild = children.some((child) => {
          if (!child || child.hidden === true) return false;
          const childStyle = window.getComputedStyle ? window.getComputedStyle(child) : null;
          if (
            childStyle &&
            (childStyle.display === 'none' || childStyle.visibility === 'hidden' || parseFloat(childStyle.opacity) === 0)
          ) {
            return false;
          }
          if (typeof child.getBoundingClientRect === 'function') {
            const cRect = child.getBoundingClientRect();
            return cRect && (cRect.width > 0 || cRect.height > 0);
          }
          return true;
        });
        if (!hasVisibleChild) return false;
      }
    }
  } catch (e) { }
  return true;
}

export function safeClick(el) {
  if (!el || !el.isConnected || isForbiddenWalkerElement(el) || isElementDisabled(el)) {
    return false;
  }

  try {
    if (typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'auto', block: 'center' });
    }
  } catch (e) { }

  if (typeof el.click === 'function') {
    el.click();
  } else {
    el.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window })
    );
  }
  return true;
}

/**
 * Clicks any active, unlocked Adapt Trickle buttons (`.trickle__btn`) to reveal locked blocks.
 */
export async function clickActiveTrickleButtons(root, ctx) {
  if (!root || ctx.shouldAbort()) return 0;
  const btns = deepHtmlSearch(root, '.trickle__btn, .js-trickle-btn', false, Infinity);
  let clicked = 0;

  for (const btn of btns) {
    if (ctx.shouldAbort()) break;
    if (!btn.isConnected || isElementDisabled(btn) || !isElementVisible(btn)) continue;
    if (safeClick(btn)) {
      clicked++;
      await ctx.abortableSleep(220);
    }
  }
  return clicked;
}

/**
 * Detects normalized component type & handler bucket from metadata, tag name, and CSS classes.
 */
export function detectComponentTypeInfo(compEl, meta = getComponentMeta(compEl)) {
  const tag = (compEl?.tagName || '').toLowerCase();
  const tagBase = tag.endsWith('-view') ? tag.slice(0, -5) : '';
  const metaType = (meta?._component || '').toLowerCase().trim();

  const classListStr = (compEl?.className || '').toLowerCase();
  const innerComp = compEl?.matches?.('.component') ? compEl : deepHtmlSearch(compEl, '.component');
  const innerClasses = (innerComp?.className || '').toLowerCase();
  const combinedClasses = `${classListStr} ${innerClasses}`;

  const candidates = [metaType, tagBase].filter(Boolean);

  for (const c of candidates) {
    if (PASSIVE_TYPES.has(c)) return { kind: 'passive', typeName: c };
    if (MULTI_ITEM_TYPES.has(c)) return { kind: 'multi-item', typeName: c };
    if (c === 'syntax-checker' || c === 'syntaxchecker') return { kind: 'syntax-checker', typeName: 'syntax-checker' };
    if (c === 'media' || c === 'video' || c === 'brightcove') return { kind: 'media', typeName: c === 'brightcove' ? 'brightcove' : 'media' };
    if (c === 'storyline') return { kind: 'storyline', typeName: 'storyline' };
    if (QUIZ_TYPES.has(c)) return { kind: 'quiz', typeName: c };
  }

  // Fallback by CSS classes on `.component` wrapper
  if (/\b(dynamic-graphic|packettracer|graphic|table|text)\b/.test(combinedClasses)) {
    const m = combinedClasses.match(/\b(dynamic-graphic|packettracer|graphic|table|text)\b/);
    return { kind: 'passive', typeName: m[1] };
  }
  if (/\b(tabs|accordion|flipcard|flipper|narrative|hotgraphic|hotgrid|reveal|stacklist|stacker|expose|blinds|expandable-card|clickandlearn|cards|switch-it)\b/.test(combinedClasses)) {
    const m = combinedClasses.match(/\b(tabs|accordion|flipcard|flipper|narrative|hotgraphic|hotgrid|reveal|stacklist|stacker|expose|blinds|expandable-card|clickandlearn|cards|switch-it)\b/);
    return { kind: 'multi-item', typeName: m[1] };
  }
  if (/\bsyntax-checker\b/.test(combinedClasses)) return { kind: 'syntax-checker', typeName: 'syntax-checker' };
  if (/\b(media|brightcove)\b/.test(combinedClasses)) return { kind: 'media', typeName: /\bbrightcove\b/.test(combinedClasses) ? 'brightcove' : 'media' };
  if (/\bstoryline\b/.test(combinedClasses)) return { kind: 'storyline', typeName: 'storyline' };
  if (/\b(is-question|simgmcq|simmcq|gmcq|mcq|matching-graphic|matching|objectmatching|table-dropdown|association|ordering|dragwords|fillblanks|textinput|yesno|slider)\b/.test(combinedClasses)) {
    const m = combinedClasses.match(/\b(simgmcq|simmcq|gmcq|mcq|matching-graphic|matching|objectmatching|table-dropdown|association|ordering|dragwords|fillblanks|textinput|yesno|slider|is-question)\b/);
    return { kind: 'quiz', typeName: m[1] };
  }

  return { kind: 'unknown', typeName: metaType || tagBase || tag || 'unknown' };
}

async function dismissPopupIfOpen(ctx) {
  const closeBtn = deepHtmlSearch(
    document,
    '.notify__close-btn, .hotgraphic-popup__close, .narrative__popup-close, .js-notify-close-btn'
  );
  if (closeBtn && isElementVisible(closeBtn) && !isElementDisabled(closeBtn)) {
    safeClick(closeBtn);
    await ctx.abortableSleep(180);
    return true;
  }
  return false;
}

/**
 * Sweeps an element through the viewport to satisfy Adapt `sgpulse.js`'s tall-component `inview` rule:
 * for elements taller than the viewport, both top edge (`rect.top < 0`) AND bottom edge (`rect.bottom <= innerHeight`)
 * must be observed by `IntersectionObserver` before `_isComplete` triggers.
 */
export async function sweepElementForInview(el, ctx) {
  if (!el || !el.isConnected || ctx?.shouldAbort?.()) return;

  const viewH = window.innerHeight || document.documentElement?.clientHeight || 700;
  let rect = null;
  try {
    rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  } catch (e) { }

  if (rect && rect.height > viewH * 0.85) {
    try {
      // 1. Align top of tall component, then nudge slightly past top edge so `rect.top < 0` (`hasSeenTop = true`)
      el.scrollIntoView?.({ behavior: 'auto', block: 'start' });
      window.dispatchEvent?.(new Event('scroll'));
    } catch (e) { }
    if (ctx?.abortableSleep && !(await ctx.abortableSleep(130))) return;

    try {
      const scrollEl = document.scrollingElement || document.documentElement || document.body;
      if (scrollEl) {
        scrollEl.scrollTop = (scrollEl.scrollTop || 0) + 60;
      }
      if (typeof window.scrollBy === 'function') {
        window.scrollBy(0, 60);
      }
      window.dispatchEvent?.(new Event('scroll'));
    } catch (e) { }
    if (ctx?.abortableSleep && !(await ctx.abortableSleep(130))) return;

    // 2. Align bottom of tall component inside viewport so `rect.bottom <= innerHeight` (`hasSeenBottom = true`)
    try {
      el.scrollIntoView?.({ behavior: 'auto', block: 'end' });
      window.dispatchEvent?.(new Event('scroll'));
    } catch (e) { }
    if (ctx?.abortableSleep) await ctx.abortableSleep(150);
    return;
  }

  try {
    el.scrollIntoView?.({ behavior: 'auto', block: 'center' });
    window.dispatchEvent?.(new Event('scroll'));
  } catch (e) { }
  if (ctx?.abortableSleep) await ctx.abortableSleep(140);
}

async function handlePassiveComponent(compEl, ctx) {
  await sweepElementForInview(compEl, ctx);
  return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
}

async function handleMultiItemComponent(compEl, ctx) {
  ctx.reportStage?.('Interactive...');
  // 1. Tabs
  const tabBtns = deepHtmlSearch(
    compEl,
    'button.tabs__nav-item-btn, button.js-tabs-nav-item-btn-click, [role="tab"]',
    false,
    Infinity
  );
  for (const btn of tabBtns) {
    if (ctx.shouldAbort() || isComponentComplete(compEl)) break;
    if (btn.classList?.contains('is-visited')) continue;
    safeClick(btn);
    await ctx.abortableSleep(200);
  }
  if (isComponentComplete(compEl) || ctx.shouldAbort()) {
    return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
  }

  // 2. Accordion
  const accBtns = deepHtmlSearch(compEl, '.accordion__item-btn, .accordion-item-title', false, Infinity);
  for (const btn of accBtns) {
    if (ctx.shouldAbort() || isComponentComplete(compEl)) break;
    if (btn.classList?.contains('is-visited')) continue;
    safeClick(btn);
    await ctx.abortableSleep(200);
  }
  if (isComponentComplete(compEl) || ctx.shouldAbort()) {
    return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
  }

  // 3. Flipcard
  const flipItems = deepHtmlSearch(compEl, '.flipcard__item, .flipcard__item-front, .flipcard__item-btn', false, Infinity);
  for (const item of flipItems) {
    if (ctx.shouldAbort() || isComponentComplete(compEl)) break;
    if (item.classList?.contains('is-visited')) continue;
    safeClick(item);
    await ctx.abortableSleep(200);
  }
  if (isComponentComplete(compEl) || ctx.shouldAbort()) {
    return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
  }

  // 4. Hotgraphic
  const pins = deepHtmlSearch(compEl, '.hotgraphic__pin, .hotgraphic__pin-btn', false, Infinity);
  for (const pin of pins) {
    if (ctx.shouldAbort() || isComponentComplete(compEl)) break;
    if (pin.classList?.contains('is-visited')) continue;
    safeClick(pin);
    await ctx.abortableSleep(220);
    await dismissPopupIfOpen(ctx);
  }
  if (isComponentComplete(compEl) || ctx.shouldAbort()) {
    return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
  }

  // 5. Narrative
  const narrativeRight = deepHtmlSearch(compEl, '.narrative__controls-right, .narrative__controls--right');
  if (narrativeRight && !isComponentComplete(compEl)) {
    for (let step = 0; step < 20; step++) {
      if (ctx.shouldAbort() || isComponentComplete(compEl)) break;
      if (isElementDisabled(narrativeRight)) break;
      safeClick(narrativeRight);
      await ctx.abortableSleep(200);
      await dismissPopupIfOpen(ctx);
    }
  }
  if (isComponentComplete(compEl) || ctx.shouldAbort()) {
    return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
  }

  // 6. Reveal
  const revealBtns = deepHtmlSearch(compEl, '.reveal__widget-button, .reveal-widget-control', false, Infinity);
  for (const btn of revealBtns) {
    if (ctx.shouldAbort() || isComponentComplete(compEl)) break;
    safeClick(btn);
    await ctx.abortableSleep(200);
  }
  if (isComponentComplete(compEl) || ctx.shouldAbort()) {
    return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
  }

  // 7. Stacklist
  const stackBtn = deepHtmlSearch(compEl, '.stacklist__button, .stacklist__next, .stacklist-next');
  if (stackBtn && !isComponentComplete(compEl)) {
    for (let step = 0; step < 20; step++) {
      if (ctx.shouldAbort() || isComponentComplete(compEl)) break;
      if (isElementDisabled(stackBtn) || !isElementVisible(stackBtn)) break;
      safeClick(stackBtn);
      await ctx.abortableSleep(200);
    }
  }
  if (isComponentComplete(compEl) || ctx.shouldAbort()) {
    return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
  }

  // 8. Expose
  const exposeItems = deepHtmlSearch(compEl, '.expose__item-cover, .expose-item-cover, .expose__item', false, Infinity);
  for (const item of exposeItems) {
    if (ctx.shouldAbort() || isComponentComplete(compEl)) break;
    if (item.classList?.contains('is-visited')) continue;
    safeClick(item);
    await ctx.abortableSleep(200);
  }
  if (isComponentComplete(compEl) || ctx.shouldAbort()) {
    return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
  }

  // 9. Flipper / Hotgrid / Blinds / Stacker / Expandable-Card / ClickAndLearn / Switch-It
  const extraItems = deepHtmlSearch(
    compEl,
    '.flipper-container, .flipper__item, .hotgrid__item-btn, .hotgrid__item, .blinds__item-btn, .blinds__item, .stacker__next, .stacker__button, .stacker__item, .expandable-card__btn, .expandable-card__header, .clickandlearn__item-btn, .clickandlearn__item, .switch-it__btn',
    false,
    Infinity
  );
  for (const item of extraItems) {
    if (ctx.shouldAbort() || isComponentComplete(compEl)) break;
    if (item.classList?.contains('is-visited')) continue;
    safeClick(item);
    await ctx.abortableSleep(200);
    await dismissPopupIfOpen(ctx);
  }

  return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
}

async function handleSyntaxCheckerComponent(compEl, ctx) {
  if (isComponentComplete(compEl)) {
    return { handled: true, completed: true, manualRequired: false };
  }
  ctx.reportStage?.('Syntax Checker...');
  const showAllBtn = deepHtmlSearch(compEl, 'activity-buttons button#showall, button#showall');
  if (showAllBtn && !isForbiddenWalkerElement(showAllBtn)) {
    console.log('[ModuleWalker]', '[SyntaxChecker] Clicking #showall');
    safeClick(showAllBtn);
    await ctx.abortableSleep(350);
  }
  return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
}

async function safePlayVideo(video, timeoutMs = 1500) {
  if (!video || typeof video.play !== 'function') return;
  try {
    await Promise.race([
      Promise.resolve(video.play()).catch(() => { }),
      sleep(timeoutMs)
    ]);
  } catch (e) { }
}

/**
 * Keeps `<media-view>` centered inside the viewport because `sgpulse.js` attaches an
 * `IntersectionObserver({ threshold: 0.1 })` that auto-pauses `.vjs-tech` if it leaves view.
 */
function ensureMediaCenteredInViewport(compEl, force = false) {
  if (!compEl || typeof compEl.scrollIntoView !== 'function') return;
  try {
    if (!force && typeof compEl.getBoundingClientRect === 'function') {
      const rect = compEl.getBoundingClientRect();
      const vh = window.innerHeight || document.documentElement?.clientHeight || 700;
      const inView = rect.bottom > vh * 0.15 && rect.top < vh * 0.85;
      if (inView) return;
    }
    compEl.scrollIntoView({ behavior: 'auto', block: 'center' });
  } catch (e) { }
}

async function handleMediaVideoComponent(compEl, ctx, meta) {
  if (isComponentComplete(compEl)) {
    return { handled: true, completed: true, manualRequired: false };
  }

  ctx.reportStage?.('Video...');
  const compId = getComponentId(compEl) || 'unknown';
  const completionRule = (meta?._setCompletionOn || '').toLowerCase();
  const startTime = Date.now();
  const MAX_VIDEO_MS = 5000;
  const VIDEO_MOUNT_TIMEOUT_MS = 2500;
  const VIDEO_META_TIMEOUT_MS = 1800;

  console.log('[ModuleWalker]', `[Video] Handling media component id=${compId} rule=${completionRule || 'default'}`);

  // Always center video in viewport BEFORE clicking play so Adapt's IO auto-pause never fires
  ensureMediaCenteredInViewport(compEl, true);
  await ctx.abortableSleep(140);
  if (ctx.shouldAbort() || isComponentComplete(compEl)) {
    return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
  }

  // Click big play button to mount Video.js `<video>` (or Brightcove popup trigger)
  const playBtn = deepHtmlSearch(compEl, 'button.vjs-big-play-button, button.brightcove-play-icon');
  if (playBtn) {
    console.log('[ModuleWalker]', `[Video] Clicking play button (id=${compId})`);
    safeClick(playBtn);
    ensureMediaCenteredInViewport(compEl, false);
    await ctx.abortableSleep(220);
  }

  if (isComponentComplete(compEl) || ctx.shouldAbort()) {
    console.log('[ModuleWalker]', `[Video] Completed right after play click (id=${compId})`);
    return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
  }

  // Wait up to 2.5s for `<video>` element to mount
  let video = deepHtmlSearch(compEl, 'video');
  const videoMountDeadline = Math.min(startTime + VIDEO_MOUNT_TIMEOUT_MS, startTime + MAX_VIDEO_MS);
  while (!video && Date.now() < videoMountDeadline) {
    if (ctx.shouldAbort() || isComponentComplete(compEl)) {
      return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
    }
    await sleep(140);
    video = deepHtmlSearch(compEl, 'video');
  }

  if (!video) {
    console.warn('[ModuleWalker]', `[Video] <video> did not mount within ${VIDEO_MOUNT_TIMEOUT_MS}ms (id=${compId}), skipping safely.`);
    return { handled: true, completed: isComponentComplete(compEl), manualRequired: false };
  }

  if (video && !ctx.shouldAbort()) {
    try {
      ensureMediaCenteredInViewport(compEl, false);
      video.muted = true;
      await safePlayVideo(video, Math.min(1200, Math.max(200, startTime + MAX_VIDEO_MS - Date.now())));

      if (completionRule !== 'play' && !isComponentComplete(compEl) && !ctx.shouldAbort()) {
        // Wait for loadedmetadata (`readyState >= 1`) and finite duration (bounded timeout)
        const metaDeadline = Math.min(Date.now() + VIDEO_META_TIMEOUT_MS, startTime + MAX_VIDEO_MS - 500);
        while (
          ((video.readyState !== undefined && video.readyState < 1) ||
            !Number.isFinite(video.duration) ||
            video.duration <= 0) &&
          Date.now() < metaDeadline
        ) {
          if (ctx.shouldAbort() || isComponentComplete(compEl)) break;
          await sleep(120);
        }

        if (!ctx.shouldAbort() && !isComponentComplete(compEl)) {
          ensureMediaCenteredInViewport(compEl, false);
          if (Number.isFinite(video.duration) && video.duration > 0) {
            console.log('[ModuleWalker]', `[Video] Seeking to end (${video.duration.toFixed(1)}s, id=${compId})`);
            video.currentTime = Math.max(0, video.duration - 0.35);
          }
          await safePlayVideo(video, Math.min(900, Math.max(150, startTime + MAX_VIDEO_MS - Date.now())));
          video.dispatchEvent?.(new Event('timeupdate', { bubbles: true }));
          video.dispatchEvent?.(new Event('ended', { bubbles: true }));
        }
      }
    } catch (e) {
      console.warn('[ModuleWalker]', `[Video] Playback error (id=${compId}):`, e?.message || e);
    }
  }

  // Wait briefly for Adapt completion flag without leaving viewport or exceeding MAX_VIDEO_MS
  const settleDeadline = Math.min(Date.now() + 800, startTime + MAX_VIDEO_MS);
  while (!isComponentComplete(compEl) && Date.now() < settleDeadline) {
    if (ctx.shouldAbort()) break;
    ensureMediaCenteredInViewport(compEl, false);
    await sleep(150);
  }

  const completed = isComponentComplete(compEl);
  console.log(
    '[ModuleWalker]',
    `[Video] Done (id=${compId}, completed=${completed}, elapsed=${Date.now() - startTime}ms)`
  );
  return { handled: true, completed, manualRequired: false };
}

async function handleStorylineComponent(compEl, ctx) {
  const isPendingImg = () => {
    const img = deepHtmlSearch(compEl, 'img#interactive-progress-state');
    const src = (img?.getAttribute?.('src') || '').toLowerCase();
    return src.includes('lab-pending');
  };

  if (isComponentComplete(compEl) && !isPendingImg()) {
    return { handled: true, completed: true, manualRequired: false };
  }

  ctx.reportStage?.('Storyline...');
  if (attemptedStorylines.has(compEl)) {
    return { handled: true, completed: isComponentComplete(compEl), manualRequired: !isComponentComplete(compEl) };
  }
  attemptedStorylines.add(compEl);

  const loadBtn = deepHtmlSearch(compEl, 'button#load_storyline_course, #load_storyline_course, button.story-line__button');
  if (loadBtn && attemptedStorylines.has(loadBtn)) {
    return { handled: true, completed: isComponentComplete(compEl), manualRequired: !isComponentComplete(compEl) };
  }
  if (loadBtn && !isForbiddenWalkerElement(loadBtn) && !isElementDisabled(loadBtn)) {
    console.log('[ModuleWalker]', '[Storyline] Clicking #load_storyline_course');
    attemptedStorylines.add(loadBtn);
    safeClick(loadBtn);
    const start = Date.now();
    while (Date.now() - start < 3000) {
      if (ctx.shouldAbort()) {
        return { handled: true, completed: false, manualRequired: false };
      }
      if (isComponentComplete(compEl) && !isPendingImg()) {
        return { handled: true, completed: true, manualRequired: false };
      }
      await sleep(200);
    }
  }

  const completed = isComponentComplete(compEl) && !isPendingImg();
  console.log('[ModuleWalker]', `[Storyline] Done (completed=${completed})`);
  return { handled: true, completed, manualRequired: !completed };
}

export const COMPONENT_HANDLERS = {
  passive: handlePassiveComponent,
  'multi-item': handleMultiItemComponent,
  'syntax-checker': handleSyntaxCheckerComponent,
  media: handleMediaVideoComponent,
  storyline: handleStorylineComponent
};

/**
 * Dispatches a single non-quiz component to its registered handler.
 */
export async function handleComponent(compEl, ctx) {
  if (!compEl || ctx.shouldAbort()) {
    return { kind: 'skipped', typeName: '', handled: false, completed: false, manualRequired: false };
  }

  const meta = getComponentMeta(compEl);
  if (isComponentComplete(compEl)) {
    return { kind: 'complete', typeName: meta?._component || '', handled: true, completed: true, manualRequired: false };
  }

  const { kind, typeName } = detectComponentTypeInfo(compEl, meta);
  const handler = COMPONENT_HANDLERS[kind];

  if (!handler) {
    return { kind, typeName, handled: false, completed: false, manualRequired: false };
  }

  const res = await handler(compEl, ctx, meta);
  return { kind, typeName, ...res };
}

/**
 * Completes Check Your Understanding & Module Quiz components inside a material module
 * (supports both 1-question carousels and multi-question inline `<buttons-view>` layouts).
 */
export async function completeModuleQuizzes(pageView, ctx) {
  if (!pageView || ctx.shouldAbort()) return;

  const quizHosts = deepHtmlSearch(
    pageView,
    'article-view.abs, mcq-view, gmcq-view, simgmcq-view, simmcq-view, matching-view, matching-dropdown-view, matching-graphic-view, object-matching-view, table-dropdown-view, association-view, ordering-view, dragwords-view, fillblanks-view, textinput-view, yesno-view, slider-view, adaptive-start-screen-view',
    false,
    Infinity
  );
  if (quizHosts.length === 0) return;

  const resultsViews = deepHtmlSearch(pageView, 'assessmentresults-view', false, Infinity);
  const allQuizzesComplete = quizHosts.every(host => {
    if (host.tagName?.toLowerCase() === 'adaptive-start-screen-view') {
      const parentArticle = closestAcrossShadow(host, 'article-view, .article');
      return parentArticle ? isComponentComplete(parentArticle) : false;
    }
    return isComponentComplete(host);
  });
  if (allQuizzesComplete && resultsViews.every(isComponentComplete)) return;

  ctx.reportStage?.('Quiz...');
  console.log('[ModuleWalker]', `[Quiz] Found ${quizHosts.length} quiz host(s), preparing to solve...`);

  // Click Start button on `<adaptive-start-screen-view>` ONLY for incomplete in-module quizzes
  const startScreens = deepHtmlSearch(pageView, 'adaptive-start-screen-view', false, Infinity);
  for (const screen of startScreens) {
    if (ctx.shouldAbort()) return;
    const parentArticle = closestAcrossShadow(screen, 'article-view, .article');
    if (parentArticle && isComponentComplete(parentArticle)) continue;

    const startBtn = deepHtmlSearch(screen, 'div.start-button.start[role="button"], .start-button.start');
    if (startBtn && startBtn.isConnected) {
      safeClick(startBtn);
      await ctx.abortableSleep(900);
    }
  }

  if (ctx.shouldAbort()) return;

  // Wait up to 2.5s for ui-manager / visual-extractor to inject Solve buttons
  const waitStart = Date.now();
  let nativeBtns = [];
  let visualBtns = [];
  while (Date.now() - waitStart < 2500) {
    if (ctx.shouldAbort()) return;
    nativeBtns = deepHtmlSearch(document, '[id^="meowcad-actions-"] button[data-meowcad-role="solve"]', false, Infinity);
    visualBtns = deepHtmlSearch(document, '.visual-extractor-actions button[data-meowcad-role="solve"]', false, Infinity);
    if (nativeBtns.length > 0 || visualBtns.length > 0) break;
    await sleep(180);
  }

  if (ctx.shouldAbort()) return;

  if (nativeBtns.length > 0) {
    await runAutoSolveAdvanceLoop({
      buttonSelector: '[id^="meowcad-actions-"] button[data-meowcad-role="solve"]',
      isAiModeResolver: async () => {
        try {
          const res = await browser.storage.local.get(['aiModeEnabled']);
          return !!res?.aiModeEnabled;
        } catch (e) {
          return false;
        }
      },
      skipIfNativePresent: false,
      managedByWalker: true
    });
  } else if (visualBtns.length > 0) {
    await runAutoSolveAdvanceLoop({
      buttonSelector: '.visual-extractor-actions button[data-meowcad-role="solve"]',
      isAiModeResolver: async () => true,
      skipIfNativePresent: true,
      managedByWalker: true
    });
  }
}
