const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { TextEncoder } = require("node:util");

const root = path.resolve(__dirname, "..");
const contentSource = fs.readFileSync(path.join(root, "content.js"), "utf8");
const productSource = fs.readFileSync(path.join(root, "data", "products.js"), "utf8");
const gameSource = fs.readFileSync(path.join(root, "data", "games.js"), "utf8");
const matcherSource = fs.readFileSync(path.join(root, "data", "matcher.js"), "utf8");
const storageSource = fs.readFileSync(path.join(root, "data", "user-store.js"), "utf8");
const manifestSource = fs.readFileSync(path.join(root, "manifest.json"), "utf8");

class FakeNode {}
FakeNode.ELEMENT_NODE = 1;

class FakeElement extends FakeNode {
  constructor(tagName) {
    super();
    this.tagName = tagName.toUpperCase();
    this.nodeType = FakeNode.ELEMENT_NODE;
    this.attributes = new Map();
    this.children = [];
    this.listeners = new Map();
    this.parentElement = null;
    this.style = {};
    this.classNames = new Set();
    this.classList = {
      add: (...names) => names.forEach((name) => this.classNames.add(name)),
      remove: (...names) => names.forEach((name) => this.classNames.delete(name)),
      contains: (name) => this.classNames.has(name),
      toggle: (name, force) => {
        const shouldAdd = force === undefined ? !this.classNames.has(name) : force;
        if (shouldAdd) {
          this.classNames.add(name);
        } else {
          this.classNames.delete(name);
        }
        return shouldAdd;
      }
    };
    this.hidden = false;
    this.textContent = "";
    this.innerText = "";
    this.href = "";
    this.title = "";
    this.isConnected = true;
    this.isContentEditable = false;
    this.rect = { left: 20, top: 30, right: 120, bottom: 50, width: 100, height: 20 };
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  getAttribute(name) {
    return this.attributes.get(name) || null;
  }

  append(...nodes) {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes) {
    for (const child of this.children) {
      child.parentElement = null;
    }
    this.children = [];
    this.append(...nodes);
  }

  attachShadow() {
    const shadowRoot = new FakeElement("shadow-root");
    shadowRoot.parentElement = this;
    return shadowRoot;
  }

  addEventListener(type, callback) {
    const callbacks = this.listeners.get(type) || [];
    callbacks.push(callback);
    this.listeners.set(type, callbacks);
  }

  contains(target) {
    for (let node = target; node; node = node.parentElement) {
      if (node === this) {
        return true;
      }
    }
    return false;
  }

  matches(selector) {
    return selector === "a[href]" && this.tagName === "A" && Boolean(this.href);
  }

  closest(selector) {
    const acceptedTags = selector.split(",").map((tag) => tag.trim().toUpperCase());
    for (let node = this; node; node = node.parentElement) {
      if (acceptedTags.includes(node.tagName)) {
        return node;
      }
    }
    return null;
  }

  getBoundingClientRect() {
    return this.rect;
  }

  remove() {
    if (!this.parentElement) {
      return;
    }
    this.parentElement.children = this.parentElement.children.filter((child) => child !== this);
    this.parentElement = null;
  }
}

class FakeAnchorElement extends FakeElement {}

function createHarness(options = {}) {
  let now = 0;
  let nextTimerId = 1;
  const timers = new Map();
  const documentListeners = new Map();
  const windowListeners = new Map();
  const documentElement = new FakeElement("html");
  const storageValues = {};
  const storageListeners = [];
  const debugLogs = [];
  const storage = {
    local: {
      get(key, callback) {
        callback({ [key]: storageValues[key] });
      },
      set(nextValues, callback) {
        const changes = {};
        for (const [key, newValue] of Object.entries(nextValues)) {
          changes[key] = { oldValue: storageValues[key], newValue };
          storageValues[key] = newValue;
        }
        callback();
        for (const listener of storageListeners) {
          listener(changes, "local");
        }
      },
      remove(key, callback) {
        const keys = Array.isArray(key) ? key : [key];
        const changes = {};
        for (const storageKey of keys) {
          changes[storageKey] = { oldValue: storageValues[storageKey] };
          delete storageValues[storageKey];
        }
        callback();
        for (const listener of storageListeners) {
          listener(changes, "local");
        }
      }
    },
    onChanged: {
      addListener(callback) {
        storageListeners.push(callback);
      }
    }
  };
  const document = {
    documentElement,
    createElement(tagName) {
      return tagName.toLowerCase() === "a"
        ? new FakeAnchorElement(tagName)
        : new FakeElement(tagName);
    },
    caretRangeFromPoint(clientX, clientY) {
      return typeof options.caretRangeFromPoint === "function"
        ? options.caretRangeFromPoint(clientX, clientY)
        : null;
    },
    addEventListener(type, callback) {
      const callbacks = documentListeners.get(type) || [];
      callbacks.push(callback);
      documentListeners.set(type, callbacks);
    }
  };
  const window = {
    innerWidth: 1024,
    innerHeight: 768,
    getSelection() {
      return null;
    },
    setTimeout(callback, delay) {
      const id = nextTimerId++;
      timers.set(id, { callback, due: now + delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    addEventListener(type, callback) {
      const callbacks = windowListeners.get(type) || [];
      callbacks.push(callback);
      windowListeners.set(type, callbacks);
    }
  };
  const context = {
    URL,
    Node: FakeNode,
    Element: FakeElement,
    HTMLAnchorElement: FakeAnchorElement,
    document,
    window,
    chrome: {
      runtime: {
        getURL: (resource) => `chrome-extension://test/${resource}`,
        getManifest: () => ({ version_name: options.debug ? "development" : "production" }),
        get lastError() {
          return options.runtimeError;
        },
        sendMessage: options.sendMessage || ((message, callback) => callback({
          status: "api-error",
          reason: "network-error",
          requestId: message.requestId
        }))
      },
      ...(options.withStorage ? { storage } : {})
    },
    requestAnimationFrame(callback) {
      callback();
    },
    console: {
      info(...args) {
        debugLogs.push(args);
      },
      error(...args) {
        debugLogs.push(args);
      }
    }
  };

  vm.createContext(context);
  vm.runInContext(productSource, context, { filename: "data/products.js" });
  vm.runInContext(gameSource, context, { filename: "data/games.js" });
  if (Array.isArray(options.products)) {
    context.CODE_LENS_PRODUCTS = Object.freeze(options.products);
  }
  if (Array.isArray(options.games)) {
    context.CODE_LENS_GAMES = Object.freeze(options.games);
  }
  vm.runInContext(matcherSource, context, { filename: "data/matcher.js" });
  if (options.withStorage) {
    context.crypto = require("node:crypto").webcrypto;
    context.TextEncoder = TextEncoder;
    vm.runInContext(storageSource, context, { filename: "data/user-store.js" });
  }
  const matcherCalls = [];
  if (options.traceMatcher) {
    const productionMatcher = context.CODE_LENS_MATCHER;
    context.CODE_LENS_MATCHER = Object.freeze({
      match(query, matchOptions) {
        const result = productionMatcher.match(query, matchOptions);
        matcherCalls.push({ query, result });
        return result;
      }
    });
  }

  const exposure = `
    globalThis.__codeLensTestApi = {
      findBestProduct,
      isPlausibleQuery,
      normalizeModelCode,
      parseHomepageUrl,
      handleSelection,
      showProduct,
      showGame,
      getImageSource,
      refreshWikipediaControls,
      getStateReady: () => stateReady,
      getSettings: () => settings,
      products,
      games,
      panel,
      details,
      status,
      showHomepagePreview
    };
  `;
  const instrumentedSource = contentSource.replace(/\}\)\(\);\s*$/, `${exposure}\n})();`);
  assert.notEqual(instrumentedSource, contentSource, "content script IIFE should be instrumentable");
  vm.runInContext(instrumentedSource, context, { filename: "content.js" });

  function advance(milliseconds) {
    now += milliseconds;
    while (true) {
      const dueTimer = [...timers.entries()]
        .filter(([, timer]) => timer.due <= now)
        .sort((first, second) => first[1].due - second[1].due)[0];
      if (!dueTimer) {
        return;
      }
      timers.delete(dueTimer[0]);
      dueTimer[1].callback();
    }
  }

  return {
    api: context.__codeLensTestApi,
    document,
    documentListeners,
    window,
    windowListeners,
    context,
    matcherCalls,
    debugLogs,
    advance,
    createElement: (tagName) => document.createElement(tagName),
    setSelection(text, endpoint = new FakeElement("span")) {
      const range = {
        startContainer: endpoint,
        endContainer: endpoint,
        getBoundingClientRect: () => endpoint.getBoundingClientRect()
      };
      window.getSelection = () => ({
        isCollapsed: false,
        rangeCount: 1,
        getRangeAt: () => range,
        toString: () => text
      });
    },
    dispatchSelection(text, endpoint = new FakeElement("span")) {
      documentListeners.get("mousedown")[0]({
        button: 0,
        clientX: 10,
        clientY: 10
      });
      this.setSelection(text, endpoint);
      return documentListeners.get("mouseup")[0]({
        button: 0,
        clientX: 14,
        clientY: 10,
        target: endpoint
      });
    }
  };
}

test("matches model codes after case, spacing, and punctuation normalization", () => {
  const { api } = createHarness();
  const products = api.products;

  assert.equal(api.findBestProduct("sm s928b", products).modelCode, "SM-S928B");
  assert.equal(api.findBestProduct("27 gr95qe", products).modelCode, "27GR95QE");
});

test("matches a product name with its brand and rejects unknown products", () => {
  const { api } = createHarness();
  const products = api.products;

  assert.equal(api.findBestProduct("Apple iPhone 15 Pro", products).modelCode, "A3102");
  assert.equal(api.findBestProduct("apple IPHONE 15 pro", products).modelCode, "A3102");
  assert.equal(api.findBestProduct("Unlisted Camera Model", products), null);
});

test("accepts plausible product selections and rejects generic text", () => {
  const { api } = createHarness();

  assert.equal(api.isPlausibleQuery("Samsung Galaxy S24 Ultra"), true);
  assert.equal(api.isPlausibleQuery("I love this product"), false);
  assert.equal(api.isPlausibleQuery("SM"), false);
  assert.equal(api.isPlausibleQuery("대한민국"), true);
  assert.equal(api.isPlausibleQuery("삼성전자"), true);
  assert.equal(api.isPlausibleQuery("동물의 숲"), true);
  assert.equal(api.isPlausibleQuery("SM-S928B"), true);
  assert.equal(api.isPlausibleQuery("안녕"), false);
  assert.equal(api.isPlausibleQuery("안녕하세요"), false);
});

test("does not choose arbitrarily when exact model codes or names are tied", () => {
  const { api } = createHarness();
  const duplicateCodeProducts = [
    { brand: "Brand A", name: "Device Alpha", modelCode: "AB-1234" },
    { brand: "Brand B", name: "Device Beta", modelCode: "AB1234" }
  ];
  const duplicateNameProducts = [
    { brand: "Acme", name: "Nova Phone", modelCode: "NOVA-100" },
    { brand: "Acme", name: "Nova Phone", modelCode: "NOVA-200" }
  ];

  assert.equal(api.findBestProduct("AB1234", duplicateCodeProducts), null);
  assert.equal(api.findBestProduct("Acme Nova Phone", duplicateNameProducts), null);
});

test("classifies HTTP, HTTPS, and allowed bare domains while rejecting user info", () => {
  const { api } = createHarness();

  assert.equal(api.parseHomepageUrl("http://example.com/path", false).protocol, "http:");
  assert.equal(api.parseHomepageUrl("https://example.com/path", false).protocol, "https:");
  assert.equal(api.parseHomepageUrl("example.com/path", true).hostname, "example.com");
  assert.equal(api.parseHomepageUrl("example.com/path", false), null);
  assert.equal(api.parseHomepageUrl("https://user:secret@example.com/", false), null);
});

test("URL selection takes precedence and omits query and fragment in the preview", async () => {
  const harness = createHarness();
  const { api } = harness;
  const endpoint = harness.createElement("span");
  await harness.dispatchSelection("https://example.com/products/SM-S928B?token=private#details", endpoint);

  assert.equal(api.panel.getAttribute("aria-label"), "홈페이지 미리보기");
  const displayUrl = api.details.children.find((child) => child.className === "site-url");
  const searchLink = api.details.children.find((child) => child.className === "search-button");
  assert.equal(displayUrl.textContent, "https://example.com/products/SM-S928B");
  assert.equal(decodeURIComponent(searchLink.href).includes("token=private"), false);
  assert.equal(decodeURIComponent(searchLink.href).includes("#details"), false);
});

test("ignores selections inside editable controls", async () => {
  const harness = createHarness();
  const input = harness.createElement("input");
  harness.setSelection("SM-S928B", input);

  await harness.api.handleSelection();

  assert.equal(harness.api.panel.hidden, true);
});

test("opens a hovered link only after the existing 800ms delay", () => {
  const harness = createHarness();
  const anchor = harness.createElement("a");
  anchor.href = "https://example.com/catalog";
  anchor.textContent = "Catalog";
  const pointerOver = harness.documentListeners.get("pointerover")[0];

  pointerOver({
    pointerType: "mouse",
    target: anchor,
    relatedTarget: null,
    composedPath: () => [anchor]
  });
  harness.advance(799);
  assert.equal(harness.api.panel.hidden, true);
  harness.advance(1);
  assert.equal(harness.api.panel.hidden, false);
  assert.equal(harness.api.panel.getAttribute("aria-label"), "홈페이지 미리보기");
});

test("keeps a hover preview open while the panel is hovered and closes after exit", () => {
  const harness = createHarness();
  const anchor = harness.createElement("a");
  anchor.href = "https://example.com/catalog";
  anchor.textContent = "Catalog";

  harness.documentListeners.get("pointerover")[0]({
    pointerType: "mouse",
    target: anchor,
    relatedTarget: null,
    composedPath: () => [anchor]
  });
  harness.advance(800);

  const panel = harness.api.panel;
  harness.documentListeners.get("pointerout")[0]({
    pointerType: "mouse",
    target: anchor,
    relatedTarget: panel,
    composedPath: () => [anchor]
  });
  panel.listeners.get("pointerenter")[0]();
  harness.advance(400);
  assert.equal(panel.hidden, false);

  panel.listeners.get("pointerleave")[0]({ relatedTarget: null });
  harness.advance(350);
  harness.advance(140);
  assert.equal(panel.hidden, true);
});

function createTextHoverHarness(text, options = {}) {
  const holder = { caret: null };
  const harness = createHarness({
    ...options,
    caretRangeFromPoint: () => holder.caret
  });
  const element = harness.createElement("p");
  const node = {
    nodeType: 3,
    textContent: text,
    parentElement: element,
    isConnected: true
  };
  function hoverMove(target, clientX = 50, clientY = 10, pointerType = "mouse") {
    harness.documentListeners.get("pointermove")[0]({
      pointerType,
      target,
      relatedTarget: null,
      clientX,
      clientY,
      composedPath: () => [target]
    });
  }
  return { harness, holder, element, node, hoverMove };
}

test("recognizes product text after the 800ms hover delay", () => {
  const { harness, holder, element, node, hoverMove } = createTextHoverHarness(
    "The new Galaxy S24 Ultra launched today"
  );
  holder.caret = { startContainer: node, startOffset: 13 };
  hoverMove(element);
  harness.advance(799);
  assert.equal(harness.api.panel.hidden, true);
  harness.advance(1);
  assert.equal(harness.api.panel.hidden, false);
  assert.equal(harness.api.panel.getAttribute("aria-label"), "제품 미리보기");
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "Galaxy S24 Ultra"
  );
});

test("keeps the original hover delay when the pointer moves within the same word", () => {
  const { harness, holder, element, node, hoverMove } = createTextHoverHarness(
    "The new Galaxy S24 Ultra launched today"
  );
  holder.caret = { startContainer: node, startOffset: 13 };
  hoverMove(element);
  harness.advance(400);
  holder.caret = { startContainer: node, startOffset: 10 };
  hoverMove(element);
  harness.advance(399);
  assert.equal(harness.api.panel.hidden, true);
  harness.advance(1);
  assert.equal(harness.api.panel.getAttribute("aria-label"), "제품 미리보기");
});

test("cancels a pending text hover when the pointer moves to another word", () => {
  const { harness, holder, element, node, hoverMove } = createTextHoverHarness(
    "Galaxy S24 Ultra and a totally unrelated notebook"
  );
  holder.caret = { startContainer: node, startOffset: 2 };
  hoverMove(element);
  harness.advance(400);
  holder.caret = { startContainer: node, startOffset: 45 };
  hoverMove(element);
  harness.advance(400);
  assert.equal(harness.api.panel.hidden, true);
  harness.advance(800);
  assert.equal(harness.api.panel.hidden, true);
});

test("matches an exact model code on text hover", () => {
  const { harness, holder, element, node, hoverMove } = createTextHoverHarness(
    "The replacement is SM-S928B today"
  );
  holder.caret = { startContainer: node, startOffset: 22 };
  hoverMove(element);
  harness.advance(800);
  assert.equal(harness.api.panel.hidden, false);
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "Galaxy S24 Ultra"
  );
});

