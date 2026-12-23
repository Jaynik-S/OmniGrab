import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Snapshot } from '../src/core/model.ts';
import { parseDash } from '../src/manifests/dash.ts';
import { processingFailureCode } from '../src/downloads/errors.ts';
import { resolveDownloadPlan } from '../src/downloads/plan.ts';
import { remuxToMp4 } from '../src/downloads/remux.ts';
import { selectDownload } from '../src/downloads/validation.ts';
import type { ResourceFetch } from '../src/downloads/model.ts';
import { fixtureFetch, fixtures, MemoryOutput, scratch } from './download-fixtures.ts';

const dashDir = resolve(scratch, 'dash-single');

before(() => {
  fixtures();
  mkdirSync(dashDir, { recursive: true });
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=10:duration=1.2',
    '-c:v', 'libx264', '-threads', '1', '-preset', 'fast', '-pix_fmt', 'yuv420p', '-g', '4',
    '-movflags', '+faststart',
    resolve(dashDir, 'video360.mp4'),
  ], { stdio: 'pipe' });
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.2',
    '-c:a', 'aac', '-b:a', '64k', '-ac', '1',
    '-movflags', '+faststart',
    resolve(dashDir, 'audio.mp4'),
  ], { stdio: 'pipe' });
});

function snapshotForMpd(mpdUrl: string, mpdText: string): Snapshot {
  const info = parseDash(mpdText, mpdUrl);
  return {
    version: 1,
    revision: 1,
    tabs: {
      7: {
        id: 7,
        url: 'https://page.test/watch',
        epoch: 1,
        documentId: 'doc-1',
        documents: { 0: 'doc-1' },
        media: {
          [mpdUrl]: {
            id: mpdUrl,
            instance: 2,
            url: mpdUrl,
            type: 'dash',
            status: 'confirmed',
            methods: ['network', 'manifest'],
            frameIds: [0],
            documentIds: ['doc-1'],
            elementIds: [],
            firstSeen: 1,
            lastSeen: 2,
            variants: info.variants,
            childUrls: info.childUrls,
            segmentUrls: info.segmentUrls,
            segmentPatterns: info.segmentPatterns,
            protected: info.protected,
            live: info.live,
            duration: info.duration,
          },
        },
        updatedAt: 2,
        dropped: 0,
        errors: [],
      },
    },
  };
}

function mpdAndFixtureFetch(mpdUrl: string, mpdText: string, pathMap?: Record<string, string>): ResourceFetch {
  return async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === mpdUrl) {
      init?.signal?.throwIfAborted();
      const response = new Response(mpdText, { headers: { 'Content-Type': 'application/dash+xml' } });
      Object.defineProperty(response, 'url', { value: mpdUrl });
      return response;
    }
    const parsed = new URL(url);
    const mapped = pathMap?.[parsed.pathname];
    if (mapped) {
      return fixtureFetch(`https://fixture.test${mapped}`, init);
    }
    return fixtureFetch(input, init);
  };
}

function verifyMp4(bytes: Uint8Array, name: string, expectedHeight: number) {
  const outPath = resolve(scratch, `dash-${name}.mp4`);
  writeFileSync(outPath, bytes);
  const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', outPath], { encoding: 'utf8' }));
  assert.deepEqual(probe.streams.map((s: { codec_name: string }) => s.codec_name), ['h264', 'aac']);
  assert.equal(probe.streams[0].height, expectedHeight);
  assert.ok(Number(probe.format.duration) >= 1.15);
  execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', outPath, '-f', 'null', '-'], { stdio: 'pipe' });
}

