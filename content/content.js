const browser = chrome;
import { deepHtmlSearch, deepHtmlFindByTextContent } from "./domHelper.js";
import "./visual-extractor.js";

let isSuspendRunning = false;
const components = [];
const componentSourceUrls = new Map();
const componentMeta = new Map();
let questions = [];
window.netacadNativeQuestions = questions;
window.netacadComponents = components;
window.netacadComponentMeta = componentMeta;
window.__meowcadComponentsLoading = false;
let activeComponentLoads = 0;
const componentUrls = [];
let updateUIFilter = null;

const normalizeUrl = (url) => {
  if (!url || typeof url !== 'string') return '';
  try {
    return new URL(url, window.location?.href || undefined).href;
  } catch (e) {
    return url.trim();
  }
};

export function isOuterLmsShellFrame({
  isTop = typeof window !== 'undefined' && window === window.top,
  pathname = typeof window !== 'undefined' ? (window.location?.pathname || '') : '',
  hash = typeof window !== 'undefined' ? (window.location?.hash || '') : '',
  hasAppRoot = typeof document !== 'undefined' && !!document.querySelector?.('app-root')
} = {}) {
  if (!isTop || hasAppRoot) return false;
  if (/\/authoring-resources\//i.test(pathname)) return false;
  if (/^#\/(courses|id|assessments?|exams?|content)\//i.test(hash)) return false;
  return /\/launch\b/i.test(pathname);
}

export function extractAdaptHashPrefix(hash = '') {
  if (!hash || typeof hash !== 'string') return null;
  const rawHashPath = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!rawHashPath) return null;

  let parts = rawHashPath.split('/').filter(Boolean);
  const idIdx = parts.findIndex((p) => p.toLowerCase() === 'id');
  if (idIdx >= 0) {
    parts = parts.slice(0, idIdx);
  }
  return parts.length > 0 ? `${parts.join('/')}/` : '';
}

export function isComponentsUrlCompatibleWithFrame(url, {
  href = typeof window !== 'undefined' ? (window.location?.href || '') : '',
  hash = typeof window !== 'undefined' ? (window.location?.hash || '') : ''
} = {}) {
  if (!url || typeof url !== 'string') return false;
  const prefix = extractAdaptHashPrefix(hash);
  if (!prefix) return true;

  try {
    const baseDirUrl = new URL('./', href);
    const expectedBase = new URL(prefix, baseDirUrl).href;
    const normalizedCandidate = new URL(url, href).href;
    return normalizedCandidate.startsWith(expectedBase);
  } catch (e) {
    return true;
  }
}

export function pruneDetachedQuestions() {
  if (!Array.isArray(questions) || questions.length === 0) return;
  const alive = questions.filter((q) => !q?.questionDiv || q.questionDiv.isConnected !== false);
  if (alive.length !== questions.length) {
    questions = alive;
    window.netacadNativeQuestions = questions;
  }
}

export const registerUIUpdater = (callback) => {
  updateUIFilter = callback;
  if (questions.length > 0) {
    callback(questions);
  }
};

const processedQuestionElements = new WeakSet();
const processedLabels = new WeakSet();
const processedMatchPairs = new WeakSet();
const processedDropdownOptions = new WeakSet();
const processedYesNoContainers = new WeakSet();
const processedOpenTextQuestions = new WeakSet();
const processedFillBlankDivs = new WeakSet();
const processedTableRows = new WeakSet();
const processedOpenTextButtons = new WeakSet();
const processedTableOptions = new WeakSet();
const processedFillBlankOptions = new WeakSet();

const MAIN_BRIDGE_SOURCE = 'MEOWCAD_MAIN_BRIDGE';
const ISOLATED_BRIDGE_SOURCE = 'MEOWCAD_ISOLATED';

function fetchViaMainWorldBridge(type, payload = {}, timeoutMs = 4500) {
  if (typeof window === 'undefined' || typeof window.postMessage !== 'function') {
    return Promise.resolve(null);
  }
  const requestId = `mc_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  const targetOrigin =
    window.location?.origin && window.location.origin !== 'null' ? window.location.origin : '*';

  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(val);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);

    const onMessage = (event) => {
      if (!event || event.source !== window) return;
      const msg = event.data;
      if (!msg || msg.source !== MAIN_BRIDGE_SOURCE || msg.requestId !== requestId) return;
      if (
        msg.type === 'FETCH_COMPONENTS_JSON_RESPONSE' ||
        msg.type === 'CAPTURED_COMPONENTS_RESPONSE'
      ) {
        finish(msg);
      }
    };

    window.addEventListener('message', onMessage);
    try {
      window.postMessage({ source: ISOLATED_BRIDGE_SOURCE, type, requestId, ...payload }, targetOrigin);
    } catch (e) {
      finish(null);
    }
  });
}

export const handleComponentsUrl = async (url, { source = 'unknown' } = {}) => {
  if (isOuterLmsShellFrame()) return false;
  const normalized = normalizeUrl(url);
  if (!normalized || componentUrls.includes(normalized)) return false;

  if (source === 'last-cached' && !isComponentsUrlCompatibleWithFrame(normalized)) {
    return false;
  }

  componentUrls.push(normalized);
  activeComponentLoads++;
  window.__meowcadComponentsLoading = true;
  try {
    const loaded = await setComponents(normalized);
    if (loaded) {
      suspendMain();
    } else {
      const idx = componentUrls.indexOf(normalized);
      if (idx !== -1) componentUrls.splice(idx, 1);
    }
    return loaded;
  } finally {
    activeComponentLoads = Math.max(0, activeComponentLoads - 1);
    window.__meowcadComponentsLoading = activeComponentLoads > 0;
  }
};

export async function resolveDeterministicComponentsUrl({
  href = window.location?.href || '',
  hash = window.location?.hash || '',
  search = window.location?.search || '',
  htmlLang = document?.documentElement?.getAttribute?.('lang') || '',
  hasAppRoot = typeof document !== 'undefined' && !!document.querySelector?.('app-root'),
  fetchImpl = typeof fetch === 'function' ? fetch : null
} = {}) {
  if (!href) return null;

  const isAuthoringFrame =
    /\/authoring-resources\//i.test(href) ||
    /^#\/(courses|id|assessments?|exams?|content)\//i.test(hash) ||
    hasAppRoot;
  if (!isAuthoringFrame) return null;

  let hashPrefix = '';
  if (hash) {
    const extracted = extractAdaptHashPrefix(hash);
    if (extracted === null) return null;
    hashPrefix = extracted;
  } else if (!/\/authoring-resources\//i.test(href) && !hasAppRoot) {
    return null;
  }

  let baseDirUrl;
  let courseBaseUrl;
  try {
    baseDirUrl = new URL('./', href);
    courseBaseUrl = hashPrefix ? new URL(hashPrefix, baseDirUrl) : baseDirUrl;
  } catch (e) {
    return null;
  }

  const trimmedHtmlLang = (htmlLang || '').trim();
  const queryLang = (new URLSearchParams(search || '').get('lang') || '').trim();

  let lang = '';
  if (trimmedHtmlLang && trimmedHtmlLang.includes('-')) {
    lang = trimmedHtmlLang;
  } else if (queryLang) {
    lang = queryLang;
  } else if (fetchImpl) {
    try {
      const configUrl = new URL('config.json', courseBaseUrl).href;
      const cfgRes = await fetchImpl(configUrl);
      if (cfgRes?.ok) {
        const cfg = await cfgRes.json();
        lang = (cfg?._activeLanguage || cfg?._defaultLanguage || '').trim();
      }
    } catch (e) { }
  }

  if (!lang) {
    lang = trimmedHtmlLang && trimmedHtmlLang.toLowerCase() !== 'en' ? trimmedHtmlLang : 'en-US';
  }

  try {
    return new URL(`${encodeURIComponent(lang)}/components.json`, courseBaseUrl).href;
  } catch (e) {
    return null;
  }
}

let lastDeterministicHash = '';
const tryLoadDeterministicComponents = async () => {
  if (isOuterLmsShellFrame()) return false;
  try {
    const url = await resolveDeterministicComponentsUrl();
    if (!url) return false;
    const loaded = await handleComponentsUrl(url, { source: 'deterministic' });
    if (loaded) return true;

    if (typeof fetch === 'function') {
      const fallbackUrl = await resolveDeterministicComponentsUrl({ htmlLang: '', search: '' });
      if (fallbackUrl && fallbackUrl !== url) {
        return await handleComponentsUrl(fallbackUrl, { source: 'deterministic' });
      }
    }
    return false;
  } catch (e) {
    return false;
  }
};

const pullLastCachedComponentsUrl = () => {
  if (isOuterLmsShellFrame() || !browser?.runtime?.id) return;
  try {
    browser.runtime.sendMessage(
      { type: 'GET_LAST_COMPONENTS_URL', action: 'GET_LAST_COMPONENTS_URL' },
      async (res) => {
        if (browser.runtime?.lastError) return;
        const candidates = [];
        if (res?.componentsUrl) candidates.push(res.componentsUrl);
        if (Array.isArray(res?.recentComponentsUrls)) {
          for (const u of res.recentComponentsUrls) {
            if (u && !candidates.includes(u)) candidates.push(u);
          }
        }
        for (const candidate of candidates) {
          if (!isComponentsUrlCompatibleWithFrame(candidate)) continue;
          const loaded = await handleComponentsUrl(candidate, { source: 'last-cached' });
          if (loaded) break;
        }
      }
    );
  } catch (e) { }
};

browser.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (request?.componentsUrl && typeof request.componentsUrl === 'string') {
    if (isOuterLmsShellFrame()) {
      sendResponse?.({ ok: false, handled: false, ignored: 'lms-shell' });
      return false;
    }
    sendResponse?.({ ok: true, handled: true });
    handleComponentsUrl(request.componentsUrl, { source: 'webRequest' });
  }
});

const pullMainWorldCapturedComponents = async () => {
  if (isOuterLmsShellFrame()) return false;
  const res = await fetchViaMainWorldBridge('GET_CAPTURED_COMPONENTS_REQUEST', {}, 600);
  const items = Array.isArray(res?.items) ? res.items : [];
  let loadedAny = false;
  for (const entry of items) {
    if (!entry?.url || !entry?.data) continue;
    if (!isComponentsUrlCompatibleWithFrame(entry.url)) continue;
    const normalized = normalizeUrl(entry.url);
    if (normalized && !componentUrls.includes(normalized)) {
      componentUrls.push(normalized);
    }
    const ok = await ingestComponentsPayload(entry.data, normalized || entry.url);
    if (ok) {
      loadedAny = true;
      suspendMain();
    }
  }
  return loadedAny;
};

if (typeof window !== 'undefined' && !isOuterLmsShellFrame()) {
  window.addEventListener('message', (event) => {
    if (!event || event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== MAIN_BRIDGE_SOURCE || msg.type !== 'COMPONENTS_JSON_CAPTURED') return;
    if (!msg.url || !msg.data || !isComponentsUrlCompatibleWithFrame(msg.url)) return;

    const normalized = normalizeUrl(msg.url);
    if (normalized && !componentUrls.includes(normalized)) {
      componentUrls.push(normalized);
    }
    ingestComponentsPayload(msg.data, normalized || msg.url).then((ok) => {
      if (ok) suspendMain();
    });
  });

  lastDeterministicHash = window.location?.hash || '';
  pullMainWorldCapturedComponents().then((captured) => {
    if (captured) return true;
    return tryLoadDeterministicComponents();
  }).then((loaded) => {
    if (!loaded) {
      pullLastCachedComponentsUrl();
    }
  });

  window.addEventListener('hashchange', () => {
    // Free Detached DOM references from the previous SPA page immediately
    pruneDetachedQuestions();
    if (updateUIFilter && questions.length === 0) {
      updateUIFilter(questions);
    }

    const currentHash = window.location?.hash || '';
    if (currentHash && currentHash !== lastDeterministicHash) {
      lastDeterministicHash = currentHash;
      pullMainWorldCapturedComponents().then((captured) => {
        if (captured) return true;
        return tryLoadDeterministicComponents();
      }).then((loaded) => {
        if (!loaded) {
          pullLastCachedComponentsUrl();
        }
      });
    }
  });
}

export const ingestComponentsPayload = async (rawJson, url = '') => {
  const getTextContentOfText = htmlString => {
    const parser = new DOMParser();
    const doc = parser.parseFromString(htmlString, 'text/html');
    return doc.body.textContent;
  };

  if (!Array.isArray(rawJson)) return false;

  // Expose ALL parsed components (including non-quiz media, tabs, storyline, syntax-checker)
  for (const raw of rawJson) {
    if (!raw || !raw._id) continue;
    componentMeta.set(raw._id, {
      _id: raw._id,
      _parentId: raw._parentId || null,
      _component: raw._component || null,
      _setCompletionOn: raw._setCompletionOn || null,
      _pageLevelProgress: raw._pageLevelProgress ? { ...raw._pageLevelProgress } : null,
      _isOptional: !!raw._isOptional,
      _items: Array.isArray(raw._items) ? raw._items : []
    });
  }

  const incoming = rawJson
    .filter(component => component && component._id && Array.isArray(component._items) && component._items.length > 0)
    .map(component => ({
      ...component,
      body: getTextContentOfText(component.body || '')
    }));

  // Merge components by _id without overwriting previously loaded JSON components
  const mergedMap = new Map();
  for (const existing of components) {
    if (existing?._id) mergedMap.set(existing._id, existing);
  }
  for (const item of incoming) {
    mergedMap.set(item._id, item);
    if (url) componentSourceUrls.set(item._id, url);
  }

  components.length = 0;
  components.push(...mergedMap.values());
  return true;
};

export const setComponents = async url => {
  try {
    // Prefer Main World fetch (`Origin: https://www.netacad.com`) to prevent CloudFront/WAF HTTP 403
    const bridgeRes = await fetchViaMainWorldBridge('FETCH_COMPONENTS_JSON_REQUEST', { url }, 4500);
    if (bridgeRes) {
      if (!bridgeRes.ok || !bridgeRes.data) {
        return false;
      }
      return await ingestComponentsPayload(bridgeRes.data, bridgeRes.url || url);
    }

    // Fallback when running outside Main World Bridge (e.g. unit test harness)
    if (typeof fetch !== 'function') return false;
    const res = await fetch(url);
    if (!res?.ok) {
      return false;
    }
    const rawJson = await res.json();
    return await ingestComponentsPayload(rawJson, url);
  } catch (e) {
    console.error(e);
    return false;
  }
};

