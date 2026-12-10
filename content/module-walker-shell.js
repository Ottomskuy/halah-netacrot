import { isStealthModeActive } from "./stealth-manager.js";

const browser = chrome;

const NON_MATERIAL_TITLE_REGEX =
  /\b(exam|final\s*assessment|checkpoint|practice\s*packet\s*tracer\s*assessment|packet\s*tracer\s*assessment|survey|knowledge\s*check|become\s*certified|course\s*feedback|certificate)\b/i;

const MATERIAL_TITLE_HINT_REGEX = /^(module|supplemental\s+module|topic|unit|chapter)\b/i;

const CHAPTER_BTN_SELECTOR =
  'button[class*="subModuleBtn"][role="treeitem"], button[id^="submodule-button-"][role="treeitem"]';

const WALKER_MSG_SOURCE = 'MEOWCAD_WALKER';
const HANDSHAKE_POLL_INTERVAL_MS = 400;
const HANDSHAKE_TIMEOUT_MS = 8000;
const PAGE_WALK_TIMEOUT_MS = 60000;
const PAGE_WALK_RETRY_PING_MS = 3500;
const CHAPTER_COMPLETE_POLL_MS = 5000;
const MAX_CHAPTER_ATTEMPTS = 2;

let initialized = false;
let isWalking = false;
let abortRequested = false;
let activeRunToken = 0;
let pendingWalkResolver = null;
let pendingWalkId = null;
let walkAckReceived = false;
let pendingPingResolver = null;
let pendingPingId = null;
let activeChapterShortLabel = '';
let activeWorkerWindow = null;

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

const shouldAbort = (runToken) => abortRequested || runToken !== activeRunToken || !isWalking;

const abortableSleep = async (ms, runToken) => {
  const step = 100;
  let elapsed = 0;
  while (elapsed < ms) {
    if (shouldAbort(runToken)) return false;
    const wait = Math.min(step, ms - elapsed);
    await sleep(wait);
    elapsed += wait;
  }
  return !shouldAbort(runToken);
};

function updateWalkerStorage(walking, status = '') {
  if (!browser?.runtime?.id) return;
  try {
    browser.storage.local.set({
      isWalkingModule: !!walking,
      walkerStatus: status
    });
  } catch (e) { }
}

function showWalkerToast(title, message) {
  if (isStealthModeActive()) return;
  try {
    if (window.meowToaster) {
      window.meowToaster.show(title, message);
    }
  } catch (e) { }
}

function getModuleTitle(moduleBtn) {
  const nameEl = moduleBtn?.querySelector?.('[class*="nodeName"]');
  return (nameEl?.textContent || moduleBtn?.textContent || '').replace(/\s+/g, ' ').trim();
}

export function getChapterContainerForModule(moduleBtn) {
  if (!moduleBtn) return null;
  const controlsId = moduleBtn.getAttribute('aria-controls');
  if (controlsId) {
    const byId = document.getElementById(controlsId);
    if (byId) return byId;
  }

  const wrapper = moduleBtn.closest?.('[class*="nodeInfoContainerWrapper"]') || moduleBtn.parentElement;
  if (wrapper?.nextElementSibling?.getAttribute?.('role') === 'group') {
    return wrapper.nextElementSibling;
  }
  return wrapper?.parentElement?.querySelector?.('div[role="group"][class*="subSection"], div[role="group"]') || null;
}

function queryChaptersInContainer(container) {
  if (!container || typeof container.querySelectorAll !== 'function') return [];
  return Array.from(new Set(container.querySelectorAll(CHAPTER_BTN_SELECTOR)));
}

/**
 * Universal Course Outline material module detector (works on both SRWE with `.assignmentIcon`
 * and Skills for All / Create Digital Content without `.assignmentIcon`).
 * Strictly blocks Exam, Final Assessment, Checkpoint, Survey, Knowledge Check, Certificate, Feedback.
 */
export function isMaterialModuleButton(moduleBtn) {
  if (!moduleBtn) return false;

  const titleText = getModuleTitle(moduleBtn);
  if (!titleText || NON_MATERIAL_TITLE_REGEX.test(titleText)) {
    return false;
  }

  // 1. SRWE / CCNA style assignment badge
  const hasAssignmentIcon = !!moduleBtn.querySelector?.(
    'span[class*="assignmentIcon"][title="Assignment"], span[class*="assignmentIcon"]'
  );
  if (hasAssignmentIcon) return true;

  // 2. Progress bar indicator (Skills for All / Create Digital Content)
  const hasProgressBar = !!moduleBtn.querySelector?.(
    '[class*="progressBar"][data-percentage], [class*="progressbarLabel"]'
  );
  if (hasProgressBar) return true;

  // 3. Already expanded with chapter sub-module buttons
  const groupContainer = getChapterContainerForModule(moduleBtn);
  if (groupContainer && queryChaptersInContainer(groupContainer).length > 0) {
    return true;
  }

  // 4. Collapsed material module without progress bar yet (e.g. Module 2..4 in Create Digital Content)
  if (MATERIAL_TITLE_HINT_REGEX.test(titleText)) {
    return true;
  }

  return false;
}

