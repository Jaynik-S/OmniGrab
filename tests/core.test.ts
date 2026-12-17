import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUrl } from '../src/core/identity.ts';
import { classify } from '../src/core/classify.ts';
import { emptySnapshot, navigate, ingest, applyManifest, probeFailed, probeStarted, bindDocument } from '../src/core/reducer.ts';
import * as core from '../src/core/reducer.ts';
import type { Observation, ManifestInfo } from '../src/core/model.ts';
import { parseDash } from '../src/manifests/dash.ts';
import { parseHls } from '../src/manifests/hls.ts';

const observation = (url: string, more: Partial<Observation> = {}): Observation => ({
  tabId: 1, frameId: 0, epoch: 1, documentId: 'doc-a', method: 'network',
  url, mime: 'video/mp4', statusCode: 200, observedAt: 1000, ...more,
});
const start = () => navigate(emptySnapshot(), 1, 'https://page.test/watch', 100, 'doc-a');

test('identity preserves signed queries and rejects credential-bearing or non-media schemes', () => {
  assert.equal(normalizeUrl('https://cdn.test/a?token=one&quality=2#track'), 'https://cdn.test/a?token=one&quality=2');
  assert.notEqual(normalizeUrl('https://cdn.test/a?token=one'), normalizeUrl('https://cdn.test/a?token=two'));
  assert.equal(normalizeUrl('https://user:secret@cdn.test/a'), undefined);
  assert.equal(normalizeUrl('javascript:alert(1)'), undefined);
});

test('MIME confirms extensionless WebM and small valid direct media', () => {
  assert.equal(classify(observation('https://cdn.test/file', { mime: 'video/webm', statusCode: 206, bytes: 100 }))?.kind, 'direct');
  assert.equal(classify(observation('https://cdn.test/file', { bytes: 100 }))?.status, 'confirmed');
});

test('HTML/errors/images and stream fragments are not confirmed videos', () => {
  for (const item of [
    observation('https://cdn.test/movie.mp4', { mime: 'text/html' }),
    observation('https://cdn.test/movie.mp4', { statusCode: 404 }),
    observation('https://cdn.test/video.jpg', { mime: 'image/jpeg' }),
    observation('https://cdn.test/part.ts', { mime: 'video/mp2t' }),
    observation('https://cdn.test/init.mp4'),
  ]) assert.equal(classify(item), undefined);
});

test('manifest signals request validation and blob URLs stay unresolved', () => {
  assert.deepEqual(classify(observation('https://cdn.test/master', { mime: 'application/vnd.apple.mpegurl' })), { kind: 'hls', status: 'observed', probe: true });
  assert.equal(classify(observation('blob:https://page.test/id', { method: 'dom', mime: undefined }))?.status, 'unresolved');
  assert.equal(classify(observation('https://cdn.test/c.mp4', { method: 'resource', mime: undefined }))?.status, 'observed');
  assert.equal(classify(observation('https://cdn.test/image.jpg', { method: 'resource', mime: undefined })), undefined);
});

test('repeated methods merge one source without merging unrelated videos or signed URLs', () => {
  let s = start();
  for (const o of [observation('https://cdn.test/a.mp4?key=1'), observation('https://cdn.test/a.mp4?key=1', { method: 'dom', observedAt: 1100 }), observation('https://cdn.test/a.mp4?key=2'), observation('https://cdn.test/b.mp4')]) s = ingest(s, o).state;
  assert.equal(Object.keys(s.tabs[1].media).length, 3);
  const a = Object.values(s.tabs[1].media).find(x => x.url.endsWith('key=1'))!;
  assert.deepEqual(a.methods, ['network', 'dom']);
  assert.equal(a.firstSeen, 1000);
  assert.equal(a.lastSeen, 1100);
});

test('a parsed parent groups only its explicitly known children', () => {
  let s = start();
  s = ingest(s, observation('https://cdn.test/child.m3u8', { mime: 'application/x-mpegurl' })).state;
  s = ingest(s, observation('https://cdn.test/unrelated.mp4')).state;
  const { state, probe } = ingest(s, observation('https://cdn.test/master.m3u8', { mime: 'application/x-mpegurl' }));
  assert.ok(probe);
  const info: ManifestInfo = { type: 'hls', variants: [{ id: '720', url: 'https://cdn.test/child.m3u8', height: 720 }], childUrls: ['https://cdn.test/child.m3u8'], segmentUrls: ['https://cdn.test/chunk.m4s'], live: false, protected: false };
  s = applyManifest(state, probe, info);
  assert.equal(Object.keys(s.tabs[1].media).length, 2);
  assert.ok(Object.values(s.tabs[1].media).some(x => x.url.endsWith('unrelated.mp4')));
  s = ingest(s, observation('https://cdn.test/child.m3u8', { mime: 'application/x-mpegurl' })).state;
  assert.equal(Object.keys(s.tabs[1].media).length, 2);
});