export const setQuestionSections = async (retryCount = 0) => {
  const MAX_RETRIES = 10;
  let isAtLeaseOneSet = false;

  for (const component of components) {
    if (!component || !component._id || !Array.isArray(component._items) || component._items.length === 0) {
      continue;
    }

    const firstItem = component._items[0];
    if (!firstItem || typeof firstItem !== 'object') {
      continue;
    }

    const questionDiv =
      deepHtmlSearch(document, `.${CSS.escape(component._id)}`) ||
      deepHtmlSearch(document, `[modelid="${CSS.escape(component._id)}"]`);

    if (questionDiv) {
      isAtLeaseOneSet = true;
      let questionType = 'basic';

      if (firstItem.text && firstItem._options) {
        questionType = 'dropdownSelect';
      } else if (firstItem.question && firstItem.answer) {
        questionType = 'match';
      } else if (firstItem._graphic?.alt && firstItem._graphic?.src) {
        questionType = 'yesNo';
      } else if (firstItem.id && firstItem._options?.text) {
        questionType = 'openTextInput';
      } else if (firstItem.preText && firstItem.postText && firstItem._options?.[0]?.text) {
        questionType = 'fillBlanks';
      } else if (firstItem._options?.[0]?.text && typeof firstItem._options?.[0]?._isCorrect === 'boolean') {
        questionType = 'tableDropdown';
      }

      questions.push({
        questionDiv,
        id: component._id,
        answersLength: component._items.length,
        questionType,
        items: component._items,
        questionBody: component.body
      });
    }
  }

  if (!isAtLeaseOneSet) {
    if (retryCount >= MAX_RETRIES) return;
    await new Promise(resolve => setTimeout(resolve, 450));
    return await setQuestionSections(retryCount + 1);
  }
};

