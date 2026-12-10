const browser = chrome;
import { deepHtmlSearch, deepHtmlFindByTextContent } from "./domHelper.js";
import "./visual-extractor.js";

let isSuspendRunning = false;
const components = [];
const componentMeta = new Map();
let questions = [];
window.netacadNativeQuestions = questions;
window.netacadComponents = components;
window.netacadComponentMeta = componentMeta;
window.__meowcadComponentsLoading = false;
const componentUrls = [];
let updateUIFilter = null;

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

const handleComponentsUrl = async (url) => {
  if (!url || typeof url !== 'string' || componentUrls.includes(url)) return false;
  componentUrls.push(url);
  window.__meowcadComponentsLoading = true;
  try {
    const loaded = await setComponents(url);
    if (loaded) {
      suspendMain();
    } else {
      // Allow retry if fetch returned non-OK (e.g. before language resolved)
      const idx = componentUrls.indexOf(url);
      if (idx !== -1) componentUrls.splice(idx, 1);
    }
    return loaded;
  } finally {
    window.__meowcadComponentsLoading = false;
  }
};

/**
 * Deterministically reconstructs the Adapt `components.json` URL from the iframe hash & active language
 * (`sgpulse.js` pattern: `<base>courses/<courseUuid>/<moduleUuid>/<lang>/components.json`),
 * eliminating dependence on `chrome.webRequest` (immune to HTTP/memory cache & pre-opened tabs).
 */
export async function resolveDeterministicComponentsUrl({
  href = window.location?.href || '',
  hash = window.location?.hash || '',
  search = window.location?.search || '',
  htmlLang = document?.documentElement?.getAttribute?.('lang') || '',
  fetchImpl = typeof fetch === 'function' ? fetch : null
} = {}) {
  if (!href || !hash) return null;

  const isAuthoringFrame =
    /\/authoring-resources\//i.test(href) || /^#\/courses\//i.test(hash);
  if (!isAuthoringFrame) return null;

  const rawHashPath = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!rawHashPath || !rawHashPath.includes('courses/')) return null;

  let parts = rawHashPath.split('/').filter(Boolean);
  const idIdx = parts.indexOf('id');
  if (idIdx > 0) {
    parts = parts.slice(0, idIdx);
  }
  if (parts.length < 3 || parts[0].toLowerCase() !== 'courses') {
    return null;
  }

  let baseDirUrl;
  let courseBaseUrl;
  try {
    baseDirUrl = new URL('./', href);
    courseBaseUrl = new URL(`${parts.join('/')}/`, baseDirUrl);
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
  try {
    const url = await resolveDeterministicComponentsUrl();
    if (!url) return;
    const loaded = await handleComponentsUrl(url);
    if (!loaded && typeof fetch === 'function') {
      // Fallback: if chosen lang returned 404, consult config.json for _defaultLanguage
      const fallbackUrl = await resolveDeterministicComponentsUrl({ htmlLang: '', search: '' });
      if (fallbackUrl && fallbackUrl !== url) {
        await handleComponentsUrl(fallbackUrl);
      }
    }
  } catch (e) { }
};

browser.runtime.onMessage.addListener((request, _sender, sendResponse) => {
  if (request?.componentsUrl && typeof request.componentsUrl === 'string') {
    sendResponse?.({ ok: true });
    handleComponentsUrl(request.componentsUrl);
  }
});

// 1. Deterministic load immediately on boot + on SPA hashchange inside `/authoring-resources/`
if (typeof window !== 'undefined') {
  lastDeterministicHash = window.location?.hash || '';
  tryLoadDeterministicComponents();

  window.addEventListener('hashchange', () => {
    const currentHash = window.location?.hash || '';
    if (currentHash && currentHash !== lastDeterministicHash) {
      lastDeterministicHash = currentHash;
      tryLoadDeterministicComponents();
    }
  });
}

// 2. Fallback: proactively pull last cached componentsUrl from background.js
if (browser?.runtime?.id) {
  try {
    browser.runtime.sendMessage(
      { type: 'GET_LAST_COMPONENTS_URL', action: 'GET_LAST_COMPONENTS_URL' },
      (res) => {
        if (browser.runtime?.lastError) return;
        if (res?.componentsUrl) {
          handleComponentsUrl(res.componentsUrl);
        }
      }
    );
  } catch (e) { }
}

const setComponents = async url => {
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

    // Expose raw metadata for ALL components (not only quiz `_items`) for Auto-Walker
    if (Array.isArray(rawJson)) {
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
    }

    let json = (Array.isArray(rawJson) ? rawJson : [])
      .filter(component => component && Array.isArray(component._items) && component._items.length > 0)
      .filter(component => !components.map(c => c._id).includes(component._id))
      .map(component => {
        component.body = getTextContentOfText(component.body || '');
        return component;
      });

    // Clear old components that are no longer in the DOM before adding new ones
    // This prevents the array from growing indefinitely across page navigations
    const activeIds = new Set();
    for (const c of components) {
      if (deepHtmlSearch(document, `.${CSS.escape(c._id)}`)) {
        activeIds.add(c._id);
      }
    }
    const activeComponents = components.filter(c => activeIds.has(c._id));
    components.length = 0;
    components.push(...activeComponents, ...json);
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

    const questionDiv = deepHtmlSearch(document, `.${CSS.escape(component._id)}`);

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

const findQuestionElement = document => {
  for (const component of components) {
    const questionElement = deepHtmlFindByTextContent(document, component.body);

    if (questionElement) {
      return questionElement;
    }
  }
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
      question.questionElement = findQuestionElement(question.questionDiv) || resolveFallbackAnchor();
      question.inputs = findAnswerInputsBasic(question.questionDiv, question.id, question.answersLength) || [];
    } else if (question.questionType === 'match') {
      question.questionElement = findQuestionElement(question.questionDiv) || resolveFallbackAnchor();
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
    const questionDiv = deepHtmlSearch(document, `.${CSS.escape(component._id)}`);

    if (questionDiv)
      return true;
  }

  return false;
};

const main = async () => {
  questions = [];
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

if (window) {
  setInterval(() => {
    if (components.length === 0) {
      return;
    }

    if (isSuspendRunning)
      return;

    let visibleContainers = 0;
    try {
      const allSelectors = components.map(c => `.${CSS.escape(c._id)}`).join(', ');
      const shadowHostsSelector = 'app-root, page-view, article-view, block-view, mcq-view, matching-dropdown-view, object-matching-view, association-view, ordering-view, matching-view, fill-in-the-blank-view, heading-view, base-view, mcq-item-view, true-false-view, true-false-question-view, generic-activity-view, activity-view, text-view, html-view, container-view, question-view, lib-assessment-player, assessment-player, assessment-view';
      const hosts = [document, ...Array.from(document.querySelectorAll(shadowHostsSelector))];
      const foundIds = new Set();

      for (const host of hosts) {
        const root = host.shadowRoot || host;
        if (root && root.querySelectorAll) {
          const matches = root.querySelectorAll(allSelectors);
          matches.forEach(el => {
            components.forEach(c => {
              if (el.classList.contains(c._id)) foundIds.add(c._id);
            });
          });
        }
      }
      visibleContainers = foundIds.size;
    } catch (e) {
      console.error("Polling error:", e);
    }

    const processedCount = questions.filter(q => !q.parentId).length;

    if (visibleContainers !== processedCount) {
      suspendMain();
    }
  }, 450);
}