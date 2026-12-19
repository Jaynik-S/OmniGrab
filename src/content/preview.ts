import { normalizeUrl } from '../core/identity.ts';

// Keep the collector's element IDs without retaining removed players or walking
// the page again for each thumbnail. This map is local to the originating frame.
const players = new Map<string, WeakRef<HTMLVideoElement>>();
export function rememberVideo(id: string, video: HTMLVideoElement): void {
  players.delete(id);
  players.set(id, new WeakRef(video));
  if (players.size > 400) players.delete(players.keys().next().value!);
}

export interface PreviewRequest {
  type: 'video-preview';
  elementId: string;
  elementIds?: string[];
  urls: string[];
  allowPageThumbnail?: boolean;
}

export type PreviewCapture = string | { posterUrl: string };

function resolveHttpUrl(raw: string | null | undefined): string | undefined {
  if (!raw?.trim() || raw.length > 16_384) return;
  try {
    return normalizeUrl(new URL(raw.trim(), document.baseURI || location.href).href);
  } catch { return; }
}

function matches(video: HTMLVideoElement, urls: string[]): boolean {
  if (!video.isConnected) return false;
  const direct = video.currentSrc || video.src;
  if (direct && urls.includes(normalizeUrl(direct) ?? direct)) return true;
  if (!direct) {
    for (const source of video.querySelectorAll('source[src]')) {
      const resolved = resolveHttpUrl(source.getAttribute('src'));
      if (resolved && urls.includes(resolved)) return true;
    }
  }
  return false;
}

function isNearBlack(context: CanvasRenderingContext2D, width: number, height: number): boolean {
  const data = context.getImageData(0, 0, width, height).data;
  for (let y = 12; y < height; y += 24) {
    for (let x = 16; x < width; x += 24) {
      const i = (y * width + x) * 4;
      if (data[i] > 10 || data[i + 1] > 10 || data[i + 2] > 10) return false;
    }
  }
  return true;
}

// Export only a small center crop. Canvas security errors (e.g. cross-origin
// video without CORS) fall back to poster/page thumbnails or local artwork.
function crop(source: HTMLVideoElement | HTMLImageElement, width: number, height: number, checkBlack = false): { data: string; blank: boolean } | undefined {
  if (!width || !height) return;
  const canvas = document.createElement('canvas');
  canvas.width = 192;
  canvas.height = 144;
  const context = canvas.getContext('2d', { alpha: false, willReadFrequently: checkBlack });
  if (!context) return;
  const scale = Math.max(canvas.width / width, canvas.height / height);
  const w = width * scale, h = height * scale;
  context.drawImage(source, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
  const blank = checkBlack ? isNearBlack(context, canvas.width, canvas.height) : false;
  return { data: canvas.toDataURL('image/jpeg', 0.9), blank };
}

function jsonLdThumbnail(): string | undefined {
  let scripts = 0;
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    if (scripts++ >= 8) break;
    const text = script.firstChild?.nodeValue;
    if (!text || text.length > 128 * 1024) continue;
    const queue: unknown[] = [];
    try { queue.push(JSON.parse(text)); } catch { continue; }
    for (let index = 0; index < queue.length && index < 256; index++) {
      const node = queue[index];
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) { queue.push(...node.slice(0, 256 - queue.length)); continue; }
      const record = node as Record<string, unknown>;
      const type = record['@type'];
      if ([type].flat().some(name => typeof name === 'string' && /^(?:https?:\/\/schema\.org\/)?VideoObject$/i.test(name))) {
        const thumb = record.thumbnailUrl;
        const candidates = Array.isArray(thumb) ? thumb : [thumb];
        for (const candidate of candidates) {
          const raw = typeof candidate === 'string' ? candidate : (candidate as Record<string, unknown> | null)?.url;
          const resolved = typeof raw === 'string' ? resolveHttpUrl(raw) : undefined;
          if (resolved) return resolved;
        }
      }
      for (const key of ['@graph', 'mainEntity', 'video', 'itemListElement', 'item']) {
        if (queue.length < 256 && record[key]) queue.push(record[key]);
      }
    }
  }
}

export function pageThumbnailUrl(): string | undefined {
  const overlay = document.querySelector<HTMLElement>('.ytp-cued-thumbnail-overlay-image');
  const bg = overlay?.style.backgroundImage;
  const bgMatch = bg && /url\(["']?([^"')]+)["']?\)/i.exec(bg);
  if (bgMatch) {
    const resolved = resolveHttpUrl(bgMatch[1]);
    if (resolved) return resolved;
  }
  const fromJsonLd = jsonLdThumbnail();
  if (fromJsonLd) return fromJsonLd;
  for (const selector of [
    'meta[property="og:image:secure_url"]',
    'meta[property="og:image"]',
    'meta[name="twitter:image"]',
    'meta[name="twitter:image:src"]',
  ]) {
    const content = document.querySelector(selector)?.getAttribute('content');
    const resolved = resolveHttpUrl(content);
    if (resolved) return resolved;
  }
}

function findPlayer(request: PreviewRequest): HTMLVideoElement | undefined {
  const ids = [...new Set([...(request.elementIds ?? []), ...(request.elementId ? [request.elementId] : [])])];
  for (const id of ids) {
    const video = players.get(id)?.deref();
    if (video && matches(video, request.urls)) return video;
  }
}

export async function capturePreview(request: PreviewRequest): Promise<PreviewCapture | undefined> {
  const video = findPlayer(request);
  let fallbackPoster: string | undefined;
  if (video) {
    const poster = resolveHttpUrl(video.getAttribute('poster') || video.poster);
    if (poster) {
      fallbackPoster = poster;
      const image = new Image();
      image.crossOrigin = 'anonymous';
      const timer = setTimeout(() => image.removeAttribute('src'), 2500);
      try {
        image.src = poster;
        await image.decode();
        if (!matches(video, request.urls)) return;
        const cropped = crop(image, image.naturalWidth, image.naturalHeight);
        if (cropped) return cropped.data;
      } catch { /* Cross-origin posters without CORS fall back to extension-side fetch or live frame. */ }
      finally { clearTimeout(timer); }
    }
    if (matches(video, request.urls) && !video.mediaKeys && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
      try {
        const checkBlank = video.currentTime < 0.25 && (!!fallbackPoster || !!request.allowPageThumbnail);
        const cropped = crop(video, video.videoWidth, video.videoHeight, checkBlank);
        if (cropped && !cropped.blank) return cropped.data;
        if (cropped && cropped.blank) {
          const alt = fallbackPoster ?? (request.allowPageThumbnail ? pageThumbnailUrl() : undefined);
          return alt ? { posterUrl: alt } : cropped.data;
        }
      } catch { /* Cross-origin video without CORS falls back to poster/page thumbnail. */ }
    }
    if (fallbackPoster) return { posterUrl: fallbackPoster };
  }
  if (request.allowPageThumbnail) {
    const pageThumb = pageThumbnailUrl();
    if (pageThumb) return { posterUrl: pageThumb };
  }
}
