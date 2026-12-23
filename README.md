<div align="center">

<img src="extension/icons/omnigrab-128.png" width="88" height="88" alt="OmniGrab mascot holding a video play card">

# OmniGrab

**Find media on a page and save HLS, DASH, and direct files right inside Chrome — no companion app, account, or re-encoding.**

![Chrome MV3](https://img.shields.io/badge/Chrome-MV3%20%28120%2B%29-2f6f4e?style=flat-square)
![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square)
![TypeScript](https://img.shields.io/badge/TypeScript-7-3178c6?style=flat-square)

[Quick start](#quick-start) · [What you can save](#what-you-can-save) · [How it works](#how-it-works) · [Development](#development) · [License & credits](#license-and-credits)

<br>

<img src="docs/images/omnigrab-demo.png" width="360" alt="OmniGrab popup showing a detected demo video with 1080p selected, Download, Source details, Rename, and Diagnostics">

</div>

## Overview

Web video is often split across manifests and segments, buried inside iframes, or bound to `blob:` URLs that browsers will not save directly. **OmniGrab** is a Chrome Manifest V3 extension for people who want to save playable web video and audio cleanly without installing a separate desktop helper or signing in.

Everything runs locally inside Chrome. OmniGrab combines network metadata, DOM observation, and manifest parsing to confirm real media sources, then copies the original tracks into an MP4 container or downloads direct files in their native format—preserving original quality with zero transcoding.

## Key features

- **Hybrid media discovery** — When players load media dynamically or after a service worker wakes up, network listeners, `ISOLATED` content scripts, and Resource Timing entries work together to surface confirmed sources and group variants accurately.
- **Lossless stream-copy remuxing** — For HLS and DASH on-demand streams, OmniGrab copies original H.264, HEVC, VP9, or AV1 video and audio tracks directly into MP4 without re-encoding or slowing down playback.
- **Resilient background downloads** — When a segment drops or times out, unconsumed read windows retry with backoff inside a disk-backed OPFS writer so long videos can finish cleanly even if you close the popup.
- **Local previews & clear diagnostics** — Thumbnails are generated locally, and download failures preserve exact stage, HTTP status, and byte counts separate from page-detection diagnostics.

## What you can save

| Source | Saved file | Requirements |
| --- | --- | --- |
| **Direct video** | MP4 or WebM | A confirmed, accessible media file |
| **Direct audio** | MP3, M4A, AAC, WAV, FLAC, Opus, Ogg, or WebM audio | A direct file URL |
| **HLS (`.m3u8`)** | MP4 | Unencrypted video on demand, including silent video without a required audio track |
| **DASH (`.mpd`)** | MP4 | Unencrypted, single-period video on demand with a supported segment layout |

For HLS and DASH, track configurations must be compatible with MP4, and your media player needs to support the original codecs.

> [!NOTE]
> OmniGrab can detect more sources than it can save. Live streams, encrypted or DRM-protected media, and direct capture of `blob:` or Media Source Extensions buffers are unsupported. A player using a `blob:` URL may still expose a downloadable HLS or DASH manifest.

## Quick start

**Prerequisites:** [Node.js 24+](https://nodejs.org/) with npm, and Chrome 120 or later.

```sh
git clone https://github.com/Jaynik-S/OmniGrab.git
cd OmniGrab
npm ci
npm run build
```

> If PowerShell blocks `npm.ps1`, run `npm.cmd ci` and `npm.cmd run build`.

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked**, select the generated `dist/` folder, and pin **OmniGrab** to the toolbar.
3. Open a page with playable media, start playback, and click the OmniGrab icon.
4. Pick a quality if offered and click **Download**.

**Expected result:** The **Downloads** view opens automatically, tracks progress by size or duration, and hands the finished file to Chrome. Keep the source tab open while OmniGrab fetches media (you can close the popup). Once complete, choose **Show in folder**.

### Popup controls

| Control | What it does |
| --- | --- |
| **Toolbar badge** | Shows the confirmed video count (green), `↓` during an active download (blue), or `!` if a job fails (red). |
| **Rename** | Edits the output filename. Press <kbd>Enter</kbd> to start the download. |
| **Downloads** | Opens automatically on start. Cancel active jobs, retry failures, or clear finished items. |
| **Source details** | Displays the media URL and available metadata. Treat copied URLs as private—URLs may include access tokens. |
| **Rescan & Diagnostics** | Re-checks the active tab and reports detection errors if a source is missing. |

If a job fails, expand **Download details** for the failure stage, HTTP status, and bytes transferred. Large saves require temporary browser storage in addition to free space in your downloads folder.

## How it works

When you click **Download**, the coordinator persists your selection and assigns a capability-bound offscreen host. A dedicated Web Worker fetches validated byte ranges through a bounded read cache, remuxes HLS/DASH packets with **Mediabunny** (or copies direct files), writes output to the Origin Private File System (OPFS), and transfers the completed file to Chrome's Downloads API.

```mermaid
flowchart LR
  P["Page & Network<br/>(content + webRequest)"] --> B["Background<br/>reducer & manifest probe"]
  B --> U["Popup UI<br/>select, rename & track"]
  U -->|Download| C["Coordinator<br/>FIFO queue & lifecycle"]
  C --> W["Offscreen worker<br/>read cache + Mediabunny"]
  W --> O["OPFS temp file"]
  O --> D["Chrome Downloads<br/>saved MP4 / media"]
```

### Core architecture

| Path | Responsibility |
| --- | --- |
| `src/background/` | Service worker listeners, navigation lifecycle, network metadata, manifest probing, badge sync, and session persistence |
| `src/content/` | `ISOLATED`-world DOM/shadow-root observer, Resource Timing collector, local preview capture, and page-context fetches |
| `src/core/` | Pure TypeScript models, URL/MIME classification, stable identity keys, limits, and the serialized candidate reducer |
| `src/manifests/` | HLS (`.m3u8`) and DASH (`.mpd`) parsers with variant grouping and protection/VOD detection |
| `src/downloads/` | Coordinator, offscreen host, Web Worker, read cache, OPFS writer, MP4 timing normalization, and Mediabunny remuxing |
| `src/popup/` | Extension popup UI, quality picker, rename flow, download list, and diagnostics |

**Tech stack:** TypeScript 7, esbuild, Chrome Extensions MV3, Web Workers, OPFS, [Mediabunny](https://github.com/Vanilagy/mediabunny) 1.62.1, and `fast-xml-parser` 5.11.2. All executable code and the Nunito Sans font subset are bundled locally—no runtime CDN or font requests are made.

### Deeper documentation

- [Detection architecture](docs/DETECTION_ARCHITECTURE.md) — observation contracts, lifecycle tracking, and manifest probing limits
- [HLS download reliability](docs/HLS_DOWNLOAD_RELIABILITY.md) — retry, cancellation, watchdog, and queue recovery design
- [MP4 playback timing](docs/PLAYBACK_TIMING.md) — sequence normalization, composition-offset handling, and Windows decoder verification
- [Download parity investigation](docs/DOWNLOAD_PARITY.md) — standalone playlist handling, storage budgeting, and loopback benchmarks

## Permissions & privacy

OmniGrab requests `webRequest`, `webNavigation`, `storage`, `downloads`, `offscreen`, `unlimitedStorage`, and `http://*/*` + `https://*/*` host access solely to observe media requests, probe manifests in embedded players, store temporary OPFS output, and save files via Chrome. Previews and remuxing run locally; no data is sent to OmniGrab servers. See [PRIVACY.md](PRIVACY.md) for the full privacy policy.

## Development

Run the full check (TypeScript typecheck, unit tests, and audited 17-file build):

```sh
npm run check
```

After rebuilding, reload OmniGrab on `chrome://extensions` and refresh the source tab.

<details>
<summary>Scripts, build audit, and browser verification commands</summary>

| Script | Command |
| --- | --- |
| Typecheck | `npm run typecheck` |
| Unit tests | `npm test` |
| Build & audit `dist/` | `npm run build` |
| Full check | `npm run check` |
| Package CWS zip | `npm run package` (produces `release/omnigrab-<version>.zip`) |

`scripts/build.mjs` bundles all entry points for Chrome 120+, copies the verified licenses and local Nunito Sans font subset, and fails if any unexpected file appears in `dist/` or if the `fast-xml-parser` MIT banner or Mediabunny license hash does not match.

Browser integration suites (require Chromium supporting unpacked extensions and, for media cases, FFmpeg/FFprobe):

```sh
node --experimental-strip-types tests/download-coordinator-browser.mjs
node --experimental-strip-types tests/download-coordinator-browser.mjs --hls-reliability
node tests/download-comparison.mjs signed short range separate ts720 long
node tests/popup-browser.mjs --repeat-settled
```

</details>

## License and credits

OmniGrab is licensed under the MIT License ([LICENSE](LICENSE)).

Bundled third-party components and notices:

- **Mediabunny 1.62.1** — Mozilla Public License 2.0 ([licenses/mediabunny-MPL-2.0.txt](licenses/mediabunny-MPL-2.0.txt))
- **Nunito Sans** (Latin WOFF2 subset) — SIL Open Font License 1.1 ([licenses/nunito-sans-OFL.txt](licenses/nunito-sans-OFL.txt))
- **fast-xml-parser 5.11.2** — MIT License (bundled as a notice banner in `dist/background.js`)
- See [licenses/THIRD_PARTY_NOTICES.md](licenses/THIRD_PARTY_NOTICES.md) for pinned source links and integrity hashes.
