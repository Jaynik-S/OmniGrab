# <img src="docs/images/omnigrab-logo.png" alt="OmniGrab logo" width="100" height="100" align="absmiddle"> OmniGrab

## 📖 Project overview

OmniGrab is a Chrome extension that finds media on the current page and saves supported HLS videos and direct MP4 files. It combines network observations, page media elements, Resource Timing, and manifest parsing to identify sources and available qualities.

Downloads run entirely in the browser. OmniGrab remuxes supported HLS video and audio into MP4 without re-encoding. For direct MP4s it copies the original bytes and checks the staged file before saving. No native companion app is required.

## ✨ Features

- Detect direct media files, HLS playlists, and DASH manifests.
- Show available qualities, duration, dimensions, and source evidence when available.
- Save a direct MP4 or select an HLS quality and edit the output filename.
- Track downloads across popup closure, with cancel, retry, and download-again controls.
- Copy source URLs and inspect technical details on demand.
- Rescan dynamic pages and media inside frames and open shadow roots.

<p align="center">
  <img src="docs/images/omnigrab-demo.png" alt="OmniGrab Dusk popup with playback guidance, Rescan and collapsed Diagnostics" width="320">
</p>

*Demo screenshot: the popup before a video source has been detected.*

## 📦 Install locally

Requires **Node.js 24+**, **npm**, and **Chrome 120+**.

```powershell
npm.cmd ci
npm.cmd run check
```

On macOS or Linux, use `npm` in place of `npm.cmd`.

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the generated `dist` folder.
3. Pin OmniGrab from Chrome's Extensions menu.
4. Reload existing webpage tabs so the content scripts can start.

After changing extension code, run `npm.cmd run build`, reload the extension, and reload the webpage.

## 🚀 How to use

1. Open a video page and start playback so Chrome requests the media.
2. Open OmniGrab. Use **Rescan** if the source has not appeared.
3. Identify the video by preview and duration. Open **Source details** for the URL and technical information. Choose a quality when available.
4. Use **Rename** to edit the filename if needed. Click **Download** and keep the originating page open. You can close the popup and reopen **Downloads** to check progress or cancel.
5. Wait for **Saved by Chrome**, then find the MP4 in Chrome's downloads. Use **Retry** after a failed attempt, or **Download again** for another copy.

Refreshing or navigating the page clears its earlier failed/interrupted downloads once cleanup finishes. Saved history and other tabs are preserved. Downloads still active in Chrome retain their save state.

An unknown total size is normal for some playlists. OmniGrab checks browser storage before starting and enforces a limit as it writes. Transient HLS reads retry automatically. If a download fails, look beside its button for the reason or open **Download details** for the job ID, failure stage, HTTP status when available, and byte counts.

See [playback timing and Windows decoder tests](docs/PLAYBACK_TIMING.md), [download comparisons](docs/DOWNLOAD_PARITY.md) and [HLS recovery tests](docs/HLS_DOWNLOAD_RELIABILITY.md).

**Previews** use the video’s poster or a frame already decoded by the player. Opening the popup can request the poster from its original site. The extension applies the Dusk filter locally, without AI services or uploads. Thumbnails are held in memory only while the popup is open. If the browser blocks access or a player cannot be matched, the mascot appears instead.

**Rescan** checks current media elements and resource history, retries failed manifest probes and refreshes previews. It does not start playback or seek.

## 🎞️ Supported media

Detection and downloading have different coverage:

| Source | Detection | Download support |
| --- | --- | --- |
| Direct files, including MP4 and WebM | Network metadata and loaded media elements | Confirmed, unprotected MP4 video. Files over 64 MiB require HTTP range support |
| HLS (`.m3u8`) | Master/media playlists, qualities, duration, and protection indicators | Supported unprotected VOD with H.264 video and AAC audio |
| DASH (`.mpd`) | Representations, metadata, and segment relationships | Not implemented |
| Blob / Media Source Extensions | Local playback context; remote sources are detected separately | No direct blob/MSE capture |

Live downloading, encrypted/DRM media, arbitrary codecs, and site-specific extraction are unsupported. A detected source can still fail to download because of expired URLs, authentication, CORS, unavailable storage, or unsupported playlist constructs. Exact Video DownloadHelper coverage is not guaranteed.

## 🛠️ Implementation

### 🔍 Detection module

See the [detection reassessment and browser comparison](docs/ENGINE_REASSESSMENT.md) for the current evidence, known limits, and reproduction commands.

1. **Collect observations.** [`RequestTracker`](src/background/network.ts) captures request context, redirect identity, response status, MIME type, suggested filename, and total byte length through `chrome.webRequest`. [`observeMedia` and `collectResources`](src/content/collector.ts) inspect video/audio elements, source alternatives, dynamic DOM changes, open shadow roots, and Resource Timing entries in each injected frame. [Page declarations](src/content/declarations.ts) can supply candidate URLs and titles without initiating network requests.
2. **Classify sources.** [`classify`](src/core/classify.ts) combines URL and query hints, response headers, and loaded media metadata. It filters fragments and unsuccessful responses. Blob URLs remain unresolved context. A playlist-looking URL alone is not confirmation.
3. **Merge evidence.** [`ingest`](src/core/reducer.ts) deduplicates observations, tracks tab/frame/document identity, and groups known child playlists and segments under their source. Navigation fences reject stale observations. Signed URL query strings are preserved.
4. **Verify manifests.** [`ManifestProbe`](src/background/manifest-probe.ts) fetches candidate playlists with up to four concurrent probes, a five-second deadline, and a 2 MiB body limit. It can fall back to the originating content-script document under normal page CORS. [`parseHls`](src/manifests/hls.ts) and [`parseDash`](src/manifests/dash.ts) extract variants, duration, protection indicators, and resource relationships. Detection does not fetch encryption keys or download the video segments.
5. **Update the popup.** [`DetectionStore`](src/background/store.ts) persists session snapshots. The [popup controller](src/popup/index.ts) requests the active tab's snapshot and listens to storage changes; [`renderSnapshot`](src/popup/view.ts) separates video and audio, offers eligible quality controls, and shows expandable diagnostics.
