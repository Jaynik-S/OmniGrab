import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MediaItem, Snapshot } from '../src/core/model.ts';
import type { DownloadStartRequest, ResourceFetch } from '../src/downloads/model.ts';
import { MemoryOutput, scratch } from './download-fixtures.ts';
import { selectDownload, validSelection } from '../src/downloads/validation.ts';
import { resolveDownloadPlan } from '../src/downloads/plan.ts';
import { downloadView } from '../src/popup/download-view.ts';
import { createDownloadTransport } from '../src/downloads/transport.ts';
import { copyDirectMp4 } from '../src/downloads/direct.ts';

const url = 'https://media.test/movie.mp4?signature=a%2Fb';
const request = { requestId: 'try-1', tabId: 1, epoch: 2, mediaId: url, instance: 3, filename: 'Test.mp4' };
function detected(more: Partial<MediaItem> = {}): Snapshot {
  const item: MediaItem = { id: url, instance: 3, type: 'direct', url, status: 'confirmed', methods: ['network'],
    bytes: 750_000, mime: 'video/mp4', frameIds: [0], documentIds: ['doc'], elementIds: [], firstSeen: 1, lastSeen: 2,
    variants: [], childUrls: [], segmentUrls: [], ...more };
  return { version: 1, revision: 3, tabs: { 1: { id: 1, url: 'https://page.test/', epoch: 2, documents: { 0: 'doc' },
    media: { [item.id]: item }, updatedAt: 1, dropped: 0, errors: [] } } };
}

test('popup offers a direct MP4 save and planner grants only the exact selected file', async () => {
  const snapshot = detected(), tab = snapshot.tabs[1];
  const document = parseHTML('<main></main>').document;
  const started: DownloadStartRequest[] = [];
  const view = downloadView(document.querySelector('main')!, { jobs: [], start: async value => {
    started.push(value); return { ok: false, error: { code: 'fixture', message: 'fixture' } };
  } }, () => {});
  const card = view.source(tab.media[url], tab);
  assert.equal(card.querySelector('select'), null);
  assert.ok(!card.textContent!.includes('signature'));
  card.querySelector<HTMLButtonElement>('.download-start')!.click();
  assert.deepEqual(started, [{ ...request, requestId: started[0].requestId, filename: 'video.mp4' }]);
  const selection = selectDownload(snapshot, request);
  assert.equal(selection.direct?.bytes, 750_000);
  assert.equal(selection.videoUrl, url);
  const plan = await resolveDownloadPlan(selection, async () => assert.fail('should not read a playlist'), new AbortController().signal);
  assert.deepEqual(plan.manifests, []);
  assert.deepEqual(plan.resources, [{ url }]);
  assert.equal(plan.estimatedMediaBytes, 750_000);
  assert.equal(validSelection({ ...selection, videoUrl: 'https://other.test/file' }), false);
  assert.equal(validSelection({ ...selection, direct: { bytes: 0 } }), false);
  assert.equal(validSelection({ ...selection, audioUrl: url }), false);
  assert.ok(validSelection(selectDownload(detected({ bytes: undefined, mime: undefined }), request)));
  assert.ok(validSelection(selectDownload(detected({ url: 'https://media.test/stream' }), request)));
});

