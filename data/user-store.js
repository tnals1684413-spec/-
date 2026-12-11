(() => {
  const LEGACY_STORAGE_KEY = "codeLensStateV1";
  const STORAGE_KEY = "codeLensStateV2";
  const MIGRATION_STORAGE_KEY = "codeLensMigrationV2";
  const STAGING_STORAGE_KEY = "codeLensMigrationStagingV2";
  const IMAGE_ASSETS_STORAGE_KEY = "codeLensImageAssetsV2";
  const VAULT_STORAGE_KEY = "codeLensVaultV1";
  const MIGRATION_LOCK_STORAGE_KEY = "codeLensMigrationLockV2";
  const WIKIPEDIA_CACHE_KEY = "lensApiCache";
  const LEGACY_SCHEMA_VERSION = 1;
  const SCHEMA_VERSION = 2;
  const VAULT_SCHEMA_VERSION = 1;
  const BACKUP_SCHEMA_VERSION = 3;
  const MAX_STATE_BYTES = 8 * 1024 * 1024;
  const MAX_IMAGE_BYTES = 256 * 1024;
  const MIGRATION_LOCK_TTL_MS = 30 * 1000;
  const ITEM_KINDS = Object.freeze(["product", "game", "website", "other"]);
  const VAULT_KINDS = Object.freeze(["product", "game", "website"]);
  const IMAGE_SOURCES = Object.freeze([
    "upload",
    "url",
    "extension",
    "wikipedia",
    "legacy-reference"
  ]);
  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    showPreview: true,
    hoverEnabled: true,
    selectionEnabled: true,
    dragEnabled: true,
    hoverDelayMs: 800,
    wikipediaLookupEnabled: true
  });

  function createError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function getChromeStorage() {
    if (
      typeof chrome === "undefined" ||
      !chrome.storage ||
      !chrome.storage.local
    ) {
      throw createError("storage-unavailable", "Chrome Storage API를 사용할 수 없습니다.");
    }
    return chrome.storage.local;
  }

  function storageGet(keys) {
    const keyList = Array.isArray(keys) ? keys : [keys];
    return Promise.all(keyList.map((key) => new Promise((resolve, reject) => {
      try {
        getChromeStorage().get(key, (result) => {
          const error = chrome.runtime.lastError;
          if (error) {
            reject(createError("storage-read-error", error.message));
            return;
          }
          resolve([key, result && result[key]]);
        });
      } catch (error) {
        reject(createError("storage-read-error", error.message));
      }
    }))).then((entries) => Object.fromEntries(entries));
  }

  function storageSet(values) {
    return new Promise((resolve, reject) => {
      try {
        getChromeStorage().set(values, () => {
          const error = chrome.runtime.lastError;
          if (error) {
            reject(createError("storage-write-error", error.message));
            return;
          }
          resolve();
        });
      } catch (error) {
        reject(createError("storage-write-error", error.message));
      }
    });
  }

  function storageRemove(keys) {
    return new Promise((resolve, reject) => {
      try {
        getChromeStorage().remove(keys, () => {
          const error = chrome.runtime.lastError;
          if (error) {
            reject(createError("storage-remove-error", error.message));
            return;
          }
          resolve();
        });
      } catch (error) {
        reject(createError("storage-remove-error", error.message));
      }
    });
  }

  function serializedSize(value) {
    return JSON.stringify(value).length * 2;
  }

  function assertManagedSize(value, label) {
    if (serializedSize(value) > MAX_STATE_BYTES) {
      throw createError("storage-quota", `${label}의 저장 용량이 8MiB를 초과합니다.`);
    }
  }

  function normalizeName(value) {
    return typeof value === "string"
      ? value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
      : "";
  }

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

  function optionalText(value, label, maxLength) {
    if (value === undefined || value === null || value === "") {
      return null;
    }
    if (typeof value !== "string" || value.trim().length > maxLength) {
      throw createError("invalid-field", `${label} 값이 올바르지 않습니다.`);
    }
    return value.trim() || null;
  }

  function stringList(value, label, maxItems, maxLength) {
    if (value === undefined || value === null) {
      return [];
    }
    if (!Array.isArray(value) || value.length > maxItems) {
      throw createError("invalid-field", `${label} 목록이 올바르지 않습니다.`);
    }
    return value.map((item) => {
      if (typeof item !== "string" || item.trim().length > maxLength) {
        throw createError("invalid-field", `${label} 항목이 올바르지 않습니다.`);
      }
      return item.trim();
    }).filter(Boolean);
  }

  function normalizeSettings(value) {
    const input = value && typeof value === "object" ? value : {};
    const settings = { ...DEFAULT_SETTINGS };
    for (const key of [
      "enabled",
      "showPreview",
      "hoverEnabled",
      "selectionEnabled",
      "dragEnabled",
      "wikipediaLookupEnabled"
    ]) {
      if (input[key] !== undefined) {
        if (typeof input[key] !== "boolean") {
          throw createError("invalid-setting", `설정 ${key} 값이 올바르지 않습니다.`);
        }
        settings[key] = input[key];
      }
    }
    if (input.hoverDelayMs !== undefined) {
      const delay = Number(input.hoverDelayMs);
      if (!Number.isInteger(delay) || delay < 100 || delay > 2000) {
        throw createError("invalid-setting", "미리보기 지연 시간은 100~2000ms 범위여야 합니다.");
      }
      settings.hoverDelayMs = delay;
    }
    return settings;
  }

  function normalizeTimestamp(value, fallback = null) {
    if (value === undefined || value === null || value === "") {
      return fallback;
    }
    if (typeof value !== "string") {
      throw createError("invalid-field", "날짜 형식이 올바르지 않습니다.");
    }
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.getTime())) {
      throw createError("invalid-field", "날짜 형식이 올바르지 않습니다.");
    }
    return parsed.toISOString();
  }

  function validateHttpUrl(value, label) {
    if (value === undefined || value === null || value === "") {
      return null;
    }
    if (typeof value !== "string" || value.length > 2048) {
      throw createError("invalid-url", `${label} 주소가 올바르지 않습니다.`);
    }
    let url;
    try {
      url = new URL(value);
    } catch {
      throw createError("invalid-url", `${label} 주소가 올바르지 않습니다.`);
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      !url.hostname ||
      url.username ||
      url.password
    ) {
      throw createError("invalid-url", `${label} 주소가 올바르지 않습니다.`);
    }
    return url.href;
  }

  function validateExtensionImagePath(value) {
    if (value === undefined || value === null || value === "") {
      return null;
    }
    if (
      typeof value !== "string" ||
      !/^images\/(?:products|games)\/[a-zA-Z0-9._/-]+$/.test(value) ||
      !/\.(?:png|jpe?g|webp|gif)$/i.test(value) ||
      value.includes("\\") ||
      value.split("/").some((segment) => !segment || segment === "." || segment === "..")
    ) {
      throw createError("invalid-image", "이미지 경로가 올바르지 않습니다.");
    }
    return value;
  }

  function parseImageDataUrl(value) {
    if (typeof value !== "string" || value.length > Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 128) {
      throw createError("invalid-image", "이미지 데이터가 올바르지 않습니다.");
    }
    const match = /^data:image\/(png|jpeg|webp|gif);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(value);
    if (!match) {
      throw createError("invalid-image", "PNG, JPEG, WebP 또는 GIF 이미지만 사용할 수 있습니다.");
    }
    const bytes = Math.floor(match[2].length * 3 / 4);
    if (bytes > MAX_IMAGE_BYTES) {
      throw createError("image-too-large", "이미지 파일은 256KB 이하여야 합니다.");
    }
    return {
      mimeType: `image/${match[1]}`,
      sizeBytes: bytes
    };
  }

  async function hashImageDataUrl(dataUrl) {
    const bytes = new TextEncoder().encode(dataUrl);
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    const hex = Array.from(new Uint8Array(digest), (byte) => (
      byte.toString(16).padStart(2, "0")
    )).join("");
    return `sha256:${hex}`;
  }

  function createImageAsset(dataUrl, originalName = null) {
    const parsed = parseImageDataUrl(dataUrl);
    return {
      source: "upload",
      mimeType: parsed.mimeType,
      sizeBytes: parsed.sizeBytes,
      dataUrl,
      originalName: typeof originalName === "string"
        ? originalName.slice(0, 255)
        : null
    };
  }

  function normalizeImage(image) {
    if (image === undefined || image === null) {
      return null;
    }
    if (!image || typeof image !== "object" || Array.isArray(image)) {
      throw createError("invalid-image", "이미지 형식이 올바르지 않습니다.");
    }
    if (!IMAGE_SOURCES.includes(image.source)) {
      throw createError("invalid-image", "이미지 출처가 올바르지 않습니다.");
    }
    if (image.source === "upload") {
      if (
        typeof image.assetId !== "string" ||
        !/^sha256:[a-f0-9]{64}$/u.test(image.assetId)
      ) {
        throw createError("invalid-image", "업로드 이미지 참조가 올바르지 않습니다.");
      }
      return { source: "upload", assetId: image.assetId };
    }
    if (image.source === "extension") {
      return {
        source: "extension",
        value: validateExtensionImagePath(image.value)
      };
    }
    if (image.source === "url" || image.source === "wikipedia") {
      return {
        source: image.source,
        value: validateHttpUrl(image.value, "이미지")
      };
    }
    if (typeof image.value !== "string" || !image.value.trim() || image.value.length > 255) {
      throw createError("invalid-image", "기존 이미지 참조가 올바르지 않습니다.");
    }
    return { source: "legacy-reference", value: image.value.trim() };
  }

  function normalizeLegacyRaw(raw) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return {};
    }
    const copy = { ...raw };
    delete copy.imageDataUrl;
    return copy;
  }

  function normalizeLegacyItem(item) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw createError("invalid-item", "항목 형식이 올바르지 않습니다.");
    }
    if (!ITEM_KINDS.includes(item.kind)) {
      throw createError("invalid-item", "항목 종류가 올바르지 않습니다.");
    }
    if (item.origin !== "user") {
      throw createError("invalid-item", "통합 저장소에는 사용자 항목만 저장할 수 있습니다.");
    }
    if (
      typeof item.id !== "string" ||
      !/^user:(?:product|game|website|other):[a-zA-Z0-9-]+$/u.test(item.id)
    ) {
      throw createError("invalid-item", "항목 ID가 올바르지 않습니다.");
    }
    if (!item.id.startsWith(`user:${item.kind}:`)) {
      throw createError("invalid-item", "항목 ID와 종류가 일치하지 않습니다.");
    }
    if (typeof item.name !== "string" || !item.name.trim() || item.name.trim().length > 160) {
      throw createError("invalid-item", "이름은 1~160자로 입력해야 합니다.");
    }
    const legacy = item.legacy && typeof item.legacy === "object"
      ? {
        schemaVersion: LEGACY_SCHEMA_VERSION,
        source: typeof item.legacy.source === "string"
          ? item.legacy.source
          : null,
        raw: normalizeLegacyRaw(item.legacy.raw),
        codeCandidates: Array.isArray(item.legacy.codeCandidates)
          ? item.legacy.codeCandidates
            .filter((value) => typeof value === "string" && value.trim())
            .map((value) => value.trim())
            .slice(0, 40)
          : [],
        imageAssetId: typeof item.legacy.imageAssetId === "string"
          ? item.legacy.imageAssetId
          : null
      }
      : null;
    const image = normalizeImage(item.image);
    if (
      image &&
      image.source === "extension" &&
      !image.value.startsWith(`images/${item.kind === "product" ? "products" : "games"}/`)
    ) {
      throw createError("invalid-image", "이미지 경로가 해당 항목 종류와 일치하지 않습니다.");
    }
    return {
      id: item.id,
      kind: item.kind,
      origin: "user",
      name: item.name.trim(),
      code: optionalText(item.code, "코드", 120),
      description: optionalText(item.description, "설명", 2000),
      url: validateHttpUrl(item.url, "관련"),
      image,
      aliases: stringList(item.aliases, "별칭", 20, 120),
      createdAt: normalizeTimestamp(item.createdAt),
      updatedAt: normalizeTimestamp(item.updatedAt),
      legacy
    };
  }

  function normalizeAsset(asset) {
    if (!asset || typeof asset !== "object" || Array.isArray(asset)) {
      throw createError("invalid-image-asset", "이미지 자산 형식이 올바르지 않습니다.");
    }
    if (
      typeof asset.id !== "string" ||
      !/^sha256:[a-f0-9]{64}$/u.test(asset.id) ||
      asset.source !== "upload"
    ) {
      throw createError("invalid-image-asset", "이미지 자산 ID가 올바르지 않습니다.");
    }
    const parsed = parseImageDataUrl(asset.dataUrl);
    if (
      asset.mimeType !== parsed.mimeType ||
      asset.sizeBytes !== parsed.sizeBytes
    ) {
      throw createError("invalid-image-asset", "이미지 자산 메타데이터가 올바르지 않습니다.");
    }
    return {
      id: asset.id,
      source: "upload",
      mimeType: asset.mimeType,
      sizeBytes: asset.sizeBytes,
      dataUrl: asset.dataUrl,
      originalName: typeof asset.originalName === "string"
        ? asset.originalName.slice(0, 255)
        : null
    };
  }

  function normalizeAssets(value) {
    if (!value || typeof value !== "object" || value.schemaVersion !== 1 || !Array.isArray(value.assets)) {
      throw createError("invalid-image-assets", "이미지 자산 저장소 형식이 올바르지 않습니다.");
    }
    const assets = value.assets.map(normalizeAsset);
    const ids = new Set();
    for (const asset of assets) {
      if (ids.has(asset.id)) {
        throw createError("invalid-image-assets", "이미지 자산 ID가 중복됩니다.");
      }
      ids.add(asset.id);
    }
    assertManagedSize({ schemaVersion: 1, assets }, "이미지 자산 저장소");
    return { schemaVersion: 1, assets };
  }

  async function validateStoredAssets(rawAssets) {
    const assets = normalizeAssets(rawAssets || createEmptyAssets());
    for (const asset of assets.assets) {
      if (await hashImageDataUrl(asset.dataUrl) !== asset.id) {
        throw createError("invalid-image-asset", "이미지 자산 내용과 ID가 일치하지 않습니다.");
      }
    }
    return assets;
  }

  function normalizeV2State(value, assets) {
    if (
      !value ||
      typeof value !== "object" ||
      value.schemaVersion !== SCHEMA_VERSION ||
      !Array.isArray(value.items)
    ) {
      throw createError("invalid-v2-state", "통합 데이터 형식이 올바르지 않습니다.");
    }
    const items = value.items.map(normalizeLegacyItem);
    const ids = new Set();
    const assetIds = new Set(assets.assets.map((asset) => asset.id));
    for (const item of items) {
      if (ids.has(item.id)) {
        throw createError("invalid-v2-state", "항목 ID가 중복됩니다.");
      }
      ids.add(item.id);
      if (item.image && item.image.source === "upload" && !assetIds.has(item.image.assetId)) {
        throw createError("missing-image-asset", "항목의 이미지 자산을 찾을 수 없습니다.");
      }
      if (item.legacy && item.legacy.imageAssetId && !assetIds.has(item.legacy.imageAssetId)) {
        throw createError("missing-image-asset", "레거시 이미지 자산을 찾을 수 없습니다.");
      }
    }
    const state = {
      schemaVersion: SCHEMA_VERSION,
      settings: normalizeSettings(value.settings),
      items
    };
    assertManagedSize(state, "통합 데이터");
    assertManagedSize(assets, "이미지 자산 저장소");
    assertManagedSize({ schemaVersion: SCHEMA_VERSION, state, assets }, "통합 데이터 전체");
    return state;
  }

  function createEmptyState() {
    return {
      schemaVersion: SCHEMA_VERSION,
      settings: { ...DEFAULT_SETTINGS },
      items: []
    };
  }

  function createEmptyAssets() {
    return { schemaVersion: 1, assets: [] };
  }

  function createEmptyVault() {
    return { schemaVersion: VAULT_SCHEMA_VERSION, entries: [] };
  }

  function normalizeVaultTags(value) {
    if (value === undefined || value === null) {
      return [];
    }
    if (!Array.isArray(value) || value.length > 20) {
      throw createError("invalid-vault-tags", "태그는 최대 20개까지 입력할 수 있습니다.");
    }
    const tags = [];
    const seen = new Set();
    for (const rawTag of value) {
      if (typeof rawTag !== "string" || rawTag.trim().length > 40) {
        throw createError("invalid-vault-tags", "태그는 1~40자로 입력해야 합니다.");
      }
      const tag = rawTag.normalize("NFKC").trim();
      if (!tag) {
        continue;
      }
      if (/[\u0000-\u001f\u007f]/u.test(tag)) {
        throw createError("invalid-vault-tags", "태그에 제어 문자를 사용할 수 없습니다.");
      }
      const key = tag.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        tags.push(tag);
      }
    }
    return tags;
  }

  function getVaultIdentityKey(entry) {
    if (entry.kind === "website") {
      const url = new URL(validateHttpUrl(entry.url, "웹사이트"));
      url.search = "";
      url.hash = "";
      return `website:${url.href}`;
    }
    if (
      !["product", "game"].includes(entry.kind) ||
      typeof entry.sourceId !== "string" ||
      !entry.sourceId.trim()
    ) {
      throw createError("invalid-vault-entry", "보관함 중복 확인에 필요한 항목 ID가 없습니다.");
    }
    return `${entry.kind}:${entry.sourceId}`;
  }

  function normalizeVaultEntry(entry, assetIds) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw createError("invalid-vault-entry", "보관함 항목 형식이 올바르지 않습니다.");
    }
    if (!VAULT_KINDS.includes(entry.kind)) {
      throw createError("invalid-vault-entry", "보관함 항목 종류가 올바르지 않습니다.");
    }
    if (
      typeof entry.id !== "string" ||
      !/^vault:[a-zA-Z0-9-]+$/u.test(entry.id)
    ) {
      throw createError("invalid-vault-entry", "보관함 항목 ID가 올바르지 않습니다.");
    }
    const sourceId = optionalText(entry.sourceId, "원본 항목 ID", 240);
    if (entry.kind !== "website" && !sourceId) {
      throw createError("invalid-vault-entry", "제품·게임 항목에는 원본 항목 ID가 필요합니다.");
    }
    if (
      typeof entry.name !== "string" ||
      !entry.name.trim() ||
      entry.name.trim().length > 160
    ) {
      throw createError("invalid-vault-entry", "보관함 이름은 1~160자로 입력해야 합니다.");
    }
    const url = entry.kind === "website"
      ? (() => {
        const canonical = new URL(validateHttpUrl(entry.url, "웹사이트"));
        canonical.search = "";
        canonical.hash = "";
        return canonical.href;
      })()
      : validateHttpUrl(entry.url, "관련");
    const image = normalizeImage(entry.image);
    if (image && (entry.kind === "website" || !["upload", "extension", "legacy-reference"].includes(image.source))) {
      throw createError("invalid-vault-image", "보관함에는 로컬 이미지 참조만 저장할 수 있습니다.");
    }
    if (
      image &&
      image.source === "extension" &&
      !image.value.startsWith(`images/${entry.kind === "product" ? "products" : "games"}/`)
    ) {
      throw createError("invalid-vault-image", "이미지 경로가 항목 종류와 일치하지 않습니다.");
    }
    if (image && image.source === "upload" && !assetIds.has(image.assetId)) {
      throw createError("missing-image-asset", "보관함 항목의 이미지 자산을 찾을 수 없습니다.");
    }
    if (entry.favorite !== undefined && typeof entry.favorite !== "boolean") {
      throw createError("invalid-vault-entry", "즐겨찾기 설정은 true 또는 false여야 합니다.");
    }
    return {
      id: entry.id,
      sourceId,
      kind: entry.kind,
      name: entry.name.trim(),
      code: optionalText(entry.code, "코드", 120),
      description: optionalText(entry.description, "설명", 2000),
      url,
      image,
      savedAt: normalizeTimestamp(entry.savedAt, new Date().toISOString()),
      note: optionalText(entry.note, "개인 메모", 2000),
      tags: normalizeVaultTags(entry.tags),
      favorite: entry.favorite === true
    };
  }

  function normalizeVault(value, assets) {
    if (
      !value ||
      typeof value !== "object" ||
      value.schemaVersion !== VAULT_SCHEMA_VERSION ||
      !Array.isArray(value.entries)
    ) {
      throw createError("invalid-vault", "보관함 데이터 형식이 올바르지 않습니다.");
    }
    const assetIds = new Set(assets.assets.map((asset) => asset.id));
    const entries = value.entries.map((entry) => normalizeVaultEntry(entry, assetIds));
    const ids = new Set();
    const identityKeys = new Set();
    for (const entry of entries) {
      const identityKey = getVaultIdentityKey(entry);
      if (ids.has(entry.id)) {
        throw createError("invalid-vault", "보관함 항목 ID가 중복됩니다.");
      }
      if (identityKeys.has(identityKey)) {
        throw createError("duplicate-vault-entry", "이미 보관함에 저장된 항목입니다.");
      }
      ids.add(entry.id);
      identityKeys.add(identityKey);
    }
    const vault = { schemaVersion: VAULT_SCHEMA_VERSION, entries };
    assertManagedSize(vault, "개인 정보 보관함");
    return vault;
  }

  function createVaultId() {
    const randomPart = typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return `vault:${randomPart}`;
  }

  function getReferencedImageAssetIds(items, vaultEntries = []) {
    return new Set(
      [
        ...items.flatMap((item) => [
          item.image?.source === "upload" ? item.image.assetId : null,
          item.legacy?.imageAssetId
        ]),
        ...vaultEntries.map((entry) => (
          entry.image?.source === "upload" ? entry.image.assetId : null
        ))
      ].filter(Boolean)
    );
  }

  function assertCombinedDataSize(state, assets, vault) {
    assertManagedSize(
      { schemaVersion: SCHEMA_VERSION, state, assets, vault },
      "CODE LENS 전체 데이터"
    );
  }

  function normalizeLegacyV1(value) {
    if (
      !value ||
      typeof value !== "object" ||
      value.schemaVersion !== LEGACY_SCHEMA_VERSION ||
      !Array.isArray(value.userProducts) ||
      !Array.isArray(value.userGames)
    ) {
      throw createError("invalid-v1-state", "기존 데이터 형식이 올바르지 않습니다.");
    }
    const ids = new Set();
    const records = [
      ...value.userProducts.map((record) => ({ record, kind: "product" })),
      ...value.userGames.map((record) => ({ record, kind: "game" }))
    ];
    for (const { record, kind } of records) {
      if (
        !record ||
        typeof record !== "object" ||
        record.origin !== "user" ||
        record.type !== kind ||
        typeof record.id !== "string" ||
        !record.id.startsWith(`user:${kind}:`) ||
        typeof record.name !== "string" ||
        !record.name.trim()
      ) {
        throw createError("invalid-v1-state", "기존 항목 형식이 올바르지 않습니다.");
      }
      if (ids.has(record.id)) {
        throw createError("invalid-v1-state", "기존 항목 ID가 중복됩니다.");
      }
      ids.add(record.id);
      if (record.imageDataUrl !== undefined && record.imageDataUrl !== null && record.imageDataUrl !== "") {
        parseImageDataUrl(record.imageDataUrl);
      }
      if (record.imagePath !== undefined && record.imagePath !== null && record.imagePath !== "") {
        validateExtensionImagePath(record.imagePath);
      }
    }
    return {
      schemaVersion: LEGACY_SCHEMA_VERSION,
      settings: normalizeSettings(value.settings),
      userProducts: value.userProducts,
      userGames: value.userGames
    };
  }

  function firstIdentifier(record) {
    if (!Array.isArray(record.identifiers)) {
      return null;
    }
    for (const identifier of record.identifiers) {
      const value = typeof identifier === "string"
        ? identifier
        : identifier && identifier.value;
      if (typeof value === "string" && value.trim()) {
        return value.trim();
      }
    }
    return null;
  }

  function legacyCodeCandidates(record) {
    const candidates = [];
    for (const value of [
      record.modelCode,
      record.sku,
      ...(Array.isArray(record.identifiers)
        ? record.identifiers.map((identifier) => (
          typeof identifier === "string" ? identifier : identifier && identifier.value
        ))
        : [])
    ]) {
      if (typeof value === "string" && value.trim() && !candidates.includes(value.trim())) {
        candidates.push(value.trim());
      }
    }
    return candidates;
  }

  async function migrateLegacyRecord(record, kind) {
    const candidates = legacyCodeCandidates(record);
    const representativeCode = candidates[0] || null;
    let image = null;
    let imageAssetId = null;
    let asset = null;
    if (typeof record.imageDataUrl === "string" && record.imageDataUrl) {
      asset = createImageAsset(record.imageDataUrl);
      imageAssetId = await hashImageDataUrl(record.imageDataUrl);
      image = { source: "upload", assetId: imageAssetId };
    } else if (typeof record.imagePath === "string" && record.imagePath) {
      image = { source: "extension", value: record.imagePath };
    } else if (typeof record.imageBlobId === "string" && record.imageBlobId) {
      image = { source: "legacy-reference", value: record.imageBlobId };
    }
    const raw = normalizeLegacyRaw(record);
    const now = new Date().toISOString();
    return {
      item: {
        id: record.id,
        kind,
        origin: "user",
        name: record.name.trim(),
        code: representativeCode,
        description: optionalText(record.description, "설명", 2000),
        url: validateHttpUrl(record.officialUrl, "관련"),
        image,
        aliases: stringList(record.aliases, "별칭", 20, 120),
        createdAt: null,
        updatedAt: normalizeTimestamp(record.dataUpdatedAt, null),
        legacy: {
          schemaVersion: LEGACY_SCHEMA_VERSION,
          source: kind === "product"
            ? "userProducts"
            : kind === "game"
              ? "userGames"
              : "items",
          raw,
          codeCandidates: candidates,
          imageAssetId
        }
      },
      asset: asset
        ? {
          id: imageAssetId,
          ...asset
        }
        : null
    };
  }

  async function createFingerprint(value) {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return `sha256:${Array.from(new Uint8Array(digest), (byte) => (
      byte.toString(16).padStart(2, "0")
    )).join("")}`;
  }

  function createMigrationId() {
    return typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  async function acquireMigrationLock() {
    const owner = createMigrationId();
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const stored = await storageGet([MIGRATION_LOCK_STORAGE_KEY]);
      const current = stored[MIGRATION_LOCK_STORAGE_KEY];
      if (!current || !Number.isFinite(current.expiresAt) || current.expiresAt <= Date.now()) {
        await storageSet({
          [MIGRATION_LOCK_STORAGE_KEY]: {
            owner,
            expiresAt: Date.now() + MIGRATION_LOCK_TTL_MS
          }
        });
        const verified = await storageGet([MIGRATION_LOCK_STORAGE_KEY]);
        if (verified[MIGRATION_LOCK_STORAGE_KEY]?.owner === owner) {
          return owner;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw createError("migration-lock", "마이그레이션 잠금을 획득하지 못했습니다.");
  }

  async function releaseMigrationLock(owner) {
    try {
      const stored = await storageGet([MIGRATION_LOCK_STORAGE_KEY]);
      if (stored[MIGRATION_LOCK_STORAGE_KEY]?.owner === owner) {
        await storageRemove([MIGRATION_LOCK_STORAGE_KEY]);
      }
    } catch {
      // A stale lock expires by TTL; releasing must not mask a completed migration.
    }
  }

  function migrationRecord(status, sourceFingerprint, counts, extra = {}) {
    return {
      schemaVersion: 1,
      status,
      sourceKey: LEGACY_STORAGE_KEY,
      sourceSchemaVersion: LEGACY_SCHEMA_VERSION,
      sourceFingerprint,
      updatedAt: new Date().toISOString(),
      counts,
      ...extra
    };
  }

  async function validateStoredState(rawState, rawAssets) {
    const assets = await validateStoredAssets(rawAssets);
    return normalizeV2State(rawState, assets);
  }

  async function readV2Data() {
    const stored = await storageGet([
      STORAGE_KEY,
      MIGRATION_STORAGE_KEY,
      STAGING_STORAGE_KEY,
      IMAGE_ASSETS_STORAGE_KEY,
      LEGACY_STORAGE_KEY
    ]);
    return {
      state: stored[STORAGE_KEY],
      migration: stored[MIGRATION_STORAGE_KEY],
      staging: stored[STAGING_STORAGE_KEY],
      assets: stored[IMAGE_ASSETS_STORAGE_KEY],
      legacy: stored[LEGACY_STORAGE_KEY]
    };
  }

  async function buildMigration(legacyValue) {
    const legacy = normalizeLegacyV1(legacyValue);
    const sourceFingerprint = await createFingerprint(legacy);
    const migrated = await Promise.all([
      ...legacy.userProducts.map((record) => migrateLegacyRecord(record, "product")),
      ...legacy.userGames.map((record) => migrateLegacyRecord(record, "game"))
    ]);
    const items = migrated.map((entry) => entry.item);
    const assetMap = new Map();
    for (const entry of migrated) {
      if (entry.asset) {
        assetMap.set(entry.asset.id, entry.asset);
      }
    }
    const state = normalizeV2State({
      schemaVersion: SCHEMA_VERSION,
      settings: legacy.settings,
      items
    }, { schemaVersion: 1, assets: [...assetMap.values()] });
    const assets = await validateStoredAssets({
      schemaVersion: 1,
      assets: [...assetMap.values()]
    });
    const counts = {
      userProducts: legacy.userProducts.length,
      userGames: legacy.userGames.length,
      items: items.length
    };
    return {
      sourceFingerprint,
      state,
      assets,
      counts,
      staging: {
        schemaVersion: 1,
        sourceFingerprint,
        state,
        createdAt: new Date().toISOString()
      }
    };
  }

  async function writeAssets(assets) {
    assertManagedSize(assets, "이미지 자산 저장소");
    await storageSet({ [IMAGE_ASSETS_STORAGE_KEY]: assets });
  }

  async function writeV2State(state) {
    assertManagedSize(state, "통합 데이터");
    await storageSet({ [STORAGE_KEY]: state });
  }

  async function writeVault(vault) {
    assertManagedSize(vault, "개인 정보 보관함");
    await storageSet({ [VAULT_STORAGE_KEY]: vault });
  }

  async function readValidatedVaultData(assets) {
    const stored = await storageGet([VAULT_STORAGE_KEY]);
    const raw = stored[VAULT_STORAGE_KEY];
    return {
      exists: raw !== undefined,
      raw,
      vault: normalizeVault(raw === undefined ? createEmptyVault() : raw, assets)
    };
  }

  async function persistVaultEntries(nextEntries, removedAssetIds = []) {
    const before = await readValidatedV2();
    const beforeVault = await readValidatedVaultData(before.assets);
    const vault = normalizeVault({
      schemaVersion: VAULT_SCHEMA_VERSION,
      entries: nextEntries
    }, before.assets);
    const referenced = getReferencedImageAssetIds(before.state.items, vault.entries);
    const removable = removedAssetIds.filter((id) => !referenced.has(id));
    const assets = removable.length === 0
      ? before.assets
      : {
        schemaVersion: 1,
        assets: before.assets.assets.filter((asset) => !removable.includes(asset.id))
      };
    const state = normalizeV2State(before.state, assets);
    assertCombinedDataSize(state, assets, vault);
    let assetsWritten = false;
    try {
      if (removable.length > 0) {
        await writeAssets(assets);
        assetsWritten = true;
      }
      await writeVault(vault);
      const storedAssetsRaw = (await storageGet([IMAGE_ASSETS_STORAGE_KEY]))[
        IMAGE_ASSETS_STORAGE_KEY
      ];
      const storedAssets = await validateStoredAssets(storedAssetsRaw);
      const storedStateRaw = (await storageGet([STORAGE_KEY]))[STORAGE_KEY];
      const storedState = storedStateRaw === undefined
        ? createEmptyState()
        : await validateStoredState(storedStateRaw, storedAssets);
      const storedVault = normalizeVault(
        (await storageGet([VAULT_STORAGE_KEY]))[VAULT_STORAGE_KEY],
        storedAssets
      );
      assertCombinedDataSize(storedState, storedAssets, storedVault);
    } catch (error) {
      try {
        if (assetsWritten) {
          await writeAssets(before.assets);
        }
        if (beforeVault.exists) {
          await storageSet({ [VAULT_STORAGE_KEY]: beforeVault.raw });
        } else {
          await storageRemove([VAULT_STORAGE_KEY]);
        }
      } catch {
        // Preserve the original failure; a later validated read reports rollback failure.
      }
      throw error;
    }
    return vault;
  }

  async function mergeVaultReferencedAssets(backupAssets, currentAssets, vault) {
    const combined = new Map(backupAssets.assets.map((asset) => [asset.id, asset]));
    const requiredIds = new Set(
      vault.entries
        .map((entry) => entry.image?.source === "upload" ? entry.image.assetId : null)
        .filter(Boolean)
    );
    for (const id of requiredIds) {
      if (!combined.has(id)) {
        const existing = currentAssets.assets.find((asset) => asset.id === id);
        if (!existing) {
          throw createError("missing-image-asset", "보관함 이미지 자산을 복원할 수 없습니다.");
        }
        combined.set(id, existing);
      }
    }
    return validateStoredAssets({
      schemaVersion: 1,
      assets: [...combined.values()]
    });
  }

  async function migrateFromLegacy() {
    const EXTERNAL_MIGRATION_SOURCES = ["backup", "reset", "v1-backup", "v2-backup"];
    const countsForItems = (items) => ({
      userProducts: items.filter((item) => item.kind === "product").length,
      userGames: items.filter((item) => item.kind === "game").length,
      items: items.length
    });
    const isExternalMigration = (record) => EXTERNAL_MIGRATION_SOURCES.includes(record?.source);
    const completeRecordFor = (state, sourceFingerprint, extra = {}) => migrationRecord(
      "complete",
      sourceFingerprint,
      countsForItems(state.items),
      {
        completedAt: new Date().toISOString(),
        ...extra
      }
    );

    const initial = await readV2Data();
    if (initial.state && initial.migration?.status === "complete") {
      const verifiedState = await validateStoredState(initial.state, initial.assets);
      if (
        !isExternalMigration(initial.migration) &&
        initial.migration.sourceFingerprint &&
        initial.legacy
      ) {
        const currentFingerprint = await createFingerprint(normalizeLegacyV1(initial.legacy));
        if (currentFingerprint !== initial.migration.sourceFingerprint) {
          throw createError("fingerprint-mismatch", "기존 데이터가 마이그레이션 이후 변경되었습니다.");
        }
      }
      return verifiedState;
    }

    const owner = await acquireMigrationLock();
    try {
      let data = await readV2Data();

      if (data.state) {
        let verifiedState = null;
        try {
          verifiedState = await validateStoredState(data.state, data.assets);
        } catch (error) {
          if (data.migration?.status === "complete") {
            throw error;
          }
          await storageRemove([STORAGE_KEY]);
          data = await readV2Data();
        }

        if (verifiedState) {
          const expectedFingerprint = data.migration?.sourceFingerprint ||
            data.staging?.sourceFingerprint ||
            null;
          let fingerprintMismatch = false;
          if (
            !isExternalMigration(data.migration) &&
            expectedFingerprint &&
            data.legacy
          ) {
            const currentFingerprint = await createFingerprint(normalizeLegacyV1(data.legacy));
            fingerprintMismatch = currentFingerprint !== expectedFingerprint;
          }

          if (fingerprintMismatch) {
            if (data.migration?.status === "complete") {
              throw createError("fingerprint-mismatch", "기존 데이터가 마이그레이션 이후 변경되었습니다.");
            }
            await storageRemove([STORAGE_KEY]);
            data = await readV2Data();
          } else {
            if (data.migration?.status !== "complete") {
              const record = completeRecordFor(verifiedState, expectedFingerprint);
              await storageSet({ [MIGRATION_STORAGE_KEY]: record });
            }
            return verifiedState;
          }
        }
      }

      let legacy = null;
      let legacyFingerprint = null;
      let legacyError = null;
      if (data.legacy) {
        try {
          legacy = normalizeLegacyV1(data.legacy);
          legacyFingerprint = await createFingerprint(legacy);
        } catch (error) {
          legacyError = error;
        }
      }

      const writeAndVerifyStaging = async (candidate) => {
        await storageSet({ [STAGING_STORAGE_KEY]: candidate.staging });
        const staged = await storageGet([STAGING_STORAGE_KEY]);
        await validateStoredState(staged[STAGING_STORAGE_KEY].state, candidate.assets);
        return candidate;
      };

      let migration = null;
      const canUseStaging = data.staging &&
        data.staging.schemaVersion === 1 &&
        data.staging.state;
      if (canUseStaging) {
        const stagingFingerprint = data.staging.sourceFingerprint || null;
        const fingerprintMatches = !legacy || stagingFingerprint === legacyFingerprint;
        if (fingerprintMatches) {
          try {
            const stagedAssets = await validateStoredAssets(data.assets || createEmptyAssets());
            const stagedState = await validateStoredState(data.staging.state, stagedAssets);
            migration = {
              sourceFingerprint: stagingFingerprint,
              state: stagedState,
              assets: stagedAssets,
              counts: countsForItems(stagedState.items),
              staging: data.staging
            };
          } catch (error) {
            if (!legacy) {
              throw error;
            }
            migration = await writeAndVerifyStaging(await buildMigration(legacy));
          }
        } else {
          migration = await writeAndVerifyStaging(await buildMigration(legacy));
        }
      } else if (legacy) {
        migration = await writeAndVerifyStaging(await buildMigration(legacy));
      } else if (legacyError) {
        throw legacyError;
      } else {
        return createEmptyState();
      }

      if (legacy && migration.sourceFingerprint !== legacyFingerprint) {
        throw createError("fingerprint-mismatch", "마이그레이션 중 원본 데이터가 변경되었습니다.");
      }

      await writeAssets(migration.assets);
      await validateStoredAssets((await storageGet([IMAGE_ASSETS_STORAGE_KEY]))[IMAGE_ASSETS_STORAGE_KEY]);
      await writeV2State(migration.state);
      const storedState = await validateStoredState(
        (await storageGet([STORAGE_KEY]))[STORAGE_KEY],
        (await storageGet([IMAGE_ASSETS_STORAGE_KEY]))[IMAGE_ASSETS_STORAGE_KEY]
      );
      const record = migrationRecord("complete", migration.sourceFingerprint, migration.counts, {
        completedAt: new Date().toISOString()
      });
      await storageSet({ [MIGRATION_STORAGE_KEY]: record });
      await storageGet([MIGRATION_STORAGE_KEY]);
      return storedState;
    } finally {
      await releaseMigrationLock(owner);
    }
  }

  let inContextMigration = Promise.resolve();

  async function ensureV2Ready() {
    inContextMigration = inContextMigration.then(migrateFromLegacy, migrateFromLegacy);
    return inContextMigration;
  }

  function itemNameValues(item) {
    return [
      item && item.name,
      ...(Array.isArray(item && item.aliases) ? item.aliases : [])
    ].filter((value) => typeof value === "string" && value.trim());
  }

  function itemCodeValues(item) {
    if (!item || typeof item !== "object") {
      return [];
    }
    const values = [item.code, item.modelCode, item.sku];
    const addIdentifiers = (identifiers) => {
      if (!Array.isArray(identifiers)) {
        return;
      }
      for (const identifier of identifiers) {
        values.push(
          typeof identifier === "string"
            ? identifier
            : identifier && identifier.value
        );
      }
    };
    addIdentifiers(item.identifiers);
    if (Array.isArray(item.legacy?.codeCandidates)) {
      values.push(...item.legacy.codeCandidates);
    }
    if (item.legacy?.raw) {
      values.push(item.legacy.raw.modelCode, item.legacy.raw.sku);
      addIdentifiers(item.legacy.raw.identifiers);
    }
    return values.filter((value) => typeof value === "string" && value.trim());
  }

  function duplicateWarnings(items) {
    const names = new Map();
    const codes = new Map();
    const warnings = [];
    const seenWarningKeys = new Set();
    const recordWarning = (type, itemId, existingItemId) => {
      const key = `${type}:${itemId}:${existingItemId}`;
      if (!seenWarningKeys.has(key)) {
        seenWarningKeys.add(key);
        warnings.push({ type, itemId, existingItemId });
      }
    };

    for (const item of Array.isArray(items) ? items : []) {
      if (!item || typeof item.id !== "string" || !item.id) {
        continue;
      }
      for (const value of new Set(itemNameValues(item).map(normalizeName).filter(Boolean))) {
        const existing = names.get(value);
        if (existing && existing !== item.id) {
          recordWarning("name", item.id, existing);
        } else if (!existing) {
          names.set(value, item.id);
        }
      }
      for (const value of new Set(itemCodeValues(item).map(normalizeCode).filter(Boolean))) {
        const existing = codes.get(value);
        if (existing && existing !== item.id) {
          recordWarning("code", item.id, existing);
        } else if (!existing) {
          codes.set(value, item.id);
        }
      }
    }
    return warnings;
  }

  function projectLegacyItem(item, assets) {
    const raw = item.legacy?.raw || {};
    const asset = item.image?.source === "upload"
      ? assets.assets.find((candidate) => candidate.id === item.image.assetId)
      : null;
    const result = {
      ...raw,
      id: item.id,
      type: item.kind,
      origin: item.origin,
      name: item.name,
      aliases: [...item.aliases],
      description: item.description,
      imagePath: item.image?.source === "extension" ? item.image.value : null,
      imageDataUrl: asset ? asset.dataUrl : null,
      imageBlobId: item.image?.source === "legacy-reference"
        ? item.image.value
        : item.legacy?.imageAssetId || null,
      officialUrl: item.url,
      dataUpdatedAt: item.updatedAt,
      source: "user",
      releaseDate: raw.releaseDate || null,
      code: item.code,
      kind: item.kind,
      image: item.image,
      legacy: item.legacy
    };
    if (item.kind === "product") {
      result.modelCode = raw.modelCode || null;
      result.sku = raw.sku || null;
      result.identifiers = Array.isArray(raw.identifiers) ? raw.identifiers : [];
      result.specifications = Array.isArray(raw.specifications) ? raw.specifications : [];
    } else if (item.kind === "game") {
      result.developer = raw.developer || null;
      result.publisher = raw.publisher || null;
      result.genre = Array.isArray(raw.genre) ? raw.genre : [];
      result.platforms = Array.isArray(raw.platforms) ? raw.platforms : [];
    }
    return result;
  }

  async function readValidatedV2() {
    await ensureV2Ready();
    const data = await readV2Data();
    if (!data.state) {
      return {
        state: createEmptyState(),
        assets: createEmptyAssets(),
        migration: data.migration
      };
    }
    const assets = await validateStoredAssets(data.assets);
    const state = await validateStoredState(data.state, assets);
    return { state, assets, migration: data.migration };
  }

  function projectState(state, assets, migration) {
    const legacyItems = state.items.map((item) => projectLegacyItem(item, assets));
    return {
      schemaVersion: SCHEMA_VERSION,
      settings: state.settings,
      items: state.items,
      imageAssets: assets.assets,
      migration,
      userProducts: legacyItems.filter((item) => item.kind === "product"),
      userGames: legacyItems.filter((item) => item.kind === "game")
    };
  }

  async function loadState() {
    const data = await readValidatedV2();
    return projectState(data.state, data.assets, data.migration);
  }

  function createId(kind) {
    const randomPart = typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return `user:${kind}:${randomPart}`;
  }

  function legacyInputToItem(kind, input, existing = null) {
    const suppliedLegacy = input.legacy && typeof input.legacy === "object"
      ? input.legacy
      : null;
    const inputForLegacy = { ...input };
    delete inputForLegacy.kind;
    delete inputForLegacy.code;
    delete inputForLegacy.image;
    delete inputForLegacy.legacy;
    delete inputForLegacy.createdAt;
    delete inputForLegacy.updatedAt;
    const raw = {
      ...(suppliedLegacy && suppliedLegacy.raw ? suppliedLegacy.raw : {}),
      ...inputForLegacy,
      id: input.id || existing?.id,
      type: kind,
      origin: "user",
      name: input.name,
      aliases: input.aliases || [],
      description: input.description || null,
      imagePath: input.imagePath || null,
      imageDataUrl: undefined,
      imageBlobId: null,
      officialUrl: input.officialUrl || null,
      dataUpdatedAt: existing?.updatedAt || null,
      source: "user",
      releaseDate: input.releaseDate || null
    };
    if (kind === "product") {
      raw.brand = input.brand || null;
      raw.modelCode = input.modelCode || null;
      raw.sku = input.sku || null;
      raw.identifiers = input.identifiers || [];
      raw.specifications = input.specifications || [];
    } else {
      raw.developer = input.developer || null;
      raw.publisher = input.publisher || null;
      raw.genre = input.genre || [];
      raw.platforms = input.platforms || [];
    }
    const candidates = [
      ...legacyCodeCandidates(raw),
      ...(suppliedLegacy && Array.isArray(suppliedLegacy.codeCandidates)
        ? suppliedLegacy.codeCandidates
          .filter((value) => typeof value === "string" && value.trim())
          .map((value) => value.trim())
        : [])
    ].filter((value, index, values) => values.indexOf(value) === index);
    const now = new Date().toISOString();
    let image = null;
    if (typeof input.imageDataUrl === "string" && input.imageDataUrl) {
      image = { source: "upload", assetId: null };
    } else if (typeof input.imagePath === "string" && input.imagePath) {
      image = { source: "extension", value: input.imagePath };
    } else if (input.image && typeof input.image === "object") {
      image = input.image;
    }
    return {
      item: {
        id: existing?.id || input.id || createId(kind),
        kind,
        origin: "user",
        name: input.name,
        code: candidates[0] || input.code || null,
        description: input.description || null,
        url: input.url || input.officialUrl || null,
        image,
        aliases: input.aliases || [],
        createdAt: existing?.createdAt || now,
        updatedAt: now,
        legacy: {
          schemaVersion: LEGACY_SCHEMA_VERSION,
          source: suppliedLegacy?.source || (
            kind === "product"
              ? "userProducts"
              : kind === "game"
                ? "userGames"
                : "items"
          ),
          raw,
          codeCandidates: candidates,
          imageAssetId: suppliedLegacy?.imageAssetId || null
        }
      },
      uploadedImage: typeof input.imageDataUrl === "string" && input.imageDataUrl
        ? input.imageDataUrl
        : null
    };
  }

  async function persistItemChange(nextItems, nextAssets, removedAssetIds = []) {
    const before = await readValidatedV2();
    const vaultData = await readValidatedVaultData(before.assets);
    const state = normalizeV2State({
      schemaVersion: SCHEMA_VERSION,
      settings: before.state.settings,
      items: nextItems
    }, nextAssets);
    assertCombinedDataSize(state, nextAssets, vaultData.vault);
    try {
      await writeAssets(nextAssets);
      await writeV2State(state);
      await validateStoredState(
        (await storageGet([STORAGE_KEY]))[STORAGE_KEY],
        (await storageGet([IMAGE_ASSETS_STORAGE_KEY]))[IMAGE_ASSETS_STORAGE_KEY]
      );
    } catch (error) {
      try {
        await writeAssets(before.assets);
        await writeV2State(before.state);
      } catch {
        // Preserve the original failure; the next validated read surfaces any partial state.
      }
      throw error;
    }
    const referenced = getReferencedImageAssetIds(state.items, vaultData.vault.entries);
    const removable = removedAssetIds.filter((id) => !referenced.has(id));
    if (removable.length > 0) {
      const cleanedAssets = {
        schemaVersion: 1,
        assets: nextAssets.assets.filter((asset) => !removable.includes(asset.id))
      };
      await writeAssets(cleanedAssets);
    }
    return state;
  }

  async function createItem(input) {
    const kind = input.kind;
    if (!ITEM_KINDS.includes(kind)) {
      throw createError("invalid-item", "항목 종류가 올바르지 않습니다.");
    }
    const data = await readValidatedV2();
    const prepared = legacyInputToItem(kind, {
      ...input,
      id: input.id || createId(kind)
    });
    let item = normalizeLegacyItem({
      ...prepared.item,
      image: prepared.uploadedImage ? null : prepared.item.image
    });
    let assets = data.assets;
    if (prepared.uploadedImage) {
      const asset = createImageAsset(prepared.uploadedImage, input.originalImageName);
      const assetId = await hashImageDataUrl(prepared.uploadedImage);
      item.image = { source: "upload", assetId };
      item.legacy.imageAssetId = assetId;
      if (!assets.assets.some((candidate) => candidate.id === assetId)) {
        assets = {
          schemaVersion: 1,
          assets: [...assets.assets, { id: assetId, ...asset }]
        };
      }
    }
    const nextItems = [...data.state.items, item];
    await persistItemChange(nextItems, assets);
    return item;
  }

  async function updateItem(id, input) {
    const data = await readValidatedV2();
    const existing = data.state.items.find((item) => item.id === id);
    if (!existing) {
      throw createError("item-not-found", "수정할 항목을 찾을 수 없습니다.");
    }
    const kind = existing.kind;
    const prepared = legacyInputToItem(kind, input, existing);
    let item = normalizeLegacyItem({
      ...prepared.item,
      image: prepared.uploadedImage ? null : prepared.item.image
    });
    let assets = data.assets;
    const previousAssetIds = [
      existing.image?.source === "upload" ? existing.image.assetId : null,
      existing.legacy?.imageAssetId
    ].filter(Boolean);
    if (prepared.uploadedImage) {
      const asset = createImageAsset(prepared.uploadedImage, input.originalImageName);
      const assetId = await hashImageDataUrl(prepared.uploadedImage);
      item.image = { source: "upload", assetId };
      item.legacy.imageAssetId = assetId;
      if (!assets.assets.some((candidate) => candidate.id === assetId)) {
        assets = {
          schemaVersion: 1,
          assets: [...assets.assets, { id: assetId, ...asset }]
        };
      }
    } else if (!item.image && existing.image) {
      item.image = null;
      item.legacy.imageAssetId = null;
    }
    const nextItems = data.state.items.map((candidate) => (
      candidate.id === id ? item : candidate
    ));
    await persistItemChange(nextItems, assets, previousAssetIds);
    return item;
  }

  async function deleteItem(id) {
    const data = await readValidatedV2();
    const existing = data.state.items.find((item) => item.id === id);
    if (!existing) {
      throw createError("item-not-found", "삭제할 항목을 찾을 수 없습니다.");
    }
    const removedAssetIds = [
      existing.image?.source === "upload" ? existing.image.assetId : null,
      existing.legacy?.imageAssetId
    ].filter(Boolean);
    await persistItemChange(
      data.state.items.filter((item) => item.id !== id),
      data.assets,
      removedAssetIds
    );
  }

  async function listItems(filters = {}) {
    const data = await readValidatedV2();
    const nameQuery = normalizeName(filters.query || filters.name);
    const codeQuery = normalizeCode(filters.code || filters.query);
    return data.state.items.filter((item) => {
      if (filters.kind && item.kind !== filters.kind) {
        return false;
      }
      const nameSearchable = itemNameValues(item).join(" ");
      const codeSearchable = itemCodeValues(item).join(" ");
      if (filters.query || filters.name) {
        const matchesName = !nameQuery || normalizeName(nameSearchable).includes(nameQuery);
        const matchesCode = Boolean(filters.query && codeQuery) &&
          normalizeCode(codeSearchable).includes(codeQuery);
        if (!matchesName && !matchesCode) {
          return false;
        }
      }
      if (filters.code && !normalizeCode(codeSearchable).includes(codeQuery)) {
        return false;
      }
      return true;
    });
  }

  async function getItem(id) {
    const data = await readValidatedV2();
    return data.state.items.find((item) => item.id === id) || null;
  }

  async function loadVault() {
    const data = await readValidatedV2();
    const vaultData = await readValidatedVaultData(data.assets);
    assertCombinedDataSize(data.state, data.assets, vaultData.vault);
    return vaultData.vault;
  }

  async function listVaultItems(filters = {}) {
    const vault = await loadVault();
    const query = normalizeName(filters.query);
    const tag = normalizeName(filters.tag);
    return vault.entries.filter((entry) => {
      if (filters.kind && entry.kind !== filters.kind) {
        return false;
      }
      if (
        typeof filters.favorite === "boolean" &&
        entry.favorite !== filters.favorite
      ) {
        return false;
      }
      if (
        tag &&
        !entry.tags.some((entryTag) => normalizeName(entryTag) === tag)
      ) {
        return false;
      }
      if (query) {
        const searchable = normalizeName([
          entry.name,
          entry.code,
          entry.description,
          entry.url,
          entry.note,
          ...entry.tags
        ].filter(Boolean).join(" "));
        if (!searchable.includes(query)) {
          return false;
        }
      }
      return true;
    });
  }

  async function getVaultItem(id) {
    const vault = await loadVault();
    return vault.entries.find((entry) => entry.id === id) || null;
  }

  async function findVaultItem(identity) {
    if (!identity || typeof identity !== "object" || Array.isArray(identity)) {
      throw createError("invalid-vault-entry", "보관함 조회 조건이 올바르지 않습니다.");
    }
    const identityKey = getVaultIdentityKey(identity);
    const vault = await loadVault();
    return vault.entries.find((entry) => getVaultIdentityKey(entry) === identityKey) || null;
  }

  async function createVaultItem(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw createError("invalid-vault-entry", "보관함 항목 형식이 올바르지 않습니다.");
    }
    const data = await readValidatedV2();
    const vaultData = await readValidatedVaultData(data.assets);
    const assetIds = new Set(data.assets.assets.map((asset) => asset.id));
    const candidate = normalizeVaultEntry({
      ...input,
      id: createVaultId()
    }, assetIds);
    const identityKey = getVaultIdentityKey(candidate);
    const existing = vaultData.vault.entries.find((entry) => (
      getVaultIdentityKey(entry) === identityKey
    ));
    if (existing) {
      return { item: existing, created: false };
    }
    const entries = [...vaultData.vault.entries, candidate];
    const nextVault = await persistVaultEntries(entries);
    assertCombinedDataSize(data.state, data.assets, nextVault);
    return {
      item: nextVault.entries.find((entry) => entry.id === candidate.id),
      created: true
    };
  }

  async function updateVaultItem(id, patch) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw createError("invalid-vault-entry", "보관함 수정 내용이 올바르지 않습니다.");
    }
    const allowedKeys = new Set(["note", "tags", "favorite"]);
    if (Object.keys(patch).some((key) => !allowedKeys.has(key))) {
      throw createError("invalid-vault-entry", "보관함에서는 메모·태그·즐겨찾기만 수정할 수 있습니다.");
    }
    const data = await readValidatedV2();
    const vaultData = await readValidatedVaultData(data.assets);
    const existing = vaultData.vault.entries.find((entry) => entry.id === id);
    if (!existing) {
      throw createError("vault-item-not-found", "수정할 보관함 항목을 찾을 수 없습니다.");
    }
    const assetIds = new Set(data.assets.assets.map((asset) => asset.id));
    const updated = normalizeVaultEntry({ ...existing, ...patch }, assetIds);
    const identityKey = getVaultIdentityKey(updated);
    if (vaultData.vault.entries.some((entry) => (
      entry.id !== id && getVaultIdentityKey(entry) === identityKey
    ))) {
      throw createError("duplicate-vault-entry", "이미 보관함에 저장된 항목입니다.");
    }
    const nextVault = await persistVaultEntries(
      vaultData.vault.entries.map((entry) => entry.id === id ? updated : entry)
    );
    assertCombinedDataSize(data.state, data.assets, nextVault);
    return nextVault.entries.find((entry) => entry.id === id);
  }

  async function deleteVaultItem(id) {
    const data = await readValidatedV2();
    const vaultData = await readValidatedVaultData(data.assets);
    const existing = vaultData.vault.entries.find((entry) => entry.id === id);
    if (!existing) {
      throw createError("vault-item-not-found", "삭제할 보관함 항목을 찾을 수 없습니다.");
    }
    const removedAssetIds = existing.image?.source === "upload"
      ? [existing.image.assetId]
      : [];
    await persistVaultEntries(
      vaultData.vault.entries.filter((entry) => entry.id !== id),
      removedAssetIds
    );
  }

  async function saveUserRecord(kind, input, builtinRecords = []) {
    if (!ITEM_KINDS.includes(kind)) {
      throw createError("invalid-kind", "지원하지 않는 데이터 유형입니다.");
    }
    const existing = input.id
      ? await getItem(input.id)
      : null;
    if (input.id && !existing) {
      throw createError("item-not-found", "수정할 사용자 데이터를 찾을 수 없습니다.");
    }
    const item = existing
      ? await updateItem(existing.id, { ...input, kind })
      : await createItem({ ...input, kind });
    const data = await readValidatedV2();
    return projectLegacyItem(item, data.assets);
  }

  async function deleteUserRecord(kind, id) {
    const item = await getItem(id);
    if (!item || item.kind !== kind || !id.startsWith(`user:${kind}:`)) {
      throw createError("invalid-delete", "내장 데이터는 삭제할 수 없습니다.");
    }
    await deleteItem(id);
  }

  async function updateSettings(patch) {
    const data = await readValidatedV2();
    const state = normalizeV2State({
      ...data.state,
      settings: normalizeSettings({ ...data.state.settings, ...patch })
    }, data.assets);
    await writeV2State(state);
    return state.settings;
  }

  async function exportBackup() {
    const data = await readValidatedV2();
    const vaultData = await readValidatedVaultData(data.assets);
    assertCombinedDataSize(data.state, data.assets, vaultData.vault);
    return JSON.stringify({
      format: "CODE-LENS-BACKUP",
      schemaVersion: BACKUP_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      settings: data.state.settings,
      items: data.state.items,
      imageAssets: data.assets.assets,
      vault: vaultData.vault
    }, null, 2);
  }

  async function importBackup(jsonText) {
    let input;
    try {
      input = JSON.parse(jsonText);
    } catch {
      throw createError("invalid-backup", "백업 파일이 올바른 JSON 형식이 아닙니다.");
    }
    if (!input || input.format !== "CODE-LENS-BACKUP") {
      throw createError("invalid-backup", "지원하지 않거나 손상된 백업 파일입니다.");
    }
    let state;
    let assets;
    if (input.schemaVersion === LEGACY_SCHEMA_VERSION) {
      const legacy = normalizeLegacyV1({
        schemaVersion: LEGACY_SCHEMA_VERSION,
        settings: input.settings,
        userProducts: input.userProducts,
        userGames: input.userGames
      });
      const migrated = await buildMigration(legacy);
      state = migrated.state;
      assets = migrated.assets;
    } else if (
      input.schemaVersion === SCHEMA_VERSION ||
      input.schemaVersion === BACKUP_SCHEMA_VERSION
    ) {
      assets = await validateStoredAssets({
        schemaVersion: 1,
        assets: input.imageAssets
      });
      state = normalizeV2State({
        schemaVersion: SCHEMA_VERSION,
        settings: input.settings,
        items: input.items
      }, assets);
    } else {
      throw createError("invalid-backup", "지원하지 않는 백업 스키마입니다.");
    }

    const existing = await readValidatedV2();
    const beforeVault = await readValidatedVaultData(existing.assets);
    const importsVault = input.schemaVersion === BACKUP_SCHEMA_VERSION;
    const vault = importsVault
      ? normalizeVault(input.vault, assets)
      : beforeVault.vault;
    if (!importsVault) {
      assets = await mergeVaultReferencedAssets(assets, existing.assets, vault);
    }
    state = normalizeV2State({
      schemaVersion: SCHEMA_VERSION,
      settings: state.settings,
      items: state.items
    }, assets);
    assertCombinedDataSize(state, assets, vault);
    const beforeState = existing.state;
    const beforeAssets = existing.assets;
    const beforeMigration = existing.migration;
    let vaultWriteAttempted = false;
    try {
      await writeAssets(assets);
      await writeV2State(state);
      if (importsVault) {
        vaultWriteAttempted = true;
        await writeVault(vault);
      }
      const storedAssets = await validateStoredAssets(
        (await storageGet([IMAGE_ASSETS_STORAGE_KEY]))[IMAGE_ASSETS_STORAGE_KEY]
      );
      const storedState = await validateStoredState(
        (await storageGet([STORAGE_KEY]))[STORAGE_KEY],
        storedAssets
      );
      const storedVault = normalizeVault(
        (await storageGet([VAULT_STORAGE_KEY]))[VAULT_STORAGE_KEY] ??
          (importsVault ? createEmptyVault() : vault),
        storedAssets
      );
      assertCombinedDataSize(storedState, storedAssets, storedVault);
      const record = migrationRecord("complete", null, {
        userProducts: state.items.filter((item) => item.kind === "product").length,
        userGames: state.items.filter((item) => item.kind === "game").length,
        items: state.items.length
      }, {
        sourceKey: null,
        sourceSchemaVersion: input.schemaVersion,
        source: "backup",
        completedAt: new Date().toISOString()
      });
      await storageSet({ [MIGRATION_STORAGE_KEY]: record });
      return projectState(state, assets, record);
    } catch (error) {
      try {
        await writeAssets(beforeAssets);
        await writeV2State(beforeState);
        if (vaultWriteAttempted) {
          if (beforeVault.exists) {
            await storageSet({ [VAULT_STORAGE_KEY]: beforeVault.raw });
          } else {
            await storageRemove([VAULT_STORAGE_KEY]);
          }
        }
        if (beforeMigration === undefined) {
          await storageRemove([MIGRATION_STORAGE_KEY]);
        } else {
          await storageSet({ [MIGRATION_STORAGE_KEY]: beforeMigration });
        }
      } catch {
        // Preserve the original import failure.
      }
      throw error;
    }
  }

  async function reset() {
    await storageRemove([
      STORAGE_KEY,
      MIGRATION_STORAGE_KEY,
      STAGING_STORAGE_KEY,
      IMAGE_ASSETS_STORAGE_KEY,
      VAULT_STORAGE_KEY,
      WIKIPEDIA_CACHE_KEY
    ]);
    const state = createEmptyState();
    const assets = createEmptyAssets();
    await writeAssets(assets);
    await writeV2State(state);
    const record = migrationRecord("complete", null, {
      userProducts: 0,
      userGames: 0,
      items: 0
    }, {
      sourceKey: null,
      source: "reset",
      completedAt: new Date().toISOString()
    });
    await storageSet({ [MIGRATION_STORAGE_KEY]: record });
    return state;
  }

  async function deleteLegacyV1() {
    const data = await readV2Data();
    if (data.migration?.status !== "complete") {
      throw createError("legacy-delete-blocked", "마이그레이션이 완료되지 않아 원본을 삭제할 수 없습니다.");
    }
    await storageRemove([LEGACY_STORAGE_KEY]);
  }

  globalThis.CODE_LENS_STORAGE = Object.freeze({
    LEGACY_STORAGE_KEY,
    STORAGE_KEY,
    MIGRATION_STORAGE_KEY,
    STAGING_STORAGE_KEY,
    IMAGE_ASSETS_STORAGE_KEY,
    VAULT_STORAGE_KEY,
    WIKIPEDIA_CACHE_KEY,
    SCHEMA_VERSION,
    VAULT_SCHEMA_VERSION,
    BACKUP_SCHEMA_VERSION,
    DEFAULT_SETTINGS,
    MAX_IMAGE_BYTES,
    normalizeName,
    normalizeCode,
    validateStoredState,
    loadState,
    listItems,
    getItem,
    createItem,
    updateItem,
    deleteItem,
    loadVault,
    listVaultItems,
    getVaultItem,
    findVaultItem,
    createVaultItem,
    updateVaultItem,
    deleteVaultItem,
    findDuplicatePossibilities: duplicateWarnings,
    saveUserRecord,
    deleteUserRecord,
    updateSettings,
    exportBackup,
    importBackup,
    reset,
    deleteLegacyV1
  });
})();
