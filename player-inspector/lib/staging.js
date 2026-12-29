const STAGING_DIRECTORY = "stream-collector-staging";
const PREFIX = "asset-";

async function stagingDirectory(storage) {
  if (!storage?.getDirectory) throw new Error("Temporary disk storage is unavailable. Choose an output folder instead.");
  const root = await storage.getDirectory();
  return root.getDirectoryHandle(STAGING_DIRECTORY, { create: true });
}

// The registered manager calls this before claiming any work. These files only
// belong to abandoned downloads from an earlier manager session.
export async function clearAbandonedStaging(storage = navigator.storage) {
  const directory = await stagingDirectory(storage);
  for await (const [name, handle] of directory.entries()) {
    if (handle.kind === "file" && name.startsWith(PREFIX) && name.endsWith(".part")) await directory.removeEntry(name);
  }
}

export async function createStagedSink({ save, signal, storage = navigator.storage }) {
  signal.throwIfAborted();
  const directory = await stagingDirectory(storage);
  const name = `${PREFIX}${crypto.randomUUID()}.part`;
  let stream, closed = false, removed = false;
  const remove = async () => {
    if (removed) return;
    try { await directory.removeEntry(name); removed = true; }
    catch (error) { if (error.name === "NotFoundError") removed = true; else throw error; }
  };
  try {
    const handle = await directory.getFileHandle(name, { create: true });
    stream = await handle.createWritable();
    return {
      async write(data) { signal.throwIfAborted(); await stream.write(data); },
      async patch(position, data) { signal.throwIfAborted(); await stream.write({ type: "write", position, data }); },
      async close() {
        try {
          signal.throwIfAborted();
          await stream.close();
          closed = true;
          signal.throwIfAborted();
          // getFile returns a disk-backed snapshot. Keep it alive until Chrome
          // finishes copying it to Downloads; do not arrayBuffer() this file.
          await save(await handle.getFile());
        } finally {
          if (!closed) await stream.abort().catch(() => {});
          await remove();
        }
      },
      async abort() {
        if (!closed) await stream.abort().catch(() => {});
        await remove();
      }
    };
  } catch (error) {
    await remove().catch(() => {});
    throw error;
  }
}
