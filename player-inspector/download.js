import { httpURL, resolvePlaylist, safeFilename } from "./lib/hls.js";
import { downloadSegments, requestWithRetry } from "./lib/download.js";
import { createStagedSink, clearAbandonedStaging } from "./lib/staging.js";
import { videoDownloadFile } from "./lib/output.js";

const $ = id => document.getElementById(id);
let active = null, blobURL = null, currentTab, directory = null, isManager = false, pumping = false, paused = false;
function setBusy(value) {
  // Adding work stays available while one asset runs.
  $("save-mode").disabled = value;
  $("choose-folder").disabled = value;
  $("cancel").disabled = !value;
}
function status(phase, text, error = false) {
  $("phase").textContent = phase;
  $("status").textContent = text;
  $("status").classList.toggle("error", error);
}
async function message(value) {
  const response = await chrome.runtime.sendMessage({ ...value, tabId: currentTab?.id });
  if (response?.error) throw new Error(response.error);
  return response;
}
function queueEntries() {
  return $("queue").value.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
}
function revokeBlob() {
  if (blobURL) URL.revokeObjectURL(blobURL);
  blobURL = null;
  $("save-again").hidden = true;
  $("save-again").removeAttribute("href");
}

async function saveWithChrome(url, filename, signal) {
  signal.throwIfAborted();
  let id;
  let inspect, completionCleanup;
  const completion = new Promise((resolve, reject) => {
    inspect = item => {
      if (item.id !== id) return;
      const state = item.state?.current || item.state;
      if (state === "complete") resolve();
      if (state === "interrupted") reject(new Error("Chrome could not save the file. It remains in the queue."));
    };
    chrome.downloads.onChanged.addListener(inspect);
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    completionCleanup = () => signal.removeEventListener("abort", abort);
  });
  // Attach a handler before awaiting chrome.downloads.download, so cancellation
  // cannot create an unhandled promise rejection during the Save As dialog.
  completion.catch(() => {});
  let started = false;
  try {
    id = await chrome.downloads.download({ url, filename, conflictAction: "uniquify", saveAs: false });
    started = true;
    if (signal.aborted) { await chrome.downloads.cancel(id).catch(() => {}); signal.throwIfAborted(); }
    const [item] = await chrome.downloads.search({ id });
    if (item) inspect(item);
    await completion;
  } finally {
    chrome.downloads.onChanged.removeListener(inspect);
    completionCleanup?.();
    if (started && signal.aborted) await chrome.downloads.cancel(id).catch(() => {});
  }
}
async function makeSink({ file, directory, filename, signal }) {
  if (file || directory) {
    const handle = file || await directory.getFileHandle(filename, { create: true });
    const stream = await handle.createWritable();
    return { write: data => stream.write(data), patch: (position, data) => stream.write({ type: "write", position, data }),
      close: () => stream.close(), abort: () => stream.abort() };
  }
  return createStagedSink({ signal, save: async file => {
    signal.throwIfAborted();
    revokeBlob();
    blobURL = URL.createObjectURL(videoDownloadFile(file, filename));
    status("Saving", "The video is assembled. Saving it to Chrome's Downloads location…");
    try { await saveWithChrome(blobURL, filename, signal); }
    finally { revokeBlob(); }
  } });
}

async function playbackHeaders(values) {
  const ruleId = currentTab.id + 1;
  const addRules = [];
  if (values) {
    const headers = [];
    const referer = values.referer || "", origin = values.origin || "";
    if (referer) headers.push({ header: "Referer", operation: "set", value: httpURL(referer) });
    if (origin) headers.push({ header: "Origin", operation: "set", value: new URL(httpURL(origin)).origin });
    if (headers.length) addRules.push({ id: ruleId, priority: 1, action: { type: "modifyHeaders", requestHeaders: headers },
      condition: { initiatorDomains: [chrome.runtime.id], resourceTypes: ["xmlhttprequest"] } });
  }
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId], addRules });
}

async function unusedQueueFilename(directory, name, extension) {
  const filename = safeFilename(name, extension);
  for (let n = 1; n < 10000; n++) {
    const candidate = n === 1 ? filename : filename.replace(new RegExp(`\\.${extension}$`), `-${n}.${extension}`);
    try { await directory.getFileHandle(candidate); }
    catch (error) { if (error.name === "NotFoundError") return candidate; throw error; }
  }
  throw new Error("Could not find an unused filename in the chosen folder.");
}

