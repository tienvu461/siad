// Keep the disk-backed File as a Blob part: assigning the final name and media
// type must not read a multi-gigabyte video into an ArrayBuffer.
export function videoDownloadFile(file, filename) {
  const extension = /\.(mp4|ts)$/i.exec(filename)?.[1].toLowerCase();
  if (!extension) throw new Error("The video filename must end with .mp4 or .ts.");
  return new File([file], filename, {
    type: extension === "mp4" ? "video/mp4" : "video/mp2t",
    lastModified: file.lastModified ?? Date.now()
  });
}
