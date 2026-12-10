import { deepHtmlSearch } from "./domHelper.js";
import { stopSolveAllLoop } from "./solve-all-engine.js";
import {
  COMPONENT_QUERY_SELECTOR,
  NON_GRADED_COMPONENT_TAGS,
  clickVisibleTrickleButtons,
  completeModuleQuizzes,
  extractModelIdFromElement,
  getComponentMetadata,
  handleComponentByType,
  isComponentComplete,
  isOptionalComponent,
  normalizeComponentType
} from "./component-handlers.js";

const browser = chrome;
export const WALKER_MSG_SOURCE = 'MEOWCAD_WALKER';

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

function postToTopShell(payload) {
  try {
    if (window.top && window.top !== window) {
      window.top.postMessage(
        { source: WALKER_MSG_SOURCE, ...payload },
        window.location.origin
      );
    }
  } catch (e) { }
}

function sendStageUpdate(stageText) {
  const payload = {
    type: 'WALKER_STAGE_UPDATE',
    action: 'WALKER_STAGE_UPDATE',
    stageText
  };
  postToTopShell(payload);
  if (browser?.runtime?.id) {
    try {
      browser.runtime.sendMessage(payload).catch?.(() => { });
    } catch (e) { }
  }
}

function isElementVisible(el) {
  if (!el || !el.isConnected) return false;
  try {
    const style = window.getComputedStyle ? window.getComputedStyle(el) : null;
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
      return false;
    }
    if (typeof el.getBoundingClientRect === 'function') {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return false;
    }
  } catch (e) { }
  return true;
}

function isXapiLoaderVisible() {
  const alerts = deepHtmlSearch(
    document,
    'xapi-loader, [role="alert"], .loading-message, sgpulse-loader',
    false,
    Infinity
  );
  for (const el of Array.isArray(alerts) ? alerts : []) {
    if (!isElementVisible(el)) continue;
    const tag = el.tagName?.toLowerCase() || '';
    const txt = (el.textContent || '').trim();
    if (tag === 'xapi-loader' || /checking\s+for\s+course\s+progress/i.test(txt)) {
      return true;
    }
  }
  return false;
}

async function waitForPageReady(token) {
  const start = Date.now();
  while (Date.now() - start < 4500) {
    if (shouldAbort(token)) return null;
    const pageView = deepHtmlSearch(document, 'page-view');
    const hasContent =
      pageView &&
      (deepHtmlSearch(pageView, 'block-view') || deepHtmlSearch(pageView, '.component'));
    if (hasContent && !isXapiLoaderVisible()) {
      return pageView;
    }
    await sleep(180);
  }
  return deepHtmlSearch(document, 'page-view');
}

/**
 * Step A: Incremental step-scroll (~65% viewport height per step down to `scrollHeight`)
 * triggering tall-component `inview` (`hasSeenTop && hasSeenBottom`) and unlocking `.trickle__btn`.
 */
function getScrollableContainers() {
  const candidates = [
    document.documentElement,
    document.body,
    document.getElementById('wrapper'),
    document.querySelector('.page'),
    document.querySelector('.contentobject')
  ].filter(Boolean);

  return candidates.filter((el, idx, arr) => {
    if (arr.indexOf(el) !== idx) return false;
    return (el.scrollHeight || 0) > (el.clientHeight || 0) + 10 || el === document.documentElement;
  });
}

async function performIncrementalStepScroll(pageView, token) {
  const docEl = document.documentElement;
  const viewH = window.innerHeight || docEl?.clientHeight || 700;
  const stepPx = Math.max(220, Math.floor(viewH * 0.65));
  const scrollContainers = getScrollableContainers();

  if (docEl) {
    let y = 0;
    let safetySteps = 0;
    while (safetySteps < 140) {
      if (shouldAbort(token)) return;
      const totalHeight = Math.max(
        docEl.scrollHeight || 0,
        document.body?.scrollHeight || 0,
        ...scrollContainers.map(c => c.scrollHeight || 0)
      );
      try {
        for (const container of scrollContainers) {
          container.scrollTop = y;
        }
        window.scrollTo?.(0, y);
      } catch (e) { }

      await clickVisibleTrickleButtons(pageView || document, () => shouldAbort(token));
      if (!(await abortableSleep(220, token))) return;

      if (y >= totalHeight) break;
      y = Math.min(totalHeight, y + stepPx);
      safetySteps++;
    }
    console.log(`[ModuleWalker] Step A scroll complete: steps=${safetySteps}, maxHeight=${Math.max(docEl.scrollHeight || 0, document.body?.scrollHeight || 0)}`);
  }
}

