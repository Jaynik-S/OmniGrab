<div align="center">
  <img src="docs/images/omnigrab-logo.png" alt="OmniGrab mascot logo" width="120" height="120">
  <h1>OmniGrab</h1>
  <p><strong>A free, reliable Chrome extension for detecting page media and saving HLS streams or direct MP4s—no companion app, no paywalls, no re-encoding.</strong></p>
  <p>
    <img src="https://img.shields.io/badge/Chrome-120%2B-30483e?style=flat-square&logo=googlechrome&logoColor=c7e699" alt="Chrome 120+">
    <img src="https://img.shields.io/badge/Manifest-V3-30483e?style=flat-square&labelColor=1e342c" alt="Manifest V3">
    <img src="https://img.shields.io/badge/Node.js-24%2B-30483e?style=flat-square&logo=nodedotjs&logoColor=c7e699" alt="Node.js 24+">
  </p>
</div>

---

## Overview

OmniGrab is a free, self-contained Chrome Manifest V3 extension that discovers media playing on the active tab and saves supported **HLS VOD streams** and **direct MP4 files** straight through Chrome's Downloads manager.

It is built as a practical, no-cost alternative to **Video DownloadHelper** and other popular paid or freemium browser downloaders (such as FetchV Pro, CocoCut Pro, or Stream Recorder Pro) that lock HLS saving behind licenses, companion binaries, watermarks, or daily download limits.

### Why OmniGrab?

