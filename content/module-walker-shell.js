import { isStealthModeActive } from "./stealth-manager.js";

const browser = chrome;

export const WALKER_MSG_SOURCE = 'MEOWCAD_WALKER';

const NON_MATERIAL_TITLE_REGEX =
  /\b(checkpoint\s*exam|final\s*(exam|assessment)|practice\s*(final|packet\s*tracer\s*assessment)|end\s*of\s*course\s*survey|my\s*knowledge\s*check|become\s*certified|course\s*feedback|certificate)\b/i;

const PAGE_WALK_TIMEOUT_MS = 90000;
const HANDSHAKE_TIMEOUT_MS = 8000;
const HANDSHAKE_POLL_MS = 400;
const CHAPTER_COMPLETE_POLL_MS = 5000;
const MAX_CHAPTER_ATTEMPTS = 2;

let initialized = false;
let isWalking = false;
let abortRequested = false;
let activeRunToken = 0;
let pendingWalkResolver = null;
let pendingWalkId = null;
let pendingPongResolver = null;
let lockedWorkerFrameId = null;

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

export function getCourseContentIframe() {
  return (
    document.querySelector('iframe[title="Course content"]') ||
    document.querySelector('iframe[src*="authoring-resources"]') ||
    null
  );
}

/**
 * Checks whether the Course content iframe points to a cross-origin external LTI tool
 * (such as NDG Linux or OpenEDG) rather than NetAcad Adapt.
 */
export function isExternalLtiIframe(iframe = getCourseContentIframe()) {
  if (!iframe) return false;
  const rawSrc = (iframe.getAttribute?.('src') || iframe.src || '').trim();
  if (!rawSrc || rawSrc === 'about:blank') return false;
  try {
    const resolved = new URL(rawSrc, window.location.href);
    const sameOrigin = resolved.origin === window.location.origin;
    const isNetAcadHost = /(^|\.)netacad\.(com|net)$/i.test(resolved.hostname);
    return !sameOrigin && !isNetAcadHost;
  } catch (e) {
    return false;
  }
}

