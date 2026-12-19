# OmniGrab detection reassessment

The December 2026 comparison used Video DownloadHelper 10.7.9.2 from the installed Chrome package and the local unpacked build of OmniGrab. The raw compact results JSON (archived outside the repository and gitignored under `docs/rea-evidence/`) recorded the bundle digests, fixture names, observed source types, repetition counts, lifecycle checks and native popup results. The original reports in this directory describe earlier builds.

## What the installed package showed

REA 6.5.0 ran through its CLI against the extracted extension directory. The full inventory read 79 relevant files and parsed 36 JavaScript files. A second analysis restricted source parsing to `service/main.js` to recover worker locations after the full graph reached its limit.

| Scope | REA evidence ID |
| --- | --- |
| Package | `ev_ec53172b42028f8aabe220df276cc1ab6c2faf32e7fdafdc59efa2cd784f63f4` |
| Worker | `ev_690658b9b48e9e7c2643b77c3ee6046a4ce1b2dfd5eebf9e57d51b9aacbb9953` |

The package SHA-256 was `d5411a654a8f766bd32363a767bf21f8edc5449e361f2bd5633909a69d629698`. The worker SHA-256 was `f6f6c2064d1a6ed1f9706ca0c0e322f5b6840db07b4003468e138e98e2f38e87`. Both semantic graphs were partial. The worker analysis reached its 20,000-node file limit. The following locations come from REA. Behavior descriptions also use direct inspection of the corresponding shipped worker. These are static observations, with independent runtime results below.

| Worker location in this version | Observation | OmniGrab decision |
| --- | --- | --- |
| Line 23, columns 57832 and 56229, `Zb` and `uD` | The worker limits request classes, checks response status, excludes common fragments, and tests response MIME, paths and query text for playlist clues. It has dedicated routes for some player configurations. | Filter traffic early. Recognize explicit format parameters, encoded playlist filenames, playlist routes and MIME aliases. Keep JSON, assets and ordinary segments out of speculative endpoint matching. |
| Line 23, columns 52213 and 53412, `Fb` and `oD` | Separate HLS and DASH routines read the playlist, parse tracks and collect timing and protection information. The original retains request headers for parts of this workflow. | Bound probes by size, concurrency and deadline. Let actual body syntax resolve conflicting protocol hints. Use the existing originating-document fallback. Keep raw request headers out of snapshots. |
| Line 23, columns 54196, 54575 and 55140, `Vb`, `aD` and `sD` | Direct discovery combines request type, MIME mapping, suggested filename, range total and size. A default size filter can exclude small media. | Accept typed or loaded small clips. Parse filename parameters and total range size. Reject empty replies, and let loaded metadata distinguish real files from fragment-like names. |
| Line 84, columns 105344 and 105950, `yA` and `m1` | Admission and insertion suppress matching HLS children in either arrival order. DASH also suppresses smaller direct items sharing an initiator. | Prefer exact observed redirects, declared relationships and bounded DASH templates. Preserve independent movies and byte-significant query parameters from the same page. |

The package also contains site-specific scripts. The comparison covers general discovery on authorized sources. It leaves proprietary player integrations, authenticated sessions, protected playback and arbitrary unlabelled binary traffic unverified. No code or media from the reference extension is distributed in OmniGrab.

## What changed

1. [Request tracking](../src/background/network.ts) retains the initiating document across redirects. [Navigation handling](../src/background/index.ts) fences old work immediately and replaces the document on commit. A canceled navigation keeps the surviving player's evidence.
2. [Page collection](../src/content/collector.ts) combines live elements and timing entries with [explicit video declarations](../src/content/declarations.ts). A declaration can supply a title or an unconfirmed URL. It cannot confirm a source or start a probe on its own. The message queue coalesces player updates and retries transient delivery failures.
3. [Classification](../src/core/classify.ts) and [grouping](../src/core/reducer.ts) separate discovery hints, response evidence, and parsed ownership. A redirected player keeps its dimensions on the final source. Audio has a separate section. Preview-only HLS is marked unsupported.
4. [HLS](../src/manifests/hls.ts) recognizes local variable definitions, alternate camera relationships, preload hints and partial durations. [DASH](../src/manifests/dash.ts) recognizes alternate base URLs, codec-only tracks and static period durations. Preview tracks stay out of playable qualities. HLS variable imports and query substitution remain unsupported. The [updated downloader](DOWNLOAD_PARITY.md) now uses the same parser for local variable definitions.
5. [The session store](../src/background/store.ts) reads request context without cloning media. It serializes both collectors on one queue and releases probes after durable saves. Repeated known segments refresh activity at most once per 30 seconds unless they add provenance or errors. A mocked background regression with 6,000 segments checks zero full copies for 200 unrelated requests and one write for 100 ordinary parts.

