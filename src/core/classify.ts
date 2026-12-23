import type { DetectionStatus, MediaItem, MediaKind, Observation } from './model.ts';
import type { DownloadOutput } from '../downloads/model.ts';
import { normalizeUrl } from './identity.ts';

export interface Classification { kind: MediaKind; status: DetectionStatus; probe: boolean; reason?: string }
const hlsMime = /^(?:application|audio|video)\/(?:vnd\.apple\.|x-)?mpegurl$/;
const dashMime = /^(?:application|video)\/(?:dash\+xml|(?:vnd\.mpeg\.)?dash\.mpd|x-dash\+xml)$/;
const directFile = /\.(?:mp4|webm|mkv|mov|m4v|ogv|ogg|mp3|m4a|aac|wav|flac|opus|oga|avi|flv|3gpp?|3g2|mpe?g|wmv|asf|weba)$/i;
const part = /(?:^|\/)(?:init(?:ialization)?(?:[._-][^/]*)?|(?:seg(?:ment)?|chunk|frag(?:ment)?|part)(?:[-_]stream\d+)?[-_]?\d+)\.(?:mp4|webm|m4a|aac)$/i;
const fragment = /\.(?:m4s|ts|m2ts|cmfv|cmfa|m4f|m4vfrag)$/i;
const nonMedia = /^(?:text\/(?:html|css|javascript)|image\/|application\/(?:json|javascript|pdf|xhtml\+xml))/;
const mimeOf = (o: Observation) => o.mime?.split(';', 1)[0].trim().toLowerCase();

function chunkQuery(url: URL): boolean {
  const range = url.searchParams.get('range');
  if (range && /^\d+-\d+$/.test(range)) return true;
  const start = url.searchParams.get('bytestart');
  const end = url.searchParams.get('byteend');
  if (start && end && /^\d+$/.test(start) && /^\d+$/.test(end)) return true;
  if (/(?:^|\/)videoplayback$/i.test(url.pathname) && url.searchParams.has('sq')) return true;
  return false;
}

export function mediaPath(path: string): boolean {
  return !part.test(path) && (directFile.test(path) || /\.(?:m3u8|mpd)$/i.test(path));
}

