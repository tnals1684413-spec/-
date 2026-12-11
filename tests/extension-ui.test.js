const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { TextEncoder } = require("node:util");

const root = path.resolve(__dirname, "..");

class UiElement {
  constructor(tagName, id = "") {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
    this.attributes = new Map();
    this.className = "";
    this.classes = new Set();
    this.classList = {
      add: (...names) => names.forEach((name) => this.classes.add(name)),
      remove: (...names) => names.forEach((name) => this.classes.delete(name)),
      contains: (name) => this.classes.has(name),
      toggle: (name, force) => {
        const shouldAdd = force === undefined ? !this.classes.has(name) : force;
        if (shouldAdd) this.classes.add(name);
        else this.classes.delete(name);
        return shouldAdd;
      }
    };
    this.value = "";
    this.checked = false;
    this.hidden = false;
    this.textContent = "";
    this.placeholder = "";
    this.files = [];
    this.style = {};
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
    this.children = [];
    this.append(...nodes);
  }

  addEventListener(type, callback) {
    const callbacks = this.listeners.get(type) || [];
    callbacks.push(callback);
    this.listeners.set(type, callbacks);
  }

  dispatch(type, event = {}) {
    return Promise.all((this.listeners.get(type) || []).map((callback) => callback(event)));
  }

  scrollIntoView() {}
  focus() {}
  click() {
    return this.dispatch("click");
  }
}

function createUiHarness(page, initialValues = {}) {
  const ids = page === "popup"
    ? [
      "status-message", "enabled-toggle",       "kind-filter", "search-input",
      "record-list", "empty-message", "add-record", "editor", "editor-title", "record-form",
      "field-kind", "field-code", "field-url", "image-preview", "field-image-path",
      "field-image-file", "clear-image", "export-data", "import-data", "backup-file",
      "field-name", "field-description", "cancel-edit", "cancel-form", "open-settings"
    ]
    : [
      "enabled", "show-preview", "hover-enabled", "selection-enabled", "drag-enabled", "hover-delay",
      "wikipedia-lookup-enabled", "delay-value", "status-message", "reset-data",
      "version", "about-version"
    ];
  const elements = new Map(ids.map((id) => [id, new UiElement("div", id)]));
  if (page === "popup") {
    elements.get("record-form").reset = () => {
      for (const id of [
        "field-kind", "field-name", "field-code", "field-description", "field-url",
        "field-image-path", "field-image-file"
      ]) {
        const element = elements.get(id);
        element.value = "";
        element.files = [];
      }
    };
  }

  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new UiElement("div", id));
      return elements.get(id);
    },
    createElement(tagName) {
      return new UiElement(tagName);
    }
  };
  const storageValues = { ...initialValues };
  const local = {
    get(key, callback) {
      callback({ [key]: storageValues[key] });
    },
    set(values, callback) {
      Object.assign(storageValues, values);
      callback();
    },
    remove(key, callback) {
      for (const storageKey of Array.isArray(key) ? key : [key]) {
        delete storageValues[storageKey];
      }
      callback();
    }
  };
  const context = vm.createContext({
    document,
    window: {
      confirm: () => true,
      setTimeout,
      URL
    },
    chrome: {
      storage: { local },
      runtime: {
        lastError: undefined,
        openOptionsPage() {},
        getManifest: () => ({ version: "1.1.0" })
      }
    },
    crypto: webcrypto,
    TextEncoder,
    URL,
    Blob,
    console
  });
  for (const file of ["products.js", "games.js", "user-store.js"]) {
    vm.runInContext(
      fs.readFileSync(path.join(root, "data", file), "utf8"),
      context,
      { filename: `data/${file}` }
    );
  }
  const script = page === "popup" ? "popup.js" : "options.js";
  vm.runInContext(
    fs.readFileSync(path.join(root, script), "utf8"),
    context,
    { filename: script }
  );
  return { context, elements, storageValues };
}

