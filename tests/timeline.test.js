import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { IndexedMP4Writer, boxes } from "../player-inspector/lib/mp4.js";
import { parsePlaylist } from "../player-inspector/lib/hls.js";
import { downloadSegments } from "../player-inspector/lib/download.js";
import { fixtures, bufferSink, probe, verifySeeking } from "./fixtures.mjs";

function kids(data, parent) { return boxes(data, parent.payload, parent.end); }
function child(data, parent, type) { return kids(data, parent).find(box => box.type === type); }
function trackInfo(data) {
  const moov = boxes(data).find(box => box.type === "moov");
  return kids(data, moov).filter(box => box.type === "trak").map(trak => {
    const tkhd = child(data, trak, "tkhd"), mdia = child(data, trak, "mdia"), mdhd = child(data, mdia, "mdhd"), hdlr = child(data, mdia, "hdlr");
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    return { id: view.getUint32(tkhd.payload + (view.getUint8(tkhd.payload) === 1 ? 20 : 12)),
      timescale: view.getUint32(mdhd.payload + (view.getUint8(mdhd.payload) === 1 ? 20 : 12)),
      kind: String.fromCharCode(...data.subarray(hdlr.payload + 8, hdlr.payload + 12)) };
  });
}
function shiftFragment(input, shift) {
  const data = new Uint8Array(input), view = new DataView(data.buffer);
  for (const moof of boxes(data).filter(box => box.type === "moof")) {
    for (const traf of kids(data, moof).filter(box => box.type === "traf")) {
      const tfhd = child(data, traf, "tfhd"), tfdt = child(data, traf, "tfdt");
      const id = view.getUint32(tfhd.payload + 4), wide = view.getUint8(tfdt.payload) === 1;
      const before = wide ? Number(view.getBigUint64(tfdt.payload + 4)) : view.getUint32(tfdt.payload + 4);
      const after = shift(id, before);
      if (wide) view.setBigUint64(tfdt.payload + 4, BigInt(after));
      else view.setUint32(tfdt.payload + 4, after);
    }
  }
  return data;
}
function movieEdits(data, kind) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const moov = boxes(data).find(box => box.type === "moov");
  for (const trak of kids(data, moov).filter(box => box.type === "trak")) {
    const mdia = child(data, trak, "mdia"), hdlr = child(data, mdia, "hdlr");
    if (String.fromCharCode(...data.subarray(hdlr.payload + 8, hdlr.payload + 12)) !== kind) continue;
    const elst = child(data, child(data, trak, "edts"), "elst");
    const count = view.getUint32(elst.payload + 4);
    return Array.from({ length: count }, (_, index) => ({
      duration: Number(view.getBigUint64(elst.payload + 8 + index * 20)),
      mediaTime: Number(view.getBigInt64(elst.payload + 16 + index * 20))
    }));
  }
  throw new Error("Missing output track");
}

test("indexed MP4 handles clock rounding, frame-boundary drift, gaps, overlaps, and unmarked HLS clock resets", async t => {
  const fixture = await fixtures();
  try {
    const playlist = parsePlaylist(await fs.readFile(path.join(fixture.directory, "fmp4.m3u8"), "utf8"), `${fixture.base}/fmp4.m3u8`);
    const init = new Uint8Array(await fs.readFile(path.join(fixture.directory, "init.mp4")));
    const tracks = trackInfo(init), video = tracks.find(track => track.kind === "vide"), audio = tracks.find(track => track.kind === "soun");
    const raw = await Promise.all(playlist.segments.map(segment => fs.readFile(path.join(fixture.directory, path.basename(new URL(segment.url).pathname)))));
    const resetTimes = new Map();
    shiftFragment(raw[2], (id, time) => { resetTimes.set(id, time); return time; });
    const cases = [
      { name: "rounding", adjustment: "rounding", duration: 4, shift: (index, id, time) => time + (index === 1 ? 2 : 0) },
      { name: "video-boundary", adjustment: "videoBoundaries", duration: 4,
        shift: (index, id, time) => time + (index === 1 && id === video.id ? Math.round(video.timescale * 0.025) : 0) },
      { name: "gap", adjustment: "gaps", duration: 4.25,
        shift: (index, id, time) => time + (index >= 1 ? Math.round(tracks.find(track => track.id === id).timescale * 0.25) : 0) },
      { name: "overlap", adjustment: "overlaps", duration: 4,
        shift: (index, id, time) => time - (index >= 1 ? Math.round(tracks.find(track => track.id === id).timescale * 0.25) : 0) },
      { name: "audio-overlap", adjustment: "overlaps", duration: 4,
        shift: (index, id, time) => time - (index === 1 && id === audio.id ? Math.round(audio.timescale * 0.02) : 0) },
      { name: "reset", adjustment: "resets", duration: 4,
        shift: (index, id, time) => time - (index >= 2 ? resetTimes.get(id) : 0) }
    ];
    for (const sample of cases) await t.test(sample.name, async () => {
      const sink = bufferSink(), writer = new IndexedMP4Writer(sink);
      writer.addInit(init, "main");
      let start = 0;
      const fragments = new Map();
      for (let index = 0; index < raw.length; index++) {
        const data = shiftFragment(raw[index], (id, time) => sample.shift(index, id, time));
        fragments.set(playlist.segments[index].url, data);
        await writer.addFragment(data, "main", { segmentStart: start, segmentDuration: playlist.segments[index].duration });
        start += playlist.segments[index].duration;
      }
      await writer.finalize(); await sink.close();
      assert.ok(writer.timelineAdjustments[sample.adjustment] > 0, `${sample.name}: repair path must be exercised`);
      const result = sink.data(), output = path.join(fixture.directory, `${sample.name}.mp4`);
      await fs.writeFile(output, result);
      const info = await probe(output);
      assert.equal(info.streams.length, 2);
      assert.ok(Math.abs(Number(info.format.duration) - sample.duration) < 0.12, `${sample.name}: duration ${info.format.duration}`);
      assert.ok(Math.abs(Number(info.streams[0].duration) - Number(info.streams[1].duration)) < 0.12, "Audio/video track durations must stay aligned");
      // Every encoded byte survives; only timeline/index metadata may change.
      const expected = Buffer.concat(raw.flatMap(data => boxes(data).filter(box => box.type === "mdat").map(box => data.subarray(box.payload, box.end))));
      const mdat = boxes(result).find(box => box.type === "mdat");
      assert.deepEqual(result.subarray(mdat.payload, mdat.end), expected);
      if (sample.name === "gap") assert.equal(movieEdits(result, "soun").length, 1, "Gaps must remain compatible with players that only support a single edit");
      if (sample.name === "rounding") assert.equal(movieEdits(result, "soun").length, 1, "Rounding must not create accumulated edit-list gaps");
      await verifySeeking(output);
      if (sample.name === "reset") {
        const staged = bufferSink();
        const full = await downloadSegments(playlist, { format: "mp4", workers: 3, sink: staged,
          request: async (url, options) => options.validate(url === playlist.init.url ? init : fragments.get(url)) });
        assert.ok(full.timelineAdjustments.resets > 0, "The download pipeline must forward HLS segment timing to the writer");
        assert.deepEqual(staged.data(), result);
      }
    });
  } finally { await fixture.close(); }
});