test('navigation fences old observations and pending parse results', () => {
  const { state, probe } = ingest(start(), observation('https://cdn.test/master.m3u8', { mime: 'application/x-mpegurl' }));
  assert.ok(probe);
  let s = navigate(state, 1, 'https://page.test/next', 2000, 'doc-b');
  s = ingest(s, observation('https://cdn.test/late.mp4')).state;
  s = applyManifest(s, probe, { type: 'hls', variants: [], childUrls: [], segmentUrls: [], protected: false, live: false });
  assert.equal(Object.keys(s.tabs[1].media).length, 0);
  assert.equal(s.tabs[1].epoch, 2);
});

test('failed probes retain the observed source and useful reason', () => {
  const { state, probe } = ingest(start(), observation('https://cdn.test/master.m3u8', { mime: 'application/x-mpegurl' }));
  assert.ok(probe);
  const s = probeFailed(state, probe, 'http-403');
  assert.equal(s.tabs[1].media[probe.itemId].status, 'unresolved');
  assert.equal(s.tabs[1].media[probe.itemId].reason, 'http-403');
});

test('subframe provenance merges under the correct tab and excludes a superseded document', () => {
  let s = start();
  s.tabs[1].documents['7'] = 'frame-new';
  s = ingest(s, observation('https://cdn.test/old.mp4', { frameId: 7, documentId: 'frame-old' })).state;
  s = ingest(s, observation('https://cdn.test/new.mp4', { frameId: 7, documentId: 'frame-new' })).state;
  assert.equal(Object.keys(s.tabs[1].media).length, 1);
  assert.deepEqual(Object.values(s.tabs[1].media)[0].frameIds, [7]);
});

test('DOM current sources need loaded metadata before direct confirmation', () => {
  const source = observation('https://cdn.test/arbitrary', { method: 'dom', mime: undefined, statusCode: undefined, role: 'current' });
  assert.equal(classify(source)?.status, 'observed');
  assert.equal(classify({ ...source, duration: 12 })?.status, 'confirmed');
  assert.equal(classify({ ...source, width: 640, height: 360 })?.status, 'confirmed');
  assert.equal(classify({ ...source, duration: 0, width: 0, height: 0 })?.status, 'observed');
  assert.equal(classify({ ...source, duration: Infinity })?.status, 'observed');
  assert.equal(classify({ ...source, role: 'alternative', duration: 12 })?.status, 'observed');
});

test('contradictory network responses retain the candidate with an unresolved reason', () => {
  const url = 'https://cdn.test/arbitrary';
  for (const more of [{ mime: 'text/html' }, { statusCode: 404 }]) {
    let s = ingest(start(), observation(url, { method: 'dom', mime: undefined, role: 'current', duration: 12 })).state;
    s = ingest(s, observation(url, more)).state;
    assert.equal(s.tabs[1].media[url].status, 'unresolved');
    assert.match(s.tabs[1].media[url].reason!, /network-(?:mime|http):/);
    s = ingest(s, observation(url, { method: 'dom', mime: undefined, role: 'current' })).state;
    assert.equal(s.tabs[1].media[url].status, 'unresolved');
    s = ingest(s, observation(url)).state;
    assert.equal(s.tabs[1].media[url].status, 'confirmed');
    assert.equal(s.tabs[1].media[url].reason, undefined);
  }
});

test('network manifest MIME upgrades an earlier extensionless DOM source and schedules validation', () => {
  const url = 'https://cdn.test/arbitrary';
  for (const [mime, kind] of [['application/vnd.apple.mpegurl', 'hls'], ['application/dash+xml', 'dash']] as const) {
    const initial = ingest(start(), observation(url, { method: 'dom', mime: undefined, role: 'current' }));
    const upgraded = ingest(initial.state, observation(url, { mime }));
    assert.equal(upgraded.state.tabs[1].media[url].type, kind);
    assert.equal(upgraded.state.tabs[1].media[url].status, 'observed');
    assert.equal(upgraded.probe?.kind, kind);
    assert.equal(upgraded.probe?.instance, upgraded.state.tabs[1].media[url].instance);
    assert.equal(ingest(upgraded.state, observation(url, { mime })).probe, undefined);
  }
  assert.equal(classify(observation('https://cdn.test/misleading.m3u8', { mime: 'application/dash+xml' }))?.kind, 'dash');
});