- **Free & unrestricted:** No accounts, no license keys, no watermarks, no download quotas, and no upsells—just load the extension and save supported videos.
- **100% in-browser, zero companion app:** Unlike tools that require installing a separate native helper executable, OmniGrab remuxes HLS video and audio into a standard MP4 inside a dedicated Web Worker using [Mediabunny](https://github.com/Vanilagy/mediabunny) and Chrome's Origin Private File System (OPFS). Original encoded packets are copied without re-encoding.
- **Reliable, verified downloads:** Checks browser storage budgets before starting, validates staged MP4 files before saving, automatically retries transient HLS segment reads, and persists job state across popup closures and service-worker restarts.
- **Non-intrusive hybrid detection:** Combines `chrome.webRequest` metadata, isolated-world DOM and open shadow-root scanning, Resource Timing, page declarations, and bounded manifest probing—without monkey-patching page JavaScript, intercepting MSE buffers, or auto-playing media.
- **Local-only Dusk previews:** Video thumbnails are generated locally in memory from page posters or already-decoded player frames with a pine-and-paper Dusk filter—no external APIs, no uploads, and no disk cache.

---

## Visuals

<p align="center">
  <img src="docs/images/omnigrab-demo.png" alt="OmniGrab Dusk popup ready state with Rescan and collapsed Diagnostics" width="320">
</p>

<p align="center">
  <em>Empty / ready state before a video starts playing on the active tab.</em>
</p>

> [!NOTE]
> **Screenshots to add:** Capture these states against a test page in the Dusk popup and save them under `docs/images/` to complete the showcase:
> - `docs/images/omnigrab-detected.png` — Detected HLS or MP4 video card showing the Dusk preview thumbnail, duration, quality selector, **Rename** toggle, and **Download** button.
> - `docs/images/omnigrab-downloads.png` — Expanded **Downloads** dropdown showing active progress, **Saved by Chrome** status, and **Clear** / **Cancel** / **Retry** controls.

---

## Key Features & Use Cases

### Capabilities

- **Multi-source media discovery:** Detects direct MP4/WebM files, HLS (`.m3u8`) master/media playlists, and DASH (`.mpd`) manifests across the main page, iframes, open shadow roots, and dynamic SPAs.
- **Quality selection & custom filenames:** Pick an HLS rendition (e.g., `1080p`, `720p`) and expand **Rename** to customize the `.mp4` filename before downloading.
- **Lossless HLS-to-MP4 remuxing & verified MP4 copy:** Remuxes clear H.264 + AAC HLS streams with normalized MP4 timing, or streams original bytes for direct MP4s and validates the staged file before handing it to Chrome.
- **Persistent download tracking:** Close the popup while downloads run. Reopen **Downloads** to monitor progress, **Cancel**, **Retry** failed jobs, **Download again**, or **Clear** finished history.
- **Inspectable metadata & diagnostics:** Expand **Source details** to copy exact URLs, inspect variants/MIME types/frame provenance, or open **Diagnostics** to review tab generation, dropped counts, and discovery errors.

### Supported Media

Detection and downloading have distinct coverage:

| Source | Detection | Download support |
| --- | --- | --- |
| **Direct files** (MP4, WebM, etc.) | Network metadata & loaded media elements | Confirmed, unprotected MP4 video (files over 64 MiB require HTTP range support) |
| **HLS (`.m3u8`)** | Master/media playlists, qualities, duration & protection flags | Unprotected VOD with H.264 video and AAC audio |
| **DASH (`.mpd`)** | Representations, metadata & segment relationships | Detection only (download not implemented) |
| **Blob / MSE** | Local playback context (remote manifests detected separately) | No direct blob/MSE buffer capture |

> Live streams, encrypted/DRM-protected media, non-H.264/AAC HLS codecs, and site-specific extraction workarounds are intentionally unsupported.

### Common Use Cases

- **Saving self-hosted or educational HLS videos** for offline viewing without installing `ffmpeg` or a native companion binary.
- **Grabbing direct MP4 assets** from embedded players or cross-origin iframes with integrity validation before saving.
- **Inspecting how a page delivers media**—checking stream protocols, variant bitrates/resolutions, and response headers via **Source details** and **Diagnostics**.

---

## Getting Started & Usage

### Prerequisites

- **Node.js 24+** and **npm**
- **Google Chrome 120+**

### Install & Build

```bash
npm ci
npm run check
```

> On Windows PowerShell, use `npm.cmd` instead of `npm` if script execution policies block `npm.ps1`.

`npm run check` runs TypeScript type-checking (`npm run typecheck`), the unit test suite (`npm test`), and the audited extension build (`npm run build`), outputting the loadable extension into `dist/`.

### Load in Chrome

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the generated `dist/` folder.
3. Pin **OmniGrab** from Chrome's Extensions toolbar menu.
4. Reload any already-open webpage tabs so the content scripts attach.

After making code changes, run `npm run build`, reload the extension in `chrome://extensions`, and refresh the target tab.

### Quick Usage Guide

1. **Start playback** on a video page so Chrome requests the media or manifest.
2. **Open OmniGrab.** If a source hasn't appeared yet, click **Rescan** to re-inspect DOM elements, Resource Timing entries, previews, and retry failed manifest probes (read-only—never auto-plays or seeks).
3. **Review and configure:**
   - Identify the video by its Dusk preview, host, and duration.
   - Open **Source details** to inspect variants, MIME/protocol info, or click **Copy URL**.
   - Select a **Quality** (for multi-variant HLS) and optionally expand **Rename** to edit the filename.
4. **Download:** Click **Download** and keep the originating tab open while media is fetched. You can close the popup and reopen **Downloads** anytime to check progress, **Cancel**, or **Clear** finished entries.
5. **Save & recover:** Once status reaches **Saved by Chrome**, the MP4 is in Chrome's Downloads folder. Use **Retry** on failed jobs or **Download again** for another copy.

**Good to know:**
- Navigating or refreshing a tab clears earlier failed/interrupted jobs for that page once cleanup settles, while preserving completed history and other tabs.
- Unknown total size is normal for some HLS playlists; OmniGrab still checks available browser storage up front and enforces a ceiling as it writes.
- If a download fails, check the inline error beside the button or expand **Download details** for the job ID, failure stage, HTTP status, and byte counts.

---

## How It Works

OmniGrab separates **pure TypeScript domain logic** (`src/core/`, `src/manifests/`) from **Chrome extension boundaries** (`src/background/`, `src/content/`, `src/popup/`, `src/downloads/`), keeping state transitions deterministic and testable outside the browser.

```mermaid
flowchart LR
  subgraph Page["Active Tab (All Frames)"]
    DOM["content.js\nDOM, Shadow Roots,\nResource Timing, Previews"]
  end

  subgraph SW["Background Service Worker"]
    NET["RequestTracker\n(chrome.webRequest)"]
    RED["Reducer & DetectionStore\n(chrome.storage.session)"]
    PROBE["ManifestProbe\n(HLS / DASH parsers)"]
    COORD["DownloadCoordinator\n(Durable job state)"]
  end

  subgraph UI["Popup (Dusk UI)"]
    POP["popup/index.js\nSnapshot, Controls,\nLocal Dusk Previews"]
  end

  subgraph Offscreen["Offscreen Document & Worker"]
    HOST["offscreen.js\nTransport & Storage Budget"]
    WRK["download-worker.js\nMediabunny Remux / Copy\n+ OPFS Staging"]
  end

  DOM --> RED
  NET --> RED
  RED <--> PROBE
  RED --> POP
  POP --> COORD
  COORD --> HOST
  HOST <--> DOM
  HOST <--> WRK
  WRK -->|"Verified MP4 Blob"| DL["chrome.downloads"]
```

### Under the Hood

1. **Detection (`src/background/`, `src/content/`, `src/core/`, `src/manifests/`):**
   - `RequestTracker` (`src/background/network.ts`) observes HTTP response headers, redirects, MIME types, and byte lengths via `chrome.webRequest`.
   - `collector.ts` and `declarations.ts` (`src/content/`) inspect `<video>`/`<audio>`/`<source>` elements, open shadow roots, Resource Timing, and page declarations in an `ISOLATED` world.
   - `classify.ts` and `reducer.ts` (`src/core/`) filter fragments, deduplicate observations, preserve signed query strings, and use tab/document generation fences to reject stale data after navigation.
   - `ManifestProbe` (`src/background/manifest-probe.ts`) fetches candidate manifests (up to 4 concurrent probes, 5-second timeout, 2 MiB limit, with same-document fallback under normal CORS) and parses them via `src/manifests/hls.ts` and `src/manifests/dash.ts`.
2. **Downloading & Remuxing (`src/downloads/`):**
   - `coordinator.ts` serializes download lifecycle state in storage, reconciling active transfers across service-worker suspension and popup closure.
   - `offscreen.ts` manages capability-scoped binary transport (`transport.ts`) and checks OPFS storage capacity (`storage.ts`) before launching `worker.ts`.
   - `worker.ts` writes exclusively to a staged OPFS file (`opfs.ts`)—running lossless H.264/AAC remuxing (`remux.ts`, `mp4-timing.ts`) or ranged direct-MP4 copying and validation (`direct.ts`)—then hands an object URL to `chrome.downloads`.
3. **Popup & Dusk Previews (`src/popup/`):**
   - `view.ts` and `download-view.ts` render the active tab's snapshot, quality/rename controls, and download history.
   - `previews.ts` and `dusk.ts` match confirmed videos to their player/poster and apply the local canvas Dusk illustration filter in memory.

### Tech Stack

| Layer | Technologies |
| --- | --- |
| **Extension platform** | Chrome Manifest V3 (`webRequest`, `webNavigation`, `storage`, `downloads`, `offscreen`, `unlimitedStorage`) |
| **Language & bundling** | TypeScript 7, esbuild (`scripts/build.mjs` with strict `dist/` artifact & license auditing) |
| **Media & parsing** | `mediabunny` (MP4 muxing/inspection), `fast-xml-parser` (DASH MPD parsing) |
| **Testing** | Node.js native test runner (`node --experimental-strip-types --test`), `linkedom`, `playwright-core` |

### Further Reading

- [Detection Architecture](docs/DETECTION_ARCHITECTURE.md)
- [Detection Reassessment & Browser Comparison](docs/ENGINE_REASSESSMENT.md)
- [Download Comparisons](docs/DOWNLOAD_PARITY.md)
- [HLS Recovery Tests](docs/HLS_DOWNLOAD_RELIABILITY.md)
- [Playback Timing & Windows Decoder Tests](docs/PLAYBACK_TIMING.md)

---

## License & Credits

No repository-wide license file is currently declared (`package.json` is marked private).

OmniGrab bundles unmodified third-party open-source software locally—no executable code or fonts are fetched at runtime. Full notices and license texts are included in [licenses/THIRD_PARTY_NOTICES.md](licenses/THIRD_PARTY_NOTICES.md):

- **[Mediabunny](https://github.com/Vanilagy/mediabunny) 1.62.1** — Mozilla Public License 2.0 ([`licenses/mediabunny-MPL-2.0.txt`](licenses/mediabunny-MPL-2.0.txt))
- **[fast-xml-parser](https://github.com/NaturalIntelligence/fast-xml-parser) 5.11.2** — MIT License (bundled in `dist/background.js`)
- **[Nunito Sans](https://github.com/google/fonts/tree/main/ofl/nunitosans)** — SIL Open Font License 1.1 ([`licenses/nunito-sans-OFL.txt`](licenses/nunito-sans-OFL.txt))
