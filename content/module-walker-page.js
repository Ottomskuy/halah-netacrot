import { deepHtmlSearch } from "./domHelper.js";
import { stopSolveAllLoop } from "./solve-all-engine.js";
import {
  closestAcrossShadow,
  getComponentId,
  getComponentMeta,
  isComponentComplete,
  isComponentOptional,
  isForbiddenWalkerElement,
  isElementVisible,
  clickActiveTrickleButtons,
  sweepElementForInview,
  detectComponentTypeInfo,
  handleComponent,
  completeModuleQuizzes
} from "./component-handlers.js";

export { isForbiddenWalkerElement, isComponentComplete };

const browser = chrome;

const WALKER_MSG_SOURCE = 'MEOWCAD_WALKER';
const NON_COMPLETABLE_TAGS = new Set(['blank-view', 'quicknav-view', 'mentor-view']);
const CUSTOM_COMPONENT_HOST_TAGS = [
  '[sgpulse-type="component"]',
  'syntax-checker-view',
  'storyline-view',
  'tabs-view',
  'accordion-view',
  'flipcard-view',
  'flipper-view',
  'narrative-view',
  'hotgraphic-view',
  'hotgrid-view',
  'reveal-view',
  'stacklist-view',
  'stacker-view',
  'expose-view',
  'blinds-view',
  'expandable-card-view',
  'clickandlearn-view',
  'media-view',
  'brightcove-view',
  'gmcq-view',
  'simgmcq-view',
  'simmcq-view',
  'matching-graphic-view'
];
const COMPONENT_QUERY_SELECTOR = [
  '.component',
  ...CUSTOM_COMPONENT_HOST_TAGS
].join(', ');

const PAGE_READY_TIMEOUT_MS = 4000;
const XAPI_SETTLE_DELAY_MS = 900;

let listenersRegistered = false;
let initialized = false;
let isPageWalking = false;
let abortRequested = false;
let activeWalkToken = 0;
const processedWalkIds = new Set();

function isCourseWorkerFrame() {
  if (typeof window === 'undefined') return false;
  if (window !== window.top) return true;
  // Fallback for standalone Adapt page without outer Course Outline shell
  return Boolean(document?.querySelector?.('app-root')) && !document?.querySelector?.('#course-outline');
}

function getSafeTargetOrigin() {
  const origin = window.location?.origin;
  return origin && origin !== 'null' ? origin : '*';
}

function isTrustedWalkerMessageEvent(event) {
  const data = event?.data;
  if (!data || data.source !== WALKER_MSG_SOURCE) return false;
  const expectedOrigin = window.location?.origin;
  if (expectedOrigin && expectedOrigin !== 'null' && event.origin && event.origin !== expectedOrigin) {
    return false;
  }
  return true;
}

/**
 * Replies to top LMS shell via direct same-origin `window.top.postMessage` (primary)
 * AND `chrome.runtime.sendMessage` relay (backup).
 */
function replyToTopShell(payload, preferredTarget = null) {
  const envelope = {
    source: WALKER_MSG_SOURCE,
    ...payload
  };
  const targetOrigin = getSafeTargetOrigin();

  // Primary: direct same-origin postMessage to top window (bypasses MV3 Service Worker)
  const postTarget =
    (preferredTarget && typeof preferredTarget.postMessage === 'function' && preferredTarget !== window)
      ? preferredTarget
      : (window.top && window.top !== window && typeof window.top.postMessage === 'function' ? window.top : null);

  if (postTarget) {
    try {
      postTarget.postMessage(envelope, targetOrigin);
    } catch (e) { }
  }

  // Backup: chrome.runtime relay through background.js to frameId 0
  if (browser?.runtime?.id) {
    try {
      browser.runtime.sendMessage(envelope).catch?.(() => { });
    } catch (e) { }
  }
}