test("matches a registered alias on text hover", () => {
  const { harness, holder, element, node, hoverMove } = createTextHoverHarness(
    "my Pixel Pro phone arrived",
    {
      products: [{
        id: "builtin:product:pixel",
        type: "product",
        origin: "builtin",
        name: "Pixel Phone",
        brand: "Example",
        modelCode: "PX-1",
        aliases: ["Pixel Pro"],
        imagePath: null
      }]
    }
  );
  holder.caret = { startContainer: node, startOffset: 5 };
  hoverMove(element);
  harness.advance(800);
  assert.equal(harness.api.panel.hidden, false);
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "Pixel Phone"
  );
});

test("matches a registered game alias on text hover", () => {
  const { harness, holder, element, node, hoverMove } = createTextHoverHarness(
    "I played Quest Alias yesterday",
    {
      games: [{
        id: "builtin:game:adventure",
        type: "game",
        origin: "builtin",
        name: "Adventure Sample",
        aliases: ["Quest Alias"],
        genre: [],
        platforms: []
      }]
    }
  );
  holder.caret = { startContainer: node, startOffset: 16 };
  hoverMove(element);
  harness.advance(800);
  assert.equal(harness.api.panel.getAttribute("aria-label"), "게임 미리보기");
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "Adventure Sample"
  );
});

