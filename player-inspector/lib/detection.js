export function mediaKind(url, contentType = "") {
  let pathname;
  try { pathname = new URL(url).pathname; } catch { return null; }
  if (/\.m3u8?$/i.test(pathname) || /(?:vnd\.apple\.mpegurl|(?:x-)?mpegurl)/i.test(contentType)) return "hls";
  if (/\.mpd$/i.test(pathname) || /dash\+xml/i.test(contentType)) return "dash";
  if (/\.(?:m4s|cmfv|cmfa)$/i.test(pathname)) return "fragment";
  if (/\.mp4$/i.test(pathname) || /(?:video|audio)\/mp4/i.test(contentType)) {
    return isMediaFragmentURL(url) ? "fragment" : "mp4";
  }
  return null;
}

export function isMediaFragmentURL(value) {
  let name;
  try { name = new URL(value).pathname.split("/").pop(); } catch { return false; }
  if (/\.(?:m4s|cmfv|cmfa)$/i.test(name)) return true;
  return /^(?:init(?:[._-]|$)|seg(?:ment)?[-_]?\d+(?:[._-]|$))/i.test(name)
    && /\.(?:mp4|woff2?|m4s|cmfv|cmfa)$/i.test(name);
}

export function describeStream(stream) {
  const url = new URL(stream.url), name = url.pathname.split("/").pop();
  const kind = isMediaFragmentURL(stream.url) ? "fragment" : mediaKind(stream.url, stream.contentType) || stream.kind || "hls";
  const playerHost = url.hostname =PLACEHOLDER "PLACEHOLDER";
  let role = kind === "fragment" ? "fragment" : kind === "mp4" ? "file" : kind === "dash" ? "dash" : "playlist";
  if (kind === "hls") {
    if (/^master(?:[._-]|$)/i.test(name)) role = "master";
    else {
      const video = /(?:^|[-_])v\d+(?=[-_.]|$)/i.test(name), audio = /(?:^|[-_])a\d+(?=[-_.]|$)/i.test(name);
      if (video && audio) role = "combined";
      else if (video) role = "video";
      else if (audio) role = "audio";
    }
  }
  // These are filename hints, not a substitute for parsing the selected HLS
  // manifest. The downloader always resolves the actual playlist contents.
  const labels = { master: "Master playlist", combined: "Video + audio · name hint", video: "Video track · name hint",
    audio: "Audio track · name hint", playlist: "HLS playlist", file: "MP4 file", dash: "DASH", fragment: "Media fragment" };
  const quality = role === "audio" ? "" : /(?:^|[-_])s?(2160|1440|1080|720|540|480|360|240)p(?=[-_.]|$)/i.exec(name)?.[1];
  const score = ({ combined: playerHost ? 130 : 85, master: playerHost ? 120 : 110,
    playlist: 90, file: 80, video: 50, audio: 40, dash: 10, fragment: 0 })[role];
  let family = null;
  if (playerHost || url.hostname.endsWith(".oakshorecreative.online")) {
    const match = /\/([a-z0-9_-]+)\/play(?:-tt)?\/([a-z0-9_-]+)\/[^/]+$/i.exec(url.pathname);
    if (match) family = `filesunny:${match[1]}:${match[2]}`;
  }
  return { ...stream, kind, role, label: labels[role], quality: quality ? `${quality}p` : "", score,
    family, origin: url.origin, directory: url.pathname.slice(0, url.pathname.lastIndexOf("/") + 1) };
}

export function groupStreams(streams) {
  const described = streams.flatMap(stream => { try { return [describeStream(stream)]; } catch { return []; } });
  const masters = described.filter(stream => stream.role === "master");
  const groups = new Map();
  for (const stream of described) {
    const url = new URL(stream.url);
    const parent = masters.filter(master => master.origin === stream.origin && url.pathname.startsWith(master.directory))
      .sort((a, b) => b.directory.length - a.directory.length)[0];
    // Opaque PHP/query endpoints can select different videos in the same path;
    // keep them separate unless a real master/child relationship was observed.
    const key = stream.family || (parent ? `${parent.origin}${parent.directory}`
      : /\.(?:php|aspx?)$/i.test(url.pathname) || url.pathname.endsWith("/")
        ? stream.url : `${stream.origin}${stream.directory}`);
    if (!groups.has(key)) groups.set(key, { key, playlists: [], fragments: [] });
    const group = groups.get(key);
    (stream.kind === "fragment" ? group.fragments : group.playlists).push(stream);
  }
  return [...groups.values()].filter(group => group.playlists.length).map(group => {
    group.playlists.sort((a, b) => b.score - a.score || (b.updated || 0) - (a.updated || 0));
    return { ...group, primary: group.playlists[0], alternatives: group.playlists.slice(1) };
  }).sort((a, b) => b.primary.score - a.primary.score || (b.primary.updated || 0) - (a.primary.updated || 0));
}
