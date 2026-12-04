const CAPTURE_TIMEOUT_MS = 60000;
const CLEANUP_TIMEOUT_MS = 5000;
const ALLOWED_DELAYS = [0, 1000, 2000, 3000];
const UI_PORT_NAME = "inactive-tab-capture-test";

const uiPorts = new Set();
let captureRunning = false;
let captureState = createIdleState();

function createSteps() {
  return {
    tabCreate: { status: "pending", detail: "대기 중" },
    pageLoad: { status: "pending", detail: "대기 중" },
    debuggerAttach: { status: "pending", detail: "대기 중" },
    pageEnable: { status: "pending", detail: "대기 중" },
    screenshot: { status: "pending", detail: "대기 중" },
    debuggerDetach: { status: "pending", detail: "대기 중" },
    tabRemove: { status: "pending", detail: "대기 중" }
  };
}

function createIdleState() {
  return {
    status: "idle",
    url: "",
    delayMs: 0,
    elapsedMs: null,
    imageData: "",
    imageBytes: null,
    error: "",
    steps: createSteps()
  };
}

function errorMessage(error) {
  if (error && typeof error.message === "string") {
    return error.message;
  }
  return String(error);
}

function normalizeHttpUrl(value) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("홈페이지 URL을 입력하세요.");
  }

  let parsed;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error("올바른 URL을 입력하세요.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("HTTP 또는 HTTPS URL만 사용할 수 있습니다.");
  }
  if (parsed.username || parsed.password) {
    throw new Error("사용자 정보가 포함된 URL은 사용할 수 없습니다.");
  }

  return parsed.href;
}

function sendToPort(port, message) {
  try {
    port.postMessage(message);
    return true;
  } catch {
    uiPorts.delete(port);
    return false;
  }
}

function stateSnapshot(includeImage) {
  const snapshot = {
    ...captureState,
    steps: { ...captureState.steps }
  };
  if (!includeImage) {
    delete snapshot.imageData;
  }
  return snapshot;
}

function publishState(includeImage) {
  const message = {
    type: "capture:state",
    state: stateSnapshot(includeImage)
  };
  for (const port of uiPorts) {
    sendToPort(port, message);
  }
}

function setStep(name, status, detail, includeImage) {
  captureState = {
    ...captureState,
    steps: {
      ...captureState.steps,
      [name]: { status, detail }
    }
  };
  publishState(Boolean(includeImage));
}

function setStatus(status, patch, includeImage) {
  captureState = { ...captureState, ...patch, status };
  publishState(Boolean(includeImage));
}

function withDeadline(promise, deadline, label) {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) {
    return Promise.reject(new Error(`60초 제한 시간 초과: ${label}`));
  }

  let timerId;
  const timeout = new Promise((resolve, reject) => {
    timerId = setTimeout(() => {
      reject(new Error(`60초 제한 시간 초과: ${label}`));
    }, remainingMs);
  });

  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timerId);
  });
}

function withTimeout(promise, timeoutMs, label) {
  let timerId;
  const timeout = new Promise((resolve, reject) => {
    timerId = setTimeout(() => {
      reject(new Error(`${label}: ${timeoutMs}ms 시간 초과`));
    }, timeoutMs);
  });

  return Promise.race([promise, timeout]).finally(() => {
    clearTimeout(timerId);
  });
}

function waitForTabComplete(tabId, deadline) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timerId;

    const cleanup = () => {
      clearTimeout(timerId);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };

    const finish = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        finish();
      }
    };

    const onRemoved = (removedTabId) => {
      if (removedTabId === tabId) {
        finish(new Error("페이지 로딩 중 임시 탭이 닫혔습니다."));
      }
    };

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      finish(new Error("60초 제한 시간 초과: 페이지 로딩"));
      return;
    }

    timerId = setTimeout(() => {
      finish(new Error("페이지 로딩이 60초 안에 완료되지 않았습니다."));
    }, remainingMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs.get(tabId).then((tab) => {
      if (tab.status === "complete") {
        finish();
      }
    }).catch((error) => {
      finish(new Error(`임시 탭 상태 확인 실패: ${errorMessage(error)}`));
    });
  });
}

function base64ByteLength(data) {
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor(data.length * 3 / 4) - padding);
}

