/* ─── First Install Welcome & Defaults ───────── */

chrome.runtime.onInstalled.addListener(({ reason }) => {
    if (reason === chrome.runtime.OnInstalledReason.INSTALL) {
        chrome.storage.local.get(['autoSolveEnabled'], (res) => {
            if (typeof res?.autoSolveEnabled !== 'boolean') {
                chrome.storage.local.set({ autoSolveEnabled: true });
            }
        });
        chrome.tabs.create({ url: 'https://gkjumatankhbg.netlify.app/' });
    }
});

/* ─── AI Logic ─────────────────────────────── */

const AI_PROVIDERS = {
    chatgpt: 'https://api.openai.com/v1/chat/completions',
    deepseek: 'https://api.deepseek.com/v1/chat/completions',
    gemini: (model) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
};

export async function parseJsonResponseSafely(response, providerLabel = 'AI') {
    const status = response?.status ?? 0;
    let rawText = '';
    try {
        rawText = await response.text();
    } catch (e) {
        throw new Error(`${providerLabel} gagal membaca respons (HTTP ${status}): ${e?.message || 'Network error'}`);
    }

    let json = null;
    if (rawText) {
        try {
            json = JSON.parse(rawText);
        } catch (e) {
            json = null;
        }
    }

    if (json && json.error) {
        throw new Error(json.error.message || `${providerLabel} API Error (HTTP ${status})`);
    }

    if (!response.ok) {
        const snippet = rawText
            .replace(/<[^>]*>/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 140);
        const detail = snippet || response.statusText || 'Request failed';
        throw new Error(`${providerLabel} HTTP ${status}: ${detail}`);
    }

    if (!json || typeof json !== 'object') {
        throw new Error(`${providerLabel} mengembalikan respons non-JSON (HTTP ${status}). Periksa koneksi/proxy/Brave Shields.`);
    }

    return json;
}

export async function fetchAiAnswer(payload) {
    const settings = await chrome.storage.local.get(['apiKey', 'aiProvider', 'aiModel', 'responseLogic']);
    const { apiKey, aiProvider, aiModel, responseLogic } = settings;

    const provider = aiProvider || 'openai';
    const defaultModel =
        provider === 'deepseek'
            ? 'deepseek-chat'
            : provider === 'gemini'
                ? 'gemini-2.5-flash'
                : 'gpt-4o-mini';
    const model = aiModel || defaultModel;

    if (!apiKey || !String(apiKey).trim()) {
        throw new Error('API Key missing. Please set it in settings.');
    }

    const prompt = buildPrompt(payload, responseLogic || 'letter-only');

    // OpenAI Compatible
    if (provider === 'openai' || provider === 'deepseek' || provider === 'chatgpt') {
        const providerLabel = provider === 'deepseek' ? 'DeepSeek' : 'OpenAI';
        let response;
        try {
            response = await fetch(provider === 'deepseek' ? AI_PROVIDERS.deepseek : AI_PROVIDERS.chatgpt, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Authorization': `Bearer ${String(apiKey).trim()}`
                },
                body: JSON.stringify({
                    model: model,
                    messages: [{ role: 'user', content: prompt }],
                    temperature: 0.2
                })
            });
        } catch (err) {
            throw new Error(`${providerLabel} network error: ${err?.message || 'Failed to fetch'}. Periksa internet/proxy/Brave Shields.`);
        }

        const json = await parseJsonResponseSafely(response, providerLabel);
        const content = json?.choices?.[0]?.message?.content;
        if (!content) {
            throw new Error(`${providerLabel} returned an empty response.`);
        }
        return content;
    }

    // Google Gemini
    if (provider === 'gemini') {
        const url = `${AI_PROVIDERS.gemini(model)}?key=${encodeURIComponent(String(apiKey).trim())}`;
        let response;
        try {
            response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ parts: [{ text: prompt }] }],
                    generationConfig: { temperature: 0.2 }
                })
            });
        } catch (err) {
            throw new Error(`Gemini network error: ${err?.message || 'Failed to fetch'}. Periksa internet/proxy/Brave Shields.`);
        }

        const json = await parseJsonResponseSafely(response, 'Gemini');

        if (!json.candidates || json.candidates.length === 0) {
            throw new Error('Gemini did not return any answer (safety filters might have blocked it).');
        }

        const content = json.candidates[0].content;
        if (!content || !content.parts || content.parts.length === 0) {
            throw new Error('Gemini returned an empty response.');
        }

        return content.parts[0].text;
    }

    throw new Error(`Provider ${provider} not supported yet.`);
}

