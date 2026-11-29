import { deepHtmlSearch, getRoot } from "./domHelper.js";
import { onStealthModeChange } from "./stealth-manager.js";
import { runAutoSolveAdvanceLoop, stopSolveAllLoop } from "./solve-all-engine.js";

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

const NON_COMPLETABLE_TAGS = new Set(['blank-view', 'quicknav-view']);

let initialized = false;
let isPageWalking = false;
let abortRequested = false;
let activeWalkToken = 0;
const processedWalkIds = new Set();

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const shouldAbort = (token) => abortRequested || token !== activeWalkToken || !isPageWalking;

const abortableSleep = async (ms, token) => {
  const step = 80;
  let elapsed = 0;
  while (elapsed < ms) {
    if (shouldAbort(token)) return false;
    const wait = Math.min(step, ms - elapsed);
    await sleep(wait);
    elapsed += wait;
  }
  return !shouldAbort(token);
};

function closestAcrossShadow(el, selector) {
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
 * Strict safety guard: never click download links (.pka / .pdf / target="_blank")
 * or quiz Reset / Retry / Show Answer buttons.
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
    if (target === '_blank' || href.endsWith('.pka') || href.endsWith('.pdf') || href.includes('.pka?') || href.includes('.pdf?')) {
      return true;
    }
  }

  const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  if (/^(reset|retry|try\s*again|show\s*(correct\s*)?answer)$/i.test(text)) {
    return true;
  }

  return false;
}

export function isComponentComplete(compEl) {
  if (!compEl) return true;
  if (compEl.classList?.contains('is-complete')) return true;

  const innerComplete = deepHtmlSearch(compEl, '.component.is-complete, .component__inner.is-complete');
  if (innerComplete) return true;

  const parentBlock = closestAcrossShadow(compEl, '.block');
  if (parentBlock?.classList?.contains('is-complete')) return true;

  return false;
}