test("does not open a panel for ordinary sentence words on hover", () => {
  const { harness, holder, element, node, hoverMove } = createTextHoverHarness(
    "I love this product so much"
  );
  holder.caret = { startContainer: node, startOffset: 4 };
  hoverMove(element);
  harness.advance(1600);
  assert.equal(harness.api.panel.hidden, true);
});

test("keeps link hover precedence on pointermove over anchors", () => {
  const { harness, hoverMove } = createTextHoverHarness("Galaxy S24 Ultra");
  const anchor = harness.createElement("a");
  anchor.href = "https://example.com/galaxy";
  anchor.textContent = "Galaxy S24 Ultra";
  hoverMove(anchor);
  harness.advance(799);
  assert.equal(harness.api.panel.hidden, true);
  harness.advance(1);
  assert.equal(harness.api.panel.getAttribute("aria-label"), "홈페이지 미리보기");
});

test("does not restart a pending link hover when the pointer moves within the link", () => {
  const harness = createHarness();
  const anchor = harness.createElement("a");
  anchor.href = "https://example.com/catalog";
  anchor.textContent = "Catalog";
  const pointerOver = harness.documentListeners.get("pointerover")[0];
  const pointerMove = harness.documentListeners.get("pointermove")[0];
  const event = {
    pointerType: "mouse",
    target: anchor,
    relatedTarget: null,
    composedPath: () => [anchor]
  };

  pointerOver(event);
  harness.advance(400);
  pointerMove(event);
  harness.advance(399);
  assert.equal(harness.api.panel.hidden, true);
  harness.advance(1);
  assert.equal(harness.api.panel.getAttribute("aria-label"), "홈페이지 미리보기");
});

test("cancels hover on drag start, blocks it during drag, and resumes after", () => {
  const { harness, holder, element, node, hoverMove } = createTextHoverHarness(
    "The new Galaxy S24 Ultra launched today"
  );
  holder.caret = { startContainer: node, startOffset: 13 };
  hoverMove(element);
  harness.advance(400);

  harness.documentListeners.get("mousedown")[0]({
    button: 0,
    clientX: 10,
    clientY: 10,
    target: element
  });
  harness.advance(800);
  assert.equal(harness.api.panel.hidden, true);

  hoverMove(element);
  harness.advance(1600);
  assert.equal(harness.api.panel.hidden, true);

  harness.documentListeners.get("mouseup")[0]({
    button: 0,
    clientX: 11,
    clientY: 10,
    target: element
  });
  hoverMove(element);
  harness.advance(800);
  assert.equal(harness.api.panel.hidden, false);
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "Galaxy S24 Ultra"
  );
});

test("does not search the same hover target repeatedly", () => {
  const { harness, holder, element, node, hoverMove } = createTextHoverHarness(
    "The new Galaxy S24 Ultra launched today",
    { traceMatcher: true }
  );
  holder.caret = { startContainer: node, startOffset: 13 };
  hoverMove(element);
  harness.advance(800);
  assert.equal(harness.api.panel.hidden, false);
  const callsAfterShow = harness.matcherCalls.length;
  assert.ok(callsAfterShow > 0);
  hoverMove(element);
  hoverMove(element);
  harness.advance(1600);
  assert.equal(harness.matcherCalls.length, callsAfterShow);
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "Galaxy S24 Ultra"
  );
});

test("does not let a stale hover target overwrite a newer one", () => {
  const { harness, holder, element, node, hoverMove } = createTextHoverHarness(
    "The new Galaxy S24 Ultra launched today"
  );
  const gameElement = harness.createElement("p");
  const gameNode = {
    nodeType: 3,
    textContent: "Super Mario Odyssey",
    parentElement: gameElement,
    isConnected: true
  };
  holder.caret = { startContainer: node, startOffset: 13 };
  hoverMove(element);
  harness.advance(400);
  holder.caret = { startContainer: gameNode, startOffset: 7 };
  hoverMove(gameElement);
  harness.advance(400);
  assert.equal(harness.api.panel.hidden, true);
  harness.advance(400);
  assert.equal(harness.api.panel.getAttribute("aria-label"), "게임 미리보기");
  harness.advance(800);
  assert.equal(harness.api.panel.getAttribute("aria-label"), "게임 미리보기");
});

test("does not let a pending selection replace a newer hover result", async () => {
  const { harness, holder, element, node, hoverMove } = createTextHoverHarness(
    "Super Mario Odyssey"
  );
  const endpoint = harness.createElement("span");
  harness.setSelection("Apple iPhone 15 Pro", endpoint);
  const selectionPromise = harness.api.handleSelection();

  harness.window.getSelection = () => null;
  holder.caret = { startContainer: node, startOffset: 7 };
  hoverMove(element);
  harness.advance(800);
  assert.equal(harness.api.panel.getAttribute("aria-label"), "게임 미리보기");
  await selectionPromise;

  assert.equal(harness.api.panel.getAttribute("aria-label"), "게임 미리보기");
});

