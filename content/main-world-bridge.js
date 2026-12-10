/**
 * Main World Bridge (`world: "MAIN"`, `run_at: "document_start"`, `all_frames: true`).
 * 1. Intercepts `fetch` & `XMLHttpRequest` for `*components.json*` in Main World (`Origin: https://www.netacad.com`)
 *    and performs Main World `fetch` requests on behalf of Isolated World to avoid CloudFront/WAF HTTP 403.
 * 2. Safely reads live LitElement/Adapt `.model` state in the page's Main World across Light & Shadow DOM.
 */
(() => {
  if (window.__meowcadMainWorldBridgeInstalled) return;
  window.__meowcadMainWorldBridgeInstalled = true;

  const PROBE_EVENT = '__meowcad_probe_model__';
  const PROBE_BY_ID_EVENT = '__meowcad_probe_model_by_id__';
  const RESULT_ATTR = 'data-meowcad-model-result';

  const BRIDGE_SOURCE = 'MEOWCAD_MAIN_BRIDGE';
  const ISOLATED_SOURCE = 'MEOWCAD_ISOLATED';
  const COMPONENTS_URL_REGEX = /\/components\.json(\?|$|#)/i;

  const capturedComponents = new Map();

  function rememberAndPublishComponents(url, data, captureSource = 'main-world') {
    if (!url || !data) return;
    let resolvedUrl = String(url);
    try {
      resolvedUrl = new URL(resolvedUrl, window.location?.href || undefined).href;
    } catch (e) { }

    capturedComponents.set(resolvedUrl, {
      url: resolvedUrl,
      data,
      captureSource,
      ts: Date.now()
    });
    if (capturedComponents.size > 20) {
      const oldestKey = capturedComponents.keys().next().value;
      capturedComponents.delete(oldestKey);
    }

    try {
      window.postMessage(
        {
          source: BRIDGE_SOURCE,
          type: 'COMPONENTS_JSON_CAPTURED',
          url: resolvedUrl,
          data,
          captureSource
        },
        window.location?.origin && window.location.origin !== 'null' ? window.location.origin : '*'
      );
    } catch (e) { }
  }

  // ---- Passive `fetch` interception in Main World ----
  if (typeof window.fetch === 'function') {
    const originalFetch = window.fetch.bind(window);
    window.__meowcadOriginalFetch = originalFetch;

    window.fetch = async function (...args) {
      const response = await originalFetch(...args);
      try {
        const inputUrl =
          typeof args[0] === 'string'
            ? args[0]
            : (args[0] && typeof args[0].url === 'string' ? args[0].url : '');
        const finalUrl = response?.url || inputUrl;
        if (response?.ok && COMPONENTS_URL_REGEX.test(finalUrl)) {
          response
            .clone()
            .json()
            .then((data) => {
              rememberAndPublishComponents(finalUrl, data, 'main-fetch-intercept');
            })
            .catch(() => { });
        }
      } catch (e) { }
      return response;
    };
  }

  // ---- Passive `XMLHttpRequest` interception in Main World ----
  if (typeof XMLHttpRequest !== 'undefined' && XMLHttpRequest.prototype) {
    const originalOpen = XMLHttpRequest.prototype.open;
    const originalSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      try {
        this.__meowcadXhrUrl = typeof url === 'string' ? url : String(url || '');
      } catch (e) { }
      return originalOpen.call(this, method, url, ...rest);
    };

    XMLHttpRequest.prototype.send = function (...args) {
      try {
        const openedUrl = this.__meowcadXhrUrl || '';
        if (COMPONENTS_URL_REGEX.test(openedUrl)) {
          this.addEventListener('load', () => {
            try {
              if (this.status >= 200 && this.status < 300) {
                let parsed = null;
                if (this.responseType === 'json' && this.response) {
                  parsed = this.response;
                } else if (typeof this.responseText === 'string' && this.responseText.trim()) {
                  parsed = JSON.parse(this.responseText);
                }
                if (parsed) {
                  rememberAndPublishComponents(this.responseURL || openedUrl, parsed, 'main-xhr-intercept');
                }
              }
            } catch (e) { }
          });
        }
      } catch (e) { }
      return originalSend.apply(this, args);
    };
  }

  // ---- Isolated <-> Main World RPC over `window.postMessage` ----
  window.addEventListener('message', async (event) => {
    if (!event || event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== ISOLATED_SOURCE) return;

    const targetOrigin =
      window.location?.origin && window.location.origin !== 'null' ? window.location.origin : '*';

    if (msg.type === 'GET_CAPTURED_COMPONENTS_REQUEST') {
      try {
        window.postMessage(
          {
            source: BRIDGE_SOURCE,
            type: 'CAPTURED_COMPONENTS_RESPONSE',
            requestId: msg.requestId,
            items: Array.from(capturedComponents.values())
          },
          targetOrigin
        );
      } catch (e) { }
      return;
    }

    if (msg.type === 'FETCH_COMPONENTS_JSON_REQUEST') {
      const requestId = msg.requestId;
      const url = msg.url;
      const fetchFn = window.__meowcadOriginalFetch || window.fetch?.bind(window);
      if (!url || typeof fetchFn !== 'function') {
        try {
          window.postMessage(
            {
              source: BRIDGE_SOURCE,
              type: 'FETCH_COMPONENTS_JSON_RESPONSE',
              requestId,
              url,
              ok: false,
              status: 0,
              error: 'fetch unavailable in Main World'
            },
            targetOrigin
          );
        } catch (e) { }
        return;
      }

      try {
        const res = await fetchFn(url, { credentials: 'include' });
        let data = null;
        if (res?.ok) {
          data = await res.json();
          rememberAndPublishComponents(res.url || url, data, 'main-world-fetch');
        }
        window.postMessage(
          {
            source: BRIDGE_SOURCE,
            type: 'FETCH_COMPONENTS_JSON_RESPONSE',
            requestId,
            url: res?.url || url,
            ok: !!res?.ok,
            status: res?.status || 0,
            data
          },
          targetOrigin
        );
      } catch (err) {
        try {
          window.postMessage(
            {
              source: BRIDGE_SOURCE,
              type: 'FETCH_COMPONENTS_JSON_RESPONSE',
              requestId,
              url,
              ok: false,
              status: 0,
              error: err?.message || 'Main World fetch failed'
            },
            targetOrigin
          );
        } catch (e) { }
      }
    }
  });

  // ---- Live LitElement / Adapt `.model` probing ----
  function findModelByIdDeep(rootNode, targetId, visited = new Set()) {
    if (!rootNode || !targetId || visited.has(rootNode)) return null;
    visited.add(rootNode);

    if (typeof rootNode.querySelector === 'function') {
      try {
        const escaped = CSS.escape(targetId);
        const directMatches = rootNode.querySelectorAll(
          `[modelid="${escaped}"], [data-socialgoodpulse-id="${escaped}"], .${escaped}`
        );
        for (const direct of directMatches) {
          if (direct?.model && typeof direct.model === 'object') return direct.model;
          const childBase = direct?.querySelector?.('base-view[modelid], [modelid]') ||
            direct?.shadowRoot?.querySelector?.('base-view[modelid], [modelid]');
          if (childBase?.model && typeof childBase.model === 'object') return childBase.model;
        }
      } catch (e) { }

      const all = rootNode.querySelectorAll('*');
      for (const el of all) {
        if (el.model && typeof el.model.get === 'function' && el.model.get('_id') === targetId) {
          return el.model;
        }
        if (el.model && typeof el.model === 'object' && el.model._id === targetId) {
          return el.model;
        }
        if (el.shadowRoot) {
          const found = findModelByIdDeep(el.shadowRoot, targetId, visited);
          if (found) return found;
        }
      }
    }
    return null;
  }

  function readProp(model, key) {
    if (!model) return undefined;
    try {
      if (typeof model.get === 'function') {
        const val = model.get(key);
        if (val !== undefined) return val;
      }
    } catch (e) { }
    try {
      if (model.attributes && key in model.attributes) return model.attributes[key];
      if (key in model) return model[key];
    } catch (e) { }
    return undefined;
  }

  function serializeModel(model) {
    if (!model || typeof model !== 'object') return null;

    let itemsSnapshot = null;
    const rawItems = readProp(model, '_items');
    if (Array.isArray(rawItems)) {
      try {
        itemsSnapshot = JSON.parse(JSON.stringify(rawItems));
      } catch (e) {
        itemsSnapshot = rawItems.map((it) => (it && typeof it === 'object' ? { _id: it._id, _isVisited: !!it._isVisited } : it));
      }
    }

    const rawPlp = readProp(model, '_pageLevelProgress');
    let plpSnapshot = null;
    if (rawPlp && typeof rawPlp === 'object') {
      try {
        plpSnapshot = JSON.parse(JSON.stringify(rawPlp));
      } catch (e) {
        plpSnapshot = { _isEnabled: rawPlp._isEnabled };
      }
    }

    return {
      _id: readProp(model, '_id') || null,
      _parentId: readProp(model, '_parentId') || null,
      _component: readProp(model, '_component') || null,
      _type: readProp(model, '_type') || null,
      _isComplete: readProp(model, '_isComplete'),
      _isOptional: !!readProp(model, '_isOptional'),
      _setCompletionOn: readProp(model, '_setCompletionOn') || null,
      _isLocked: !!readProp(model, '_isLocked'),
      _isInteractionComplete: !!readProp(model, '_isInteractionComplete'),
      _pageLevelProgress: plpSnapshot,
      _items: itemsSnapshot
    };
  }

  function getDirectModelId(el) {
    if (!el || typeof el.getAttribute !== 'function') return null;
    return el.getAttribute('modelid') || el.getAttribute('data-socialgoodpulse-id') || null;
  }

  function resolveModelFromElement(el) {
    if (!el) return null;

    // 1. Direct `.model` or immediate child `<base-view>` / `[modelid]` inside Light or Shadow DOM
    if (el.model && typeof el.model === 'object') {
      return el.model;
    }

    const elId = getDirectModelId(el);
    try {
      const childView =
        el.querySelector?.('base-view[modelid], [modelid]') ||
        el.shadowRoot?.querySelector?.('base-view[modelid], [modelid]');
      if (childView?.model && typeof childView.model === 'object') {
        if (!elId || readProp(childView.model, '_id') === elId || childView.getAttribute?.('modelid') === elId) {
          return childView.model;
        }
      }
    } catch (e) { }

    // 2. Walk up ancestors across both Light DOM and ShadowRoot host boundaries
    let cur = el.parentElement || el.parentNode?.host || el.getRootNode?.()?.host || null;
    let depth = 0;
    while (cur && depth < 6) {
      if (cur.model && typeof cur.model === 'object') {
        return cur.model;
      }
      cur = cur.parentElement || cur.parentNode?.host || cur.getRootNode?.()?.host || null;
      depth++;
    }

    // 3. Fallback deep search by `modelid`
    if (elId) {
      return findModelByIdDeep(document, elId);
    }

    return null;
  }

  document.addEventListener(PROBE_EVENT, (e) => {
    try {
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [e.target];
      let model = null;
      for (const node of path) {
        if (!node || node === document || node === window) continue;
        model = resolveModelFromElement(node);
        if (model) break;
      }
      const serialized = serializeModel(model);
      if (serialized && document.documentElement) {
        document.documentElement.setAttribute(RESULT_ATTR, JSON.stringify(serialized));
      }
    } catch (err) { }
  }, true);

  document.addEventListener(PROBE_BY_ID_EVENT, (e) => {
    try {
      const targetId = e?.detail;
      if (!targetId) return;
      const model = findModelByIdDeep(document, String(targetId));
      const serialized = serializeModel(model);
      if (serialized && document.documentElement) {
        document.documentElement.setAttribute(RESULT_ATTR, JSON.stringify(serialized));
      }
    } catch (err) { }
  }, true);
})();