test('clear-DASH SegmentTemplate with duration, timescale, and $Number$ plans and remuxes cleanly', async () => {
  const mpdUrl = 'https://fixture.test/template-number.mpd';
  const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD type="static" mediaPresentationDuration="PT1.2S">
  <Period id="0" duration="PT1.2S">
    <AdaptationSet mimeType="video/mp4" contentType="video">
      <SegmentTemplate timescale="1000" duration="400" startNumber="0" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/part$Number$.m4s"/>
      <Representation id="silent720" bandwidth="900000" width="1280" height="720" codecs="avc1.64001f"/>
      <Representation id="video1080" bandwidth="2000000" width="1920" height="1080" codecs="avc1.640028"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" contentType="audio">
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>
      <SegmentTemplate timescale="1000" duration="400" startNumber="0" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/part$Number$.m4s"/>
      <Representation id="audio" bandwidth="64000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;
  const snapshot = snapshotForMpd(mpdUrl, mpd);
  const selection = selectDownload(snapshot, {
    requestId: 'dash-num-1', tabId: 7, epoch: 1, mediaId: mpdUrl, instance: 2, variantId: 'dash:1', filename: 'Dash 1080p.mp4',
  });
  assert.equal(selection.protocol, 'dash');
  assert.equal(selection.requestedVariantId, 'dash:1');
  assert.equal(selection.videoUrl, mpdUrl);
  assert.equal(selection.height, 1080);

  const fetcher = mpdAndFixtureFetch(mpdUrl, mpd);
  const plan = await resolveDownloadPlan(selection, fetcher, new AbortController().signal);
  assert.equal(plan.tracks?.video.format, 'hls');
  assert.equal(plan.tracks?.audio?.format, 'hls');
  assert.equal(plan.manifests.length, 2);
  assert.equal(plan.resources.length, 8); // 1 init + 3 segments each for video and audio
  assert.ok(plan.estimatedMediaBytes && plan.estimatedMediaBytes > 0);

  const output = new MemoryOutput();
  const result = await remuxToMp4(plan, { fetcher, output, signal: new AbortController().signal });
  assert.equal(result.video.height, 1080);
  assert.equal(result.audio?.codec, 'aac');
  assert.ok(output.closed && output.flushed);
  verifyMp4(output.bytes, 'template-number', 1080);
});

test('clear-DASH SegmentTemplate with SegmentTimeline, $Time$, and repeat counts plans and remuxes cleanly', async () => {
  const mpdUrl = 'https://fixture.test/template-timeline.mpd';
  const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD type="static" mediaPresentationDuration="PT1.2S">
  <Period id="0">
    <AdaptationSet mimeType="video/mp4">
      <SegmentTemplate timescale="1000" initialization="video1080/init.mp4" media="t/$RepresentationID$/seg-$Time$.m4s">
        <SegmentTimeline>
          <S t="0" d="400" r="2"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v1080" bandwidth="1800000" width="1920" height="1080" codecs="avc1.640028"/>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4">
      <SegmentTemplate timescale="1000" initialization="audio/init.mp4" media="t/$RepresentationID$/seg-$Time$.m4s">
        <SegmentTimeline>
          <S t="0" d="400" r="-1"/>
        </SegmentTimeline>
      </SegmentTemplate>
      <Representation id="a0" bandwidth="64000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;
  const pathMap: Record<string, string> = {
    '/t/v1080/seg-0.m4s': '/video1080/part0.m4s',
    '/t/v1080/seg-400.m4s': '/video1080/part1.m4s',
    '/t/v1080/seg-800.m4s': '/video1080/part2.m4s',
    '/t/a0/seg-0.m4s': '/audio/part0.m4s',
    '/t/a0/seg-400.m4s': '/audio/part1.m4s',
    '/t/a0/seg-800.m4s': '/audio/part2.m4s',
  };
  const snapshot = snapshotForMpd(mpdUrl, mpd);
  const selection = selectDownload(snapshot, {
    requestId: 'dash-tl-1', tabId: 7, epoch: 1, mediaId: mpdUrl, instance: 2,
  });
  const fetcher = mpdAndFixtureFetch(mpdUrl, mpd, pathMap);
  const plan = await resolveDownloadPlan(selection, fetcher, new AbortController().signal);
  assert.equal(plan.resources.length, 8);

  const output = new MemoryOutput();
  const result = await remuxToMp4(plan, { fetcher, output, signal: new AbortController().signal });
  assert.equal(result.video.height, 1080);
  assert.equal(result.audio?.codec, 'aac');
  verifyMp4(output.bytes, 'template-timeline', 1080);
});

