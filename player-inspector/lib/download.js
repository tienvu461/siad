import { httpURL, unwrapSegment, checkMP4, checkTSCodecs } from "./hls.js";
import { IndexedMP4Writer } from "./mp4.js";

export const MAX_SEGMENT_BYTES = 128 * 1024 * 1024;

export class DownloadFailure extends Error {
  constructor(message, details = {}) { super(message); this.name = "DownloadFailure"; this.details = details; }
}
export function recoverableSegmentFailure(error) {
  const info = error.details || {};
  if (info.stage !== "segment") return false;
  return [404, 410].includes(info.httpStatus) || ["EMPTY_MEDIA", "INVALID_TS", "TRUNCATED_TS", "NON_MEDIA_RESPONSE"].includes(info.code);
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export async function requestWithRetry(url, { signal, range, binary = false, validate,
  attempts = 4, timeout = 40000, fetcher = fetch, onRetry = () => {}, stage = binary ? "segment" : "playlist" } = {}) {
  let last, details;
  for (let attempt = 0; attempt < attempts; attempt++) {
    signal?.throwIfAborted();
    details = { stage, url, attempt: attempt + 1 };
    try {
      const response = await fetcher(httpURL(url), {
        credentials: "include", cache: "no-store", redirect: "follow",
        signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeout)]),
        headers: range ? { Range: `bytes=${range.start}-${range.end}` } : {}
      });
      Object.assign(details, { responseURL: response.url || url, httpStatus: response.status,
        contentType: response.headers.get("content-type") || "" });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`HTTP ${response.status}. ${[401, 403].includes(response.status)
          ? "Play the video again to capture a fresh URL; the server may require its original session."
          : [404, 410].includes(response.status) ? `The ${stage} URL is unavailable. Capture a fresh stream URL; recovery mode can only continue past missing individual segments.` : "Request failed."}`);
      }
      if (range) {
        const match = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/.exec(response.headers.get("content-range") || "");
        if (response.status !== 206 || !match || Number(match[1]) !== range.start || Number(match[2]) !== range.end) {
          await response.body?.cancel();
          throw new Error("Server did not honor the requested byte range.");
        }
      }
      // Consume inside the retry/timeout boundary, including text responses.
      const limit = binary ? MAX_SEGMENT_BYTES : 4 * 1024 * 1024;
      const chunks = [];
      let size = 0;
      const reader = response.body?.getReader();
      if (reader) try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > limit) throw new Error(`Response exceeds the ${limit / 1024 / 1024} MiB limit.`);
          chunks.push(part.value);
        }
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
      if (range && size !== range.end - range.start + 1) throw new Error("Incomplete byte-range response.");
      const data = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.length; }
      if (binary) {
        details.bodyBytes = size;
        try { return validate ? validate(data) : data; }
        catch (error) {
          details.code = error.code || "INVALID_MEDIA";
          details.prefixHex = Array.from(data.subarray(0, 32), value => value.toString(16).padStart(2, "0")).join("");
          throw error;
        }
      }
      const text = new TextDecoder().decode(data);
      return { url: response.url, text: async () => text };
    } catch (error) {
      signal?.throwIfAborted();
      last = error;
      if (attempt + 1 < attempts) {
        onRetry(attempt + 1);
        await delay(1000 * 2 ** attempt, signal);
      }
    }
  }
  throw new DownloadFailure(`${stage === "playlist" ? "Playlist" : stage === "initialization" ? "Initialization" : "Segment"} download failed after ${attempts} attempts: ${last?.message || last}`, details);
}

