import test from 'node:test';
import assert from 'node:assert/strict';
import { computeBadgeState, createBadgeController } from '../src/background/badge.ts';
import type { BadgeAction } from '../src/background/badge.ts';
import type { MediaItem, Snapshot, TabState } from '../src/core/model.ts';
import type { DownloadJob, DownloadPhase, DownloadState } from '../src/downloads/model.ts';

function makeMedia(overrides: Partial<MediaItem> & { id: string; url?: string }): MediaItem {
  const url = overrides.url ?? `https://cdn.example.com/${overrides.id}.mp4`;
  return {
    type: 'direct',
    status: 'confirmed',
    methods: ['network'],
    frameIds: [0],
    documentIds: ['doc-1'],
    elementIds: [],
    firstSeen: 1000,
    lastSeen: 1000,
    variants: [],
    childUrls: [],
    segmentUrls: [],
    ...overrides,
    url,
  };
}

function makeTab(id: number, mediaList: MediaItem[] = [], epoch = 1): TabState {
  const media: Record<string, MediaItem> = {};
  for (const item of mediaList) media[item.id] = item;
  return {
    id,
    url: `https://page.example.com/tab-${id}`,
    epoch,
    documents: { '0': `doc-${id}-${epoch}` },
    media,
    updatedAt: 1000,
    dropped: 0,
    errors: [],
  };
}

function makeSnapshot(tabs: TabState[] = []): Snapshot {
  const map: Record<string, TabState> = {};
  for (const tab of tabs) map[tab.id] = tab;
  return { version: 1, revision: 1, tabs: map };
}

function makeJob(id: string, phase: DownloadPhase, tabId = 1, epoch = 1): DownloadJob {
  return {
    version: 1,
    id,
    requestId: `req-${id}`,
    selection: {
      tabId,
      epoch,
      mediaId: `media-${id}`,
      instance: 1,
      pageUrl: `https://page.example.com/tab-${tabId}`,
      frameId: 0,
      documentId: `doc-${tabId}-${epoch}`,
      sourceUrl: `https://cdn.example.com/${id}.mp4`,
      videoUrl: `https://cdn.example.com/${id}.mp4`,
      filename: `${id}.mp4`,
      output: 'mp4',
    },
    phase,
    createdAt: 1000,
    updatedAt: 1000,
    progress: { phase: 'processing', inputBytes: 0, outputBytes: 0 },
  };
}

const emptyDownloads = (): DownloadState => ({ version: 1, jobs: [] });

test('computeBadgeState returns empty text for missing or empty tab', () => {
  assert.deepEqual(computeBadgeState(makeSnapshot(), emptyDownloads(), 1), { text: '' });
  assert.deepEqual(computeBadgeState(makeSnapshot([makeTab(1)]), emptyDownloads(), 1), { text: '' });
});

test('computeBadgeState counts only confirmed remote non-audio-only videos', () => {
  const tab = makeTab(1, [
    makeMedia({ id: 'direct-video', type: 'direct', status: 'confirmed', mime: 'video/mp4' }),
    makeMedia({ id: 'hls-video', type: 'hls', status: 'confirmed', url: 'https://cdn.example.com/master.m3u8' }),
    makeMedia({ id: 'dash-video', type: 'dash', status: 'confirmed', url: 'https://cdn.example.com/manifest.mpd' }),
    // Excluded items:
    makeMedia({ id: 'audio-mime', type: 'direct', status: 'confirmed', mime: 'audio/mpeg', url: 'https://cdn.example.com/track.mp3' }),
    makeMedia({ id: 'audio-el', type: 'direct', status: 'confirmed', audioElement: true, url: 'https://cdn.example.com/voice' }),
    makeMedia({
      id: 'audio-hls',
      type: 'hls',
      status: 'confirmed',
      url: 'https://cdn.example.com/audio.m3u8',
      variants: [{ id: 'a1', kind: 'audio' }],
    }),
    makeMedia({ id: 'blob-item', type: 'blob', status: 'confirmed', url: 'blob:https://page.example.com/1234' }),
    makeMedia({ id: 'non-http', type: 'direct', status: 'confirmed', url: 'file:///tmp/video.mp4' }),
    makeMedia({ id: 'observed-item', type: 'direct', status: 'observed' }),
    makeMedia({ id: 'unresolved-item', type: 'hls', status: 'unresolved', url: 'https://cdn.example.com/bad.m3u8' }),
    makeMedia({ id: 'probing-item', type: 'dash', status: 'probing', url: 'https://cdn.example.com/probe.mpd' }),
  ]);

  assert.deepEqual(computeBadgeState(makeSnapshot([tab]), emptyDownloads(), 1), {
    text: '3',
    color: '#2f6f4e',
  });
});

