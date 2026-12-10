import { deepHtmlSearch, getRoot } from "./domHelper.js";
import { isStealthModeActive } from "./stealth-manager.js";

const browser = chrome;

const FORBIDDEN_TEXT_REGEX =
  /\b(reset|retry|try\s*again|show\s*(correct\s*|model\s*)?answer|hide\s*answer|skip(\s*all)?(\s*question)?|start|back|prev(ious)?|cancel|end\s*(assessment|exam|quiz|test|attempt)|finish(\s*(assessment|exam|quiz|test|attempt))?|submit\s*(all|final|exam|assessment|quiz|test)(\s*and\s*finish)?|complete\s*(assessment|exam)|turn\s*in|review|toggle\s*outline|theme|fullscreen|search|accessibility|announcement|atur\s*ulang|ulangi|coba\s*lagi|tampilkan\s*jawaban(\s*benar)?|sembunyikan\s*jawaban|lewati(\s*semua)?(\s*pertanyaan)?|mulai|kembali|sebelumnya|batal|akhiri(\s*(ujian|kuis|penilaian|tes))?|selesai(\s*(ujian|kuis|penilaian|tes))?|selesaikan(\s*(ujian|kuis|penilaian|tes))?|kumpulkan(\s*(semua|ujian|akhir))?|kirim\s*(semua|ujian|akhir)|tinjau)\b/i;

const SUBMIT_TEXT_REGEX =
  /^(submit|check(\s*answer)?|verify|save\s*answer|kirim(\s*jawaban)?|periksa(\s*jawaban)?|cek(\s*jawaban)?|simpan(\s*jawaban)?|verifikasi|enviar|comprobar|soumettre|v[eé]rifier)$/i;
const NEXT_TEXT_REGEX =
  /^(next|next\s*question|continue|lanjut(kan)?|berikutnya|soal\s*berikutnya|pertanyaan\s*berikutnya|selanjutnya|siguiente|continuar|suivant|continuer)$/i;
const MODAL_DISMISS_REGEX =
  /^(close|continue|ok|okay|got\s*it|next|done|dismiss|tutup|lanjut(kan)?|mengerti|paham|berikutnya|oke)$/i;

const FORBIDDEN_SELECTOR = [
  '.meowcad-actions',
  '.meowcad-solve-btn',
  '#skip-question',
  '#skip-all-question',
  '.abs__skip-button',
  '.abs__skip-all-button',
  '.js-abs-toolbar-bottom',
  '.block-button',
  '[data-blockstrip-slider]',
  '.article__btn-arrow',
  '.btn__reset',
  '.btn__show-answer',
  '.btn__model-answer',
  '.btn__feedback',
  '.buttons__marking',
  '.finish-button',
  '.btn__finish',
  '[data-action="finish"]',
  '[data-action="end-exam"]',
  'finalscreen-view',
  '.finalscreen',
  '.final-screen__btn',
  '.start-button',
  '.contentActionsMain',
  '#course-outline',
  '.launchTopBar',
  'quicknav-view'
].join(', ');

const TOOLBAR_SELECTOR = 'assessment-toolbar-view, secure-toolbar-view, adaptive-toolbar-view';
const BLOCK_STRIP_SELECTOR = 'assessment-block-strip-view, secure-block-strip-view, adaptive-block-strip-view';
const QUESTION_COMP_SELECTOR = [
  'mcq-view',
  'gmcq-view',
  'simgmcq-view',
  'simmcq-view',
  'object-matching-view',
  'association-view',
  'ordering-view',
  'matching-view',
  'matching-dropdown-view',
  'matching-graphic-view',
  'table-dropdown-view',
  'dynamic-dropdown-view',
  'list-picker-view',
  'fillblanks-view',
  'dragwords-view',
  'textinput-view',
  'yesno-view',
  'slider-view',
  '[sgpulse-type="component"]'
].join(', ');

const MAX_QUESTIONS_LIMIT = 150;
const SUBMIT_ENABLE_TIMEOUT_MS = 2200;
const SUBMIT_POLL_INTERVAL_MS = 60;
const NEXT_QUESTION_TIMEOUT_MS = 4500;
const NEXT_POLL_INTERVAL_MS = 120;
const AI_CYCLE_DELAY_MS = 700;
const NATIVE_CYCLE_DELAY_MS = 300;
const VERTICAL_FAST_NATIVE_DELAY_MS = 180;
const MAX_STUCK_RETRIES = 2;

let activeRunToken = 0;
let isRunningInThisFrame = false;
let isManagedByWalker = false;
let abortRequested = false;
let listenersInitialized = false;
let lastTerminalStatus = '';

