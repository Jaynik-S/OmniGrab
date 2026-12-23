# Chrome Web Store Submission Guide — OmniGrab v1.0.0

This guide contains copy-pasteable metadata, privacy justifications, asset references, reviewer notes, and the release checklist for submitting **OmniGrab v1.0.0** to the Chrome Web Store.

---

## 1. Store Listing Fields

| Field | Value |
| --- | --- |
| **Name** | `OmniGrab` |
| **Short Summary** *(≤132 chars, matches v1.0.0 manifest description)* | `Find media on the current page and save supported HLS, DASH, and direct video or audio locally in Chrome.` *(105 chars)* |
| **Category** | `Productivity` *(or `Tools`)* |
| **Language** | `English` |
| **Homepage URL** | `https://github.com/Jaynik-S/OmniGrab` |
| **Support URL** | `https://github.com/Jaynik-S/OmniGrab/issues` |
| **Privacy Policy URL** | `https://jaynik-s.github.io/OmniGrab/privacy.html` *(after enabling GitHub Pages on `main` `/docs`)* |
| **Privacy Policy Fallback URL** | `https://github.com/Jaynik-S/OmniGrab/blob/main/PRIVACY.md` |

### Detailed Description (copy-paste ready)

```text
Find playable media on the current page and save supported HLS, DASH, and direct video or audio files right inside Chrome — no companion app, account, or re-encoding required.

OmniGrab runs 100% locally in your browser. It combines network metadata, DOM observation, and manifest parsing to identify confirmed media sources, then saves direct files natively or copies original HLS/DASH tracks into an MP4 container while keeping the original quality intact.

KEY FEATURES
• Hybrid media discovery: Detects playable video and audio across the active page, shadow roots, and embedded iframes.
• Lossless remuxing: Copies original H.264, HEVC, VP9, or AV1 video and compatible audio tracks into MP4 without transcoding.
• Background download queue: Runs in a dedicated offscreen worker backed by OPFS so long downloads continue even if you close the popup.
• Retry and diagnostics: Automatically retries transient segment failures and surfaces stage, HTTP status, and byte counts if a download fails.
• Rename before saving: Pick a quality variant when available and customize the output filename before starting the download.
• Privacy-first by design: No servers, no analytics, no tracking, no remote code, and no remote font requests.

SUPPORTED FORMATS
• Direct video: MP4, WebM
• Direct audio: MP3, M4A, AAC, WAV, FLAC, Opus, Ogg, WebM audio
• HLS (.m3u8): Unencrypted video-on-demand streams saved as MP4 (including silent video)
• DASH (.mpd): Unencrypted, single-period video-on-demand streams with a supported segment layout saved as MP4

IMPORTANT LIMITATIONS
• Intended only for unencrypted, user-authorized media you have permission to save.
• Encrypted or DRM-protected media is not supported.
• Live streams are not supported.
• Direct capture of blob: or Media Source Extensions (MSE) buffers is not supported (though a player using a blob: URL may still expose a downloadable HLS or DASH manifest).
• Track codecs must be compatible with MP4 and supported by your local media player.

HOW TO USE
1. Open a page with playable media and start playback.
2. Click the OmniGrab icon in the Chrome toolbar.
3. Choose a quality (if offered) and optionally rename the file.
4. Click Download. Keep the source tab open while OmniGrab saves the file; you can close the popup.
5. Once complete, click Show in folder from the Downloads section.
```

---

## 2. Privacy Practices Tab (copy-paste ready)

### Single-Purpose Description

```text
Detect playable media on the active browser tab and save user-selected, unencrypted HLS, DASH, and direct video or audio files locally in Chrome without external servers or remote code.
```

### Permission Justifications

| Permission | Justification (paste into Developer Dashboard) |
| --- | --- |
| **`webRequest`** | Passively observes HTTP response metadata (URLs, MIME types, content lengths) for media files and HLS/DASH manifests loaded in the active tab so OmniGrab can surface confirmed playable sources. |
| **`webNavigation`** | Tracks top-level navigations and iframe lifecycles so detected media remains scoped to the correct tab and stale entries are cleared on navigation. |
| **`storage`** | Stores transient per-tab media detection state in `chrome.storage.session` and user-initiated download queue/history entries in `chrome.storage.local`. |
| **`downloads`** | Saves completed media files to the user's downloads folder through Chrome's built-in Downloads manager. |
| **`offscreen`** | Creates an offscreen document and Web Worker to fetch, remux, and buffer media reliably even when the extension popup is closed. |
| **`unlimitedStorage`** | Allows temporary Origin Private File System (OPFS) buffers to hold large video downloads and remux output without failing under the default storage quota. |
| **`host_permissions` (`http://*/*`, `https://*/*`)** | Required so users can detect media on arbitrary websites, inspect embedded iframes, probe HLS/DASH manifests, and fetch media streams they choose to save. OmniGrab has no backend servers and never sends page data to third parties. |
| **`content_scripts` (`ISOLATED` world)** | Observes `<video>` / `<audio>` elements, shadow roots, and Resource Timing entries, generates local previews, and fetches page-accessible manifests without sharing JavaScript globals with page scripts. |