async function perform(job, destination) {
  const { url, options } = job;
  const signal = active.signal;
  signal.throwIfAborted();
  $("progress").removeAttribute("value");
  $("amount").textContent = "";
  status("Reading playlist", "Resolving the playlist and selected quality…");
  const direct = job.kind === "mp4" || /\.mp4(?:\?|$)/i.test(url);
  let playlist;
  if (!direct) playlist = await resolvePlaylist(url,
    input => requestWithRetry(input, { signal }),
    variants => options.quality === "lowest" ? variants.at(-1) : variants[0]);
  const extension = direct ? "mp4" : options.format;
  const name = !direct && options.allowMissing ? `${String(options.filename).replace(/\.(mp4|ts)$/i, "")}.recovered` : options.filename;
  const filename = destination.directory
    ? await unusedQueueFilename(destination.directory, name, extension)
    : safeFilename(name, extension);
  const sink = await makeSink({ ...destination, filename, signal });
  let outcome = { skipped: [] };
  if (direct) {
    try {
      status("Downloading", "Fetching the direct MP4 (up to 128 MiB)…");
      const data = await requestWithRetry(url, { signal, binary: true });
      // Reject HTML/error responses with HTTP 200 rather than saving them as video.
      if (data.length < 12 || String.fromCharCode(...data.subarray(4, 8)) !== "ftyp") throw new Error("The URL did not return an MP4 file.");
      signal.throwIfAborted();
      await sink.write(data);
      await sink.close();
    } catch (error) { await sink.abort().catch(() => {}); throw error; }
  } else {
    const total = playlist.segments.length + (playlist.audio?.segments.length || 0);
    status("Downloading", `${total} segments${playlist.audio ? " · video + audio" : ""} · ${(playlist.duration / 60).toFixed(1)} minutes`);
    $("progress").max = total;
    $("progress").value = 0;
    outcome = await downloadSegments(playlist, { ...options, signal, sink, Transmuxer: globalThis.muxjs?.mp4.Transmuxer,
      onProgress: ({ completed, total, bytes, skipped = 0 }) => {
        $("progress").value = completed;
        $("amount").textContent = `${completed} / ${total} · ${(bytes / 1048576).toFixed(1)} MiB`;
        status("Downloading", skipped ? `Downloading available segments; ${skipped} unavailable. The output will be marked incomplete.` : "Downloading and assembling segments in playlist order…");
      }
    });
  }
  $("progress").value = $("progress").max || 1;
  status(outcome.skipped.length ? "Saved incomplete" : "Saved", outcome.skipped.length ? `${filename} — ${outcome.skipped.length} source segments were unavailable.` : filename);
  return outcome;
}

async function addToQueue(bulk = false) {
  try {
    const urls = bulk ? queueEntries() : [$("source").value.trim()];
    if (!urls.length) throw new Error("Add at least one URL.");
    const options = { format: $("format").value, workers: Number($("workers").value), quality: $("quality").value,
      filename: $("filename").value || "video", allowMissing: $("allow-missing").checked === true };
    await message({ type: "enqueue", streams: urls.map((url, index) => ({ url: httpURL(url),
      title: options.filename, options: { ...options, filename: bulk ? `${options.filename}-${index + 1}` : options.filename },
      headers: { referer: $("referer").value.trim(), origin: $("origin").value.trim() }
    })) });
    if (bulk) { $("queue").value = ""; await chrome.storage.local.set({ queueDraft: "" }); }
    if (!active) status("Queued", "The asset is in the shared queue.");
    await refreshQueue();
    await pump();
  } catch (error) { if (!active) status("Could not queue", error.message, true); }
}

