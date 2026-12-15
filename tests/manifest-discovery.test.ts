import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHls } from '../src/manifests/hls.ts';
import { parseDash } from '../src/manifests/dash.ts';
import { matchesSegmentPattern } from '../src/core/segments.ts';

const base = 'https://media.test/root/list?token=parent';

test('HLS preview tracks stay owned without displacing the full video or consuming variant slots', () => {
  const previews = Array.from({ length: 25 }, (_, i) =>
    `#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=4000,RESOLUTION=3840x2160,URI="preview-${i}.m3u8"`);
  const info = parseHls(['#EXTM3U', ...previews, '#EXT-X-STREAM-INF:BANDWIDTH=800,RESOLUTION=1280x720', 'actual.m3u8'].join('\n'), base);
  assert.deepEqual(info.variants.map(v => [v.id, v.height]), [['hls:25', 720]]);
  assert.equal(info.childUrls.length, 26);
  assert.equal(info.truncated, undefined);
  const preview = parseHls('#EXTM3U\n' + previews[0], base);
  assert.notEqual(preview.variants[0].kind, 'video');
  assert.equal(preview.childUrls[0], 'https://media.test/root/preview-0.m3u8');
});

test('HLS tracks alternate video playlists and exact low-latency preload targets', () => {
  const master = parseHls(`#EXTM3U
#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="g",NAME="side",URI="camera.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800,VIDEO="g"
main.m3u8`, base);
  assert.deepEqual(master.childUrls, ['https://media.test/root/camera.m3u8', 'https://media.test/root/main.m3u8']);
  assert.deepEqual(master.variants.map(v => v.url), ['https://media.test/root/main.m3u8']);
  const media = parseHls(`#EXTM3U
#EXT-X-PART:DURATION=0.5,URI="one.mp4"
#EXTINF:0.5,
full.mp4
#EXT-X-PART:DURATION=0.25,URI="two.mp4"
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="next.mp4?x=a%2Fb"
#EXT-X-PRELOAD-HINT:TYPE=MAP,URI="next-init.mp4"`, base);
  assert.equal(media.duration, 0.75);
  assert.deepEqual(media.segmentUrls, ['one.mp4', 'full.mp4', 'two.mp4', 'next.mp4?x=a%2Fb', 'next-init.mp4']
    .map(path => new URL(path, base).href));
});

test('HLS local definitions preserve exact URL encoding, bounds and scheme checks', () => {
  const master = parseHls(`#EXTM3U
#EXT-X-DEFINE:NAME="path",VALUE="assets"
#EXT-X-DEFINE:NAME="signature",VALUE="foo%2Fbar+z"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",URI="{$path}/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800,AUDIO="a"
{$path}/video.m3u8?token={$signature}`, base);
  assert.deepEqual(master.childUrls, ['https://media.test/root/assets/en.m3u8', 'https://media.test/root/assets/video.m3u8?token=foo%2Fbar+z']);
  const media = parseHls('#EXTM3U\n#EXT-X-DEFINE:NAME="p",VALUE="chunks"\n#EXT-X-MAP:URI="{$p}/init.mp4"\n#EXTINF:1,\n{$p}/media.mp4', base);
  assert.deepEqual(media.segmentUrls, ['https://media.test/root/chunks/init.mp4', 'https://media.test/root/chunks/media.mp4']);
  for (const value of ['data:text/plain,not-media', '{$p}', 'x'.repeat(9000)]) {
    assert.throws(() => parseHls(`#EXTM3U\n#EXT-X-DEFINE:NAME="p",VALUE="${value}"\n#EXTINF:1,\n{$p}{$p}`, base));
  }
});