function handleIncomingShellCommand(req, sendResponse = null, eventSource = null) {
  if (!req || typeof req !== 'object') return false;
  const action = req.action || req.type;

  if (action === 'PING_PAGE_WORKER') {
    if (!isCourseWorkerFrame()) return false;
    const pongPayload = {
      type: 'PONG_PAGE_WORKER',
      action: 'PONG_PAGE_WORKER',
      ok: true,
      ready: true,
      pingId: req.pingId || '',
      hasAppRoot: Boolean(document?.querySelector?.('app-root')),
      url: window.location?.href || ''
    };
    console.log(
      '[ModuleWalker]',
      `[Page] PING_PAGE_WORKER -> PONG_PAGE_WORKER (pingId=${pongPayload.pingId}, hasAppRoot=${pongPayload.hasAppRoot})`
    );
    sendResponse?.(pongPayload);
    replyToTopShell(pongPayload, eventSource);
    return true;
  }

  if (action === 'WALK_CURRENT_PAGE') {
    if (!isCourseWorkerFrame()) return false;
    sendResponse?.({ ok: true, accepted: true });
    walkCurrentPage(req);
    return true;
  }

  if (action === 'STOP_MODULE_WALKER') {
    stopPageWalker();
    sendResponse?.({ ok: true });
    return true;
  }

  return false;
}

/**
 * Registers both `window.addEventListener('message')` and `chrome.runtime.onMessage`
 * immediately at module load so `PING_PAGE_WORKER` is answered even at `document_start`.
 */
function registerWalkerPageListeners() {
  if (listenersRegistered || typeof window === 'undefined') return;
  listenersRegistered = true;

  // Primary direct same-origin postMessage listener (registered at top of module)
  window.addEventListener('message', (event) => {
    if (!isTrustedWalkerMessageEvent(event)) return;
    handleIncomingShellCommand(event.data, null, event.source || null);
  });

  // Backup chrome.runtime listener
  if (browser?.runtime?.id && browser.runtime.onMessage?.addListener) {
    browser.runtime.onMessage.addListener((req, _sender, sendResponse) => {
      handleIncomingShellCommand(req, sendResponse, null);
    });
  }
}

// Register immediately on module evaluation (before any DOM/walk logic runs)
registerWalkerPageListeners();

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

function sendStageUpdate(walkId, shortLabel, stage) {
  if (!stage) return;
  console.log('[ModuleWalker]', `[${shortLabel || 'Page'}] ${stage}`);
  if (!walkId) return;
  replyToTopShell({
    type: 'WALKER_STAGE_UPDATE',
    action: 'WALKER_STAGE_UPDATE',
    walkId,
    shortLabel,
    stage
  });
}

function createWalkContext(token, walkId = '', shortLabel = '') {
  let lastStage = '';
  return {
    token,
    walkId,
    shortLabel,
    shouldAbort: () => shouldAbort(token),
    abortableSleep: (ms) => abortableSleep(ms, token),
    reportStage: (stage) => {
      if (!stage || stage === lastStage || shouldAbort(token)) return;
      lastStage = stage;
      sendStageUpdate(walkId, shortLabel, stage);
    }
  };
}

/**
 * Checks whether `<xapi-loader>` or any `"Checking for course progress"` alert is actually visible on screen.
 */
export function isCourseProgressLoaderVisible() {
  // 1. Check `<xapi-loader>` explicitly (present in article-base-theme courses like Create Digital Content)
  const xapiLoaders = deepHtmlSearch(document, 'xapi-loader', false, Infinity);
  for (const loader of xapiLoaders) {
    if (!loader || !loader.isConnected) continue;
    const txt = (loader.textContent || '').trim();
    if (txt.length > 0 && isElementVisible(loader)) {
      return true;
    }
  }

  // 2. Check generic progress alerts / sgpulse-loader
  const alerts = deepHtmlSearch(document, '[role="alert"], .loading-message, sgpulse-loader', false, Infinity);
  for (const el of alerts) {
    const txt = (el?.textContent || '').trim();
    if (/checking\s+for\s+course\s+progress/i.test(txt) && isElementVisible(el)) {
      return true;
    }
  }
  return false;
}

/**
 * Waits until `<page-view>` is mounted with content blocks AND `<xapi-loader>` / progress alert clears (max 4s).
 */
