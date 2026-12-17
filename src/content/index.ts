import { capturePreview } from './preview.ts';
import { collectResources, observeMedia } from './collector.ts';
import type { CollectedObservation } from './collector.ts';
import { createManifestRequestHandler } from './manifest-fetch.ts';
import { createDownloadAttachmentHandler } from './download-fetch.ts';

const pending = new Map<string, CollectedObservation>();
const resourcesSeen = new Set<string>();
let timer: ReturnType<typeof setTimeout> | undefined;
let sending = false;

function enqueue(batch: CollectedObservation[]) {
  for (const item of batch) {
    const key = JSON.stringify([item.method, item.elementId, item.url]);
    if (pending.size >= 500 && !pending.has(key)) {
      // Keep the current player ahead of speculative page declarations and timing entries.
      if (item.method !== 'dom') continue;
      const weak = [...pending].find(([, value]) => value.method !== 'dom');
      if (!weak) continue;
      pending.delete(weak[0]);
    }
    pending.set(key, item);
  }
  if (!sending && pending.size) timer ??= setTimeout(() => void flush(), 75);
}

async function flush() {
  timer = undefined;
  if (sending || !pending.size) return;
  sending = true;
  const batch = [...pending.entries()].slice(0, 100);
  const observations = batch.map(([, value]) => value);
  try {
    // A worker wake or a concurrent navigation may interrupt delivery. Retry the
    // same evidence briefly, leaving newer metadata for the following batch.
    for (const delay of [0, 150, 500]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      try {
        const reply = await chrome.runtime.sendMessage({ type: 'observe', observations });
        if (reply?.ok || reply?.ignored === 'stale-document') break;
      } catch { /* A transiently unavailable worker may accept the next attempt. */ }
    }
  } finally {
    for (const [key, value] of batch) if (pending.get(key) === value) pending.delete(key);
    sending = false;
    if (pending.size) timer = setTimeout(() => void flush(), 75);
  }
}

function resourceEntries(entries: PerformanceEntry[]) {
  const observations = collectResources(entries as PerformanceResourceTiming[], location.href).filter(item => {
    if (resourcesSeen.has(item.url)) return false;
    resourcesSeen.add(item.url);
    if (resourcesSeen.size > 1_000) resourcesSeen.delete(resourcesSeen.values().next().value!);
    return true;
  });
  enqueue(observations);
}

const media = observeMedia(document, location.href, enqueue, {
  onElements(activeElementIds) {
    void chrome.runtime.sendMessage({ type: 'prune-elements', activeElementIds }).catch(() => undefined);
  },
});
resourceEntries(performance.getEntriesByType('resource'));
if (typeof PerformanceObserver !== 'undefined') {
  try {
    const resources = new PerformanceObserver(list => resourceEntries(list.getEntries()));
    resources.observe({ type: 'resource', buffered: true });
  } catch { /* Resource Timing observation is optional in unsupported frames. */ }
}

const manifestRequests = createManifestRequestHandler(chrome.runtime.id);
const downloadAttachments = createDownloadAttachmentHandler(chrome.runtime.id);
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'video-preview') {
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup/index.html')) return;
    void capturePreview(message).then(data => sendResponse(data ?? null), () => sendResponse(null));
    return true;
  }
  const downloadHandled = downloadAttachments(message, sender, sendResponse);
  if (downloadHandled !== undefined) return downloadHandled;
  const handled = manifestRequests(message, sender, sendResponse);
  if (handled !== undefined) return handled;
  if (!message || message.type !== 'rescan') return;
  media.rescan();
  resourcesSeen.clear();
  resourceEntries(performance.getEntriesByType('resource'));
  if (timer !== undefined) { clearTimeout(timer); timer = undefined; }
  void flush().then(() => sendResponse({ ok: true }), () => sendResponse({ ok: true }));
  return true;
});
