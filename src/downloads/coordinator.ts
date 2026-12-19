import type { DownloadJob, DownloadSelection, DownloadStartRequest } from './model.ts';
import type { DownloadHost, HostStatus } from './host-protocol.ts';
import type { DownloadAttachment } from './transport.ts';
import { DownloadStore, isTerminalPhase } from './store.ts';
import { downloadFailure, failureMessage } from './errors.ts';

export type JobOutcome =
  | { ok: true; job: DownloadJob }
  | { ok: false; error: { code: string; message: string }; job?: DownloadJob };

export type ClearHistoryOutcome =
  | { ok: true; jobs: DownloadJob[]; clearedIds: string[]; clearedRequestIds: string[] }
  | { ok: false; error: { code: string; message: string }; jobs?: DownloadJob[] };

export interface BrowserTransfer {
  id: number;
  url: string;
  state: 'in_progress' | 'complete' | 'interrupted';
}

export interface CoordinatorDependencies {
  store: DownloadStore;
  select(request: DownloadStartRequest): Promise<DownloadSelection>;
  validate(selection: DownloadSelection): Promise<boolean>;
  host: DownloadHost;
  currentEpoch?(tabId: number): Promise<number | undefined>;
  /** Offscreen wake survives service-worker suspension; zero cancels the pending wake. */
  scheduleRecovery?(delayMs: number): void | Promise<void>;
  attach(attachment: DownloadAttachment): Promise<void>;
  detach(job: DownloadJob): Promise<boolean>;
  browser: {
    save(job: DownloadJob): Promise<number>;
    search(job: DownloadJob): Promise<BrowserTransfer[]>;
    cancel(id: number): Promise<void>;
  };
  uuid?: () => string;
  capability?: () => string;
  now?: () => number;
}

export function trustedPopup(
  sender: chrome.runtime.MessageSender,
  runtimeId: string,
  popupUrl: string,
): boolean {
  return sender.id === runtimeId && !sender.tab && sender.url === popupUrl;
}

