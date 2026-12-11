(() => {
  function normalizeCode(value) {
    if (typeof value !== "string") {
      return "";
    }
    return value
      .normalize("NFKC")
      .trim()
      .replace(/\s+/gu, " ")
      .replace(/[\u2010-\u2015\u2212]/gu, "-")
      .toUpperCase()
      .replace(/[^\p{L}\p{N}]+/gu, "");
  }

  function normalizeName(value) {
    if (typeof value !== "string") {
      return "";
    }
    return value
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim()
      .replace(/\s+/gu, " ");
  }

  function uniqueCandidates(candidates) {
    const seen = new Set();
    return candidates.filter((item) => {
      const key = typeof item.id === "string" && item.id
        ? `${item.kind || item.type}:${item.id}`
        : item;
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
  }

  function createResult(candidates, matchReason) {
    const items = uniqueCandidates(candidates);
    if (items.length === 0) {
      return null;
    }

    const types = [...new Set(items.map((item) => item.kind || item.type))];
    if (items.length === 1) {
      return {
        status: "matched",
        item: items[0],
        type: items[0].kind || items[0].type,
        matchReason,
        candidates: items
      };
    }

    return {
      status: "ambiguous",
      item: null,
      type: types.length === 1 ? types[0] : null,
      matchReason,
      candidates: items
    };
  }

  function getProductCodes(product) {
    const codes = [];
    if (typeof product.modelCode === "string") {
      codes.push({ value: product.modelCode, reason: "model-code" });
    }
    if (typeof product.sku === "string") {
      codes.push({ value: product.sku, reason: "identifier" });
    }
    if (Array.isArray(product.identifiers)) {
      for (const identifier of product.identifiers) {
        const value = typeof identifier === "string"
          ? identifier
          : identifier && typeof identifier.value === "string"
            ? identifier.value
            : null;
        if (value) {
          codes.push({ value, reason: "identifier" });
        }
      }
    }
    return codes;
  }

  function getUnifiedCodes(item) {
    const candidates = [
      item.code,
      ...(Array.isArray(item.legacy && item.legacy.codeCandidates)
        ? item.legacy.codeCandidates
        : [])
    ];
    if (item.legacy && item.legacy.raw) {
      candidates.push(
        item.legacy.raw.modelCode,
        item.legacy.raw.sku,
        ...(Array.isArray(item.legacy.raw.identifiers)
          ? item.legacy.raw.identifiers.map((identifier) => (
            typeof identifier === "string" ? identifier : identifier && identifier.value
          ))
          : [])
      );
    }
    return candidates.filter((value) => typeof value === "string" && value.trim());
  }

  function createNotFound() {
    return {
      status: "not-found",
      item: null,
      type: null,
      matchReason: null,
      candidates: []
    };
  }

  function normalizeLegacyResult(legacyResult, productList) {
    if (!legacyResult || !["matched", "ambiguous"].includes(legacyResult.status)) {
      return null;
    }

    const productItems = Array.isArray(legacyResult.candidates)
      ? legacyResult.candidates.filter((item) => (
        item && item.type === "product" && productList.includes(item)
      ))
      : [];
    if (legacyResult.status === "matched" && legacyResult.item) {
      if (
        legacyResult.item.type !== "product" ||
        !productList.includes(legacyResult.item)
      ) {
        return null;
      }
      productItems.push(legacyResult.item);
    }

    const result = createResult(productItems, "legacy-product");
    if (result) {
      return result;
    }
    return legacyResult.status === "ambiguous"
      ? {
        status: "ambiguous",
        item: null,
        type: "product",
        matchReason: "legacy-product",
        candidates: []
      }
      : null;
  }

  function match(query, options = {}) {
    const productList = Array.isArray(options.products)
      ? options.products
      : Array.isArray(globalThis.CODE_LENS_PRODUCTS)
        ? globalThis.CODE_LENS_PRODUCTS
        : [];
    const gameList = Array.isArray(options.games)
      ? options.games
      : Array.isArray(globalThis.CODE_LENS_GAMES)
        ? globalThis.CODE_LENS_GAMES
        : [];
    const unifiedItems = Array.isArray(options.items)
      ? options.items.filter((item) => item && ["product", "game"].includes(item.kind))
      : [];
    const products = [
      ...productList.filter((item) => item && item.type === "product"),
      ...unifiedItems.filter((item) => item.kind === "product")
    ];
    const games = [
      ...gameList.filter((item) => item && item.type === "game"),
      ...unifiedItems.filter((item) => item.kind === "game")
    ];
    const normalizedCode = normalizeCode(query);

    if (normalizedCode.length > 0) {
      const codeMatches = [];
      let matchedByModelCode = false;
      for (const product of products) {
        const codes = product.kind === "product"
          ? getUnifiedCodes(product).map((value) => ({
            value,
            reason: normalizeCode(value) === normalizeCode(product.code)
              ? "model-code"
              : "identifier"
          }))
          : getProductCodes(product);
        for (const code of codes) {
          if (normalizeCode(code.value) === normalizedCode) {
            codeMatches.push(product);
            if (code.reason === "model-code") {
              matchedByModelCode = true;
            }
            break;
          }
        }
      }
      const codeResult = createResult(
        codeMatches,
        matchedByModelCode ? "model-code" : "identifier"
      );
      if (codeResult) {
        return codeResult;
      }
    }

    const normalizedQuery = normalizeName(query);
    if (normalizedQuery) {
      const allItems = [...products, ...games];
      const nameResult = createResult(
        allItems.filter((item) => normalizeName(item.name) === normalizedQuery),
        "name"
      );
      if (nameResult) {
        return nameResult;
      }

      const aliasResult = createResult(
        allItems.filter((item) => (
          Array.isArray(item.aliases) &&
          item.aliases.some((alias) => normalizeName(alias) === normalizedQuery)
        )),
        "alias"
      );
      if (aliasResult) {
        return aliasResult;
      }
    }

    if (typeof options.legacyProductMatcher === "function") {
      const legacyResult = normalizeLegacyResult(
        options.legacyProductMatcher(query, products),
        products
      );
      if (legacyResult) {
        return legacyResult;
      }
    }

    return createNotFound();
  }

  globalThis.CODE_LENS_MATCHER = Object.freeze({ match });
})();
