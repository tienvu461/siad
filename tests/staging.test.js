import test from "node:test";
import assert from "node:assert/strict";
import { createStagedSink, clearAbandonedStaging } from "../player-inspector/lib/staging.js";

function fakeStorage() {
  const files = new Map();
  const directory = {
    async getFileHandle(name) {
      const entry = { size: 0, writes: 0, patches: [], closed: false, aborted: false };
      files.set(name, entry);
      return {
        async createWritable() { return {
          async write(value) {
            if (value.type === "write") entry.patches.push({ position: value.position, length: value.data.length });
            else { entry.size += value.byteLength; entry.writes++; }
          },
          async close() { entry.closed = true; }, async abort() { entry.aborted = true; }
        }; },
        async getFile() { assert.ok(entry.closed); return { size: entry.size, name, diskBacked: true }; }
      };
    },
    async removeEntry(name) { files.delete(name); },
    async *entries() { for (const name of files.keys()) yield [name, { kind: "file" }]; }
  };
  return { files, directory, storage: { async getDirectory() { return { async getDirectoryHandle(name) {
    assert.equal(name, "stream-collector-staging"); return directory;
  } }; } } };
}

test("Downloads staging streams beyond 512 MiB, patches the MP4 index, and waits for final save before deleting", async () => {
  const { storage, files } = fakeStorage();
  const controller = new AbortController();
  let finishSave;
  const saving = new Promise(resolve => { finishSave = resolve; });
  let savedFile;
  const sink = await createStagedSink({ storage, signal: controller.signal, save: async file => { savedFile = file; await saving; } });
  const chunk = new Uint8Array(1024 * 1024);
  // The mock stores metadata only. One buffer exercises 600 MiB of logical
  // output without allocating a movie-sized buffer or filling the test disk.
  for (let i = 0; i < 600; i++) await sink.write(chunk);
  await sink.patch(32, new Uint8Array(8));
  const entry = [...files.values()][0];
  assert.equal(entry.size, 600 * 1024 * 1024);
  assert.deepEqual(entry.patches, [{ position: 32, length: 8 }]);
  const completion = sink.close();
  while (!savedFile) await new Promise(resolve => setTimeout(resolve, 1));
  assert.equal(savedFile.size, 600 * 1024 * 1024);
  assert.equal(savedFile.diskBacked, true);
  assert.equal(files.size, 1, "Do not invalidate the File while Chrome is still saving");
  finishSave(); await completion;
  assert.equal(files.size, 0);
});

test("cancellation and final-save failures remove staging files", async () => {
  const { storage, files } = fakeStorage();
  const controller = new AbortController();
  let saved = false;
  const sink = await createStagedSink({ storage, signal: controller.signal, save: async () => { saved = true; } });
  await sink.write(Uint8Array.of(1));
  const entry = [...files.values()][0];
  controller.abort();
  await assert.rejects(sink.write(Uint8Array.of(2)), { name: "AbortError" });
  await sink.abort();
  assert.ok(entry.aborted); assert.equal(saved, false); assert.equal(files.size, 0);
  const failed = await createStagedSink({ storage, signal: new AbortController().signal,
    save: async () => { throw new Error("Chrome save failed"); } });
  await failed.write(Uint8Array.of(1));
  await assert.rejects(failed.close(), /Chrome save failed/);
  assert.equal(files.size, 0);
});

test("startup cleanup removes abandoned staging files without touching unrelated entries", async () => {
  const { storage, files } = fakeStorage();
  files.set("asset-old.part", {}); files.set("unrelated-file", {});
  await clearAbandonedStaging(storage);
  assert.deepEqual([...files.keys()], ["unrelated-file"]);
});
