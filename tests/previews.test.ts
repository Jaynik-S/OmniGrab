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

test('blob previews match an unambiguous player in the same document and reject conflicts', () => {
  const { tab, item } = fixture();
  item.elementIds = [];
  const url = 'blob:https://example.test/video';
  const player: MediaItem = { ...item, id: url, url, type: 'blob', elementIds: ['3:media-1'] };
  tab.media[url] = player;
  assert.deepEqual(previewTarget(tab, item, true)?.request.urls, [url]);
  // An unrelated second video (singleVideo=false) still allows unique duration-matched blob preview.
  assert.deepEqual(previewTarget(tab, item, false)?.request.urls, [url]);
  // A rival unlinked stream with matching duration is ambiguous and must not borrow the blob.
  tab.media['https://example.test/rival.m3u8'] = { ...item, id: 'https://example.test/rival.m3u8', url: 'https://example.test/rival.m3u8' };
  assert.equal(previewTarget(tab, item, false), undefined);
  delete tab.media['https://example.test/rival.m3u8'];
  assert.equal(previewTarget(tab, { ...item, duration: 23 }, true), undefined);
  assert.equal(previewTarget(tab, { ...item, type: 'direct' }, true), undefined);
  tab.media.second = { ...player, id: 'second' };
  assert.equal(previewTarget(tab, item, true), undefined);
});

test('previews fall back to top-frame page thumbnails for a single unlinked video and newest element first', () => {
  const { tab, item } = fixture();
  item.elementIds = ['3:media-1', '3:media-2'];
  const multi = previewTarget(tab, item, false)!;
  assert.equal(multi.request.elementId, 'media-2');
  assert.deepEqual(multi.request.elementIds, ['media-2', 'media-1']);

  tab.documents['0'] = 'top-doc';
  const unlinked: MediaItem = { ...item, id: 'https://example.test/live.m3u8', url: 'https://example.test/live.m3u8',
    duration: undefined, elementIds: [], documentIds: ['top-doc'], frameIds: [0] };
  tab.media[unlinked.id] = unlinked;
  const fallback = previewTarget(tab, unlinked, true)!;
  assert.equal(fallback.documentId, 'top-doc');
  assert.equal(fallback.request.allowPageThumbnail, true);
  assert.equal(previewTarget(tab, unlinked, false), undefined);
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

test('Dusk darkens 2D horizontal and vertical edges, preserves hue and alpha, and handles 192x144 tiles', () => {
  // 3x3 grid: dark background with a bright pixel at (2, 1) and (1, 2)
  // (0, 0) has no bright cardinal neighbors; (1, 1) has bright neighbors right and below.
  const grid = new Uint8ClampedArray(3 * 3 * 4);
  for (let i = 0; i < 9; i++) {
    grid[i * 4] = 20;
    grid[i * 4 + 1] = 20;
    grid[i * 4 + 2] = 20;
    grid[i * 4 + 3] = 100 + i * 10;
  }
  // Horizontal bright neighbor at (2, 1) -> index 5
  grid[5 * 4] = 250; grid[5 * 4 + 1] = 250; grid[5 * 4 + 2] = 250;
  // Vertical bright neighbor at (1, 2) -> index 7
  grid[7 * 4] = 250; grid[7 * 4 + 1] = 250; grid[7 * 4 + 2] = 250;
  // Also test vertical-only edge at (2, 0) -> index 2 (above bright pixel at (2, 1))
  illustrate(grid, 3);
  // (1, 1) (index 4) and (2, 0) (index 2) are darkened relative to interior dark pixel (0, 0) (index 0)
  assert.ok(grid[4 * 4] < grid[0]);
  assert.ok(grid[2 * 4] < grid[0]);
  // Alpha channel is untouched for every pixel
  for (let i = 0; i < 9; i++) {
    assert.equal(grid[i * 4 + 3], 100 + i * 10);
  }

  // Hue preservation on saturated red, green, and blue pixels
  const hues = new Uint8ClampedArray([
    220, 40, 40, 200,
    40, 200, 40, 128,
    40, 60, 220, 0,
  ]);
  illustrate(hues, 3);
  assert.ok(hues[0] > hues[1] && hues[0] > hues[2]);
  assert.ok(hues[5] > hues[4] && hues[5] > hues[6]);
  assert.ok(hues[10] > hues[8] && hues[10] > hues[9]);
  assert.equal(hues[3], 200);
  assert.equal(hues[7], 128);
  assert.equal(hues[11], 0);

  // Edge cases: non-positive width or short buffer should return safely without throwing
  const tiny = new Uint8ClampedArray([10, 20, 30, 40]);
  illustrate(tiny, 0);
  illustrate(tiny, -4);
  assert.deepEqual(tiny, new Uint8ClampedArray([10, 20, 30, 40]));
  illustrate(new Uint8ClampedArray(2), 1);

  // Full 192x144 tile completes cleanly without mutating alpha
  const tile = new Uint8ClampedArray(192 * 144 * 4);
  for (let i = 0; i < 192 * 144; i++) {
    tile[i * 4] = (i * 13) & 255;
    tile[i * 4 + 1] = (i * 29) & 255;
    tile[i * 4 + 2] = (i * 53) & 255;
    tile[i * 4 + 3] = (i * 7) & 255;
  }
  illustrate(tile, 192);
  for (let i = 0; i < 192 * 144; i++) {
    assert.equal(tile[i * 4 + 3], (i * 7) & 255);
  }
});