/** Locks order metadata/lifecycle actions; the read-only document validator never takes this lock. */
export function createDownloadCoordinator(deps: CoordinatorDependencies) {
  const now = deps.now ?? Date.now;
  const uuid = deps.uuid ?? (() => crypto.randomUUID());
  let tail = Promise.resolve();
  let recoveryDelay = 500;

  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work);
    tail = next.then(() => {}, () => {});
    return next;
  };

  const error = (code: string, job?: DownloadJob): JobOutcome => ({
    ok: false,
    error: {
      code,
      message:
        code === 'download-cleanup-pending'
          ? 'Download cleanup is still waiting for resource settlement. Recovery will retry automatically.'
          : failureMessage(code) ?? code.replaceAll('-', ' '),
    },
    ...(job ? { job } : {}),
  });

  const readJob = async (id: string) => (await deps.store.read()).jobs.find(job => job.id === id);

  async function patch(id: string, update: (job: DownloadJob) => void) {
    // All coordinator mutations hold serial(). Do not emit storage changes for a readonly refresh.
    const current = await readJob(id);
    if (!current) throw Error('download-job-missing');
    const next = structuredClone(current);
    update(next);
    if (JSON.stringify(next) === JSON.stringify(current)) return current;
    next.updatedAt = Math.max(now(), next.createdAt);
    const state = await deps.store.dispatch(currentState => ({
      ...currentState,
      jobs: currentState.jobs.map(job => (job.id === id ? next : job)),
    }));
    return state.jobs.find(job => job.id === id)!;
  }

  async function cleanup(job: DownloadJob): Promise<boolean> {
    // A host that never accepted run could not issue any page-side media reads.
    const unstarted =
      !!job.attachment &&
      (await deps.host.status()).some(status => status.jobId === job.id && !status.started);
    await deps.host.cancel(job.id);
    if (job.attachment) {
      if (!unstarted && !(await deps.detach(job))) {
        await patch(job.id, draft => {
          draft.failure ??= {
            code: 'download-cleanup-pending',
            stage: 'cleanup',
            message: 'Download cleanup is still waiting for resource settlement.',
          };
        });
        return false;
      }
      await deps.host.confirm(job.id, job.attachment.capability);
      job = await patch(job.id, draft => {
        delete draft.attachment;
      });
    }
    await deps.host.release(job);
    await patch(job.id, draft => {
      delete draft.tempFile;
      if (draft.failure?.code === 'download-cleanup-pending') {
        delete draft.failure;
      }
    });
    return true;
  }

  async function finish(
    job: DownloadJob,
    phase: 'complete' | 'failed' | 'interrupted' | 'canceled',
    code?: string,
    status?: HostStatus,
  ) {
    // A failure notification may be the first snapshot after a worker flush. Persist it before releasing the host.
    job = await patch(job.id, draft => {
      if (status?.progress) draft.progress = status.progress;
      if (code) draft.failure = downloadFailure(code, status?.stage);
      draft.phase = phase;
    });
    return await cleanup(job);
  }

  async function browserState(job: DownloadJob): Promise<void> {
    const matches = await deps.browser.search(job);
    if (matches.length !== 1) {
      await patch(job.id, draft => {
        draft.phase = 'interrupted';
        draft.failure = {
          code: 'download-save-uncertain',
          stage: 'saving',
          message:
            'Chrome save outcome is unknown. Resources are retained until its exact transfer can be reconciled.',
        };
      });
      return;
    }
    const item = matches[0]!;
    if (job.browserDownloadId !== item.id) {
      job = await patch(job.id, draft => {
        draft.browserDownloadId = item.id;
        draft.phase = 'saving';
      });
    }
    if (item.state === 'complete') {
      await finish(job, 'complete');
    } else if (item.state === 'interrupted') {
      await finish(job, 'interrupted', 'download-browser-interrupted');
    }
  }

  async function reconcileInner(): Promise<void> {
    let jobs = (await deps.store.read()).jobs;
    if (deps.store.error?.startsWith('Invalid or unavailable')) {
      throw Error('download-metadata-unavailable');
    }

    for (const job of jobs.filter(
      entry => isTerminalPhase(entry.phase) && entry.failure?.code === 'download-save-uncertain',
    )) {
      const matches = await deps.browser.search(job);
      if (matches.length !== 1) return;
      const transfer = matches[0]!;
      const recovered = await patch(job.id, draft => {
        draft.browserDownloadId = transfer.id;
        draft.phase = 'saving';
        delete draft.failure;
      });
      if (transfer.state === 'complete') {
        await finish(recovered, 'complete');
      } else if (transfer.state === 'interrupted') {
        await finish(recovered, 'interrupted', 'download-browser-interrupted');
      }
    }

    jobs = (await deps.store.read()).jobs;
    // Unsettled old identities block all replacement IO, including after a host/browser restart.
    for (const job of jobs.filter(
      entry =>
        isTerminalPhase(entry.phase) &&
        (entry.attachment || entry.tempFile || entry.failure?.code === 'download-cleanup-pending'),
    )) {
      if (!(await cleanup(job))) return;
    }

    const statuses = await deps.host.status();
    jobs = (await deps.store.read()).jobs;
    const active = jobs.find(job => !isTerminalPhase(job.phase) && job.phase !== 'queued');
    if (active) {
      if (active.saveIntent || active.browserDownloadId !== undefined) {
        await browserState(active);
      } else {
        const status = statuses.find(entry => entry.jobId === active.id);
        if (!status) {
          await finish(active, 'interrupted', 'download-host-lost');
        } else if (!status.started) {
          await finish(active, 'interrupted', 'download-bootstrap-interrupted');
        } else if (status.phase === 'failed') {
          await finish(
            active,
            status.error === 'download-worker-lost' ? 'interrupted' : 'failed',
            status.error ?? 'download-processing-failed',
            status,
          );
        } else if (status.phase === 'ready-to-save' && status.objectUrl && status.tempFile) {
          const job = await patch(active.id, draft => {
            draft.phase = 'ready-to-save';
            draft.tempFile = status.tempFile;
            draft.saveIntent = { objectUrl: status.objectUrl!, attemptedAt: now() };
            if (status.progress) draft.progress = status.progress;
          });
          // Intent is durable before the external side effect. Any uncertainty is reconciled, never replayed.
          let browserId: number;
          try {
            browserId = await deps.browser.save(job);
          } catch {
            await browserState(job);
            return;
          }
          const saving = await patch(job.id, draft => {
            draft.browserDownloadId = browserId;
            draft.phase = 'saving';
          });
          await browserState(saving);
        } else if (status.progress || status.phase === 'processing') {
          await patch(active.id, draft => {
            draft.phase = status.phase === 'processing' ? 'processing' : 'resolving';
            if (status.progress) draft.progress = status.progress;
          });
        }
      }
    }

    jobs = (await deps.store.read()).jobs;
    if (
      jobs.some(
        job =>
          (!isTerminalPhase(job.phase) && job.phase !== 'queued') ||
          (isTerminalPhase(job.phase) && job.attachment),
      )
    ) {
      return;
    }

    const queued = jobs.find(job => job.phase === 'queued');
    if (!queued) {
      await deps.host.sweep(jobs.flatMap(job => (job.tempFile ? [job.tempFile] : [])));
      return;
    }

    if (!(await deps.validate(queued.selection))) {
      await finish(queued, 'failed', 'download-stale-selection');
      return reconcileInner();
    }

    let job = await patch(queued.id, draft => {
      draft.phase = 'resolving';
      draft.tempFile = `${draft.id}.mp4`;
      draft.attachment = {
        jobId: draft.id,
        capability: deps.capability?.() ?? crypto.randomUUID() + crypto.randomUUID(),
        tabId: draft.selection.tabId,
        frameId: draft.selection.frameId,
        documentId: draft.selection.documentId,
      };
    });

    let attachAttempted = false;
    try {
      const attachment = await deps.host.prepare(job);
      attachAttempted = true;
      await deps.attach(attachment);
      await deps.host.run(job.id);
    } catch {
      // No producer can know this capability until attach is invoked, even if prepare lost its reply.
      if (!attachAttempted) {
        job = await patch(job.id, draft => {
          delete draft.attachment;
        });
      }
      if (await finish(job, 'failed', 'download-host-start-failed')) {
        return reconcileInner();
      }
    }
  }

  async function clearOldFailures() {
    if (!deps.currentEpoch) return;
    const failures = (await deps.store.read()).jobs.filter(
      job =>
        (job.phase === 'failed' || job.phase === 'interrupted') &&
        !job.attachment &&
        !job.tempFile &&
        job.failure?.code !== 'download-save-uncertain' &&
        (!job.saveIntent || job.browserDownloadId !== undefined),
    );
    if (!failures.length) return;
    const epochs = new Map(
      await Promise.all(
        [...new Set(failures.map(job => job.selection.tabId))].map(
          async tabId => [tabId, await deps.currentEpoch!(tabId)] as const,
        ),
      ),
    );
    const removed = new Set(
      failures
        .filter(
          job =>
            epochs.get(job.selection.tabId) !== undefined &&
            epochs.get(job.selection.tabId) !== job.selection.epoch,
        )
        .map(job => job.id),
    );
    // Unsettled records retain cleanup authority; only durably settled failures can disappear.
    if (removed.size) {
      await deps.store.dispatch(state => ({
        ...state,
        jobs: state.jobs.filter(job => !removed.has(job.id)),
      }));
    }
  }

  const reconcile = () =>
    serial(async () => {
      let failure: { code: string; message: string } | undefined;
      try {
        await reconcileInner();
        await clearOldFailures();
      } catch {
        failure = {
          code: 'download-reconcile-failed',
          message: 'Download reconciliation failed. Cleanup will be retried.',
        };
      }
      let jobs: DownloadJob[] = [];
      try {
        jobs = (await deps.store.read()).jobs;
      } catch {
        failure ??= {
          code: 'download-reconcile-failed',
          message: 'Download metadata could not be read. Recovery will be retried.',
        };
      }
      if (deps.scheduleRecovery) {
        const pending =
          !!failure ||
          jobs.some(
            job =>
              !isTerminalPhase(job.phase) ||
              job.attachment ||
              job.tempFile ||
              job.failure?.code === 'download-save-uncertain',
          );
        try {
          await deps.scheduleRecovery(pending ? recoveryDelay : 0);
          recoveryDelay = pending ? Math.min(recoveryDelay * 2, 5000) : 500;
        } catch {
          failure ??= {
            code: 'download-recovery-schedule-failed',
            message: 'Download recovery could not be scheduled. Reopen the popup to retry cleanup.',
          };
        }
      }
      return failure ? { ok: false as const, error: failure, jobs } : { ok: true as const, jobs };
    });

  const kick = () => {
    void reconcile();
  };

  async function start(request: DownloadStartRequest): Promise<JobOutcome> {
    const outcome = await serial(async (): Promise<JobOutcome> => {
      try {
        const jobs = (await deps.store.read()).jobs;
        if (deps.store.error) return error('download-metadata-unavailable');
        const existing = jobs.find(job => job.requestId === request?.requestId);
        if (existing) return { ok: true, job: existing };
        const selection = await deps.select(request);
        if (!(await deps.validate(selection))) return error('download-stale-selection');
        const same = jobs.find(
          job =>
            !isTerminalPhase(job.phase) &&
            job.selection.sourceUrl === selection.sourceUrl &&
            job.selection.videoUrl === selection.videoUrl &&
            job.selection.audioUrl === selection.audioUrl,
        );
        if (same) return { ok: true, job: same };
        if (jobs.filter(job => job.phase === 'queued').length >= 2) {
          return error('download-queue-full');
        }
        const time = now();
        const job: DownloadJob = {
          version: 1,
          id: uuid(),
          requestId: request.requestId,
          selection,
          phase: 'queued',
          createdAt: time,
          updatedAt: time,
          progress: { phase: 'processing', inputBytes: 0, outputBytes: 0 },
        };
        await deps.store.dispatch(state => ({ ...state, jobs: [...state.jobs, job] }));
        return { ok: true, job };
      } catch {
        return error('download-start-failed');
      }
    });
    if (outcome.ok) kick();
    return outcome;
  }

  async function cancel(id: string): Promise<JobOutcome> {
    const result = await serial(async (): Promise<JobOutcome> => {
      const job = await readJob(id);
      if (!job) return error('download-job-missing');
      try {
        if (job.failure?.code === 'download-save-uncertain') {
          return error('download-save-uncertain', job);
        }
        if (job.saveIntent && !isTerminalPhase(job.phase)) {
          let items = await deps.browser.search(job);
          if (items.length !== 1) return error('download-save-uncertain', job);
          if (items[0]!.state === 'in_progress') {
            await deps.browser.cancel(items[0]!.id);
            items = await deps.browser.search(job);
            if (items.length !== 1 || items[0]!.state === 'in_progress') {
              return error('download-browser-cancel-pending', job);
            }
          }
          if (items[0]!.state === 'complete') {
            if (!(await finish(job, 'complete'))) {
              return error('download-cleanup-pending', await readJob(id));
            }
            return { ok: true, job: (await readJob(id))! };
          }
        }
        if (!isTerminalPhase(job.phase) && !(await finish(job, 'canceled', 'download-canceled'))) {
          return error('download-cleanup-pending', await readJob(id));
        } else if (isTerminalPhase(job.phase) && !(await cleanup(job))) {
          return error('download-cleanup-pending', await readJob(id));
        }
        return { ok: true, job: (await readJob(id))! };
      } catch {
        return error('download-cancel-failed', job);
      }
    });
    kick();
    return result;
  }

  async function retry(id: string, requestId: string): Promise<JobOutcome> {
    try {
      const job = await readJob(id);
      if (!job || !isTerminalPhase(job.phase) || job.phase === 'complete') {
        return error('download-retry-invalid', job);
      }
      if (job.attachment || job.tempFile) return error('download-cleanup-pending', job);
      if (job.saveIntent) {
        const matches = await deps.browser.search(job);
        if (matches.length !== 1 || matches[0]!.state !== 'interrupted') {
          return error('download-save-uncertain', job);
        }
      }
      const selection = job.selection;
      return start({
        requestId,
        tabId: selection.tabId,
        epoch: selection.epoch,
        mediaId: selection.mediaId,
        instance: selection.instance,
        variantId: selection.requestedVariantId,
        filename: selection.filename,
      });
    } catch {
      return error('download-retry-failed');
    }
  }

  const isClearable = (job: DownloadJob) =>
    isTerminalPhase(job.phase) &&
    !job.attachment &&
    !job.tempFile &&
    job.failure?.code !== 'download-save-uncertain' &&
    (!job.saveIntent || job.browserDownloadId !== undefined);

  async function clearHistory(): Promise<ClearHistoryOutcome> {
    return serial(async (): Promise<ClearHistoryOutcome> => {
      try {
        const jobs = (await deps.store.read()).jobs;
        if (deps.store.error) {
          return {
            ok: false,
            error: {
              code: 'download-metadata-unavailable',
              message:
                failureMessage('download-metadata-unavailable') ??
                'Download metadata is unavailable.',
            },
          };
        }
        const removable = jobs.filter(isClearable);
        if (!removable.length) {
          return { ok: true, jobs, clearedIds: [], clearedRequestIds: [] };
        }
        const removed = new Set(removable.map(job => job.id));
        const next = await deps.store.dispatch(state => ({
          ...state,
          jobs: state.jobs.filter(job => !removed.has(job.id)),
        }));
        return {
          ok: true,
          jobs: next.jobs,
          clearedIds: removable.map(job => job.id),
          clearedRequestIds: removable.map(job => job.requestId),
        };
      } catch {
        return {
          ok: false,
          error: { code: 'download-clear-failed', message: 'Could not clear download history.' },
        };
      }
    });
  }

  return {
    start,
    cancel,
    retry,
    clearHistory,
    reconcile,
    async snapshot() {
      return reconcile();
    },
  };
}
