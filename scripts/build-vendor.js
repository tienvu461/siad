import fs from "node:fs";
import path from "node:path";

// Static CommonJS wrapper: no eval, remote scripts, bundler dependency, or
// runtime package loader. The original upstream sources are kept unchanged.
const root = "third-party/mux.js";
const files = [];
function walk(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (file.endsWith(".js")) files.push(file);
  }
}
walk(root);
const modules = files.sort().map(file => {
  const name = path.relative(root, file).replaceAll(path.sep, "/");
  return `${JSON.stringify(name)}: function(module, exports, require) {\n${fs.readFileSync(file, "utf8")}\n}`;
}).join(",\n");
const bundle = `/* mux.js 7.1.1; Apache-2.0; Copyright Brightcove. See mux-LICENSE. */
(() => { "use strict";
const modules = {${modules}};
const cache = {};
function load(name) {
  if (cache[name]) return cache[name].exports;
  const module = cache[name] = {exports:{}};
  modules[name](module, module.exports, relative => {
    const parts = name.split('/'); parts.pop();
    for (const part of relative.split('/')) {
      if (part === '..') parts.pop(); else if (part !== '.') parts.push(part);
    }
    const base = parts.join('/');
    const resolved = [base, base + '.js', base + '/index.js'].find(key => modules[key]);
    if (!resolved) throw new Error('Missing bundled dependency: ' + relative);
    return load(resolved);
  });
  return module.exports;
}
globalThis.muxjs = {mp4: load('lib/mp4/transmuxer.js')};
})();\n`;
fs.mkdirSync("player-inspector/vendor", { recursive: true });
fs.writeFileSync("player-inspector/vendor/mux.js", bundle);
fs.copyFileSync(`${root}/LICENSE`, "player-inspector/vendor/mux-LICENSE");
console.log(`Bundled ${files.length} upstream modules (${bundle.length} characters).`);
