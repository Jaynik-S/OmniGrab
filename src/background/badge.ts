import { audioOnly } from '../core/classify.ts';
import type { MediaItem, Snapshot } from '../core/model.ts';
import type { DownloadPhase, DownloadState } from '../downloads/model.ts';

export interface BadgeState {
  text: string;
  color?: string;
}

export interface BadgeAction {
  setBadgeText(details: { tabId: number; text: string }): Promise<void>;
  setBadgeBackgroundColor(details: { tabId: number; color: string }): Promise<void>;
  setBadgeTextColor?(details: { tabId: number; color: string }): Promise<void>;
}

export interface BadgeControllerDeps {
  readSnapshot: () => Promise<Snapshot>;
  readDownloads: () => Promise<DownloadState>;
  action?: BadgeAction;
  queryActiveTabs?: () => Promise<Array<{ id?: number }>>;
}

export interface BadgeController {
  syncTab(tabId: number, options?: { force?: boolean }): Promise<void>;
  syncActiveTabs(): Promise<void>;
  removeTab(tabId: number): void;
}

const ACTIVE_PHASES = new Set<DownloadPhase>(['queued', 'resolving', 'processing', 'ready-to-save', 'saving']);

function isConfirmedVideo(item: MediaItem): boolean {
  return (
    item.status === 'confirmed' &&
    (item.type === 'direct' || item.type === 'hls' || item.type === 'dash') &&
    /^https?:\/\//i.test(item.url) &&
    !audioOnly(item)
  );
}

export function computeBadgeState(snapshot: Snapshot, downloads: DownloadState, tabId: number): BadgeState {
  const tab = snapshot.tabs[tabId];
  const videoCount = tab ? Object.values(tab.media).filter(isConfirmedVideo).length : 0;

  let activeCount = 0;
  let anyFailed = false;
  let tabFailed = false;
  for (const job of downloads.jobs) {
    if (ACTIVE_PHASES.has(job.phase)) {
      activeCount++;
    } else if (job.phase === 'failed' || job.phase === 'interrupted') {
      anyFailed = true;
      if (job.selection.tabId === tabId && (tab ? job.selection.epoch === tab.epoch : true)) {
        tabFailed = true;
      }
    }
  }

  if (activeCount > 0) return { text: '↓', color: '#2563eb' };
  if (tabFailed || (videoCount === 0 && anyFailed)) return { text: '!', color: '#c62828' };
  if (videoCount > 0) return { text: videoCount > 99 ? '99+' : String(videoCount), color: '#2f6f4e' };
  return { text: '' };
}

export function createBadgeController(deps: BadgeControllerDeps): BadgeController {
  const { readSnapshot, readDownloads } = deps;
  const resolveAction = () => deps.action ?? chrome.action;
  const queryActiveTabs = deps.queryActiveTabs ?? (() => chrome.tabs.query({ active: true }));

  const applied = new Map<number, BadgeState>();
  const pending = new Map<number, Promise<void>>();
  const activeTokens = new Map<number, symbol>();

  const controller: BadgeController = {
    syncTab(tabId: number, options?: { force?: boolean }): Promise<void> {
      const token = Symbol();
      activeTokens.set(tabId, token);
      if (options?.force) applied.delete(tabId);
      const previous = pending.get(tabId) ?? Promise.resolve();
      const run = previous.then(async () => {
        if (activeTokens.get(tabId) !== token) return;
        try {
          const [snapshot, downloads] = await Promise.all([readSnapshot(), readDownloads()]);
          if (activeTokens.get(tabId) !== token) return;
          const next = computeBadgeState(snapshot, downloads, tabId);
          const prev = applied.get(tabId);
          if (!options?.force && prev && prev.text === next.text && prev.color === next.color) return;

          const action = resolveAction();
          await action.setBadgeText({ tabId, text: next.text });
          if (next.text !== '' && next.color) {
            await action.setBadgeBackgroundColor({ tabId, color: next.color });
            if (typeof action.setBadgeTextColor === 'function') {
              await action.setBadgeTextColor({ tabId, color: '#ffffff' });
            }
          }
          if (activeTokens.get(tabId) === token) {
            applied.set(tabId, next);
          }
        } catch {
          // Swallow errors (e.g. tab closed mid-update) so badge updates never break detection or downloads.
        }
      }).finally(() => {
        if (pending.get(tabId) === run) pending.delete(tabId);
        if (activeTokens.get(tabId) === token) activeTokens.delete(tabId);
      });
      pending.set(tabId, run);
      return run;
    },

    async syncActiveTabs(): Promise<void> {
      try {
        const tabs = await queryActiveTabs();
        await Promise.all(
          tabs
            .map(tab => tab.id)
            .filter((tabId): tabId is number => tabId !== undefined)
            .map(tabId => controller.syncTab(tabId)),
        );
      } catch {
        // Swallow query errors so badge sync never disrupts background work.
      }
    },

    removeTab(tabId: number): void {
      applied.delete(tabId);
      activeTokens.delete(tabId);
      pending.delete(tabId);
    },
  };

  return controller;
}
