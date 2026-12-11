const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { TextEncoder } = require("node:util");

const root = path.resolve(__dirname, "..");
const storeSource = fs.readFileSync(path.join(root, "data", "user-store.js"), "utf8");
const matcherSource = fs.readFileSync(path.join(root, "data", "matcher.js"), "utf8");

function createHarness(initialValues = {}) {
  const values = initialValues;
  let lastError = null;
  let failNextSetKey = null;
  const local = {
    get(key, callback) {
      callback({ [key]: values[key] });
    },
    set(nextValues, callback) {
      const key = Object.keys(nextValues)[0];
      if (failNextSetKey === key) {
        failNextSetKey = null;
        lastError = { message: `simulated failure: ${key}` };
        callback();
        lastError = null;
        return;
      }
      Object.assign(values, nextValues);
      callback();
    },
    remove(keys, callback) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        delete values[key];
      }
      callback();
    }
  };
  const context = vm.createContext({
    chrome: {
      storage: { local },
      runtime: {
        get lastError() {
          return lastError;
        }
      }
    },
    crypto: webcrypto,
    TextEncoder,
    setTimeout,
    URL
  });
  vm.runInContext(storeSource, context, { filename: "data/user-store.js" });
  vm.runInContext(matcherSource, context, { filename: "data/matcher.js" });
  return {
    store: context.CODE_LENS_STORAGE,
    matcher: context.CODE_LENS_MATCHER,
    values,
    failNextSet(key) {
      failNextSetKey = key;
    }
  };
}

function legacyState(overrides = {}) {
  return {
    schemaVersion: 1,
    settings: {
      enabled: true,
      showPreview: true,
      hoverEnabled: true,
      selectionEnabled: true,
      hoverDelayMs: 400,
      wikipediaLookupEnabled: true
    },
    userProducts: [],
    userGames: [],
    ...overrides
  };
}

function legacyProduct(overrides = {}) {
  return {
    id: "user:product:legacy-one",
    type: "product",
    origin: "user",
    name: "Legacy Product",
    aliases: ["Legacy Alias"],
    category: null,
    description: "Preserved description",
    imagePath: null,
    imageDataUrl: null,
    imageBlobId: null,
    officialUrl: "https://example.com/product",
    dataUpdatedAt: null,
    source: "user",
    brand: "Legacy Brand",
    modelCode: "MODEL-100",
    sku: "SKU-100",
    identifiers: [{ type: "partNumber", value: "PART-100" }],
    specifications: [{ name: "Color", value: "Black" }],
    releaseDate: "2025-01-01",
    ...overrides
  };
}

test("migrates v1 products and games without changing the original", async () => {
  const original = legacyState({
    userProducts: [
      legacyProduct(),
      legacyProduct({
        id: "user:product:legacy-two",
        name: "SKU Product",
        modelCode: null,
        sku: "SKU-200",
        identifiers: ["ALT-200"],
        imageDataUrl: "data:image/png;base64,AAAA"
      }),
      legacyProduct({
        id: "user:product:legacy-three",
        name: "Identifier Product",
        modelCode: null,
        sku: null,
        identifiers: ["ALT-300"],
        imageDataUrl: "data:image/png;base64,AAAA"
      })
    ],
    userGames: [{
      id: "user:game:legacy-game",
      type: "game",
      origin: "user",
      name: "Legacy Game",
      aliases: [],
      description: null,
      imagePath: null,
      imageDataUrl: null,
      imageBlobId: null,
      officialUrl: null,
      dataUpdatedAt: null,
      source: "user",
      developer: "Studio",
      publisher: "Publisher",
      genre: ["Puzzle"],
      platforms: ["Desktop"],
      releaseDate: null
    }]
  });
  const harness = createHarness({ codeLensStateV1: original });

  const state = await harness.store.loadState();

  assert.equal(state.items.length, 4);
  assert.equal(state.items.find((item) => item.id === "user:product:legacy-one").code, "MODEL-100");
  assert.equal(state.items.find((item) => item.id === "user:product:legacy-two").code, "SKU-200");
  assert.equal(state.items.find((item) => item.id === "user:product:legacy-three").code, "ALT-300");
  assert.deepEqual(
    Array.from(
      state.items.find((item) => item.id === "user:product:legacy-one").legacy.codeCandidates
    ),
    ["MODEL-100", "SKU-100", "PART-100"]
  );
  assert.equal(
    state.items.find((item) => item.id === "user:product:legacy-one").legacy.raw.modelCode,
    "MODEL-100"
  );
  assert.equal(
    state.items.find((item) => item.id === "user:product:legacy-one").legacy.raw.imageDataUrl,
    undefined
  );
  assert.equal(harness.values.codeLensStateV1, original);
  assert.equal(harness.values.codeLensImageAssetsV2.assets.length, 1);
  assert.equal(harness.values.codeLensMigrationV2.status, "complete");
});

