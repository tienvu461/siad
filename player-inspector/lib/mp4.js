// Turn fMP4 sample runs into a conventional, indexed MP4. Codec sample entries
// are copied verbatim; encoded media is never decoded or re-encoded.
const encoder = new TextEncoder();
const join = parts => {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
};
const u32 = value => { const data = new Uint8Array(4); new DataView(data.buffer).setUint32(0, value); return data; };
const i32 = value => { const data = new Uint8Array(4); new DataView(data.buffer).setInt32(0, value); return data; };
const u64 = value => { const data = new Uint8Array(8); new DataView(data.buffer).setBigUint64(0, BigInt(value)); return data; };
const i64 = value => { const data = new Uint8Array(8); new DataView(data.buffer).setBigInt64(0, BigInt(value)); return data; };
const box = (type, ...parts) => { const payload = join(parts); return join([u32(payload.length + 8), encoder.encode(type), payload]); };
const full = (type, version, flags, ...parts) => box(type, Uint8Array.of(version, flags >> 16 & 255, flags >> 8 & 255, flags & 255), ...parts);
const identityMatrix = join([u32(0x10000), u32(0), u32(0), u32(0), u32(0x10000), u32(0), u32(0), u32(0), u32(0x40000000)]);

export function boxes(data, start = 0, end = data.length) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const result = [];
  while (start < end) {
    if (start + 8 > end) throw new Error("Truncated MP4 box header.");
    let size = view.getUint32(start), header = 8;
    const type = String.fromCharCode(...data.subarray(start + 4, start + 8));
    if (size === 1) { if (start + 16 > end) throw new Error("Truncated extended MP4 box."); size = Number(view.getBigUint64(start + 8)); header = 16; }
    if (!size) size = end - start;
    if (!Number.isSafeInteger(size) || size < header || start + size > end) throw new Error(`Invalid ${type} box size.`);
    result.push({ type, start, end: start + size, payload: start + header, data: data.subarray(start, start + size) });
    start += size;
  }
  return result;
}
const children = (data, parent) => boxes(data, parent.payload, parent.end);
const required = (list, type) => { const item = list.find(item => item.type === type); if (!item) throw new Error(`MP4 is missing ${type}.`); return item; };
function boundedView(data, item) { return new DataView(data.buffer, data.byteOffset + item.payload, item.end - item.payload); }

function parseInit(data, nextId, filter) {
  const moov = required(boxes(data), "moov");
  const movie = children(data, moov);
  const defaults = new Map();
  const mvex = movie.find(item => item.type === "mvex");
  if (mvex) for (const trex of children(data, mvex).filter(item => item.type === "trex")) {
    const view = boundedView(data, trex);
    defaults.set(view.getUint32(4), { duration: view.getUint32(12), size: view.getUint32(16), flags: view.getUint32(20) });
  }
  return movie.filter(item => item.type === "trak").map(trak => {
    const track = children(data, trak), tkhd = required(track, "tkhd"), mdia = required(track, "mdia");
    const media = children(data, mdia), mdhd = required(media, "mdhd"), hdlr = required(media, "hdlr"), minf = required(media, "minf");
    const handler = boundedView(data, hdlr);
    const kind = String.fromCharCode(...new Uint8Array(handler.buffer, handler.byteOffset + 8, 4));
    if (!["vide", "soun"].includes(kind) || filter && kind !== filter) return null;
    const info = children(data, minf), stbl = required(info, "stbl"), stsd = required(children(data, stbl), "stsd");
    const descriptions = boxes(data, stsd.payload + 8, stsd.end);
    if (descriptions.length !== 1 || ["encv", "enca"].includes(descriptions[0].type)) throw new Error("Encrypted or multiple MP4 sample descriptions are not supported.");
    const header = boundedView(data, tkhd), mediaHeader = boundedView(data, mdhd);
    const oldId = header.getUint32(header.getUint8(0) === 1 ? 20 : 12);
    const timescale = mediaHeader.getUint32(mediaHeader.getUint8(0) === 1 ? 20 : 12);
    if (!timescale) throw new Error("MP4 track has no timescale.");
    return { id: nextId(), oldId, kind, timescale, defaults: defaults.get(oldId) || {}, stsd: stsd.data.slice(),
      hdlr: hdlr.data.slice(), minf: info.filter(item => item.type !== "stbl").map(item => item.data.slice()),
      tkhdTail: data.slice(tkhd.end - 60, tkhd.end), language: data.slice(mdhd.end - 4, mdhd.end),
      samples: [], chunks: [], firstDts: null, endDts: null, epoch: 0, firstSegmentStart: null, segmentOffset: 0 };
  }).filter(Boolean);
}

function runTable(type, values, signed = false) {
  const runs = [];
  for (const value of values) {
    const last = runs.at(-1);
    if (last && last.value === value) last.count++;
    else runs.push({ count: 1, value });
  }
  return full(type, signed ? 1 : 0, 0, u32(runs.length), join(runs.map(run => join([u32(run.count), (signed ? i32 : u32)(run.value)]))));
}

