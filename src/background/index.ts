import type { Observation, Snapshot } from '../core/model.ts';
import { bindDocument, navigate, pruneElements, removeFrame, removeTab, retryManifests } from '../core/reducer.ts';
import { DetectionStore } from './store.ts';
import { ManifestProbe } from './manifest-probe.ts';
import { createPageManifestFetcher } from './page-manifest.ts';
import { RequestTracker } from './network.ts';
import { DocumentLifecycle } from './lifecycle.ts';
import type { LifecycleToken } from './lifecycle.ts';
import { persistedText } from '../core/limits.ts';
import { DownloadStore } from '../downloads/store.ts';
import { createDownloadCoordinator, trustedPopup } from '../downloads/coordinator.ts';
import { createBrowserDownloadAdapter } from '../downloads/browser-adapter.ts';
import type { DownloadStartRequest, DownloadState } from '../downloads/model.ts';
import { createBadgeController } from './badge.ts';

const KEY = 'detectionState';
let latestSnapshot: Snapshot | undefined;
let latestDownloads: DownloadState | undefined;
const store = new DetectionStore({
  load: async () => (await chrome.storage.session.get(KEY))[KEY] as Snapshot | undefined,
  save: async snapshot => {
    await chrome.storage.session.set({ [KEY]: snapshot });
    latestSnapshot = snapshot;
    void badge.syncActiveTabs();
  },
});
const probes = new ManifestProbe(store, undefined, { contextFetcher: createPageManifestFetcher(store) });
const requests = new RequestTracker();
const lifecycle = new DocumentLifecycle();
const report = (error: unknown) => console.warn('Detection operation failed:', error instanceof Error ? error.message : String(error));
const downloadStore = new DownloadStore({
  load: async () => (await chrome.storage.local.get('downloadState')).downloadState,
  save: async state => {
    await chrome.storage.local.set({ downloadState: state });
    latestDownloads = state;
    void badge.syncActiveTabs();
  },
});
const badge = createBadgeController({
  readSnapshot: async () => latestSnapshot ?? (latestSnapshot ??= await store.read()),
  readDownloads: async () => latestDownloads ?? (latestDownloads ??= await downloadStore.read()),
});
const downloadAdapter = createBrowserDownloadAdapter(() => store.read(), selection => {
  const token = lifecycle.capture(selection.tabId, selection.frameId);
  return () => lifecycle.current(token);
});
const downloads = createDownloadCoordinator({ store: downloadStore, ...downloadAdapter });
chrome.downloads.onChanged.addListener(() => { void downloads.reconcile(); });

async function accept(observations: Observation[], token: LifecycleToken | undefined, initialPage?: string) {
  const jobs = await store.observe(observations, () => lifecycle.current(token), initialPage);
  for (const job of jobs) void probes.enqueue(job).catch(report);
}