function safeClick(el) {
  if (!el || !el.isConnected || isForbiddenWalkerElement(el)) return false;
  if (el.disabled || el.getAttribute?.('aria-disabled') === 'true' || el.classList?.contains('is-disabled')) {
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

function isProgressCheckAlertVisible() {
  const alerts = deepHtmlSearch(document, '[role="alert"], .loading-message, sgpulse-loader', false, Infinity);
  for (const el of alerts) {
    const txt = (el?.textContent || '').trim();
    if (/checking\s+for\s+course\s+progress/i.test(txt)) {
      try {
        const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
        if (!style || (style.display !== 'none' && style.visibility !== 'hidden')) {
          return true;
        }
      } catch (e) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Waits until `<page-view>` is mounted with content blocks and any initial progress alert clears.
 */
async function waitForPageReady(token) {
  const start = Date.now();
  while (Date.now() - start < 5000) {
    if (shouldAbort(token)) return null;
    const pageView = deepHtmlSearch(document, 'page-view');
    const hasContent = pageView && (
      deepHtmlSearch(pageView, 'block-view') ||
      deepHtmlSearch(pageView, '.component')
    );
    if (hasContent && !isProgressCheckAlertVisible()) {
      return pageView;
    }
    await sleep(180);
  }
  return deepHtmlSearch(document, 'page-view');
}

/**
 * Step A: Natural step-scroll across `document.documentElement` to trigger Adapt `inview` completion.
 */
async function performNaturalStepScroll(pageView, token) {
  const docEl = document.documentElement;
  const viewH = window.innerHeight || 700;
  const stepPx = Math.max(200, Math.floor(viewH * 0.6));

  if (docEl) {
    const totalHeight = Math.max(docEl.scrollHeight || 0, document.body?.scrollHeight || 0);
    let y = 0;

    while (y <= totalHeight) {
      if (shouldAbort(token)) return;
      try {
        docEl.scrollTop = y;
        if (typeof window.scrollTo === 'function') {
          window.scrollTo(0, y);
        }
      } catch (e) { }
      if (!(await abortableSleep(260, token))) return;
      y += stepPx;
    }

    // Ensure bottom is reached
    try {
      docEl.scrollTop = totalHeight;
      if (typeof window.scrollTo === 'function') {
        window.scrollTo(0, totalHeight);
      }
    } catch (e) { }
    await abortableSleep(280, token);
  }

  // Also explicitly bring any still-incomplete block/component into view
  if (pageView && !shouldAbort(token)) {
    const incompleteBlocks = deepHtmlSearch(pageView, '.block:not(.is-complete), .component:not(.is-complete)', false, Infinity);
    for (const el of incompleteBlocks) {
      if (shouldAbort(token)) return;
      try {
        el.scrollIntoView?.({ behavior: 'auto', block: 'center' });
      } catch (e) { }
      await abortableSleep(120, token);
    }
  }
}

/**
 * Completes Tabs (`<tabs-view>`) by clicking every tab not yet `.is-visited`.
 */
async function completeTabsComponent(comp, token) {
  const tabBtns = deepHtmlSearch(
    comp,
    'button.tabs__nav-item-btn, button.js-tabs-nav-item-btn-click, [role="tab"]',
    false,
    Infinity
  );
  for (const tabBtn of tabBtns) {
    if (shouldAbort(token) || isComponentComplete(comp)) break;
    if (tabBtn.classList?.contains('is-visited')) continue;
    safeClick(tabBtn);
    await abortableSleep(200, token);
  }
}

/**
 * Completes generic Adapt interactive widgets (Accordion, Flipcard, Hotgraphic, Narrative, Reveal).
 */
async function completeGenericInteractive(comp, token) {
  // Accordion
  const accBtns = deepHtmlSearch(comp, '.accordion__item-btn, .accordion-item-title', false, Infinity);
  for (const btn of accBtns) {
    if (shouldAbort(token) || isComponentComplete(comp)) return;
    if (btn.classList?.contains('is-visited')) continue;
    safeClick(btn);
    await abortableSleep(200, token);
  }

  // Flipcard
  const flipItems = deepHtmlSearch(comp, '.flipcard__item, .flipcard__item-front', false, Infinity);
  for (const item of flipItems) {
    if (shouldAbort(token) || isComponentComplete(comp)) return;
    if (item.classList?.contains('is-visited')) continue;
    safeClick(item);
    await abortableSleep(200, token);
  }

  // Hotgraphic
  const pins = deepHtmlSearch(comp, '.hotgraphic__pin, .hotgraphic__pin-btn', false, Infinity);
  for (const pin of pins) {
    if (shouldAbort(token) || isComponentComplete(comp)) return;
    if (pin.classList?.contains('is-visited')) continue;
    safeClick(pin);
    await abortableSleep(240, token);
    const closeBtn = deepHtmlSearch(document, '.notify__close-btn, .hotgraphic-popup__close, .js-notify-close-btn');
    if (closeBtn) {
      safeClick(closeBtn);
      await abortableSleep(180, token);
    }
  }

  // Narrative
  const narrativeRight = deepHtmlSearch(comp, '.narrative__controls-right, .narrative__controls--right');
  if (narrativeRight && !isComponentComplete(comp)) {
    for (let step = 0; step < 20; step++) {
      if (shouldAbort(token) || isComponentComplete(comp)) return;
      if (narrativeRight.disabled || narrativeRight.classList?.contains('is-disabled')) break;
      safeClick(narrativeRight);
      await abortableSleep(220, token);
    }
  }

  // Reveal
  const revealBtns = deepHtmlSearch(comp, '.reveal__widget-button, .reveal-widget-control', false, Infinity);
  for (const btn of revealBtns) {
    if (shouldAbort(token) || isComponentComplete(comp)) return;
    safeClick(btn);
    await abortableSleep(220, token);
  }
}

/**
 * Completes Syntax Checker (`<syntax-checker-view>`) by clicking `button#showall` (never `#reset`).
 */
async function completeSyntaxChecker(comp, token) {
  if (isComponentComplete(comp)) return;
  const showAllBtn = deepHtmlSearch(comp, 'activity-buttons button#showall, button#showall');
  if (showAllBtn && !isForbiddenWalkerElement(showAllBtn)) {
    safeClick(showAllBtn);
    await abortableSleep(350, token);
  }
}

/**
 * Completes Video (`<media-view>`) if not already `.is-complete` after scroll.
 */
async function completeVideoComponent(comp, token) {
  if (isComponentComplete(comp)) return;

  const startTime = Date.now();
  const playBtn = deepHtmlSearch(comp, 'button.vjs-big-play-button');
  if (playBtn) {
    safeClick(playBtn);
    await abortableSleep(250, token);
  }

  let video = deepHtmlSearch(comp, 'video');
  while (!video && Date.now() - startTime < 2000) {
    if (shouldAbort(token) || isComponentComplete(comp)) return;
    await sleep(150);
    video = deepHtmlSearch(comp, 'video');
  }

  if (video) {
    try {
      video.muted = true;
      if (typeof video.play === 'function') {
        await Promise.resolve(video.play()).catch(() => { });
      }
      // Wait briefly for finite duration metadata
      const metaStart = Date.now();
      while ((!Number.isFinite(video.duration) || video.duration <= 0) && Date.now() - metaStart < 1200) {
        if (shouldAbort(token) || isComponentComplete(comp)) return;
        await sleep(120);
      }
      if (Number.isFinite(video.duration) && video.duration > 0) {
        video.currentTime = Math.max(0, video.duration - 0.5);
      }
      video.dispatchEvent?.(new Event('timeupdate', { bubbles: true }));
      video.dispatchEvent?.(new Event('ended', { bubbles: true }));
    } catch (e) { }
  }

  while (!isComponentComplete(comp) && Date.now() - startTime < 4000) {
    if (shouldAbort(token)) return;
    await sleep(200);
  }
}

/**
 * Completes Check Your Understanding & Module Quiz inside a material module
 * using `runAutoSolveAdvanceLoop({ managedByWalker: true })`.
 */
async function completeModuleQuizzes(pageView, token) {
  // Check for incomplete assessment articles or quiz components
  const quizHosts = deepHtmlSearch(
    pageView,
    'article-view.abs, mcq-view, matching-view, object-matching-view, association-view, ordering-view, adaptive-start-screen-view',
    false,
    Infinity
  );
  if (quizHosts.length === 0) return;

  // Skip if all assessment results are already complete
  const resultsViews = deepHtmlSearch(pageView, 'assessmentresults-view', false, Infinity);
  const allQuizzesComplete = quizHosts.every(host => {
    if (host.tagName?.toLowerCase() === 'adaptive-start-screen-view') {
      const parentArticle = closestAcrossShadow(host, 'article-view, .article');
      return parentArticle ? isComponentComplete(parentArticle) : false;
    }
    return isComponentComplete(host);
  });
  if (allQuizzesComplete && resultsViews.every(isComponentComplete)) return;

  // Click Start button on `<adaptive-start-screen-view>` ONLY for incomplete in-module quizzes (never Exam)
  const startScreens = deepHtmlSearch(pageView, 'adaptive-start-screen-view', false, Infinity);
  for (const screen of startScreens) {
    if (shouldAbort(token)) return;
    const parentArticle = closestAcrossShadow(screen, 'article-view, .article');
    if (parentArticle && isComponentComplete(parentArticle)) continue;

    const startBtn = deepHtmlSearch(screen, 'div.start-button.start[role="button"], .start-button.start');
    if (startBtn && startBtn.isConnected) {
      safeClick(startBtn);
      await abortableSleep(900, token);
    }
  }

  if (shouldAbort(token)) return;

  // Wait up to 2.5s for ui-manager / visual-extractor to inject Solve buttons
  const waitStart = Date.now();
  let nativeBtns = [];
  let visualBtns = [];
  while (Date.now() - waitStart < 2500) {
    if (shouldAbort(token)) return;
    nativeBtns = deepHtmlSearch(document, '[id^="meowcad-actions-"] button[data-meowcad-role="solve"]', false, Infinity);
    visualBtns = deepHtmlSearch(document, '.visual-extractor-actions button[data-meowcad-role="solve"]', false, Infinity);
    if (nativeBtns.length > 0 || visualBtns.length > 0) break;
    await sleep(180);
  }

  if (shouldAbort(token)) return;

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

function countRemainingIncompleteComponents(pageView) {
  if (!pageView) return 0;
  const comps = deepHtmlSearch(pageView, '.component, [sgpulse-type="component"]', false, Infinity);
  const seen = new Set();
  let remaining = 0;

  for (const el of comps) {
    const tag = el.tagName?.toLowerCase() || '';
    if (NON_COMPLETABLE_TAGS.has(tag)) continue;

    // Deduplicate host vs inner `.component` wrapper
    const idKey = el.getAttribute?.('modelid') || el.getAttribute?.('data-socialgoodpulse-id') || el;
    if (seen.has(idKey)) continue;
    seen.add(idKey);

    if (!isComponentComplete(el)) {
      remaining++;
    }
  }
  return remaining;
}

export function stopPageWalker() {
  abortRequested = true;
  activeWalkToken++;
  isPageWalking = false;
  stopSolveAllLoop('', true);
}

/**
 * Walks the current Adapt `<page-view>` inside the Course content iframe and sends PAGE_WALK_DONE.
 */
export async function walkCurrentPage({ walkId, isMaterialModule = true } = {}) {
  // Never run inside outer React shell without `<app-root>`
  let appRoot = document.querySelector('app-root');
  if (!appRoot && window === window.top) return null;

  if (!appRoot) {
    const start = Date.now();
    while (!appRoot && Date.now() - start < 2000) {
      await sleep(150);
      appRoot = document.querySelector('app-root');
    }
    if (!appRoot) return null;
  }

  // Deduplicate resent walkId pings
  if (walkId && processedWalkIds.has(walkId)) {
    return null;
  }
  if (walkId) {
    processedWalkIds.add(walkId);
  }

  const sendDone = (payload) => {
    if (!browser?.runtime?.id) return;
    try {
      browser.runtime.sendMessage({
        type: 'PAGE_WALK_DONE',
        action: 'PAGE_WALK_DONE',
        walkId,
        ...payload
      }).catch?.(() => { });
    } catch (e) { }
  };

  // Extra guard: never run on standalone Checkpoint / Final Exams
  const focusRegion = document.querySelector('span#foucs_content[aria-label]');
  const focusLabel = focusRegion?.getAttribute?.('aria-label') || '';
  if (!isMaterialModule || /\b(checkpoint\s*exam|final\s*exam)\b/i.test(focusLabel)) {
    const res = { allComplete: false, remainingCount: 0, aborted: true };
    sendDone(res);
    return res;
  }

  const token = ++activeWalkToken;
  isPageWalking = true;
  abortRequested = false;

  try {
    const pageView = await waitForPageReady(token);
    if (shouldAbort(token)) {
      const res = { allComplete: false, remainingCount: 0, aborted: true };
      sendDone(res);
      return res;
    }

    if (!pageView) {
      const res = { allComplete: false, remainingCount: 1, aborted: false };
      sendDone(res);
      return res;
    }

    // Step A: Natural step-scroll across documentElement (triggers Adapt inview)
    await performNaturalStepScroll(pageView, token);
    if (shouldAbort(token)) {
      const res = { allComplete: false, remainingCount: 0, aborted: true };
      sendDone(res);
      return res;
    }

    // Step B: Complete interactive widgets, syntax checkers, videos, and in-module quizzes
    const tabsList = deepHtmlSearch(pageView, 'tabs-view, .component.tabs', false, Infinity);
    for (const tabs of tabsList) {
      if (shouldAbort(token)) break;
      if (!isComponentComplete(tabs)) {
        await completeTabsComponent(tabs, token);
      }
    }

    const genericInteractiveList = deepHtmlSearch(
      pageView,
      'accordion-view, .component.accordion, flipcard-view, .component.flipcard, hotgraphic-view, .component.hotgraphic, narrative-view, .component.narrative, reveal-view, .component.reveal',
      false,
      Infinity
    );
    for (const widget of genericInteractiveList) {
      if (shouldAbort(token)) break;
      if (!isComponentComplete(widget)) {
        await completeGenericInteractive(widget, token);
      }
    }

    const syntaxList = deepHtmlSearch(pageView, 'syntax-checker-view, .component.syntax-checker', false, Infinity);
    for (const sc of syntaxList) {
      if (shouldAbort(token)) break;
      if (!isComponentComplete(sc)) {
        await completeSyntaxChecker(sc, token);
      }
    }

    const mediaList = deepHtmlSearch(pageView, 'media-view, .component.media', false, Infinity);
    for (const media of mediaList) {
      if (shouldAbort(token)) break;
      if (!isComponentComplete(media)) {
        await completeVideoComponent(media, token);
      }
    }

    if (!shouldAbort(token)) {
      await completeModuleQuizzes(pageView, token);
    }

    if (shouldAbort(token)) {
      const res = { allComplete: false, remainingCount: 0, aborted: true };
      sendDone(res);
      return res;
    }

    // Step C: Wait ~800ms for xAPI to record `.is-complete`, then report back
    await abortableSleep(800, token);
    const remainingCount = countRemainingIncompleteComponents(pageView);
    const result = {
      allComplete: remainingCount === 0,
      remainingCount,
      aborted: shouldAbort(token)
    };
    sendDone(result);
    return result;
  } catch (err) {
    console.error('NetAcad Pokoe Jos: Page Walker error', err);
    const res = { allComplete: false, remainingCount: 1, aborted: false, error: err?.message };
    sendDone(res);
    return res;
  } finally {
    if (token === activeWalkToken) {
      isPageWalking = false;
    }
  }
}

export function initModuleWalkerPage() {
  if (initialized) return;
  initialized = true;

  // Emergency shortcut: Escape inside iframe stops both page worker and shell orchestrator
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isPageWalking) {
      stopPageWalker();
      if (browser?.runtime?.id) {
        browser.storage.local.set({ isWalkingModule: false, walkerStatus: '' });
        browser.runtime.sendMessage({
          type: 'STOP_MODULE_WALKER',
          action: 'STOP_MODULE_WALKER',
          reason: 'Module Walker stopped (Escape).'
        }).catch?.(() => { });
      }
    }
  }, true);

  // Activating Stealth Mode (Alt + H) immediately stops worker silently
  onStealthModeChange((enabled) => {
    if (enabled && isPageWalking) {
      stopPageWalker();
    }
  });

  if (browser?.runtime?.id) {
    browser.runtime.onMessage.addListener((req) => {
      const action = req?.action || req?.type;
      if (action === 'WALK_CURRENT_PAGE') {
        walkCurrentPage(req);
      } else if (action === 'STOP_MODULE_WALKER') {
        stopPageWalker();
      }
    });

    browser.storage.onChanged.addListener((changes, areaName) => {
      if (
        areaName === 'local' &&
        Object.prototype.hasOwnProperty.call(changes, 'isWalkingModule') &&
        changes.isWalkingModule.newValue === false &&
        isPageWalking
      ) {
        stopPageWalker();
      }
    });
  }

  window.addEventListener('beforeunload', () => {
    if (isPageWalking) {
      stopPageWalker();
    }
  });
}