async function refreshQueue() {
  const state = await message({ type: "queue-state" });
  paused = state.paused;
  $("queue-pause").textContent = paused ? "Resume queue" : "Pause queue";
  const waiting = state.jobs.filter(job => job.state === "queued").length;
  $("queue-count").textContent = `${waiting} waiting · ${state.jobs.some(job => job.state === "downloading") ? "1 active" : "0 active"}`;
  $("jobs").replaceChildren();
  for (const job of state.jobs.toReversed()) {
    const card = document.createElement("article");
    const title = document.createElement("strong"); title.textContent = job.options.filename;
    const stateLabel = document.createElement("span"); stateLabel.className = "pill"; stateLabel.textContent = job.state;
    const heading = document.createElement("div"); heading.className = "progress-heading"; heading.append(title, stateLabel);
    const url = document.createElement("p"); url.className = "url"; url.textContent = job.url;
    card.append(heading, url);
    if (job.error) { const error = document.createElement("p"); error.textContent = job.error; card.append(error); }
    if (job.warning) { const warning = document.createElement("p"); warning.className = "warning"; warning.textContent = job.warning; card.append(warning); }
    if (job.diagnostics) {
      const details = document.createElement("details"), summary = document.createElement("summary"), text = document.createElement("p");
      summary.textContent = "Request details"; text.className = "url";
      const info = job.diagnostics;
      text.textContent = [info.stage, info.segment ? `segment ${info.segment}/${info.totalSegments}` : "", info.httpStatus ? `HTTP ${info.httpStatus}` : "",
        info.contentType || "", info.bodyBytes !== undefined ? `${info.bodyBytes} response bytes` : "", info.url || ""].filter(Boolean).join(" · ");
      const exportButton = document.createElement("button"); exportButton.className = "secondary"; exportButton.textContent = "Export download report";
      exportButton.addEventListener("click", () => {
        const url = URL.createObjectURL(new Blob([JSON.stringify({ url: job.url, state: job.state, error: job.error, warning: job.warning, details: info }, null, 2)], { type: "application/json" }));
        const link = document.createElement("a"); link.href = url; link.download = "stream-collector-report.json"; link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60000);
      });
      details.append(summary, text, exportButton); card.append(details);
    }
    if (job.state !== "downloading") {
      const actions = document.createElement("div"); actions.className = "toolbar";
      for (const [label, type, recovery] of [["failed", "cancelled", "incomplete"].includes(job.state) ? ["Retry", "retry", false] : null,
        ["failed", "incomplete"].includes(job.state) && (!job.diagnostics?.stage || ["segment", "recovery"].includes(job.diagnostics.stage))
          ? ["Retry with recovery", "retry", true] : null, ["Remove", "remove-job"]].filter(Boolean)) {
        const button = document.createElement("button"); button.textContent = label; button.className = "secondary";
        button.addEventListener("click", async () => {
          try { await message({ type, id: job.id, ...(recovery !== undefined ? { allowMissing: recovery } : {}) }); await refreshQueue(); await pump(); }
          catch (error) { if (!active) status("Queue update failed", error.message, true); }
        });
        actions.append(button);
      }
      card.append(actions);
    }
    $("jobs").append(card);
  }
  return state;
}

async function pump() {
  if (!isManager || pumping) return;
  pumping = true;
  try {
    // A second extension tab cannot claim an asset: background transactions
    // atomically enforce one registered runner and one downloading job.
    while (true) {
      if ($("save-mode").value === "disk" && !directory) {
        status("Choose a folder", "Choose an output folder or select Chrome Downloads to start the queue.");
        break;
      }
      const { job } = await message({ type: "claim-next" });
      if (!job) break;
      active = new AbortController();
      setBusy(true);
      revokeBlob();
      let state = "completed", failure = "", warning = "", diagnostics = null;
      try {
        await playbackHeaders(job.headers);
        const result = await perform(job, { directory: $("save-mode").value === "disk" ? directory : null });
        if (result.skipped.length) {
          state = "incomplete";
          warning = `Incomplete video: ${result.skipped.length} source segments were unavailable (${result.skipped.reduce((sum, item) => sum + item.durationSeconds, 0).toFixed(1)} seconds).`;
          diagnostics = { stage: "recovery", missingCount: result.skipped.length, skipped: result.skipped };
        }
      } catch (error) {
        const cancelled = error.name === "AbortError";
        state = cancelled ? "cancelled" : "failed";
        failure = error.message;
        diagnostics = error.details || null;
        status(cancelled ? "Cancelled" : "Download stopped", failure, !cancelled);
        $("progress").value = 0;
      } finally {
        await playbackHeaders(null).catch(() => {});
        // A job holds the global slot through remuxing AND final file save.
        await message({ type: "finish", id: job.id, state, error: failure, warning, diagnostics });
        active = null;
        setBusy(false);
      }
      await refreshQueue();
    }
  } catch (error) { status("Queue stopped", error.message, true); }
  finally { pumping = false; active = null; setBusy(false); }
}

