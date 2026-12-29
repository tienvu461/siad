// HLS playlist resolution and media segment validation.
export function httpURL(value, base) {
  const url = new URL(value, base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Use an HTTP(S) URL without embedded credentials.");
  }
  url.hash = "";
  return url.href;
}

export function attributes(line) {
  const result = {};
  const source = line.slice(line.indexOf(":") + 1);
  for (const match of source.matchAll(/([A-Z0-9-]+)=(?:"([^"]*)"|([^,]*))(?:,|$)/g)) {
    result[match[1]] = match[2] ?? match[3];
  }
  return result;
}

function byteRange(value, url, previous) {
  if (!value) return null;
  const match = /^(\d+)(?:@(\d+))?$/.exec(value);
  if (!match) throw new Error("Invalid HLS byte range.");
  const length = Number(match[1]);
  const start = match[2] === undefined ? previous?.url === url ? previous.end + 1 : NaN : Number(match[2]);
  const end = start + length - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || length <= 0 || start < 0) {
    throw new Error("Invalid or missing byte-range offset.");
  }
  return { start, end, url };
}

export function parsePlaylist(text, baseURL) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (lines[0] !== "#EXTM3U") throw new Error("Response is not an M3U8 playlist.");
  const variants = [], media = [], segments = [];
  let pendingVariant = null, pendingRange = null, duration = null, previous = null, init = null;
  for (const line of lines.slice(1)) {
    if (line.startsWith("#EXT-X-KEY:") || line.startsWith("#EXT-X-SESSION-KEY:")) {
      if (attributes(line).METHOD !== "NONE") throw new Error("Encrypted HLS is not supported.");
    } else if (line.startsWith("#EXT-X-DEFINE:")) {
      throw new Error("HLS variable substitution is not supported.");
    } else if (line.startsWith("#EXT-X-STREAM-INF:")) {
      if (pendingVariant) throw new Error("Missing variant playlist URL.");
      pendingVariant = attributes(line);
    } else if (line.startsWith("#EXT-X-MEDIA:")) {
      media.push(attributes(line));
    } else if (line === "#EXT-X-DISCONTINUITY" || line === "#EXT-X-GAP") {
      throw new Error("This playlist has discontinuities or missing segments; assembly is not supported.");
    } else if (line.startsWith("#EXTINF:")) {
      duration = Number(line.slice(8).split(",")[0]);
      if (!Number.isFinite(duration) || duration < 0) throw new Error("Invalid segment duration.");
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingRange = line.slice(line.indexOf(":") + 1);
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const data = attributes(line);
      if (!data.URI) throw new Error("Initialization segment has no URI.");
      const url = httpURL(data.URI, baseURL);
      const candidate = { url, range: byteRange(data.BYTERANGE, url, null) };
      if (init && JSON.stringify(init) !== JSON.stringify(candidate)) {
        throw new Error("Changing MP4 initialization segments are not supported.");
      }
      init = candidate;
    } else if (!line.startsWith("#")) {
      const url = httpURL(line, baseURL);
      if (pendingVariant) {
        variants.push({ url, ...pendingVariant, bandwidth: Number(pendingVariant.BANDWIDTH) || 0 });
        pendingVariant = null;
      } else {
        if (duration === null) throw new Error("Segment is missing EXTINF metadata.");
        const range = byteRange(pendingRange, url, previous);
        segments.push({ url, range, duration });
        previous = range;
        pendingRange = null;
        duration = null;
      }
    }
  }
  if (pendingVariant || duration !== null || pendingRange) throw new Error("Incomplete playlist.");
  if (variants.length) return { type: "master", variants, media };
  if (!segments.length) throw new Error("Playlist has no complete segments.");
  if (!lines.includes("#EXT-X-ENDLIST")) throw new Error("Live playlists are not supported. Use a completed video playlist.");
  return { type: "media", segments, init, duration: segments.reduce((sum, segment) => sum + segment.duration, 0) };
}

