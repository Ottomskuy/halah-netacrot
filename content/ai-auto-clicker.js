import { deepHtmlSearch, getRoot } from "./domHelper.js";

const OPTION_CONTAINER_SELECTOR = '.mcq__item, .js-mcq-item, mcq-item-view, [role="checkbox"], [role="radio"]';
const OPTION_LABEL_SELECTOR = 'label.mcq__item-label, label.js-item-label, .mcq__item-label, .js-item-label, label';
const OPTION_INPUT_SELECTOR = 'input.mcq__item-input, input[type="radio"], input[type="checkbox"]';

/**
 * Walks up from an element across ShadowRoot host boundaries to find the closest matching container.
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

/**
 * Resolves the underlying <input> (if any) and best clickable target element
 * for a given NetAcad Adapt BEM option reference inside Light DOM or Shadow DOM.
 */
function resolveClickableOption(optionRef) {
  if (!optionRef) return { inputEl: null, clickTarget: null, containerEl: null };

  // Native content.js format: { input, label }
  if (typeof optionRef === 'object' && !(optionRef instanceof Element)) {
    const inputEl = optionRef.input || null;
    const clickTarget = optionRef.label || optionRef.input || null;
    const containerEl =
      closestAcrossShadow(clickTarget, OPTION_CONTAINER_SELECTOR) ||
      clickTarget?.parentElement ||
      null;
    return { inputEl, clickTarget, containerEl };
  }

  if (!(optionRef instanceof Element)) {
    return { inputEl: null, clickTarget: null, containerEl: null };
  }

  const root = optionRef.getRootNode ? optionRef.getRootNode() : document;
  const tagName = optionRef.tagName.toLowerCase();

  // Case 1: Direct <input> element
  if (tagName === 'input') {
    let labelEl = null;
    if (optionRef.id && root) {
      labelEl =
        root.querySelector?.(`label[for="${CSS.escape(optionRef.id)}"]`) ||
        deepHtmlSearch(root, `label[for="${CSS.escape(optionRef.id)}"]`);
    }
    const containerEl =
      closestAcrossShadow(optionRef, OPTION_CONTAINER_SELECTOR) || optionRef.parentElement;
    if (!labelEl && containerEl) {
      labelEl = deepHtmlSearch(containerEl, OPTION_LABEL_SELECTOR);
    }
    return {
      inputEl: optionRef,
      clickTarget: labelEl || optionRef,
      containerEl
    };
  }

  // Case 2: Option wrapper itself (.mcq__item / mcq-item-view)
  if (optionRef.matches?.(OPTION_CONTAINER_SELECTOR) && tagName !== 'label') {
    const itemRoot = getRoot(optionRef);
    const labelEl =
      itemRoot?.querySelector?.(OPTION_LABEL_SELECTOR) ||
      deepHtmlSearch(optionRef, OPTION_LABEL_SELECTOR);
    let inputEl =
      itemRoot?.querySelector?.(OPTION_INPUT_SELECTOR) ||
      deepHtmlSearch(optionRef, OPTION_INPUT_SELECTOR);

    if (!inputEl && labelEl?.getAttribute?.('for')) {
      const forId = labelEl.getAttribute('for');
      const labelRoot = labelEl.getRootNode ? labelEl.getRootNode() : root;
      inputEl =
        (typeof labelRoot?.getElementById === 'function' ? labelRoot.getElementById(forId) : null) ||
        deepHtmlSearch(labelRoot || document, `#${CSS.escape(forId)}`);
    }

    return {
      inputEl,
      clickTarget: labelEl || inputEl || optionRef,
      containerEl: optionRef
    };
  }

  // Case 3: Element inside or representing a <label> (.mcq__item-text-inner, .js-item-label, <label>)
  const labelEl =
    tagName === 'label' || optionRef.matches?.('.mcq__item-label, .js-item-label')
      ? optionRef
      : closestAcrossShadow(optionRef, OPTION_LABEL_SELECTOR);

  const containerEl =
    closestAcrossShadow(optionRef, OPTION_CONTAINER_SELECTOR) ||
    labelEl?.parentElement ||
    optionRef.parentElement ||
    optionRef;

  let inputEl = null;

  // 1. Check label's `for` attribute in the same shadow/document root (and host root if shadowed)
  const forId = labelEl?.getAttribute?.('for');
  if (forId) {
    const labelRoot = labelEl.getRootNode ? labelEl.getRootNode() : root;
    inputEl =
      (typeof labelRoot?.getElementById === 'function' ? labelRoot.getElementById(forId) : null) ||
      labelRoot?.querySelector?.(`#${CSS.escape(forId)}`) ||
      deepHtmlSearch(labelRoot, `#${CSS.escape(forId)}`);

    if (!inputEl && labelRoot?.host) {
      const hostRoot = labelRoot.host.getRootNode ? labelRoot.host.getRootNode() : document;
      inputEl =
        (typeof hostRoot?.getElementById === 'function' ? hostRoot.getElementById(forId) : null) ||
        deepHtmlSearch(hostRoot, `#${CSS.escape(forId)}`);
    }
  }

  // 2. Check inside label or option wrapper (handles both Light DOM & Shadow DOM)
  if (!inputEl && labelEl) {
    inputEl =
      labelEl.querySelector?.(OPTION_INPUT_SELECTOR) ||
      deepHtmlSearch(labelEl, OPTION_INPUT_SELECTOR);
  }
  if (!inputEl && containerEl) {
    const containerRoot = getRoot(containerEl);
    inputEl =
      containerRoot?.querySelector?.(OPTION_INPUT_SELECTOR) ||
      deepHtmlSearch(containerEl, OPTION_INPUT_SELECTOR);
  }

  // 3. Fallback: check previous/next sibling of label
  if (!inputEl && labelEl?.previousElementSibling?.tagName?.toLowerCase() === 'input') {
    inputEl = labelEl.previousElementSibling;
  }
  if (!inputEl && labelEl?.nextElementSibling?.tagName?.toLowerCase() === 'input') {
    inputEl = labelEl.nextElementSibling;
  }

  const clickTarget = labelEl || inputEl || optionRef;
  return { inputEl, clickTarget, containerEl };
}