async function waitForPageReady(token, ctx) {
  ctx?.reportStage?.('Waiting page...');
  const start = Date.now();
  while (Date.now() - start < PAGE_READY_TIMEOUT_MS) {
    if (shouldAbort(token)) return null;
    const pageView = deepHtmlSearch(document, 'page-view');
    const hasContent = pageView && (
      deepHtmlSearch(pageView, 'block-view') ||
      deepHtmlSearch(pageView, '.component')
    );
    if (hasContent && !isCourseProgressLoaderVisible()) {
      console.log('[ModuleWalker]', `[Page] Ready in ${Date.now() - start}ms`);
      return pageView;
    }
    await sleep(160);
  }
  const fallbackPageView = deepHtmlSearch(document, 'page-view');
  console.warn(
    '[ModuleWalker]',
    `[Page] waitForPageReady hit ${PAGE_READY_TIMEOUT_MS}ms cap (pageView=${!!fallbackPageView}, loaderVisible=${isCourseProgressLoaderVisible()})`
  );
  return fallbackPageView;
}

/**
 * Resolves the active scrollable container inside the Course content iframe.
 * Prefers `document.scrollingElement` / `document.documentElement` / `document.body`,
 * falling back to an inner scrollable wrapper if the document root is fixed-height.
 */
export function getActiveScrollContainer(pageView) {
  const docCandidates = [
    document.scrollingElement,
    document.documentElement,
    document.body
  ].filter(Boolean);

  for (const el of docCandidates) {
    const sH = el.scrollHeight || 0;
    const cH = el.clientHeight || window.innerHeight || 0;
    if (sH > cH + 5) {
      return el;
    }
  }

  // Check inner scrollable containers (e.g. `#wrapper`, `.page`, `page-view`, `app-root`)
  const innerCandidates = [
    pageView,
    document.querySelector('#wrapper'),
    document.querySelector('.page'),
    document.querySelector('app-root')
  ].filter(Boolean);

  for (const el of innerCandidates) {
    const sH = el.scrollHeight || 0;
    const cH = el.clientHeight || 0;
    if (sH <= cH + 5) continue;
    try {
      const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
      if (!style || /(auto|scroll|overlay)/i.test(style.overflowY || '')) {
        return el;
      }
    } catch (e) {
      return el;
    }
  }

  return document.scrollingElement || document.documentElement || document.body || pageView || null;
}

/**
 * Step A: Natural step-scroll across the active scrollable container while unlocking any `.trickle__btn`.
 */