/** An MP4 candidate still needs track and byte validation before Chrome receives a file. */
export function directMp4(item: MediaItem): boolean {
  if (item.type !== 'direct' || item.status !== 'confirmed' || item.protected || item.live || audioOnly(item) ||
      item.variants.length || item.bytes !== undefined && (!Number.isSafeInteger(item.bytes) || item.bytes <= 0)) return false;
  const path = item.url.split(/[?#]/, 1)[0];
  if ([path, item.filename ?? ''].some(name => part.test(name) || fragment.test(name))) return false;
  const mime = item.mime?.split(';', 1)[0].trim().toLowerCase();
  if (mime === 'video/mp4' || mime === 'video/x-m4v') return true;
  if (mime && !/^(?:application\/(?:mp4|octet-stream)|binary\/octet-stream)$/.test(mime)) return false;
  return /\.(?:mp4|m4v)$/i.test(path) || /\.(?:mp4|m4v)$/i.test(item.filename ?? '') ||
    !!(mime === 'application/mp4' && item.width && item.height);
}

/** Map a confirmed, non-fragment direct media source to its safe native output extension. */
export function directOutput(item: MediaItem): DownloadOutput | undefined {
  if (item.type !== 'direct' || item.status !== 'confirmed' || item.protected || item.live ||
      item.variants.length || (item.bytes !== undefined && (!Number.isSafeInteger(item.bytes) || item.bytes <= 0))) return;
  const path = item.url.split(/[?#]/, 1)[0];
  const names = [path, item.filename ?? ''];
  if (names.some(name => part.test(name) || fragment.test(name))) return;
  if (directMp4(item)) return 'mp4';
  const mime = item.mime?.split(';', 1)[0].trim().toLowerCase();
  if (mime === 'video/webm' || mime === 'application/webm') return 'webm';
  if (mime === 'audio/mp4' || mime === 'audio/x-m4a') return 'm4a';
  if (mime === 'audio/mpeg' || mime === 'audio/mp3') return 'mp3';
  if (mime === 'audio/aac' || mime === 'audio/x-aac' || mime === 'audio/aacp') return 'aac';
  if (mime === 'audio/wav' || mime === 'audio/x-wav' || mime === 'audio/wave' || mime === 'audio/vnd.wave') return 'wav';
  if (mime === 'audio/flac' || mime === 'audio/x-flac') return 'flac';
  if (mime === 'audio/opus') return 'opus';
  if (mime === 'audio/ogg' || (mime === 'application/ogg' && audioOnly(item))) return 'ogg';
  if (mime === 'audio/webm') return 'weba';
  if (mime && mime !== 'application/octet-stream' && mime !== 'binary/octet-stream') return;
  const check = [item.filename ?? '', path];
  if (!audioOnly(item) && check.some(name => /\.webm$/i.test(name))) return 'webm';
  if (check.some(name => /\.m4a$/i.test(name))) return 'm4a';
  if (check.some(name => /\.mp3$/i.test(name))) return 'mp3';
  if (check.some(name => /\.aac$/i.test(name))) return 'aac';
  if (check.some(name => /\.wav$/i.test(name))) return 'wav';
  if (check.some(name => /\.flac$/i.test(name))) return 'flac';
  if (check.some(name => /\.opus$/i.test(name))) return 'opus';
  if (check.some(name => /\.(?:ogg|oga)$/i.test(name))) return 'ogg';
  if (check.some(name => /\.weba$/i.test(name))) return 'weba';
}

function extension(path: string) {
  if (/\.m3u8$/i.test(path)) return 'hls';
  if (/\.mpd$/i.test(path)) return 'dash';
}

// Decode only for matching. The original query, including signatures and repeated keys, is the identity.
function endpoint(url: URL) {
  const path = url.pathname;
  if (/\.(?:js|css|json|map|png|jpe?g|gif|svg|webp|avif|key|vtt|srt|ttml|woff2?|html?)$/i.test(path)) return;
  for (const [key, value] of url.searchParams) {
    if (/^(format|type|protocol|manifest|ext|output)$/i.test(key)) {
      if (/^(hls|m3u8)$/i.test(value)) return 'hls';
      if (/^(dash|mpd)$/i.test(value)) return 'dash';
    }
    const kind = extension(value.split(/[?#]/, 1)[0]);
    if (kind) return kind;
  }
  // Avoid turning a CDN's entire /hls/ tree (including keys and numbered parts) into GET probes.
  if (/\/api\/playlist\/master\/[^/]+\/?$/i.test(path)) return 'hls';
  const protocol = /\/(?:master|playlist|manifest|index)\/?$/i.test(path)
    ? path.match(/\/(hls|m3u8|dash|mpd)\//i)?.[1]
    : path.match(/\/(hls|m3u8|dash|mpd)\/?$/i)?.[1];
  if (protocol) return /hls|m3u8/i.test(protocol) ? 'hls' : 'dash';
}

function emptyResponse(o: Observation) {
  return o.statusCode === 204 || o.statusCode === 205 || o.bytes === 0;
}

/** Negative response evidence also matters for candidates discovered before the response. */
export function rejectedResponseReason(o: Observation): string | undefined {
  if (o.method !== 'network' || o.statusCode === 304) return;
  if (o.statusCode !== undefined && (o.statusCode < 200 || o.statusCode >= 300)) return 'network-http:' + o.statusCode;
  if (emptyResponse(o)) return 'network-empty';
  const mime = mimeOf(o);
  if (mime && nonMedia.test(mime)) return 'network-mime:' + mime;
}

export function classify(o: Observation): Classification | undefined {
  if (o.url.startsWith('blob:') && o.method === 'dom') return { kind: 'blob', status: 'unresolved', probe: false, reason: 'local-blob-without-remote-link' };
  const canonical = normalizeUrl(o.url);
  if (!canonical || emptyResponse(o) || o.statusCode !== undefined && (o.statusCode < 200 || o.statusCode >= 300)) return;
  if (o.method === 'adapter') return { kind: 'unknown', status: 'observed', probe: false };
  const url = new URL(canonical);
  const path = url.pathname;
  const mime = mimeOf(o) ?? '';
  const manifest = hlsMime.test(mime) ? 'hls' : dashMime.test(mime) ? 'dash' : extension(o.filename ?? '') ?? extension(path);
  if (manifest) return { kind: manifest, status: 'observed', probe: true };
  if (nonMedia.test(mime) || fragment.test(path) || /^(?:audio|video|application)\/(?:mp2t|iso\.segment)$/.test(mime)) return;

  const positive = (n?: number) => n !== undefined && Number.isFinite(n) && n > 0;
  const loaded = o.method === 'dom' && o.role !== 'alternative' && (positive(o.duration) || positive(o.width) && positive(o.height));
  if ((part.test(path) || chunkQuery(url)) && !loaded) return;
  const mediaMime = /^(?:(?:video|audio)\/[^/]+|application\/(?:ogg|mp4|webm|x-matroska))$/.test(mime);
  const generic = !mime || mime === 'application/octet-stream' || mime === 'binary/octet-stream';
  const named = directFile.test(o.filename ?? '');
  const suffix = directFile.test(path);
  if (o.method === 'network' && !mediaMime && !suffix && !named && (generic || /^(?:text\/plain|(?:application|text)\/xml)$/.test(mime))) {
    const hint = endpoint(url);
    if (hint) return { kind: hint, status: 'observed', probe: true };
  }
  if (!mediaMime && (!generic || !suffix && !named && o.method !== 'dom' && o.requestType !== 'media')) return;
  const confirmed = loaded || o.method === 'network' && (mediaMime || named || o.requestType === 'media' && suffix);
  return { kind: 'direct', status: confirmed ? 'confirmed' : 'observed', probe: false };
}

/** A transport protocol alone says nothing about which tracks were discovered. */
export function audioOnly(item: MediaItem): boolean {
  if (item.width && item.height || item.variants.some(v => v.kind === 'video')) return false;
  if (item.variants.length) return item.variants.some(v => v.kind === 'audio') &&
    item.variants.every(v => v.kind === 'audio' || v.kind === 'subtitles');
  if (item.type === 'direct') {
    if (item.mime?.toLowerCase().startsWith('video/')) return false;
    if (item.mime?.toLowerCase().startsWith('audio/')) return true;
    if (/\.(?:mp3|m4a|aac|wav|flac|opus|oga|weba)$/i.test(item.filename ?? item.url.split(/[?#]/, 1)[0])) return true;
  }
  return item.audioElement === true;
}