test('DASH CDN alternatives resolve once per representation and own exact segment aliases on both paths', () => {
  const info = parseDash(`<MPD><BaseURL>https://a.test/</BaseURL><BaseURL>https://b.test/</BaseURL>
    <Period><AdaptationSet mimeType="video/mp4">
      <SegmentTemplate initialization="init.mp4" media="chunk-$Number%03d$.mp4?sig=x%2Fy"/>
      <Representation id="v"><BaseURL>video/</BaseURL></Representation>
      <Representation id="legacy"><BaseURL>https://single.test/legacy.mp4</BaseURL><SegmentBase/></Representation>
    </AdaptationSet></Period></MPD>`, base);
  assert.deepEqual(info.variants.map(v => v.url), ['https://a.test/video/', 'https://single.test/legacy.mp4']);
  assert.deepEqual(info.childUrls, ['https://a.test/video/', 'https://b.test/video/', 'https://single.test/legacy.mp4']);
  assert.deepEqual(info.segmentUrls, ['https://a.test/video/init.mp4', 'https://b.test/video/init.mp4']);
  const matches = (url: string) => info.segmentPatterns?.some(p => matchesSegmentPattern(url, p));
  for (const host of ['a', 'b']) assert.ok(matches(`https://${host}.test/video/chunk-007.mp4?sig=x%2Fy`));
  assert.equal(matches('https://c.test/video/chunk-007.mp4?sig=x%2Fy'), false);
  assert.equal(matches('https://a.test/video/chunk-007.mp4?sig=x/y'), false);
});

test('DASH alternative expansion is bounded and every base must be safe', () => {
  for (const extras of ['<BaseURL>file:///etc/</BaseURL>', '<BaseURL></BaseURL>',
    Array.from({ length: 40 }, (_, i) => `<BaseURL>${i}/</BaseURL>`).join('')]) {
    assert.throws(() => parseDash(`<MPD><BaseURL>safe/</BaseURL>${extras}<Period><AdaptationSet>
      <Representation id="v"><BaseURL>video.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>`, base));
  }
});

test('DASH resolves index and initialization children, deduplicating templates shared across CDNs', () => {
  const info = parseDash(`<MPD><BaseURL>https://a.test/</BaseURL><BaseURL>https://b.test/</BaseURL>
    <Period><AdaptationSet>
      <SegmentTemplate index="https://index.test/v-$Number$.mp4" media="https://shared.test/v-$Time$.mp4">
        <Initialization sourceURL="init.mp4"/>
      </SegmentTemplate>
      <Representation id="v"/>
    </AdaptationSet></Period></MPD>`, base);
  assert.deepEqual(info.segmentUrls, ['https://a.test/init.mp4', 'https://b.test/init.mp4']);
  assert.equal(info.segmentPatterns?.length, 2);
  assert.ok(info.segmentPatterns?.some(p => matchesSegmentPattern('https://index.test/v-256.mp4', p)));
});

test('DASH identifies codec-only tracks, excludes thumbnail and trick-play ladders, and infers presentation length', () => {
  const info = parseDash(`<MPD><Period duration="PT15S">
    <AdaptationSet mimeType="image/jpeg"><Representation width="4096" height="2160"><BaseURL>thumb.jpg</BaseURL></Representation></AdaptationSet>
    <AdaptationSet mimeType="video/mp4"><EssentialProperty schemeIdUri="http://dashif.org/guidelines/trickmode" value="1"/>
      <Representation height="1080"><BaseURL>trick.mp4</BaseURL></Representation></AdaptationSet>
    <AdaptationSet mimeType="application/mp4"><Representation codecs="av01.0.04M.08" height="720"/><Representation codecs="mp4a.40.2"/></AdaptationSet>
  </Period><Period duration="PT0.5S"/></MPD>`, base);
  assert.deepEqual(info.variants.map(v => v.kind), ['video', 'audio']);
  assert.equal(info.duration, 15.5);
  assert.ok(info.childUrls.includes('https://media.test/root/trick.mp4'));
  const video = '<AdaptationSet><Representation height="720"/></AdaptationSet>';
  assert.equal(parseDash(`<MPD type="dynamic"><Period duration="PT1S">${video}</Period></MPD>`, base).duration, undefined);
  assert.equal(parseDash(`<MPD><Period duration="PT1S">${video}</Period><Period/></MPD>`, base).duration, undefined);
});