const findQuestionElement = (rootNode, preferredBody = '') => {
  const trimmedPreferred = (preferredBody || '').trim();
  if (trimmedPreferred) {
    const direct = deepHtmlFindByTextContent(rootNode, trimmedPreferred);
    if (direct) return direct;
    return (
      deepHtmlSearch(rootNode, '.mcq__body-inner, .matching__body-inner, .component__body-inner, .mcq__prompt, .question-text') ||
      null
    );
  }
  for (const component of components) {
    const bodyText = (component?.body || '').trim();
    if (!bodyText) continue;
    const questionElement = deepHtmlFindByTextContent(rootNode, bodyText);

    if (questionElement) {
      return questionElement;
    }
  }
  return null;
};

const findAnswerInputsBasic = (document, questionId, answersLength, inputs = []) => {
  for (let i = 0; i < answersLength; i++) {
    const input = deepHtmlSearch(document, `#${CSS.escape(questionId)}-${i}-input`);
    const label = deepHtmlSearch(document, `#${CSS.escape(questionId)}-${i}-label`);

    if (input) {
      inputs.push({ input, label });

      if (inputs.length === answersLength) {
        return inputs;
      }
    }
  }
};

const findAnswerInputsMatch = (document, answersLength, buttons = []) => {
  for (let i = 0; i < answersLength; i++) {
    const answerInputs = deepHtmlSearch(document, `[data-id="${i}"]`, false, 2);

    if (answerInputs) {
      buttons.push(answerInputs);

      if (buttons.length === answersLength) {
        return buttons;
      }
    }
  }
};