test('subframe replacement rejects every transition from the prior same-URL probe instance', () => {
  const url = 'https://cdn.test/master.m3u8';
  let s = bindDocument(start(), 1, 7, 'frame-old');
  const first = ingest(s, observation(url, { frameId: 7, documentId: 'frame-old', mime: 'application/x-mpegurl' }));
  assert.ok(first.probe);
  s = bindDocument(first.state, 1, 7, 'frame-new');
  const second = ingest(s, observation(url, { frameId: 7, documentId: 'frame-new', mime: 'application/x-mpegurl' }));
  assert.ok(second.probe);
  assert.equal(typeof first.probe.instance, 'number');
  assert.notEqual(first.probe.instance, second.probe.instance);
  const info: ManifestInfo = { type: 'hls', variants: [], childUrls: [], segmentUrls: [], protected: true, live: false };
  assert.strictEqual(applyManifest(second.state, first.probe, info), second.state);
  assert.strictEqual(probeFailed(second.state, first.probe, 'late-failure'), second.state);
  assert.strictEqual(probeStarted(second.state, first.probe), second.state);
  assert.equal(applyManifest(second.state, second.probe, info).tabs[1].media[url].status, 'unsupported');
});

test('late parent grouping preserves parsed child protection, metadata, variants and descendants', () => {
  const child = 'https://cdn.test/child.m3u8';
  const segment = 'https://cdn.test/full-segment.mp4';
  const descendant = 'https://cdn.test/audio.m3u8';
  const first = ingest(start(), observation(child, { mime: 'application/x-mpegurl', elementId: 'child' }));
  assert.ok(first.probe);
  let s = applyManifest(first.state, first.probe, { type: 'hls', variants: [{ id: 'audio', url: descendant, kind: 'audio' }], childUrls: [descendant], segmentUrls: [segment], protected: true, live: true, duration: 24 });
  const parent = ingest(s, observation('https://cdn.test/master.m3u8', { mime: 'application/x-mpegurl' }));
  assert.ok(parent.probe);
  s = applyManifest(parent.state, parent.probe, { type: 'hls', variants: [{ id: '720', url: child, height: 720 }], childUrls: [child], segmentUrls: [], protected: false, live: false });
  const item = s.tabs[1].media[parent.probe.itemId];
  assert.equal(item.status, 'unsupported');
  assert.equal(item.protected, true);
  assert.equal(item.reason, 'protected-manifest');
  assert.equal(item.duration, 24);
  assert.equal(item.live, true);
  assert.deepEqual(item.variants.map(v => v.id), ['720', 'audio']);
  assert.ok(item.childUrls.includes(descendant));
  assert.deepEqual(item.segmentUrls, [segment]);
  assert.deepEqual(item.elementIds, ['0:child']);
  s = ingest(s, observation(segment)).state;
  s = ingest(s, observation(descendant, { mime: 'application/x-mpegurl' })).state;
  assert.equal(Object.keys(s.tabs[1].media).length, 1);
});

test('grouped child observations attach live provenance that survives the original frame navigation', () => {
  const child = 'https://cdn.test/child.m3u8';
  const parent = ingest(start(), observation('https://cdn.test/master.m3u8', { mime: 'application/x-mpegurl' }));
  assert.ok(parent.probe);
  let s = applyManifest(parent.state, parent.probe, { type: 'hls', variants: [], childUrls: [child], segmentUrls: [], protected: false, live: false });
  s = bindDocument(s, 1, 7, 'frame-child');
  s = ingest(s, observation(child, { frameId: 7, documentId: 'frame-child', mime: undefined, method: 'dom', elementId: 'player', observedAt: 1200 })).state;
  s = bindDocument(s, 1, 0, 'doc-new');
  const item = s.tabs[1].media[parent.probe.itemId];
  assert.ok(item);
  assert.deepEqual(item.frameIds, [7]);
  assert.deepEqual(item.documentIds, ['frame-child']);
  assert.deepEqual(item.elementIds, ['7:player']);
  assert.deepEqual(item.methods, ['network', 'manifest', 'dom']);
  assert.equal(item.lastSeen, 1200);
});

test('frame state is bounded with diagnostics and removal frees its lifecycle state', () => {
  let s = start();
  for (let frameId = 1; frameId < 100; frameId++) s = bindDocument(s, 1, frameId, `frame-${frameId}`);
  s = bindDocument(s, 1, 100, 'overflow');
  assert.equal(Object.keys(s.tabs[1].documents).length, 100);
  assert.equal(s.tabs[1].documents[100], undefined);
  assert.equal(s.tabs[1].dropped, 1);
  assert.ok(s.tabs[1].errors.includes('document-limit'));
  s = ingest(s, observation('https://cdn.test/overflow.mp4', { frameId: 100, documentId: 'overflow' })).state;
  assert.equal(s.tabs[1].media['https://cdn.test/overflow.mp4'], undefined);
  s = ingest(s, observation('https://cdn.test/shared.mp4', { elementId: 'main' })).state;
  s = ingest(s, observation('https://cdn.test/shared.mp4', { frameId: 7, documentId: 'frame-7', elementId: 'nested' })).state;
  s = ingest(s, observation('https://cdn.test/frame.mp4', { frameId: 7, documentId: 'frame-7' })).state;
  const original = s;
  s = core.removeFrame(s, 1, 7);
  assert.equal(s.tabs[1].documents[7], undefined);
  assert.equal(s.tabs[1].media['https://cdn.test/frame.mp4'], undefined);
  assert.deepEqual(s.tabs[1].media['https://cdn.test/shared.mp4'].frameIds, [0]);
  assert.deepEqual(s.tabs[1].media['https://cdn.test/shared.mp4'].elementIds, ['0:main']);
  assert.equal(original.tabs[1].documents[7], 'frame-7');
  s = bindDocument(s, 1, 100, 'frame-new');
  assert.equal(s.tabs[1].documents[100], 'frame-new');
});

