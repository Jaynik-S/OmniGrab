import { XMLParser } from 'fast-xml-parser';
import { MAX_REFERENCE_CHARS } from '../core/limits.ts';
import { MAX_SEGMENT_DIGITS, MAX_SEGMENT_URL_LENGTH } from '../core/segments.ts';
import type { Variant } from '../core/model.ts';
import { checkDashXml, isoDuration } from '../manifests/dash.ts';
import { checkText, positiveNumber, resolveHttp } from '../manifests/shared.ts';
import type { ByteRange, ResourceGrant } from './model.ts';

const MAX_SEGMENTS = 10_000;

type Node = { [name: string]: string | Node | Node[] | undefined };
interface Context {
  bases: string[];
  explicitBase: boolean;
  metadata: Record<string, string>;
  descriptor?: { kind: string; node: Node };
}

export interface DashDownloadTrack {
  id: string;
  representationId?: string;
  kind: 'video' | 'audio';
  width?: number;
  height?: number;
  bandwidth?: number;
  codecs?: string;
  mimeType?: string;
  language?: string;
  group?: string;
  isDefault: boolean;
  mp4Supported: boolean;
  format: 'hls' | 'mp4';
  playlistText?: string;
  mediaUrl?: string;
  resources: ResourceGrant[];
  duration?: number;
}

export interface DashDownloadManifest {
  videos: DashDownloadTrack[];
  audios: DashDownloadTrack[];
  duration?: number;
}

function children(node: Node, name: string): Node[] {
  const value = node[name];
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).map(child => typeof child === 'string' ? { '#text': child } : child);
}

function attribute(node: Node, name: string): string | undefined {
  const value = node[`@_${name}`];
  return typeof value === 'string' ? value : undefined;
}

function descend(node: Node, parent: Context): Context {
  const bases = children(node, 'BaseURL');
  if (bases.length * parent.bases.length > 32) throw new Error('Unsupported DASH BaseURL alternative limit');
  const urls = bases.map(base => {
    const value = base['#text'];
    if (typeof value !== 'string' || !value.trim()) throw new Error('Malformed DASH BaseURL');
    return value.trim();
  });
  const metadata = { ...parent.metadata };
  for (const name of ['contentType', 'mimeType', 'codecs', 'width', 'height', 'lang', 'bandwidth']) {
    const value = attribute(node, name);
    if (value !== undefined) metadata[name] = value;
  }
  let descriptor = parent.descriptor;
  const forms = ['SegmentTemplate', 'SegmentList', 'SegmentBase'].flatMap(kind => children(node, kind).map(child => ({ kind, node: child })));
  if (forms.length > 1) throw new Error('Unsupported DASH multiple segment descriptors');
  if (forms[0]) {
    const form = forms[0];
    descriptor = { kind: form.kind, node: descriptor?.kind === form.kind ? { ...descriptor.node, ...form.node } : form.node };
  }
  return {
    bases: urls.length ? [...new Set(parent.bases.flatMap(base => urls.map(url => resolveHttp(url, base))))] : parent.bases,
    explicitBase: parent.explicitBase || !!bases.length,
    metadata, descriptor,
  };
}

function trackKind(metadata: Context['metadata']): Variant['kind'] | 'image' {
  const type = metadata.contentType?.toLowerCase();
  const mime = metadata.mimeType?.toLowerCase().split('/')[0];
  for (const category of [type, mime]) {
    if (category === 'audio' || category === 'video' || category === 'image') return category;
    if (category === 'text' || category === 'subtitles') return 'subtitles';
  }
  const codecs = metadata.codecs ?? '';
  if (/(?:ttml|vtt|stpp|wvtt)/i.test(`${metadata.mimeType ?? ''} ${codecs}`)) return 'subtitles';
  if (/(?:^|,\s*)(?:avc[13]|av01|hev1|hvc1|vp0?[89]|dvhe|dvh1)(?:\.|,|$)/i.test(codecs)) return 'video';
  if (/(?:^|,\s*)(?:mp4a|ac-3|ec-3|opus|flac|alac|vorbis)(?:\.|,|$)/i.test(codecs)) return 'audio';
  if (metadata.width && metadata.height) return 'video';
}

function isMp4Container(metadata: Context['metadata']): boolean {
  if (metadata.mimeType) {
    const base = metadata.mimeType.toLowerCase().split(';')[0]!.trim();
    return base === 'video/mp4' || base === 'audio/mp4' || base === 'application/mp4';
  }
  const codecs = metadata.codecs ?? '';
  if (/(?:^|,\s*)(?:vp0?8|vorbis)(?:\.|,|$)/i.test(codecs)) return false;
  return true;
}