export function getModulePercentage(moduleBtn) {
  if (!moduleBtn) return 0;
  const bar = moduleBtn.querySelector?.('[class*="progressBar"][data-percentage]');
  const attr = bar?.getAttribute?.('data-percentage');
  if (attr !== null && attr !== undefined && attr !== '') {
    const parsed = parseInt(attr, 10);
    if (!Number.isNaN(parsed)) return parsed;
  }
  const label = moduleBtn.querySelector?.('[class*="progressbarLabel"]')?.textContent || '';
  const match = label.match(/(\d+)\s*%/);
  return match ? parseInt(match[1], 10) : 0;
}

export function isChapterCompleted(chapterBtn) {
  if (!chapterBtn) return false;
  // Prioritize language-agnostic SVG asset filename (`ico_completed.svg`) before localized `alt` text
  const byIconSrc = chapterBtn.querySelector?.('img[src*="ico_completed.svg"]');
  if (byIconSrc) return true;

  const byAlt = chapterBtn.querySelector?.(
    '[class*="subModuleStatus"] img[alt="completed"], img[alt="completed"]'
  );
  return !!byAlt;
}

function isChapterActive(chapterBtn) {
  if (!chapterBtn) return false;
  const container = chapterBtn.closest?.('[class*="subModuleContainer"]');
  if (container && /\bactive\b|active--/i.test(container.className || '')) {
    return true;
  }
  return chapterBtn.getAttribute?.('aria-expanded') === 'true';
}

