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

/* ─── AI Logic & Vision Support ────────────── */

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
        throw new Error(`${providerLabel} failed reading response (HTTP ${status}): ${e?.message || 'Network error'}`);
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
        throw new Error(`${providerLabel} returned a non-JSON response (HTTP ${status}). Check connection/proxy.`);
    }

    return json;
}

function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
}

export async function fetchImageAsBase64(imageUrl) {
    if (!imageUrl || typeof imageUrl !== 'string') return null;
    try {
        const res = await fetch(imageUrl);
        if (!res.ok) return null;
        const mimeType = (res.headers?.get('content-type') || 'image/png').split(';')[0].trim() || 'image/png';
        const buffer = await res.arrayBuffer();
        const base64 = arrayBufferToBase64(buffer);
        return {
            mimeType,
            base64,
            dataUrl: `data:${mimeType};base64,${base64}`
        };
    } catch (e) {
        return null;
    }
}

function normalizeImageAttachment(imageInput) {
    if (!imageInput) return null;
    if (typeof imageInput === 'string' && imageInput.startsWith('data:')) {
        const match = imageInput.match(/^data:([^;]+);base64,(.+)$/);
        if (!match) return null;
        return { mimeType: match[1], base64: match[2], dataUrl: imageInput };
    }
    if (typeof imageInput === 'object' && imageInput.base64) {
        const mimeType = imageInput.mimeType || 'image/png';
        const dataUrl = imageInput.dataUrl || `data:${mimeType};base64,${imageInput.base64}`;
        return { mimeType, base64: imageInput.base64, dataUrl };
    }
    return null;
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
    let imageAttachment = normalizeImageAttachment(payload?.imageBase64);
    if (!imageAttachment && payload?.imageUrl && /^https?:\/\//i.test(payload.imageUrl)) {
        imageAttachment = await fetchImageAsBase64(payload.imageUrl);
    }

    // OpenAI / DeepSeek Compatible
    if (provider === 'openai' || provider === 'deepseek' || provider === 'chatgpt') {
        const providerLabel = provider === 'deepseek' ? 'DeepSeek' : 'OpenAI';
        const supportsVision = provider === 'openai' || provider === 'chatgpt';
        const messageContent =
            supportsVision && imageAttachment
                ? [
                      { type: 'text', text: prompt },
                      { type: 'image_url', image_url: { url: imageAttachment.dataUrl } }
                  ]
                : prompt;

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
                    messages: [{ role: 'user', content: messageContent }],
                    temperature: 0.2
                })
            });
        } catch (err) {
            throw new Error(`${providerLabel} network error: ${err?.message || 'Failed to fetch'}`);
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
        const parts = [{ text: prompt }];
        if (imageAttachment) {
            parts.push({
                inlineData: {
                    mimeType: imageAttachment.mimeType,
                    data: imageAttachment.base64
                }
            });
        }

        let response;
        try {
            response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    contents: [{ parts }],
                    generationConfig: { temperature: 0.2 }
                })
            });
        } catch (err) {
            throw new Error(`Gemini network error: ${err?.message || 'Failed to fetch'}`);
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

    if (request?.type === 'FETCH_IMAGE_BASE64') {
        fetchImageAsBase64(request.url)
            .then((imageBase64) => sendResponse({ ok: !!imageBase64, imageBase64 }))
            .catch(() => sendResponse({ ok: false, imageBase64: null }));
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

    // Top Frame -> Targeted Iframe (or tab-wide) walker commands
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
                (relayAction === 'WALK_CURRENT_PAGE' || relayAction === 'PING_PAGE_WORKER') &&
                typeof request.targetFrameId === 'number' &&
                request.targetFrameId > 0
            ) {
                try {
                    const reply = await chrome.tabs.sendMessage(tabId, payload, { frameId: request.targetFrameId });
                    return { ok: true, targeted: true, reply };
                } catch (e) { }
            }
            const reply = await chrome.tabs.sendMessage(tabId, payload);
            return { ok: true, targeted: false, reply };
        })()
            .then((res) => sendResponse(res))
            .catch((err) => sendResponse({ ok: false, error: err?.message || 'Tab relay failed' }));
        return true;
    }
});

// Passive Curriculum `components.json` Fallback Interceptor (ignores extension-initiated requests & deduplicates)
const browser = chrome;
const lastComponentsStateByTab = new Map(); // tabId -> { lastUrl, recentUrls: string[] }
const seenCapturedUrlsByTab = new Map(); // tabId -> Map<url, timestamp>
const SESSION_COMPONENTS_KEY = 'lastComponentsStateByTab';
const MAX_RECENT_COMPONENTS_URLS = 8;
const CAPTURE_DEDUP_WINDOW_MS = 10000;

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
    seenCapturedUrlsByTab.delete(tabId);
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

export function isDuplicateWebRequestCapture(tabId, url, now = Date.now()) {
    let tabUrls = seenCapturedUrlsByTab.get(tabId);
    if (!tabUrls) {
        tabUrls = new Map();
        seenCapturedUrlsByTab.set(tabId, tabUrls);
    }
    const prevTime = tabUrls.get(url);
    if (typeof prevTime === 'number' && now - prevTime < CAPTURE_DEDUP_WINDOW_MS) {
        return true;
    }
    tabUrls.set(url, now);
    if (tabUrls.size > 24) {
        const oldestKey = tabUrls.keys().next().value;
        tabUrls.delete(oldestKey);
    }
    return false;
}

export function deliverComponentsUrlToTab(
    tabId,
    frameId,
    url,
    {
        tabsApi = browser.tabs,
        maxAttempts = 16,
        retryDelayMs = 800,
        scheduleFn = setTimeout
    } = {}
) {
    const payload = { componentsUrl: url };
    let attempts = 0;

    const tryDeliver = async () => {
        attempts++;
        let targetHandled = false;

        if (typeof frameId === 'number' && frameId >= 0) {
            try {
                const reply = await tabsApi.sendMessage(tabId, payload, { frameId });
                if (reply?.handled === true) {
                    targetHandled = true;
                }
            } catch (e) { }
        }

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

export function handleCapturedComponentsRequest(details, { now = Date.now() } = {}) {
    const { url, tabId, frameId, initiator } = details || {};
    if (!url || typeof tabId !== 'number' || tabId < 0) return false;
    // Break feedback loop: never re-capture fetches initiated by our own content/extension scripts
    if (typeof initiator === 'string' && initiator.startsWith('chrome-extension://')) {
        return false;
    }
    if (isDuplicateWebRequestCapture(tabId, url, now)) {
        return false;
    }
    saveLastComponentsUrlForTab(tabId, url);
    deliverComponentsUrlToTab(tabId, frameId, url);
    return true;
}

browser.webRequest.onSendHeaders.addListener(
    (details) => {
        handleCapturedComponentsRequest(details);
    },
    {
        urls: [
            'https://*.netacad.com/*components.json*',
            'https://*.netacad.net/*components.json*'
        ]
    }
);