function trackBox(track) {
  const samples = track.samples;
  if (!samples.length) throw new Error("An MP4 track contains no media samples.");
  let decode = 0, start = Infinity, end = -Infinity;
  for (const sample of samples) { start = Math.min(start, decode + sample.cto); end = Math.max(end, decode + sample.cto + sample.duration); decode += sample.duration; }
  const movieDuration = Math.round((end - start) * 1000 / track.timescale);
  track.movieDuration = movieDuration;
  const stsc = [];
  track.chunks.forEach((chunk, index) => {
    if (index === 0 || chunk.count !== track.chunks[index - 1].count) stsc.push(join([u32(index + 1), u32(chunk.count), u32(1)]));
  });
  const tables = [track.stsd, runTable("stts", samples.map(sample => sample.duration)),
    full("stsc", 0, 0, u32(stsc.length), join(stsc)),
    full("stsz", 0, 0, u32(0), u32(samples.length), join(samples.map(sample => u32(sample.size)))),
    full("co64", 0, 0, u32(track.chunks.length), join(track.chunks.map(chunk => u64(chunk.offset))))];
  if (samples.some(sample => sample.cto)) tables.push(runTable("ctts", samples.map(sample => sample.cto), true));
  if (track.kind === "vide") {
    const sync = samples.flatMap((sample, index) => sample.sync ? [u32(index + 1)] : []);
    if (!sync.length) throw new Error("Video track has no keyframes for seeking.");
    tables.push(full("stss", 0, 0, u32(sync.length), join(sync)));
  }
  const tkhd = full("tkhd", 1, 3, u64(0), u64(0), u32(track.id), u32(0), u64(movieDuration), track.tkhdTail);
  const mdhd = full("mdhd", 1, 0, u64(0), u64(0), u32(track.timescale), u64(decode), track.language);
  const edts = box("edts", full("elst", 1, 0, u32(1), u64(movieDuration), i64(start), u32(0x10000)));
  return box("trak", tkhd, edts, box("mdia", mdhd, track.hdlr, box("minf", ...track.minf, box("stbl", ...tables))));
}