test('computeBadgeState caps video count display at 99+', () => {
  const items99 = Array.from({ length: 99 }, (_, i) => makeMedia({ id: `v-${i}` }));
  assert.deepEqual(computeBadgeState(makeSnapshot([makeTab(1, items99)]), emptyDownloads(), 1), {
    text: '99',
    color: '#2f6f4e',
  });

  const items100 = [...items99, makeMedia({ id: 'v-99' })];
  assert.deepEqual(computeBadgeState(makeSnapshot([makeTab(1, items100)]), emptyDownloads(), 1), {
    text: '99+',
    color: '#2f6f4e',
  });
});

test('computeBadgeState prioritizes active downloads over video count and failures', () => {
  const snapshot = makeSnapshot([makeTab(1, [makeMedia({ id: 'v1' })])]);
  const activePhases: DownloadPhase[] = ['queued', 'resolving', 'processing', 'ready-to-save', 'saving'];

  for (const phase of activePhases) {
    const downloads: DownloadState = {
      version: 1,
      jobs: [
        makeJob('failed-1', 'failed', 1, 1),
        makeJob('active-1', phase, 2, 1),
      ],
    };
    assert.deepEqual(computeBadgeState(snapshot, downloads, 1), {
      text: '↓',
      color: '#2563eb',
    });
  }
});

test('computeBadgeState prioritizes failed/interrupted download on current tab epoch', () => {
  const snapshot = makeSnapshot([makeTab(1, [makeMedia({ id: 'v1' })], 2)]);

  for (const phase of ['failed', 'interrupted'] as const) {
    const downloads: DownloadState = { version: 1, jobs: [makeJob('j1', phase, 1, 2)] };
    assert.deepEqual(computeBadgeState(snapshot, downloads, 1), {
      text: '!',
      color: '#c62828',
    });
  }

  // Stale epoch on the same tab does not hide current tab's video count.
  const staleDownloads: DownloadState = { version: 1, jobs: [makeJob('j-old', 'failed', 1, 1)] };
  assert.deepEqual(computeBadgeState(snapshot, staleDownloads, 1), {
    text: '1',
    color: '#2f6f4e',
  });
});

test('computeBadgeState: failed download on another tab does not hide video count, but shows ! on empty tab', () => {
  const snapshot = makeSnapshot([
    makeTab(1, [makeMedia({ id: 'v1' }), makeMedia({ id: 'v2' })], 1),
    makeTab(2, [], 1),
  ]);
  const downloads: DownloadState = { version: 1, jobs: [makeJob('other-fail', 'failed', 99, 1)] };

  assert.deepEqual(computeBadgeState(snapshot, downloads, 1), {
    text: '2',
    color: '#2f6f4e',
  });
  assert.deepEqual(computeBadgeState(snapshot, downloads, 2), {
    text: '!',
    color: '#c62828',
  });
});

test('computeBadgeState clears back to empty text when no videos or active/failed jobs remain', () => {
  const snapshot = makeSnapshot([makeTab(1, [])]);
  const downloads: DownloadState = {
    version: 1,
    jobs: [
      makeJob('done', 'complete', 1, 1),
      makeJob('canceled', 'canceled', 1, 1),
    ],
  };
  assert.deepEqual(computeBadgeState(snapshot, downloads, 1), { text: '' });
});

