# Stream Collector

A Chrome Manifest V3 extension for detecting media playlists, queueing downloads,
and assembling video files locally. HLS video and audio tracks can be remuxed
into an indexed MP4 without a server, Python, or an FFmpeg installation at runtime.

## Features

- Detect HLS playlists by URL or response MIME type, including extensionless
  endpoints and playlists with nonstandard filenames.
- Group related playlists and track choices while excluding initialization files
  and individual media fragments from standalone-video downloads.
- Process one asset at a time across the extension, with up to 12 parallel
  segment requests within that asset.
- Resolve nested masters, select the highest or lowest bitrate, and include
  associated default audio renditions.
- Assemble seekable MP4 files from supported MPEG-TS or fragmented-MP4 inputs.
- Save large HLS videos to Chrome's configured Downloads location using temporary
  disk storage, or stream directly to a folder selected by the user.
- Retain failed jobs for retry and optionally recover available segments with an
  explicit incomplete-output label and omission report.

## Build and install

Requirements: Chrome 120 or later and Node.js 22 or later for development.

From the repository root:

```sh
npm ci
npm run build
```

The build creates the local media-library bundle under `player-inspector/vendor/`.
Generated files are ignored by Git, so this step is required after a fresh clone.
The build uses the checked-in third-party sources and does not fetch runtime code.

1. Open `chrome://extensions` and enable **Developer mode**.
2. Choose **Load unpacked** and select `player-inspector`, the folder containing
   `manifest.json`.
3. Open or reload a video page and start playback.
4. Open **Stream Collector** from Chrome's Extensions menu.
5. Choose a player playlist or master playlist and click **Add to download queue**.

To upgrade, rebuild the extension, click **Reload** on its extensions-page card,
close old download-manager tabs, and reload the video page. Extension storage
and pending jobs remain associated with the same unpacked installation path.

## Choosing a stream

Use a master playlist when video and audio are delivered separately. Selecting
a video-only playlist cannot supply an audio track that it does not reference.
Track labels marked **name hint** are inferred from filenames; the selected
manifest determines the actual tracks.

Related choices appear under **Other playlists and tracks**. Initialization files
and segments are components of a stream and cannot be queued as full videos.
Playlists are identified by content type as well as filename, so a `.txt` or PHP
URL can still be an HLS playlist.

The **Paste a playlist** option opens the manager for manual URLs or bulk imports.
Preserve the complete URL, including its query string. Replay the source page to
capture a fresh URL when a signed link expires.

Some player compatibility hooks are scoped to the public hosts listed in
`player-inspector/manifest.json`. Sites may still require normal playback
interaction before they request a stream. Capture does not require DevTools.

## Queue and saving

All capture buttons, pasted URLs, and bulk imports share one queue. Only one asset
downloads, assembles, and saves at a time. Video and its separate audio rendition
count as one asset. Parallel-segment settings apply within that asset.

Repeated clicks for the same pending URL and output options reuse its queue entry.
**Pause queue** lets the current asset finish before holding the next one.
**Cancel current asset** stops that asset while later queued work continues.
Closing the manager pauses the queue and returns its active asset to pending;
that asset restarts from the beginning when resumed.

**Downloads folder** uses an origin-private temporary file, then saves the finished
video through Chrome. Temporary files are cleaned up after saving or cancellation,
and abandoned files are removed on the next manager startup. Allow free disk
space for both the temporary file and the final copy during saving.

**Choose another output folder** streams directly to a folder you select. Existing
filenames are not overwritten. Folder access must be selected again after
reloading the manager. A failed folder download can leave an empty placeholder.

MP4 output includes durations, sample timing, chunk offsets, and keyframe indexes
for seeking. The movie index is written at the end, so assembly must finish before
playback. Backward timestamp jumps and clock rounding are normalized at segment
boundaries without re-encoding the media.

## Recovery and diagnostics

Strict downloads stop on unavailable or invalid media. Failed jobs expose
**Request details** and an **Export download report** action containing the request
stage, URL, segment number, HTTP status, response type, and available byte counts.