export function getExamJitterDelayMs(minMs = 700, maxMs = 1400) {
  return minMs + Math.floor(Math.random() * (maxMs - minMs + 1));
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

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

const shouldAbort = (runToken) => abortRequested || runToken !== activeRunToken || !isRunningInThisFrame;

export const isSolveAllRunning = () => isRunningInThisFrame;

export const isOwnedByAnotherLoadedFrame = (el) => {
  try {
    const ownerDoc = el?.ownerDocument;
    if (!ownerDoc || ownerDoc === document) return false;
    return (
      ownerDoc.documentElement?.dataset?.meowcadFrameLoaded === 'true' ||
      !!ownerDoc.defaultView?.__meowcadLoaded
    );
  } catch (e) {
    return true;
  }
};

const getCleanButtonText = (el) => {
  if (!el) return '';
  const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  return text;
};

const getCleanAriaLabel = (el) => (el?.getAttribute?.('aria-label') || '').replace(/\s+/g, ' ').trim();

const isButtonDisabled = (btn) => {
  if (!btn || !btn.isConnected) return true;
  if (btn.disabled) return true;
  if (btn.getAttribute?.('aria-disabled') === 'true') return true;
  if (btn.classList?.contains('is-disabled')) return true;
  return false;
};

const isElementVisiblyRendered = (el) => {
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
};

/**
 * Walks up across ShadowRoot host boundaries to find the closest matching ancestor.
 */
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

export function isForbiddenActionButton(btn) {
  if (!btn) return true;
  if (btn.matches?.(FORBIDDEN_SELECTOR) || closestAcrossShadow(btn, FORBIDDEN_SELECTOR)) {
    return true;
  }

  const text = getCleanButtonText(btn);
  const aria = getCleanAriaLabel(btn);
  const title = (btn.getAttribute?.('title') || '').trim();
  const combined = `${text} ${aria} ${title}`.trim();

  if (FORBIDDEN_TEXT_REGEX.test(combined)) {
    return true;
  }
  return false;
}

export function isSubmitActionButton(btn) {
  if (!btn || isForbiddenActionButton(btn)) return false;

  const text = getCleanButtonText(btn);
  const aria = getCleanAriaLabel(btn);

  if (SUBMIT_TEXT_REGEX.test(text) || SUBMIT_TEXT_REGEX.test(aria)) {
    return true;
  }

  // Adapt / sgpulse standard action submit classes (already guarded by FORBIDDEN_SELECTOR & FORBIDDEN_TEXT_REGEX above)
  const hasSubmitClass =
    btn.classList?.contains('submit-button') ||
    btn.classList?.contains('btn__action') ||
    btn.classList?.contains('js-btn-action') ||
    btn.classList?.contains('buttons__action') ||
    btn.getAttribute?.('data-action') === 'submit';

  if (hasSubmitClass) {
    return true;
  }

  return false;
}

export function isNextAdvanceButton(btn) {
  if (!btn || isForbiddenActionButton(btn) || isButtonDisabled(btn)) return false;
  if (!isElementVisiblyRendered(btn)) return false;

  const text = getCleanButtonText(btn);
  const aria = getCleanAriaLabel(btn);

  // Adapt Trickle button
  if (btn.classList?.contains('trickle__btn') || btn.classList?.contains('js-trickle-btn')) {
    return true;
  }

  // Assessment carousel next button
  if (
    btn.classList?.contains('next-button') ||
    btn.classList?.contains('btn__next') ||
    btn.classList?.contains('js-btn-next')
  ) {
    return true;
  }

  if (NEXT_TEXT_REGEX.test(text) || NEXT_TEXT_REGEX.test(aria)) {
    return true;
  }

  return false;
}

/**
 * Safely clicks a button for Adapt / Angular / Web Components without causing double-clicks.
 */
function clickElementSafely(el) {
  if (!el || !el.isConnected) return false;
  if (isButtonDisabled(el)) return false;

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
 * Computes a stable unique signature for the question associated with a Solve button.
 */
export function getQuestionSignature(solveBtn) {
  const actionBar = closestAcrossShadow(solveBtn, '.meowcad-actions, [id^="meowcad-actions-"]');
  const nativeId = actionBar?.id?.startsWith('meowcad-actions-')
    ? actionBar.id.replace(/^meowcad-actions-/, '')
    : null;

  const compEl = closestAcrossShadow(solveBtn, QUESTION_COMP_SELECTOR);
  const blockEl = closestAcrossShadow(solveBtn, 'block-view, [sgpulse-type="block"]');

  const compUuid =
    nativeId ||
    compEl?.getAttribute?.('modelid') ||
    compEl?.getAttribute?.('data-socialgoodpulse-id') ||
    deepHtmlSearch(compEl, '[data-socialgoodpulse-id]')?.getAttribute?.('data-socialgoodpulse-id') ||
    null;

  const blockUuid =
    blockEl?.getAttribute?.('modelid') ||
    blockEl?.getAttribute?.('data-socialgoodpulse-id') ||
    null;

  if (compUuid) return `comp:${compUuid}`;
  if (blockUuid) return `block:${blockUuid}`;

  // Fallback to normalized question prompt text
  const container = compEl || blockEl || actionBar?.parentElement;
  const promptEl = container
    ? deepHtmlSearch(
        container,
        '.mcq__prompt, .mcq__body-inner, .matching__body-inner, .component__body-inner, .question-text, .prompt'
      )
    : null;
  const promptText = (promptEl?.innerText || promptEl?.textContent || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);

  if (promptText) return `txt:${promptText}`;
  return `btn:${actionBar?.className || 'unknown'}`;
}

/**
 * Reads the currently active block UUID from NetAcad's `.abs`, Secure, or Adaptive carousel strip (if present).
 */
export function getActiveCarouselBlockId() {
  const strips = deepHtmlSearch(document, BLOCK_STRIP_SELECTOR, false, Infinity);
  for (const strip of Array.isArray(strips) ? strips : []) {
    if (!strip || !strip.isConnected || isOwnedByAnotherLoadedFrame(strip)) continue;
    const activePill = deepHtmlSearch(
      strip,
      'button.block-button.active-block[data-block-id], .block-button.active-block[data-block-id], [data-block-id].active-block'
    );
    const id = activePill?.getAttribute?.('data-block-id');
    if (id) return id;
  }

  const fallbackPill = deepHtmlSearch(
    document,
    'button.block-button.active-block[data-block-id], .block-button.active-block[data-block-id]'
  );
  return fallbackPill?.getAttribute?.('data-block-id') || null;
}

/**
 * Reads the active question counter text (e.g. "1 of 5") from assessment / secure / adaptive toolbars.
 */
function getQuestionCounterLabel() {
  const toolbars = deepHtmlSearch(document, TOOLBAR_SELECTOR, false, Infinity);
  for (const tb of Array.isArray(toolbars) ? toolbars : []) {
    if (!tb || !tb.isConnected || isOwnedByAnotherLoadedFrame(tb)) continue;
    const label = deepHtmlSearch(tb, '.question-label, .question-label-container .question-label');
    const txt = (label?.innerText || label?.textContent || '').replace(/\s+/g, ' ').trim();
    if (txt) return txt;
  }
  const fallbackLabel = deepHtmlSearch(document, '.question-label-container .question-label');
  return (fallbackLabel?.innerText || fallbackLabel?.textContent || '').replace(/\s+/g, ' ').trim();
}

/**
 * Finds the best Submit / Check button associated with a solved question (Light DOM + Shadow DOM).
 * Supports standard `<assessment-toolbar-view>`, `<secure-toolbar-view>`, and `<adaptive-toolbar-view>`.
 */
export function findSubmitButtonForQuestion(solveBtn, { allowPageLevel = true } = {}) {
  const compEl = closestAcrossShadow(solveBtn, QUESTION_COMP_SELECTOR);
  const blockEl = closestAcrossShadow(solveBtn, 'block-view, [sgpulse-type="block"]');
  const articleEl = allowPageLevel
    ? closestAcrossShadow(solveBtn, 'article-view, .abs__container, .article')
    : null;

  const articleToolbars = articleEl ? deepHtmlSearch(articleEl, TOOLBAR_SELECTOR, false, Infinity) : [];
  const docToolbars = allowPageLevel ? deepHtmlSearch(document, TOOLBAR_SELECTOR, false, Infinity) : [];

  const searchScopes = allowPageLevel
    ? [
        compEl,
        blockEl,
        ...(Array.isArray(articleToolbars) ? articleToolbars : []),
        articleEl,
        ...(Array.isArray(docToolbars) ? docToolbars : [])
      ].filter(Boolean)
    : [compEl, blockEl].filter(Boolean);

  for (const scope of searchScopes) {
    const candidates = deepHtmlSearch(scope, 'button, [role="button"]', false, Infinity);
    const matched = (Array.isArray(candidates) ? candidates : []).find(btn => {
      if (!btn || !btn.isConnected || isOwnedByAnotherLoadedFrame(btn)) return false;
      return isSubmitActionButton(btn);
    });
    if (matched) return matched;
  }

  return null;
}

/**
 * Waits until the Submit button becomes enabled (not disabled / .is-disabled) then clicks it.
 * Fast-exits immediately if NO Submit button exists for the requested scope (zero wasted polling).
 */
async function waitAndClickSubmit(solveBtn, runToken, { allowPageLevel = true } = {}) {
  let submitBtn = findSubmitButtonForQuestion(solveBtn, { allowPageLevel });

  // Fast-path: no Submit button exists in scope at all -> don't waste 2+ seconds polling
  if (!submitBtn) {
    return { clicked: false, notFound: true, button: null };
  }

  // Already enabled -> click immediately without delay
  if (!isButtonDisabled(submitBtn)) {
    const ok = clickElementSafely(submitBtn);
    return { clicked: ok, button: submitBtn };
  }

  const start = Date.now();
  while (Date.now() - start < SUBMIT_ENABLE_TIMEOUT_MS) {
    if (shouldAbort(runToken)) return { clicked: false, aborted: true };

    if (!submitBtn || !submitBtn.isConnected) {
      submitBtn = findSubmitButtonForQuestion(solveBtn, { allowPageLevel });
      if (!submitBtn) {
        return { clicked: false, notFound: true, button: null };
      }
    }

    if (!isButtonDisabled(submitBtn)) {
      const ok = clickElementSafely(submitBtn);
      return { clicked: ok, button: submitBtn };
    }

    await sleep(SUBMIT_POLL_INTERVAL_MS);
  }

  return { clicked: false, timedOut: true, button: submitBtn };
}

/**
 * Dismisses any visible Adapt feedback modal (`<notify-view>` / `.notify__popup` / dialog) if present.
 */
async function dismissFeedbackModalIfPresent(runToken) {
  if (shouldAbort(runToken)) return false;

  const modalRoots = deepHtmlSearch(
    document,
    'notify-view, .notify__popup, [role="dialog"], [role="alertdialog"]',
    false,
    Infinity
  );

  for (const modal of modalRoots) {
    if (!modal || !modal.isConnected || isOwnedByAnotherLoadedFrame(modal)) continue;
    const modalRoot = getRoot(modal);
    const hasContent = (modalRoot?.textContent || modal.textContent || '').trim().length > 0;
    if (!hasContent) continue;

    const buttons = deepHtmlSearch(modal, 'button, [role="button"], .notify__close-btn, .js-notify-close-btn', false, Infinity);
    const dismissBtn = (Array.isArray(buttons) ? buttons : []).find(btn => {
      if (!btn || !btn.isConnected || isButtonDisabled(btn) || !isElementVisiblyRendered(btn)) return false;
      if (btn.classList?.contains('notify__close-btn') || btn.classList?.contains('js-notify-close-btn') || btn.classList?.contains('notify__btn')) {
        return true;
      }
      const text = getCleanButtonText(btn);
      const aria = getCleanAriaLabel(btn);
      return MODAL_DISMISS_REGEX.test(text) || MODAL_DISMISS_REGEX.test(aria);
    });

    if (dismissBtn) {
      clickElementSafely(dismissBtn);
      await abortableSleep(250, runToken);
      return true;
    }
  }

  return false;
}

/**
 * Finds and clicks an explicit Next / Continue / Trickle button when advancing questions.
 */
async function clickNextAdvanceIfPresent(solveBtn, runToken) {
  if (shouldAbort(runToken)) return false;

  const articleEl = closestAcrossShadow(solveBtn, 'article-view, .abs__container, .article');
  const pageEl = closestAcrossShadow(solveBtn, 'page-view') || document;

  const articleToolbars = articleEl ? deepHtmlSearch(articleEl, TOOLBAR_SELECTOR, false, Infinity) : [];
  const docToolbars = deepHtmlSearch(document, TOOLBAR_SELECTOR, false, Infinity);

  const scopes = [
    ...(Array.isArray(articleToolbars) ? articleToolbars : []),
    articleEl,
    ...(Array.isArray(docToolbars) ? docToolbars : []),
    pageEl
  ].filter(Boolean);

  for (const scope of scopes) {
    const candidates = deepHtmlSearch(scope, 'button, [role="button"]', false, Infinity);
    const nextBtn = (Array.isArray(candidates) ? candidates : []).find(btn => {
      if (!btn || !btn.isConnected || isOwnedByAnotherLoadedFrame(btn)) return false;
      return isNextAdvanceButton(btn);
    });

    if (nextBtn) {
      clickElementSafely(nextBtn);
      await abortableSleep(300, runToken);
      return true;
    }
  }

  return false;
}

/**
 * Determines whether a Solve button belongs to a paginated 1-question-per-slide assessment carousel
 * (e.g. `1.6. Quiz` with `.abs` / `<assessment-toolbar-view>` / `<assessment-block-strip-view>`).
 */
export function isPaginatedCarouselQuestion(solveBtn) {
  if (!solveBtn) return false;
  if (closestAcrossShadow(solveBtn, 'article-view.abs, .abs__container, .abs__slide-container, .abs')) {
    return true;
  }
  const activeBlockId = getActiveCarouselBlockId();
  if (activeBlockId) {
    const hasPerQuestionSubmit = !!findSubmitButtonForQuestion(solveBtn, { allowPageLevel: false });
    if (!hasPerQuestionSubmit) {
      return true;
    }
  }
  return false;
}

/**
 * Clicks the carousel block-strip pill for `targetBlockId` when advancing a paginated quiz without a Next arrow.
 */
function clickCarouselBlockPill(targetBlockId) {
  if (!targetBlockId) return false;
  const strips = deepHtmlSearch(document, BLOCK_STRIP_SELECTOR, false, Infinity);
  for (const strip of Array.isArray(strips) ? strips : []) {
    if (!strip || !strip.isConnected || isOwnedByAnotherLoadedFrame(strip)) continue;
    const pill = deepHtmlSearch(
      strip,
      `button.block-button[data-block-id="${CSS.escape(targetBlockId)}"], .block-button[data-block-id="${CSS.escape(targetBlockId)}"]`
    );
    if (pill && !isButtonDisabled(pill)) {
      return clickElementSafely(pill);
    }
  }
  return false;
}

/**
 * Picks the next unsolved Solve button in this frame, preferring the active carousel block.
 */
function findNextUnsolvedButton(buttonSelector, processedKeys, { sameSlideOnly = false, restrictBlockId = null } = {}) {
  const allBtns = deepHtmlSearch(document, buttonSelector, false, Infinity);
  const frameBtns = (Array.isArray(allBtns) ? allBtns : []).filter(btn => {
    if (!btn || !btn.isConnected) return false;
    return !isOwnedByAnotherLoadedFrame(btn);
  });

  if (frameBtns.length === 0) return null;

  const activeBlockId = getActiveCarouselBlockId();
  const candidates = frameBtns.map(btn => {
    const key = getQuestionSignature(btn);
    const blockEl = closestAcrossShadow(btn, 'block-view, [sgpulse-type="block"]');
    const blockId = blockEl?.getAttribute?.('modelid') || blockEl?.getAttribute?.('data-socialgoodpulse-id') || null;
    const isActiveCarouselBlock = !!(activeBlockId && blockId && blockId === activeBlockId);
    return { btn, key, blockEl, blockId, isActiveCarouselBlock };
  });

  let unsolved = candidates.filter(c => !processedKeys.has(c.key));
  if (sameSlideOnly) {
    const targetBlockId = restrictBlockId || activeBlockId;
    if (targetBlockId) {
      unsolved = unsolved.filter(c => c.blockId === targetBlockId);
    } else {
      return null;
    }
  }
  if (unsolved.length === 0) return null;

  // Prefer the active slide's question in paginated carousels (.assessment-1q)
  const activeMatch = unsolved.find(c => c.isActiveCarouselBlock);
  return activeMatch || unsolved[0];
}

function scrollToQuestion(btn) {
  try {
    const target =
      closestAcrossShadow(btn, 'block-view, mcq-view, [sgpulse-type="component"]') || btn;
    if (typeof target?.scrollIntoView === 'function') {
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  } catch (e) { }
}

function updateStorageState(isSolving, statusText = '') {
  if (!browser?.runtime?.id) return;
  try {
    browser.storage.local.set({
      isSolvingAll: !!isSolving,
      solveAllStatus: statusText
    });
  } catch (e) { }
}

function showProgressToast(title, message) {
  if (isStealthModeActive()) return;
  try {
    if (window.meowToaster) {
      window.meowToaster.show(title, message);
    }
  } catch (e) { }
}

export function stopSolveAllLoop(reason = '', silent = false, terminalStatus = '') {
  const wasRunning = isRunningInThisFrame;
  const wasManaged = isManagedByWalker;
  abortRequested = true;
  activeRunToken++;
  isRunningInThisFrame = false;
  isManagedByWalker = false;
  if (terminalStatus) {
    lastTerminalStatus = terminalStatus;
  }

  if (wasRunning) {
    if (!wasManaged) {
      updateStorageState(false, terminalStatus || '');
    }
    if (!silent && reason) {
      showProgressToast('Solve All', reason);
    }
  }
}

export function initSolveAllGlobalGuards() {
  if (listenersInitialized) return;
  listenersInitialized = true;

  // Emergency shortcut: Escape immediately stops the Solve All loop
  // (Alt+H Stealth Mode is strictly decoupled and NEVER stops Solve All)
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && isRunningInThisFrame) {
      stopSolveAllLoop('Solve All stopped (Escape).', isManagedByWalker);
    }
  }, true);

  // Sync stop signals across popup and frames
  if (browser?.runtime?.id) {
    browser.runtime.onMessage.addListener((req) => {
      if (req?.action === 'STOP_SOLVE_ALL') {
        stopSolveAllLoop('Solve All stopped.', isManagedByWalker);
      }
      if (req?.action === 'STOP_MODULE_WALKER' && isRunningInThisFrame) {
        stopSolveAllLoop('', true);
      }
    });

    browser.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local') return;
      if (
        Object.prototype.hasOwnProperty.call(changes, 'isSolvingAll') &&
        changes.isSolvingAll.newValue === false &&
        isRunningInThisFrame &&
        !isManagedByWalker
      ) {
        stopSolveAllLoop('Solve All stopped.');
      }
      if (
        Object.prototype.hasOwnProperty.call(changes, 'isWalkingModule') &&
        changes.isWalkingModule.newValue === false &&
        isRunningInThisFrame &&
        isManagedByWalker
      ) {
        stopSolveAllLoop('', true);
      }
    });
  }

  // Ensure popup state resets if page/iframe reloads mid-loop
  window.addEventListener('beforeunload', () => {
    if (isRunningInThisFrame) {
      stopSolveAllLoop('', true);
    }
  });
}

