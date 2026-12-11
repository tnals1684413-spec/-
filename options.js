(() => {
  const store = globalThis.CODE_LENS_STORAGE;
  const elements = {
    enabled: document.getElementById("enabled"),
    showPreview: document.getElementById("show-preview"),
    hoverEnabled: document.getElementById("hover-enabled"),
    selectionEnabled: document.getElementById("selection-enabled"),
    dragEnabled: document.getElementById("drag-enabled"),
    wikipediaLookupEnabled: document.getElementById("wikipedia-lookup-enabled"),
    delay: document.getElementById("hover-delay"),
    delayValue: document.getElementById("delay-value"),
    status: document.getElementById("status-message"),
    reset: document.getElementById("reset-data")
  };
  let settings = { ...store.DEFAULT_SETTINGS };
  let saveQueue = Promise.resolve();

  function showMessage(message, isError = false) {
    elements.status.textContent = message;
    elements.status.classList.toggle("is-error", isError);
    elements.status.hidden = false;
  }

  function renderSettings() {
    elements.enabled.checked = settings.enabled;
    elements.showPreview.checked = settings.showPreview;
    elements.hoverEnabled.checked = settings.hoverEnabled;
    elements.selectionEnabled.checked = settings.selectionEnabled;
    elements.dragEnabled.checked = settings.dragEnabled !== false;
    elements.wikipediaLookupEnabled.checked = settings.wikipediaLookupEnabled;
    elements.delay.value = String(settings.hoverDelayMs);
    elements.delayValue.value = `${settings.hoverDelayMs}ms`;
    elements.delayValue.textContent = `${settings.hoverDelayMs}ms`;
  }

  function saveSettings(patch) {
    saveQueue = saveQueue.then(async () => {
      settings = await store.updateSettings(patch);
      renderSettings();
      showMessage("설정을 저장했습니다.");
    }).catch((error) => {
      renderSettings();
      showMessage(error.message || "설정을 저장하지 못했습니다.", true);
    });
    return saveQueue;
  }

  async function initialize() {
    try {
      const state = await store.loadState();
      settings = state.settings;
      renderSettings();
    } catch (error) {
      showMessage(error.message || "설정을 불러오지 못했습니다.", true);
      renderSettings();
    }

    const version = chrome.runtime.getManifest().version;
    document.getElementById("version").textContent = `v${version}`;
    document.getElementById("about-version").textContent = `CODE LENS · v${version}`;
  }

  elements.enabled.addEventListener("change", () => {
    return saveSettings({ enabled: elements.enabled.checked });
  });
  elements.showPreview.addEventListener("change", () => {
    return saveSettings({ showPreview: elements.showPreview.checked });
  });
  elements.hoverEnabled.addEventListener("change", () => {
    return saveSettings({ hoverEnabled: elements.hoverEnabled.checked });
  });
  elements.selectionEnabled.addEventListener("change", () => {
    return saveSettings({ selectionEnabled: elements.selectionEnabled.checked });
  });
  elements.dragEnabled.addEventListener("change", () => {
    return saveSettings({ dragEnabled: elements.dragEnabled.checked });
  });
  elements.wikipediaLookupEnabled.addEventListener("change", () => {
    return saveSettings({
      wikipediaLookupEnabled: elements.wikipediaLookupEnabled.checked
    });
  });
  elements.delay.addEventListener("input", () => {
    elements.delayValue.value = `${elements.delay.value}ms`;
    elements.delayValue.textContent = `${elements.delay.value}ms`;
  });
  elements.delay.addEventListener("change", () => {
    return saveSettings({ hoverDelayMs: Number(elements.delay.value) });
  });
  elements.reset.addEventListener("click", async () => {
    if (!window.confirm("사용자 제품·게임과 모든 설정을 초기화할까요? 이 작업은 되돌릴 수 없습니다.")) {
      return;
    }
    try {
      await store.reset();
      settings = { ...store.DEFAULT_SETTINGS };
      renderSettings();
      showMessage("사용자 데이터와 설정을 초기화했습니다.");
    } catch (error) {
      showMessage(error.message || "초기화에 실패했습니다.", true);
    }
  });

  initialize();
})();