test("does not migrate the same v1 data twice", async () => {
  const harness = createHarness({
    codeLensStateV1: legacyState({ userProducts: [legacyProduct()] })
  });

  await harness.store.loadState();
  await harness.store.loadState();

  assert.equal(harness.values.codeLensStateV2.items.length, 1);
  assert.equal(harness.values.codeLensMigrationV2.status, "complete");
});

test("preserves v1 and allows retry after a migration write failure", async () => {
  const original = legacyState({ userProducts: [legacyProduct()] });
  const harness = createHarness({ codeLensStateV1: original });
  harness.failNextSet("codeLensStateV2");

  await assert.rejects(harness.store.loadState(), /simulated failure/);
  assert.equal(harness.values.codeLensStateV1, original);
  assert.equal(harness.values.codeLensStateV2, undefined);

  const state = await harness.store.loadState();
  assert.equal(state.items.length, 1);
  assert.equal(harness.values.codeLensMigrationV2.status, "complete");
});

test("recovers from staging and incomplete v2 states", async () => {
  const original = legacyState({ userProducts: [legacyProduct()] });
  const first = createHarness({ codeLensStateV1: original });
  await first.store.loadState();
  const staging = first.values.codeLensMigrationStagingV2;
  const assets = first.values.codeLensImageAssetsV2;
  const second = createHarness({
    codeLensStateV1: original,
    codeLensMigrationStagingV2: staging,
    codeLensImageAssetsV2: assets
  });

  const state = await second.store.loadState();

  assert.equal(state.items.length, 1);
  assert.equal(second.values.codeLensMigrationV2.status, "complete");
});

test("rejects fingerprint changes and missing image assets", async () => {
  const original = legacyState({ userProducts: [legacyProduct()] });
  const harness = createHarness({ codeLensStateV1: original });
  await harness.store.loadState();
  harness.values.codeLensStateV1.userProducts[0].name = "Changed Outside Migration";

  await assert.rejects(harness.store.loadState(), /마이그레이션 이후 변경/);

  const missingAsset = createHarness({
    codeLensStateV1: original
  });
  await missingAsset.store.loadState();
  const item = missingAsset.values.codeLensStateV2.items[0];
  item.image = { source: "upload", assetId: "sha256:" + "0".repeat(64) };
  await assert.rejects(missingAsset.store.loadState(), /이미지 자산/);
});

test("serializes concurrent migration attempts", async () => {
  const values = {
    codeLensStateV1: legacyState({ userProducts: [legacyProduct()] })
  };
  const first = createHarness(values);
  const second = createHarness(values);

  const [firstState, secondState] = await Promise.all([
    first.store.loadState(),
    second.store.loadState()
  ]);

  assert.equal(firstState.items.length, 1);
  assert.equal(secondState.items.length, 1);
  assert.equal(values.codeLensStateV2.items.length, 1);
});

test("supports unified CRUD, kind filters, code search, and duplicate warnings", async () => {
  const harness = createHarness();
  const website = await harness.store.createItem({
    kind: "website",
    name: "Example Site",
    code: "SITE-001",
    url: "https://example.com",
    description: "A site"
  });
  const other = await harness.store.createItem({
    kind: "other",
    name: "Example Site",
    code: "site 001",
    description: "Another item"
  });

  assert.equal((await harness.store.listItems({ kind: "website" })).length, 1);
  assert.equal((await harness.store.listItems({ query: "SITE-001" })).length, 2);
  assert.equal((await harness.store.getItem(website.id).then((item) => item.id)), website.id);
  assert.ok(harness.store.findDuplicatePossibilities([website, other]).some((warning) => (
    warning.type === "code"
  )));

  await harness.store.updateItem(website.id, {
    ...website,
    description: "Updated"
  });
  assert.equal((await harness.store.getItem(website.id)).description, "Updated");
  await harness.store.deleteItem(website.id);
  assert.equal(await harness.store.getItem(website.id), null);
});