export function getChapterTitle(chapterBtn) {
  const nameEl = chapterBtn?.querySelector?.('[class*="subModuleName"]');
  return (nameEl?.getAttribute?.('title') || nameEl?.textContent || chapterBtn?.textContent || 'Chapter')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeChapterTitle(title) {
  return (title || '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Structural chapter identifier immune to duplicate `id="submodule-button-<moduleUuid>"` attributes.
 */
export function buildChapterKey(moduleId, chapterIndex, chapterBtn) {
  return `${moduleId}::${chapterIndex}::${normalizeChapterTitle(getChapterTitle(chapterBtn))}`;
}

function getShortChapterLabel(title) {
  const m = title.match(/^(\d+\.\d+)/);
  return m ? m[1] : title.slice(0, 24);
}

/**
 * Re-resolves a chapter button structurally inside its module group (never via `getElementById`).
 */
export function findLiveChapterButton(moduleId, chapterIndex, normalizedTitle) {
  const liveModuleBtn = document.getElementById(moduleId);
  const container = getChapterContainerForModule(liveModuleBtn);
  const chapters = queryChaptersInContainer(container);
  if (chapters.length === 0) return null;

  const atIndex = chapters[chapterIndex];
  if (atIndex && normalizeChapterTitle(getChapterTitle(atIndex)) === normalizedTitle) {
    return atIndex;
  }

  const byTitle = chapters.find(ch => normalizeChapterTitle(getChapterTitle(ch)) === normalizedTitle);
  return byTitle || atIndex || null;
}

/**
 * Opens the Course Outline sidebar if collapsed on narrow viewports.
 */
async function ensureOutlineOpen(runToken) {
  const outlineRoot = () => document.querySelector('#course-outline [role="tree"]');
  const hasNodes = () => document.querySelectorAll('#course-outline button[id^="node-button-"][role="treeitem"]').length > 0;

  if (outlineRoot() && hasNodes()) return true;

  const toggleBtn =
    document.querySelector('button#toggle-outline-btn') ||
    Array.from(document.querySelectorAll('button')).find(btn => {
      const aria = (btn.getAttribute('aria-label') || '').trim();
      const title = (btn.getAttribute('title') || '').trim();
      const text = (btn.textContent || '').trim();
      return /toggle\s*outline/i.test(`${aria} ${title} ${text}`);
    });

  if (toggleBtn) {
    toggleBtn.click();
  }

  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (shouldAbort(runToken)) return false;
    if (outlineRoot() && hasNodes()) return true;
    await sleep(150);
  }

  return !!(outlineRoot() && hasNodes());
}

/**
 * Selects the active material module (or first incomplete material module).
 * Rejects Exam / Final Assessment / Survey / Knowledge Check / Certification cleanly.
 */
export function findTargetMaterialModule() {
  const moduleBtns = Array.from(
    document.querySelectorAll('#course-outline button[id^="node-button-"][role="treeitem"]')
  );

  if (moduleBtns.length === 0) {
    return { error: 'Course Outline tidak ditemukan. Buka halaman modul NetAcad.' };
  }

  // Check currently expanded module first
  const expandedBtns = moduleBtns.filter(btn => btn.getAttribute('aria-expanded') === 'true');
  if (expandedBtns.length > 0) {
    const expandedMaterial = expandedBtns.find(isMaterialModuleButton);
    if (expandedMaterial) {
      return { moduleBtn: expandedMaterial };
    }
    return { error: 'Buka modul materi terlebih dahulu (Exam/Survey dilewati).' };
  }

  // If user is currently viewing a non-material page (e.g. Checkpoint Exam / Final Assessment)
  if (NON_MATERIAL_TITLE_REGEX.test(document.title || '')) {
    return { error: 'Buka modul materi terlebih dahulu (Exam/Survey dilewati).' };
  }

  // Otherwise pick the first incomplete material module
  const materialModules = moduleBtns.filter(isMaterialModuleButton);
  if (materialModules.length === 0) {
    return { error: 'Buka modul materi terlebih dahulu.' };
  }

  const incomplete = materialModules.find(btn => getModulePercentage(btn) < 100);
  if (!incomplete) {
    return { alreadyComplete: true, moduleBtn: materialModules[0] };
  }

  return { moduleBtn: incomplete };
}

async function ensureModuleExpandedAndGetChapters(moduleId, runToken) {
  let moduleBtn = document.getElementById(moduleId);
  if (!moduleBtn) return [];

  if (moduleBtn.getAttribute('aria-expanded') !== 'true') {
    moduleBtn.click();
    const start = Date.now();
    while (Date.now() - start < 2800) {
      if (shouldAbort(runToken)) return [];
      moduleBtn = document.getElementById(moduleId);
      const container = getChapterContainerForModule(moduleBtn);
      const chapters = queryChaptersInContainer(container);
      if (chapters.length > 0) return chapters;
      await sleep(150);
    }
  }

  moduleBtn = document.getElementById(moduleId);
  const container = getChapterContainerForModule(moduleBtn);
  return queryChaptersInContainer(container);
}

/**
 * Fallback navigation via outer `moduleNavBtn` Next button ONLY when Course Outline is unavailable,
 * strictly refusing to navigate into Exam/Survey/Assessment pages.
 */
function findSafeOuterNextButton() {
  const nextBtn = document.querySelector('button[class*="moduleNavBtn"][class*="next"]');
  if (!nextBtn || nextBtn.disabled) return null;
  const label = (nextBtn.getAttribute('aria-label') || nextBtn.textContent || '').trim();
  if (NON_MATERIAL_TITLE_REGEX.test(label)) {
    return null;
  }
  return nextBtn;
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
 * Finds candidate Course content iframes (`iframe[title="Course content"]` or `src` containing `authoring-resources`).
 */
export function findCourseContentIframes() {
  const candidates = [];
  const seenWindows = new Set();

  const addIfValid = (iframe) => {
    if (!iframe) return;
    let cw = null;
    try {
      cw = iframe.contentWindow;
    } catch (e) {
      return;
    }
    if (!cw || typeof cw.postMessage !== 'function' || seenWindows.has(cw)) return;
    seenWindows.add(cw);
    candidates.push(iframe);
  };

  try {
    document.querySelectorAll('iframe[title="Course content"]').forEach(addIfValid);
  } catch (e) { }

  try {
    document.querySelectorAll('iframe').forEach((iframe) => {
      const src = (iframe.getAttribute?.('src') || iframe.src || '').toLowerCase();
      if (src.includes('authoring-resources')) {
        addIfValid(iframe);
      }
    });
  } catch (e) { }

  // Fallback: any same-origin iframe on the page if title/src pattern differs
  if (candidates.length === 0) {
    try {
      document.querySelectorAll('iframe').forEach(addIfValid);
    } catch (e) { }
  }

  return candidates;
}

/**
 * Sends a walker command via direct same-origin `window.postMessage` (primary)
 * AND `chrome.runtime.sendMessage` relay (backup).
 */
function dispatchToIframeWorker(payload, { preferredWindow = null, onRuntimeReply = null } = {}) {
  const envelope = {
    source: WALKER_MSG_SOURCE,
    ...payload
  };
  const targetOrigin = getSafeTargetOrigin();
  let postCount = 0;
  const postedWindows = new Set();

  const tryPost = (targetWin) => {
    if (!targetWin || typeof targetWin.postMessage !== 'function' || postedWindows.has(targetWin)) return;
    try {
      targetWin.postMessage(envelope, targetOrigin);
      postedWindows.add(targetWin);
      postCount++;
    } catch (e) { }
  };

  if (preferredWindow) {
    tryPost(preferredWindow);
  }

  for (const iframe of findCourseContentIframes()) {
    try {
      tryPost(iframe.contentWindow);
    } catch (e) { }
  }

  // Always fire chrome.runtime backup relay in case contentWindow is cross-frame or reloading
  if (browser?.runtime?.id) {
    try {
      const maybePromise = browser.runtime.sendMessage(envelope);
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise
          .then((res) => {
            if (onRuntimeReply && res) onRuntimeReply(res);
          })
          .catch(() => { });
      }
    } catch (e) { }
  }

  return postCount;
}

function handleIncomingWorkerMessage(msg, transport = 'runtime', eventSource = null) {
  if (!msg || typeof msg !== 'object') return false;
  const action = msg.action || msg.type;

  if (action === 'PONG_PAGE_WORKER') {
    const isOk = msg.ok !== false && msg.ready !== false;
    if (!isOk) return true;
    if (pendingPingResolver && (!pendingPingId || !msg.pingId || msg.pingId === pendingPingId)) {
      if (eventSource && typeof eventSource.postMessage === 'function') {
        activeWorkerWindow = eventSource;
      }
      const resolvePing = pendingPingResolver;
      pendingPingResolver = null;
      pendingPingId = null;
      resolvePing({
        ...msg,
        ok: true,
        ready: true,
        transport,
        workerWindow: eventSource || activeWorkerWindow
      });
    }
    return true;
  }

  if (action === 'WALKER_STAGE_UPDATE') {
    if (isWalking && pendingWalkId && msg.walkId === pendingWalkId && msg.stage) {
      walkAckReceived = true;
      const prefix = msg.shortLabel || activeChapterShortLabel;
      const statusText = prefix ? `${prefix}: ${msg.stage}` : msg.stage;
      updateWalkerStorage(true, statusText);
    }
    return true;
  }

  if (action === 'PAGE_WALK_DONE') {
    if (pendingWalkResolver && (!pendingWalkId || msg.walkId === pendingWalkId)) {
      const resolveFn = pendingWalkResolver;
      pendingWalkResolver = null;
      pendingWalkId = null;
      walkAckReceived = false;
      resolveFn(msg);
    }
    return true;
  }

  if (action === 'STOP_MODULE_WALKER') {
    stopModuleWalker(msg.reason || 'Module Walker stopped.', false, false);
    return true;
  }

  return false;
}

const NETACAD_HOST_REGEX = /(^|\.)netacad\.(com|net)$/i;

/**
 * Detects whether the active Course content iframe points to an external cross-origin LTI tool
 * (e.g. NDG Linux, OpenEDG, external assessment host outside `*.netacad.com` / `*.netacad.net`).
 */
export function detectExternalLtiIframe() {
  let iframes = [];
  try {
    const primary = Array.from(document.querySelectorAll('iframe[title="Course content"]'));
    iframes = primary.length > 0 ? primary : Array.from(document.querySelectorAll('iframe[src]'));
  } catch (e) {
    return { isExternal: false };
  }

  const baseOrigin = window.location?.origin && window.location.origin !== 'null'
    ? window.location.origin
    : 'https://www.netacad.com';

  for (const iframe of iframes) {
    const rawSrc = (iframe.getAttribute?.('src') || iframe.src || '').trim();
    if (!rawSrc || rawSrc === 'about:blank' || rawSrc.startsWith('javascript:')) continue;

    try {
      const parsed = new URL(rawSrc, baseOrigin);
      if (!/^https?:$/i.test(parsed.protocol)) continue;
      if (!NETACAD_HOST_REGEX.test(parsed.hostname)) {
        return {
          isExternal: true,
          origin: parsed.origin,
          hostname: parsed.hostname,
          src: parsed.href
        };
      }
    } catch (e) { }
  }

  return { isExternal: false };
}

/**
 * Polls PING_PAGE_WORKER every 400ms (max 8s) via direct postMessage + chrome.runtime backup
 * until the Course content iframe worker replies with PONG_PAGE_WORKER.
 * Fast-exits immediately if the active iframe is a cross-origin external LTI tool.
 */
export async function pingPageWorker(shortLabel, runToken) {
  const pingId = `ping-${runToken}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const statusPrefix = shortLabel ? `${shortLabel}: ` : '';
  activeWorkerWindow = null;

  const initialExternal = detectExternalLtiIframe();
  if (initialExternal.isExternal) {
    const ltiMsg = `${statusPrefix}External LTI content (not supported by walker)`;
    console.warn('[ModuleWalker]', `${ltiMsg} [${initialExternal.origin}]`);
    updateWalkerStorage(true, ltiMsg);
    return {
      ok: false,
      ready: false,
      externalLti: true,
      origin: initialExternal.origin,
      workerFrameId: null,
      workerWindow: null
    };
  }

  updateWalkerStorage(true, `${statusPrefix}Connecting iframe...`);
  console.log('[ModuleWalker]', `${statusPrefix}Connecting iframe (PING_PAGE_WORKER, pingId=${pingId})...`);

  return new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;
    let timeoutTimer = null;
    let abortPoll = null;
    let attempts = 0;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (abortPoll) clearInterval(abortPoll);
      if (pendingPingId === pingId) {
        pendingPingId = null;
        pendingPingResolver = null;
      }
      resolve(result);
    };

    pendingPingId = pingId;
    pendingPingResolver = (pongMsg) => {
      console.log(
        '[ModuleWalker]',
        `${statusPrefix}Iframe connected via ${pongMsg?.transport || 'unknown'} (frameId=${pongMsg?.workerFrameId ?? 'n/a'}, hasAppRoot=${!!pongMsg?.hasAppRoot}, url=${pongMsg?.url || pongMsg?.href || ''}, attempts=${attempts})`
      );
      finish({
        ok: true,
        ready: true,
        transport: pongMsg?.transport || 'runtime',
        workerWindow: pongMsg?.workerWindow || null,
        workerFrameId: typeof pongMsg?.workerFrameId === 'number' ? pongMsg.workerFrameId : null,
        hasAppRoot: !!pongMsg?.hasAppRoot,
        url: pongMsg?.url || pongMsg?.href || ''
      });
    };

    const sendPing = () => {
      if (settled || shouldAbort(runToken)) return;

      // Re-check for external LTI iframe in case src updated after chapter click
      const extCheck = detectExternalLtiIframe();
      if (extCheck.isExternal) {
        const ltiMsg = `${statusPrefix}External LTI content (not supported by walker)`;
        console.warn('[ModuleWalker]', `${ltiMsg} [${extCheck.origin}]`);
        updateWalkerStorage(true, ltiMsg);
        finish({
          ok: false,
          ready: false,
          externalLti: true,
          origin: extCheck.origin,
          workerFrameId: null,
          workerWindow: null
        });
        return;
      }

      attempts++;
      const postedCount = dispatchToIframeWorker(
        {
          type: 'PING_PAGE_WORKER',
          action: 'PING_PAGE_WORKER',
          pingId,
          shortLabel
        },
        {
          onRuntimeReply: (res) => {
            // If background relay returned a direct PONG reply object, accept it immediately too
            if (res?.reply && (res.reply.ok || res.reply.ready) && pendingPingResolver) {
              handleIncomingWorkerMessage(
                {
                  type: 'PONG_PAGE_WORKER',
                  action: 'PONG_PAGE_WORKER',
                  pingId,
                  ...res.reply
                },
                'runtime-reply'
              );
            }
          }
        }
      );
      if (attempts === 1) {
        console.log('[ModuleWalker]', `${statusPrefix}Sent PING #1 (directPostTargets=${postedCount})`);
      }
    };

    sendPing();
    pollTimer = setInterval(sendPing, HANDSHAKE_POLL_INTERVAL_MS);

    timeoutTimer = setTimeout(() => {
      console.warn(
        '[ModuleWalker]',
        `${statusPrefix}Iframe handshake timed out after ${HANDSHAKE_TIMEOUT_MS}ms (${attempts} pings)`
      );
      finish({ ok: false, ready: false, timedOut: true, workerFrameId: null, workerWindow: null });
    }, HANDSHAKE_TIMEOUT_MS);

    abortPoll = setInterval(() => {
      if (shouldAbort(runToken)) {
        finish({ ok: false, ready: false, aborted: true, workerFrameId: null, workerWindow: null });
      }
    }, 150);
  });
}