function parseRange(value: string): ByteRange {
  const match = /^(\d+)-(\d+)$/.exec(value.trim());
  if (!match) throw new Error('Malformed DASH byte range');
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    throw new Error('Malformed DASH byte range');
  }
  return { start, end };
}

function nonNegativeInt(value: string | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value.trim())) throw new Error(`Malformed DASH ${label}`);
  const parsed = Number(value.trim());
  if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error(`Malformed DASH ${label}`);
  return parsed;
}

function expandTemplate(
  template: string,
  vars: { id?: string; bandwidth?: string; number?: number; time?: number },
  baseUrl: string,
): string {
  if (template.length > MAX_SEGMENT_URL_LENGTH) throw new Error('Unsupported DASH reference limit');
  const tokens = /\$\$|\$(RepresentationID|Bandwidth|Number|Time)(?:%0([1-9]\d*)d)?\$/g;
  let resolved = '';
  let offset = 0;
  for (const match of template.matchAll(tokens)) {
    const literal = template.slice(offset, match.index);
    if (literal.includes('$')) throw new Error('Unsupported DASH template variable');
    resolved += literal;
    offset = match.index + match[0].length;
    if (match[0] === '$$') { resolved += '$'; continue; }
    const width = match[2] === undefined ? 1 : Number(match[2]);
    if (!Number.isInteger(width) || width > MAX_SEGMENT_DIGITS) throw new Error('Unsupported DASH template width');
    const name = match[1];
    if (name === 'RepresentationID') {
      if (vars.id === undefined || match[2] !== undefined) throw new Error('Malformed DASH RepresentationID template');
      resolved += vars.id;
    } else if (name === 'Bandwidth') {
      if (vars.bandwidth === undefined || (match[2] !== undefined && !/^\d+$/.test(vars.bandwidth))) {
        throw new Error('Malformed DASH Bandwidth template');
      }
      resolved += vars.bandwidth.padStart(width, '0');
    } else if (name === 'Number') {
      if (vars.number === undefined) throw new Error('Malformed DASH Number template');
      resolved += String(vars.number).padStart(width, '0');
    } else if (name === 'Time') {
      if (vars.time === undefined) throw new Error('Malformed DASH Time template');
      resolved += String(vars.time).padStart(width, '0');
    }
    if (resolved.length > MAX_SEGMENT_URL_LENGTH) throw new Error('Unsupported DASH reference limit');
  }
  const suffix = template.slice(offset);
  if (suffix.includes('$')) throw new Error('Unsupported DASH template variable');
  const url = resolveHttp(resolved + suffix, baseUrl);
  if (url.length > MAX_SEGMENT_URL_LENGTH) throw new Error('Unsupported DASH reference limit');
  return url;
}

interface TimelineEntry {
  number: number;
  time: number;
  durationSec: number;
}

function expandSegmentTimeline(
  timelineNode: Node,
  timescale: number,
  startNumber: number,
  pto: number,
  declaredDuration: number | undefined,
): TimelineEntry[] {
  const sNodes = children(timelineNode, 'S');
  if (!sNodes.length) throw new Error('Malformed DASH SegmentTimeline');
  const entries: TimelineEntry[] = [];
  let currentTime = pto;
  let number = startNumber;
  for (let i = 0; i < sNodes.length; i++) {
    const s = sNodes[i]!;
    const tAttr = attribute(s, 't');
    const dAttr = attribute(s, 'd');
    const rAttr = attribute(s, 'r');
    const d = positiveNumber(dAttr, 'DASH SegmentTimeline duration');
    if (d === undefined || !Number.isSafeInteger(d)) throw new Error('Malformed DASH SegmentTimeline');
    if (tAttr !== undefined) currentTime = nonNegativeInt(tAttr, 0, 'SegmentTimeline time');
    let repeats = 0;
    if (rAttr !== undefined) {
      if (!/^-?\d+$/.test(rAttr.trim())) throw new Error('Malformed DASH SegmentTimeline repeat');
      repeats = Number(rAttr.trim());
      if (!Number.isSafeInteger(repeats) || repeats < -1) throw new Error('Malformed DASH SegmentTimeline repeat');
    }
    if (repeats === -1) {
      const nextTAttr = i + 1 < sNodes.length ? attribute(sNodes[i + 1]!, 't') : undefined;
      let endTime: number;
      if (nextTAttr !== undefined) {
        endTime = nonNegativeInt(nextTAttr, 0, 'SegmentTimeline time');
      } else if (declaredDuration !== undefined) {
        endTime = pto + Math.round(declaredDuration * timescale);
      } else {
        throw new Error('A complete DASH VOD manifest is required');
      }
      if (endTime <= currentTime) throw new Error('Malformed DASH SegmentTimeline');
      while (currentTime < endTime) {
        if (entries.length >= MAX_SEGMENTS) throw new Error('Unsupported DASH reference limit');
        const step = Math.min(d, endTime - currentTime);
        entries.push({ number: number++, time: currentTime, durationSec: step / timescale });
        currentTime += d;
      }
    } else {
      if (entries.length + repeats + 1 > MAX_SEGMENTS) throw new Error('Unsupported DASH reference limit');
      for (let k = 0; k <= repeats; k++) {
        entries.push({ number: number++, time: currentTime, durationSec: d / timescale });
        currentTime += d;
      }
    }
  }
  return entries;
}

