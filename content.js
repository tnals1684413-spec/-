(() => {
  const products = globalThis.CODE_LENS_PRODUCTS;
  if (!Array.isArray(products) || products.length === 0) {
    console.error("CODE LENS: 제품 데이터가 로드되지 않았습니다.");
    return;
  }

  const GENERIC_WORDS = new Set([
    "a", "about", "an", "and", "are", "because", "best", "but", "can",
    "could", "for", "from", "good", "great", "has", "have", "i", "in",
    "is", "it", "my", "of", "on", "or", "product", "the", "this", "to",
    "very", "was", "we", "were", "will", "with", "you", "your",
    "가", "그", "나는", "는", "좋은", "제품", "제품은", "정말", "이",
    "이것은", "입니다", "은"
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

  const HOVER_DELAY_MS = 400;
  const HOVER_CLOSE_DELAY_MS = 350;
  const METADATA_TIMEOUT_MS = 4000;
  const MAX_METADATA_BYTES = 512 * 1024;
  const MAX_URL_LENGTH = 2048;
  let lastAnchorRect = null;
  let previewRequestId = 0;
  let metadataController = null;
  let activePreviewType = null;
  let activePreviewTrigger = null;
  let activePreviewLink = null;
  let hoverLink = null;
  let hoverOpenTimer = null;
  let hoverCloseTimer = null;
  let hoverGeneration = 0;
  let hoverLinkIsHovered = false;
  let panelIsHovered = false;
  let mouseDownPoint = null;
  let isSelectingText = false;

  function normalizeTokens(value) {
    return (value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) || []);
  }

  function normalizeModelCode(value) {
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
      return /\d/u.test(query) || /^[A-Z0-9-]{4,}$/u.test(query);
    }

    return !tokens.some((token) => (
      GENERIC_WORDS.has(token) ||
      /[가-힣]+(?:다|요|습니다|입니다|어요|해요)$/u.test(token)
    ));
  }

  function findBestProduct(query, productList) {
    const queryCode = normalizeModelCode(query);
    const exactCodeMatches = productList.filter((product) => (
      queryCode.length >= 4 && normalizeModelCode(product.modelCode) === queryCode
    ));

    if (exactCodeMatches.length === 1) {
      return exactCodeMatches[0];
    }
    if (exactCodeMatches.length > 1) {
      return null;
    }

    const queryTokens = normalizeTokens(query);
    const queryTokenSet = new Set(queryTokens);
    const matches = [];

    for (const product of productList) {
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
      return null;
    }
    if (matches.length > 1 && matches[0].confidence === matches[1].confidence) {
      return null;
    }

    return matches[0].product;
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

  function safeHttpImageUrl(value, baseUrl) {
    if (!value) {
      return null;
    }

    try {
      const imageUrl = new URL(value.trim(), baseUrl);
      if (
        !["http:", "https:"].includes(imageUrl.protocol) ||
        imageUrl.username ||
        imageUrl.password
      ) {
        return null;
      }
      return imageUrl.href;
    } catch {
      return null;
    }
  }

  async function readLimitedResponse(response) {
    const contentLength = response.headers.get("content-length");
    if (contentLength && Number(contentLength) > MAX_METADATA_BYTES) {
      throw new Error("Homepage metadata response is too large.");
    }

    const reader = response.body && response.body.getReader();
    if (!reader) {
      throw new Error("Homepage metadata response has no readable body.");
    }

    const chunks = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > MAX_METADATA_BYTES) {
        throw new Error("Homepage metadata response is too large.");
      }
      chunks.push(value);
    }

    const bytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    const contentType = response.headers.get("content-type") || "";
    const charset = contentType.match(/charset\s*=\s*["']?([^;"'\s]+)/iu)?.[1] || "utf-8";
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      return new TextDecoder("utf-8").decode(bytes);
    }
  }

  function readMetaContent(documentNode, selector) {
    const element = documentNode.querySelector(selector);
    return element ? cleanMetadataText(element.getAttribute("content") || "", 320) : "";
  }

  async function fetchHomepageMetadata(url, signal) {
    if (url.origin !== window.location.origin) {
      return null;
    }

    const response = await fetch(url.href, {
      credentials: "omit",
      headers: { Accept: "text/html,application/xhtml+xml" },
      redirect: "manual",
      signal
    });
    if (!response.ok || response.type === "opaqueredirect") {
      return null;
    }

    const responseUrl = new URL(response.url || url.href);
    if (responseUrl.origin !== url.origin) {
      return null;
    }
    const contentType = response.headers.get("content-type") || "";
    if (!/^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/iu.test(contentType)) {
      return null;
    }

    const html = await readLimitedResponse(response);
    const parsedDocument = new DOMParser().parseFromString(html, "text/html");
    const ogTitle = readMetaContent(parsedDocument, 'meta[property="og:title"]');
    const ogDescription = readMetaContent(parsedDocument, 'meta[property="og:description"]');
    const description = readMetaContent(parsedDocument, 'meta[name="description"]');
    const ogImage = readMetaContent(parsedDocument, 'meta[property="og:image"]');
    const iconElement = parsedDocument.querySelector('link[rel~="icon"]');
    const favicon = iconElement
      ? safeHttpImageUrl(iconElement.getAttribute("href"), responseUrl.href)
      : null;

    return {
      title: ogTitle || cleanMetadataText(parsedDocument.title || "", 160),
      description: ogDescription || description,
      imageUrl: safeHttpImageUrl(ogImage, responseUrl.href),
      faviconUrl: favicon
    };
  }

  function createTextElement(tagName, className, text) {
    const element = document.createElement(tagName);
    element.className = className;
    element.textContent = text;
    return element;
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

  function cancelMetadataRequest() {
    if (metadataController) {
      metadataController.abort();
      metadataController = null;
    }
  }

  function beginPreview(type, trigger, link) {
    previewRequestId += 1;
    cancelMetadataRequest();
    activePreviewType = type;
    activePreviewTrigger = trigger;
    activePreviewLink = link || null;
    panel.setAttribute(
      "aria-label",
      type === "homepage" ? "홈페이지 미리보기" : "제품 미리보기"
    );
    return previewRequestId;
  }

  function appendSafeImage(parent, source, className, alt) {
    const imageUrl = safeHttpImageUrl(source, window.location.href);
    if (!imageUrl) {
      return;
    }

    const image = document.createElement("img");
    image.className = className;
    image.alt = alt;
    image.loading = "lazy";
    image.decoding = "async";
    image.referrerPolicy = "no-referrer";
    image.src = imageUrl;
    image.addEventListener("error", () => image.remove(), { once: true });
    parent.append(image);
  }

  function renderHomepagePreview(url, fallbackTitle, metadata, anchorRect) {
    status.hidden = true;
    status.textContent = "";
    details.replaceChildren();

    const faviconFallback = new URL("/favicon.ico", url.origin).href;
    const titleRow = document.createElement("div");
    titleRow.className = "site-title-row";
    appendSafeImage(
      titleRow,
      metadata.faviconUrl || faviconFallback,
      "site-favicon",
      ""
    );
    titleRow.append(createTextElement(
      "h2",
      "site-title",
      cleanMetadataText(metadata.title || fallbackTitle || url.hostname, 160)
    ));

    details.append(
      titleRow,
      createTextElement("p", "site-domain", url.host),
      createTextElement("p", "site-url", url.href)
    );
    if (metadata.description) {
      details.append(createTextElement(
        "p",
        "site-description",
        cleanMetadataText(metadata.description, 320)
      ));
    }
    if (metadata.imageUrl) {
      appendSafeImage(
        details,
        metadata.imageUrl,
        "website-image",
        "사이트 대표 이미지"
      );
    }

    lastAnchorRect = anchorRect;
    panel.hidden = false;
    requestAnimationFrame(() => positionPanel(anchorRect));
  }

  function showHomepagePreview(url, anchorRect, fallbackTitle, trigger, link) {
    const requestId = beginPreview("homepage", trigger, link);
    renderHomepagePreview(url, fallbackTitle, {}, anchorRect);
    if (url.origin !== window.location.origin) {
      return;
    }

    const controller = new AbortController();
    metadataController = controller;
    const timeoutId = window.setTimeout(
      () => controller.abort(),
      METADATA_TIMEOUT_MS
    );

    fetchHomepageMetadata(url, controller.signal)
      .then((metadata) => {
        if (!metadata) {
          controller.abort();
          return;
        }
        if (
          requestId !== previewRequestId ||
          activePreviewType !== "homepage"
        ) {
          return;
        }
        renderHomepagePreview(url, fallbackTitle, metadata, anchorRect);
      })
      .catch((error) => {
        if (!error || error.name !== "AbortError") {
          console.debug("CODE LENS: 홈페이지 메타데이터 조회를 건너뜁니다.", error);
          controller.abort();
        }
      })
      .finally(() => {
        window.clearTimeout(timeoutId);
        if (metadataController === controller) {
          metadataController = null;
        }
      });
  }

  function showNotFound(query) {
    beginPreview("product", "selection", null);
    details.replaceChildren(createSearchLink(query, "Google에서 검색"));
    status.textContent = "제품 정보를 찾지 못했습니다.";
    status.hidden = false;
  }

  function showProduct(product, query) {
    beginPreview("product", "selection", null);
    status.hidden = true;
    status.textContent = "";
    details.replaceChildren();

    if (product.imagePath) {
      const image = document.createElement("img");
      image.className = "product-image";
      image.alt = `${product.brand} ${product.name}`;
      image.src = chrome.runtime.getURL(product.imagePath);
      image.addEventListener("error", () => image.remove(), { once: true });
      details.append(image);
    }

    details.append(
      createTextElement("h2", "product-name", product.name),
      createTextElement("p", "product-brand", product.brand),
      createTextElement("p", "product-model", `모델: ${product.modelCode}`),
      createSearchLink(query, "Google에서 더 보기")
    );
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
    lastAnchorRect = anchorRect;
    panel.hidden = false;
    requestAnimationFrame(() => positionPanel(anchorRect));
  }

  function hidePanel() {
    previewRequestId += 1;
    cancelMetadataRequest();
    activePreviewType = null;
    activePreviewTrigger = null;
    activePreviewLink = null;
    panel.hidden = true;
    lastAnchorRect = null;
    cancelHoverTracking();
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

    if (activePreviewTrigger === "hover" && activePreviewLink !== anchor) {
      previewRequestId += 1;
      cancelMetadataRequest();
      activePreviewType = null;
      activePreviewTrigger = null;
      activePreviewLink = null;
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
        anchor
      );
    }, HOVER_DELAY_MS);
  }

  function handleLinkPointerOver(event) {
    if (
      isSelectingText ||
      host.contains(event.target) ||
      (event.pointerType && event.pointerType !== "mouse" && event.pointerType !== "pen")
    ) {
      return;
    }

    const anchor = findAnchor(event);
    if (
      anchor &&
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
      !anchor ||
      (event.relatedTarget instanceof Node && anchor.contains(event.relatedTarget)) ||
      (anchor === hoverLink && hoverLinkIsHovered)
    ) {
      return;
    }
    startLinkHover(anchor);
  }

  function handleLinkPointerOut(event) {
    if (event.pointerType && event.pointerType !== "mouse" && event.pointerType !== "pen") {
      return;
    }

    const anchor = findAnchor(event);
    if (
      !anchor ||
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

  function handleSelection() {
    cancelHoverTracking();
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

    if (!isPlausibleQuery(query)) {
      hidePanel();
      return;
    }

    const product = findBestProduct(query, products);
    if (product) {
      showProduct(product, query);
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
    handleSelection();
  }, true);

  document.addEventListener("pointerover", handleLinkPointerOver, true);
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
