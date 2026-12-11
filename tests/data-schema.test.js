const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const context = vm.createContext({});
vm.runInContext(
  fs.readFileSync(path.join(root, "data", "products.js"), "utf8"),
  context,
  { filename: "data/products.js" }
);
vm.runInContext(
  fs.readFileSync(path.join(root, "data", "games.js"), "utf8"),
  context,
  { filename: "data/games.js" }
);

const products = context.CODE_LENS_PRODUCTS;
const games = context.CODE_LENS_GAMES;
const records = [...products, ...games];
const commonFields = [
  "id",
  "type",
  "origin",
  "name",
  "aliases",
  "category",
  "description",
  "imagePath",
  "imageBlobId",
  "officialUrl",
  "dataUpdatedAt",
  "source",
  "releaseDate"
];

function assertDate(value, label) {
  if (value === null) {
    return;
  }
  assert.match(value, /^\d{4}-\d{2}-\d{2}$/, `${label} should use YYYY-MM-DD`);
  assert.equal(
    new Date(`${value}T00:00:00.000Z`).toISOString().slice(0, 10),
    value,
    `${label} should be a valid calendar date`
  );
}

function assertLocalImagePath(imagePath, label) {
  if (imagePath === null) {
    return;
  }
  assert.equal(typeof imagePath, "string", `${label} should be a string or null`);
  assert.ok(imagePath.length > 0, `${label} should not be empty`);
  assert.doesNotMatch(imagePath, /^[a-z][a-z\d+.-]*:/i, `${label} must not be a URL`);
  assert.doesNotMatch(imagePath, /^[/\\]/, `${label} must be relative`);
  assert.equal(imagePath.includes("\\"), false, `${label} should use extension path separators`);
  assert.equal(imagePath.split("/").includes(".."), false, `${label} must stay within the extension`);
}

test("preserves all five existing products and their original identifying fields", () => {
  const expectedProducts = [
    ["Samsung", "Galaxy S24 Ultra", "SM-S928B"],
    ["Apple", "iPhone 15 Pro", "A3102"],
    ["Apple", "MacBook Air 13 M3", "MRXN3"],
    ["LG", "UltraGear 27GR95QE", "27GR95QE"],
    ["Sony", "WH-1000XM5", "WH-1000XM5"]
  ];

  assert.ok(products.length >= 5);
  assert.deepEqual(
    Array.from(products, ({ brand, name, modelCode }) => [brand, name, modelCode]),
    expectedProducts
  );
  for (const product of products) {
    for (const field of ["brand", "name", "modelCode", "imagePath"]) {
      assert.ok(Object.hasOwn(product, field), `product must retain ${field}`);
    }
  }
});

test("all records have valid common fields, types, and origins", () => {
  for (const record of records) {
    for (const field of commonFields) {
      assert.ok(Object.hasOwn(record, field), `${record.id} must define ${field}`);
    }
    assert.ok(record.id.length > 0, "id must not be empty");
    assert.ok(record.name.trim().length > 0, `${record.id} must have a name`);
    assert.ok(["product", "game"].includes(record.type));
    assert.ok(["builtin", "user"].includes(record.origin));
    assert.ok(Array.isArray(record.aliases));
    assert.ok(record.aliases.every((alias) => typeof alias === "string"));
    for (const field of ["category", "description", "source"]) {
      assert.ok(record[field] === null || typeof record[field] === "string");
    }
    if (record.officialUrl !== null) {
      const officialUrl = new URL(record.officialUrl);
      assert.ok(["http:", "https:"].includes(officialUrl.protocol));
    }
  }
});

test("product and game records use their matching discriminated types", () => {
  assert.ok(products.every((product) => product.type === "product"));
  assert.ok(games.length >= 3);
  assert.ok(games.every((game) => game.type === "game"));
  assert.ok(products.every((product) => typeof product.brand === "string"));
  assert.ok(products.every((product) => typeof product.modelCode === "string"));
  assert.ok(products.every((product) => Array.isArray(product.identifiers)));
  assert.ok(products.every((product) => product.identifiers.every((identifier) => (
    typeof identifier.type === "string" && typeof identifier.value === "string"
  ))));
  assert.ok(products.every((product) => Array.isArray(product.specifications)));
  assert.ok(games.every((game) => typeof game.developer === "string"));
  assert.ok(games.every((game) => typeof game.publisher === "string"));
  assert.ok(games.every((game) => Array.isArray(game.genre)));
  assert.ok(games.every((game) => game.genre.every((genre) => typeof genre === "string")));
  assert.ok(games.every((game) => Array.isArray(game.platforms)));
  assert.ok(games.every((game) => game.platforms.every((platform) => typeof platform === "string")));
});

test("record IDs are unique across products and games", () => {
  const ids = records.map((record) => record.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("built-in IDs are explicit and independent of record names or order", () => {
  assert.deepEqual(
    Array.from(products, (product) => product.id),
    [
      "builtin:product:samsung-sm-s928b",
      "builtin:product:apple-a3102",
      "builtin:product:apple-mrxn3",
      "builtin:product:lg-27gr95qe",
      "builtin:product:sony-wh-1000xm5"
    ]
  );
  assert.deepEqual(
    Array.from(games, (game) => game.id),
    [
      "builtin:game:super-mario-odyssey",
      "builtin:game:the-legend-of-zelda-tears-of-the-kingdom",
      "builtin:game:animal-crossing-new-horizons"
    ]
  );
});

test("all optional date fields are null or valid calendar dates", () => {
  for (const record of records) {
    assertDate(record.dataUpdatedAt, `${record.id}.dataUpdatedAt`);
    assertDate(record.releaseDate, `${record.id}.releaseDate`);
  }
});

test("image paths are local relative paths and image blob IDs are references only", () => {
  for (const record of records) {
    assertLocalImagePath(record.imagePath, `${record.id}.imagePath`);
    assert.ok(
      record.imageBlobId === null || typeof record.imageBlobId === "string",
      `${record.id}.imageBlobId should be null or a reference string`
    );
  }
});

test("specifications use a consistent list of name/value records", () => {
  for (const product of products) {
    assert.ok(Array.isArray(product.specifications));
    for (const specification of product.specifications) {
      assert.equal(typeof specification.name, "string");
      assert.equal(typeof specification.value, "string");
    }
  }
});

test("data arrays, records, and nested arrays are immutable", () => {
  assert.ok(Object.isFrozen(products));
  assert.ok(Object.isFrozen(games));
  for (const record of records) {
    assert.ok(Object.isFrozen(record), `${record.id} should be frozen`);
    for (const field of ["aliases", "identifiers", "specifications", "genre", "platforms"]) {
      if (Object.hasOwn(record, field)) {
        assert.ok(Object.isFrozen(record[field]), `${record.id}.${field} should be frozen`);
        for (const value of record[field]) {
          if (value && typeof value === "object") {
            assert.ok(Object.isFrozen(value), `${record.id}.${field} entries should be frozen`);
          }
        }
      }
    }
  }
});