export async function performNaturalStepScroll(pageView, ctx) {
  ctx?.reportStage?.('Scrolling...');
  const container = getActiveScrollContainer(pageView);
  const isDocRoot =
    container === document.scrollingElement ||
    container === document.documentElement ||
    container === document.body;

  const viewH = (isDocRoot ? window.innerHeight : container?.clientHeight) || container?.clientHeight || window.innerHeight || 700;
  const stepPx = Math.max(200, Math.floor(viewH * 0.6));

  const getTotalHeight = () => {
    if (!container) return 0;
    if (isDocRoot) {
      return Math.max(
        container.scrollHeight || 0,
        document.documentElement?.scrollHeight || 0,
        document.body?.scrollHeight || 0
      );
    }
    return container.scrollHeight || 0;
  };

  const applyScrollPosition = (scrollY) => {
    try {
      if (container) container.scrollTop = scrollY;
      if (isDocRoot) {
        if (document.documentElement) document.documentElement.scrollTop = scrollY;
        if (document.body) document.body.scrollTop = scrollY;
        if (typeof window.scrollTo === 'function') {
          window.scrollTo(0, scrollY);
        }
      }
      window.dispatchEvent?.(new Event('scroll'));
      if (container && !isDocRoot) {
        container.dispatchEvent?.(new Event('scroll'));
      }
    } catch (e) { }
  };

  if (container) {
    const initialTotal = getTotalHeight();
    console.log(
      '[ModuleWalker]',
      `[Scroll] Container=${container.tagName || 'unknown'} totalHeight=${initialTotal}px viewH=${viewH}px step=${stepPx}px`
    );

    let y = 0;
    let safetySteps = 0;
    const maxSteps = 120;

    while (safetySteps < maxSteps) {
      if (ctx.shouldAbort()) return;
      safetySteps++;

      const totalHeight = getTotalHeight();
      const maxScrollTop = Math.max(0, totalHeight - viewH);
      const scrollY = Math.min(y, maxScrollTop);

      applyScrollPosition(scrollY);

      await clickActiveTrickleButtons(pageView, ctx);
      if (ctx.shouldAbort()) return;

      if (!(await ctx.abortableSleep(220))) return;

      const updatedHeight = getTotalHeight();
      const updatedMaxScrollTop = Math.max(0, updatedHeight - viewH);
      if (scrollY >= updatedMaxScrollTop) {
        // Ensure bottom edge is reached cleanly once
        if (updatedHeight > scrollY) {
          applyScrollPosition(updatedHeight);
        }
        break;
      }
      y += stepPx;
    }

    console.log('[ModuleWalker]', `[Scroll] Completed in ${safetySteps} step(s), finalScrollTop=${container.scrollTop}`);
    await ctx.abortableSleep(220);
  }

  // Explicitly sweep any still-incomplete blocks/components across top & bottom edges (supports tall components)
  if (pageView && !ctx.shouldAbort()) {
    const incompleteBlocks = deepHtmlSearch(pageView, '.block:not(.is-complete), .component:not(.is-complete)', false, Infinity);
    for (const el of incompleteBlocks) {
      if (ctx.shouldAbort()) return;
      await sweepElementForInview(el, ctx);
    }
  }
}

/**
 * Collects unique, active completable components inside `pageView` (deduplicating host vs `.component` inner).
 */
function collectUniqueComponents(pageView) {
  if (!pageView) return [];
  const raw = deepHtmlSearch(pageView, COMPONENT_QUERY_SELECTOR, false, Infinity);
  const hostSelector = CUSTOM_COMPONENT_HOST_TAGS.join(', ');
  const byId = new Map();
  const anonymous = [];

  for (const el of raw) {
    if (!el || !el.isConnected) continue;
    const tag = (el.tagName || '').toLowerCase();
    if (NON_COMPLETABLE_TAGS.has(tag)) continue;

    // Skip empty inactive placeholder custom elements (e.g. hidden 0-child accordion-view in Create Digital Content)
    const isCustomHost = tag.includes('-');
    if (isCustomHost && !el.shadowRoot && (!el.children || el.children.length === 0) && !(el.textContent || '').trim()) {
      continue;
    }

    // If this is an inner `.component` element inside a custom element host, skip it to avoid duplicates
    if (!isCustomHost && el.parentElement) {
      const parentHost = closestAcrossShadow(el.parentElement, hostSelector);
      if (parentHost && parentHost !== el) {
        continue;
      }
    }

    const id = getComponentId(el);
    if (id) {
      const existing = byId.get(id);
      // Prefer custom element host (`*-view`) over inner `<div class="component">`
      if (!existing || (isCustomHost && !(existing.tagName || '').includes('-'))) {
        byId.set(id, el);
      }
    } else {
      anonymous.push(el);
    }
  }

  return [...byId.values(), ...anonymous];
}

/**
 * Unknown Component Radar: collects any remaining mandatory incomplete components for diagnostics.
 */
