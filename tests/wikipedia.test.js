const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const backgroundSource = fs.readFileSync(path.join(root, "background.js"), "utf8");
const MESSAGE_TYPE = "CODE_LENS_WIKIPEDIA_LOOKUP";
const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TEST_REQUEST_ID = "test-request-1";

function summaryResponse(overrides = {}) {
  return {
    type: "standard",
    title: "Sample Game",
    description: "A game",
    extract: "A short summary.",
    content_urls: {
      desktop: {
        page: "https://en.wikipedia.org/wiki/Sample_Game"
      }
    },
    thumbnail: { source: "https://images.example/unused.jpg" },
    ...overrides
  };
}

function createBackgroundHarness(options = {}) {
  const values = { ...(options.storageValues || {}) };
  const listeners = [];
  const calls = [];
  const timers = new Map();
  const timerDelays = [];
  let nextTimerId = 1;
  let now = options.now || Date.now();
  let lastError;
  const local = {
    get(key, callback) {
      callback({ [key]: values[key] });
    },
    set(nextValues, callback) {
      Object.assign(values, nextValues);
      callback();
    }
  };
  const chrome = {
    storage: { local },
    runtime: {
      id: "test-extension-id",
      getManifest: () => ({ version_name: options.debug ? "development" : "production" }),
      get lastError() {
        return lastError;
      },
      onMessage: {
        addListener(callback) {
          listeners.push(callback);
        }
      }
    }
  };
  const debugLogs = [];
  const FakeDate = class extends Date {
    static now() {
      return now;
    }
  };
  const context = vm.createContext({
    chrome,
    URL,
    Date: FakeDate,
    AbortController,
    encodeURIComponent,
    fetch(url, requestOptions) {
      calls.push({ url, options: requestOptions });
      if (options.fetch) {
        return options.fetch(url, requestOptions);
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => summaryResponse()
      });
    },
    setTimeout(callback, delay) {
      const id = nextTimerId++;
      timers.set(id, callback);
      timerDelays.push(delay);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    console: {
      info(...args) {
        debugLogs.push(args);
      },
      error(...args) {
        debugLogs.push(args);
      }
    }
  });
  vm.runInContext(backgroundSource, context, { filename: "background.js" });

  function send(message, sender = { id: chrome.runtime.id }) {
    return new Promise((resolve) => {
      let responded = false;
      const keepChannelOpen = listeners[0](message, sender, (response) => {
        responded = true;
        resolve(response);
      });
      if (!keepChannelOpen && !responded) {
        resolve(null);
      }
    });
  }

  return {
    send,
    calls,
    values,
    timerDelays,
    debugLogs,
    fireTimers() {
      const pending = [...timers.values()];
      timers.clear();
      pending.forEach((callback) => callback());
    },
    advanceTime(milliseconds) {
      now += milliseconds;
    },
    now: () => now,
    setLastError(error) {
      lastError = error;
    }
  };
}

function lookupMessage(query) {
  return { type: MESSAGE_TYPE, query, requestId: TEST_REQUEST_ID };
}

function assertPlainDeepEqual(actual, expected) {
  assert.equal(actual.requestId, TEST_REQUEST_ID);
  const { requestId, ...response } = JSON.parse(JSON.stringify(actual));
  assert.deepEqual(response, expected);
}

