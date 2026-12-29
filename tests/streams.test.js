import test from "node:test";
import assert from "node:assert/strict";
import { detectionURL } from "./player-fixture.mjs";
const { groupStreams, mediaKind, describeStream } = await import(detectionURL);

// The player host, paths, and identifiers are synthetic fixtures.
const cdn = "https://cdn.oakshorecreative.online/example-session/example-video/play/example-asset/";
const player = "https://player.example.test/e/1000000000/example-token/example-video/play-tt/example-asset/";
const sampleStreams = [
  { url: `${cdn}seg-1-s720p-v1.woff2`, kind: "mp4", contentType: "video/mp4" },
  { url: `${cdn}init-s720p-v1.woff`, kind: "mp4", contentType: "video/mp4" },
  { url: `${cdn}index-s720p-v1.txt`, kind: "hls", contentType: "application/vnd.apple.mpegurl" },
  { url: `${cdn}index-s1080p-a1.txt`, kind: "hls", contentType: "application/vnd.apple.mpegurl" },
  { url: `${cdn}master.txt`, kind: "hls", contentType: "application/vnd.apple.mpegurl" },
  { url: `${player}index-f1-v1-a1.txt`, kind: "hls", contentType: "application/vnd.apple.mpegurl" },
  { url: `${player}master.txt`, kind: "hls", contentType: "application/vnd.apple.mpegurl" }
].map(stream => ({ ...stream, title: "Example video", headers: { referer: "https://player.example.test/example-player" } }));

test("related playlist and fragment requests become one source with a combined player playlist", () => {
  const groups = groupStreams(sampleStreams);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].primary.url, `${player}index-f1-v1-a1.txt`);
  assert.equal(groups[0].primary.role, "combined");
  assert.equal(groups[0].primary.headers.referer, "https://player.example.test/example-player");
  assert.equal(groups[0].alternatives.length, 4);
  assert.equal(groups[0].fragments.length, 2);
  assert.ok(groups[0].playlists.every(stream => stream.kind === "hls"));
  assert.equal(groups[0].playlists.find(stream => stream.role === "audio").quality, "");
  assert.equal(groups[0].playlists.find(stream => stream.role === "video").quality, "720p");
});

test("MP4 init files and segments are identified despite disguised font extensions", () => {
  assert.equal(mediaKind(`${cdn}init-s720p-v1.woff`, "video/mp4"), "fragment");
  assert.equal(mediaKind(`${cdn}seg-1-s720p-v1.woff2`, "video/mp4"), "fragment");
  assert.equal(mediaKind("https://cdn.example/part1.m4s", "application/octet-stream"), "fragment");
  assert.equal(mediaKind("https://cdn.example/movie.mp4", "video/mp4"), "mp4");
  assert.equal(mediaKind("https://cdn.example/font.woff2", "font/woff2"), null);
  assert.equal(groupStreams(sampleStreams.slice(0, 2)).length, 0);
});

test("generic masters retain their nested audio/video playlists and signatures are unchanged", () => {
  const master = "https://cdn.example/asset/master.m3u8?signature=original%2Bvalue";
  const groups = groupStreams([
    { url: master, kind: "hls" },
    { url: "https://cdn.example/asset/video/video.m3u8?token=PLACEHOLDER, kind: "hls" },
    { url: "https://cdn.example/asset/audio/track-1/audio.m3u8", kind: "hls" }
  ]);
  assert.equal(groups.length, 1); assert.equal(groups[0].primary.url, master);
  assert.equal(groups[0].alternatives.length, 2);
});

test("query-selected videos, unrelated CDN hosts, and different asset IDs remain separate", () => {
  const opaque = groupStreams([{ url: "https://site.example/pl.php?u=one", kind: "hls" },
    { url: "https://site.example/pl.php?u=two", kind: "hls" }]);
  assert.equal(opaque.length, 2);
  const unrelated = groupStreams([sampleStreams[5],
    { url: "https://elsewhere.example/example-video/play/example-asset/master.txt", kind: "hls" },
    { url: player.replace("example-video", "other-video") + "master.txt", kind: "hls" }]);
  assert.equal(unrelated.length, 3);
  assert.match(describeStream(sampleStreams[5]).label, /hint/);
});
