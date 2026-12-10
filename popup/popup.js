document.addEventListener('DOMContentLoaded', () => {
    // UI Elements
    const aiToggle = document.getElementById('toggle-ai');
    const autoSolveToggle = document.getElementById('toggle-auto-solve');
    const btnSolveAll = document.getElementById('btn-solve-all');
    const btnSolveAllIcon = document.getElementById('btn-solve-all-icon');
    const btnSolveAllLabel = btnSolveAll?.querySelector('.btn-solve-all-label');
    const solveAllProgressEl = document.getElementById('solve-all-progress');
    const btnWalkModule = document.getElementById('btn-walk-module');
    const btnWalkModuleIcon = document.getElementById('btn-walk-module-icon');
    const btnWalkModuleLabel = btnWalkModule?.querySelector('.btn-walk-module-label');
    const walkerProgressEl = document.getElementById('walker-progress');
    const stealthBar = document.getElementById('stealth-shortcut-bar');
    const stealthStateEl = document.getElementById('stealth-state');
    const settingsModal = document.getElementById('settings-modal');

    const ICON_SOLVE_ALL = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>';
    const ICON_WALK_PLAY = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polygon points="5 3 19 12 5 21 5 3"/></svg>';
    const ICON_STOP_SOLVE = '<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none"><rect x="5" y="5" width="14" height="14" rx="2.5"/></svg>';
    let isSolvingAllActive = false;
    let isWalkingModuleActive = false;
    let solveAllStartFallbackTimer = null;
    let walkerStartFallbackTimer = null;
    
    const btnOpenSettings = document.getElementById('btn-open-settings');
    const btnCloseSettings = document.getElementById('btn-close-settings');
    const btnCancelSettings = document.getElementById('btn-cancel-settings');
    const btnSaveSettings = document.getElementById('btn-save-settings');
    
    const revealBtn = document.getElementById('btn-reveal');
    const apiKeyInput = document.getElementById('input-api-key');
    const providerSelect = document.getElementById('select-provider');
    const modelSelect = document.getElementById('select-model');
    const responseLogicSelect = document.getElementById('select-response-logic');

    const modelsByProvider = {
        openai: [
            { id: 'gpt-4o-mini', name: 'GPT-4o Mini (Default)' },
            { id: 'gpt-4o', name: 'GPT-4o (Newest)' },
            { id: 'gpt-4-turbo', name: 'GPT-4 Turbo' }
        ],
        gemini: [
            { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash (Recommended)' },
            { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
            { id: 'gemini-2.0-flash', name: 'Gemini 2.0 Flash' }
        ],
        deepseek: [
            { id: 'deepseek-chat', name: 'DeepSeek Chat (V3)' }
        ]
    };

    const defaultModelByProvider = {
        openai: 'gpt-4o-mini',
        gemini: 'gemini-2.5-flash',
        deepseek: 'deepseek-chat'
    };

    // ── Load saved states ──
    const updateStealthIndicator = (enabled) => {
        if (!stealthBar || !stealthStateEl) return;
        stealthBar.classList.toggle('active', !!enabled);
        stealthStateEl.textContent = enabled ? '• HIDDEN' : '';
    };

    const syncActionButtonsDisabled = () => {
        if (btnSolveAll) btnSolveAll.disabled = isWalkingModuleActive;
        if (btnWalkModule) btnWalkModule.disabled = isSolvingAllActive;
    };

    const updateSolveAllUi = (isSolving, statusText = '') => {
        isSolvingAllActive = !!isSolving;
        if (solveAllStartFallbackTimer) {
            clearTimeout(solveAllStartFallbackTimer);
            solveAllStartFallbackTimer = null;
        }
        if (!btnSolveAll) return;

        btnSolveAll.classList.remove('solving');

        if (isSolvingAllActive) {
            btnSolveAll.classList.add('is-stopping');
            if (btnSolveAllIcon) btnSolveAllIcon.innerHTML = ICON_STOP_SOLVE;
            if (btnSolveAllLabel) btnSolveAllLabel.textContent = 'Stop Solving';
            if (solveAllProgressEl) {
                solveAllProgressEl.textContent = statusText || 'Auto-solving... (Press Esc to stop)';
                solveAllProgressEl.classList.add('visible');
            }
        } else {
            btnSolveAll.classList.remove('is-stopping');
            if (btnSolveAllIcon) btnSolveAllIcon.innerHTML = ICON_SOLVE_ALL;
            if (btnSolveAllLabel) btnSolveAllLabel.textContent = 'Solve All';
            if (solveAllProgressEl) {
                if (statusText) {
                    solveAllProgressEl.textContent = statusText;
                    solveAllProgressEl.classList.add('visible');
                } else {
                    solveAllProgressEl.textContent = '';
                    solveAllProgressEl.classList.remove('visible');
                }
            }
        }
        syncActionButtonsDisabled();
    };

    const updateWalkerUi = (isWalking, statusText = '') => {
        isWalkingModuleActive = !!isWalking;
        if (walkerStartFallbackTimer) {
            clearTimeout(walkerStartFallbackTimer);
            walkerStartFallbackTimer = null;
        }
        if (!btnWalkModule) return;

        btnWalkModule.classList.remove('walking-start');

        if (isWalkingModuleActive) {
            btnWalkModule.classList.add('is-stopping');
            if (btnWalkModuleIcon) btnWalkModuleIcon.innerHTML = ICON_STOP_SOLVE;
            if (btnWalkModuleLabel) btnWalkModuleLabel.textContent = 'Stop Module Walker';
            if (walkerProgressEl) {
                walkerProgressEl.textContent = statusText || 'Auto-completing module... (Esc to stop)';
                walkerProgressEl.classList.add('visible', 'running');
            }
        } else {
            btnWalkModule.classList.remove('is-stopping');
            if (btnWalkModuleIcon) btnWalkModuleIcon.innerHTML = ICON_WALK_PLAY;
            if (btnWalkModuleLabel) btnWalkModuleLabel.textContent = 'Auto-Complete Module';
            if (walkerProgressEl) {
                walkerProgressEl.classList.remove('running');
                if (statusText) {
                    walkerProgressEl.textContent = statusText;
                    walkerProgressEl.classList.add('visible');
                } else {
                    walkerProgressEl.textContent = '';
                    walkerProgressEl.classList.remove('visible');
                }
            }
        }
        syncActionButtonsDisabled();
    };

    chrome.storage.local.get(
        ['autoSolveEnabled', 'aiModeEnabled', 'stealthMode', 'isSolvingAll', 'solveAllStatus', 'isWalkingModule', 'walkerStatus', 'apiKey', 'aiProvider', 'aiModel', 'responseLogic'],
        (result) => {
            if (autoSolveToggle) autoSolveToggle.checked = result.autoSolveEnabled ?? true;
            if (aiToggle) aiToggle.checked = result.aiModeEnabled ?? false;
            updateStealthIndicator(!!result.stealthMode);
            updateSolveAllUi(!!result.isSolvingAll, result.solveAllStatus || '');
            updateWalkerUi(!!result.isWalkingModule, result.walkerStatus || '');
            
            // Settings Modal fields
            if (apiKeyInput) apiKeyInput.value = result.apiKey || '';
            if (providerSelect) {
                providerSelect.value = result.aiProvider || 'openai';
                updateModelList(providerSelect.value, result.aiModel);
            }
            if (responseLogicSelect) {
                responseLogicSelect.value = result.responseLogic || 'letter-only';
            }
        }
    );

    chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== 'local') return;
        if (Object.prototype.hasOwnProperty.call(changes, 'stealthMode')) {
            updateStealthIndicator(!!changes.stealthMode.newValue);
        }
        if (
            Object.prototype.hasOwnProperty.call(changes, 'isSolvingAll') ||
            Object.prototype.hasOwnProperty.call(changes, 'solveAllStatus')
        ) {
            chrome.storage.local.get(['isSolvingAll', 'solveAllStatus'], (res) => {
                updateSolveAllUi(!!res?.isSolvingAll, res?.solveAllStatus || '');
            });
        }
        if (
            Object.prototype.hasOwnProperty.call(changes, 'isWalkingModule') ||
            Object.prototype.hasOwnProperty.call(changes, 'walkerStatus')
        ) {
            chrome.storage.local.get(['isWalkingModule', 'walkerStatus'], (res) => {
                updateWalkerUi(!!res?.isWalkingModule, res?.walkerStatus || '');
            });
        }
    });

    // ── Modal Logic ──
    const openModal = () => {
        settingsModal.classList.add('open');
        // Reload settings to ensure sync
        chrome.storage.local.get(['apiKey', 'aiProvider', 'aiModel', 'responseLogic'], (result) => {
            apiKeyInput.value = result.apiKey || '';
            providerSelect.value = result.aiProvider || 'openai';
            updateModelList(providerSelect.value, result.aiModel);
            if (responseLogicSelect) {
                responseLogicSelect.value = result.responseLogic || 'letter-only';
            }
        });
    };

    const closeModal = () => {
        settingsModal.classList.remove('open');
    };

    btnOpenSettings?.addEventListener('click', openModal);
    btnCloseSettings?.addEventListener('click', closeModal);
    btnCancelSettings?.addEventListener('click', closeModal);

    // Close on overlay click (outside the card)
    settingsModal?.addEventListener('click', (e) => {
        if (e.target === settingsModal) closeModal();
    });

    // ── Provider/Model Logic ──
    function updateModelList(provider, selectedModel) {
        if (!modelSelect || !modelsByProvider[provider]) return;

        const targetModel = selectedModel || defaultModelByProvider[provider];
        modelSelect.innerHTML = '';
        modelsByProvider[provider].forEach(model => {
            const option = document.createElement('option');
            option.value = model.id;
            option.textContent = model.name;
            if (model.id === targetModel) option.selected = true;
            modelSelect.appendChild(option);
        });
    }

    providerSelect?.addEventListener('change', () => {
        updateModelList(providerSelect.value);
    });

    // ── Save Logic ──
    btnSaveSettings?.addEventListener('click', () => {
        const settings = {
            apiKey: apiKeyInput.value,
            aiProvider: providerSelect.value,
            aiModel: modelSelect.value,
            responseLogic: responseLogicSelect ? responseLogicSelect.value : 'letter-only'
        };

        chrome.storage.local.set(settings, () => {
            // Optional: Provide feedback (e.g., change btn text briefly)
            btnSaveSettings.textContent = 'Saved! ✓';
            btnSaveSettings.style.background = '#10b981';
            
            setTimeout(() => {
                btnSaveSettings.textContent = 'Save Settings';
                btnSaveSettings.style.background = '';
                closeModal();
            }, 800);
        });
    });

    // ── Main Dashboard Toggles ──
    aiToggle?.addEventListener('change', () => {
        const enabled = aiToggle.checked;
        chrome.storage.local.set({ aiModeEnabled: enabled });
        broadcast('TOGGLE_AI_MODE', enabled);
    });

    autoSolveToggle?.addEventListener('change', () => {
        const enabled = autoSolveToggle.checked;
        chrome.storage.local.set({ autoSolveEnabled: enabled });
        broadcast('TOGGLE_IN_PAGE_BUTTONS', enabled);
    });

    // ── Solve All / Stop Solving Action ──
    btnSolveAll?.addEventListener('click', () => {
        if (isSolvingAllActive) {
            chrome.storage.local.set({ isSolvingAll: false, solveAllStatus: '' });
            chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
                if (tabs[0]?.id) {
                    chrome.tabs.sendMessage(tabs[0].id, { action: 'STOP_SOLVE_ALL' }).catch(() => { });
                }
            });
            updateSolveAllUi(false, '');
            return;
        }

        if (isWalkingModuleActive) return;

        chrome.storage.local.set({ solveAllStatus: '' });
        btnSolveAll.classList.add('solving');
        if (btnSolveAllLabel) btnSolveAllLabel.textContent = 'Starting...';

        // If no frame starts the loop (e.g. not on a quiz page), smoothly reset and keep any status message
        if (solveAllStartFallbackTimer) clearTimeout(solveAllStartFallbackTimer);
        solveAllStartFallbackTimer = setTimeout(() => {
            if (!isSolvingAllActive) {
                chrome.storage.local.get(['solveAllStatus'], (res) => {
                    const fallbackMsg = res?.solveAllStatus || 'Tidak ada soal aktif. Pastikan berada di halaman kuis/exam NetAcad.';
                    updateSolveAllUi(false, fallbackMsg);
                });
            }
        }, 1400);

        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            const tab = tabs?.[0];
            if (!tab?.id) {
                updateSolveAllUi(false, 'Tab aktif tidak ditemukan.');
                return;
            }
            const tabUrl = tab.url || '';
            if (tabUrl && !/^https:\/\/([^/]+\.)?netacad\.(com|net)\b/i.test(tabUrl)) {
                updateSolveAllUi(false, 'Buka halaman kuis/exam NetAcad terlebih dahulu.');
                return;
            }
            chrome.tabs.sendMessage(tab.id, { action: 'SOLVE_ALL_QUESTIONS' }).catch(() => {
                updateSolveAllUi(false, 'Refresh halaman NetAcad (F5) terlebih dahulu.');
            });
        });
    });

    // ── Auto-Complete Module / Stop Walker Action ──
    btnWalkModule?.addEventListener('click', () => {
        if (isWalkingModuleActive) {
            chrome.storage.local.set({ isWalkingModule: false, walkerStatus: '' });
            chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
                if (tabs[0]?.id) {
                    chrome.tabs.sendMessage(tabs[0].id, {
                        type: 'STOP_MODULE_WALKER',
                        action: 'STOP_MODULE_WALKER'
                    }).catch(() => { });
                }
            });
            updateWalkerUi(false, '');
            return;
        }

        if (isSolvingAllActive) return;

        chrome.storage.local.set({ walkerStatus: '' });
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            if (tabs[0]?.id) {
                chrome.tabs.sendMessage(tabs[0].id, {
                    type: 'START_MODULE_WALKER',
                    action: 'START_MODULE_WALKER'
                }).catch(() => { });
            }
        });

        btnWalkModule.classList.add('walking-start');
        if (btnWalkModuleLabel) btnWalkModuleLabel.textContent = 'Starting...';

        if (walkerStartFallbackTimer) clearTimeout(walkerStartFallbackTimer);
        walkerStartFallbackTimer = setTimeout(() => {
            if (!isWalkingModuleActive) {
                chrome.storage.local.get(['walkerStatus'], (res) => {
                    updateWalkerUi(false, res?.walkerStatus || '');
                });
            }
        }, 1400);
    });

    function broadcast(action, enabled) {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
            if (tabs[0]?.id) {
                chrome.tabs.sendMessage(tabs[0].id, { action, enabled }).catch(() => { });
            }
        });
    }

    // ── Reveal / hide API key ──
    revealBtn?.addEventListener('click', () => {
        const isHidden = apiKeyInput.type === 'password';
        apiKeyInput.type = isHidden ? 'text' : 'password';
    });
});