/**
 * Handshakes with the Course content iframe via PING_PAGE_WORKER, then dispatches WALK_CURRENT_PAGE
 * via direct postMessage + chrome.runtime backup and awaits PAGE_WALK_DONE.
 */
async function requestIframeWalk(walkId, chapterTitle, shortLabel, runToken) {
  activeChapterShortLabel = shortLabel || '';
  const handshake = await pingPageWorker(shortLabel, runToken);
  if (shouldAbort(runToken) || handshake?.aborted) {
    return { walkId, aborted: true, allComplete: false, remainingCount: 0 };
  }

  if (handshake?.externalLti) {
    const prefix = shortLabel ? `${shortLabel}: ` : '';
    updateWalkerStorage(true, `${prefix}External LTI content (not supported by walker)`);
    return {
      walkId,
      externalLti: true,
      origin: handshake.origin,
      handshakeFailed: true,
      allComplete: false,
      remainingCount: -1
    };
  }

  if (!handshake?.ready) {
    const prefix = shortLabel ? `${shortLabel}: ` : '';
    updateWalkerStorage(true, `${prefix}Iframe belum merespons...`);
    return { walkId, timedOut: true, handshakeFailed: true, allComplete: false, remainingCount: -1 };
  }

  const targetFrameId = handshake.workerFrameId;
  const targetWindow = handshake.workerWindow || activeWorkerWindow;

  return new Promise((resolve) => {
    let settled = false;
    let resendTimer = null;
    let timeoutTimer = null;
    let abortPoll = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (resendTimer) clearTimeout(resendTimer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (abortPoll) clearInterval(abortPoll);
      if (pendingWalkId === walkId) {
        pendingWalkId = null;
        pendingWalkResolver = null;
        walkAckReceived = false;
      }
      resolve(result);
    };

    pendingWalkId = walkId;
    pendingWalkResolver = finish;
    walkAckReceived = false;

    const sendWalk = (isRetry = false) => {
      if (settled || shouldAbort(runToken)) return;
      console.log(
        '[ModuleWalker]',
        `[${shortLabel || chapterTitle}] ${isRetry ? 'Resending' : 'Sending'} WALK_CURRENT_PAGE (walkId=${walkId}, via=${handshake.transport}, targetFrameId=${targetFrameId ?? 'all'})`
      );
      dispatchToIframeWorker(
        {
          type: 'WALK_CURRENT_PAGE',
          action: 'WALK_CURRENT_PAGE',
          walkId,
          chapterTitle,
          shortLabel,
          targetFrameId,
          isMaterialModule: true
        },
        { preferredWindow: targetWindow }
      );
    };

    sendWalk(false);

    // Resend once after 3.5s ONLY if no stage update or completion arrived yet
    resendTimer = setTimeout(() => {
      if (!settled && !walkAckReceived && !shouldAbort(runToken)) {
        sendWalk(true);
      }
    }, PAGE_WALK_RETRY_PING_MS);

    timeoutTimer = setTimeout(() => {
      console.warn('[ModuleWalker]', `[${shortLabel || chapterTitle}] WALK_CURRENT_PAGE timed out after ${PAGE_WALK_TIMEOUT_MS}ms`);
      finish({ walkId, timedOut: true, allComplete: false, remainingCount: -1 });
    }, PAGE_WALK_TIMEOUT_MS);

    abortPoll = setInterval(() => {
      if (shouldAbort(runToken)) {
        finish({ walkId, aborted: true, allComplete: false, remainingCount: 0 });
      }
    }, 150);
  });
}