## Browser evidence

Each suite used an isolated profile with both extensions loaded, fresh case tabs, two trials per case and 200 ms storage sampling. The harness inspected OmniGrab's actual action popup over CDP. For DownloadHelper it decoded a whitelist of session fields. An extension's internal media collection can differ from its visible popup.

| Suite | Unique cases | OmniGrab trials passed | DownloadHelper source-set matches |
| --- | ---: | ---: | ---: |
| Existing player and negative cases | 10 | 20/20 | 20/20 |
| Additional HTTP controls | 16 | 32/32 | 22/32 |
| Player identification and HLS order | 12 | 24/24 | 14/24 |

The original OmniGrab bundles matched 4 of the 16 new HTTP cases. The refactored build matched all 16 in a separate run with the same 1,300 ms observation window. Each of those runs used one fresh profile. The table above reports the longer repeated runs.

The source-set check counts missing, extra and duplicate remote sources against the fixture contract. HTTP controls also check the expected protocol. OmniGrab additionally has checks for visible primary URLs, audio placement, player dimensions, title, preview exclusion, variant counts, protection and child grouping where applicable. The protected fixture expects an unsupported owner. The fragment burst uses repeated genuine fMP4 segment bytes at twelve URLs. DownloadHelper exposed eleven direct entries in this control. The test intentionally expects zero independent movies.

Both extensions found the public MDN direct and MSE samples, the hls.js demo and the DASH-IF reference player. The HTTP controls include nonstandard MIME and URL combinations, deliberately misleading replies and empty files. The local playlist controls exercise classification and ordering. They do not establish playback or download support for those playlists. The case mix targets known weaknesses, so the totals cannot estimate general website coverage or rank the extensions across the web.

All three lifecycle runs verified worker stop and recovery, navigation cleanup, canceled iframe navigation, concurrent tabs, stale completions and live popup updates. The comparison build was `5f1de2b`. The subsequent popup-only change in `c4668c1` hides the MP4 output line on ineligible rows. Background and content hashes were unchanged. A follow-up checked eight player cases and lifecycle behavior on that build.

The native popup test separately exercised generated two-quality HLS, selection, focus, cancellation, retry, reopening and repeat saves on Chromium 153 and 159. Both runs kept the popup within the viewport and decoded each saved 720p H.264/AAC file with FFmpeg. The wide layout remained 440 pixels. The constrained surface used 350 pixels.

## Reproduce locally

Use Node 24+, Chromium with support for unpacked extensions, FFmpeg, FFprobe and an installed reference extension. The harness accepts `CHROMIUM_PATH` and `ORIGINAL_EXTENSION_PATH` overrides. Default Windows discovery uses local Playwright Chromium builds and Chrome's Default profile extension directory. The profile itself is never opened. Public demo availability and network conditions can affect the runs.

```powershell
npm.cmd run check
node scripts/browser-comparison.mjs --trials=2 --window=4200 --output=.cache/players
node scripts/browser-comparison.mjs --cases=discovery --trials=2 --window=1800 --output=.cache/discovery
node scripts/browser-comparison.mjs --cases=structured-video,redirect-player,soundtrack,preview-only,quality-master,shadow-player,large-page,hls-master-only,hls-missing-child,hls-master-child,hls-child-master-inflight,hls-pending-child-restart --trials=2 --window=2500 --output=.cache/identity
node tests/content-browser.mjs
node tests/popup-browser.mjs --repeat-settled
```

The comparison script also accepts `--cases=all`. The raw local files contain URLs and screenshots; keep them in the ignored cache (`docs/rea-evidence/` and `.cache/` are gitignored and excluded from the repository).
