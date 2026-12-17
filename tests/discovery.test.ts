import assert from 'node:assert/strict';
import test from 'node:test';
import { classify } from '../src/core/classify.ts';
import { emptySnapshot, ingest, navigate } from '../src/core/reducer.ts';
import type { Observation } from '../src/core/model.ts';
import { RequestTracker } from '../src/background/network.ts';
import { ManifestProbe } from '../src/background/manifest-probe.ts';
import { DetectionStore } from '../src/background/store.ts';

const start = () => navigate(emptySnapshot(), 1, 'https://example.org/', 1, 'doc');
const observe = (path: string, mime = 'text/plain', more: Partial<Observation> = {}): Observation => ({
  url: 'https://cdn.test/' + path, mime, method: 'network', tabId: 1, frameId: 0, documentId: 'doc', statusCode: 200, ...more,
});

test('manifest URL signals select a parser without rewriting the playable URL or confirming it', () => {
  for (const [path, kind] of [
    ['watch?format=hls&sig=a%2Bb', 'hls'], ['x?file=clips%2Fabc%2Em3u8', 'hls'], ['api/playlist/master/5', 'hls'],
    ['hls/7/index', 'hls'], ['stream?format=mpd', 'dash'], ['player?src=movie.mpd', 'dash'],
  ]) {
    const o = observe(path);
    const { state, probe } = ingest(start(), o);
    assert.equal(probe?.kind, kind, path);
    assert.equal(probe?.url, o.url);
    assert.equal(state.tabs[1].media[o.url].status, 'observed');
  }
  for (const path of ['hls.js', 'hls/segment.ts', 'hls/001.m4s', 'hls/secret.key', 'hls/poster.png', 'hls/sub.vtt', 'x?token=hls', 'dashboard', 'hls.js.map'])
    assert.equal(classify(observe(path)), undefined, path);
  assert.equal(classify(observe('hls/video.mp4', 'video/mp4'))?.kind, 'direct');
  assert.equal(classify(observe('hls/index', 'application/json')), undefined);
});

test('real response format resolves conflicting hints, without changing parsed ownership on replay', async () => {
  for (const [path, text, expected] of [
    ['video.mpd', '#EXTM3U\n#EXTINF:9,\nseg.ts\n#EXT-X-ENDLIST', 'hls'],
    ['master.m3u8', '<MPD><Period><AdaptationSet contentType="video"><Representation id="v"><BaseURL>video.mp4</BaseURL></Representation></AdaptationSet></Period></MPD>', 'dash'],
  ]) {
    const o = observe(path);
    const { state, probe } = ingest(start(), o);
    const store = new DetectionStore({ load: async () => state, save: async () => {} });
    await new ManifestProbe(store, async () => new Response(text)).enqueue(probe!);
    const item = ingest(await store.read(), o).state.tabs[1].media[o.url];
    assert.equal(item.status, 'confirmed');
    assert.equal(item.type, expected);
  }
});

test('only strong response evidence confirms files, excluding empty replies and fragmented streams', () => {
  for (const mime of ['application/mpegurl', 'application/x-mpegURL', 'video/x-mpegurl', 'audio/vnd.apple.mpegurl'])
    assert.equal(classify(observe('opaque', mime))?.kind, 'hls');
  assert.equal(classify(observe('opaque', 'video/vnd.mpeg.dash.mpd'))?.kind, 'dash');
  assert.equal(classify(observe('opaque', 'application/mp4'))?.status, 'confirmed');
  for (const o of [observe('movie.mp4', 'video/mp4', { bytes: 0 }), observe('movie.mp4', 'video/mp4', { statusCode: 204 }),
    observe('part-0001.mp4', 'video/mp4'), observe('chunk-stream0-00001.mp4', 'video/mp4'),
    observe('foo', 'video/iso.segment'), observe('foo', 'audio/iso.segment')]) assert.notEqual(classify(o)?.status, 'confirmed', o.url);
  assert.equal(classify(observe('part-0001.mp4', 'video/mp4', { method: 'dom', role: 'current', height: 10, width: 10 }))?.status, 'confirmed');
});

test('response headers yield safe filenames and exact totals, never cookies or partial lengths', async () => {
  const tracker = new RequestTracker();
  const id = { requestId: 'r', tabId: 1, frameId: 0 };
  for (const disposition of ["attachment; filename*=UTF-8''Flower%20Movie.mp4", 'inline; filename="Flower Movie.mp4"']) {
    tracker.start(id, Promise.resolve({ epoch: 1, pageUrl: 'https://example.org' }));
    const o = await tracker.response({ ...id, statusCode: 206, url: 'https://example.org/download', responseHeaders: [
      { name: 'Content-Type', value: 'application/octet-stream' }, { name: 'Content-Disposition', value: disposition },
      { name: 'Content-Range', value: 'bytes 0-99/*' }, { name: 'Content-Length', value: '100' }, { name: 'Set-Cookie', value: 'secret' },
    ] });
    assert.equal(o?.filename, 'Flower Movie.mp4');
    assert.equal(o?.bytes, undefined);
    assert.equal(classify(o!)?.status, 'confirmed');
    assert.equal(classify({ ...o!, mime: 'text/html' }), undefined);
    assert.equal(JSON.stringify(o).includes('secret'), false);
  }
});

test('a redirect reconciles currentSrc and final response in either arrival order', () => {
  for (const early of [true, false]) {
    const player = observe('go.mp4?item=1', '', { method: 'dom', elementId: 'main', role: 'current', width: 1280, height: 720 });
    const final = observe('signed.mp4?v=1', 'video/mp4', { redirectedFrom: player.url, bytes: 1000 });
    let s = start();
    if (early) s = ingest(s, player).state;
    s = ingest(s, final).state;
    s = ingest(s, player).state;
    s = ingest(s, { ...player, method: 'resource' }).state;
    assert.deepEqual(Object.keys(s.tabs[1].media), [final.url]);
    const media = s.tabs[1].media[final.url];
    assert.equal(media.status, 'confirmed');
    assert.equal(media.height, 720);
    assert.equal(media.bytes, 1000);
    assert.equal(media.mime, 'video/mp4');
    assert.deepEqual(media.elementIds, ['0:main']);
    assert.equal(Object.keys(ingest(s, { ...player, url: player.url + '0' }).state.tabs[1].media).length, 2);
  }
});

test('declarations alone do not schedule network traffic, and player metadata retains a specific title', () => {
  const declared = observe('film.m3u8', '', { method: 'adapter', title: 'A film' });
  const candidate = ingest(start(), declared);
  assert.equal(candidate.probe, undefined);
  assert.equal(candidate.state.tabs[1].media[declared.url].type, 'unknown');
  assert.equal(candidate.state.tabs[1].title, undefined);
  const observed = ingest(candidate.state, { ...declared, method: 'resource', title: undefined });
  assert.equal(observed.probe?.kind, 'hls');
  const movie = { ...declared, url: 'https://cdn.test/movie' };
  const dom = { ...movie, method: 'dom' as const, title: 'Player page', width: 300, height: 200 };
  for (const order of [[movie, dom], [dom, movie]]) {
    const tab = order.reduce((s, o) => ingest(s, o).state, start()).tabs[1];
    assert.equal(tab.media[movie.url].type, 'direct');
    assert.equal(tab.media[movie.url].title, 'A film');
    assert.equal(tab.media[movie.url].status, 'confirmed');
    assert.equal(tab.title, 'Player page');
  }
});
