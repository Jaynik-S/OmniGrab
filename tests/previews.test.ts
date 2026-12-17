import assert from 'node:assert/strict';
import test from 'node:test';
import type { MediaItem, TabState } from '../src/core/model.ts';
import { previewTarget } from '../src/popup/previews.ts';
import { illustrate } from '../src/popup/dusk.ts';

function fixture() {
  const url = 'https://example.test/movie.m3u8';
  const item: MediaItem = { id: url, url, type: 'hls', duration: 120, methods: ['network'], status: 'confirmed',
    frameIds: [3], documentIds: ['current'], elementIds: ['3:media-2'], firstSeen: 1, lastSeen: 2,
    variants: [], childUrls: [], segmentUrls: [] };
  const tab: TabState = { id: 4, epoch: 3, documents: {3: 'current'}, media: {[url]: item}, url: 'https://example.test',
    updatedAt: 2, dropped: 0, errors: [] };
  return { tab, item };
}

test('previews follow the player document and never use protected or replaced sources', () => {
  const { tab, item } = fixture();
  const target = previewTarget(tab, item, true)!;
  assert.equal(target.documentId, 'current');
  assert.equal(target.request.elementId, 'media-2');
  assert.deepEqual(target.request.urls, [item.url]);
  item.lastSeen++;
  assert.equal(previewTarget(tab, item, true)?.key, target.key);
  item.poster = 'https://example.test/cover.jpg';
  assert.notEqual(previewTarget(tab, item, true)?.key, target.key);
  assert.equal(previewTarget(tab, { ...item, protected: true }, true), undefined);
  tab.documents[3] = 'next';
  assert.equal(previewTarget(tab, item, true), undefined);
});

test('blob previews need one matching player and one stream in the same document', () => {
  const { tab, item } = fixture();
  item.elementIds = [];
  const url = 'blob:https://example.test/video';
  const player: MediaItem = { ...item, id: url, url, type: 'blob', elementIds: ['3:media-1'] };
  tab.media[url] = player;
  assert.deepEqual(previewTarget(tab, item, true)?.request.urls, [url]);
  assert.equal(previewTarget(tab, item, false), undefined);
  assert.equal(previewTarget(tab, { ...item, duration: 23 }, true), undefined);
  assert.equal(previewTarget(tab, { ...item, type: 'direct' }, true), undefined);
  tab.media.second = { ...player, id: 'second' };
  assert.equal(previewTarget(tab, item, true), undefined);
});

test('Dusk preserves light and dark edges and applies repeatable grain', () => {
  const pixels = new Uint8ClampedArray([0,0,0,255, 0,0,0,255, 255,255,255,255, 255,255,255,255]);
  const repeat = pixels.slice();
  illustrate(pixels, 4);
  illustrate(repeat, 4);
  assert.deepEqual(pixels, repeat);
  assert.ok(pixels[1] > pixels[0] && pixels[1] < 60);
  assert.ok(pixels[8] > 230 && pixels[8] > pixels[10]);
  assert.ok(pixels[4] < pixels[0]);
  assert.equal(pixels[7], 255);
});