export function isMaterialModuleButton(moduleBtn) {
  if (!moduleBtn) return false;

  const nameEl = moduleBtn.querySelector?.('[class*="nodeName"]');
  const titleText = (nameEl?.textContent || moduleBtn.textContent || '').replace(/\s+/g, ' ').trim();
  if (NON_MATERIAL_TITLE_REGEX.test(titleText)) {
    return false;
  }

  const hasAssignmentIcon = !!moduleBtn.querySelector?.(
    'span[class*="assignmentIcon"][title="Assignment"], span[class*="assignmentIcon"]'
  );
  const hasProgressBar = !!moduleBtn.querySelector?.('[class*="progressBar"][data-percentage]');
  if (hasAssignmentIcon || hasProgressBar) {
    return true;
  }

  const container = getChapterContainerForModule(moduleBtn);
  const chapters = getChaptersInContainer(container);
  return chapters.length > 0;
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

/**
 * Language-agnostic chapter completion check: prioritizes `img[src*="ico_completed.svg"]`,
 * then falls back to `alt="completed"`.
 */
export function isChapterCompleted(chapterBtn) {
  if (!chapterBtn) return false;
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

function getChapterTitle(chapterBtn) {
  const nameEl = chapterBtn?.querySelector?.('[class*="subModuleName"]');
  return (nameEl?.getAttribute?.('title') || nameEl?.textContent || chapterBtn?.textContent || 'Chapter')
    .replace(/\s+/g, ' ')
    .trim();
}

function getShortChapterLabel(title) {
  const m = title.match(/^(\d+(?:\.\d+)*)/);
  return m ? m[1] : title.slice(0, 24);
}

/**
 * Structural chapter key resilient against duplicate `id="submodule-button-<moduleUuid>"` IDs.
 */
export function getChapterKey(moduleIndex, chapterIndex, chapterBtn) {
  const normName = getChapterTitle(chapterBtn).toLowerCase();
  return `${moduleIndex}:${chapterIndex}:${normName}`;
}

function getChapterContainerForModule(moduleBtn) {
  if (!moduleBtn) return null;
  const controlsId = moduleBtn.getAttribute?.('aria-controls');
  if (controlsId) {
    const byId = document.getElementById(controlsId);
    if (byId) return byId;
  }

  const wrapper = moduleBtn.closest?.('[class*="nodeInfoContainerWrapper"]') || moduleBtn.parentElement;
  if (wrapper?.nextElementSibling?.getAttribute?.('role') === 'group') {
    return wrapper.nextElementSibling;
  }
  return wrapper?.parentElement?.querySelector?.('div[role="group"][class*="subSection"]') || null;
}

function getChaptersInContainer(container) {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll(
      'button[class*="subModuleBtn"][role="treeitem"], button[id^="submodule-button-"][role="treeitem"]'
    )
  );
}

function getAllModuleButtons() {
  return Array.from(
    document.querySelectorAll('#course-outline button[id^="node-button-"][role="treeitem"]')
  );
}

async function ensureOutlineOpen(runToken) {
  const outlineRoot = () => document.querySelector('#course-outline [role="tree"]');
  const hasNodes = () => getAllModuleButtons().length > 0;

  if (outlineRoot() && hasNodes()) return true;

  const buttons = Array.from(document.querySelectorAll('button'));
  const toggleBtn = buttons.find(btn => {
    const aria = (btn.getAttribute('aria-label') || '').trim();
    const title = (btn.getAttribute('title') || '').trim();
    const text = (btn.textContent || '').trim();
    return /toggle\s*outline/i.test(`${aria} ${title} ${text}`);
  });

  if (toggleBtn) toggleBtn.click();

  const start = Date.now();
  while (Date.now() - start < 3000) {
    if (shouldAbort(runToken)) return false;
    if (outlineRoot() && hasNodes()) return true;
    await sleep(150);
  }

  return !!(outlineRoot() && hasNodes());
}

/**
 * Strictly selects ONE active/open material module (or first incomplete material module).
 */
export function findTargetMaterialModule() {
  const moduleBtns = getAllModuleButtons();
  if (moduleBtns.length === 0) {
    return { error: 'Course Outline not found. Open a NetAcad module page.' };
  }

  const expandedIndices = [];
  moduleBtns.forEach((btn, idx) => {
    if (btn.getAttribute('aria-expanded') === 'true') expandedIndices.push(idx);
  });

  if (expandedIndices.length > 0) {
    for (const idx of expandedIndices) {
      if (isMaterialModuleButton(moduleBtns[idx])) {
        return { moduleBtn: moduleBtns[idx], moduleIndex: idx };
      }
    }
    return { error: 'Open a material module first (Exams/Surveys skipped).' };
  }

  if (NON_MATERIAL_TITLE_REGEX.test(document.title || '')) {
    return { error: 'Open a material module first (Exams/Surveys skipped).' };
  }

  const materialEntries = moduleBtns
    .map((btn, moduleIndex) => ({ btn, moduleIndex }))
    .filter(({ btn }) => isMaterialModuleButton(btn));

  if (materialEntries.length === 0) {
    return { error: 'Open a material module first.' };
  }

  const incomplete = materialEntries.find(({ btn }) => getModulePercentage(btn) < 100);
  if (!incomplete) {
    return { alreadyComplete: true, moduleBtn: materialEntries[0].btn, moduleIndex: materialEntries[0].moduleIndex };
  }

  return incomplete;
}

async function ensureModuleExpandedAndGetChapters(moduleIndex, runToken) {
  let moduleBtn = getAllModuleButtons()[moduleIndex];
  if (!moduleBtn) return [];

  if (moduleBtn.getAttribute('aria-expanded') !== 'true') {
    moduleBtn.click();
    const start = Date.now();
    while (Date.now() - start < 2800) {
      if (shouldAbort(runToken)) return [];
      moduleBtn = getAllModuleButtons()[moduleIndex];
      const chapters = getChaptersInContainer(getChapterContainerForModule(moduleBtn));
      if (chapters.length > 0) return chapters;
      await sleep(150);
    }
  }

  moduleBtn = getAllModuleButtons()[moduleIndex];
  return getChaptersInContainer(getChapterContainerForModule(moduleBtn));
}

function postToContentIframe(payload) {
  const iframe = getCourseContentIframe();
  if (iframe?.contentWindow && !isExternalLtiIframe(iframe)) {
    try {
      iframe.contentWindow.postMessage(
        { source: WALKER_MSG_SOURCE, ...payload },
        window.location.origin
      );
      return true;
    } catch (e) { }
  }
  return false;
}

/**
 * Handshakes with the Course content iframe (`PING_PAGE_WORKER` -> `PONG_PAGE_WORKER`)
 * and locks `lockedWorkerFrameId` so micro-iframes never hijack `WALK_CURRENT_PAGE`.
 */
function handshakePageWorker(runToken) {
  return new Promise((resolve) => {
    const start = Date.now();
    let settled = false;
    let pollTimer = null;

    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (pollTimer) clearInterval(pollTimer);
      pendingPongResolver = null;
      resolve(res);
    };

    pendingPongResolver = (msg) => {
      if (typeof msg?.workerFrameId === 'number' && msg.workerFrameId > 0) {
        lockedWorkerFrameId = msg.workerFrameId;
      }
      finish({ ok: true, workerFrameId: lockedWorkerFrameId });
    };

    const sendPing = () => {
      if (settled || shouldAbort(runToken)) {
        finish({ ok: false, aborted: true });
        return;
      }
      if (isExternalLtiIframe()) {
        finish({ ok: false, externalLti: true });
        return;
      }
      if (Date.now() - start >= HANDSHAKE_TIMEOUT_MS) {
        finish({ ok: false, timedOut: true });
        return;
      }

      const pingPayload = {
        type: 'PING_PAGE_WORKER',
        action: 'PING_PAGE_WORKER',
        targetFrameId: lockedWorkerFrameId || undefined
      };
      postToContentIframe(pingPayload);
      if (browser?.runtime?.id) {
        try {
          browser.runtime.sendMessage(pingPayload).catch?.(() => { });
        } catch (e) { }
      }
    };

    sendPing();
    pollTimer = setInterval(sendPing, HANDSHAKE_POLL_MS);
  });
}

