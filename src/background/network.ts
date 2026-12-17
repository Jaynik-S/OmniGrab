import type { LifecycleToken } from './lifecycle.ts';
import type { Observation } from '../core/model.ts';

export interface RequestIdentity { url?: string; requestId: string; tabId: number; frameId: number; documentId?: string }
export interface RequestContext { epoch: number; pageUrl: string }
interface ResponseDetails extends RequestIdentity { type?: string; url: string; statusCode: number; responseHeaders?: chrome.webRequest.HttpHeader[] }

// Keep only the suggested basename. Never persist raw headers or credential material.
function responseFilename(header?: string): string | undefined {
  if (!header || header.length > 4096) return;
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i.exec(header);
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(header);
  let value = plain?.[1] ?? plain?.[2];
  if (encoded) {
    try { value = decodeURIComponent(encoded[1]); } catch { /* Use the legacy filename if present. */ }
  }
  const name = value?.split(/[\\/]/).pop()?.trim();
  if (name && name.length <= 255 && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(name)) return name;
}

/** Memory-only request fence. A response without its start context cannot acquire a newer generation. */
export class RequestTracker {
  private readonly requests = new Map<string, { identity: RequestIdentity; token?: LifecycleToken; context: Promise<RequestContext | undefined> }>();
  private readonly limit: number;
  constructor(limit = 1000) { this.limit = limit; }
  start(identity: RequestIdentity, context: Promise<RequestContext | undefined>, token?: LifecycleToken): void {
    if (identity.tabId < 0) return;
    // Chrome reuses requestId through redirects. Retain the initiating document and
    // generation even when another onBeforeRequest arrives for the destination.
    if (this.requests.has(identity.requestId)) return;
    this.requests.set(identity.requestId, { identity, context, token });
    if (this.requests.size > this.limit) this.requests.delete(this.requests.keys().next().value!);
  }
  finish(id: string): void { this.requests.delete(id); }
  async response(details: ResponseDetails): Promise<(Observation & { token?: LifecycleToken }) | undefined> {
    const request = this.requests.get(details.requestId); this.finish(details.requestId);
    if (!request || details.tabId !== request.identity.tabId || details.frameId !== request.identity.frameId ||
        details.documentId && request.identity.documentId && details.documentId !== request.identity.documentId) return;
    const context = await request.context;
    if (!context) return;
    const header = (name: string) => details.responseHeaders?.find(h => h.name.toLowerCase() === name)?.value;
    const total = header('content-range')?.match(/\/(\d+)$/)?.[1] ?? (details.statusCode === 206 ? undefined : header('content-length'));
    const bytes = total && /^\d+$/.test(total) ? Number(total) : undefined;
    return { redirectedFrom: request.identity.url !== details.url ? request.identity.url : undefined,
      token: request.token, tabId: request.identity.tabId, frameId: request.identity.frameId,
      documentId: request.identity.documentId ?? details.documentId, epoch: context.epoch, pageUrl: context.pageUrl,
      requestType: details.type, filename: responseFilename(header('content-disposition')),
      url: details.url, mime: header('content-type'), statusCode: details.statusCode,
      bytes: Number.isSafeInteger(bytes) ? bytes : undefined, method: 'network', observedAt: Date.now() };
  }
}