test("respects hoverEnabled and dragEnabled settings", async () => {
  const { harness, holder, element, node, hoverMove } = createTextHoverHarness(
    "The new Galaxy S24 Ultra launched today",
    { withStorage: true }
  );
  const store = harness.context.CODE_LENS_STORAGE;
  await harness.api.getStateReady();

  await store.updateSettings({ hoverEnabled: false });
  await harness.api.getStateReady();
  holder.caret = { startContainer: node, startOffset: 13 };
  hoverMove(element);
  harness.advance(1600);
  assert.equal(harness.api.panel.hidden, true);

  await store.updateSettings({ hoverEnabled: true, dragEnabled: false });
  await harness.api.getStateReady();
  hoverMove(element);
  harness.advance(800);
  assert.equal(harness.api.panel.hidden, false);

  await harness.dispatchSelection("Super Mario Odyssey");
  harness.advance(200);
  assert.equal(harness.api.panel.hidden, true);
});

test("does not detect text hover inside editable elements or from touch pointers", () => {
  const editable = createTextHoverHarness("Galaxy S24 Ultra");
  const input = editable.harness.createElement("input");
  const inputNode = {
    nodeType: 3,
    textContent: "Galaxy S24 Ultra",
    parentElement: input,
    isConnected: true
  };
  editable.holder.caret = { startContainer: inputNode, startOffset: 3 };
  editable.hoverMove(input);
  editable.harness.advance(1600);
  assert.equal(editable.harness.api.panel.hidden, true);

  const contentEditable = createTextHoverHarness("Galaxy S24 Ultra");
  contentEditable.element.isContentEditable = true;
  contentEditable.holder.caret = {
    startContainer: contentEditable.node,
    startOffset: 3
  };
  contentEditable.hoverMove(contentEditable.element);
  contentEditable.harness.advance(1600);
  assert.equal(contentEditable.harness.api.panel.hidden, true);

  const panelTarget = createTextHoverHarness(
    "Galaxy S24 Ultra",
    { traceMatcher: true }
  );
  panelTarget.holder.caret = {
    startContainer: panelTarget.node,
    startOffset: 3
  };
  panelTarget.hoverMove(panelTarget.harness.api.panel);
  panelTarget.harness.advance(1600);
  assert.equal(panelTarget.harness.api.panel.hidden, true);
  assert.equal(panelTarget.harness.matcherCalls.length, 0);

  const touch = createTextHoverHarness("The new Galaxy S24 Ultra launched today");
  touch.holder.caret = { startContainer: touch.node, startOffset: 13 };
  touch.hoverMove(touch.element, 50, 10, "touch");
  touch.harness.advance(1600);
  assert.equal(touch.harness.api.panel.hidden, true);
});

test("shows ambiguous results on hover without choosing one", () => {
  const product = (id, brand, modelCode) => ({
    id,
    type: "product",
    origin: "builtin",
    name: "Nova Phone",
    brand,
    modelCode,
    aliases: [],
    imagePath: null
  });
  const { harness, holder, element, node, hoverMove } = createTextHoverHarness(
    "the Nova Phone arrived",
    { products: [product("b1", "Brand A", "NOVA-1"), product("b2", "Brand B", "NOVA-2")] }
  );
  holder.caret = { startContainer: node, startOffset: 6 };
  hoverMove(element);
  harness.advance(800);
  assert.match(harness.api.status.textContent, /여러 항목이 일치합니다/);
});

test("Escape closes an open preview", async () => {
  const harness = createHarness();
  const endpoint = harness.createElement("span");
  harness.setSelection("Apple iPhone 15 Pro", endpoint);
  await harness.api.handleSelection();

  harness.documentListeners.get("keydown")[0]({ key: "Escape" });
  harness.advance(140);

  assert.equal(harness.api.panel.hidden, true);
});

test("selecting a game uses the shared panel and displays available game data", async () => {
  const harness = createHarness();
  await harness.dispatchSelection("Super Mario Odyssey");

  assert.equal(harness.api.panel.getAttribute("aria-label"), "게임 미리보기");
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "Super Mario Odyssey"
  );
  assert.ok(harness.api.details.children.some((child) => child.textContent === "Nintendo EPD"));
  assert.ok(harness.api.details.children.some((child) => child.textContent === "장르: Platformer"));
  assert.ok(harness.api.details.children.some((child) => child.textContent === "출시일: 2017-10-27"));
  assert.ok(harness.api.details.children.some((child) => child.textContent === "지원 플랫폼: Nintendo Switch"));
});

test("routes the cleaned Animal Crossing selection through the production matcher to game rendering", async () => {
  const harness = createHarness({ traceMatcher: true });
  const rawSelection = "\u00a0Animal Crossing:\n  New Horizons \t";
  await harness.dispatchSelection(rawSelection);

  assert.equal(harness.api.isPlausibleQuery("Animal Crossing: New Horizons"), true);
  assert.equal(harness.matcherCalls.length, 1);
  assert.equal(harness.matcherCalls[0].query, "Animal Crossing: New Horizons");
  assert.deepEqual(
    {
      status: harness.matcherCalls[0].result.status,
      type: harness.matcherCalls[0].result.type,
      matchReason: harness.matcherCalls[0].result.matchReason,
      id: harness.matcherCalls[0].result.item.id
    },
    {
      status: "matched",
      type: "game",
      matchReason: "name",
      id: "builtin:game:animal-crossing-new-horizons"
    }
  );
  assert.equal(harness.api.panel.getAttribute("aria-label"), "게임 미리보기");
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "Animal Crossing: New Horizons"
  );
  assert.ok(harness.api.details.children.some((child) => child.textContent === "Nintendo EPD"));
});

test("routes the other built-in game names through the real selection path", async () => {
  for (const title of [
    "Super Mario Odyssey",
    "The Legend of Zelda: Tears of the Kingdom"
  ]) {
    const harness = createHarness({ traceMatcher: true });
    await harness.dispatchSelection(title);

    assert.equal(harness.matcherCalls.length, 1, title);
    assert.equal(harness.matcherCalls[0].query, title);
    assert.equal(harness.matcherCalls[0].result.status, "matched", title);
    assert.equal(harness.matcherCalls[0].result.type, "game", title);
    assert.equal(harness.api.panel.getAttribute("aria-label"), "게임 미리보기", title);
    assert.equal(
      harness.api.details.children.find((child) => child.className === "product-name").textContent,
      title
    );
  }
});

test("allows exact registered long and single-word game names through the matcher", async () => {
  const extraGames = [
    { id: "test:game:minecraft", type: "game", name: "Minecraft", aliases: [] },
    { id: "test:game:hades", type: "game", name: "Hades", aliases: [] }
  ];
  const registeredTitles = [
    "The Legend of Zelda: Tears of the Kingdom",
    "Minecraft",
    "Hades"
  ];
  const existingGames = createHarness().api.games;

  for (const title of registeredTitles) {
    const harness = createHarness({
      games: [...existingGames, ...extraGames]
    });
    harness.setSelection(title);
    await harness.api.handleSelection();

    assert.equal(harness.api.panel.getAttribute("aria-label"), "게임 미리보기", title);
    assert.equal(
      harness.api.details.children.find((child) => child.className === "product-name").textContent,
      title
    );
  }
});

test("allows an exact registered game alias through the matcher", async () => {
  const base = createHarness();
  const mario = base.api.games.find((item) => item.name === "Super Mario Odyssey");
  const harness = createHarness({
    traceMatcher: true,
    games: base.api.games.map((item) => item.id === mario.id
      ? { ...item, aliases: ["Super Mario Adventure"] }
      : item)
  });
  await harness.dispatchSelection("Super Mario Adventure");

  assert.equal(harness.matcherCalls.length, 1);
  assert.equal(harness.matcherCalls[0].result.status, "matched");
  assert.equal(harness.matcherCalls[0].result.matchReason, "alias");
  assert.equal(harness.api.panel.getAttribute("aria-label"), "게임 미리보기");
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "Super Mario Odyssey"
  );
});

