/**
 * Returns the ShadowRoot if present, otherwise the element itself.
 */
export const getRoot = (el) => el?.shadowRoot || el;

/**
 * Returns all searchable roots for an element (both its shadowRoot and itself
 * when an element hosts both Shadow DOM and Light DOM children).
 */
export const getSearchRoots = (el) => {
  if (!el) return [];
  return el.shadowRoot ? [el.shadowRoot, el] : [el];
};

/**
 * Recursively searches Light DOM, Shadow DOM (even when a host has both), and accessible iframes.
 * - `count = 1` (default): returns the first matching Element or `null`.
 * - `count > 1` (finite): returns an array when an exact match of `count` elements is found, else `null`.
 * - `count = Infinity` or `'all'`: collects and returns ALL matching Elements across all roots as an Array.
 */
export const deepHtmlSearch = (rootNode, selector, unwrap = false, count = 1) => {
  const collectAll = count === Infinity || count === 'all';
  if (!rootNode) {
    return collectAll ? [] : null;
  }

  if (collectAll) {
    const results = new Set();
    const visited = new Set();

    const collect = (node) => {
      if (!node || visited.has(node)) return;
      visited.add(node);

      // If this node itself hosts a Shadow DOM, traverse its shadowRoot too
      if (node.shadowRoot && !visited.has(node.shadowRoot)) {
        collect(node.shadowRoot);
      }

      if (typeof node.querySelectorAll === 'function') {
        try {
          const matches = node.querySelectorAll(selector);
          for (const match of matches) {
            results.add(unwrap ? unwrapElementContent(match) : match);
          }
        } catch (e) { }

        const allElements = node.querySelectorAll('*');
        for (const el of allElements) {
          if (el.shadowRoot) {
            collect(el.shadowRoot);
          }
          if (el.tagName && el.tagName.toLowerCase() === 'iframe') {
            try {
              if (el.contentDocument) {
                collect(el.contentDocument);
              }
            } catch (e) { }
          }
        }
      }
    };

    collect(rootNode);
    return Array.from(results);
  }

  const visited = new Set();

  const searchOne = (node) => {
    if (!node || visited.has(node)) return null;
    visited.add(node);

    // Search both Light DOM and node's own ShadowRoot (if node is a shadow host)
    const rootsToCheck = node.shadowRoot ? [node, node.shadowRoot] : [node];

    for (const currentRoot of rootsToCheck) {
      if (typeof currentRoot.querySelectorAll !== 'function') continue;

      try {
        if (count > 1) {
          const directMatch = [...currentRoot.querySelectorAll(selector)];
          if (directMatch.length === count) {
            return unwrap ? unwrapElementContent(directMatch) : directMatch;
          }
        } else {
          const directMatch = currentRoot.querySelector(selector);
          if (directMatch) {
            return unwrap ? unwrapElementContent(directMatch) : directMatch;
          }
        }
      } catch (e) { }
    }

    // Recurse into accessible iframes and any descendant Shadow DOM hosts across both roots
    for (const currentRoot of rootsToCheck) {
      if (typeof currentRoot.querySelectorAll !== 'function') continue;

      const iframes = currentRoot.querySelectorAll('iframe');
      for (const iframe of iframes) {
        try {
          if (iframe.contentDocument) {
            const foundTarget = searchOne(iframe.contentDocument);
            if (foundTarget) return foundTarget;
          }
        } catch (e) { }
      }

      const allElements = currentRoot.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          const foundTarget = searchOne(el.shadowRoot);
          if (foundTarget) return foundTarget;
        }
      }
    }

    return null;
  };

  return searchOne(rootNode);
};

/**
 * Recursively finds an element matching exact trimmed `textContent` across
 * Light DOM, nested Shadow DOMs, and accessible iframes.
 */
export const deepHtmlFindByTextContent = (rootNode, textContent) => {
  if (!rootNode || typeof textContent !== 'string') return null;

  const targetText = textContent.trim();
  const visited = new Set();

  const searchText = (node) => {
    if (!node || visited.has(node)) return null;
    visited.add(node);

    const rootsToCheck = node.shadowRoot ? [node, node.shadowRoot] : [node];

    for (const currentRoot of rootsToCheck) {
      if (typeof currentRoot.querySelectorAll !== 'function') continue;

      const allElements = currentRoot.querySelectorAll('*');
      for (const el of allElements) {
        if (el.textContent && el.textContent.trim() === targetText) {
          return el;
        }
      }
    }

    for (const currentRoot of rootsToCheck) {
      if (typeof currentRoot.querySelectorAll !== 'function') continue;

      const iframes = currentRoot.querySelectorAll('iframe');
      for (const iframe of iframes) {
        try {
          if (iframe.contentDocument) {
            const foundTarget = searchText(iframe.contentDocument);
            if (foundTarget) return foundTarget;
          }
        } catch (e) { }
      }

      const allElements = currentRoot.querySelectorAll('*');
      for (const el of allElements) {
        if (el.shadowRoot) {
          const foundTarget = searchText(el.shadowRoot);
          if (foundTarget) return foundTarget;
        }
      }
    }

    return null;
  };

  return searchText(rootNode);
};

export const unwrapElementContent = element => {
  if (Array.isArray(element)) {
    return element.map(unwrapElementContent);
  }

  if (!element) return element;

  try {
    if (element.contentDocument) {
      return element.contentDocument;
    }
  } catch (e) { }

  if (element.shadowRoot) {
    return element.shadowRoot;
  }
  return element;
};
