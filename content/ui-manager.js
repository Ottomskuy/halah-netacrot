import { deepHtmlSearch } from "./domHelper.js";
import { autoClickAiAnswer } from "./ai-auto-clicker.js";
import { applyStealthToElement } from "./stealth-manager.js";
import { runAutoSolveAdvanceLoop, initSolveAllGlobalGuards, isOwnedByAnotherLoadedFrame } from "./solve-all-engine.js";

const browser = chrome;

let currentQuestions = [];
let inPageButtonsEnabled = false;
let aiModeEnabled = false;

const getNativeOptionElements = (question) => {
  if (question.questionType === 'basic' && Array.isArray(question.inputs) && question.inputs.length > 0) {
    return question.inputs;
  }

  if (!question.questionDiv) return [];

  let optionEls = deepHtmlSearch(question.questionDiv, '.mcq__item-label, .js-item-label', false, Infinity);
  if (!optionEls || optionEls.length === 0) {
    optionEls = deepHtmlSearch(question.questionDiv, '.mcq__item-text-inner', false, Infinity);
  }
  return Array.isArray(optionEls) ? optionEls : [];
};

export const handleSolveAllNative = () => {
  return runAutoSolveAdvanceLoop({
    buttonSelector: '[id^="meowcad-actions-"] button[data-meowcad-role="solve"]',
    isAiModeResolver: async () => {
      try {
        const stored = await browser.storage.local.get(['aiModeEnabled']);
        return stored?.aiModeEnabled ?? aiModeEnabled;
      } catch (e) {
        return aiModeEnabled;
      }
    },
    skipIfNativePresent: false
  });
};

export const initUiManager = () => {
  initSolveAllGlobalGuards();

  // Load initial state (fresh install defaults autoSolveEnabled to true)
  browser.storage.local.get(['autoSolveEnabled', 'aiModeEnabled'], (result) => {
    inPageButtonsEnabled = result.autoSolveEnabled ?? true;
    aiModeEnabled = result.aiModeEnabled ?? false;
    if (inPageButtonsEnabled) applyButtonState();
  });

  // Listen for toggle & action updates
  browser.runtime.onMessage.addListener((request) => {
    if (request?.action === 'TOGGLE_IN_PAGE_BUTTONS') {
      inPageButtonsEnabled = request.enabled;
      applyButtonState();
    }
    if (request?.action === 'TOGGLE_AI_MODE') {
      aiModeEnabled = request.enabled;
    }
    if (request?.action === 'SOLVE_ALL_QUESTIONS') {
      handleSolveAllNative();
    }
  });
};

export const updateQuestions = (questions) => {
  const incoming = Array.isArray(questions) ? questions : [];
  currentQuestions = incoming.filter((q) => !q?.questionDiv || q.questionDiv.isConnected !== false);
  if (inPageButtonsEnabled) applyButtonState();
};

if (typeof window !== 'undefined') {
  window.addEventListener('hashchange', () => {
    currentQuestions = currentQuestions.filter((q) => !q?.questionDiv || q.questionDiv.isConnected !== false);
  });
}

const removeStaleVisualActionsForNative = () => {
  const nativeBars = deepHtmlSearch(document, '[id^="meowcad-actions-"]', false, Infinity);
  const hasNativeInThisFrame =
    Array.isArray(nativeBars) &&
    nativeBars.some((el) => el && el.isConnected && !isOwnedByAnotherLoadedFrame(el));
  if (!hasNativeInThisFrame) return;

  const staleVisualBars = deepHtmlSearch(document, '.visual-extractor-actions', false, Infinity);
  if (Array.isArray(staleVisualBars)) {
    for (const bar of staleVisualBars) {
      if (!bar || isOwnedByAnotherLoadedFrame(bar)) continue;
      let cur = bar;
      while (cur) {
        if (typeof cur.closest === 'function') {
          const blk = cur.closest('block-view, [sgpulse-type="block"]');
          if (blk) {
            blk.removeAttribute?.('data-meowcad-injected');
            break;
          }
        }
        const root = cur.getRootNode?.();
        cur = root?.host || null;
      }
      bar.remove();
    }
  }
};

