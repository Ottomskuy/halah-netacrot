import { isStealthModeActive, onStealthModeChange } from "./stealth-manager.js";

const browser = chrome;

const NON_MATERIAL_TITLE_REGEX =
  /\b(checkpoint\s*exam|final\s*exam|practice\s*final|packet\s*tracer\s*assessment|end\s*of\s*course\s*survey|my\s*knowledge\s*check)\b/i;

const PAGE_WALK_TIMEOUT_MS = 90000;
const PAGE_WALK_RETRY_PING_MS = 3500;
const CHAPTER_COMPLETE_POLL_MS = 4000;
const MAX_CHAPTER_ATTEMPTS = 2;

let initialized = false;
let isWalking = false;
let abortRequested = false;
let activeRunToken = 0;
let pendingWalkResolver = null;
let pendingWalkId = null;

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

/**
 * Verifies a Course Outline module button represents a study material module
 * (has `span[class*="assignmentIcon"][title="Assignment"]`), never an Exam/Survey/Knowledge Check.
 */
export function isMaterialModuleButton(moduleBtn) {
  if (!moduleBtn) return false;

  const hasAssignmentIcon = !!moduleBtn.querySelector?.(
    'span[class*="assignmentIcon"][title="Assignment"], span[class*="assignmentIcon"]'
  );
  if (!hasAssignmentIcon) return false;

  const nameEl = moduleBtn.querySelector?.('[class*="nodeName"]');
  const titleText = (nameEl?.textContent || moduleBtn.textContent || '').replace(/\s+/g, ' ').trim();
  if (NON_MATERIAL_TITLE_REGEX.test(titleText)) {
    return false;
  }

  return true;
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
  const completedImg = chapterBtn.querySelector?.(
    '[class*="subModuleStatus"] img[alt="completed"], img[alt="completed"], img[src*="ico_completed.svg"]'
  );
  return !!completedImg;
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
  const m = title.match(/^(\d+\.\d+)/);
  return m ? m[1] : title.slice(0, 24);
}

/**
 * Opens the Course Outline sidebar if collapsed on narrow viewports.
 */