test("keeps an unregistered generic sentence blocked by the existing query filter", async () => {
  const harness = createHarness({ traceMatcher: true });
  await harness.dispatchSelection("I really enjoyed watching this game today");

  assert.equal(harness.matcherCalls.length, 1);
  assert.equal(harness.matcherCalls[0].result.status, "not-found");
  assert.equal(harness.api.panel.hidden, true);
});

test("exact long game names take priority over a legacy product token match", async () => {
  const base = createHarness();
  const collisionProduct = {
    id: "test:product:zelda-collision",
    type: "product",
    name: "Tears of the Kingdom",
    aliases: [],
    brand: "Zelda",
    modelCode: "KINGDOM-100"
  };
  const harness = createHarness({
    products: [...base.api.products, collisionProduct],
    games: base.api.games
  });
  harness.setSelection("The Legend of Zelda: Tears of the Kingdom");

  await harness.api.handleSelection();

  assert.equal(harness.api.panel.getAttribute("aria-label"), "게임 미리보기");
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "The Legend of Zelda: Tears of the Kingdom"
  );
});

test("allows only registered short model codes or SKUs through selection handling", async () => {
  const products = [
    {
      id: "test:product:short-model",
      type: "product",
      name: "Short Model Product",
      aliases: [],
      brand: "Test Brand",
      modelCode: "A7C"
    },
    {
      id: "test:product:short-sku",
      type: "product",
      name: "Short SKU Product",
      aliases: [],
      brand: "Test Brand",
      modelCode: null,
      sku: "Q2"
    }
  ];

  for (const [query, expectedName] of [
    ["A7C", "Short Model Product"],
    ["Q2", "Short SKU Product"]
  ]) {
    const harness = createHarness({ products, games: [] });
    harness.setSelection(query);
    await harness.api.handleSelection();

    assert.equal(harness.api.panel.getAttribute("aria-label"), "제품 미리보기");
    assert.equal(
      harness.api.details.children.find((child) => child.className === "product-name").textContent,
      expectedName
    );
  }

  const unregistered = createHarness({ products, games: [] });
  unregistered.setSelection("Z9");
  await unregistered.api.handleSelection();
  assert.equal(unregistered.api.panel.hidden, true);
});

test("keeps registered product model-code selection in the product preview", async () => {
  const harness = createHarness({ traceMatcher: true });
  await harness.dispatchSelection("SM-S928B");

  assert.equal(harness.matcherCalls.length, 1);
  assert.equal(harness.matcherCalls[0].result.status, "matched");
  assert.equal(harness.matcherCalls[0].result.type, "product");
  assert.equal(harness.api.panel.getAttribute("aria-label"), "제품 미리보기");
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "Galaxy S24 Ultra"
  );
});

test("loads saved products and games into the live content matcher", async () => {
  const harness = createHarness({ withStorage: true, traceMatcher: true });
  await harness.api.stateReady;
  const store = harness.context.CODE_LENS_STORAGE;
  await store.saveUserRecord("product", {
    name: "My Local Camera",
    brand: "Local Brand",
    modelCode: "LC-100",
    sku: "CAM-100",
    aliases: ["Camera One"]
  }, [...harness.api.products, ...harness.api.games]);
  await store.saveUserRecord("game", {
    name: "My Local Game",
    aliases: ["Local Adventure"],
    genre: ["Adventure"],
    platforms: ["Desktop"]
  }, [...harness.api.products, ...harness.api.games]);
  await harness.api.getStateReady();

  await harness.dispatchSelection("CAM-100");
  assert.equal(harness.api.panel.getAttribute("aria-label"), "제품 미리보기");
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "My Local Camera"
  );

  await harness.dispatchSelection("Local Adventure");
  assert.equal(harness.api.panel.getAttribute("aria-label"), "게임 미리보기");
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "My Local Game"
  );
  assert.equal(harness.matcherCalls.at(-1).result.matchReason, "alias");
});

test("applies enabled and selection settings to the actual selection listener", async () => {
  const harness = createHarness({ withStorage: true, traceMatcher: true });
  await harness.api.stateReady;
  const store = harness.context.CODE_LENS_STORAGE;

  await store.updateSettings({ enabled: false });
  await harness.api.getStateReady();
  await harness.dispatchSelection("Super Mario Odyssey");
  assert.equal(harness.api.panel.hidden, true);
  assert.equal(harness.matcherCalls.length, 0);

  await store.updateSettings({ enabled: true, selectionEnabled: false });
  await harness.api.getStateReady();
  await harness.dispatchSelection("Super Mario Odyssey");
  assert.equal(harness.api.panel.hidden, true);
  assert.equal(harness.matcherCalls.length, 0);

  await store.updateSettings({ selectionEnabled: true });
  await harness.api.getStateReady();
  await store.updateSettings({ showPreview: false });
  await harness.api.getStateReady();
  await harness.dispatchSelection("Super Mario Odyssey");
  assert.equal(harness.api.panel.hidden, true);
  assert.equal(harness.matcherCalls.length, 0);

  await store.updateSettings({ showPreview: true });
  await harness.api.getStateReady();
  await harness.dispatchSelection("Super Mario Odyssey");
  assert.equal(harness.api.panel.getAttribute("aria-label"), "게임 미리보기");
  assert.equal(harness.matcherCalls.length, 1);
});

test("uses the configured hover delay and respects the hover toggle", async () => {
  const harness = createHarness({ withStorage: true });
  await harness.api.stateReady;
  const store = harness.context.CODE_LENS_STORAGE;
  await store.updateSettings({ hoverDelayMs: 900 });
  await harness.api.getStateReady();

  const anchor = harness.createElement("a");
  anchor.href = "https://example.com/catalog";
  anchor.textContent = "Catalog";
  const pointerOver = harness.documentListeners.get("pointerover")[0];
  const event = {
    pointerType: "mouse",
    target: anchor,
    relatedTarget: null,
    composedPath: () => [anchor]
  };
  pointerOver(event);
  harness.advance(899);
  assert.equal(harness.api.panel.hidden, true);
  harness.advance(1);
  assert.equal(harness.api.panel.hidden, false);

  await store.updateSettings({ hoverEnabled: false });
  await harness.api.getStateReady();
  harness.advance(140);
  pointerOver(event);
  harness.advance(1000);
  assert.equal(harness.api.panel.hidden, true);
});

test("keeps product text and placeholder when image data or optional fields are missing", () => {
  const { api } = createHarness();
  api.showProduct({
    name: "Sparse Product",
    brand: null,
    modelCode: undefined,
    imagePath: null
  }, "Sparse Product");

  assert.equal(api.details.children.some((child) => child.className === "product-brand"), false);
  assert.equal(api.details.children.some((child) => child.className === "product-model"), false);
  const imageFrame = api.details.children.find((child) => child.className === "image-frame");
  assert.ok(imageFrame.children.some((child) => child.className === "image-placeholder"));
  assert.equal(imageFrame.children.some((child) => child.className === "product-image"), false);
  assert.equal(
    api.details.children.find((child) => child.className === "product-name").textContent,
    "Sparse Product"
  );
});

