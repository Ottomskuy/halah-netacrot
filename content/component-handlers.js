import { deepHtmlSearch, getRoot } from "./domHelper.js";
import { runAutoSolveAdvanceLoop } from "./solve-all-engine.js";

const browser = chrome;

const PROBE_EVENT = '__meowcad_probe_model__';
const PROBE_BY_ID_EVENT = '__meowcad_probe_model_by_id__';
const RESULT_ATTR = 'data-meowcad-model-result';

export const FORBIDDEN_WALKER_SELECTOR = [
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

export const NON_GRADED_COMPONENT_TAGS = new Set([
  'blank-view',
  'quicknav-view',
  'mentor-view',
  'locked-content-view'
]);

export const COMPONENT_QUERY_SELECTOR = [
  '.component',
  '[sgpulse-type="component"]',
  'base-view[type="component"]',
  'tabs-view',
  'accordion-view',
  'flipcard-view',
  'flipper-view',
  'hotgraphic-view',
  'hotgrid-view',
  'narrative-view',
  'reveal-view',
  'stacklist-view',
  'stacker-view',
  'blinds-view',
  'expandable-card-view',
  'clickandlearn-view',
  'cards-view',
  'expose-view',
  'switch-it-view',
  'syntax-checker-view',
  'media-view',
  'my-video-player',
  'brightcove-view',
  'interactive-multi-video-view',
  'web-component-media',
  'storyline-view',
  'mcq-view',
  'gmcq-view',
  'simgmcq-view',
  'simmcq-view',
  'matching-view',
  'matching-dropdown-view',
  'matching-graphic-view',
  'object-matching-view',
  'association-view',
  'ordering-view',
  'table-dropdown-view',
  'dynamic-dropdown-view',
  'list-picker-view',
  'fillblanks-view',
  'dragwords-view',
  'textinput-view',
  'opentextinput-view',
  'yesno-view',
  'slider-view'
].join(', ');

const MULTI_ITEM_TYPES = new Set([
  'tabs',
  'accordion',
  'flipcard',
  'flipper',
  'hotgraphic',
  'hotgrid',
  'narrative',
  'reveal',
  'stacklist',
  'stacker',
  'blinds',
  'expandable-card',
  'clickandlearn',
  'cards',
  'expose',
  'switch-it'
]);

const QUIZ_TYPES = new Set([
  'mcq',
  'gmcq',
  'simgmcq',
  'simmcq',
  'inlinefeedbackmcq',
  'matching',
  'matching-dropdown',
  'matching-graphic',
  'objectmatching',
  'association',
  'ordering',
  'table-dropdown',
  'dynamic-dropdown',
  'list-picker',
  'fillblanks',
  'dragwords',
  'textinput',
  'opentextinput',
  'yesno',
  'slider'
]);

const PASSIVE_TYPES = new Set([
  'text',
  'graphic',
  'table',
  'dynamic-graphic',
  'code',
  'packettracer',
  'packet-tracer',
  'commandwindow',
  'heading'
]);

const MEDIA_TYPES = new Set([
  'media',
  'brightcove',
  'interactive-multi-video',
  'web-component-media',
  'video'
]);

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const abortableSleep = async (ms, shouldAbort) => {
  const step = 80;
  let elapsed = 0;
  while (elapsed < ms) {
    if (shouldAbort()) return false;
    const wait = Math.min(step, ms - elapsed);
    await sleep(wait);
    elapsed += wait;
  }
  return !shouldAbort();
};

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

/**
 * Synchronously queries live LitElement/Adapt `.model` state from Main World via `main-world-bridge.js`.
 */
export function queryMainWorldModel(compEl, modelId = null) {
  if (typeof document === 'undefined' || !document.documentElement) return null;

  try {
    document.documentElement.removeAttribute(RESULT_ATTR);

    if (compEl && typeof compEl.dispatchEvent === 'function' && typeof CustomEvent === 'function') {
      compEl.dispatchEvent(new CustomEvent(PROBE_EVENT, { bubbles: true, composed: true }));
    }

    let raw = document.documentElement.getAttribute(RESULT_ATTR);
    if (!raw && modelId) {
      document.dispatchEvent(new CustomEvent(PROBE_BY_ID_EVENT, { detail: String(modelId) }));
      raw = document.documentElement.getAttribute(RESULT_ATTR);
    }

    document.documentElement.removeAttribute(RESULT_ATTR);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (e) {
    try { document.documentElement.removeAttribute(RESULT_ATTR); } catch (_) { }
    return null;
  }
}

export function extractModelIdFromElement(el) {
  if (!el) return null;
  const direct =
    el.getAttribute?.('modelid') ||
    el.getAttribute?.('data-socialgoodpulse-id');
  if (direct) return direct;

  const classList = Array.from(el.classList || []);
  const uuidLike = classList.find(c => /^[0-9a-f]{24,}$|^[0-9a-f]{8}-[0-9a-f-]{12,}$/i.test(c));
  return uuidLike || null;
}

export function getComponentMetadata(compEl) {
  const modelId = extractModelIdFromElement(compEl);
  const metaMap = typeof window !== 'undefined' ? window.netacadComponentMeta : null;
  const staticMeta = modelId && metaMap?.get ? metaMap.get(modelId) : null;
  const liveModel = queryMainWorldModel(compEl, modelId);

  if (liveModel && staticMeta) {
    return { ...staticMeta, ...liveModel };
  }
  return liveModel || staticMeta || null;
}

export function isOptionalComponent(compEl, meta = null, { includePlpDisabledForPassive = true } = {}) {
  const tag = compEl?.tagName?.toLowerCase() || '';
  if (NON_GRADED_COMPONENT_TAGS.has(tag)) return true;

  const m = meta || getComponentMetadata(compEl);
  if (!m) return false;
  if (m._isOptional === true) return true;

  if (m._pageLevelProgress && m._pageLevelProgress._isEnabled === false) {
    const rawCompType = String(m._component || (tag.endsWith('-view') ? tag.slice(0, -5) : '')).toLowerCase();
    // Never skip interactive widgets, videos, or quizzes during execution just because PLP plugin is disabled
    const requiresAction =
      MULTI_ITEM_TYPES.has(rawCompType) ||
      MEDIA_TYPES.has(rawCompType) ||
      QUIZ_TYPES.has(rawCompType) ||
      rawCompType === 'syntax-checker' ||
      rawCompType === 'storyline';
    if (!requiresAction && includePlpDisabledForPassive) {
      return true;
    }
  }
  return false;
}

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
  }

  const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  if (/^(reset|retry|try\s*again|show\s*(correct\s*)?answer)$/i.test(text)) {
    return true;
  }

  return false;
}