async function ensureOutlineOpen(runToken) {
  const outlineRoot = () => document.querySelector('#course-outline [role="tree"]');
  const hasNodes = () => document.querySelectorAll('#course-outline button[id^="node-button-"][role="treeitem"]').length > 0;

  if (outlineRoot() && hasNodes()) return true;

  const buttons = Array.from(document.querySelectorAll('button'));
  const toggleBtn = buttons.find(btn => {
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
 * Rejects Exam / Survey / Knowledge Check pages cleanly.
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

  // If user is currently viewing a non-material page (e.g. Checkpoint Exam) with nothing expanded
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

function getChapterContainerForModule(moduleBtn) {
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
  return wrapper?.parentElement?.querySelector?.('div[role="group"][class*="subSection"]') || null;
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
      const chapters = container
        ? Array.from(container.querySelectorAll('button[id^="submodule-button-"][role="treeitem"]'))
        : [];
      if (chapters.length > 0) return chapters;
      await sleep(150);
    }
  }

  moduleBtn = document.getElementById(moduleId);
  const container = getChapterContainerForModule(moduleBtn);
  return container
    ? Array.from(container.querySelectorAll('button[id^="submodule-button-"][role="treeitem"]'))
    : [];
}

/**
 * Dispatches WALK_CURRENT_PAGE through background.js relay to the Course content iframe
 * and awaits PAGE_WALK_DONE (with 1 retry ping if iframe was still loading).
 */
function requestIframeWalk(walkId, chapterTitle, runToken) {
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
      }
      resolve(result);
    };

    pendingWalkId = walkId;
    pendingWalkResolver = finish;

    const sendWalk = () => {
      if (settled || shouldAbort(runToken)) return;
      try {
        browser.runtime.sendMessage({
          type: 'WALK_CURRENT_PAGE',
          action: 'WALK_CURRENT_PAGE',
          walkId,
          chapterTitle,
          isMaterialModule: true
        }).catch?.(() => { });
      } catch (e) { }
    };

    sendWalk();

    // Resend once after 3.5s in case iframe was still finishing initial module load
    resendTimer = setTimeout(() => {
      if (!settled && !shouldAbort(runToken)) {
        sendWalk();
      }
    }, PAGE_WALK_RETRY_PING_MS);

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

  if (pendingWalkResolver) {
    const resolveFn = pendingWalkResolver;
    pendingWalkResolver = null;
    pendingWalkId = null;
    resolveFn({ aborted: true, allComplete: false, remainingCount: 0 });
  }

  if (wasWalking) {
    updateWalkerStorage(false, '');
    if (broadcastStop && browser?.runtime?.id) {
      try {
        browser.runtime.sendMessage({
          type: 'STOP_MODULE_WALKER',
          action: 'STOP_MODULE_WALKER',
          reason
        }).catch?.(() => { });
      } catch (e) { }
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

  const attemptsByChapter = new Map();
  const skippedChapters = new Set();

  try {
    updateWalkerStorage(true, 'Memeriksa Course Outline...');

    const outlineReady = await ensureOutlineOpen(runToken);
    if (shouldAbort(runToken)) return;

    if (!outlineReady) {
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
      const nextChapter = chapters.find(ch => !isChapterCompleted(ch) && !skippedChapters.has(ch.id));

      if (!nextChapter) {
        break;
      }

      const chapterId = nextChapter.id;
      const chapterTitle = getChapterTitle(nextChapter);
      const shortLabel = getShortChapterLabel(chapterTitle);
      const attempts = (attemptsByChapter.get(chapterId) || 0) + 1;
      attemptsByChapter.set(chapterId, attempts);

      const statusMsg = `Walking ${shortLabel} (${completedCount + 1}/${totalCount})...`;
      updateWalkerStorage(true, statusMsg);
      showWalkerToast('Auto-Complete Module', statusMsg);

      // Navigate to the chapter if not already active (or on retry to ensure focus)
      if (!isChapterActive(nextChapter) || attempts > 1) {
        nextChapter.click();
        if (!(await abortableSleep(900, runToken))) break;
      } else {
        if (!(await abortableSleep(250, runToken))) break;
      }

      const walkId = `walk-${runToken}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const walkRes = await requestIframeWalk(walkId, chapterTitle, runToken);
      if (shouldAbort(runToken) || walkRes?.aborted) break;

      // Poll up to 4s for sidebar icon to sync to `img[alt="completed"]` via xAPI + GraphQL
      const pollStart = Date.now();
      let nowCompleted = false;
      while (Date.now() - pollStart < CHAPTER_COMPLETE_POLL_MS) {
        if (shouldAbort(runToken)) break;
        const liveChapterBtn = document.getElementById(chapterId);
        if (liveChapterBtn && isChapterCompleted(liveChapterBtn)) {
          nowCompleted = true;
          break;
        }
        await sleep(250);
      }

      if (shouldAbort(runToken)) break;

      if (!nowCompleted && attempts >= MAX_CHAPTER_ATTEMPTS) {
        skippedChapters.add(chapterId);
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
      // Ensure isWalkingModule is always false on exit (preserve final status message if non-aborted)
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

  // Emergency shortcut: Escape immediately cancels walker
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isWalking) {
      stopModuleWalker('Module Walker stopped (Escape).');
    }
  }, true);

  // Activating Stealth Mode (Alt + H) immediately cancels walker silently
  onStealthModeChange((enabled) => {
    if (enabled && isWalking) {
      stopModuleWalker('', true);
    }
  });

  if (browser?.runtime?.id) {
    browser.runtime.onMessage.addListener((req) => {
      const action = req?.action || req?.type;
      if (action === 'START_MODULE_WALKER') {
        startModuleWalker();
      } else if (action === 'STOP_MODULE_WALKER') {
        stopModuleWalker('Module Walker stopped.', false, false);
      } else if (action === 'PAGE_WALK_DONE') {
        if (pendingWalkResolver && (!pendingWalkId || req.walkId === pendingWalkId)) {
          const resolveFn = pendingWalkResolver;
          pendingWalkResolver = null;
          pendingWalkId = null;
          resolveFn(req);
        }
      }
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
