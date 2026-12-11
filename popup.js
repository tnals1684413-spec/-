(() => {
  const store = globalThis.CODE_LENS_STORAGE;
  const builtinProducts = globalThis.CODE_LENS_PRODUCTS || [];
  const builtinGames = globalThis.CODE_LENS_GAMES || [];
  const builtinRecords = [...builtinProducts, ...builtinGames];
  const elements = {
    status: document.getElementById("status-message"),
    enabled: document.getElementById("enabled-toggle"),
    kindFilter: document.getElementById("kind-filter"),
    search: document.getElementById("search-input"),
    list: document.getElementById("record-list"),
    empty: document.getElementById("empty-message"),
    add: document.getElementById("add-record"),
    editor: document.getElementById("editor"),
    editorTitle: document.getElementById("editor-title"),
    form: document.getElementById("record-form"),
    kindField: document.getElementById("field-kind"),
    codeField: document.getElementById("field-code"),
    urlField: document.getElementById("field-url"),
    imagePreview: document.getElementById("image-preview"),
    imagePath: document.getElementById("field-image-path"),
    imageFile: document.getElementById("field-image-file"),
    clearImage: document.getElementById("clear-image"),
    export: document.getElementById("export-data"),
    import: document.getElementById("import-data"),
    backupFile: document.getElementById("backup-file")
  };
  let state = {
    settings: { ...store.DEFAULT_SETTINGS },
    items: [],
    imageAssets: [],
    userProducts: [],
    userGames: []
  };
  let currentKindFilter = "all";
  let editingRecord = null;
  let editingImageData = null;

  function showMessage(message, isError = false) {
    elements.status.textContent = message;
    elements.status.classList.toggle("is-error", isError);
    elements.status.hidden = false;
  }

  function clearMessage() {
    elements.status.hidden = true;
    elements.status.textContent = "";
    elements.status.classList.remove("is-error");
  }

  const KIND_LABELS = {
    product: "제품",
    game: "게임",
    website: "웹사이트",
    other: "기타"
  };
  const KIND_SYMBOLS = {
    product: "P",
    game: "G",
    website: "W",
    other: "O"
  };

  function mapBuiltinRecord(record) {
    const kind = record.type;
    return {
      ...record,
      kind,
      code: kind === "product" ? (record.modelCode || record.sku || null) : null,
      url: record.officialUrl || null,
      image: record.imagePath
        ? { source: "extension", value: record.imagePath }
        : record.imageBlobId
          ? { source: "legacy-reference", value: record.imageBlobId }
          : null
    };
  }

  function getDisplayRecords() {
    return [
      ...builtinProducts.map(mapBuiltinRecord),
      ...builtinGames.map(mapBuiltinRecord),
      ...(Array.isArray(state.items) ? state.items : [])
    ];
  }

  function setKindFilter(value) {
    currentKindFilter = ["all", "product", "game", "website", "other"].includes(value)
      ? value
      : "all";
    elements.kindFilter.value = currentKindFilter;
    renderRecords();
    closeEditor();
  }

  function identifierValues(record) {
    const raw = record.legacy?.raw || {};
    const identifiers = Array.isArray(record.identifiers) ? record.identifiers : raw.identifiers;
    if (!Array.isArray(identifiers)) {
      return [];
    }
    return identifiers
      .map((identifier) => (typeof identifier === "string" ? identifier : identifier && identifier.value))
      .filter((value) => typeof value === "string" && value);
  }

  function recordNameSearchValues(record) {
    const raw = record.legacy?.raw || {};
    return [
      record.name,
      record.description,
      record.code,
      record.url,
      record.officialUrl,
      record.brand,
      raw.brand,
      record.modelCode,
      raw.modelCode,
      record.sku,
      raw.sku,
      record.developer,
      raw.developer,
      ...(record.aliases || []),
      ...(record.genre || raw.genre || []),
      ...(record.platforms || raw.platforms || []),
      ...identifierValues(record)
    ].filter((value) => typeof value === "string");
  }

  function recordCodeSearchValues(record) {
    const raw = record.legacy?.raw || {};
    return [
      record.code,
      record.modelCode,
      raw.modelCode,
      record.sku,
      raw.sku,
      ...identifierValues(record),
      ...(record.legacy?.codeCandidates || [])
    ].filter((value) => typeof value === "string");
  }

  function matchesSearch(record, nameQuery, codeQuery) {
    if (!nameQuery && !codeQuery) {
      return true;
    }
    const nameHit = Boolean(nameQuery) &&
      store.normalizeName(recordNameSearchValues(record).join(" ")).includes(nameQuery);
    const codeHit = Boolean(codeQuery) &&
      store.normalizeCode(recordCodeSearchValues(record).join(" ")).includes(codeQuery);
    return nameHit || codeHit;
  }

  function validHttpUrl(value) {
    if (typeof value !== "string" || !value.trim()) {
      return null;
    }
    try {
      const url = new URL(value.trim());
      return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
    } catch {
      return null;
    }
  }

  function resolveRecordImage(record) {
    const image = record.image;
    if (!image || typeof image !== "object") {
      return null;
    }
    if (image.source === "upload") {
      const asset = (state.imageAssets || []).find((candidate) => candidate.id === image.assetId);
      return asset && typeof asset.dataUrl === "string" ? asset.dataUrl : null;
    }
    if (image.source === "extension" && typeof image.value === "string" && image.value) {
      return typeof chrome !== "undefined" &&
        chrome.runtime &&
        typeof chrome.runtime.getURL === "function"
        ? chrome.runtime.getURL(image.value)
        : image.value;
    }
    return null;
  }

  function displayCode(record) {
    const raw = record.legacy?.raw || {};
    const value = record.code || record.modelCode || raw.modelCode || record.sku || raw.sku;
    return typeof value === "string" && value.trim() ? value : null;
  }

  function recordSubtitle(record) {
    if (typeof record.description === "string" && record.description.trim()) {
      return record.description.trim();
    }
    const raw = record.legacy?.raw || {};
    if (record.kind === "product") {
      return [record.brand || raw.brand, displayCode(record)].filter(Boolean).join(" · ");
    }
    if (record.kind === "game") {
      return [
        (record.genre || raw.genre || []).join(", "),
        (record.platforms || raw.platforms || []).join(", ")
      ].filter(Boolean).join(" · ");
    }
    const url = validHttpUrl(record.url || record.officialUrl);
    if (url) {
      try {
        return new URL(url).hostname;
      } catch {
        return url;
      }
    }
    return "";
  }

  function appendRecordButton(container, label, title, action, danger = false) {
    const button = document.createElement("button");
    button.className = `icon-button${danger ? " danger" : ""}`;
    button.type = "button";
    button.textContent = label;
    button.setAttribute("aria-label", title);
    button.title = title;
    button.addEventListener("click", action);
    container.append(button);
  }

  function renderRecords() {
    const nameQuery = store.normalizeName(elements.search.value);
    const codeQuery = store.normalizeCode(elements.search.value);
    const records = getDisplayRecords().filter((record) => {
      if (currentKindFilter !== "all" && record.kind !== currentKindFilter) {
        return false;
      }
      return matchesSearch(record, nameQuery, codeQuery);
    });

    elements.list.replaceChildren();
    for (const record of records) {
      const row = document.createElement("article");
      row.className = "record-row";

      const thumb = document.createElement("span");
      thumb.className = "record-thumb";
      const symbol = document.createElement("span");
      symbol.className = "record-symbol";
      symbol.textContent = KIND_SYMBOLS[record.kind] || "•";
      symbol.setAttribute("aria-hidden", "true");
      thumb.append(symbol);
      const imageSource = resolveRecordImage(record);
      if (imageSource) {
        const image = document.createElement("img");
        image.className = "record-image";
        image.src = imageSource;
        image.alt = "";
        image.setAttribute("aria-hidden", "true");
        image.addEventListener("error", () => {
          image.hidden = true;
        });
        thumb.append(image);
      }

      const copy = document.createElement("div");
      copy.className = "record-copy";
      const title = document.createElement("span");
      title.className = "record-title";
      title.textContent = record.name;
      copy.append(title);

      const code = displayCode(record);
      if (code) {
        const codeElement = document.createElement("span");
        codeElement.className = "record-code";
        codeElement.textContent = code;
        copy.append(codeElement);
      }

      const subtitle = document.createElement("span");
      subtitle.className = "record-subtitle";
      subtitle.textContent = recordSubtitle(record);
      copy.append(subtitle);

      const kindBadge = document.createElement("span");
      kindBadge.className = "record-kind-badge";
      kindBadge.textContent = KIND_LABELS[record.kind] || record.kind || "";
      const badge = document.createElement("span");
      badge.className = "record-badge";
      badge.textContent = record.origin === "builtin" ? "내장 데이터" : "내 데이터";
      copy.append(kindBadge, badge);
      row.append(thumb, copy);

      const actions = document.createElement("div");
      actions.className = "record-actions";
      let hasActions = false;

      const url = validHttpUrl(record.url || record.officialUrl);
      if (url) {
        const link = document.createElement("a");
        link.className = "record-open-link";
        link.href = url;
        link.setAttribute("href", url);
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = "열기";
        link.setAttribute("aria-label", `${record.name} 열기`);
        actions.append(link);
        hasActions = true;
      }

      if (record.origin === "user") {
        appendRecordButton(actions, "✎", `${record.name} 수정`, () => openEditor(record));
        hasActions = true;
        appendRecordButton(actions, "×", `${record.name} 삭제`, () => removeRecord(record), true);
        hasActions = true;
      }

      if (hasActions) {
        row.append(actions);
      }
      elements.list.append(row);
    }
    elements.empty.hidden = records.length > 0;
  }

  function updateImagePreview(source) {
    elements.imagePreview.src = source || "";
    elements.imagePreview.hidden = !source;
  }

  function closeEditor() {
    editingRecord = null;
    editingImageData = null;
    elements.form.reset();
    elements.kindField.disabled = false;
    updateImagePreview(null);
    elements.editor.hidden = true;
    elements.clearImage.hidden = true;
  }

  function openEditor(record = null) {
    clearMessage();
    editingRecord = record && record.origin === "user" ? record : null;
    const raw = editingRecord?.legacy?.raw || {};
    const kind = editingRecord
      ? editingRecord.kind
      : ["product", "game", "website", "other"].includes(currentKindFilter)
        ? currentKindFilter
        : "product";
    editingImageData = editingRecord?.image?.source === "upload"
      ? (state.imageAssets || []).find((asset) => asset.id === editingRecord.image.assetId)?.dataUrl || null
      : editingRecord?.imageDataUrl || null;
    const imagePathValue = editingRecord?.image?.source === "extension"
      ? editingRecord.image.value
      : (editingRecord?.imagePath || raw.imagePath || "");

    elements.editorTitle.textContent = editingRecord ? "항목 수정" : "새 항목 등록";
    elements.form.reset();
    elements.editor.hidden = false;
    elements.kindField.value = kind;
    elements.kindField.disabled = Boolean(editingRecord);
    elements.imagePath.placeholder = kind === "product"
      ? "images/products/example.webp"
      : "images/games/example.webp";
    elements.clearImage.hidden = !editingImageData && !imagePathValue;

    if (editingRecord) {
      document.getElementById("field-name").value = editingRecord.name || "";
      elements.codeField.value = displayCode(editingRecord) || "";
      document.getElementById("field-description").value = editingRecord.description || "";
      elements.urlField.value = editingRecord.url || editingRecord.officialUrl || raw.officialUrl || "";
      elements.imagePath.value = imagePathValue;
    }

    updateImagePreview(
      editingImageData ||
      (imagePathValue
        ? resolveRecordImage({ image: { source: "extension", value: imagePathValue } })
        : null)
    );
    elements.editor.scrollIntoView({ block: "nearest", behavior: "smooth" });
    document.getElementById("field-name").focus();
  }

  function readImageFile(file) {
    if (!file) {
      return Promise.resolve(null);
    }
    if (file.size > store.MAX_IMAGE_BYTES) {
      return Promise.reject(new Error("이미지 파일은 256KB 이하여야 합니다."));
    }
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type)) {
      return Promise.reject(new Error("PNG, JPEG, WebP 또는 GIF 이미지를 선택해 주세요."));
    }
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.addEventListener("load", () => resolve(reader.result));
      reader.addEventListener("error", () => reject(new Error("이미지 파일을 읽지 못했습니다.")));
      reader.readAsDataURL(file);
    });
  }

  async function handleSubmit(event) {
    event.preventDefault();
    clearMessage();

    const name = document.getElementById("field-name").value;
    if (!name.trim()) {
      showMessage("이름을 입력해 주세요.", true);
      return;
    }
    const urlValue = elements.urlField.value.trim();
    if (urlValue && !validHttpUrl(urlValue)) {
      showMessage("URL은 http:// 또는 https:// 주소로 입력해 주세요.", true);
      return;
    }

    try {
      const imageFile = elements.imageFile.files[0];
      const uploadedImage = imageFile ? await readImageFile(imageFile) : editingImageData;
      const kind = editingRecord ? editingRecord.kind : elements.kindField.value || "product";
      const codeValue = elements.codeField.value.trim() || null;
      const raw = editingRecord?.legacy?.raw || {};
      const input = {
        kind,
        name,
        code: codeValue,
        aliases: editingRecord ? [...(editingRecord.aliases || [])] : [],
        description: document.getElementById("field-description").value,
        url: urlValue || null,
        officialUrl: urlValue || null,
        imagePath: elements.imagePath.value.trim() || null,
        imageDataUrl: uploadedImage,
        legacy: editingRecord?.legacy || undefined
      };
      if (imageFile) {
        input.originalImageName = imageFile.name || null;
      }
      if (kind === "product") {
        input.brand = raw.brand ?? editingRecord?.brand ?? null;
        input.modelCode = codeValue;
        input.sku = raw.sku ?? editingRecord?.sku ?? null;
        input.identifiers = raw.identifiers ?? editingRecord?.identifiers ?? [];
        input.specifications = raw.specifications ?? editingRecord?.specifications ?? [];
        input.releaseDate = raw.releaseDate ?? editingRecord?.releaseDate ?? null;
        input.category = raw.category ?? editingRecord?.category ?? null;
      } else if (kind === "game") {
        input.developer = raw.developer ?? editingRecord?.developer ?? null;
        input.publisher = raw.publisher ?? editingRecord?.publisher ?? null;
        input.genre = raw.genre ?? editingRecord?.genre ?? [];
        input.platforms = raw.platforms ?? editingRecord?.platforms ?? [];
        input.releaseDate = raw.releaseDate ?? editingRecord?.releaseDate ?? null;
        input.category = raw.category ?? editingRecord?.category ?? null;
      }

      if (editingRecord) {
        await store.updateItem(editingRecord.id, input);
      } else {
        await store.createItem(input);
      }
      state = await store.loadState(builtinRecords);
      closeEditor();
      if (currentKindFilter !== "all" && currentKindFilter !== kind) {
        currentKindFilter = "all";
        elements.kindFilter.value = "all";
      }
      renderRecords();
      showMessage("데이터를 저장했습니다. 미리보기 검색에 바로 반영됩니다.");
    } catch (error) {
      showMessage(error.message || "데이터를 저장하지 못했습니다.", true);
    }
  }

  async function removeRecord(record) {
    if (!window.confirm(`"${record.name}" 데이터를 삭제할까요?`)) {
      return;
    }
    try {
      await store.deleteUserRecord(record.kind || record.type, record.id, builtinRecords);
      state = await store.loadState(builtinRecords);
      renderRecords();
      showMessage("사용자 데이터를 삭제했습니다.");
    } catch (error) {
      showMessage(error.message || "데이터를 삭제하지 못했습니다.", true);
    }
  }

  async function exportData() {
    try {
      const backup = await store.exportBackup();
      const blob = new Blob([backup], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `code-lens-backup-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      showMessage("백업 파일을 내보냈습니다.");
    } catch (error) {
      showMessage(error.message || "백업 파일을 내보내지 못했습니다.", true);
    }
  }

  async function importData(file) {
    if (!window.confirm("백업을 가져오면 현재 CODE LENS 사용자 데이터와 설정을 교체합니다. 계속할까요?")) {
      elements.backupFile.value = "";
      return;
    }
    try {
      await store.importBackup(await file.text(), builtinRecords);
      state = await store.loadState(builtinRecords);
      renderRecords();
      elements.enabled.checked = state.settings.enabled;
      showMessage("백업 데이터를 검증하고 복원했습니다.");
    } catch (error) {
      showMessage(
        `${error.message || "백업을 복원하지 못했습니다."} 기존 데이터는 유지됩니다.`,
        true
      );
    } finally {
      elements.backupFile.value = "";
    }
  }

  async function initialize() {
    try {
      state = await store.loadState(builtinRecords);
      elements.enabled.checked = state.settings.enabled;
      renderRecords();
    } catch (error) {
      showMessage(error.message || "CODE LENS 데이터를 불러오지 못했습니다.", true);
      state = {
        settings: { ...store.DEFAULT_SETTINGS },
        items: [],
        imageAssets: [],
        userProducts: [],
        userGames: []
      };
      renderRecords();
    }
  }

  elements.kindFilter.addEventListener("change", () => {
    setKindFilter(elements.kindFilter.value);
  });
  elements.search.addEventListener("input", renderRecords);
  elements.add.addEventListener("click", () => openEditor());
  document.getElementById("cancel-edit").addEventListener("click", closeEditor);
  document.getElementById("cancel-form").addEventListener("click", closeEditor);
  elements.form.addEventListener("submit", handleSubmit);
  elements.export.addEventListener("click", exportData);
  elements.import.addEventListener("click", () => elements.backupFile.click());
  elements.backupFile.addEventListener("change", () => {
    if (elements.backupFile.files[0]) {
      return importData(elements.backupFile.files[0]);
    }
  });
  elements.imagePreview.addEventListener("error", () => {
    elements.imagePreview.hidden = true;
  });
  elements.imageFile.addEventListener("change", async () => {
    const file = elements.imageFile.files[0];
    if (file) {
      elements.imagePath.value = "";
      elements.clearImage.hidden = false;
      try {
        editingImageData = await readImageFile(file);
        updateImagePreview(editingImageData);
      } catch (error) {
        showMessage(error.message || "이미지를 읽지 못했습니다.", true);
      }
    }
  });
  elements.imagePath.addEventListener("input", () => {
    if (elements.imagePath.value.trim()) {
      elements.imageFile.value = "";
      editingImageData = null;
      elements.clearImage.hidden = false;
      updateImagePreview(
        resolveRecordImage({ image: { source: "extension", value: elements.imagePath.value.trim() } })
      );
    } else {
      updateImagePreview(editingImageData);
    }
  });
  elements.clearImage.addEventListener("click", () => {
    editingImageData = null;
    elements.imagePath.value = "";
    elements.imageFile.value = "";
    elements.clearImage.hidden = true;
    updateImagePreview(null);
  });
  elements.enabled.addEventListener("change", async () => {
    try {
      state.settings = await store.updateSettings({ enabled: elements.enabled.checked });
      showMessage(state.settings.enabled ? "CODE LENS를 켰습니다." : "CODE LENS를 껐습니다.");
    } catch (error) {
      elements.enabled.checked = !elements.enabled.checked;
      showMessage(error.message || "설정을 저장하지 못했습니다.", true);
    }
  });
  document.getElementById("open-settings").addEventListener("click", () => {
    chrome.runtime.openOptionsPage();
  });

  initialize();
})();
