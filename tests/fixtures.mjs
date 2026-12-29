import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import http from "node:http";
const execute = promisify(execFile);

export async function fixtures({ serve = false } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "stream-collector-test-"));
  // Original test pattern and silent audio; no external media is fetched.
  const inputs = ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=10",
    "-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo", "-t", "4", "-c:v", "libx264", "-pix_fmt", "yuv420p",
    "-preset", "ultrafast", "-g", "10", "-bf", "2", "-c:a", "aac", "-b:a", "64k", "-f", "hls", "-hls_time", "1", "-hls_list_size", "0"];
  await execute("ffmpeg", [...inputs, "-hls_segment_filename", path.join(directory, "seg%d.ts"), path.join(directory, "plain.m3u8")]);
  await execute("ffmpeg", [...inputs, "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", "init.mp4",
    "-hls_segment_filename", path.join(directory, "part%d.m4s"), path.join(directory, "fmp4.m3u8")]);
  for (const [kind, track] of [["video", "v"], ["audio", "a"]]) await execute("ffmpeg", ["-hide_banner", "-loglevel", "error",
    "-i", path.join(directory, "plain.m3u8"), "-map", `0:${track}:0`, "-c", "copy", ...(track === "a" ? ["-bsf:a", "aac_adtstoasc"] : []), "-f", "hls", "-hls_time", "1", "-hls_list_size", "0",
    "-hls_segment_type", "fmp4", "-hls_fmp4_init_filename", `${kind}-init.mp4`,
    "-hls_segment_filename", path.join(directory, `${kind}%d.m4s`), path.join(directory, `${kind}.m3u8`)]);
  await fs.writeFile(path.join(directory, "split-master.m3u8"), '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Main",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="audio"\nvideo.m3u8\n');
  const plain = await fs.readFile(path.join(directory, "plain.m3u8"), "utf8");
  const segmentNames = plain.split(/\r?\n/).filter(line => line && !line.startsWith("#"));
  const segments = await Promise.all(segmentNames.map(name => fs.readFile(path.join(directory, name))));
  const prefix = Buffer.from([137,80,78,71,13,10,26,10, 0,0,0,0,73,69,78,68,0,0,0,0]);
  for (let i = 0; i < segmentNames.length; i++) await fs.writeFile(path.join(directory, `wrapped${i}.png`), Buffer.concat([prefix, segments[i]]));
  await fs.writeFile(path.join(directory, "wrapped.m3u8"), plain.replace(/seg(\d+)\.ts/g, "wrapped$1.png"));
  let offset = 0;
  const ranged = segments.map(data => {
    const text = `#EXTINF:1,\n#EXT-X-BYTERANGE:${data.length}@${offset}\nall.ts`;
    offset += data.length; return text;
  });
  await fs.writeFile(path.join(directory, "all.ts"), Buffer.concat(segments));
  await fs.writeFile(path.join(directory, "range.m3u8"), `#EXTM3U\n${ranged.join("\n")}\n#EXT-X-ENDLIST\n`);
  const requests = [];
  let flaky = 0;
  const handler = async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    requests.push({ path: url.pathname, headers: req.headers });
    if (url.pathname === "/page") {
      res.setHeader("Content-Type", "text/html");
      return res.end('<!doctype html><title>Local fixture video</title><iframe src="/frame"></iframe>');
    }
    if (url.pathname === "/frame") {
      res.setHeader("Content-Type", "text/html");
      return res.end('<!doctype html><title>Player</title><script>fetch("/opaque?token=PLACEHOLDER;
    }
    if (url.pathname === "/redirect.m3u8") { res.writeHead(302, { Location: "/plain.m3u8" }); return res.end(); }
    if (url.pathname === "/master.m3u8") {
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nplain.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nwrapped.m3u8\n');
    }
    if (url.pathname === "/bad.m3u8") {
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      return res.end('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key"\n#EXTINF:1,\nseg0.ts\n#EXT-X-ENDLIST\n');
    }
    if (url.pathname === "/flaky.ts" && flaky++ === 0) { res.writeHead(503); return res.end("retry"); }
    if (url.pathname === "/gated.m3u8" && (req.headers.referer !== "https://player.example/watch" || req.headers.origin !== "https://player.example")) {
      res.writeHead(403); return res.end("missing playback headers");
    }
    const name = ["/opaque", "/gated.m3u8"].includes(url.pathname) ? "plain.m3u8" : url.pathname === "/flaky.ts" ? "seg0.ts" : path.basename(url.pathname);
    try {
      const data = await fs.readFile(path.join(directory, name));
      res.setHeader("Content-Type", name.endsWith(".m3u8") ? "application/vnd.apple.mpegurl" : name.endsWith(".mp4") || name.endsWith(".m4s") ? "video/mp4" : "application/octet-stream");
      const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || "");
      if (range) {
        const start = Number(range[1]), end = Number(range[2]);
        res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${data.length}` });
        return res.end(data.subarray(start, end + 1));
      }
      res.end(data);
    } catch { res.writeHead(404); res.end("missing"); }
  };
  let server;
  if (serve) {
    server = http.createServer(handler);
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "PLACEHOLDER", resolve); });
  }
  const fetcher = async (input, init = {}) => {
    init.signal?.throwIfAborted();
    const url = new URL(input);
    const response = await new Promise((resolve, reject) => {
      const headers = new Headers();
      let status = 200;
      const res = {
        setHeader(name, value) { headers.set(name, value); },
        writeHead(code, extra = {}) { status = code; for (const [name, value] of Object.entries(extra)) headers.set(name, value); },
        end(body = "") { resolve(new Response(body, { status, headers })); }
      };
      handler({ url: url.pathname + url.search, headers: Object.fromEntries(new Headers(init.headers)) }, res).catch(reject);
    });
    if (response.status === 302) return fetcher(new URL(response.headers.get("location"), input), init);
    Object.defineProperty(response, "url", { value: String(input) });
    return response;
  };
  return { directory, plain, segments, requests, fetcher, base: server ? `http://PLACEHOLDER:${server.address().port}` : "https://fixture.example",
    async close() { if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } await fs.rm(directory, { recursive: true, force: true }); }
  };
}

export async function probe(file) {
  const result = await execute("ffprobe", ["-v", "error", "-show_format", "-show_streams", "-of", "json", file]);
  return JSON.parse(result.stdout);
}

export async function verifySeeking(file) {
  const result = await execute("ffmpeg", ["-v", "error", "-ss", "2", "-i", file, "-map", "0:v:0", "-frames:v", "1", "-f", "framemd5", "-"]);
  if (!result.stdout.split("\n").some(line => line && !line.startsWith("#"))) throw new Error("Seeking did not decode a video frame.");
  await execute("ffmpeg", ["-v", "error", "-ss", "2", "-i", file, "-map", "0:a:0", "-t", "0.2", "-f", "null", "-"]);
}

export function bufferSink() {
  const chunks = [];
  return {
    closed: false,
    async write(data) { chunks.push(Buffer.from(data)); },
    async patch(position, data) {
      let offset = 0;
      for (const chunk of chunks) {
        const start = Math.max(position, offset), end = Math.min(position + data.length, offset + chunk.length);
        if (end > start) chunk.set(data.subarray(start - position, end - position), start - offset);
        offset += chunk.length;
      }
    },
    async close() { this.closed = true; }, async abort() {},
    data() { return Buffer.concat(chunks); }
  };
}