async function runCapture(url, delayMs) {
  const startedAt = Date.now();
  const deadline = startedAt + CAPTURE_TIMEOUT_MS;
  let tabId = null;
  let debuggerAttached = false;
  let attachOutcomeUnknown = false;
  let attachAttempted = false;
  let activeStep = "";
  let primaryError = "";
  const cleanupErrors = [];

  captureState = {
    status: "running",
    url,
    delayMs,
    elapsedMs: null,
    imageData: "",
    imageBytes: null,
    error: "",
    steps: createSteps()
  };
  publishState(false);

  const beginStep = (name, detail) => {
    activeStep = name;
    setStep(name, "running", detail);
  };

  try {
    beginStep("tabCreate", "비활성 탭 생성 중");
    const createPromise = chrome.tabs.create({ url, active: false });
    createPromise.then((tab) => {
      if (Date.now() >= deadline && tab && Number.isInteger(tab.id)) {
        chrome.tabs.remove(tab.id).catch((error) => {
          console.error("Late-created test tab cleanup failed:", error);
        });
      }
    }).catch(() => {});

    const tab = await withDeadline(createPromise, deadline, "임시 탭 생성");
    if (!tab || !Number.isInteger(tab.id)) {
      throw new Error("Chrome이 임시 탭 ID를 반환하지 않았습니다.");
    }
    tabId = tab.id;
    setStep("tabCreate", "success", `비활성 탭 생성 완료 (ID ${tabId})`);

    beginStep("pageLoad", "tabs.onUpdated의 complete 대기 중 (최대 60초)");
    await waitForTabComplete(tabId, deadline);
    if (delayMs > 0) {
      setStep("pageLoad", "running", `페이지 로드 완료, 추가 ${delayMs}ms 대기 중`);
      await withDeadline(new Promise((resolve) => setTimeout(resolve, delayMs)), deadline, "추가 대기");
    }
    setStep("pageLoad", "success", `페이지 로드 완료${delayMs ? `, 추가 ${delayMs}ms 대기` : ""}`);

    beginStep("debuggerAttach", "debugger 연결 중");
    attachAttempted = true;
    const attachPromise = chrome.debugger.attach({ tabId }, "1.3");
    attachPromise.then(() => {
      if (attachOutcomeUnknown && tabId !== null) {
        chrome.debugger.detach({ tabId }).catch((error) => {
          console.error("Late debugger detach failed:", error);
        });
      }
    }).catch(() => {});
    try {
      await withDeadline(attachPromise, deadline, "debugger 연결");
      debuggerAttached = true;
    } catch (error) {
      if (errorMessage(error).includes("제한 시간 초과")) {
        attachOutcomeUnknown = true;
      }
      throw error;
    }
    setStep("debuggerAttach", "success", "debugger 연결 성공");

    beginStep("pageEnable", "Page.enable 실행 중");
    await withDeadline(
      chrome.debugger.sendCommand({ tabId }, "Page.enable"),
      deadline,
      "Page.enable"
    );
    setStep("pageEnable", "success", "Page.enable 성공");

    beginStep("screenshot", "PNG 화면 캡처 중");
    const response = await withDeadline(
      chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: false
      }),
      deadline,
      "Page.captureScreenshot"
    );
    if (!response || typeof response.data !== "string" || response.data.length === 0) {
      throw new Error("캡처 응답에 이미지 데이터가 없습니다.");
    }

    captureState = {
      ...captureState,
      imageData: response.data,
      imageBytes: base64ByteLength(response.data)
    };
    setStep("screenshot", "success", `캡처 성공 (${captureState.imageBytes.toLocaleString()} bytes)`, true);
    activeStep = "";
  } catch (error) {
    primaryError = errorMessage(error);
    if (activeStep && captureState.steps[activeStep].status === "running") {
      setStep(activeStep, "failure", primaryError);
    }
  } finally {
    if (debuggerAttached || attachOutcomeUnknown) {
      try {
        await withTimeout(
          chrome.debugger.detach({ tabId }),
          CLEANUP_TIMEOUT_MS,
          "debugger 연결 해제"
        );
        debuggerAttached = false;
        attachOutcomeUnknown = false;
        setStep("debuggerDetach", "success", "debugger 연결 해제 완료");
      } catch (error) {
        const detail = `debugger 연결 해제 실패: ${errorMessage(error)}`;
        cleanupErrors.push(detail);
        setStep("debuggerDetach", "failure", detail);
      }
    } else {
      setStep("debuggerDetach", "skipped", attachAttempted
        ? "debugger 연결이 확인되지 않아 해제 요청을 생략했습니다."
        : "debugger 연결 전 오류로 생략했습니다.");
    }

    if (tabId !== null) {
      try {
        await withTimeout(
          chrome.tabs.remove(tabId),
          CLEANUP_TIMEOUT_MS,
          "임시 탭 제거"
        );
        setStep("tabRemove", "success", "임시 탭 제거 완료");
      } catch (error) {
        const detail = `임시 탭 제거 실패: ${errorMessage(error)}`;
        cleanupErrors.push(detail);
        setStep("tabRemove", "failure", detail);
      }
    } else {
      setStep("tabRemove", "skipped", "생성된 임시 탭이 없어 생략했습니다.");
    }
  }

  const errors = [primaryError, ...cleanupErrors].filter(Boolean);
  setStatus(errors.length ? "error" : "success", {
    elapsedMs: Date.now() - startedAt,
    error: errors.join("\n")
  }, Boolean(captureState.imageData));
}

function rejectStart(port, message) {
  sendToPort(port, { type: "capture:rejected", message });
}

function handleStart(port, message) {
  if (captureRunning) {
    rejectStart(port, "이미 캡처 작업이 진행 중입니다.");
    return;
  }

  let url;
  try {
    url = normalizeHttpUrl(message.url);
  } catch (error) {
    captureState = {
      ...createIdleState(),
      status: "error",
      url: typeof message.url === "string" ? message.url : "",
      error: errorMessage(error)
    };
    publishState(false);
    return;
  }

  const delayMs = Number(message.delayMs);
  if (!ALLOWED_DELAYS.includes(delayMs)) {
    captureState = {
      ...createIdleState(),
      status: "error",
      url,
      error: "추가 대기 시간은 0, 1000, 2000 또는 3000ms여야 합니다."
    };
    publishState(false);
    return;
  }

  captureRunning = true;
  runCapture(url, delayMs).catch((error) => {
    const detail = `예상하지 못한 테스트 오류: ${errorMessage(error)}`;
    captureState = {
      ...captureState,
      status: "error",
      elapsedMs: captureState.elapsedMs ?? 0,
      error: [captureState.error, detail].filter(Boolean).join("\n")
    };
    publishState(Boolean(captureState.imageData));
  }).finally(() => {
    captureRunning = false;
  });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== UI_PORT_NAME) {
    return;
  }

  uiPorts.add(port);
  port.onDisconnect.addListener(() => {
    uiPorts.delete(port);
  });
  port.onMessage.addListener((message) => {
    if (message && message.type === "capture:start") {
      handleStart(port, message);
    }
  });

  sendToPort(port, {
    type: "capture:state",
    state: stateSnapshot(true)
  });
});