// Only one sliding window is buffered. Slow early segments cannot cause the
// entire video to accumulate in RAM; writes always follow playlist order.
export async function downloadSegments(playlist, { signal, workers = 8, format = "mp4", sink,
  Transmuxer, request = requestWithRetry, onProgress = () => {}, allowMissing = false, onMissing = () => {} }) {
  if (!Number.isInteger(workers) || workers < 1 || workers > 12) throw new Error("Workers must be between 1 and 12.");
  const controller = new AbortController();
  const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
  let bytes = 0, completed = 0, consecutiveMissing = 0;
  const skipped = [];
  const sources = [{ ...playlist, key: "main" }, ...(playlist.audio ? [{ ...playlist.audio, key: "audio" }] : [])];
  const writer = format === "mp4" ? new IndexedMP4Writer(sink) : null;
  const emit = async data => { combined.throwIfAborted(); await sink.write(data); };
  try {
    combined.throwIfAborted();
    if (playlist.audio && format !== "mp4") throw new Error("Separate audio/video playlists require MP4 output.");
    const tasks = [];
    for (const source of sources) {
      if (source.init) {
        if (format !== "mp4") throw new Error("This playlist uses fragmented MP4. Choose MP4 output.");
        const data = await request(source.init.url, { signal: combined, binary: true, stage: "initialization",
          range: source.init.range, validate: data => checkMP4(data, true) });
        writer.addInit(data, source.key, playlist.audio ? source.key === "audio" ? "soun" : "vide" : null);
      } else if (format === "mp4") {
        if (!Transmuxer) throw new Error("The bundled MP4 remuxer could not be loaded.");
        source.transmuxer = new Transmuxer({ remux: true, keepOriginalTimestamps: false });
      }
      source.completed = 0;
      let time = 0;
      for (const [index, segment] of source.segments.entries()) { tasks.push({ ...segment, source, time, index }); time += segment.duration; }
    }
    tasks.sort((a, b) => a.time - b.time);
    const pending = new Map();
    const launch = index => {
      const segment = tasks[index];
      // Settle immediately into a tagged result to prevent unhandled rejections
      // while an earlier segment is still being written.
      pending.set(index, request(segment.url, { signal: combined, binary: true, range: segment.range,
        validate: data => segment.source.init ? checkMP4(data) : unwrapSegment(data)
      }).then(data => ({ data }), error => {
        const details = { ...(error.details || {}), stage: "segment", source: segment.source.key,
          segment: segment.index + 1, totalSegments: segment.source.segments.length, url: segment.url, startSeconds: segment.time, durationSeconds: segment.duration };
        return { error: new DownloadFailure(`Segment ${details.segment}/${details.totalSegments} (${details.source}): ${error.message}`, details) };
      }));
    };
    for (let i = 0; i < Math.min(workers, tasks.length); i++) launch(i);
    for (let i = 0; i < tasks.length; i++) {
      combined.throwIfAborted();
      const result = await pending.get(i);
      pending.delete(i);
      if (result.error) {
        combined.throwIfAborted();
        if (!allowMissing || !recoverableSegmentFailure(result.error)) throw result.error;
        skipped.push({ ...result.error.details, message: result.error.message });
        consecutiveMissing++;
        if (consecutiveMissing >= 16) throw new DownloadFailure("Sixteen consecutive segments are unavailable. Recovery stopped; capture a fresh source rather than downloading a mostly empty asset.",
          { ...result.error.details, code: "SOURCE_UNAVAILABLE", skipped });
        onMissing(skipped.at(-1));
        onProgress({ completed: i + 1, total: tasks.length, bytes, skipped: skipped.length });
        if (i + workers < tasks.length) launch(i + workers);
        continue;
      }
      const { data } = result;
      consecutiveMissing = 0;
      const source = tasks[i].source, transmuxer = source.transmuxer;
      bytes += data.byteLength;
      if (transmuxer) {
        checkTSCodecs(data);
        const output = [];
        const listener = segment => {
          output.push(segment);
        };
        transmuxer.on("data", listener);
        try { transmuxer.push(data); transmuxer.flush(); }
        finally { transmuxer.off("data", listener); }
        for (const segment of output) {
          writer.addInit(segment.initSegment, source.key, playlist.audio ? source.key === "audio" ? "soun" : "vide" : null);
          await writer.addFragment(segment.data, source.key, { segmentStart: tasks[i].time, segmentDuration: tasks[i].duration });
        }
      } else if (writer) await writer.addFragment(data, source.key, { segmentStart: tasks[i].time, segmentDuration: tasks[i].duration });
      else await emit(data);
      completed++;
      source.completed++;
      onProgress({ completed: i + 1, total: tasks.length, bytes, skipped: skipped.length });
      if (i + workers < tasks.length) launch(i + workers);
    }
    if (sources.some(source => !source.completed)) throw new DownloadFailure("No usable media was downloaded for one or more tracks. Recovery cannot create a video from missing source data.", { stage: "assembly", code: "NO_USABLE_MEDIA", skipped });
    combined.throwIfAborted();
    if (writer) await writer.finalize();
    await sink.close();
    return { bytes, completed, skipped, timelineAdjustments: writer?.timelineAdjustments };
  } catch (error) {
    controller.abort(error);
    await sink.abort?.(error).catch(() => {});
    throw error;
  } finally { for (const source of sources) source.transmuxer?.dispose(); }
}