export function stopModuleWalker(reason = '', silent = false, broadcastStop = true) {
  const wasWalking = isWalking;
  abortRequested = true;
  activeRunToken++;
  isWalking = false;
  activeChapterShortLabel = '';

  const workerWin = activeWorkerWindow;
  activeWorkerWindow = null;

  if (pendingPingResolver) {
    const resolvePing = pendingPingResolver;
    pendingPingResolver = null;
    pendingPingId = null;
    resolvePing({ ok: false, ready: false, aborted: true });
  }

  if (pendingWalkResolver) {
    const resolveFn = pendingWalkResolver;
    pendingWalkResolver = null;
    pendingWalkId = null;
    walkAckReceived = false;
    resolveFn({ aborted: true, allComplete: false, remainingCount: 0 });
  }

  if (wasWalking) {
    console.log('[ModuleWalker]', `Stopped (${reason || 'silent'})`);
    updateWalkerStorage(false, '');
    if (broadcastStop) {
      dispatchToIframeWorker(
        {
          type: 'STOP_MODULE_WALKER',
          action: 'STOP_MODULE_WALKER',
          reason
        },
        { preferredWindow: workerWin }
      );
    }
    if (!silent && reason) {
      showWalkerToast('Auto-Complete Module', reason);
    }
  }
}

