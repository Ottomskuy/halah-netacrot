const browser = chrome;
import { deepHtmlSearch, deepHtmlFindByTextContent } from "./domHelper.js";
import "./visual-extractor.js";

let isSuspendRunning = false;
const components = [];
const componentSourceUrls = new Map(); // component._id -> normalized sourceUrl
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

/**
 * Returns true when running inside the outer React LMS Shell (`/launch`)
 * rather than an Adapt / SocialGoodPulse player frame.
 * The outer shell must NOT claim `componentsUrl` delivery or fetch `components.json`.
 */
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

/**
 * Extracts the Adapt course base path prefix (matching `sgpulse.js` `this.params`)
 * from a hash like `#/courses/<c>/<m>/id/<id>`, `#/courses/content/<name>/`, `#/id/<id>`, etc.
 */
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

/**
 * Checks whether a cached `componentsUrl` from `background.js` is compatible with
 * the current frame's Adapt course/module path so a stale URL from a previously visited
 * module cannot overwrite an Exam's `components.json`.
 */
export function isComponentsUrlCompatibleWithFrame(url, {
  href = typeof window !== 'undefined' ? (window.location?.href || '') : '',
  hash = typeof window !== 'undefined' ? (window.location?.hash || '') : ''
} = {}) {
  if (!url || typeof url !== 'string') return false;
  const prefix = extractAdaptHashPrefix(hash);
  if (!prefix) return true; // Cannot determine course prefix from hash -> allow fallback URL

  try {
    const baseDirUrl = new URL('./', href);
    const expectedBase = new URL(prefix, baseDirUrl).href;
    const normalizedCandidate = new URL(url, href).href;
    return normalizedCandidate.startsWith(expectedBase);
  } catch (e) {
    return true;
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

export const handleComponentsUrl = async (url, { source = 'unknown' } = {}) => {
  if (isOuterLmsShellFrame()) return false;
  const normalized = normalizeUrl(url);
  if (!normalized || componentUrls.includes(normalized)) return false;

  // Guard: never let a stale cached URL from a previous module overwrite the active module/exam
  if (source === 'last-cached' && !isComponentsUrlCompatibleWithFrame(normalized)) {
    return false;
  }

  componentUrls.push(normalized);
  activeComponentLoads++;
  window.__meowcadComponentsLoading = true;
  try {
    const loaded = await setComponents(normalized, { source });
    if (loaded) {
      suspendMain();
    } else {
      // Allow retry if fetch returned non-OK (e.g. 404 from guessed deterministic path or transient error)
      const idx = componentUrls.indexOf(normalized);
      if (idx !== -1) componentUrls.splice(idx, 1);
    }
    return loaded;
  } finally {
    activeComponentLoads = Math.max(0, activeComponentLoads - 1);
    window.__meowcadComponentsLoading = activeComponentLoads > 0;
  }
};

/**
 * Deterministically reconstructs the Adapt `components.json` URL from the iframe hash & active language
 * using `sgpulse.js`'s exact `params` algorithm (`<base><hashPrefix><lang>/components.json`),
 * supporting both standard Modules (`#/courses/<c>/<m>/id/<id>`) and Exam / standalone layouts
 * (`#/courses/content/<name>/`, `#/id/<id>`, `/authoring-resources/...`, etc.).
 * Returns `null` cleanly if not in an Adapt frame; never blocks `webRequest` fallback on 404.
 */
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

  // Priority:
  // 1. `<html lang>` when sgpulse has populated a full locale (e.g. "en-US", "id-ID")
  // 2. `?lang=` query parameter on iframe URL
  // 3. `config.json` (`_activeLanguage || _defaultLanguage`)
  // 4. Non-placeholder `<html lang>` or fallback `'en-US'`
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
    // Note: static `authoring-resources/index.html` ships with placeholder `<html lang="en">`
    // before sgpulse overwrites it to `en-US` / `id-ID`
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
      // Fallback: if chosen lang returned 404, consult config.json for _defaultLanguage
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

// 1. Deterministic load immediately on boot + on SPA hashchange inside Adapt frames
// 2. Pull last cached componentsUrl from background.js ONLY after deterministic attempt
//    (and filtered by course prefix) so stale URLs never race or wipe Exam components.
if (typeof window !== 'undefined' && !isOuterLmsShellFrame()) {
  lastDeterministicHash = window.location?.hash || '';
  tryLoadDeterministicComponents().then((loaded) => {
    if (!loaded) {
      pullLastCachedComponentsUrl();
    }
  });

  window.addEventListener('hashchange', () => {
    const currentHash = window.location?.hash || '';
    if (currentHash && currentHash !== lastDeterministicHash) {
      lastDeterministicHash = currentHash;
      tryLoadDeterministicComponents().then((loaded) => {
        if (!loaded) {
          pullLastCachedComponentsUrl();
        }
      });
    }
  });
}

const setComponents = async (url, { source = 'unknown' } = {}) => {
  const getTextContentOfText = htmlString => {
    const parser = new DOMParser();
    const doc = parser.parseFromString(htmlString, 'text/html');
    return doc.body.textContent;
  };

  try {
    const res = await fetch(url);

    if (!res.ok)
      return false;

    let rawJson = await res.json();
    if (!Array.isArray(rawJson))
      return false;

    // Expose raw metadata for ALL components (not only quiz `_items`) for Auto-Walker
    for (const raw of rawJson) {
      if (!raw || !raw._id) continue;
      componentMeta.set(raw._id, {
        _id: raw._id,
        _parentId: raw._parentId || null,
        _component: raw._component || null,
        _setCompletionOn: raw._setCompletionOn || null,
        _pageLevelProgress: raw._pageLevelProgress ? { ...raw._pageLevelProgress } : null,
        _isOptional: !!raw._isOptional
      });
    }

    const incoming = rawJson
      .filter(component => component && component._id && Array.isArray(component._items) && component._items.length > 0)
      .map(component => ({
        ...component,
        body: getTextContentOfText(component.body || '')
      }));

    // Non-destructive merge:
    // - Never wipe already-loaded Exam components simply because questions aren't mounted yet
    //   (e.g. still on Start Screen or carousel slides 2..50).
    // - Evict components from a DIFFERENT older URL only when this fetch supplies new items
    //   AND those older components are not currently mounted in the DOM.
    const incomingIds = new Set(incoming.map(c => c._id));
    const keptExisting = components.filter(c => {
      if (incomingIds.has(c._id)) return false; // Will be refreshed by `incoming`
      const prevUrl = componentSourceUrls.get(c._id);
      if (prevUrl === url) return true;
      if (incoming.length === 0) return true; // Never wipe existing questions on an empty-quiz module fetch
      // Keep components from another URL if still mounted in DOM
      return !!(
        deepHtmlSearch(document, `.${CSS.escape(c._id)}`) ||
        deepHtmlSearch(document, `[modelid="${CSS.escape(c._id)}"]`)
      );
    });

    for (const c of incoming) {
      componentSourceUrls.set(c._id, url);
    }

    components.length = 0;
    components.push(...keptExisting, ...incoming);
    return true;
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

const setDropdownSelectQuestions = question => {
  question.items.forEach((item, i) => {
    let questionDiv = deepHtmlSearch(question.questionDiv, `matching-dropdown-view[index="${i}"]`, true);
    if (!questionDiv) {
      questionDiv = deepHtmlSearch(question.questionDiv, `[index="${i}"]`, true);
    }
    if (!questionDiv) return;

    let questionElement = deepHtmlFindByTextContent(questionDiv, item.text.trim());
    if (!questionElement) {
      questionElement = questionDiv;
    }

    for (const [index, option] of item._options.entries()) {
      if (option._isCorrect) {
        let optionElement = deepHtmlSearch(questionDiv, `#dropdown__item-index-${index}`, true);
        if (!optionElement) {
          optionElement = deepHtmlFindByTextContent(questionDiv, option.text.trim());
        }

        questions.push({
          questionDiv,
          questionElement,
          inputs: [optionElement],
          questionType: question.questionType,
          parentId: question.id
        });
        return;
      }
    }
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
        question.inputs[0]?.click();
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
    if (isOuterLmsShellFrame() || components.length === 0) {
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
  }, 450);
}