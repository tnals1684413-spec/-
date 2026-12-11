(() => {
  const builtinProducts = globalThis.CODE_LENS_PRODUCTS;
  if (!Array.isArray(builtinProducts) || builtinProducts.length === 0) {
    console.error("CODE LENS: 제품 데이터가 로드되지 않았습니다.");
    return;
  }
  const builtinGames = Array.isArray(globalThis.CODE_LENS_GAMES)
    ? globalThis.CODE_LENS_GAMES
    : [];
  let products = [...builtinProducts];
  let games = [...builtinGames];
  const matcher = globalThis.CODE_LENS_MATCHER;
  const store = globalThis.CODE_LENS_STORAGE;
  const DEFAULT_SETTINGS = {
    enabled: true,
    showPreview: true,
    hoverEnabled: true,
    selectionEnabled: true,
    dragEnabled: true,
    hoverDelayMs: 800,
    wikipediaLookupEnabled: true
  };
  const DEBUG_ENABLED = (
    typeof chrome.runtime.getManifest === "function" &&
    chrome.runtime.getManifest().version_name === "development"
  );
  let settings = store ? { ...store.DEFAULT_SETTINGS } : DEFAULT_SETTINGS;

  const GENERIC_WORDS = new Set([
    "a", "about", "an", "and", "are", "because", "best", "but", "can",
    "could", "for", "from", "good", "great", "has", "have", "i", "in",
    "is", "it", "my", "of", "on", "or", "product", "the", "this", "to",
    "very", "was", "we", "were", "will", "with", "you", "your",
    "가", "그", "나는", "는", "좋은", "제품", "제품은", "정말", "이",
    "이것은", "입니다", "은", "안녕", "안녕하세요"
  ]);
  const MIN_CONFIDENCE = 0.9;
  const host = document.createElement("div");
  host.setAttribute("data-code-lens", "");
  const shadowRoot = host.attachShadow({ mode: "closed" });
  const stylesheet = document.createElement("link");
  stylesheet.rel = "stylesheet";
  stylesheet.href = chrome.runtime.getURL("styles/content.css");

  const panel = document.createElement("section");
  panel.className = "panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "CODE LENS 제품 미리보기");
  panel.hidden = true;

  const header = document.createElement("header");
  header.className = "header";
  const heading = document.createElement("span");
  heading.className = "brand-mark";
  heading.textContent = "CODE LENS";
  const closeButton = document.createElement("button");
  closeButton.className = "close-button";
  closeButton.type = "button";
  closeButton.setAttribute("aria-label", "미리보기 닫기");
  closeButton.textContent = "×";
  header.append(heading, closeButton);

  const status = document.createElement("p");
  status.className = "status";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  status.hidden = true;

  const details = document.createElement("div");
  details.className = "details";
  panel.append(header, status, details);
  shadowRoot.append(stylesheet, panel);
  document.documentElement.append(host);

  const HOVER_CLOSE_DELAY_MS = 350;
  const MAX_URL_LENGTH = 2048;
  let lastAnchorRect = null;
  let previewRequestId = 0;
  let activePreviewType = null;
  let activePreviewTrigger = null;
  let activePreviewLink = null;
  let activePreviewUrl = null;
  let activePreviewItem = null;
  let activePreviewQuery = "";
  let activeWikipediaControls = null;
  let wikipediaRequestSequence = 0;
  let hoverLink = null;
  let hoverOpenTimer = null;
  let hoverCloseTimer = null;
  let hoverTargetKey = null;
  let hoverTextCandidate = null;
  let hoverGeneration = 0;
  let hoverLinkIsHovered = false;
  let panelIsHovered = false;
  let mouseDownPoint = null;
  let isSelectingText = false;
  let panelAnimationTimer = null;
  let stateReady = Promise.resolve();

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

  function createWikipediaRequestId() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  }

  function createWikipediaError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function isExtensionContextInvalidated(error) {
    return Boolean(
      error &&
      typeof error.message === "string" &&
      error.message.includes("Extension context invalidated")
    );
  }

  function refreshStoredState() {
    if (!store) {
      return Promise.resolve();
    }
    return store.loadState([...builtinProducts, ...builtinGames]).then((state) => {
      products = [...builtinProducts, ...state.userProducts];
      games = [...builtinGames, ...state.userGames];
      settings = state.settings;
      refreshWikipediaControls();
      if (
        !settings.enabled ||
        !settings.showPreview ||
        (activePreviewTrigger === "selection" && !settings.selectionEnabled) ||
        (activePreviewTrigger === "selection" && settings.dragEnabled === false) ||
        (activePreviewTrigger === "hover" && !settings.hoverEnabled)
      ) {
        hidePanel();
      }
      if (!settings.enabled || !settings.hoverEnabled) {
        const shouldCloseHoverPreview = activePreviewTrigger === "hover";
        cancelHoverTracking();
        if (shouldCloseHoverPreview) {
          hidePanel();
        }
      }
    }).catch((error) => {
      console.error("CODE LENS: 사용자 설정 및 데이터를 불러오지 못했습니다.", error);
      products = [...builtinProducts];
      games = [...builtinGames];
      settings = store.DEFAULT_SETTINGS;
    });
  }

  stateReady = refreshStoredState();
  if (
    typeof chrome !== "undefined" &&
    chrome.storage &&
    chrome.storage.onChanged
  ) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (
        areaName === "local" &&
        store &&
        (changes[store.STORAGE_KEY] ||
          (store.IMAGE_ASSETS_STORAGE_KEY &&
            changes[store.IMAGE_ASSETS_STORAGE_KEY]))
      ) {
        stateReady = refreshStoredState();
      }
    });
  }

  function normalizeTokens(value) {
    if (typeof value !== "string") {
      return [];
    }
    return (value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
  }

  function normalizeModelCode(value) {
    if (typeof value !== "string") {
      return "";
    }
    return value.normalize("NFKC").toUpperCase().replace(/[^\p{L}\p{N}]/gu, "");
  }

  function cleanSelection(value) {
    return value
      .replace(/\u00a0/g, " ")
      .replace(/[\r\n\t]+/g, " ")
      .replace(/\s{2,}/g, " ")
      .trim();
  }

  function isPlausibleQuery(query) {
    if (query.length < 3 || query.length > 80 || /[.!?。！？;；]/u.test(query)) {
      return false;
    }

    const tokens = normalizeTokens(query);
    if (tokens.length === 0 || tokens.length > 6) {
      return false;
    }

    if (tokens.length === 1) {
      const token = tokens[0];
      return !GENERIC_WORDS.has(token) && (
        /\d/u.test(query) ||
        /^[A-Z0-9-]{4,}$/u.test(query) ||
        /^[가-힣]+$/u.test(token)
      );
    }

    return !tokens.some((token) => (
      GENERIC_WORDS.has(token) ||
      /[가-힣]+(?:다|요|습니다|입니다|어요|해요)$/u.test(token)
    ));
  }

  function findLegacyProductMatch(query, productList) {
    const candidates = Array.isArray(productList) ? productList : [];
    const queryCode = normalizeModelCode(query);
    const exactCodeMatches = candidates.filter((product) => (
      product &&
      queryCode.length >= 4 &&
      normalizeModelCode(product.modelCode) === queryCode
    ));

    if (exactCodeMatches.length === 1) {
      return {
        status: "matched",
        item: exactCodeMatches[0],
        type: "product",
        matchReason: "model-code",
        candidates: exactCodeMatches
      };
    }
    if (exactCodeMatches.length > 1) {
      return {
        status: "ambiguous",
        item: null,
        type: "product",
        matchReason: "model-code",
        candidates: exactCodeMatches
      };
    }

    const queryTokens = normalizeTokens(query);
    const queryTokenSet = new Set(queryTokens);
    const matches = [];

    for (const product of candidates) {
      if (!product) {
        continue;
      }
      const nameTokens = normalizeTokens(product.name);
      const brandTokens = normalizeTokens(product.brand);
      if (nameTokens.length === 0 || !nameTokens.every((token) => queryTokenSet.has(token))) {
        continue;
      }

      const brandMatched = brandTokens.length > 0
        && brandTokens.every((token) => queryTokenSet.has(token));
      const productTokens = new Set([...nameTokens, ...brandTokens]);
      const extraTokens = queryTokens.filter((token) => !productTokens.has(token));
      if (extraTokens.length > 1) {
        continue;
      }

      const confidence = 0.9 + (brandMatched ? 0.08 : 0) - (extraTokens.length * 0.03);
      if (confidence >= MIN_CONFIDENCE) {
        matches.push({ product, confidence });
      }
    }

    matches.sort((first, second) => second.confidence - first.confidence);
    if (matches.length === 0) {
      return {
        status: "not-found",
        item: null,
        type: null,
        matchReason: null,
        candidates: []
      };
    }
    const topCandidates = matches
      .filter((match) => match.confidence === matches[0].confidence)
      .map((match) => match.product);
    if (topCandidates.length > 1) {
      return {
        status: "ambiguous",
        item: null,
        type: "product",
        matchReason: "legacy-product",
        candidates: topCandidates
      };
    }

    return {
      status: "matched",
      item: topCandidates[0],
      type: "product",
      matchReason: "legacy-product",
      candidates: topCandidates
    };
  }

  function findBestProduct(query, productList) {
    const result = findLegacyProductMatch(query, productList);
    return result.status === "matched" ? result.item : null;
  }

  function parseHomepageUrl(value, allowBareDomain) {
    const input = value.trim();
    if (!input || input.length > MAX_URL_LENGTH || /\s/u.test(input)) {
      return null;
    }

    const hasHttpScheme = /^https?:\/\//iu.test(input);
    const hasOtherScheme = /^[a-z][a-z0-9+.-]*:/iu.test(input) && !hasHttpScheme;
    const isDomainWithPort = /^(?:localhost|(?:[^/:?#]+\.)+[^/:?#]+):\d+(?:[/?#]|$)/iu.test(input);
    if (hasOtherScheme && (!allowBareDomain || !isDomainWithPort)) {
      return null;
    }
    if (!allowBareDomain && !hasHttpScheme) {
      return null;
    }
    if (
      allowBareDomain &&
      !hasHttpScheme &&
      !input.includes(".") &&
      !input.startsWith("[") &&
      !/^localhost(?::\d+)?(?:[/?#]|$)/iu.test(input)
    ) {
      return null;
    }

    try {
      const url = new URL(hasHttpScheme ? input : `https://${input}`);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        !url.hostname ||
        url.username ||
        url.password
      ) {
        return null;
      }

      const hostname = url.hostname.replace(/\.$/u, "");
      const isIpv4Address = /^\d{1,3}(?:\.\d{1,3}){3}$/u.test(hostname)
        && hostname.split(".").every((part) => Number(part) <= 255);
      const isIpAddress = isIpv4Address
        || /^\[[0-9a-f:]+\]$/iu.test(hostname);
      const isValidHostname = hostname.split(".").every((label) => (
        label.length > 0 &&
        label.length <= 63 &&
        /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/iu.test(label)
      ));
      const isValidDomain = hostname === "localhost" || (
        hostname.includes(".") && isValidHostname
      );

      if (!isIpAddress && !isValidHostname) {
        return null;
      }
      if (allowBareDomain && !hasHttpScheme && !isIpAddress && !isValidDomain) {
        return null;
      }
      return url;
    } catch {
      return null;
    }
  }

  function cleanMetadataText(value, maxLength) {
    return value.replace(/\s+/gu, " ").trim().slice(0, maxLength);
  }

  function createTextElement(tagName, className, text) {
    const element = document.createElement(tagName);
    element.className = className;
    element.textContent = text;
    return element;
  }

  function getImageSource(item) {
    if (
      typeof item.imageDataUrl === "string" &&
      /^data:image\/(?:png|jpeg|webp|gif);base64,[a-zA-Z0-9+/]+={0,2}$/.test(item.imageDataUrl)
    ) {
      return item.imageDataUrl;
    }
    if (
      typeof item.imagePath !== "string" ||
      !/\.(?:png|jpe?g|webp|gif)$/i.test(item.imagePath) ||
      !/^images\/(?:products|games)\/[a-zA-Z0-9._/-]+$/.test(item.imagePath) ||
      item.imagePath.includes("\\") ||
      item.imagePath.split("/").some((segment) => !segment || segment === "." || segment === "..")
    ) {
      return null;
    }
    return chrome.runtime.getURL(item.imagePath);
  }

  function appendItemImage(item, altText) {
    const frame = document.createElement("div");
    frame.className = "image-frame";
    const placeholder = createTextElement("span", "image-placeholder", "이미지가 없습니다");
    frame.append(placeholder);

    const src = getImageSource(item);
    if (src) {
      const image = document.createElement("img");
      image.className = "product-image";
      image.alt = altText;
      image.hidden = true;
      image.addEventListener("load", () => {
        image.hidden = false;
        placeholder.hidden = true;
      }, { once: true });
      image.addEventListener("error", () => image.remove(), { once: true });
      image.src = src;
      frame.append(image);
    }
    details.append(frame);
  }

  function appendProductSpecifications(product) {
    if (!Array.isArray(product.specifications)) {
      return;
    }
    for (const specification of product.specifications) {
      if (
        specification &&
        typeof specification.name === "string" &&
        specification.name.trim() &&
        typeof specification.value === "string" &&
        specification.value.trim()
      ) {
        details.append(createTextElement(
          "p",
          "product-model",
          `${specification.name.trim()}: ${specification.value.trim()}`
        ));
      }
    }
  }

  function createSearchLink(query, label) {
    const link = document.createElement("a");
    link.className = "search-button";
    link.textContent = label;
    link.href = `https://www.google.com/search?q=${encodeURIComponent(query)}`;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    return link;
  }

  function normalizeWikipediaQuery(value) {
    if (typeof value !== "string") {
      return null;
    }
    const query = value
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
      .replace(/\s+/gu, " ")
      .trim();
    if (query.length < 2 || query.length > 100 || isWikipediaUrlQuery(query)) {
      return null;
    }
    return query;
  }

  function isWikipediaUrlQuery(value) {
    return Boolean(
      parseHomepageUrl(value, true) ||
      /^[a-z][a-z\d+.-]*:\/\//iu.test(value) ||
      /^(?:javascript|data|file|ftp|mailto|tel|blob):/iu.test(value) ||
      /^(?:(?:www\.)?(?:localhost|(?:[a-z\d-]+\.)+[a-z]{2,})|\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])(?::\d+)?(?:[/?#][^\s]*)?$/iu.test(value)
    );
  }

  function isEligibleForWikipedia(item, query) {
    return Boolean(
      settings.wikipediaLookupEnabled &&
      (!item || (
        item.origin === "builtin" &&
        ["product", "game"].includes(item.type)
      )) &&
      normalizeWikipediaQuery(query)
    );
  }

  function setWikipediaState(controls, state, message) {
    controls.wrapper.setAttribute("data-state", state);
    controls.status.setAttribute("data-state", state);
    controls.result.setAttribute("data-state", state);
    controls.status.textContent = message;
    controls.status.hidden = !message;
  }

  function createWikipediaControls(item, query) {
    const safeQuery = normalizeWikipediaQuery(query);
    if (!safeQuery || !isEligibleForWikipedia(item, safeQuery)) {
      return null;
    }

    const wrapper = document.createElement("section");
    wrapper.className = "wikipedia-section";
    wrapper.setAttribute("data-state", "api-idle");
    const notice = createTextElement(
      "p",
      "wikipedia-disclosure",
      `"${safeQuery}"이(가) Wikipedia로 전송됩니다.`
    );
    const button = document.createElement("button");
    button.className = "search-button wikipedia-button";
    button.type = "button";
    button.textContent = "상세 정보 더보기";
    const statusMessage = createTextElement("p", "wikipedia-status", "");
    statusMessage.setAttribute("role", "status");
    statusMessage.setAttribute("aria-live", "polite");
    statusMessage.hidden = true;
    const result = document.createElement("div");
    result.className = "wikipedia-result";
    result.setAttribute("data-state", "api-idle");
    wrapper.append(notice, button, statusMessage, result);

    const controls = {
      wrapper,
      button,
      status: statusMessage,
      result,
      query: safeQuery,
      item
    };
    button.addEventListener("click", () => requestWikipediaDetails(controls));
    setWikipediaState(controls, "api-idle", "");
    details.append(wrapper);
    activeWikipediaControls = controls;
    return controls;
  }

  function refreshWikipediaControls() {
    const eligible = (
      activePreviewTrigger === "selection" &&
      ["product", "game"].includes(activePreviewType) &&
      isEligibleForWikipedia(activePreviewItem, activePreviewQuery)
    );
    if (!eligible) {
      if (activeWikipediaControls) {
        activeWikipediaControls.wrapper.hidden = true;
        if (activeWikipediaControls.wrapper.getAttribute("data-state") === "api-loading") {
          activeWikipediaControls.button.disabled = false;
          activeWikipediaControls.result.replaceChildren();
          setWikipediaState(activeWikipediaControls, "api-idle", "");
        }
      }
      wikipediaRequestSequence += 1;
      return;
    }
    if (activeWikipediaControls) {
      activeWikipediaControls.wrapper.hidden = false;
      return;
    }
    createWikipediaControls(activePreviewItem, activePreviewQuery);
  }

  function sendWikipediaRequest(query, requestId) {
    return new Promise((resolve, reject) => {
      try {
        debugLog("message-send", requestId);
        chrome.runtime.sendMessage({
          type: "CODE_LENS_WIKIPEDIA_LOOKUP",
          query,
          requestId
        }, (response) => {
          const error = chrome.runtime.lastError;
          if (error) {
            const code = isExtensionContextInvalidated(error)
              ? "context-invalidated"
              : "runtime-error";
            debugError("message-response", requestId, error, code);
            reject(createWikipediaError(code, error.message));
            return;
          }
          if (!response || typeof response !== "object") {
            debugError(
              "message-response",
              requestId,
              new Error("Wikipedia 응답을 받지 못했습니다."),
              "invalid-response"
            );
            reject(new Error("Wikipedia 응답을 받지 못했습니다."));
            return;
          }
          if (response.requestId !== requestId) {
            debugError(
              "message-response",
              requestId,
              new Error("Wikipedia 응답 요청 ID가 일치하지 않습니다."),
              "request-id-mismatch"
            );
            reject(new Error("Wikipedia 응답 요청 ID가 일치하지 않습니다."));
            return;
          }
          debugLog("message-response", requestId, {
            status: response.status,
            reason: response.reason || null
          });
          resolve(response);
        });
      } catch (error) {
        const code = isExtensionContextInvalidated(error)
          ? "context-invalidated"
          : "runtime-error";
        debugError("message-send", requestId, error, code);
        reject(error);
      }
    });
  }

  function renderWikipediaResponse(controls, response) {
    controls.result.replaceChildren();
    if (response.status === "api-none") {
      const message = response.reason === "disambiguation"
        ? "여러 의미의 문서가 있어 정확한 문서를 선택하지 않았습니다."
        : "정확한 Wikipedia 문서를 찾지 못했습니다. 기존 Google 검색을 이용할 수 있습니다.";
      setWikipediaState(controls, "api-none", message);
      return;
    }
    if (response.status === "api-error") {
      const message = response.reason === "timeout"
        ? "Wikipedia 요청 시간이 초과되었습니다. 다시 시도해 주세요."
        : "Wikipedia 정보를 불러오지 못했습니다. 로컬 미리보기는 그대로 유지됩니다.";
      setWikipediaState(controls, "api-error", message);
      return;
    }

    const article = response.article;
    if (
      response.status !== "api-result" ||
      !article ||
      typeof article.title !== "string" ||
      typeof article.description !== "string" ||
      typeof article.extract !== "string" ||
      typeof article.titleMatchesQuery !== "boolean"
    ) {
      setWikipediaState(controls, "api-error", "Wikipedia 응답 형식이 올바르지 않습니다.");
      return;
    }
    let pageUrl;
    try {
      pageUrl = new URL(article.pageUrl);
    } catch {
      setWikipediaState(controls, "api-error", "Wikipedia 문서 주소가 올바르지 않습니다.");
      return;
    }
    if (
      pageUrl.protocol !== "https:" ||
      !["ko.wikipedia.org", "en.wikipedia.org"].includes(pageUrl.hostname) ||
      pageUrl.username ||
      pageUrl.password ||
      pageUrl.port
    ) {
      setWikipediaState(controls, "api-error", "Wikipedia 문서 주소가 허용되지 않습니다.");
      return;
    }

    if (!article.titleMatchesQuery) {
      setWikipediaState(
        controls,
        "api-result",
        `"${controls.query}"에서 연결된 문서: ${article.title}`
      );
    } else {
      setWikipediaState(controls, "api-result", "Wikipedia 문서를 찾았습니다.");
    }
    controls.result.append(createTextElement("h3", "wikipedia-title", article.title));
    if (article.description.trim()) {
      controls.result.append(
        createTextElement("p", "wikipedia-description", article.description)
      );
    }
    controls.result.append(
      createTextElement("p", "wikipedia-extract", article.extract)
    );
    controls.result.append(
      createTextElement("p", "wikipedia-source", "출처: Wikipedia (CC BY-SA)")
    );
    const sourceLink = document.createElement("a");
    sourceLink.className = "search-button wikipedia-source-link";
    sourceLink.textContent = "원문 보기";
    sourceLink.href = pageUrl.href;
    sourceLink.target = "_blank";
    sourceLink.rel = "noopener noreferrer";
    controls.result.append(sourceLink);
  }

  async function requestWikipediaDetails(controls) {
    if (
      !settings.wikipediaLookupEnabled ||
      controls !== activeWikipediaControls ||
      controls.wrapper.hidden ||
      controls.button.disabled
    ) {
      return;
    }
    const previewId = previewRequestId;
    const requestId = ++wikipediaRequestSequence;
    const traceId = createWikipediaRequestId();
    const isCurrentRequest = () => (
      requestId === wikipediaRequestSequence &&
      previewId === previewRequestId &&
      controls === activeWikipediaControls &&
      settings.wikipediaLookupEnabled &&
      !controls.wrapper.hidden
    );

    debugLog("button-click", traceId);
    controls.button.disabled = true;
    controls.result.replaceChildren();
    setWikipediaState(controls, "api-loading", "Wikipedia에서 정보를 가져오는 중...");
    let contextInvalidated = false;
    try {
      const response = await sendWikipediaRequest(controls.query, traceId);
      if (isCurrentRequest()) {
        debugLog("result-received", traceId, {
          status: response.status,
          reason: response.reason || null
        });
        try {
          renderWikipediaResponse(controls, response);
          debugLog("result-rendered", traceId, { status: response.status });
        } catch (error) {
          debugError("result-render", traceId, error, "render-error");
          setWikipediaState(
            controls,
            "api-error",
            "Wikipedia 정보를 표시하지 못했습니다. 로컬 미리보기는 그대로 유지됩니다."
          );
        }
      }
    } catch (error) {
      contextInvalidated = isExtensionContextInvalidated(error);
      if (isCurrentRequest()) {
        debugError(
          "message-request",
          traceId,
          error,
          contextInvalidated ? "context-invalidated" : "request-error"
        );
        setWikipediaState(
          controls,
          "api-error",
          contextInvalidated
            ? "확장 프로그램이 다시 로드되었습니다. 이 페이지를 새로고침한 뒤 다시 시도해 주세요."
            : "Wikipedia 정보를 불러오지 못했습니다. 로컬 미리보기는 그대로 유지됩니다."
        );
      }
    } finally {
      if (isCurrentRequest() && !contextInvalidated) {
        controls.button.disabled = false;
      }
    }
  }

  function beginPreview(type, trigger, link) {
    previewRequestId += 1;
    activePreviewType = type;
    activePreviewTrigger = trigger;
    activePreviewLink = link || null;
    activePreviewUrl = null;
    activePreviewItem = null;
    activePreviewQuery = "";
    activeWikipediaControls = null;
    panel.setAttribute(
      "aria-label",
      type === "homepage"
        ? "홈페이지 미리보기"
        : type === "game"
          ? "게임 미리보기"
          : type === "ambiguous"
            ? "제품·게임 검색 결과"
            : "제품 미리보기"
    );
    return previewRequestId;
  }

  function getHomepageDisplayTitle(url, fallbackTitle) {
    const pathPart = url.pathname.split("/").filter(Boolean).pop();
    const fallback = fallbackTitle && fallbackTitle !== url.hostname
      ? fallbackTitle
      : pathPart || url.hostname;
    return cleanMetadataText(fallback, 160);
  }

  function renderHomepagePreview(url, fallbackTitle, description, anchorRect, requestId) {
    if (
      requestId !== previewRequestId ||
      activePreviewType !== "homepage" ||
      activePreviewUrl !== url.href
    ) {
      return;
    }

    status.hidden = true;
    status.textContent = "";
    details.replaceChildren();

    const displayUrl = `${url.origin}${url.pathname}`;
    const displayTitle = getHomepageDisplayTitle(url, fallbackTitle);
    details.append(
      createTextElement("p", "site-domain", url.host),
      createTextElement("h2", "site-title", displayTitle)
    );
    if (description) {
      details.append(createTextElement(
        "p",
        "site-description",
        cleanMetadataText(description, 320)
      ));
    }
    details.append(createTextElement("p", "site-url", displayUrl));
    details.append(createSearchLink(
      `${displayTitle} ${displayUrl}`,
      "Google에서 검색"
    ));

    showPanel(anchorRect);
    requestAnimationFrame(() => {
      if (
        requestId === previewRequestId &&
        activePreviewType === "homepage" &&
        activePreviewUrl === url.href
      ) {
        positionPanel(anchorRect);
      }
    });
  }

  function showHomepagePreview(url, anchorRect, fallbackTitle, trigger, link, description) {
    const requestId = beginPreview("homepage", trigger, link);
    activePreviewUrl = url.href;
    renderHomepagePreview(
      url,
      fallbackTitle,
      description,
      anchorRect,
      requestId
    );
  }

  function showNotFound(query) {
    beginPreview("product", "selection", null);
    activePreviewQuery = query;
    details.replaceChildren(createSearchLink(query, "Google에서 검색"));
    status.textContent = "제품 또는 게임 정보를 찾지 못했습니다.";
    status.hidden = false;
    refreshWikipediaControls();
  }

  function showAmbiguous(query, result, trigger = "selection") {
    beginPreview("ambiguous", trigger, null);
    status.textContent = "여러 항목이 일치합니다. 더 구체적인 이름이나 모델 코드를 선택해 주세요.";
    status.hidden = false;
    details.replaceChildren();

    for (const candidate of result.candidates) {
      details.append(createTextElement(
        "p",
        "product-model",
        `${candidate.type === "game" ? "게임" : "제품"}: ${candidate.name}`
      ));
    }
    details.append(createSearchLink(query, "Google에서 검색"));
  }

  function showProduct(product, query, trigger = "selection") {
    beginPreview("product", trigger, null);
    activePreviewItem = product;
    activePreviewQuery = query;
    status.hidden = true;
    status.textContent = "";
    details.replaceChildren();

    appendItemImage(
      product,
      [product.brand, product.name]
        .filter((value) => typeof value === "string" && value.trim())
        .join(" ")
    );
    details.append(createTextElement("h2", "product-name", product.name));
    if (typeof product.brand === "string" && product.brand.trim()) {
      details.append(createTextElement("p", "product-brand", product.brand));
    }
    if (typeof product.category === "string" && product.category.trim()) {
      details.append(createTextElement("p", "product-model", `분류: ${product.category}`));
    }
    if (typeof product.modelCode === "string" && product.modelCode.trim()) {
      details.append(createTextElement("p", "product-model", `모델: ${product.modelCode}`));
    }
    if (typeof product.sku === "string" && product.sku.trim()) {
      details.append(createTextElement("p", "product-model", `SKU: ${product.sku}`));
    }
    if (typeof product.description === "string" && product.description.trim()) {
      details.append(createTextElement("p", "item-description", product.description));
    }
    if (typeof product.releaseDate === "string" && product.releaseDate.trim()) {
      details.append(createTextElement("p", "product-model", `출시일: ${product.releaseDate}`));
    }
    appendProductSpecifications(product);
    details.append(createSearchLink(query, "Google에서 더 보기"));
    refreshWikipediaControls();
  }

  function showGame(game, query, trigger = "selection") {
    beginPreview("game", trigger, null);
    activePreviewItem = game;
    activePreviewQuery = query;
    status.hidden = true;
    status.textContent = "";
    details.replaceChildren();

    appendItemImage(game, `게임 대표 이미지: ${game.name}`);
    details.append(createTextElement("h2", "product-name", game.name));
    if (typeof game.developer === "string" && game.developer.trim()) {
      details.append(createTextElement("p", "product-brand", game.developer));
    }
    const genres = Array.isArray(game.genre)
      ? game.genre.filter((genre) => typeof genre === "string" && genre.trim())
      : [];
    if (genres.length > 0) {
      details.append(createTextElement(
        "p",
        "product-model",
        `장르: ${genres.join(", ")}`
      ));
    }
    if (typeof game.releaseDate === "string" && game.releaseDate) {
      details.append(createTextElement("p", "product-model", `출시일: ${game.releaseDate}`));
    }
    const platforms = Array.isArray(game.platforms)
      ? game.platforms.filter((platform) => typeof platform === "string" && platform.trim())
      : [];
    if (platforms.length > 0) {
      details.append(createTextElement(
        "p",
        "product-model",
        `지원 플랫폼: ${platforms.join(", ")}`
      ));
    }
    if (typeof game.description === "string" && game.description.trim()) {
      details.append(createTextElement("p", "item-description", game.description));
    }

    const officialUrl = parseHomepageUrl(
      typeof game.officialUrl === "string" ? game.officialUrl : "",
      false
    );
    if (officialUrl) {
      const link = document.createElement("a");
      link.className = "search-button";
      link.textContent = "공식 홈페이지";
      link.href = officialUrl.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      details.append(link);
    }
    details.append(createSearchLink(query, "Google에서 검색"));
    refreshWikipediaControls();
  }

  function positionPanel(anchorRect) {
    if (panel.hidden) {
      return;
    }

    const panelRect = panel.getBoundingClientRect();
    const margin = 8;
    const gap = 10;
    const maxLeft = Math.max(margin, window.innerWidth - panelRect.width - margin);
    const left = Math.min(Math.max(anchorRect.left, margin), maxLeft);
    let top = anchorRect.bottom + gap;

    if (top + panelRect.height > window.innerHeight - margin) {
      top = anchorRect.top - panelRect.height - gap;
    }
    top = Math.min(
      Math.max(top, margin),
      Math.max(margin, window.innerHeight - panelRect.height - margin)
    );

    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
  }

  function showPanel(anchorRect) {
    if (!settings.enabled || !settings.showPreview) {
      return;
    }
    window.clearTimeout(panelAnimationTimer);
    panelAnimationTimer = null;
    panel.classList.remove("is-closing");
    panel.hidden = false;
    panel.classList.add("is-visible");
    lastAnchorRect = anchorRect;
    requestAnimationFrame(() => positionPanel(anchorRect));
  }

  function hidePanel() {
    previewRequestId += 1;
    activePreviewType = null;
    activePreviewTrigger = null;
    activePreviewLink = null;
    activePreviewUrl = null;
    lastAnchorRect = null;
    cancelHoverTracking();
    if (panel.hidden) {
      return;
    }
    panel.classList.remove("is-visible");
    panel.classList.add("is-closing");
    window.clearTimeout(panelAnimationTimer);
    panelAnimationTimer = window.setTimeout(() => {
      panel.hidden = true;
      panel.classList.remove("is-closing");
      panelAnimationTimer = null;
    }, 140);
  }

  function cancelHoverTimers() {
    window.clearTimeout(hoverOpenTimer);
    window.clearTimeout(hoverCloseTimer);
    hoverOpenTimer = null;
    hoverCloseTimer = null;
  }

  function cancelHoverTracking() {
    hoverGeneration += 1;
    cancelHoverTimers();
    hoverLink = null;
    hoverLinkIsHovered = false;
    panelIsHovered = false;
    hoverTargetKey = null;
    hoverTextCandidate = null;
  }

  function findAnchor(event) {
    for (const node of event.composedPath()) {
      if (node instanceof Element && node.matches("a[href]")) {
        return node;
      }
    }
    return null;
  }

  function getAnchorLabel(anchor) {
    return cleanMetadataText(
      anchor.getAttribute("aria-label") ||
      anchor.title ||
      anchor.textContent ||
      "",
      160
    );
  }

  function getAnchorDescription(anchor) {
    const context = anchor.closest("p, li, blockquote");
    if (!context) {
      return "";
    }

    const contextText = cleanMetadataText(
      context.innerText || context.textContent || "",
      320
    );
    const label = cleanMetadataText(anchor.textContent || "", 160);
    const description = label
      ? cleanMetadataText(contextText.replace(label, ""), 320)
      : contextText;
    return description.length >= 12 ? description : "";
  }

  function scheduleHoverClose() {
    window.clearTimeout(hoverOpenTimer);
    hoverOpenTimer = null;
    window.clearTimeout(hoverCloseTimer);
    hoverCloseTimer = null;
    const generation = hoverGeneration;
    hoverCloseTimer = window.setTimeout(() => {
      if (generation !== hoverGeneration || hoverLinkIsHovered || panelIsHovered) {
        return;
      }

      hoverLink = null;
      if (activePreviewTrigger === "hover") {
        hidePanel();
      }
    }, HOVER_CLOSE_DELAY_MS);
  }

  function startLinkHover(anchor) {
    if (!settings.enabled || !settings.showPreview || !settings.hoverEnabled) {
      return;
    }
    const url = parseHomepageUrl(anchor.href, false);
    if (!url) {
      return;
    }

    cancelHoverTimers();
    hoverGeneration += 1;
    const generation = hoverGeneration;
    hoverLink = anchor;
    hoverLinkIsHovered = true;
    panelIsHovered = false;
    hoverTextCandidate = null;
    hoverTargetKey = `link:${url.href}`;

    if (
      activePreviewType === "homepage" &&
      (
        activePreviewUrl !== url.href ||
        activePreviewTrigger !== "hover" ||
        activePreviewLink !== anchor
      )
    ) {
      previewRequestId += 1;
      activePreviewType = null;
      activePreviewTrigger = null;
      activePreviewLink = null;
      activePreviewUrl = null;
      panel.hidden = true;
      lastAnchorRect = null;
    }

    hoverOpenTimer = window.setTimeout(() => {
      if (
        generation !== hoverGeneration ||
        hoverLink !== anchor ||
        !hoverLinkIsHovered ||
        isSelectingText ||
        !anchor.isConnected
      ) {
        return;
      }

      showHomepagePreview(
        url,
        anchor.getBoundingClientRect(),
        getAnchorLabel(anchor),
        "hover",
        anchor,
        getAnchorDescription(anchor)
      );
    }, settings.hoverDelayMs);
  }

  function getTextHoverCandidate(clientX, clientY) {
    if (typeof document.caretRangeFromPoint !== "function") {
      return null;
    }
    let caret = null;
    try {
      caret = document.caretRangeFromPoint(clientX, clientY);
    } catch {
      return null;
    }
    if (!caret || !caret.startContainer || caret.startContainer.nodeType !== 3) {
      return null;
    }
    const node = caret.startContainer;
    const element = node.parentElement;
    if (!element || typeof element.closest !== "function" || element.isContentEditable) {
      return null;
    }
    if (element.closest("input, textarea, select, [contenteditable], script, style")) {
      return null;
    }
    if (element.closest("a[href]")) {
      return null;
    }
    const text = typeof node.textContent === "string" ? node.textContent : "";
    const offset = Math.min(Math.max(Number(caret.startOffset) || 0, 0), text.length);
    const tokens = [];
    for (const match of text.matchAll(/[\p{L}\p{N}]+(?:[-./][\p{L}\p{N}]+)*/gu)) {
      tokens.push({
        value: match[0],
        start: match.index,
        end: match.index + match[0].length
      });
    }
    if (tokens.length === 0) {
      return null;
    }
    const index = tokens.findIndex((token) => offset >= token.start && offset <= token.end);
    if (index < 0) {
      return null;
    }
    const tokenAt = (tokenIndex) => (tokens[tokenIndex] ? tokens[tokenIndex].value : null);
    const word = tokens[index].value;
    const candidates = [];
    const addCandidate = (value) => {
      if (value && !candidates.includes(value)) {
        candidates.push(value);
      }
    };
    const codeLike = /\d/u.test(word) || /^[A-Z0-9]+(?:-[A-Z0-9]+)+$/u.test(word);
    if (codeLike) {
      addCandidate(word);
    }
    addCandidate(word);
    if (tokenAt(index + 1)) {
      addCandidate(`${word} ${tokenAt(index + 1)}`);
    }
    if (tokenAt(index - 1)) {
      addCandidate(`${tokenAt(index - 1)} ${word}`);
    }
    if (tokenAt(index - 1) && tokenAt(index + 1)) {
      addCandidate(`${tokenAt(index - 1)} ${word} ${tokenAt(index + 1)}`);
    }
    if (tokenAt(index + 1) && tokenAt(index + 2)) {
      addCandidate(`${word} ${tokenAt(index + 1)} ${tokenAt(index + 2)}`);
    }
    if (tokenAt(index - 1) && tokenAt(index - 2)) {
      addCandidate(`${tokenAt(index - 2)} ${tokenAt(index - 1)} ${word}`);
    }
    const usable = candidates.filter((value) => value.length >= 2 && value.length <= 100);
    if (usable.length === 0) {
      return null;
    }
    let rect = null;
    try {
      if (typeof document.createRange === "function") {
        const range = document.createRange();
        range.setStart(node, tokens[index].start);
        range.setEnd(node, tokens[index].end);
        rect = range.getBoundingClientRect();
      }
    } catch {
      rect = null;
    }
    if (!rect || typeof rect.left !== "number") {
      rect = typeof element.getBoundingClientRect === "function"
        ? element.getBoundingClientRect()
        : null;
    }
    return {
      key: `text:${usable.map((value) => normalizeTokens(value).join(" ")).join("|")}`,
      candidates: usable,
      rect,
      node,
      element
    };
  }

  function startTextHover(candidate) {
    cancelHoverTimers();
    hoverGeneration += 1;
    const generation = hoverGeneration;
    hoverTargetKey = candidate.key;
    hoverTextCandidate = candidate;
    hoverLink = null;
    hoverLinkIsHovered = false;
    panelIsHovered = false;

    if (activePreviewTrigger === "hover" && !panel.hidden) {
      previewRequestId += 1;
      activePreviewType = null;
      activePreviewTrigger = null;
      activePreviewItem = null;
      activePreviewQuery = "";
      activePreviewLink = null;
      activePreviewUrl = null;
      activeWikipediaControls = null;
      panel.hidden = true;
      lastAnchorRect = null;
    }

    hoverOpenTimer = window.setTimeout(() => {
      if (
        generation !== hoverGeneration ||
        hoverTargetKey !== candidate.key ||
        isSelectingText ||
        !candidate.element.isConnected ||
        !settings.enabled ||
        !settings.showPreview ||
        !settings.hoverEnabled ||
        activePreviewTrigger === "selection"
      ) {
        return;
      }
      if (!matcher || typeof matcher.match !== "function") {
        return;
      }
      for (const query of candidate.candidates) {
        let result = null;
        try {
          result = matcher.match(query, { products, games });
        } catch {
          return;
        }
        if (!result || result.status === "not-found") {
          continue;
        }
        if (result.status === "matched") {
          if (result.type === "game") {
            showGame(result.item, query, "hover");
          } else {
            showProduct(result.item, query, "hover");
          }
        } else if (result.status === "ambiguous") {
          showAmbiguous(query, result, "hover");
        } else {
          continue;
        }
        if (candidate.rect) {
          showPanel(candidate.rect);
        }
        return;
      }
      // Silent miss: keep the target key so the same word is not searched again.
    }, settings.hoverDelayMs);
  }

  function handleHoverPointer(event) {
    if (
      !settings.enabled ||
      !settings.showPreview ||
      !settings.hoverEnabled ||
      isSelectingText ||
      host.contains(event.target) ||
      (event.pointerType && event.pointerType !== "mouse" && event.pointerType !== "pen")
    ) {
      return;
    }

    const anchor = findAnchor(event);
    if (anchor) {
      if (
        anchor === hoverLink &&
        activePreviewTrigger === "hover" &&
        activePreviewLink === anchor
      ) {
        hoverLinkIsHovered = true;
        window.clearTimeout(hoverCloseTimer);
        hoverCloseTimer = null;
        return;
      }
      if (
        (event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget)) ||
        (anchor === hoverLink && hoverLinkIsHovered)
      ) {
        return;
      }
      startLinkHover(anchor);
      return;
    }

    const selection = typeof window.getSelection === "function"
      ? window.getSelection()
      : null;
    if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
      return;
    }
    const candidate = typeof event.clientX === "number" && typeof event.clientY === "number"
      ? getTextHoverCandidate(event.clientX, event.clientY)
      : null;
    if (!candidate) {
      if (hoverTextCandidate && hoverTargetKey === hoverTextCandidate.key) {
        hoverTextCandidate = null;
        hoverTargetKey = null;
        scheduleHoverClose();
      }
      return;
    }
    if (candidate.key === hoverTargetKey) {
      return;
    }
    startTextHover(candidate);
  }

  function handleLinkPointerOut(event) {
    if (event.pointerType && event.pointerType !== "mouse" && event.pointerType !== "pen") {
      return;
    }

    const anchor = findAnchor(event);
    if (!anchor) {
      if (hoverTextCandidate) {
        if (
          event.relatedTarget instanceof Node &&
          (host.contains(event.relatedTarget) ||
            hoverTextCandidate.element.contains(event.relatedTarget))
        ) {
          return;
        }
        hoverTextCandidate = null;
        hoverTargetKey = null;
        scheduleHoverClose();
      }
      return;
    }
    if (
      anchor !== hoverLink ||
      (event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget))
    ) {
      return;
    }

    hoverLinkIsHovered = false;
    if (host.contains(event.relatedTarget)) {
      return;
    }
    scheduleHoverClose();
  }

  function isEditableSelection(range) {
    const endpointElements = [range.startContainer, range.endContainer].map((node) => (
      node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement
    ));

    return endpointElements.some((element) => {
      if (!element) {
        return false;
      }
      return Boolean(
        element.closest("input, textarea, select") ||
        element.isContentEditable
      );
    });
  }

  async function handleSelection() {
    cancelHoverTracking();
    const generation = hoverGeneration;
    const requestId = ++previewRequestId;
    await stateReady;
    if (generation !== hoverGeneration || requestId !== previewRequestId) {
      return;
    }
    if (
      !settings.enabled ||
      !settings.showPreview ||
      !settings.selectionEnabled ||
      settings.dragEnabled === false
    ) {
      hidePanel();
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      return;
    }

    const range = selection.getRangeAt(0);
    if (isEditableSelection(range)) {
      hidePanel();
      return;
    }

    const query = cleanSelection(selection.toString());
    const anchorRect = range.getBoundingClientRect();
    const homepageUrl = parseHomepageUrl(query, true);
    if (homepageUrl) {
      showHomepagePreview(
        homepageUrl,
        anchorRect,
        homepageUrl.hostname,
        "selection",
        null
      );
      return;
    }

    let result;
    if (matcher && typeof matcher.match === "function") {
      result = matcher.match(query, { products, games });
      if (result.status === "not-found") {
        if (!isPlausibleQuery(query)) {
          hidePanel();
          return;
        }
        result = matcher.match(query, {
          products,
          games,
          legacyProductMatcher: findLegacyProductMatch
        });
      }
    } else {
      if (!isPlausibleQuery(query)) {
        hidePanel();
        return;
      }
      result = findLegacyProductMatch(query, products);
    }

    if (result.status === "matched") {
      if (result.type === "game") {
        showGame(result.item, query);
      } else {
        showProduct(result.item, query);
      }
    } else if (result.status === "ambiguous") {
      showAmbiguous(query, result);
    } else {
      showNotFound(query);
    }
    showPanel(anchorRect);
  }

  document.addEventListener("mousedown", (event) => {
    mouseDownPoint = event.button === 0
      ? { x: event.clientX, y: event.clientY }
      : null;
    isSelectingText = event.button === 0;
    if (event.button === 0 && !host.contains(event.target)) {
      cancelHoverTracking();
    }
  }, true);

  document.addEventListener("mouseup", (event) => {
    const startPoint = mouseDownPoint;
    mouseDownPoint = null;
    isSelectingText = false;
    if (
      host.contains(event.target) ||
      !startPoint ||
      Math.hypot(event.clientX - startPoint.x, event.clientY - startPoint.y) < 2
    ) {
      return;
    }
    return handleSelection().catch((error) => {
      console.error("CODE LENS: 선택 미리보기를 표시하지 못했습니다.", error);
    });
  }, true);

  document.addEventListener("pointerover", handleHoverPointer, true);
  document.addEventListener("pointermove", handleHoverPointer, true);
  document.addEventListener("pointerout", handleLinkPointerOut, true);

  panel.addEventListener("pointerenter", () => {
    if (activePreviewTrigger === "hover") {
      panelIsHovered = true;
      window.clearTimeout(hoverCloseTimer);
      hoverCloseTimer = null;
    }
  });
  panel.addEventListener("pointerleave", (event) => {
    if (activePreviewTrigger !== "hover") {
      return;
    }

    panelIsHovered = false;
    if (
      hoverLink &&
      event.relatedTarget instanceof Node &&
      hoverLink.contains(event.relatedTarget)
    ) {
      hoverLinkIsHovered = true;
      window.clearTimeout(hoverCloseTimer);
      hoverCloseTimer = null;
      return;
    }
    if (
      hoverTextCandidate &&
      event.relatedTarget instanceof Node &&
      hoverTextCandidate.element.contains(event.relatedTarget)
    ) {
      window.clearTimeout(hoverCloseTimer);
      hoverCloseTimer = null;
      return;
    }
    scheduleHoverClose();
  });

  document.addEventListener("pointerdown", (event) => {
    if (!host.contains(event.target)) {
      if (!panel.hidden || hoverOpenTimer !== null || hoverCloseTimer !== null) {
        hidePanel();
      } else {
        cancelHoverTracking();
      }
    }
  }, true);

  document.addEventListener("keydown", (event) => {
    if (
      event.key === "Escape" &&
      (!panel.hidden || hoverOpenTimer !== null || hoverCloseTimer !== null)
    ) {
      hidePanel();
    }
  }, true);

  closeButton.addEventListener("click", hidePanel);
  window.addEventListener("scroll", hidePanel, true);
  window.addEventListener("resize", hidePanel);
  stylesheet.addEventListener("load", () => {
    if (lastAnchorRect) {
      positionPanel(lastAnchorRect);
    }
  });

  details.addEventListener("click", (event) => {
    if (event.target instanceof HTMLAnchorElement) {
      hidePanel();
    }
  });
})();