test("routes Korean and English queries only to their fixed Wikipedia hosts", async () => {
  const korean = createBackgroundHarness();
  await korean.send(lookupMessage("동물의 숲"));
  assert.match(korean.calls[0].url, /^https:\/\/ko\.wikipedia\.org\/api\/rest_v1\/page\/summary\//);

  const english = createBackgroundHarness();
  await english.send(lookupMessage("Sample Game"));
  assert.match(english.calls[0].url, /^https:\/\/en\.wikipedia\.org\/api\/rest_v1\/page\/summary\//);
  assert.equal(english.calls[0].options.credentials, "omit");
  assert.equal(english.calls[0].options.redirect, "error");
  assert.equal(english.calls[0].options.cache, "no-store");
});

test("encodes page titles and removes control characters before requesting", async () => {
  const harness = createBackgroundHarness();
  await harness.send(lookupMessage("Sample\u0000 Game"));

  assert.match(harness.calls[0].url, /Sample%20Game$/);
  assert.equal(harness.calls[0].url.includes("\u0000"), false);
});

test("rejects foreign senders, unknown message types, and malformed messages", async () => {
  const harness = createBackgroundHarness();
  assert.equal(await harness.send(lookupMessage("Sample Game"), { id: "other-extension" }), null);
  assert.equal(await harness.send({ type: "UNKNOWN", query: "Sample Game" }), null);
  assert.equal(await harness.send(null), null);
  assert.equal(harness.calls.length, 0);

  assertPlainDeepEqual(await harness.send({
    type: MESSAGE_TYPE,
    query: 42,
    requestId: TEST_REQUEST_ID
  }), {
    status: "api-error",
    reason: "invalid-query"
  });
  assert.equal(harness.calls.length, 0);
});

test("blocks URLs and queries outside the 2 to 100 character range", async () => {
  const harness = createBackgroundHarness();
  for (const query of [
    "x",
    "x".repeat(101),
    "https://example.com/page",
    "www.example.com",
    "javascript:alert(1)"
  ]) {
    assertPlainDeepEqual(await harness.send(lookupMessage(query)), {
      status: "api-error",
      reason: "invalid-query"
    });
  }
  assert.equal(harness.calls.length, 0);
});

test("returns a validated standard summary without image response fields", async () => {
  const harness = createBackgroundHarness();
  const response = await harness.send(lookupMessage("Sample Game"));

  assertPlainDeepEqual(response, {
    status: "api-result",
    article: {
      title: "Sample Game",
      description: "A game",
      extract: "A short summary.",
      pageUrl: "https://en.wikipedia.org/wiki/Sample_Game",
      titleMatchesQuery: true
    }
  });
  assert.equal("thumbnail" in response.article, false);
});

test("treats 404 and disambiguation pages as no exact result", async () => {
  const missing = createBackgroundHarness({
    fetch: async () => ({ ok: false, status: 404 })
  });
  assertPlainDeepEqual(await missing.send(lookupMessage("Missing Game")), {
    status: "api-none",
    reason: "not-found"
  });

  const disambiguation = createBackgroundHarness({
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => summaryResponse({ type: "disambiguation" })
    })
  });
  assertPlainDeepEqual(await disambiguation.send(lookupMessage("Sample Game")), {
    status: "api-none",
    reason: "disambiguation"
  });
});

test("marks a different standard article title as a linked document", async () => {
  const harness = createBackgroundHarness({
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => summaryResponse({ title: "Canonical Article" })
    })
  });
  const response = await harness.send(lookupMessage("Sample Game"));
  assert.equal(response.status, "api-result");
  assert.equal(response.article.title, "Canonical Article");
  assert.equal(response.article.titleMatchesQuery, false);
});

test("rejects malformed, non-standard, and foreign-host responses", async () => {
  for (const body of [
    null,
    { type: "unknown", title: "Sample Game" },
    summaryResponse({ extract: undefined }),
    summaryResponse({
      content_urls: { desktop: { page: "https://evil.example/article" } }
    })
  ]) {
    const harness = createBackgroundHarness({
      fetch: async () => ({
        ok: true,
        status: 200,
        json: async () => body
      })
    });
    assertPlainDeepEqual(await harness.send(lookupMessage("Sample Game")), {
      status: "api-error",
      reason: "invalid-response"
    });
  }

  const malformedJson = createBackgroundHarness({
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("bad json");
      }
    })
  });
  assertPlainDeepEqual(await malformedJson.send(lookupMessage("Sample Game")), {
    status: "api-error",
    reason: "invalid-response"
  });
});

test("returns explicit network and HTTP errors without retrying", async () => {
  const network = createBackgroundHarness({
    fetch: async () => {
      throw new Error("offline");
    }
  });
  assertPlainDeepEqual(await network.send(lookupMessage("Sample Game")), {
    status: "api-error",
    reason: "network-error"
  });
  assert.equal(network.calls.length, 1);

  const http = createBackgroundHarness({
    fetch: async () => ({ ok: false, status: 503 })
  });
  assertPlainDeepEqual(await http.send(lookupMessage("Sample Game")), {
    status: "api-error",
    reason: "request-failed"
  });
});