export const setQuestionElements = () => {
  questions.map(question => {
    const resolveFallbackAnchor = () =>
      question.questionDiv ||
      deepHtmlSearch(document, `[modelid="${CSS.escape(question.id)}"]`) ||
      null;

    if (question.questionType === 'basic') {
      question.questionElement = findQuestionElement(question.questionDiv, question.questionBody) || resolveFallbackAnchor();
      question.inputs = findAnswerInputsBasic(question.questionDiv, question.id, question.answersLength) || [];
    } else if (question.questionType === 'match') {
      question.questionElement = findQuestionElement(question.questionDiv, question.questionBody) || resolveFallbackAnchor();
      question.inputs = findAnswerInputsMatch(question.questionDiv, question.answersLength) || [];
    } else if (question.questionType === 'dropdownSelect') {
      setDropdownSelectQuestions(question);
      question.skip = true;
    } else if (question.questionType === 'yesNo') {
      // yes - no questions are dynamic - they use the same elements but changes attributes
      initYeNoQuestions(question);
      question.skip = true;
    } else if (question.questionType === 'openTextInput') {
      // buttons are static but questions are moving around
      setOpenTextInputQuestions(question);
      question.skip = true;
    } else if (question.questionType === 'fillBlanks') {
      setFillBlanksQuestions(question);
      question.skip = true;
    } else if (question.questionType === 'tableDropdown') {
      // when there is no description in the table down only mouseover works
      setTableDropdownQuestions(question);
      question.skip = true;
    }

    return question;
  });
};