const CONTAINER_VIEW_TAGS = new Set(['page-view', 'article-view', 'block-view', 'base-view']);
function isInsideComponentView(el) {
  let cur = el.parentElement || el.getRootNode?.()?.host || null;
  let depth = 0;
  while (cur && depth < 8) {
    const t = cur.tagName?.toLowerCase() || '';
    if (t.endsWith('-view') && !CONTAINER_VIEW_TAGS.has(t)) return true;
    if (t === 'block-view' || t === 'page-view') return false;
    cur = cur.parentElement || cur.getRootNode?.()?.host || null;
    depth++;
  }
  return false;
}

function collectPageComponents(pageView) {
  const raw = deepHtmlSearch(pageView, COMPONENT_QUERY_SELECTOR, false, Infinity);
  const byKey = new Map();

  for (const el of Array.isArray(raw) ? raw : []) {
    if (!el || !el.isConnected) continue;
    const tag = el.tagName?.toLowerCase() || '';
    if (NON_GRADED_COMPONENT_TAGS.has(tag)) continue;

    const modelId = extractModelIdFromElement(el);
    if (!tag.endsWith('-view') && isInsideComponentView(el)) continue;
    const key = modelId || el;
    const existing = byKey.get(key);
    const isSpecificView = tag.endsWith('-view') && tag !== 'base-view';
    const existingIsSpecificView = !!existing && existing.tagName?.toLowerCase().endsWith('-view') && existing.tagName?.toLowerCase() !== 'base-view';

    // Prefer custom component tags (`mcq-view`, `accordion-view`, etc.) over `<base-view>` or `.component`
    if (!existing || (isSpecificView && !existingIsSpecificView)) {
      byKey.set(key, el);
    }
  }

  return Array.from(byKey.values());
}

function collectRemainingMandatoryComponents(pageView) {
  const comps = collectPageComponents(pageView);
  const unresolved = [];

  for (const el of comps) {
    const meta = getComponentMetadata(el);
    if (isOptionalComponent(el, meta)) continue;
    if (!isComponentComplete(el, meta)) {
      unresolved.push({
        tagName: el.tagName?.toLowerCase() || 'unknown',
        modelId: extractModelIdFromElement(el),
        metaType: normalizeComponentType(el, meta),
        completionRule: meta?._setCompletionOn || null
      });
    }
  }

  return unresolved;
}

export function stopPageWalker() {
  abortRequested = true;
  activeWalkToken++;
  isPageWalking = false;
  stopSolveAllLoop('', true);
}