function synthesizeHlsPlaylist(
  initGrant: ResourceGrant | undefined,
  segments: Array<{ grant: ResourceGrant; durationSec: number }>,
): { text: string; resources: ResourceGrant[]; duration: number } {
  if (!segments.length) throw new Error('A complete DASH VOD manifest is required');
  if (segments.length > MAX_SEGMENTS) throw new Error('Unsupported DASH reference limit');
  let maxDuration = 0;
  let totalDuration = 0;
  let totalChars = 0;
  const resources: ResourceGrant[] = [];
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7'];
  let mapLine: string | undefined;
  if (initGrant) {
    resources.push(initGrant);
    totalChars += initGrant.url.length;
    const rangeAttr = initGrant.range
      ? `,BYTERANGE="${initGrant.range.end - initGrant.range.start + 1}@${initGrant.range.start}"`
      : '';
    mapLine = `#EXT-X-MAP:URI="${initGrant.url}"${rangeAttr}`;
  }
  const bodyLines: string[] = [];
  for (const seg of segments) {
    if (!Number.isFinite(seg.durationSec) || seg.durationSec <= 0) throw new Error('Malformed DASH segment duration');
    maxDuration = Math.max(maxDuration, seg.durationSec);
    totalDuration += seg.durationSec;
    resources.push(seg.grant);
    totalChars += seg.grant.url.length;
    if (totalChars > MAX_REFERENCE_CHARS || resources.length > MAX_SEGMENTS + 1) {
      throw new Error('Unsupported DASH reference limit');
    }
    bodyLines.push(`#EXTINF:${seg.durationSec.toFixed(6)},`);
    if (seg.grant.range) {
      bodyLines.push(`#EXT-X-BYTERANGE:${seg.grant.range.end - seg.grant.range.start + 1}@${seg.grant.range.start}`);
    }
    bodyLines.push(seg.grant.url);
  }
  lines.push(`#EXT-X-TARGETDURATION:${Math.max(1, Math.ceil(maxDuration))}`);
  if (mapLine) lines.push(mapLine);
  lines.push(...bodyLines, '#EXT-X-ENDLIST');
  const text = lines.join('\n');
  checkText(text);
  return { text, resources, duration: totalDuration };
}