test('clear-DASH SegmentList with Initialization and SegmentURL plans and remuxes cleanly', async () => {
  const mpdUrl = 'https://fixture.test/segment-list.mpd';
  const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD type="static" mediaPresentationDuration="PT1.2S">
  <Period id="0">
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v720" bandwidth="1000000" width="1280" height="720" codecs="avc1.64001f">
        <SegmentList timescale="1000" duration="400">
          <Initialization sourceURL="silent720/init.mp4"/>
          <SegmentURL media="silent720/part0.m4s"/>
          <SegmentURL media="silent720/part1.m4s"/>
          <SegmentURL media="silent720/part2.m4s"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4">
      <Representation id="a0" bandwidth="64000" codecs="mp4a.40.2">
        <SegmentList timescale="1000" duration="400">
          <Initialization sourceURL="audio/init.mp4"/>
          <SegmentURL media="audio/part0.m4s"/>
          <SegmentURL media="audio/part1.m4s"/>
          <SegmentURL media="audio/part2.m4s"/>
        </SegmentList>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  const snapshot = snapshotForMpd(mpdUrl, mpd);
  const selection = selectDownload(snapshot, {
    requestId: 'dash-list-1', tabId: 7, epoch: 1, mediaId: mpdUrl, instance: 2, variantId: 'dash:0',
  });
  const fetcher = mpdAndFixtureFetch(mpdUrl, mpd);
  const plan = await resolveDownloadPlan(selection, fetcher, new AbortController().signal);
  assert.equal(plan.tracks?.video.format, 'hls');
  assert.equal(plan.tracks?.audio?.format, 'hls');

  const output = new MemoryOutput();
  const result = await remuxToMp4(plan, { fetcher, output, signal: new AbortController().signal });
  assert.equal(result.video.height, 720);
  assert.equal(result.audio?.codec, 'aac');
  verifyMp4(output.bytes, 'segment-list', 720);
});

