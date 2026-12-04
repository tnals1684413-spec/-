(() => {
  "use strict";

  const CAPTURE_TIMEOUT_MS = 60000;
  const CLEANUP_TIMEOUT_MS = 5000;
  const MAX_CAPTURE_BASE64_LENGTH = 1024 * 1024;
  const DEBUGGER_DETACH_ATTEMPTS = 3;
  const CLEANUP_RETRY_DELAY_MS = 250;
  const MAX_URL_LENGTH = 2048;
  const MAX_REQUEST_ID_LENGTH = 128;
  const DEBUGGER_PROTOCOL_VERSION = "1.3";
  const RECOVERY_STATE_KEY = "codeLensCaptureRecovery";
  const CLEANUP_ERROR_LOG_KEY = "codeLensCaptureCleanupErrors";
  const MAX_CLEANUP_ERROR_LOG_ENTRIES = 10;
  const jobsByUrl = new Map();
  const requestsByKey = new Map();
  const jobsByTabId = new Map();
  let activeJob = null;
  let recoveryPromise = null;

  function createError(code, message) {
    const error = new Error(message);
    error.code = code;
    return error;
  }

  function getErrorInfo(error, fallbackCode) {
    return {
      code: error && typeof error.code === "string" ? error.code : fallbackCode,
      message: error && typeof error.message === "string"
        ? error.message
        : String(error)
    };
  }

  function createResponse(requestId, success, imageData, error) {
    return {
      requestId,
      success,
      imageData: imageData || "",
      error: error || null
    };
  }

  function sendResponseSafely(sendResponse, response) {
    try {
      sendResponse(response);
    } catch (error) {
      console.error("CODE LENS: 캡처 응답 전달에 실패했습니다.", error);
    }
  }

  function validateRequestId(value) {
    if (
      typeof value !== "string" &&
      !(Number.isSafeInteger(value) && value >= 0)
    ) {
      throw createError("INVALID_REQUEST_ID", "요청 ID 형식이 올바르지 않습니다.");
    }

    const requestId = String(value);
    if (
      requestId.length === 0 ||
      requestId.length > MAX_REQUEST_ID_LENGTH ||
      !/^[A-Za-z0-9._:-]+$/u.test(requestId)
    ) {
      throw createError("INVALID_REQUEST_ID", "요청 ID 형식이 올바르지 않습니다.");
    }
    return value;
  }

  function normalizeHttpUrl(value) {
    if (
      typeof value !== "string" ||
      value.trim() === "" ||
      value.length > MAX_URL_LENGTH
    ) {
      throw createError("INVALID_URL", "캡처 URL이 비어 있거나 너무 깁니다.");
    }

    let url;
    try {
      url = new URL(value.trim());
    } catch {
      throw createError("INVALID_URL", "캡처 URL 형식이 올바르지 않습니다.");
    }

    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      !url.hostname ||
      url.username ||
      url.password
    ) {
      throw createError(
        "INVALID_URL",
        "사용자 정보가 없는 HTTP 또는 HTTPS URL만 캡처할 수 있습니다."
      );
    }
    if (url.href.length > MAX_URL_LENGTH) {
      throw createError("INVALID_URL", "캡처 URL이 너무 깁니다.");
    }

    return url.href;
  }

  function validateSender(sender) {
    if (
      !sender ||
      sender.id !== chrome.runtime.id ||
      !sender.tab ||
      !Number.isInteger(sender.tab.id) ||
      sender.frameId !== 0
    ) {
      throw createError(
        "INVALID_SENDER",
        "최상위 웹페이지의 Content Script 요청만 허용됩니다."
      );
    }

    const senderUrl = sender.url || "";
    let parsedSenderUrl;
    try {
      parsedSenderUrl = new URL(senderUrl);
    } catch {
      throw createError("INVALID_SENDER", "요청 발신 페이지를 확인할 수 없습니다.");
    }
    if (parsedSenderUrl.protocol !== "http:" && parsedSenderUrl.protocol !== "https:") {
      throw createError("INVALID_SENDER", "HTTP 또는 HTTPS 페이지의 요청만 허용됩니다.");
    }

    return sender.tab.id;
  }

  function requestKey(tabId, requestId) {
    return `${tabId}:${String(requestId)}`;
  }

  function createJob(url) {
    const job = {
      url,
      subscribers: new Map(),
      cancelListeners: new Set(),
      cancelled: false,
      cancelError: null,
      tabId: null,
      tabRemoved: false,
      debuggerAttached: false,
      debuggerMayBeAttached: false,
      debuggerDetachedExternally: false,
      cleanupStarted: false,
      resolveCancellation: null,
      recoveryRecord: null,
      recoveryStatePersisted: false,
      tabCreationSettled: true,
      tabRemovalPromise: null,
      recoveryPending: false
    };

    job.resolveCancellation = (error) => {
      job.cancelError = error;
      job.cancelled = true;
      for (const listener of [...job.cancelListeners]) {
        listener(error);
      }
      job.cancelListeners.clear();
    };

    return job;
  }

  function cancelJob(job, error) {
    if (!job || job.cancelled || job.cleanupStarted) {
      return;
    }
    job.resolveCancellation(error);
  }

  function onJobCancellation(job, listener) {
    if (job.cancelled) {
      listener(job.cancelError);
      return () => {};
    }

    job.cancelListeners.add(listener);
    return () => job.cancelListeners.delete(listener);
  }

  function throwIfCancelled(job) {
    if (job.cancelled) {
      throw job.cancelError || createError("CANCELLED", "캡처가 취소되었습니다.");
    }
  }

  function withDeadline(promise, deadline, label, job) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      return Promise.reject(
        createError("TIMEOUT", `60초 제한 시간 초과: ${label}`)
      );
    }

    let timerId;
    let removeCancellationListener = () => {};
    const timeout = new Promise((resolve, reject) => {
      timerId = setTimeout(() => {
        reject(createError("TIMEOUT", `60초 제한 시간 초과: ${label}`));
      }, remainingMs);
    });
    const cancellation = new Promise((resolve, reject) => {
      removeCancellationListener = onJobCancellation(job, (error) => {
        reject(error || createError("CANCELLED", "캡처가 취소되었습니다."));
      });
    });

    return Promise.race([promise, timeout, cancellation]).finally(() => {
      clearTimeout(timerId);
      removeCancellationListener();
    });
  }

  function withTimeout(promise, timeoutMs, label) {
    let timerId;
    const timeout = new Promise((resolve, reject) => {
      timerId = setTimeout(() => {
        reject(createError(
          "CLEANUP_TIMEOUT",
          `${label}: ${timeoutMs}ms 시간 초과`
        ));
      }, timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
      clearTimeout(timerId);
    });
  }

  function getSessionStorage() {
    const storageArea = chrome.storage && chrome.storage.session;
    if (!storageArea) {
      throw createError(
        "RECOVERY_STORAGE_UNAVAILABLE",
        "Service Worker 복구용 session 저장소를 사용할 수 없습니다."
      );
    }
    return storageArea;
  }

  async function persistRecoveryRecord(job, updates) {
    const storageArea = getSessionStorage();
    const record = {
      ...job.recoveryRecord,
      ...updates,
      updatedAt: Date.now()
    };
    await storageArea.set({ [RECOVERY_STATE_KEY]: record });
    job.recoveryRecord = record;
    job.recoveryStatePersisted = true;
  }

  async function clearRecoveryRecord() {
    await getSessionStorage().remove(RECOVERY_STATE_KEY);
  }

  async function clearJobRecoveryRecord(job) {
    if (!job.recoveryStatePersisted) {
      return;
    }
    await clearRecoveryRecord();
    job.recoveryStatePersisted = false;
  }

  async function recordCleanupError(entry) {
    try {
      const storageArea = getSessionStorage();
      const stored = await storageArea.get(CLEANUP_ERROR_LOG_KEY);
      const entries = Array.isArray(stored[CLEANUP_ERROR_LOG_KEY])
        ? stored[CLEANUP_ERROR_LOG_KEY]
        : [];
      entries.push({
        timestamp: new Date().toISOString(),
        ...entry
      });
      await storageArea.set({
        [CLEANUP_ERROR_LOG_KEY]: entries.slice(-MAX_CLEANUP_ERROR_LOG_ENTRIES)
      });
    } catch (error) {
      console.error("CODE LENS: 정리 오류를 session 저장소에 기록하지 못했습니다.", error);
    }
  }

  function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }

  function isMissingTabError(error) {
    const message = error && typeof error.message === "string"
      ? error.message
      : String(error);
    return /no tab with id|tab(?: with id)? .*not found/iu.test(message);
  }

  async function isTabStillPresent(tabId) {
    try {
      await withTimeout(
        chrome.tabs.get(tabId),
        CLEANUP_TIMEOUT_MS,
        "임시 탭 상태 확인"
      );
      return true;
    } catch (error) {
      if (isMissingTabError(error)) {
        return false;
      }
      return null;
    }
  }

  async function removeTabWithRetries(tabId, job) {
    let lastError = null;
    for (let attempt = 1; attempt <= DEBUGGER_DETACH_ATTEMPTS; attempt += 1) {
      if (job && job.tabRemoved) {
        return { success: true, attempts: attempt - 1, error: null };
      }

      try {
        await withTimeout(
          chrome.tabs.remove(tabId),
          CLEANUP_TIMEOUT_MS,
          "임시 탭 제거"
        );
        if (job) {
          job.tabRemoved = true;
        }
        return { success: true, attempts: attempt, error: null };
      } catch (error) {
        if (job && job.tabRemoved) {
          return { success: true, attempts: attempt, error: null };
        }
        const stillPresent = await isTabStillPresent(tabId);
        if (stillPresent === false) {
          if (job) {
            job.tabRemoved = true;
          }
          return { success: true, attempts: attempt, error: null };
        }
        lastError = error;
        if (attempt < DEBUGGER_DETACH_ATTEMPTS) {
          await delay(CLEANUP_RETRY_DELAY_MS);
        }
      }
    }

    return {
      success: false,
      attempts: DEBUGGER_DETACH_ATTEMPTS,
      error: getErrorInfo(lastError, "TAB_REMOVE_FAILED")
    };
  }

  function removeJobTab(job, tabId) {
    if (!job.tabRemovalPromise) {
      job.tabRemovalPromise = removeTabWithRetries(tabId, job);
    }
    return job.tabRemovalPromise;
  }

  async function removeLateCreatedTab(job, tabId) {
    job.tabId = tabId;
    jobsByTabId.set(tabId, job);
    const result = await removeJobTab(job, tabId);
    if (!result.success) {
      const error = {
        code: "TAB_REMOVE_FAILED",
        message: `늦게 생성된 임시 탭 제거 실패 (${result.attempts}회 시도): ${result.error.message}`,
        attempts: result.attempts
      };
      await recordCleanupError(error);
      job.recoveryPending = true;
      return;
    }

    job.tabRemoved = true;
    jobsByTabId.delete(tabId);
    try {
      await clearJobRecoveryRecord(job);
    } catch (error) {
      job.recoveryPending = true;
      const info = getErrorInfo(error, "RECOVERY_STATE_CLEAR_FAILED");
      await recordCleanupError(info);
      console.error("CODE LENS: 늦게 생성된 탭 정리 후 복구 상태를 지우지 못했습니다.", error);
    }
  }

  async function detachDebuggerWithRetries(tabId) {
    let lastError = null;
    for (let attempt = 1; attempt <= DEBUGGER_DETACH_ATTEMPTS; attempt += 1) {
      try {
        await withTimeout(
          chrome.debugger.detach({ tabId }),
          CLEANUP_TIMEOUT_MS,
          "debugger 연결 해제"
        );
        return { success: true, attempts: attempt, error: null };
      } catch (error) {
        lastError = error;
        if (attempt < DEBUGGER_DETACH_ATTEMPTS) {
          await delay(CLEANUP_RETRY_DELAY_MS);
        }
      }
    }

    return {
      success: false,
      attempts: DEBUGGER_DETACH_ATTEMPTS,
      error: getErrorInfo(lastError, "DEBUGGER_DETACH_FAILED")
    };
  }

  async function recoverPersistedCapture() {
    const storageArea = getSessionStorage();
    if (typeof storageArea.setAccessLevel === "function") {
      await storageArea.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
    }

    const stored = await storageArea.get(RECOVERY_STATE_KEY);
    const record = stored[RECOVERY_STATE_KEY];
    if (!record) {
      return;
    }

    if (!Number.isInteger(record.tabId)) {
      await recordCleanupError({
        code: "RECOVERY_TAB_ID_UNKNOWN",
        message: "Worker 재시작 후 임시 탭 ID를 확인할 수 없어 자동 정리를 완료할 수 없습니다."
      });
      await clearRecoveryRecord();
      return;
    }

    const cleanupErrors = [];
    if (record.debuggerMayBeAttached) {
      const detachResult = await detachDebuggerWithRetries(record.tabId);
      if (!detachResult.success) {
        const error = {
          code: "DEBUGGER_DETACH_FAILED",
          message: `복구 중 debugger 해제 실패 (${detachResult.attempts}회 시도): ${detachResult.error.message}`,
          attempts: detachResult.attempts
        };
        cleanupErrors.push(error);
        await recordCleanupError(error);
      }
    }

    const removeResult = await removeTabWithRetries(record.tabId, null);
    if (!removeResult.success) {
      const error = {
        code: "TAB_REMOVE_FAILED",
        message: `복구 중 임시 탭 제거 실패 (${removeResult.attempts}회 시도): ${removeResult.error.message}`,
        attempts: removeResult.attempts
      };
      cleanupErrors.push(error);
      await recordCleanupError(error);
      await storageArea.set({
        [RECOVERY_STATE_KEY]: {
          ...record,
          phase: "recovery-pending",
          lastError: error,
          updatedAt: Date.now()
        }
      });
      throw createError("RECOVERY_CLEANUP_FAILED", error.message);
    }

    await clearRecoveryRecord();
    if (cleanupErrors.length > 0) {
      console.error("CODE LENS: 임시 탭 제거로 복구를 마쳤지만 debugger 해제 재시도 오류가 기록되었습니다.", cleanupErrors);
    }
  }

  function ensureRecovery() {
    if (!recoveryPromise) {
      recoveryPromise = recoverPersistedCapture().catch((error) => {
        recoveryPromise = null;
        throw error;
      });
    }
    return recoveryPromise;
  }

  function waitForTabComplete(tabId, deadline, job) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timerId;
      let removeCancellationListener = () => {};

      const cleanup = () => {
        clearTimeout(timerId);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        chrome.tabs.onRemoved.removeListener(onRemoved);
        removeCancellationListener();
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
          job.tabRemoved = true;
          finish(createError("TAB_CLOSED", "페이지 로딩 중 임시 탭이 닫혔습니다."));
        }
      };

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        finish(createError("TIMEOUT", "60초 제한 시간 초과: 페이지 로딩"));
        return;
      }

      timerId = setTimeout(() => {
        finish(createError(
          "TIMEOUT",
          "페이지 로딩이 60초 안에 완료되지 않았습니다."
        ));
      }, remainingMs);
      chrome.tabs.onUpdated.addListener(onUpdated);
      chrome.tabs.onRemoved.addListener(onRemoved);
      removeCancellationListener = onJobCancellation(job, (error) => {
        finish(error || createError("CANCELLED", "캡처가 취소되었습니다."));
      });

      chrome.tabs.get(tabId).then((tab) => {
        if (tab.status === "complete") {
          finish();
        }
      }).catch((error) => {
        finish(createError(
          "TAB_STATUS_FAILED",
          `임시 탭 상태 확인 실패: ${getErrorInfo(error, "CHROME_API_ERROR").message}`
        ));
      });
    });
  }

  async function runCapture(job) {
    const startedAt = Date.now();
    const deadline = startedAt + CAPTURE_TIMEOUT_MS;
    let tabId = null;
    let attachOutcomeUnknown = false;
    let imageData = "";
    let primaryError = null;
    const cleanupErrors = [];

    try {
      throwIfCancelled(job);

      job.recoveryRecord = {
        version: 1,
        tabId: null,
        debuggerMayBeAttached: false,
        phase: "creating",
        updatedAt: Date.now()
      };
      await persistRecoveryRecord(job, {});

      job.tabCreationSettled = false;
      let createPromise;
      try {
        createPromise = chrome.tabs.create({
          url: job.url,
          active: false
        });
      } catch (error) {
        job.tabCreationSettled = true;
        throw error;
      }

      createPromise = createPromise.then(async (tab) => {
        job.tabCreationSettled = true;
        if (tab && Number.isInteger(tab.id)) {
          job.tabId = tab.id;
          jobsByTabId.set(tab.id, job);
          await persistRecoveryRecord(job, {
            tabId: tab.id,
            phase: "loading"
          });
        }
        return tab;
      }, (error) => {
        job.tabCreationSettled = true;
        throw error;
      });
      createPromise.then((tab) => {
        if (
          tab &&
          Number.isInteger(tab.id) &&
          (job.cancelled || Date.now() >= deadline)
        ) {
          void removeLateCreatedTab(job, tab.id).catch((error) => {
            console.error("CODE LENS: 늦게 생성된 임시 탭 정리에 실패했습니다.", error);
          });
        }
      }, (error) => {
        console.debug("CODE LENS: 임시 탭 생성 실패가 요청 결과로 전달됩니다.", error);
      });

      const tab = await withDeadline(
        createPromise,
        deadline,
        "임시 탭 생성",
        job
      );
      if (!tab || !Number.isInteger(tab.id)) {
        throw createError("TAB_CREATE_FAILED", "Chrome이 임시 탭 ID를 반환하지 않았습니다.");
      }
      tabId = tab.id;
      job.tabId = tabId;
      jobsByTabId.set(tabId, job);

      await waitForTabComplete(tabId, deadline, job);
      throwIfCancelled(job);

      await persistRecoveryRecord(job, {
        debuggerMayBeAttached: true,
        phase: "debugger-attaching"
      });
      job.debuggerMayBeAttached = true;
      const attachPromise = chrome.debugger.attach(
        { tabId },
        DEBUGGER_PROTOCOL_VERSION
      );
      attachPromise.then(() => {
        if (attachOutcomeUnknown && tabId !== null) {
          void detachDebuggerWithRetries(tabId).then((result) => {
            if (!result.success) {
              console.error("CODE LENS: 늦게 연결된 debugger를 해제하지 못했습니다.", result.error);
            }
          }).catch((error) => {
            console.error("CODE LENS: 늦게 연결된 debugger 정리에 실패했습니다.", error);
          });
        }
      }, (error) => {
        console.debug("CODE LENS: debugger 연결 실패가 요청 결과로 전달됩니다.", error);
      });

      try {
        await withDeadline(attachPromise, deadline, "debugger 연결", job);
        job.debuggerAttached = true;
      } catch (error) {
        if (
          (error && error.code === "TIMEOUT") ||
          (error && error.code === "CANCELLED") ||
          (error && error.code === "TAB_CLOSED")
        ) {
          attachOutcomeUnknown = true;
        } else {
          job.debuggerMayBeAttached = false;
          try {
            await persistRecoveryRecord(job, {
              debuggerMayBeAttached: false,
              phase: "attach-failed"
            });
          } catch (persistError) {
            const info = getErrorInfo(persistError, "RECOVERY_STATE_WRITE_FAILED");
            cleanupErrors.push(info);
            await recordCleanupError(info);
          }
        }
        throw error;
      }

      await withDeadline(
        chrome.debugger.sendCommand({ tabId }, "Page.enable"),
        deadline,
        "Page.enable",
        job
      );
      throwIfCancelled(job);

      const response = await withDeadline(
        chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", {
          format: "png",
          fromSurface: true,
          captureBeyondViewport: false
        }),
        deadline,
        "Page.captureScreenshot",
        job
      );
      if (!response || typeof response.data !== "string" || response.data.length === 0) {
        throw createError("EMPTY_CAPTURE", "캡처 응답에 이미지 데이터가 없습니다.");
      }
      if (response.data.length > MAX_CAPTURE_BASE64_LENGTH) {
        throw createError(
          "CAPTURE_IMAGE_TOO_LARGE",
          `캡처 이미지가 Base64 ${MAX_CAPTURE_BASE64_LENGTH.toLocaleString()}자 제한을 초과했습니다.`
        );
      }
      imageData = response.data;
    } catch (error) {
      primaryError = error;
    } finally {
      job.cleanupStarted = true;
      if (tabId === null && Number.isInteger(job.tabId)) {
        tabId = job.tabId;
      }

      if (job.debuggerMayBeAttached && !job.debuggerDetachedExternally && tabId !== null) {
        const detachResult = await detachDebuggerWithRetries(tabId);
        if (detachResult.success) {
          job.debuggerAttached = false;
          job.debuggerMayBeAttached = false;
          try {
            await persistRecoveryRecord(job, {
              debuggerMayBeAttached: false,
              phase: "debugger-detached"
            });
          } catch (error) {
            const info = getErrorInfo(error, "RECOVERY_STATE_WRITE_FAILED");
            cleanupErrors.push(info);
            await recordCleanupError(info);
          }
        } else {
          const error = {
            code: "DEBUGGER_DETACH_FAILED",
            message: `debugger 연결 해제 실패 (${detachResult.attempts}회 시도): ${detachResult.error.message}`,
            attempts: detachResult.attempts
          };
          cleanupErrors.push(error);
          await recordCleanupError(error);
        }
      } else if (job.debuggerDetachedExternally) {
        job.debuggerMayBeAttached = false;
      }

      if (tabId !== null) {
        const removeResult = await removeJobTab(job, tabId);
        if (removeResult.success) {
          job.tabRemoved = true;
          jobsByTabId.delete(tabId);
          try {
            await clearJobRecoveryRecord(job);
          } catch (error) {
            const info = getErrorInfo(error, "RECOVERY_STATE_CLEAR_FAILED");
            cleanupErrors.push(info);
            await recordCleanupError(info);
            job.recoveryPending = true;
          }
        } else {
          const error = {
            code: "TAB_REMOVE_FAILED",
            message: `임시 탭 제거 실패 (${removeResult.attempts}회 시도): ${removeResult.error.message}`,
            attempts: removeResult.attempts
          };
          cleanupErrors.push(error);
          await recordCleanupError(error);
          job.recoveryPending = true;
          try {
            await persistRecoveryRecord(job, {
              tabId,
              debuggerMayBeAttached: job.debuggerMayBeAttached,
              phase: "cleanup-pending",
              lastError: error
            });
          } catch (persistError) {
            const info = getErrorInfo(persistError, "RECOVERY_STATE_WRITE_FAILED");
            cleanupErrors.push(info);
            await recordCleanupError(info);
          }
        }
      } else if (job.recoveryStatePersisted && job.tabCreationSettled) {
        try {
          await clearJobRecoveryRecord(job);
        } catch (error) {
          const info = getErrorInfo(error, "RECOVERY_STATE_CLEAR_FAILED");
          cleanupErrors.push(info);
          await recordCleanupError(info);
          job.recoveryPending = true;
        }
      } else if (job.recoveryStatePersisted) {
        job.recoveryPending = true;
        try {
          await persistRecoveryRecord(job, { phase: "creation-pending" });
        } catch (error) {
          const info = getErrorInfo(error, "RECOVERY_STATE_WRITE_FAILED");
          cleanupErrors.push(info);
          await recordCleanupError(info);
        }
      }
    }

    const errors = [];
    if (primaryError) {
      errors.push(getErrorInfo(primaryError, "CAPTURE_FAILED"));
    }
    errors.push(...cleanupErrors);

    return {
      success: errors.length === 0 && imageData.length > 0,
      imageData: errors.length === 0 ? imageData : "",
      error: errors.length > 0 ? errors[0] : null,
      recoveryPending: job.recoveryPending
    };
  }

  function settleSubscriber(subscriber, result, cancelWhenEmpty) {
    if (!subscriber || subscriber.settled) {
      return;
    }

    subscriber.settled = true;
    clearTimeout(subscriber.timerId);
    requestsByKey.delete(subscriber.key);
    if (subscriber.job) {
      subscriber.job.subscribers.delete(subscriber.key);
    }

    sendResponseSafely(
      subscriber.sendResponse,
      createResponse(
        subscriber.requestId,
        result.success,
        result.imageData,
        result.error
      )
    );

    if (
      cancelWhenEmpty &&
      subscriber.job &&
      subscriber.job.subscribers.size === 0
    ) {
      cancelJob(
        subscriber.job,
        createError("CANCELLED", "활성 요청이 없어 캡처가 취소되었습니다.")
      );
    }
  }

  function finishJob(job, result) {
    for (const subscriber of [...job.subscribers.values()]) {
      settleSubscriber(
        subscriber,
        subscriber.timedOut
          ? {
              success: false,
              imageData: "",
              error: {
                code: "TIMEOUT",
                message: "요청별 60초 제한 시간이 초과되었습니다."
              }
            }
          : result,
        false
      );
    }
    if (jobsByUrl.get(job.url) === job) {
      jobsByUrl.delete(job.url);
    }
    if (activeJob === job) {
      activeJob = null;
    }
  }

  async function executeJob(job) {
    let result;
    try {
      result = await runCapture(job);
    } catch (error) {
      result = {
        success: false,
        imageData: "",
        error: getErrorInfo(error, "CAPTURE_FAILED")
      };
    }
    finishJob(job, result);
    if (result.recoveryPending) {
      recoveryPromise = null;
    }
  }

  function rejectRequest(sendResponse, requestId, code, message) {
    sendResponseSafely(
      sendResponse,
      createResponse(
        requestId,
        false,
        "",
        { code, message }
      )
    );
  }

  function startCaptureRequest(subscriber, url) {
    if (subscriber.settled) {
      return;
    }

    let job = jobsByUrl.get(url);
    if (job && job.cancelled) {
      settleSubscriber(subscriber, {
        success: false,
        imageData: "",
        error: {
          code: "CAPTURE_BUSY",
          message: "캡처 작업을 정리 중입니다."
        }
      }, false);
      return;
    }
    if (!job && activeJob) {
      settleSubscriber(subscriber, {
        success: false,
        imageData: "",
        error: {
          code: "CAPTURE_BUSY",
          message: "다른 홈페이지 캡처가 진행 중입니다."
        }
      }, false);
      return;
    }

    if (!job) {
      job = createJob(url);
      jobsByUrl.set(url, job);
      activeJob = job;
    }
    subscriber.job = job;
    job.subscribers.set(subscriber.key, subscriber);

    if (job.subscribers.size === 1 && !job.tabId) {
      void executeJob(job);
    }
  }

  function handleCaptureRequest(message, sender, sendResponse) {
    let requestId = null;
    let sourceTabId;
    let url;
    try {
      sourceTabId = validateSender(sender);
      requestId = validateRequestId(message.requestId);
      url = normalizeHttpUrl(message.url);
    } catch (error) {
      const info = getErrorInfo(error, "INVALID_REQUEST");
      rejectRequest(sendResponse, requestId, info.code, info.message);
      return false;
    }

    const key = requestKey(sourceTabId, requestId);
    if (requestsByKey.has(key)) {
      rejectRequest(
        sendResponse,
        requestId,
        "DUPLICATE_REQUEST_ID",
        "같은 요청 ID가 이미 처리 중입니다."
      );
      return false;
    }

    const subscriber = {
      key,
      requestId,
      sourceTabId,
      sendResponse,
      job: null,
      timerId: null,
      settled: false,
      timedOut: false
    };
    subscriber.timerId = setTimeout(() => {
      subscriber.timerId = null;
      if (!subscriber.job) {
        settleSubscriber(subscriber, {
          success: false,
          imageData: "",
          error: {
            code: "TIMEOUT",
            message: "요청별 60초 제한 시간이 초과되었습니다."
          }
        }, false);
        return;
      }

      const job = subscriber.job;
      if (job.subscribers.size > 1) {
        settleSubscriber(subscriber, {
          success: false,
          imageData: "",
          error: {
            code: "TIMEOUT",
            message: "요청별 60초 제한 시간이 초과되었습니다."
          }
        }, false);
        return;
      }

      subscriber.timedOut = true;
      cancelJob(
        job,
        createError("TIMEOUT", "요청별 60초 제한 시간이 초과되었습니다.")
      );
    }, CAPTURE_TIMEOUT_MS);
    requestsByKey.set(key, subscriber);
    ensureRecovery().then(() => {
      startCaptureRequest(subscriber, url);
    }).catch((error) => {
      if (!subscriber.settled) {
        settleSubscriber(subscriber, {
          success: false,
          imageData: "",
          error: getErrorInfo(error, "RECOVERY_FAILED")
        }, false);
      }
    });
    return true;
  }

  function handleCaptureCancel(message, sender, sendResponse) {
    let requestId;
    let sourceTabId;
    try {
      sourceTabId = validateSender(sender);
      requestId = validateRequestId(message.requestId);
    } catch (error) {
      const info = getErrorInfo(error, "INVALID_REQUEST");
      rejectRequest(sendResponse, requestId || null, info.code, info.message);
      return;
    }

    const subscriber = requestsByKey.get(requestKey(sourceTabId, requestId));
    if (!subscriber) {
      sendResponseSafely(sendResponse, createResponse(
        requestId,
        false,
        "",
        { code: "REQUEST_NOT_FOUND", message: "취소할 요청을 찾지 못했습니다." }
      ));
      return;
    }

    if (subscriber.timedOut) {
      sendResponseSafely(sendResponse, createResponse(requestId, true, "", null));
      return;
    }

    settleSubscriber(subscriber, {
      success: false,
      imageData: "",
      error: { code: "CANCELLED", message: "캡처 요청이 취소되었습니다." }
    }, true);
    sendResponseSafely(sendResponse, createResponse(requestId, true, "", null));
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message !== "object") {
      return false;
    }
    if (message.type === "CAPTURE_REQUEST") {
      return handleCaptureRequest(message, sender, sendResponse);
    }
    if (message.type === "CAPTURE_CANCEL") {
      handleCaptureCancel(message, sender, sendResponse);
    }
    return false;
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    const job = jobsByTabId.get(tabId);
    if (job) {
      job.tabRemoved = true;
      job.debuggerDetachedExternally = true;
      job.debuggerMayBeAttached = false;
      if (!job.cleanupStarted) {
        cancelJob(job, createError("TAB_CLOSED", "임시 캡처 탭이 닫혔습니다."));
      }
    }

    for (const subscriber of [...requestsByKey.values()]) {
      if (subscriber.sourceTabId === tabId) {
        settleSubscriber(subscriber, {
          success: false,
          imageData: "",
          error: { code: "SOURCE_TAB_CLOSED", message: "요청 페이지가 닫혔습니다." }
        }, true);
      }
    }
  });

  chrome.debugger.onDetach.addListener((source, reason) => {
    const job = source && Number.isInteger(source.tabId)
      ? jobsByTabId.get(source.tabId)
      : null;
    if (!job || job.cleanupStarted) {
      return;
    }

    job.debuggerDetachedExternally = true;
    job.debuggerAttached = false;
    job.debuggerMayBeAttached = false;
    void persistRecoveryRecord(job, {
      debuggerMayBeAttached: false,
      phase: "debugger-detached-externally"
    }).catch((error) => {
      console.error("CODE LENS: 외부 debugger 해제를 복구 상태에 기록하지 못했습니다.", error);
      void recordCleanupError(
        getErrorInfo(error, "RECOVERY_STATE_WRITE_FAILED")
      );
    });
    cancelJob(
      job,
      createError(
        "DEBUGGER_DETACHED",
        `debugger 연결이 외부에서 해제되었습니다${reason ? `: ${reason}` : ""}.`
      )
    );
  });

  void ensureRecovery().catch((error) => {
    console.error("CODE LENS: 시작 시 임시 캡처 리소스 복구에 실패했습니다.", error);
  });
})();
