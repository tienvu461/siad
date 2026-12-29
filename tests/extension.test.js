import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import { fixtures, bufferSink, verifySeeking } from "./fixtures.mjs";
import path from "node:path";

function event() {
  const listeners = new Set();
  return { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
    fire: (...args) => Promise.all([...listeners].map(fn => fn(...args))) };
}
async function until(predicate) {
  for (let i = 0; i < 2500; i++) { if (await predicate()) return; await new Promise(resolve => setTimeout(resolve, 2)); }
  throw new Error("Timed out waiting for extension state.");
}
function storage(changes, area) {
  const data = {};
  return { data,
    async get(key) { return structuredClone(Object.fromEntries((Array.isArray(key) ? key : [key]).map(name => [name, data[name]]))); },
    async set(value) {
      const delta = {};
      for (const [key, next] of Object.entries(value)) { delta[key] = { newValue: structuredClone(next) }; data[key] = structuredClone(next); }
      void changes.fire(delta, area);
    }, async remove(key) { delete data[key]; }
  };
}
function chromeMock() {
  const changes = event(), session = storage(changes, "session"), local = storage(changes, "local");
  const rules = [], created = [], tabs = new Map([[9, { id: 9, url: "chrome-extension://testextension/download.html" }]]);
  const chrome = { rules, created, tabData: tabs,
    runtime: { id: "testextension", getURL: value => `chrome-extension://testextension/${value}`, onMessage: event() },
    storage: { session, local, onChanged: changes },
    tabs: { onUpdated: event(), onRemoved: event(), async get(id) {
      if (id === 3) return { id, title: "Example video", url: "https://page.example/watch" };
      if (!tabs.has(id)) throw new Error("Closed tab"); return tabs.get(id);
    }, async update(id) { return this.get(id); }, async getCurrent() { return { id: 9 }; },
    async create(value) { const tab = { ...value, id: 9 + created.length }; tabs.set(tab.id, tab); created.push(tab); return tab; } },
    action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
    webRequest: { onBeforeSendHeaders: event(), onHeadersReceived: event(), onCompleted: event(), onErrorOccurred: event() },
    declarativeNetRequest: { async updateSessionRules({ removeRuleIds, addRules = [] }) {
      for (let i = rules.length - 1; i >= 0; i--) if (removeRuleIds.includes(rules[i].id)) rules.splice(i, 1);
      rules.push(...addRules);
    } }, downloads: { onChanged: event() }
  };
  chrome.runtime.sendMessage = message => new Promise((resolve, reject) => {
    chrome.runtime.onMessage.fire(message, { id: "testextension", url: "chrome-extension://testextension/download.html" }, resolve).catch(reject);
  });
  return chrome;
}
async function background(chrome) {
  globalThis.chrome = chrome;
  await import(`../player-inspector/background.js?test=${crypto.randomUUID()}`);
}

