import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { detectionURL, moduleURL } from "./player-fixture.mjs";

test("popup queues the player playlist while grouping alternative tracks and non-actionable fragments", async () => {
  const base = "https://player.example.test/e/123/session/video-id/play-tt/asset/";
  let streams = [
    { url: `${base}master.txt`, kind: "hls", title: "Video" },
    { url: `${base}index-f1-v1-a1.txt`, kind: "hls", title: "Video", headers: { referer: "https://player.example.test/watch" } },
    { url: `${base}init-s720p-v1.woff`, kind: "mp4", contentType: "video/mp4", title: "Video" }
  ];
  const elements = new Map(), sent = [];
  function makeElement(tagName = "div") {
    return { tagName: tagName.toUpperCase(), children: [], events: new Map(), textContent: "",
      append(...items) { this.children.push(...items); }, replaceChildren(...items) { this.children = items; },
      addEventListener(name, listener) { this.events.set(name, listener); } };
  }
  const get = id => { if (!elements.has(id)) elements.set(id, makeElement()); return elements.get(id); };
  globalThis.document = { getElementById: get, createElement: makeElement };
  globalThis.chrome = { tabs: { async query() { return [{ id: 7 }]; } }, storage: { onChanged: { addListener() {} } },
    runtime: { async sendMessage(message) {
      sent.push(message); return message.type === "list" ? { streams: structuredClone(streams) } : {};
    } } };
  function all(node) { return [node, ...node.children.flatMap(all)]; }
  try {
    const source = await fs.readFile("player-inspector/popup.js", "utf8");
    await import(moduleURL(source.replace('"./lib/detection.js"', JSON.stringify(detectionURL))));
    assert.equal(get("status").textContent, ""); assert.equal(get("count").textContent, "1 source");
    assert.equal(get("streams").children.length, 1);
    const buttons = all(get("streams")).filter(node => node.tagName === "BUTTON");
    assert.equal(buttons.length, 2);
    assert.ok(buttons.every(button => button.textContent !== "Queue MP4"));
    await buttons[0].events.get("click")();
    const queued = sent.find(message => message.type === "open");
    assert.equal(queued.stream.url, `${base}index-f1-v1-a1.txt`);
    assert.equal(queued.stream.headers.referer, "https://player.example.test/watch");
    streams = streams.slice(-1);
    await get("refresh").events.get("click")();
    assert.equal(get("count").textContent, "0 sources"); assert.equal(get("streams").children.length, 0);
  } finally { delete globalThis.chrome; delete globalThis.document; }
});
