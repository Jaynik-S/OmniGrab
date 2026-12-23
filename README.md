# OmniGrab

OmniGrab is a Chrome extension that finds media on a page and saves supported HLS and DASH videos as MP4 or downloads direct video and audio files in their original format.

![OmniGrab showing a detected demo video with 1080p selected, Download, Source details and Rename](docs/images/omnigrab-demo.png)

A free alternative to Video DownloadHelper, OmniGrab processes media inside Chrome without a companion app, account, or re-encoding.

## Quick start

Install Node.js 24 or later with npm and use Chrome 120 or later. From the repository root, run

```sh
npm ci
npm run build
```

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Choose **Load unpacked**, select the generated `dist/` folder, and pin OmniGrab.
3. Reload a media page and start playback. Open OmniGrab, pick a quality if offered, and click **Download**.
4. Keep the source tab open while OmniGrab fetches the media. You can close the popup. Reopen **Downloads** and choose **Show in folder** once Chrome finishes saving.

If PowerShell blocks `npm.ps1`, use `npm.cmd` in both commands.

## What you can save

| Source | Saved file | Requirements |
| --- | --- | --- |
| Direct video | MP4 or WebM | A confirmed, accessible media file |
| Direct audio | MP3, M4A, AAC, WAV, FLAC, Opus, Ogg or WebM audio | A direct file URL |
| HLS (`.m3u8`) | MP4 | Unencrypted video on demand, including silent video without a required audio track |
| DASH (`.mpd`) | MP4 | Unencrypted, single-period video on demand with a supported segment layout |

For HLS and DASH, OmniGrab copies the original tracks into an MP4 container. Supported video codecs include H.264, HEVC, VP9 and AV1. The track configuration must be compatible with the MP4 container, and your player needs to support the original codecs.

OmniGrab can detect more sources than it can save. Live streams, encrypted or DRM-protected media, and direct capture of `blob:` or Media Source Extensions buffers are unsupported. A player using a blob URL may still expose a downloadable HLS or DASH source.

## Using the popup

- **Toolbar badge** shows the confirmed video count. A down arrow indicates an active download. An exclamation mark signals a failed job.
- **Rename** lets you edit the filename. Press Enter to start the download.
- **Downloads** opens automatically when you start a job. It shows progress by size or duration when available. You can cancel an active job, retry a failure, or clear finished entries from the list.
- **Source details** shows the media URL and available metadata. Treat copied URLs as private because they can contain access tokens.

### If a download stalls or a source is missing

Start playback and select **Rescan**. Check **Diagnostics** for detection errors. If a job fails, expand **Download details** for the failure stage, HTTP status and bytes transferred. Large downloads need temporary browser storage as well as space for the saved file.

## Permissions and processing

OmniGrab requests access to HTTP and HTTPS pages so it can find media in embedded players and observe network request metadata. It generates previews locally. A background worker assembles or copies the media into temporary browser storage before Chrome saves the file.

## Development

Run `npm run check` for TypeScript checks, tests and the extension build. After rebuilding, reload OmniGrab in `chrome://extensions` and refresh the source tab.

For implementation details, see the [detection architecture](docs/DETECTION_ARCHITECTURE.md), [HLS recovery tests](docs/HLS_DOWNLOAD_RELIABILITY.md) and [MP4 playback timing notes](docs/PLAYBACK_TIMING.md).

## Licensing

[package.json](package.json) marks the package as private. The repository has no project-wide license file.

See the [third-party notices](licenses/THIRD_PARTY_NOTICES.md), [Mediabunny license](licenses/mediabunny-MPL-2.0.txt) and [Nunito Sans license](licenses/nunito-sans-OFL.txt). The build includes the fast-xml-parser MIT notice in `dist/background.js`.