$("start").addEventListener("click", () => addToQueue(false));
$("queue-start").addEventListener("click", () => addToQueue(true));
$("cancel").addEventListener("click", () => active?.abort(new DOMException("Download cancelled", "AbortError")));
$("queue").addEventListener("input", () => chrome.storage.local.set({ queueDraft: $("queue").value }));
$("choose-folder").addEventListener("click", async () => {
  try {
    directory = await window.showDirectoryPicker({ mode: "readwrite" });
    $("folder-name").textContent = directory.name;
    $("save-mode").value = "disk";
    await chrome.storage.local.set({ queueSaveMode: "disk" });
    await pump();
  } catch (error) { if (error.name !== "AbortError") status("Folder unavailable", error.message, true); }
});
$("save-mode").addEventListener("change", async () => { await chrome.storage.local.set({ queueSaveMode: $("save-mode").value }); await pump(); });
$("queue-pause").addEventListener("click", async () => {
  try { await message({ type: "pause", paused: !paused }); await refreshQueue(); await pump(); }
  catch (error) { if (!active) status("Queue update failed", error.message, true); }
});
$("queue-clear").addEventListener("click", async () => { await message({ type: "clear-finished" }); await refreshQueue(); });
$("queue-add").addEventListener("click", async () => {
  try {
    const url = httpURL($("source").value.trim());
    $("queue").value = [$("queue").value.trim(), url].filter(Boolean).join("\n");
    await chrome.storage.local.set({ queueDraft: $("queue").value });
  } catch (error) { status("Check URL", error.message, true); }
});
$("queue-import").addEventListener("click", () => $("queue-file").click());
$("queue-file").addEventListener("change", async event => {
  try {
    const file = event.target.files[0];
    if (!file) return;
    if (file.size > 1024 * 1024) throw new Error("Queue files must be smaller than 1 MiB.");
    $("queue").value = [$("queue").value.trim(), (await file.text()).replace(/^\uFEFF/, "").trim()].filter(Boolean).join("\n");
    await chrome.storage.local.set({ queueDraft: $("queue").value });
  } catch (error) { status("Import failed", error.message, true); }
  finally { event.target.value = ""; }
});
$("queue-export").addEventListener("click", async () => {
  const state = await message({ type: "queue-state" });
  const text = state.jobs.filter(job => ["queued", "downloading", "failed", "incomplete"].includes(job.state)).map(job => job.url).join("\n");
  const url = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
  const link = document.createElement("a"); link.href = url; link.download = "pending-playlists.txt"; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
});
window.addEventListener("beforeunload", event => { if (active) { event.preventDefault(); event.returnValue = ""; } });
window.addEventListener("pagehide", revokeBlob);

try {
  currentTab = await chrome.tabs.getCurrent();
  const outputPreferences = await chrome.storage.local.get(["queueSaveMode", "downloadsStagingVersion"]);
  if (outputPreferences.downloadsStagingVersion !== 1) {
    // Older releases required a folder for large outputs. The new disk-backed
    // Downloads mode replaces that workaround as the upgrade default.
    outputPreferences.queueSaveMode = "downloads";
    await chrome.storage.local.set({ queueSaveMode: "downloads", downloadsStagingVersion: 1 });
  }
  $("save-mode").value = outputPreferences.queueSaveMode || "downloads";
  $("queue").value = (await chrome.storage.local.get("queueDraft")).queueDraft || "";
  if (!("showDirectoryPicker" in window)) {
    $("save-mode").value = "downloads";
    $("save-mode").options[1].disabled = true;
    $("choose-folder").disabled = true;
  }
  isManager = (await message({ type: "runner-ready" })).manager;
  if (isManager) await clearAbandonedStaging().catch(() => {});
  await refreshQueue();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.jobs || changes.queuePaused)) {
      refreshQueue().then(() => pump()).catch(error => { if (!active) status("Queue update failed", error.message, true); });
    }
  });
  await pump();
} catch (error) { status("Setup failed", error.message, true); }