test("aborts requests at five seconds and reports a timeout", async () => {
  let capturedSignal;
  const harness = createBackgroundHarness({
    fetch: (_url, options) => {
      capturedSignal = options.signal;
      return new Promise(() => {});
    }
  });
  const responsePromise = harness.send(lookupMessage("Sample Game"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(harness.timerDelays.includes(5000));
  harness.fireTimers();

  assertPlainDeepEqual(await responsePromise, {
    status: "api-error",
    reason: "timeout"
  });
  assert.equal(capturedSignal.aborted, true);
});

test("uses cache for repeated normalized queries", async () => {
  const harness = createBackgroundHarness();
  const first = await harness.send(lookupMessage("Sample Game"));
  const second = await harness.send(lookupMessage(" sample   game "));

  assert.deepEqual(second, first);
  assert.equal(harness.calls.length, 1);
  assert.equal(harness.values.lensApiCache.length, 1);
});

test("purges expired cache entries before fetching fresh data", async () => {
  const harness = createBackgroundHarness();
  await harness.send(lookupMessage("Sample Game"));
  harness.values.lensApiCache[0].cachedAt = harness.now() - CACHE_TTL_MS - 1;
  const before = harness.calls.length;
  await harness.send(lookupMessage("Sample Game"));

  assert.equal(harness.calls.length, before + 1);
  assert.equal(harness.values.lensApiCache.length, 1);
  assert.ok(harness.values.lensApiCache[0].cachedAt > harness.now() - CACHE_TTL_MS);
});

test("keeps at most 30 cache entries and evicts the oldest", async () => {
  const harness = createBackgroundHarness();
  const now = harness.now();
  harness.values.lensApiCache = Array.from({ length: 30 }, (_, index) => ({
    key: `en:cached-${index}`,
    language: "en",
    cachedAt: now - (30 - index) * 1000,
    response: {
      status: "api-result",
      article: {
        title: `Cached ${index}`,
        description: "",
        extract: "Cached summary",
        pageUrl: `https://en.wikipedia.org/wiki/Cached_${index}`,
        titleMatchesQuery: true
      }
    }
  }));
  await harness.send(lookupMessage("Sample Game"));

  assert.equal(harness.values.lensApiCache.length, 30);
  assert.equal(harness.values.lensApiCache.some((entry) => entry.key === "en:cached-0"), false);
  assert.ok(harness.values.lensApiCache.some((entry) => entry.key === "en:sample game"));
});

test("does not fetch an origin outside the two configured Wikipedia hosts", async () => {
  const harness = createBackgroundHarness();
  await harness.send(lookupMessage("게임 제목"));

  const host = new URL(harness.calls[0].url).hostname;
  assert.ok(["ko.wikipedia.org", "en.wikipedia.org"].includes(host));
  assert.equal(harness.calls[0].url.includes("images.example"), false);
});

test("logs the Wikipedia request stages without exposing the query", async () => {
  const harness = createBackgroundHarness({ debug: true });
  await harness.send(lookupMessage("Sensitive Search Term"));

  const entries = harness.debugLogs.map((args) => JSON.parse(args[1]));
  assert.ok(harness.debugLogs.every((args) => args[0] === "[CODE LENS]"));
  const stages = entries.map((entry) => entry.stage);
  assert.deepEqual(stages, [
    "message-received",
    "input-validation",
    "cache-result",
    "fetch-start",
    "http-response",
    "json-validation",
    "json-validation",
    "final-response"
  ]);
  assert.ok(entries.every((entry) => entry.requestId === TEST_REQUEST_ID));
  assert.ok(entries.every((entry) => !JSON.stringify(entry).includes("Sensitive Search Term")));
});

test("does not emit debug logs outside development mode", async () => {
  const harness = createBackgroundHarness();
  await harness.send(lookupMessage("Sample Game"));
  assert.equal(harness.debugLogs.length, 0);
});
