import { normalizeUrl } from '../core/identity.ts';
import { mediaPath } from '../core/classify.ts';
import type { CollectedObservation } from './collector.ts';

const MAX_JSON = 128 * 1024;
const MAX_ITEMS = 24;

// Only explicit content URLs. Embed URLs are player pages and canonical page URLs
// are often unrelated to the stream. A declaration never authorizes a fetch.
export function declaredMedia(element: Element, base: string): CollectedObservation[] {
  const found: CollectedObservation[] = [];
  const add = (source: unknown, title?: unknown, requireSuffix = false) => {
    if (typeof source !== 'string' || !source.trim() || source.length > 16384) return;
    let parsed: URL;
    try { parsed = new URL(source, base); } catch { return; }
    if (requireSuffix && !mediaPath(parsed.pathname)) return;
    const url = normalizeUrl(parsed.href);
    if (url) found.push({ url, method: 'adapter', title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 512) : undefined });
  };
  if (element.localName === 'meta') {
    const name = element.getAttribute('property') ?? element.getAttribute('name');
    if (name && /^(og:video(?::(?:url|secure_url))?|twitter:player:stream)$/i.test(name))
      add(element.getAttribute('content'), undefined, true);
    return found;
  }
  if (element.localName !== 'script' || element.getAttribute('type')?.toLowerCase() !== 'application/ld+json') return found;
  const text = element.firstChild?.nodeValue;
  if (!text || text.length > MAX_JSON) return found;
  const queue: unknown[] = [];
  try { queue.push(JSON.parse(text)); } catch { return found; }
  for (let index = 0; index < queue.length && found.length < MAX_ITEMS; index++) {
    const node = queue[index];
    if (!node || typeof node !== 'object') continue;
    if (Array.isArray(node)) {
      queue.push(...node.slice(0, 256 - queue.length));
      continue;
    }
    const record = node as Record<string, unknown>;
    const type = record['@type'];
    if ([type].flat().some(name => typeof name === 'string' && /^(?:https?:\/\/schema\.org\/)?VideoObject$/i.test(name)))
      add(record.contentUrl, record.name);
    for (const key of ['@graph', 'mainEntity', 'video', 'itemListElement', 'item']) {
      if (queue.length < 256 && record[key]) queue.push(record[key]);
    }
  }
  return found;
}