// Register all event listeners synchronously. Restoration is serialized inside the store.
chrome.webNavigation.onBeforeNavigate.addListener(details => {
  // Fence work immediately, but keep the last committed document until Chrome replaces it.
  lifecycle.before(details.tabId, details.frameId, details.url);
});
chrome.webRequest.onBeforeRedirect.addListener(details => {
  lifecycle.redirect(details.tabId, details.frameId, details.url, details.redirectUrl);
}, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame', 'sub_frame'] });
chrome.webNavigation.onCommitted.addListener(details => {
  if (!lifecycle.committed(details.tabId, details.frameId)) return;
  void store.dispatch(s => details.frameId === 0
    ? navigate(s, details.tabId, details.url, Date.now(), details.documentId)
    : bindDocument(s, details.tabId, details.frameId, details.documentId, details.url)
  ).then(async () => {
    if (details.frameId === 0) await downloads.reconcile();
    await probes.recover();
    await badge.syncTab(details.tabId, { force: details.frameId === 0 });
  }).catch(report);
});
chrome.webNavigation.onHistoryStateUpdated.addListener(details => {
  if (details.frameId !== 0) return;
  const token = lifecycle.capture(details.tabId, 0);
  void store.dispatch(s => {
    if (!lifecycle.current(token)) return s;
    const tab = s.tabs[details.tabId];
    if (!persistedText(details.url)) return s;
    if (!tab) return navigate(s, details.tabId, details.url, Date.now(), details.documentId);
    if (tab.documentId !== details.documentId || tab.url === details.url) return s;
    return { ...s, revision: s.revision + 1, tabs: { ...s.tabs,
      [details.tabId]: { ...tab, url: details.url, updatedAt: Date.now() } } };
  }).then(s => {
    if (lifecycle.current(token) && s.tabs[details.tabId]?.documentId === details.documentId)
      return chrome.tabs.sendMessage(details.tabId, { type: 'rescan' }).catch(() => undefined);
  }).catch(report);
});
chrome.webNavigation.onErrorOccurred.addListener(details => {
  if (!lifecycle.failed(details.tabId, details.frameId, details.url)) return;
  const token = lifecycle.capture(details.tabId, details.frameId);
  const { tabId, frameId } = details;
  void chrome.webNavigation.getFrame({ tabId, frameId }).then(async frame => {
    if (!frame?.documentId || !lifecycle.current(token) || frame.documentLifecycle && frame.documentLifecycle !== 'active') return;
    await store.dispatch(s => {
      if (!lifecycle.current(token) || s.tabs[tabId]?.documents[frameId] === frame.documentId) return s;
      return frameId === 0 ? navigate(s, tabId, frame.url, Date.now(), frame.documentId)
        : bindDocument(s, tabId, frameId, frame.documentId, frame.url);
    });
    if (!lifecycle.current(token)) return;
    // DOM/resource notifications may have arrived while the navigation fence was up.
    const target = frameId === 0 ? {} : { frameId, documentId: frame.documentId };
    await Promise.all([
      chrome.tabs.sendMessage(tabId, { type: 'rescan' }, target).catch(() => undefined),
      probes.recover(),
    ]);
  }).catch(report);
});
chrome.tabs.onActivated.addListener(activeInfo => {
  void badge.syncTab(activeInfo.tabId);
});
chrome.tabs.onRemoved.addListener(tabId => {
  lifecycle.removed(tabId);
  badge.removeTab(tabId);
  void store.dispatch(s => removeTab(s, tabId))
    .then(() => downloads.reconcile())
    .then(() => badge.syncActiveTabs())
    .catch(report);
});

const filter: chrome.webRequest.RequestFilter = {
  urls: ['http://*/*', 'https://*/*'],
  types: ['media', 'xmlhttprequest', 'other', 'main_frame', 'sub_frame'],
};

async function requestContext(details: chrome.webRequest.OnBeforeRequestDetails, token: LifecycleToken) {
  const { tabId, frameId, documentId } = details;
  const context = await store.requestContext(tabId, frameId);
  if (!lifecycle.current(token)) return;
  if (context) {
    if (documentId && context.documentId && documentId !== context.documentId) return;
    return context;
  }
  // Extension installed after navigation, or an idle tab was evicted. Require a live document match.
  if (!documentId) return;
  const frame = await chrome.webNavigation.getFrame({ tabId, frameId });
  if (!frame || frame.documentId !== documentId || frame.documentLifecycle && frame.documentLifecycle !== 'active') return;
  const top = frameId === 0 ? frame : await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  if (top && lifecycle.current(token)) return { epoch: 1, pageUrl: top.url };
}

chrome.webRequest.onBeforeRequest.addListener(details => {
  if (details.tabId < 0 || details.method === 'HEAD' || details.method === 'OPTIONS') return;
  const token = lifecycle.capture(details.tabId, details.frameId);
  if (!token) return;
  requests.start(details, requestContext(details, token).catch(() => undefined), token);
}, filter);
chrome.webRequest.onResponseStarted.addListener(details => {
  void requests.response(details).then(o => {
    if (o && lifecycle.current(o.token)) return accept([o], o.token, o.pageUrl);
  }).catch(report);
}, filter, ['responseHeaders']);
chrome.webRequest.onErrorOccurred.addListener(details => requests.finish(details.requestId), filter);
chrome.webRequest.onCompleted.addListener(details => requests.finish(details.requestId), filter);

function claims(value: unknown): Partial<Observation> | undefined {
  if (!value || typeof value !== 'object') return;
  const raw = value as Record<string, unknown>;
  if (typeof raw.url !== 'string' || raw.url.length > 16384 || raw.method !== 'dom' && raw.method !== 'resource' && raw.method !== 'adapter') return;
  const clean: Record<string, unknown> = { url: raw.url, method: raw.method };
  for (const [name, limit] of [['mime', 256], ['title', 512], ['poster', 16384], ['elementId', 128]] as const) {
    if (typeof raw[name] === 'string' && (name !== 'poster' || raw[name].length <= limit)) clean[name] = raw[name].slice(0, limit);
  }
  if (raw.method === 'adapter') return { url: raw.url, method: 'adapter', title: clean.title as string | undefined };
  for (const name of ['width', 'height', 'duration'] as const) if (typeof raw[name] === 'number' && Number.isFinite(raw[name]) && raw[name] >= 0) clean[name] = raw[name];
  if (raw.method === 'dom' && raw.audioElement === true) clean.audioElement = true;
  if (raw.role === 'current' || raw.role === 'alternative') clean.role = raw.role;
  return clean as Partial<Observation>;
}

async function message(raw: unknown, sender: chrome.runtime.MessageSender) {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid message');
  const m = raw as Record<string, unknown>;
  if (m.target === 'download-coordinator') {
    if (sender.id !== chrome.runtime.id || sender.tab || sender.url !== chrome.runtime.getURL('offscreen.html'))
      return { ok: false, error: { code: 'download-sender-invalid', message: 'Invalid download sender' } };
    // This validator deliberately bypasses coordinator serialization: host readiness depends on it.
    if (m.action === 'validate') return { ok: true, valid: await downloadAdapter.validate(m.selection as import('../downloads/model.ts').DownloadSelection) };
    if (m.action === 'changed') return downloads.reconcile();
  }
  if (typeof m.type === 'string' && m.type.startsWith('download-')) {
    if (!trustedPopup(sender, chrome.runtime.id, chrome.runtime.getURL('popup/index.html')))
      return { ok: false, error: { code: 'download-sender-invalid', message: 'Popup required' } };
    if (m.type === 'download-start') return downloads.start(m.request as DownloadStartRequest);
    if (m.type === 'download-cancel' && typeof m.jobId === 'string') return downloads.cancel(m.jobId);
    if (m.type === 'download-retry' && typeof m.jobId === 'string' && typeof m.requestId === 'string') return downloads.retry(m.jobId, m.requestId);
    if (m.type === 'download-clear-history') return downloads.clearHistory();
    if (m.type === 'download-show' && typeof m.jobId === 'string') return downloads.show(m.jobId);
    if (m.type === 'download-snapshot') return downloads.snapshot();
    return { ok: false, error: { code: 'download-message-invalid', message: 'Invalid download request' } };
  }
  if (m.type === 'prune-elements') {
    const tabId = sender.tab?.id; const frameId = sender.frameId ?? 0;
    if (tabId === undefined || !sender.documentId || !Array.isArray(m.activeElementIds) || m.activeElementIds.length > 400)
      throw new Error('Invalid prune-elements sender or payload');
    const activeIds = m.activeElementIds.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128);
    const token = lifecycle.capture(tabId, frameId);
    if (!token) return { ignored: 'navigation-pending' };
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId });
    if (!lifecycle.current(token) || frame?.documentId !== sender.documentId || sender.documentLifecycle && sender.documentLifecycle !== 'active')
      return { ignored: 'stale-document' };
    await store.dispatch(s => lifecycle.current(token) ? pruneElements(s, tabId, frameId, sender.documentId!, activeIds) : s);
    return { ok: true };
  }
  if (m.type === 'observe') {
    const tabId = sender.tab?.id; const frameId = sender.frameId ?? 0;
    if (tabId === undefined || !sender.documentId || !Array.isArray(m.observations) || m.observations.length > 100) throw new Error('Invalid observation sender or batch');
    const token = lifecycle.capture(tabId, frameId);
    if (!token) return { ignored: 'navigation-pending' };
    const frame = await chrome.webNavigation.getFrame({ tabId, frameId });
    if (!lifecycle.current(token) || frame?.documentId !== sender.documentId || sender.documentLifecycle && sender.documentLifecycle !== 'active') return { ignored: 'stale-document' };
    const now = Date.now();
    const observations = m.observations.map(claims).filter((v): v is Partial<Observation> => !!v)
      .map(claim => ({ ...claim, tabId, frameId, documentId: sender.documentId, observedAt: now, pageUrl: sender.url } as Observation));
    await accept(observations, token, sender.tab?.url ?? '');
    if (!lifecycle.current(token)) return { ignored: 'stale-document' };
    return { ok: true };
  }
  // Popup-only controls cannot be invoked by a content-script sender.
  if (sender.tab || !sender.url?.startsWith(chrome.runtime.getURL(''))) throw new Error('Extension page required');
  if (!Number.isSafeInteger(m.tabId) || Number(m.tabId) < 0) throw new Error('Invalid tab ID');
  const tabId = Number(m.tabId);
  if (m.type === 'snapshot') { const state = await store.read(); return { tab: state.tabs[tabId], revision: state.revision, error: store.error }; }
  if (m.type === 'rescan') {
    if (typeof chrome.webNavigation.getAllFrames === 'function') {
      const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => undefined);
      if (frames) {
        const live = new Set(frames.map(f => f.frameId));
        await store.dispatch(s => {
          const tab = s.tabs[tabId];
          if (!tab) return s;
          let next = s;
          for (const frameKey of Object.keys(tab.documents)) {
            const fid = Number(frameKey);
            if (fid > 0 && !live.has(fid)) next = removeFrame(next, tabId, fid);
          }
          return next;
        });
      }
    }
    await store.dispatch(s => retryManifests(s, tabId));
    void probes.recover().catch(report);
    await chrome.tabs.sendMessage(tabId, { type: 'rescan' });
    return { ok: true };
  }
  throw new Error('Unknown message type');
}
chrome.runtime.onMessage.addListener((raw, sender, reply) => {
  if (raw?.target === 'download-host') return;
  void message(raw, sender).then(reply, error => reply({ error: error instanceof Error ? error.message : String(error) }));
  return true;
});
void downloads.reconcile().then(result => {
  latestDownloads ??= { version: 1, jobs: result.jobs };
  return badge.syncActiveTabs();
}).catch(report);

void store.read().then(async restored => {
  latestSnapshot ??= restored;
  const tokens = new Map(Object.keys(restored.tabs).map(Number).map(tabId => [tabId, lifecycle.capture(tabId, 0)]));
  const tabs = await chrome.tabs.query({});
  const open = new Set(tabs.map(t => t.id));
  await store.dispatch(s => {
    for (const [tabId, token] of tokens) if (!open.has(tabId) && lifecycle.current(token)) s = removeTab(s, tabId);
    return s;
  });
  await probes.recover();
  await badge.syncActiveTabs();
}).catch(report);
