import type { MediaItem, TabState } from '../core/model.ts';
import { audioOnly, directOutput } from '../core/classify.ts';
import type { DownloadFailureStage, DownloadJob, DownloadStartRequest } from '../downloads/model.ts';
import type { ClearHistoryOutcome, JobOutcome, ShowOutcome } from '../downloads/coordinator.ts';
import { httpUrl, safeFilename, text } from '../downloads/validation.ts';
import { formatBitrate, formatBytePair, formatBytes, formatDuration } from './format.ts';

const stages: Record<DownloadFailureStage, string> = {
  selection: 'Source selection', startup: 'Startup', playlist: 'Playlist resolution',
  media: 'Media retrieval', storage: 'Temporary storage', remux: 'Media processing',
  finalizing: 'MP4 finalization', saving: 'Browser save', cleanup: 'Cleanup',
};

export interface DownloadViewOptions {
  jobs: DownloadJob[];
  start(request: DownloadStartRequest): Promise<JobOutcome>;
  cancel?(jobId: string): Promise<JobOutcome>;
  retry?(jobId: string, requestId: string): Promise<JobOutcome>;
  clearHistory?(): Promise<ClearHistoryOutcome>;
  /** Optional incremental redraw hook (e.g. popup controller's renderDownloadState). */
  redraw?(): void;
  show?(jobId: string): Promise<ShowOutcome>;
  /** Small, bounded intent metadata survives a popup closing during a lost RPC response. */
  intentStorage?: Pick<Storage, 'getItem' | 'setItem'>;
}
interface FormState { filename: string; variantId?: string; }
interface Intent { key: string; id: string; jobId?: string; }
interface ViewState {
  forms: Map<string, FormState>; intents: Intent[]; pending: Set<string>;
  accepted: Set<string>; errors: Map<string, string>;
  openDownloads: boolean;
  options: DownloadViewOptions;
  updaters: Map<HTMLElement, () => void>;
  redraw(): void;
}
const states = new WeakMap<HTMLElement, ViewState>();
const intentKey = 'popupDownloadIntents-v1';
const active = new Set(['queued', 'resolving', 'processing', 'ready-to-save', 'saving']);
function safelySettled(job: DownloadJob): boolean {
  return !active.has(job.phase) && !job.attachment && !job.tempFile &&
    job.failure?.code !== 'download-save-uncertain' &&
    (!job.saveIntent || job.browserDownloadId !== undefined);
}