const cleanHtmlText = (str = '') => String(str || '').replace(/<[^>]*>?/gm, ' ').replace(/\s+/g, ' ').trim();

function findDropdownOptionElement(dropdownRoot, optionIndex, optionText = '') {
  if (!dropdownRoot) return null;

  const byId =
    deepHtmlSearch(dropdownRoot, `#dropdown__item-index-${CSS.escape(String(optionIndex))}`) ||
    deepHtmlSearch(dropdownRoot, `[id^="dropdown__item-index-${CSS.escape(String(optionIndex))}"]`);
  if (byId) return byId;

  const byDataIdx =
    deepHtmlSearch(dropdownRoot, `.dropdown__item[data-index="${optionIndex}"] .dropdown__item-inner`) ||
    deepHtmlSearch(dropdownRoot, `.dropdown__item[data-index="${optionIndex}"] button`) ||
    deepHtmlSearch(dropdownRoot, `.dropdown__item[data-index="${optionIndex}"]`) ||
    deepHtmlSearch(dropdownRoot, `.dropdown__item[index="${optionIndex}"] .dropdown__item-inner`) ||
    deepHtmlSearch(dropdownRoot, `.dropdown__item[index="${optionIndex}"]`);
  if (byDataIdx) return byDataIdx;

  const normalizedTarget = cleanHtmlText(optionText).toLowerCase();
  const candidates = deepHtmlSearch(
    dropdownRoot,
    '[role="option"], .dropdown__item-inner, .dropdown__item button, li.dropdown__item, .dropdown__item',
    false,
    Infinity
  );
  if (Array.isArray(candidates) && candidates.length > 0) {
    if (normalizedTarget) {
      const exactMatch = candidates.find(el => {
        const txt = (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
        return txt === normalizedTarget;
      });
      if (exactMatch) return exactMatch;
    }

    const distinctOptions = candidates.filter(el => {
      const tag = el?.tagName?.toLowerCase();
      return tag === 'button' || el?.getAttribute?.('role') === 'option' || el?.classList?.contains('dropdown__item-inner');
    });
    if (distinctOptions[optionIndex]) {
      return distinctOptions[optionIndex];
    }
    if (candidates[optionIndex]) {
      return candidates[optionIndex];
    }
  }

  return normalizedTarget ? deepHtmlFindByTextContent(dropdownRoot, cleanHtmlText(optionText)) : null;
}

export async function selectDropdownAnswer(dropdownRoot, optionIndex, optionText = '', cachedOption = null) {
  if (!dropdownRoot) return false;
  const searchScope = dropdownRoot.shadowRoot || dropdownRoot;

  // 1. Native <select> element fallback
  const nativeSelect = deepHtmlSearch(searchScope, 'select');
  if (nativeSelect && nativeSelect.options) {
    const idx = Number(optionIndex);
    const normalizedTarget = cleanHtmlText(optionText).toLowerCase();
    let matchedIndex = -1;
    if (Number.isInteger(idx) && idx >= 0 && nativeSelect.options[idx]) {
      matchedIndex = idx;
    }
    if (matchedIndex === -1 && normalizedTarget) {
      for (let k = 0; k < nativeSelect.options.length; k++) {
        const optTxt = (nativeSelect.options[k].textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (optTxt === normalizedTarget) {
          matchedIndex = k;
          break;
        }
      }
    }
    if (matchedIndex >= 0) {
      nativeSelect.selectedIndex = matchedIndex;
      nativeSelect.value = nativeSelect.options[matchedIndex].value;
      nativeSelect.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      nativeSelect.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      return true;
    }
  }

  // 2. Adapt `<matching-dropdown-view>` / custom `.dropdown__btn` + option item
  const triggerBtn = deepHtmlSearch(
    searchScope,
    'button.dropdown__btn, .dropdown__btn, button.js-dropdown-btn, .js-dropdown-toggle, [role="combobox"], button[aria-haspopup], button[aria-expanded]'
  );

  if (triggerBtn) {
    const isOpen =
      triggerBtn.getAttribute?.('aria-expanded') === 'true' ||
      triggerBtn.classList?.contains('is-active') ||
      triggerBtn.classList?.contains('is-open');
    if (!isOpen) {
      triggerBtn.click();
      await new Promise(resolve => setTimeout(resolve, 45));
    }
  }

  let optionEl = (cachedOption && cachedOption.isConnected !== false) ? cachedOption : null;
  if (!optionEl) {
    optionEl = findDropdownOptionElement(searchScope, optionIndex, optionText);
  }
  if (!optionEl) return false;

  const clickableTarget =
    (optionEl.tagName?.toLowerCase() === 'button' || optionEl.getAttribute?.('role') === 'option')
      ? optionEl
      : (deepHtmlSearch(optionEl, 'button, .dropdown__item-inner, [role="option"]') || optionEl);

  if (typeof clickableTarget.click === 'function') {
    clickableTarget.click();
  } else {
    clickableTarget.dispatchEvent?.(
      new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window })
    );
  }

  return true;
}