function buildTrackMedia(
  context: Context,
  representationId: string | undefined,
  declaredDuration: number | undefined,
): Pick<DashDownloadTrack, 'format' | 'playlistText' | 'mediaUrl' | 'resources' | 'duration'> {
  const baseUrl = context.bases[0]!;
  const descriptor = context.descriptor;

  // Single-file MP4/fMP4 via SegmentBase or plain BaseURL.
  if (!descriptor || descriptor.kind === 'SegmentBase') {
    if (!context.explicitBase) throw new Error('Unsupported DASH representation without BaseURL');
    if (descriptor) {
      for (const init of children(descriptor.node, 'Initialization')) {
        const sourceUrl = attribute(init, 'sourceURL');
        if (sourceUrl && resolveHttp(sourceUrl, baseUrl) !== baseUrl) {
          throw new Error('Unsupported DASH SegmentBase external initialization');
        }
      }
    }
    return {
      format: 'mp4',
      mediaUrl: baseUrl,
      resources: [{ url: baseUrl }],
      duration: declaredDuration,
    };
  }

  const node = descriptor.node;
  const timescale = positiveNumber(attribute(node, 'timescale'), 'DASH timescale') ?? 1;
  const startNumber = nonNegativeInt(attribute(node, 'startNumber'), 1, 'startNumber');
  const pto = nonNegativeInt(attribute(node, 'presentationTimeOffset'), 0, 'presentationTimeOffset');

  let initGrant: ResourceGrant | undefined;
  const initChildren = children(node, 'Initialization');
  if (initChildren.length > 0) {
    const initNode = initChildren[0]!;
    const sourceUrl = attribute(initNode, 'sourceURL');
    const rangeAttr = attribute(initNode, 'range');
    const initUrl = sourceUrl ? resolveHttp(sourceUrl, baseUrl) : (context.explicitBase ? baseUrl : undefined);
    if (!initUrl) throw new Error('Malformed DASH Initialization');
    initGrant = { url: initUrl, ...(rangeAttr ? { range: parseRange(rangeAttr) } : {}) };
  }

  if (descriptor.kind === 'SegmentList') {
    const segUrls = children(node, 'SegmentURL');
    if (!segUrls.length) throw new Error('A complete DASH VOD manifest is required');
    if (segUrls.length > MAX_SEGMENTS) throw new Error('Unsupported DASH reference limit');
    const timelines = children(node, 'SegmentTimeline');
    const listDurationTicks = positiveNumber(attribute(node, 'duration'), 'DASH segment duration');
    let durations: number[];
    if (timelines.length > 0) {
      const timelineEntries = expandSegmentTimeline(timelines[0]!, timescale, startNumber, pto, declaredDuration);
      if (timelineEntries.length !== segUrls.length) throw new Error('Malformed DASH SegmentList timeline');
      durations = timelineEntries.map(entry => entry.durationSec);
    } else if (listDurationTicks !== undefined) {
      const segDur = listDurationTicks / timescale;
      durations = segUrls.map((_, i) => {
        if (i === segUrls.length - 1 && declaredDuration !== undefined) {
          const remaining = declaredDuration - i * segDur;
          if (remaining > 0 && remaining < segDur) return remaining;
        }
        return segDur;
      });
    } else if (declaredDuration !== undefined && declaredDuration > 0) {
      const segDur = declaredDuration / segUrls.length;
      durations = segUrls.map(() => segDur);
    } else {
      throw new Error('Unsupported DASH SegmentList without duration');
    }
    const segments = segUrls.map((segNode, index) => {
      const media = attribute(segNode, 'media');
      const mediaRange = attribute(segNode, 'mediaRange');
      const url = media ? resolveHttp(media, baseUrl) : (context.explicitBase ? baseUrl : undefined);
      if (!url) throw new Error('Malformed DASH SegmentURL');
      const grant: ResourceGrant = { url, ...(mediaRange ? { range: parseRange(mediaRange) } : {}) };
      return { grant, durationSec: durations[index]! };
    });
    const synthesized = synthesizeHlsPlaylist(initGrant, segments);
    return {
      format: 'hls',
      playlistText: synthesized.text,
      resources: synthesized.resources,
      duration: synthesized.duration,
    };
  }

  if (descriptor.kind === 'SegmentTemplate') {
    const mediaTemplate = attribute(node, 'media');
    if (!mediaTemplate) throw new Error('Malformed DASH SegmentTemplate');
    const initTemplate = attribute(node, 'initialization');
    if (!initGrant && initTemplate) {
      const initUrl = expandTemplate(initTemplate, { id: representationId, bandwidth: context.metadata.bandwidth }, baseUrl);
      initGrant = { url: initUrl };
    }
    const timelines = children(node, 'SegmentTimeline');
    let entries: TimelineEntry[];
    if (timelines.length > 0) {
      entries = expandSegmentTimeline(timelines[0]!, timescale, startNumber, pto, declaredDuration);
    } else {
      const segDurationTicks = positiveNumber(attribute(node, 'duration'), 'DASH segment duration');
      if (segDurationTicks === undefined || declaredDuration === undefined || declaredDuration <= 0) {
        throw new Error('A complete DASH VOD manifest is required');
      }
      const segDur = segDurationTicks / timescale;
      const count = Math.max(1, Math.ceil((declaredDuration - 1e-6) / segDur));
      if (count > MAX_SEGMENTS) throw new Error('Unsupported DASH reference limit');
      entries = [];
      for (let i = 0; i < count; i++) {
        const remaining = declaredDuration - i * segDur;
        const durationSec = i === count - 1 && remaining > 0 && remaining < segDur ? remaining : segDur;
        entries.push({ number: startNumber + i, time: pto + i * segDurationTicks, durationSec });
      }
    }
    const segments = entries.map(entry => ({
      grant: {
        url: expandTemplate(mediaTemplate, {
          id: representationId,
          bandwidth: context.metadata.bandwidth,
          number: entry.number,
          time: entry.time,
        }, baseUrl),
      },
      durationSec: entry.durationSec,
    }));
    const synthesized = synthesizeHlsPlaylist(initGrant, segments);
    return {
      format: 'hls',
      playlistText: synthesized.text,
      resources: synthesized.resources,
      duration: synthesized.duration,
    };
  }

  throw new Error('Unsupported DASH segment descriptor');
}