function element(document: Document, tag: string, text?: string, className?: string): HTMLElement {
  const value = document.createElement(tag);
  if (text !== undefined) value.textContent = text;
  if (className) value.className = className;
  return value;
}
function sourceKey(tab: TabState, item: MediaItem): string {
  return JSON.stringify([tab.id, tab.epoch, item.id, item.instance ?? 0]);
}
function unavailable(item: MediaItem, tab: TabState): string | undefined {
  if (item.type === 'blob' || !httpUrl(item.url)) return 'A local blob is not a downloadable remote source.';
  if (item.type === 'direct' && !directOutput(item)) return 'Only confirmed, complete MP4, WebM, and supported audio files can be saved directly.';
  if (item.type !== 'hls' && item.type !== 'dash' && item.type !== 'direct') return 'Downloads support HLS, DASH VOD, and direct MP4, WebM, and supported audio files.';
  if (!item.frameIds.some(frame => item.documentIds.includes(tab.documents[frame]))) return 'The source document is no longer available. Rescan the page.';
  if (item.type === 'direct') return;
  const protocol = item.type === 'dash' ? 'DASH' : 'HLS';
  if (item.status !== 'confirmed') return `Confirm the ${protocol} source before downloading.`;
  if (audioOnly(item)) return `Audio-only ${protocol} playlists are not supported yet.`;
  if (item.protected === true) return 'Protected media is not supported.';
  if (item.protected !== false) return 'Source protection has not been checked yet.';
  if (item.live === true) return `Live ${protocol} is not supported; a complete VOD source is required.`;
  const hasVideo = item.type === 'dash'
    ? item.variants.some(v => v.kind === 'video' && (v.url === undefined || httpUrl(v.url)))
    : !item.variants.length || item.variants.some(v => v.kind === 'video' && httpUrl(v.url));
  if (!hasVideo) return 'No supported video rendition was confirmed.';
}
function getState(target: HTMLElement, options: DownloadViewOptions, redraw: () => void): ViewState {
  let state = states.get(target);
  if (!state) {
    let intents: Intent[] = [];
    try {
      const stored: unknown = JSON.parse(options.intentStorage?.getItem(intentKey) ?? '[]');
      if (Array.isArray(stored)) intents = stored.filter((v): v is Intent => v && typeof v.key === 'string' && v.key.length <= 40_000 && typeof v.id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v.id) && (v.jobId === undefined || text(v.jobId, 128))).slice(-50);
    } catch { /* Unavailable browser UI storage falls back to the current popup lifetime. */ }
    state = { forms: new Map(), intents, openDownloads: false, pending: new Set(), accepted: new Set(), errors: new Map(), options, updaters: new Map(), redraw };
    states.set(target, state);
  }
  state.options = options;
  state.redraw = redraw;
  return state;
}
function persistIntents(state: ViewState, options: DownloadViewOptions): void {
  try { options.intentStorage?.setItem(intentKey, JSON.stringify(state.intents)); } catch { /* Memory still protects double clicks. */ }
}
function requestId(state: ViewState, key: string, options: DownloadViewOptions, renew = false): string {
  if (renew) {
    state.intents = state.intents.filter(intent => intent.key !== key);
    state.accepted.delete(key);
  }
  const previous = state.intents.find(intent => intent.key === key);
  if (previous) return previous.id;
  const id = crypto.randomUUID();
  state.intents = [...state.intents, { key, id }].slice(-50);
  persistIntents(state, options);
  return id;
}
async function perform(state: ViewState, key: string, action: () => Promise<JobOutcome>, acknowledged?: (job: DownloadJob) => void): Promise<void> {
  if (state.pending.has(key)) return;
  state.pending.add(key); state.errors.delete(key); state.redraw();
  try {
    const outcome = await action();
    if (outcome.ok) { state.accepted.add(key); acknowledged?.(outcome.job); }
    else state.errors.set(key, `${outcome.error.code}: ${outcome.error.message}`);
  } catch {
    state.errors.set(key, 'The response was lost. Try the same action again to check its result safely.');
  } finally { state.pending.delete(key); state.redraw(); }
}
function feedback(document: Document, state: ViewState, key: string): HTMLElement {
  const message = element(document, 'p', state.errors.get(key), 'error');
  message.setAttribute('role', 'status');
  return message;
}