/**
 * Checks whether an option is already selected so we don't accidentally uncheck a checkbox.
 */
function isOptionSelected(inputEl, clickTarget, containerEl) {
  if (inputEl && typeof inputEl.checked === 'boolean' && inputEl.checked) {
    return true;
  }

  const candidates = [inputEl, clickTarget, containerEl].filter(Boolean);
  for (const el of candidates) {
    if (
      el.getAttribute?.('aria-checked') === 'true' ||
      el.getAttribute?.('aria-selected') === 'true' ||
      el.getAttribute?.('aria-pressed') === 'true'
    ) {
      return true;
    }
    if (el.classList?.contains('is-selected')) {
      return true;
    }
  }

  return false;
}

/**
 * Triggers click on a target option element, with Web Components / Angular / Adapt event fallback.
 */
function triggerOptionClick(inputEl, clickTarget, containerEl) {
  if (!clickTarget) return false;

  if (isOptionSelected(inputEl, clickTarget, containerEl)) {
    return true;
  }

  // Primary click (mirrors native user click & Adapt BEM label click)
  clickTarget.click();

  if (inputEl) {
    // Verify if input state changed; if not, dispatch composed events for Shadow DOM / Angular
    if (!inputEl.checked) {
      clickTarget.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window })
      );
    }

    if (!inputEl.checked && clickTarget !== inputEl) {
      inputEl.click();
    }

    if (!inputEl.checked) {
      inputEl.checked = true;
      inputEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      inputEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
    }
  } else if (!isOptionSelected(null, clickTarget, containerEl)) {
    // Pure ARIA / custom Web Component without native <input>
    clickTarget.dispatchEvent(
      new MouseEvent('click', { bubbles: true, cancelable: true, composed: true, view: window })
    );
  }

  return true;
}

/**
 * Parses matching pairs such as "A => B" or "A -> B" from AI `letter-only` output.
 * Returns array of `{ leftIndex, rightIndex }`.
 */
export function parseMatchingPairs(aiResponseText) {
  if (!aiResponseText || typeof aiResponseText !== 'string') return [];
  const pairs = [];
  const seenLeft = new Set();
  const regex = /\b([A-Z])\s*(?:=>|->)\s*([A-Z])\b/g;
  let m;
  while ((m = regex.exec(aiResponseText)) !== null) {
    const leftIndex = m[1].charCodeAt(0) - 65;
    const rightIndex = m[2].charCodeAt(0) - 65;
    if (leftIndex >= 0 && rightIndex >= 0 && !seenLeft.has(leftIndex)) {
      seenLeft.add(leftIndex);
      pairs.push({ leftIndex, rightIndex });
    }
  }
  return pairs;
}

/**
 * Parses standalone uppercase answer letters (A–Z) from AI `letter-only` output,
 * guarding against capturing pronoun "I" inside verbose prose.
 */
export function parseAnswerLetters(aiResponseText, maxOptions = 26) {
  if (!aiResponseText || typeof aiResponseText !== 'string') return [];
  if (/(=>|->)/.test(aiResponseText)) return [];

  const matches = [];
  const lines = aiResponseText.split(/[\r\n,;]+/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Exact standalone or list-prefixed letter (e.g. "A", "(A)", "A.", "A)")
    const prefixMatch = line.match(/^\(?([A-Z])\)?(?:[.):]|$)/);
    if (prefixMatch) {
      matches.push(prefixMatch[1]);
      continue;
    }

    // Fallback: standalone uppercase tokens inside short response lines
    if (line.length <= 24) {
      const tokens = line.match(/\b([A-Z])\b/g);
      if (tokens) {
        for (const t of tokens) matches.push(t);
      }
    }
  }

  return [...new Set(matches)]
    .map(letter => letter.charCodeAt(0) - 65)
    .filter(idx => idx >= 0 && idx < maxOptions);
}