async function runFallbackSinglePageWalk(runToken) {
  if (NON_MATERIAL_TITLE_REGEX.test(document.title || '')) {
    const msg = 'Buka modul materi terlebih dahulu (Exam/Survey dilewati).';
    updateWalkerStorage(false, msg);
    showWalkerToast('Auto-Complete Module', msg);
    return;
  }

  let walkedPages = 0;
  const maxFallbackPages = 15;
  while (!shouldAbort(runToken) && walkedPages < maxFallbackPages) {
    if (NON_MATERIAL_TITLE_REGEX.test(document.title || '')) break;

    walkedPages++;
    const shortLabel = `Page ${walkedPages}`;
    const statusMsg = `Walking ${shortLabel}...`;
    updateWalkerStorage(true, statusMsg);
    showWalkerToast('Auto-Complete Module', statusMsg);

    const walkId = `walk-fb-${runToken}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const res = await requestIframeWalk(walkId, document.title || shortLabel, shortLabel, runToken);
    if (shouldAbort(runToken) || res?.aborted) break;

    // Allow xAPI sync before advancing
    if (!(await abortableSleep(1200, runToken))) break;

    const nextBtn = findSafeOuterNextButton();
    if (!nextBtn) break;
    nextBtn.click();
    if (!(await abortableSleep(1000, runToken))) break;
  }

  if (!shouldAbort(runToken)) {
    const msg = 'Module walk finished!';
    updateWalkerStorage(false, msg);
    showWalkerToast('Auto-Complete Module', msg);
  }
}

export async function startModuleWalker() {
  if (window !== window.top) return;
  if (isWalking) return;

  const runToken = ++activeRunToken;
  isWalking = true;
  abortRequested = false;

  const attemptsByChapter = new Map();
  const skippedChapters = new Set();

  try {
    updateWalkerStorage(true, 'Memeriksa Course Outline...');

    const outlineReady = await ensureOutlineOpen(runToken);
    if (shouldAbort(runToken)) return;

    if (!outlineReady) {
      // Fallback only if Course content iframe is present without sidebar
      if (document.querySelector('iframe[title="Course content"]')) {
        await runFallbackSinglePageWalk(runToken);
        return;
      }
      const msg = 'Buka halaman modul NetAcad terlebih dahulu.';
      updateWalkerStorage(false, msg);
      showWalkerToast('Auto-Complete Module', msg);
      return;
    }

    const target = findTargetMaterialModule();
    if (target.error) {
      updateWalkerStorage(false, target.error);
      showWalkerToast('Auto-Complete Module', target.error);
      return;
    }

    if (target.alreadyComplete || getModulePercentage(target.moduleBtn) >= 100) {
      const msg = 'Module sudah 100% selesai!';
      updateWalkerStorage(false, msg);
      showWalkerToast('Auto-Complete Module', msg);
      return;
    }

    const moduleId = target.moduleBtn.id;
    const initialChapters = await ensureModuleExpandedAndGetChapters(moduleId, runToken);
    if (shouldAbort(runToken)) return;

    if (initialChapters.length === 0) {
      const msg = 'Tidak ada bab yang ditemukan pada modul ini.';
      updateWalkerStorage(false, msg);
      showWalkerToast('Auto-Complete Module', msg);
      return;
    }

    while (!shouldAbort(runToken)) {
      const liveModuleBtn = document.getElementById(moduleId);
      if (!liveModuleBtn || !isMaterialModuleButton(liveModuleBtn)) break;

      if (getModulePercentage(liveModuleBtn) >= 100) {
        break;
      }

      const chapters = await ensureModuleExpandedAndGetChapters(moduleId, runToken);
      if (shouldAbort(runToken) || chapters.length === 0) break;

      const totalCount = chapters.length;
      const completedCount = chapters.filter(isChapterCompleted).length;

      let nextEntry = null;
      for (let idx = 0; idx < chapters.length; idx++) {
        const ch = chapters[idx];
        const chKey = buildChapterKey(moduleId, idx, ch);
        if (!isChapterCompleted(ch) && !skippedChapters.has(chKey)) {
          nextEntry = { btn: ch, index: idx, key: chKey };
          break;
        }
      }

      if (!nextEntry) {
        break;
      }

      const { btn: nextChapter, index: chapterIndex, key: chapterKey } = nextEntry;
      const chapterTitle = getChapterTitle(nextChapter);
      const normalizedTitle = normalizeChapterTitle(chapterTitle);
      const shortLabel = getShortChapterLabel(chapterTitle);
      const attempts = (attemptsByChapter.get(chapterKey) || 0) + 1;
      attemptsByChapter.set(chapterKey, attempts);

      const statusMsg = `Walking ${shortLabel} (${completedCount + 1}/${totalCount})...`;
      console.log('[ModuleWalker]', `Start chapter "${chapterTitle}" (${completedCount + 1}/${totalCount}, attempt ${attempts})`);
      updateWalkerStorage(true, statusMsg);
      showWalkerToast('Auto-Complete Module', statusMsg);

      // Navigate to the chapter if not already active (or on retry to ensure focus)
      if (!isChapterActive(nextChapter) || attempts > 1) {
        console.log('[ModuleWalker]', `[${shortLabel}] Clicking sidebar chapter button...`);
        nextChapter.click();
        if (!(await abortableSleep(500, runToken))) break;
      } else {
        if (!(await abortableSleep(200, runToken))) break;
      }

      const walkId = `walk-${runToken}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const walkRes = await requestIframeWalk(walkId, chapterTitle, shortLabel, runToken);
      if (shouldAbort(runToken) || walkRes?.aborted) break;

      console.log('[ModuleWalker]', `[${shortLabel}] PAGE_WALK_DONE:`, walkRes);

      let nowCompleted = false;
      if (walkRes?.handshakeFailed) {
        console.warn('[ModuleWalker]', `[${shortLabel}] Skipping completion sync poll because iframe handshake failed.`);
        if (!(await abortableSleep(600, runToken))) break;
      } else {
        // Poll up to ~5s for sidebar icon to sync to `img[alt="completed"]` via xAPI + GraphQL
        // Uses structural lookup (immune to duplicate `submodule-button-<moduleUuid>` IDs)
        updateWalkerStorage(true, `${shortLabel}: Syncing progress...`);
        const pollStart = Date.now();
        while (Date.now() - pollStart < CHAPTER_COMPLETE_POLL_MS) {
          if (shouldAbort(runToken)) break;
          const liveChapterBtn = findLiveChapterButton(moduleId, chapterIndex, normalizedTitle);
          if (liveChapterBtn && isChapterCompleted(liveChapterBtn)) {
            nowCompleted = true;
            break;
          }
          await sleep(250);
        }
      }

      if (shouldAbort(runToken)) break;

      if (nowCompleted) {
        console.log('[ModuleWalker]', `[${shortLabel}] Completed in Course Outline!`);
      } else if (walkRes?.externalLti) {
        console.warn('[ModuleWalker]', `[${shortLabel}] External LTI (${walkRes.origin}) — skipping immediately.`);
        skippedChapters.add(chapterKey);
      } else if (attempts >= MAX_CHAPTER_ATTEMPTS) {
        console.warn('[ModuleWalker]', `[${shortLabel}] Still incomplete after ${attempts} attempts — skipping.`);
        skippedChapters.add(chapterKey);
      } else {
        console.log('[ModuleWalker]', `[${shortLabel}] Not marked complete yet, will retry (attempt ${attempts}/${MAX_CHAPTER_ATTEMPTS}).`);
      }

      if (!(await abortableSleep(350, runToken))) break;
    }

    if (!shouldAbort(runToken)) {
      const finalMsg =
        skippedChapters.size === 0
          ? 'Module completed!'
          : `Completed with ${skippedChapters.size} skipped`;
      updateWalkerStorage(false, finalMsg);
      showWalkerToast('Auto-Complete Module', finalMsg);
    }
  } catch (err) {
    console.error('NetAcad Pokoe Jos: Module Walker error', err);
    updateWalkerStorage(false, err?.message || 'Module Walker error');
    showWalkerToast('Module Walker Error', err?.message || 'Unexpected error.');
  } finally {
    if (runToken === activeRunToken) {
      isWalking = false;
      if (abortRequested) {
        updateWalkerStorage(false, '');
      }
    }
  }
}

