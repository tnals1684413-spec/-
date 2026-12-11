const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const context = vm.createContext({});
for (const file of ["products.js", "games.js", "matcher.js"]) {
  vm.runInContext(
    fs.readFileSync(path.join(root, "data", file), "utf8"),
    context,
    { filename: `data/${file}` }
  );
}

const matcher = context.CODE_LENS_MATCHER;
const products = context.CODE_LENS_PRODUCTS;
const games = context.CODE_LENS_GAMES;

function match(query, options = {}) {
  return matcher.match(query, {
    products,
    games,
    ...options
  });
}

function product(overrides = {}) {
  return {
    id: "test:product:default",
    type: "product",
    name: "Test Product",
    aliases: [],
    brand: "Test Brand",
    modelCode: null,
    identifiers: [],
    ...overrides
  };
}

function game(overrides = {}) {
  return {
    id: "test:game:default",
    type: "game",
    name: "Test Game",
    aliases: [],
    ...overrides
  };
}

test("matches each existing product by its model code", () => {
  const expectedCodes = ["SM-S928B", "A3102", "MRXN3", "27GR95QE", "WH-1000XM5"];
  for (const modelCode of expectedCodes) {
    const result = match(modelCode);
    assert.equal(result.status, "matched");
    assert.equal(result.type, "product");
    assert.equal(result.item.modelCode, modelCode);
    assert.equal(result.matchReason, "model-code");
  }
});

test("normalizes model code case, punctuation, and full-width characters", () => {
  const result = match("ｓｍ／ｓ９２８ｂ");
  assert.equal(result.status, "matched");
  assert.equal(result.item.modelCode, "SM-S928B");
});

test("matches SKU and typed or string identifiers", () => {
  const skuProduct = product({
    id: "test:product:sku",
    modelCode: null,
    sku: "SKU-12345"
  });
  const identifierProduct = product({
    id: "test:product:identifier",
    modelCode: null,
    identifiers: [
      { type: "partNumber", value: "PART-67890" },
      "ALT-54321"
    ]
  });

  assert.equal(match("sku 12345", {
    products: [skuProduct],
    games: []
  }).item, skuProduct);
  assert.equal(match("part67890", {
    products: [identifierProduct],
    games: []
  }).item, identifierProduct);
  assert.equal(match("ALT-54321", {
    products: [identifierProduct],
    games: []
  }).item, identifierProduct);
});

test("matches registered three-character model codes, two-character SKUs, and short identifiers", () => {
  const modelProduct = product({
    id: "test:product:short-model",
    modelCode: "A7C"
  });
  const skuProduct = product({
    id: "test:product:short-sku",
    modelCode: null,
    sku: "Q2"
  });
  const identifierProduct = product({
    id: "test:product:short-identifier",
    modelCode: null,
    identifiers: [{ type: "partNumber", value: "B9" }]
  });

  const modelResult = match("a-7c", { products: [modelProduct], games: [] });
  const skuResult = match("q.2", { products: [skuProduct], games: [] });
  const identifierResult = match("b 9", { products: [identifierProduct], games: [] });

  assert.equal(modelResult.status, "matched");
  assert.equal(modelResult.item, modelProduct);
  assert.equal(modelResult.matchReason, "model-code");
  assert.equal(skuResult.status, "matched");
  assert.equal(skuResult.item, skuProduct);
  assert.equal(skuResult.matchReason, "identifier");
  assert.equal(identifierResult.status, "matched");
  assert.equal(identifierResult.item, identifierProduct);
  assert.equal(identifierResult.matchReason, "identifier");
});

test("does not match arbitrary short strings and reports duplicate short codes as ambiguous", () => {
  const unregistered = match("Q2", {
    products: [product({ modelCode: "A7C", sku: "B9" })],
    games: []
  });
  const ambiguous = match("A7C", {
    products: [
      product({ id: "test:product:short-first", modelCode: "A7C" }),
      product({ id: "test:product:short-second", modelCode: "A-7C" })
    ],
    games: []
  });

  assert.equal(unregistered.status, "not-found");
  assert.equal(unregistered.item, null);
  assert.equal(ambiguous.status, "ambiguous");
  assert.equal(ambiguous.item, null);
  assert.equal(ambiguous.matchReason, "model-code");
  assert.equal(ambiguous.candidates.length, 2);
});

test("product model codes take priority over an exact name match", () => {
  const codeProduct = product({
    id: "test:product:code",
    name: "Other Product",
    modelCode: "AB-1234"
  });
  const nameProduct = product({
    id: "test:product:name",
    name: "AB1234",
    modelCode: null
  });

  const result = match("AB1234", {
    products: [codeProduct, nameProduct],
    games: []
  });
  assert.equal(result.status, "matched");
  assert.equal(result.item.id, codeProduct.id);
  assert.equal(result.matchReason, "model-code");
});

test("matches exact product names", () => {
  const result = match("Galaxy S24 Ultra");
  assert.equal(result.status, "matched");
  assert.equal(result.type, "product");
  assert.equal(result.item.modelCode, "SM-S928B");
  assert.equal(result.matchReason, "name");
});

test("matches exact game names", () => {
  const result = match("Super Mario Odyssey");
  assert.equal(result.status, "matched");
  assert.equal(result.type, "game");
  assert.equal(result.item.id, "builtin:game:super-mario-odyssey");
  assert.equal(result.matchReason, "name");
});