const setDropdownSelectQuestions = question => {
  const allDropdownHosts = deepHtmlSearch(
    question.questionDiv,
    'matching-dropdown-view, dropdown-view, .matching__item',
    false,
    Infinity
  ) || [];

  question.items.forEach((item, i) => {
    let dropdownHost =
      deepHtmlSearch(question.questionDiv, `matching-dropdown-view[index="${i}"]`, false) ||
      deepHtmlSearch(question.questionDiv, `[index="${i}"]`, false) ||
      deepHtmlSearch(question.questionDiv, `matching-dropdown-view[data-index="${i}"]`, false) ||
      deepHtmlSearch(question.questionDiv, `dropdown-view[index="${i}"]`, false) ||
      allDropdownHosts[i] ||
      null;
    if (!dropdownHost) return;

    const searchRoot = dropdownHost.shadowRoot || dropdownHost;
    const cleanPrompt = cleanHtmlText(item.text || '');
    let questionElement = cleanPrompt ? deepHtmlFindByTextContent(searchRoot, cleanPrompt) : null;
    if (!questionElement) {
      questionElement = dropdownHost;
    }

    const correctIdx = Array.isArray(item._options)
      ? item._options.findIndex(opt => opt && opt._isCorrect)
      : -1;
    if (correctIdx === -1) return;

    const correctOption = item._options[correctIdx];
    const cleanOptionText = cleanHtmlText(correctOption?.text || '');
    const optionElement = findDropdownOptionElement(searchRoot, correctIdx, cleanOptionText);

    questions.push({
      questionDiv: dropdownHost,
      questionElement,
      dropdownHost,
      optionIndex: correctIdx,
      optionText: cleanOptionText,
      inputs: optionElement ? [optionElement] : [],
      questionType: question.questionType,
      parentId: question.id,
      __meowcadSelectAsync: () => selectDropdownAnswer(dropdownHost, correctIdx, cleanOptionText, optionElement)
    });
  });
};

const initYeNoQuestions = question => {
  if (processedYesNoContainers.has(question.questionDiv))
    return;
  processedYesNoContainers.add(question.questionDiv);

  const questionElement = deepHtmlSearch(question.questionDiv, `.img_question`);

  if (!questionElement)
    return;

  questionElement.parentElement?.addEventListener('meowcad-solve', e => {
    const questionElement = deepHtmlSearch(e.target, `.img_question`);

    for (const item of question.items) {
      if (questionElement.alt === item._graphic.alt) {
        if (item._shouldBeSelected) {
          const yesButton = deepHtmlSearch(question.questionDiv, `.user_selects_yes`);
          yesButton.click();
        } else {
          const noButton = deepHtmlSearch(question.questionDiv, `.user_selects_no`);
          noButton.click();
        }
      }
    }
  });

  const yesButton = deepHtmlSearch(question.questionDiv, `.user_selects_yes`);
  const noButton = deepHtmlSearch(question.questionDiv, `.user_selects_no`);

  yesButton?.addEventListener('mouseover', e => {
    if (e.ctrlKey) {
      const questionElement = deepHtmlSearch(question.questionDiv, `.img_question`);

      if (questionElement) {
        for (const item of question.items) {
          if (item._graphic.alt === questionElement.alt) {
            if (item._shouldBeSelected) {
              yesButton.click();
            }
            break;
          }
        }
      }
    }
  });

  noButton?.addEventListener('mouseover', e => {
    if (e.ctrlKey) {
      const questionElement = deepHtmlSearch(question.questionDiv, `.img_question`);

      if (questionElement) {
        for (const item of question.items) {
          if (item._graphic.alt === questionElement.alt) {
            if (!item._shouldBeSelected) {
              noButton.click();
            }
            break;
          }
        }
      }
    }
  });
};