export function initModuleWalkerShell() {
  if (window !== window.top) return;
  if (initialized) return;
  initialized = true;

  // Direct same-origin postMessage listener (primary channel from Course content iframe)
  window.addEventListener('message', (event) => {
    if (!isTrustedWalkerMessageEvent(event)) return;
    handleIncomingWorkerMessage(event.data, 'postMessage', event.source || null);
  });

  // Emergency shortcut: Escape immediately cancels walker
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isWalking) {
      stopModuleWalker('Module Walker stopped (Escape).');
    }
  }, true);

  if (browser?.runtime?.id) {
    browser.runtime.onMessage.addListener((req, _sender, sendResponse) => {
      const action = req?.action || req?.type;
      if (action === 'START_MODULE_WALKER') {
        console.log('[ModuleWalker] Received START_MODULE_WALKER');
        startModuleWalker();
        sendResponse?.({ ok: true });
      } else if (handleIncomingWorkerMessage(req, 'runtime')) {
        sendResponse?.({ ok: true });
      }
    });

    browser.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;

      if (
        Object.prototype.hasOwnProperty.call(changes, 'isWalkingModule') &&
        changes.isWalkingModule.newValue === false &&
        isWalking
      ) {
        stopModuleWalker('Module Walker stopped.', false, true);
      }

      // Only abort if Stealth Mode is actively toggled ON (false -> true) WHILE walking;
      // pre-existing stealthMode=true before clicking Start must NOT abort the walker.
      if (
        Object.prototype.hasOwnProperty.call(changes, 'stealthMode') &&
        changes.stealthMode.newValue === true &&
        changes.stealthMode.oldValue !== true &&
        isWalking
      ) {
        console.log('[ModuleWalker] Stealth Mode enabled during walk (Alt + H) -> stopping silently.');
        stopModuleWalker('', true);
      }
    });
  }

  window.addEventListener('beforeunload', () => {
    if (isWalking) {
      stopModuleWalker('', true, true);
    }
  });
}