export function collectUnresolvedComponents(pageView, manualRequiredIds = new Set()) {
  const comps = collectUniqueComponents(pageView);
  const unresolved = [];

  for (const el of comps) {
    const meta = getComponentMeta(el);
    if (isComponentOptional(el, meta)) continue;
    if (isComponentComplete(el)) continue;

    const modelId = getComponentId(el);
    const { kind, typeName } = detectComponentTypeInfo(el, meta);

    unresolved.push({
      tagName: (el.tagName || '').toLowerCase(),
      modelId: modelId || null,
      metaType: meta?._component || typeName || null,
      completionRule: meta?._setCompletionOn || null,
      handlerKind: kind,
      manualRequired: !!(modelId && manualRequiredIds.has(modelId))
    });
  }

  return unresolved;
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
export async function walkCurrentPage({ walkId, chapterTitle = '', shortLabel = '', isMaterialModule = true } = {}) {
  // Never run inside outer React shell without `<app-root>`
  if (!isCourseWorkerFrame()) return null;

  // Deduplicate synchronously BEFORE any await so dual transport (postMessage + runtime) never double-runs
  if (walkId && processedWalkIds.has(walkId)) {
    return null;
  }
  if (walkId) {
    processedWalkIds.add(walkId);
  }

  const label = shortLabel || chapterTitle || 'Page';

  const sendDone = (payload) => {
    console.log('[ModuleWalker]', `[${label}] Sending PAGE_WALK_DONE:`, payload);
    replyToTopShell({
      type: 'PAGE_WALK_DONE',
      action: 'PAGE_WALK_DONE',
      walkId,
      ...payload
    });
  };

  let appRoot = document.querySelector('app-root');
  if (!appRoot) {
    const start = Date.now();
    while (!appRoot && Date.now() - start < 3500) {
      await sleep(140);
      appRoot = document.querySelector('app-root');
    }
    if (!appRoot) {
      console.warn('[ModuleWalker]', '[Page] <app-root> did not mount in iframe within 3.5s');
      const res = { allComplete: false, remainingCount: 1, unresolvedComponents: [], aborted: false, error: 'app-root-not-found' };
      sendDone(res);
      return res;
    }
  }

  console.log('[ModuleWalker]', `[${label}] walkCurrentPage started (walkId=${walkId || 'manual'})`);

  // Extra guard: never run on standalone Checkpoint / Final Exams / Assessments
  const focusRegion = document.querySelector('span#foucs_content[aria-label]');
  const focusLabel = focusRegion?.getAttribute?.('aria-label') || '';
  if (!isMaterialModule || /\b(checkpoint\s*exam|final\s*exam|final\s*assessment)\b/i.test(focusLabel)) {
    const res = { allComplete: false, remainingCount: 0, unresolvedComponents: [], aborted: true };
    sendDone(res);
    return res;
  }

  const token = ++activeWalkToken;
  isPageWalking = true;
  abortRequested = false;
  const ctx = createWalkContext(token, walkId, label);
  const manualRequiredIds = new Set();

  const runComponentPass = async (pageView, isVerificationPass = false) => {
    await clickActiveTrickleButtons(pageView, ctx);
    if (ctx.shouldAbort()) return;

    const components = collectUniqueComponents(pageView);
    console.log(
      '[ModuleWalker]',
      `[${label}] Component pass (${isVerificationPass ? 'verify' : 'primary'}): ${components.length} unique component(s)`
    );
    let hasIncompleteQuiz = false;

    for (const comp of components) {
      if (ctx.shouldAbort()) return;
      if (isComponentComplete(comp)) continue;

      const compId = getComponentId(comp);
      if (isVerificationPass && compId && manualRequiredIds.has(compId)) {
        continue;
      }

      const meta = getComponentMeta(comp);
      const { kind } = detectComponentTypeInfo(comp, meta);

      if (kind === 'quiz') {
        hasIncompleteQuiz = true;
        continue;
      }

      if (kind === 'unknown') {
        // Bring unknown component into view in case it completes on `inview`
        try {
          comp.scrollIntoView?.({ behavior: 'auto', block: 'center' });
        } catch (e) { }
        await ctx.abortableSleep(140);
        continue;
      }

      const outcome = await handleComponent(comp, ctx);
      if (outcome.manualRequired && compId) {
        manualRequiredIds.add(compId);
      }
    }

    if (hasIncompleteQuiz && !ctx.shouldAbort()) {
      await completeModuleQuizzes(pageView, ctx);
    }
  };

  try {
    const pageView = await waitForPageReady(token, ctx);
    if (shouldAbort(token)) {
      const res = { allComplete: false, remainingCount: 0, unresolvedComponents: [], aborted: true };
      sendDone(res);
      return res;
    }

    if (!pageView) {
      const res = { allComplete: false, remainingCount: 1, unresolvedComponents: [], aborted: false };
      sendDone(res);
      return res;
    }

    // Step A: Natural step-scroll + Trickle unlock
    await performNaturalStepScroll(pageView, ctx);
    if (shouldAbort(token)) {
      const res = { allComplete: false, remainingCount: 0, unresolvedComponents: [], aborted: true };
      sendDone(res);
      return res;
    }

    // Step B: Primary component & quiz pass
    await runComponentPass(pageView, false);
    if (shouldAbort(token)) {
      const res = { allComplete: false, remainingCount: 0, unresolvedComponents: [], aborted: true };
      sendDone(res);
      return res;
    }

    // Step B2: Single brief verification pass if non-manual components remain incomplete
    const midUnresolved = collectUnresolvedComponents(pageView, manualRequiredIds)
      .filter(item => !item.manualRequired && item.handlerKind !== 'unknown');
    if (midUnresolved.length > 0 && !shouldAbort(token)) {
      await ctx.abortableSleep(250);
      await runComponentPass(pageView, true);
    }

    if (shouldAbort(token)) {
      const res = { allComplete: false, remainingCount: 0, unresolvedComponents: [], aborted: true };
      sendDone(res);
      return res;
    }

    // Step C: Allow ~900ms for xAPI `activities/state` sync, then run Unknown Component Radar
    ctx.reportStage('Syncing...');
    await abortableSleep(XAPI_SETTLE_DELAY_MS, token);
    const unresolvedComponents = collectUnresolvedComponents(pageView, manualRequiredIds);
    if (unresolvedComponents.length > 0) {
      console.warn('[NetAcad Pokoe Jos][Walker Radar] Unresolved components:', unresolvedComponents);
    }

    const result = {
      allComplete: unresolvedComponents.length === 0,
      remainingCount: unresolvedComponents.length,
      unresolvedComponents,
      aborted: shouldAbort(token)
    };
    sendDone(result);
    return result;
  } catch (err) {
    console.error('[ModuleWalker] Page Walker error:', err);
    const res = { allComplete: false, remainingCount: 1, unresolvedComponents: [], aborted: false, error: err?.message };
    sendDone(res);
    return res;
  } finally {
    if (token === activeWalkToken) {
      isPageWalking = false;
    }
  }
}

export function initModuleWalkerPage() {
  // Ensure message listeners are registered (idempotent if already registered at module load)
  registerWalkerPageListeners();

  if (initialized) return;
  initialized = true;

  if (browser?.runtime?.id && browser.storage?.onChanged?.addListener) {
    browser.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;

      if (
        Object.prototype.hasOwnProperty.call(changes, 'isWalkingModule') &&
        changes.isWalkingModule.newValue === false &&
        isPageWalking
      ) {
        stopPageWalker();
      }

      // Only abort when Stealth Mode is toggled ON (false -> true) WHILE walking;
      // pre-existing stealthMode=true from before Start must NOT abort the worker.
      if (
        Object.prototype.hasOwnProperty.call(changes, 'stealthMode') &&
        changes.stealthMode.newValue === true &&
        changes.stealthMode.oldValue !== true &&
        isPageWalking
      ) {
        console.log('[ModuleWalker]', '[Page] Stealth Mode enabled during walk (Alt + H) -> stopping silently.');
        stopPageWalker();
      }
    });
  }

  // Emergency shortcut: Escape inside iframe stops both page worker and shell orchestrator
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isPageWalking) {
      stopPageWalker();
      if (browser?.runtime?.id) {
        browser.storage.local.set({ isWalkingModule: false, walkerStatus: '' });
      }
      replyToTopShell({
        type: 'STOP_MODULE_WALKER',
        action: 'STOP_MODULE_WALKER',
        reason: 'Module Walker stopped (Escape).'
      });
    }
  }, true);

  window.addEventListener('beforeunload', () => {
    if (isPageWalking) {
      stopPageWalker();
    }
  });
}
