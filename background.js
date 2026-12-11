(() => {
  const MESSAGE_TYPE = "CODE_LENS_WIKIPEDIA_LOOKUP";
  const CACHE_KEY = "lensApiCache";
  const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  const CACHE_LIMIT = 30;
  const REQUEST_TIMEOUT_MS = 5000;
  const WIKIPEDIA_HOSTS = Object.freeze({
    ko: "ko.wikipedia.org",
    en: "en.wikipedia.org"
  });
  const DEBUG_ENABLED = (
    typeof chrome.runtime.getManifest === "function" &&
    chrome.runtime.getManifest().version_name === "development"
  );
  let cacheQueue = Promise.resolve();
  const pendingLookups = new Map();

  function debugLog(stage, requestId, details = {}) {
    if (!DEBUG_ENABLED) {
      return;
    }
    console.info("[CODE LENS]", JSON.stringify({
      stage,
      requestId,
      ...details
    }));
  }

  function debugError(stage, requestId, error, code) {
    if (!DEBUG_ENABLED) {
      return;
    }
    console.error("[CODE LENS]", JSON.stringify({
      stage,
      requestId,
      errorCode: code || (error && error.code) || "unknown",
      errorMessage: error && typeof error.message === "string"
        ? error.message
        : String(error || "unknown")
    }));
  }

  function createError(code) {
    const error = new Error(code);
    error.code = code;
    return error;
  }

  function sanitizeQuery(value) {
    if (typeof value !== "string") {
      throw createError("invalid-query");
    }
    const query = value
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
      .replace(/\s+/gu, " ")
      .trim();
    if (query.length < 2 || query.length > 100 || isUrlLike(query)) {
      throw createError("invalid-query");
    }
    try {
      encodeURIComponent(query);
    } catch {
      throw createError("invalid-query");
    }
    return query;
  }

  function sanitizeRequestId(value) {
    if (
      typeof value !== "string" ||
      value.length < 1 ||
      value.length > 128 ||
      !/^[A-Za-z0-9._:-]+$/u.test(value)
    ) {
      throw createError("invalid-request-id");
    }
    return value;
  }

  function isUrlLike(value) {
    if (
      /^[a-z][a-z\d+.-]*:\/\//iu.test(value) ||
      /^(?:javascript|data|file|ftp|mailto|tel|blob):/iu.test(value)
    ) {
      return true;
    }
    return /^(?:(?:www\.)?(?:localhost|(?:[a-z\d-]+\.)+[a-z]{2,})|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])(?::\d+)?(?:[/?#][^\s]*)?$/iu.test(value);
  }

  function selectLanguage(query) {
    return /[가-힣ㄱ-ㅎㅏ-ㅣ]/u.test(query) ? "ko" : "en";
  }

  function normalizeTitle(value) {
    return value
      .normalize("NFKC")
      .replace(/_/g, " ")
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()
      .toLowerCase()
      .replace(/\s+/gu, " ");
  }

  function createCacheKey(language, query) {
    return `${language}:${normalizeTitle(query)}`;
  }

  function isWikipediaPageUrl(value, language) {
    if (typeof value !== "string") {
      return false;
    }
    try {
      const url = new URL(value);
      return url.protocol === "https:"
        && url.hostname === WIKIPEDIA_HOSTS[language]
        && !url.username
        && !url.password
        && !url.port;
    } catch {
      return false;
    }
  }

  function sanitizeResponse(response, language) {
    if (!response || typeof response !== "object" || Array.isArray(response)) {
      return null;
    }
    if (
      response.status === "api-none" &&
      ["not-found", "disambiguation", "no-summary"].includes(response.reason)
    ) {
      return { status: "api-none", reason: response.reason };
    }
    if (response.status !== "api-result" || !response.article) {
      return null;
    }

    const article = response.article;
    if (
      typeof article.title !== "string" ||
      !article.title.trim() ||
      article.title.length > 300 ||
      typeof article.description !== "string" ||
      article.description.length > 500 ||
      typeof article.extract !== "string" ||
      !article.extract.trim() ||
      article.extract.length > 12000 ||
      typeof article.titleMatchesQuery !== "boolean" ||
      !isWikipediaPageUrl(article.pageUrl, language)
    ) {
      return null;
    }
    return {
      status: "api-result",
      article: {
        title: article.title.trim(),
        description: article.description,
        extract: article.extract,
        pageUrl: article.pageUrl,
        titleMatchesQuery: article.titleMatchesQuery
      }
    };
  }

  function serializeCacheOperation(operation) {
    const result = cacheQueue.then(operation, operation);
    cacheQueue = result.then(() => undefined, () => undefined);
    return result;
  }

  function readCacheStorage() {
    return new Promise((resolve, reject) => {
      try {
        chrome.storage.local.get(CACHE_KEY, (stored) => {
          const error = chrome.runtime.lastError;
          if (error) {
            reject(createError("cache-error"));
            return;
          }
          resolve(stored && stored[CACHE_KEY]);
        });
      } catch {
        reject(createError("cache-error"));
      }
    });
  }

  function writeCacheStorage(entries) {
    return new Promise((resolve, reject) => {
      try {
        chrome.storage.local.set({ [CACHE_KEY]: entries }, () => {
          const error = chrome.runtime.lastError;
          if (error) {
            reject(createError("cache-error"));
            return;
          }
          resolve();
        });
      } catch {
        reject(createError("cache-error"));
      }
    });
  }

  function validCacheEntries(rawEntries, now) {
    if (!Array.isArray(rawEntries)) {
      return [];
    }
    return rawEntries.map((entry) => {
      if (
        !entry ||
        typeof entry !== "object" ||
        typeof entry.key !== "string" ||
        !["ko", "en"].includes(entry.language) ||
        !Number.isFinite(entry.cachedAt) ||
        entry.cachedAt > now ||
        now - entry.cachedAt >= CACHE_TTL_MS
      ) {
        return null;
      }
      const response = sanitizeResponse(entry.response, entry.language);
      return response
        ? {
          key: entry.key,
          language: entry.language,
          cachedAt: entry.cachedAt,
          response
        }
        : null;
    }).filter(Boolean);
  }

  async function loadCache(now) {
    const raw = await readCacheStorage();
    const newestByKey = new Map();
    for (const entry of validCacheEntries(raw, now)) {
      if (!entry.key.startsWith(`${entry.language}:`)) {
        continue;
      }
      const current = newestByKey.get(entry.key);
      if (!current || current.cachedAt < entry.cachedAt) {
        newestByKey.set(entry.key, entry);
      }
    }
    const entries = [...newestByKey.values()]
      .sort((first, second) => first.cachedAt - second.cachedAt)
      .slice(-CACHE_LIMIT);
    if (!Array.isArray(raw) || entries.length !== raw.length) {
      await writeCacheStorage(entries);
    }
    return entries;
  }

  async function findCachedResponse(key, now) {
    return serializeCacheOperation(async () => {
      const entries = await loadCache(now);
      const entry = entries.find((candidate) => candidate.key === key);
      return entry ? entry.response : null;
    });
  }

  async function storeCachedResponse(key, language, response, now) {
    return serializeCacheOperation(async () => {
      const entries = await loadCache(now);
      const next = entries
        .filter((entry) => entry.key !== key)
        .concat([{ key, language, cachedAt: now, response }])
        .sort((first, second) => first.cachedAt - second.cachedAt)
        .slice(-CACHE_LIMIT);
      await writeCacheStorage(next);
    });
  }

  function requestSummary(url, requestId) {
    const controller = new AbortController();
    let timeoutId;
    let timeoutTriggered = false;
    const timeout = new Promise((resolve, reject) => {
      timeoutId = setTimeout(() => {
        timeoutTriggered = true;
        controller.abort();
        reject(createError("timeout"));
      }, REQUEST_TIMEOUT_MS);
    });
    const request = Promise.resolve()
      .then(() => {
        debugLog("fetch-start", requestId, { method: "GET" });
        return fetch(url, {
          method: "GET",
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
          signal: controller.signal
        });
      })
      .then(async (response) => {
        if (!response || typeof response.status !== "number") {
          debugLog("http-response", requestId, { status: null });
          return { response: null, body: null, invalidJson: false };
        }
        debugLog("http-response", requestId, { status: response.status });
        if (response.status === 404 || !response.ok) {
          return { response, body: null, invalidJson: false };
        }
        try {
          const body = await response.json();
          debugLog("json-validation", requestId, { valid: true });
          return { response, body, invalidJson: false };
        } catch {
          debugLog("json-validation", requestId, { valid: false });
          return { response, body: null, invalidJson: true };
        }
      });

    return Promise.race([request, timeout])
      .catch((error) => {
        if (error && error.code === "timeout") {
          throw error;
        }
        throw createError(timeoutTriggered ? "timeout" : "network-error");
      })
      .finally(() => clearTimeout(timeoutId));
  }

  function normalizeWikipediaResponse(body, query, language, requestId) {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      debugLog("json-validation", requestId, { valid: false, reason: "invalid-response" });
      return { status: "api-error", reason: "invalid-response" };
    }
    if (body.type === "disambiguation") {
      debugLog("json-validation", requestId, { valid: true, result: "disambiguation" });
      return { status: "api-none", reason: "disambiguation" };
    }
    if (body.type === "no-extract") {
      debugLog("json-validation", requestId, { valid: true, result: "no-summary" });
      return { status: "api-none", reason: "no-summary" };
    }
    if (body.type !== "standard") {
      debugLog("json-validation", requestId, { valid: false, reason: "invalid-response" });
      return { status: "api-error", reason: "invalid-response" };
    }

    const title = typeof body.title === "string" ? body.title.trim() : "";
    const description = body.description === undefined ? "" : body.description;
    const extract = body.extract;
    const pageUrl = body.content_urls &&
      body.content_urls.desktop &&
      body.content_urls.desktop.page;
    if (
      !title ||
      title.length > 300 ||
      typeof description !== "string" ||
      description.length > 500 ||
      typeof extract !== "string" ||
      !extract.trim() ||
      extract.length > 12000 ||
      !isWikipediaPageUrl(pageUrl, language)
    ) {
      debugLog("json-validation", requestId, { valid: false, reason: "invalid-response" });
      return { status: "api-error", reason: "invalid-response" };
    }

    const response = sanitizeResponse({
      status: "api-result",
      article: {
        title,
        description,
        extract,
        pageUrl,
        titleMatchesQuery: normalizeTitle(title) === normalizeTitle(query)
      }
    }, language);
    debugLog("json-validation", requestId, {
      valid: Boolean(response),
      reason: response ? null : "invalid-response"
    });
    return response || { status: "api-error", reason: "invalid-response" };
  }

  async function fetchSummary(query, language, requestId) {
    const host = WIKIPEDIA_HOSTS[language];
    const pageTitle = encodeURIComponent(query);
    const url = `https://${host}/api/rest_v1/page/summary/${pageTitle}`;
    let result;
    try {
      result = await requestSummary(url, requestId);
    } catch (error) {
      debugError(
        "fetch",
        requestId,
        error,
        error && error.code === "timeout" ? "timeout" : "network-error"
      );
      return {
        status: "api-error",
        reason: error && error.code === "timeout" ? "timeout" : "network-error"
      };
    }

    const response = result && result.response;
    if (!response || typeof response.status !== "number") {
      return { status: "api-error", reason: "invalid-response" };
    }
    if (response.status === 404) {
      return { status: "api-none", reason: "not-found" };
    }
    if (!response.ok) {
      return { status: "api-error", reason: "request-failed" };
    }

    if (result.invalidJson) {
      return { status: "api-error", reason: "invalid-response" };
    }
    return normalizeWikipediaResponse(result.body, query, language, requestId);
  }

  async function lookup(query, requestId) {
    const language = selectLanguage(query);
    const key = createCacheKey(language, query);
    if (pendingLookups.has(key)) {
      return pendingLookups.get(key);
    }

    const operation = (async () => {
      const now = Date.now();
      const cached = await findCachedResponse(key, now);
      if (cached) {
        debugLog("cache-result", requestId, { result: "hit" });
        return cached;
      }
      debugLog("cache-result", requestId, { result: "miss" });
      const response = await fetchSummary(query, language, requestId);
      if (response.status !== "api-error") {
        await storeCachedResponse(key, language, response, Date.now());
      }
      return response;
    })();
    pendingLookups.set(key, operation);
    operation.then(
      () => pendingLookups.delete(key),
      () => pendingLookups.delete(key)
    );
    return operation;
  }

  function handleMessage(message, sender, sendResponse) {
    const requestId = message && typeof message.requestId === "string"
      ? message.requestId
      : null;
    debugLog("message-received", requestId, {
      messageType: message && typeof message.type === "string" ? message.type : null
    });
    if (
      !sender ||
      sender.id !== chrome.runtime.id ||
      !message ||
      typeof message !== "object" ||
      message.type !== MESSAGE_TYPE
    ) {
      return false;
    }

    let query;
    try {
      sanitizeRequestId(message.requestId);
    } catch (error) {
      debugError("input-validation", requestId, error, "invalid-request-id");
      sendResponse({ status: "api-error", reason: "invalid-request-id" });
      return false;
    }

    try {
      query = sanitizeQuery(message.query);
    } catch (error) {
      debugError("input-validation", requestId, error, "invalid-query");
      sendResponse({
        status: "api-error",
        reason: "invalid-query",
        requestId
      });
      return false;
    }

    debugLog("input-validation", requestId, { valid: true });
    lookup(query, requestId).then(
      (response) => {
        const finalResponse = { ...response, requestId };
        debugLog("final-response", requestId, {
          status: finalResponse.status,
          reason: finalResponse.reason || null
        });
        try {
          sendResponse(finalResponse);
        } catch (error) {
          debugError("final-response", requestId, error, "response-send-error");
        }
      },
      (error) => {
        const reason = error && error.code === "cache-error"
          ? "cache-error"
          : "network-error";
        const finalResponse = { status: "api-error", reason, requestId };
        debugError("lookup", requestId, error, reason);
        debugLog("final-response", requestId, { status: "api-error", reason });
        try {
          sendResponse(finalResponse);
        } catch (responseError) {
          debugError("final-response", requestId, responseError, "response-send-error");
        }
      }
    );
    return true;
  }

  chrome.runtime.onMessage.addListener(handleMessage);
})();