test("omits blank product fields and retains populated product fields", () => {
  const { api } = createHarness();
  api.showProduct({
    name: "Galaxy S24 Ultra",
    brand: "Samsung",
    modelCode: "SM-S928B",
    imagePath: null
  }, "Galaxy S24 Ultra");

  assert.equal(
    api.details.children.find((child) => child.className === "product-brand").textContent,
    "Samsung"
  );
  assert.equal(
    api.details.children.find((child) => child.className === "product-model").textContent,
    "모델: SM-S928B"
  );

  api.showProduct({
    name: "Blank Fields Product",
    brand: " ",
    modelCode: "",
    imagePath: null
  }, "Blank Fields Product");
  assert.equal(api.details.children.some((child) => child.className === "product-brand"), false);
  assert.equal(api.details.children.some((child) => child.className === "product-model"), false);
});

test("renders populated product description, category, release date, and specifications", () => {
  const { api } = createHarness();
  api.showProduct({
    name: "Detailed Product",
    category: "Audio",
    description: "A locally stored description.",
    releaseDate: "2026-01-02",
    specifications: [
      { name: "Battery", value: "12 hours" },
      { name: "Invalid", value: " " },
      null
    ],
    imagePath: null
  }, "Detailed Product");

  const renderedText = api.details.children.map((child) => child.textContent);
  assert.ok(renderedText.includes("분류: Audio"));
  assert.ok(renderedText.includes("A locally stored description."));
  assert.ok(renderedText.includes("출시일: 2026-01-02"));
  assert.ok(renderedText.includes("Battery: 12 hours"));
  assert.equal(renderedText.some((text) => text.includes("Invalid")), false);
});

test("omits empty and invalid genre or platform rows", () => {
  const { api } = createHarness();
  api.showGame({
    name: "Empty Metadata Game",
    genre: [],
    platforms: [" ", null, 4],
    imagePath: null
  }, "Empty Metadata Game");

  assert.equal(api.details.children.some((child) => child.textContent.startsWith("장르:")), false);
  assert.equal(api.details.children.some((child) => child.textContent.startsWith("지원 플랫폼:")), false);
});

test("uses one local image treatment for products and games and preserves text on load failure", () => {
  const { api } = createHarness();
  api.showProduct({
    type: "product",
    name: "Local Product",
    brand: "Local",
    imagePath: "images/products/local-product.webp"
  }, "Local Product");
  const productFrame = api.details.children.find((child) => child.className === "image-frame");
  const productImage = productFrame.children.find((child) => child.className === "product-image");
  assert.equal(productImage.src, "chrome-extension://test/images/products/local-product.webp");
  assert.equal(productImage.alt, "Local Local Product");
  productImage.listeners.get("error")[0]();
  assert.equal(productFrame.children.some((child) => child.className === "product-image"), false);
  assert.ok(productFrame.children.some((child) => child.className === "image-placeholder"));
  assert.equal(
    api.details.children.find((child) => child.className === "product-name").textContent,
    "Local Product"
  );

  api.showGame({
    type: "game",
    name: "Local Game",
    imagePath: "images/games/local-game.png",
    genre: [],
    platforms: []
  }, "Local Game");
  const gameFrame = api.details.children.find((child) => child.className === "image-frame");
  const gameImage = gameFrame.children.find((child) => child.className === "product-image");
  assert.equal(gameImage.src, "chrome-extension://test/images/games/local-game.png");
  gameImage.listeners.get("load")[0]();
  assert.equal(gameImage.hidden, false);
  assert.equal(
    gameFrame.children.find((child) => child.className === "image-placeholder").hidden,
    true
  );
});

test("rejects malformed or remote image paths without suppressing preview text", () => {
  const { api } = createHarness();
  api.showGame({
    type: "game",
    name: "Safe Fallback Game",
    imagePath: "https://images.example/game.png"
  }, "Safe Fallback Game");

  const imageFrame = api.details.children.find((child) => child.className === "image-frame");
  assert.equal(imageFrame.children.some((child) => child.className === "product-image"), false);
  assert.ok(imageFrame.children.some((child) => child.className === "image-placeholder"));
  assert.equal(
    api.details.children.find((child) => child.className === "product-name").textContent,
    "Safe Fallback Game"
  );
});

test("shows uploaded data-url images in product and game previews", () => {
  const { api } = createHarness();
  const productDataUrl = "data:image/png;base64,AAAA";
  api.showProduct({
    type: "product",
    kind: "product",
    name: "Uploaded Product",
    brand: "Studio",
    imageDataUrl: productDataUrl,
    imagePath: null
  }, "Uploaded Product");
  let frame = api.details.children.find((child) => child.className === "image-frame");
  let image = frame.children.find((child) => child.className === "product-image");
  assert.equal(image.src, productDataUrl);
  assert.equal(image.hidden, true);
  image.listeners.get("load")[0]();
  assert.equal(image.hidden, false);
  assert.equal(
    frame.children.find((child) => child.className === "image-placeholder").hidden,
    true
  );

  const gameDataUrl = "data:image/webp;base64,BBBB";
  api.showGame({
    type: "game",
    kind: "game",
    name: "Uploaded Game",
    imageDataUrl: gameDataUrl,
    imagePath: null
  }, "Uploaded Game");
  frame = api.details.children.find((child) => child.className === "image-frame");
  image = frame.children.find((child) => child.className === "product-image");
  assert.equal(image.src, gameDataUrl);
  image.listeners.get("error")[0]();
  assert.equal(frame.children.some((child) => child.className === "product-image"), false);
  assert.ok(frame.children.some((child) => child.className === "image-placeholder"));
  assert.equal(
    api.details.children.find((child) => child.className === "product-name").textContent,
    "Uploaded Game"
  );
});

test("resolves images for every unified kind and rejects unsafe image sources", () => {
  const { api } = createHarness();
  const dataUrl = "data:image/png;base64,AAAA";
  for (const kind of ["product", "game", "website", "other"]) {
    assert.equal(api.getImageSource({ type: kind, kind, imageDataUrl: dataUrl }), dataUrl);
    assert.equal(
      api.getImageSource({ type: kind, kind, imagePath: "images/products/shared.png" }),
      "chrome-extension://test/images/products/shared.png"
    );
    assert.equal(
      api.getImageSource({ type: kind, kind, imagePath: "images/games/shared.png" }),
      "chrome-extension://test/images/games/shared.png"
    );
    assert.equal(api.getImageSource({ type: kind, kind, imagePath: "https://example.com/x.png" }), null);
    assert.equal(api.getImageSource({ type: kind, kind, imagePath: "images/products/../secret.png" }), null);
    assert.equal(api.getImageSource({ type: kind, kind, imagePath: "images/products/x.svg" }), null);
    assert.equal(api.getImageSource({ type: kind, kind, imageDataUrl: "data:text/html;base64,AAAA" }), null);
    assert.equal(api.getImageSource({ type: kind, kind }), null);
  }
});

test("reflects uploaded image changes and deletions without stale preview images", async () => {
  const harness = createHarness({ withStorage: true });
  const { api } = harness;
  const store = harness.context.CODE_LENS_STORAGE;
  await api.getStateReady();

  const firstDataUrl = "data:image/png;base64,AAAA";
  const secondDataUrl = "data:image/png;base64,BBBB";
  const created = await store.createItem({
    kind: "product",
    name: "Preview Speaker",
    brand: "Studio",
    modelCode: "PS-100",
    imageDataUrl: firstDataUrl
  });
  await api.getStateReady();

  await harness.dispatchSelection("Preview Speaker");
  let frame = api.details.children.find((child) => child.className === "image-frame");
  assert.equal(
    frame.children.find((child) => child.className === "product-image")?.src,
    firstDataUrl
  );

  await store.updateItem(created.id, {
    name: "Preview Speaker",
    brand: "Studio",
    modelCode: "PS-100",
    imageDataUrl: secondDataUrl
  });
  await api.getStateReady();

  await harness.dispatchSelection("Preview Speaker");
  frame = api.details.children.find((child) => child.className === "image-frame");
  const updatedImage = frame.children.find((child) => child.className === "product-image");
  assert.equal(updatedImage?.src, secondDataUrl);
  assert.notEqual(updatedImage?.src, firstDataUrl);

  await store.deleteItem(created.id);
  await api.getStateReady();

  await harness.dispatchSelection("Preview Speaker");
  assert.equal(
    api.details.children.some((child) => child.className === "image-frame"),
    false
  );
  assert.equal(
    api.details.children.some((child) => child.className === "product-name"),
    false
  );
  assert.match(api.status.textContent, /찾지 못했습니다/);
});

