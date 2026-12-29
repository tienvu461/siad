import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import vm from "node:vm";
import { unwrapSegment, resolvePlaylist } from "../player-inspector/lib/hls.js";
import { requestWithRetry, downloadSegments, recoverableSegmentFailure } from "../player-inspector/lib/download.js";
import { fixtures, bufferSink, probe, verifySeeking } from "./fixtures.mjs";

// Standard 1x1 PNG wrapper fixture; no captured media is embedded.
const png95 = Uint8Array.from(Buffer.from("89504e470d0a1a0a0000000d494844520000000100000001010300000025db56ca00000003504c5445000000a77a3dda0000000174524e530040e6d8660000000a4944415408d76360000000020001e221bc330000000049454e44ae426082", "hex"));
function packets(count = 5) {
  const data = new Uint8Array(count * 188).fill(0xff);
  for (let i = 0; i < count; i++) data.set([0x47, 0x1f, 0xff, 0x10 | i & 15], i * 188);
  return data;
}
function concat(...parts) {
  const result = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0; for (const part of parts) { result.set(part, offset); offset += part.length; } return result;
}

test("site wrappers recover TS at byte 71 or 95, leading padding, and non-packet trailers", () => {
  const ts = packets();
  for (const source of [concat(png95, ts), concat(png95.subarray(0, 71), ts), concat(png95, new Uint8Array(9), ts),
    concat(png95, ts, Uint8Array.of(0, 0, 0)), concat(png95, ts, png95.subarray(-12)),
    concat(new TextEncoder().encode("ID3padding"), ts)]) assert.deepEqual(unwrapSegment(source), ts);
});

test("empty PNGs, error pages, isolated sync bytes, and genuinely broken packets are rejected", () => {
  assert.throws(() => unwrapSegment(png95), error => error.code === "EMPTY_MEDIA");
  assert.throws(() => unwrapSegment(png95.subarray(0, 71)), error => error.code === "EMPTY_MEDIA");
  assert.throws(() => unwrapSegment(new TextEncoder().encode("<!doctype html><html>Access denied</html>")), error => error.code === "NON_MEDIA_RESPONSE");
  const fake = new Uint8Array(188 * 5); for (let i = 0; i < 5; i++) fake[i * 188] = 0x47;
  assert.throws(() => unwrapSegment(concat(png95, fake)), error => error.code === "EMPTY_MEDIA");
  assert.throws(() => unwrapSegment(concat(png95, packets(), packets().subarray(0, 60))), error => error.code === "TRUNCATED_TS");
  const broken = packets(); broken[188 * 3] = 0;
  assert.throws(() => unwrapSegment(concat(png95, broken)), error => error.code === "TRUNCATED_TS");
});

test("failure reports distinguish HTTP errors, empty media, body type, and playlist versus segment", async () => {
  const url = "https://fixture.example/video.png?token=PLACEHOLDER;
  await assert.rejects(requestWithRetry(url, { binary: true, attempts: 1, validate: unwrapSegment,
    fetcher: async () => new Response(png95, { headers: { "Content-Type": "image/png" } }) }), error => {
    assert.equal(error.details.bodyBytes, 95); assert.equal(error.details.httpStatus, 200);
    assert.equal(error.details.contentType, "image/png"); assert.equal(error.details.url, url);
    assert.equal(error.details.code, "EMPTY_MEDIA"); assert.equal(error.details.stage, "segment");
    assert.ok(error.details.prefixHex.startsWith("89504e47")); assert.ok(recoverableSegmentFailure(error)); return true;
  });
  await assert.rejects(requestWithRetry("https://fixture.example/missing.m3u8", { attempts: 1,
    fetcher: async () => new Response("missing", { status: 404 }) }), error => {
    assert.equal(error.details.stage, "playlist"); assert.equal(error.details.httpStatus, 404);
    assert.ok(!recoverableSegmentFailure(error)); assert.match(error.message, /Playlist/); return true;
  });
  for (const status of [401, 403]) await assert.rejects(requestWithRetry(url, { binary: true, attempts: 1,
    fetcher: async () => new Response("expired", { status }) }), error => {
    assert.ok(!recoverableSegmentFailure(error)); return true;
  });
  await assert.rejects(requestWithRetry(url, { binary: true, attempts: 1, validate: unwrapSegment,
    fetcher: async () => new Response(null, { status: 204 }) }), error => {
    assert.equal(error.details.bodyBytes, 0); assert.equal(error.details.code, "EMPTY_MEDIA");
    assert.ok(recoverableSegmentFailure(error)); return true;
  });
});