export async function walkCurrentPage({ walkId, chapterTitle = '', isMaterialModule = true } = {}) {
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

  if (walkId && processedWalkIds.has(walkId)) {
    return null;
  }
  if (walkId) {
    processedWalkIds.add(walkId);
    if (processedWalkIds.size > 50) {
      const oldest = processedWalkIds.values().next().value;
      processedWalkIds.delete(oldest);
    }
  }

  const sendDone = (payload) => {
    const doneMsg = {
      type: 'PAGE_WALK_DONE',
      action: 'PAGE_WALK_DONE',
      walkId,
      ...payload
    };
    postToTopShell(doneMsg);
    if (browser?.runtime?.id) {
      try {
        browser.runtime.sendMessage(doneMsg).catch?.(() => { });
      } catch (e) { }
    }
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

    const shortTitle = chapterTitle ? `${chapterTitle.slice(0, 18)}: ` : '';
    console.log(`[ModuleWalker] Walk started: walkId=${walkId || 'none'} title="${chapterTitle}" url=${window.location.href}`);
    sendStageUpdate(`${shortTitle}Scrolling...`);

    // Step A: Incremental step-scroll & unlock Trickles
    await performIncrementalStepScroll(pageView, token);
    if (shouldAbort(token)) {
      const res = { allComplete: false, remainingCount: 0, aborted: true };
      sendDone(res);
      return res;
    }

    // Step B: Process incomplete components via handler registry
    let shouldRescan = false;
    const processIncompletePass = async () => {
      const comps = collectPageComponents(pageView);
      const incompleteCount = comps.filter(c => !isComponentComplete(c)).length;
      console.log(`[ModuleWalker] Step B scan: discovered=${comps.length}, incomplete=${incompleteCount}`);

      let needQuizRunner = false;
      for (const comp of comps) {
        if (shouldAbort(token)) break;
        const typeHint = normalizeComponentType(comp);
        if (!isComponentComplete(comp)) {
          if (typeHint.includes('media') || typeHint.includes('video') || typeHint === 'brightcove') {
            sendStageUpdate(`${shortTitle}Video...`);
          } else if (
            !['text', 'graphic', 'table', 'dynamic-graphic', 'code', 'packettracer', 'heading'].includes(typeHint)
          ) {
            sendStageUpdate(`${shortTitle}Interactive widgets...`);
          }
        }
        const outcome = await handleComponentByType(comp, () => shouldAbort(token));
        if (outcome?.rescanPage) shouldRescan = true;
        if (outcome?.deferToQuizRunner) needQuizRunner = true;
      }
      return needQuizRunner;
    };

    let hasDeferredQuizzes = await processIncompletePass();

    // Rescan if video/trickle unlocked follow-up components (e.g. `enable:textinput`)
    if (!shouldAbort(token)) {
      const clickedExtraTrickles = await clickVisibleTrickleButtons(pageView, () => shouldAbort(token));
      if (shouldRescan || clickedExtraTrickles > 0) {
        console.log('[ModuleWalker] Rescanning page after video/trickle unlock...');
        const extraQuizzes = await processIncompletePass();
        if (extraQuizzes) hasDeferredQuizzes = true;
      }
    }

    // Also ensure assessment carousels (`article-view.abs`, `<adaptive-start-screen-view>`) or injected Solve buttons run
    if (!hasDeferredQuizzes && !shouldAbort(token)) {
      const extraQuizHosts = deepHtmlSearch(
        pageView,
        'article-view.abs, adaptive-start-screen-view, [id^="meowcad-actions-"]',
        false,
        Infinity
      );
      if (Array.isArray(extraQuizHosts) && extraQuizHosts.length > 0) {
        hasDeferredQuizzes = true;
      }
    }

    if (hasDeferredQuizzes && !shouldAbort(token)) {
      console.log('[ModuleWalker] Step B2: Running module quiz solver...');
      sendStageUpdate(`${shortTitle}Solving quiz...`);
      await completeModuleQuizzes(pageView, () => shouldAbort(token));
    }

    if (shouldAbort(token)) {
      const res = { allComplete: false, remainingCount: 0, aborted: true };
      sendDone(res);
      return res;
    }

    // Step C: Wait ~900ms for xAPI `activities/state` flush, then inspect remaining items via Main World + DOM
    await abortableSleep(900, token);
    const unresolvedComponents = collectRemainingMandatoryComponents(pageView);
    console.log(`[ModuleWalker] Step C complete: unresolvedMandatory=${unresolvedComponents.length}`);
    if (unresolvedComponents.length > 0) {
      console.warn('[NetAcad Pokoe Jos][Walker Radar] Incomplete mandatory components:', unresolvedComponents);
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
    const res = { allComplete: false, remainingCount: 1, aborted: false, error: err?.message };
    sendDone(res);
    return res;
  } finally {
    if (token === activeWalkToken) {
      isPageWalking = false;
    }
  }
}

function handlePageWorkerEvent(req, sendResponse) {
  const action = req?.action || req?.type;
  if (action === 'PING_PAGE_WORKER') {
    const reply = {
      type: 'PONG_PAGE_WORKER',
      action: 'PONG_PAGE_WORKER',
      ok: true,
      ready: true,
      hasAppRoot: Boolean(document.querySelector('app-root')),
      url: window.location.href
    };
    postToTopShell(reply);
    if (browser?.runtime?.id) {
      try {
        browser.runtime.sendMessage(reply).catch?.(() => { });
      } catch (e) { }
    }
    sendResponse?.(reply);
    return;
  }

  if (action === 'WALK_CURRENT_PAGE') {
    sendResponse?.({ ok: true, started: true });
    walkCurrentPage(req);
  } else if (action === 'STOP_MODULE_WALKER') {
    stopPageWalker();
    sendResponse?.({ ok: true, stopped: true });
  }
}

export function initModuleWalkerPage() {
  if (initialized) return;
  initialized = true;

  // Listeners registered immediately at boot (Alt+H Stealth Mode does NOT abort Page Walker)
  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin) return;
    if (event.data?.source !== WALKER_MSG_SOURCE) return;
    handlePageWorkerEvent(event.data);
  });

  if (browser?.runtime?.id) {
    browser.runtime.onMessage.addListener((req, _sender, sendResponse) => {
      handlePageWorkerEvent(req, sendResponse);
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

  // Emergency shortcut: Escape stops both page worker and shell orchestrator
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

  window.addEventListener('beforeunload', () => {
    if (isPageWalking) {
      stopPageWalker();
    }
  });
}
