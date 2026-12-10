function isRelevantNetAcadFrame(href = window.location?.href || '') {
    if (!href || typeof href !== 'string') return false;
    const lower = href.toLowerCase();
    if (
        lower === 'about:blank' ||
        lower.startsWith('about:') ||
        lower.startsWith('javascript:') ||
        lower.startsWith('data:') ||
        lower.startsWith('blob:')
    ) {
        return false;
    }
    try {
        const parsed = new URL(href);
        if (!/^https?:$/i.test(parsed.protocol)) return false;
        return /(^|\.)netacad\.(com|net)$/i.test(parsed.hostname);
    } catch (e) {
        return false;
    }
}

function waitForHead(timeoutMs = 5000) {
    if (document.head) return Promise.resolve(document.head);
    return new Promise((resolve) => {
        let settled = false;
        const done = () => {
            if (settled) return;
            settled = true;
            observer?.disconnect();
            clearTimeout(timer);
            document.removeEventListener('DOMContentLoaded', done);
            resolve(document.head || document.documentElement || null);
        };

        let observer = null;
        try {
            observer = new MutationObserver(() => {
                if (document.head) done();
            });
            observer.observe(document.documentElement || document, { childList: true, subtree: true });
        } catch (e) { }

        document.addEventListener('DOMContentLoaded', done, { once: true });
        const timer = setTimeout(done, timeoutMs);
    });
}

(async () => {
    // Skip blank or irrelevant subframes (about:blank, javascript:, third-party widgets)
    if (!isRelevantNetAcadFrame()) {
        return;
    }

    const srcStealth = chrome.runtime.getURL('content/stealth-manager.js');
    const srcContent = chrome.runtime.getURL('content/content.js');
    const srcUI = chrome.runtime.getURL('content/ui-manager.js');
    const srcToaster = chrome.runtime.getURL('content/ai-toaster.js');
    const srcWalkerShell = chrome.runtime.getURL('content/module-walker-shell.js');
    const srcWalkerPage = chrome.runtime.getURL('content/module-walker-page.js');
    const isTopFrame = window === window.top;

    const logImportError = (label, src, err) => {
        console.error(`[NetAcad Pokoe Jos] Failed to load ${label} (${src}):`, err?.message || err);
    };

    // 1. Register Module Walker listeners immediately at document_start
    //    (Shell orchestrator only in top frame; Page worker only in Course content iframe)
    const loadWalker = async () => {
        if (isTopFrame) {
            try {
                const { initModuleWalkerShell } = await import(srcWalkerShell);
                initModuleWalkerShell();
            } catch (err) {
                logImportError('module-walker-shell.js', srcWalkerShell, err);
            }
        } else {
            try {
                const { initModuleWalkerPage } = await import(srcWalkerPage);
                initModuleWalkerPage();
            } catch (err) {
                logImportError('module-walker-page.js', srcWalkerPage, err);
            }
        }
    };

    const loadStealth = async () => {
        try {
            const { initStealthMode } = await import(srcStealth);
            initStealthMode();
        } catch (err) {
            logImportError('stealth-manager.js', srcStealth, err);
        }
    };

    await Promise.all([loadWalker(), loadStealth()]);

    // 2. Ensure document.head exists before importing UI modules that append <style>
    await waitForHead();

    try {
        await import(srcToaster);
    } catch (err) {
        logImportError('ai-toaster.js', srcToaster, err);
    }

    // 3. Initialize UI Manager FIRST so Native Solver holds priority over visual-extractor fallback
    let updateQuestionsFn = null;
    try {
        const { initUiManager, updateQuestions } = await import(srcUI);
        initUiManager();
        updateQuestionsFn = updateQuestions;
    } catch (err) {
        logImportError('ui-manager.js', srcUI, err);
    }

    try {
        const { registerUIUpdater } = await import(srcContent);
        if (typeof updateQuestionsFn === 'function') {
            registerUIUpdater((questions) => {
                updateQuestionsFn(questions);
            });
        }
    } catch (err) {
        logImportError('content.js', srcContent, err);
    }
})();
