import { normalizeUrl } from '../core/identity.ts';
import type { MediaItem, TabState } from '../core/model.ts';
import type { PreviewCapture, PreviewRequest } from '../content/preview.ts';
import { stylize, stylizeCanvas } from './dusk.ts';

function matchingBlobs(tab: TabState, item: MediaItem): MediaItem[] {
  const blobs = Object.values(tab.media).filter(m =>
    m.type === 'blob' && !m.audioElement && m.elementIds.length > 0 &&
    m.documentIds.some(id => item.documentIds.includes(id)));
  if (item.duration !== undefined) {
    return blobs.filter(blob => blob.duration !== undefined && Math.abs(blob.duration - item.duration!) <= 2);
  }
  return blobs;
}

export function previewTarget(tab: TabState, item: MediaItem, singleVideo: boolean) {
  if (item.protected) return;
  const liveDocs = new Set(Object.values(tab.documents));
  if (item.documentIds.length && !item.documentIds.some(id => liveDocs.has(id))) return;
  let player = item;
  // MSE players expose a blob instead of their playlist. Match an unambiguous
  // blob player in the same document by duration, or sole player for live/unprobed streams.
  if (!item.elementIds.length && item.type !== 'direct') {
    const blobs = matchingBlobs(tab, item);
    if (item.duration !== undefined) {
      if (blobs.length === 1) {
        const blob = blobs[0];
        // Avoid borrowing one blob player for two different unlinked streams of identical duration.
        const rivals = Object.values(tab.media).filter(other =>
          other.id !== item.id && other.status === 'confirmed' && other.type !== 'direct' &&
          !other.elementIds.length && other.duration !== undefined &&
          Math.abs(other.duration - blob.duration!) <= 2 &&
          other.documentIds.some(id => blob.documentIds.includes(id)));
        if (singleVideo || rivals.length === 0) player = blob;
      }
    } else if (singleVideo && blobs.length === 1) {
      player = blobs[0];
    }
  }

  const byDoc = new Map<string, string[]>();
  for (const id of [...player.elementIds].reverse()) {
    const sep = id.indexOf(':');
    if (sep <= 0) continue;
    const frame = id.slice(0, sep);
    const elementId = id.slice(sep + 1);
    const documentId = tab.documents[frame];
    if (!elementId || !documentId || !player.documentIds.includes(documentId) || !item.documentIds.includes(documentId)) continue;
    const list = byDoc.get(documentId) ?? [];
    if (!list.includes(elementId)) list.push(elementId);
    byDoc.set(documentId, list);
  }

  const posterUrl = normalizeUrl(player.poster ?? '') ?? normalizeUrl(item.poster ?? '');
  for (const [documentId, elementIds] of byDoc) {
    const request: PreviewRequest = {
      type: 'video-preview',
      elementId: elementIds[0],
      ...(elementIds.length > 1 ? { elementIds } : {}),
      urls: [player.url, ...(player.redirects ?? []), ...player.childUrls.slice(0, 24)],
      ...(singleVideo ? { allowPageThumbnail: true } : {}),
    };
    const key = JSON.stringify([tab.id, tab.epoch, documentId, item.id, item.instance, player.poster, player.width, player.duration !== undefined, request]);
    return { key, documentId, request, posterUrl };
  }

  // Fallback for single confirmed remote video without a matched DOM <video> element:
  // allow frame-0 page metadata (og:image / VideoObject.thumbnailUrl) or known item.poster.
  const topDoc = tab.documents['0'];
  const allowTop = singleVideo && !!topDoc && (item.documentIds.includes(topDoc) || !item.documentIds.length);
  if (allowTop) {
    const request: PreviewRequest = {
      type: 'video-preview',
      elementId: '',
      urls: [item.url, ...(item.redirects ?? [])],
      allowPageThumbnail: true,
    };
    const key = JSON.stringify([tab.id, tab.epoch, topDoc, item.id, item.instance, item.poster, 'page-thumb']);
    return { key, documentId: topDoc, request, posterUrl };
  }
  if (posterUrl) {
    const key = JSON.stringify([tab.id, tab.epoch, item.id, item.instance, posterUrl, 'poster-only']);
    return { key, documentId: '', request: { type: 'video-preview' as const, elementId: '', urls: [] }, posterUrl };
  }
}