test("refreshes the catalog when only image assets change in storage", async () => {
  const harness = createHarness({ withStorage: true });
  const { api } = harness;
  const store = harness.context.CODE_LENS_STORAGE;
  await api.getStateReady();

  const firstDataUrl = "data:image/png;base64,AAAA";
  await store.createItem({
    kind: "product",
    name: "Asset Speaker",
    brand: "Studio",
    modelCode: "AS-100",
    imageDataUrl: firstDataUrl
  });
  await api.getStateReady();
  await harness.dispatchSelection("Asset Speaker");
  let frame = api.details.children.find((child) => child.className === "image-frame");
  assert.equal(
    frame.children.find((child) => child.className === "product-image")?.src,
    firstDataUrl
  );

  const { createHash } = require("node:crypto");
  const replacementDataUrl = "data:image/png;base64,CCCC";
  const replacementId = `sha256:${createHash("sha256").update(replacementDataUrl).digest("hex")}`;
  const local = harness.context.chrome.storage.local;
  const storedAssets = await new Promise((resolve) => {
    local.get("codeLensImageAssetsV2", (stored) => resolve(stored.codeLensImageAssetsV2));
  });
  const nextAssets = {
    schemaVersion: 1,
    assets: storedAssets.assets.map((asset) => ({
      ...asset,
      id: replacementId,
      dataUrl: replacementDataUrl
    }))
  };
  await new Promise((resolve) => {
    local.set({ codeLensImageAssetsV2: nextAssets }, resolve);
  });
  await api.getStateReady();

  await harness.dispatchSelection("Asset Speaker");
  frame = api.details.children.find((child) => child.className === "image-frame");
  assert.equal(
    frame?.children.some((child) => child.className === "product-image") ?? false,
    false
  );
});

test("shows Wikipedia lookup for built-in matches and valid unregistered selections only", async () => {
  const builtIn = createHarness();
  await builtIn.dispatchSelection("Super Mario Odyssey");
  assert.ok(builtIn.api.details.children.some((child) => (
    child.className === "wikipedia-section" && !child.hidden
  )));

  const userGame = {
    id: "user:game:local-title",
    type: "game",
    origin: "user",
    name: "My Private Game",
    aliases: []
  };
  const userHarness = createHarness({ games: [...createHarness().api.games, userGame] });
  await userHarness.dispatchSelection("My Private Game");
  assert.equal(userHarness.api.details.children.some((child) => (
    child.className === "wikipedia-section"
  )), false);

  const urlHarness = createHarness();
  await urlHarness.dispatchSelection("https://example.com/product");
  assert.equal(urlHarness.api.panel.getAttribute("aria-label"), "홈페이지 미리보기");
  assert.equal(urlHarness.api.details.children.some((child) => (
    child.className === "wikipedia-section"
  )), false);

  const base = createHarness();
  const duplicateProduct = {
    id: "builtin:product:duplicate-game-title",
    type: "product",
    origin: "builtin",
    name: "Super Mario Odyssey",
    aliases: []
  };
  const ambiguous = createHarness({
    products: [...base.api.products, duplicateProduct],
    games: base.api.games
  });
  await ambiguous.dispatchSelection("Super Mario Odyssey");
  assert.match(ambiguous.api.status.textContent, /여러 항목이 일치합니다/);
  assert.equal(ambiguous.api.details.children.some((child) => (
    child.className === "wikipedia-section"
  )), false);

  const unregistered = createHarness();
  await unregistered.dispatchSelection("Unknown Game Title");
  assert.ok(unregistered.api.details.children.some((child) => (
    child.className === "wikipedia-section" && !child.hidden
  )));

  for (const query of ["대한민국", "삼성전자", "동물의 숲"]) {
    const koreanUnregistered = createHarness();
    await koreanUnregistered.dispatchSelection(query);
    assert.ok(koreanUnregistered.api.details.children.some((child) => (
      child.className === "wikipedia-section" && !child.hidden
    )), query);
  }

  const invalidQueryHarness = createHarness();
  invalidQueryHarness.api.showProduct({
    id: "builtin:product:test",
    type: "product",
    origin: "builtin",
    name: "Short"
  }, "x");
  assert.equal(invalidQueryHarness.api.details.children.some((child) => (
    child.className === "wikipedia-section"
  )), false);
});

test("keeps registered product and game matches ahead of the Wikipedia fallback", async () => {
  const productHarness = createHarness();
  await productHarness.dispatchSelection("SM-S928B");
  assert.equal(productHarness.api.panel.getAttribute("aria-label"), "제품 미리보기");
  assert.ok(productHarness.api.details.children.some((child) => (
    child.className === "wikipedia-section" && !child.hidden
  )));

  const gameHarness = createHarness();
  await gameHarness.dispatchSelection("Super Mario Odyssey");
  assert.equal(gameHarness.api.panel.getAttribute("aria-label"), "게임 미리보기");
  assert.ok(gameHarness.api.details.children.some((child) => (
    child.className === "wikipedia-section" && !child.hidden
  )));
});

test("sends a Wikipedia request only after button click and renders text-only response", async () => {
  const sentMessages = [];
  const harness = createHarness({
    sendMessage(message, callback) {
      sentMessages.push(message);
      callback({
        status: "api-result",
        requestId: message.requestId,
        article: {
          title: "Super Mario Odyssey",
          description: "A platform game",
          extract: "<img src=x onerror=alert(1)>",
          pageUrl: "https://en.wikipedia.org/wiki/Super_Mario_Odyssey",
          titleMatchesQuery: true
        }
      });
    }
  });
  await harness.dispatchSelection("Super Mario Odyssey");
  assert.equal(sentMessages.length, 0);
  const section = harness.api.details.children.find((child) => child.className === "wikipedia-section");
  assert.equal(section.getAttribute("data-state"), "api-idle");
  const button = section.children.find((child) => child.className.includes("wikipedia-button"));
  await button.listeners.get("click")[0]();

  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].type, "CODE_LENS_WIKIPEDIA_LOOKUP");
  assert.equal(sentMessages[0].query, "Super Mario Odyssey");
  assert.match(sentMessages[0].requestId, /^[0-9a-z-]+$/i);
  const result = section.children.find((child) => child.className === "wikipedia-result");
  assert.equal(result.getAttribute("data-state"), "api-result");
  assert.equal(result.children.find((child) => child.className === "wikipedia-extract").textContent,
    "<img src=x onerror=alert(1)>");
  assert.equal(result.children.some((child) => child.tagName === "IMG"), false);
  assert.equal(result.children.find((child) => child.className.includes("wikipedia-source-link")).href,
    "https://en.wikipedia.org/wiki/Super_Mario_Odyssey");
});

test("does not render a stale Wikipedia response over a newer preview", async () => {
  let responseCallback;
  let requestId;
  const harness = createHarness({
    sendMessage(message, callback) {
      responseCallback = callback;
      requestId = message.requestId;
    }
  });
  await harness.dispatchSelection("Super Mario Odyssey");
  const section = harness.api.details.children.find((child) => child.className === "wikipedia-section");
  const button = section.children.find((child) => child.className.includes("wikipedia-button"));
  const request = button.listeners.get("click")[0]();
  await harness.dispatchSelection("Animal Crossing: New Horizons");
  responseCallback({
    status: "api-result",
    requestId,
    article: {
      title: "Old Article",
      description: "",
      extract: "Stale result",
      pageUrl: "https://en.wikipedia.org/wiki/Old_Article",
      titleMatchesQuery: false
    }
  });
  await request;
  assert.equal(harness.api.details.children.some((child) => (
    child.className === "wikipedia-extract" && child.textContent === "Stale result"
  )), false);
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "Animal Crossing: New Horizons"
  );
});

