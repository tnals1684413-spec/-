(() => {
  function deepFreeze(value) {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      Object.values(value).forEach(deepFreeze);
      Object.freeze(value);
    }
    return value;
  }

  globalThis.CODE_LENS_PRODUCTS = deepFreeze([
  {
    id: "builtin:product:samsung-sm-s928b",
    type: "product",
    origin: "builtin",
    name: "Galaxy S24 Ultra",
    aliases: [],
    category: null,
    description: null,
    imagePath: null,
    imageBlobId: null,
    officialUrl: null,
    dataUpdatedAt: null,
    source: null,
    brand: "Samsung",
    modelCode: "SM-S928B",
    identifiers: [],
    specifications: [],
    releaseDate: null
  },
  {
    id: "builtin:product:apple-a3102",
    type: "product",
    origin: "builtin",
    name: "iPhone 15 Pro",
    aliases: [],
    category: null,
    description: null,
    imagePath: null,
    imageBlobId: null,
    officialUrl: null,
    dataUpdatedAt: null,
    source: null,
    brand: "Apple",
    modelCode: "A3102",
    identifiers: [],
    specifications: [],
    releaseDate: null
  },
  {
    id: "builtin:product:apple-mrxn3",
    type: "product",
    origin: "builtin",
    name: "MacBook Air 13 M3",
    aliases: [],
    category: null,
    description: null,
    imagePath: null,
    imageBlobId: null,
    officialUrl: null,
    dataUpdatedAt: null,
    source: null,
    brand: "Apple",
    modelCode: "MRXN3",
    identifiers: [],
    specifications: [],
    releaseDate: null
  },
  {
    id: "builtin:product:lg-27gr95qe",
    type: "product",
    origin: "builtin",
    name: "UltraGear 27GR95QE",
    aliases: [],
    category: null,
    description: null,
    imagePath: null,
    imageBlobId: null,
    officialUrl: null,
    dataUpdatedAt: null,
    source: null,
    brand: "LG",
    modelCode: "27GR95QE",
    identifiers: [],
    specifications: [],
    releaseDate: null
  },
  {
    id: "builtin:product:sony-wh-1000xm5",
    type: "product",
    origin: "builtin",
    name: "WH-1000XM5",
    aliases: [],
    category: null,
    description: null,
    imagePath: null,
    imageBlobId: null,
    officialUrl: null,
    dataUpdatedAt: null,
    source: null,
    brand: "Sony",
    modelCode: "WH-1000XM5",
    identifiers: [],
    specifications: [],
    releaseDate: null
  }
  ]);
})();
