import assert from 'node:assert/strict';
import test from 'node:test';
import { parseHTML } from 'linkedom';
import type { TabState } from '../src/core/model.ts';
import type { DownloadJob } from '../src/downloads/model.ts';

const settle = () => new Promise(resolve => setTimeout(resolve, 120));
test('popup subscribes to separate job metadata without a snapshot feedback loop and fences active-tab reads', async () => {
  const document = parseHTML('<html><body><button id="rescan"></button><p id="status"></p><main id="results"></main></body></html>').document;
  let activeId = 7;
  const tabs: Record<number, TabState> = {
    7: { id: 7, epoch: 1, url: 'https://page.test/old', title: 'Old source', documents: { 0: 'doc' }, media: {}, updatedAt: 1, errors: [], dropped: 0 },
    8: { id: 8, epoch: 3, url: 'https://page.test/new', title: 'New active tab', documents: { 0: 'new-doc' }, media: {}, updatedAt: 1, errors: [], dropped: 0 },
  };
  const saved: DownloadJob = { version: 1, id: 'job-a', requestId: 'request-a', createdAt: 1, updatedAt: 2, phase: 'processing',
    selection: { tabId: 7, epoch: 1, mediaId: 'old', instance: 0, pageUrl: tabs[7].url, frameId: 0, documentId: 'doc',
      sourceUrl: 'https://cdn.test/master.m3u8', videoUrl: 'https://cdn.test/720.m3u8', filename: 'Episode.mp4', output: 'mp4' },
    progress: { phase: 'processing', inputBytes: 512, outputBytes: 768 } };
  const calls: any[] = [];
  let changed!: (changes: any, area: string) => void;
  let activated!: () => void;
  let delayed: ((value: unknown) => void) | undefined;
  let delayOld = false;
  let holdJobSnapshot = false;
  let releaseJobSnapshot: ((value: unknown) => void) | undefined;
  const chrome = {
    tabs: { query: async () => [{ id: activeId }], onActivated: { addListener: (fn: () => void) => { activated = fn; } } },
    storage: { onChanged: { addListener: (fn: typeof changed) => { changed = fn; } } },
    runtime: { sendMessage: async (message: any) => {
      calls.push(message);
      if (message.type === 'download-snapshot') {
        if (holdJobSnapshot) return new Promise(resolve => { releaseJobSnapshot = resolve; });
        return { ok: true, jobs: [saved] };
      }
      if (message.type === 'download-cancel') {
        holdJobSnapshot = true;
        changed({ downloadState: { newValue: { version: 1, jobs: [{ ...saved, phase: 'complete' }] } } }, 'local');
        return { ok: true, job: { ...saved, phase: 'canceled' } };
      }
      if (message.type === 'download-clear-history') {
        return { ok: true, jobs: [], clearedIds: [saved.id], clearedRequestIds: [saved.requestId] };
      }
      if (message.type === 'download-show') {
        return { ok: true };
      }
      if (message.type === 'snapshot') {
        if (message.tabId === 7 && delayOld) return new Promise(resolve => { delayed = resolve; });
        return { tab: tabs[message.tabId], revision: 1 };
      }
      throw Error('Unexpected message');
    } },
  };
  const originals = ['document', 'chrome', 'localStorage'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  try {
    Object.defineProperty(globalThis, 'document', { value: document, configurable: true });
    Object.defineProperty(globalThis, 'chrome', { value: chrome, configurable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null, setItem: () => {} }, configurable: true });
    await import('../src/popup/index.ts'); await settle();
    assert.match(document.querySelector('.download-jobs')?.textContent ?? '', /Episode.mp4/);
    assert.equal(calls.filter(m => m.type === 'download-snapshot').length, 1);
    changed({ downloadState: { newValue: { version: 1, jobs: [{ ...saved, phase: 'complete' }] } } }, 'local'); await settle();
    assert.equal(document.querySelector('.job-phase')?.textContent, 'Saved by Chrome');
    assert.equal(calls.filter(m => m.type === 'download-snapshot').length, 1, 'job storage must not cause repeated reconcile writes');
    // A durable storage event can overtake an older command response. Keep the event's newer state.
    changed({ downloadState: { newValue: { version: 1, jobs: [saved] } } }, 'local');
    document.querySelector<HTMLButtonElement>('.download-cancel')!.click(); await settle();
    changed({ detectionState: { newValue: {} } }, 'session'); await settle();
    assert.equal(document.querySelector('.job-phase')?.textContent, 'Saved by Chrome');
    holdJobSnapshot = false; releaseJobSnapshot!({ ok: true, jobs: [{ ...saved, phase: 'complete' }] }); await settle();
    delayOld = true;
    changed({ detectionState: { newValue: {} } }, 'session'); await settle(); assert.ok(delayed);
    activeId = 8; assert.equal(typeof activated, 'function'); activated(); await settle();
    assert.equal(document.querySelector('.context h2')?.textContent, 'New active tab');
    delayed!({ tab: tabs[7], revision: 50 }); await settle();
    assert.equal(document.querySelector('.context h2')?.textContent, 'New active tab', 'old reads must not replace the active tab');
    assert.match(document.querySelector('.download-jobs')!.textContent!, /Earlier \/ other source/);
    changed({ downloadState: { newValue: { version: 1, jobs: [{ ...saved, phase: 'complete', browserDownloadId: 42 }] } } }, 'local'); await settle();
    document.querySelector<HTMLButtonElement>('.download-show')!.click(); await settle();
    assert.deepEqual(calls.filter(m => m.type === 'download-show'), [{ type: 'download-show', jobId: saved.id }]);
    document.querySelector<HTMLButtonElement>('.download-clear')!.click(); await settle();
    assert.equal(calls.filter(m => m.type === 'download-clear-history').length, 1);
    assert.equal(document.querySelector('.download-jobs'), null);
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('copying a URL shows a transient status that auto-clears and is canceled by newer status updates', async () => {
  const document = parseHTML('<html><body><button id="rescan"></button><p id="status"></p><main id="results"></main></body></html>').document;
  const mediaUrl = 'https://cdn.test/master.m3u8';
  const tab: TabState = {
    id: 7, epoch: 1, url: 'https://page.test/watch', title: 'Watch', documents: { 0: 'doc' },
    media: {
      [mediaUrl]: {
        id: mediaUrl, url: mediaUrl, type: 'hls', status: 'confirmed', methods: ['manifest'],
        frameIds: [0], documentIds: ['doc'], elementIds: [], firstSeen: 1_000, lastSeen: 2_000,
        variants: [], childUrls: [], segmentUrls: [], protected: false,
      },
    },
    updatedAt: 2_000, errors: [], dropped: 0,
  };
  let changed!: (changes: any, area: string) => void;
  const chrome = {
    tabs: { query: async () => [{ id: 7 }], onActivated: { addListener: () => {} } },
    storage: { onChanged: { addListener: (fn: typeof changed) => { changed = fn; } } },
    runtime: {
      sendMessage: async (message: any) => {
        if (message.type === 'download-snapshot') return { ok: true, jobs: [] };
        if (message.type === 'snapshot') return { tab, revision: 1 };
        throw Error(`Unexpected message: ${message.type}`);
      },
    },
  };
  const copied: string[] = [];
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const captured: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
  let nextFakeId = 900_000;
  const originals = ['document', 'chrome', 'localStorage', 'navigator', 'setTimeout', 'clearTimeout']
    .map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  try {
    Object.defineProperty(globalThis, 'document', { value: document, configurable: true });
    Object.defineProperty(globalThis, 'chrome', { value: chrome, configurable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => null, setItem: () => {} }, configurable: true });
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText: async (text: string) => { copied.push(text); } } },
      configurable: true,
    });
    Object.defineProperty(globalThis, 'setTimeout', {
      value: ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
        if (ms === 2500) {
          const entry = { id: ++nextFakeId, fn: () => fn(...args), ms, cleared: false };
          captured.push(entry);
          return entry.id as unknown as ReturnType<typeof setTimeout>;
        }
        return realSetTimeout(fn, ms, ...args);
      }) as typeof setTimeout,
      configurable: true,
    });
    Object.defineProperty(globalThis, 'clearTimeout', {
      value: ((id: ReturnType<typeof setTimeout> | undefined) => {
        const entry = captured.find(item => item.id === (id as unknown as number));
        if (entry) { entry.cleared = true; return; }
        return realClearTimeout(id);
      }) as typeof clearTimeout,
      configurable: true,
    });

    const moduleUrl = new URL('../src/popup/index.ts', import.meta.url);
    moduleUrl.searchParams.set('case', 'transient-status');
    await import(moduleUrl.href);
    await new Promise(resolve => realSetTimeout(resolve, 20));

    const statusEl = document.querySelector<HTMLElement>('#status')!;
    const copyButton = document.querySelector<HTMLButtonElement>('button[aria-label^="Copy URL"]')!;
    assert.ok(copyButton, 'Copy URL button must render');

    // 1. Copying sets transient status and auto-clears after 2500ms.
    copyButton.click();
    await new Promise(resolve => realSetTimeout(resolve, 0));
    assert.deepEqual(copied, [mediaUrl]);
    assert.equal(statusEl.textContent, 'URL copied.');
    assert.equal(captured.length, 1);
    assert.equal(captured[0]!.ms, 2500);
    assert.equal(captured[0]!.cleared, false);
    captured[0]!.fn();
    assert.equal(statusEl.textContent, '');

    // 2. A newer status update before 2500ms cancels the transient timer so it is not cleared prematurely.
    copyButton.click();
    await new Promise(resolve => realSetTimeout(resolve, 0));
    assert.equal(statusEl.textContent, 'URL copied.');
    assert.equal(captured.length, 2);
    assert.equal(captured[1]!.cleared, false);

    changed({ downloadState: { newValue: null } }, 'local');
    assert.equal(captured[1]!.cleared, true);
    assert.equal(statusEl.textContent, 'Download metadata is unavailable. Reopen the popup to check recovery.');
  } finally {
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