test("background captures opaque iframe playlists without retaining authentication headers", async () => {
  const chrome = chromeMock();
  try {
    await background(chrome);
    const request = { requestId: "1", tabId: 3, url: "https://cdn.example/opaque?token=PLACEHOLDER, statusCode: 200 };
    await chrome.webRequest.onBeforeSendHeaders.fire({ ...request, requestHeaders: [
      { name: "Referer", value: "https://player.example/" }, { name: "Cookie", value: "secret" }, { name: "Authorization", value: "secret" }
    ] });
    await chrome.webRequest.onHeadersReceived.fire({ ...request, responseHeaders: [{ name: "Content-Type", value: "application/vnd.apple.mpegurl" }] });
    await until(() => chrome.storage.session.data["streams:3"]);
    const [stream] = chrome.storage.session.data["streams:3"];
    assert.equal(stream.url, request.url);
    assert.deepEqual(stream.headers, { referer: "https://player.example/" });
    await chrome.tabs.onUpdated.fire(3, { status: "loading" });
    await until(() => !chrome.storage.session.data["streams:3"]);
  } finally { delete globalThis.chrome; }
});

test("concurrent Download clicks admit one manager and one asset; pause and closure retain pending jobs", async () => {
  const chrome = chromeMock(), send = message => chrome.runtime.sendMessage(message);
  try {
    await background(chrome);
    await Promise.all(Array.from({ length: 5 }, (_, i) => send({ type: "open", stream: { url: `https://cdn.example/video-${i}.m3u8` } })));
    assert.equal(chrome.created.length, 1);
    assert.equal(chrome.storage.local.data.jobs.length, 5);
    await send({ type: "runner-ready", tabId: 9 });
    const claims = await Promise.all(Array.from({ length: 10 }, () => send({ type: "claim-next", tabId: 9 })));
    const first = claims.find(result => result.job).job;
    assert.equal(claims.filter(result => result.job).length, 1);
    assert.equal((await send({ type: "claim-next", tabId: 42 })).job, null);
    await send({ type: "open", stream: { url: first.url } });
    assert.equal(chrome.storage.local.data.jobs.length, 5, "Repeated clicks must not duplicate a pending asset");
    await send({ type: "pause", paused: true });
    await send({ type: "finish", tabId: 9, id: first.id, state: "completed" });
    assert.equal((await send({ type: "claim-next", tabId: 9 })).job, null);
    await send({ type: "pause", paused: false });
    const second = (await send({ type: "claim-next", tabId: 9 })).job;
    assert.notEqual(second.id, first.id);
    chrome.tabData.delete(9);
    await chrome.tabs.onRemoved.fire(9);
    assert.equal(chrome.storage.local.data.queuePaused, true);
    assert.equal(chrome.storage.local.data.jobs.filter(job => job.state === "downloading").length, 0);
    assert.equal(chrome.storage.local.data.jobs.find(job => job.id === second.id).state, "queued");
  } finally { delete globalThis.chrome; }
});

test("fragment requests cannot crowd playlists out of capture storage or enter the asset queue", async () => {
  const chrome = chromeMock();
  try {
    await background(chrome);
    const base = "https://cdn.example.test/fixture/example-video/play/example-asset/";
    await chrome.webRequest.onHeadersReceived.fire({ requestId: "master", tabId: 3, url: `${base}master.txt`, statusCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "application/vnd.apple.mpegurl" }] });
    await until(() => chrome.storage.session.data["streams:3"]?.length === 1);
    for (let i = 0; i < 120; i++) await chrome.webRequest.onHeadersReceived.fire({ requestId: String(i), tabId: 3,
      url: `${base}seg-${i}-s720p-v1.woff2`, statusCode: 200, responseHeaders: [{ name: "Content-Type", value: "video/mp4" }] });
    assert.equal(chrome.storage.session.data["streams:3"].length, 1);
    assert.equal(chrome.storage.session.data["streams:3"][0].url, `${base}master.txt`);
    const response = await chrome.runtime.sendMessage({ type: "enqueue", streams: [{ url: `${base}init-s720p-v1.woff`, kind: "mp4", contentType: "video/mp4" }] });
    assert.match(response.error, /initialization file or media segment/);
    assert.equal(chrome.storage.local.data.jobs, undefined);
  } finally { delete globalThis.chrome; }
});

test("recovery retries are opt-in and incomplete assets retain their missing-segment report", async () => {
  const chrome = chromeMock(), send = message => chrome.runtime.sendMessage(message);
  try {
    await background(chrome);
    await send({ type: "enqueue", streams: [{ url: "https://fixture.example/video.m3u8" }] });
    await send({ type: "runner-ready", tabId: 9 });
    const first = (await send({ type: "claim-next", tabId: 9 })).job;
    assert.equal(first.options.allowMissing, false);
    await send({ type: "finish", tabId: 9, id: first.id, state: "failed", diagnostics: { stage: "segment", segment: 2, code: "EMPTY_MEDIA" } });
    await send({ type: "retry", id: first.id, allowMissing: true });
    const retry = (await send({ type: "claim-next", tabId: 9 })).job;
    assert.equal(retry.options.allowMissing, true);
    await send({ type: "finish", tabId: 9, id: retry.id, state: "incomplete", warning: "One unavailable segment",
      diagnostics: { stage: "recovery", missingCount: 1, skipped: [{ segment: 2, httpStatus: 404 }] } });
    await send({ type: "clear-finished" });
    const retained = chrome.storage.local.data.jobs.find(job => job.id === first.id);
    assert.equal(retained.state, "incomplete"); assert.equal(retained.diagnostics.missingCount, 1);
    await send({ type: "retry", id: first.id, allowMissing: false });
    assert.equal((await send({ type: "claim-next", tabId: 9 })).job.options.allowMissing, false);
  } finally { delete globalThis.chrome; }
});

