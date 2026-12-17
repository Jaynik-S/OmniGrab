import { parseHls } from '../manifests/hls.ts';
import { checkText, resolveHttp } from '../manifests/shared.ts';
import { MAX_REFERENCE_CHARS } from '../core/limits.ts';
import type { ByteRange, ResourceGrant } from './model.ts';

interface HlsVideo { url: string; originalUrl: string; bandwidth: number; width?: number; height?: number; audioGroup?: string; }
interface HlsAudio { url?: string; group: string; default: boolean; }
export interface HlsDownloadPlaylist {
  text: string; master: boolean; videos: HlsVideo[]; audio: HlsAudio[];
  resources: ResourceGrant[]; duration?: number;
}

function byteRange(value: string, previous: ResourceGrant | undefined, url: string): ByteRange {
  const match = /^(\d+)(?:@(\d+))?$/.exec(value);
  if (!match) throw new Error('Unsupported HLS byte range');
  const length = Number(match[1]);
  const start = match[2] === undefined ? previous?.url === url && previous.range ? previous.range.end + 1 : NaN : Number(match[2]);
  const end = start + length - 1;
  if (!Number.isSafeInteger(length) || length <= 0 || !Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(end))
    throw new Error('Unsupported HLS byte range');
  return { start, end };
}

const supported = new Set(['#EXTM3U', '#EXT-X-VERSION', '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-STREAM-INF',
  '#EXT-X-I-FRAME-STREAM-INF', '#EXT-X-MEDIA', '#EXT-X-TARGETDURATION', '#EXT-X-MEDIA-SEQUENCE',
  '#EXT-X-DISCONTINUITY-SEQUENCE', '#EXTINF', '#EXT-X-BYTERANGE', '#EXT-X-MAP', '#EXT-X-DISCONTINUITY',
  '#EXT-X-ENDLIST', '#EXT-X-PLAYLIST-TYPE', '#EXT-X-PROGRAM-DATE-TIME']);

/** Consume the same resolved URIs and variant classifications as discovery.
 * Only complete, clear media is granted. Playback hints never trim a saved file. */
export function parseDownloadHls(text: string, requestedUrl: string, finalUrl: string): HlsDownloadPlaylist {
  const result: HlsDownloadPlaylist = { text: '', master: false, videos: [], audio: [], resources: [] };
  const normalized = ['#EXTM3U'];
  let range: string | undefined;
  let previous: ResourceGrant | undefined;
  let segments = 0;
  let ended = false;
  let totalReferences = 0;
  const info = parseHls(text, finalUrl, entry => {
    if (entry.kind === 'uri') {
      if (ended) throw new Error('Unsupported media after HLS end');
      const { url, variant } = entry;
      if (variant) {
        if (variant.kind === 'video') result.videos.push({
          url, originalUrl: resolveHttp(entry.reference, requestedUrl), bandwidth: variant.bandwidth!,
          width: variant.width, height: variant.height, audioGroup: variant.audioGroup,
        });
      } else {
        const grant: ResourceGrant = { url, ...(range !== undefined ? { range: byteRange(range, previous, url) } : {}) };
        result.resources.push(grant); previous = grant; range = undefined; segments++;
      }
      normalized.push(url); totalReferences += url.length;
      return;
    }
    const { line, tag, value, attrs, url } = entry;
    if (ended && line.startsWith('#EXT')) throw new Error('Unsupported HLS metadata after end');
    if (tag === '#EXT-X-ALLOW-CACHE' && (value === 'YES' || value === 'NO')) return;
    // The segmented reader interprets a nonzero sequence as elapsed live
    // time. In a complete clear VOD it's an identifier, not a start delay.
    // Keep the validated URLs and timings, including relative track offsets.
    if (tag === '#EXT-X-MEDIA-SEQUENCE') return;
    if (tag === '#EXT-X-START' || tag === '#EXT-X-DATERANGE') return;
    if (tag === '#EXT-X-DEFINE' && attrs?.NAME && Object.keys(attrs).length === 2) return;
    if (tag === '#EXT-X-KEY' || tag === '#EXT-X-SESSION-KEY') {
      if (attrs?.METHOD !== 'NONE') throw new Error('Protected HLS is unsupported');
      if (tag === '#EXT-X-KEY' && Object.keys(attrs).length === 1) return;
    }
    if (tag.startsWith('#EXT') && !supported.has(tag)) throw new Error('Unsupported HLS download construct');
    let normalizedLine = line;
    if (url) {
      totalReferences += url.length;
      // Consume whole quoted values so attribute-like text inside metadata stays literal.
      normalizedLine = `${tag}:${value.replace(/([A-Z0-9-]+)=(?:"[^"\r\n]*"|[^,\s"]+)(,|$)/g,
        (attribute, name: string, comma: string) => name === 'URI' ? `URI="${url}"${comma}` : attribute)}`;
    }
    if (tag === '#EXT-X-MEDIA' || tag === '#EXT-X-STREAM-INF' || tag === '#EXT-X-I-FRAME-STREAM-INF') result.master = true;
    if (tag === '#EXT-X-MEDIA' && attrs?.TYPE === 'AUDIO') {
      if (attrs.DEFAULT && !['YES', 'NO'].includes(attrs.DEFAULT)) throw new Error('Unsupported HLS audio default');
      result.audio.push({ group: attrs['GROUP-ID'], default: attrs.DEFAULT === 'YES', url });
    }
    if (tag === '#EXT-X-MAP' && url) {
      result.resources.push({ url, ...(attrs?.BYTERANGE !== undefined ? { range: byteRange(attrs.BYTERANGE, undefined, url) } : {}) });
    }
    if (['#EXT-X-VERSION', '#EXT-X-DISCONTINUITY-SEQUENCE'].includes(tag) &&
        (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))) throw new Error('Unsupported HLS sequence or version');
    if (tag === '#EXT-X-BYTERANGE') {
      if (range !== undefined) throw new Error('Unsupported duplicate HLS byte range');
      range = value;
    }
    if (tag === '#EXT-X-ENDLIST') ended = true;
    normalized.push(normalizedLine);
  });
  if (info.protected) throw new Error('Protected HLS is unsupported');
  if (totalReferences > MAX_REFERENCE_CHARS || result.resources.length > 10_000 || result.videos.length + result.audio.length > 10_000)
    throw new Error('Unsupported HLS reference limit');
  if (!result.master && (!ended || !segments || range !== undefined || !info.duration || !Number.isFinite(info.duration)))
    throw new Error('A complete HLS media playlist is required');
  result.text = normalized.join('\n');
  checkText(result.text);
  if (!result.master) result.duration = info.duration;
  return result;
}
