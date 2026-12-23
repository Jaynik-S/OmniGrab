# OmniGrab Privacy Policy

**Last updated:** December 23, 2026

## Summary

OmniGrab is a Chrome extension that detects playable media on the active page and saves supported HLS, DASH, and direct video or audio files locally inside Chrome.

- **Local-only processing:** Detection, preview generation, manifest parsing, remuxing, and file saving run entirely on your device.
- **No servers or tracking:** OmniGrab has no backend servers, collects no analytics or telemetry, and does not track your browsing history or behavior.
- **No data sales or transfers:** OmniGrab does not sell, rent, share, or transmit your data to third parties or external services.
- **No remote code or remote fonts:** All executable code and the bundled font subset ship inside the extension package. No remote scripts or web fonts are loaded at runtime.

## Data Processed Locally

OmniGrab stores only the minimum browser-local state needed to detect media on open tabs and complete downloads you request:

| Storage location | What is stored | Retention |
| --- | --- | --- |
| `chrome.storage.session` | Transient media and page metadata observed on open tabs (detected media URLs, titles, MIME types, sizes, durations, manifest variants, and detection diagnostics). | Cleared automatically when a tab navigates/closes or when the browser session ends. |
| `chrome.storage.local` | User-initiated download queue entries, chosen output filename and quality, progress status, history, and failure diagnostics (stage, HTTP status, bytes transferred). | Kept locally until you click **Clear** in the popup's **Downloads** view or uninstall OmniGrab. |
| Origin Private File System (OPFS) | Temporary download and remux buffers created while fetching and assembling media files. | Removed automatically after Chrome saves the completed file or when cleanup runs after cancellation/failure. |

## Permissions Used and Why

OmniGrab requests only the permissions required to find and save media locally:

- **`webRequest`** — Passively observes response metadata (such as URLs, content types, and sizes) for media files and manifests loaded in the active tab.
- **`webNavigation`** — Tracks top-level navigations and iframe lifecycles so detected media stays associated with the right tab and stale entries are cleared.
- **`storage`** — Stores transient per-tab detection state in `chrome.storage.session` and your download queue/history in `chrome.storage.local`.
- **`downloads`** — Hands completed files to Chrome's built-in Downloads manager so they are saved to your chosen downloads folder.
- **`offscreen`** — Creates a short-lived offscreen document and Web Worker to fetch, remux, and buffer media reliably even when the popup is closed.
- **`unlimitedStorage`** — Reserves temporary OPFS space so large video downloads and remux buffers do not fail prematurely under default quota limits.
- **`http://*/*` and `https://*/*` (`host_permissions`)** — Needed to detect media across arbitrary websites, inspect embedded iframes, probe HLS/DASH manifests, and fetch media streams you choose to save.
- **`ISOLATED`-world content scripts** — Observe `<video>` / `<audio>` DOM elements, shadow roots, and Resource Timing entries, generate local previews, and fetch page-accessible manifests without sharing JavaScript globals with the page.

## Sensitive URLs

Some websites include temporary access tokens, signatures, or session parameters inside media URLs. OmniGrab uses those URLs strictly locally in your browser to probe manifests and fetch media you explicitly choose to download. They are never sent to OmniGrab or any third party.

If you copy a URL from **Source details** or share diagnostics, review the URL first and treat it as private.

## Chrome Web Store Limited Use Compliance

OmniGrab's use and transfer of information received from Google APIs and Chrome extension APIs adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/user-data-policy/), including the Limited Use requirements.

- Data is used solely to provide OmniGrab's user-facing media detection and local download features.
- Data is not transferred to third parties, used for advertising, sold, or used to determine creditworthiness or lending purposes.

## Data Deletion and User Control

You remain in full control of all locally stored data:

- **Clear download history:** Open the OmniGrab popup, expand **Downloads**, and click **Clear**.
- **Clear detected tab state:** Close or refresh the tab, or close Chrome to clear `chrome.storage.session`.
- **Remove all extension data:** Uninstall OmniGrab from `chrome://extensions` to delete all local storage and OPFS files created by the extension.

## Contact and Support

If you have questions, privacy concerns, or bug reports, please open an issue on GitHub:

<https://github.com/Jaynik-S/OmniGrab/issues>
