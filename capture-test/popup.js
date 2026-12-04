const STEP_LABELS = {
  tabCreate: "임시 탭 생성",
  pageLoad: "페이지 로딩",
  debuggerAttach: "debugger 연결",
  pageEnable: "Page.enable",
  screenshot: "화면 캡처",
  debuggerDetach: "debugger 해제",
  tabRemove: "임시 탭 정리"
};

const STATUS_LABELS = {
  idle: "대기 중",
  running: "테스트 진행 중",
  success: "테스트 완료",
  error: "테스트 실패",
  pending: "대기",
  runningStep: "진행 중",
  successStep: "성공",
  failure: "실패",
  skipped: "생략"
};

const form = document.getElementById("capture-form");
const urlInput = document.getElementById("url");
const delaySelect = document.getElementById("delay");
const captureButton = document.getElementById("capture-button");
const statusElement = document.getElementById("status");
const urlLabel = document.getElementById("url-label");
const stepsElement = document.getElementById("steps");
const errorElement = document.getElementById("error");
const imageFrame = document.getElementById("image-frame");
const imageElement = document.getElementById("image");
const imageInfo = document.getElementById("image-info");

let connectedPort = null;
let latestState = null;
let displayedImageData = "";

function statusText(status) {
  if (status === "running") {
    return STATUS_LABELS.runningStep;
  }
  return STATUS_LABELS[status] || status;
}

function renderSteps(steps) {
  stepsElement.replaceChildren();
  for (const [key, step] of Object.entries(steps || {})) {
    const item = document.createElement("li");
    const status = document.createElement("span");
    const detail = document.createElement("span");

    status.className = `step-status ${step.status}`;
    status.textContent = statusText(step.status);
    detail.textContent = `${STEP_LABELS[key] || key}: ${step.detail}`;
    item.append(status, detail);
    stepsElement.append(item);
  }
}

function renderImage(state) {
  if (typeof state.imageData === "string" && state.imageData) {
    displayedImageData = state.imageData;
  }

  if (!displayedImageData) {
    imageFrame.style.display = "none";
    imageElement.removeAttribute("src");
    imageInfo.textContent = "";
    return;
  }

  imageFrame.style.display = "block";
  if (imageElement.dataset.base64 !== displayedImageData) {
    imageElement.dataset.base64 = displayedImageData;
    imageElement.src = `data:image/png;base64,${displayedImageData}`;
    const sizeText = Number.isFinite(state.imageBytes)
      ? `${state.imageBytes.toLocaleString()} bytes`
      : "크기 계산 중";
    imageInfo.textContent = `이미지 표시 중 · ${sizeText}`;
  }
}

function clearImage() {
  displayedImageData = "";
  imageElement.removeAttribute("src");
  delete imageElement.dataset.base64;
  imageFrame.style.display = "none";
  imageInfo.textContent = "";
}

function render(state) {
  const isNewRun = state.status === "running"
    && (!latestState || latestState.status !== "running");
  if (isNewRun) {
    clearImage();
  }
  latestState = state;

  statusElement.textContent = state.elapsedMs === null || state.elapsedMs === undefined
    ? STATUS_LABELS[state.status] || state.status
    : `${STATUS_LABELS[state.status] || state.status} · ${state.elapsedMs.toLocaleString()}ms`;
  urlLabel.textContent = state.url ? `대상: ${state.url}` : "";
  captureButton.disabled = state.status === "running";
  errorElement.textContent = state.error || "";
  errorElement.style.display = state.error ? "block" : "none";
  renderSteps(state.steps);
  renderImage(state);
}

imageElement.addEventListener("load", () => {
  if (latestState) {
    const sizeText = Number.isFinite(latestState.imageBytes)
      ? `${latestState.imageBytes.toLocaleString()} bytes`
      : "크기 확인 불가";
    imageInfo.textContent = `이미지 로딩 성공 · ${sizeText} · ${imageElement.naturalWidth} × ${imageElement.naturalHeight}px`;
  }
});

imageElement.addEventListener("error", () => {
  imageInfo.textContent = "이미지 로딩 실패 · 캡처 데이터는 전달됐지만 팝업에서 표시하지 못했습니다.";
});

form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!connectedPort || captureButton.disabled) {
    return;
  }

  clearImage();
  errorElement.textContent = "";
  errorElement.style.display = "none";
  connectedPort.postMessage({
    type: "capture:start",
    url: urlInput.value,
    delayMs: Number(delaySelect.value)
  });
});

function connect() {
  connectedPort = chrome.runtime.connect({ name: "inactive-tab-capture-test" });
  connectedPort.onMessage.addListener((message) => {
    if (message.type === "capture:state" && message.state) {
      render(message.state);
      if (message.state.url && message.state.status === "running") {
        urlInput.value = message.state.url;
        delaySelect.value = String(message.state.delayMs);
      }
    } else if (message.type === "capture:rejected") {
      errorElement.textContent = message.message;
      errorElement.style.display = "block";
    }
  });
  connectedPort.onDisconnect.addListener(() => {
    connectedPort = null;
    statusElement.textContent = "백그라운드 연결이 끊겼습니다. 팝업을 다시 열어 상태를 확인하세요.";
    captureButton.disabled = true;
  });
}

connect();
