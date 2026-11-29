/* ─── First Install Welcome ─────────────────── */

chrome.runtime.onInstalled.addListener(({ reason }) => {
    if (reason === chrome.runtime.OnInstalledReason.INSTALL) {
        chrome.tabs.create({ url: 'https://gkjumatankhbg.netlify.app/' });
    }
});

/* ─── AI Logic ─────────────────────────────── */

const AI_PROVIDERS = {
    chatgpt: 'https://api.openai.com/v1/chat/completions',
    deepseek: 'https://api.deepseek.com/v1/chat/completions',
    gemini: (model) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
};

async function fetchAiAnswer(payload) {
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

    if (!apiKey) throw new Error('API Key missing. Please set it in settings.');

    const prompt = buildPrompt(payload, responseLogic || 'letter-only');

    // OpenAI Compatible
    if (provider === 'openai' || provider === 'deepseek' || provider === 'chatgpt') {
        const response = await fetch(provider === 'deepseek' ? AI_PROVIDERS.deepseek : AI_PROVIDERS.chatgpt, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify({
                model: model,
                messages: [{ role: 'user', content: prompt }],
                temperature: 0.2
            })
        });

        const json = await response.json();
        if (json.error) throw new Error(json.error.message || 'API Error');
        return json.choices[0].message.content;
    }

    // Google Gemini
    if (provider === 'gemini') {
        const url = `${AI_PROVIDERS.gemini(model)}?key=${encodeURIComponent(apiKey)}`;
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{ parts: [{ text: prompt }] }],
                generationConfig: { temperature: 0.2 }
            })
        });

        const json = await response.json();
        if (json.error) throw new Error(json.error.message || 'Gemini Error');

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
    if (request.type === 'AI_SOLVE_REQUEST') {
        fetchAiAnswer(request.payload)
            .then(answer => sendResponse({ success: true, answer }))
            .catch(err => sendResponse({ success: false, error: err.message }));
        return true;
    }

    if (request.type === 'CLOSE_ALL_TOASTS') {
        if (sender.tab?.id) {
            chrome.tabs.sendMessage(sender.tab.id, {
                action: 'CLOSE_ALL_TOASTS',
                instanceId: request.instanceId
            }).catch(() => { });
        }
        return false;
    }

    const relayAction = request.type || request.action;
    if (
        relayAction === 'WALK_CURRENT_PAGE' ||
        relayAction === 'PAGE_WALK_DONE' ||
        relayAction === 'STOP_MODULE_WALKER'
    ) {
        if (sender.tab?.id) {
            chrome.tabs.sendMessage(sender.tab.id, {
                ...request,
                action: relayAction,
                type: relayAction
            }).catch(() => { });
        }
        return false;
    }
});

// Original Curriculum Interceptor
const browser = chrome;

browser.webRequest.onSendHeaders.addListener(async ({ url }) => {
    const handleSendUrl = async () => {
        for (let i = 0; i < tabs.length; i++) {
            const tab = tabs[i];

            try {
                await browser.tabs.sendMessage(tab.id, {
                    componentsUrl: url
                });

                tabs.splice(i, 1);
                i--;

                if (tabs.length === 0) {
                    clearInterval(sendInterval);
                }
            } catch (e) {
            }
        }
    };

    let tabs = (await browser.tabs.query({})).filter(t => t.id && t.title);
    const sendInterval = setInterval(handleSendUrl, 1000);

    setTimeout(() => {
        clearInterval(sendInterval);
    }, 30000);
},
    {
        urls: ['https://*.netacad.com/*/components.json']
    }
);

browser.webRequest.onBeforeSendHeaders.addListener((details) => {
    return {
        requestHeaders: details.requestHeaders.map(header => {
            if (header.name.toLowerCase() === 'cache-control') {
                return {
                    name: 'Cache-Control',
                    value: 'no-cache, no-store, must-revalidate'
                };
            }
            return header;
        })
    };
},
    { urls: ['https://*.netacad.com/*/components.json'] },
    ["requestHeaders"]
);