test('manifest variants in the immutable snapshot do not alias parser input', () => {
  const { state, probe } = ingest(start(), observation('https://cdn.test/master.m3u8', { mime: 'application/x-mpegurl' }));
  assert.ok(probe);
  const info: ManifestInfo = { type: 'hls', variants: [{ id: '720', height: 720 }], childUrls: [], segmentUrls: [], protected: false, live: false };
  const s = applyManifest(state, probe, info);
  info.variants[0].height = 1;
  assert.equal(s.tabs[1].media[probe.itemId].variants[0].height, 720);
  s.tabs[1].media[probe.itemId].variants[0].id = 'changed';
  assert.equal(info.variants[0].id, '720');
});

test('weaker DOM manifest claims cannot replace successful network media evidence', () => {
  const url = 'https://cdn.test/source';
  let s = ingest(start(), observation(url)).state;
  const weak = ingest(s, observation(url, { method: 'dom', mime: 'application/vnd.apple.mpegurl' }));
  s = weak.state;
  assert.equal(s.tabs[1].media[url].type, 'direct');
  assert.equal(s.tabs[1].media[url].status, 'confirmed');
  assert.equal(s.tabs[1].media[url].mime, 'video/mp4');
  assert.equal(weak.probe, undefined);
});

test('grouped segments retain provenance and failed child responses keep parent confirmation', () => {
  const child = 'https://cdn.test/child.m3u8';
  const segment = 'https://cdn.test/chunk.m4s';
  const parent = ingest(start(), observation('https://cdn.test/master.m3u8', { mime: 'application/x-mpegurl' }));
  assert.ok(parent.probe);
  let s = applyManifest(parent.state, parent.probe, { type: 'hls', variants: [], childUrls: [child], segmentUrls: [segment], protected: false, live: false });
  assert.equal(s.tabs[1].media[parent.probe.itemId].protected, false);
  assert.equal(s.tabs[1].media[parent.probe.itemId].live, false);
  s = bindDocument(s, 1, 7, 'segment-document');
  s = ingest(s, observation(segment, { frameId: 7, documentId: 'segment-document', mime: 'video/mp4' })).state;
  assert.deepEqual(s.tabs[1].media[parent.probe.itemId].frameIds, [0, 7]);
  s = ingest(s, observation(child, { mime: 'text/html' })).state;
  assert.equal(s.tabs[1].media[parent.probe.itemId].status, 'confirmed');
  assert.equal(s.tabs[1].media[parent.probe.itemId].reason, undefined);
  assert.ok(s.tabs[1].errors.some(reason => reason.includes(child) && reason.includes('network-mime:text/html')));
  assert.equal(Object.keys(s.tabs[1].media).length, 1);
});

test('candidate, provenance, relationship and variant caps report dropped evidence', () => {
  let s = start();
  for (let index = 0; index < 201; index++) s = ingest(s, observation(`https://cdn.test/${index}.mp4`)).state;
  assert.equal(Object.keys(s.tabs[1].media).length, 200);
  assert.equal(s.tabs[1].dropped, 1);
  assert.ok(s.tabs[1].errors.includes('item-limit'));
  s = start();
  for (let index = 0; index < 101; index++) s = ingest(s, observation('https://cdn.test/shared.mp4', { elementId: String(index) })).state;
  assert.equal(s.tabs[1].media['https://cdn.test/shared.mp4'].elementIds.length, 100);
  assert.equal(s.tabs[1].dropped, 1);
  assert.ok(s.tabs[1].errors.includes('provenance-limit'));
  const parent = ingest(start(), observation('https://cdn.test/master.m3u8', { mime: 'application/x-mpegurl' }));
  assert.ok(parent.probe);
  s = applyManifest(parent.state, parent.probe, { type: 'hls', variants: Array.from({ length: 21 }, (_, id) => ({ id: String(id) })), childUrls: [],
    segmentUrls: Array.from({ length: 10001 }, (_, id) => `https://cdn.test/${id}.m4s`), protected: false, live: false });
  assert.equal(s.tabs[1].media[parent.probe.itemId].variants.length, 20);
  assert.equal(s.tabs[1].media[parent.probe.itemId].segmentUrls.length, 10000);
  assert.equal(s.tabs[1].dropped, 2);
  assert.ok(s.tabs[1].errors.includes('variant-limit'));
  assert.ok(s.tabs[1].errors.includes('relationship-limit'));
});

