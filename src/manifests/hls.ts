import type { ManifestInfo, Variant } from '../core/model.ts';
import { MAX_PERSISTED_STRING } from '../core/limits.ts';
import { addReference, addVariant, checkText, positiveNumber, resolveHttp, uniqueReferences } from './shared.ts';

/** Attribute lists contain quoted commas (notably CODECS and rendition names). */
function attributes(value: string): Record<string, string> {
  const result: Record<string, string> = Object.create(null);
  let rest = value.trim();
  while (rest) {
    const match = /^([A-Z0-9-]+)=(?:"([^"\r\n]*)"|([^,\s"]+))(?:,|$)/.exec(rest);
    if (!match || result[match[1]] !== undefined) throw new Error('Malformed HLS attribute list');
    result[match[1]] = match[2] ?? match[3];
    rest = rest.slice(match[0].length).trim();
    if (!rest && match[0].endsWith(',')) throw new Error('Malformed HLS trailing attribute comma');
  }
  return result;
}

function streamVariant(attrs: Record<string, string>, url: string, index: number): Variant {
  const dimensions = attrs.RESOLUTION ? /^(\d+)x(\d+)$/.exec(attrs.RESOLUTION) : undefined;
  if (attrs.RESOLUTION && !dimensions) throw new Error('Invalid HLS resolution');
  if (!attrs.BANDWIDTH) throw new Error('Missing HLS stream bandwidth');
  const audioOnly = !dimensions && attrs.CODECS?.split(',').every(codec => /^(?:mp4a|ac-3|ec-3|opus|flac|alac)(?:\.|$)/i.test(codec.trim()));
  return {
    id: `hls:${index}`, url, kind: audioOnly ? 'audio' : 'video',
    bandwidth: positiveNumber(attrs.BANDWIDTH, 'HLS bandwidth'),
    width: positiveNumber(dimensions?.[1], 'HLS width'),
    height: positiveNumber(dimensions?.[2], 'HLS height'),
    codecs: attrs.CODECS, group: attrs.AUDIO, audioGroup: attrs.AUDIO, subtitleGroup: attrs.SUBTITLES,
  };
}

/** Optional ordered view for download planning. Never stored in the detector snapshot. */
export type HlsEntry =
  | { kind: 'uri'; url: string; reference: string; variant?: Variant }
  | { kind: 'tag'; line: string; tag: string; value: string; attrs?: Record<string, string>; url?: string };

