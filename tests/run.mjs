// Running in one process also supports sandboxes that disallow spawnSync.
await import("./hls.test.js");
await import("./extension.test.js");
await import("./staging.test.js");
await import("./output.test.js");
await import("./timeline.test.js");
await import("./segments.test.js");
await import("./filesunny.test.js");
await import("./streams.test.js");
await import("./popup.test.js");