function buildPrompt(data, logic) {
    let instruction = '';
    const safeLogic = logic ? logic.toString().toUpperCase() : 'LETTER-ONLY';
    const isMatching = (data.options || []).some(o =>
        typeof o === 'string' && (o.toUpperCase().includes('CATEGORIES:') || o.toUpperCase().includes('ITEMS TO MATCH:'))
    );

    // Scrub distracting "not all options used" phrases
    const cleanQuestion = data.question.replace(/\(Les options ne sont pas toutes utilisées\.?\)/gi, '')
        .replace(/\(Not all options are used\.?\)/gi, '')
        .trim();

    if (isMatching) {
        switch (safeLogic) {
            case 'BRIEF': instruction = 'Provide the correct matching pairs (e.g., Category A -> Possibility B). IMPORTANT: Match EVERY category provided. No explanation.'; break;
            case 'LETTER-ONLY': instruction = 'CRITICAL: Output ONLY the correct matching pairs as letters using "=>". Put EACH match on a NEW LINE (e.g.,\nA => B\nB => D\nC => A). Do NOT output full sentences. Do NOT explain. IMPORTANT: You MUST provide a match for EVERY Category letter (A, B, C, D, E...). Do not skip any.'; break;
            case 'HINT': instruction = 'Do NOT give the matches. Provide a clever hint for all items.'; break;
            case 'FULL-ACADEMIC':
            default: instruction = 'Provide the correct matching pairs for EVERY category and a detailed explanation of why they match. Use **bold** for key terms.'; break;
        }
    } else {
        switch (safeLogic) {
            case 'BRIEF': instruction = 'Provide ONLY the correct answer letter and raw text. No explanation.'; break;
            case 'LETTER-ONLY': instruction = 'CRITICAL: Output ONLY the correct answer letter(s). Put EACH letter on a NEW LINE (e.g.,\nA\nB). Do NOT write numbers. Do NOT write full sentences. Do NOT write the answer text. Do NOT explain.'; break;
            case 'HINT': instruction = 'Do NOT give the answer. Provide a clever hint or guide the user toward the solution.'; break;
            case 'FULL-ACADEMIC':
            default: instruction = 'Provide the correct answer and a detailed explanation of the underlying concepts. Use **bold** for key terms.'; break;
        }
    }

    return `Task: Solve this Cisco NetAcad Quiz question.
Logic: ${logic.toUpperCase()}
Question: ${cleanQuestion}
Options:
${data.options.join('\n')}

Instruction: ${instruction}`;
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request?.type === 'AI_SOLVE_REQUEST') {
        fetchAiAnswer(request.payload)
            .then(answer => sendResponse({ success: true, answer }))
            .catch(err => sendResponse({ success: false, error: err?.message || 'Unexpected AI error.' }));
        return true;
    }

    if (request?.type === 'GET_LAST_COMPONENTS_URL' || request?.action === 'GET_LAST_COMPONENTS_URL') {
        const tabId = sender?.tab?.id;
        if (typeof tabId !== 'number' || tabId < 0) {
            sendResponse({ componentsUrl: null, recentComponentsUrls: [] });
            return false;
        }
        getLastComponentsStateForTab(tabId)
            .then((state) => sendResponse({
                componentsUrl: state?.lastUrl || null,
                recentComponentsUrls: state?.recentUrls || []
            }))
            .catch(() => sendResponse({ componentsUrl: null, recentComponentsUrls: [] }));
        return true;
    }

    if (request?.type === 'CLOSE_ALL_TOASTS') {
        if (sender.tab?.id) {
            chrome.tabs.sendMessage(sender.tab.id, {
                action: 'CLOSE_ALL_TOASTS',
                instanceId: request.instanceId
            }).catch(() => { });
        }
        return false;
    }

    const relayAction = request?.type || request?.action;

    // Iframe -> Top Frame (frameId: 0) walker replies & status updates
    if (
        relayAction === 'PONG_PAGE_WORKER' ||
        relayAction === 'PAGE_WALK_DONE' ||
        relayAction === 'WALKER_STAGE_UPDATE'
    ) {
        const tabId = sender?.tab?.id;
        if (!tabId) {
            sendResponse({ ok: false, error: 'Missing sender tab' });
            return false;
        }

        const payload = {
            ...request,
            action: relayAction,
            type: relayAction,
            ok: request.ok ?? true,
            ready: relayAction === 'PONG_PAGE_WORKER' ? (request.ready ?? true) : request.ready,
            workerFrameId: typeof sender.frameId === 'number' ? sender.frameId : request.workerFrameId
        };

        chrome.tabs.sendMessage(tabId, payload, { frameId: 0 })
            .then(() => sendResponse({ ok: true }))
            .catch((err) => sendResponse({ ok: false, error: err?.message || 'Top frame unreachable' }));
        return true;
    }

    // Top Frame -> Iframe (or tab-wide) walker commands (backup relay alongside direct postMessage)
    if (
        relayAction === 'PING_PAGE_WORKER' ||
        relayAction === 'WALK_CURRENT_PAGE' ||
        relayAction === 'STOP_MODULE_WALKER'
    ) {
        const tabId = sender?.tab?.id;
        if (!tabId) {
            sendResponse({ ok: false, error: 'Missing sender tab' });
            return false;
        }

        const payload = {
            ...request,
            action: relayAction,
            type: relayAction,
            senderFrameId: sender.frameId
        };

        (async () => {
            if (
                relayAction === 'WALK_CURRENT_PAGE' &&
                typeof request.targetFrameId === 'number' &&
                request.targetFrameId > 0
            ) {
                try {
                    const reply = await chrome.tabs.sendMessage(tabId, payload, { frameId: request.targetFrameId });
                    return { ok: true, targeted: true, reply };
                } catch (e) {
                    // Fallback to all frames in case the iframe reloaded with a new frameId
                }
            }
            const reply = await chrome.tabs.sendMessage(tabId, payload);
            return { ok: true, targeted: false, reply };
        })()
            .then((res) => sendResponse(res))
            .catch((err) => sendResponse({ ok: false, error: err?.message || 'Tab relay failed' }));
        return true;
    }
});