**Retry with recovery** or the **Recovery mode** checkbox can continue past
individual 404/410 responses, empty images, and invalid media segments after
retries. These outputs have `.recovered` in their filename. Jobs with omitted
segments are marked **incomplete** and retain an omission report. Missing footage
is not replaced with repeated or generated content; playback can have gaps.
A normal **Retry** returns to strict mode.

Recovery does not skip playlist or initialization failures, 401/403 responses,
codec/MP4 assembly errors, or cancellation. It stops after 16 consecutive missing
segments or if a required track has no usable media.

## Supported formats and limits

| Input | Support |
| --- | --- |
| Completed, unencrypted HLS | Nested masters, relative URLs, bitrate selection |
| MPEG-TS | H.264/AAC to MP4, or original combined TS output |
| PNG-wrapped TS | Standard wrappers, short prefixes, and bounded packet resynchronization |
| Fragmented MP4 | Stable initialization/sample descriptions, byte ranges, separate audio/video |
| Direct MP4 | Downloads up to 128 MiB |
| DASH | Detection only |

Live streams, encrypted HLS, packed raw AAC, changing codec initializations,
and explicitly marked `#EXT-X-DISCONTINUITY` or `#EXT-X-GAP` entries are unsupported.
Separate audio requires MP4 output. Audio selection uses the default/autoselect
rendition; there is no language picker.

Playlists are limited to 4 MiB and individual segments to 128 MiB. Failed requests
retry four times with 1/2/4-second backoff and a 40-second timeout. Segment
parallelism defaults to 8 and can be set from 1 to 12. The pending queue holds up
to 200 assets.

## Permissions and privacy

The extension requests:

- `webRequest` and HTTP(S) host access to observe media requests across page,
  player, and CDN origins.
- `downloads` to save completed files.
- `storage` for captured URLs, the queue, and local job history.
- `unlimitedStorage` for large temporary videos, subject to physical disk space.
- `activeTab` for the current source tab.
- `declarativeNetRequestWithHostAccess` to restore playback Referer/Origin values
  on the extension's own media requests while an asset runs.

Chrome manages cookies for requests. Cookie and Authorization headers are not
recorded. Captured URLs stay in session storage and are cleared on source-page
navigation. Queued URLs, Referer/Origin values, diagnostics, and job history stay
in local extension storage. No analytics or capture-history upload service is used.

Exported reports and queue files can contain signed playback URLs. Review these
before sharing them. Keep local traffic captures and downloaded media under
`captures/`, `artifacts/`, or `downloads/`; these directories are ignored by Git.

## Development

```sh
npm ci
npm run build
npm test
```

The test command rebuilds the generated bundle automatically. Unit and integration
tests require `ffmpeg` and `ffprobe` on `PATH`; the installed extension does not.
Media fixtures are generated locally from test patterns and silent audio.
Tests cover playlist selection, segment parsing, audio/video muxing, seeking,
timestamp repair, queue concurrency, temporary-file cleanup, recovery, and UI
selection using synthetic request data.

For browser tests:

```sh
npx playwright-core install chromium
npm run test:browser
```

`STREAM_COLLECTOR_BROWSER` can point to an existing unbranded Chromium executable.
Browser tests require local HTTP sockets and browser-process startup. Passing the
non-browser tests alone does not verify every live website or browser environment.

### Repository layout

- `player-inspector/`: extension source and manifest.
- `scripts/`: local build tooling.
- `tests/`: synthetic fixtures and automated checks.
- `third-party/mux.js/`: upstream media-library sources, provenance, and license.
- `player-inspector/vendor/`: generated runtime bundle and copied license; ignored.
- `dist/` and `test-results/`: local build/test outputs; ignored.

### Third-party notices

The bundled media library is mux.js, licensed under Apache-2.0. Its unmodified
sources, license, and pinned upstream commit are retained in `third-party/mux.js/`.
The build copies its license beside the generated browser bundle. See
`third-party/mux.js/UPSTREAM.md` for provenance.