export const applyButtonState = () => {
  currentQuestions.forEach(question => {
    if (!question.items) return; // Skip injecting buttons for internal sub-questions!
    injectButtonsToQuestion(question);
  });
  if (inPageButtonsEnabled) {
    removeStaleVisualActionsForNative();
  }
};

const injectButtonsToQuestion = (question) => {
  const targetAnchor = question.questionElement || question.questionDiv;
  if (!targetAnchor) return;

  const root = targetAnchor.getRootNode();
  const uniqueId = `meowcad-actions-${question.id}`;
  
  // Robust cleanup: search within the specific root (handles Shadow DOM)
  const existing = root.getElementById ? root.getElementById(uniqueId) : root.querySelector(`#${uniqueId}`);
  
  if (!inPageButtonsEnabled) {
      if (existing) existing.remove();
      return;
  }

  if (existing) return; // Prevent flickering by NOT destroying and recreating the button!

  const actionsDiv = document.createElement('div');
  actionsDiv.id = uniqueId;
  actionsDiv.className = 'meowcad-actions';
  actionsDiv.style.cssText = `
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 10px 0;
    padding: 6px 10px;
    background: #0f172a;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 8px;
    width: fit-content;
    animation: fadeIn 0.12s ease;
    position: relative;
    z-index: 100;
  `;

  const btnStyle = `
    padding: 6px 12px;
    border-radius: 6px;
    border: none;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 6px;
    transition: background 0.2s ease;
    color: white;
    font-family: 'Inter', sans-serif;
    user-select: none;
  `;

  const solveBtn = document.createElement('button');
  solveBtn.setAttribute('draggable', 'false');
  solveBtn.setAttribute('data-meowcad-role', 'solve');
  solveBtn.className = 'meowcad-solve-btn';
  solveBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg> Solve';
  solveBtn.style.cssText = btnStyle + 'background: #6366f1;';
  
  solveBtn.onmouseover = () => { solveBtn.style.background = '#4f46e5'; };
  solveBtn.onmouseout = () => { solveBtn.style.background = '#6366f1'; };
  
  const executeSolveAsync = async () => {
    if (aiModeEnabled) {
      window.meowToaster?.show('NetAcad Pokoe Jos', 'Fetching AI response...');

      const questionText = question.questionElement?.textContent?.trim() || question.questionBody || 'Unknown Question';
      const isMatching = question.items?.some(item => item && item.question);
      const optionElements = (!isMatching && question.questionType !== 'dropdownSelect')
        ? getNativeOptionElements(question)
        : [];
      
      let options = [];
      if (question.questionType === 'dropdownSelect') {
        const categories = question.items.map((item, i) => `${String.fromCharCode(65 + i)}. ${String(item.text || 'Category').replace(/<[^>]*>?/gm, '').trim()}`);
        const possibilities = question.items[0]?._options?.map((opt, i) => `${String.fromCharCode(65 + i)}. ${String(opt.text || 'Possibility').replace(/<[^>]*>?/gm, '').trim()}`) || [];
        options = ["Categories:", ...categories, "Possibilities:", ...possibilities];
      } else if (isMatching) {
        const categories = question.items.map((item, i) => `${String.fromCharCode(65 + i)}. ${String(item.question || 'Category').replace(/<[^>]*>?/gm, '').trim()}`);
        const possibilities = question.items.map((item, i) => `${String.fromCharCode(65 + i)}. ${String(item.answer || item.text || 'Possibility').replace(/<[^>]*>?/gm, '').trim()}`);
        options = ["Categories:", ...categories, "Possibilities:", ...possibilities];
      } else {
        options = (question.items || []).map((item, i) => {
          const label = String.fromCharCode(65 + i);
          let text = 'Option';
          if (item) {
            text = typeof item === 'string' ? item : (item.text || item._options?.[0]?.text || 'Option');
          }
          return `${label}. ${String(text).replace(/<[^>]*>?/gm, '').trim()}`;
        });
      }

      const response = await new Promise((resolve) => {
        try {
          browser.runtime.sendMessage(
            {
              type: 'AI_SOLVE_REQUEST',
              payload: { question: questionText, options: options }
            },
            (res) => {
              const lastErr = browser.runtime?.lastError;
              if (lastErr) {
                resolve({
                  success: false,
                  error: `Extension connection error: ${lastErr.message || 'Service worker disconnected. Refresh page (F5).'}`
                });
                return;
              }
              resolve(res || { success: false, error: 'No response from background service worker.' });
            }
          );
        } catch (err) {
          resolve({ success: false, error: err?.message || 'Extension context error.' });
        }
      });

      if (response?.success) {
        window.meowToaster?.show('AI Analysis', response.answer);

        const settings = await browser.storage.local.get(['responseLogic']);
        const logic = settings?.responseLogic || 'letter-only';
        if (logic !== 'letter-only') {
          return { ok: true, mode: 'ai', clicked: false, nonLetterOnly: true, responseLogic: logic };
        }

        const clicked = await autoClickAiAnswer(
          response.answer,
          optionElements,
          question.questionDiv || question.questionElement
        );
        return { ok: true, mode: 'ai', clicked };
      }

      const errorMsg = response?.error || 'Connection failed.';
      window.meowToaster?.show('AI Error', errorMsg);
      return { ok: false, mode: 'ai', error: errorMsg };
    }

    // Native Solver: Now uses custom event / async handler to bypass disabled manual clicks
    // If it's a container with sub-questions (e.g. dropdownSelect), trigger solve sequentially across all sub-elements
    let dispatchedSubQuestions = false;
    const subQuestions = currentQuestions.filter(q => q.parentId === question.id && !q.items);
    for (let idx = 0; idx < subQuestions.length; idx++) {
      const q = subQuestions[idx];
      if (typeof q.__meowcadSelectAsync === 'function') {
        await q.__meowcadSelectAsync();
        dispatchedSubQuestions = true;
      } else if (q.questionElement) {
        q.questionElement.dispatchEvent(new CustomEvent('meowcad-solve', { bubbles: true, composed: true }));
        dispatchedSubQuestions = true;
      }
      if (dispatchedSubQuestions && idx < subQuestions.length - 1) {
        await new Promise(resolve => setTimeout(resolve, 65));
      }
    }
    
    // Fallback or main trigger
    if (!dispatchedSubQuestions) {
        const eventTarget = question.questionElement || question.questionDiv;
        eventTarget?.dispatchEvent(new CustomEvent('meowcad-solve', { bubbles: true, composed: true }));
    }
    solveBtn.innerHTML = 'Solved! ✓';
    solveBtn.style.background = '#10b981';
    setTimeout(() => {
      solveBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg> Solve';
      solveBtn.style.background = '#6366f1';
    }, 2000);

    // Wait for content.js's async click phases (80ms basic / 200ms openTextInput) to settle in DOM
    await new Promise(resolve => setTimeout(resolve, 260));
    return { ok: true, mode: 'native', clicked: true };
  };

  solveBtn.__meowcadSolveAsync = executeSolveAsync;
  solveBtn.onclick = () => { executeSolveAsync(); };

  const copyBtn = document.createElement('button');
  copyBtn.setAttribute('draggable', 'false');
  copyBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> Copy';
  copyBtn.style.cssText = btnStyle + 'background: #334155; border: 1px solid rgba(255, 255, 255, 0.1);';
  
  copyBtn.onmouseover = () => { copyBtn.style.background = '#475569'; };
  copyBtn.onmouseout = () => { copyBtn.style.background = '#334155'; };
  
  copyBtn.onclick = () => {
    let questionText = question.questionElement?.textContent?.trim() || question.questionBody || 'No question text found';
    
    // Clean JSON/HTML tags from questionBody if used as fallback
    if (questionText === question.questionBody) {
        questionText = questionText.replace(/<[^>]*>?/gm, '').trim();
    }

    let imageUrlText = '';
    const targetAnchor = question.questionElement || question.questionDiv;
    if (targetAnchor) {
        const parentDiv = targetAnchor.parentElement || targetAnchor;
        const img = parentDiv.querySelector('img') || targetAnchor.getRootNode().querySelector('img');
        if (img && img.src) {
            imageUrlText = `\nImage URL: ${img.src}\n`;
        }
    }
    
    let optionsText = '';

    if (question.items && question.items.length > 0) {
      const isMatching = question.items.some(item => item && item.question);
      
      if (question.questionType === 'dropdownSelect') {
        const categories = question.items.map((item, i) => `${String.fromCharCode(65 + i)}. ${String(item.text || '').replace(/<[^>]*>?/gm, '').trim()}`).filter(t => t.length > 3);
        const possibilities = question.items[0]?._options?.map((opt, i) => `${String.fromCharCode(65 + i)}. ${String(opt.text || '').replace(/<[^>]*>?/gm, '').trim()}`).filter(t => t.length > 0) || [];
        optionsText = '\n\nCategories:\n' + categories.join('\n') + '\n\nPossibilities:\n' + possibilities.join('\n');
      } else if (isMatching) {
        const categories = question.items.map((item, i) => `${String.fromCharCode(65 + i)}. ${String(item.question || '').replace(/<[^>]*>?/gm, '').trim()}`).filter(t => t.length > 3);
        const possibilities = question.items.map((item, i) => `${String.fromCharCode(65 + i)}. ${String(item.answer || item.text || '').replace(/<[^>]*>?/gm, '').trim()}`).filter(t => t.length > 3);
        
        optionsText = '\n\nCategories:\n' + categories.join('\n') + '\n\nPossibilities:\n' + possibilities.join('\n');
      } else {
        optionsText = '\n\nOptions:\n' + question.items.map((item, index) => {
          const label = String.fromCharCode(65 + index);
          let text = '';
          if (typeof item === 'string') text = item;
          else if (item.text) text = item.text;
          else if (item._options && item._options[0]?.text) text = item._options[0].text;
          text = text.replace(/<[^>]*>?/gm, '').trim();
          return `${label}. ${text}`;
        }).join('\n');
      }
    }

    const fullPayload = `Question: ${questionText}${imageUrlText}${optionsText}`;
    navigator.clipboard.writeText(fullPayload).then(() => {
        copyBtn.innerHTML = 'Copied! ✓';
        setTimeout(() => {
            copyBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> Copy';
        }, 2000);
    });
  };

  actionsDiv.appendChild(solveBtn);
  actionsDiv.appendChild(copyBtn);

  // Respect active Stealth Mode immediately on dynamic injection
  applyStealthToElement(actionsDiv);

  if (question.questionElement && question.questionElement !== question.questionDiv) {
    question.questionElement.after(actionsDiv);
  } else {
    const innerAnchor =
      deepHtmlSearch(
        question.questionDiv,
        '.mcq__body, .matching__body, .component__body, .component__header-container'
      ) || null;
    if (innerAnchor && typeof innerAnchor.after === 'function') {
      innerAnchor.after(actionsDiv);
    } else if (question.questionDiv?.shadowRoot) {
      question.questionDiv.shadowRoot.prepend(actionsDiv);
    } else {
      question.questionDiv?.prepend(actionsDiv);
    }
  }
};



// Add a standard fade animation
if (!document.getElementById('meowcad-styles')) {
  const style = document.createElement('style');
  style.id = 'meowcad-styles';
  style.textContent = `
        @keyframes fadeIn {
            from { opacity: 0; transform: translateY(5px); }
            to { opacity: 1; transform: translateY(0); }
        }
    `;
  document.head.appendChild(style);
}
