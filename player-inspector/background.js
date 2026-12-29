import { mediaKind, isMediaFragmentURL, groupStreams } from "./lib/detection.js";
import { httpURL } from "./lib/hls.js";

// Capture only metadata, never playback response bodies or authorization/cookie
// headers. Chrome's observer runs independently of the page and DevTools.
const requests = new Map();
let updates = Promise.resolve();
function serial(task) { updates = updates.then(task).catch(error => console.warn(error.message)); return updates; }
const keyFor = tabId => `streams:${tabId}`;
let queueUpdates = Promise.resolve();
function queueTransaction(task) {
  const result = queueUpdates.then(task);
  queueUpdates = result.catch(() => {});
  return result;
}
const managerURL = () => chrome.runtime.getURL("download.html");
async function queueState() {
  const state = await chrome.storage.local.get(["jobs", "queuePaused"]);
  return { jobs: state.jobs || [], paused: !!state.queuePaused };
}
async function ensureManager() {
  const { runnerTabId } = await chrome.storage.session.get("runnerTabId");
  const tab = Number.isInteger(runnerTabId) ? await chrome.tabs.get(runnerTabId).catch(() => null) : null;
  if (tab?.url?.startsWith(managerURL())) {
    await chrome.tabs.update(tab.id, { active: true });
    return tab.id;
  }
  const created = await chrome.tabs.create({ url: managerURL() });
  await chrome.storage.session.set({ runnerTabId: created.id });
  return created.id;
}
async function enqueue(streams) {
  const { jobs } = await queueState();
  if (!Array.isArray(streams) || !streams.length || streams.length > 200) throw new Error("Add between 1 and 200 assets.");
  const prepared = streams.map(stream => {
    const url = httpURL(stream.url);
    const kind = mediaKind(url, stream.contentType) || stream.kind || (isMediaFragmentURL(url) ? "fragment" : "hls");
    if (kind === "fragment" || kind === "mp4" && isMediaFragmentURL(url)) {
      throw new Error("This URL is an initialization file or media segment. Queue its HLS playlist instead.");
    }
    const options = stream.options || {};
    const workers = Number(options.workers ?? 8);
    if (!Number.isInteger(workers) || workers < 1 || workers > 12) throw new Error("Parallel segments must be between 1 and 12.");
    return { id: crypto.randomUUID(), url, kind, title: stream.title || "video",
      headers: { referer: stream.headers?.referer || "", origin: stream.headers?.origin || "" },
      options: { workers, format: options.format === "ts" ? "ts" : "mp4", quality: options.quality === "lowest" ? "lowest" : "best",
        filename: options.filename || stream.title || "video", allowMissing: options.allowMissing === true }, state: "queued", created: Date.now() };
  });
  const ids = [];
  for (const job of prepared) {
    const duplicate = jobs.find(item => ["queued", "downloading"].includes(item.state) && item.url === job.url
      && JSON.stringify({ ...item.options, allowMissing: !!item.options.allowMissing }) === JSON.stringify(job.options));
    if (duplicate) ids.push(duplicate.id);
    else { jobs.push(job); ids.push(job.id); }
  }
  if (jobs.filter(job => ["queued", "downloading"].includes(job.state)).length > 200) throw new Error("The queue is full (200 pending assets).");
  // Retain pending/failed jobs and a small completed history.
  const recent = new Set(jobs.filter(job => ["completed", "cancelled"].includes(job.state)).slice(-50).map(job => job.id));
  await chrome.storage.local.set({ jobs: jobs.filter(job => !["completed", "cancelled"].includes(job.state) || recent.has(job.id)), queuePaused: false });
  await ensureManager();
  return { ids };
}

chrome.webRequest.onBeforeSendHeaders.addListener(details => {
  if (details.tabId < 0 || details.initiator === chrome.runtime.getURL("").replace(/\/$/, "")) return;
  const headers = {};
  for (const header of details.requestHeaders || []) {
    if (["referer", "origin"].includes(header.name.toLowerCase())) headers[header.name.toLowerCase()] = header.value;
  }
  requests.set(details.requestId, headers);
  if (requests.size > 2000) requests.delete(requests.keys().next().value);
}, { urls: ["http://*/*", "https://*/*"] }, ["requestHeaders", "extraHeaders"]);

chrome.webRequest.onHeadersReceived.addListener(details => {
  if (details.tabId < 0 || details.statusCode < 200 || details.statusCode >= 300
    || details.initiator === chrome.runtime.getURL("").replace(/\/$/, "")) return;
  const contentType = details.responseHeaders?.find(header => header.name.toLowerCase() === "content-type")?.value || "";
  const kind = mediaKind(details.url, contentType);
  if (!kind || kind === "fragment") return;
  const headers = requests.get(details.requestId) || {};
  serial(async () => {
    const tab = await chrome.tabs.get(details.tabId).catch(() => null);
    if (!tab) return;
    const key = keyFor(details.tabId);
    const streams = (await chrome.storage.session.get(key))[key] || [];
    const existing = streams.find(stream => stream.url === details.url);
    const value = { url: details.url, kind, contentType, headers, title: tab.title || "video",
      pageURL: tab.url || details.initiator || "", updated: Date.now() };
    if (existing) Object.assign(existing, value);
    else streams.push(value);
    await chrome.storage.session.set({ [key]: streams.slice(-100) });
    await chrome.action.setBadgeText({ tabId: details.tabId, text: String(groupStreams(streams).length) });
    await chrome.action.setBadgeBackgroundColor({ tabId: details.tabId, color: "#3957db" });
  });
}, { urls: ["http://*/*", "https://*/*"] }, ["responseHeaders"]);

