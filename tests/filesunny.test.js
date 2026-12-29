import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import vm from "node:vm";
import { playerHost, playerEntry, withFixtureHost } from "./player-fixture.mjs";

const fix = withFixtureHost(await fs.readFile("player-inspector/filesunny-probe.js", "utf8"));
// Minimal SDK load/error probe fixture; no third-party player bundle is run.
const probeSource = '()=>new Promise(resolve=>{const script=document.createElement("script");script.onerror=()=>resolve(true);script.onload=()=>resolve(false);script.src="https://imasdk.googleapis.com/js/sdkloader/ima3.js";document.body.appendChild(script)})';

function environment({ patched = true, blocked = true, hostname = PLACEHOLDER } = {}) {
  const inserted = [];
  class Element {
    constructor(tag) { this.nodeType = 1; this.tagName = tag.toUpperCase(); this.src = ""; }
    appendChild(node) {
      if (!(node instanceof Element)) throw new TypeError("Expected a Node");
      inserted.push(node);
      if (node.tagName === "SCRIPT") queueMicrotask(() => {
        if (blocked) node.onerror?.(new Event("error")); else node.onload?.(new Event("load"));
      });
      return node;
    }
  }
  const document = { baseURI: `https://${hostname}/example-player`, body: new Element("body"), createElement: tag => new Element(tag) };
  const sandbox = { Node: Element, document, location: { hostname }, URL, Event };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  const originalAppend = Element.prototype.appendChild;
  if (patched) vm.runInContext(fix, sandbox);
  const probe = vm.runInContext(`(${probeSource})`, sandbox);
  return { sandbox, document, inserted, probe, Element, originalAppend };
}

test("a blocked SDK probe passes with the scoped compatibility fix", async () => {
  const original = environment({ patched: false });
  assert.equal(await original.probe(), true);
  const patched = environment();
  assert.equal(await patched.probe(), false);
  assert.equal(patched.inserted.length, 1);
  assert.equal(patched.inserted[0].src, "https://imasdk.googleapis.com/js/sdkloader/ima3.js");
});

test("successful SDK loads retain their existing result", async () => {
  const page = environment({ blocked: false });
  assert.equal(await page.probe(), false);
});

test("other scripts and SDK URL variants retain their error callbacks", async () => {
  const page = environment();
  for (const src of ["https://cdn.example/player.js", "https://imasdk.googleapis.com/js/sdkloader/other.js",
    "https://imasdk.googleapis.com/js/sdkloader/ima3.js?other=1", "https://imasdk.googleapis.com.evil.example/js/sdkloader/ima3.js"]) {
    let loaded = false, failed = false;
    const script = page.document.createElement("script"); script.src = src;
    script.onload = () => { loaded = true; }; script.onerror = () => { failed = true; };
    assert.equal(page.document.body.appendChild(script), script);
    await new Promise(resolve => queueMicrotask(resolve));
    assert.equal(failed, true, src); assert.equal(loaded, false, src);
  }
});

test("the fix is idempotent, inactive on other hosts, and preserves append semantics", async () => {
  const page = environment();
  const append = page.Element.prototype.appendChild;
  vm.runInContext(fix, page.sandbox);
  assert.equal(page.Element.prototype.appendChild, append);
  const element = page.document.createElement("div");
  assert.equal(page.document.body.appendChild(element), element);
  assert.throws(() => page.document.body.appendChild("not a node"), TypeError);
  const other = environment({ hostname: "unrelated.example" });
  assert.equal(other.Element.prototype.appendChild, other.originalAppend);
  assert.equal(await other.probe(), true);
});

test("manifest injects the fix before scripts, inside matching player frames", async () => {
  const entry = playerEntry;
  assert.deepEqual(entry.matches.map(withFixtureHost), [`https://${playerHost}/*`]);
  assert.equal(entry.run_at, "document_start"); assert.equal(entry.world, "MAIN"); assert.equal(entry.all_frames, true);
});
