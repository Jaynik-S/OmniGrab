# Investigating a confirmed HLS video that saved zero bytes

The later [playback investigation](PLAYBACK_TIMING.md) covers timing defects these tests missed. Identical encoded stream hashes can coexist with different MP4 presentation timing.

OmniGrab reproduced the reported failure in Chromium, then saved and decoded the same generated input after two fixes. The raw compact results JSON (archived outside the repository and gitignored under `docs/rea-evidence/`) recorded baseline outcomes, the reference build, measured durations, encoded track hashes and regression checks. See the [earlier detection study](ENGINE_REASSESSMENT.md) for discovery coverage.

## Why the confirmed video failed

The reported Movy page exposed a small direct MP4 (768,402 bytes) and a separate 43:20 presentation. The player reported 2,600.223 seconds. Its version 6 media playlist had a six-second target, 434 segments, an initialization map, `EXT-X-ALLOW-CACHE:YES` and an end marker. There was no master playlist with a bitrate or explicit total byte count. Inspection covered player and playlist metadata. The full episode was never downloaded for verification.

A local server reproduced those properties with FFmpeg test patterns and a tone. The first experiment used short media to change one playlist property at a time. With the prior build, both runs showed a download button, received HTTP 200 for the playlist, made **no media request** and recorded zero bytes read and written.

| Generated input | First failure | Cause |
| --- | --- | --- |
| Standalone playlist with the legacy cache tag | `download-processing-failed` | The detection parser accepted playback metadata that the separate download parser rejected. The error lost its cause in transit. |
| Same playlist without the tag | `download-storage-budget-unknown` | Storage admission required an estimate even though a valid standalone playlist can omit one. |

Zero counters alone cannot establish the cause of every failed download. The controlled tests isolate two sufficient causes for this playlist shape.

## Changes along the download path

- [`parseHls`](../src/manifests/hls.ts) emits ordered entries to [`parseDownloadHls`](../src/downloads/hls-plan.ts). Both paths resolve the same attributes, redirects, local variables, maps and segment references. Planning preserves exact URL and byte-range permissions for selected video and audio. It discards harmless playback metadata and rejects incomplete or protected playlists before granting media access.
- [`checkStorageBudget`](../src/downloads/storage.ts) computes a maximum output size of `floor((quota - usage - 16 MiB) / 2.5)` from the browser estimate. Known estimates still undergo a preflight check. The [temporary file writer](../src/downloads/opfs.ts) enforces the ceiling on each write, even for unknown totals. The estimate covers browser storage and cannot guarantee space on the final downloads volume.
- [`RemuxReadCache.reader`](../src/downloads/remux-read-cache.ts) supplies exact packet bytes through Mediabunny's [`CustomSource`](../src/downloads/remux-source.ts). It reuses the active validated block, checks resource length and available validators across reads, and handles bounded chunked replies. Four physical reads can run concurrently, with at most three speculative reads. The retained block cache is 32 MiB. Whole-body staging is serialized and limited to 64 MiB per response. Packet metadata and in-flight buffers use additional memory. Delaying speculative retries while active reads recover cut one three-fragment outage from nine requests to five.
- [`directMp4`](../src/core/classify.ts) identifies eligible confirmed files. [`copyDirectMp4`](../src/downloads/direct.ts) stages the original bytes through the same worker and Chrome save lifecycle, verifies ranges and lengths, inspects track endpoints and checks observed duration when available. A single response is limited to 64 MiB, so larger direct files require HTTP ranges.
- [Error normalization](../src/downloads/errors.ts), the [offscreen host](../src/downloads/offscreen.ts) and [coordinator](../src/downloads/coordinator.ts) retain a fixed diagnostic code, stage, HTTP status when available and last progress without exposing raw exceptions. The [popup](../src/popup/download-view.ts) displays the matching failure next to the selected source and keeps job details separate from discovery diagnostics.

The work uses existing browser permissions and dependencies. No reference code, media, private URLs or profiles are included.

## What the comparison established