test('direct saves accept WebM and supported audio with native extensions while rejecting fragments, invalid evidence and stale documents', () => {
  const accept: Array<[Partial<MediaItem>, string]> = [
    [{ url: 'https://media.test/clip.webm', mime: 'video/webm' }, 'webm'],
    [{ url: 'https://media.test/clip.webm', mime: undefined }, 'webm'],
    [{ url: 'https://media.test/track', mime: 'audio/mp4' }, 'm4a'],
    [{ url: 'https://media.test/track', mime: 'audio/mpeg' }, 'mp3'],
    [{ url: 'https://media.test/track', mime: 'audio/aac' }, 'aac'],
    [{ url: 'https://media.test/track', mime: 'audio/wav' }, 'wav'],
    [{ url: 'https://media.test/track', mime: 'audio/flac' }, 'flac'],
    [{ url: 'https://media.test/track', mime: 'audio/opus' }, 'opus'],
    [{ url: 'https://media.test/track', mime: 'audio/ogg' }, 'ogg'],
    [{ url: 'https://media.test/track', mime: 'audio/webm' }, 'weba'],
  ];
  for (const [more, ext] of accept) {
    const mediaUrl = more.url ?? url;
    const snap = detected({ ...more, id: mediaUrl, url: mediaUrl });
    const selection = selectDownload(snap, { ...request, mediaId: mediaUrl, filename: undefined });
    assert.equal(selection.output, ext, JSON.stringify(more));
    assert.equal(selection.filename, `${ext === 'webm' ? 'video' : 'audio'}.${ext}`, JSON.stringify(more));
    assert.ok(validSelection(selection), JSON.stringify(more));
  }
  const reject: Partial<MediaItem>[] = [
    { url: 'https://media.test/init.mp4' }, { url: 'https://media.test/seg4.mp4' },
    { url: 'https://media.test/part1.m4s' }, { url: 'https://media.test/init.webm', mime: 'video/webm' },
    { url: 'https://media.test/chunk1.m4a', mime: 'audio/mp4' }, { bytes: 0 },
    { mime: 'text/html' }, { url: 'https://media.test/video.avi', mime: 'video/x-msvideo' },
    { documentIds: ['old'] }, { live: true }, { protected: true }, { status: 'observed' }, { variants: [{ id: 'v' }] },
  ];
  for (const more of reject) assert.throws(() => selectDownload(detected(more), request), /eligible|document/, JSON.stringify(more));
  assert.throws(() => selectDownload(detected(), { ...request, variantId: 'v' }), /rendition/);
});

function transfer(fetcher: ResourceFetch, bytes?: number, signal = new AbortController().signal) {
  const output = new MemoryOutput(), selection = selectDownload(detected({ bytes }), request);
  const progress: number[] = [];
  const result = copyDirectMp4({ selection, resources: [{ url }], manifests: [] }, {
    fetcher, signal, output, onProgress: p => progress.push(p.outputBytes),
  }, async () => {
    assert.ok(output.closed && output.flushed);
    return new Blob([output.bytes]);
  });
  return { result, progress, output };
}

test('copies a generated progressive MP4 through the granted transport without remux or duplicate reads', async () => {
  mkdirSync(scratch, { recursive: true });
  const file = join(scratch, 'direct.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12:duration=1',
    '-f', 'lavfi', '-i', 'sine=duration=1', '-c:v', 'libx264', '-threads', '1', '-c:a', 'aac', '-movflags', 'faststart', file]);
  const movie = readFileSync(file);
  // A real top-level free space box exercises the media path beyond the 2 MiB manifest limit.
  const padding = Buffer.alloc(3 * 1024 * 1024); padding.writeUInt32BE(padding.length); padding.write('free', 4);
  const data = Buffer.concat([movie, padding]);
  const selection = selectDownload(detected({ bytes: data.length }), request);
  const transport = createDownloadTransport({ jobId: 'direct', selection, validateDocument: async () => true,
    fetcher: async (input) => {
      assert.equal(String(input), url);
      return new Response(data, { headers: { 'Content-Length': String(data.length) } });
    } });
  try {
    const { result, progress, output } = transfer(transport.fetch, data.length);
    const copied = await result;
    assert.ok(copied.duration !== undefined && copied.duration >= 0.99);
    assert.equal(progress.at(-1), data.length);
    assert.equal(transport.metrics.attempts, 1);
    assert.equal(Buffer.compare(data, output.bytes), 0);
    execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', 'pipe:0', '-f', 'null', '-'], { input: output.bytes });
  } finally { await transport.dispose(); }
});

