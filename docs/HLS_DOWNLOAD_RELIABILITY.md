# HLS download reliability

Work is on `dev`, based on `58b8e0d`. The existing engine, permissions, packet/configuration validation, and Chrome save ownership rules remain.

## Evidence boundary

The requested X post, https://x.com/akarixbt/status/2114389035388989873, returned HTTP 403 in an owned Chrome profile, with no video or media requests. The original stream and the causes of its individual failures remain unverified. The goal permits representative fixtures in this situation.

The fallback is a generated 57:04, 480x270, 30 fps H.264 and stereo 48 kHz AAC HLS VOD. Network cuts, worker faults, and filesystem errors are explicit test injections. They are not observations of X's CDN.

## Verified causes and fixes

- A single partial response poisoned the read cache. Complete, unconsumed windows now get up to three attempts with 100/300 ms backoff; each attempt settles and discards partial staging first.
- Browser messaging erased network error types. A real extension run failed at 7,758,670 bytes read and 1,196 seconds processed even after direct-cache retry tests passed. Fixed network codes now survive both binary routes; fatal validation, HTTP, and context errors remain distinct.
- Settled bootstrap failures did not advance FIFO. Reconciliation now continues to the next queued job.
- Cleanup exceptions had no independent wakeup. A coalesced offscreen timer retries recovery with backoff capped at five seconds, including after service-worker suspension. Idle queues cancel it; no alarm permission was added.
- Heartbeats could hide an unacknowledged cancel or stalled processing. A separate five-second cancel deadline positively terminates the worker while transport settlement remains required. A 120-second no-progress watchdog ignores heartbeats and repeated counters.
- Cleanup diagnostics overwrote the cause and disabled Retry after settlement. Original causes are preserved; Retry follows actual attachment/file ownership.
- Failed preparation could quarantine a page that never received its capability. Local no-attach proof and a positively unstarted host permit cleanup; started unknown requests still retain their authority.
- Closing a source tab did not trigger download reconciliation. It now does.

Key functions are `load`/`loadAttempt` in `src/downloads/remux-read-cache.ts`, `produceBinary` in `binary-protocol.ts`, `reconcileInner`/`cleanup` in `coordinator.ts`, `workerRun`/`stop` in `offscreen.ts`, and the fixed-code boundary in `errors.ts`. `browser-adapter.ts` hosts recovery scheduling; `background/index.ts` wires source closure; `popup/download-view.ts` checks cleanup ownership.

The 32 MiB shared cache, four physical fetch slots, bounded binary queue, and disk-backed output remain. No media-payload leak was demonstrated, so the engine was not rewritten. MP4 sample metadata still scales with packet count; this is not a constant-total-browser-memory claim. Unsupported/protected sources and exhausted retries still fail. Unknown Chrome saves retain authority and are reconciled without replay.

## Lifecycle and ownership

1. The popup submits a source selection. The coordinator persists it and permits one processing job plus a bounded FIFO queue.
2. Preparation creates a capability-bound offscreen session and temporary-file identity. The originating document receives its attachment before processing starts.
3. The offscreen host resolves playlists and grants resources. Its dedicated worker reads validated windows through the existing transport and remuxes H.264/AAC packets into a disk-backed OPFS MP4.
4. Finalization writes MP4 metadata, verifies a nonempty output of the expected size, and creates the file URL. Chrome owns the subsequent save; its durable download identity is reconciled independently of the popup.
5. Failure or cancel stops the worker and waits for physical transport settlement before detaching, confirming, and releasing the file/session. Positive no-start or destroyed-document proof permits cleanup without the old source tab.
6. A coalesced offscreen wake retries unsettled work. Only settled ownership permits the next job or removal of stale failed/interrupted records after navigation.

No dependencies, permissions, or native helper were added. Mediabunny remains the remuxer; retries surround validated, unconsumed input windows rather than restarting a partially written output.

## Verification status

Baselines were captured before production edits (the raw JSON receipts are archived outside the repository and gitignored under `docs/rea-evidence/`).

The automated gate passes 407 tests, TypeScript, and the 17-file build/license audit. The independent long engine control passes: 3,424.021333 seconds, 21,568,409 bytes, 102,720 H.264 packets, 160,501 AAC packets, full audio/video decode exit 0, finalization, and temporary-file cleanup. This proves engine/OPFS behavior, not a Chrome popup save.

The complete extension matrix passes in an isolated Chrome 153 profile. The real popup starts the long download; Chrome saves `native-long-5704.mp4` with the requested basename. The file contains 3,424.021333 seconds of audio/video, is 21,568,409 bytes, and passes full FFmpeg decoding. Chrome playback advances at 1, 1,712, and 3,422 seconds without a media error.

All 856 source segments and the initialization object have complete successful responses. One HTTP 503 and one late truncated response are recovered. Independently computed encoded-stream hashes match the engine-only control; whole-file hashes differ because creation timestamps differ (the raw native acceptance receipt JSON is archived outside the repository and gitignored under `docs/rea-evidence/`).

| Required scenario | Observed result |
| --- | --- |
| Full 57:04 download | Actual popup click, complete Chrome save, independent probe/decode, and beginning/middle/end playback |
| Retry after processing failure | HTTP 410 remains a clear fatal error; a fresh retry saves a valid MP4 |
| Cancel midway, then start immediately | Cancellation during active physical input settles resources; the next file saves |
| Worker ignores cancel while heartbeating | Positive worker termination after 5,128 ms, then a new file saves |
| Refresh and download again | Old document ownership settles, stale failure disappears, and a new selection saves |
| Close the source tab | Automatic background reconciliation leaves no host session or temporary file |
| Multiple queued downloads | One active and two queued jobs all complete in FIFO order |
| Zero-byte queue after cleanup error | A one-shot filesystem failure recovers without a manual reconciliation call |

The existing native lifecycle suite also passes 10 controls, including popup closure, actual service-worker stop/wake, physical socket cancellation, worker/offscreen loss, and uncertain Chrome saves without duplicate replay. Four startup-crash controls pass, including real worker stops before/after page attachment. Stopped-event history proves the stop even when recovery wakes the worker before the next status poll (the raw lifecycle regression receipt JSON is archived outside the repository and gitignored under `docs/rea-evidence/`).

The native harness reads storage while waiting for queue recovery; its polling does not call reconciliation. Fault hooks exist only in its copied test extension. Unit/composition regressions cover exhausted retry limits, abort during backoff, fatal validation, fixed-code messaging across direct/page routes, cache/queue bounds, unresponsive cancellation, heartbeat-only stalls, cleanup failures, and safe Retry availability.

## Reproduction

```powershell
npm.cmd run check
node --experimental-strip-types tests/download-coordinator-browser.mjs --hls-reliability
node --experimental-strip-types tests/download-coordinator-browser.mjs
node --experimental-strip-types tests/download-coordinator-browser.mjs --fix-round1
```

The reliability harness generates the long fixture if needed; set `OMNIGRAB_LONG_HLS_DIR` to reuse one. It uses isolated profiles and an owned extension copy. Queue checks read storage without invoking reconciliation. Outputs are independently probed and decoded. Browser-level default download policy preserves the actual Chrome-selected basename; files are not renamed to satisfy validation.

Keep a source page open while page-dependent reads are active. Cleanup can finish after refresh or closure using positive document/transport settlement. X itself, arbitrary-site parity, DRM, live streams, and unsupported codecs are outside the verified results.