test('shared manifest candidates fence old frame jobs when other live frames retain the URL', () => {
  const url = 'https://cdn.test/shared.m3u8';
  const info: ManifestInfo = { type: 'hls', variants: [], childUrls: [], segmentUrls: [], protected: true, live: false };
  for (const transition of ['replace', 'remove'] as const) {
    let s = bindDocument(start(), 1, 7, 'frame-old');
    const first = ingest(s, observation(url, { frameId: 7, documentId: 'frame-old', mime: 'application/x-mpegurl' }));
    assert.ok(first.probe);
    s = probeStarted(first.state, first.probe);
    s = ingest(s, observation(url, { mime: 'application/x-mpegurl' })).state;
    const before = s;
    s = transition === 'replace' ? bindDocument(s, 1, 7, 'frame-new') : core.removeFrame(s, 1, 7);
    if (transition === 'remove') s = bindDocument(s, 1, 7, 'frame-new');
    s = ingest(s, observation(url, { frameId: 7, documentId: 'frame-new', mime: 'application/x-mpegurl' })).state;
    assert.strictEqual(applyManifest(s, first.probe, info), s);
    assert.strictEqual(probeFailed(s, first.probe, 'late-failure'), s);
    assert.strictEqual(probeStarted(s, first.probe), s);
    assert.equal(s.tabs[1].media[url].status, 'observed');
    assert.notEqual(s.tabs[1].media[url].instance, first.probe.instance);
    assert.equal(before.tabs[1].media[url].instance, first.probe.instance);
    const current = { ...first.probe, instance: s.tabs[1].media[url].instance };
    assert.equal(applyManifest(s, current, info).tabs[1].media[url].status, 'unsupported');
  }
});

test('an explicitly linked image-suffixed child cannot demote its verified manifest parent', () => {
  const child = 'https://cdn.test/video.jpg';
  const parent = ingest(start(), observation('https://cdn.test/master.m3u8', { mime: 'application/x-mpegurl' }));
  assert.ok(parent.probe);
  let s = applyManifest(parent.state, parent.probe, { type: 'hls', variants: [{ id: '720', url: child, height: 720 }], childUrls: [child], segmentUrls: [], protected: false, live: false });
  s = ingest(s, observation(child, { mime: 'image/jpeg' })).state;
  const item = s.tabs[1].media[parent.probe.itemId];
  assert.equal(item.status, 'confirmed');
  assert.equal(item.reason, undefined);
  assert.deepEqual(item.variants, [{ id: '720', url: child, height: 720 }]);
  assert.ok(s.tabs[1].errors.some(reason => reason.includes(child) && reason.includes('network-mime:image/jpeg')));
  assert.equal(Object.keys(s.tabs[1].media).length, 1);
});

test('DASH groups observed and future template fragments while retaining unrelated direct media and exact signed queries', () => {
  const manifestUrl = 'https://cdn.test/asset/master.mpd';
  const firstFragment = 'https://cdn.test/asset/video-v1-00007.m4v?sig=a%2Fb&key=2';
  const futureFragment = 'https://cdn.test/asset/audio-a1-987654321.m4a?sig=a%2Fb';
  const unrelated = [
    'https://cdn.test/asset/movie.m4v', 'https://cdn.test/asset/song.m4a',
    'https://cdn.test/asset/video-v1-7.m4v?sig=a%2Fb&key=2',
    'https://cdn.test/asset/video-v2-00007.m4v?sig=a%2Fb&key=2',
    'https://cdn.test/asset/video-v1-00007.m4v?sig=other&key=2',
    'https://cdn.test/asset/video-v1-00007.m4v?key=2&sig=a%2Fb',
    'https://cdn.test/asset/audio-a1-123456789012345678901.m4a?sig=a%2Fb',
  ];
  let s = bindDocument(start(), 1, 7, 'fragment-document');
  s = ingest(s, observation(firstFragment, { frameId: 7, documentId: 'fragment-document', elementId: 'fragment', observedAt: 900 })).state;
  for (const url of unrelated) s = ingest(s, observation(url)).state;
  const parent = ingest(s, observation(manifestUrl, { mime: 'application/dash+xml' }));
  assert.ok(parent.probe);
  const info = parseDash('<MPD><Period><AdaptationSet contentType="video"><SegmentTemplate initialization="start-$RepresentationID$.m4v" media="video-$RepresentationID$-$Number%05d$.m4v?sig=a%2Fb&amp;key=2"/><Representation id="v1"/></AdaptationSet><AdaptationSet contentType="audio"><SegmentTemplate media="audio-$RepresentationID$-$Time$.m4a?sig=a%2Fb"/><Representation id="a1"/></AdaptationSet></Period></MPD>', manifestUrl);
  s = applyManifest(parent.state, parent.probe, info);
  assert.equal(s.tabs[1].media[firstFragment], undefined);
  assert.equal(Object.keys(s.tabs[1].media).length, unrelated.length + 1);
  for (const url of unrelated) assert.equal(s.tabs[1].media[url]?.type, 'direct', url);
  s = ingest(s, observation(futureFragment, { frameId: 7, documentId: 'fragment-document', mime: 'audio/mp4', observedAt: 1200 })).state;
  s = ingest(s, observation('https://cdn.test/asset/start-v1.m4v')).state;
  const item = s.tabs[1].media[manifestUrl];
  assert.equal(Object.keys(s.tabs[1].media).length, unrelated.length + 1);
  assert.deepEqual(item.frameIds, [0, 7]);
  assert.deepEqual(item.documentIds, ['doc-a', 'fragment-document']);
  assert.deepEqual(item.elementIds, ['7:fragment']);
  assert.equal(item.firstSeen, 900);
  assert.equal(item.lastSeen, 1200);
  assert.equal(item.type, 'dash');
  assert.equal(item.mime, 'application/dash+xml');
  assert.equal(item.status, 'confirmed');
  assert.equal(item.reason, undefined);
});

