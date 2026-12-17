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
  urls: string[];
}

function matches(video: HTMLVideoElement, urls: string[]): boolean {
  const url = video.currentSrc || video.src;
  return video.isConnected && !!url && urls.includes(normalizeUrl(url) ?? url);
}

// Export only a small center crop. Canvas security errors (e.g. cross-origin
// video without CORS) leave the popup's local artwork in place.
function crop(source: HTMLVideoElement | HTMLImageElement, width: number, height: number): string | undefined {
  if (!width || !height) return;
  const canvas = document.createElement('canvas');
  canvas.width = 192;
  canvas.height = 144;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) return;
  const scale = Math.max(canvas.width / width, canvas.height / height);
  const w = width * scale, h = height * scale;
  context.drawImage(source, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
  return canvas.toDataURL('image/jpeg', 0.9);
}

export async function capturePreview(request: PreviewRequest): Promise<string | undefined> {
  const video = players.get(request.elementId)?.deref();
  if (!video || !matches(video, request.urls) || video.mediaKeys) return;
  // Load only the player's own poster under the page's image/CORS rules.
  // Never fetch a URL supplied by a message with extension privileges.
  const poster = video.poster;
  if (normalizeUrl(poster)) {
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.referrerPolicy = 'no-referrer';
    const timer = setTimeout(() => image.removeAttribute('src'), 1200);
    try {
      image.src = poster;
      await image.decode();
      if (!matches(video, request.urls) || video.poster !== poster) return;
      const data = crop(image, image.naturalWidth, image.naturalHeight);
      if (data) return data;
    } catch { /* Try the current decoded frame without playing or seeking. */ }
    finally { clearTimeout(timer); }
  }
  if (!matches(video, request.urls) || video.mediaKeys || video.readyState < 2) return;
  return crop(video, video.videoWidth, video.videoHeight);
}