### Remote Code

- **Selection:** `No, I am not using remote code`
- **Explanation (if prompted):** All JavaScript, CSS, and the bundled Nunito Sans font subset are packaged locally inside the extension build (`dist/`). OmniGrab never executes remote scripts, `eval`, or externally hosted code at runtime, and its CSP restricts extension pages to `script-src 'self'; object-src 'self'`.

### Data Usage Disclosure Checklist

Leave **all** personal/user data collection categories **unchecked** (OmniGrab does not collect or transmit any user data off-device):

- [ ] Personally identifiable information
- [ ] Health information
- [ ] Financial and payment information
- [ ] Authentication information
- [ ] Personal communications
- [ ] Location
- [ ] Web history
- [ ] User activity
- [ ] Website content

*(If Chrome Web Store reviewers ask about transiently observed media URLs/titles in memory/session storage, note that everything stays strictly local inside `chrome.storage.session`, `chrome.storage.local`, and OPFS and is never transmitted to any developer or third-party server.)*

### Limited Use Certifications

Check all three standard disclosures:

- [x] **I do not sell or transfer user data to third parties, outside of the approved use cases.**
- [x] **I do not use or transfer user data for purposes that are unrelated to my item's single purpose.**
- [x] **I do not use or transfer user data to determine creditworthiness or for lending purposes.**

---

## 3. Graphic Assets Inventory

Prepare and upload the following assets from `docs/store/`:

| Asset | File Path | Required Dimensions | Notes |
| --- | --- | --- | --- |
| **Store Icon** | `docs/store/icon-128.png` | `128 × 128` PNG | Matches `extension/icons/omnigrab-128.png` |
| **Screenshots** | `docs/store/screenshot-*.png` | `1280 × 800` PNG | Upload 1–5 clean screenshots showing popup discovery, quality selection, and download progress |
| **Small Promo Tile** | `docs/store/promo-small-440x280.png` | `440 × 280` PNG | Used for store listings and search results |
| **Marquee Promo Tile** | `docs/store/promo-marquee-1400x560.png` | `1400 × 560` PNG | Optional; used if featured on the store homepage |

---

## 4. Reviewer Testing Notes

Include this brief note in the **Review instructions** field if helpful:

```text
OmniGrab requires no account, sign-in, or external server. To verify core functionality:
1. Open any standard page containing an unencrypted HTML5 <video>/<audio> file, HLS (.m3u8) VOD stream, or single-period DASH (.mpd) VOD stream.
2. Start playback briefly so the browser requests the media or manifest.
3. Click the OmniGrab toolbar icon. Detected media appears with quality options (for HLS/DASH), Rename, Source details, and Download.
4. Click Download. Progress appears in the Downloads section and the completed file is saved via Chrome's Downloads manager.
5. Clicking Clear inside Downloads removes local download history.
```

---

## 5. Release & GitHub Pages Activation Checklist

1. **Confirm version & checks pass** on the release commit:
   - Bump `version` to `1.0.0` (and update manifest description) in `package.json` and `extension/manifest.json` if not already done.
   - Run `npm run check` (`typecheck`, unit tests, and audited `dist/` build).
2. **Build the Chrome Web Store archive:**
   - Run `npm run package`.
   - Verify it outputs `release/omnigrab-1.0.0.zip` containing only the audited extension files (no source maps, tests, or `node_modules`).
3. **Merge release changes to `main` and push to GitHub** (when ready).
4. **Enable GitHub Pages for the Privacy Policy:**
   - On GitHub, open **Settings → Pages**.
   - Under **Build and deployment**, select **Deploy from a branch**.
   - Choose branch `main` and folder `/docs`, then click **Save**.
   - Wait for deployment and verify `https://jaynik-s.github.io/OmniGrab/privacy.html` loads cleanly with HTTP 200.
5. **Upload to Chrome Web Store Developer Dashboard:**
   - Create a new item and upload `release/omnigrab-1.0.0.zip`.
   - Paste the **Store Listing** fields and **Detailed Description** from Section 1.
   - Upload the graphic assets from `docs/store/` (Section 3).
   - Complete the **Privacy Practices** tab using Section 2.
   - Add the **Reviewer Testing Notes** from Section 4 if requested.
   - Save draft, review the listing preview, and click **Submit for Review**.
