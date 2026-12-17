import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHls } from '../src/manifests/hls.ts';
import { parseDownloadHls } from '../src/downloads/hls-plan.ts';
import { processingFailureCode } from '../src/downloads/errors.ts';
import { resolveDownloadPlan } from '../src/downloads/plan.ts';

const url = 'https://fixture.test/media/list.m3u8';
const selection = { tabId: 1, epoch: 1, mediaId: 'media', instance: 1, pageUrl: 'https://fixture.test/',
  frameId: 0, documentId: 'doc', sourceUrl: url, videoUrl: url, filename: 'Generated.mp4', output: 'mp4' as const };
const media = [
  '#EXTM3U', '#EXT-X-VERSION:6', '#EXT-X-ALLOW-CACHE:YES', '#EXT-X-TARGETDURATION:6', '#EXT-X-MEDIA-SEQUENCE:0',
  '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-MAP:URI="init.mp4"',
  ...Array.from({length:434}, (_, i) => `#EXTINF:${i===433 ? '1.627' : i===432 ? '4.004' : '6.006'},\npart${i}.m4s`),
  '#EXT-X-ENDLIST'
].join('\n');

test('standalone 434-fragment VOD resolves every resource without inventing a length', async () => {
  const info = parseHls(media, url);
  assert.equal(info.live, false);
  assert.equal(info.segmentUrls.length, 435);
  assert.ok(Math.abs(info.duration! - 2600.223) < 0.001);
  const plan = await resolveDownloadPlan(selection, async () => new Response(media), new AbortController().signal);
  assert.deepEqual(plan.resources.map(resource => resource.url), info.segmentUrls);
  assert.equal(plan.estimatedMediaBytes, undefined);
  assert.equal(plan.duration, info.duration);
  assert.doesNotMatch(plan.manifests[0].text, /ALLOW-CACHE/);
});

test('legacy metadata and start hints do not change full-file resource grants', () => {
  const original = parseHls(media, url);
  for (const metadata of ['#EXT-X-ALLOW-CACHE:NO', '#EXT-X-START:TIME-OFFSET=3', '#EXT-X-KEY:METHOD=NONE',
    '#EXT-X-DATERANGE:ID="chapter-1",START-DATE="2026-01-01T00:00:00Z"']) {
    const parsed = parseDownloadHls(media.replace('#EXT-X-ALLOW-CACHE:YES', metadata), url, url);
    assert.deepEqual(parsed.resources.map(resource => resource.url), original.segmentUrls);
    assert.ok(!parsed.text.includes(metadata));
  }
});

test('local variables resolve once for media, maps, renditions and original redirect aliases', () => {
  const declaration = '#EXT-X-DEFINE:NAME="dir",VALUE="path%2Ffolder"';
  const text = media.replace('#EXT-X-ALLOW-CACHE:YES', declaration)
    .replace('init.mp4', '{$dir}/init.mp4').replace('part0.m4s', '{$dir}/part0.m4s');
  const parsed = parseDownloadHls(text, url, url);
  assert.deepEqual(parsed.resources.map(resource => resource.url), parseHls(text, url).segmentUrls);
  assert.doesNotMatch(parsed.text, /\{\$|EXT-X-DEFINE/);
  const master = ['#EXTM3U', declaration, '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Track",URI="{$dir}/audio.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=1000,AUDIO="a"', '{$dir}/video.m3u8'].join('\n');
  const redirected = parseDownloadHls(master, url, 'https://redirect.test/master.m3u8');
  assert.equal(redirected.videos[0].originalUrl, 'https://fixture.test/media/path%2Ffolder/video.m3u8');
  assert.equal(redirected.videos[0].url, 'https://redirect.test/path%2Ffolder/video.m3u8');
  assert.equal(redirected.audio[0].url, 'https://redirect.test/path%2Ffolder/audio.m3u8');
});

test('ignorable metadata cannot hide protected, incomplete or unsupported resource changes', async () => {
  for (const tag of ['#EXT-X-GAP', '#EXT-X-KEY:METHOD=AES-128,URI="private.key"', '#EXT-X-KEY:METHOD=NONE,URI="k"',
    '#EXT-X-DEFINE:IMPORT="parent"', '#EXT-X-PART:DURATION=1,URI="part"', '#EXT-X-ALLOW-CACHE:INVALID']) {
    await assert.rejects(resolveDownloadPlan(selection, async () => new Response(media.replace('#EXT-X-ALLOW-CACHE:YES', tag)),
      new AbortController().signal), error => processingFailureCode(error).startsWith('download-hls-'));
  }
});