/** Parse a clear single-period DASH VOD MPD into remuxable video/audio track plans. */
export function parseDownloadDash(text: string, _requestedUrl: string, finalUrl: string): DashDownloadManifest {
  checkText(text);
  checkDashXml(text);
  const parsed = new XMLParser({
    ignoreAttributes: false,
    removeNSPrefix: true,
    parseTagValue: false,
    parseAttributeValue: false,
    ignoreDeclaration: true,
    ignorePiTags: true,
  }).parse(text) as Node;
  if (Object.keys(parsed).length !== 1 || !parsed.MPD || typeof parsed.MPD === 'string' || Array.isArray(parsed.MPD)) {
    throw new Error('Malformed DASH MPD root');
  }
  const mpd = parsed.MPD;
  const type = attribute(mpd, 'type');
  if (type && type !== 'dynamic' && type !== 'static') throw new Error('Malformed DASH MPD type');
  if (type === 'dynamic') throw new Error('A complete DASH VOD manifest is required');

  const checkProtection = (node: Node) => {
    if (children(node, 'ContentProtection').length) throw new Error('Protected DASH is unsupported');
  };
  checkProtection(mpd);

  const periods = children(mpd, 'Period');
  if (periods.length === 0) throw new Error('Unsupported DASH manifest without periods');
  if (periods.length > 1) throw new Error('Unsupported multi-period DASH manifest');

  const mpdDuration = isoDuration(attribute(mpd, 'mediaPresentationDuration'));
  const period = periods[0]!;
  const periodDur = isoDuration(attribute(period, 'duration')) ?? mpdDuration;
  const initial = descend(mpd, { bases: [resolveHttp(finalUrl, finalUrl)], explicitBase: false, metadata: {} });
  const periodContext = descend(period, initial);
  checkProtection(period);

  const videos: DashDownloadTrack[] = [];
  const audios: DashDownloadTrack[] = [];
  let variantIndex = 0;

  for (const adaptation of children(period, 'AdaptationSet')) {
    const adaptationContext = descend(adaptation, periodContext);
    checkProtection(adaptation);
    const trickMode = children(adaptation, 'EssentialProperty').some(property =>
      attribute(property, 'schemeIdUri') === 'http://dashif.org/guidelines/trickmode');
    const isDefault = children(adaptation, 'Role').some(role => attribute(role, 'value') === 'main');
    const group = attribute(adaptation, 'id');

    for (const representation of children(adaptation, 'Representation')) {
      const context = descend(representation, adaptationContext);
      checkProtection(representation);
      const metadata = context.metadata;
      const representationId = attribute(representation, 'id');
      const kind = trackKind(metadata);
      const preview = trickMode || kind === 'image';
      if (preview) continue;

      const id = `dash:${variantIndex++}`;
      if (kind !== 'video' && kind !== 'audio') continue;

      const mp4Supported = isMp4Container(metadata);
      const bandwidth = positiveNumber(metadata.bandwidth, 'DASH bandwidth');
      const width = positiveNumber(metadata.width, 'DASH width');
      const height = positiveNumber(metadata.height, 'DASH height');

      const media = mp4Supported
        ? buildTrackMedia(context, representationId, periodDur)
        : { format: 'mp4' as const, resources: [] };

      const track: DashDownloadTrack = {
        id,
        representationId,
        kind,
        width,
        height,
        bandwidth,
        codecs: metadata.codecs,
        mimeType: metadata.mimeType,
        language: metadata.lang,
        group,
        isDefault,
        mp4Supported,
        ...media,
      };
      if (kind === 'video') videos.push(track);
      else audios.push(track);
    }
  }

  if (!videos.length) throw new Error('Unsupported DASH manifest without video representations');
  return { videos, audios, duration: periodDur };
}