test("strict mode reports the exact segment; recovery saves available media and reports every omission", async () => {
  const fixture = await fixtures();
  const sandbox = {}; vm.createContext(sandbox);
  vm.runInContext(await fs.readFile("player-inspector/vendor/mux.js", "utf8"), sandbox);
  try {
    const normal = (url, options) => requestWithRetry(url, { ...options, attempts: 1, fetcher: fixture.fetcher });
    const playlist = await resolvePlaylist(`${fixture.base}/plain.m3u8`, normal);
    const wrapped = bufferSink();
    await downloadSegments(playlist, { format: "mp4", sink: wrapped, Transmuxer: sandbox.muxjs.mp4.Transmuxer,
      request: (url, options) => requestWithRetry(url, { ...options, attempts: 1, fetcher: async (input, init) => {
        const response = await fixture.fetcher(input, init);
        const data = new Uint8Array(await response.arrayBuffer());
        return new Response(concat(png95.subarray(0, 71), data, Uint8Array.of(0, 0, 0)), { headers: { "Content-Type": "image/png" } });
      } }) });
    const wrappedFile = path.join(fixture.directory, "wrapper71.mp4");
    await fs.writeFile(wrappedFile, wrapped.data()); await verifySeeking(wrappedFile);
    for (const failure of ["empty", 404]) {
      const request = (url, options) => requestWithRetry(url, { ...options, attempts: 1, fetcher: async (input, init) =>
        input === playlist.segments[1].url ? failure === "empty"
          ? new Response(png95, { headers: { "Content-Type": "image/png" } })
          : new Response("missing", { status: failure }) : fixture.fetcher(input, init) });
      const strict = bufferSink();
      await assert.rejects(downloadSegments(playlist, { format: "mp4", sink: strict, workers: 3, request,
        Transmuxer: sandbox.muxjs.mp4.Transmuxer }), error => {
        assert.equal(error.details.segment, 2); assert.equal(error.details.totalSegments, playlist.segments.length);
        assert.equal(error.details.url, playlist.segments[1].url); assert.match(error.message, /Segment 2\//); return true;
      });
      assert.equal(strict.closed, false);
      const recovered = bufferSink(), omissions = [];
      const result = await downloadSegments(playlist, { format: "mp4", sink: recovered, workers: 3, request,
        allowMissing: true, onMissing: item => omissions.push(item), Transmuxer: sandbox.muxjs.mp4.Transmuxer });
      assert.ok(recovered.closed); assert.equal(result.skipped.length, 1); assert.equal(omissions.length, 1);
      assert.equal(result.skipped[0].segment, 2); assert.equal(result.completed, playlist.segments.length - 1);
      const file = path.join(fixture.directory, `recovered-${failure}.mp4`);
      await fs.writeFile(file, recovered.data()); const info = await probe(file);
      assert.ok(info.streams.some(stream => stream.codec_type === "audio"));
      assert.ok(info.streams.some(stream => stream.codec_type === "video")); await verifySeeking(file);
    }
    const none = bufferSink();
    await assert.rejects(downloadSegments(playlist, { format: "mp4", sink: none, allowMissing: true,
      Transmuxer: sandbox.muxjs.mp4.Transmuxer,
      request: (url, options) => requestWithRetry(url, { ...options, attempts: 1,
        fetcher: async () => new Response("missing", { status: 404 }) }) }), /No usable media/);
    assert.equal(none.closed, false);
    const manyMissing = { segments: Array.from({ length: 20 }, (_, i) => ({ url: `${fixture.base}/missing-${i}.ts`, duration: 1 })) };
    await assert.rejects(downloadSegments(manyMissing, { format: "ts", sink: bufferSink(), allowMissing: true,
      request: (url, options) => requestWithRetry(url, { ...options, attempts: 1,
        fetcher: async () => new Response("missing", { status: 404 }) }) }), /Sixteen consecutive/);
  } finally { await fixture.close(); }
});