export function isComponentComplete(compEl, meta = null) {
  if (!compEl) return true;
  if (isOptionalComponent(compEl, meta)) return true;

  const m = meta || getComponentMetadata(compEl);
  if (m && m._isComplete === true) return true;

  if (compEl.classList?.contains('is-complete')) return true;

  const innerComplete = deepHtmlSearch(
    compEl,
    '.component.is-complete, .component__inner.is-complete, .is-complete[data-socialgoodpulse-id]'
  );
  if (innerComplete) return true;

  const hasExplicitIncomplete = !!deepHtmlSearch(compEl, '.is-incomplete');
  if (hasExplicitIncomplete) return false;

  const parentBlock = closestAcrossShadow(compEl, '.block');
  if (parentBlock?.classList?.contains('is-complete')) return true;

  return false;
}

function safeClick(el, { scrollCenter = true } = {}) {
  if (!el || !el.isConnected || isForbiddenWalkerElement(el)) return false;
  if (el.disabled || el.getAttribute?.('aria-disabled') === 'true' || el.classList?.contains('is-disabled')) {
    return false;
  }

  try {
    if (scrollCenter && typeof el.scrollIntoView === 'function') {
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

export function normalizeComponentType(compEl, meta = null) {
  const m = meta || getComponentMetadata(compEl);
  if (m?._component) {
    return String(m._component).toLowerCase();
  }
  const tag = compEl?.tagName?.toLowerCase() || '';
  if (tag.endsWith('-view')) {
    return tag.slice(0, -5);
  }
  const cls = String(compEl?.className || '');
  for (const key of [
    ...MULTI_ITEM_TYPES,
    ...QUIZ_TYPES,
    ...PASSIVE_TYPES,
    ...MEDIA_TYPES,
    'syntax-checker',
    'storyline'
  ]) {
    if (cls.includes(key)) return key;
  }
  return tag || 'unknown';
}

/**
 * Sweeps tall elements from top edge (`rect.top < 0`) to bottom edge (`rect.bottom <= innerHeight`)
 * so Adapt's `IntersectionObserver` records both `hasSeenTop` and `hasSeenBottom`.
 */
export async function sweepElementForInview(el, shouldAbort) {
  if (!el || typeof el.getBoundingClientRect !== 'function') return;
  try {
    el.scrollIntoView?.({ behavior: 'auto', block: 'start' });
  } catch (e) { }
  if (!(await abortableSleep(150, shouldAbort))) return;

  const docEl = document.documentElement;
  const viewH = window.innerHeight || docEl?.clientHeight || 700;
  const rect = el.getBoundingClientRect();
  if (docEl && rect.height > viewH * 0.85) {
    const stepPx = Math.max(180, Math.floor(viewH * 0.6));
    let scrolled = 0;
    const targetSpan = rect.height + 160;
    while (scrolled < targetSpan && !shouldAbort()) {
      const nextY = (docEl.scrollTop || 0) + stepPx;
      try {
        docEl.scrollTop = nextY;
        window.scrollTo?.(0, nextY);
      } catch (e) { }
      scrolled += stepPx;
      await abortableSleep(140, shouldAbort);
    }
  }

  try {
    el.scrollIntoView?.({ behavior: 'auto', block: 'end' });
  } catch (e) { }
  await abortableSleep(180, shouldAbort);
}

/**
 * Clicks any active/unlocked `.trickle__btn` buttons to reveal gated blocks below.
 */
export async function clickVisibleTrickleButtons(rootNode, shouldAbort) {
  const btns = deepHtmlSearch(rootNode, '.trickle__btn, .js-trickle-btn', false, Infinity);
  let clicked = 0;
  for (const btn of Array.isArray(btns) ? btns : []) {
    if (shouldAbort()) break;
    if (!btn.isConnected || isForbiddenWalkerElement(btn)) continue;
    if (safeClick(btn)) {
      clicked++;
      await abortableSleep(260, shouldAbort);
    }
  }
  return clicked;
}

async function handleMultiItemWidget(comp, shouldAbort) {
  try {
    comp.scrollIntoView?.({ behavior: 'auto', block: 'center' });
  } catch (e) { }

  const itemSelectors = [
    'button.tabs__nav-item-btn',
    'button.js-tabs-nav-item-btn-click',
    '[role="tab"]',
    '.accordion__item-btn',
    '.accordion__item-title',
    '.accordion-item-title',
    '.accordion__item button',
    '.flipcard__item',
    '.flipcard__item-front',
    '.flipcard__widget button',
    '.flipcard__widget [role="button"]',
    '.flipper__item',
    '.flipper__btn',
    '.hotgraphic__pin',
    '.hotgraphic__pin-btn',
    '.hotgraphic-mobile__item-btn',
    '.hotgrid__item',
    '.hotgrid__item-btn',
    '.blinds__item',
    '.blinds__btn',
    '.stacklist__btn',
    '.stacker__btn',
    '.expandable-card__btn',
    '.clickandlearn__item',
    '.cards__item',
    '.expose__item',
    '.switch-it__btn',
    '.reveal__widget-button',
    '.reveal-widget-control'
  ].join(', ');

  const buttons = deepHtmlSearch(comp, itemSelectors, false, Infinity);
  console.log('[ModuleWalker] Multi-item widget:', comp.tagName?.toLowerCase(), 'items=', Array.isArray(buttons) ? buttons.length : 0);

  for (const btn of Array.isArray(buttons) ? buttons : []) {
    if (shouldAbort() || isComponentComplete(comp)) return;
    if (btn.classList?.contains('is-visited')) continue;
    safeClick(btn);
    await abortableSleep(220, shouldAbort);

    // Close popup/notify overlay if hotgraphic/hotgrid/narrative opened one
    const closeBtn = deepHtmlSearch(
      document,
      '.notify__close-btn, .hotgraphic-popup__close, .hotgraphic__popup-close, .js-notify-close-btn, .js-popup-close-btn, notify-view button[aria-label*="Close" i], .notify__popup button[aria-label*="Close" i]'
    );
    if (closeBtn && !isForbiddenWalkerElement(closeBtn)) {
      safeClick(closeBtn);
      await abortableSleep(160, shouldAbort);
    }
  }

  // Narrative next arrows
  const narrativeRight = deepHtmlSearch(comp, '.narrative__controls-right, .narrative__controls--right');
  if (narrativeRight && !isComponentComplete(comp)) {
    for (let step = 0; step < 20; step++) {
      if (shouldAbort() || isComponentComplete(comp)) return;
      if (narrativeRight.disabled || narrativeRight.classList?.contains('is-disabled')) break;
      safeClick(narrativeRight);
      await abortableSleep(220, shouldAbort);
    }
  }
}

async function handleSyntaxChecker(comp, shouldAbort) {
  if (isComponentComplete(comp)) return;
  const showAllBtn = deepHtmlSearch(comp, 'activity-buttons button#showall, button#showall');
  if (showAllBtn && !isForbiddenWalkerElement(showAllBtn)) {
    safeClick(showAllBtn);
    await abortableSleep(350, shouldAbort);
  }
}

async function playSingleVideoElement(comp, shouldAbort) {
  // Keep video centered in viewport to prevent media-view IntersectionObserver({ threshold: 0.1 }) auto-pause
  try {
    comp.scrollIntoView?.({ behavior: 'auto', block: 'center' });
  } catch (e) { }
  await abortableSleep(150, shouldAbort);

  const startTime = Date.now();
  const playBtn = deepHtmlSearch(comp, 'button.vjs-big-play-button, button[aria-label*="Play" i]');
  if (playBtn) {
    safeClick(playBtn, { scrollCenter: true });
    await abortableSleep(220, shouldAbort);
  }

  let video = deepHtmlSearch(comp, 'video');
  while (!video && Date.now() - startTime < 3500) {
    if (shouldAbort() || isComponentComplete(comp)) return;
    await sleep(150);
    video = deepHtmlSearch(comp, 'video');
  }

  if (video) {
    try {
      video.scrollIntoView?.({ behavior: 'auto', block: 'center' });
      video.muted = true;
      try { video.playbackRate = 8; } catch (e) { }
      if (typeof video.play === 'function') {
        await Promise.resolve(video.play()).catch(() => { });
      }
      const metaStart = Date.now();
      while ((!Number.isFinite(video.duration) || video.duration <= 0) && Date.now() - metaStart < 1500) {
        if (shouldAbort() || isComponentComplete(comp)) return;
        await sleep(120);
      }
      if (Number.isFinite(video.duration) && video.duration > 0) {
        video.currentTime = Math.max(0, video.duration - 0.15);
      }
      await abortableSleep(250, shouldAbort);
      video.dispatchEvent?.(new Event('timeupdate', { bubbles: true }));
      video.dispatchEvent?.(new Event('ended', { bubbles: true }));
    } catch (e) { }
  }
}

async function handleMediaComponent(comp, shouldAbort) {
  if (isComponentComplete(comp)) return { rescanPage: false };

  // Handle multi-video playlist tabs/buttons (`interactive-multi-video-view` / video playlist items)
  const playlistBtns = deepHtmlSearch(
    comp,
    '.video-playlist__item, .multi-video__item, .js-video-item, [data-video-id]',
    false,
    Infinity
  );

  if (Array.isArray(playlistBtns) && playlistBtns.length > 1) {
    for (const itemBtn of playlistBtns) {
      if (shouldAbort() || isComponentComplete(comp)) break;
      safeClick(itemBtn, { scrollCenter: true });
      await abortableSleep(250, shouldAbort);
      await playSingleVideoElement(comp, shouldAbort);
      await abortableSleep(350, shouldAbort);
    }
  } else {
    await playSingleVideoElement(comp, shouldAbort);
  }

  const waitEnd = Date.now();
  while (!isComponentComplete(comp) && Date.now() - waitEnd < 4000) {
    if (shouldAbort()) break;
    await sleep(200);
  }

  // `onMediaEnded()` can emit `enable:textinput` unlocking follow-up textinput components
  return { rescanPage: true };
}

async function closeStorylinePopupIfOpen(shouldAbort) {
  const popup = deepHtmlSearch(document, 'storylinetest-popup');
  if (!popup) return;
  const closeBtn = deepHtmlSearch(
    document,
    'storylinetest-popup .notify__close-btn, .notify__close-btn, .js-notify-close-btn, .storyline-popup__close'
  );
  if (closeBtn && !isForbiddenWalkerElement(closeBtn)) {
    safeClick(closeBtn);
    await abortableSleep(200, shouldAbort);
  }
}

async function handleStorylineComponent(comp, shouldAbort) {
  if (isComponentComplete(comp)) return { manualRequired: false };

  const loadBtn = deepHtmlSearch(comp, '#load_storyline_course, button[id*="storyline"]');
  if (loadBtn && !isForbiddenWalkerElement(loadBtn)) {
    safeClick(loadBtn);
    await abortableSleep(2500, shouldAbort);
  }

  if (isComponentComplete(comp)) {
    await closeStorylinePopupIfOpen(shouldAbort);
    return { manualRequired: false };
  }

  // Storyline canvas requires manual interaction -> close popup cleanly so subsequent blocks aren't obscured
  await closeStorylinePopupIfOpen(shouldAbort);
  return { manualRequired: true };
}

export async function completeModuleQuizzes(pageView, shouldAbort) {
  const quizHosts = deepHtmlSearch(
    pageView,
    'article-view.abs, adaptive-start-screen-view, mcq-view, gmcq-view, simmcq-view, simgmcq-view, matching-view, matching-graphic-view, object-matching-view, association-view, ordering-view, table-dropdown-view, fillblanks-view, dragwords-view, textinput-view, yesno-view, slider-view',
    false,
    Infinity
  );
  if (!Array.isArray(quizHosts) || quizHosts.length === 0) return;

  const resultsViews = deepHtmlSearch(pageView, 'assessmentresults-view', false, Infinity);
  const allQuizzesComplete = quizHosts.every(host => {
    if (host.tagName?.toLowerCase() === 'adaptive-start-screen-view') {
      const parentArticle = closestAcrossShadow(host, 'article-view, .article');
      return parentArticle ? isComponentComplete(parentArticle) : false;
    }
    return isComponentComplete(host);
  });
  if (allQuizzesComplete && (!Array.isArray(resultsViews) || resultsViews.every(r => isComponentComplete(r)))) {
    return;
  }

  // Click Start on non-exam intro screens
  const startScreens = deepHtmlSearch(pageView, 'adaptive-start-screen-view', false, Infinity);
  for (const screen of Array.isArray(startScreens) ? startScreens : []) {
    if (shouldAbort()) return;
    const parentArticle = closestAcrossShadow(screen, 'article-view, .article');
    if (parentArticle && isComponentComplete(parentArticle)) continue;

    const startBtn = deepHtmlSearch(screen, 'div.start-button.start[role="button"], .start-button.start');
    if (startBtn && startBtn.isConnected) {
      safeClick(startBtn);
      await abortableSleep(900, shouldAbort);
    }
  }

  if (shouldAbort()) return;

  // Wait up to 4s if `components.json` is still loading via Main World Bridge, then look for Solve buttons
  const waitStart = Date.now();
  let nativeBtns = [];
  let visualBtns = [];
  while (Date.now() - waitStart < 4000) {
    if (shouldAbort()) return;
    nativeBtns = deepHtmlSearch(document, '[id^="meowcad-actions-"] button[data-meowcad-role="solve"]', false, Infinity);
    visualBtns = deepHtmlSearch(document, '.visual-extractor-actions button[data-meowcad-role="solve"]', false, Infinity);
    const stillLoading = typeof window !== 'undefined' && !!window.__meowcadComponentsLoading;
    if (nativeBtns.length > 0 || (visualBtns.length > 0 && !stillLoading)) break;
    await sleep(180);
  }

  console.log('[ModuleWalker] completeModuleQuizzes buttons found:', {
    nativeCount: nativeBtns.length,
    visualCount: visualBtns.length
  });

  if (shouldAbort()) return;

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
    // Only invoke Visual Extractor in Auto-Walker when AI Mode has an API key configured
    let canRunAi = false;
    try {
      const cfg = await browser.storage.local.get(['apiKey', 'responseLogic']);
      canRunAi = Boolean(cfg?.apiKey && String(cfg.apiKey).trim()) && (cfg?.responseLogic || 'letter-only') === 'letter-only';
    } catch (e) { }

    if (!canRunAi) {
      console.warn('[ModuleWalker] Skipping visual quiz buttons: no API key or non-letter-only responseLogic.');
      return;
    }

    await runAutoSolveAdvanceLoop({
      buttonSelector: '.visual-extractor-actions button[data-meowcad-role="solve"]',
      isAiModeResolver: async () => true,
      skipIfNativePresent: true,
      managedByWalker: true
    });
  }
}

/**
 * Dispatches the appropriate completion handler for a single Adapt component.
 */
export async function handleComponentByType(compEl, shouldAbort) {
  if (!compEl || shouldAbort()) return { skipped: true };

  const meta = getComponentMetadata(compEl);
  const tagName = compEl.tagName?.toLowerCase() || '';
  if (NON_GRADED_COMPONENT_TAGS.has(tagName) || isOptionalComponent(compEl, meta)) {
    return { skipped: true, optional: true };
  }
  if (isComponentComplete(compEl, meta)) {
    return { completed: true };
  }

  const type = normalizeComponentType(compEl, meta);
  const compId = extractModelIdFromElement(compEl);
  console.log(`[ModuleWalker] Handling component: tag=${tagName} type=${type} id=${compId || 'none'}`);

  try {
    compEl.scrollIntoView?.({ behavior: 'auto', block: 'center' });
  } catch (e) { }

  if (PASSIVE_TYPES.has(type)) {
    await sweepElementForInview(compEl, shouldAbort);
    return { completed: isComponentComplete(compEl, meta), type };
  }

  if (MULTI_ITEM_TYPES.has(type)) {
    await handleMultiItemWidget(compEl, shouldAbort);
    return { completed: isComponentComplete(compEl, meta), type };
  }

  if (type === 'syntax-checker') {
    await handleSyntaxChecker(compEl, shouldAbort);
    return { completed: isComponentComplete(compEl, meta), type };
  }

  if (MEDIA_TYPES.has(type)) {
    const mediaRes = await handleMediaComponent(compEl, shouldAbort);
    return { completed: isComponentComplete(compEl, meta), type, ...mediaRes };
  }

  if (type === 'storyline') {
    const storyRes = await handleStorylineComponent(compEl, shouldAbort);
    return { completed: isComponentComplete(compEl, meta), type, ...storyRes };
  }

  if (QUIZ_TYPES.has(type)) {
    return { deferToQuizRunner: true, type };
  }

  // Fallback sweep for unknown components
  await sweepElementForInview(compEl, shouldAbort);
  return { unknown: true, completed: isComponentComplete(compEl, meta), type };
}
