import type { MediaItem, TabState } from '../core/model.ts';
import type { PreviewRequest } from '../content/preview.ts';
import { stylize } from './dusk.ts';

export function previewTarget(tab: TabState, item: MediaItem, singleVideo: boolean) {
  if (item.protected) return;
  let player = item;
  // MSE players expose a blob instead of their playlist. Require a single
  // stream and a single player in the same document with matching durations.
  if (!item.elementIds.length && item.type !== 'direct' && singleVideo && item.duration) {
    const blobs = Object.values(tab.media).filter(m => m.type === 'blob' && !m.audioElement &&
      m.documentIds.some(id => item.documentIds.includes(id)));
    if (blobs.length !== 1 || !blobs[0].duration || Math.abs(blobs[0].duration - item.duration) > 1) return;
    player = blobs[0];
  }
  for (const id of player.elementIds) {
    const [frame, elementId] = id.split(':');
    const documentId = tab.documents[frame];
    if (!elementId || !documentId || !player.documentIds.includes(documentId) || !item.documentIds.includes(documentId)) continue;
    const request: PreviewRequest = { type: 'video-preview', elementId,
      urls: [player.url, ...(player.redirects ?? []), ...player.childUrls.slice(0, 12)] };
    const key = JSON.stringify([tab.id, tab.epoch, documentId, item.id, item.instance, player.poster, player.width, player.duration !== undefined, request]);
    return { key, documentId, request };
  }
}

// Popup-lifetime only. Reuse both in-flight and finished work across storage
// updates, including negative results until the player changes or a rescan.
const cache = new Map<string, Promise<string | undefined>>();
let observer: IntersectionObserver | undefined;

export function clearPreviews(): void {
  observer?.disconnect();
  cache.clear();
}

async function load(tabId: number, target: NonNullable<ReturnType<typeof previewTarget>>) {
  try {
    const data: unknown = await chrome.tabs.sendMessage(tabId, target.request, { documentId: target.documentId });
    if (typeof data !== 'string' || data.length > 100_000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(data)) return;
    return await stylize(data).catch(() => data);
  } catch { /* A navigated or inaccessible frame simply retains its mascot. */ }
}

export function renderPreviews(root: HTMLElement, tab: TabState | undefined, singleVideo: boolean): void {
  observer?.disconnect();
  if (!tab || typeof IntersectionObserver === 'undefined') return;
  const targets = new Map<Element, NonNullable<ReturnType<typeof previewTarget>>>();
  const paint = (tile: HTMLElement, pending: Promise<string | undefined>) => {
    void pending.then(url => {
      if (url && tile.isConnected) tile.style.background = `center / cover url("${url}")`;
    });
  };
  observer = new IntersectionObserver((entries, current) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const tile = entry.target as HTMLElement;
      current.unobserve(tile);
      const target = targets.get(tile);
      if (!target || !tile.isConnected) continue;
      const pending = load(tab.id, target);
      cache.set(target.key, pending);
      if (cache.size > 32) cache.delete(cache.keys().next().value!);
      paint(tile, pending);
    }
  });
  for (const tile of root.querySelectorAll<HTMLElement>('.preview')) {
    const id = tile.closest<HTMLElement>('.media')?.dataset.sourceKey;
    const item = id && tab.media[id];
    const target = item && previewTarget(tab, item, singleVideo);
    if (!target) continue;
    // Paint previously loaded tiles before the next frame to avoid a flash
    // of fallback artwork on every download progress update.
    const pending = cache.get(target.key);
    if (pending) paint(tile, pending);
    else {
      targets.set(tile, target);
      observer.observe(tile);
    }
  }
}
