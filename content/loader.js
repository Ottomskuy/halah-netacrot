(async () => {
    const srcStealth = chrome.runtime.getURL('content/stealth-manager.js');
    const srcContent = chrome.runtime.getURL('content/content.js');
    const srcUI = chrome.runtime.getURL('content/ui-manager.js');
    const srcToaster = chrome.runtime.getURL('content/ai-toaster.js');
    const srcWalkerShell = chrome.runtime.getURL('content/module-walker-shell.js');
    const srcWalkerPage = chrome.runtime.getURL('content/module-walker-page.js');
    
    const { initStealthMode } = await import(srcStealth);
    initStealthMode();

    await import(srcToaster);
    const { registerUIUpdater } = await import(srcContent);
    const { initUiManager, updateQuestions } = await import(srcUI);

    // Initialize UI Manager and connect it to content updates
    initUiManager();
    registerUIUpdater((questions) => {
        updateQuestions(questions);
    });

    // Initialize Auto-Complete Module (Orchestrator in top shell, Worker in Course content iframe)
    if (window === window.top) {
        const { initModuleWalkerShell } = await import(srcWalkerShell);
        initModuleWalkerShell();
    }
    const { initModuleWalkerPage } = await import(srcWalkerPage);
    initModuleWalkerPage();
})();