test("prevents duplicate clicks while loading and resets stale work when the option changes", async () => {
  let responseCallback;
  let requestId;
  let sentCount = 0;
  const harness = createHarness({
    withStorage: true,
    sendMessage(_message, callback) {
      sentCount += 1;
      responseCallback = callback;
      requestId = _message.requestId;
    }
  });
  await harness.api.stateReady;
  await harness.dispatchSelection("Super Mario Odyssey");
  const section = harness.api.details.children.find((child) => child.className === "wikipedia-section");
  const button = section.children.find((child) => child.className.includes("wikipedia-button"));
  const request = button.listeners.get("click")[0]();
  assert.equal(button.disabled, true);
  assert.equal(section.getAttribute("data-state"), "api-loading");
  await button.listeners.get("click")[0]();
  assert.equal(sentCount, 1);

  await harness.context.CODE_LENS_STORAGE.updateSettings({ wikipediaLookupEnabled: false });
  await harness.api.getStateReady();
  await harness.context.CODE_LENS_STORAGE.updateSettings({ wikipediaLookupEnabled: true });
  await harness.api.getStateReady();
  assert.equal(section.hidden, false);
  assert.equal(button.disabled, false);
  assert.equal(section.getAttribute("data-state"), "api-idle");

  responseCallback({
    status: "api-result",
    requestId,
    article: {
      title: "Stale Article",
      description: "",
      extract: "Stale response",
      pageUrl: "https://en.wikipedia.org/wiki/Stale_Article",
      titleMatchesQuery: false
    }
  });
  await request;
  assert.equal(section.children.some((child) => child.textContent === "Stale response"), false);
});

test("preserves the local preview and labels redirected Wikipedia titles", async () => {
  const harness = createHarness({
    sendMessage(message, callback) {
      callback({
        status: "api-result",
        requestId: message.requestId,
        article: {
          title: "Canonical Article",
          description: "",
          extract: "Summary text",
          pageUrl: "https://en.wikipedia.org/wiki/Canonical_Article",
          titleMatchesQuery: false
        }
      });
    }
  });
  await harness.dispatchSelection("Super Mario Odyssey");
  const section = harness.api.details.children.find((child) => child.className === "wikipedia-section");
  await section.children.find((child) => child.className.includes("wikipedia-button"))
    .listeners.get("click")[0]();

  assert.match(section.children.find((child) => child.className === "wikipedia-status").textContent,
    /에서 연결된 문서: Canonical Article/);
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "Super Mario Odyssey"
  );
});

test("hides the Wikipedia button when its option is disabled without hiding the preview", async () => {
  const harness = createHarness({ withStorage: true });
  await harness.api.stateReady;
  await harness.dispatchSelection("Super Mario Odyssey");
  const section = harness.api.details.children.find((child) => child.className === "wikipedia-section");
  assert.ok(section);
  await harness.context.CODE_LENS_STORAGE.updateSettings({ wikipediaLookupEnabled: false });
  await harness.api.getStateReady();

  assert.equal(section.hidden, true);
  assert.equal(harness.api.panel.hidden, false);
  assert.equal(
    harness.api.details.children.find((child) => child.className === "product-name").textContent,
    "Super Mario Odyssey"
  );
});

test("logs content-script Wikipedia stages without exposing the query", async () => {
  const harness = createHarness({
    debug: true,
    sendMessage(message, callback) {
      callback({
        status: "api-result",
        requestId: message.requestId,
        article: {
          title: "Sample Game",
          description: "",
          extract: "A short summary.",
          pageUrl: "https://en.wikipedia.org/wiki/Sample_Game",
          titleMatchesQuery: true
        }
      });
    }
  });
  await harness.dispatchSelection("Sensitive Search Term");
  const section = harness.api.details.children.find((child) => child.className === "wikipedia-section");
  const button = section.children.find((child) => child.className.includes("wikipedia-button"));
  await button.listeners.get("click")[0]();

  const entries = harness.debugLogs.map((args) => JSON.parse(args[1]));
  assert.ok(harness.debugLogs.every((args) => args[0] === "[CODE LENS]"));
  assert.deepEqual(entries.map((entry) => entry.stage), [
    "button-click",
    "message-send",
    "message-response",
    "result-received",
    "result-rendered"
  ]);
  assert.ok(entries.every((entry) => entry.requestId));
  assert.equal(new Set(entries.map((entry) => entry.requestId)).size, 1);
  assert.ok(entries.every((entry) => !JSON.stringify(entry).includes("Sensitive Search Term")));
});

test("handles an invalidated extension context without retrying or mislabeling render errors", async () => {
  let sentCount = 0;
  const harness = createHarness({
    debug: true,
    sendMessage() {
      sentCount += 1;
      throw new Error("Extension context invalidated.");
    }
  });
  await harness.dispatchSelection("Unknown Game Title");
  const section = harness.api.details.children.find((child) => child.className === "wikipedia-section");
  const button = section.children.find((child) => child.className.includes("wikipedia-button"));

  await button.listeners.get("click")[0]();
  await button.listeners.get("click")[0]();

  assert.equal(sentCount, 1);
  assert.equal(button.disabled, true);
  assert.equal(section.getAttribute("data-state"), "api-error");
  assert.match(
    section.children.find((child) => child.className === "wikipedia-status").textContent,
    /페이지를 새로고침/
  );

  const entries = harness.debugLogs.map((args) => JSON.parse(args[1]));
  assert.ok(entries.some((entry) => (
    entry.stage === "message-send" &&
    entry.errorCode === "context-invalidated"
  )));
  assert.equal(entries.some((entry) => entry.stage === "result-render"), false);
});

test("handles context invalidation reported through chrome.runtime.lastError", async () => {
  const harness = createHarness({
    debug: true,
    runtimeError: new Error("Extension context invalidated."),
    sendMessage(_message, callback) {
      callback();
    }
  });
  await harness.dispatchSelection("Unknown Game Title");
  const section = harness.api.details.children.find((child) => child.className === "wikipedia-section");
  const button = section.children.find((child) => child.className.includes("wikipedia-button"));

  await button.listeners.get("click")[0]();

  assert.equal(button.disabled, true);
  assert.equal(section.getAttribute("data-state"), "api-error");
  const entries = harness.debugLogs.map((args) => JSON.parse(args[1]));
  assert.ok(entries.some((entry) => (
    entry.stage === "message-response" &&
    entry.errorCode === "context-invalidated"
  )));
});

test("keeps the homepage preview code free of automatic target-page access paths", () => {
  const manifest = JSON.parse(manifestSource);

  assert.doesNotMatch(contentSource, /\bfetch\s*\(|\bXMLHttpRequest\b/);
  assert.doesNotMatch(contentSource, /chrome\.tabs\.create|chrome\.debugger|captureScreenshot|CAPTURE_REQUEST|CAPTURE_CANCEL/);
  assert.doesNotMatch(contentSource, /og:image|favicon\.ico|faviconUrl/i);
  assert.doesNotMatch(manifestSource, /"debugger"/);
  assert.deepEqual(manifest.permissions, ["storage"]);
  assert.deepEqual(manifest.host_permissions, [
    "https://ko.wikipedia.org/*",
    "https://en.wikipedia.org/*"
  ]);
  assert.equal(manifest.background.service_worker, "background.js");
  assert.match(contentSource, /image\.src = src/);
  assert.ok(manifest.web_accessible_resources[0].resources.includes("images/products/*"));
  assert.ok(manifest.web_accessible_resources[0].resources.includes("images/games/*"));
  assert.equal(manifest.content_scripts[0].js[0], "data/products.js");
});