function requestIframeWalk(walkId, chapterTitle, runToken) {
  return new Promise((resolve) => {
    let settled = false;
    let timeoutTimer = null;
    let abortPoll = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (abortPoll) clearInterval(abortPoll);
      if (pendingWalkId === walkId) {
        pendingWalkId = null;
        pendingWalkResolver = null;
      }
      resolve(result);
    };

    pendingWalkId = walkId;
    pendingWalkResolver = finish;

    const walkPayload = {
      type: 'WALK_CURRENT_PAGE',
      action: 'WALK_CURRENT_PAGE',
      walkId,
      chapterTitle,
      isMaterialModule: true,
      targetFrameId: lockedWorkerFrameId || undefined
    };

    const sentDirect = postToContentIframe(walkPayload);
    if (!sentDirect && browser?.runtime?.id) {
      try {
        browser.runtime.sendMessage(walkPayload).catch?.(() => { });
      } catch (e) { }
    } else if (browser?.runtime?.id && lockedWorkerFrameId) {
      try {
        browser.runtime.sendMessage(walkPayload).catch?.(() => { });
      } catch (e) { }
    }

    timeoutTimer = setTimeout(() => {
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

  if (pendingPongResolver) {
    const fn = pendingPongResolver;
    pendingPongResolver = null;
    fn({ ok: false, aborted: true });
  }
  if (pendingWalkResolver) {
    const resolveFn = pendingWalkResolver;
    pendingWalkResolver = null;
    pendingWalkId = null;
    resolveFn({ aborted: true, allComplete: false, remainingCount: 0 });
  }

  if (wasWalking) {
    updateWalkerStorage(false, '');
    if (broadcastStop) {
      postToContentIframe({ type: 'STOP_MODULE_WALKER', action: 'STOP_MODULE_WALKER', reason });
      if (browser?.runtime?.id) {
        try {
          browser.runtime.sendMessage({
            type: 'STOP_MODULE_WALKER',
            action: 'STOP_MODULE_WALKER',
            reason
          }).catch?.(() => { });
        } catch (e) { }
      }
    }
    if (!silent && reason) {
      showWalkerToast('Auto-Complete Module', reason);
    }
  }
}

export async function startModuleWalker() {
  if (window !== window.top) return;
  if (isWalking) return;

  const runToken = ++activeRunToken;
  isWalking = true;
  abortRequested = false;
  lockedWorkerFrameId = null;

  const attemptsByChapter = new Map();
  const skippedChapters = new Set();

  try {
    updateWalkerStorage(true, 'Checking Course Outline...');

    const outlineReady = await ensureOutlineOpen(runToken);
    if (shouldAbort(runToken)) return;

    if (!outlineReady) {
      const msg = 'Open a NetAcad module page first.';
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
      const msg = 'Module completed!';
      updateWalkerStorage(false, msg);
      showWalkerToast('Auto-Complete Module', msg);
      return;
    }

    // Strict single-module scope: stay locked to `moduleIndex` and stop once completed
    const moduleIndex = target.moduleIndex;
    const initialChapters = await ensureModuleExpandedAndGetChapters(moduleIndex, runToken);
    if (shouldAbort(runToken)) return;

    if (initialChapters.length === 0) {
      const msg = 'No chapters found in this module.';
      updateWalkerStorage(false, msg);
      showWalkerToast('Auto-Complete Module', msg);
      return;
    }

    while (!shouldAbort(runToken)) {
      const liveModuleBtn = getAllModuleButtons()[moduleIndex];
      if (!liveModuleBtn || !isMaterialModuleButton(liveModuleBtn)) break;

      if (getModulePercentage(liveModuleBtn) >= 100) {
        break;
      }

      const chapters = await ensureModuleExpandedAndGetChapters(moduleIndex, runToken);
      if (shouldAbort(runToken) || chapters.length === 0) break;

      const totalCount = chapters.length;
      const completedCount = chapters.filter(isChapterCompleted).length;

      let nextEntry = null;
      for (let i = 0; i < chapters.length; i++) {
        const ch = chapters[i];
        const key = getChapterKey(moduleIndex, i, ch);
        if (!isChapterCompleted(ch) && !skippedChapters.has(key)) {
          nextEntry = { ch, chapterIndex: i, key };
          break;
        }
      }

      if (!nextEntry) {
        break;
      }

      const { ch: nextChapter, chapterIndex, key: chapterKey } = nextEntry;
      const chapterTitle = getChapterTitle(nextChapter);
      const shortLabel = getShortChapterLabel(chapterTitle);
      const attempts = (attemptsByChapter.get(chapterKey) || 0) + 1;
      attemptsByChapter.set(chapterKey, attempts);

      const statusMsg = `${shortLabel}: Connecting (${completedCount + 1}/${totalCount})...`;
      updateWalkerStorage(true, statusMsg);

      if (!isChapterActive(nextChapter) || attempts > 1) {
        lockedWorkerFrameId = null;
        nextChapter.click();
        if (!(await abortableSleep(900, runToken))) break;
      } else {
        if (!(await abortableSleep(250, runToken))) break;
      }

      // Immediately skip cross-origin external LTI chapters without waiting for ping timeout
      if (isExternalLtiIframe()) {
        const ltiMsg = `${shortLabel}: External LTI skipped`;
        updateWalkerStorage(true, ltiMsg);
        skippedChapters.add(chapterKey);
        if (!(await abortableSleep(350, runToken))) break;
        continue;
      }

      const handshake = await handshakePageWorker(runToken);
      if (shouldAbort(runToken) || handshake?.aborted) break;

      if (handshake?.externalLti) {
        updateWalkerStorage(true, `${shortLabel}: External LTI skipped`);
        skippedChapters.add(chapterKey);
        continue;
      }

      if (!handshake?.ok) {
        if (attempts >= MAX_CHAPTER_ATTEMPTS) {
          skippedChapters.add(chapterKey);
        }
        continue;
      }

      updateWalkerStorage(true, `Walking ${shortLabel} (${completedCount + 1}/${totalCount})...`);

      const walkId = `walk-${runToken}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const walkRes = await requestIframeWalk(walkId, chapterTitle, runToken);
      if (shouldAbort(runToken) || walkRes?.aborted) break;

      // Wait for GraphQL `updateServiceProgress` serialization lock & sidebar `ico_completed.svg` sync
      const pollStart = Date.now();
      let nowCompleted = false;
      while (Date.now() - pollStart < CHAPTER_COMPLETE_POLL_MS) {
        if (shouldAbort(runToken)) break;
        const freshChapters = getChaptersInContainer(getChapterContainerForModule(getAllModuleButtons()[moduleIndex]));
        const liveChapterBtn = freshChapters[chapterIndex];
        if (liveChapterBtn && isChapterCompleted(liveChapterBtn)) {
          nowCompleted = true;
          break;
        }
        await sleep(220);
      }

      if (shouldAbort(runToken)) break;

      if (!nowCompleted && attempts >= MAX_CHAPTER_ATTEMPTS) {
        skippedChapters.add(chapterKey);
      }

      if (!(await abortableSleep(300, runToken))) break;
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
    console.error('[ModuleWalker] Error:', err);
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

function handleIncomingWalkerEvent(req) {
  const action = req?.action || req?.type;
  if (action === 'START_MODULE_WALKER') {
    startModuleWalker();
  } else if (action === 'STOP_MODULE_WALKER') {
    stopModuleWalker('Module Walker stopped.', false, false);
  } else if (action === 'PONG_PAGE_WORKER') {
    if (pendingPongResolver) {
      pendingPongResolver(req);
    }
  } else if (action === 'WALKER_STAGE_UPDATE' && isWalking && req?.stageText) {
    updateWalkerStorage(true, req.stageText);
  } else if (action === 'PAGE_WALK_DONE') {
    if (pendingWalkResolver && (!pendingWalkId || req.walkId === pendingWalkId)) {
      const resolveFn = pendingWalkResolver;
      pendingWalkResolver = null;
      pendingWalkId = null;
      resolveFn(req);
    }
  }
}

export function initModuleWalkerShell() {
  if (window !== window.top) return;
  if (initialized) return;
  initialized = true;

  // Emergency shortcut: Escape immediately cancels walker
  // (Alt+H Stealth Mode is strictly decoupled and NEVER cancels Module Walker)
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isWalking) {
      stopModuleWalker('Module Walker stopped (Escape).');
    }
  }, true);

  window.addEventListener('message', (event) => {
    if (event.origin !== window.location.origin) return;
    if (event.data?.source !== WALKER_MSG_SOURCE) return;
    handleIncomingWalkerEvent(event.data);
  });

  if (browser?.runtime?.id) {
    browser.runtime.onMessage.addListener((req) => {
      handleIncomingWalkerEvent(req);
    });

    browser.storage.onChanged.addListener((changes, areaName) => {
      if (
        areaName === 'local' &&
        Object.prototype.hasOwnProperty.call(changes, 'isWalkingModule') &&
        changes.isWalkingModule.newValue === false &&
        isWalking
      ) {
        stopModuleWalker('Module Walker stopped.', false, true);
      }
    });
  }

  window.addEventListener('beforeunload', () => {
    if (isWalking) {
      stopModuleWalker('', true, true);
    }
  });
}