test("manager waits for final save, assembles split audio/video, retains failures, and streams to disk", async () => {
  const fixture = await fixtures(), realFetch = globalThis.fetch;
  const elements = new Map();
  function makeElement() { return {
    value: "", textContent: "", disabled: false, hidden: true, max: 1, options: [{}, {}], events: new Map(),
    classList: { toggle() {} }, addEventListener(name, fn) { this.events.set(name, fn); },
    removeAttribute(name) { delete this[name]; }, append() {}, replaceChildren() {},
    async fire(name) { return this.events.get(name)?.({ target: this }); }
  }; }
  function element(id) { if (!elements.has(id)) elements.set(id, makeElement()); return elements.get(id); }
  const chrome = chromeMock(), saves = [], disks = [];
  let saveBlocked = true;
  chrome.downloads.download = async ({ url, filename }) => {
    const response = await realFetch(url);
    assert.equal(response.headers.get("content-type"), "video/mp4", "Disk-backed output must not be exported with an empty/text MIME type");
    assert.ok(filename.endsWith(".mp4"));
    saves.push({ data: new Uint8Array(await response.arrayBuffer()), filename }); return saves.length;
  };
  chrome.downloads.search = async ({ id }) => [{ id, state: saveBlocked ? "in_progress" : "complete" }];
  chrome.downloads.cancel = async () => {};
  await background(chrome);
  const staging = new Map();
  const temporaryDirectory = {
    async getFileHandle(name) {
      const sink = bufferSink(); staging.set(name, sink);
      return {
        async createWritable() { return {
          async write(value) { if (value.type === "write") await sink.patch(value.position, value.data); else await sink.write(value); },
          async close() { await sink.close(); }, async abort() {}
        }; },
        async getFile() { return new Blob([sink.data()]); }
      };
    },
    async *entries() { for (const name of staging.keys()) yield [name, { kind: "file" }]; },
    async removeEntry(name) { staging.delete(name); }
  };
  Object.defineProperty(navigator, "storage", { configurable: true, value: {
    async getDirectory() { return { async getDirectoryHandle() { return temporaryDirectory; } }; }
  } });
  globalThis.document = { getElementById: element, createElement: makeElement };
  globalThis.window = { addEventListener() {}, async showDirectoryPicker() {
    return { name: "Test output", async getFileHandle(name, options) {
      if (!options?.create) throw new DOMException("Not found", "NotFoundError");
      return { async createWritable() {
        const sink = bufferSink();
        return { async write(value) { if (value.type === "write") await sink.patch(value.position, value.data); else await sink.write(value); },
          async close() { await sink.close(); disks.push(sink.data()); }, async abort() {} };
      } };
    } };
  } };
  globalThis.fetch = (url, options = {}) => {
    const headers = new Headers(options.headers);
    for (const rule of chrome.rules) for (const header of rule.action.requestHeaders) headers.set(header.header, header.value);
    return fixture.fetcher(url, { ...options, headers });
  };
  vm.runInThisContext(await fs.readFile("player-inspector/vendor/mux.js", "utf8"));
  for (const [id, value] of Object.entries({ format: "mp4", quality: "best", workers: "3", filename: "sample", "save-mode": "downloads" })) element(id).value = value;
  try {
    await chrome.storage.local.set({ queueSaveMode: "disk" });
    await import(`../player-inspector/download.js?test=${crypto.randomUUID()}`);
    assert.equal(element("save-mode").value, "downloads", "Upgrade must replace the old large-file folder workaround with the Downloads default");
    await chrome.runtime.sendMessage({ type: "enqueue", streams: [
      { url: `${fixture.base}/gated.m3u8`, headers: { referer: "https://player.example/watch", origin: "https://player.example" } },
      { url: `${fixture.base}/split-master.m3u8` }, { url: `${fixture.base}/bad.m3u8` }
    ] });
    await until(() => saves.length === 1);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(!fixture.requests.some(request => request.path === "/split-master.m3u8"));
    assert.equal(chrome.storage.local.data.jobs.filter(job => job.state === "downloading").length, 1);
    saveBlocked = false;
    await chrome.downloads.onChanged.fire({ id: 1, state: { current: "complete" } });
    await until(() => chrome.storage.local.data.jobs.filter(job => job.state === "completed").length === 2
      && chrome.storage.local.data.jobs.some(job => job.state === "failed") && element("cancel").disabled);
    assert.equal(saves.length, 2);
    assert.match(chrome.storage.local.data.jobs.find(job => job.state === "failed").error, /Encrypted HLS/);
    assert.equal(chrome.rules.length, 0);
    assert.equal(staging.size, 0, "Temporary files must be removed once Chrome finishes saving");
    for (let i = 0; i < saves.length; i++) {
      const file = path.join(fixture.directory, `ui-${i}.mp4`);
      await fs.writeFile(file, saves[i].data); await verifySeeking(file);
    }
    assert.equal(element("start").disabled, false);
    await element("choose-folder").fire("click");
    element("source").value = `${fixture.base}/wrapped.m3u8`;
    await element("start").fire("click");
    await until(() => disks.length === 1 && element("cancel").disabled);
    const output = path.join(fixture.directory, "disk.mp4");
    await fs.writeFile(output, disks[0]); await verifySeeking(output);
    assert.equal(chrome.storage.local.data.jobs.filter(job => job.state === "completed").length, 3);
  } finally {
    globalThis.fetch = realFetch;
    for (const key of ["chrome", "document", "window", "muxjs"]) delete globalThis[key];
    delete navigator.storage;
    await fixture.close();
  }
});
