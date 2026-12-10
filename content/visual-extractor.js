import { deepHtmlSearch, getRoot, getSearchRoots } from "./domHelper.js";
import { autoClickAiAnswer } from "./ai-auto-clicker.js";
import { applyStealthToElement } from "./stealth-manager.js";
import { runAutoSolveAdvanceLoop, initSolveAllGlobalGuards, isSolveAllRunning } from "./solve-all-engine.js";

(() => {
    let autoInjectEnabled = false;
    let injectedButtonsList = [];
    let appRootObservedEl = null;
    let injectTimeout = null;

    initSolveAllGlobalGuards();

    const QUESTION_VIEW_SELECTOR = [
        "mcq-view",
        "gmcq-view",
        "simgmcq-view",
        "simmcq-view",
        "object-matching-view",
        "association-view",
        "ordering-view",
        "matching-view",
        "matching-graphic-view",
        "table-dropdown-view",
        "dynamic-dropdown-view",
        "list-picker-view",
        "fillblanks-view",
        "dragwords-view",
        "textinput-view",
        "yesno-view",
        "slider-view"
    ].join(", ");

    /**
     * Hybrid DOM query helpers: search both Shadow DOM and Light DOM when an element has either or both.
     */
    function queryOneHybrid(el, selector) {
        for (const root of getSearchRoots(el)) {
            if (typeof root.querySelector !== 'function') continue;
            const found = root.querySelector(selector);
            if (found) return found;
        }
        return null;
    }

    function queryAllHybrid(el, selector) {
        const results = new Set();
        for (const root of getSearchRoots(el)) {
            if (typeof root.querySelectorAll !== 'function') continue;
            root.querySelectorAll(selector).forEach(node => results.add(node));
        }
        return Array.from(results);
    }

    function queryFirstAcrossRoots(roots, selector) {
        const seen = new Set();
        for (const r of roots) {
            if (!r || seen.has(r)) continue;
            seen.add(r);
            const found = queryOneHybrid(r, selector);
            if (found) return found;
        }
        return null;
    }

    function queryAllAcrossRoots(roots, selector) {
        const results = new Set();
        const seen = new Set();
        for (const r of roots) {
            if (!r || seen.has(r)) continue;
            seen.add(r);
            for (const el of queryAllHybrid(r, selector)) {
                results.add(el);
            }
        }
        return Array.from(results);
    }

    function isOwnedByAnotherLoadedFrame(el) {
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
    }

    // Load initial settings (fresh install defaults autoSolveEnabled to true)
    chrome.storage.local.get(['autoSolveEnabled'], (res) => {
        autoInjectEnabled = res?.autoSolveEnabled ?? true;
        if (autoInjectEnabled) initializeSentinel();
    });

    function isContextValid() {
        return !!(chrome.runtime && chrome.runtime.id);
    }

    /**
     * HIERARCHICAL TRAVERSAL (Supports Light DOM, Shadow DOM, and Hybrid Adapt/sgpulse DOM)
     */
    function findActiveQuestions() {
        const results = [];
        try {
            const appRoot = document.querySelector("app-root");
            if (!appRoot) return results;

            const pageView =
                queryOneHybrid(appRoot, "page-view") ||
                deepHtmlSearch(appRoot, "page-view");
            if (!pageView) return results;

            let articleViews = queryAllHybrid(pageView, "article-view");
            if (articleViews.length === 0) {
                articleViews = deepHtmlSearch(pageView, "article-view", false, Infinity);
            }

            const seenBlocks = new Set();
            const collectFromBlock = (block) => {
                if (!block || seenBlocks.has(block)) return;
                seenBlocks.add(block);

                const questionView =
                    queryOneHybrid(block, QUESTION_VIEW_SELECTOR) ||
                    deepHtmlSearch(block, QUESTION_VIEW_SELECTOR);

                const matchingDropdown =
                    queryOneHybrid(block, ".matching__widget, matching-dropdown-view") ||
                    deepHtmlSearch(block, ".matching__widget, matching-dropdown-view");

                if (questionView) {
                    const tagName = questionView.tagName.toLowerCase();
                    let type = 'MCQ';
                    if (tagName === 'object-matching-view' || tagName === 'association-view') {
                        type = 'Matching';
                    } else if (tagName === 'matching-view' || tagName === 'matching-graphic-view') {
                        type = 'MatchingDropdownNew';
                    } else if (
                        tagName === 'table-dropdown-view' ||
                        tagName === 'dynamic-dropdown-view' ||
                        tagName === 'list-picker-view' ||
                        tagName === 'fillblanks-view'
                    ) {
                        type = 'MatchingDropdown';
                    } else if (tagName === 'ordering-view' || tagName === 'dragwords-view') {
                        type = 'Ordering';
                    } else if (tagName === 'textinput-view' || tagName === 'slider-view') {
                        type = 'TextInput';
                    }
                    results.push({ type: type, element: questionView, block: block });
                } else if (matchingDropdown) {
                    results.push({ type: 'MatchingDropdown', element: matchingDropdown, block: block });
                }
            };

            if (articleViews.length > 0) {
                articleViews.forEach(article => {
                    // Do NOT require tabindex="0" because Final Exam questions don't use the carousel.
                    let activeBlocks = queryAllHybrid(article, 'block-view');
                    if (activeBlocks.length === 0) {
                        activeBlocks = deepHtmlSearch(article, 'block-view', false, Infinity);
                    }
                    activeBlocks.forEach(collectFromBlock);
                });
            } else {
                // Fallback if a view mounts block-view directly under page-view
                const directBlocks = deepHtmlSearch(pageView, 'block-view', false, Infinity);
                directBlocks.forEach(collectFromBlock);
            }
        } catch (e) { console.error("NetAcad Pokoe Jos: Traversal error", e); }
        return results;
    }

    function normalize(text) {
        return text ? text.replace(/\s+/g, ' ').replace(/\u00a0/g, ' ').trim() : "";
    }

    /**
     * POWERFUL EXTRACTION (Hybrid Light DOM + Shadow DOM)
     */
    function extractDataFromComponent(item) {
        const component = item.element;
        if (!component) return null;

        const blockRoot = getRoot(item.block);
        const compRoot = getRoot(component);
        const isMatching = item.type === 'Matching' || item.type === 'MatchingDropdownNew';

        // Drill down into base-view for the true prompt (supports both Light DOM & Shadow DOM)
        const baseView =
            queryOneHybrid(component, 'base-view') ||
            deepHtmlSearch(component, 'base-view');
        const searchRoot = baseView ? getRoot(baseView) : compRoot;
        const allRoots = [searchRoot, baseView, compRoot, component, blockRoot, item.block].filter(Boolean);

        // Find Question Header (Common for all types)
        let qEl = queryFirstAcrossRoots(allRoots, ".mcq__prompt") ||
            queryFirstAcrossRoots(allRoots, ".prompt") ||
            (isMatching ? queryFirstAcrossRoots(allRoots, ".objectMatching__body-inner") : null) ||
            queryFirstAcrossRoots(allRoots, "div.component__body-inner.mcq__body-inner") ||
            queryFirstAcrossRoots(allRoots, "div.component__body-inner.matching__body-inner") ||
            queryFirstAcrossRoots(allRoots, ".mcq__body-inner") ||
            queryFirstAcrossRoots(allRoots, ".matching__body-inner") ||
            queryFirstAcrossRoots(allRoots, ".component__body-inner") ||
            queryFirstAcrossRoots(allRoots, ".question-text");

        let questionText = qEl ? (qEl.innerText || qEl.textContent || "").trim() : "Question text not found";

        if (isMatching && questionText !== "Question text not found") {
            // Scrub the question text to remove redundant categories/possibilities text that leaks into the body
            const parts = questionText.split(/Catégories:|Categories:|Possibilités:|Possibilities:/i);
            if (parts.length > 1) {
                questionText = parts[0].replace(/[\?\uFFFD]+/g, '').trim();
            }
            if (!questionText || questionText.length < 3) {
                questionText = "Match the following items:";
            }
        }

        if (questionText === "Question text not found" || (isMatching && questionText === "Match the following items:")) {
            const potentials = queryAllAcrossRoots([compRoot, component, blockRoot, item.block], "div, p, span");
            for (const el of potentials) {
                const txt = (el.innerText || el.textContent || "").trim();
                if (txt.length > 30 && !el.closest?.('.meowcad-actions') && !el.closest?.('.netacad-extractor-ui')) {
                    questionText = txt;
                    break;
                }
            }
        }

        let answers = [];
        let optionElements = [];

        // Find Answers based on type (Adapt BEM + Shadow/Light DOM fallback)
        if (item.type === 'MCQ') {
            const compRoots = [searchRoot, baseView, compRoot, component].filter(Boolean);
            let answerEls = queryAllAcrossRoots(compRoots, ".mcq__item-text-inner, .gmcq__item-text-inner, .yesno__btn");

            if (answerEls.length === 0) {
                answerEls = queryAllAcrossRoots(compRoots, ".mcq__item-label, .gmcq__item-label, .js-item-label, .user_selects_yes, .user_selects_no");
            }

            if (answerEls.length === 0) {
                answerEls = deepHtmlSearch(component, ".mcq__item-text-inner, .gmcq__item-text-inner", false, Infinity);
                if (answerEls.length === 0) {
                    answerEls = deepHtmlSearch(component, ".mcq__item-label, .gmcq__item-label, .js-item-label, .user_selects_yes, .user_selects_no", false, Infinity);
                }
                if (answerEls.length === 0) {
                    answerEls = deepHtmlSearch(component, ".mcq__item, .gmcq__item, mcq-item-view", false, Infinity);
                }
            }

            answerEls.forEach(el => {
                answers.push(normalize(el.innerText || el.textContent || ""));
                optionElements.push(el);
            });
        } else if (item.type === 'Matching') {
            const compRoots = [searchRoot, baseView, compRoot, component].filter(Boolean);
            let categoryItems = queryAllAcrossRoots(compRoots, ".objectMatching-category-item, .association__category-item");
            if (categoryItems.length === 0) {
                categoryItems = deepHtmlSearch(component, ".objectMatching-category-item, .association__category-item", false, Infinity);
            }

            let optionItems = queryAllAcrossRoots(compRoots, ".objectMatching-option-item, .association__option-item");
            if (optionItems.length === 0) {
                optionItems = deepHtmlSearch(component, ".objectMatching-option-item, .association__option-item", false, Infinity);
            }

            const categories = categoryItems.map((el, i) => {
                const elRoot = getRoot(el);
                const label = elRoot.querySelector?.(".category-item-number")?.innerText?.trim() || String.fromCharCode(65 + i);
                const text = (elRoot.querySelector?.(".category-item-text")?.innerText || el.innerText || el.textContent || "").trim();
                return text ? `${label}) ${text}` : "";
            }).filter(t => t);

            const options = optionItems.map((el, i) => {
                const elRoot = getRoot(el);
                const text = (elRoot.querySelector?.(".category-item-text")?.innerText || el.innerText || el.textContent || "").trim();
                const letter = String.fromCharCode(65 + i);
                return text ? `${letter}) ${text}` : "";
            }).filter(t => t);

            if (categories.length > 0 || options.length > 0) {
                answers = ["CATEGORIES:", ...categories, "", "POSSIBILITIES:", ...options];
            }
        } else if (item.type === 'MatchingDropdown') {
            let dropdowns = queryAllHybrid(item.block, "matching-dropdown-view, .fillblanks__item, tbody tr");
            if (dropdowns.length === 0) {
                dropdowns = deepHtmlSearch(item.block, "matching-dropdown-view, .fillblanks__item, tbody tr", false, Infinity);
            }
            const possibilitiesSet = new Set();
            if (dropdowns.length > 0) {
                const catLines = Array.from(dropdowns).map((d, i) => {
                    let labelText = `Item ${i + 1}`;
                    const label = queryOneHybrid(d, ".matching-dropdown__label, .label, td");
                    if (label) labelText = normalize(label.innerText || label.textContent || "");
                    else if (d.textContent) labelText = normalize(d.textContent);
                    if (labelText.startsWith("Item") && d.previousElementSibling) {
                        labelText = normalize(d.previousElementSibling.innerText || d.previousElementSibling.textContent || "");
                    }
                    const optEls = deepHtmlSearch(d, '[role="option"], .dropdown__item-inner, .dropdown__item', false, Infinity);
                    if (Array.isArray(optEls)) {
                        optEls.forEach(o => {
                            const t = normalize(o?.innerText || o?.textContent || '');
                            if (t) possibilitiesSet.add(t);
                        });
                    }
                    return `${String.fromCharCode(65 + i)}) ${labelText}`;
                });
                const possLines = Array.from(possibilitiesSet).map((t, i) => `${String.fromCharCode(65 + i)}. ${t}`);
                answers = possLines.length > 0
                    ? ["CATEGORIES:", ...catLines, "", "POSSIBILITIES:", ...possLines]
                    : ["Items to match:", ...catLines, "(Select the correct category for each)"];
            }
        } else if (item.type === 'MatchingDropdownNew') {
            let dropdowns = queryAllHybrid(component, "matching-dropdown-view");
            if (dropdowns.length === 0) {
                dropdowns = deepHtmlSearch(component, "matching-dropdown-view", false, Infinity);
            }
            let categories = [];
            let optionsSet = new Set();

            dropdowns.forEach((d, i) => {
                const titleEl = queryOneHybrid(d, ".matching__item-title");
                let titleText = `Item ${i + 1}`;
                if (titleEl) {
                    titleText = (titleEl.innerText || titleEl.textContent || "").trim();
                }
                categories.push(`${String.fromCharCode(65 + i)}) ${titleText}`);

                const optionEls = queryAllHybrid(d, ".dropdown__item-inner");
                optionEls.forEach(opt => {
                    const text = (opt.innerText || opt.textContent || "").trim();
                    if (text) optionsSet.add(text);
                });
            });

            const possibilities = Array.from(optionsSet).map((opt, i) => `${String.fromCharCode(65 + i)}. ${opt}`);

            if (categories.length > 0 || possibilities.length > 0) {
                answers = ["CATEGORIES:", ...categories, "", "POSSIBILITIES:", ...possibilities];
            }
        } else if (item.type === 'Ordering') {
            const dragItems = deepHtmlSearch(component, '.ordering__item, .dragwords__word, [draggable="true"], button.ordering-item', false, Infinity);
            if (Array.isArray(dragItems) && dragItems.length > 0) {
                answers = dragItems.map((el, i) => `${String.fromCharCode(65 + i)}. ${normalize(el.innerText || el.textContent || '')}`);
            }
        } else if (item.type === 'TextInput') {
            const inputs = deepHtmlSearch(component, 'input[type="text"], textarea, input[type="range"]', false, Infinity);
            if (Array.isArray(inputs) && inputs.length > 0) {
                answers = inputs.map((el, i) => el.getAttribute?.('aria-label') || el.getAttribute?.('placeholder') || `Input ${i + 1}`);
            }
        }

        let imageUrl = null;
        const img = queryFirstAcrossRoots(allRoots, "img") || deepHtmlSearch(item.block, "img");
        if (img && img.src) {
            imageUrl = img.src;
        }

        let downloadUrl = null;
        const downloadLink =
            queryFirstAcrossRoots(allRoots, "a.mcq_activity_download_btn") ||
            queryFirstAcrossRoots(allRoots, "a[href$='.pdf']") ||
            deepHtmlSearch(item.block, "a.mcq_activity_download_btn, a[href$='.pdf']");
        if (downloadLink && downloadLink.href) {
            downloadUrl = downloadLink.href;
        }

        return {
            type: item.type,
            question: normalize(questionText),
            options: answers, // Don't use Set here to preserve formatting and empty lines
            optionElements: optionElements,
            isMatching: isMatching,
            imageUrl: imageUrl,
            downloadUrl: downloadUrl
        };
    }

    /**
     * UI INJECTION (Robust hybrid Light DOM & Shadow DOM)
     */

    async function copyToClipboard(text) {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            try {
                await navigator.clipboard.writeText(text);
                return { ok: true };
            } catch (err) {
                return { ok: false, error: err?.message || 'Clipboard permission denied or blocked.' };
            }
        }

        try {
            const textArea = document.createElement("textarea");
            textArea.value = text;
            textArea.style.position = "fixed";
            textArea.style.left = "-9999px";
            document.body.appendChild(textArea);
            textArea.select();
            const success = document.execCommand('copy');
            textArea.remove();
            return success
                ? { ok: true }
                : { ok: false, error: 'Copy command blocked by page security policy.' };
        } catch (err) {
            return { ok: false, error: err?.message || 'Clipboard copy unavailable.' };
        }
    }

    async function extractImageAsBase64(imageUrl) {
        if (!imageUrl || typeof imageUrl !== 'string') return null;

        // 1. Same-origin direct fetch + FileReader (Adapt `./courses/.../assets/*.png`)
        if (typeof fetch === 'function' && typeof FileReader !== 'undefined') {
            try {
                const res = await fetch(imageUrl);
                if (res?.ok) {
                    const blob = await res.blob();
                    const dataUrl = await new Promise((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onloadend = () => resolve(reader.result);
                        reader.onerror = () => reject(reader.error);
                        reader.readAsDataURL(blob);
                    });
                    if (typeof dataUrl === 'string' && dataUrl.startsWith('data:')) {
                        const m = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
                        if (m) return { mimeType: m[1], base64: m[2], dataUrl };
                    }
                }
            } catch (e) { }
        }

        // 2. Fallback via background.js for cross-origin CDN images (e.g. *.cloudfront.net)
        if (isContextValid()) {
            try {
                const bgRes = await new Promise((resolve) => {
                    chrome.runtime.sendMessage({ type: 'FETCH_IMAGE_BASE64', url: imageUrl }, (r) => {
                        if (chrome.runtime?.lastError) resolve(null);
                        else resolve(r || null);
                    });
                });
                if (bgRes?.ok && bgRes.imageBase64) {
                    return bgRes.imageBase64;
                }
            } catch (e) { }
        }

        return null;
    }

    function pruneDetachedVisualState() {
        injectedButtonsList = injectedButtonsList.filter(btn => btn && btn.isConnected);
    }

    function hasActiveNativeDomComponent() {
        const nativeComps = Array.isArray(window.netacadComponents) ? window.netacadComponents : [];
        if (nativeComps.length === 0) return false;
        for (const c of nativeComps) {
            if (!c?._id) continue;
            if (
                deepHtmlSearch(document, `.${CSS.escape(c._id)}`) ||
                deepHtmlSearch(document, `[modelid="${CSS.escape(c._id)}"]`)
            ) {
                return true;
            }
        }
        return false;
    }

    function cleanupVisualButtons(activeQuestions = []) {
        injectedButtonsList.forEach(btn => btn.remove());
        injectedButtonsList = [];

        const staleBars = deepHtmlSearch(document, '.visual-extractor-actions', false, Infinity);
        if (Array.isArray(staleBars)) {
            staleBars.forEach(bar => {
                if (bar && !isOwnedByAnotherLoadedFrame(bar)) {
                    bar.remove();
                }
            });
        }

        activeQuestions.forEach(item => {
            item.block?.removeAttribute?.('data-meowcad-injected');
        });
    }

    function injectButtons() {
        if (!autoInjectEnabled) return;
        pruneDetachedVisualState();

        const activeQuestions = findActiveQuestions();
        if (activeQuestions.length === 0) return;

        // SKIP IF NATIVE BUTTONS EXIST (Hybrid Light DOM + Shadow DOM check)
        const globalNativeBtns = deepHtmlSearch(document, '[id^="meowcad-actions-"]', false, Infinity);
        let nativeButtonsActive =
            Array.isArray(globalNativeBtns) &&
            globalNativeBtns.some(el => el && el.isConnected && !isOwnedByAnotherLoadedFrame(el));

        if (!nativeButtonsActive) {
            for (const item of activeQuestions) {
                if (deepHtmlSearch(item.block, '[id^="meowcad-actions-"]')) {
                    nativeButtonsActive = true;
                    break;
                }
            }
        }

        if (nativeButtonsActive) {
            cleanupVisualButtons(activeQuestions);
            return;
        }

        // Wait while components.json is actively loading OR matching Native components are still mounting
        if (window.__meowcadComponentsLoading || hasActiveNativeDomComponent()) {
            return;
        }

        activeQuestions.forEach(item => {
            const blockRoot = getRoot(item.block);
            if (!blockRoot) return;

            // Skip only if block is marked AND still contains an injected visual action bar
            if (item.block.hasAttribute('data-meowcad-injected')) {
                const existingVisualBar = deepHtmlSearch(item.block, '.visual-extractor-actions');
                if (existingVisualBar && existingVisualBar.isConnected) {
                    applyStealthToElement(existingVisualBar);
                    return;
                }
                item.block.removeAttribute('data-meowcad-injected');
            }

            // Pre-extract text preview only; re-resolve DOM optionElements on-demand on click
            // so Detached DOM references from previous slides are never retained across navigations.
            const previewExtracted = extractDataFromComponent(item);
            if (!previewExtracted) return;
            const extractedMeta = {
                type: previewExtracted.type,
                question: previewExtracted.question,
                options: previewExtracted.options,
                isMatching: previewExtracted.isMatching,
                imageUrl: previewExtracted.imageUrl,
                downloadUrl: previewExtracted.downloadUrl
            };

            const actionsDiv = document.createElement('div');
            actionsDiv.className = 'meowcad-actions visual-extractor-actions';
            injectedButtonsList.push(actionsDiv);
            actionsDiv.style.cssText = `
                display: flex; align-items: center; gap: 8px; margin: 10px 0;
                padding: 6px 10px; background: #0f172a; border: 1px solid rgba(255, 255, 255, 0.1);
                border-radius: 8px; width: fit-content; position: relative; z-index: 100;
            `;

            const btnStyle = `padding: 6px 12px; border-radius: 6px; border: none; font-size: 11px; font-weight: 500; cursor: pointer; display: flex; align-items: center; gap: 6px; transition: background 0.2s ease; color: white;`;

            const solveBtn = document.createElement('button');
            solveBtn.setAttribute('data-meowcad-role', 'solve');
            solveBtn.className = 'meowcad-solve-btn';
            solveBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg> Solve (AI)';
            solveBtn.style.cssText = btnStyle + 'background: #6366f1;';

            const copyBtn = document.createElement('button');
            copyBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> Copy';
            copyBtn.style.cssText = btnStyle + 'background: #334155; border: 1px solid rgba(255, 255, 255, 0.1);';

            const executeSolveAsync = async () => {
                if (!isContextValid()) {
                    alert("Extension context invalidated. Please reload.");
                    return { ok: false, mode: 'ai', error: 'Extension context invalidated.' };
                }

                // Resolve live DOM elements on-demand (avoids Detached DOM retention)
                const currentExtracted = extractDataFromComponent(item) || extractedMeta;

                if (window.meowToaster) window.meowToaster.show('NetAcad Pokoe Jos', 'Fetching AI response...');
                solveBtn.innerHTML = '⏳ Solving...';

                let aiOptions = currentExtracted.options || [];
                if (!currentExtracted.isMatching && currentExtracted.type !== 'MatchingDropdown' && aiOptions.length > 0 && !aiOptions[0].match(/^[A-Z][\.\)]/)) {
                    aiOptions = aiOptions.map((o, i) => `${String.fromCharCode(65 + i)}. ${o}`);
                }

                // Multimodal AI Vision: attach Base64 if question has a topology/diagram image
                const imageBase64 = currentExtracted.imageUrl
                    ? await extractImageAsBase64(currentExtracted.imageUrl)
                    : null;

                const res = await new Promise((resolve) => {
                    try {
                        chrome.runtime.sendMessage(
                            {
                                type: 'AI_SOLVE_REQUEST',
                                payload: {
                                    question: currentExtracted.question,
                                    options: aiOptions,
                                    imageUrl: currentExtracted.imageUrl || null,
                                    imageBase64: imageBase64 || null
                                }
                            },
                            (response) => {
                                const lastErr = chrome.runtime?.lastError;
                                if (lastErr) {
                                    resolve({
                                        success: false,
                                        error: `Extension connection error: ${lastErr.message || 'Service worker disconnected. Refresh page (F5).'}`
                                    });
                                    return;
                                }
                                resolve(response || { success: false, error: 'No response from background service worker.' });
                            }
                        );
                    } catch (err) {
                        resolve({ success: false, error: err?.message || 'Extension context error.' });
                    }
                });

                solveBtn.innerHTML = '✨ Solve (AI)';

                if (res?.success) {
                    if (window.meowToaster) window.meowToaster.show('AI Analysis', res.answer);

                    const settings = await chrome.storage.local.get(['responseLogic']);
                    const logic = settings?.responseLogic || 'letter-only';
                    if (logic !== 'letter-only') {
                        return { ok: true, mode: 'ai', clicked: false, nonLetterOnly: true, responseLogic: logic };
                    }

                    const clicked = await autoClickAiAnswer(
                        res.answer,
                        currentExtracted.optionElements || [],
                        item.element || item.block
                    );
                    return { ok: true, mode: 'ai', clicked };
                }

                const errMsg = res?.error || "Unknown";
                if (window.meowToaster) window.meowToaster.show('AI Error', errMsg);
                else alert("AI Error: " + errMsg);
                return { ok: false, mode: 'ai', error: errMsg };
            };

            solveBtn.__meowcadSolveAsync = executeSolveAsync;
            solveBtn.onclick = (e) => {
                e.preventDefault(); e.stopPropagation();
                executeSolveAsync();
            };

            copyBtn.onclick = (e) => {
                e.preventDefault(); e.stopPropagation();
                const live = extractDataFromComponent(item) || extractedMeta;
                let formatted = "";
                const imgText = live.imageUrl ? `\nImage URL: ${live.imageUrl}\n` : "";
                const downloadText = live.downloadUrl ? `\nDownload URL: ${live.downloadUrl}\n` : "";
                if (live.isMatching) {
                    formatted = `${live.question}${imgText}${downloadText}\n\n${live.options.join('\n')}`;
                } else {
                    formatted = `${live.question}${imgText}${downloadText}\n\nOptions:\n${live.options.map((o, i) => `${String.fromCharCode(65 + i)}. ${o}`).join('\n')}`;
                }
                copyToClipboard(formatted).then((result) => {
                    const old = copyBtn.innerHTML;
                    if (result?.ok) {
                        copyBtn.innerHTML = 'Copied! ✓';
                    } else {
                        copyBtn.innerHTML = 'Copy blocked';
                        window.meowToaster?.show(
                            'Clipboard',
                            result?.error || 'Clipboard permission denied or blocked by page.'
                        );
                    }
                    setTimeout(() => copyBtn.innerHTML = old, 2000);
                });
            };

            actionsDiv.appendChild(solveBtn);
            actionsDiv.appendChild(copyBtn);

            // Respect active Stealth Mode immediately on dynamic injection
            applyStealthToElement(actionsDiv);

            // Find the best target element for injection (works in Light DOM, Shadow DOM, and hybrid base-view)
            const compRoot = getRoot(item.element);
            const baseView =
                queryOneHybrid(item.element, 'base-view') ||
                deepHtmlSearch(item.element, 'base-view');
            const searchRoot = baseView ? getRoot(baseView) : compRoot;
            const targetRoots = [searchRoot, baseView, compRoot, item.element, blockRoot, item.block].filter(Boolean);

            const target =
                queryFirstAcrossRoots(targetRoots, '.mcq__prompt') ||
                queryFirstAcrossRoots(targetRoots, '.component__title') ||
                queryFirstAcrossRoots(targetRoots, '.matching-dropdown__label') ||
                queryFirstAcrossRoots(targetRoots, '.objectMatching-category-title') ||
                queryFirstAcrossRoots(targetRoots, '.question-text') ||
                queryFirstAcrossRoots(targetRoots, '.prompt') ||
                queryFirstAcrossRoots(targetRoots, 'p.component__body-inner.matching__body-inner') ||
                queryFirstAcrossRoots(targetRoots, '.mcq__body-inner') ||
                queryFirstAcrossRoots(targetRoots, '.matching__body-inner') ||
                queryFirstAcrossRoots(targetRoots, '.component__body-inner') ||
                queryFirstAcrossRoots(targetRoots, 'base-view');

            if (target && typeof target.after === 'function') {
                target.after(actionsDiv);
                item.block.setAttribute('data-meowcad-injected', 'true');
            } else {
                blockRoot.appendChild(actionsDiv);
                item.block.setAttribute('data-meowcad-injected', 'true');
            }
        });
    }

    function isExtensionOwnMutation(mutations) {
        if (!Array.isArray(mutations) || mutations.length === 0) return false;
        const isOwnNode = (node) => {
            if (!node || node.nodeType !== 1) return false;
            return (
                node.classList?.contains('meowcad-actions') ||
                node.classList?.contains('meow-toast') ||
                node.id === 'active-meow-toast' ||
                node.id === 'meow-toaster-styles' ||
                node.id === 'meowcad-styles' ||
                node.id?.startsWith?.('meowcad-actions-')
            );
        };
        return mutations.every((m) => {
            if (isOwnNode(m.target)) return true;
            const added = Array.from(m.addedNodes || []);
            const removed = Array.from(m.removedNodes || []);
            const touched = [...added, ...removed];
            return touched.length > 0 && touched.every(isOwnNode);
        });
    }

    function debouncedInjectButtons() {
        if (document.hidden) return;
        if (injectTimeout) clearTimeout(injectTimeout);
        injectTimeout = setTimeout(injectButtons, 280);
    }

    function observeAppRoot(appRoot) {
        if (!appRoot || appRoot === appRootObservedEl) return;
        appRootObservedEl = appRoot;

        const onMutate = (mutations) => {
            if (isExtensionOwnMutation(mutations)) return;
            debouncedInjectButtons();
        };

        new MutationObserver(onMutate).observe(appRoot, { childList: true, subtree: true });

        if (appRoot.shadowRoot) {
            new MutationObserver(onMutate).observe(appRoot.shadowRoot, { childList: true, subtree: true });
        }
    }

    function initializeSentinel() {
        const appRoot = document.querySelector("app-root");
        if (appRoot) {
            observeAppRoot(appRoot);
        }

        if (typeof window.sentinelInited !== 'undefined') return;
        window.sentinelInited = true;

        window.addEventListener('hashchange', () => {
            pruneDetachedVisualState();
            appRootObservedEl = document.querySelector("app-root") || null;
            debouncedInjectButtons();
        });

        // Throttled fallback polling (1800ms) skipping hidden tabs to preserve RAM & CPU
        setInterval(() => {
            if (document.hidden) return;
            const currentAppRoot = document.querySelector("app-root");
            if (currentAppRoot && currentAppRoot !== appRootObservedEl) {
                observeAppRoot(currentAppRoot);
            }
            debouncedInjectButtons();
        }, 1800);
        debouncedInjectButtons();
    }

    function startBodyObserver() {
        const targetNode = document.body || document.documentElement;
        if (!targetNode) return;
        const bodyObs = new MutationObserver((mutations) => {
            if (isExtensionOwnMutation(mutations)) return;
            if (autoInjectEnabled && mutations.some(m => Array.from(m.addedNodes).some(n => n.nodeName === 'APP-ROOT'))) {
                setTimeout(initializeSentinel, 300);
            }
        });
        bodyObs.observe(targetNode, { childList: true, subtree: targetNode === document.documentElement });
    }

    if (document.body) {
        startBodyObserver();
    } else {
        document.addEventListener('DOMContentLoaded', startBodyObserver, { once: true });
    }

    async function handleSolveAllVisual() {
        // Yield briefly so ui-manager.js (Native Solver) gets priority on module quizzes
        await new Promise(resolve => setTimeout(resolve, 90));
        if (isSolveAllRunning()) return;

        const hasPendingNative = () =>
            !!window.__meowcadComponentsLoading ||
            hasActiveNativeDomComponent();

        if (hasPendingNative()) {
            const waitStart = Date.now();
            while (Date.now() - waitStart < 2000) {
                if (isSolveAllRunning()) return;
                const nativeNow = deepHtmlSearch(document, '[id^="meowcad-actions-"]', false, Infinity);
                if (Array.isArray(nativeNow) && nativeNow.some(el => el && el.isConnected && !isOwnedByAnotherLoadedFrame(el))) {
                    cleanupVisualButtons();
                    return;
                }
                if (!window.__meowcadComponentsLoading && !hasActiveNativeDomComponent()) break;
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            if (isSolveAllRunning()) return;
            const nativeAfterWait = deepHtmlSearch(document, '[id^="meowcad-actions-"]', false, Infinity);
            if (Array.isArray(nativeAfterWait) && nativeAfterWait.some(el => el && el.isConnected && !isOwnedByAnotherLoadedFrame(el))) {
                cleanupVisualButtons();
                return;
            }
        }

        runAutoSolveAdvanceLoop({
            buttonSelector: '.visual-extractor-actions button[data-meowcad-role="solve"]',
            isAiModeResolver: async () => true,
            skipIfNativePresent: true
        });
    }

    chrome.runtime.onMessage.addListener((req) => {
        if (req.action === 'TOGGLE_IN_PAGE_BUTTONS') {
            autoInjectEnabled = req.enabled;
            if (autoInjectEnabled) initializeSentinel();
            else location.reload();
        }
        if (req.action === 'SOLVE_ALL_QUESTIONS') {
            handleSolveAllVisual();
        }
    });

})();