// Popup-lifetime cache of successfully loaded previews plus brief backoff for transient misses.
const cache = new Map<string, Promise<string | undefined>>();
const failedAt = new Map<string, number>();
let observer: IntersectionObserver | undefined;

export function clearPreviews(): void {
  observer?.disconnect();
  cache.clear();
  failedAt.clear();
}

function cropBitmap(source: CanvasImageSource, width: number, height: number): string | undefined {
  if (!width || !height) return;
  const canvas = document.createElement('canvas');
  canvas.width = 192;
  canvas.height = 144;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) return;
  const scale = Math.max(canvas.width / width, canvas.height / height);
  const w = width * scale, h = height * scale;
  context.drawImage(source, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
  try {
    stylizeCanvas(context, canvas.width, canvas.height);
  } catch { /* Fall back to unstylized JPEG if readback or stylize fails. */ }
  return canvas.toDataURL('image/jpeg', 0.85);
}

async function fetchPoster(rawUrl: string): Promise<string | undefined> {
  const url = normalizeUrl(rawUrl);
  if (!url) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch(url, { credentials: 'omit', signal: controller.signal });
    if (!response.ok) return;
    const ct = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
    if (!ct.startsWith('image/') || ct === 'image/svg+xml') return;
    const cl = Number(response.headers.get('content-length') ?? 0);
    if (cl > 5_000_000) return;
    const blob = await response.blob();
    if (!blob.size || blob.size > 5_000_000) return;
    if (typeof createImageBitmap === 'function') {
      const bitmap = await createImageBitmap(blob);
      try {
        return cropBitmap(bitmap, bitmap.width, bitmap.height);
      } finally { bitmap.close(); }
    }
    const objectUrl = URL.createObjectURL(blob);
    try {
      const image = new Image();
      image.src = objectUrl;
      await image.decode();
      return cropBitmap(image, image.naturalWidth, image.naturalHeight);
    } finally { URL.revokeObjectURL(objectUrl); }
  } catch { /* Unavailable poster falls back to local artwork. */ }
  finally { clearTimeout(timer); }
}

const jpegDataUrl = /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/;

async function load(tabId: number, target: NonNullable<ReturnType<typeof previewTarget>>): Promise<string | undefined> {
  let posterUrl = target.posterUrl;
  if (target.documentId) {
    try {
      const reply = await chrome.tabs.sendMessage(tabId, target.request, { documentId: target.documentId }) as PreviewCapture | null | undefined;
      if (typeof reply === 'string' && reply.length <= 100_000 && jpegDataUrl.test(reply)) {
        return await stylize(reply).catch(() => reply);
      }
      if (reply && typeof reply === 'object' && typeof reply.posterUrl === 'string') {
        posterUrl = reply.posterUrl;
      }
    } catch { /* A navigated or inaccessible frame falls back to posterUrl or mascot. */ }
  }
  if (posterUrl) return await fetchPoster(posterUrl);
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
      const existing = cache.get(target.key);
      if (existing) { paint(tile, existing); continue; }
      const lastFail = failedAt.get(target.key);
      if (lastFail !== undefined && Date.now() - lastFail < 600) continue;
      const pending = load(tab.id, target).then(url => {
        if (!url) {
          if (cache.get(target.key) === pending) cache.delete(target.key);
          failedAt.set(target.key, Date.now());
          if (failedAt.size > 64) failedAt.delete(failedAt.keys().next().value!);
        } else {
          failedAt.delete(target.key);
        }
        return url;
      });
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