test('a late manifest parent retains child fragment patterns and protection without aliasing parser input', () => {
  const childUrl = 'https://cdn.test/child.mpd';
  const child = ingest(start(), observation(childUrl, { mime: 'application/dash+xml' }));
  assert.ok(child.probe);
  const childInfo = parseDash('<MPD><Period><AdaptationSet><ContentProtection/><SegmentTemplate media="video-$Time$.m4v?sig=one"/><Representation id="v"/></AdaptationSet></Period></MPD>', childUrl);
  let s = applyManifest(child.state, child.probe, childInfo);
  const parent = ingest(s, observation('https://cdn.test/master.m3u8', { mime: 'application/x-mpegurl' }));
  assert.ok(parent.probe);
  s = applyManifest(parent.state, parent.probe, { type: 'hls', variants: [], childUrls: [childUrl], segmentUrls: [], protected: false, live: false });
  s = ingest(s, observation('https://cdn.test/video-12345.m4v?sig=one', { method: 'resource', observedAt: 1500 })).state;
  assert.equal(Object.keys(s.tabs[1].media).length, 1);
  assert.equal(s.tabs[1].media[parent.probe.itemId].status, 'unsupported');
  assert.equal(s.tabs[1].media[parent.probe.itemId].reason, 'protected-manifest');
  assert.equal(s.tabs[1].media[parent.probe.itemId].lastSeen, 1500);
  const patterns = childInfo.segmentPatterns!;
  patterns[0].literals[0] = 'https://changed.test/';
  s = ingest(s, observation('https://cdn.test/video-12346.m4v?sig=one')).state;
  assert.equal(Object.keys(s.tabs[1].media).length, 1);
});

