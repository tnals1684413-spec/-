const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { TextEncoder } = require("node:util");
const { URL } = require("node:url");

const root = path.resolve(__dirname, "..");
const storeSource = fs.readFileSync(path.join(root, "data", "user-store.js"), "utf8");

function createStoreHarness(initialValues = {}) {
  const values = { ...initialValues };
  let lastError = null;
  let failNextWrite = null;
  const local = {
    get(key, callback) {
      callback({ [key]: values[key] });
    },
    set(nextValues, callback) {
      const keys = Object.keys(nextValues);
      if (failNextWrite && (failNextWrite === true || keys.includes(failNextWrite))) {
        failNextWrite = null;
        lastError = { message: "simulated quota failure" };
        callback();
        lastError = null;
        return;
      }
      Object.assign(values, nextValues);
      callback();
    },
    remove(key, callback) {
      for (const storageKey of Array.isArray(key) ? key : [key]) {
        delete values[storageKey];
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
    URL
  });
  vm.runInContext(storeSource, context, { filename: "data/user-store.js" });
  return {
    store: context.CODE_LENS_STORAGE,
    values,
    failNextWrite(key) {
      failNextWrite = key || true;
    }
  };
}

function userProduct(overrides = {}) {
  return {
    name: "Custom Phone",
    brand: "Example",
    modelCode: "EX-100",
    sku: "SKU-100",
    aliases: ["Example Custom Phone"],
    description: "Locally registered product",
    ...overrides
  };
}

function builtinProduct() {
  return {
    id: "builtin:product:example",
    type: "product",
    origin: "builtin",
    name: "Built-in Phone",
    aliases: []
  };
}

test("loads defaults without writing and validates persisted settings", async () => {
  const harness = createStoreHarness();
  const state = await harness.store.loadState();

  assert.deepEqual(
    {
      settings: { ...state.settings },
      schemaVersion: state.schemaVersion,
      items: Array.from(state.items),
      userProducts: Array.from(state.userProducts),
      userGames: Array.from(state.userGames)
    },
    {
      settings: {
        enabled: true,
        showPreview: true,
        hoverEnabled: true,
        selectionEnabled: true,
        dragEnabled: true,
        hoverDelayMs: 800,
        wikipediaLookupEnabled: true
      },
      schemaVersion: 2,
      items: [],
      userProducts: [],
      userGames: []
    }
  );
  assert.equal(Object.keys(harness.values).length, 0);
  await assert.rejects(
    harness.store.updateSettings({ hoverDelayMs: 50 }),
    /100~2000ms/
  );
  const updated = await harness.store.updateSettings({ dragEnabled: false });
  assert.equal(updated.dragEnabled, false);
  assert.equal(updated.selectionEnabled, true);
  assert.equal(updated.hoverDelayMs, 800);
  await assert.rejects(
    harness.store.updateSettings({ dragEnabled: "yes" }),
    /dragEnabled/
  );
  const preserved = await harness.store.loadState();
  assert.equal(preserved.settings.dragEnabled, false);
});

test("creates, edits, and deletes user records while protecting built-ins", async () => {
  const harness = createStoreHarness();
  const product = await harness.store.saveUserRecord("product", userProduct(), [builtinProduct()]);
  assert.match(product.id, /^user:product:/);
  assert.equal(product.origin, "user");
  assert.equal(product.modelCode, "EX-100");
  assert.equal(product.sku, "SKU-100");

  const edited = await harness.store.saveUserRecord("product", {
    ...product,
    name: "Custom Phone Pro",
    modelCode: "EX-200"
  }, [builtinProduct()]);
  assert.equal(edited.id, product.id);
  assert.equal(edited.modelCode, "EX-200");
  assert.equal((await harness.store.loadState()).userProducts.length, 1);

  const game = await harness.store.saveUserRecord("game", {
    name: "Custom Game",
    aliases: ["Local Game"],
    genre: ["Adventure"],
    platforms: ["Desktop"]
  }, [builtinProduct()]);
  assert.equal(game.type, "game");
  assert.deepEqual(Array.from(game.genre), ["Adventure"]);

  const duplicateName = await harness.store.saveUserRecord(
    "product",
    userProduct({ name: "Built-in Phone" }),
    [builtinProduct()]
  );
  assert.equal(duplicateName.name, "Built-in Phone");
  const warnings = harness.store.findDuplicatePossibilities([
    (await harness.store.loadState()).items.find((item) => item.id === duplicateName.id),
    {
      ...builtinProduct(),
      kind: "product"
    }
  ]);
  assert.ok(warnings.some((warning) => warning.type === "name"));
  const duplicateCode = await harness.store.saveUserRecord("product", userProduct({
    name: "Different Phone",
    modelCode: "EX-200",
    aliases: []
  }), [builtinProduct()]);
  assert.ok(harness.store.findDuplicatePossibilities([
    edited,
    duplicateCode
  ]).some((warning) => warning.type === "code"));
  await assert.rejects(
    harness.store.deleteUserRecord("product", "builtin:product:example", [builtinProduct()]),
    /내장 데이터/
  );

  await harness.store.deleteUserRecord("product", product.id, [builtinProduct()]);
  assert.equal((await harness.store.loadState()).userProducts.length, 2);
  assert.equal((await harness.store.loadState()).userGames.length, 1);
});

test("accepts only local image references and supported small image data", async () => {
  const harness = createStoreHarness();
  const image = "data:image/png;base64,AAAA";
  const stored = await harness.store.saveUserRecord("product", userProduct({
    imagePath: null,
    imageDataUrl: image
  }));
  assert.equal(stored.imageDataUrl, image);

  await assert.rejects(
    harness.store.saveUserRecord("product", userProduct({
      imagePath: "https://images.example/image.png"
    })),
    /이미지 경로/
  );
  await assert.rejects(
    harness.store.saveUserRecord("game", {
      name: "Invalid Image Game",
      imagePath: "images/products/wrong-folder.webp"
    }),
    /항목 종류/
  );
  await assert.rejects(
    harness.store.saveUserRecord("game", {
      name: "Invalid Image Data Game",
      imageDataUrl: "data:image/svg+xml;base64,PHN2Zz4="
    }),
    /PNG, JPEG, WebP 또는 GIF/
  );
});

test("preserves stored settings values when newer setting keys are absent", async () => {
  const first = createStoreHarness();
  await first.store.updateSettings({ hoverDelayMs: 400 });
  const backup = JSON.parse(await first.store.exportBackup());
  delete backup.settings.dragEnabled;
  assert.equal(backup.settings.dragEnabled, undefined);

  const restored = createStoreHarness();
  const state = await restored.store.importBackup(JSON.stringify(backup));
  assert.equal(state.settings.hoverDelayMs, 400);
  assert.equal(state.settings.dragEnabled, true);
});

test("validates imports before replacing state and restores a valid backup", async () => {
  const first = createStoreHarness();
  const product = await first.store.saveUserRecord("product", userProduct());
  await first.store.updateSettings({ hoverDelayMs: 900, hoverEnabled: false });
  const backup = await first.store.exportBackup();
  const original = JSON.stringify(first.values.codeLensStateV2);

  const invalid = JSON.parse(backup);
  invalid.items[0].kind = "invalid";
  await assert.rejects(first.store.importBackup(JSON.stringify(invalid)), /항목 종류/);
  assert.equal(JSON.stringify(first.values.codeLensStateV2), original);

  const restored = createStoreHarness();
  const state = await restored.store.importBackup(backup);
  assert.equal(state.items[0].id, product.id);
  assert.equal(state.settings.hoverDelayMs, 900);
  assert.equal(state.settings.hoverEnabled, false);

  const beforeFailedWrite = JSON.stringify(restored.values.codeLensStateV2);
  restored.failNextWrite();
  await assert.rejects(restored.store.importBackup(backup), /simulated quota failure/);
  assert.equal(JSON.stringify(restored.values.codeLensStateV2), beforeFailedWrite);
});

test("stores product, game, and website vault entries without duplicates", async () => {
  const harness = createStoreHarness();
  const defaults = await harness.store.loadVault();
  assert.equal(defaults.schemaVersion, 1);
  assert.equal(defaults.entries.length, 0);
  assert.equal(harness.values.codeLensVaultV1, undefined);

  const product = await harness.store.createVaultItem({
    kind: "product",
    sourceId: "builtin:product:phone",
    name: "Example Phone",
    code: "EX-100",
    tags: ["Mobile", "mobile"]
  });
  assert.equal(product.created, true);
  assert.equal(product.item.favorite, false);
  assert.equal(product.item.note, null);
  assert.deepEqual(Array.from(product.item.tags), ["Mobile"]);

  const duplicate = await harness.store.createVaultItem({
    kind: "product",
    sourceId: "builtin:product:phone",
    name: "Changed Source Name",
    note: "Must not overwrite existing vault metadata"
  });
  assert.equal(duplicate.created, false);
  assert.equal(duplicate.item.id, product.item.id);
  assert.equal(duplicate.item.name, "Example Phone");
  assert.equal(duplicate.item.note, null);

  const game = await harness.store.createVaultItem({
    kind: "game",
    sourceId: "builtin:game:adventure",
    name: "Example Adventure"
  });
  const website = await harness.store.createVaultItem({
    kind: "website",
    name: "Example Website",
    url: "https://example.com/products/item?token=private#details"
  });
  const duplicateWebsite = await harness.store.createVaultItem({
    kind: "website",
    name: "Same Website",
    url: "https://example.com/products/item"
  });

  assert.equal(game.created, true);
  assert.equal(website.created, true);
  assert.equal(website.item.url, "https://example.com/products/item");
  assert.equal(duplicateWebsite.created, false);
  assert.equal(duplicateWebsite.item.id, website.item.id);
  assert.equal((await harness.store.loadVault()).entries.length, 3);
});

test("validates vault identities, URLs, images, notes, tags, and favorite values", async () => {
  const harness = createStoreHarness();

  await assert.rejects(
    harness.store.createVaultItem({ kind: "product", name: "Missing ID" }),
    /원본 항목 ID/
  );
  await assert.rejects(
    harness.store.createVaultItem({
      kind: "website",
      name: "Unsafe URL",
      url: "javascript:alert(1)"
    }),
    /웹사이트/
  );
  await assert.rejects(
    harness.store.createVaultItem({
      kind: "product",
      sourceId: "builtin:product:remote-image",
      name: "Remote Image",
      image: { source: "url", value: "https://example.com/image.png" }
    }),
    /로컬 이미지/
  );
  await assert.rejects(
    harness.store.createVaultItem({
      kind: "product",
      sourceId: "builtin:product:missing-image",
      name: "Missing Image",
      image: { source: "upload", assetId: `sha256:${"0".repeat(64)}` }
    }),
    /이미지 자산/
  );
  await assert.rejects(
    harness.store.createVaultItem({
      kind: "game",
      sourceId: "builtin:game:long-note",
      name: "Long Note",
      note: "x".repeat(2001)
    }),
    /개인 메모/
  );
  await assert.rejects(
    harness.store.createVaultItem({
      kind: "game",
      sourceId: "builtin:game:many-tags",
      name: "Many Tags",
      tags: Array.from({ length: 21 }, (_, index) => `tag-${index}`)
    }),
    /태그/
  );
  await assert.rejects(
    harness.store.createVaultItem({
      kind: "game",
      sourceId: "builtin:game:bad-favorite",
      name: "Bad Favorite",
      favorite: "yes"
    }),
    /즐겨찾기/
  );
  assert.equal(harness.values.codeLensVaultV1, undefined);
});

test("updates and filters vault metadata and deletes entries", async () => {
  const harness = createStoreHarness();
  const { item } = await harness.store.createVaultItem({
    kind: "product",
    sourceId: "user:product:phone",
    name: "Custom Phone",
    tags: ["Office"]
  });

  const updated = await harness.store.updateVaultItem(item.id, {
    note: "Keep for travel",
    tags: ["Travel", "Mobile"],
    favorite: true
  });
  assert.equal(updated.note, "Keep for travel");
  assert.equal(updated.favorite, true);
  assert.deepEqual(Array.from(updated.tags), ["Travel", "Mobile"]);
  assert.equal((await harness.store.getVaultItem(item.id)).note, "Keep for travel");
  assert.equal((await harness.store.findVaultItem({
    kind: "product",
    sourceId: "user:product:phone"
  })).id, item.id);
  assert.equal((await harness.store.listVaultItems({ query: "travel" })).length, 1);
  assert.equal((await harness.store.listVaultItems({ tag: "mobile" })).length, 1);
  assert.equal((await harness.store.listVaultItems({ favorite: true })).length, 1);
  assert.equal((await harness.store.listVaultItems({ favorite: false })).length, 0);

  await assert.rejects(
    harness.store.updateVaultItem(item.id, { name: "Changed Snapshot" }),
    /메모·태그·즐겨찾기만/
  );
  const cleared = await harness.store.updateVaultItem(item.id, { note: "" });
  assert.equal(cleared.note, null);
  await harness.store.deleteVaultItem(item.id);
  assert.equal(await harness.store.getVaultItem(item.id), null);
  await assert.rejects(
    harness.store.deleteVaultItem(item.id),
    /삭제할 보관함 항목/
  );
});

test("keeps uploaded image assets while referenced by the vault", async () => {
  const harness = createStoreHarness();
  const product = await harness.store.createItem({
    kind: "product",
    name: "Uploaded Product",
    imageDataUrl: "data:image/png;base64,AAAA"
  });
  const assetId = product.image.assetId;
  await harness.store.createVaultItem({
    kind: "product",
    sourceId: product.id,
    name: product.name,
    image: product.image
  });

  await harness.store.deleteItem(product.id);
  assert.ok(harness.values.codeLensImageAssetsV2.assets.some((asset) => asset.id === assetId));
  assert.ok(await harness.store.findVaultItem({ kind: "product", sourceId: product.id }));

  const vaultItem = (await harness.store.loadVault()).entries[0];
  await harness.store.deleteVaultItem(vaultItem.id);
  assert.equal(
    harness.values.codeLensImageAssetsV2.assets.some((asset) => asset.id === assetId),
    false
  );
});

test("exports vault data as backup schema 3 and restores it", async () => {
  const source = createStoreHarness();
  const game = await source.store.createItem({
    kind: "game",
    name: "Backup Game",
    imageDataUrl: "data:image/png;base64,AAAA"
  });
  await source.store.createVaultItem({
    kind: "game",
    sourceId: game.id,
    name: "Backup Game",
    image: game.image,
    note: "Saved locally",
    tags: ["Backup"],
    favorite: true
  });
  const backup = JSON.parse(await source.store.exportBackup());
  assert.equal(backup.schemaVersion, 3);
  assert.equal(backup.vault.schemaVersion, 1);
  assert.equal(backup.vault.entries.length, 1);
  assert.equal(backup.imageAssets.length, 1);

  const restored = createStoreHarness();
  await restored.store.importBackup(JSON.stringify(backup));
  const item = (await restored.store.loadVault()).entries[0];
  assert.equal(item.name, "Backup Game");
  assert.equal(item.image.assetId, game.image.assetId);
  assert.equal(item.note, "Saved locally");
  assert.equal(item.favorite, true);
  assert.deepEqual(Array.from(item.tags), ["Backup"]);
  assert.ok(
    restored.values.codeLensImageAssetsV2.assets.some((asset) => asset.id === item.image.assetId)
  );
});

test("preserves vault entries and their images when importing schema 1 or 2 backups", async () => {
  const target = createStoreHarness();
  const product = await target.store.createItem({
    kind: "product",
    name: "Vault Image Product",
    imageDataUrl: "data:image/png;base64,AAAA"
  });
  const assetId = product.image.assetId;
  await target.store.createVaultItem({
    kind: "product",
    sourceId: product.id,
    name: product.name,
    image: product.image,
    tags: ["Retained"]
  });

  await target.store.importBackup(JSON.stringify({
    format: "CODE-LENS-BACKUP",
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    settings: {},
    userProducts: [],
    userGames: []
  }));
  assert.equal((await target.store.loadVault()).entries.length, 1);
  assert.ok(target.values.codeLensImageAssetsV2.assets.some((asset) => asset.id === assetId));

  const schema2Source = createStoreHarness();
  const schema2Backup = JSON.parse(await schema2Source.store.exportBackup());
  schema2Backup.schemaVersion = 2;
  delete schema2Backup.vault;
  await target.store.importBackup(JSON.stringify(schema2Backup));
  const retained = (await target.store.loadVault()).entries[0];
  assert.equal(retained.sourceId, product.id);
  assert.deepEqual(Array.from(retained.tags), ["Retained"]);
  assert.ok(target.values.codeLensImageAssetsV2.assets.some((asset) => asset.id === assetId));
});

test("keeps all stored data unchanged when schema 3 backup validation or writes fail", async () => {
  const source = createStoreHarness();
  await source.store.createItem({ kind: "product", name: "Incoming Catalog Item" });
  await source.store.createVaultItem({
    kind: "website",
    name: "Incoming Website",
    url: "https://incoming.example/"
  });
  const backup = JSON.parse(await source.store.exportBackup());

  const target = createStoreHarness();
  await target.store.createItem({ kind: "game", name: "Existing Catalog Item" });
  await target.store.createVaultItem({
    kind: "website",
    name: "Existing Website",
    url: "https://existing.example/"
  });
  const keys = [
    "codeLensStateV2",
    "codeLensImageAssetsV2",
    "codeLensVaultV1",
    "codeLensMigrationV2"
  ];
  const before = JSON.stringify(Object.fromEntries(keys.map((key) => [key, target.values[key]])));

  const invalid = JSON.parse(JSON.stringify(backup));
  invalid.vault.entries[0].favorite = "yes";
  await assert.rejects(target.store.importBackup(JSON.stringify(invalid)), /즐겨찾기/);
  assert.equal(
    JSON.stringify(Object.fromEntries(keys.map((key) => [key, target.values[key]]))),
    before
  );

  target.failNextWrite("codeLensVaultV1");
  await assert.rejects(target.store.importBackup(JSON.stringify(backup)), /simulated quota failure/);
  assert.equal(
    JSON.stringify(Object.fromEntries(keys.map((key) => [key, target.values[key]]))),
    before
  );
});

test("enforces the combined managed-storage limit including vault data before writing", async () => {
  const source = createStoreHarness();
  const backup = JSON.parse(await source.store.exportBackup());
  const note = "x".repeat(2000);
  backup.vault.entries = Array.from({ length: 2200 }, (_, index) => ({
    id: `vault:entry-${index}`,
    kind: "product",
    sourceId: `builtin:product:${index}`,
    name: `Product ${index}`,
    note,
    tags: [],
    favorite: false
  }));
  const serializedBackup = JSON.stringify(backup);

  const target = createStoreHarness();
  await target.store.createItem({ kind: "game", name: "Existing Item" });
  await target.store.importBackup(await target.store.exportBackup());
  const keys = [
    "codeLensStateV2",
    "codeLensImageAssetsV2",
    "codeLensVaultV1",
    "codeLensMigrationV2"
  ];
  const before = JSON.stringify(Object.fromEntries(keys.map((key) => [key, target.values[key]])));

  await assert.rejects(target.store.importBackup(serializedBackup), /8MiB/);
  assert.equal(
    JSON.stringify(Object.fromEntries(keys.map((key) => [key, target.values[key]]))),
    before
  );
});

test("rejects duplicate IDs and names in imported data and resets only CODE LENS state", async () => {
  const harness = createStoreHarness();
  const product = await harness.store.saveUserRecord("product", userProduct());
  await harness.store.createVaultItem({
    kind: "product",
    sourceId: product.id,
    name: product.name
  });
  const backup = JSON.parse(await harness.store.exportBackup());
  backup.items.push({ ...backup.items[0], name: "Different Name" });
  await assert.rejects(
    harness.store.importBackup(JSON.stringify(backup)),
    /항목 ID가 중복/
  );

  backup.items = [
    backup.items[0],
    { ...backup.items[0], id: "user:product:second", aliases: ["Custom Phone"] }
  ];
  const duplicateWarnings = harness.store.findDuplicatePossibilities(backup.items);
  assert.ok(duplicateWarnings.some((warning) => warning.type === "name"));

  harness.values.otherExtensionKey = "preserved";
  harness.values.lensApiCache = [{ key: "en:private", cachedAt: Date.now() }];
  harness.values.codeLensStateV1 = { schemaVersion: 1, preserved: true };
  await harness.store.reset();
  assert.equal(harness.values.codeLensStateV1.preserved, true);
  assert.equal(harness.values.codeLensStateV2.items.length, 0);
  assert.equal(harness.values.codeLensVaultV1, undefined);
  assert.equal(harness.values.lensApiCache, undefined);
  assert.equal(harness.values.otherExtensionKey, "preserved");
  assert.equal((await harness.store.loadState()).settings.enabled, true);
});