test("imports v1 and v2 backups without replacing data on failure", async () => {
  const harness = createHarness();
  const v1Backup = JSON.stringify({
    format: "CODE-LENS-BACKUP",
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    settings: {},
    userProducts: [legacyProduct()],
    userGames: []
  });
  const restoredV1 = await harness.store.importBackup(v1Backup);
  assert.equal(restoredV1.items[0].id, "user:product:legacy-one");

  const v2Backup = await harness.store.exportBackup();
  const before = JSON.stringify(harness.values.codeLensStateV2);
  const invalid = JSON.parse(v2Backup);
  invalid.items[0].id = invalid.items[0].id;
  invalid.items.push({ ...invalid.items[0] });
  await assert.rejects(harness.store.importBackup(JSON.stringify(invalid)), /항목 ID가 중복/);
  assert.equal(JSON.stringify(harness.values.codeLensStateV2), before);

  const restoredV2 = await harness.store.importBackup(v2Backup);
  assert.equal(restoredV2.items.length, 1);
});

test("keeps legacy v1 until explicit deletion and removes v2 on reset", async () => {
  const original = legacyState({ userProducts: [legacyProduct()] });
  const blocked = createHarness({
    codeLensStateV1: original,
    codeLensMigrationV2: { schemaVersion: 1, status: "pending" }
  });
  await assert.rejects(blocked.store.deleteLegacyV1(), /완료/);

  const harness = createHarness({ codeLensStateV1: original });
  await harness.store.loadState();

  await harness.store.deleteLegacyV1();
  assert.equal(harness.values.codeLensStateV1, undefined);

  await harness.store.reset();
  assert.equal(harness.values.codeLensStateV2.items.length, 0);
  assert.deepEqual(
    Array.from(harness.values.codeLensImageAssetsV2.assets),
    []
  );
});

test("keeps unified matching compatible with legacy product codes", async () => {
  const harness = createHarness();
  const item = await harness.store.createItem({
    kind: "product",
    name: "Unified Product",
    code: "MODEL-100",
    legacy: {
      schemaVersion: 1,
      source: "userProducts",
      raw: {
        modelCode: "MODEL-100",
        sku: "SKU-100",
        identifiers: ["ALT-100"]
      },
      codeCandidates: ["MODEL-100", "SKU-100", "ALT-100"]
    }
  });

  const result = harness.matcher.match("sku 100", {
    items: [item]
  });
  assert.equal(result.status, "matched");
  assert.equal(result.item.id, item.id);
  assert.equal(result.matchReason, "identifier");
});

test("rebuilds image assets when only migration staging survived", async () => {
  const original = legacyState({
    userProducts: [legacyProduct({ imageDataUrl: "data:image/png;base64,AAAA" })]
  });
  const first = createHarness({ codeLensStateV1: original });
  await first.store.loadState();
  const staging = first.values.codeLensMigrationStagingV2;

  const second = createHarness({
    codeLensStateV1: original,
    codeLensMigrationStagingV2: staging
  });
  const state = await second.store.loadState();

  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].image.source, "upload");
  assert.equal(second.values.codeLensImageAssetsV2.assets.length, 1);
  assert.equal(second.values.codeLensMigrationV2.status, "complete");
});

test("rebuilds migration from changed v1 when staging fingerprint is stale", async () => {
  const original = legacyState({ userProducts: [legacyProduct()] });
  const first = createHarness({ codeLensStateV1: original });
  await first.store.loadState();
  const staging = first.values.codeLensMigrationStagingV2;
  const changed = legacyState({
    userProducts: [legacyProduct({ name: "Changed Before Activation" })]
  });

  const second = createHarness({
    codeLensStateV1: changed,
    codeLensMigrationStagingV2: staging
  });
  const state = await second.store.loadState();

  assert.equal(state.items[0].name, "Changed Before Activation");
  assert.equal(second.values.codeLensMigrationV2.status, "complete");
});

test("rebuilds a corrupt incomplete v2 state from staging", async () => {
  const original = legacyState({ userProducts: [legacyProduct()] });
  const first = createHarness({ codeLensStateV1: original });
  await first.store.loadState();
  const corruptState = JSON.parse(JSON.stringify(first.values.codeLensStateV2));
  corruptState.schemaVersion = 99;

  const second = createHarness({
    codeLensStateV1: original,
    codeLensStateV2: corruptState,
    codeLensMigrationStagingV2: first.values.codeLensMigrationStagingV2,
    codeLensImageAssetsV2: first.values.codeLensImageAssetsV2,
    codeLensMigrationV2: {
      schemaVersion: 1,
      status: "pending",
      sourceFingerprint: first.values.codeLensMigrationV2.sourceFingerprint
    }
  });
  const state = await second.store.loadState();

  assert.equal(state.items.length, 1);
  assert.equal(second.values.codeLensMigrationV2.status, "complete");
});

