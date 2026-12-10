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
    const srcStealth = chrome.runtime.getURL('content/stealth-manager.js');
    const srcContent = chrome.runtime.getURL('content/content.js');
    const srcUI = chrome.runtime.getURL('content/ui-manager.js');
    const srcToaster = chrome.runtime.getURL('content/ai-toaster.js');
    const srcWalkerShell = chrome.runtime.getURL('content/module-walker-shell.js');
    const srcWalkerPage = chrome.runtime.getURL('content/module-walker-page.js');
    const isTopFrame = window === window.top;

    const logImportError = (label, src, err) => {
        console.error(
            `[ModuleWalker] Failed to import/init ${label} (${src}):`,
            err?.message || err,
            err?.stack || ''
        );
    };

    // 1. Register Auto-Complete Module listeners FIRST at document_start
    //    so frame reloads immediately answer PING_PAGE_WORKER (postMessage + chrome.runtime)
    if (isTopFrame) {
        try {
            const { initModuleWalkerShell } = await import(srcWalkerShell);
            initModuleWalkerShell();
            console.log('[ModuleWalker] Shell orchestrator ready (top frame):', window.location.href);
        } catch (err) {
            logImportError('module-walker-shell.js', srcWalkerShell, err);
        }
    } else {
        try {
            const { initModuleWalkerPage } = await import(srcWalkerPage);
            initModuleWalkerPage();
            console.log('[ModuleWalker] Page worker ready (iframe):', window.location.href);
        } catch (err) {
            logImportError('module-walker-page.js', srcWalkerPage, err);
        }
    }

    // 2. Stealth manager (safe at document_start)
    try {
        const { initStealthMode } = await import(srcStealth);
        initStealthMode();
    } catch (err) {
        logImportError('stealth-manager.js', srcStealth, err);
    }

    // 3. Load content.js early so componentsUrl interceptor is registered immediately
    let registerUIUpdater = null;
    try {
        const contentMod = await import(srcContent);
        registerUIUpdater = contentMod.registerUIUpdater;
    } catch (err) {
        logImportError('content.js', srcContent, err);
    }

    // 4. Wait until document.head exists before importing UI modules that inject <style> tags
    await waitForHead();

    try {
        await import(srcToaster);
    } catch (err) {
        logImportError('ai-toaster.js', srcToaster, err);
    }

    try {
        const { initUiManager, updateQuestions } = await import(srcUI);
        initUiManager();
        if (typeof registerUIUpdater === 'function') {
            registerUIUpdater((questions) => {
                updateQuestions(questions);
            });
        }
    } catch (err) {
        logImportError('ui-manager.js', srcUI, err);
    }
})();