/**
 * Main Auto-Solve & Auto-Advance Loop shared by Native Mode (`ui-manager.js`),
 * Visual Extractor / Final Exam (`visual-extractor.js`), and Auto-Complete Module (`module-walker-page.js`).
 */
export async function runAutoSolveAdvanceLoop({
  buttonSelector,
  isAiModeResolver,
  skipIfNativePresent = false,
  managedByWalker = false
}) {
  initSolveAllGlobalGuards();

  if (isRunningInThisFrame) return { solvedCount: 0, aborted: false, skipped: true };
  if (!document?.documentElement) return { solvedCount: 0, aborted: false, skipped: true };

  // Prevent overlap when visual-extractor yields to active native buttons in this frame
  if (skipIfNativePresent) {
    const nativeActions = deepHtmlSearch(document, '[id^="meowcad-actions-"]', false, Infinity);
    const hasOwnNative = Array.isArray(nativeActions) && nativeActions.some(el => {
      return el && el.isConnected && !isOwnedByAnotherLoadedFrame(el);
    });
    if (hasOwnNative) return { solvedCount: 0, aborted: false, skipped: true };
  }

  // Check whether THIS frame actually has any Solve buttons before claiming the run
  const initialCandidate = findNextUnsolvedButton(buttonSelector, new Set());
  if (!initialCandidate) {
    // Gracefully exit in frames with no buttons (e.g. outer React LMS shell) without modifying storage
    return { solvedCount: 0, aborted: false, skipped: true };
  }

  const runToken = ++activeRunToken;
  isRunningInThisFrame = true;
  isManagedByWalker = !!managedByWalker;
  abortRequested = false;
  lastTerminalStatus = '';

  const processedKeys = new Set();
  let solvedCount = 0;
  let stuckRetries = 0;
  let lastStuckKey = null;
  let sawMultiQuestionPage = false;

  try {
    const initialAiMode = typeof isAiModeResolver === 'function' ? await isAiModeResolver() : false;
    if (initialAiMode && browser?.storage?.local?.get) {
      try {
        const stored = await browser.storage.local.get(['responseLogic']);
        const logic = stored?.responseLogic || 'letter-only';
        if (logic !== 'letter-only') {
          const msg = 'Auto-Click requires AI Answer Mode: letter-only in Settings.';
          stopSolveAllLoop(msg, managedByWalker, msg);
          return { solvedCount: 0, aborted: true, error: msg };
        }
      } catch (e) { }
    }

    if (!managedByWalker) {
      updateStorageState(true, 'Starting Solve All...');
    }

    while (!shouldAbort(runToken) && solvedCount < MAX_QUESTIONS_LIMIT) {
      const nextTarget = findNextUnsolvedButton(buttonSelector, processedKeys);
      if (!nextTarget) {
        break;
      }

      const { btn, key } = nextTarget;
      const questionNumber = solvedCount + 1;
      const statusMsg = `Solving question ${questionNumber}...`;
      if (!managedByWalker) {
        updateStorageState(true, statusMsg);
        showProgressToast('Solve All', statusMsg);
      }

      scrollToQuestion(btn);

      // Snapshot carousel state before solving/submitting
      const prevBlockId = getActiveCarouselBlockId();
      const prevCounter = getQuestionCounterLabel();

      // Step 1: Execute Solve and AWAIT answer selection in DOM
      let solveResult = { ok: true };
      if (typeof btn.__meowcadSolveAsync === 'function') {
        solveResult = await btn.__meowcadSolveAsync();
      } else {
        btn.click();
        await abortableSleep(250, runToken);
      }

      if (shouldAbort(runToken)) break;

      // If AI failed or didn't click (e.g., error or non-letter-only mode), avoid submitting empty answer
      if (solveResult && solveResult.nonLetterOnly) {
        const msg = 'Auto-Click requires AI Answer Mode: letter-only in Settings.';
        stopSolveAllLoop(msg, managedByWalker, msg);
        return { solvedCount, aborted: true, error: msg };
      }

      if (solveResult && solveResult.ok === false) {
        const errText = solveResult.error || 'Failed to solve question.';
        stopSolveAllLoop(`Stopped: ${errText}`, managedByWalker, `Stopped: ${errText}`);
        return { solvedCount, aborted: true, error: errText };
      }

      const isAiMode = typeof isAiModeResolver === 'function' ? await isAiModeResolver() : false;
      const isCarousel = isPaginatedCarouselQuestion(btn);

      // Check if there are OTHER unsolved questions on THIS SAME visible screen (ignore inactive carousel slides!)
      const previewProcessed = new Set(processedKeys);
      previewProcessed.add(key);
      const hasOtherUnsolvedOnPage = isCarousel
        ? !!findNextUnsolvedButton(buttonSelector, previewProcessed, {
            sameSlideOnly: true,
            restrictBlockId: nextTarget.blockId || prevBlockId
          })
        : !!findNextUnsolvedButton(buttonSelector, previewProcessed);
      if (hasOtherUnsolvedOnPage) {
        sawMultiQuestionPage = true;
      }

      // Step 2: Find and click Submit
      // - On multi-question pages (multiple questions rendered together), ONLY look for a per-question Submit
      //   directly bound to this question (never click a page-level/final Submit button at the bottom).
      // - On 1-question-per-slide carousels (`1.6. Quiz` / Checkpoint Exam), ALWAYS allow toolbar Submit (`<assessment-toolbar-view>`).
      const submitResult = await waitAndClickSubmit(btn, runToken, {
        allowPageLevel: isCarousel ? true : (!hasOtherUnsolvedOnPage && !sawMultiQuestionPage)
      });
      if (shouldAbort(runToken)) break;

      if (!submitResult.clicked && submitResult.button && isButtonDisabled(submitResult.button)) {
        // Submit remained disabled (e.g. non-letter-only AI mode or unsupported question type)
        if (lastStuckKey === key) {
          stuckRetries++;
        } else {
          lastStuckKey = key;
          stuckRetries = 1;
        }
        if (stuckRetries >= MAX_STUCK_RETRIES) {
          processedKeys.add(key);
          const remaining = findNextUnsolvedButton(buttonSelector, processedKeys);
          if (!remaining) break;
          stuckRetries = 0;
          continue;
        }
        await abortableSleep(300, runToken);
        continue;
      }

      // Mark question processed once solved & submitted (or no per-question submit button exists)
      processedKeys.add(key);
      solvedCount++;
      stuckRetries = 0;
      lastStuckKey = null;

      // Fast-path: on flat multi-question pages, skip transition waits and go straight to next rendered question
      const immediateNext = findNextUnsolvedButton(buttonSelector, processedKeys);
      if (!isCarousel && immediateNext && (!submitResult.clicked || hasOtherUnsolvedOnPage)) {
        const fastDelayMs = isAiMode ? AI_CYCLE_DELAY_MS : VERTICAL_FAST_NATIVE_DELAY_MS;
        if (!(await abortableSleep(fastDelayMs, runToken))) break;
        continue;
      }

      // If no Submit button was found AND no other unsolved question exists on screen,
      // check briefly for an explicit Next/Trickle button, otherwise finish without waiting 5 seconds
      if (submitResult.notFound) {
        const clickedNext = await clickNextAdvanceIfPresent(btn, runToken);
        if (shouldAbort(runToken)) break;
        if (!clickedNext) {
          const remainingNow = findNextUnsolvedButton(buttonSelector, processedKeys);
          if (!remainingNow) break;
          if (isCarousel && remainingNow.blockId && remainingNow.blockId !== prevBlockId) {
            clickCarouselBlockPill(remainingNow.blockId);
            await abortableSleep(260, runToken);
          }
        }
      } else {
        // Brief settle after Submit click for feedback modal / slide transition
        if (!(await abortableSleep(160, runToken))) break;

        // Step 3: Dismiss feedback modal if one popped up
        await dismissFeedbackModalIfPresent(runToken);
        if (shouldAbort(runToken)) break;

        // Step 4: Check if question already changed automatically; if not, click Next or the next carousel block pill
        const currentBlockId = getActiveCarouselBlockId();
        const currentCounter = getQuestionCounterLabel();
        const alreadyAdvanced =
          (prevBlockId && currentBlockId && currentBlockId !== prevBlockId) ||
          (prevCounter && currentCounter && currentCounter !== prevCounter) ||
          (!isCarousel && !!findNextUnsolvedButton(buttonSelector, processedKeys));

        if (!alreadyAdvanced) {
          const clickedNext = await clickNextAdvanceIfPresent(btn, runToken);
          if (shouldAbort(runToken)) break;
          if (!clickedNext && isCarousel) {
            const nextCarouselTarget = findNextUnsolvedButton(buttonSelector, processedKeys);
            if (nextCarouselTarget?.blockId && nextCarouselTarget.blockId !== currentBlockId) {
              clickCarouselBlockPill(nextCarouselTarget.blockId);
              await abortableSleep(260, runToken);
            }
          }
        }
      }

      // Step 5: Wait for a new unsolved question (or active slide update)
      const waitStart = Date.now();
      let upcoming = findNextUnsolvedButton(buttonSelector, processedKeys);
      while (!upcoming && Date.now() - waitStart < NEXT_QUESTION_TIMEOUT_MS) {
        if (shouldAbort(runToken)) break;
        await dismissFeedbackModalIfPresent(runToken);
        await sleep(NEXT_POLL_INTERVAL_MS);
        upcoming = findNextUnsolvedButton(buttonSelector, processedKeys);
      }

      if (shouldAbort(runToken)) break;
      if (!upcoming) {
        // No more unsolved questions detected — quiz/page finished!
        break;
      }

      // Ensure carousel is actually positioned on `upcoming.blockId` if still stuck on old slide
      if (isCarousel) {
        const activeNow = getActiveCarouselBlockId();
        if (activeNow && upcoming.blockId && upcoming.blockId !== activeNow) {
          clickCarouselBlockPill(upcoming.blockId);
          await abortableSleep(260, runToken);
        }
      }

      // Natural randomized pacing between exam/AI questions (700–1400ms) for realistic xAPI telemetry
      const isExamToolbarPresent = !!deepHtmlSearch(document, TOOLBAR_SELECTOR);
      const cycleDelayMs = (isAiMode || isExamToolbarPresent)
        ? getExamJitterDelayMs(700, 1400)
        : NATIVE_CYCLE_DELAY_MS;
      if (!(await abortableSleep(cycleDelayMs, runToken))) break;
    }

    const wasAborted = shouldAbort(runToken);
    if (!wasAborted && !managedByWalker) {
      const doneMsg =
        solvedCount > 0
          ? `All questions solved! (${solvedCount} completed)`
          : 'No unsolved questions found.';
      showProgressToast('Solve All', doneMsg);
    }
    return { solvedCount, aborted: wasAborted };
  } catch (err) {
    console.error('NetAcad Pokoe Jos: Solve All error', err);
    const errMsg = err?.message || 'Unexpected error.';
    lastTerminalStatus = `Stopped: ${errMsg}`;
    if (!managedByWalker) {
      showProgressToast('Solve All Error', errMsg);
    }
    return { solvedCount, aborted: true, error: errMsg };
  } finally {
    if (runToken === activeRunToken) {
      isRunningInThisFrame = false;
      isManagedByWalker = false;
      if (!managedByWalker) {
        updateStorageState(false, lastTerminalStatus || '');
      }
    }
  }
}