REA 6.5.0 analyzed the installed Video DownloadHelper 10.7.9.2 package. It parsed 36 scripts without parser errors. The semantic graph reached its limits. Direct inspection of `download_worker/main.js` found handling for `ALLOW-CACHE`, `MAP` and `START` near character offsets 53997, 54147 and 55878. The package contains multiple fetch paths and a LibAV WebAssembly component. Static inspection alone cannot identify the runtime path used on a given site.

The runtime comparison used Chromium 159.0.8154.6 with one unpacked extension per fresh profile. The harness opened each real action popup, clicked Download, observed Chrome's completed save, and inspected the file from disk. FFprobe checked tracks, duration, dimensions and audio/video timing. FFmpeg decoded both streams with `-xerror` and separately computed SHA-256 over each encoded stream with `-c copy -f streamhash`.

| Generated source | Video frames | OmniGrab duration (s) | DownloadHelper duration (s) | Video and audio hashes |
| --- | ---: | ---: | ---: | --- |
| 434-fragment standalone HLS, 320×180 | 62,343 | 2600.244 | 2600.256 | Both match |
| Standalone HLS, 1920×1080 | 328 | 13.701 | 13.701 | Both match |
| Separate HLS video and audio, 1920×1080 | 12 | 1.221 | 1.237 | Both match |
| Direct MP4, 1920×1080 | 328 | 13.680 | 13.701 | Both match |

The long test uses a small frame size to isolate playlist length and timing. A separate short test covers 1080p. Container layout, timestamps and file sizes can differ. The final OmniGrab build reproduced the paired track hashes on all four inputs. An extra page exposed the long playlist, its initialization file, its first fragment and a short direct MP4 under one title. Exactly two confirmed video cards appeared. Selecting each separately produced the corresponding validated file.

On loopback, the first working long download took 36.335 seconds from click to browser completion. Profiling identified repeated synthetic HTTP responses and oversized copies on packet reads. Exact reads reduced that run to 15.715 seconds. Reusing the active block brought it to 5.712 seconds in the paired run, compared with 4.523 seconds for DownloadHelper. The final standalone rerun took 6.448 seconds. These individual measurements exclude offline validation and cannot predict internet throughput.

The final 14 OmniGrab popup scenarios included 12 validated saves and two expected failures. Persistent HTTP 403 and 503 responses produced visible errors and no browser save. Other cases covered byte ranges, redirects, MPEG-TS, a server ignoring Range with chunked responses and recovery after HTTP 503. A separate 57:04 test recovered from an injected 503 and a truncated segment, decoded 102,720 video and 160,501 audio packets and played in Chrome at 1, 1,712 and 3,422 seconds. The native suites also exercised storage faults, cancellation, retry, popup reopening and queue recovery.

## Reproduce

Use Node 24+, FFmpeg with libx264 and AAC, FFprobe and a Chromium build that supports unpacked extensions. Set `CHROMIUM_PATH` if the Playwright browser is installed elsewhere. Run from the repository root.

```powershell
npm.cmd ci
npm.cmd run check
node tests/download-comparison.mjs long short separate direct plain range redirect ts720 chunked denied unavailable retry mixedhls mixeddirect
node tests/download-coordinator-browser.mjs --media-failures
node tests/download-coordinator-browser.mjs --storage-audit
node tests/download-coordinator-browser.mjs --hls-reliability
node tests/popup-browser.mjs --repeat-settled
```

For the paired comparison, point `ORIGINAL_EXTENSION_PATH` at the unpacked reference package. Set `VDH_ACCEPT_TERMS=yes` only with authorization to accept the terms in the generated test profile. This opt-in is restricted to version 10.7.9.2 and the expected extension ID. Run `node tests/download-comparison.mjs long short separate direct`. Reference limits can delay additional runs. The harness prints the output directory under `.cache` for screenshots, files and request logs.

These checks establish behavior on the listed media. The reported episode, other site-specific headers and session requirements, and parity on arbitrary sites remain unverified. Live and protected downloads, DASH saving, direct WebM saving and arbitrary codec conversion remain outside the supported set.