export function downloadView(target: HTMLElement, options: DownloadViewOptions, redraw: () => void) {
  const document = target.ownerDocument;
  const state = getState(target, options, redraw);
  return {
    updateSources(): void {
      for (const [el, update] of state.updaters) {
        if (!el.isConnected) { state.updaters.delete(el); continue; }
        update();
      }
    },
    source(item: MediaItem, tab: TabState): HTMLElement {
      const section = element(document, 'section', undefined, 'download-controls');
      const reason = unavailable(item, tab);
      if (reason) { section.append(element(document, 'p', reason, 'download-unavailable muted')); return section; }
      const direct = item.type === 'direct';
      const output = direct ? (directOutput(item) ?? 'mp4') : 'mp4';
      const key = sourceKey(tab, item);
      const variants = item.variants.filter(v => item.type === 'dash'
        ? v.kind === 'video' && (v.url === undefined || httpUrl(v.url))
        : v.kind === 'video' && httpUrl(v.url))
        .sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
      const form = state.forms.get(key) ?? { filename: safeFilename(item.title || tab.title || (audioOnly(item) ? 'audio' : 'video'), output), variantId: variants[0]?.id };
      state.forms.set(key, form);
      const selectedUnavailable = () => form.variantId !== undefined && !variants.some(v => v.id === form.variantId);
      const filenameLabel = element(document, 'label', 'Filename');
      const filename = element(document, 'input') as HTMLInputElement;
      filename.type = 'text'; filename.maxLength = 255; filename.value = form.filename;
      filename.dataset.control = key + ':filename'; filename.setAttribute('aria-label', `${output.toUpperCase()} filename`);
      filename.addEventListener('input', () => { form.filename = filename.value; updateControls(); });
      filenameLabel.append(filename);
      const rename = element(document, 'details', undefined, 'rename') as HTMLDetailsElement;
      rename.append(element(document, 'summary', 'Rename'), filenameLabel);
      const qualityLabel = element(document, 'label', undefined, 'quality');
      const quality = element(document, 'select') as HTMLSelectElement;
      quality.dataset.control = key + ':quality'; quality.setAttribute('aria-label', 'Video quality');
      if (selectedUnavailable()) {
        const unavailable = element(document, 'option', 'Selected quality (unavailable)') as HTMLOptionElement;
        unavailable.value = form.variantId!; unavailable.selected = true; quality.append(unavailable);
      }
      for (const variant of variants) {
        const option = element(document, 'option', variant.height ? `${variant.height}p` : variant.bandwidth ? formatBitrate(variant.bandwidth) : 'Source quality') as HTMLOptionElement;
        option.value = variant.id; option.selected = variant.id === form.variantId; quality.append(option);
      }
      quality.addEventListener('change', () => { form.variantId = quality.value || undefined; updateControls(); });
      if (!direct && (variants.length || selectedUnavailable())) { qualityLabel.append(quality); section.append(qualityLabel); }
      const selectionMessage = element(document, 'p', undefined, 'download-unavailable muted');
      selectionMessage.setAttribute('role', 'status');
      const button = element(document, 'button', 'Download', 'download-start') as HTMLButtonElement;
      button.type = 'button'; button.dataset.control = key + ':download';
      const intent = () => JSON.stringify(['start', key, form.variantId, form.filename]);
      const errorFeedback = feedback(document, state, intent());
      function intentStatus() {
        const currentOptions = state.options;
        const current = intent();
        const known = state.intents.find(i => i.key === current);
        const previous = known && currentOptions.jobs.find(job => known.jobId ? job.id === known.jobId : job.requestId === known.id);
        const videoUrl = variants.find(variant => variant.id === form.variantId)?.url;
        const unsettled = !!previous && !safelySettled(previous) || currentOptions.jobs.some(job =>
          job.selection.sourceUrl === item.url &&
          (item.type === 'dash'
            ? job.selection.requestedVariantId === form.variantId
            : (!videoUrl || job.selection.videoUrl === videoUrl)) &&
          !safelySettled(job));
        return { accepted: state.accepted.has(current) || !!known?.jobId || !!previous, renewable: !!previous && safelySettled(previous) && !unsettled, unsettled };
      }
      function updateControls() {
        const currentOptions = state.options;
        const current = intent();
        const { accepted, renewable, unsettled } = intentStatus();
        button.disabled = state.pending.has(current) || unsettled || accepted && !renewable || !form.filename.trim() || selectedUnavailable();
        // History may be below the popup viewport. Show the relevant error in
        // place, including after a popup reopen or a retry started in history.
        let latest: DownloadJob | undefined;
        for (const job of currentOptions.jobs) {
          const s = job.selection;
          if (s.tabId === tab.id && s.epoch === tab.epoch && s.mediaId === item.id &&
              s.instance === (item.instance ?? 0) && s.requestedVariantId === form.variantId &&
              (!latest || job.createdAt >= latest.createdAt)) latest = job;
        }
        const failure = latest?.phase === 'failed' || latest?.phase === 'interrupted' ? latest.failure : undefined;
        selectionMessage.className = failure ? 'download-unavailable error' : 'download-unavailable muted';
        selectionMessage.textContent = selectedUnavailable() ? 'Selected quality is no longer confirmed. Choose an available rendition.' :
          failure?.message ?? '';
        button.textContent = state.pending.has(current) ? 'Starting…' : renewable ? 'Download again' : accepted ? 'Download started' : 'Download';
        errorFeedback.textContent = state.errors.get(current) ?? '';
      }
      updateControls();
      state.updaters.set(section, updateControls);
      button.addEventListener('click', () => {
        const current = intent();
        if (button.disabled || state.pending.has(current)) return;
        const currentOptions = state.options;
        state.openDownloads = true;
        // Renew only on this explicit click after the matching request has safely settled.
        const request: DownloadStartRequest = { requestId: requestId(state, current, currentOptions, intentStatus().renewable), tabId: tab.id, epoch: tab.epoch,
          mediaId: item.id, instance: item.instance ?? 0, filename: form.filename, ...(form.variantId ? { variantId: form.variantId } : {}) };
        void perform(state, current, async () => {
          try {
            const outcome = await currentOptions.start(request);
            if (!outcome.ok && state.openDownloads) state.openDownloads = false;
            return outcome;
          } catch (error) {
            if (state.openDownloads) state.openDownloads = false;
            throw error;
          }
        }, job => {
          const accepted = state.intents.find(intent => intent.key === current && intent.id === request.requestId);
          if (accepted) { accepted.jobId = job.id; persistIntents(state, state.options); }
        });
      });
      filename.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        rename.open = false;
        rename.removeAttribute('open');
        if (!button.disabled) button.click();
      });
      section.append(button, selectionMessage, errorFeedback, rename);
      return section;
    },
    jobs(tab?: TabState): HTMLElement {
      const section = element(document, 'details', undefined, 'download-jobs') as HTMLDetailsElement;
      if (state.openDownloads) {
        section.open = true;
        section.setAttribute('open', '');
        state.openDownloads = false;
      }
      const summary = element(document, 'summary', 'Downloads');
      const running = options.jobs.filter(job => active.has(job.phase)).length;
      const failed = options.jobs.filter(job => job.phase === 'failed' || job.phase === 'interrupted').length;
      const counts = [running && `${running} active`, failed && `${failed} failed`].filter(Boolean);
      summary.append(element(document, 'span', counts.join(' · ') || String(options.jobs.length)));
      section.append(summary);
      const clearable = options.jobs.filter(safelySettled).length;
      if (options.clearHistory && clearable > 0) {
        const clearKey = 'downloads:clear';
        const bar = element(document, 'div', undefined, 'download-jobs-bar');
        const meta = running ? `${running} active · ${clearable} finished` : `${clearable} finished`;
        bar.append(element(document, 'span', meta, 'download-jobs-meta'));
        const clearButton = element(document, 'button', state.pending.has(clearKey) ? 'Clearing…' : 'Clear', 'download-clear') as HTMLButtonElement;
        clearButton.type = 'button';
        clearButton.dataset.control = clearKey;
        clearButton.setAttribute('aria-label', 'Clear finished downloads');
        clearButton.disabled = state.pending.has(clearKey);
        clearButton.addEventListener('click', () => {
          const clearHistory = state.options.clearHistory;
          if (clearButton.disabled || state.pending.has(clearKey) || !clearHistory) return;
          state.pending.add(clearKey);
          state.errors.delete(clearKey);
          state.redraw();
          void clearHistory().then(outcome => {
            if (outcome.ok) {
              const clearedJobIds = new Set(outcome.clearedIds);
              const clearedReqIds = new Set(outcome.clearedRequestIds);
              const kept: Intent[] = [];
              for (const entry of state.intents) {
                const matched = (entry.jobId && clearedJobIds.has(entry.jobId)) || clearedReqIds.has(entry.id);
                if (matched) state.accepted.delete(entry.key);
                else kept.push(entry);
              }
              if (kept.length !== state.intents.length) {
                state.intents = kept;
                persistIntents(state, state.options);
              }
            } else {
              state.errors.set(clearKey, `${outcome.error.code}: ${outcome.error.message}`);
            }
          }, () => {
            state.errors.set(clearKey, 'Could not clear download history. Try again.');
          }).finally(() => {
            state.pending.delete(clearKey);
            state.redraw();
          });
        });
        bar.append(clearButton);
        section.append(bar, feedback(document, state, clearKey));
      }
      // A history record always owns its immutable selection, including after navigation or tab changes.
      const jobs = [...options.jobs].sort((a, b) => b.createdAt - a.createdAt);
      if (!jobs.length) section.append(element(document, 'p', 'No downloads yet.', 'muted'));
      for (const job of jobs) {
        const article = element(document, 'article', undefined, 'download-job'); article.dataset.jobId = job.id;
        article.dataset.phase = job.phase;
        const sameSource = tab?.id === job.selection.tabId && tab.epoch === job.selection.epoch &&
          (tab.media[job.selection.mediaId]?.instance ?? 0) === job.selection.instance && !!tab.media[job.selection.mediaId];
        const outputLabel = job.selection.output.toUpperCase();
        article.append(element(document, 'h3', job.selection.filename));
        article.append(element(document, 'p', `${sameSource ? 'Current source' : 'Earlier / other source'} · ${outputLabel}${job.selection.height ? ` · ${job.selection.height}p` : ''}`, 'muted'));
        const technical = element(document, 'details', undefined, 'job-details');
        technical.append(element(document, 'summary', 'Download details'),
          element(document, 'p', `Job ${job.id} · Tab ${job.selection.tabId} · ${job.selection.direct ? `Direct ${outputLabel}` : job.selection.protocol === 'dash' ? 'DASH to MP4' : 'HLS to MP4'}${job.selection.height ? ` · ${job.selection.height}p` : ''}`, 'muted'));
        const phase = job.phase === 'processing' && job.progress.phase === 'finalizing' ? `Finalizing ${outputLabel}` : {
          queued: 'Queued', resolving: job.selection.direct ? 'Preparing file' : job.selection.protocol === 'dash' ? 'Resolving DASH' : 'Resolving HLS', processing: job.selection.direct ? 'Copying media' : 'Processing media', 'ready-to-save': 'Preparing browser save',
          saving: 'Saving in Chrome', complete: 'Saved by Chrome', canceled: 'Canceled', interrupted: 'Interrupted', failed: 'Failed',
        }[job.phase];
        article.append(element(document, 'p', phase, 'job-phase'));
        const p = job.progress;
        const size = p.estimatedMediaBytes ? `Estimated media size: ${formatBytes(p.estimatedMediaBytes)}` :
          job.phase === 'complete' ? `Saved size: ${formatBytes(p.outputBytes)}` : 'Total size unknown';
        technical.append(element(document, 'p', `Media read: ${formatBytes(p.inputBytes)} · ${outputLabel} written: ${formatBytes(p.outputBytes)} · ${size}`, 'muted'));
        if (p.seconds !== undefined && p.duration !== undefined && p.duration > 0) {
          const current = Math.max(0, Math.min(p.seconds, p.duration));
          const pct = Math.min(100, Math.max(0, Math.round((p.seconds / p.duration) * 100)));
          const progress = element(document, 'progress') as HTMLProgressElement;
          progress.max = p.duration; progress.value = current; progress.setAttribute('aria-label', 'Media time processed');
          article.append(progress, element(document, 'p', `${pct}% · ${formatDuration(current)} / ${formatDuration(p.duration)}`, 'job-progress muted'));
        } else if (p.estimatedMediaBytes !== undefined && p.estimatedMediaBytes > 0 && (active.has(job.phase) || p.outputBytes > 0)) {
          const done = Math.max(0, Math.min(p.outputBytes, p.estimatedMediaBytes));
          const pct = Math.min(100, Math.max(0, Math.round((p.outputBytes / p.estimatedMediaBytes) * 100)));
          const progress = element(document, 'progress') as HTMLProgressElement;
          progress.max = p.estimatedMediaBytes; progress.value = done; progress.setAttribute('aria-label', 'Media bytes copied');
          article.append(progress, element(document, 'p', `${pct}% · ${formatBytePair(done, p.estimatedMediaBytes)}`, 'job-progress muted'));
        } else if (job.phase === 'resolving' || job.phase === 'processing' || job.phase === 'ready-to-save' || job.phase === 'saving') {
          const progress = element(document, 'progress') as HTMLProgressElement;
          progress.setAttribute('aria-label', 'Download progress');
          article.append(progress);
          if (p.outputBytes > 0 || p.inputBytes > 0) {
            const label = p.outputBytes > 0 ? `${formatBytes(p.outputBytes)} downloaded` : `${formatBytes(p.inputBytes)} read`;
            article.append(element(document, 'p', label, 'job-progress muted'));
          }
        }
        if (job.failure) {
          article.append(element(document, 'p', job.failure.message, 'error'));
          const {stage, httpStatus, code} = job.failure;
          technical.append(element(document, 'p', [stage && stages[stage], httpStatus && `HTTP ${httpStatus}`, code]
            .filter(Boolean).join(' · '), 'muted'));
        }
        if (job.phase === 'complete') {
          article.append(element(document, 'p', 'Chrome completed the file save.', 'muted'));
          if (job.browserDownloadId !== undefined && options.show) {
            const key = JSON.stringify(['show', job.id]);
            const button = element(document, 'button', state.pending.has(key) ? 'Opening…' : 'Show in folder', 'download-show') as HTMLButtonElement;
            button.type = 'button';
            button.dataset.control = key;
            button.disabled = state.pending.has(key);
            button.addEventListener('click', () => {
              if (button.disabled || state.pending.has(key)) return;
              state.pending.add(key);
              state.errors.delete(key);
              state.redraw();
              void (async () => {
                try {
                  const outcome = await options.show!(job.id);
                  if (!outcome.ok) state.errors.set(key, `${outcome.error.code}: ${outcome.error.message}`);
                } catch {
                  state.errors.set(key, 'Could not open the downloaded file in its folder.');
                } finally {
                  state.pending.delete(key);
                  state.redraw();
                }
              })();
            });
            article.append(button, feedback(document, state, key));
          }
        }
        const cleanupPending = !active.has(job.phase) && !!(job.attachment || job.tempFile);
        if (cleanupPending) article.append(element(document, 'p', 'Finishing resource cleanup. Retry becomes available when cleanup completes.', 'muted'));
        const blocked = cleanupPending || job.failure?.code === 'download-save-uncertain';
        const cancel = active.has(job.phase) && options.cancel;
        const retry = !active.has(job.phase) && job.phase !== 'complete' && options.retry;
        if (cancel || retry) {
          const key = JSON.stringify([cancel ? 'cancel' : 'retry', job.id]);
          const button = element(document, 'button', cancel ? 'Cancel' : 'Retry') as HTMLButtonElement;
          button.type = 'button'; button.className = cancel ? 'download-cancel' : 'download-retry'; button.dataset.control = key;
          button.disabled = blocked || state.pending.has(key) || state.accepted.has(key);
          button.addEventListener('click', () => {
            if (button.disabled) return;
            const currentOptions = state.options;
            void perform(state, key, () => cancel ? currentOptions.cancel!(job.id) : currentOptions.retry!(job.id, requestId(state, key, currentOptions)));
          });
          article.append(button, feedback(document, state, key));
        }
        article.append(technical);
        section.append(article);
      }
      return section;
    },
  };
}