const cleanupRequest = details => requests.delete(details.requestId);
chrome.webRequest.onCompleted.addListener(cleanupRequest, { urls: ["http://*/*", "https://*/*"] });
chrome.webRequest.onErrorOccurred.addListener(cleanupRequest, { urls: ["http://*/*", "https://*/*"] });
chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (change.status === "loading") serial(async () => {
    await chrome.storage.session.remove(keyFor(tabId));
    await chrome.action.setBadgeText({ tabId, text: "" });
  });
});
chrome.tabs.onRemoved.addListener(tabId => serial(async () => {
  await chrome.storage.session.remove(keyFor(tabId));
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [tabId + 1] });
}));
chrome.tabs.onRemoved.addListener(tabId => queueTransaction(async () => {
  const { runnerTabId } = await chrome.storage.session.get("runnerTabId");
  if (runnerTabId !== tabId) return;
  const { jobs } = await queueState();
  for (const job of jobs) if (job.state === "downloading") { job.state = "queued"; job.error = "Download tab closed; restart this asset from the beginning."; }
  await chrome.storage.local.set({ jobs, queuePaused: true });
  await chrome.storage.session.remove("runnerTabId");
}).catch(error => console.warn(error.message)));

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) return;
  const handle = async () => {
    if (message.type === "list") {
      const key = keyFor(message.tabId);
      return { streams: (await chrome.storage.session.get(key))[key] || [] };
    }
    if (message.type === "clear") {
      await serial(async () => {
        await chrome.storage.session.remove(keyFor(message.tabId));
        await chrome.action.setBadgeText({ tabId: message.tabId, text: "" });
      });
      return {};
    }
    if (message.type === "open") return queueTransaction(() => message.stream?.url ? enqueue([message.stream]) : ensureManager().then(() => ({})));
    if (message.type === "enqueue") return queueTransaction(() => enqueue(message.streams));
    if (message.type === "queue-state") return queueTransaction(queueState);
    if (["runner-ready", "claim-next", "finish", "pause", "retry", "remove-job", "clear-finished"].includes(message.type)) {
      return queueTransaction(async () => {
        const state = await queueState();
        const { jobs } = state;
        let { runnerTabId } = await chrome.storage.session.get("runnerTabId");
        if (message.type === "runner-ready" && !Number.isInteger(runnerTabId) && sender.url.startsWith(managerURL())) {
          const tab = await chrome.tabs.get(message.tabId).catch(() => null);
          if (tab?.url?.startsWith(managerURL())) {
            runnerTabId = tab.id;
            await chrome.storage.session.set({ runnerTabId });
          }
        }
        if (["runner-ready", "claim-next", "finish"].includes(message.type)) {
          if (message.tabId !== runnerTabId || !sender.url.startsWith(managerURL())) return { manager: false, job: null };
        }
        if (message.type === "runner-ready") {
          // A tab reload or browser restart loses the previous writer. Restart
          // its job before allowing the one registered runner to claim work.
          for (const job of jobs) if (job.state === "downloading") { job.state = "queued"; delete job.owner; }
          await chrome.storage.local.set({ jobs });
          return { manager: true };
        }
        if (message.type === "claim-next") {
          if (state.paused || jobs.some(job => job.state === "downloading")) return { job: null };
          const job = jobs.find(job => job.state === "queued");
          if (job) { job.state = "downloading"; job.owner = runnerTabId; delete job.error; delete job.warning; delete job.diagnostics; await chrome.storage.local.set({ jobs }); }
          return { job: job || null };
        }
        if (message.type === "finish") {
          const job = jobs.find(job => job.id === message.id);
          if (!job || job.state !== "downloading" || job.owner !== runnerTabId) throw new Error("This asset is not owned by the active download tab.");
          job.state = ["completed", "incomplete", "cancelled", "failed"].includes(message.state) ? message.state : "failed";
          job.error = String(message.error || ""); job.warning = String(message.warning || "");
          job.diagnostics = message.diagnostics || null; delete job.owner;
          await chrome.storage.local.set({ jobs }); return {};
        }
        if (message.type === "pause") {
          await chrome.storage.local.set({ queuePaused: !!message.paused });
          if (!message.paused) await ensureManager();
          return {};
        }
        if (message.type === "clear-finished") {
          await chrome.storage.local.set({ jobs: jobs.filter(job => !["completed", "cancelled"].includes(job.state)) }); return {};
        }
        const job = jobs.find(job => job.id === message.id);
        if (!job || job.state === "downloading") throw new Error("Cancel the active asset before changing it.");
        if (message.type === "retry") {
          if (message.allowMissing !== undefined) job.options.allowMissing = message.allowMissing === true;
          job.state = "queued"; delete job.error;
          await chrome.storage.local.set({ jobs, queuePaused: false }); await ensureManager();
        } else await chrome.storage.local.set({ jobs: jobs.filter(item => item.id !== message.id) });
        return {};
      });
    }
    throw new Error("Unknown extension message.");
  };
  handle().then(respond, error => respond({ error: error.message }));
  return true;
});