function findByClass(rootElement, className) {
  if (rootElement.className === className) return rootElement;
  for (const child of rootElement.children) {
    const result = findByClass(child, className);
    if (result) return result;
  }
  return null;
}

function findAllByClass(rootElement, className, results = []) {
  if (rootElement.className === className) results.push(rootElement);
  for (const child of rootElement.children) findAllByClass(child, className, results);
  return results;
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

test("popup lists built-ins read-only and supports user product CRUD", async () => {
  const harness = createUiHarness("popup");
  const { elements, context, storageValues } = harness;
  await settle();
  assert.equal(elements.get("record-list").children.length, 8);
  assert.equal(
    findAllByClass(elements.get("record-list"), "record-actions").length,
    0
  );

  await elements.get("add-record").click();
  elements.get("field-name").value = "My Desk Speaker";
  elements.get("field-code").value = "ST-10";
  await elements.get("record-form").dispatch("submit", { preventDefault() {} });
  await settle();
  assert.equal(storageValues.codeLensStateV2.items.filter((item) => item.kind === "product").length, 1);
  assert.ok(findByClass(elements.get("record-list"), "record-title"));

  const row = elements.get("record-list").children.find((item) => (
    findByClass(item, "record-title")?.textContent === "My Desk Speaker"
  ));
  const edit = row.children.find((child) => child.className === "record-actions").children[0];
  await edit.click();
  elements.get("field-name").value = "My Studio Speaker";
  await elements.get("record-form").dispatch("submit", { preventDefault() {} });
  await settle();
  assert.equal(storageValues.codeLensStateV2.items[0].name, "My Studio Speaker");

  const updatedRow = elements.get("record-list").children.find((item) => (
    findByClass(item, "record-title")?.textContent === "My Studio Speaker"
  ));
  const remove = updatedRow.children.find((child) => child.className === "record-actions").children[1];
  await remove.click();
  assert.equal(storageValues.codeLensStateV2.items.length, 0);

  elements.get("enabled-toggle").checked = false;
  await elements.get("enabled-toggle").dispatch("change");
  assert.equal(storageValues.codeLensStateV2.settings.enabled, false);
  assert.equal(context.CODE_LENS_PRODUCTS.length, 5);
});

test("popup filters by kind and searches catalog types", async () => {
  const { elements } = createUiHarness("popup");
  await settle();
  elements.get("kind-filter").value = "game";
  await elements.get("kind-filter").dispatch("change");
  assert.equal(elements.get("record-list").children.length, 3);
  elements.get("search-input").value = "Zelda";
  await elements.get("search-input").dispatch("input");
  assert.equal(elements.get("record-list").children.length, 1);
  assert.equal(
    findByClass(elements.get("record-list").children[0], "record-title").textContent,
    "The Legend of Zelda: Tears of the Kingdom"
  );
});

test("popup validates backup imports and keeps existing data after rejection", async () => {
  const popup = createUiHarness("popup");
  const backupSource = createUiHarness("popup");
  await Promise.all([settle(), settle()]);
  const existingStore = popup.context.CODE_LENS_STORAGE;
  const incomingStore = backupSource.context.CODE_LENS_STORAGE;
  await existingStore.saveUserRecord("product", { name: "Keep This Item" });
  const before = JSON.stringify(popup.storageValues.codeLensStateV1);

  popup.elements.get("backup-file").files = [{ text: async () => "{invalid" }];
  await popup.elements.get("backup-file").dispatch("change");
  assert.equal(JSON.stringify(popup.storageValues.codeLensStateV1), before);

  const incoming = await incomingStore.saveUserRecord("game", {
    name: "Imported Game",
    genre: ["Puzzle"],
    platforms: ["Desktop"]
  });
  const backup = await incomingStore.exportBackup();
  popup.elements.get("backup-file").files = [{ text: async () => backup }];
  await popup.elements.get("backup-file").dispatch("change");
  assert.equal(popup.storageValues.codeLensStateV2.items.length, 1);
  assert.equal(popup.storageValues.codeLensStateV2.items[0].id, incoming.id);
  assert.match(popup.elements.get("status-message").textContent, /복원했습니다/);
});

test("options page persists preview settings and confirms full reset", async () => {
  const { elements, storageValues } = createUiHarness("options");
  await settle();
  assert.equal(elements.get("wikipedia-lookup-enabled").checked, true);
  assert.equal(elements.get("drag-enabled").checked, true);
  assert.equal(elements.get("hover-delay").value, "800");
  elements.get("drag-enabled").checked = false;
  await elements.get("drag-enabled").dispatch("change");
  assert.equal(storageValues.codeLensStateV2.settings.dragEnabled, false);
  elements.get("drag-enabled").checked = true;
  await elements.get("drag-enabled").dispatch("change");
  assert.equal(storageValues.codeLensStateV2.settings.dragEnabled, true);
  elements.get("wikipedia-lookup-enabled").checked = false;
  await elements.get("wikipedia-lookup-enabled").dispatch("change");
  elements.get("selection-enabled").checked = false;
  await elements.get("selection-enabled").dispatch("change");
  elements.get("hover-delay").value = "1200";
  await elements.get("hover-delay").dispatch("change");
  assert.equal(storageValues.codeLensStateV2.settings.selectionEnabled, false);
  assert.equal(storageValues.codeLensStateV2.settings.wikipediaLookupEnabled, false);
  assert.equal(storageValues.codeLensStateV2.settings.hoverDelayMs, 1200);
  assert.match(elements.get("version").textContent, /1\.1\.0/);

  await elements.get("reset-data").click();
  assert.equal(storageValues.codeLensStateV2.items.length, 0);
  assert.equal(storageValues.lensApiCache, undefined);
  assert.equal(elements.get("enabled").checked, true);
  assert.equal(elements.get("wikipedia-lookup-enabled").checked, true);
});

async function createSeededPopupHarness() {
  const source = createUiHarness("popup");
  await settle();
  const store = source.context.CODE_LENS_STORAGE;
  await store.createItem({
    kind: "website",
    name: "Example Site",
    code: "SITE-001",
    url: "https://example.com/docs",
    description: "도움말 문서",
    aliases: ["예제 사이트"]
  });
  await store.createItem({
    kind: "other",
    name: "Misc Note",
    code: "ETC 77",
    description: "그냥 메모"
  });
  await store.createItem({
    kind: "product",
    name: "Desk Speaker",
    brand: "Studio",
    modelCode: "ST-10",
    sku: "SPK 10",
    identifiers: ["ID-77"],
    description: "책상 스피커",
    url: "https://example.org/speaker",
    imageDataUrl: "data:image/png;base64,AAAA"
  });
  await store.createItem({
    kind: "game",
    name: "My Puzzle Game",
    developer: "Indie",
    genre: ["Puzzle"],
    platforms: ["PC"],
    description: "퍼즐 게임"
  });
  await store.createItem({
    kind: "product",
    name: "Path Speaker",
    brand: "Studio",
    modelCode: "PS-1",
    imagePath: "images/products/speaker.webp",
    description: "경로 이미지 스피커"
  });
  const backup = JSON.parse(await store.exportBackup());
  return createUiHarness("popup", {
    codeLensStateV2: {
      schemaVersion: 2,
      settings: backup.settings,
      items: backup.items
    },
    codeLensImageAssetsV2: {
      schemaVersion: 1,
      assets: backup.imageAssets
    },
    codeLensMigrationV2: {
      schemaVersion: 1,
      status: "complete",
      sourceFingerprint: null,
      sourceKey: null,
      source: "backup"
    }
  });
}

function findRecordRow(elements, title) {
  return elements.get("record-list").children.find((row) => (
    findByClass(row, "record-title")?.textContent === title
  ));
}

function recordTitles(elements) {
  return elements.get("record-list").children.map((row) => (
    findByClass(row, "record-title")?.textContent
  ));
}

async function clickRecordButton(elements, title, label) {
  const row = findRecordRow(elements, title);
  assert.ok(row, title);
  const actions = findByClass(row, "record-actions");
  const button = actions.children.find((child) => (
    child.getAttribute("aria-label")?.includes(label)
  ));
  assert.ok(button, `${title} ${label}`);
  await button.click();
}

async function submitRecordForm(elements) {
  await elements.get("record-form").dispatch("submit", { preventDefault() {} });
  await settle();
}

test("popup shows unified kinds with filter, search, image, and safe URL links", async () => {
  const { elements } = await createSeededPopupHarness();
  for (let attempts = 0; attempts < 100 && elements.get("record-list").children.length === 0; attempts += 1) {
    await settle();
  }
  await settle();
  const list = elements.get("record-list");

  assert.equal(list.children.length, 13);
  const kindBadges = findAllByClass(list, "record-kind-badge").map((badge) => badge.textContent);
  for (const label of ["제품", "게임", "웹사이트", "기타"]) {
    assert.ok(kindBadges.includes(label), label);
  }

  const speaker = findRecordRow(elements, "Desk Speaker");
  assert.ok(findByClass(speaker, "record-code").textContent.includes("ST-10"));
  const speakerImage = findByClass(speaker, "record-image");
  assert.ok(speakerImage);
  assert.match(speakerImage.src, /^data:image\/png;base64,AAAA$/);

  const site = findRecordRow(elements, "Example Site");
  assert.ok(findByClass(site, "record-subtitle").textContent.includes("도움말 문서"));
  assert.equal(findAllByClass(site, "record-image").length, 0);
  assert.ok(findByClass(site, "record-symbol"));
  const siteLink = findByClass(site, "record-open-link");
  assert.ok(siteLink);
  assert.equal(siteLink.getAttribute("href"), "https://example.com/docs");
  assert.equal(siteLink.target, "_blank");
  assert.match(siteLink.rel, /noopener/);
  assert.match(siteLink.rel, /noreferrer/);
  const siteActions = findByClass(site, "record-actions");
  assert.ok(siteActions.children.some((button) => button.getAttribute("aria-label")?.includes("삭제")));
  assert.ok(siteActions.children.some((button) => button.getAttribute("aria-label")?.includes("수정")));

  const pathSpeaker = findRecordRow(elements, "Path Speaker");
  assert.match(findByClass(pathSpeaker, "record-image").src, /images\/products\/speaker\.webp$/);

  const gameRow = findRecordRow(elements, "My Puzzle Game");
  assert.ok(!findByClass(gameRow, "record-open-link"));

  const builtinRow = findRecordRow(elements, "Galaxy S24 Ultra");
  assert.equal(findAllByClass(builtinRow, "record-actions").length, 0);

  const setKindFilter = async (value) => {
    elements.get("kind-filter").value = value;
    await elements.get("kind-filter").dispatch("change");
  };
  const search = async (value) => {
    elements.get("search-input").value = value;
    await elements.get("search-input").dispatch("input");
  };

  await setKindFilter("website");
  assert.deepEqual(recordTitles(elements), ["Example Site"]);
  await setKindFilter("other");
  assert.deepEqual(recordTitles(elements), ["Misc Note"]);
  await setKindFilter("product");
  assert.equal(list.children.length, 7);
  await setKindFilter("game");
  assert.equal(list.children.length, 4);
  await setKindFilter("all");
  assert.equal(list.children.length, 13);

  await search("site-001");
  assert.deepEqual(recordTitles(elements), ["Example Site"]);
  await search("예제 사이트");
  assert.deepEqual(recordTitles(elements), ["Example Site"]);
  await search("spk10");
  assert.deepEqual(recordTitles(elements), ["Desk Speaker"]);
  await search("ST 10");
  assert.deepEqual(recordTitles(elements), ["Desk Speaker"]);
  await search("도움말");
  assert.deepEqual(recordTitles(elements), ["Example Site"]);
  await search("Indie");
  assert.deepEqual(recordTitles(elements), ["My Puzzle Game"]);
  await search("example.com");
  assert.deepEqual(recordTitles(elements), ["Example Site"]);
});

test("popup creates all unified kinds through one form and validates required fields", async () => {
  const { elements, storageValues, context } = createUiHarness("popup");
  await settle();
  const storedItems = () => storageValues.codeLensStateV2?.items || [];

  await elements.get("add-record").click();
  await submitRecordForm(elements);
  assert.match(elements.get("status-message").textContent, /이름/);
  assert.equal(elements.get("editor").hidden, false);
  assert.equal(storedItems().length, 0);

  elements.get("field-kind").value = "website";
  elements.get("field-name").value = "Bad URL Site";
  elements.get("field-url").value = "javascript:alert(1)";
  await submitRecordForm(elements);
  assert.match(elements.get("status-message").textContent, /URL/);
  assert.equal(storedItems().length, 0);

  elements.get("field-name").value = "Form Site";
  elements.get("field-code").value = "FORM-1";
  elements.get("field-url").value = "https://example.com/form";
  elements.get("field-description").value = "폼 사이트";
  await submitRecordForm(elements);
  assert.equal(storedItems().length, 1);
  assert.equal(storedItems()[0].kind, "website");
  assert.equal(storedItems()[0].code, "FORM-1");
  assert.equal(storedItems()[0].url, "https://example.com/form");
  assert.ok(findRecordRow(elements, "Form Site"));

  const createThroughForm = async (kind, name, code) => {
    await elements.get("add-record").click();
    elements.get("field-kind").value = kind;
    elements.get("field-name").value = name;
    elements.get("field-code").value = code;
    await submitRecordForm(elements);
  };
  await createThroughForm("other", "Form Note", "NOTE-1");
  await createThroughForm("product", "Form Product", "FP-1");
  await createThroughForm("game", "Form Game", "");

  assert.deepEqual(
    Array.from(storedItems(), (item) => item.kind).sort(),
    ["game", "other", "product", "website"]
  );
  assert.ok(findRecordRow(elements, "Form Note"));
  assert.ok(findRecordRow(elements, "Form Product"));
  assert.ok(findRecordRow(elements, "Form Game"));

  const backup = JSON.parse(await context.CODE_LENS_STORAGE.exportBackup());
  assert.equal(backup.schemaVersion, 3);
  assert.equal(backup.items.length, 4);
});

test("popup edits existing items while preserving legacy fields and images", async () => {
  const { elements, storageValues } = await createSeededPopupHarness();
  for (let attempts = 0; attempts < 100 && !findRecordRow(elements, "Desk Speaker"); attempts += 1) {
    await settle();
  }
  await settle();
  const storedItem = (name) => storageValues.codeLensStateV2.items.find((item) => item.name === name);

  await clickRecordButton(elements, "Desk Speaker", "수정");
  assert.equal(elements.get("field-kind").value, "product");
  assert.equal(elements.get("field-kind").disabled, true);
  assert.equal(elements.get("field-code").value, "ST-10");
  assert.equal(elements.get("field-url").value, "https://example.org/speaker");
  assert.equal(elements.get("image-preview").src, "data:image/png;base64,AAAA");
  assert.equal(elements.get("image-preview").hidden, false);

  elements.get("field-name").value = "Studio Speaker";
  elements.get("field-code").value = "ST-20";
  elements.get("field-description").value = "수정된 설명";
  await submitRecordForm(elements);

  const speaker = storedItem("Studio Speaker");
  assert.equal(speaker.code, "ST-20");
  assert.equal(speaker.legacy.raw.brand, "Studio");
  assert.equal(speaker.legacy.raw.modelCode, "ST-20");
  assert.equal(speaker.legacy.raw.sku, "SPK 10");
  assert.equal(speaker.legacy.raw.identifiers.length, 1);
  assert.equal(speaker.legacy.raw.identifiers[0], "ID-77");
  assert.equal(speaker.image.source, "upload");
  assert.ok(storageValues.codeLensImageAssetsV2.assets.some((asset) => asset.id === speaker.image.assetId));

  await clickRecordButton(elements, "My Puzzle Game", "수정");
  assert.equal(elements.get("field-kind").value, "game");
  elements.get("field-description").value = "수정된 퍼즐";
  await submitRecordForm(elements);
  const game = storedItem("My Puzzle Game");
  assert.equal(game.legacy.raw.developer, "Indie");
  assert.equal(game.legacy.raw.genre[0], "Puzzle");
  assert.equal(game.legacy.raw.platforms[0], "PC");

  await clickRecordButton(elements, "Example Site", "수정");
  assert.equal(elements.get("field-kind").value, "website");
  elements.get("field-url").value = "https://example.com/new-docs";
  await submitRecordForm(elements);
  const site = storedItem("Example Site");
  assert.equal(site.url, "https://example.com/new-docs");
  assert.equal(site.code, "SITE-001");
  assert.equal(site.aliases[0], "예제 사이트");

  await clickRecordButton(elements, "Path Speaker", "수정");
  assert.match(elements.get("image-preview").src, /images\/products\/speaker\.webp$/);
  elements.get("field-description").value = "경로 설명 수정";
  await submitRecordForm(elements);
  const pathSpeaker = storedItem("Path Speaker");
  assert.equal(pathSpeaker.image.source, "extension");
  assert.equal(pathSpeaker.image.value, "images/products/speaker.webp");
  assert.equal(pathSpeaker.description, "경로 설명 수정");

  const builtinRow = findRecordRow(elements, "Galaxy S24 Ultra");
  assert.equal(findAllByClass(builtinRow, "record-actions").length, 0);
});

test("extension pages expose the required controls and storage permission", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
  const popupHtml = fs.readFileSync(path.join(root, "popup.html"), "utf8");
  const optionsHtml = fs.readFileSync(path.join(root, "options.html"), "utf8");
  const runtimeSources = [
    "content.js",
    "data/user-store.js",
    "popup.js",
    "options.js"
  ].map((file) => fs.readFileSync(path.join(root, file), "utf8")).join("\n");

  assert.equal(manifest.action.default_popup, "popup.html");
  assert.equal(manifest.options_page, "options.html");
  assert.deepEqual(manifest.permissions, ["storage"]);
  assert.deepEqual(manifest.host_permissions, [
    "https://ko.wikipedia.org/*",
    "https://en.wikipedia.org/*"
  ]);
  assert.equal(manifest.background.service_worker, "background.js");
  assert.match(popupHtml, /id="record-form"/);
  assert.match(popupHtml, /id="kind-filter"/);
  assert.match(popupHtml, /id="import-data"/);
  assert.match(optionsHtml, /id="selection-enabled"/);
  assert.match(optionsHtml, /id="drag-enabled"/);
  assert.match(optionsHtml, /id="wikipedia-lookup-enabled"/);
  assert.match(optionsHtml, /id="reset-data"/);
  assert.doesNotMatch(runtimeSources, /\bfetch\s*\(|\bXMLHttpRequest\b|chrome\.tabs\.create|chrome\.debugger/);
  assert.match(fs.readFileSync(path.join(root, "background.js"), "utf8"), /\bfetch\s*\(/);
  assert.doesNotMatch(
    fs.readFileSync(path.join(root, "background.js"), "utf8"),
    /chrome\.windows|chrome\.action\.onClicked|codeLensMiniWindowId/
  );
});
