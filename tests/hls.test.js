import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import path from "node:path";
import { parsePlaylist, resolvePlaylist, unwrapSegment, httpURL, safeFilename } from "../player-inspector/lib/hls.js";
import { downloadSegments, requestWithRetry } from "../player-inspector/lib/download.js";
import { mediaKind } from "../player-inspector/lib/detection.js";
import { fixtures, probe, verifySeeking, bufferSink } from "./fixtures.mjs";
import { boxes } from "../player-inspector/lib/mp4.js";

const base = "https://cdn.example/path/index.m3u8?token=PLACEHOLDER;
test("master attributes preserve quoted commas and select relative URLs", () => {
  const result = parsePlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800,CODECS="avc1.42c01e,mp4a.40.2"\n../high.m3u8?q=1\n', base);
  assert.equal(result.variants[0].CODECS, "avc1.42c01e,mp4a.40.2");
  assert.equal(result.variants[0].url, "https://cdn.example/high.m3u8?q=1");
});
test("media playlists resolve byte ranges and preserve segment query strings", () => {
  const result = parsePlaylist('#EXTM3U\n#EXTINF:1,\n#EXT-X-BYTERANGE:188@0\na.ts?t=1\n#EXTINF:2,\n#EXT-X-BYTERANGE:376\na.ts?t=1\n#EXT-X-ENDLIST\n', base);
  assert.equal(result.duration, 3);
  assert.equal(result.segments[1].range.start, 188);
  assert.equal(result.segments[1].range.end, 563);
  assert.equal(result.segments[0].url, "https://cdn.example/path/a.ts?t=1");
});
test("rejects encryption, live streams, missing media, gaps, discontinuities, and unsafe URLs", () => {
  const video = "#EXTINF:1,\na.ts\n#EXT-X-ENDLIST";
  for (const tag of ['#EXT-X-KEY:METHOD=AES-128,URI="key"', '#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="key"', "#EXT-X-GAP", "#EXT-X-DISCONTINUITY"]) {
    assert.throws(() => parsePlaylist(`#EXTM3U\n${tag}\n${video}`, base));
  }
  assert.throws(() => parsePlaylist("#EXTM3U\n#EXTINF:1,\na.ts", base), /Live/);
  assert.throws(() => parsePlaylist("#EXTM3U\n#EXT-X-ENDLIST", base), /no complete/);
  assert.throws(() => parsePlaylist("#EXTM3U\n#EXTINF:1,\n#EXT-X-BYTERANGE:1\na.ts\n#EXT-X-ENDLIST", base), /offset/);
  assert.throws(() => httpURL("file:///tmp/video"));
  assert.throws(() => httpURL("PLACEHOLDER;
});
test("detects extensionless HLS MIME responses without treating TS as playlists", () => {
  assert.equal(mediaKind("https://cdn.example/opaque?token=PLACEHOLDER, "application/vnd.apple.mpegurl"), "hls");
  assert.equal(mediaKind("https://cdn.example/INDEX.M3U8?x=1"), "hls");
  assert.equal(mediaKind("https://cdn.example/a.ts", "video/mp2t"), null);
  assert.equal(mediaKind("https://cdn.example/a", "application/dash+xml"), "dash");
});
test("PNG wrapper handles IEND boundaries and rejects truncated/non-TS payloads", () => {
  const ts = new Uint8Array(376); ts[0] = ts[188] = 0x47; ts[3] = ts[191] = 0x10;
  const prefix = Uint8Array.from([137,80,78,71,13,10,26,10,0,0,0,0,73,69,78,68,0,0,0,0]);
  const wrapped = new Uint8Array(prefix.length + ts.length); wrapped.set(prefix); wrapped.set(ts, prefix.length);
  assert.deepEqual(unwrapSegment(wrapped), ts);
  assert.throws(() => unwrapSegment(wrapped.subarray(0, 17)), error => error.code === "EMPTY_MEDIA");
  assert.throws(() => unwrapSegment(new Uint8Array(376)), /MPEG-TS/);
});
test("filenames cannot escape output directory or use Windows reserved names", () => {
  assert.equal(safeFilename("CON.mp4", "mp4"), "video_CON.mp4");
  assert.equal(safeFilename("../bad/name.ts", "mp4"), ".._bad_name.mp4");
});
test("master loops are rejected and external audio is resolved with its own base URL", async () => {
  await assert.rejects(resolvePlaylist(base, async () => ({ text: async () => '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nindex.m3u8?token=PLACEHOLDER })), /loop/);
  const playlist = await resolvePlaylist(base, async url => ({ text: async () => url === base
    ? '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",URI="audio/audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="audio"\nvideo/video.m3u8'
    : '#EXTM3U\n#EXTINF:1,\nsegment.ts\n#EXT-X-ENDLIST' }));
  assert.equal(playlist.audio.segments[0].url, "https://cdn.example/path/audio/segment.ts");
  assert.equal(playlist.segments[0].url, "https://cdn.example/path/video/segment.ts");
});
test("failed byte-range responses and partial response bodies cannot be saved", async () => {
  await assert.rejects(requestWithRetry(base, { range: { start: 0, end: 3 }, attempts: 1,
    fetcher: async () => new Response("four") }), /byte range/);
  await assert.rejects(requestWithRetry(base, { attempts: 1, fetcher: async () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error("connection lost")); }
  })) }), /connection lost/);
});
test("download window is bounded, output ordered, and cancellation aborts writes", async () => {
  let inFlight = 0, maximum = 0, written = [], aborts = 0;
  const playlist = { segments: Array.from({ length: 12 }, (_, i) => ({ url: String(i) })) };
  await downloadSegments(playlist, { workers: 3, format: "ts", request: async url => {
    maximum = Math.max(maximum, ++inFlight);
    await new Promise(resolve => setTimeout(resolve, Number(url) % 3 === 0 ? 12 : 1));
    inFlight--; return Uint8Array.of(Number(url));
  }, sink: { async write(data) { written.push(data[0]); }, async close() {}, async abort() { aborts++; } } });
  assert.deepEqual(written, Array.from({ length: 12 }, (_, i) => i));
  assert.ok(maximum <= 3);
  const controller = new AbortController(); written = [];
  await assert.rejects(downloadSegments(playlist, { workers: 1, format: "ts", signal: controller.signal,
    request: async () => Uint8Array.of(1), sink: {
      async write(data) { written.push(data); controller.abort(new DOMException("cancel", "AbortError")); },
      async close() { assert.fail("Must not commit after cancellation"); }, async abort() { aborts++; }
    } }), { name: "AbortError" });
  assert.equal(written.length, 1);
  assert.equal(aborts, 1);
});
test("real silent video: highest master variant, PNG unwrap, MP4 remux, byte ranges, fMP4, retries", async () => {
  const fixture = await fixtures();
  const request = (url, options) => requestWithRetry(url, { ...options, fetcher: fixture.fetcher });
  const sandbox = {}; vm.createContext(sandbox);
  vm.runInContext(await fs.readFile("player-inspector/vendor/mux.js", "utf8"), sandbox);
  try {
    for (const name of ["master.m3u8", "range.m3u8", "fmp4.m3u8", "redirect.m3u8", "split-master.m3u8"]) {
      const playlist = await resolvePlaylist(`${fixture.base}/${name}`, request);
      const sink = bufferSink();
      await downloadSegments(playlist, { workers: 3, format: "mp4", Transmuxer: sandbox.muxjs.mp4.Transmuxer, request,
        sink });
      assert.ok(sink.closed);
      const output = path.join(fixture.directory, `${name}.mp4`);
      const data = sink.data();
      await fs.writeFile(output, data);
      assert.deepEqual(boxes(data).map(box => box.type), ["ftyp", "mdat", "moov"], "Output must have a conventional MP4 index rather than stream fragments");
      const info = await probe(output);
      assert.equal(info.streams.find(stream => stream.codec_type === "video")?.codec_name, "h264");
      assert.equal(info.streams.find(stream => stream.codec_type === "audio")?.codec_name, "aac");
      assert.ok(Number(info.format.duration) > 3.8 && Number(info.format.duration) < 4.4, `${name}: duration ${info.format.duration}`);
      await verifySeeking(output);
    }
    const data = await request(`${fixture.base}/flaky.ts`, { binary: true, validate: unwrapSegment });
    assert.deepEqual(Buffer.from(data), fixture.segments[0]);
    assert.equal(fixture.requests.filter(request => request.path === "/flaky.ts").length, 2);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(request(`${fixture.base}/plain.m3u8`, { signal: controller.signal }), { name: "AbortError" });
  } finally { await fixture.close(); }
});