test('DASH template grouping preserves token identity and canonical decimal padding for existing and future rows', () => {
  const cases = [
    { template: 'video-$Number$-copy-$Number$.m4v', valid: ['video-7-copy-7.m4v', 'video-0-copy-0.m4v'], invalid: ['video-7-copy-8.m4v', 'video-0007-copy-0007.m4v'] },
    { template: 'audio-$Time$-copy-$Time$.m4a', valid: ['audio-7-copy-7.m4a', 'audio-0-copy-0.m4a'], invalid: ['audio-7-copy-8.m4a', 'audio-0007-copy-0007.m4a'] },
    { template: 'video-$Number%05d$.m4v', valid: ['video-00007.m4v', 'video-123456.m4v', 'video-00000.m4v'], invalid: ['video-000007.m4v', 'video-000000.m4v', 'video-0000123456.m4v'] },
    { template: 'audio-$Time%05d$.m4a', valid: ['audio-00007.m4a', 'audio-123456.m4a', 'audio-00000.m4a'], invalid: ['audio-000007.m4a', 'audio-000000.m4a', 'audio-0000123456.m4a'] },
    { template: 'video-$Number$-copy-$Number%05d$.m4v', valid: ['video-7-copy-00007.m4v', 'video-123456-copy-123456.m4v'], invalid: ['video-7-copy-00008.m4v', 'video-00007-copy-00007.m4v', 'video-7-copy-000007.m4v'] },
    { template: 'audio-$Time$-copy-$Time%05d$.m4a', valid: ['audio-7-copy-00007.m4a', 'audio-123456-copy-123456.m4a'], invalid: ['audio-7-copy-00008.m4a', 'audio-00007-copy-00007.m4a', 'audio-7-copy-000007.m4a'] },
    { template: 'video-$Number$-time-$Time$.m4v', valid: ['video-7-time-8.m4v', 'video-0-time-1.m4v'], invalid: ['video-07-time-8.m4v', 'video-7-time-08.m4v'] },
    { template: 'video-$Number$$Time$$Number$$Time$.m4v', valid: ['video-1212.m4v', 'video-123123.m4v', `video-${'1'.repeat(80)}.m4v`], invalid: ['video-1234.m4v', `video-${'1'.repeat(81)}.m4v`] },
  ];
  const base = 'https://cdn.test/identity/';
  for (const example of cases) for (const phase of ['existing', 'future']) {
    let s = start();
    if (phase === 'existing') for (const path of [...example.valid, ...example.invalid]) s = ingest(s, observation(base + path)).state;
    const parent = ingest(s, observation(base + 'master.mpd', { mime: 'application/dash+xml' }));
    assert.ok(parent.probe);
    const info = parseDash(`<MPD><Period><AdaptationSet><SegmentTemplate media="${example.template}"/><Representation id="v"/></AdaptationSet></Period></MPD>`, base + 'master.mpd');
    s = applyManifest(parent.state, parent.probe, info);
    if (phase === 'future') for (const path of [...example.valid, ...example.invalid]) s = ingest(s, observation(base + path)).state;
    for (const path of example.valid) assert.equal(s.tabs[1].media[base + path], undefined, `${phase}: ${example.template}: ${path}`);
    for (const path of example.invalid) {
      assert.equal(s.tabs[1].media[base + path]?.type, 'direct', `${phase}: ${example.template}: ${path}`);
      assert.equal(s.tabs[1].media[base + path]?.status, 'confirmed', `${phase}: ${example.template}: ${path}`);
    }
    assert.equal(Object.keys(s.tabs[1].media).length, example.invalid.length + 1, `${phase}: ${example.template}`);
  }
});

test('an HLS master keeps live status unknown until a parsed media child establishes live or VOD', () => {
  const parentUrl = 'https://cdn.test/master.m3u8';
  const childUrl = 'https://cdn.test/video.m3u8';
  const master = parseHls('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=100\nvideo.m3u8', parentUrl);
  const first = ingest(start(), observation(parentUrl, { mime: 'application/x-mpegurl' }));
  assert.ok(first.probe);
  assert.equal(applyManifest(first.state, first.probe, master).tabs[1].media[parentUrl].live, undefined);
  for (const live of [false, true]) {
    const child = ingest(start(), observation(childUrl, { mime: 'application/x-mpegurl' }));
    assert.ok(child.probe);
    const media = parseHls('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.ts' + (live ? '' : '\n#EXT-X-ENDLIST'), childUrl);
    const parsed = applyManifest(child.state, child.probe, media);
    const parent = ingest(parsed, observation(parentUrl, { mime: 'application/x-mpegurl' }));
    assert.ok(parent.probe);
    let s = applyManifest(parent.state, parent.probe, master);
    assert.equal(s.tabs[1].media[parentUrl].live, live);
    assert.equal(Object.keys(s.tabs[1].media).length, 1);
    s = applyManifest(s, parent.probe, master);
    assert.equal(s.tabs[1].media[parentUrl].live, live);
  }
});

test('byte-range adaptive chunks and YouTube videoplayback shard duplicates are deduplicated', () => {
  for (const chunkUrl of [
    'https://rr4---sn-a.googlevideo.com/videoplayback?id=abc&itag=137&mime=video%2Fmp4&range=0-262143&rn=1',
    'https://cdn.test/video.mp4?bytestart=0&byteend=65535',
    'https://rr1---sn-a.googlevideo.com/videoplayback?id=abc&itag=248&sq=14',
  ]) {
    assert.equal(classify(observation(chunkUrl)), undefined, chunkUrl);
  }
  let s = start();
  const shard1 = 'https://rr1---sn-a.googlevideo.com/videoplayback?id=abc&itag=18&mime=video%2Fmp4&rn=1';
  const shard2 = 'https://rr4---sn-a.googlevideo.com/videoplayback?id=abc&itag=18&mime=video%2Fmp4&rn=2';
  s = ingest(s, observation(shard1)).state;
  s = ingest(s, observation(shard2, { observedAt: 1200 })).state;
  assert.deepEqual(Object.keys(s.tabs[1].media), [shard1]);
  assert.ok(s.tabs[1].media[shard1].redirects?.includes(shard2));
});

