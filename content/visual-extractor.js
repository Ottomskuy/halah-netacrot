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
                    if (tagName === 'object-matching-view') type = 'Matching';
                    else if (tagName === 'matching-view' || tagName === 'matching-graphic-view') type = 'MatchingDropdownNew';
                    else if (tagName === 'table-dropdown-view') type = 'MatchingDropdown';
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
            let answerEls = queryAllAcrossRoots(compRoots, ".mcq__item-text-inner, .gmcq__item-text-inner");

            if (answerEls.length === 0) {
                answerEls = queryAllAcrossRoots(compRoots, ".mcq__item-label, .gmcq__item-label, .js-item-label");
            }

            if (answerEls.length === 0) {
                answerEls = deepHtmlSearch(component, ".mcq__item-text-inner, .gmcq__item-text-inner", false, Infinity);
                if (answerEls.length === 0) {
                    answerEls = deepHtmlSearch(component, ".mcq__item-label, .gmcq__item-label, .js-item-label", false, Infinity);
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
            let categoryItems = queryAllAcrossRoots(compRoots, ".objectMatching-category-item");
            if (categoryItems.length === 0) {
                categoryItems = deepHtmlSearch(component, ".objectMatching-category-item", false, Infinity);
            }

            let optionItems = queryAllAcrossRoots(compRoots, ".objectMatching-option-item");
            if (optionItems.length === 0) {
                optionItems = deepHtmlSearch(component, ".objectMatching-option-item", false, Infinity);
            }

            const categories = categoryItems.map(el => {
                const elRoot = getRoot(el);
                const label = elRoot.querySelector?.(".category-item-number")?.innerText?.trim() || "";
                const text = elRoot.querySelector?.(".category-item-text")?.innerText?.trim() || "";
                return text ? `${label}) ${text}` : "";
            }).filter(t => t);

            const options = optionItems.map((el, i) => {
                const elRoot = getRoot(el);
                const text = elRoot.querySelector?.(".category-item-text")?.innerText?.trim() || "";
                const letter = String.fromCharCode(65 + i);
                return text ? `${letter}) ${text}` : "";
            }).filter(t => t);

            if (categories.length > 0 || options.length > 0) {
                answers = ["CATEGORIES:", ...categories, "", "POSSIBILITIES:", ...options];
            }
        } else if (item.type === 'MatchingDropdown') {
            let dropdowns = queryAllHybrid(item.block, "matching-dropdown-view");
            if (dropdowns.length === 0) {
                dropdowns = deepHtmlSearch(item.block, "matching-dropdown-view", false, Infinity);
            }
            if (dropdowns.length > 0) {
                answers = Array.from(dropdowns).map((d, i) => {
                    let labelText = `Item ${i + 1}`;
                    const label = queryOneHybrid(d, ".matching-dropdown__label, .label");
                    if (label) labelText = (label.innerText || label.textContent || "").trim();
                    if (labelText.startsWith("Item") && d.previousElementSibling) {
                        labelText = (d.previousElementSibling.innerText || d.previousElementSibling.textContent || "").trim();
                    }
                    return `${String.fromCharCode(65 + i)}) ${labelText}`;
                });
                answers = ["Items to match:", ...answers, "(Select the correct category for each)"];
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
        // Always prioritize Async Clipboard API (safe against Secure Exam `disableEvents()` which blocks `copy` / `execCommand`)
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            try {
                await navigator.clipboard.writeText(text);
                return { ok: true };
            } catch (err) {
                return {
                    ok: false,
                    error: err?.message || 'Clipboard permission denied or blocked by browser.'
                };
            }
        }

        // Legacy fallback only when navigator.clipboard.writeText is unavailable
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

    function injectButtons() {
        if (!autoInjectEnabled) return;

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
            // Perfect cleanup using tracked buttons
            injectedButtonsList.forEach(btn => btn.remove());
            injectedButtonsList = [];

            // Cleanup markers just in case
            activeQuestions.forEach(item => {
                item.block.removeAttribute('data-meowcad-injected');
            });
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

            // PRE-EXTRACT DATA (Reference strategy)
            const extracted = extractDataFromComponent(item);
            if (!extracted) return;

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
            solveBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg> Solve';
            solveBtn.style.cssText = btnStyle + 'background: #6366f1;';

            const copyBtn = document.createElement('button');
            copyBtn.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg> Copy';
            copyBtn.style.cssText = btnStyle + 'background: #334155; border: 1px solid rgba(255, 255, 255, 0.1);';

            const executeSolveAsync = async () => {
                if (!isContextValid()) {
                    alert("Extension context invalidated. Please reload.");
                    return { ok: false, mode: 'ai', error: 'Extension context invalidated.' };
                }

                // Refresh live DOM references if any option element disconnected since pre-extraction
                let currentExtracted = extracted;
                if (
                    extracted.type === 'MCQ' &&
                    (!extracted.optionElements?.length || extracted.optionElements.some(el => !el?.isConnected))
                ) {
                    const refreshed = extractDataFromComponent(item);
                    if (refreshed) currentExtracted = refreshed;
                }

                if (window.meowToaster) window.meowToaster.show('NetAcad Pokoe Jos', 'Fetching AI response...');
                solveBtn.innerHTML = '⏳ Solving...';

                let aiOptions = currentExtracted.options;
                if (!currentExtracted.isMatching && currentExtracted.type !== 'MatchingDropdown' && currentExtracted.options.length > 0 && !currentExtracted.options[0].match(/^[A-Z]\)/)) {
                    aiOptions = currentExtracted.options.map((o, i) => `${String.fromCharCode(65 + i)}. ${o}`);
                }

                const res = await new Promise((resolve) => {
                    try {
                        chrome.runtime.sendMessage(
                            {
                                type: 'AI_SOLVE_REQUEST',
                                payload: { question: currentExtracted.question, options: aiOptions }
                            },
                            (response) => {
                                const lastErr = chrome.runtime?.lastError;
                                if (lastErr) {
                                    resolve({
                                        success: false,
                                        error: `Extension connection error: ${lastErr.message || 'Service worker disconnected. Refresh halaman (F5).'}`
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

                solveBtn.innerHTML = '✨ Solve';

                if (res?.success) {
                    if (window.meowToaster) window.meowToaster.show('AI Analysis', res.answer);

                    const settings = await chrome.storage.local.get(['responseLogic']);
                    const logic = settings?.responseLogic || 'letter-only';
                    if (logic !== 'letter-only') {
                        return { ok: true, mode: 'ai', clicked: false, nonLetterOnly: true, responseLogic: logic };
                    }

                    let clicked = false;
                    if (!currentExtracted.isMatching && currentExtracted.optionElements?.length > 0) {
                        clicked = await autoClickAiAnswer(res.answer, currentExtracted.optionElements);
                    }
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
                let formatted = "";
                const imgText = extracted.imageUrl ? `\nImage URL: ${extracted.imageUrl}\n` : "";
                const downloadText = extracted.downloadUrl ? `\nDownload URL: ${extracted.downloadUrl}\n` : "";
                if (extracted.isMatching) {
                    formatted = `${extracted.question}${imgText}${downloadText}\n\n${extracted.options.join('\n')}`;
                } else {
                    formatted = `${extracted.question}${imgText}${downloadText}\n\nOptions:\n${extracted.options.map((o, i) => `${String.fromCharCode(65 + i)}. ${o}`).join('\n')}`;
                }
                copyToClipboard(formatted).then((result) => {
                    const old = copyBtn.innerHTML;
                    if (result?.ok) {
                        copyBtn.innerHTML = 'Copied! ✓';
                    } else {
                        copyBtn.innerHTML = 'Copy blocked';
                        window.meowToaster?.show(
                            'Clipboard',
                            result?.error || 'Izin clipboard ditolak atau diblokir oleh halaman.'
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

    function debouncedInjectButtons() {
        if (injectTimeout) clearTimeout(injectTimeout);
        injectTimeout = setTimeout(injectButtons, 200);
    }

    function observeAppRoot(appRoot) {
        if (!appRoot || appRoot === appRootObservedEl) return;
        appRootObservedEl = appRoot;

        // Observe Light DOM children (e.g. SPA <page-view> swaps in NetAcad sgpulse player)
        new MutationObserver(() => debouncedInjectButtons()).observe(appRoot, { childList: true, subtree: true });

        // Also observe shadowRoot if this version of app-root uses Shadow DOM
        if (appRoot.shadowRoot) {
            new MutationObserver(() => debouncedInjectButtons()).observe(appRoot.shadowRoot, { childList: true, subtree: true });
        }
    }

    function initializeSentinel() {
        const appRoot = document.querySelector("app-root");
        if (appRoot) {
            observeAppRoot(appRoot);
        }

        if (typeof window.sentinelInited !== 'undefined') return;
        window.sentinelInited = true;

        // SPA chapter changes inside Course content iframe use hash routing (#/courses/.../id/<pageUuid>)
        window.addEventListener('hashchange', () => debouncedInjectButtons());

        // Final Exam & nested Shadow DOM mode relies on this interval because MutationObserver
        // cannot detect DOM changes deep inside nested shadow roots.
        setInterval(() => {
            const currentAppRoot = document.querySelector("app-root");
            if (currentAppRoot && currentAppRoot !== appRootObservedEl) {
                observeAppRoot(currentAppRoot);
            }
            debouncedInjectButtons();
        }, 500);
        debouncedInjectButtons();
    }

    function startBodyObserver() {
        const targetNode = document.body || document.documentElement;
        if (!targetNode) return;
        const bodyObs = new MutationObserver((mutations) => {
            if (autoInjectEnabled && mutations.some(m => Array.from(m.addedNodes).some(n => n.nodeName === 'APP-ROOT'))) {
                setTimeout(initializeSentinel, 500);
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
        // Yield briefly so ui-manager.js (Native Solver) always gets priority on module quizzes
        await new Promise(resolve => setTimeout(resolve, 90));
        if (isSolveAllRunning()) return;

        // If components.json is actively loading or native components are present on this page,
        // wait for Native buttons (`[id^="meowcad-actions-"]`) before falling back to Visual AI
        const hasPendingNative = () =>
            !!window.__meowcadComponentsLoading ||
            hasActiveNativeDomComponent();

        if (hasPendingNative()) {
            const waitStart = Date.now();
            while (Date.now() - waitStart < 2000) {
                if (isSolveAllRunning()) return;
                const nativeNow = deepHtmlSearch(document, '[id^="meowcad-actions-"]', false, Infinity);
                if (Array.isArray(nativeNow) && nativeNow.some(el => el && el.isConnected && !isOwnedByAnotherLoadedFrame(el))) {
                    return;
                }
                if (!window.__meowcadComponentsLoading && !hasActiveNativeDomComponent()) break;
                await new Promise(resolve => setTimeout(resolve, 100));
            }
            if (isSolveAllRunning()) return;
            const nativeAfterWait = deepHtmlSearch(document, '[id^="meowcad-actions-"]', false, Infinity);
            if (Array.isArray(nativeAfterWait) && nativeAfterWait.some(el => el && el.isConnected && !isOwnedByAnotherLoadedFrame(el))) {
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
