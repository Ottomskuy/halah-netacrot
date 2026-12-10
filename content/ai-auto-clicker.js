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
 * Extracts target answer letters (A–Z) from an AI response while resisting false positives
 * like the English pronoun "I" in slightly verbose outputs.
 *
 * Supports: "A", "A\nC", "A, C", "(A)", "(B), (D)", "A. Option text", "**B**",
 * "The answer is B", "Answers: A and C".
 * Safely skips matching pair responses ("A => B" or "A -> B").
 */
export function parseAnswerLetters(aiResponseText, maxOptions = 26) {
  if (!aiResponseText || typeof aiResponseText !== 'string') return [];

  // Skip matching pair syntax (e.g. "A => B" or "A -> B")
  if (/(=>|->)/.test(aiResponseText)) return [];

  // Strip common markdown emphasis around letters (e.g. **A**, `B`, __C__)
  const cleaned = aiResponseText.replace(/[*_`~]/g, '').trim();
  if (!cleaned) return [];

  const filterValid = (letters) => {
    const unique = [];
    const seen = new Set();
    for (const raw of letters) {
      const upper = raw.toUpperCase();
      const idx = upper.charCodeAt(0) - 65;
      if (idx >= 0 && idx < maxOptions && !seen.has(upper)) {
        seen.add(upper);
        unique.push(upper);
      }
    }
    return unique;
  };

  const lines = cleaned.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

  // 1. Pure letter lines or letter lists: "A", "(A)", "A.", "A, C", "- A", "(A), (C)", "A and C"
  const pureListLetters = [];
  const pureLineRegex = /^[\-•*\s()[\]]*([A-Z])(?:(?:\s*[,;&/]\s*|\s+(?:and|dan)\s+)[\s()[\]]*([A-Z]))*[\s.)\]]*$/;
  let allLinesPure = lines.length > 0;
  for (const line of lines) {
    if (pureLineRegex.test(line)) {
      const found = line.match(/\b[A-Z]\b/g) || [];
      pureListLetters.push(...found);
    } else {
      allLinesPure = false;
    }
  }
  if (allLinesPure && pureListLetters.length > 0) {
    return filterValid(pureListLetters);
  }

  // 2. Leading option labels on lines: "A. Router...", "A) Router...", "(A) Router..."
  const leadingLetters = [];
  for (const line of lines) {
    const m = line.match(/^[\-•*\s]*(?:\(([A-Z])\)|\[([A-Z])\]|([A-Z])[\).:])(?:\s+|$)/);
    if (m) {
      const letter = m[1] || m[2] || m[3];
      if (letter) leadingLetters.push(letter);
    }
  }
  if (leadingLetters.length > 0) {
    return filterValid(leadingLetters);
  }

  // 3. Explicit answer declarations in verbose replies: "I think the answer is B." / "Answers: A, C"
  const declaredLetters = [];
  const declRegex = /(?:answers?|options?|choices?|jawaban|pilihan)\s*(?:is|are|adalah|:|=)\s*([^\n.!?]+)/gi;
  let declMatch;
  while ((declMatch = declRegex.exec(cleaned)) !== null) {
    const segment = declMatch[1];
    const segLetters = segment.match(/(?:\(([A-Z])\)|\[([A-Z])\]|\b([A-Z])\b)/g) || [];
    for (const token of segLetters) {
      const ch = token.replace(/[^A-Z]/g, '');
      if (ch && ch !== 'I') {
        declaredLetters.push(ch);
      }
    }
  }
  if (declaredLetters.length > 0) {
    return filterValid(declaredLetters);
  }

  // 4. Parenthesized / bracketed letters anywhere: "(A)", "[C]"
  const wrapped = [...cleaned.matchAll(/[\(\[]([A-Z])[\)\]]/g)].map(m => m[1]);
  if (wrapped.length > 0) {
    return filterValid(wrapped);
  }

  // 5. Safe fallback for standalone uppercase letters while excluding English pronoun "I"
  //    and article "A" when followed by a lowercase word (e.g., "A router...")
  const fallbackLetters = [];
  const tokenRegex = /\b([A-Z])\b/g;
  let m;
  while ((m = tokenRegex.exec(cleaned)) !== null) {
    const letter = m[1];
    const after = cleaned.slice(m.index + 1);
    if (letter === 'I' && cleaned.length > 3) continue;
    if (letter === 'A' && /^\s+[a-z]/.test(after)) continue;
    fallbackLetters.push(letter);
  }
  return filterValid(fallbackLetters);
}

/**
 * Parses single uppercase answer letters (A–Z) from an AI `letter-only` response
 * and clicks the corresponding option elements in the page.
 *
 * Returns a Promise<boolean> that resolves AFTER all target clicks have been dispatched
 * and the DOM has briefly settled (safe to await before clicking Submit).
 *
 * Supports single choice ("A") and multiple choice ("A, C" or "A\nC").
 * Safely skips matching responses (e.g. "A => B") so category/possibility letters aren't misclicked.
 */
export async function autoClickAiAnswer(aiResponseText, optionElements) {
  if (!aiResponseText || typeof aiResponseText !== 'string') return false;
  if (!Array.isArray(optionElements) || optionElements.length === 0) return false;

  const uniqueLetters = parseAnswerLetters(aiResponseText, optionElements.length);
  if (uniqueLetters.length === 0) return false;

  const targetIndices = uniqueLetters
    .map(letter => letter.charCodeAt(0) - 65)
    .filter(idx => idx >= 0 && idx < optionElements.length);

  if (targetIndices.length === 0) return false;

  let clickedAny = false;
  for (let order = 0; order < targetIndices.length; order++) {
    if (order > 0) {
      // Small stagger between multiple-choice clicks so Adapt / Angular processes each cleanly
      await new Promise(resolve => setTimeout(resolve, 60));
    }

    const idx = targetIndices[order];
    const { inputEl, clickTarget, containerEl } = resolveClickableOption(optionElements[idx]);
    if (triggerOptionClick(inputEl, clickTarget, containerEl)) {
      clickedAny = true;
    }
  }

  // Brief settle so reactive UI (e.g. enabling Submit button) catches up
  if (clickedAny) {
    await new Promise(resolve => setTimeout(resolve, 60));
  }

  return clickedAny;
}