// Curriculum `components.json` Interceptor (per-tab targeted delivery + session persistence)
const browser = chrome;
const lastComponentsStateByTab = new Map(); // tabId -> { lastUrl, recentUrls: string[] }
const SESSION_COMPONENTS_KEY = 'lastComponentsStateByTab';
const MAX_RECENT_COMPONENTS_URLS = 8;

function mergeComponentsState(prevState, url) {
    const prevRecent = Array.isArray(prevState?.recentUrls) ? prevState.recentUrls : [];
    const recentUrls = [url, ...prevRecent.filter((u) => u && u !== url)].slice(0, MAX_RECENT_COMPONENTS_URLS);
    return { lastUrl: url, recentUrls };
}

async function saveLastComponentsUrlForTab(tabId, url) {
    const nextState = mergeComponentsState(lastComponentsStateByTab.get(tabId), url);
    lastComponentsStateByTab.set(tabId, nextState);
    try {
        if (browser.storage?.session) {
            const res = await browser.storage.session.get([SESSION_COMPONENTS_KEY]);
            const mapObj = { ...(res?.[SESSION_COMPONENTS_KEY] || {}) };
            mapObj[String(tabId)] = mergeComponentsState(mapObj[String(tabId)], url);
            await browser.storage.session.set({ [SESSION_COMPONENTS_KEY]: mapObj });
        }
    } catch (e) { }
}

async function getLastComponentsStateForTab(tabId) {
    if (lastComponentsStateByTab.has(tabId)) {
        return lastComponentsStateByTab.get(tabId);
    }
    try {
        if (browser.storage?.session) {
            const res = await browser.storage.session.get([SESSION_COMPONENTS_KEY]);
            const entry = res?.[SESSION_COMPONENTS_KEY]?.[String(tabId)] || null;
            if (entry?.lastUrl) {
                const normalized = {
                    lastUrl: entry.lastUrl,
                    recentUrls: Array.isArray(entry.recentUrls) ? entry.recentUrls : [entry.lastUrl]
                };
                lastComponentsStateByTab.set(tabId, normalized);
                return normalized;
            }
        }
    } catch (e) { }
    return { lastUrl: null, recentUrls: [] };
}

async function clearLastComponentsUrlForTab(tabId) {
    lastComponentsStateByTab.delete(tabId);
    try {
        if (browser.storage?.session) {
            const res = await browser.storage.session.get([SESSION_COMPONENTS_KEY]);
            const mapObj = { ...(res?.[SESSION_COMPONENTS_KEY] || {}) };
            delete mapObj[String(tabId)];
            await browser.storage.session.set({ [SESSION_COMPONENTS_KEY]: mapObj });
        }
    } catch (e) { }
}

if (browser.tabs?.onRemoved?.addListener) {
    browser.tabs.onRemoved.addListener((tabId) => {
        clearLastComponentsUrlForTab(tabId);
    });
}

export function deliverComponentsUrlToTab(
    tabId,
    frameId,
    url,
    {
        tabsApi = browser.tabs,
        maxAttempts = 25,
        retryDelayMs = 800,
        scheduleFn = setTimeout
    } = {}
) {
    const payload = { componentsUrl: url };
    let attempts = 0;

    const tryDeliver = async () => {
        attempts++;
        let targetHandled = false;

        // 1. Deliver directly to the originating frame (typically the Course content iframe).
        // Require explicit `{ handled: true }` from content.js so another early-boot listener
        // (e.g. module-walker-page.js) opening the channel does NOT prematurely stop retries.
        if (typeof frameId === 'number' && frameId >= 0) {
            try {
                const reply = await tabsApi.sendMessage(tabId, payload, { frameId });
                if (reply?.handled === true) {
                    targetHandled = true;
                }
            } catch (e) { }
        }

        // 2. Also broadcast to all frames on this tab so any Adapt frame receives it
        if (!targetHandled) {
            try {
                const reply = await tabsApi.sendMessage(tabId, payload);
                if (reply?.handled === true) {
                    targetHandled = true;
                }
            } catch (e) { }
        }

        if (targetHandled || attempts >= maxAttempts) {
            return;
        }
        scheduleFn(tryDeliver, retryDelayMs);
    };

    tryDeliver();
}

browser.webRequest.onSendHeaders.addListener(
    (details) => {
        const { url, tabId, frameId } = details || {};
        if (!url) return;

        if (typeof tabId === 'number' && tabId >= 0) {
            saveLastComponentsUrlForTab(tabId, url);
            deliverComponentsUrlToTab(tabId, frameId, url);
        }
    },
    {
        urls: [
            'https://*.netacad.com/*components.json*',
            'https://*.netacad.net/*components.json*'
        ]
    }
);