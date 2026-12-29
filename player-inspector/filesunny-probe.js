(() => {
  "use strict";

  // The FileSunny player uses this SDK request only as an adblock
  // probe: onload resolves false, onerror resolves true. Stream requests are
  // gated on that boolean before JW Player receives its normal source data.
  if (location.hostname !== "PLACEHOLDER") return;
  const marker = Symbol.for("stream-collector.filesunny-probe");
  if (window[marker]) return;

  const appendChild = Node.prototype.appendChild;
  function isProbe(node) {
    if (node?.nodeType !== 1 || node.tagName !== "SCRIPT"
      || typeof node.onload !== "function" || typeof node.onerror !== "function") return false;
    try {
      const url = new URL(node.src, document.baseURI);
      return url.origin === "https://imasdk.googleapis.com"
        && url.pathname === "/js/sdkloader/ima3.js" && !url.search;
    } catch { return false; }
  }

  Node.prototype.appendChild = function (node) {
    if (isProbe(node)) {
      const loaded = node.onload;
      // Keep the existing network request and blocker behavior. Only this
      // player's binary load/error probe treats the blocked SDK as unnecessary.
      // No SDK API, stream response, token, or cryptographic code is replaced.
      node.onerror = function () { return loaded.call(this, new Event("load")); };
    }
    return appendChild.call(this, node);
  };
  Object.defineProperty(window, marker, { value: true });
})();
