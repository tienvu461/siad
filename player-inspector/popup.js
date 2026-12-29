import { groupStreams } from "./lib/detection.js";

const $ = id => document.getElementById(id);
let tabId;
let refreshVersion = 0;
async function message(value) {
  const response = await chrome.runtime.sendMessage(value);
  if (response?.error) throw new Error(response.error);
  return response;
}
function streamRow(stream, primary = false) {
  const row = document.createElement("div"); row.className = primary ? "" : "stream-alternative";
  const kind = document.createElement("span"); kind.className = "pill";
  kind.textContent = [stream.kind.toUpperCase(), stream.label, stream.quality].filter(Boolean).join(" · ");
  const url = document.createElement("p"); url.className = "url"; url.textContent = stream.url;
  const button = document.createElement("button");
  button.textContent = stream.kind === "dash" ? "DASH · detection only" : stream.kind === "mp4" ? "Queue MP4"
    : stream.role === "audio" ? "Queue audio track only" : stream.role === "video" ? "Queue video track only" : "Add to download queue";
  button.disabled = stream.kind === "dash";
  button.addEventListener("click", async () => {
    try { await message({ type: "open", stream }); button.textContent = "Added to queue"; }
    catch (error) { showError(error); }
  });
  row.append(kind, url, button);
  return row;
}
async function refresh() {
  const version = ++refreshVersion;
  try {
    const result = await message({ type: "list", tabId });
    if (version !== refreshVersion) return;
    const groups = groupStreams(result.streams);
    $("streams").replaceChildren();
    $("count").textContent = `${groups.length} source${groups.length === 1 ? "" : "s"}`;
    if (!groups.length) $("status").textContent = "No full-video streams yet. Reload the video page and press Play.";
    else $("status").textContent = "";
    for (const group of groups) {
      const card = document.createElement("article");
      const title = document.createElement("h2"); title.textContent = group.primary.title || "Video";
      card.append(title, streamRow(group.primary, true));
      if (group.alternatives.length) {
        const details = document.createElement("details"), summary = document.createElement("summary");
        summary.textContent = `Other playlists and tracks (${group.alternatives.length})`;
        details.append(summary, ...group.alternatives.map(stream => streamRow(stream)));
        card.append(details);
      }
      if (group.fragments.length) {
        const details = document.createElement("details"), summary = document.createElement("summary");
        summary.textContent = `Initialization and media fragments (${group.fragments.length})`;
        details.append(summary);
        for (const fragment of group.fragments) {
          const url = document.createElement("p"); url.className = "url"; url.textContent = fragment.url; details.append(url);
        }
        card.append(details);
      }
      $("streams").append(card);
    }
  } catch (error) { showError(error); }
}
function showError(error) { $("status").textContent = error.message; }
$("refresh").addEventListener("click", refresh);
$("clear").addEventListener("click", async () => {
  try { await message({ type: "clear", tabId }); await refresh(); } catch (error) { showError(error); }
});
$("manual").addEventListener("click", () => message({ type: "open", stream: {} }).catch(showError));
const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
tabId = tab?.id;
await refresh();
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes[`streams:${tabId}`]) refresh();
});
