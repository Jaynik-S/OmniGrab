import type { ManifestInfo, SegmentVariable, Variant } from '../core/model.ts';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { MAX_SEGMENT_DIGITS, MAX_SEGMENT_GAPS, MAX_SEGMENT_URL_LENGTH } from '../core/segments.ts';
import { addReference, addSegmentPattern, addVariant, checkText, positiveNumber, resolveHttp, uniqueReferences } from './shared.ts';

type Node = { [name: string]: string | Node | Node[] | undefined };
interface Context {
  bases: string[];
  explicitBase: boolean;
  metadata: Record<string, string>;
  descriptor?: { kind: string; node: Node };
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
  // Bound the product at every inheritance level before constructing URLs.
  // Absolute child URLs may collapse several CDN alternatives back to one.
  if (bases.length * parent.bases.length > 32) throw new Error('DASH BaseURL alternative limit exceeded');
  const urls = bases.map(base => {
    const text = base['#text'];
    if (typeof text !== 'string' || !text.trim()) throw new Error('Invalid DASH BaseURL');
    return text.trim();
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

export function checkDashXml(text: string): void {
  // Literal XML text may contain raw ampersands and declaration-like strings.
  // Keep a separator so removing a literal section cannot join entity tokens.
  const entityText = text.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, ' ');
  if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(entityText)) throw new Error('DASH DTD/entity declarations are forbidden');
  if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/.test(entityText)) throw new Error('Invalid DASH entity reference');
  let depth = 0;
  let nodes = 0;
  // Scan before parsing, so excessive nesting never reaches the recursive XML builder.
  const tags = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(?:[^>"']|"[^"]*"|'[^']*')*>/g;
  for (const [tag] of text.matchAll(tags)) {
    if (tag.startsWith('<?') || tag.startsWith('<!')) continue;
    if (tag.startsWith('</')) depth--;
    else {
      if (++nodes > 30_000) throw new Error('DASH XML node limit exceeded');
      if (++depth > 64) throw new Error('DASH XML depth limit exceeded');
      if (/\/\s*>$/.test(tag)) depth--;
    }
  }
  const valid = XMLValidator.validate(text);
  if (valid !== true) throw new Error(`Malformed DASH XML: ${valid.err.msg}`);
}

export function isoDuration(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const match = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(value);
  if (!match || !match.slice(1).some(Boolean)) throw new Error('Unsupported DASH duration');
  const duration = Number(match[1] ?? 0) * 86400 + Number(match[2] ?? 0) * 3600 + Number(match[3] ?? 0) * 60 + Number(match[4] ?? 0);
  if (!Number.isFinite(duration)) throw new Error('Invalid DASH duration');
  return duration;
}

function periodDuration(periods: Node[]): number | undefined {
  let end: number | undefined = 0;
  for (const period of periods) {
    const start: number | undefined = isoDuration(attribute(period, 'start')) ?? end;
    const duration = isoDuration(attribute(period, 'duration'));
    end = start !== undefined && duration !== undefined ? start + duration : undefined;
    if (end !== undefined && !Number.isFinite(end)) throw new Error('Invalid DASH period duration');
  }
  return end;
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

/** Resolve representation constants; Number/Time stay numeric relationships, without enumerating live segments. */
function templateReference(info: ManifestInfo, value: string, base: string, bandwidth: string | undefined, id: string | undefined): void {
  const inputs = [value, base, id ?? '', bandwidth ?? ''];
  if (inputs.some(input => input.length > MAX_SEGMENT_URL_LENGTH)) throw new Error('DASH template URL limit exceeded');
  // Search each input once, even if it contains a long run of marker-like text.
  const prefix = 'dashsegmentplaceholder';
  let extra = 0;
  for (const input of inputs) for (const [match] of input.matchAll(/dashsegmentplaceholderx*/gi))
    extra = Math.max(extra, match.length - prefix.length + 1);
  const marker = prefix + 'x'.repeat(extra);
  const markers: string[] = [];
  const minDigits: number[] = [];
  const variables: SegmentVariable[] = [];
  const tokens = /\$\$|\$(RepresentationID|Bandwidth|Number|Time)(?:%0([1-9]\d*)d)?\$/g;
  let resolved = '';
  let offset = 0;
  for (const match of value.matchAll(tokens)) {
    const literal = value.slice(offset, match.index);
    if (literal.includes('$')) return;
    resolved += literal;
    offset = match.index + match[0].length;
    if (match[0] === '$$') { resolved += '$'; continue; }
    const width = match[2] === undefined ? 1 : Number(match[2]);
    if (!Number.isInteger(width) || width > MAX_SEGMENT_DIGITS) throw new Error('DASH template numeric width limit exceeded');
    if (match[1] === 'RepresentationID') {
      if (id === undefined || match[2] !== undefined) return;
      resolved += id;
    } else if (match[1] === 'Bandwidth') {
      if (bandwidth === undefined || match[2] !== undefined && !/^\d+$/.test(bandwidth)) return;
      resolved += bandwidth.padStart(width, '0');
    } else {
      if (markers.length >= MAX_SEGMENT_GAPS) throw new Error('DASH template numeric gap limit exceeded');
      const token = `${marker}${markers.length}end`;
      markers.push(token); minDigits.push(width); variables.push(match[1] === 'Number' ? 'Number' : 'Time'); resolved += token;
    }
    if (resolved.length > MAX_SEGMENT_URL_LENGTH) throw new Error('DASH template URL limit exceeded');
  }
  const suffix = value.slice(offset);
  if (suffix.includes('$')) return;
  const url = resolveHttp(resolved + suffix, base);
  if (url.length > MAX_SEGMENT_URL_LENGTH) throw new Error('DASH template URL limit exceeded');
  if (!markers.length) { addReference(info.segmentUrls, url); return; }
  const literals: string[] = [];
  let start = 0;
  for (const token of markers) {
    const index = url.indexOf(token, start);
    if (index < 0) return;
    literals.push(url.slice(start, index)); start = index + token.length;
  }
  literals.push(url.slice(start));
  addSegmentPattern(info, { literals, minDigits, variables });
}

function segments(info: ManifestInfo, context: Context, base: string, id: string | undefined): void {
  const descriptor = context.descriptor;
  if (!descriptor) return;
  const record = (value: string | undefined) => {
    if (value) addReference(info.segmentUrls, resolveHttp(value, base));
  };
  for (const name of ['Initialization', 'RepresentationIndex', 'BitstreamSwitching']) {
    for (const child of children(descriptor.node, name)) record(attribute(child, 'sourceURL'));
  }
  if (descriptor.kind === 'SegmentTemplate') {
    for (const name of ['initialization', 'media', 'index', 'bitstreamSwitching']) {
      const value = attribute(descriptor.node, name);
      if (value) templateReference(info, value, base, context.metadata.bandwidth, id);
    }
  } else {
    for (const segment of children(descriptor.node, 'SegmentURL')) {
      record(attribute(segment, 'media'));
      record(attribute(segment, 'index'));
    }
  }
}

export function parseDash(text: string, baseUrl: string): ManifestInfo {
  checkText(text);
  checkDashXml(text);
  const parsed = new XMLParser({ ignoreAttributes: false, removeNSPrefix: true, parseTagValue: false, parseAttributeValue: false, ignoreDeclaration: true, ignorePiTags: true }).parse(text) as Node;
  if (Object.keys(parsed).length !== 1 || !parsed.MPD || typeof parsed.MPD === 'string' || Array.isArray(parsed.MPD)) throw new Error('DASH MPD root required');
  const mpd = parsed.MPD;
  const type = attribute(mpd, 'type');
  if (type && type !== 'dynamic' && type !== 'static') throw new Error('Invalid DASH MPD type');
  const info: ManifestInfo = { type: 'dash', variants: [], childUrls: [], segmentUrls: [], live: type === 'dynamic', protected: false, duration: isoDuration(attribute(mpd, 'mediaPresentationDuration')) };
  const initial = descend(mpd, { bases: [resolveHttp(baseUrl, baseUrl)], explicitBase: false, metadata: {} });
  const protectedAt = (node: Node) => { if (children(node, 'ContentProtection').length) info.protected = true; };
  protectedAt(mpd);
  const periods = children(mpd, 'Period');
  if (!info.live && info.duration === undefined) info.duration = periodDuration(periods);
  let variantIndex = 0;
  for (const period of periods) {
    const periodContext = descend(period, initial);
    protectedAt(period);
    for (const adaptation of children(period, 'AdaptationSet')) {
      const adaptationContext = descend(adaptation, periodContext);
      const trickMode = children(adaptation, 'EssentialProperty').some(property =>
        attribute(property, 'schemeIdUri') === 'http://dashif.org/guidelines/trickmode');
      protectedAt(adaptation);
      for (const representation of children(adaptation, 'Representation')) {
        const context = descend(representation, adaptationContext);
        const metadata = context.metadata;
        const representationId = attribute(representation, 'id');
        const kind = trackKind(metadata);
        protectedAt(representation);
        // A thumbnail or trick-play track still owns its fragments. A redundant
        // origin is another location for the same representation, not a quality.
        const preview = trickMode || kind === 'image';
        if (!preview) addVariant(info, {
          id: `dash:${variantIndex++}`, representationId, kind,
          url: context.explicitBase ? context.bases[0] : undefined,
          bandwidth: positiveNumber(metadata.bandwidth, 'DASH bandwidth'),
          width: positiveNumber(metadata.width, 'DASH width'), height: positiveNumber(metadata.height, 'DASH height'),
          codecs: metadata.codecs, language: metadata.lang, group: attribute(adaptation, 'id'),
        });
        for (const [index, base] of context.bases.entries()) {
          if (context.explicitBase && (preview || index > 0)) addReference(info.childUrls, base);
          segments(info, context, base, representationId);
        }
      }
    }
  }
  if (!info.variants.length) throw new Error('Unsupported DASH MPD without representations');
  return uniqueReferences(info);
}