test('clear-DASH SegmentBase single-file MP4 video and single-file MP4 audio plans and remuxes cleanly', async () => {
  const mpdUrl = 'https://fixture.test/segment-base.mpd';
  const mpd = `<?xml version="1.0" encoding="UTF-8"?>
<MPD type="static" mediaPresentationDuration="PT1.2S">
  <Period id="0">
    <AdaptationSet mimeType="video/mp4">
      <Representation id="v360" bandwidth="500000" width="640" height="360" codecs="avc1.64001e">
        <BaseURL>dash-single/video360.mp4</BaseURL>
        <SegmentBase indexRange="0-500">
          <Initialization range="0-200"/>
        </SegmentBase>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4">
      <Representation id="a0" bandwidth="64000" codecs="mp4a.40.2">
        <BaseURL>dash-single/audio.mp4</BaseURL>
        <SegmentBase indexRange="0-500">
          <Initialization range="0-200"/>
        </SegmentBase>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  const snapshot = snapshotForMpd(mpdUrl, mpd);
  const selection = selectDownload(snapshot, {
    requestId: 'dash-base-1', tabId: 7, epoch: 1, mediaId: mpdUrl, instance: 2, variantId: 'dash:0',
  });
  assert.equal(selection.videoUrl, 'https://fixture.test/dash-single/video360.mp4');

  const fetcher = mpdAndFixtureFetch(mpdUrl, mpd);
  const plan = await resolveDownloadPlan(selection, fetcher, new AbortController().signal);
  assert.equal(plan.tracks?.video.format, 'mp4');
  assert.equal(plan.tracks?.video.url, 'https://fixture.test/dash-single/video360.mp4');
  assert.equal(plan.tracks?.audio?.format, 'mp4');
  assert.equal(plan.tracks?.audio?.url, 'https://fixture.test/dash-single/audio.mp4');
  assert.equal(plan.manifests.length, 0);
  assert.deepEqual(plan.resources, [
    { url: 'https://fixture.test/dash-single/video360.mp4' },
    { url: 'https://fixture.test/dash-single/audio.mp4' },
  ]);

  const output = new MemoryOutput();
  const result = await remuxToMp4(plan, { fetcher, output, signal: new AbortController().signal });
  assert.equal(result.video.width, 640);
  assert.equal(result.video.height, 360);
  assert.equal(result.audio?.codec, 'aac');
  verifyMp4(output.bytes, 'segment-base', 360);
});

test('rejects dynamic/live, protected, multi-period, WebM-in-DASH, stale variant, and out-of-plan grants', async () => {
  const mpdUrl = 'https://fixture.test/reject.mpd';
  const baseSelection = {
    tabId: 7, epoch: 1, mediaId: mpdUrl, instance: 2,
    pageUrl: 'https://page.test/watch', frameId: 0, documentId: 'doc-1',
    sourceUrl: mpdUrl, videoUrl: mpdUrl, protocol: 'dash' as const,
    requestedVariantId: 'dash:0', width: 1280, height: 720, filename: 'video.mp4', output: 'mp4' as const,
  };

  const cases: Array<{ label: string; mpd: string; code: string }> = [
    {
      label: 'dynamic live MPD',
      mpd: `<MPD type="dynamic"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v" width="1280" height="720" bandwidth="1000"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>`,
      code: 'download-dash-incomplete',
    },
    {
      label: 'protected MPD',
      mpd: `<MPD type="static" mediaPresentationDuration="PT1S"><Period><AdaptationSet mimeType="video/mp4"><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"/><Representation id="v" width="1280" height="720" bandwidth="1000"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>`,
      code: 'download-dash-protected',
    },
    {
      label: 'multi-period MPD',
      mpd: `<MPD type="static" mediaPresentationDuration="PT2S"><Period id="1" duration="PT1S"><AdaptationSet mimeType="video/mp4"><Representation id="v1" width="1280" height="720" bandwidth="1000"><BaseURL>v1.mp4</BaseURL></Representation></AdaptationSet></Period><Period id="2" duration="PT1S"><AdaptationSet mimeType="video/mp4"><Representation id="v2" width="1280" height="720" bandwidth="1000"><BaseURL>v2.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>`,
      code: 'download-dash-unsupported',
    },
    {
      label: 'WebM-in-DASH',
      mpd: `<MPD type="static" mediaPresentationDuration="PT1S"><Period><AdaptationSet mimeType="video/webm"><Representation id="v" width="1280" height="720" bandwidth="1000" codecs="vp9"><BaseURL>v.webm</BaseURL></Representation></AdaptationSet></Period></MPD>`,
      code: 'download-dash-unsupported',
    },
    {
      label: 'stale video variant',
      mpd: `<MPD type="static" mediaPresentationDuration="PT1S"><Period><AdaptationSet mimeType="video/mp4"><Representation id="v" width="640" height="360" bandwidth="1000"><BaseURL>v.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>`,
      code: 'download-video-unavailable',
    },
  ];

  for (const entry of cases) {
    await assert.rejects(
      resolveDownloadPlan(baseSelection, mpdAndFixtureFetch(mpdUrl, entry.mpd), new AbortController().signal),
      error => {
        assert.equal(processingFailureCode(error), entry.code, entry.label);
        return true;
      },
    );
  }

  // Out-of-plan resource grants for SegmentBase MP4 track must be rejected before any fetch.
  const outOfPlan = {
    selection: baseSelection,
    manifests: [],
    resources: [],
    tracks: { video: { url: 'https://fixture.test/dash-single/video360.mp4', format: 'mp4' as const } },
  };
  const output = new MemoryOutput();
  await assert.rejects(
    remuxToMp4(outOfPlan, { fetcher: async () => { throw new Error('Must not fetch'); }, output, signal: new AbortController().signal }),
    error => {
      assert.equal(processingFailureCode(error), 'download-request-grant-invalid');
      return true;
    },
  );
  assert.ok(output.closed);
});