export function parseHls(text: string, baseUrl: string, visit?: (entry: HlsEntry) => void): ManifestInfo {
  checkText(text);
  resolveHttp(baseUrl, baseUrl);
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/).map(line => line.trim());
  while (lines.length && !lines[0]) lines.shift();
  if (lines.shift() !== '#EXTM3U') throw new Error('Missing HLS EXTM3U header');
  const info: ManifestInfo = { type: 'hls', variants: [], childUrls: [], segmentUrls: [], protected: false };
  const definitions = new Map<string, string>();
  // Substitute only literal values declared by this playlist. Never inherit a
  // parent URL's query, guess imports or recursively expand replacement text.
  const expand = (reference: string) => {
    if (!reference.includes('{$')) return reference;
    let length = reference.length;
    const expanded = reference.replace(/\{\$([A-Za-z0-9_-]+)\}/g, (token, name) => {
      const value = definitions.get(name);
      if (value === undefined) throw new Error('Unresolved HLS URL variable');
      length += value.length - token.length;
      if (length > MAX_PERSISTED_STRING) throw new Error('HLS URL length limit exceeded');
      return value;
    });
    if (!expanded.trim()) throw new Error('Empty HLS URL');
    return expanded;
  };
  const hasStreams = lines.some(line => line.startsWith('#EXT-X-STREAM-INF:'));
  if (lines.includes('#EXT-X-I-FRAMES-ONLY') || !hasStreams && lines.some(line => line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')))
    info.previewOnly = true;
  let variantIndex = 0;
  let stream: Record<string, string> | undefined;
  let segmentDuration: number | undefined;
  let duration = 0;
  let trailingParts = 0;
  let media = false;
  let master = false;
  for (const line of lines) {
    if (!line) continue;
    if (!line.startsWith('#')) {
      const reference = expand(line);
      const url = resolveHttp(reference, baseUrl);
      const variant = stream && streamVariant(stream, url, variantIndex++);
      visit?.({ kind: 'uri', url, reference, variant });
      if (stream) {
        addVariant(info, variant!);
        stream = undefined;
      } else if (segmentDuration !== undefined) {
        addReference(info.segmentUrls, url);
        duration += segmentDuration;
        trailingParts = 0; // The complete segment replaces its preceding partials.
        if (!Number.isFinite(duration)) throw new Error('Invalid HLS total duration');
        segmentDuration = undefined;
      } else throw new Error('HLS URI without stream or segment descriptor');
      continue;
    }
    const colon = line.indexOf(':');
    const tag = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1);
    let attrs: Record<string, string> | undefined;
    let uri: string | undefined;
    if (tag === '#EXT-X-DEFINE') {
      attrs = attributes(value);
      if (attrs.NAME !== undefined) {
        if (!/^[A-Za-z0-9_-]+$/.test(attrs.NAME) || attrs.VALUE === undefined || definitions.has(attrs.NAME))
          throw new Error('Invalid HLS variable definition');
        definitions.set(attrs.NAME, attrs.VALUE);
      }
    } else if (tag === '#EXT-X-STREAM-INF') {
      if (stream || segmentDuration !== undefined) throw new Error('Missing HLS URI');
      stream = attrs = attributes(value);
      master = true;
    } else if (tag === '#EXT-X-MEDIA') {
      master = true;
      attrs = attributes(value);
      if (!attrs.TYPE || !attrs['GROUP-ID'] || !attrs.NAME) throw new Error('Missing HLS rendition attributes');
      if (attrs.URI) uri = resolveHttp(expand(attrs.URI), baseUrl);
      const kind = attrs.TYPE === 'AUDIO' ? 'audio' : attrs.TYPE === 'SUBTITLES' ? 'subtitles' : undefined;
      if (kind) {
        if (kind === 'subtitles' && !attrs.URI) throw new Error('Missing HLS subtitle URI');
        addVariant(info, { id: `hls:${variantIndex++}`, kind, group: attrs['GROUP-ID'], language: attrs.LANGUAGE, url: uri });
      } else if (attrs.TYPE === 'VIDEO' && uri) addReference(info.childUrls, uri);
    } else if (tag === '#EXT-X-I-FRAME-STREAM-INF') {
      master = true;
      attrs = attributes(value);
      if (!attrs.URI) throw new Error('Missing HLS I-frame URI');
      // Keep the relationship and source ordinal, but never offer a scrub
      // preview as a complete quality or probe it ahead of a playable stream.
      const url = uri = resolveHttp(expand(attrs.URI), baseUrl);
      const preview = streamVariant(attrs, url, variantIndex++);
      addReference(info.childUrls, url);
      if (!hasStreams) addVariant(info, { ...preview, kind: undefined, url: undefined });
    } else if (tag === '#EXTINF') {
      if (stream || segmentDuration !== undefined) throw new Error('Missing HLS URI');
      const raw = value.split(',')[0];
      segmentDuration = Number(raw);
      if (!/^\d+(?:\.\d+)?$/.test(raw) || !Number.isFinite(segmentDuration)) throw new Error('Invalid HLS segment duration');
      media = true;
    } else if (tag === '#EXT-X-MAP' || tag === '#EXT-X-PART' || tag === '#EXT-X-PRELOAD-HINT') {
      media = true;
      attrs = attributes(value);
      if (!attrs.URI) throw new Error('Missing HLS segment URI');
      if (tag === '#EXT-X-PART') trailingParts += positiveNumber(attrs.DURATION, 'HLS part duration') ?? 0;
      if (tag !== '#EXT-X-PRELOAD-HINT' || attrs.TYPE === 'PART' || attrs.TYPE === 'MAP')
        addReference(info.segmentUrls, uri = resolveHttp(expand(attrs.URI), baseUrl));
    } else if (tag === '#EXT-X-KEY' || tag === '#EXT-X-SESSION-KEY') {
      attrs = attributes(value);
      if (!attrs.METHOD) throw new Error('Missing HLS protection method');
      if (attrs.METHOD !== 'NONE' && !attrs.URI) throw new Error('Missing HLS key URI');
      if (attrs.METHOD !== 'NONE') info.protected = true;
      // Keys are protection evidence only; no key material is fetched or exposed as media.
    } else if (tag === '#EXT-X-ENDLIST') {
      info.live = false;
      media = true;
    } else if (tag === '#EXT-X-PLAYLIST-TYPE') {
      if (value !== 'VOD' && value !== 'EVENT') throw new Error('Invalid HLS playlist type');
      if (value === 'VOD') info.live = false;
      media = true;
    } else if (tag === '#EXT-X-TARGETDURATION') {
      positiveNumber(value, 'HLS target duration');
      media = true;
    } else if (tag === '#EXT-X-MEDIA-SEQUENCE') {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Invalid HLS media sequence');
      media = true;
    }
    visit?.({ kind: 'tag', line, tag, value, attrs, url: uri });
    if (master && media) throw new Error('Mixed HLS master and media playlist');
  }
  if (stream || segmentDuration !== undefined) throw new Error('Missing HLS URI');
  if (!master && !media) throw new Error('Unsupported empty HLS playlist');
  if (!Number.isFinite(duration + trailingParts)) throw new Error('Invalid HLS total duration');
  if (media) {
    info.duration = duration + trailingParts;
    info.live ??= true;
    if (info.segmentUrls.length && info.segmentUrls.every(url => /\.(?:vtt|webvtt)(?:$|[?#])/i.test(url)))
      info.previewOnly = true;
  }
  return uniqueReferences(info);
}