export class IndexedMP4Writer {
  constructor(sink) {
    if (!sink.patch) throw new Error("MP4 output requires a seekable output destination.");
    this.sink = sink; this.position = 0; this.tracks = []; this.sources = new Map(); this.started = false;
    this.timelineAdjustments = { rounding: 0, videoBoundaries: 0, gaps: 0, overlaps: 0, resets: 0 };
  }
  async write(data) { await this.sink.write(data); this.position += data.length; }
  async start() {
    if (this.started) return;
    this.started = true;
    await this.write(box("ftyp", encoder.encode("isom"), u32(512), encoder.encode("isomiso2mp41")));
    this.mdatOffset = this.position;
    await this.write(join([u32(1), encoder.encode("mdat"), u64(0)]));
  }
  addInit(data, source, filter) {
    if (this.sources.has(source)) return;
    const tracks = parseInit(data, () => this.tracks.length + 1, filter);
    // parseInit allocates tracks before appending, so assign globally unique IDs.
    for (const track of tracks) { track.id = this.tracks.length + 1; this.tracks.push(track); }
    if (!tracks.length) throw new Error(`No supported media tracks in ${source} initialization data.`);
    this.sources.set(source, new Map(tracks.map(track => [track.oldId, track])));
  }
  async addFragment(data, source, context = {}) {
    await this.start();
    const top = boxes(data), mdats = top.filter(item => item.type === "mdat");
    const tracks = this.sources.get(source);
    if (!tracks) throw new Error("Missing track initialization before media.");
    for (const moof of top.filter(item => item.type === "moof")) {
      let implicitOffset = mdats.find(item => item.start >= moof.end)?.payload;
      for (const traf of children(data, moof).filter(item => item.type === "traf")) {
        const parts = children(data, traf), tfhd = boundedView(data, required(parts, "tfhd"));
        const track = tracks.get(tfhd.getUint32(4));
        if (!track) continue;
        const flags = tfhd.getUint32(0) & 0xffffff;
        let cursor = 8, base = moof.start;
        if (flags & 1) { base = Number(tfhd.getBigUint64(cursor)); cursor += 8; }
        if (flags & 2) { if (tfhd.getUint32(cursor) !== 1) throw new Error("Changing MP4 sample descriptions are unsupported."); cursor += 4; }
        const defaults = { ...track.defaults };
        for (const [flag, name] of [[8, "duration"], [16, "size"], [32, "flags"]]) if (flags & flag) { defaults[name] = tfhd.getUint32(cursor); cursor += 4; }
        const tfdtBox = parts.find(item => item.type === "tfdt");
        const tfdt = tfdtBox && boundedView(data, tfdtBox);
        let dts = tfdt ? tfdt.getUint8(0) === 1 ? Number(tfdt.getBigUint64(4)) : tfdt.getUint32(4) : (track.endDts ?? 0) - track.epoch;
        if (!Number.isSafeInteger(dts)) throw new Error("Invalid MP4 decode timestamp.");
        if (track.firstDts === null) {
          track.firstDts = dts;
          track.firstSegmentStart = Number.isFinite(context.segmentStart) ? context.segmentStart : null;
        }
        dts += track.epoch;
        if (track.endDts !== null && track.firstSegmentStart !== null && Number.isFinite(context.segmentStart)) {
          const nominal = track.firstDts + Math.round((context.segmentStart - track.firstSegmentStart) * track.timescale);
          const resetThreshold = Math.max(0.5, (context.segmentDuration || 1) * 0.5) * track.timescale;
          // An unmarked clock reset/jump far outside the playlist timeline is
          // rebased to that timeline, rather than dropping the remainder of the
          // movie or creating a multi-hour gap. Both tracks use the same HLS
          // segment clock. Ordinary boundary gaps stay in the sample timing.
          if (Math.abs(dts - nominal - track.segmentOffset) > resetThreshold && Math.abs(dts - track.endDts) > resetThreshold) {
            const rebased = nominal + track.segmentOffset;
            track.epoch += rebased - dts;
            dts = rebased;
            this.timelineAdjustments.resets++;
          } else track.segmentOffset = dts - nominal;
        }
        const delta = track.endDts === null ? 0 : dts - track.endDts;
        const previousSample = track.samples.at(-1);
        if (delta && Math.abs(delta) <= Math.max(2, Math.round(track.timescale * 0.002))) {
          // Roundoff between the 90 kHz TS clock and audio sample clock must
          // not accumulate a new presentation gap at each segment boundary.
          dts = track.endDts;
          this.timelineAdjustments.rounding++;
        } else if (delta && previousSample && previousSample.duration + delta > 0
          && previousSample.duration + delta <= 0xffffffff) {
          // The next actual DTS is authoritative for the preceding sample's
          // duration. This retains gaps and small overlaps in the sample table
          // without multi-edit-list compatibility issues in video players.
          previousSample.duration += delta;
          track.endDts = dts;
          if (track.kind === "vide" && Math.abs(delta) <= Math.max(previousSample.duration, track.timescale * 0.1)) {
            this.timelineAdjustments.videoBoundaries++;
          }
          if (delta > 0) this.timelineAdjustments.gaps++;
          if (delta < 0) this.timelineAdjustments.overlaps++;
        } else if (delta && previousSample) {
          // A backward jump that predates an already written sample cannot be
          // encoded as a negative stts duration. Keep every encoded sample and
          // join the new clock epoch at the current end instead.
          track.epoch += track.endDts - dts;
          dts = track.endDts;
          this.timelineAdjustments.overlaps++;
        }
        for (const run of parts.filter(item => item.type === "trun")) {
          const view = boundedView(data, run), version = view.getUint8(0), runFlags = view.getUint32(0) & 0xffffff, count = view.getUint32(4);
          let p = 8, offset = implicitOffset;
          if (runFlags & 1) { offset = base + view.getInt32(p); p += 4; }
          let firstFlags = null;
          if (runFlags & 4) { firstFlags = view.getUint32(p); p += 4; }
          const begin = offset;
          const samples = [];
          const fields = [0x100, 0x200, 0x400, 0x800].filter(flag => runFlags & flag).length;
          if (count > 1000000 || p + count * fields * 4 > view.byteLength) throw new Error("Invalid MP4 sample run.");
          for (let index = 0; index < count; index++) {
            const sample = { duration: defaults.duration, size: defaults.size, flags: index === 0 && firstFlags !== null ? firstFlags : defaults.flags ?? 0, cto: 0 };
            for (const [flag, name] of [[0x100, "duration"], [0x200, "size"], [0x400, "flags"], [0x800, "cto"]]) if (runFlags & flag) {
              sample[name] = name === "cto" && version === 1 ? view.getInt32(p) : view.getUint32(p); p += 4;
            }
            if (!sample.duration || !sample.size || !Number.isSafeInteger(offset) || sample.cto > 0x7fffffff) throw new Error("Invalid MP4 sample metadata.");
            offset += sample.size;
            sample.sync = !(sample.flags & 0x10000);
            samples.push(sample); dts += sample.duration;
          }
          if (!mdats.some(item => begin >= item.payload && offset <= item.end)) throw new Error("MP4 sample data lies outside its media box.");
          if (count) {
            track.chunks.push({ offset: this.position, count });
            for (const sample of samples) track.samples.push(sample);
            await this.write(data.subarray(begin, offset));
          }
          implicitOffset = offset;
        }
        track.endDts = dts;
      }
    }
  }
  async finalize() {
    if (!this.tracks.length) throw new Error("No MP4 tracks were downloaded.");
    const end = this.position;
    const tracks = this.tracks.map(trackBox);
    const duration = Math.max(...this.tracks.map(track => track.movieDuration));
    const mvhd = full("mvhd", 1, 0, u64(0), u64(0), u32(1000), u64(duration), u32(0x10000),
      Uint8Array.of(1, 0, 0, 0), new Uint8Array(8), identityMatrix, new Uint8Array(24), u32(this.tracks.length + 1));
    await this.write(box("moov", mvhd, ...tracks));
    await this.sink.patch(this.mdatOffset + 8, u64(end - this.mdatOffset));
  }
}