test("matches product aliases", () => {
  const aliasProduct = product({
    aliases: ["Legacy Device Name"]
  });
  const result = match("legacy device name", {
    products: [aliasProduct],
    games: []
  });
  assert.equal(result.status, "matched");
  assert.equal(result.type, "product");
  assert.equal(result.matchReason, "alias");
});

test("matches game aliases", () => {
  const aliasGame = game({ aliases: ["Regional Game Title"] });
  const result = match("Regional Game Title", {
    products: [],
    games: [aliasGame]
  });
  assert.equal(result.status, "matched");
  assert.equal(result.type, "game");
  assert.equal(result.item.id, aliasGame.id);
});

test("keeps product identifiers separate from game fields", () => {
  const gameWithCodeLikeField = game({ modelCode: "GAME-1234" });
  const gameNameResult = match(gameWithCodeLikeField.name, {
    products: [],
    games: [gameWithCodeLikeField]
  });
  const codeResult = match("GAME-1234", {
    products: [],
    games: [gameWithCodeLikeField]
  });

  assert.equal(gameNameResult.type, "game");
  assert.equal(gameNameResult.status, "matched");
  assert.equal(codeResult.status, "not-found");
});

test("returns ambiguous for the same exact name across product and game types", () => {
  const sameNameProduct = product({ name: "Shared Title" });
  const sameNameGame = game({ name: "Shared Title" });
  const result = match("Shared Title", {
    products: [sameNameProduct],
    games: [sameNameGame]
  });

  assert.equal(result.status, "ambiguous");
  assert.equal(result.item, null);
  assert.equal(result.type, null);
  assert.equal(result.candidates.length, 2);
});

test("returns ambiguous for duplicate model codes", () => {
  const first = product({ id: "test:product:first", modelCode: "DUP-1234" });
  const second = product({ id: "test:product:second", modelCode: "DUP1234" });
  const result = match("DUP-1234", {
    products: [first, second],
    games: []
  });

  assert.equal(result.status, "ambiguous");
  assert.equal(result.item, null);
  assert.equal(result.matchReason, "model-code");
  assert.equal(result.candidates.length, 2);
});

test("returns ambiguous for duplicate product names", () => {
  const result = match("Duplicate Product", {
    products: [
      product({ id: "test:product:first", name: "Duplicate Product" }),
      product({ id: "test:product:second", name: "Duplicate Product" })
    ],
    games: []
  });

  assert.equal(result.status, "ambiguous");
  assert.equal(result.item, null);
  assert.equal(result.type, "product");
  assert.equal(result.matchReason, "name");
  assert.equal(result.candidates.length, 2);
});

test("returns ambiguous for a duplicate alias", () => {
  const first = product({ id: "test:product:first", aliases: ["Shared Alias"] });
  const second = game({ id: "test:game:second", aliases: ["Shared Alias"] });
  const result = match("Shared Alias", {
    products: [first],
    games: [second]
  });

  assert.equal(result.status, "ambiguous");
  assert.equal(result.item, null);
  assert.equal(result.matchReason, "alias");
  assert.equal(result.candidates.length, 2);
});

test("returns a stable not-found result when no candidate matches", () => {
  const result = match("Unlisted Catalog Entry");

  assert.deepEqual(
    {
      status: result.status,
      item: result.item,
      type: result.type,
      matchReason: result.matchReason,
      candidates: Array.from(result.candidates)
    },
    {
      status: "not-found",
      item: null,
      type: null,
      matchReason: null,
      candidates: []
    }
  );
});

test("uses the legacy product matcher only after exact tiers fail", () => {
  const legacyProduct = product({ name: "Legacy Product" });
  let calls = 0;
  const result = match("Acme Legacy Product", {
    products: [legacyProduct],
    games: [],
    legacyProductMatcher(query, candidates) {
      calls += 1;
      assert.equal(query, "Acme Legacy Product");
      assert.equal(candidates[0], legacyProduct);
      return {
        status: "matched",
        item: legacyProduct,
        candidates: [legacyProduct]
      };
    }
  });

  assert.equal(calls, 1);
  assert.equal(result.status, "matched");
  assert.equal(result.item, legacyProduct);
  assert.equal(result.matchReason, "legacy-product");
});

test("does not use legacy fallback to resolve an ambiguous higher-priority name", () => {
  let fallbackCalled = false;
  const result = match("Duplicate Name", {
    products: [
      product({ id: "test:product:first", name: "Duplicate Name" }),
      product({ id: "test:product:second", name: "Duplicate Name" })
    ],
    games: [],
    legacyProductMatcher() {
      fallbackCalled = true;
      return { status: "matched", item: product(), candidates: [] };
    }
  });

  assert.equal(fallbackCalled, false);
  assert.equal(result.status, "ambiguous");
  assert.equal(result.item, null);
  assert.equal(result.matchReason, "name");
});

test("handles null and missing optional fields without throwing", () => {
  const sparseProduct = {
    id: "test:product:sparse",
    type: "product",
    name: "Sparse Product",
    aliases: null,
    modelCode: null,
    identifiers: null,
    brand: null
  };
  const sparseGame = {
    id: "test:game:sparse",
    type: "game",
    name: "Sparse Game",
    aliases: null
  };

  assert.equal(match("Sparse Product", {
    products: [sparseProduct],
    games: [sparseGame]
  }).item, sparseProduct);
  assert.equal(match("Sparse Game", {
    products: [sparseProduct],
    games: [sparseGame]
  }).item, sparseGame);
  assert.doesNotThrow(() => match("Unknown", {
    products: [sparseProduct],
    games: [sparseGame]
  }));
});
