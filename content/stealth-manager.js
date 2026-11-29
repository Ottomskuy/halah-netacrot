import { deepHtmlSearch } from "./domHelper.js";

const browser = chrome;
const STEALTH_SELECTOR = '[id^="meowcad-actions-"], .visual-extractor-actions, .meowcad-actions';

let stealthEnabled = false;
let initialized = false;
let spaObserver = null;
let stealthSweepTimer = null;
const stealthListeners = new Set();

export const isStealthModeActive = () => stealthEnabled;

export const onStealthModeChange = (callback) => {
  if (typeof callback === 'function') {
    stealthListeners.add(callback);
  }
  return () => stealthListeners.delete(callback);
};

export const applyStealthToElement = (el, defaultDisplay = 'flex') => {
  if (!el || !el.style) return;
  if (stealthEnabled) {
    el.style.setProperty('display', 'none', 'important');
  } else {
    el.style.setProperty('display', defaultDisplay);
  }
};

export const applyStealthToAllInjectedUI = (enabled = stealthEnabled) => {
  const actionBars = deepHtmlSearch(document, STEALTH_SELECTOR, false, Infinity);
  if (Array.isArray(actionBars)) {
    actionBars.forEach(el => {
      if (!el?.style) return;
      if (enabled) {
        el.style.setProperty('display', 'none', 'important');
      } else {
        el.style.setProperty('display', 'flex');
      }
    });
  }

  // Also ensure toasts in current & top documents obey stealth state
  const docs = [document];
  try {
    if (window.top && window.top.document && window.top.document !== document) {
      docs.push(window.top.document);
    }
  } catch (e) { }

  docs.forEach(doc => {
    ['active-meow-toast', 'ai-inpage-answer'].forEach(id => {
      const toast = doc.getElementById(id);
      if (toast) {
        if (enabled) {
          toast.style.setProperty('display', 'none', 'important');
        } else {
          toast.style.removeProperty('display');
        }
      }
    });
  });
};

const scheduleStealthSweep = () => {
  if (!stealthEnabled) return;
  if (stealthSweepTimer) clearTimeout(stealthSweepTimer);
  stealthSweepTimer = setTimeout(() => {
    if (stealthEnabled) {
      applyStealthToAllInjectedUI(true);
    }
  }, 80);
};

const syncSpaStealthObserver = (enabled) => {
  if (!enabled) {
    if (spaObserver) {
      spaObserver.disconnect();
      spaObserver = null;
    }
    return;
  }

  if (spaObserver) return;
  const rootTarget = document.body || document.documentElement;
  if (!rootTarget) return;

  // Guard against newly rendered buttons when user navigates chapters (<page-view> swap) in SPA
  spaObserver = new MutationObserver(() => {
    scheduleStealthSweep();
  });
  spaObserver.observe(rootTarget, { childList: true, subtree: true });
};

const notifyStealthChange = (enabled) => {
  stealthEnabled = !!enabled;
  applyStealthToAllInjectedUI(stealthEnabled);
  syncSpaStealthObserver(stealthEnabled);
  stealthListeners.forEach(cb => {
    try {
      cb(stealthEnabled);
    } catch (e) { }
  });
};

export const toggleStealthMode = () => {
  if (!browser?.runtime?.id) return;
  try {
    browser.storage.local.get(['stealthMode'], (res) => {
      if (browser.runtime?.lastError) return;
      const nextState = !(res?.stealthMode ?? false);
      browser.storage.local.set({ stealthMode: nextState });
    });
  } catch (e) { }
};

const markFrameLoaded = () => {
  window.__meowcadLoaded = true;
  if (document.documentElement) {
    document.documentElement.dataset.meowcadFrameLoaded = 'true';
  }
};

export const initStealthMode = () => {
  if (initialized) return;
  initialized = true;

  // Mark frame via DOM dataset (visible across same-origin isolated worlds) + window flag
  markFrameLoaded();
  if (!document.documentElement) {
    document.addEventListener('DOMContentLoaded', markFrameLoaded, { once: true });
  }

  // Load initial persisted stealth state
  if (browser?.runtime?.id) {
    browser.storage.local.get(['stealthMode'], (res) => {
      if (browser.runtime?.lastError) return;
      notifyStealthChange(!!res?.stealthMode);
    });

    // Real-time synchronization across outer React LMS shell, Course content iframe, and window.top
    browser.storage.onChanged.addListener((changes, areaName) => {
      if (areaName === 'local' && Object.prototype.hasOwnProperty.call(changes, 'stealthMode')) {
        notifyStealthChange(!!changes.stealthMode.newValue);
      }
    });
  }

  // Re-enforce stealth after SPA hash navigation (<page-view> replacement in Course content iframe)
  window.addEventListener('hashchange', () => {
    if (stealthEnabled) {
      scheduleStealthSweep();
    }
  });

  // Global panic shortcut: Alt + H (capture phase on window works in both outer shell & inner iframe)
  window.addEventListener('keydown', (e) => {
    if (e.repeat) return;
    if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key.toLowerCase() === 'h' || e.code === 'KeyH')) {
      e.preventDefault();
      e.stopPropagation();
      toggleStealthMode();
    }
  }, true);
};
