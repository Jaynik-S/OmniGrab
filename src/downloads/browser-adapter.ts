import type { DownloadJob, DownloadSelection } from './model.ts';
import type { Snapshot } from '../core/model.ts';
import { directOutput } from '../core/classify.ts';
import { selectDownload, validSelection } from './validation.ts';
import type { DownloadHost, HostStatus } from './host-protocol.ts';
import type { DownloadAttachment } from './transport.ts';
import type { BrowserTransfer } from './coordinator.ts';
export function createOffscreenManager(api: {
  contexts(): Promise<boolean>;
  create(): Promise<void>;
  close?(): Promise<void>;
}) {
  let tail: Promise<void> = Promise.resolve();
  let ensuring: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  const enqueue = (work: () => Promise<void>) => {
    const next = tail.then(work, work);
    tail = next.then(
      () => {},
      () => {},
    );
    return next;
  };
  return {
    ensure() {
      if (ensuring && !closing) return ensuring;
      const run = enqueue(async () => {
        try {
          if (!(await api.contexts())) await api.create();
        } finally {
          if (ensuring === run) ensuring = undefined;
        }
      });
      ensuring = run;
      return run;
    },
    close() {
      if (!api.close) return tail;
      if (closing && !ensuring) return closing;
      const run = enqueue(async () => {
        try {
          if (!(await api.contexts())) return;
          try {
            await api.close!();
          } catch (error) {
            if (await api.contexts()) throw error;
          }
        } finally {
          if (closing === run) closing = undefined;
        }
      });
      closing = run;
      return run;
    },
  };
}
export function createBrowserDownloadAdapter(
  readDetection: () => Promise<Snapshot>,
  captureDocument: (selection: DownloadSelection) => () => boolean,
) {
  const hostUrl = chrome.runtime.getURL('offscreen.html');
  const exists = async () =>
    (
      await chrome.runtime.getContexts({
        contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT],
        documentUrls: [hostUrl],
      })
    ).length > 0;
  const manager = createOffscreenManager({
    contexts: exists,
    create: () =>
      chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: [chrome.offscreen.Reason.WORKERS, chrome.offscreen.Reason.BLOBS],
        justification: 'Fetch and remux selected HLS, DASH, or direct media in a local worker and save the finalized file.',
      }),
    close: () => chrome.offscreen.closeDocument(),
  });
  async function call<T>(action: string, fields: Record<string, unknown> = {}): Promise<T> {
    const result = await chrome.runtime.sendMessage({ target: 'download-host', action, ...fields });
    if (!result?.ok) throw Error('download-host-command-failed');
    return result.value as T;
  }
  const host: DownloadHost = {
    status: async () => ((await exists()) ? call<HostStatus[]>('status') : []),
    exists,
    prepare: async (job) => {
      await manager.ensure();
      return call<DownloadAttachment>('prepare', { job });
    },
    run: async (jobId) => {
      await call('run', { jobId });
    },
    cancel: async (jobId) => {
      if (await exists()) await call('cancel', { jobId });
    },
    confirm: async (jobId, capability) => {
      if (await exists()) await call('confirm', { jobId, capability });
    },
    release: async (job) => {
      if (!job.tempFile && !(await exists())) return;
      await manager.ensure();
      await call('release', { job });
    },
    sweep: async (retained) => {
      await manager.ensure();
      await call('sweep', { retained });
    },
    close: async () => {
      await manager.close();
    },
  };
  async function validate(selection: DownloadSelection) {
    try {
      const current = captureDocument(selection);
      if (!current()) return false;
      const state = await readDetection(),
        tab = state.tabs[selection.tabId],
        item = tab?.media[selection.mediaId];
      if (
        !validSelection(selection) ||
        !tab ||
        tab.epoch !== selection.epoch ||
        tab.url !== selection.pageUrl ||
        tab.documents[selection.frameId] !== selection.documentId ||
        !item ||
        item.url !== selection.sourceUrl ||
        (item.instance ?? 0) !== selection.instance ||
        !item.documentIds.includes(selection.documentId)
      )
        return false;
      if (
        selection.direct
          ? directOutput(item) !== selection.output
          : selection.protocol === 'dash'
            ? item.status !== 'confirmed' ||
              item.type !== 'dash' ||
              item.protected !== false ||
              item.live === true
            : item.status !== 'confirmed' ||
              item.type !== 'hls' ||
              item.protected !== false ||
              item.live === true
      )
        return false;
      const frame = await chrome.webNavigation.getFrame({
        tabId: selection.tabId,
        frameId: selection.frameId,
      });
      return current() && frame?.documentId === selection.documentId && frame.documentLifecycle === 'active';
    } catch {
      return false;
    }
  }
  return {
    host,
    validate,
    async scheduleRecovery(delayMs: number) {
      if (!delayMs && !(await exists())) return;
      await manager.ensure();
      await call('schedule-recovery', { delayMs });
    },
    async currentEpoch(tabId: number) {
      const tab = (await readDetection()).tabs[tabId];
      return tab?.documentId ? tab.epoch : undefined;
    },
    select: async (request: Parameters<typeof selectDownload>[1]) =>
      selectDownload(await readDetection(), request),
    async attach(attachment: DownloadAttachment) {
      const s = attachment.selection;
      const receipt = await chrome.tabs.sendMessage(s.tabId, attachment, {
        frameId: s.frameId,
        documentId: s.documentId,
      });
      if (!receipt?.ok) throw Error('download-attach-rejected');
    },
    async detach(job: DownloadJob) {
      const a = job.attachment;
      if (!a) return true;
      try {
        const receipt = await chrome.tabs.sendMessage(
          a.tabId,
          { type: 'download-detach', jobId: a.jobId, capability: a.capability },
          { frameId: a.frameId, documentId: a.documentId },
        );
        if (
          receipt?.ok &&
          receipt.settled === true &&
          receipt.jobId === a.jobId &&
          receipt.capability === a.capability
        )
          return true;
      } catch {
        /* A failed message alone is not proof of document teardown. */
      }
      // Look up the exact old document, including BFCache, rather than its now-reused frame.
      try {
        if (!(await chrome.webNavigation.getFrame({ documentId: a.documentId }))) return true;
      } catch {
        /* Lookup failure is not teardown proof. */
      }
      // A retained/cached document still needs a detach receipt or positive closed-tab proof.
      try {
        return !(await chrome.tabs.query({})).some((tab) => tab.id === a.tabId);
      } catch {
        return false;
      }
    },
    browser: {
      async save(job: DownloadJob) {
        if (!job.saveIntent?.objectUrl.startsWith('blob:' + chrome.runtime.getURL('')))
          throw Error('download-save-origin-invalid');
        return chrome.downloads.download({
          url: job.saveIntent.objectUrl,
          filename: job.selection.filename,
          conflictAction: 'uniquify',
          saveAs: false,
        });
      },
      async search(job: DownloadJob): Promise<BrowserTransfer[]> {
        if (!job.saveIntent) return [];
        const items = await chrome.downloads.search(
          job.browserDownloadId !== undefined
            ? { id: job.browserDownloadId }
            : { url: job.saveIntent.objectUrl },
        );
        return items
          .filter(
            (item) => item.url === job.saveIntent!.objectUrl && item.byExtensionId === chrome.runtime.id,
          )
          .map((item) => ({ id: item.id, url: item.url, state: item.state }));
      },
      async cancel(id: number) {
        await chrome.downloads.cancel(id);
      },
      async show(id: number): Promise<boolean> {
        try {
          const items = await chrome.downloads.search({ id });
          const item = items.find(
            (entry) => entry.id === id && entry.byExtensionId === chrome.runtime.id && entry.exists !== false,
          );
          if (!item) return false;
          chrome.downloads.show(id);
          return true;
        } catch {
          return false;
        }
      },
    },
  };
}