const setOpenTextInputQuestions = question => {
  question.items.forEach((item, i) => {
    const questionElement = deepHtmlSearch(question.questionDiv, '#' + CSS.escape(`${question.id}-option-${i}`));
    const button = deepHtmlSearch(question.questionDiv, `.current-item-${i}`, true);

    if (questionElement && !processedOpenTextQuestions.has(questionElement)) {
      processedOpenTextQuestions.add(questionElement);

      questionElement.addEventListener('meowcad-solve', () => {
        setTimeout(() => {
          button.click();
          const currentQuestion = questionElement.textContent?.trim();
          const position = question.items.find(item => item._options.text.trim() === currentQuestion)?.position?.[0];

          if (position) {
            setTimeout(() => {
              const input = deepHtmlSearch(question.questionDiv, `[data-target="${position}"]`);
              if (input) {
                input?.click();
              } else {
                question.questionDiv.click();
              }
            }, 100);
          }
        }, 100);
      });
    }

    if (button && !processedOpenTextButtons.has(button)) {
      processedOpenTextButtons.add(button);

      button.addEventListener('click', () => {
        setTimeout(() => {
          const currentQuestion = questionElement?.textContent?.trim();
          const position = question.items.find(item => item._options.text.trim() === currentQuestion)?.position?.[0];

          if (position) {
            setTimeout(() => {
              const input = deepHtmlSearch(question.questionDiv, `[data-target="${position}"]`);

              if (input && !input.dataset.hoverListenerAdded) {
                input.dataset.hoverListenerAdded = 'true';

                input.addEventListener('mouseover', e => {
                  if (e.ctrlKey) {
                    input.click();
                  }
                });
              }
            }, 100);
          }
        }, 100);
      });
    }
  });
};

const setFillBlanksQuestions = question => {
  const questionDivs = [...deepHtmlSearch(question.questionDiv, '.fillblanks__item', true, question.answersLength)];

  questionDivs.forEach(questionDiv => {
    if (processedFillBlankDivs.has(questionDiv))
      return;
    processedFillBlankDivs.add(questionDiv);

    const textContent = questionDiv.textContent.trim();

    for (const item of question.items) {
      if (textContent.startsWith(removeTagsFromString(item.preText)) && textContent.endsWith(removeTagsFromString(item.postText))) {
        for (const option of item._options) {
          if (option._isCorrect) {
            const dropdownItems = [...deepHtmlSearch(questionDiv, '.dropdown__item', true, item._options.length)];

            for (const dropdownItem of dropdownItems) {
              if (processedFillBlankOptions.has(dropdownItem))
                break;
              processedFillBlankOptions.add(dropdownItem);

              if (dropdownItem.textContent.trim() === option.text.trim()) {
                questionDiv.addEventListener('meowcad-solve', (e) => {
                  if (!e.target.textContent?.trim())
                    return;
                  dropdownItem.click();
                });

                dropdownItem.addEventListener('mouseover', e => {
                  if (e.ctrlKey)
                    dropdownItem.click();
                });
                break;
              }
            }
            break;
          }
        }
        break;
      }
    }
  });
};

const setTableDropdownQuestions = question => {
  const sectionDivs = Array.from(deepHtmlSearch(question.questionDiv, 'tbody tr', true, question.answersLength));

  sectionDivs.forEach((section, i) => {
    if (processedTableRows.has(section))
      return;
    processedTableRows.add(section);

    const optionElements = Array.from(deepHtmlSearch(section, '[role="option"]', true, question.items[i]._options.length));
    const correctOption = question.items[i]._options.find(option => option._isCorrect);

    for (const optionElement of optionElements) {
      if (processedTableOptions.has(optionElement))
        break;
      processedTableOptions.add(optionElement);

      if (optionElement.textContent.trim() === correctOption.text.trim()) {
        section.addEventListener('meowcad-solve', () => {
          optionElement.click();
        });

        optionElement.addEventListener('mouseover', e => {
          if (e.ctrlKey) {
            optionElement.click();
          }
        });
        break;
      }
    }
  });
};

export const initClickListeners = () => {
  questions.forEach((question) => {
    if (question.skip)
      return;

    const targetEl =
      question.questionElement ||
      question.questionDiv ||
      (question.id ? deepHtmlSearch(document, `[modelid="${CSS.escape(question.id)}"]`) : null);
    if (!targetEl)
      return;

    if (!question.questionElement) {
      question.questionElement = targetEl;
    }

    if (processedQuestionElements.has(targetEl))
      return;
    processedQuestionElements.add(targetEl);

    targetEl.addEventListener('meowcad-solve', () => {
      if (question.questionType === 'basic') {
        const component = components.find(c => c._id === question.id);
        if (!component) return;

        // Phase 1: Uncheck everything that is CURRENTLY checked
        question.inputs.forEach(({ input, label }) => {
          if (input && input.checked && label) {
            label.click();
          }
        });

        // Phase 2: Check correct answers after a short delay to allow DOM to settle
        setTimeout(() => {
          question.inputs.forEach(({ input, label }, i) => {
            const item = component._items[i];
            const isCorrect = item?._shouldBeSelected || item?._isCorrect || (item?._options?.[0]?._isCorrect);

            if (isCorrect && label) {
              // Only click if it's not already checked (though we cleared them above)
              if (!input || !input.checked) {
                label.click();
              }
            }
          });
        }, 80);
      } else if (question.questionType === 'match') {
        question.inputs.forEach(input => {
          input[0].click();
          input[1].click();
        });
      } else if (question.questionType === 'dropdownSelect') {
        selectDropdownAnswer(
          question.dropdownHost || question.questionDiv,
          question.optionIndex,
          question.optionText,
          question.inputs?.[0] || null
        );
      }
    });
  });
};