test('superseded blobs on the same player element and detached transient splashes are pruned', () => {
  let s = start();
  const blob1 = 'blob:https://page.test/one';
  const blob2 = 'blob:https://page.test/two';
  s = ingest(s, observation(blob1, { method: 'dom', mime: undefined, statusCode: undefined, elementId: 'media-1', role: 'current', duration: 120 })).state;
  s = ingest(s, observation(blob2, { method: 'dom', mime: undefined, statusCode: undefined, elementId: 'media-1', role: 'current', duration: 3380 })).state;
  assert.deepEqual(Object.keys(s.tabs[1].media), [blob2]);

  const intro = 'https://page.test/videos/intro.mp4';
  const mainUrl = 'https://cdn.test/vd/abc/index-s1080p-v1-a1.m3u8?s=token1';
  s = ingest(s, observation(intro, { method: 'dom', elementId: 'media-intro', role: 'current', duration: 3.75 })).state;
  s = ingest(s, observation(intro, { bytes: 768402 })).state;
  s = core.pruneElements(s, 1, 0, 'doc-a', ['media-1']);
  assert.ok(s.tabs[1].media[intro], 'short video stays while no other confirmed remote video exists');
  const main = ingest(s, observation(mainUrl, { mime: 'application/vnd.apple.mpegurl' }));
  s = applyManifest(main.state, main.probe!, parseHls('#EXTM3U\n#EXTINF:2609.1,\nseg-1.m4s\n#EXT-X-ENDLIST', mainUrl));
  assert.equal(s.tabs[1].media[intro], undefined, 'detached short intro video is removed once main episode confirms');
  assert.ok(s.tabs[1].media[mainUrl]);
});

test('token-rotated HLS playlists, forwarded child queries, and standalone sibling renditions deduplicate', () => {
  let s = start();
  const hls1080a = 'https://cdn.test/vd/xyz/index-s1080p-v1-a1.m3u8?s=t1';
  const hls1080b = 'https://cdn.test/vd/xyz/index-s1080p-v1-a1.m3u8?s=t2';
  const hls720 = 'https://cdn.test/vd/xyz/index-s720p-v1-a1.m3u8?s=t2';
  const body1080 = '#EXTM3U\n#EXTINF:10,\nhttps://seg.test/1080-1.m4s\n#EXTINF:10,\nhttps://seg.test/1080-2.m4s\n#EXT-X-ENDLIST';
  const body720 = '#EXTM3U\n#EXTINF:10,\nhttps://seg.test/720-1.m4s\n#EXTINF:10,\nhttps://seg.test/720-2.m4s\n#EXT-X-ENDLIST';
  const r1 = ingest(s, observation(hls1080a, { mime: 'application/vnd.apple.mpegurl' }));
  s = applyManifest(r1.state, r1.probe!, parseHls(body1080, hls1080a));
  const r2 = ingest(s, observation(hls1080b, { mime: 'application/vnd.apple.mpegurl', observedAt: 1500 }));
  s = applyManifest(r2.state, r2.probe!, parseHls(body1080, hls1080b));
  assert.deepEqual(Object.keys(s.tabs[1].media), [hls1080b], 'rotated token replaces older duplicate');
  const r3 = ingest(s, observation(hls720, { mime: 'application/vnd.apple.mpegurl', observedAt: 2000 }));
  s = applyManifest(r3.state, r3.probe!, parseHls(body720, hls720));
  assert.deepEqual(Object.keys(s.tabs[1].media), [hls1080b], 'sibling standalone renditions group into one HLS item');
  assert.deepEqual(s.tabs[1].media[hls1080b].variants.map(v => v.height).sort((a, b) => (b ?? 0) - (a ?? 0)), [1080, 720]);

  // Master with query-less child owns child request with forwarded query token.
  let m = start();
  const masterUrl = 'https://cdn.test/stream/master.m3u8?token=abc';
  const masterObs = ingest(m, observation(masterUrl, { mime: 'application/vnd.apple.mpegurl' }));
  m = applyManifest(masterObs.state, masterObs.probe!, parseHls('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1280x720\n720p.m3u8', masterUrl));
  m = ingest(m, observation('https://cdn.test/stream/720p.m3u8?token=abc', { mime: 'application/vnd.apple.mpegurl' })).state;
  assert.deepEqual(Object.keys(m.tabs[1].media), [masterUrl]);

  // WebVTT-only HLS playlist is marked previewOnly/unsupported so it never lists as a video.
  const subUrl = 'https://cdn.test/stream/subs.m3u8';
  const subObs = ingest(start(), observation(subUrl, { mime: 'application/vnd.apple.mpegurl' }));
  const subState = applyManifest(subObs.state, subObs.probe!, parseHls('#EXTM3U\n#EXTINF:6,\npart1.vtt\n#EXT-X-ENDLIST', subUrl));
  assert.equal(subState.tabs[1].media[subUrl].status, 'unsupported');
});
