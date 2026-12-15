# Diagnosing stutter after a successful MP4 save

The original 43:20 files had the same H.264 and AAC payloads. The timing tables made them play differently on Windows. The earlier [download study](DOWNLOAD_PARITY.md) verified track identity, decodability and approximate duration. Its generated long playlist started at sequence zero. Its checks missed both the timing error and the Windows decoder behavior.

## Evidence from the local files

The two trims are different derivatives. Both report H.264 without B-frames, while both full files contain B-frames. The trims contain 1,555 and 1,520 frames respectively. At 5, 15, 30, 45 and 60 seconds, normalized cross-correlation of two-second mono audio windows at 2,400 Hz peaked at zero lag. Distinctive matched pictures in the first 40 seconds occurred about 5.96 to 6.01 seconds later in the OmniGrab trim. Static and ambiguous pictures were excluded. The trims alone cannot establish loss in the downloader.

The full, untrimmed local files provide a much stronger control. FFmpeg stream-copy SHA-256 matched for both encoded streams. All 62,343 video packets and 121,885 audio packets agreed in size and keyframe flags in decode order. Relative to DownloadHelper, every old video PTS differed by approximately +5.917 seconds and every audio PTS by +6 seconds. There was a constant relative error of 83 ms. FFprobe showed increasing DTS throughout.

## Where the timeline changed

1. The page's version 6 playlist used media sequence 1, target duration 6, 434 fragments and an initialization map. The browser inspection read just playlist and box metadata from already observed requests. The first fragment had zero decode origins, a 90,000 Hz clock, multiple video runs with signed composition offsets down to −7,507 ticks, and 1,920-tick audio samples. No media URLs, profiles, videos or private packet dumps are checked in.
2. Mediabunny 1.62.1 maps a nonzero starting sequence to elapsed time when reading this kind of playlist. On a generated reproduction, both first packets were already timestamped 6.0 seconds at the HLS sink. Changing only the sequence to zero made both start at zero. The original MP4 contained six-second empty edits on both tracks. [Planning](../src/downloads/hls-plan.ts) now drops the validated sequence identifier from the private, complete clear VOD playlist. It retains segment identities, ranges and durations.
3. The first input video run used signed composition offsets. The earlier sink-to-muxer path carried presentation times without the decoder lead used in the reference remux. [Timing inspection](../src/downloads/mp4-timing.ts) reads the selected initialization and first fragment through the existing cache. It resolves the video track, timescale, run flags and most negative offset across the first fragment's runs. The derived lead here is 7,507 / 90,000 seconds. [Packet copying](../src/downloads/remux.ts) applies it once to video, keeping the original packet for sink traversal. It preserves decode order, encoded bytes, variable intervals and the original audio clock.
4. Mediabunny emitted a signed version 1 composition table (`ctts`) with a positive empty edit (`elst`). Windows Media Foundation produced a mix of edited and unedited timestamps when decoding this combination. For instance, the old first four decoded times in seconds were 0, 6.041719, 0.083420 and 6.125139. FFmpeg's decoder did not expose this Windows behavior. At finalization the extension shifts negative composition offsets to an unsigned table and adds the same shift to the nonempty edit's media origin. This preserves the presentation timeline. Only same-sized movie metadata is overwritten after the muxer drains its writes.

## Controlled experiments

The Windows check requested decoded NV12 samples from Media Foundation. Out-of-order PTS on compressed B-frame packets is normal. Backward steps in decoded presentation order are a defect.

| Generated 328-frame input | Result |
| --- | --- |
| Original sequence 1, signed composition table and six-second edit | 96 backward steps, 96 large forward steps |
| Sequence zero alone | Smooth cadence, video still 83 ms early relative to the reference |
| Unsigned composition table with compensating edit alone | Smooth cadence, six-second leading edit remains in the file |
| Normalized sequence, source-derived lead and compatible composition table | Reference timing within 1 ms and smooth Windows playback |

REA 6.5.0 analyzed the installed 10.7.9.2 download worker, evidence `ev_9894a33ba08295495eea856c012b8c657a61c9f7d384a2bb8da6cae3626d8101`. Inspection of the shipped HLS command construction near offsets 177110–178439 showed LibAV/FFmpeg stream copy, separate mapping for alternate audio and `-avoid_negative_ts make_zero`. Static code establishes available paths. Runtime comparisons and an independent FFmpeg remux test their output. The correction keeps the browser-native worker and existing dependency set. It requires no decoder, encoder, global frame-rate override or bundled FFmpeg runtime.

## End-to-end verification

The original OmniGrab file supplied the encoded media for a **local reconstruction**. FFmpeg repackaged its packets into 434 signed-offset fMP4 segments, starting at sequence 1, with no re-encoding. An isolated browser loaded the rebuilt extension and the actual popup saved the result. The reconstruction uses the old output's 57,600 Hz video clock. The full episode was not fetched again.

| Check | Old OmniGrab | Corrected OmniGrab |
| --- | ---: | ---: |
| Video start | 6.000 s | 0.083420 s |
| Audio start | 6.000 s | 0.000 s |
| Maximum absolute video PTS difference from DownloadHelper | 5,917.016 ms | 0.438 ms |
| Maximum absolute audio PTS difference | 6,000 ms | 0 ms |
| Non-increasing Windows timestamps in the first 1,600 decoded frames | 766 | 0 |
| Maximum Windows timing error relative to first decoded frame | 6,000.008 ms | 0.0173 ms |

The corrected file contained all 62,343 video frames and 121,885 AAC packets. Both encoded stream hashes matched both originals. The largest absolute video DTS difference from DownloadHelper was under 0.43 ms. Chromium 159.0.8154.6 reported zero dropped frames and no reversed presentation times in 1.4-second playback samples at the beginning, midpoint and final two seconds of both corrected and reference files.

FFmpeg decoded the entire corrected file with `-xerror` and exited successfully. The file delivered to Downloads matched the verified browser save by SHA-256. On a separate generated 1080p signed-fragment comparison, both extensions saved identical encoded streams. Windows decoded all 328 frames with a maximum relative timing difference of 0.014 ms. The ordinary HLS, single-file range, separate audio, MPEG-TS and 434-fragment browser controls also passed. A separate short synthetic Chromium run reported one dropped frame on initial playback, with none after either seek. Browser frame drops can vary with load.

## Repeat the tests

Use Node 24+, FFmpeg, FFprobe and a Chromium build that supports unpacked extensions. From the repository root, set `CHROMIUM_PATH` if needed.

```powershell
npm.cmd run check
node tests/download-comparison.mjs signed short range separate ts720 long
node tests/download-playback.mjs .cache/download-engine/timeline-signed/result.mp4
pwsh -File tests/windows-playback.ps1 -Reference .cache/download-engine/timeline-signed/reference.mp4 -Candidate .cache/download-engine/timeline-signed/result.mp4
```

The unit suite generates signed, ordinary and variable-frame-rate HLS, remuxes each independently with FFmpeg, compares every packet on a common clock and checks decoding. The Windows test requires PowerShell 7 and the Windows H.264 decoder. For paired comparisons use the [isolated reference setup](DOWNLOAD_PARITY.md#reproduce) with the `signed` case.

The lead probe reads at most 256 KiB each from the selected map and first media resource. It needs a complete movie box and first fragment box within those prefixes. It assumes the first fragment exhibits the stream's decode lead. Later changes in reordering depth, unusual multi-video-track maps, encrypted sources and arbitrary players remain outside the verification scope.