test("keeps imported backup readable while the stored v1 original remains", async () => {
  const storedOriginal = legacyState({
    userProducts: [legacyProduct({ name: "Stored V1 Product" })]
  });
  const harness = createHarness({ codeLensStateV1: storedOriginal });
  await harness.store.loadState();

  const backupSource = createHarness();
  await backupSource.store.createItem({
    kind: "product",
    name: "Backup Product",
    code: "BACKUP-1"
  });
  const backup = await backupSource.store.exportBackup();

  await harness.store.importBackup(backup);
  const state = await harness.store.loadState();

  assert.equal(state.items[0].name, "Backup Product");
  assert.equal(harness.values.codeLensStateV1, storedOriginal);
});

test("supports code-only search, duplicate legacy codes, and rejects kind-mismatched IDs", async () => {
  const harness = createHarness();
  const product = await harness.store.createItem({
    kind: "product",
    name: "Alpha Product",
    code: "A-1",
    legacy: {
      schemaVersion: 1,
      source: "userProducts",
      raw: {
        modelCode: "A-1",
        sku: "SHARED-1",
        identifiers: []
      },
      codeCandidates: ["A-1", "SHARED-1"]
    }
  });
  const website = await harness.store.createItem({
    kind: "website",
    name: "Beta Site",
    code: "SHARED 1"
  });

  assert.deepEqual(
    Array.from(await harness.store.listItems({ code: "shared-1" }), (item) => item.id),
    [product.id, website.id]
  );
  assert.ok(harness.store.findDuplicatePossibilities([product, website]).some((warning) => (
    warning.type === "code"
  )));
  await assert.rejects(
    harness.store.createItem({
      id: "user:game:wrong-kind",
      kind: "product",
      name: "Wrong Kind"
    }),
    /ID와 종류/
  );
});

test("migrates date-only legacy timestamps and non-upload image references", async () => {
  const original = legacyState({
    userProducts: [
      legacyProduct({
        dataUpdatedAt: "2025-01-01",
        imagePath: "images/products/example.webp",
        imageDataUrl: null
      }),
      legacyProduct({
        id: "user:product:legacy-blob",
        name: "Blob Product",
        modelCode: null,
        sku: null,
        identifiers: [],
        imagePath: null,
        imageBlobId: "blob:legacy-image"
      })
    ]
  });
  const harness = createHarness({ codeLensStateV1: original });

  const state = await harness.store.loadState();
  const extensionItem = state.items.find((item) => item.id === "user:product:legacy-one");
  const blobItem = state.items.find((item) => item.id === "user:product:legacy-blob");

  assert.equal(extensionItem.updatedAt, "2025-01-01T00:00:00.000Z");
  assert.deepEqual(
    { ...extensionItem.image },
    { source: "extension", value: "images/products/example.webp" }
  );
  assert.deepEqual(
    { ...blobItem.image },
    { source: "legacy-reference", value: "blob:legacy-image" }
  );
});

test("rejects backup image assets whose content hash does not match before replacing data", async () => {
  const harness = createHarness();
  await harness.store.createItem({
    kind: "product",
    name: "Existing Image Product",
    imageDataUrl: "data:image/png;base64,AAAA"
  });
  const backup = JSON.parse(await harness.store.exportBackup());
  backup.imageAssets[0].id = `sha256:${"0".repeat(64)}`;
  const before = JSON.stringify(harness.values.codeLensStateV2);

  await assert.rejects(
    harness.store.importBackup(JSON.stringify(backup)),
    /내용과 ID/
  );
  assert.equal(JSON.stringify(harness.values.codeLensStateV2), before);
});

test("rejects combined v2 state and image asset size over the managed limit", async () => {
  const harness = createHarness();
  const description = "x".repeat(2000);
  const items = Array.from({ length: 1600 }, (_, index) => ({
    id: `user:product:item-${index}`,
    kind: "product",
    origin: "user",
    name: `Item ${index}`,
    code: `CODE-${index}`,
    description,
    url: null,
    image: null,
    aliases: [],
    createdAt: null,
    updatedAt: null,
    legacy: null
  }));
  const assets = [];
  for (let index = 0; index < 5; index += 1) {
    const payload = "A".repeat(200000).split("");
    payload[index * 1000] = "B";
    const dataUrl = `data:image/png;base64,${payload.join("")}`;
    const digest = await webcrypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(dataUrl)
    );
    const id = `sha256:${Array.from(new Uint8Array(digest), (byte) => (
      byte.toString(16).padStart(2, "0")
    )).join("")}`;
    assets.push({
      id,
      source: "upload",
      mimeType: "image/png",
      sizeBytes: Math.floor(payload.length * 3 / 4),
      dataUrl,
      originalName: null
    });
  }

  await assert.rejects(
    harness.store.validateStoredState(
      { schemaVersion: 2, settings: {}, items },
      { schemaVersion: 1, assets }
    ),
    /용량/
  );
});