test('rejects substituted HTML, truncated responses and empty direct files before offering a save', async () => {
  for (const [body, length, message] of [['<html></html>', 13, 'download-direct-invalid'], ['short', 99, 'download-body-truncated'], ['', 0, 'download-direct-invalid']] as const) {
    const { result, output } = transfer(async () => new Response(body, { headers: { 'Content-Length': String(length) } }));
    await assert.rejects(result, { message });
    assert.equal(output.closed, true);
  }
  const canceled = transfer(async () => assert.fail('pre-canceled download should perform no IO'), 100, AbortSignal.abort());
  await assert.rejects(canceled.result, { name: 'AbortError' });
  assert.equal(canceled.output.closed, true);
});

test('a large direct source cannot splice together ranges from different versions', async () => {
  const window = 8 * 1024 * 1024, total = window + 10;
  const seen: string[] = [];
  const { result, output } = transfer(async (_, init) => {
    seen.push(new Headers(init!.headers).get('Range')!);
    const start = seen.length === 1 ? 0 : window, end = Math.min(total, start + window) - 1;
    return new Response(new Uint8Array(end - start + 1), { status: 206, headers: {
      'Content-Range': `bytes ${start}-${end}/${total}`, ETag: `"v${seen.length}"`,
    } });
  }, total);
  await assert.rejects(result, { message: 'download-range-mismatch' });
  assert.deepEqual(seen, [`bytes=0-${window - 1}`, `bytes=${window}-${total - 1}`]);
  assert.equal(output.bytes.length, window);
  assert.ok(output.closed);
});

test('a playable prefix of fragmented MP4 cannot satisfy a longer observed duration', async () => {
  const dir = join(scratch,'direct-fragments');
  mkdirSync(dir, { recursive:true });
  execFileSync('ffmpeg',['-v','error','-y','-f','lavfi','-i','testsrc2=size=320x180:rate=10:duration=2',
    '-c:v','libx264','-g','5','-threads','1','-f','hls','-hls_segment_type','fmp4','-hls_time','0.5',
    '-hls_playlist_type','vod','clip.m3u8'], {cwd:dir});
  const bytes = (parts: number) => Buffer.concat(['init.mp4',...Array.from({length:parts},(_,n)=>'clip'+n+'.m4s')]
    .map(file=>readFileSync(join(dir,file))));
  const selection = selectDownload(detected({bytes:undefined,duration:2}),request);
  const copy = (count:number) => {
    const output = new MemoryOutput();
    return copyDirectMp4({selection,resources:[{url}],manifests:[]}, {
      output, signal: new AbortController().signal, fetcher:async()=>new Response(bytes(count))
    }, async()=>new Blob([output.bytes]));
  };
  await assert.rejects(copy(1), {message:'download-truncated-media'});
  assert.equal((await copy(4)).bytes,bytes(4).length);
});