/**
 * Auto-clicks matching pairs (`A => B`) across Adapt matching/dropdown widgets
 * (`matching-view`, `matching-dropdown-view`, `object-matching-view`, `table-dropdown-view`, etc.)
 * in Light DOM and Shadow DOM.
 */
export async function autoClickMatchingPairs(pairs, contextEl) {
  if (!Array.isArray(pairs) || pairs.length === 0 || !contextEl) return false;

  let clickedCount = 0;

  // 1. Dropdown-based matching: matching-dropdown-view / fillblanks__item / tbody tr
  const dropdownRows = deepHtmlSearch(
    contextEl,
    'matching-dropdown-view, .fillblanks__item, tbody tr',
    false,
    Infinity
  );

  if (Array.isArray(dropdownRows) && dropdownRows.length > 0) {
    for (const { leftIndex, rightIndex } of pairs) {
      const row = dropdownRows[leftIndex];
      if (!row) continue;

      const toggleBtn = deepHtmlSearch(row, '.dropdown__btn, button[aria-haspopup], button.dropdown-toggle');
      if (toggleBtn && typeof toggleBtn.click === 'function') {
        toggleBtn.click();
        await new Promise(resolve => setTimeout(resolve, 60));
      }

      let targetOpt = deepHtmlSearch(row, `#dropdown__item-index-${rightIndex}`);
      if (!targetOpt) {
        const allOpts = deepHtmlSearch(
          row,
          '[role="option"], .dropdown__item, .dropdown__item-inner',
          false,
          Infinity
        );
        if (Array.isArray(allOpts) && allOpts[rightIndex]) {
          targetOpt = allOpts[rightIndex];
        }
      }

      if (targetOpt) {
        if (typeof targetOpt.click === 'function') targetOpt.click();
        else targetOpt.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
        clickedCount++;
        await new Promise(resolve => setTimeout(resolve, 70));
      }
    }
    if (clickedCount > 0) return true;
  }

  // 2. Object-matching / association drag-or-click slots
  const categoryItems = deepHtmlSearch(
    contextEl,
    '.objectMatching-category-item, .association__category-item, [data-category-index]',
    false,
    Infinity
  );
  const optionItems = deepHtmlSearch(
    contextEl,
    '.objectMatching-option-item, .association__option-item, [data-option-index]',
    false,
    Infinity
  );

  if (Array.isArray(categoryItems) && categoryItems.length > 0 && Array.isArray(optionItems) && optionItems.length > 0) {
    for (const { leftIndex, rightIndex } of pairs) {
      const catEl = categoryItems[leftIndex];
      const optEl = optionItems[rightIndex];
      if (!catEl || !optEl) continue;

      const catBtn = deepHtmlSearch(catEl, 'button, [role="button"], .category-item-btn') || catEl;
      const optBtn = deepHtmlSearch(optEl, 'button, [role="button"], .option-item-btn') || optEl;

      optBtn.click?.();
      await new Promise(resolve => setTimeout(resolve, 60));
      catBtn.click?.();
      clickedCount++;
      await new Promise(resolve => setTimeout(resolve, 70));
    }
    return clickedCount > 0;
  }

  return false;
}

/**
 * Parses AI `letter-only` responses (both MCQ letters and `A => B` matching pairs)
 * and clicks the corresponding options / dropdowns / matching pairs.
 */
export async function autoClickAiAnswer(aiResponseText, optionElements, contextContainer = null) {
  if (!aiResponseText || typeof aiResponseText !== 'string') return false;

  // Handle matching & dropdown pairs (`A => B` / `A -> B`)
  if (/(=>|->)/.test(aiResponseText)) {
    const pairs = parseMatchingPairs(aiResponseText);
    if (pairs.length > 0 && contextContainer) {
      return await autoClickMatchingPairs(pairs, contextContainer);
    }
    return false;
  }

  if (!Array.isArray(optionElements) || optionElements.length === 0) return false;

  const targetIndices = parseAnswerLetters(aiResponseText, optionElements.length);
  if (targetIndices.length === 0) return false;

  let clickedAny = false;
  for (let order = 0; order < targetIndices.length; order++) {
    if (order > 0) {
      await new Promise(resolve => setTimeout(resolve, 60));
    }

    const idx = targetIndices[order];
    const { inputEl, clickTarget, containerEl } = resolveClickableOption(optionElements[idx]);
    if (triggerOptionClick(inputEl, clickTarget, containerEl)) {
      clickedAny = true;
    }
  }

  if (clickedAny) {
    await new Promise(resolve => setTimeout(resolve, 60));
  }

  return clickedAny;
}