test('createBadgeController applies text, background, and text color, and deduplicates unchanged updates', async () => {
  const calls: Array<{ method: string; details: unknown }> = [];
  const action: BadgeAction = {
    setBadgeText: async details => { calls.push({ method: 'setBadgeText', details }); },
    setBadgeBackgroundColor: async details => { calls.push({ method: 'setBadgeBackgroundColor', details }); },
    setBadgeTextColor: async details => { calls.push({ method: 'setBadgeTextColor', details }); },
  };

  let snapshot = makeSnapshot([makeTab(5, [makeMedia({ id: 'v1' })])]);
  let downloads = emptyDownloads();

  const controller = createBadgeController({
    readSnapshot: async () => snapshot,
    readDownloads: async () => downloads,
    action,
    queryActiveTabs: async () => [{ id: 5 }, { id: undefined }],
  });

  await controller.syncTab(5);
  assert.deepEqual(calls, [
    { method: 'setBadgeText', details: { tabId: 5, text: '1' } },
    { method: 'setBadgeBackgroundColor', details: { tabId: 5, color: '#2f6f4e' } },
    { method: 'setBadgeTextColor', details: { tabId: 5, color: '#ffffff' } },
  ]);

  // Identical state is deduplicated.
  calls.length = 0;
  await controller.syncTab(5);
  assert.equal(calls.length, 0);

  // Transition to active download updates badge.
  downloads = { version: 1, jobs: [makeJob('j1', 'processing', 5, 1)] };
  await controller.syncActiveTabs();
  assert.deepEqual(calls, [
    { method: 'setBadgeText', details: { tabId: 5, text: '↓' } },
    { method: 'setBadgeBackgroundColor', details: { tabId: 5, color: '#2563eb' } },
    { method: 'setBadgeTextColor', details: { tabId: 5, color: '#ffffff' } },
  ]);

  // Transition back to empty clears badge without setting colors.
  calls.length = 0;
  snapshot = makeSnapshot([makeTab(5, [])]);
  downloads = emptyDownloads();
  await controller.syncTab(5);
  assert.deepEqual(calls, [
    { method: 'setBadgeText', details: { tabId: 5, text: '' } },
  ]);
});

test('createBadgeController works without optional setBadgeTextColor and clears cache on removeTab', async () => {
  const calls: Array<{ method: string; details: unknown }> = [];
  const action: BadgeAction = {
    setBadgeText: async details => { calls.push({ method: 'setBadgeText', details }); },
    setBadgeBackgroundColor: async details => { calls.push({ method: 'setBadgeBackgroundColor', details }); },
  };

  const snapshot = makeSnapshot([makeTab(7, [makeMedia({ id: 'v1' })])]);
  const controller = createBadgeController({
    readSnapshot: async () => snapshot,
    readDownloads: async () => emptyDownloads(),
    action,
    queryActiveTabs: async () => [{ id: 7 }],
  });

  await controller.syncTab(7);
  assert.equal(calls.length, 2);

  // Cached: no new calls.
  calls.length = 0;
  await controller.syncTab(7);
  assert.equal(calls.length, 0);

  // Forced sync (e.g. after top-level navigation clears Chrome's per-tab badge) re-applies.
  await controller.syncTab(7, { force: true });
  assert.equal(calls.length, 2);

  // Removing tab clears cache so next sync applies again.
  calls.length = 0;
  controller.removeTab(7);
  await controller.syncTab(7);
  assert.deepEqual(calls, [
    { method: 'setBadgeText', details: { tabId: 7, text: '1' } },
    { method: 'setBadgeBackgroundColor', details: { tabId: 7, color: '#2f6f4e' } },
  ]);
});

test('createBadgeController gracefully ignores chrome.action and queryActiveTabs rejections', async () => {
  let shouldFail = true;
  const appliedTexts: string[] = [];
  const action: BadgeAction = {
    setBadgeText: async details => {
      if (shouldFail) throw new Error('No tab with id: 10');
      appliedTexts.push(details.text);
    },
    setBadgeBackgroundColor: async () => {
      if (shouldFail) throw new Error('No tab with id: 10');
    },
  };

  const controller = createBadgeController({
    readSnapshot: async () => makeSnapshot([makeTab(10, [makeMedia({ id: 'v1' })])]),
    readDownloads: async () => emptyDownloads(),
    action,
    queryActiveTabs: async () => {
      if (shouldFail) throw new Error('Tabs API unavailable');
      return [{ id: 10 }];
    },
  });

  // Neither syncTab nor syncActiveTabs should reject.
  await assert.doesNotReject(() => controller.syncTab(10));
  await assert.doesNotReject(() => controller.syncActiveTabs());
  assert.deepEqual(appliedTexts, []);

  // Failed attempt did not poison cache: subsequent sync succeeds.
  shouldFail = false;
  await controller.syncActiveTabs();
  assert.deepEqual(appliedTexts, ['1']);
});