export async function resolvePlaylist(url, request, chooseVariant = variants => variants[0], includeAudio = true) {
  const seen = new Set();
  let current = httpURL(url);
  let audio = null;
  for (let depth = 0; depth < 5; depth++) {
    if (seen.has(current)) throw new Error("Playlist references form a loop.");
    seen.add(current);
    const response = await request(current);
    const text = await response.text();
    if (text.length > 4 * 1024 * 1024) throw new Error("Playlist exceeds the 4 MiB limit.");
    const base = httpURL(response.url || current);
    const parsed = parsePlaylist(text, base);
    if (parsed.type === "media") {
      const result = { ...parsed, url: base };
      if (audio && includeAudio) result.audio = await resolvePlaylist(audio, request, variants => variants[0], false);
      return result;
    }
    const variants = parsed.variants.sort((a, b) => b.bandwidth - a.bandwidth);
    const selected = await chooseVariant(variants);
    if (!selected || !variants.includes(selected)) throw new Error("Select a valid quality.");
    if (includeAudio && !audio) {
      const tracks = parsed.media.filter(track => track.TYPE === "AUDIO" && track["GROUP-ID"] === selected.AUDIO && track.URI);
      const selectedAudio = tracks.find(track => track.DEFAULT === "YES") || tracks.find(track => track.AUTOSELECT === "YES") || tracks[0];
      if (selectedAudio) audio = httpURL(selectedAudio.URI, base);
    }
    current = selected.url;
  }
  throw new Error("Too many nested master playlists.");
}

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
function segmentError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}
function tsHeader(data, position) {
  if (position + 4 > data.length || data[position] !== 0x47) return false;
  const adaptation = data[position + 3] >> 4 & 3;
  return adaptation !== 0 && (!(adaptation & 2) || data[position + 4] <= 183);
}
export function unwrapSegment(input) {
  const data = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (!data.length) throw segmentError("Server returned an empty segment response.", "EMPTY_MEDIA");
  const png = PNG_SIGNATURE.every((value, i) => data[i] === value);
  const prefix = new TextDecoder().decode(data.subarray(0, 100)).trimStart();
  if (/^(?:<!doctype|<html|<\?xml|\{["\s])/i.test(prefix)) {
    throw segmentError("Server returned an error page instead of video packets.", "NON_MEDIA_RESPONSE");
  }
  const limit = Math.min(data.length, 8192);
  let anchor = 0, anchored = !png;
  if (png) {
    // Normal PNG chunks are authoritative when present. Some players append
    // TS after a 71-byte PNG prefix with no IEND, so also support resync below.
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let pos = 8;
    while (pos + 12 <= limit) {
      const length = view.getUint32(pos), end = pos + length + 12;
      if (end > limit) break;
      const type = String.fromCharCode(...data.subarray(pos + 4, pos + 8));
      if (type === "IEND") { anchor = end; anchored = true; break; }
      pos = end;
    }
    if (!anchored) anchor = 8;
  }
  let begin = -1;
  if (anchored && data.length - anchor >= 376 && tsHeader(data, anchor) && tsHeader(data, anchor + 188)) begin = anchor;
  if (begin < 0) {
    // Require three plausible headers at an exact 188-byte cadence. Bounded
    // scanning avoids treating arbitrary error pages or images as media.
    for (let pos = anchor; pos < limit && pos + 564 <= data.length; pos++) {
      if (tsHeader(data, pos) && tsHeader(data, pos + 188) && tsHeader(data, pos + 376)) { begin = pos; break; }
    }
  }
  if (begin < 0) {
    if (png) throw segmentError(`PNG response contains no usable video packets (${data.length} bytes).`, "EMPTY_MEDIA");
    throw segmentError(`No MPEG-TS packet sequence found in the response (${data.length} bytes).`, "INVALID_TS");
  }
  let end = begin;
  while (end + 188 <= data.length && data[end] === 0x47) end += 188;
  if (end - begin < 376) throw segmentError("Segment has too few complete MPEG-TS packets.", "INVALID_TS");
  const tail = data.subarray(end);
  if (tail.length) {
    // Ignore a wrapper footer or short non-packet padding, as HLS players do.
    // A partial TS packet or a lost sync inside the payload must still fail.
    const padding = tail.every(value => value === 0 || value === 0xff);
    const pngEnd = tail.length === 12 && tail[4] === 73 && tail[5] === 69 && tail[6] === 78 && tail[7] === 68;
    if (!(padding || pngEnd || tail.length < 188 && tail[0] !== 0x47)) {
      throw segmentError(`MPEG-TS synchronization lost at byte ${end}; ${tail.length} trailing bytes remain.`, "TRUNCATED_TS");
    }
  }
  return data.subarray(begin, end);
}

export function checkMP4(data, init = false) {
  const types = new Set();
  let pos = 0;
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  while (pos + 8 <= data.length) {
    let length = view.getUint32(pos);
    const type = String.fromCharCode(...data.subarray(pos + 4, pos + 8));
    if (length === 1) {
      if (pos + 16 > data.length) throw new Error("Truncated MP4 box.");
      length = Number(view.getBigUint64(pos + 8));
    } else if (length === 0) length = data.length - pos;
    if (!Number.isSafeInteger(length) || length < 8 || pos + length > data.length) throw new Error("Invalid MP4 box.");
    types.add(type);
    pos += length;
  }
  if (pos !== data.length || (init ? !types.has("moov") : !types.has("moof") || !types.has("mdat"))) {
    throw new Error(init ? "Invalid MP4 initialization segment." : "Invalid fragmented MP4 segment.");
  }
  return data;
}

// mux.js supports AVC/AAC. Reject other PMT codecs before it could silently omit
// an unsupported video or audio track. Metadata and captions are not remuxed.
export function checkTSCodecs(data) {
  for (let pos = 0; pos + 188 <= data.length; pos += 188) {
    if (!(data[pos + 1] & 0x40)) continue;
    const mode = (data[pos + 3] >> 4) & 3;
    if (!(mode & 1)) continue;
    let p = pos + 4 + (mode & 2 ? data[pos + 4] + 1 : 0);
    if (p >= pos + 188) continue;
    p += 1 + data[p];
    if (p + 12 > pos + 188 || data[p] !== 2) continue;
    const sectionEnd = p + 3 + (((data[p + 1] & 15) << 8) | data[p + 2]) - 4;
    if (sectionEnd > pos + 188) throw new Error("Multi-packet PMT is not supported for MP4. Choose TS output.");
    let entry = p + 12 + (((data[p + 10] & 15) << 8) | data[p + 11]);
    while (entry + 5 <= sectionEnd) {
      const type = data[entry];
      if (![0x1b, 0x0f, 0x15].includes(type)) {
        throw new Error(`TS codec 0x${type.toString(16)} cannot be remuxed to MP4 here. Choose TS output.`);
      }
      entry += 5 + (((data[entry + 3] & 15) << 8) | data[entry + 4]);
    }
  }
}

export function safeFilename(name, extension) {
  const clean = String(name || "video").replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\.(mp4|ts)$/i, "").replace(/[. ]+$/g, "").slice(0, 140) || "video";
  return `${/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(clean) ? "video_" : ""}${clean}.${extension}`;
}