const initHoverListeners = () => {
  questions.forEach((question) => {
    if (question.skip)
      return;

    const component = components.find(c => c._id === question.id);

    if (question.questionType === 'basic') {
      const component = components.find(c => c._id === question.id);
      if (!component) return;

      question.inputs.forEach(({ input, label }, i) => {
        if (!label || processedLabels.has(label)) return;
        processedLabels.add(label);

        label.addEventListener('mouseover', e => {
          if (e.ctrlKey) {
            const item = component._items[i];
            const isCorrect = item?._shouldBeSelected || item?._isCorrect || (item?._options?.[0]?._isCorrect);

            if (isCorrect) {
              if (input && !input.checked) label.click();
            } else {
              if (input && input.checked) label.click();
            }
          }
        });
      });
    } else if (question.questionType === 'match') {
      question.inputs.forEach(input => {
        if (!input[0] || processedMatchPairs.has(input[0]))
          return;
        processedMatchPairs.add(input[0]);

        input[0].addEventListener('mouseover', e => {
          if (e.ctrlKey) {
            input[0].click();
            input[1].click();
          }
        });
      });
    } else if (question.questionType === 'dropdownSelect') {
      const optionEl = question.inputs[0];

      if (!optionEl || processedDropdownOptions.has(optionEl))
        return;
      processedDropdownOptions.add(optionEl);

      optionEl.addEventListener('mouseover', e => {
        if (e.ctrlKey) {
          optionEl.click();
        }
      });
    }
  });
};

const removeTagsFromString = string => string.replace(/<[^>]*>?/gm, '').trim();

const setIsReady = () => {
  for (const component of components) {
    const questionDiv =
      deepHtmlSearch(document, `.${CSS.escape(component._id)}`) ||
      deepHtmlSearch(document, `[modelid="${CSS.escape(component._id)}"]`);

    if (questionDiv)
      return true;
  }

  return false;
};

const main = async () => {
  questions = [];
  window.netacadNativeQuestions = questions;
  await setQuestionSections();
  setQuestionElements();
  initClickListeners();
  initHoverListeners();
  if (updateUIFilter) updateUIFilter(questions);
};

const suspendMain = () => {
  if (isSuspendRunning) return;

  isSuspendRunning = true;

  const checking = async () => {
    if (setIsReady()) {
      clearInterval(interval);
      main().finally(() => {
        isSuspendRunning = false;
      });
    }
  };

  const interval = setInterval(checking, 450);
};

if (typeof window !== 'undefined') {
  setInterval(() => {
    if (document.hidden || isOuterLmsShellFrame() || components.length === 0) {
      return;
    }

    if (isSuspendRunning)
      return;

    const foundIds = new Set();
    try {
      const allSelectors = components
        .filter(c => c && c._id)
        .map(c => `.${CSS.escape(c._id)}, [modelid="${CSS.escape(c._id)}"]`)
        .join(', ');
      if (allSelectors) {
        const matches = deepHtmlSearch(document, allSelectors, false, Infinity);
        if (Array.isArray(matches)) {
          for (const el of matches) {
            if (!el) continue;
            const modelAttr = el.getAttribute?.('modelid');
            if (modelAttr && components.some(c => c._id === modelAttr)) {
              foundIds.add(modelAttr);
            }
            for (const c of components) {
              if (c?._id && el.classList?.contains(c._id)) {
                foundIds.add(c._id);
              }
            }
          }
        }
      }
    } catch (e) {
      console.error("Polling error:", e);
    }

    const processedQuestions = questions.filter(q => !q.parentId);
    const processedIds = new Set(processedQuestions.map(q => q.id));
    const hasDisconnected = processedQuestions.some(q => q.questionDiv && !q.questionDiv.isConnected);
    const idsDiffer =
      foundIds.size !== processedIds.size ||
      Array.from(foundIds).some(id => !processedIds.has(id));

    if (idsDiffer || hasDisconnected) {
      suspendMain();
    }
  }, 1600);
}