test('copies direct WebM and audio files with native extensions while rejecting HTML and truncated responses', async () => {
  const webmUrl = 'https://media.test/clip.webm';
  const webmPayload = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
  const webmSelection = selectDownload(
    detected({ id: webmUrl, url: webmUrl, mime: 'video/webm', bytes: webmPayload.length }),
    { ...request, mediaId: webmUrl, filename: 'Demo Clip.webm' },
  );
  assert.equal(webmSelection.output, 'webm');
  assert.equal(webmSelection.filename, 'Demo Clip.webm');
  const webmOut = new MemoryOutput();
  const webmResult = await copyDirectMp4(
    { selection: webmSelection, resources: [{ url: webmUrl }], manifests: [] },
    { output: webmOut, signal: new AbortController().signal, fetcher: async () => new Response(webmPayload, { headers: { 'Content-Type': 'video/webm', 'Content-Length': String(webmPayload.length) } }) },
    async () => new Blob([webmOut.bytes]),
  );
  assert.equal(webmResult.bytes, webmPayload.length);
  assert.equal(webmResult.duration, undefined);
  assert.equal(Buffer.compare(Buffer.from(webmPayload), webmOut.bytes), 0);

  const mp3Url = 'https://media.test/song.mp3';
  const mp3Payload = new Uint8Array([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const mp3Selection = selectDownload(
    detected({ id: mp3Url, url: mp3Url, mime: 'audio/mpeg', bytes: mp3Payload.length, duration: 42.5 }),
    { ...request, mediaId: mp3Url, filename: 'Track 1' },
  );
  assert.equal(mp3Selection.output, 'mp3');
  assert.equal(mp3Selection.filename, 'Track 1.mp3');
  const mp3Out = new MemoryOutput();
  const mp3Result = await copyDirectMp4(
    { selection: mp3Selection, resources: [{ url: mp3Url }], manifests: [] },
    { output: mp3Out, signal: new AbortController().signal, fetcher: async () => new Response(mp3Payload, { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': String(mp3Payload.length) } }) },
    async () => new Blob([mp3Out.bytes]),
  );
  assert.equal(mp3Result.bytes, mp3Payload.length);
  assert.equal(mp3Result.duration, 42.5);

  // Reject non-media Content-Type, HTML error pages with generic Content-Type, and truncated bodies.
  for (const [response, expectedError] of [
    [new Response('not found', { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': '9' } }), 'download-direct-invalid'],
    [new Response('{"error":"denied"}', { headers: { 'Content-Type': 'application/json', 'Content-Length': '18' } }), 'download-direct-invalid'],
    [new Response('  <!DOCTYPE html><html><body>Error</body></html>', { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '48' } }), 'download-direct-invalid'],
    [new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'audio/mpeg', 'Content-Length': '10' } }), 'download-body-truncated'],
  ] as const) {
    const out = new MemoryOutput();
    const sel = selectDownload(detected({ id: mp3Url, url: mp3Url, mime: 'audio/mpeg', bytes: undefined }), { ...request, mediaId: mp3Url, filename: 'Track.mp3' });
    await assert.rejects(
      copyDirectMp4({ selection: sel, resources: [{ url: mp3Url }], manifests: [] }, { output: out, signal: new AbortController().signal, fetcher: async () => response }, async () => new Blob([out.bytes])),
      { message: expectedError },
    );
    assert.equal(out.closed, true);
  }
});

test('copyDirectMp4 reports estimatedMediaBytes during 200 OK streaming when Content-Length is returned', async () => {
  mkdirSync(scratch, { recursive: true });
  const file = join(scratch, 'direct-progress.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12:duration=1',
    '-c:v', 'libx264', '-threads', '1', '-movflags', 'faststart', file]);
  const data = readFileSync(file);
  const split = Math.floor(data.length / 2);
  const selection = selectDownload(detected({ bytes: undefined }), request);
  assert.equal(selection.direct?.bytes, undefined);
  const output = new MemoryOutput();
  const updates: Array<{ phase: string; outputBytes: number; estimatedMediaBytes?: number }> = [];
  const result = await copyDirectMp4({ selection, resources: [{ url }], manifests: [] }, {
    output,
    signal: new AbortController().signal,
    fetcher: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(data.subarray(0, split));
        controller.enqueue(data.subarray(split));
        controller.close();
      },
    }), { status: 200, headers: { 'Content-Length': String(data.length) } }),
    onProgress: p => updates.push({ phase: p.phase, outputBytes: p.outputBytes, estimatedMediaBytes: p.estimatedMediaBytes }),
  }, async () => new Blob([output.bytes]));
  assert.equal(result.bytes, data.length);
  const midStream = updates.find(u => u.phase === 'processing' && u.outputBytes === split);
  assert.ok(midStream, 'expected a mid-stream processing progress update');
  assert.equal(midStream.estimatedMediaBytes, data.length);
});
