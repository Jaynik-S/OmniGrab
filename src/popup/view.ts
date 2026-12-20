import { renderPreviews } from './previews.ts';
import { audioOnly, directOutput } from '../core/classify.ts';
import type { MediaItem, TabState, Variant } from '../core/model.ts';
import { downloadView } from './download-view.ts';
import type { DownloadViewOptions } from './download-view.ts';
export interface SnapshotResponse { tab?: TabState; revision: number; error?: string; }

function node(document: Document, tag: string, text?: string, className?: string): HTMLElement {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function durationText(seconds: number): string | undefined {
  if (!Number.isFinite(seconds) || seconds < 0) return;
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total % 3600 / 60);
  const remaining = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${remaining}` : `${minutes}:${remaining}`;
}

function metadata(item: MediaItem): string {
  return [
    item.width && item.height ? `${item.width} × ${item.height}` : undefined,
    item.duration !== undefined ? durationText(item.duration) : undefined,
    item.type === 'direct' && item.bytes !== undefined ? `${item.bytes.toLocaleString()} bytes` : undefined,
    item.live === true ? 'Live' : item.live === false ? 'VOD' : undefined,
    item.protected ? 'Protection signaled' : undefined,
  ].filter(Boolean).join(' · ');
}

function confirmedRemote(item: MediaItem): boolean {
  return item.status === 'confirmed' && ['direct', 'hls', 'dash'].includes(item.type) && /^https?:\/\//i.test(item.url);
}

function variantText(variant: Variant): string {
  return [variant.kind, variant.width && variant.height ? `${variant.width} × ${variant.height}` : variant.height ? `${variant.height}p` : undefined,
    variant.bandwidth ? `${variant.bandwidth.toLocaleString()} bit/s` : undefined, variant.codecs, variant.language,
    variant.url ?? variant.representationId ?? variant.id].filter(Boolean).join(' · ');
}

function renderItem(document: Document, item: MediaItem, tab: TabState | undefined, copy: (url: string) => void, controls?: HTMLElement): HTMLElement {
  const article = node(document, 'article', undefined, 'media');
  article.dataset.sourceKey = item.id;
  const heading = node(document, 'div', undefined, 'row');
  const protocol = item.type === 'hls' || item.type === 'dash' ? item.type.toUpperCase() : item.type === 'blob' ? 'Local blob' : item.type === 'unknown' ? 'Page declaration' : item.type;
  const video = confirmedRemote(item) && !audioOnly(item);
  const name = item.filename || item.title || tab?.title || 'Media source';
  const description = node(document, 'div', undefined, 'description');
  const title = node(document, 'h3', name);
  title.title = name;
  description.append(title);
  const source = node(document, 'details', undefined, 'source-details');
  source.append(node(document, 'summary', 'Source details'), node(document, 'p', item.url, 'url'));
  const outputLabel = (item.type === 'direct' ? directOutput(item) ?? 'mp4' : 'mp4').toUpperCase();
  const hasDownload = !!controls?.querySelector('.download-start');
  if (video) {
    const preview = node(document, 'div', undefined, 'preview');
    preview.setAttribute('aria-hidden', 'true');
    heading.append(preview);
    let host = '';
    try { host = new URL(tab?.url || item.url).hostname.replace(/^www\./, ''); } catch { /* No page host. */ }
    const format = hasDownload ? outputLabel : protocol;
    const duration = item.live ? 'Live' : item.duration !== undefined ? durationText(item.duration) : undefined;
    description.append(node(document, 'p', [host, duration, format].filter(Boolean).join(' · '), 'media-metadata'));
  } else if (hasDownload) {
    const duration = item.live ? 'Live' : item.duration !== undefined ? durationText(item.duration) : undefined;
    description.append(node(document, 'p', [duration, outputLabel].filter(Boolean).join(' · '), 'media-metadata'));
  } else {
    description.append(node(document, 'p', `${protocol} · ${item.status}`, 'media-metadata'));
  }
  heading.append(description);
  article.append(heading);
  const details = metadata(item);
  if (details) (video ? source : article).append(node(document, 'p', details, 'muted'));
  const qualities = [...new Set(item.variants.filter(variant => variant.kind !== 'audio' && variant.kind !== 'subtitles')
    .map(variant => variant.height).filter((height): height is number => height !== undefined && Number.isFinite(height) && height > 0))]
    .sort((a, b) => b - a);
  if (qualities.length) source.append(node(document, 'p', `Qualities: ${qualities.map(height => `${height}p`).join(' · ')}`, 'qualities'));
  if (item.reason) article.append(node(document, 'p', item.reason, 'error'));

  if (hasDownload) {
    source.append(node(document, 'p', item.type === 'direct' ? `Output: ${outputLabel} · Original file` : 'Output: MP4 · Original video and audio', 'output'));
  }
  source.append(node(document, 'p', `Source protocol: ${protocol}`, 'muted'));
  if (item.mime) source.append(node(document, 'p', `Response MIME: ${item.mime}`, 'muted'));
  if (item.bytes !== undefined) source.append(node(document, 'p', `Observed response bytes: ${item.bytes.toLocaleString()}`, 'muted'));
  const copyButton = node(document, 'button', 'Copy URL') as HTMLButtonElement;
  copyButton.type = 'button';
  copyButton.setAttribute('aria-label', `Copy URL for ${item.type} source`);
  copyButton.addEventListener('click', () => copy(item.url));
  source.append(copyButton, node(document, 'p', `Methods: ${item.methods.join(', ')} · Frames: ${item.frameIds.join(', ')}`, 'muted'));
  if (item.documentIds.length) source.append(node(document, 'p', `Documents: ${item.documentIds.join(', ')}`, 'muted'));
  if (item.elementIds.length) source.append(node(document, 'p', `Elements: ${item.elementIds.join(', ')}`, 'muted'));
  source.append(node(document, 'p', `First seen ${new Date(item.firstSeen).toLocaleTimeString()} · Last seen ${new Date(item.lastSeen).toLocaleTimeString()}`, 'muted'));
  if (item.variants.length) {
    const variants = node(document, 'details');
    variants.append(node(document, 'summary', `${item.variants.length} variants`));
    const list = node(document, 'ul');
    for (const variant of item.variants) list.append(node(document, 'li', variantText(variant)));
    variants.append(list);
    source.append(variants);
  }
  if (controls) article.append(controls);
  const rename = controls?.querySelector('.rename');
  if (rename) rename.before(source);
  else article.append(source);
  return article;
}

function assignDetailsKeys(details: Iterable<HTMLDetailsElement>, opened: ReadonlySet<string>): void {
  let index = 0;
  for (const detail of details) {
    const owner = detail.closest<HTMLElement>('.media')?.dataset.sourceKey ?? detail.closest<HTMLElement>('.download-job')?.dataset.jobId ?? '';
    detail.dataset.detailsKey = `${owner}:${detail.className || detail.querySelector('summary')?.textContent || index}`;
    if (opened.has(detail.dataset.detailsKey)) detail.open = true;
    index++;
  }
}

function updateDiagnosticsFailed(diagnostics: HTMLElement, downloads?: DownloadViewOptions): void {
  const failed = downloads?.jobs.filter(job => job.phase === 'failed').length ?? 0;
  const existing = diagnostics.querySelector<HTMLElement>('.diagnostics-failed-downloads');
  if (!failed) {
    existing?.remove();
    return;
  }
  const message = `${failed} failed download${failed === 1 ? '' : 's'} in history. See Download details for the cause.`;
  if (existing) existing.textContent = message;
  else diagnostics.append(node(diagnostics.ownerDocument, 'p', message, 'diagnostics-failed-downloads error'));
}

export function renderDownloads(target: HTMLElement, tab: TabState | undefined, downloads: DownloadViewOptions): void {
  const document = target.ownerDocument;
  const existingJobs = target.querySelector<HTMLDetailsElement>('.download-jobs');
  const focus = document.activeElement as HTMLElement | null;
  const focusInJobs = !!(existingJobs && focus && existingJobs.contains(focus));
  const control = focusInJobs ? focus.dataset?.control : undefined;
  const selection = focusInJobs && focus.tagName === 'INPUT'
    ? [(focus as HTMLInputElement).selectionStart, (focus as HTMLInputElement).selectionEnd, (focus as HTMLInputElement).selectionDirection] as const
    : undefined;
  const scrollTop = document.documentElement.scrollTop;
  const opened = new Set<string>();
  if (existingJobs) {
    for (const detail of [existingJobs, ...existingJobs.querySelectorAll<HTMLDetailsElement>('details')]) {
      if ((detail.open || detail.hasAttribute('open')) && detail.dataset.detailsKey) {
        opened.add(detail.dataset.detailsKey);
      }
    }
  }
  const view = downloadView(target, downloads, downloads.redraw ?? (() => renderDownloads(target, tab, downloads)));
  view.updateSources();
  const diagnostics = target.querySelector<HTMLDetailsElement>('.diagnostics');
  if (downloads.jobs.length > 0) {
    const nextJobs = view.jobs(tab) as HTMLDetailsElement;
    assignDetailsKeys([nextJobs, ...nextJobs.querySelectorAll<HTMLDetailsElement>('details')], opened);
    if (existingJobs) existingJobs.replaceWith(nextJobs);
    else if (diagnostics) diagnostics.before(nextJobs);
    else target.append(nextJobs);
    if (control) {
      const replacement = [...nextJobs.querySelectorAll<HTMLElement>('[data-control]')].find(value => value.dataset.control === control);
      replacement?.focus({ preventScroll: true });
      if (selection && replacement?.tagName === 'INPUT' && selection[0] !== null) {
        (replacement as HTMLInputElement).setSelectionRange(selection[0], selection[1], selection[2] ?? undefined);
      }
    }
  } else {
    existingJobs?.remove();
  }
  if (diagnostics) updateDiagnosticsFailed(diagnostics, downloads);
  document.documentElement.scrollTop = scrollTop;
}

export function renderSnapshot(target: HTMLElement, response: SnapshotResponse, copy: (url: string) => void, downloads?: DownloadViewOptions): void {
  const document = target.ownerDocument;
  const tab = response.tab;
  const focus = document.activeElement as HTMLInputElement | null;
  const control = focus?.dataset?.control;
  const selection = focus?.tagName === 'INPUT' ? [focus.selectionStart, focus.selectionEnd, focus.selectionDirection] as const : undefined;
  const scrollTop = document.documentElement.scrollTop;
  const opened = new Set([...target.querySelectorAll<HTMLElement>('details[open]')].map(detail => detail.dataset.detailsKey).filter((key): key is string => Boolean(key)));
  const view = downloads ? downloadView(target, downloads, downloads.redraw ?? (() => renderDownloads(target, tab, downloads))) : undefined;
  target.replaceChildren();
  view?.updateSources();
  if (response.error) target.append(node(document, 'p', response.error, 'error'));
  const context = node(document, 'section', undefined, 'context');
  context.append(node(document, 'span', 'On this page', 'context-label'));
  context.append(node(document, 'h2', tab?.title || 'Active tab'));
  if (tab?.url) {
    let host = tab.url;
    try { host = new URL(tab.url).hostname || tab.url; } catch { /* Keep nonstandard tab URLs readable. */ }
    context.append(node(document, 'p', host, 'url'));
  }

  const items = Object.values(tab?.media ?? {}).sort((a, b) => b.lastSeen - a.lastSeen);
  const confirmed = items.filter(confirmedRemote);
  const primary = confirmed.filter(item => !audioOnly(item));
  const audio = confirmed.filter(audioOnly);
  const secondary = items.filter(item => !confirmedRemote(item));
  if (!items.length) {
    const empty = node(document, 'section', undefined, 'empty');
    const mascot = document.createElement('img');
    mascot.src = '../icons/omnigrab-128.png'; mascot.alt = ''; mascot.width = 120; mascot.height = 120;
    empty.append(mascot, node(document, 'h2', 'Ready when you press play'),
      node(document, 'p', 'Start a video on this page, then use Rescan to look for a source to save.'));
    target.append(empty);
  } else if (!confirmed.length) {
    target.append(node(document, 'p', 'No confirmed remote source yet. Inspect the evidence below or rescan after playback starts.', 'empty'));
  }
  for (const group of [primary, audio]) {
    if (!group.length) continue;
    const video = group === primary;
    const section = node(document, 'section', undefined, video ? 'primary-media' : 'audio-media');
    section.setAttribute('aria-label', video ? 'Confirmed remote media' : 'Confirmed audio');
    const label = node(document, 'h2', video ? 'Videos found' : 'Audio found');
    label.append(node(document, 'span', String(group.length), 'source-count'));
    section.append(label);
    for (const item of group) section.append(renderItem(document, item, tab, copy, tab ? view?.source(item, tab) : undefined));
    target.append(section);
  }
  if (secondary.length) {
    const evidence = node(document, 'details', undefined, 'secondary-evidence');
    evidence.append(node(document, 'summary', `Local and unconfirmed evidence (${secondary.length})`));
    // A failed manifest is the main outcome until a remote source is confirmed.
    if (!primary.length && secondary.some(item => (item.type === 'hls' || item.type === 'dash') && item.status === 'unresolved')) evidence.setAttribute('open', '');
    for (const item of secondary) evidence.append(renderItem(document, item, tab, copy, tab && view?.source(item, tab)));
    target.append(evidence);
  }
  if (view && downloads?.jobs.length) target.append(view.jobs(tab));
  const diagnostics = node(document, 'details', undefined, 'diagnostics');
  diagnostics.append(node(document, 'summary', 'Diagnostics'), context);
  diagnostics.append(node(document, 'p', `Revision ${response.revision}${tab ? ` · Tab ${tab.id} · Generation ${tab.epoch}` : ''}`, 'muted'));
  if (tab?.url) diagnostics.append(node(document, 'p', tab.url, 'url'));
  diagnostics.append(node(document, 'p', `${items.length} sources · ${tab?.dropped ?? 0} observations/items dropped by retention limits`));
  for (const error of tab?.errors ?? []) diagnostics.append(node(document, 'p', error, 'error'));
  if (!tab?.errors.length) diagnostics.append(node(document, 'p', 'No discovery errors recorded. Browser permissions, closed shadow roots and unexposed media buffers may limit discovery.', 'muted'));
  updateDiagnosticsFailed(diagnostics, downloads);
  target.append(diagnostics);
  assignDetailsKeys(target.querySelectorAll<HTMLDetailsElement>('details'), opened);
  if (control) {
    const replacement = [...target.querySelectorAll<HTMLElement>('[data-control]')].find(value => value.dataset.control === control);
    replacement?.focus({ preventScroll: true });
    if (selection && replacement?.tagName === 'INPUT' && selection[0] !== null) {
      (replacement as HTMLInputElement).setSelectionRange(selection[0], selection[1], selection[2] ?? undefined);
    }
  }
  document.documentElement.scrollTop = scrollTop;
  renderPreviews(target, tab, primary.length === 1);
}
